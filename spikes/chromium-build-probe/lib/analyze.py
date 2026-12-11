"""Step classification, .ninja_log reading and the full-build extrapolation for chromium-build-probe."""
import hashlib, os, random, re, subprocess

COMPILE = ('cxx', 'cc', 'asm')
MIN_DIR_SAMPLES = 5  # compiles a directory needs before its own mean is used
RE_CLANG = re.compile(r'\s*(?:\S+\s+)?\S*/bin/clang(\+\+)? ')
RE_OUT = re.compile(r' -o (\S+)$')
RE_SRC = re.compile(r' -c (\S+) -o \S+$')
RE_RUST_RULE = re.compile(r'(^|_)rust_(bin|rlib|macro|dylib|cdylib|staticlib)$')


def classify(cmd):
    """Tool class of one command line printed by `ninja -t commands` for a GN-generated Chromium build."""
    if cmd.startswith('touch '):
        return 'stamp'
    if cmd.startswith('ln -f '):
        return 'copy'
    head = cmd[:600]
    if 'rustc_wrapper.py' in head:
        return 'rust'
    if 'gcc_solink_wrapper.py' in head:
        return 'solink'
    if 'gcc_link_wrapper.py' in head:
        return 'solink' if ' -shared ' in cmd else 'link'
    if head.startswith('rm -f ') and 'llvm-ar' in head:
        return 'alink'
    m = RE_CLANG.match(head)
    if m:
        if ' -emit-module ' in cmd:
            return 'cxx_module'
        s = RE_SRC.search(cmd)
        if s:
            if s.group(1).endswith(('.S', '.s', '.asm')):
                return 'asm'
            return 'cxx' if m.group(1) else 'cc'
    return 'action'


def coarse(rule):
    """Tool class of a ninja rule name as printed by `ninja -t targets all`."""
    if rule.endswith('__rule'):
        return 'action'
    if RE_RUST_RULE.search(rule):
        return 'rust'
    for suf, c in (('cxx_module', 'cxx_module'), ('solink_module', 'solink'), ('solink', 'solink'), ('alink', 'alink'), ('link', 'link'),
                   ('stamp', 'stamp'), ('copy', 'copy'), ('cxx', 'cxx'), ('asm', 'asm'), ('cc', 'cc')):
        if rule == suf or rule.endswith('_' + suf):
            return c
    return 'action'


def dir_key(out):
    """obj/third_party/blink/renderer/core/x.o -> third_party/blink; obj/content/browser/x.o -> content."""
    i = out.find('obj/')
    p = out[i + 4:].split('/') if i >= 0 else out.split('/')
    if p[0] == 'third_party' and len(p) > 2:
        return 'third_party/' + p[1]
    return p[0]


class Counts:
    def __init__(self, keep_hashes=True):
        self.total, self.classes, self.dirs, self.hashes, self.by_source, self.seconds, self.outs = 0, {}, {}, set(), {}, 0.0, {}

    def add(self, cmd):
        if not cmd:
            return
        c = classify(cmd)
        self.total += 1
        self.classes[c] = self.classes.get(c, 0) + 1
        self.hashes.add(hashlib.blake2b(cmd.encode(), digest_size=8).digest())
        if c in COMPILE:
            m = RE_OUT.search(cmd)
            if m:
                d = dir_key(m.group(1))
                self.dirs[d] = self.dirs.get(d, 0) + 1
                self.outs.setdefault(d, []).append(m.group(1))
                if '/gadget/' in cmd[-400:]:
                    s = RE_SRC.search(cmd)
                    self.by_source[os.path.basename(s.group(1))] = m.group(1)

    def output_of(self, source_basename):
        return self.by_source.get(source_basename)

    def stratified(self, percent, seed=159):
        """A random sample of compile outputs: percent of every directory, at least 1 (3 for directories of 20+)."""
        rng, picks = random.Random(seed), []
        for d in sorted(self.outs):
            outs = self.outs[d]
            k = max(3 if len(outs) >= 20 else 1, round(len(outs) * percent / 100))
            picks += rng.sample(outs, min(k, len(outs)))
        return picks

    def compile_total(self):
        return sum(self.classes.get(c, 0) for c in COMPILE)

    def metrics(self):
        g = self.classes.get
        return {'total': self.total, 'cxx': g('cxx', 0), 'cc': g('cc', 0), 'asm': g('asm', 0), 'cxxModule': g('cxx_module', 0), 'rust': g('rust', 0),
                'link': g('link', 0), 'solink': g('solink', 0), 'alink': g('alink', 0), 'action': g('action', 0), 'stamp': g('stamp', 0), 'copy': g('copy', 0)}

    def summary(self):
        m = self.metrics()
        return (f"cxx {m['cxx']}, cc {m['cc']}, asm {m['asm']}, clang modules {m['cxxModule']}, rust {m['rust']}, "
                f"link {m['link'] + m['solink'] + m['alink']} (solink {m['solink']}, exe {m['link']}, alink {m['alink']}), "
                f"action {m['action']}, stamp {m['stamp']}, copy {m['copy']}")


class NinjaLog:
    """Incremental reader of .ninja_log. One edge per command hash; duration is end minus start in ms."""

    def __init__(self, path):
        self.path, self.off, self.edges, self.first_out, self.by_out, self.base = path, 0, {}, {}, {}, None

    def poll(self):
        """Reads new lines. Returns the number of edges finished since the first poll."""
        try:
            size = os.path.getsize(self.path)
        except OSError:
            if self.base is None:
                self.base = 0
            return 0
        if size < self.off:  # ninja recompacted the log
            self.off = 0
        with open(self.path, 'rb') as f:
            f.seek(self.off)
            data = f.read()
        end = data.rfind(b'\n') + 1
        for line in data[:end].decode('utf-8', 'replace').split('\n'):
            p = line.split('\t')
            if len(p) != 5:
                continue
            try:
                dur = int(p[1]) - int(p[0])
            except ValueError:
                continue
            self.edges[p[4]] = max(dur, 0)
            self.first_out.setdefault(p[4], p[3])
            self.by_out[p[3]] = p[4]
        self.off += end
        if self.base is None:
            self.base = len(self.edges)
        return len(self.edges) - self.base

    def outputs(self):
        return set(self.first_out.values())

    def compile_outputs(self):
        return [(o, self.edges[h]) for o, h in self.by_out.items() if o.endswith('.o')]

    def duration_of(self, out):
        return self.edges.get(self.by_out.get(out), 0)


def rule_table(cmd, cwd, wanted):
    """output -> tool class for the outputs in wanted, from `ninja -t targets all`."""
    table = {}
    try:
        p = subprocess.Popen(cmd, cwd=cwd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        for raw in p.stdout:
            out, _, rule = raw.decode('utf-8', 'replace').rstrip('\n').rpartition(': ')
            if out in wanted:
                table[out] = coarse(rule)
        p.wait()
    except Exception as e:
        print(f'[analyze] rule table failed: {e!r}', flush=True)
    return table


def _at(timeline, t):
    """Steps done at time t (seconds), interpolated between the per-minute samples."""
    prev = (0, 0)
    for ts, d in timeline:
        if ts >= t:
            span = ts - prev[0]
            return d if span <= 0 else prev[1] + (d - prev[1]) * (t - prev[0]) / span
        prev = (ts, d)
    return prev[1]


def extrapolate(counts, log, rules, wall, timeline):
    """Full-build estimate for the target described by counts from the edges finished so far.

    Early steps are cheap (stamps, copies, generators); late ones are compiles and links. So the
    estimate is not steps/minute: every tool class, and every compile directory, is weighted by
    the mean duration its finished steps have in .ninja_log, and the total step time is divided
    by the parallelism the sample actually reached (sum of step durations / wall time).
    """
    cls, dirs, tot_ms = {}, {}, 0
    for h, dur in log.edges.items():
        out = log.first_out[h]
        c = rules.get(out) or ('cxx' if out.endswith('.o') else 'action')
        if c in COMPILE:
            c = 'compile'
            d = dirs.setdefault(dir_key(out), [0, 0])
            d[0] += 1
            d[1] += dur
        e = cls.setdefault(c, [0, 0])
        e[0] += 1
        e[1] += dur
        tot_ms += dur
    n_all = len(log.edges)
    done = n_all - (log.base or 0)
    wall = max(wall, 1e-3)
    res = {'edgesDone': done, 'edgesInLog': n_all, 'stepsPerMinute': done / (wall / 60), 'rateFirstQuarter': 0.0, 'rateLastQuarter': 0.0,
           'parallelism': 0.0, 'compileDone': cls.get('compile', [0, 0])[0], 'meanCompileSeconds': 0.0, 'doneFraction': 0.0, 'compileCoverage': 0.0,
           'unsampledClasses': [], 'totalStepSeconds': 0.0, 'hours': {'naive': 0.0, 'toolWeighted': 0.0, 'dirWeighted': 0.0, 'low': 0.0, 'high': 0.0},
           'classMeansSeconds': {}, 'dirMeansSeconds': {}}
    if timeline:
        end = timeline[-1][0] or wall
        q = end / 4
        res['rateFirstQuarter'] = _at(timeline, q) / (q / 60)
        res['rateLastQuarter'] = (timeline[-1][1] - _at(timeline, end - q)) / (q / 60)
    if not n_all or not done:
        return res
    mean_all = tot_ms / n_all
    # Parallelism from the log would count prior runs too; scale the step time to this run's share of edges.
    par = max((tot_ms * done / n_all) / 1000 / wall, 0.05)
    need = dict(counts.classes)
    need['compile'] = sum(need.pop(k, 0) for k in COMPILE)
    mean = lambda c: cls[c][1] / cls[c][0] if cls.get(c, [0])[0] else None
    res['unsampledClasses'] = sorted(c for c, n in need.items() if n and mean(c) is None)
    tool_ms = sum(n * (mean(c) if mean(c) is not None else mean_all) for c, n in need.items())
    cm = mean('compile') if mean('compile') is not None else mean_all
    good = {d: s / n for d, (n, s) in dirs.items() if n >= MIN_DIR_SAMPLES}
    lo_m, hi_m = (min(good.values()), max(good.values())) if good else (cm, cm)
    mid = lo = hi = covered = 0
    for d, n in counts.dirs.items():
        if d in good:
            mid, lo, hi, covered = mid + n * good[d], lo + n * good[d], hi + n * good[d], covered + n
        else:
            mid, lo, hi = mid + n * cm, lo + n * min(cm, lo_m), hi + n * max(cm, hi_m)
    rest = max(0, need['compile'] - sum(counts.dirs.values())) * cm
    other = tool_ms - need['compile'] * cm
    hours = lambda ms: ms / 1000 / par / 3600
    total_mid = other + mid + rest
    res.update(parallelism=par, meanCompileSeconds=cm / 1000 if cls.get('compile') else 0.0,
               doneFraction=min(1.0, (tot_ms * done / n_all) / max(total_mid, 1)), compileCoverage=covered / max(1, need['compile']),
               totalStepSeconds=total_mid / 1000,
               hours={'naive': wall * counts.total / done / 3600, 'toolWeighted': hours(tool_ms), 'dirWeighted': hours(total_mid),
                      'low': hours(other + lo + rest), 'high': hours(other + hi + rest)},
               classMeansSeconds={c: round(s / n / 1000, 3) for c, (n, s) in cls.items()}, classSamples={c: n for c, (n, s) in cls.items()},
               classNeeded=need, dirMeansSeconds={d: round(s / n / 1000, 2) for d, (n, s) in sorted(dirs.items(), key=lambda kv: -kv[1][0])},
               dirSamples={d: n for d, (n, s) in dirs.items()})
    return res
