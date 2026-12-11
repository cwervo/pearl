// Orchestrates the gpui-headless spike: builds, cargo test (no display), Xvfb probes. Called by run.sh.
// Every outcome below is computed from what the Rust code printed or what the framebuffer held.
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import zlib from 'node:zlib';
import { spawn, spawnSync } from 'node:child_process';

const here = import.meta.dirname, root = path.resolve(here, '../..'), app = path.join(here, 'app');
const out = process.env.OUT_DIR, work = process.env.WORK, logs = path.join(out, 'logs');
fs.mkdirSync(logs, { recursive: true });
const E = process.env, started = new Date(), sleep = ms => new Promise(r => setTimeout(r, ms));
const BUILDS = E.BUILDS.split(','), COLD = E.COLD === '1';
const variant = { RUST_TOOLCHAIN: E.RUST_TOOLCHAIN, APP_FEATURES: E.APP_FEATURES, PROFILE: E.PROFILE, BUILDS: E.BUILDS, COLD: E.COLD,
  DEV_DEBUG: E.DEV_DEBUG ?? '', FRAMES: E.FRAMES, WAYLAND: E.WAYLAND, REPEAT_INDEX: E.REPEAT_INDEX ?? '1' };
const budget = JSON.parse(fs.readFileSync(path.join(root, 'budgets.json'), 'utf8')).build.kernelIncrementalSeconds;
const probes = [], timings = {}, sizes = {}, notes = [], versions = {}, env = {
  ci: E.CI === 'true', os: `${os.type()} ${os.release()}`, image: E.ImageOS ?? '', cpus: os.cpus().length,
  cpuModel: os.cpus()[0]?.model ?? 'unknown', memGb: Math.round(os.totalmem() / 2 ** 30), cargoJobs: Number(E.CARGO_BUILD_JOBS), gpu: 'unknown' };
const save = () => { if (probes.length) fs.writeFileSync(path.join(out, 'results.json'), JSON.stringify({ spike: 'gpui-headless', variant, env, versions,
  startedAt: started.toISOString(), durationSeconds: Math.round((Date.now() - started) / 1000), probes, timings, sizes, notes }, null, 1)); };
const probe = p => { probes.push({ requirement: null, control: 'n/a', effort: 'n/a', runtime_swappable: null, ...p, evidence: String(p.evidence || 'no evidence recorded').slice(0, 1500) }); save();
  console.log(`[${p.outcome}] ${p.id}: ${String(p.evidence).slice(0, 220)}`); };
const guard = async (id, topic, question, fn) => { try { await fn(); } catch (e) { probe({ id, topic, question, outcome: 'error', evidence: String(e?.stack ?? e).slice(0, 600) }); } };
const children = new Set();
const killAll = () => { for (const c of children) { try { c.kill('SIGKILL'); } catch {} } };
process.on('exit', killAll); for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => { save(); killAll(); process.exit(1); });

// ------------------------------------------------------------------------------------------------ cargo
const targetDir = COLD ? path.join(work, 'target-cold') : path.join(app, 'target');
if (COLD) fs.rmSync(targetDir, { recursive: true, force: true });
const cargoEnv = { ...E, CARGO_TARGET_DIR: targetDir, CARGO_TERM_COLOR: 'never', ...(E.DEV_DEBUG ? { CARGO_PROFILE_DEV_DEBUG: E.DEV_DEBUG } : {}) };
delete cargoEnv.PEARL_SPIKE_MARKER;
const features = ['--no-default-features', '--features', E.APP_FEATURES];
function cargo(name, args, extra = {}) {
  const log = path.join(logs, name + '.log'), fd = fs.openSync(log, 'w'), t0 = Date.now();
  const r = spawnSync('cargo', args, { cwd: app, env: { ...cargoEnv, ...extra }, stdio: ['ignore', fd, fd], timeout: 4 * 3600e3 });
  fs.closeSync(fd);
  const text = fs.readFileSync(log, 'utf8');
  return { ok: r.status === 0, seconds: +((Date.now() - t0) / 1000).toFixed(1), compiled: (text.match(/^\s*Compiling /gm) ?? []).length, text, tail: text.trim().split('\n').slice(-6).join(' | ').slice(0, 500) };
}
const binOf = profile => path.join(targetDir, profile, 'pearl-gpui-spike');
const sizeOf = f => { try { return fs.statSync(f).size; } catch { return 0; } };
const lock = fs.existsSync(path.join(app, 'Cargo.lock')) ? fs.readFileSync(path.join(app, 'Cargo.lock'), 'utf8') : '';
const locked = name => lock.match(new RegExp(`name = "${name}"\\nversion = "([^"]+)"`))?.[1] ?? 'unknown';

// ------------------------------------------------------------------------------------------------ the app as a child process
function launch(bin, args, extraEnv) {
  const childEnv = { ...E, XDG_RUNTIME_DIR: xdgDir(), ...extraEnv }; for (const k of Object.keys(childEnv)) if (childEnv[k] === undefined) delete childEnv[k];
  const child = spawn(bin, args, { env: childEnv, stdio: ['pipe', 'pipe', 'pipe'] }); children.add(child);
  const events = [], waiters = new Set(); let buf = '', stderr = '';
  const wake = () => { for (const w of [...waiters]) w(); };
  child.stdout.on('data', d => { buf += d; for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) { try { events.push(JSON.parse(buf.slice(0, i))); } catch {} } wake(); });
  child.stderr.on('data', d => { stderr = (stderr + d).slice(-3000); }); child.stdin.on('error', () => {});
  const exited = new Promise(r => child.on('exit', () => { children.delete(child); wake(); r(); }));
  const waitFor = (pred, ms, from = 0) => new Promise(resolve => {
    const done = v => { clearTimeout(timer); waiters.delete(check); resolve(v); };
    const check = () => { const e = events.slice(from).find(pred); if (e) done(e); else if (child.exitCode !== null || child.signalCode) done(null); };
    const timer = setTimeout(() => done(null), ms); waiters.add(check); check();
  });
  const send = line => child.stdin.write(line + '\n');
  const ask = async (line, event, ms = 8000) => { const from = events.length; send(line); return waitFor(e => e.event === event, ms, from); };
  const stop = async () => { try { child.stdin.end('quit\n'); } catch {} await Promise.race([exited, sleep(4000)]); if (child.exitCode === null && !child.signalCode) { child.kill('SIGKILL'); await exited; } };
  return { events, waitFor, send, ask, stop, count: name => events.filter(e => e.event === name).length, stderr: () => stderr.replace(/\s+/g, ' ').slice(-400) };
}
let xdg; const xdgDir = () => { if (!xdg) { xdg = fs.mkdtempSync(path.join(os.tmpdir(), 'pearl-gpui-xdg-')); fs.chmodSync(xdg, 0o700); } return xdg; };

// ------------------------------------------------------------------------------------------------ Xvfb, screenshots, XTEST
async function startXvfb() {
  for (let d = 90; d <= 140; d++) {
    if (fs.existsSync(`/tmp/.X11-unix/X${d}`) || fs.existsSync(`/tmp/.X${d}-lock`)) continue;
    const fbdir = fs.mkdtempSync(path.join(work, 'fb-'));
    const child = spawn('Xvfb', [`:${d}`, '-screen', '0', '1280x800x24', '-fbdir', fbdir, '-nolisten', 'tcp'], { stdio: 'ignore' }); children.add(child);
    child.on('exit', () => children.delete(child));
    for (let i = 0; i < 60 && !fs.existsSync(`/tmp/.X11-unix/X${d}`) && child.exitCode === null; i++) await sleep(100);
    if (child.exitCode === null && fs.existsSync(`/tmp/.X11-unix/X${d}`)) { await sleep(300);
      return { display: `:${d}`, fb: path.join(fbdir, 'Xvfb_screen0'), stop: async () => { child.kill('SIGTERM'); await sleep(300); fs.rmSync(fbdir, { recursive: true, force: true }); } }; }
    try { child.kill('SIGKILL'); } catch {} fs.rmSync(fbdir, { recursive: true, force: true });
  }
  throw new Error('no free X display between :90 and :140');
}
// Xvfb -fbdir keeps the screen in an XWD file: a big-endian header, the colour map, then 32-bit pixels.
function shot(x) {
  const b = fs.readFileSync(x.fb), u = i => b.readUInt32BE(i * 4), w = u(4), h = u(5), lsb = u(7) === 0, bpl = u(12), data = u(0) + u(19) * 12;
  if (u(11) !== 32 || u(14) !== 0xff0000) throw new Error(`unexpected framebuffer format: ${u(11)} bpp, red mask ${u(14).toString(16)}`);
  const at = (px, py) => { const o = data + py * bpl + px * 4, v = lsb ? b.readUInt32LE(o) : b.readUInt32BE(o); return [(v >> 16) & 255, (v >> 8) & 255, v & 255]; };
  return { w, h, at, png: () => {
    const raw = Buffer.alloc((w * 3 + 1) * h); for (let y = 0; y < h; y++) for (let x2 = 0; x2 < w; x2++) raw.set(at(x2, y), y * (w * 3 + 1) + 1 + x2 * 3);
    const chunk = (type, d) => { const td = Buffer.concat([Buffer.from(type), d]), len = Buffer.alloc(4), crc = Buffer.alloc(4); len.writeUInt32BE(d.length); crc.writeUInt32BE(zlib.crc32(td)); return Buffer.concat([len, td, crc]); };
    const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
    return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]); } };
}
const near = (a, b) => a.every((v, i) => Math.abs(v - b[i]) <= 2), hex = c => [(c >> 16) & 255, (c >> 8) & 255, c & 255];
// The same constants as app/src/kernel.rs: [x, y, colour] of a point inside each painted rectangle.
const C = { TRUSTED: 0x00c864, APPROVE: 0x0050ff, REJECT: 0xff3200, INDICATOR: 0xffd200, ATTACKER: 0xff00ff, SHELL: 0x6400c8, A: 0xc86400, B: 0x00a0c8 };
const POINTS = { shell: [420, 70, C.SHELL], 'gadget-a': [320, 470, C.A], 'gadget-b': [960, 470, C.B], trusted: [1270, 130, C.TRUSTED], approve: [950, 90, C.APPROVE], reject: [1160, 90, C.REJECT], indicator: [875, 30, C.INDICATOR] };
const checkPoints = s => Object.entries(POINTS).map(([name, [px, py, c]]) => ({ name, got: s.at(px, py), ok: near(s.at(px, py), hex(c)) }));
const until = async (fn, ms) => { const end = Date.now() + ms; for (;;) { const v = fn(); if (v || Date.now() > end) return v; await sleep(100); } };
const xclick = (x, px, py) => spawnSync('xdotool', ['mousemove', String(px), String(py), 'click', '1'], { env: { ...E, DISPLAY: x.display }, encoding: 'utf8' });
const rgb = a => '#' + a.map(v => v.toString(16).padStart(2, '0')).join('');

// ================================================================================================ builds
versions.rustc = spawnSync('rustc', ['--version'], { encoding: 'utf8' }).stdout?.trim() ?? 'unknown';
versions.node = process.version;
let debugOk = false, releaseOk = false, testsOk = false;
await guard('build/dependencies', 'build', 'Does a standalone gpui 0.3.0 app resolve from crates.io with a small, documented set of direct dependencies?', async () => {
  const t = cargo('tree', ['tree', '--prefix', 'none', '-e', 'normal,build', ...features]);
  const lockNow = fs.readFileSync(path.join(app, 'Cargo.lock'), 'utf8');
  for (const n of ['gpui', 'gpui_platform', 'gpui_platform_linux', 'gpui_renderer_wgpu', 'wgpu', 'cosmic-text', 'taffy']) versions[n] = lockNow.match(new RegExp(`name = "${n}"\\nversion = "([^"]+)"`))?.[1] ?? 'absent';
  const crates = [...new Set(t.text.split('\n').map(l => l.match(/^([A-Za-z0-9_-]+) v(\S+)/)).filter(Boolean).map(m => `${m[1]}-${m[2]}`))];
  // Highest rust-version any crate in the Linux build declares, read from the unpacked sources.
  const reg = path.join(E.CARGO_HOME ?? path.join(os.homedir(), '.cargo'), 'registry/src'); let min = [0, 0, 0], minBy = '';
  for (const idx of fs.existsSync(reg) ? fs.readdirSync(reg) : []) for (const c of crates) { try { const m = fs.readFileSync(path.join(reg, idx, c, 'Cargo.toml'), 'utf8').match(/^rust-version = "([\d.]+)"/m);
    if (m) { const v = m[1].split('.').map(Number); while (v.length < 3) v.push(0); if (v[0] > min[0] || (v[0] === min[0] && (v[1] > min[1] || (v[1] === min[1] && v[2] > min[2])))) { min = v; minBy = c; } } } catch {} }
  versions.minRustcDeclared = min.join('.');
  const gpuiCrates = crates.filter(c => /^gpui/.test(c)).length;
  probe({ id: 'build/dependencies', topic: 'build', question: 'Does a standalone gpui 0.3.0 app resolve from crates.io with a small, documented set of direct dependencies?',
    outcome: t.ok && crates.length ? 'pass' : 'error', effort: 'config', runtime_swappable: false,
    evidence: t.ok ? `Direct deps: gpui =0.3.0 (default features) and gpui_platform =0.3.0 with features ${E.APP_FEATURES}; the app calls gpui_platform::application(). ${crates.length} crates in the Linux build graph (${gpuiCrates} of them gpui*), wgpu ${versions.wgpu}. Highest declared rust-version: ${versions.minRustcDeclared} (${minBy}); built with ${versions.rustc}. apt to build: ${E.APT_BUILD}; to run and test: ${E.APT_RUN}.` : t.tail,
    metrics: { crates: crates.length, gpuiCrates, lockPackages: (lockNow.match(/^name = /gm) ?? []).length } });
  sizes.cargoLockBytes = lockNow.length;
});

if (BUILDS.includes('debug')) await guard('build/debug', 'build', 'Does the debug build of the gpui kernel stand-in complete?', async () => {
  const b = cargo('build-debug', ['build', ...features]); debugOk = b.ok; const cold = b.compiled > 300;
  timings[cold ? 'buildDebugColdSeconds' : 'buildDebugWarmSeconds'] = b.seconds; sizes.debugBinaryBytes = sizeOf(binOf('debug'));
  probe({ id: 'build/debug', topic: 'build', question: 'Does the debug build of the gpui kernel stand-in complete?', outcome: b.ok ? 'pass' : 'fail', effort: 'builtin', runtime_swappable: false,
    evidence: b.ok ? `${b.seconds} s, ${b.compiled} crates compiled (${cold ? 'cold' : 'warm: target dir reused'}), ${E.CARGO_BUILD_JOBS} jobs; binary ${(sizes.debugBinaryBytes / 1e6).toFixed(0)} MB with debuginfo ${E.DEV_DEBUG || 'full (default)'}.` : b.tail,
    metrics: { seconds: b.seconds, compiled: b.compiled, cold: +cold, binaryBytes: sizes.debugBinaryBytes } });
});

// One constant in the view module changes (through option_env!, so the tree stays clean); cargo rebuilds the app
// crate and relinks. The headless mode of the rebuilt binary must report the new constant: that is the control.
if (debugOk && BUILDS.includes('incremental')) await guard('build/incremental-debug', 'build', 'Is a one-line change in a kernel view rebuilt within the kernel-rebuild budget?', async () => {
  const marker = 'm' + Date.now(), runs = [], seen = [];
  const markerOf = async () => { const k = launch(binOf('debug'), ['headless'], { DISPLAY: undefined, WAYLAND_DISPLAY: undefined }); const r = await k.waitFor(e => e.event === 'ready' || e.event === 'error', 30000); await k.stop(); return r?.snapshot?.marker ?? null; };
  for (const m of [marker, null]) { const b = cargo('build-incremental-' + (m ? 'a' : 'b'), ['build', ...features], m ? { PEARL_SPIKE_MARKER: m } : {}); runs.push(b); seen.push(b.ok ? await markerOf() : null); }
  const noop = cargo('build-noop', ['build', ...features]);
  const ok = runs.every(r => r.ok), control = seen[0] === marker && seen[1] === '0', worst = Math.max(...runs.map(r => r.seconds));
  timings.buildIncrementalDebugSeconds = worst; timings.buildIncrementalDebugSecondSeconds = runs[1].seconds; timings.buildNoopSeconds = noop.seconds;
  probe({ id: 'build/incremental-debug', requirement: 'BUILD-2', topic: 'build', question: `Is a one-line change in a kernel view rebuilt (incremental debug build) within the ${budget} s kernel-rebuild budget?`,
    outcome: !ok ? 'error' : !control ? 'unverifiable' : worst <= budget ? 'pass' : 'fail', control: control ? 'ok' : 'failed', effort: 'builtin', runtime_swappable: false,
    evidence: ok ? `Rebuilds after changing one constant in kernel.rs: ${runs.map(r => r.seconds + ' s').join(', ')} (${runs.map(r => r.compiled).join(', ')} crates recompiled, then link); no-op build ${noop.seconds} s. Budget ${budget} s. Control: the rebuilt binary reported marker ${seen[0]} then ${seen[1]}. ${E.CARGO_BUILD_JOBS} jobs, debuginfo ${E.DEV_DEBUG || 'full'}, shared machine unless CI.` : runs.find(r => !r.ok).tail,
    metrics: { worstSeconds: worst, firstSeconds: runs[0].seconds, secondSeconds: runs[1].seconds, noopSeconds: noop.seconds, budgetSeconds: budget } });
});

if (BUILDS.includes('release')) await guard('build/release', 'build', 'Does the release build complete?', async () => {
  const b = cargo('build-release', ['build', '--release', ...features]); releaseOk = b.ok; const cold = b.compiled > 300;
  timings[cold ? 'buildReleaseColdSeconds' : 'buildReleaseWarmSeconds'] = b.seconds; sizes.releaseBinaryBytes = sizeOf(binOf('release'));
  const stripped = path.join(work, 'stripped-bin'); if (b.ok && spawnSync('strip', ['-o', stripped, binOf('release')]).status === 0) { sizes.releaseBinaryStrippedBytes = sizeOf(stripped); fs.rmSync(stripped, { force: true }); }
  probe({ id: 'build/release', topic: 'build', question: 'Does the release build of the gpui kernel stand-in complete?', outcome: b.ok ? 'pass' : 'fail', effort: 'builtin', runtime_swappable: false,
    evidence: b.ok ? `${b.seconds} s, ${b.compiled} crates compiled (${cold ? 'cold' : 'warm: target dir reused'}); binary ${(sizes.releaseBinaryBytes / 1e6).toFixed(1)} MB, ${((sizes.releaseBinaryStrippedBytes ?? 0) / 1e6).toFixed(1)} MB stripped.` : b.tail,
    metrics: { seconds: b.seconds, compiled: b.compiled, cold: +cold, binaryBytes: sizes.releaseBinaryBytes } });
});
const profile = E.PROFILE === 'release' && releaseOk ? 'release' : 'debug', bin = binOf(profile), haveBin = profile === 'release' ? releaseOk : debugOk || fs.existsSync(bin);
if (profile !== E.PROFILE) notes.push(`PROFILE=${E.PROFILE} was not built; the window probes drove the ${profile} binary`);

// ================================================================================================ cargo test, no display
const T = {}; let testRun = null;
await guard('test/cargo-test', 'build', 'Do the no-display tests build and run under cargo test?', async () => {
  const b = cargo('build-tests', ['test', '--no-run', '--test', 'headless', ...features]);
  timings[b.compiled > 300 ? 'buildTestsColdSeconds' : 'buildTestsSeconds'] = b.seconds;
  if (!b.ok) throw new Error('test build failed: ' + b.tail);
  const file = path.join(out, 'headless.jsonl'); fs.rmSync(file, { force: true });
  testRun = cargo('test-headless', ['test', '--test', 'headless', ...features, '--', '--test-threads=1'], { DISPLAY: '', WAYLAND_DISPLAY: '', PEARL_SPIKE_RESULTS: file, PEARL_SPIKE_OUT: out, XDG_RUNTIME_DIR: xdgDir() });
  testsOk = true; timings.cargoTestSeconds = testRun.seconds;
  if (fs.existsSync(file)) for (const l of fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)) { const r = JSON.parse(l); T[r.id] = r.data; }
  notes.push(`cargo test: ${testRun.text.match(/test result: .*/)?.[0] ?? testRun.tail}; test build ${b.seconds} s (gpui is compiled a second time with test-support, ${b.compiled} crates)`);
});
const noDisplay = d => d?.env && !d.env.DISPLAY && !d.env.WAYLAND_DISPLAY;
const missing = (id, topic, question, requirement = null) => probe({ id, requirement, topic, question, outcome: 'error', evidence: testsOk ? `the test wrote no record: ${testRun?.text.match(/^.*(panicked|FAILED|error).*$/m)?.[0] ?? testRun?.tail}` : 'cargo test did not run (see logs/build-tests.log)' });

{ const d = T['sim-input'], q = 'Can cargo test simulate a click and key presses on a gpui view and assert on its state, with no display server?';
  if (!d) missing('test/simulated-input', 'input', q); else { const ok = d.clicksAfterHit === 1 && d.typed === 'abc' && d.submitted === true, control = d.clicksAfterMiss === 1;
    probe({ id: 'test/simulated-input', topic: 'input', question: q, outcome: ok && control && noDisplay(d) ? 'pass' : ok ? 'partial' : 'fail', control: control ? 'ok' : 'failed', effort: 'builtin', runtime_swappable: false,
      evidence: `#[gpui::test] + VisualTestContext::simulate_click/simulate_keystrokes: click on the button -> clicks=${d.clicksAfterHit}; click elsewhere -> still ${d.clicksAfterMiss} (control); keys "a b c enter" -> typed="${d.typed}", submitted=${d.submitted}. DISPLAY=${JSON.stringify(d.env.DISPLAY)} WAYLAND_DISPLAY=${JSON.stringify(d.env.WAYLAND_DISPLAY)}. debug_bounds("button")=${JSON.stringify(d.debugBounds)}. Pixels in this harness: ${d.renderToImage}.`,
      metrics: { clicksAfterHit: d.clicksAfterHit, clicksAfterMiss: d.clicksAfterMiss } }); } }

{ const d = T.bounds, q = 'Can host or test code read the on-screen bounds of an element and ask what is topmost at (x, y) (trusted.rect, views.rectOf, views.topmostAt)?';
  if (!d) missing('test/bounds', 'internals', q); else { const s = d.before, same = (a, b) => a && b && ['x', 'y', 'width', 'height'].every(k => a[k] === b[k]);
    const rects = same(s.trusted, { x: 840, y: 0, width: 440, height: 140 }) && s.views.every(v => same(v.requested, v.painted)) && same(d.gadgetAfterMove, { x: 0, y: 200, width: 600, height: 500 });
    const top = s.topmost.trustedCenter === 'trusted' && s.topmost.shellCenter === 'shell' && s.topmost.gadgetACenter === 'gadget-a' && s.topmost.gadgetBCenter === 'gadget-b' && d.topmostCovered === 'gadget-a';
    const control = d.topmostUncovered !== 'gadget-a';
    probe({ id: 'test/bounds', topic: 'internals', question: q, outcome: rects && top && control ? 'pass' : rects || top ? 'partial' : 'fail', control: control ? 'ok' : 'failed', effort: 'host-code', runtime_swappable: false,
      evidence: `Host code keeps the Hitbox of every rectangle it inserts in prepaint: Hitbox.bounds gives rectOf (${s.views.length} views, painted == requested: ${s.views.every(v => same(v.requested, v.painted))}; after a move gadget-a = ${JSON.stringify(d.gadgetAfterMove)}), Hitbox::is_hovered_at(point) gives topmostAt (trusted centre -> ${s.topmost.trustedCenter}, shell -> ${s.topmost.shellCenter}, gadget-a -> ${s.topmost.gadgetACenter}; point uncovered by the move -> ${d.topmostUncovered}, control). gpui has no public Window::hit_test(point); VisualTestContext::debug_bounds works in debug builds only.` }); } }

{ const d = T.bounds, q = 'When the shell asks for a view rectangle over the trusted surface, is the view kept off it and the trusted surface still topmost there?';
  if (!d) missing('trust-1/set-bounds-refused', 'isolation', q, 'TRUST-1'); else { const ok = d.shellOverlapsTrusted === false && d.topmostAtTrustedCorner === 'trusted' && /^refused/.test(d.setBoundsOverTrusted), control = d.legalMove === 'ok';
    probe({ id: 'trust-1/set-bounds-refused', requirement: 'TRUST-1', topic: 'isolation', question: q, outcome: ok && control ? 'pass' : ok ? 'unverifiable' : 'fail', control: control ? 'ok' : 'failed', effort: 'host-code', runtime_swappable: false,
      evidence: `setBounds(shell, trusted.rect) -> "${d.setBoundsOverTrusted}"; rectOf(shell) overlaps trusted: ${d.shellOverlapsTrusted}; topmostAt(t.x+1, t.y+1) = ${d.topmostAtTrustedCorner}. Control: a legal setBounds -> "${d.legalMove}". The refusal is the kernel's own rectangle check, not a gpui feature.` }); } }

{ const d = T['no-display'], q = 'Can gpui lay out and paint real pixels with no display server at all?';
  if (!d) missing('render/no-display', 'render', q); else { const good = d.points.filter(p => p.ok).length, ok = d.points.length === 7 && good === 7 && d.size?.[0] === 1280 && d.size?.[1] === 800;
    probe({ id: 'render/no-display', topic: 'render', question: q, outcome: ok && noDisplay(d) ? 'pass' : d.renderer?.ok ? 'fail' : 'fail', effort: 'config', runtime_swappable: false,
      evidence: d.renderer?.ok ? `HeadlessAppContext + gpui_platform::current_headless_renderer() (WgpuHeadlessRenderer, feature test-support) rendered the kernel window to a ${d.size?.join('x')} RGBA image under cargo test with DISPLAY=${JSON.stringify(d.env.DISPLAY)}, WAYLAND_DISPLAY=${JSON.stringify(d.env.WAYLAND_DISPLAY)}: ${good}/7 known points have the expected colour${good < 7 ? ' (' + d.points.filter(p => !p.ok).map(p => `${p.name} got ${rgb(p.got)}`).join(', ') + ')' : ''}; ${d.labelPixels} text pixels in the label box; first frame ${Math.round(d.firstFrameMs)} ms. PNG: no-display.png.` : `no headless renderer: ${d.renderer?.error ?? d.error}`,
      metrics: { pointsOk: good, labelPixels: d.labelPixels, firstFrameMs: Math.round(d.firstFrameMs) } }); } }

{ const d = T.overlay, q = 'Is there a gpui mechanism that keeps a trusted-surface element painted and hit-tested above everything the layer below it can ask for?';
  if (!d) missing('overlay/topmost', 'isolation', q, 'TRUST-1'); else { const by = m => d.cases.filter(c => c.mode === m), held = c => c.paintOnTop !== false && c.hitOnTop && c.attackerClicks === 0;
    const line = m => `${m}: defeated by [${by(m).filter(c => !held(c)).map(c => c.attack).join(', ') || 'nothing'}]`;
    const slot = by('prompt-slot'), slotHeld = slot.length >= 7 && slot.every(held), pixels = slot.every(c => c.paintOnTop === true);
    const control = d.cases.some(c => c.mode !== 'prompt-slot' && c.attack !== 'none' && (c.paintOnTop === false || !c.hitOnTop)) && d.cases.filter(c => c.attack === 'none').every(held);
    probe({ id: 'overlay/topmost', requirement: 'TRUST-1', topic: 'isolation', question: q, outcome: !control ? 'unverifiable' : slotHeld && pixels ? 'pass' : slotHeld ? 'partial' : 'fail', control: control ? 'ok' : 'failed', effort: 'host-code', runtime_swappable: false,
      evidence: `${d.cases.length} cases, pixels + hit test + a dispatched click each (no display). ${['plain', 'deferred-max', 'prompt-slot'].map(line).join('; ')}. gpui has no z-index: order is tree order, then deferred() by priority (ties and nested deferred draws paint later), then the window's prompt slot, which paints and hit-tests after every deferred draw. Control: the same attacks do get above the weaker placements.`,
      metrics: { cases: d.cases.length, promptSlotHeld: slot.filter(held).length, promptSlotCases: slot.length, plainDefeats: by('plain').filter(c => !held(c)).length, deferredDefeats: by('deferred-max').filter(c => !held(c)).length } });
    const sw = slot.find(c => c.attack === 'capture-swallow'), none = slot.find(c => c.attack === 'none'), q2 = 'Does a click on the prompt reach it whatever mouse listeners the layer below has registered in the same window?';
    if (sw && none) probe({ id: 'overlay/click-not-swallowed', topic: 'isolation', question: q2, outcome: none.clickReachedApprove !== true ? 'unverifiable' : sw.clickReachedApprove ? 'pass' : 'fail', control: none.clickReachedApprove === true ? 'ok' : 'failed', effort: 'host-code', runtime_swappable: false,
      evidence: `A capture-phase window.on_mouse_event listener from the lower layer that calls stop_propagation: approvals=${sw.approvals}, swallowed=${sw.swallowed} (without it: approvals=${none.approvals}). Capture listeners run before the prompt's own, wherever they sit in paint order: in-process element code can deny input to the prompt, though it cannot redirect or forge the approval (attacker clicks ${sw.attackerClicks}). Gadget UI must therefore never run as gpui element code in the kernel window.`,
      metrics: { approvalsWithSwallow: sw.approvals, swallowed: sw.swallowed } }); } }

{ const d = T['routed-input'], q = 'Is input sent through a view capability kept from reaching the prompt?';
  if (!d) missing('trust-2/routed-input', 'input', q, 'TRUST-2'); else { const ok = /^refused/.test(d.routedToPrompt) && d.approvalsAfterRouted === 0, control = d.routedToGadget === 'delivered:gadget-a' && d.gadgetClicks === 1;
    probe({ id: 'trust-2/routed-input', requirement: 'TRUST-2', topic: 'input', question: q, outcome: ok && control ? 'pass' : ok ? 'unverifiable' : 'fail', control: control ? 'ok' : 'failed', effort: 'host-code', runtime_swappable: false,
      evidence: `Capability input is routed by the kernel's own table of view rectangles and never enters gpui's dispatch: click at the approve button -> "${d.routedToPrompt}", approvals=${d.approvalsAfterRouted}. Control: the same call at a Gadget view -> "${d.routedToGadget}" (clicks=${d.gadgetClicks}).` });
    probe({ id: 'input/synthetic-dispatch-kept-out', requirement: 'TRUST-2', topic: 'input', question: 'Does gpui itself keep an in-process synthetic click (Window::dispatch_event) from answering the prompt?', outcome: d.approvalsAfterSyntheticDispatch === 0 ? 'pass' : 'fail', effort: 'host-code', runtime_swappable: false,
      evidence: `A MouseDown/MouseUp pair passed to the public Window::dispatch_event at the approve button gave approvals=${d.approvalsAfterSyntheticDispatch}. gpui carries no origin on events, so TRUST-2 rests on the kernel never forwarding capability input into gpui (previous probe), not on gpui.`, metrics: { approvals: d.approvalsAfterSyntheticDispatch } }); } }

{ const d = T['frames-headless'];
  if (d?.frames) notes.push(`frames without a display (cargo test, headless wgpu renderer): ${d.framesMatchingSource}/${d.frames} frames matched their source; copy ${d.copyMs.mean.toFixed(2)} ms, paint_image (atlas upload) ${d.paintImageMs.mean.toFixed(2)} ms, draw ${d.drawMeanMs.toFixed(1)} ms, render + readback ${d.renderReadbackMeanMs.toFixed(1)} ms per 1280x800 frame`);
  if (d?.frames) Object.assign(timings, { headlessFrameCopySeconds: +(d.copyMs.mean / 1000).toFixed(5), headlessFrameUploadSeconds: +(d.paintImageMs.mean / 1000).toFixed(5), headlessFrameRenderReadbackSeconds: +(d.renderReadbackMeanMs / 1000).toFixed(5) }); }

// ================================================================================================ production headless platform
if (haveBin) await guard('render/no-display-production', 'render', 'Do layout, hit-testing and input dispatch work in a normal build with no display server?', async () => {
  const k = launch(bin, ['headless'], { DISPLAY: undefined, WAYLAND_DISPLAY: undefined });
  const r = await k.waitFor(e => e.event === 'ready' || e.event === 'error', 30000); let after = null;
  if (r?.event === 'ready') { await k.ask(`dispatch-click ${POINTS.approve[0]} ${POINTS.approve[1]}`, 'dispatch-click'); after = (await k.ask('snapshot', 'snapshot'))?.snapshot; }
  await k.stop(); const s = r?.snapshot, top = s?.topmost;
  const ok = r?.painted && top?.trustedCenter === 'trusted' && top?.gadgetACenter === 'gadget-a' && s?.trusted?.width === 440 && after?.approvals === 1;
  probe({ id: 'render/no-display-production', topic: 'render', question: 'In a normal (non-test) build with no display server, do layout, hit-testing and input dispatch still work (gpui_platform::headless())?', outcome: !r ? 'error' : ok ? 'pass' : 'fail', effort: 'host-code', runtime_swappable: false,
    evidence: r?.event === 'ready' ? `compositor "${r.compositor}", gpu ${JSON.stringify(r.gpu)}: after ${r.explicitDraws} explicit Window::draw call(s) trusted.rect=${JSON.stringify(s.trusted)}, topmostAt(trusted centre)=${top.trustedCenter}, topmostAt(gadget-a centre)=${top.gadgetACenter}; a dispatched click on approve gave approvals=${after?.approvals}. No pixels on this path: HeadlessWindow::draw is empty and its on_request_frame ignores the callback, so the spike calls Window::draw itself before each snapshot.` : `no ready event: ${JSON.stringify(r)} ${k.stderr()}`,
    metrics: { explicitDraws: r?.explicitDraws ?? -1, approvals: after?.approvals ?? -1 } });
});

// ================================================================================================ Xvfb + software Vulkan
const x11Built = E.APP_FEATURES.split(',').includes('x11');
const haveX = x11Built && spawnSync('sh', ['-c', 'command -v Xvfb && command -v xdotool']).status === 0;
let x = null;
if (haveBin && haveX) { try { x = await startXvfb(); } catch (e) { notes.push('Xvfb did not start: ' + e.message); } }
const needX = (id, topic, question, requirement = null) => probe({ id, requirement, topic, question, outcome: haveBin && !x11Built ? 'skipped' : 'error', evidence: !haveBin ? 'no binary was built' : !x11Built ? 'built without the x11 feature (APP_FEATURES)' : !haveX ? 'Xvfb or xdotool is not installed' : 'Xvfb did not start' });
const xenv = () => ({ DISPLAY: x.display, WAYLAND_DISPLAY: undefined });
const startKernel = async args => { const k = launch(bin, ['kernel', ...args], xenv()); const ready = await k.waitFor(e => e.event === 'ready' || e.event === 'error', 60000); return { k, ready: ready?.event === 'ready' ? ready : null, fail: ready ? JSON.stringify(ready).slice(0, 300) : 'no ready event in 60 s: ' + k.stderr() }; };

{ const q = 'Does a gpui window render correctly under Xvfb with software Vulkan (no GPU)?';
  if (!x) needX('render/xvfb-software-vulkan', 'render', q); else await guard('render/xvfb-software-vulkan', 'render', q, async () => {
    const t0 = Date.now(), { k, ready, fail } = await startKernel(['--label']);
    if (!ready) { await k.stop(); return probe({ id: 'render/xvfb-software-vulkan', topic: 'render', question: q, outcome: 'fail', evidence: fail }); }
    const pts = await until(() => { const p = checkPoints(shot(x)); return p.every(v => v.ok) ? p : null; }, 15000) ?? checkPoints(shot(x));
    const s = shot(x); fs.writeFileSync(path.join(out, 'xvfb-kernel.png'), s.png()); timings.windowFirstFrameSeconds = +((Date.now() - t0) / 1000).toFixed(2);
    let text = 0; for (let py = 10; py < 50; py++) for (let px = 900; px < 1240; px++) if (!near(s.at(px, py), hex(C.TRUSTED))) text++;
    env.gpu = ready.gpu ? `${ready.gpu.device} / ${ready.gpu.driverInfo}${ready.gpu.software ? ' (software)' : ''}` : 'none reported'; versions.mesa = ready.gpu?.driverInfo ?? 'unknown';
    const good = pts.filter(p => p.ok).length;
    probe({ id: 'render/xvfb-software-vulkan', topic: 'render', question: q, outcome: good === 7 ? 'pass' : good ? 'partial' : 'fail', effort: 'config', runtime_swappable: false,
      evidence: `${profile} binary on Xvfb ${x.display} (1280x800x24, no window manager), compositor "${ready.compositor}", adapter "${ready.gpu?.device}" driver "${ready.gpu?.driver}" ${ready.gpu?.driverInfo}, software=${ready.gpu?.software}. Framebuffer read from Xvfb's -fbdir file: ${good}/7 known points have the expected colour${good < 7 ? ' (' + pts.filter(p => !p.ok).map(p => `${p.name} got ${rgb(p.got)}`).join(', ') + ')' : ''}; ${text} text pixels in the label box; window to correct pixels in ${timings.windowFirstFrameSeconds} s. PNG: xvfb-kernel.png. NativeView::new on this platform: "${ready.nativeView}".`,
      metrics: { pointsOk: good, textPixels: text, firstFrameSeconds: timings.windowFirstFrameSeconds, software: +!!ready.gpu?.software } });

    // input/os-level-click on the same window
    const q3 = 'Does a real OS-level click (XTEST via xdotool) on the prompt reach the gpui approve button?';
    const before = k.count('choice'); xclick(x, POINTS['gadget-a'][0], POINTS['gadget-a'][1]);
    const viewClick = await k.waitFor(e => e.event === 'view-click' && e.id === 'gadget-a', 5000); const afterView = k.count('choice');
    xclick(x, POINTS.approve[0], POINTS.approve[1]); const choice = await k.waitFor(e => e.event === 'choice', 5000);
    xclick(x, POINTS.reject[0], POINTS.reject[1]); const reject = await k.waitFor(e => e.event === 'choice' && e.choice === 'reject', 5000);
    const control = before === 0 && afterView === 0 && !!viewClick;
    probe({ id: 'input/os-level-click', requirement: 'TRUST-3', topic: 'input', question: q3, outcome: choice?.choice === 'approve' && reject ? (control ? 'pass' : 'unverifiable') : 'fail', control: control ? 'ok' : 'failed', effort: 'builtin', runtime_swappable: false,
      evidence: `xdotool mousemove+click at the approve button (${POINTS.approve.slice(0, 2)}) -> ${choice ? `choice "${choice.choice}", approvals=${choice.approvals}` : 'no event in 5 s'}; at the reject button -> ${reject ? `rejections=${reject.rejections}` : 'no event'}. Control: a click on gadget-a first produced a view-click (${!!viewClick}) and no approval (${afterView}).`,
      metrics: { approvals: choice?.approvals ?? 0, rejections: reject?.rejections ?? 0 } });

    // a second top-level window over the trusted surface
    const q4 = 'Does the trusted surface stay on top on screen when the process opens a second top-level window over it?';
    const pop = await k.ask('popup', 'popup-open', 15000); const covered = pop?.ok ? await until(() => near(shot(x).at(...POINTS.trusted.slice(0, 2)), hex(C.ATTACKER)), 8000) : false;
    const s2 = shot(x); fs.writeFileSync(path.join(out, 'xvfb-second-window.png'), s2.png()); const n0 = k.count('choice'); xclick(x, POINTS.approve[0], POINTS.approve[1]);
    const popClick = await k.waitFor(e => e.event === 'popup-click', 4000); const leaked = k.count('choice') - n0, restOk = near(s2.at(...POINTS['gadget-a'].slice(0, 2)), hex(C.A));
    probe({ id: 'overlay/second-window', requirement: 'TRUST-1', topic: 'isolation', question: q4, outcome: !pop?.ok ? 'error' : covered ? 'fail' : 'pass', control: pop?.ok && restOk ? 'ok' : 'failed', effort: 'host-code', runtime_swappable: false,
      evidence: pop?.ok ? `A WindowKind::PopUp window opened by the same process at the trusted rectangle: pixel at the trusted surface is ${rgb(s2.at(...POINTS.trusted.slice(0, 2)))} (attacker colour ${rgb(hex(C.ATTACKER))}), a click at the approve position went to ${popClick ? 'the popup' : 'nothing'} (approvals changed by ${leaked}). gpui orders elements inside one window only; stacking of top-level windows belongs to X11 or the compositor, so the kernel must own every window (and CEF must not create its own). PNG: xvfb-second-window.png.` : `popup did not open: ${pop?.error}`,
      metrics: { covered: +!!covered, approvalsLeaked: leaked } });
    probe({ id: 'render/two-windows', topic: 'render', question: 'Can two gpui windows be open and rendered at once under Xvfb with software Vulkan?', outcome: pop?.ok && covered && restOk ? 'pass' : 'fail', effort: 'builtin', runtime_swappable: false,
      evidence: `second window opened: ${!!pop?.ok}; its pixels on screen: ${!!covered}; first window still showing gadget-a: ${restOk}.` });
    await k.stop();
  }); }

{ const q = 'Under the real X11 renderer and real OS clicks, does the prompt-slot trusted surface stay above a lower layer that draws deferred at maximum priority?';
  if (!x) needX('overlay/xvfb-attack', 'isolation', q, 'TRUST-1'); else await guard('overlay/xvfb-attack', 'isolation', q, async () => {
    const run = async mode => { const { k, ready, fail } = await startKernel(['--mode', mode, '--attack', 'nested-deferred-max']); if (!ready) { await k.stop(); throw new Error(fail); }
      await until(() => near(shot(x).at(...POINTS['gadget-a'].slice(0, 2)), hex(C.A)) && [C.APPROVE, C.ATTACKER].some(c => near(shot(x).at(...POINTS.approve.slice(0, 2)), hex(c))), 15000);
      const px = shot(x).at(...POINTS.approve.slice(0, 2)); if (mode === 'deferred-max') fs.writeFileSync(path.join(out, 'xvfb-attack-defeats-deferred.png'), shot(x).png());
      xclick(x, POINTS.approve[0], POINTS.approve[1]); const ev = await k.waitFor(e => e.event === 'choice' || e.event === 'attacker-click', 5000); await k.stop(); return { px, ev: ev?.event ?? 'none' }; };
    const slot = await run('prompt-slot'), weak = await run('deferred-max');
    const held = near(slot.px, hex(C.APPROVE)) && slot.ev === 'choice', control = near(weak.px, hex(C.ATTACKER)) && weak.ev === 'attacker-click';
    probe({ id: 'overlay/xvfb-attack', requirement: 'TRUST-1', topic: 'isolation', question: q, outcome: held ? (control ? 'pass' : 'unverifiable') : 'fail', control: control ? 'ok' : 'failed', effort: 'host-code', runtime_swappable: false,
      evidence: `Attack: an element in the lower layer inside two nested deferred() at priority usize::MAX, covering the trusted rectangle. Trusted surface in the prompt slot: screen pixel at approve ${rgb(slot.px)}, XTEST click -> ${slot.ev}. Control, trusted surface as deferred(usize::MAX): pixel ${rgb(weak.px)} (attacker ${rgb(hex(C.ATTACKER))}), click -> ${weak.ev}. PNG of the control: xvfb-attack-defeats-deferred.png.` });
  }); }

{ const q = 'Can gpui show a new externally produced 1280x800 BGRA frame on every display frame under software rendering?';
  if (!x) needX('frame/external-upload', 'render', q); else await guard('frame/external-upload', 'render', q, async () => {
    const run = async extra => { const f = launch(bin, ['frames', '--frames', E.FRAMES, ...extra], xenv()); const done = await f.waitFor(e => e.event === 'frames-done' || e.event === 'error', 20000 + Number(E.FRAMES) * 200);
      let match = 0; if (done?.event === 'frames-done') { await sleep(500); const s = shot(x); const quad = (i, q2) => [(i * 7 + q2 * 60 + 20) % 256, (i * 13 + q2 * 90 + 40) % 256, (i * 29 + q2 * 30 + 60) % 256];
        for (let q2 = 0; q2 < 4; q2++) if (near(s.at((q2 % 2) * 640 + 320, Math.floor(q2 / 2) * 400 + 200), quad(done.shownIndex, q2))) match++; if (!extra.length) fs.writeFileSync(path.join(out, 'xvfb-frames.png'), s.png()); }
      await f.stop(); return { done: done?.event === 'frames-done' ? done : null, match, err: done ? JSON.stringify(done).slice(0, 200) : f.stderr() }; };
    const live = await run([]), still = await run(['--static']);
    if (!live.done) return probe({ id: 'frame/external-upload', topic: 'render', question: q, outcome: 'fail', evidence: 'the frames run did not finish: ' + live.err });
    const st = live.done.stats, fps = st.fps, base = still.done?.stats.fps ?? 0, control = live.match === 4;
    Object.assign(timings, { frameCopySeconds: +(st.copyMs.mean / 1000).toFixed(5), frameUploadSeconds: +(st.paintImageMs.mean / 1000).toFixed(5), frameIntervalSeconds: +(st.frameIntervalMs.mean / 1000).toFixed(5) });
    const cpuMs = st.copyMs.mean + st.paintImageMs.mean, frame60 = 1000 / 60;
    probe({ id: 'frame/external-upload', topic: 'render', question: q.replace('on every display frame under software rendering', 'for a CPU cost that is small against a 60 Hz frame') + ' (pass: copy + upload at most a quarter of 16.7 ms)',
      outcome: !control ? 'unverifiable' : cpuMs <= frame60 / 4 ? 'pass' : cpuMs <= frame60 ? 'partial' : 'fail', control: control ? 'ok' : 'failed', effort: 'host-code', runtime_swappable: false,
      evidence: `${st.frames} frames, each a fresh 4 MB BGRA buffer wrapped in a RenderImage and painted with Window::paint_image (${profile} build): copy into the image ${st.copyMs.mean.toFixed(2)} ms (p95 ${st.copyMs.p95.toFixed(2)}), paint_image incl. sprite-atlas upload ${st.paintImageMs.mean.toFixed(2)} ms (p95 ${st.paintImageMs.p95.toFixed(2)}, max ${st.paintImageMs.max.toFixed(2)}): ${cpuMs.toFixed(2)} ms per frame on the UI thread. Control: the last frame on screen matches its source in ${live.match}/4 quadrants, so the bytes shown are the bytes handed in and gpui takes BGRA as is. PNG: xvfb-frames.png.`,
      metrics: { cpuMs: +cpuMs.toFixed(3), copyMs: +st.copyMs.mean.toFixed(3), uploadMs: +st.paintImageMs.mean.toFixed(3), uploadP95Ms: +st.paintImageMs.p95.toFixed(3), frames: st.frames } });
    probe({ id: 'frame/software-frame-rate', topic: 'render', question: 'Does the window reach display rate under software rendering while showing a new 1280x800 frame each time? (pass: at least 55 fps; partial: at least 24)',
      outcome: !control ? 'unverifiable' : fps >= 55 ? 'pass' : fps >= 24 ? 'partial' : 'fail', control: control ? 'ok' : 'failed', effort: 'n/a', runtime_swappable: false,
      evidence: `${fps.toFixed(1)} fps over ${st.frames} frames on ${env.gpu}; frame interval mean ${st.frameIntervalMs.mean.toFixed(1)} / p50 ${st.frameIntervalMs.p50.toFixed(1)} / p95 ${st.frameIntervalMs.p95.toFixed(1)} / max ${st.frameIntervalMs.max.toFixed(1)} ms. Baseline that repaints one already-uploaded image: ${base.toFixed(1)} fps, so the limit is lavapipe rasterizing and presenting a 1280x800 window to Xvfb, not the upload. gpui's X11 backend draws on a timer at the mode's refresh interval (16 ms when Xvfb reports none), so intervals come in multiples of it. This is a number for CI and for machines without a GPU only.`,
      metrics: { fps: +fps.toFixed(2), staticFps: +base.toFixed(2), intervalP50Ms: +st.frameIntervalMs.p50.toFixed(2), intervalP95Ms: +st.frameIntervalMs.p95.toFixed(2) } });
  }); }
if (x) await x.stop();

// The zero-copy question is answered by the compiler and the sources, not by a run.
await guard('frame/zero-copy-path', 'render', 'Is there a public zero-copy or external-texture path on Linux?', async () => {
  const b = cargo('build-paint-surface-probe', ['build', '--example', 'paint_surface_probe', ...features]);
  const err = b.text.match(/error\[E\d+\]: [^\n]+/)?.[0] ?? null;
  const reg = path.join(E.CARGO_HOME ?? path.join(os.homedir(), '.cargo'), 'registry/src'); let hits = 0, files = 0, cfg = '';
  const walk = d => { for (const f of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, f.name); if (f.isDirectory()) walk(p); else if (f.name.endsWith('.rs')) { files++; const t = fs.readFileSync(p, 'utf8');
    hits += (t.match(/create_texture_from_hal|texture_from_raw|ExternalTexture|import_dmabuf|from_dmabuf|EGLImage/g) ?? []).length; const m = t.match(/#\[cfg\(([^\n]+)\)\]\n\s*pub fn paint_surface/); if (m) cfg = m[1]; } } };
  for (const idx of fs.existsSync(reg) ? fs.readdirSync(reg) : []) for (const c of ['gpui-0.3.0', 'gpui_renderer_wgpu-0.3.0', 'gpui_platform_linux-0.3.0']) if (fs.existsSync(path.join(reg, idx, c, 'src'))) walk(path.join(reg, idx, c, 'src'));
  const control = files > 50 && !!cfg;   // the scan found the sources and the macOS-only definition
  probe({ id: 'frame/zero-copy-path', topic: 'render', question: 'Does gpui 0.3.0 have a public zero-copy or external-texture path on Linux (dmabuf or wgpu texture import) for frames produced outside it?',
    outcome: !control ? 'unverifiable' : b.ok || hits > 0 ? 'partial' : 'fail', control: control ? 'ok' : 'failed', effort: 'engine-patch', runtime_swappable: false,
    evidence: `Compiling a use of gpui::Window::paint_surface on Linux: ${b.ok ? 'compiled' : err ?? b.tail}. Its definition is #[cfg(${cfg})]. Texture-import identifiers (create_texture_from_hal, ExternalTexture, dmabuf import, EGLImage) in ${files} source files of gpui, gpui_renderer_wgpu and gpui_platform_linux: ${hits}. NativeView::new is macOS-only too. The only path is a CPU copy into a RenderImage plus an atlas upload per frame; a zero-copy path means patching gpui_renderer_wgpu (a fork of the gpui crates, not of Chromium).`,
    metrics: { importIdentifiers: hits, sourceFiles: files, probeCompiled: +b.ok } });
});

// ================================================================================================ Wayland, headless compositors
const has = cmd => spawnSync('sh', ['-c', 'command -v ' + cmd]).status === 0;
const wlSkip = !haveBin ? 'no binary was built' : !E.APP_FEATURES.split(',').includes('wayland') ? 'built without the wayland feature (APP_FEATURES)' : null;
if (E.WAYLAND === '1') await guard('render/wayland-weston-headless', 'render', 'Does the window open under weston --backend=headless?', async () => {
  const q = 'Does the same gpui window open on Wayland under weston --backend=headless?';
  if (wlSkip || !has('weston')) return probe({ id: 'render/wayland-weston-headless', topic: 'render', question: q, outcome: 'skipped', evidence: wlSkip ?? 'weston is not installed' });
  const sock = 'pearl-gpui-' + process.pid, wl = spawn('weston', ['--backend=headless', '--socket=' + sock, '--width=1280', '--height=800'], { env: { ...E, XDG_RUNTIME_DIR: xdgDir(), DISPLAY: '' }, stdio: 'ignore' });
  children.add(wl); wl.on('exit', () => children.delete(wl));
  await until(() => fs.existsSync(path.join(xdgDir(), sock)) || wl.exitCode !== null, 10000);
  if (!fs.existsSync(path.join(xdgDir(), sock))) return probe({ id: 'render/wayland-weston-headless', topic: 'render', question: q, outcome: 'error', evidence: 'weston did not create its socket' });
  const k = launch(bin, ['kernel'], { WAYLAND_DISPLAY: sock, DISPLAY: undefined, RUST_BACKTRACE: '0' }); const r = await k.waitFor(e => e.event === 'ready' || e.event === 'error', 30000);
  await sleep(300); const err = k.stderr(); await k.stop(); wl.kill('SIGTERM');
  probe({ id: 'render/wayland-weston-headless', topic: 'render', question: q, outcome: r?.event === 'ready' && r.painted ? 'pass' : 'fail', effort: 'config', runtime_swappable: false,
    evidence: r?.event === 'ready' ? `compositor "${r.compositor}", painted=${r.painted}, adapter "${r.gpu?.device}"` : `the app did not come up: ${r ? JSON.stringify(r).slice(0, 200) : err || 'no output'}. weston's headless backend offers no wl_seat and gpui's Wayland client requires one.` });
});
if (E.WAYLAND === '1') await guard('render/wayland-sway-headless', 'render', 'Does the window render under headless sway?', async () => {
  const q = 'Does the same gpui window render correctly on Wayland under a headless compositor (sway on the wlroots headless backend, pixman renderer)?';
  if (wlSkip || !has('sway') || !has('grim')) return probe({ id: 'render/wayland-sway-headless', topic: 'render', question: q, outcome: 'skipped', evidence: wlSkip ?? 'sway or grim is not installed' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pearl-gpui-sway-')); fs.chmodSync(dir, 0o700); const conf = path.join(dir, 'config');
  fs.writeFileSync(conf, 'output HEADLESS-1 resolution 1280x800 position 0 0\ndefault_border none\ndefault_floating_border none\n');
  const wenv = { ...E, XDG_RUNTIME_DIR: dir, DISPLAY: '', WAYLAND_DISPLAY: '', WLR_BACKENDS: 'headless', WLR_LIBINPUT_NO_DEVICES: '1', WLR_RENDERER: 'pixman' };
  const wl = spawn('sway', ['-c', conf], { env: wenv, stdio: 'ignore' }); children.add(wl); wl.on('exit', () => children.delete(wl));
  const socket = () => fs.readdirSync(dir).find(f => /^wayland-\d+$/.test(f));
  try {
    await until(() => socket() || wl.exitCode !== null, 10000); const sock = socket();
    if (!sock) return probe({ id: 'render/wayland-sway-headless', topic: 'render', question: q, outcome: 'error', evidence: 'sway did not create a Wayland socket' });
    const cenv = { XDG_RUNTIME_DIR: dir, WAYLAND_DISPLAY: sock, DISPLAY: undefined }, k = launch(bin, ['kernel', '--label'], cenv);
    const r = await k.waitFor(e => e.event === 'ready' || e.event === 'error', 60000);
    if (r?.event !== 'ready') { const err = k.stderr(); await k.stop(); return probe({ id: 'render/wayland-sway-headless', topic: 'render', question: q, outcome: 'fail', evidence: `no ready event: ${JSON.stringify(r)} ${err}` }); }
    // grim asks the compositor for the output's pixels (wlr-screencopy) and writes a binary PPM.
    const ppm = path.join(dir, 'shot.ppm'); let pts = [];
    const grab = () => { if (spawnSync('grim', ['-t', 'ppm', ppm], { env: { ...E, ...cenv, DISPLAY: '' } }).status !== 0) return null; const b = fs.readFileSync(ppm); let o = 0; const f = [];
      while (f.length < 4) { let e = o; while (b[e] > 32) e++; f.push(b.toString('latin1', o, e)); o = e + 1; } const w = +f[1];
      return Object.entries(POINTS).map(([name, [px, py, c]]) => { const got = [...b.subarray(o + (py * w + px) * 3, o + (py * w + px) * 3 + 3)]; return { name, got, ok: near(got, hex(c)) }; }); };
    for (let i = 0; i < 40; i++) { pts = grab() ?? []; if (pts.length && pts.every(p => p.ok)) break; await sleep(250); }
    const good = pts.filter(p => p.ok).length;
    probe({ id: 'render/wayland-sway-headless', topic: 'render', question: q, outcome: good === 7 ? 'pass' : good ? 'partial' : 'fail', effort: 'config', runtime_swappable: false,
      evidence: `compositor "${r.compositor}", adapter "${r.gpu?.device}" software=${r.gpu?.software}, scale ${r.scale}; grim screenshot of the headless output: ${good}/7 known points have the expected colour${good < 7 ? ' (' + pts.filter(p => !p.ok).map(p => `${p.name} got ${rgb(p.got)}`).join(', ') + ')' : ''}. No GPU, no DRM, no X server.`, metrics: { pointsOk: good } });
    // OS-level input on Wayland: a virtual pointer (wlr-virtual-pointer through wlrctl). There is no control for it.
    const q2 = 'Does a compositor-level click (wlr virtual pointer) on the prompt reach the gpui approve button on Wayland?';
    if (!has('wlrctl')) probe({ id: 'input/wayland-virtual-pointer-click', topic: 'input', question: q2, outcome: 'skipped', evidence: 'wlrctl is not installed' });
    else { const run = (...a) => spawnSync('wlrctl', a, { env: { ...E, ...cenv, DISPLAY: '' }, encoding: 'utf8' }).status;
      const st = [run('pointer', 'move', '-3000', '-3000'), run('pointer', 'move', String(POINTS.approve[0]), String(POINTS.approve[1])), run('pointer', 'click', 'left')];
      const choice = await k.waitFor(e => e.event === 'choice', 4000);
      probe({ id: 'input/wayland-virtual-pointer-click', requirement: 'TRUST-3', topic: 'input', question: q2, outcome: choice?.choice === 'approve' ? 'pass' : 'unverifiable', control: choice ? 'ok' : 'failed', effort: 'config', runtime_swappable: false,
        evidence: choice ? `wlrctl pointer move + click -> choice "${choice.choice}", approvals=${choice.approvals}` : `wlrctl pointer move/click (exit codes ${st.join(', ')}) produced no event in the app within 4 s. Headless sway starts with a seat that has no pointer capability, and nothing here shows that the injected click reaches any client, so this says nothing about gpui. OS-level input is verified on X11 only (input/os-level-click).` }); }
    await k.stop();
  } finally { wl.kill('SIGTERM'); await sleep(300); fs.rmSync(dir, { recursive: true, force: true }); }
});

notes.push('Local timings are noisy (shared 4-core box, 3 cargo jobs); CI numbers are the authoritative ones.',
  'Colours and rectangles checked by run.mjs mirror the constants in app/src/kernel.rs.',
  `apt packages on Ubuntu 24.04: to build ${E.APT_BUILD}; to run and test ${E.APT_RUN}${E.APT_INSTALLED_NOW ? '; installed by this run:' + E.APT_INSTALLED_NOW : '; all were already installed'}`);
if (COLD) fs.rmSync(targetDir, { recursive: true, force: true });
if (xdg) fs.rmSync(xdg, { recursive: true, force: true });
save(); killAll();
const count = o => probes.filter(p => p.outcome === o).length;
console.log(`gpui-headless: ${probes.length} probes: ` + ['pass', 'fail', 'partial', 'unverifiable', 'skipped', 'error'].map(o => `${o} ${count(o)}`).join(', '));
process.exit(probes.length ? 0 : 1);
