#!/usr/bin/env python3
"""Driver for the chromium-build-probe spike. run.sh documents the knobs and calls this.

Every stage runs under a timeout, records wall time, peak RSS, network bytes and disk use,
appends a line to $OUT_DIR/progress.jsonl and rewrites $OUT_DIR/results.json, so a killed job
still leaves data. Exit 0 when the source stage produced numbers, 2 otherwise.
"""
import hashlib, json, os, re, shutil, signal, subprocess, sys, time, traceback

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ROOT = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, os.path.join(HERE, 'lib'))
import analyze  # noqa: E402  (classifier and extrapolation, next to this file)
import fetch_deps  # noqa: E402

E = os.environ
CI = E.get('GITHUB_ACTIONS') == 'true' or E.get('CI') == 'true'


def knob(name, default):
    return E.get(name) or default


K = {
    'CHROMIUM_VERSION': knob('CHROMIUM_VERSION', '159.0.8154.58'),
    'CHROMIUM_SOURCE': knob('CHROMIUM_SOURCE', 'tarball-lite'),
    'TARGET': knob('TARGET', 'content_shell'),
    'BUILD_TOOL': knob('BUILD_TOOL', 'ninja'),
    'BUILD_MINUTES': knob('BUILD_MINUTES', 'auto'),
    'COMPILER_CACHE': knob('COMPILER_CACHE', 'none'),
    'JOBS': knob('JOBS', 'auto'),
}
COUNT_TARGETS = knob('COUNT_TARGETS', 'content_shell headless_shell chrome').split()
DEADLINE_MIN = float(knob('DEADLINE_MINUTES', '315'))
MAX_WORK_GB = float(knob('MAX_WORK_GB', '0' if CI else '25'))
CACHE_REBUILD_OBJECTS = int(knob('CACHE_REBUILD_OBJECTS', '1500'))
SAMPLE_PERCENT = float(knob('SAMPLE_PERCENT', '3'))
ONLY = [s for s in knob('ONLY', '').split(',') if s]
GCS = 'https://commondatastorage.googleapis.com/chromium-browser-official'
DEV_ARGS = ['is_component_build = true', 'is_debug = false', 'dcheck_always_on = true',
            'symbol_level = 1', 'blink_symbol_level = 0', 'v8_symbol_level = 0']

# id -> (stage, requirement, topic, effort, question). pass is the answer that is good for Pearl.
PROBES = {
    'runner/free-disk': ('free_disk', None, 'build', 'config', 'Does deleting preinstalled toolchains leave a free runner enough disk (60 GB) for a Chromium tree and out dir?'),
    'source/fetch': ('source', None, 'build', 'config', 'Can the runner get a buildable Chromium stable tree in under 30 minutes without full git history?'),
    'source/tarball-variants': ('source', None, 'size', 'n/a', 'Is there an official source archive under 2 GB that a job can download every time?'),
    'toolchain/fetch': ('toolchain', None, 'build', 'host-code', 'Can what a tarball lacks (clang, Rust, sysroot, node, python) be fetched from the DEPS pins without depot_tools?'),
    'toolchain/missing-inputs': ('gen', None, 'build', 'host-code', 'Once the DEPS entries ninja reports missing are fetched, does every source input of the targets exist in a tarball tree?'),
    'gn/gen': ('gen', None, 'build', 'config', "Does gn gen accept the SPEC's dev args on a tree with no Google-internal pieces?"),
    'steps/embedder-vs-chrome': ('counts', None, 'build', 'n/a', 'Is a //content embedder at most 80% of the build steps of //chrome?'),
    'overlay/gn-accepts': ('overlay', None, 'build', 'engine-patch', 'Does gn gen accept //gadget dropped in as an overlay directory plus one patch to content_shell?'),
    'overlay/patch-count': ('overlay', 'BUILD-1', 'build', 'engine-patch', 'Does the overlay flow stay within the cap on patches outside //gadget?'),
    'rebuild/gadget-object': ('build', 'BUILD-2', 'build', 'engine-patch', 'After touching the //gadget source, does recompiling its object (no link) fit the 60 s kernel budget?'),
    'rebuild/gadget-probe': ('build', 'BUILD-2', 'build', 'engine-patch', 'After touching the //gadget source, do recompile and relink of a small executable on //base fit the 60 s kernel budget?'),
    'rebuild/base-file': ('build', None, 'build', 'engine-patch', 'Does a one-file edit inside a large component (//base: compile plus solink) rebuild within 60 s?'),
    'build/sample': ('build', None, 'build', 'n/a', 'Does the time-boxed compile sample run on a stock runner without failed steps?'),
    'build/extrapolation': ('build', None, 'build', 'n/a', 'Would a cold build of the target fit in one 6 hour free-runner job?'),
    'rebuild/kernel-full': ('build', 'BUILD-2', 'build', 'engine-patch', 'With the target fully built, does touching the //gadget source rebuild it in under 60 s?'),
    'rebuild/content-file': ('build', None, 'build', 'engine-patch', 'With the target fully built, does touching one //content source rebuild it in under 60 s?'),
    'cache/compiler-cache': ('cache', None, 'build', 'config', 'Does a compiler cache hit (90% or more) when the same Chromium objects are built again?'),
    'cache/siso-remote': ('cache', None, 'build', 'config', "Can the SPEC's shared Siso remote cache be had without operating a REAPI backend?"),
}
for _t in COUNT_TARGETS:
    PROBES['steps/' + _t] = ('counts', None, 'build', 'n/a', f'Can the build steps of {_t} be counted and split by tool without compiling?')


class Skip(Exception):
    pass


def net_rx():
    tot = 0
    try:
        for line in open('/proc/net/dev').read().splitlines()[2:]:
            name, rest = line.split(':', 1)
            if name.strip() != 'lo':
                tot += int(rest.split()[0])
    except Exception:
        pass
    return tot


def mem_used_mb():
    d = {}
    for line in open('/proc/meminfo'):
        k, v = line.split(':')
        d[k] = int(v.split()[0])
    return (d['MemTotal'] - d.get('MemAvailable', d['MemFree'])) // 1024, d['MemTotal'] // 1024


def session_procs(sid):
    out = []
    for pid in os.listdir('/proc'):
        if pid.isdigit():
            try:
                s = open(f'/proc/{pid}/stat').read()
                f = s[s.rindex(')') + 2:].split()
                if int(f[3]) == sid:
                    out.append((int(pid), int(f[21])))
            except Exception:
                pass
    return out


def du(path, timeout=600):
    if not os.path.lexists(path):
        return 0
    try:
        r = subprocess.run(['du', '-sb', path], capture_output=True, text=True, timeout=timeout)
        return int(r.stdout.split()[0])
    except Exception:
        return 0


def free_bytes(path):
    s = os.statvfs(path)
    return s.f_bavail * s.f_frsize


def which(x):
    return shutil.which(x)


def out_of(cmd, timeout=60, **kw):
    try:
        return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, **kw).stdout.strip()
    except Exception:
        return ''


def read_json(path, default=None):
    try:
        with open(path) as f:
            return json.load(f)
    except Exception:
        return default


class Run:
    def __init__(self):
        self.t0 = time.time()
        self.out_dir = os.path.abspath(knob('OUT_DIR', os.path.join(HERE, 'out')))
        self.work = os.path.abspath(knob('WORK_DIR', os.path.join(HERE, '.work')))
        self.logs, self.dl, self.src = (os.path.join(self.work, d) for d in ('logs', 'dl', 'src'))
        for d in (self.out_dir, self.logs, self.dl):
            os.makedirs(d, exist_ok=True)
        self.out = os.path.join(self.src, 'out', 'probe')
        self.deadline = self.t0 + DEADLINE_MIN * 60
        self.probes, self.timings, self.sizes, self.notes, self.versions = {}, {}, {}, [], {}
        self.child = None
        self.interrupted = False
        self.stage_state = {}
        self.src_bytes = 0
        self.counts = {}
        self.source_ok = False
        mem = mem_used_mb()[1]
        osname = 'Linux'
        try:
            osname = re.search(r'PRETTY_NAME="([^"]+)"', open('/etc/os-release').read()).group(1)
        except Exception:
            pass
        self.env = {'ci': CI, 'os': osname, 'cpus': os.cpu_count(), 'memGb': round(mem / 1024), 'gpu': 'none'}
        cpus = os.cpu_count() or 2
        self.jobs = cpus + 2 if K['JOBS'] == 'auto' else int(K['JOBS'])
        for f in ('progress.jsonl', 'results.json'):
            p = os.path.join(self.out_dir, f)
            if os.path.exists(p):
                os.remove(p)

    def remaining(self):
        return self.deadline - time.time()

    def note(self, text):
        print('[note] ' + text, flush=True)
        self.notes.append(text)

    def progress(self, **kv):
        kv = {'t': round(time.time() - self.t0, 1), **kv}
        with open(os.path.join(self.out_dir, 'progress.jsonl'), 'a') as f:
            f.write(json.dumps(kv) + '\n')

    def probe(self, pid, outcome, evidence, metrics=None, control='n/a'):
        stage, req, topic, effort, question = PROBES[pid]
        m = {k: (round(v, 3) if isinstance(v, float) else v) for k, v in (metrics or {}).items()
             if isinstance(v, (int, float)) and not isinstance(v, bool)}
        if outcome == 'pass' and control == 'failed':
            outcome = 'unverifiable'
        self.probes[pid] = {'id': pid, 'requirement': req, 'topic': topic, 'question': question, 'outcome': outcome,
                            'control': control, 'effort': effort, 'runtime_swappable': False,
                            'evidence': evidence[:1400] or 'no evidence', 'metrics': m}
        print(f'[probe] {pid}: {outcome}: {evidence[:300]}', flush=True)

    def save(self, final=False):
        probes = [self.probes[p] for p in PROBES if p in self.probes]
        for pid, (stage, req, topic, effort, question) in PROBES.items():
            if pid not in self.probes:
                st = self.stage_state.get(stage, 'not reached yet' if not final else 'not reached')
                probes.append({'id': pid, 'requirement': req, 'topic': topic, 'question': question,
                               'outcome': 'error' if st.startswith('error') else 'skipped', 'control': 'n/a', 'effort': effort,
                               'runtime_swappable': False, 'evidence': f'stage {stage}: {st}', 'metrics': {}})
        doc = {'spike': 'chromium-build-probe', 'variant': dict(K), 'env': self.env, 'versions': self.versions,
               'startedAt': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(self.t0)),
               'durationSeconds': round(time.time() - self.t0, 1), 'probes': probes,
               'timings': self.timings, 'sizes': self.sizes, 'notes': self.notes}
        tmp = os.path.join(self.out_dir, 'results.json.tmp')
        with open(tmp, 'w') as f:
            json.dump(doc, f, indent=1)
        os.replace(tmp, os.path.join(self.out_dir, 'results.json'))

    # ---- command runner: timeout, peak RSS of the process tree, system memory, network bytes
    def sh(self, name, cmd, timeout, cwd=None, env=None, every=None, tick=None, stop_sig=signal.SIGTERM):
        log = os.path.join(self.logs, name + '.log')
        timeout = max(5, min(timeout, self.remaining() + 300))
        t0, rx0 = time.time(), net_rx()
        shown = cmd if isinstance(cmd, str) else ' '.join(cmd)
        print(f'[run] {name}: {shown[:300]} (timeout {int(timeout)} s, log {log})', flush=True)
        with open(log, 'ab') as lf:
            lf.write(f'\n$ {shown[:4000]}\n'.encode())
            lf.flush()
            p = subprocess.Popen(cmd, shell=isinstance(cmd, str), cwd=cwd, env=env, stdout=lf, stderr=subprocess.STDOUT,
                                 stdin=subprocess.DEVNULL, start_new_session=True)
        self.child = p
        peak_rss = peak_sys = 0
        timed_out = stopped = False
        next_mem = next_tick = 0.0
        while True:
            try:
                p.wait(timeout=1.0)
                break
            except subprocess.TimeoutExpired:
                pass
            now = time.time() - t0
            if now >= next_mem:
                next_mem = now + (2 if now < 120 else 5)
                peak_rss = max(peak_rss, sum(r for _, r in session_procs(p.pid)))
                peak_sys = max(peak_sys, mem_used_mb()[0])
            if tick and now >= next_tick:
                next_tick = now + every
                try:
                    stopped = tick(now) == 'stop'
                except Exception as e:
                    print(f'[run] tick failed: {e!r}', flush=True)
            if now > timeout or self.interrupted or stopped:
                timed_out = now > timeout
                self._stop(p, stop_sig)
                break
        self.child = None
        res = {'rc': p.returncode, 'seconds': round(time.time() - t0, 2), 'peakRssMb': peak_rss * os.sysconf('SC_PAGE_SIZE') // (1 << 20),
               'peakSysUsedMb': peak_sys, 'timedOut': timed_out, 'stopped': stopped, 'netRxBytes': net_rx() - rx0, 'log': log}
        print(f"[run] {name}: rc={res['rc']} {res['seconds']} s peakRss={res['peakRssMb']} MB" + (' TIMED OUT' if timed_out else ''), flush=True)
        return res

    def _stop(self, p, sig):
        try:
            os.killpg(p.pid, sig)
        except Exception:
            pass
        try:
            p.wait(timeout=45)
        except subprocess.TimeoutExpired:
            pass
        for pid, _ in session_procs(p.pid):  # only processes of the session this script started
            try:
                os.kill(pid, signal.SIGKILL)
            except Exception:
                pass
        try:
            p.wait(timeout=15)
        except Exception:
            pass

    def tail(self, res, n=3):
        try:
            with open(res['log'], 'rb') as f:
                f.seek(0, 2)
                f.seek(max(0, f.tell() - 3000))
                lines = [l for l in f.read().decode('utf-8', 'replace').splitlines() if l.strip()]
            return ' | '.join(lines[-n:])[:500]
        except Exception:
            return ''

    def work_bytes(self):
        return self.src_bytes + du(os.path.join(self.src, 'out')) + du(self.dl) + du(os.path.join(self.work, 'ccache'))

    def disk_guard(self):
        """Returns a reason string when the work dir is over MAX_WORK_GB or the disk is nearly full."""
        if free_bytes(self.work) < 3e9:
            return f'under 3 GB free on {self.work}'
        if MAX_WORK_GB and self.work_bytes() > MAX_WORK_GB * 1e9:
            return f'work dir over MAX_WORK_GB={MAX_WORK_GB:g}'
        return None


# ------------------------------------------------------------------ stage 1
def stage_free_disk(R):
    if not CI:
        raise Skip('not on CI')
    before = free_bytes('/')
    paths = ['/usr/share/dotnet', '/opt/ghc', '/usr/local/lib/android', '/opt/hostedtoolcache/CodeQL']
    gained = {}
    for p in paths:
        b = free_bytes('/')
        if os.path.exists(p):
            R.sh('free-disk', ['sudo', '-n', 'rm', '-rf', p], 300)
        gained[p] = free_bytes('/') - b
    b = free_bytes('/')
    if which('docker'):
        R.sh('free-disk', 'sudo -n docker image prune -af', 300)
    gained['docker images'] = free_bytes('/') - b
    after = free_bytes('/')
    R.sizes.update(runnerFreeBeforeBytes=before, runnerFreeAfterBytes=after, runnerFreedBytes=after - before)
    R.probe('runner/free-disk', 'pass' if after >= 60e9 else 'fail',
            f'free {before / 1e9:.1f} GB -> {after / 1e9:.1f} GB; ' + ', '.join(f'{k} {v / 1e9:.1f} GB' for k, v in gained.items()),
            {'freeBeforeGb': before / 1e9, 'freeAfterGb': after / 1e9, 'gainedGb': (after - before) / 1e9})


# ------------------------------------------------------------------ stage 2
def tree_version(src):
    try:
        d = dict(l.strip().split('=') for l in open(os.path.join(src, 'chrome', 'VERSION')) if '=' in l)
        return '.'.join(d[k] for k in ('MAJOR', 'MINOR', 'BUILD', 'PATCH'))
    except Exception:
        return None


def head_size(url):
    out = out_of(['curl', '-sIL', '--max-time', '30', url])
    blocks = re.split(r'\r?\n\r?\n', out)
    last = [b for b in blocks if b.strip()][-1] if out else ''
    if not re.match(r'HTTP/\S+ 200', last):
        return 0
    m = re.search(r'(?im)^content-length:\s*(\d+)', last)
    return int(m.group(1)) if m else 0


def source_tarball(R, lite):
    ver = K['CHROMIUM_VERSION']
    name = f"chromium-{ver}{'-lite' if lite else ''}.tar.xz"
    url, dest = f'{GCS}/{name}', os.path.join(R.dl, name)
    rec = {'method': K['CHROMIUM_SOURCE'], 'version': ver, 'url': url}
    if not os.path.exists(dest) or os.path.getsize(dest) != (head_size(url) or -1):
        r = R.sh('source-download', ['curl', '-fL', '--retry', '5', '--retry-delay', '10', '-C', '-', '-sS', '-o', dest, url], 1800)
        if r['rc'] != 0:
            raise RuntimeError(f"download failed: curl exit {r['rc']}: {R.tail(r)}")
        rec.update(bytesDownloaded=os.path.getsize(dest), downloadSeconds=r['seconds'])
    else:
        R.note(f'{name} was already in the work dir; not downloaded again')
        rec.update(bytesDownloaded=os.path.getsize(dest), downloadSeconds=None)
    tmp = os.path.join(R.work, 'src.unpack')
    shutil.rmtree(tmp, ignore_errors=True)
    os.makedirs(tmp)
    r = R.sh('source-extract', ['bash', '-c', 'set -o pipefail; xz -T0 -dc "$1" | tar -x -C "$2"', '_', dest, tmp], 2400)
    tops = os.listdir(tmp)
    if r['rc'] != 0 or len(tops) != 1:
        raise RuntimeError(f"extract failed: rc {r['rc']}, top entries {tops[:5]}: {R.tail(r)}")
    os.rename(os.path.join(tmp, tops[0]), R.src)
    os.rmdir(tmp)
    rec.update(extractSeconds=r['seconds'], extractPeakRssMb=r['peakRssMb'])
    if not knob('KEEP_DL', ''):
        os.remove(dest)
    return rec


def source_gclient(R):
    ver = K['CHROMIUM_VERSION']
    dt = os.path.join(R.work, 'depot_tools')
    env = dict(E, PATH=dt + os.pathsep + E['PATH'], DEPOT_TOOLS_UPDATE='0', DEPOT_TOOLS_METRICS='0', GCLIENT_SUPPRESS_GIT_VERSION_WARNING='1')
    rec = {'method': 'gclient', 'version': ver, 'url': 'https://chromium.googlesource.com/chromium/src.git'}
    if not os.path.exists(os.path.join(dt, 'gclient.py')):
        r = R.sh('gclient-depot-tools', ['git', 'clone', '--depth', '1', 'https://chromium.googlesource.com/chromium/tools/depot_tools.git', dt], 600)
        if r['rc'] != 0:
            raise RuntimeError('depot_tools clone failed: ' + R.tail(r))
    R.sh('gclient-depot-tools', [os.path.join(dt, 'ensure_bootstrap')], 600, env=env)
    with open(os.path.join(R.work, '.gclient'), 'w') as f:
        f.write('solutions = [{"name": "src", "url": "https://chromium.googlesource.com/chromium/src.git", "managed": False,\n'
                ' "custom_deps": {}, "custom_vars": {"checkout_pgo_profiles": False}}]\ntarget_os = ["linux"]\n')
    r = R.sh('gclient-sync', ['gclient', 'sync', '--no-history', '--nohooks', '--revision', f'src@refs/tags/{ver}', '--jobs', '8'],
             6000, cwd=R.work, env=env)
    rec.update(syncSeconds=r['seconds'], bytesDownloaded=r['netRxBytes'], syncPeakRssMb=r['peakRssMb'])
    if r['rc'] != 0 or not tree_version(R.src):
        raise RuntimeError(f"gclient sync failed (rc {r['rc']}, timed out {r['timedOut']}): {R.tail(r)}")
    r = R.sh('gclient-runhooks', ['gclient', 'runhooks'], 1800, cwd=R.work, env=env)
    rec.update(hooksSeconds=r['seconds'], hooksRc=r['rc'], hooksBytesDownloaded=r['netRxBytes'])
    rec['bytesDownloaded'] += r['netRxBytes']
    rec.update(downloadSeconds=rec['syncSeconds'] + rec['hooksSeconds'], extractSeconds=0)
    return rec


def stage_source(R):
    ver, method = K['CHROMIUM_VERSION'], K['CHROMIUM_SOURCE']
    sizes = {s or 'full': head_size(f'{GCS}/chromium-{ver}{s}.tar.xz') for s in ('-lite', '', '-testdata')}
    lite = sizes['-lite']
    R.probe('source/tarball-variants', 'pass' if 0 < lite < 2e9 else ('fail' if lite else 'error'),
            f"HEAD content-length for {ver}: -lite {lite / 1e6:.0f} MB, full {sizes['full'] / 1e6:.0f} MB, -testdata {sizes['-testdata'] / 1e6:.0f} MB (0 = not found)",
            {'liteBytes': lite, 'fullBytes': sizes['full'], 'testdataBytes': sizes['-testdata']})
    recfile = os.path.join(R.logs, 'source-fetch.json')
    have = tree_version(R.src)
    reused = False
    if have == ver:
        rec = read_json(recfile, {'method': 'unknown', 'version': ver})
        reused = True
        R.note(f"source tree {ver} was already in the work dir (fetched {rec.get('recordedAt', 'earlier')} by {rec.get('method')}); "
               'download and unpack numbers are carried over from that fetch, not measured in this run')
    else:
        if have:
            raise RuntimeError(f'work dir holds Chromium {have}, wanted {ver}; remove {R.src}')
        try:
            if method == 'gclient':
                try:
                    rec = source_gclient(R)
                except Exception as e:
                    R.note(f'gclient source failed ({e}); falling back to the -lite tarball so the later stages still run')
                    shutil.rmtree(R.src, ignore_errors=True)
                    rec = source_tarball(R, True)
                    rec['fellBackFrom'] = 'gclient'
            else:
                rec = source_tarball(R, method == 'tarball-lite')
        except Exception as e:
            R.probe('source/fetch', 'error', str(e))
            raise
        rec['recordedAt'] = time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())
        tree = du(R.src)
        rec['bytesOnDisk'] = tree
        with open(recfile, 'w') as f:
            json.dump(rec, f, indent=1)
    R.src_bytes = du(R.src) - du(os.path.join(R.src, 'out'))
    rec.setdefault('bytesOnDisk', None)
    R.versions['chromium'] = tree_version(R.src)
    dl_s, ex_s = rec.get('downloadSeconds'), rec.get('extractSeconds')
    total = (dl_s or 0) + (ex_s or 0)
    m = {'bytesDownloaded': rec.get('bytesDownloaded'), 'bytesOnDisk': rec.get('bytesOnDisk'), 'downloadSeconds': dl_s,
         'extractSeconds': ex_s, 'treeBytesNow': R.src_bytes, 'reused': 1 if reused else 0}
    for k in ('syncSeconds', 'hooksSeconds'):
        m[k] = rec.get(k)
    if rec.get('bytesDownloaded'):
        R.sizes['sourceDownloadBytes'] = rec['bytesDownloaded']
    R.sizes['sourceTreeBytes'] = rec.get('bytesOnDisk') or R.src_bytes
    if dl_s is not None:
        R.timings['sourceDownloadSeconds'] = dl_s
    if ex_s is not None:
        R.timings['sourceExtractSeconds'] = ex_s
    R.source_ok = True
    gb = lambda v: 'n/a' if v is None else f'{v / 1e9:.2f} GB'
    sec = lambda v: 'not measured' if v is None else f'{v:.0f} s'
    ok = dl_s is not None and ex_s is not None and total < 1800 and not rec.get('fellBackFrom')
    R.probe('source/fetch', 'pass' if ok else 'partial',
            f"{rec.get('method')} {ver}: downloaded {gb(rec.get('bytesDownloaded'))} in {sec(dl_s)}, unpacked in {sec(ex_s)}, "
            f"{gb(rec.get('bytesOnDisk'))} on disk after fetch"
            + ('; tree reused from an earlier run, numbers carried over from its record' if reused else '')
            + (f"; fell back from {rec['fellBackFrom']}" if rec.get('fellBackFrom') else ''), m)


# ------------------------------------------------------------------ stage 3
def fetch(R, name, what):
    """Runs fetch_deps.py. Numbers of pieces fetched by an earlier run in the same work dir are kept in logs/deps-fetch.json."""
    persist = os.path.join(R.logs, 'deps-fetch.json')
    known = read_json(persist, {})
    now = os.path.join(R.logs, name + '-now.json')
    r = R.sh(name, [sys.executable, os.path.join(HERE, 'lib', 'fetch_deps.py'), '--src', R.src, '--dl', R.dl, '--out', now] + what, 1500)
    rep = read_json(now, {'deps': {}, 'ok': False})
    carried = []
    for n, d in rep['deps'].items():
        if d['status'] == 'fetched':
            known[n] = dict(d, recordedAt=time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()))
        elif d['status'] == 'present' and n in known:
            carried.append(n)
    with open(persist, 'w') as f:
        json.dump(known, f, indent=1)
    got = lambda n: (known.get(n) if rep['deps'].get(n, {}).get('status') == 'present' else rep['deps'].get(n)) or {}
    return r, rep, got, carried


def source_inputs(R, targets):
    """(number of source inputs, sorted missing ones) over the targets, from ninja -t inputs."""
    seen, miss = set(), set()
    for t in targets:
        p = subprocess.run([ninja(R), '-C', R.out, '-t', 'inputs', t], capture_output=True, text=True, timeout=600, cwd=R.src)
        for line in p.stdout.splitlines():
            if line.startswith('../../') and line not in seen:
                seen.add(line)
                if not os.path.exists(os.path.join(R.out, line)):
                    miss.add(line[6:])
    return len(seen), sorted(miss)


def resolve_missing_inputs(R):
    targets = list(dict.fromkeys(COUNT_TARGETS + [K['TARGET']]))
    n, miss = source_inputs(R, targets)
    m = {'sourceInputs': n, 'missingBefore': len(miss), 'missingAfter': len(miss), 'depsFetched': 0, 'bytesDownloaded': 0, 'seconds': 0}
    if not miss:
        R.probe('toolchain/missing-inputs', 'pass', f"all {n} source inputs of {', '.join(targets)} exist", m)
        return
    deps, _ = fetch_deps.load_deps(os.path.join(R.src, 'DEPS'))
    keys, orphans = set(), []
    for f in miss:
        path, best = 'src/' + f, None
        for key, dep in deps.items():
            if isinstance(dep, dict) and dep.get('dep_type') in ('cipd', 'gcs') and (path == key or path.startswith(key + '/')) and len(key) > len(best or ''):
                best = key
        if best:
            keys.add(best)
        else:
            orphans.append(f)
    keys = sorted(keys)
    r, rep, got, carried = fetch(R, 'deps-extra', ['--keys', ','.join(keys)]) if keys else (None, {'deps': {}}, lambda n: {}, [])
    n2, miss2 = source_inputs(R, targets)
    dl, secs = sum(got(k).get('bytesDownloaded', 0) for k in keys), sum(got(k).get('seconds', 0) for k in keys)
    m.update(missingAfter=len(miss2), depsFetched=len(keys), bytesDownloaded=dl, seconds=secs)
    R.sizes['extraDepsDownloadBytes'] = dl
    R.src_bytes = du(R.src) - du(os.path.join(R.src, 'out'))
    if miss2:
        R.note('source inputs still missing: ' + ', '.join(miss2[:8]))
    R.probe('toolchain/missing-inputs', 'pass' if not miss2 else 'fail',
            f"{len(miss)} of {n} source inputs of {', '.join(targets)} were missing from the tree; they belong to {len(keys)} DEPS entries "
            f"({', '.join(k[4:] + ' ' + rep['deps'].get(k, {}).get('status', '?') for k in keys)}), {dl / 1e6:.0f} MB in {secs:.0f} s; "
            f"{len(miss2)} missing afterwards" + (f'; {len(orphans)} had no DEPS entry: ' + ', '.join(orphans[:4]) if orphans else ''), m)


def stage_toolchain(R):
    want = [('gperf', 'gperf'), ('bison', 'bison'), ('flex', 'flex'), ('xz', 'xz-utils'), ('unzip', 'unzip'), ('patch', 'patch'), ('pkg-config', 'pkg-config')]
    if K['COMPILER_CACHE'] == 'ccache':
        want.append(('ccache', 'ccache'))
    missing = [pkg for exe, pkg in want if not which(exe)]
    if missing and which('apt-get'):
        sudo = [] if os.geteuid() == 0 else ['sudo', '-n']
        envs = dict(E, DEBIAN_FRONTEND='noninteractive')
        R.sh('apt', sudo + ['apt-get', 'update', '-q'], 300, env=envs)
        r = R.sh('apt', sudo + ['apt-get', 'install', '-y', '-q', '--no-install-recommends'] + missing, 600, env=envs)
        R.timings['aptInstallSeconds'] = r['seconds']
    still = [exe for exe, _ in want if not which(exe)]
    if still:
        R.note('host tools still missing after apt: ' + ', '.join(still))
    names = 'clang,rust,sysroot,node,python,node_modules,gn,ninja' + (',siso' if K['BUILD_TOOL'] == 'siso' else '')
    r, rep, got, carried = fetch(R, 'deps', ['--only', names])
    dl = sum(got(n).get('bytesDownloaded', 0) for n in rep['deps'])
    secs = sum(got(n).get('seconds', 0) for n in rep['deps'])
    disk = sum(d.get('bytesOnDisk', 0) for d in rep['deps'].values())
    R.sizes.update(toolchainDownloadBytes=dl, toolchainOnDiskBytes=disk)
    R.timings['toolchainFetchSeconds'] = round(secs, 1)
    R.src_bytes = du(R.src) - du(os.path.join(R.src, 'out'))
    b = lambda *a: os.path.join(R.src, *a)
    R.versions.update(
        clang=(re.search(r'clang version (\S+)', out_of([b('third_party/llvm-build/Release+Asserts/bin/clang'), '--version'])) or [0, '?'])[1],
        rustc=(re.search(r'rustc (\S+)', out_of([b('third_party/rust-toolchain/bin/rustc'), '--version'])) or [0, '?'])[1],
        gn=out_of([b('buildtools/linux64/gn'), '--version']) or '?', ninja=out_of([b('third_party/ninja/ninja'), '--version']) or '?',
        node=out_of([b('third_party/node/linux/node-linux-x64/bin/node'), '--version']) or '?')
    siso = b('third_party/siso/cipd/siso')
    if os.path.exists(siso):
        R.versions['siso'] = (out_of([siso, 'version']).split('\n')[0] or '?')
    hooks = ['build/util/LASTCHANGE', 'build/util/LASTCHANGE.committime', 'gpu/config/gpu_lists_version.h', 'skia/ext/skia_commit_hash.h',
             'gpu/webgpu/DAWN_VERSION', 'build/config/gclient_args.gni']
    miss = [h for h in hooks if not os.path.exists(b(h))]
    if miss:
        R.note('hook outputs missing from the tree: ' + ', '.join(miss))
    m = {'bytesDownloaded': dl, 'seconds': secs, 'bytesOnDisk': disk, 'hookOutputsMissing': len(miss), 'hostToolsMissing': len(still)}
    for n in rep['deps']:
        m[n + 'Bytes'] = got(n).get('bytesDownloaded', 0)
        m[n + 'Seconds'] = got(n).get('seconds', 0)
    states = ', '.join(f"{n} {d['status']}" + (f" ({got(n).get('bytesDownloaded', 0) / 1e6:.0f} MB, {got(n).get('seconds', 0):.0f} s)" if got(n).get('bytesDownloaded') else '')
                       for n, d in rep['deps'].items())
    if carried:
        R.note('toolchain pieces already in the tree, numbers carried over from the run that fetched them: ' + ', '.join(carried))
    R.probe('toolchain/fetch', 'pass' if rep.get('ok') and r['rc'] == 0 else 'fail',
            f'{states}; total {dl / 1e6:.0f} MB in {secs:.0f} s, {disk / 1e9:.2f} GB on disk; GCS objects checked against DEPS sha256'
            + ('; numbers for present pieces carried over from the fetching run' if carried else ''), m)
    if not rep.get('ok'):
        raise RuntimeError('required toolchain pieces missing: ' + R.tail(r))


# ------------------------------------------------------------------ stages 3b-5: gn gen, counts, overlay
def cache_setup(R):
    """Returns (cc_wrapper or None, env additions). Leaves a note when the cache tool cannot be had."""
    kind = K['COMPILER_CACHE']
    if kind == 'none':
        return None, {}
    if kind == 'ccache':
        exe = which('ccache')
        if not exe:
            R.note('COMPILER_CACHE=ccache but ccache is not installed; building without a cache')
            return None, {}
        cdir = os.path.join(R.work, 'ccache')
        os.makedirs(cdir, exist_ok=True)
        with open(os.path.join(cdir, 'ccache.conf'), 'w') as f:
            f.write('max_size = 40G\nsloppiness = ' + knob('CCACHE_SLOPPINESS', 'time_macros,include_file_mtime,include_file_ctime,modules') + '\n'
                    + ('depend_mode = true\n' if knob('CCACHE_DEPEND', '1') == '1' else '') + f'base_dir = {R.src}\n')
        R.versions['ccache'] = (re.search(r'ccache version (\S+)', out_of([exe, '--version'])) or [0, '?'])[1]
        return exe, {'CCACHE_DIR': cdir}
    if kind == 'sccache':
        exe = which('sccache') or os.path.join(R.work, 'sccache', 'sccache')
        if not os.path.exists(exe):
            v = knob('SCCACHE_VERSION', 'v0.10.0')
            d = os.path.join(R.work, 'sccache')
            os.makedirs(d, exist_ok=True)
            url = f'https://github.com/mozilla/sccache/releases/download/{v}/sccache-{v}-x86_64-unknown-linux-musl.tar.gz'
            r = R.sh('sccache-install', ['bash', '-c', 'set -o pipefail; curl -fsSL --retry 3 --max-time 300 "$1" | tar -xz -C "$2" --strip-components=1', '_', url, d], 400)
            if r['rc'] != 0 or not os.path.exists(exe):
                R.note(f'sccache {v} could not be downloaded from github.com ({R.tail(r, 1)}); building without a cache')
                return None, {}
        R.versions['sccache'] = out_of([exe, '--version']).replace('sccache ', '') or '?'
        return exe, {'SCCACHE_DIR': os.path.join(R.work, 'sccache-cache'), 'SCCACHE_CACHE_SIZE': '40G', 'SCCACHE_IDLE_TIMEOUT': '0'}
    R.note(f'unknown COMPILER_CACHE={kind}; building without a cache')
    return None, {}


def gn_gen(R, name):
    os.makedirs(R.out, exist_ok=True)
    args = list(DEV_ARGS) + ['use_remoteexec = false', f"use_siso = {'true' if K['BUILD_TOOL'] == 'siso' else 'false'}", 'treat_warnings_as_errors = false']
    if R.cc_wrapper:
        args.append(f'cc_wrapper = "{R.cc_wrapper}"')
    args += [a for a in knob('GN_EXTRA_ARGS', '').split(';') if a.strip()]
    with open(os.path.join(R.out, 'args.gn'), 'w') as f:
        f.write('\n'.join(args) + '\n')
    R.gn_args = args
    r = R.sh(name, [os.path.join(R.src, 'buildtools/linux64/gn'), 'gen', R.out], 1800, cwd=R.src)
    r['made'] = ''
    try:
        txt = open(r['log'], errors='replace').read()[-2000:]
        mm = re.search(r'Made (\d+) targets from (\d+) files', txt)
        if mm:
            r['targets'], r['files'], r['made'] = int(mm.group(1)), int(mm.group(2)), mm.group(0)
    except Exception:
        pass
    return r


def ensure_env(R):
    if R.env_ready:
        return
    R.env_ready = True
    R.cc_wrapper, R.cache_env = cache_setup(R)
    R.build_env = dict(E, **R.cache_env, NINJA_STATUS='[%f/%t] ', TERM='dumb', DEPOT_TOOLS_UPDATE='0')


def stage_gen(R):
    ensure_env(R)
    if overlay_applied(R):
        R.note('the tree already had the overlay applied (reused work dir); it was removed so that the first gn gen is the pristine baseline')
        overlay_remove(R)
    r = gn_gen(R, 'gn-gen')
    R.timings['gnGenSeconds'] = r['seconds']
    R.sizes['gnGenOutBytes'] = du(R.out)
    m = {'seconds': r['seconds'], 'peakRssMb': r['peakRssMb'], 'targets': r.get('targets'), 'buildFiles': r.get('files'), 'outBytes': R.sizes['gnGenOutBytes']}
    extra = [a for a in R.gn_args if a not in DEV_ARGS]
    if r['rc'] != 0:
        R.probe('gn/gen', 'fail', f"gn gen exit {r['rc']} after {r['seconds']} s: {R.tail(r)}", m)
        raise RuntimeError('gn gen failed')
    R.probe('gn/gen', 'pass', f"gn gen ok in {r['seconds']} s, peak RSS {r['peakRssMb']} MB: {r['made']}; dev args plus: {'; '.join(extra)}", m)
    R.save()
    resolve_missing_inputs(R)


def ninja(R):
    return os.path.join(R.src, 'third_party/ninja/ninja')


def count_target(R, target, keep=False):
    """Counts the steps ninja would run for target, by tool, without building. Returns a Counts or raises."""
    t0 = time.time()
    p = subprocess.Popen([ninja(R), '-C', R.out, '-t', 'commands', target], stdout=subprocess.PIPE, stderr=subprocess.PIPE, cwd=R.src)
    c = analyze.Counts()
    for line in p.stdout:
        c.add(line.decode('utf-8', 'replace').rstrip('\n'))
        if time.time() - t0 > 900:
            p.kill()
            raise RuntimeError('ninja -t commands took over 900 s')
    err = p.stderr.read().decode('utf-8', 'replace')[-300:]
    if p.wait() != 0 or not c.total:
        raise RuntimeError(f'ninja -t commands {target} failed: {err}')
    c.seconds = round(time.time() - t0, 1)
    return c


def stage_counts(R):
    for t in COUNT_TARGETS:
        try:
            c = count_target(R, t)
            R.counts[t] = c
            R.probe('steps/' + t, 'pass', f'{c.total} steps from ninja -t commands in {c.seconds} s: ' + c.summary(), dict(c.metrics(), querySeconds=c.seconds))
        except Exception as e:
            R.probe('steps/' + t, 'error', str(e))
        R.save()
    emb = [t for t in COUNT_TARGETS if t != 'chrome' and t in R.counts]
    if 'chrome' in R.counts and emb:
        ch = R.counts['chrome']
        m, parts = {'chromeSteps': ch.total}, []
        for t in emb:
            c = R.counts[t]
            shared = len(c.hashes & ch.hashes)
            m[t + 'Steps'], m[t + 'OverChrome'], m[t + 'SharedWithChrome'] = c.total, c.total / ch.total, shared
            m[t + 'CompileOverChrome'] = c.compile_total() / max(1, ch.compile_total())
            parts.append(f'{t} {c.total} steps = {100 * c.total / ch.total:.0f}% of chrome ({ch.total}); compile steps {c.compile_total()} vs {ch.compile_total()}; '
                         f'{shared} of its steps are also chrome steps')
        ratio = R.counts[emb[0]].total / ch.total
        R.probe('steps/embedder-vs-chrome', 'pass' if ratio <= 0.8 else 'partial', '; '.join(parts), m)
    else:
        R.probe('steps/embedder-vs-chrome', 'error', 'chrome or the embedder target could not be counted')


PATCH_DIR, OVERLAY_DIR = os.path.join(HERE, 'patches'), os.path.join(HERE, 'overlay')


def patches():
    return sorted(os.path.join(PATCH_DIR, f) for f in os.listdir(PATCH_DIR) if f.endswith('.patch'))


def overlay_applied(R):
    return os.path.exists(os.path.join(R.src, 'gadget', 'BUILD.gn'))


def overlay_remove(R):
    for p in reversed(patches()):
        subprocess.run(['patch', '-p1', '-R', '--forward', '-s', '-i', p], cwd=R.src, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    shutil.rmtree(os.path.join(R.src, 'gadget'), ignore_errors=True)


def stage_overlay(R):
    ensure_env(R)
    cap = read_json(os.path.join(ROOT, 'budgets.json'), {}).get('patchCapOutsideGadget', 25)
    base = R.counts.get(K['TARGET'])
    shutil.copytree(os.path.join(OVERLAY_DIR, 'gadget'), os.path.join(R.src, 'gadget'), dirs_exist_ok=True)
    touched = set()
    for p in patches():
        r = R.sh('overlay-patch', ['patch', '-p1', '--forward', '--no-backup-if-mismatch', '-i', p], 120, cwd=R.src)
        if r['rc'] != 0:
            R.probe('overlay/gn-accepts', 'fail', f'{os.path.basename(p)} did not apply: {R.tail(r)}')
            raise RuntimeError('patch failed')
        touched |= {l.split()[1][2:] for l in open(p) if l.startswith('+++ b/')}
    outside = sorted(f for f in touched if not f.startswith('gadget/'))
    R.probe('overlay/patch-count', 'pass' if len(patches()) <= cap else 'fail',
            f"{len(patches())} patch file(s) touching {len(outside)} file(s) outside //gadget ({', '.join(outside)}); cap {cap} in budgets.json; "
            f"overlay adds {len(os.listdir(os.path.join(OVERLAY_DIR, 'gadget')))} files under //gadget",
            {'patches': len(patches()), 'filesOutsideGadget': len(outside), 'cap': cap})
    r = gn_gen(R, 'gn-gen-overlay')
    R.timings['gnGenOverlaySeconds'] = r['seconds']
    if r['rc'] != 0:
        R.probe('overlay/gn-accepts', 'fail', f"gn gen with the overlay exit {r['rc']}: {R.tail(r)}", {'regenSeconds': r['seconds']})
        raise RuntimeError('gn gen with overlay failed')
    c = count_target(R, K['TARGET'], keep=True)
    R.counts[K['TARGET']] = c
    R.gadget_obj = c.output_of('gadget_kernel.cc')
    added = c.total - base.total if base else None
    m = {'regenSeconds': r['seconds'], 'steps': c.total, 'stepsAdded': added, 'targets': r.get('targets')}
    ok = R.gadget_obj is not None
    R.probe('overlay/gn-accepts', 'pass' if ok else 'fail',
            f"gn gen with //gadget and the patch ok in {r['seconds']} s ({r['made']}); {K['TARGET']} now {c.total} steps"
            + (f' ({added:+d} against the pristine tree)' if added is not None else '')
            + (f'; its commands compile {R.gadget_obj}' if ok else '; but no step of the target compiles gadget_kernel.cc'), m)
    with open(os.path.join(R.out_dir, 'steps-by-dir.json'), 'w') as f:
        json.dump({'target': K['TARGET'], 'classes': c.classes, 'compileByDir': dict(sorted(c.dirs.items(), key=lambda kv: -kv[1]))}, f, indent=1)


# ------------------------------------------------------------------ stage 6: time-boxed compile sample
def build_cmd(R, targets, jobs=None, keep_going=True):
    j = str(jobs or R.jobs)
    if K['BUILD_TOOL'] == 'siso' and getattr(R, 'siso_ok', True):
        return [os.path.join(R.src, 'third_party/siso/cipd/siso'), 'ninja', '-C', R.out, '-offline', '-j', j, '-local_jobs', j] + (['-k', '0'] if keep_going else []) + targets
    return [ninja(R), '-C', R.out, '-j', j] + (['-k', '0'] if keep_going else []) + targets


def incremental(R, pid, target, touch_rel, what):
    """touch one source, rebuild target, time it; then time the no-op build. Fills probe pid."""
    budget = read_json(os.path.join(ROOT, 'budgets.json'), {}).get('build', {}).get('kernelIncrementalSeconds', 60)
    path = os.path.join(R.src, touch_rel)
    if not os.path.exists(path):
        R.probe(pid, 'error', f'{touch_rel} does not exist in this tree')
        return
    os.utime(path, None)
    logp = os.path.join(R.out, '.ninja_log')
    before = len(open(logp, errors='replace').read().splitlines()) if os.path.exists(logp) else 0
    r = R.sh('incremental', build_cmd(R, [target], keep_going=False), 1200, cwd=R.src, env=R.build_env)
    after = open(logp, errors='replace').read().splitlines() if os.path.exists(logp) else []
    steps = len({l.split('\t')[-1] for l in after[before:] if l.count('\t') == 4})  # edges the rebuild logged
    if not steps:
        steps = len(re.findall(r'(?m)^\[\d+/\d+\]', open(r['log'], errors='replace').read().split('$ ')[-1]))
    n = R.sh('incremental', build_cmd(R, [target], keep_going=False), 600, cwd=R.src, env=R.build_env)
    m = {'seconds': r['seconds'], 'budgetSeconds': budget, 'steps': steps, 'noopSeconds': n['seconds'], 'peakRssMb': r['peakRssMb'], 'jobs': R.jobs}
    if r['rc'] != 0 or r['timedOut']:
        R.probe(pid, 'error', f"rebuild after touching {touch_rel} failed (rc {r['rc']}): {R.tail(r)}", m)
        return
    R.probe(pid, 'pass' if r['seconds'] <= budget else 'fail',
            f"touch {touch_rel}; build {target}: {r['seconds']} s for {steps} step(s) ({what}); the same build with nothing to do takes {n['seconds']} s "
            f'(ninja loading the graph); budget {budget} s', m, control='ok' if steps > 0 else 'failed')
    R.timings[pid.replace('/', '_').replace('-', '_') + 'Seconds'] = r['seconds']


def stage_build(R):
    ensure_env(R)
    target = K['TARGET']
    if target not in R.counts and overlay_applied(R) and os.path.exists(os.path.join(R.out, 'build.ninja')):
        R.counts[target] = count_target(R, target)  # a run that skipped the earlier stages (ONLY=build)
        R.gadget_obj = R.counts[target].output_of('gadget_kernel.cc')
    counts = R.counts.get(target)
    if not counts or not overlay_applied(R):
        raise Skip('no step counts or overlay; nothing to build')
    reserve = 480 + (900 if R.cc_wrapper else 0)
    budget = R.remaining() - reserve
    if K['BUILD_MINUTES'] != 'auto':
        budget = min(budget, float(K['BUILD_MINUTES']) * 60)
    if budget < 60:
        raise Skip(f'only {R.remaining() / 60:.0f} min left before the deadline')
    R.note(f"compile sample: {budget / 60:.0f} min box, -j{R.jobs}, tool {K['BUILD_TOOL']}, cache {'on' if R.cc_wrapper else 'off'}")
    if K['BUILD_TOOL'] == 'siso':
        r = R.sh('siso-check', build_cmd(R, [R.gadget_obj or target]) + ['-n'], 600, cwd=R.src, env=R.build_env)
        R.siso_ok = r['rc'] == 0
        if not R.siso_ok:
            R.note(f"siso dry run failed (rc {r['rc']}: {R.tail(r, 2)}); the sample uses ninja instead")
    log = analyze.NinjaLog(os.path.join(R.out, '.ninja_log'))
    t_build = time.time()
    state = {'phase': '', 'guard': None, 'wall': 0.0, 'peakRss': 0, 'peakSys': 0, 'failed': 0, 'timeline': []}

    def tick(_now):
        done = log.poll()
        el = time.time() - t_build
        state['timeline'].append((round(el), done))
        R.progress(stage='build', phase=state['phase'], minute=round(el / 60, 1), stepsDone=done, stepsTotal=counts.total,
                   outBytes=du(R.out), freeBytes=free_bytes(R.work), memUsedMb=mem_used_mb()[0], load1=os.getloadavg()[0])
        R.timings['buildSampleSeconds'] = round(el)
        print(f"[build] {el / 60:.1f} min, phase {state['phase']}: {done}/{counts.total} steps", flush=True)
        R.save()
        state['guard'] = R.disk_guard()
        return 'stop' if state['guard'] else None

    def phase(name, targets, seconds):
        state['phase'] = name
        r = R.sh('build-' + name, build_cmd(R, targets), seconds, cwd=R.src, env=R.build_env, every=60, tick=tick, stop_sig=signal.SIGINT)
        state['wall'] += r['seconds']
        state['peakRss'], state['peakSys'] = max(state['peakRss'], r['peakRssMb']), max(state['peakSys'], r['peakSysUsedMb'])
        txt = open(r['log'], errors='replace').read().split('\n$ ')[-1]
        fails = re.findall(r'(?m)^FAILED: (?:\[code=\d+\] )?(\S+)', txt)
        siso_failed = [int(x) for x in re.findall(r'\d+ done, (\d+) failed', txt)]
        state['failed'] += max(len(fails), max(siso_failed, default=0))
        if fails:
            R.note(f'phase {name}: {len(fails)} failed step(s), first: ' + ', '.join(fails[:5]))
            first = txt.find('FAILED: ')
            with open(os.path.join(R.out_dir, f'first-failure-{name}.txt'), 'w') as f:
                f.write(txt[first:first + 6000])
        r['built'] = r['rc'] == 0 and not r['timedOut'] and not r['stopped']
        tick(0)
        return r

    left = lambda: budget - (time.time() - t_build)
    # Phase A: just the //gadget object (generated headers, libc++ modules), then the compile-only rebuild.
    if R.gadget_obj:
        a = phase('gadget-object', [R.gadget_obj], min(1200, budget * 0.6))
        if a['built']:
            incremental(R, 'rebuild/gadget-object', R.gadget_obj, 'gadget/gadget_kernel.cc', 'compile only')
        else:
            R.probe('rebuild/gadget-object', 'skipped', f"{R.gadget_obj} was not built inside its {min(1200, budget * 0.6):.0f} s box (rc {a['rc']})")
    # Phase S: a random 3% of the compiles of every directory, so that the estimate does not rest on whatever ninja
    # happens to schedule first (abseil, protobuf) while blink and v8 go unsampled. Their prerequisites are real work too.
    picks = counts.stratified(SAMPLE_PERCENT) if SAMPLE_PERCENT > 0 else []
    if picks and left() > 120 and not state['guard']:
        box = min(5400, budget * 0.3)
        phase('stratified', picks, min(box, left()))
        got = sum(1 for o in picks if os.path.exists(os.path.join(R.out, o)))
        state['stratified'] = (len(picks), got)
        R.note(f'stratified sample: {got} of {len(picks)} randomly chosen objects ({SAMPLE_PERCENT:g}% of each of {len(counts.outs)} directories) built inside a {box:.0f} s box')
    # Phase B: a small executable on //base, then real compile+link rebuilds.
    if left() > 120 and not state['guard']:
        box = min(4500, budget * 0.25)
        b = phase('gadget-probe', ['gadget_probe'], min(box, left()))
        if b['built']:
            run = out_of([os.path.join(R.out, 'gadget_probe')], timeout=30)
            incremental(R, 'rebuild/gadget-probe', 'gadget_probe', 'gadget/gadget_kernel.cc', f'compile and link; the binary prints "{run}"')
            cand = [f for f in ('base/strings/strcat.cc', 'base/strings/string_util.cc', 'base/values.cc') if os.path.exists(os.path.join(R.src, f))]
            if cand:
                incremental(R, 'rebuild/base-file', 'gadget_probe', cand[0], 'compile one //base file and solink libbase.so')
        else:
            for pid in ('rebuild/gadget-probe', 'rebuild/base-file'):
                R.probe(pid, 'skipped', f"gadget_probe (needs all of //base) was not built inside its {box:.0f} s box (rc {b['rc']}, timed out {b['timedOut']})")
    # Phase C: the target itself until the box ends.
    full = None
    if left() > 60 and not state['guard']:
        full = phase('target', [target], left())
    if full and full['built']:
        R.note(f'{target} finished inside the sample; measuring the real incremental rebuilds')
        incremental(R, 'rebuild/kernel-full', target, 'gadget/gadget_kernel.cc', 'compile and link of the real target')
        cand = [f for f in ('content/browser/browser_context.cc', 'content/browser/browser_main.cc') if os.path.exists(os.path.join(R.src, f))]
        if cand:
            incremental(R, 'rebuild/content-file', target, cand[0], 'compile one //content file and relink')
    else:
        why = f'{target} did not finish inside the sample' + (f" ({state['guard']})" if state['guard'] else '')
        R.probe('rebuild/kernel-full', 'skipped', why + '; see rebuild/gadget-object and rebuild/gadget-probe for the measured proxies')
        R.probe('rebuild/content-file', 'skipped', why + '; see rebuild/base-file for the measured proxy')
    if state['guard']:
        R.note('compile sample stopped early: ' + state['guard'])
    # Analysis.
    log.poll()
    rules = analyze.rule_table([ninja(R), '-C', R.out, '-t', 'targets', 'all'], R.src, log.outputs())
    est = analyze.extrapolate(counts, log, rules, state['wall'], state['timeline'])
    R.build_log = log
    out_bytes = du(R.out)
    R.sizes['outDirAfterSampleBytes'] = out_bytes
    R.timings['buildSampleSeconds'] = round(state['wall'])
    with open(os.path.join(R.out_dir, 'build-analysis.json'), 'w') as f:
        json.dump({'estimate': est, 'timeline': state['timeline']}, f, indent=1)
    try:
        shutil.copy(os.path.join(R.out, '.ninja_log'), os.path.join(R.out_dir, 'ninja_log.txt'))
    except Exception:
        pass
    done, mins = est['edgesDone'], state['wall'] / 60
    m = {'minutes': mins, 'stepsDone': done, 'stepsTotal': counts.total, 'stepsPerMinute': est['stepsPerMinute'], 'stepsPerMinuteFirstQuarter': est['rateFirstQuarter'],
         'stepsPerMinuteLastQuarter': est['rateLastQuarter'], 'failedSteps': state['failed'], 'jobs': R.jobs, 'peakRssMb': state['peakRss'],
         'peakSysUsedMb': state['peakSys'], 'outBytes': out_bytes, 'parallelism': est['parallelism'], 'compileStepsDone': est['compileDone'],
         'meanCompileSeconds': est['meanCompileSeconds'], 'finished': 1 if full and full['built'] else 0,
         'stratifiedPicked': state.get('stratified', (0, 0))[0], 'stratifiedBuilt': state.get('stratified', (0, 0))[1]}
    outcome = 'error' if done == 0 else ('pass' if state['failed'] == 0 else 'partial')
    R.probe('build/sample', outcome,
            f"{done} of {counts.total} {target} steps in {mins:.1f} min at -j{R.jobs} ({est['stepsPerMinute']:.0f} steps/min; first quarter {est['rateFirstQuarter']:.0f}, "
            f"last quarter {est['rateLastQuarter']:.0f}); {est['compileDone']} compiles averaging {est['meanCompileSeconds']:.1f} s; {state['failed']} failed step(s); "
            f"peak RSS of the build tree {state['peakRss']} MB; out dir {out_bytes / 1e9:.1f} GB", m)
    if done == 0:
        R.probe('build/extrapolation', 'error', 'no step completed, nothing to extrapolate from')
        return
    h = est['hours']
    R.timings['extrapolatedFullBuildSeconds'] = round(h['dirWeighted'] * 3600)
    if est['doneFraction'] > 0:
        R.sizes['extrapolatedOutDirBytes'] = int(out_bytes / est['doneFraction'])
    verdict = 'unverifiable' if est['compileCoverage'] < 0.5 else ('pass' if h['dirWeighted'] <= 6 else 'fail')
    R.probe('build/extrapolation', verdict,
            ('Sample too thin to judge (under half of the compile steps are in sampled directories). ' if verdict == 'unverifiable' else '') +
            f"cold {target} on this machine: {h['dirWeighted']:.1f} h (range {h['low']:.1f} to {h['high']:.1f}) weighting each tool and each compile directory by its mean "
            f".ninja_log duration and dividing by the observed parallelism {est['parallelism']:.2f}; tool-weighted only {h['toolWeighted']:.1f} h; naive steps/min {h['naive']:.1f} h. "
            f"Sample covers {100 * est['doneFraction']:.1f}% of the estimated work; {100 * est['compileCoverage']:.0f}% of compile steps are in directories with {analyze.MIN_DIR_SAMPLES}+ sampled compiles "
            f"({state.get('stratified', (0, 0))[1]} objects came from the random per-directory sample); "
            f"unsampled tools: {', '.join(est['unsampledClasses']) or 'none'}",
            {'hoursDirWeighted': h['dirWeighted'], 'hoursLow': h['low'], 'hoursHigh': h['high'], 'hoursToolWeighted': h['toolWeighted'], 'hoursNaive': h['naive'],
             'parallelism': est['parallelism'], 'doneFractionPct': 100 * est['doneFraction'], 'compileCoveragePct': 100 * est['compileCoverage'],
             'totalStepSeconds': est['totalStepSeconds'], 'sixHourJobsNeeded': h['dirWeighted'] / 5.0})


# ------------------------------------------------------------------ stage 7: caches
def cache_stats(R):
    """Returns (hits, misses, uncacheable, bytes, detail string)."""
    if K['COMPILER_CACHE'] == 'ccache':
        env = dict(E, **R.cache_env)
        d = dict(l.split('\t') for l in out_of([R.cc_wrapper, '--print-stats'], env=env).splitlines() if '\t' in l)
        g = lambda k: int(d.get(k, 0))
        hits, miss = g('direct_cache_hit') + g('preprocessed_cache_hit'), g('cache_miss')
        skip = ('direct_cache_hit', 'preprocessed_cache_hit', 'cache_miss', 'direct_cache_miss', 'preprocessed_cache_miss', 'local_storage_hit', 'local_storage_miss',
                'local_storage_read_hit', 'local_storage_read_miss', 'local_storage_write', 'files_in_cache', 'cache_size_kibibyte', 'stats_updated_timestamp',
                'stats_zeroed_timestamp', 'cleanups_performed', 'remote_storage_hit', 'remote_storage_miss', 'called_for_link', 'primary_storage_hit', 'primary_storage_miss')
        other = {k: int(v) for k, v in d.items() if k not in skip and v.isdigit() and int(v) > 0
                 and not re.search(r'hit|miss|storage|size|files_in_cache|timestamp|cleanups|max_', k)}
        return hits, miss, sum(other.values()), du(R.cache_env['CCACHE_DIR']), ', '.join(f'{k} {v}' for k, v in sorted(other.items(), key=lambda kv: -kv[1])[:6])
    j = read_json_text(out_of([R.cc_wrapper, '--show-stats', '--stats-format=json'], env=dict(E, **R.cache_env)))
    s = (j or {}).get('stats', {})
    tot = lambda v: sum(v.get('counts', {}).values()) if isinstance(v, dict) else int(v or 0)
    nc = s.get('not_cached', {})
    return tot(s.get('cache_hits')), tot(s.get('cache_misses')), sum(nc.values()) + int(s.get('non_cacheable_compilations', 0)) if isinstance(nc, dict) else 0, \
        du(R.cache_env['SCCACHE_DIR']), ', '.join(f'{k} {v}' for k, v in sorted(nc.items(), key=lambda kv: -kv[1])[:6]) if isinstance(nc, dict) else ''


def read_json_text(t):
    try:
        return json.loads(t)
    except Exception:
        return None


def stage_cache(R):
    ensure_env(R)
    siso = os.path.join(R.src, 'third_party/siso/cipd/siso')
    flags = ''
    if os.path.exists(siso):
        try:
            h = subprocess.run([siso, 'ninja', '-help'], capture_output=True, text=True, timeout=30)
            flags = h.stdout + h.stderr
        except Exception:
            pass
    have = [f for f in ('reapi_address', 'reapi_instance', 'local_cache_enable', 'cache_dir') if re.search(r'(?m)^\s+-' + f + r'\b', flags)]
    backend = os.path.exists(os.path.join(R.src, 'build/config/siso/backend_config/backend.star'))
    R.probe('cache/siso-remote', 'unverifiable',
            (f"siso {R.versions.get('siso', '?')} is in the tree; its ninja subcommand has the flags {', '.join('-' + f for f in have)}" if have else
             'siso is not in a tarball tree (CIPD package build/siso, fetched only with BUILD_TOOL=siso)')
            + f"; backend_config/backend.star {'exists' if backend else 'is absent (the tree ships only template.star and google.star)'}. "
            'A shared cache needs a REAPI v2 endpoint (action cache plus CAS) at -reapi_address with -reapi_instance, credentials for CI to write and developers to read, '
            'and a backend.star with platform properties; no backend was started, so nothing was verified.',
            {'sisoPresent': 1 if os.path.exists(siso) else 0, 'reapiFlags': len(have), 'backendStar': 1 if backend else 0})
    if K['COMPILER_CACHE'] == 'none':
        raise Skip('COMPILER_CACHE=none in this variant')
    if not R.cc_wrapper:
        R.probe('cache/compiler-cache', 'error', f"{K['COMPILER_CACHE']} could not be set up; see notes")
        return
    log = getattr(R, 'build_log', None)
    if not log:
        raise Skip('no compile sample to rebuild from')
    h0, m0, u0, size, detail0 = cache_stats(R)
    objs = [(o, d) for o, d in log.compile_outputs() if os.path.exists(os.path.join(R.out, o))][:CACHE_REBUILD_OBJECTS]
    m = {'coldHits': h0, 'coldMisses': m0, 'coldUncacheable': u0, 'cacheBytes': size, 'cacheBytesPerMiss': size / max(1, m0)}
    R.sizes['compilerCacheBytes'] = size
    cold = f"{K['COMPILER_CACHE']} {R.versions.get(K['COMPILER_CACHE'], '')} after the sample: {m0} misses stored, {h0} hits, {u0} uncacheable calls ({detail0 or 'none'}), cache {size / 1e6:.0f} MB"
    if not objs or R.remaining() < 240:
        R.probe('cache/compiler-cache', 'partial' if m0 else 'fail', cold + '; rebuild test not run (no objects or no time left)', m)
        return
    control, ctl = 'n/a', ''
    if K['COMPILER_CACHE'] == 'ccache':
        # Control: the first object's own command, twice, under a ccache with its default configuration.
        try:
            cmd = out_of([ninja(R), '-C', R.out, '-t', 'commands', objs[0][0]], timeout=120, cwd=R.src).splitlines()[-1]
            tmp = os.path.join(R.work, 'ccache-default')
            shutil.rmtree(tmp, ignore_errors=True)
            os.makedirs(tmp)
            for _ in range(2):
                subprocess.run(cmd, shell=True, cwd=R.out, env=dict(E, CCACHE_DIR=tmp), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=300)
            d = dict(l.split('\t') for l in out_of([R.cc_wrapper, '--print-stats'], env=dict(E, CCACHE_DIR=tmp)).splitlines() if '\t' in l)
            shutil.rmtree(tmp, ignore_errors=True)
            dh, dm, dmod = int(d.get('direct_cache_hit', 0)) + int(d.get('preprocessed_cache_hit', 0)), int(d.get('cache_miss', 0)), int(d.get('could_not_use_modules', 0))
            m.update(defaultConfigHits=dh, defaultConfigMisses=dm, defaultConfigCouldNotUseModules=dmod)
            ctl = (f' Control: the same compile run twice under ccache defaults gives {dh} hit(s), {dm} miss(es), could_not_use_modules {dmod}; '
                   'the cache only works with sloppiness=modules and depend_mode=true, which this run sets.')
            control = 'ok'
        except Exception as e:
            ctl = f' Control under default ccache settings failed to run: {e!r}.'
    for o, _ in objs:
        os.remove(os.path.join(R.out, o))
    first = sum(d for _, d in objs) / 1000
    zero = [R.cc_wrapper, '-z'] if K['COMPILER_CACHE'] == 'ccache' else [R.cc_wrapper, '--zero-stats']
    subprocess.run(zero, env=dict(E, **R.cache_env), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    r = R.sh('cache-rebuild', build_cmd(R, [o for o, _ in objs]), min(900, R.remaining() - 120), cwd=R.src, env=R.build_env, stop_sig=signal.SIGINT)
    h1, m1, u1, size1, detail1 = cache_stats(R)
    rebuilt = sum(1 for o, _ in objs if os.path.exists(os.path.join(R.out, o)))
    log.poll()
    again = sum(log.duration_of(o) for o, _ in objs if os.path.exists(os.path.join(R.out, o))) / 1000
    rate = h1 / max(1, h1 + m1 + u1)
    m.update(rebuildObjects=len(objs), rebuilt=rebuilt, rebuildHits=h1, rebuildMisses=m1, rebuildUncacheable=u1, hitRatePct=100 * rate,
             rebuildWallSeconds=r['seconds'], firstBuildStepSeconds=first, rebuildStepSeconds=again, stepSecondsSpeedup=first / max(again, 0.001))
    R.timings['cacheRebuildSeconds'] = r['seconds']
    R.probe('cache/compiler-cache', 'pass' if rate >= 0.9 else ('partial' if rate >= 0.1 else 'fail'),
            cold + f". Deleted {len(objs)} objects and rebuilt them: {h1} hits, {m1} misses, {u1} uncacheable ({detail1 or 'none'}) = {100 * rate:.0f}% hit rate; "
            f"{rebuilt} rebuilt in {r['seconds']:.0f} s wall; their step time went from {first:.0f} s to {again:.0f} s.{ctl} Rust, link and action steps are not covered by cc_wrapper.", m,
            control='failed' if m0 == 0 else control)


# ------------------------------------------------------------------ main
def main():
    R = Run()
    R.cc_wrapper, R.cache_env, R.gadget_obj, R.gn_args, R.env_ready = None, {}, None, [], False
    R.build_env = dict(E)

    def on_signal(signum, _frame):
        R.interrupted = True
        R.note(f'received signal {signum}; stopping the current stage and writing results')
    signal.signal(signal.SIGTERM, on_signal)
    signal.signal(signal.SIGINT, on_signal)
    stages = [('free_disk', stage_free_disk), ('source', stage_source), ('toolchain', stage_toolchain), ('gen', stage_gen),
              ('counts', stage_counts), ('overlay', stage_overlay), ('build', stage_build), ('cache', stage_cache)]
    R.save()
    blocked = None
    for name, fn in stages:
        if ONLY and name not in ONLY:
            R.stage_state[name] = 'not selected by ONLY'
            continue
        if R.interrupted or R.remaining() < 30:
            R.stage_state[name] = 'skipped: interrupted' if R.interrupted else 'skipped: deadline reached'
            continue
        if blocked and name not in ('cache',):
            R.stage_state[name] = f'skipped: stage {blocked} failed'
            continue
        t0, f0 = time.time(), free_bytes(R.work)
        print(f'\n=== stage {name} (t+{t0 - R.t0:.0f} s, {R.remaining() / 60:.0f} min to deadline, {f0 / 1e9:.1f} GB free)', flush=True)
        try:
            fn(R)
            R.stage_state[name] = 'ok'
        except Skip as e:
            R.stage_state[name] = f'skipped: {e}'
        except Exception as e:
            R.stage_state[name] = f'error: {e}'[:300]
            R.note(f'stage {name} failed: {e}'[:400])
            traceback.print_exc()
            if name in ('source', 'toolchain', 'gen'):
                blocked = name
        secs = round(time.time() - t0, 1)
        R.timings[f'stage_{name}Seconds'] = secs
        R.progress(stage=name, status=R.stage_state[name], seconds=secs, freeBytes=free_bytes(R.work), diskUsedDeltaBytes=f0 - free_bytes(R.work))
        print(f'=== stage {name}: {R.stage_state[name]} in {secs} s', flush=True)
        R.save()
    if R.source_ok:
        R.sizes['workDirBytes'] = R.src_bytes + du(os.path.join(R.src, 'out')) + du(os.path.join(R.work, 'ccache'))
    if R.gn_args:
        R.note('args.gn: ' + '; '.join(R.gn_args))
    if knob('CLEAN_WORK', '') == '1':
        for d in ('src', 'dl', 'ccache', 'sccache-cache', 'depot_tools', 'src.unpack'):
            shutil.rmtree(os.path.join(R.work, d), ignore_errors=True)
        R.note('CLEAN_WORK=1: removed src, dl and caches from the work dir')
    R.save(final=True)
    R.progress(stage='done', sourceOk=R.source_ok)
    return 0 if R.source_ok else 2


if __name__ == '__main__':
    sys.exit(main())
