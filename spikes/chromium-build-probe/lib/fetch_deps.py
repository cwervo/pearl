#!/usr/bin/env python3
"""Fetch the Linux x64 toolchain pieces a Chromium tarball leaves out.

Official tarballs (the -lite one in particular) ship no clang, Rust toolchain, sysroot, node
binary or hermetic python. In a gclient checkout those arrive as `dep_type: gcs` and
`dep_type: cipd` entries in DEPS. This script reads the same DEPS file and downloads the same
objects (same bucket, same sha256, same CIPD version), so a tarball tree ends up with what
`gclient sync` would have placed there, without depot_tools.

  fetch_deps.py --src <chromium/src> --dl <download dir> --out <json> [--only a,b] [--keys k1,k2] [--keep]

--keys takes raw DEPS keys (src/third_party/test_fonts/test_fonts): any other gcs or cipd dep the
build turns out to need. The driver finds those by asking ninja which source inputs are missing.

Writes one JSON document to --out: per dep the bytes downloaded, seconds, and bytes on disk.
Exit 0 when every requested required dep is in place, 1 otherwise (the JSON is written either way).
"""
import argparse, hashlib, json, os, subprocess, sys, tarfile, time, zipfile

GCS_HOST = 'https://commondatastorage.googleapis.com'
CIPD_HOST = 'https://chrome-infra-packages.appspot.com'

# name -> (kind, DEPS key, proof file relative to the dep dir, required)
DEPS_WANTED = {
    'clang': ('gcs', 'src/third_party/llvm-build/Release+Asserts', 'bin/clang', True),
    'rust': ('gcs', 'src/third_party/rust-toolchain', 'bin/rustc', True),
    'sysroot': ('gcs', 'src/build/linux/debian_bullseye_amd64-sysroot', 'usr/include/stdio.h', True),
    'node': ('gcs', 'src/third_party/node/linux', 'node-linux-x64/bin/node', True),
    # //.gn pins script_executable to this interpreter; -lite tarballs purge it.
    'python': ('cipd', 'src/third_party/cpython3/host', 'bin/python3', True),
    # Present in tarballs already; fetched only when missing.
    'node_modules': ('gcs', 'src/third_party/node/node_modules', 'typescript/package.json', False),
    'gn': ('cipd', 'src/buildtools/linux64', 'gn', False),
    'ninja': ('cipd', 'src/third_party/ninja', 'ninja', False),
    # Only on request (--only siso): the build tool the SPEC plans to use.
    'siso': ('cipd', 'src/third_party/siso/cipd', 'siso', False),
}
DEFAULT = ['clang', 'rust', 'sysroot', 'node', 'python', 'node_modules', 'gn', 'ninja']


class _Vars(dict):
    """Namespace for DEPS conditions: unknown names are False, like gclient's unset vars."""
    def __missing__(self, key):
        return False


def load_deps(path):
    class Str(str):
        pass
    g = {'Var': lambda n: '{' + n + '}', 'Str': Str}
    with open(path, encoding='utf-8') as f:
        exec(compile(f.read(), path, 'exec'), g)  # DEPS is Python by design
    return g.get('deps', {}), g.get('vars', {})


def cond_true(cond, ns):
    if cond is None:
        return True
    try:
        return bool(eval(cond, {'__builtins__': {}}, ns))
    except Exception as e:  # an expression we cannot evaluate: be conservative, skip it
        print(f'  ! cannot evaluate condition {cond!r}: {e}', file=sys.stderr)
        return False


def sha256_of(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()


def du_bytes(path):
    total = 0
    for root, _dirs, files in os.walk(path):
        for n in files:
            try:
                total += os.lstat(os.path.join(root, n)).st_size
            except OSError:
                pass
    return total


def fetch(url, dest, timeout):
    cmd = ['curl', '-fsSL', '--retry', '4', '--retry-delay', '5', '--connect-timeout', '30',
           '--max-time', str(timeout), '-o', dest, url]
    return subprocess.run(cmd).returncode


def unzip_to(path, dest_dir):
    """Extract a CIPD package keeping exec bits and symlinks."""
    if subprocess.run(['sh', '-c', 'command -v unzip >/dev/null']).returncode == 0:
        return subprocess.run(['unzip', '-q', '-o', path, '-d', dest_dir, '-x', '.cipdpkg/*']).returncode
    with zipfile.ZipFile(path) as z:
        for info in z.infolist():
            if info.filename.startswith('.cipdpkg/'):
                continue
            mode = (info.external_attr >> 16) & 0xFFFF
            target = os.path.join(dest_dir, info.filename)
            if (mode & 0o170000) == 0o120000:  # symlink
                os.makedirs(os.path.dirname(target), exist_ok=True)
                if os.path.lexists(target):
                    os.remove(target)
                os.symlink(z.read(info).decode(), target)
                continue
            z.extract(info, dest_dir)
            if mode and not info.is_dir():
                os.chmod(target, mode & 0o777)
    return 0


def do_gcs(name, dep, dest_dir, ns, args, rec):
    ok = True
    for obj in dep['objects']:
        if not cond_true(obj.get('condition'), ns):
            continue
        url = f"{GCS_HOST}/{dep['bucket']}/{obj['object_name']}"
        fname = obj.get('output_file') or obj['object_name'].replace('/', '_')
        tmp = os.path.join(args.dl, f"{name.replace('/', '_')}-{fname.replace('/', '_')}")
        print(f'[deps] {name}: {url} ({obj.get("size_bytes", "?")} bytes)', flush=True)
        rc = fetch(url, tmp, args.timeout)
        if rc != 0:
            ok = False
            rec['objects'].append({'object': obj['object_name'], 'error': f'curl exit {rc}'})
            continue
        size = os.path.getsize(tmp)
        if obj.get('sha256sum') and sha256_of(tmp) != obj['sha256sum']:
            ok = False
            rec['objects'].append({'object': obj['object_name'], 'error': 'sha256 mismatch'})
            os.remove(tmp)
            continue
        rec['bytesDownloaded'] += size
        rec['objects'].append({'object': obj['object_name'], 'bytes': size, 'sha256': 'ok'})
        if tarfile.is_tarfile(tmp):
            # GNU tar is far faster than the tarfile module on .tar.xz and keeps symlinks.
            rc = subprocess.run(['tar', '-xf', tmp, '-C', dest_dir]).returncode
            if rc != 0:
                ok = False
                rec['objects'][-1]['error'] = f'tar exit {rc}'
        else:
            os.replace(tmp, os.path.join(dest_dir, fname))
            tmp = None
        if tmp and not args.keep and os.path.exists(tmp):
            os.remove(tmp)
    return ok


def do_cipd(name, dep, dest_dir, dvars, args, rec):
    ok = True
    for pkg in dep['packages']:
        package = pkg['package'].format(**dvars).replace('${platform}', 'linux-amd64').replace('${arch}', 'amd64')
        version = pkg['version'].format(**dvars)
        url = f'{CIPD_HOST}/dl/{package}/+/{version}'
        tmp = os.path.join(args.dl, f"{name.replace('/', '_')}-cipd.zip")
        print(f'[deps] {name}: {url}', flush=True)
        rc = fetch(url, tmp, args.timeout)
        if rc != 0 or not zipfile.is_zipfile(tmp):
            ok = False
            rec['objects'].append({'object': f'{package}@{version}', 'error': f'curl exit {rc} or not a zip'})
            continue
        size = os.path.getsize(tmp)
        rec['bytesDownloaded'] += size
        # CIPD's /dl/ endpoint resolves the version to an instance id (the sha256 of the zip)
        # server-side; record the digest so two runs can be compared.
        rec['objects'].append({'object': f'{package}@{version}', 'bytes': size, 'sha256': sha256_of(tmp)})
        rc = unzip_to(tmp, dest_dir)
        if rc != 0:
            ok = False
            rec['objects'][-1]['error'] = f'unzip exit {rc}'
        if not args.keep:
            os.remove(tmp)
    return ok


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--src', required=True)
    ap.add_argument('--dl', required=True)
    ap.add_argument('--out', required=True)
    ap.add_argument('--only', default='')
    ap.add_argument('--keys', default='', help='extra DEPS keys to fetch, comma separated')
    ap.add_argument('--keep', action='store_true', help='keep downloaded archives')
    ap.add_argument('--timeout', type=int, default=900)
    args = ap.parse_args()

    deps, dvars = load_deps(os.path.join(args.src, 'DEPS'))
    ns = _Vars(dvars)
    ns.update(host_os='linux', host_cpu='x64', checkout_linux=True, checkout_x64=True,
              non_git_source=True)
    keys = [k for k in args.keys.split(',') if k]
    names = [n for n in args.only.split(',') if n] or ([] if keys else list(DEFAULT))
    for key in keys:
        dep = deps.get(key)
        DEPS_WANTED[key] = (dep.get('dep_type') if isinstance(dep, dict) else None, key, None, True)
        names.append(key)
    os.makedirs(args.dl, exist_ok=True)
    report = {'deps': {}, 'ok': True}

    for name in names:
        kind, key, proof_rel, required = DEPS_WANTED[name]
        rec = {'kind': kind, 'path': key, 'status': 'missing-in-DEPS', 'bytesDownloaded': 0,
               'seconds': 0.0, 'bytesOnDisk': 0, 'objects': []}
        report['deps'][name] = rec
        dest_dir = os.path.join(args.src, key[len('src/'):])
        proof = os.path.join(dest_dir, proof_rel) if proof_rel else dest_dir
        in_place = lambda: os.path.exists(proof) and (proof_rel or bool(os.listdir(dest_dir)))
        if in_place():
            rec.update(status='present', bytesOnDisk=du_bytes(dest_dir))
            print(f'[deps] {name}: already present')
            continue
        dep = deps.get(key)
        if not isinstance(dep, dict) or dep.get('dep_type') != kind:
            report['ok'] = report['ok'] and not required
            print(f'[deps] {name}: no {kind} dep {key} in DEPS', file=sys.stderr)
            continue
        if not cond_true(dep.get('condition'), ns):
            rec['status'] = 'condition-false'
            report['ok'] = report['ok'] and not required
            continue
        os.makedirs(dest_dir, exist_ok=True)
        t0 = time.time()
        try:
            ok = do_gcs(name, dep, dest_dir, ns, args, rec) if kind == 'gcs' \
                else do_cipd(name, dep, dest_dir, dvars, args, rec)
        except Exception as e:  # keep going: the other deps are still worth measuring
            ok = False
            rec['objects'].append({'error': repr(e)})
        rec['seconds'] = round(time.time() - t0, 2)
        rec['bytesOnDisk'] = du_bytes(dest_dir)
        if ok and in_place():
            rec['status'] = 'fetched'
        else:
            rec['status'] = 'failed'
            report['ok'] = report['ok'] and not required
        print(f"[deps] {name}: {rec['status']} {rec['bytesDownloaded']} bytes in {rec['seconds']} s, "
              f"{rec['bytesOnDisk']} bytes on disk", flush=True)

    with open(args.out, 'w') as f:
        json.dump(report, f, indent=1)
    return 0 if report['ok'] else 1


if __name__ == '__main__':
    sys.exit(main())
