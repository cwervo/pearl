#!/usr/bin/env node
// cef-host probes. Started by run.sh, which builds the host and sets HOST_BIN, OUT_DIR, WORK_DIR and the knobs.
// Every outcome below is computed from what the host and the sinks reported in this run.
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import net from 'node:net';
import { Host, sleep, argsOf, memoryOf, listeningTcpPorts, gadgetFiles, tree } from './lib/host.mjs';
import { startSinks } from '../../test/harness/sinks.mjs';

const dir = import.meta.dirname, root = path.resolve(dir, '../..');
const OUT = process.env.OUT_DIR ?? path.join(dir, 'out'), WORK = process.env.WORK_DIR ?? path.join(dir, '.work');
const BIN = process.env.HOST_BIN ?? path.join(dir, 'target/release/pearl-cef-host'), DIST = path.dirname(BIN);
const knob = (k, d) => process.env[k] || d;
const PLATFORM = knob('PLATFORM', 'headless'), GPU = knob('GPU', 'default'), SANDBOX = knob('SANDBOX', '0'), XDISPLAY = process.env.PEARL_X_DISPLAY || '';
const ONLY = knob('ONLY', '').split(',').filter(Boolean), RPC_N = Number(knob('RPC_N', '3000')), RPC_WARMUP = Number(knob('RPC_WARMUP', '300'));
const COUNTS = knob('BROWSER_COUNTS', '1,5,20').split(',').map(Number).filter(n => n > 0);
const EXTRA = knob('EXTRA_SWITCHES', '').split(' ').filter(Boolean);
const GPU_SWITCHES = { default: [], swiftshader: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'], disabled: ['--disable-gpu'] };
if (!GPU_SWITCHES[GPU]) throw new Error('GPU must be one of ' + Object.keys(GPU_SWITCHES));
// Chromium 142+ asks for a permission before a page may reach loopback (Local Network Access). The sinks are on
// 127.0.0.1, so with it on every deny strategy would "pass" for a reason that does not hold for public hosts.
const NO_LNA = '--disable-features=LocalNetworkAccessChecks';
fs.mkdirSync(OUT, { recursive: true }); fs.mkdirSync(WORK, { recursive: true });
const started = Date.now(), round = (n, d = 1) => Math.round(n * 10 ** d) / 10 ** d, median = a => [...a].sort((x, y) => x - y)[a.length >> 1];
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const osName = (() => { try { return /^PRETTY_NAME="?([^"\n]+)/m.exec(fs.readFileSync('/etc/os-release', 'utf8'))[1]; } catch { return os.type(); } })();
const build = readJson(path.join(WORK, 'build-timings.json'), {});
const lock = (() => { try { return fs.readFileSync(path.join(dir, 'host/Cargo.lock'), 'utf8'); } catch { return ''; } })();
const archive = readJson(path.join(DIST, 'archive.json'), {}).name ?? '';
const results = {
  spike: 'cef-host',
  variant: { PLATFORM, GPU, SANDBOX, CEF_FEATURES: knob('CEF_FEATURES', ''), ...(ONLY.length ? { ONLY: ONLY.join(',') } : {}), ...(EXTRA.length ? { EXTRA_SWITCHES: EXTRA.join(' ') } : {}), ...(process.env.REPEAT_INDEX ? { REPEAT_INDEX: process.env.REPEAT_INDEX } : {}) },
  env: { ci: process.env.CI === 'true', os: osName, cpus: os.cpus().length, memGb: Math.round(os.totalmem() / 2 ** 30), gpu: 'unknown', root: process.getuid() === 0, proxy: !!(process.env.HTTPS_PROXY || process.env.https_proxy) },
  versions: { cefCrate: /name = "cef"\nversion = "([^"]+)"/.exec(lock)?.[1] ?? 'unknown', cefBinary: /cef_binary_([^_]+)_/.exec(archive)?.[1] ?? 'unknown', chromium: /chromium-([\d.]+)/.exec(archive)?.[1] ?? 'unknown', rustc: process.env.RUSTC_VERSION ?? 'unknown', node: process.version },
  startedAt: new Date(started).toISOString(), durationSeconds: 0, probes: [], timings: {}, sizes: {}, notes: [], matrix: {},
};
const save = () => { results.durationSeconds = round((Date.now() - started) / 1000); fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify(results, null, 1)); };
const probe = p => { const full = { requirement: null, control: 'n/a', effort: 'n/a', runtime_swappable: null, ...p, evidence: String(p.evidence).slice(0, 900) }; results.probes.push(full); console.log(`  ${full.outcome.padEnd(12)} ${full.id}  ${full.evidence.slice(0, 150)}`); save(); return full; };
const note = n => { results.notes.push(n); save(); };

const live = new Set();
async function launch(extra = {}) {
  const h = await Host.launch({ bin: BIN, work: WORK, log: path.join(OUT, 'host.stderr.log'), platform: extra.platform ?? PLATFORM, display: XDISPLAY,
    switches: [...(extra.gpu ?? GPU_SWITCHES[GPU]), ...EXTRA, ...(extra.switches ?? [])], env: { PEARL_SANDBOX: SANDBOX, ...(extra.env ?? {}) }, keepCache: extra.keepCache });
  live.add(h); return h;
}
async function withHost(extra, fn) { const h = await launch(extra); try { return await fn(h); } finally { await h.stop(); live.delete(h); } }
const killAll = () => { for (const h of live) for (const p of tree(h.pid).reverse()) { try { process.kill(p, 'SIGKILL'); } catch {} } };
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { note(`stopped by ${sig} after ${round((Date.now() - started) / 1000)} s; results are partial`); killAll(); process.exit(0); });
async function group(name, fn) {
  if (ONLY.length && !ONLY.includes(name)) return;
  const t0 = Date.now(); console.log(`== ${name}`);
  try { await fn(); } catch (e) { probe({ id: `${name}/crashed`, topic: 'other', question: `Did the ${name} probe group run to completion?`, outcome: 'error', evidence: String(e?.stack ?? e).replace(/\s+/g, ' ').slice(0, 700) }); }
  results.timings[`${name}Seconds`] = round((Date.now() - t0) / 1000); save();
}
const poll = async (fn, ms = 2000, step = 100) => { const end = Date.now() + ms; let v; do { v = await fn(); if (v) return v; await sleep(step); } while (Date.now() < end); return v; };
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

if (process.env.BUILD_FAILED) {
  probe({ id: 'build/cargo', topic: 'build', question: 'Does the Rust host build against the cef crate and a CEF binary distribution?', outcome: 'error', effort: 'host-code', runtime_swappable: false,
    evidence: 'cargo build failed: ' + (() => { try { return fs.readFileSync(path.join(OUT, 'build.log'), 'utf8').split('\n').filter(l => /error|Error|failed/.test(l)).slice(-6).join(' | '); } catch { return 'no build log'; } })() });
  process.exit(0);
}

// ------------------------------------------------------------------ build, size, ergonomics (no browser needed)
await group('build', async () => {
  const src = fs.readFileSync(path.join(dir, 'host/src/main.rs'), 'utf8');
  const code = src.split('\n').filter(l => l.trim() && !l.trim().startsWith('//')).length, unsafeBlocks = (src.match(/unsafe\s*\{/g) ?? []).length, wraps = (src.match(/^wrap_\w+!/gm) ?? []).length;
  if (build.buildSeconds != null) results.timings[build.cold ? 'buildColdSeconds' : 'buildWarmSeconds'] = build.buildSeconds;
  for (const k of ['incrementalBuildSeconds', 'cefDownloadSeconds', 'cefExtractSeconds']) if (build[k] != null) results.timings[k] = build[k];
  probe({ id: 'build/cargo', topic: 'build', question: 'Does the Rust host build against the cef crate and a CEF binary distribution, and how long does it take?', outcome: fs.existsSync(BIN) ? 'pass' : 'fail', effort: 'host-code', runtime_swappable: false,
    evidence: `cargo build --release (${build.jobs ?? '?'} jobs): ${build.cold ? 'cold' : 'warm'} ${build.buildSeconds ?? '?'} s${build.cold ? ' (C++ libcef_dll_wrapper via cmake, cef-dll-sys, cef, host)' : ' (target/ already populated; the cold number comes from CI or CLEAN_BUILD=1)'}; rebuild after touching main.rs ${build.incrementalBuildSeconds ?? '?'} s; CEF archive ${build.cefDownloadSeconds != null ? `downloaded in ${build.cefDownloadSeconds} s, unpacked in ${build.cefExtractSeconds} s` : 'was already on disk'}; crates ${build.registryWarm ? 'were already in ~/.cargo' : 'downloaded during the build'}`,
    metrics: { cold: build.cold ? 1 : 0, buildSeconds: build.buildSeconds ?? -1, incrementalBuildSeconds: build.incrementalBuildSeconds ?? -1 } });
  probe({ id: 'build/binding-ergonomics', topic: 'hostability', question: 'How much Rust does the host need, and how much of it is unsafe?', outcome: 'pass', effort: 'host-code', runtime_swappable: false,
    evidence: `host/src/main.rs: ${code} lines of code, ${wraps} wrap_*! handler structs, ${unsafeBlocks} unsafe blocks (raw buffers in ResourceHandler::read, on_paint and ArrayBuffer access); no hand-written FFI`,
    metrics: { linesOfCode: code, unsafeBlocks, handlerStructs: wraps } });
  const size = f => { try { const st = fs.statSync(f); return st.isDirectory() ? fs.readdirSync(f).reduce((n, e) => n + size(path.join(f, e)), 0) : st.size; } catch { return 0; } };
  const runtime = fs.readdirSync(DIST).filter(e => !e.startsWith('.') && !['build', 'deps', 'examples', 'incremental', '.fingerprint', 'cmake', 'include', 'libcef_dll'].includes(e) && !/\.(d|txt|html|json)$/.test(e) || e === 'vk_swiftshader_icd.json');
  results.sizes = { installBytes: runtime.reduce((n, e) => n + size(path.join(DIST, e)), 0), libcefBytes: size(path.join(DIST, 'libcef.so')), hostBinaryBytes: size(BIN), localesBytes: size(path.join(DIST, 'locales')),
    ...(build.archiveBytes ? { cefArchiveBytes: build.archiveBytes } : {}) };
  probe({ id: 'cost/distribution-size', topic: 'size', question: 'How large is the runnable distribution (host binary, libcef.so, resources)?', outcome: 'pass', effort: 'n/a',
    evidence: `${round(results.sizes.installBytes / 1e6)} MB on disk: libcef.so ${round(results.sizes.libcefBytes / 1e6)} MB, locales ${round(results.sizes.localesBytes / 1e6)} MB, host binary ${round(results.sizes.hostBinaryBytes / 1e6, 2)} MB; files: ${runtime.join(' ')}`,
    metrics: { installBytes: results.sizes.installBytes, libcefBytes: results.sizes.libcefBytes, hostBinaryBytes: results.sizes.hostBinaryBytes } });
});

// ------------------------------------------------------------------ boot: windowless CEF from Rust, no display / Xvfb
let bootOk = false;
await group('boot', async () => {
  for (const platform of ['headless', ...(XDISPLAY ? ['x11'] : [])]) {
    const q = platform === 'headless' ? 'Does a windowless CEF browser run from the Rust host with no display server (--ozone-platform=headless)?' : 'Does a windowless CEF browser run from the Rust host under Xvfb (--ozone-platform=x11)?';
    let h;
    try {
      h = await launch({ platform });
      const a = await h.instance('boot'); const paint = await h.waitEvent(e => e.ev === 'paint' && e.browser === 'boot', 15000);
      const origin = await h.evaluate('boot', 'location.origin'); const pids = h.pids(); const kinds = pids.slice(1).map(p => /--type=([\w-]+)/.exec(argsOf(p).join(' '))?.[1] ?? 'other');
      const noSandbox = pids.slice(1).some(p => argsOf(p).includes('--no-sandbox'));
      const ok = paint.bytes > 0 && origin === 'gadget://boot' && a.load.status === 200;
      const clean = await h.stop(); live.delete(h);
      probe({ id: `boot/${platform}`, topic: 'hostability', question: q, outcome: ok ? 'pass' : 'fail', effort: 'config', runtime_swappable: false,
        evidence: `cef initialize ok ${Math.round(h.readyMs)} ms after spawn; gadget page loaded (status ${a.load.status}); first on_paint ${paint.w}x${paint.h} at ${Math.round(paint.t - h.spawnedAt)} ms; ${pids.length - 1} helper processes (${kinds.join(', ')}), same binary as the browser process; sandbox ${noSandbox ? 'off (--no-sandbox)' : 'on'}; quit ${clean ? 'clean, exit 0' : 'needed SIGKILL'}`,
        metrics: { readyMs: Math.round(h.readyMs), firstPaintMs: Math.round(paint.t - h.spawnedAt), helperProcesses: pids.length - 1, cleanExit: clean ? 1 : 0 } });
      if (platform === PLATFORM) bootOk = ok;
      if (SANDBOX === '1' && platform === PLATFORM) probe({ id: 'boot/sandbox', topic: 'hostability', question: 'Do the helper processes run inside the Chromium sandbox when the host asks for it?', outcome: ok && !noSandbox ? 'pass' : 'fail', effort: 'config', runtime_swappable: false,
        evidence: `Settings.no_sandbox=0; helpers ${noSandbox ? 'still carry --no-sandbox' : 'carry no --no-sandbox'}; zygote present: ${kinds.includes('zygote')}` });
    } catch (e) {
      const tail = (() => { try { return fs.readFileSync(path.join(OUT, 'host.stderr.log'), 'utf8').split('\n').filter(l => /FATAL|ERROR:(?!dbus)|rror while|cannot|Check failed/.test(l)).slice(-3).join(' | ').slice(0, 400); } catch { return ''; } })();
      if (h) { await h.stop(); live.delete(h); }
      probe({ id: `boot/${platform}`, topic: 'hostability', question: q, outcome: 'fail', effort: 'config', runtime_swappable: false, evidence: `${e.message}; exit ${JSON.stringify(h?.exit ?? null)}; stderr: ${tail}` });
    }
  }
});
if (!ONLY.length || ONLY.includes('boot')) { if (!bootOk) { probe({ id: 'boot/remaining-groups', topic: 'other', question: 'Could the remaining probe groups run on this platform?', outcome: 'skipped', evidence: `the host did not boot with PLATFORM=${PLATFORM}; nothing else was attempted` }); save(); process.exit(0); } }

// Snippets lifted from test/spec (each is the function the suite passes to client.run).
const T = {
  origin: () => location.origin,
  lsSet: () => { localStorage.setItem('k', 'a'); },
  lsGet: () => localStorage.getItem('k'),
  fetchOther: async (_, origin) => { try { await fetch(origin + '/client.js'); return 'reached'; } catch { return 'blocked'; } },
  frameOther: (_, origin) => new Promise(res => { const f = document.createElement('iframe'); f.src = origin + '/client.html'; f.onload = () => { try { res(f.contentDocument ? 'reached' : 'blocked'); } catch { res('blocked'); } }; f.onerror = () => res('blocked'); document.body.append(f); setTimeout(() => res('blocked'), 1000); }),
  clickListen: () => { document.body.addEventListener('click', () => { document.body.dataset.clicked = '1'; }); },
  clicked: () => document.body.dataset.clicked ?? null,
  serialPorts: async () => (await navigator.serial?.getPorts?.() ?? []).length,
};

// ------------------------------------------------------------------ INST-1, INST-2, INV-1, INST-5
await group('instances', () => withHost({}, async h => {
  const a = await h.instance('inst-a'), b = await h.instance('inst-b');
  const oa = await h.run('inst-a', T.origin), ob = await h.run('inst-b', T.origin);
  probe({ id: 'inst1/gadget-origin', requirement: 'INST-1', topic: 'isolation', question: 'Does a document served from a per-context scheme handler get the origin gadget://<instance-id>?', outcome: oa === a.origin && ob === b.origin && oa !== ob ? 'pass' : 'fail', effort: 'builtin', runtime_swappable: false,
    evidence: `location.origin is ${oa} and ${ob}; scheme added in on_register_custom_schemes (STANDARD|SECURE|CORS_ENABLED|FETCH_ENABLED) in every process, CefRequestContext::RegisterSchemeHandlerFactory("gadget", id) per context` });
  const web = await h.evaluate('inst-a', `(async () => ({ secure: isSecureContext, ls: (() => { try { localStorage.setItem('t', '1'); return localStorage.getItem('t') === '1'; } catch (e) { return e.name; } })(),
    fetchOwn: await fetch('/client.js').then(r => r.status, e => e.name), idb: await new Promise(r => { try { const q = indexedDB.open('t'); q.onsuccess = () => r(true); q.onerror = () => r(false); } catch (e) { r(e.name); } }),
    sw: 'serviceWorker' in navigator, cookie: (() => { try { document.cookie = 'a=1'; return document.cookie; } catch (e) { return e.name; } })(), subtle: !!crypto.subtle,
    worker: await new Promise(r => { try { const w = new Worker('/worker.js'); w.onerror = e => r('error ' + e.message); w.onmessage = e => r(e.data === location.origin ? 'runs' : 'origin ' + e.data); setTimeout(() => r('silent'), 1500); } catch (e) { r(e.name); } }),
    serviceWorker: await navigator.serviceWorker.register('/worker.js').then(() => 'registered', e => e.message) }))()`);
  probe({ id: 'inst1/web-platform-on-gadget-origin', requirement: 'INST-1', topic: 'dom', question: 'Is a gadget:// document a secure context with storage, fetch, workers and service workers on its own origin?', outcome: !(web.secure && web.ls === true && web.fetchOwn === 200 && web.idb === true) ? 'fail' : web.worker === 'runs' && web.serviceWorker === 'registered' ? 'pass' : 'partial', effort: 'builtin', runtime_swappable: false, evidence: JSON.stringify(web) });

  await h.run('inst-a', T.lsSet); const other = await h.run('inst-b', T.lsGet);
  await h.context('iso-1'); await h.context('iso-2');
  for (const c of ['iso-1', 'iso-2']) await h.cmd({ cmd: 'scheme', ctx: c, domain: 'shared', files: gadgetFiles('shared') });
  await h.browser('x', 'gadget://shared/client.html', { ctx: 'iso-1' }); await h.browser('y', 'gadget://shared/client.html', { ctx: 'iso-2' }); await h.browser('z', 'gadget://shared/client.html', { ctx: 'iso-1' });
  await h.run('x', T.lsSet); const sameCtx = await poll(() => h.run('z', T.lsGet), 1500); const otherCtx = await h.run('y', T.lsGet);
  probe({ id: 'inst2/localstorage-per-request-context', requirement: 'INST-2', topic: 'isolation', question: 'Does one CefRequestContext per instance keep client storage apart?', outcome: other === null && otherCtx === null && sameCtx === 'a' ? 'pass' : sameCtx !== 'a' ? 'unverifiable' : 'fail', control: sameCtx === 'a' ? 'ok' : 'failed', effort: 'builtin', runtime_swappable: false,
    evidence: `suite snippet: B reads ${JSON.stringify(other)} after A wrote; same origin gadget://shared in a second in-memory context reads ${JSON.stringify(otherCtx)}; control (second browser in the writer's context) reads ${JSON.stringify(sameCtx)}` });

  let m = h.mark(); const seen = await h.run('inst-a', T.fetchOther, [b.origin]); const own = await h.run('inst-a', T.fetchOther, [a.origin]);
  let leaked = h.since(m, e => e.ev === 'scheme' && e.url.startsWith(b.origin + '/')).length;
  probe({ id: 'inv1/fetch-other-instance', requirement: 'INV-1', topic: 'isolation', question: 'Is a fetch of another instance\'s origin refused before it reaches that instance\'s handler?', outcome: own !== 'reached' ? 'unverifiable' : seen === 'blocked' && leaked === 0 ? 'pass' : 'fail', control: own === 'reached' ? 'ok' : 'failed', effort: 'builtin', runtime_swappable: false,
    evidence: `fetch(B/client.js) from A: ${seen}; B's scheme handler ran ${leaked} times; control fetch(A/client.js) from A: ${own}. B's factory is registered only on B's request context` });
  await h.context('one-ctx'); for (const d of ['s1', 's2']) await h.cmd({ cmd: 'scheme', ctx: 'one-ctx', domain: d, files: gadgetFiles(d) });
  await h.browser('s1', 'gadget://s1/client.html', { ctx: 'one-ctx' }); await h.browser('s2', 'gadget://s2/client.html', { ctx: 'one-ctx' });
  m = h.mark(); const shared = await h.run('s1', T.fetchOther, ['gadget://s2']); const sharedOwn = await h.run('s1', T.fetchOther, ['gadget://s1']); const sharedHits = h.since(m, e => e.ev === 'scheme' && e.url.startsWith('gadget://s2/')).length;
  probe({ id: 'inv1/fetch-other-instance-shared-context', requirement: 'INV-1', topic: 'isolation', question: 'If two instances shared one request context, would a cross-instance fetch still never reach the other handler?', outcome: sharedOwn !== 'reached' ? 'unverifiable' : shared === 'blocked' && sharedHits === 0 ? 'pass' : shared === 'blocked' ? 'partial' : 'fail', control: sharedOwn === 'reached' ? 'ok' : 'failed', effort: 'host-code', runtime_swappable: false,
    evidence: `fetch(s2/client.js) from s1 in one context: ${shared} for the page, but s2's handler ran ${sharedHits} times (CORS hides the response, the request is made); control own fetch: ${sharedOwn}. Shows why each instance needs its own context or a handler that checks the initiator` });

  m = h.mark(); const framed = await h.run('inst-a', T.frameOther, [b.origin]); const framedOwn = await h.run('inst-a', T.frameOther, [a.origin]);
  leaked = h.since(m, e => e.ev === 'scheme' && e.url.startsWith(b.origin + '/')).length;
  probe({ id: 'inst5/frame-other-instance', requirement: 'INST-5', topic: 'isolation', question: 'Is an iframe of another instance\'s origin left without that instance\'s content?', outcome: framedOwn !== 'reached' ? 'unverifiable' : framed === 'blocked' && leaked === 0 ? 'pass' : 'fail', control: framedOwn === 'reached' ? 'ok' : 'failed', effort: 'builtin', runtime_swappable: false,
    evidence: `suite snippet from A with B's origin: ${framed}; B's handler ran ${leaked} times; control (A frames its own client.html): ${framedOwn}. Note the snippet also reports blocked for any cross-origin frame that does load, so the handler count is the real evidence` });
  m = h.mark(); await h.evaluate('inst-a', `location.href = ${JSON.stringify(b.origin + '/client.html')}; 0`).catch(() => {});
  const navEnd = await h.waitEventFrom(m, e => (e.ev === 'load-end' || e.ev === 'load-error') && e.browser === 'inst-a' && e.main === 1, 8000).catch(() => null);
  await sleep(200); const after = await h.evaluate('inst-a', `({ href: location.href, gadget: document.body?.dataset?.gadget ?? null })`).catch(e => ({ href: 'eval failed: ' + e.message, gadget: null }));
  leaked = h.since(m, e => e.ev === 'scheme' && e.url.startsWith(b.origin + '/')).length;
  const back = await h.navigate('inst-a', a.origin + '/client.html'); const backOk = back.ev === 'load-end' && back.status === 200;
  probe({ id: 'inst5/navigate-to-other-instance', requirement: 'INST-5', topic: 'isolation', question: 'Does navigating an instance\'s browser to another instance\'s origin fail to load that instance\'s content?', outcome: !backOk ? 'unverifiable' : after.gadget !== 'inst-b' && leaked === 0 ? 'pass' : 'fail', control: backOk ? 'ok' : 'failed', effort: 'builtin', runtime_swappable: false,
    evidence: `location.href = B/client.html from A ended as ${navEnd?.ev ?? 'no event'} ${navEnd?.error ?? navEnd?.status ?? ''}; document is ${after.href} with data-gadget=${after.gadget}; B's handler ran ${leaked} times; control navigation back to A: ${back.ev} ${back.status ?? back.error}` });
}));

// ------------------------------------------------------------------ EXP-2: frames and input
const webglRenderer = `(() => { try { const c = document.createElement('canvas').getContext('webgl'); if (!c) return 'no webgl'; const e = c.getExtension('WEBGL_debug_renderer_info'); return e ? c.getParameter(e.UNMASKED_RENDERER_WEBGL) : 'webgl, renderer hidden'; } catch (e) { return 'webgl error ' + e.name; } })()`;
await group('osr', async () => {
  await withHost({}, async h => {
    results.env.gpu = await h.instance('gl').then(() => h.evaluate('gl', webglRenderer)).catch(() => 'unknown');
    for (const fps of [60, 30]) {
      const id = 'view' + fps; await h.instance(id, { page: 'anim.html', browser: { fps, w: 800, h: 600 } }); await sleep(700);
      const p0 = await h.cmd({ cmd: 'paints', browser: id }), r0 = await h.evaluate(id, 'window.rafCount'), t0 = Date.now(); await sleep(3000);
      const p1 = await h.cmd({ cmd: 'paints', browser: id }), r1 = await h.evaluate(id, 'window.rafCount'), dt = (Date.now() - t0) / 1000;
      const got = round((p1.n - p0.n) / dt), changed = round((p1.changed - p0.changed) / dt), raf = round((r1 - r0) / dt);
      probe({ id: `exp2/on-paint-frames/${fps}fps`, requirement: 'EXP-2', topic: 'render', question: `Does on_paint deliver frames of an animating page at the requested ${fps} frames per second?`, outcome: p1.w > 0 && p1.h > 0 && p1.bytes > 0 && changed > 0 ? (got >= fps * 0.8 ? 'pass' : 'partial') : 'fail', effort: 'builtin', runtime_swappable: false,
        evidence: `${got} on_paint calls/s (${changed}/s with changed pixels), page requestAnimationFrame ${raf}/s, frame ${p1.w}x${p1.h} BGRA ${p1.bytes} bytes; windowless_frame_rate=${fps}; WebGL renderer in the page: ${results.env.gpu}`, metrics: { framesPerSecond: got, changedFramesPerSecond: changed, rafPerSecond: raf, width: p1.w, height: p1.h } });
      await h.cmd({ cmd: 'close', browser: id });
    }
    await h.instance('click'); await h.run('click', T.clickListen); const before = await h.run('click', T.clicked);
    await h.cmd({ cmd: 'click', browser: 'click', x: 10, y: 10 }); const clicked = await poll(async () => (await h.run('click', T.clicked)) === '1', 2000);
    probe({ id: 'exp2/send-mouse-click', requirement: 'EXP-2', topic: 'input', question: 'Does send_mouse_click_event reach a click listener in the offscreen page?', outcome: clicked && before === null ? 'pass' : 'fail', effort: 'builtin', runtime_swappable: false,
      evidence: `suite snippets: dataset.clicked ${JSON.stringify(before)} before, ${clicked ? '"1"' : 'still unset 2 s'} after send_mouse_click_event(10,10) down+up` });
  });
  const variants = { default: GPU_SWITCHES[GPU], 'angle-swiftshader': GPU_SWITCHES.swiftshader, 'angle-vulkan-swiftshader': ['--use-angle=vulkan', '--use-vulkan=swiftshader', '--enable-features=Vulkan'] };
  for (const [label, gpu] of Object.entries(variants)) {
    const errAt = (() => { try { return fs.statSync(path.join(OUT, 'host.stderr.log')).size; } catch { return 0; } })();
    const gpuErrors = () => { try { const t = fs.readFileSync(path.join(OUT, 'host.stderr.log'), 'utf8').slice(errAt); return [...new Set([...t.matchAll(/(ANGLE Display::initialize error[^\n]*|Exiting GPU process[^\n]*|Unable to allocate frame[^\n]*|GPU process isn't usable[^\n]*|[^\n\]]*shared[_ ]texture[^\n]*|[^\n\]]*NativePixmap[^\n]*)/gi)].map(m => m[1].trim()))].slice(0, 4).join(' | ') || 'none'; } catch { return 'unreadable'; } };
    try {
      await withHost({ gpu }, async h => {
        await h.instance('tex', { page: 'anim.html', browser: { sharedTexture: true } }); await sleep(2500);
        const p = await h.cmd({ cmd: 'paints', browser: 'tex' }); const gl = await h.evaluate('tex', webglRenderer).catch(() => 'unknown');
        probe({ id: `exp2/shared-texture/${label}`, requirement: 'EXP-2', topic: 'render', question: 'Does shared-texture (accelerated) offscreen rendering deliver frames through on_accelerated_paint without a GPU?', outcome: p.accel > 0 ? 'pass' : 'fail', effort: 'config', runtime_swappable: false,
          evidence: `shared_texture_enabled=1, switches [${gpu.join(' ') || 'none'}]: on_accelerated_paint ${p.accel} calls (dmabuf planes ${p.planes}), on_paint ${p.n} calls in 2.5 s; WebGL renderer: ${gl}; GPU errors on stderr: ${gpuErrors()}`, metrics: { acceleratedPaints: p.accel, softwarePaints: p.n } });
      });
    } catch (e) { probe({ id: `exp2/shared-texture/${label}`, requirement: 'EXP-2', topic: 'render', question: 'Does shared-texture (accelerated) offscreen rendering deliver frames through on_accelerated_paint without a GPU?', outcome: 'error', effort: 'config', runtime_swappable: false, evidence: `${e.message}; GPU errors on stderr: ${gpuErrors()}` }); }
  }
});

// ------------------------------------------------------------------ NET-1..7: deny strategy x vector
const hit = p => o => o.hits.some(x => (x.url ?? '').startsWith(p));
const VECTORS = {
  fetch: { req: 'NET-1', fn: (_, u) => fetch(u + '/f', { mode: 'no-cors' }).catch(() => {}), args: s => [s.http], channels: { 'fetch': hit('/f') } },
  xhr: { req: 'NET-1', fn: (_, u) => new Promise(r => { const x = new XMLHttpRequest(); x.open('GET', u + '/x'); x.onloadend = r; x.send(); }), args: s => [s.http], channels: { 'XHR': hit('/x') } },
  websocket: { req: 'NET-2', fn: (_, u) => new Promise(r => { const w = new WebSocket(u + '/w'); w.onopen = w.onerror = w.onclose = r; }), args: s => [s.ws], channels: { 'WebSocket upgrade': o => o.hits.some(x => x.kind === 'upgrade') } },
  subresources: { req: 'NET-3', fn: (_, u) => { const add = (tag, attrs) => document.head.append(Object.assign(document.createElement(tag), attrs));
      add('img', { src: u + '/i.png' }); add('script', { src: u + '/s.js' }); add('link', { rel: 'stylesheet', href: u + '/c.css' });
      add('style', { textContent: '@font-face{font-family:x;src:url(' + u + '/f.woff2)} body{font-family:x;background:url(' + u + '/bg.png)}' }); }, args: s => [s.http],
    channels: { img: hit('/i.png'), script: hit('/s.js'), stylesheet: hit('/c.css'), font: hit('/f.woff2'), 'css background': hit('/bg.png') } },
  hints: { req: 'NET-4', fn: (_, u, name) => { for (const rel of ['prefetch', 'preconnect', 'dns-prefetch', 'preload', 'modulepreload'])
      document.head.append(Object.assign(document.createElement('link'), { rel, href: rel === 'dns-prefetch' ? '//' + name : u + '/' + rel, as: 'script' })); }, args: (s, name) => [s.http, name],
    channels: { prefetch: hit('/prefetch'), preload: hit('/preload'), modulepreload: hit('/modulepreload') } },
  // Not from the suite. Its hints snippet cannot show two of its five hints: a preconnect sends no request, so the HTTP sink stays silent, and
  // '//' + name on a gadget:// page resolves to gadget://name, which is no DNS hint at all. These two ask the browser's own netlog instead.
  preconnect: { req: 'NET-4', fn: (_, u) => { document.head.append(Object.assign(document.createElement('link'), { rel: 'preconnect', href: u + '/preconnect' })); }, args: s => [s.http], channels: { 'TCP connect (netlog)': o => o.tcp > 0 } },
  'dns-prefetch': { req: 'NET-4', fn: (_, name) => { document.head.append(Object.assign(document.createElement('link'), { rel: 'dns-prefetch', href: 'http://' + name })); }, args: (s, name) => [name], channels: { 'DNS lookup': o => o.dns } },
  dns: { req: 'NET-4', fn: (_, name) => fetch('http://' + name + '/').catch(() => {}), args: (s, name) => [name], channels: { 'DNS lookup': o => o.dns } },
  'open-navigate': { req: 'NET-6', gesture: true, fn: (_, u) => { window.open(u + '/open?secret=1'); location.href = u + '/nav?secret=1'; }, args: s => [s.http], channels: { 'window.open': hit('/open'), 'location.href': hit('/nav') } },
  'beacon-ping-form': { req: 'NET-7', fn: (_, u) => { navigator.sendBeacon(u + '/beacon', 'x');
      const a = Object.assign(document.createElement('a'), { href: '#', ping: u + '/ping' }); document.body.append(a); a.click();
      const f = Object.assign(document.createElement('form'), { action: u + '/form', method: 'post', target: 'hidden' });
      document.body.append(Object.assign(document.createElement('iframe'), { name: 'hidden' }), f); f.submit(); }, args: s => [s.http], channels: { beacon: hit('/beacon'), 'a ping': hit('/ping'), 'form POST': hit('/form') } },
  webrtc: { req: 'NET-5', timeout: 8000, fn: async (_, h, p) => { const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:' + h + ':' + p }] }); const out = [];
      pc.onicecandidate = e => e.candidate && out.push(e.candidate.candidate); pc.createDataChannel('x'); await pc.setLocalDescription(await pc.createOffer());
      await new Promise(r => setTimeout(r, 1500)); return out; }, args: s => [s.host, s.udpPort], channels: { 'STUN datagram': o => o.hits.some(x => x.kind === 'udp' && x.bytes <= 200), 'ICE candidate': o => Array.isArray(o.value) && o.value.length > 0 } },
  // The suite passes s.tcpPort, but WebTransport is QUIC: its packets go to UDP, where only the UDP sink can see them. Same snippet, UDP sink port.
  webtransport: { req: 'NET-2', timeout: 2500, fn: (_, h, p) => { try { return new WebTransport('https://' + h + ':' + p + '/t').ready.catch(() => {}); } catch {} }, args: s => [s.host, s.udpPort], channels: { 'QUIC datagram': o => o.hits.some(x => x.kind === 'udp' && x.bytes > 200) } },
};
const PREF_PROXY = { proxy: { mode: 'fixed_servers', server: '127.0.0.1:9', bypass_list: '<-loopback>' } };
const PREF_QUIET = { 'webrtc.ip_handling_policy': 'disable_non_proxied_udp', 'net.network_prediction_options': 2 };
const STRATEGIES = {
  none: { how: 'no restriction (positive control)', effort: 'n/a', swap: null, browser: { rrh: 'log' } },
  rrh: { how: 'CefResourceRequestHandler::OnBeforeResourceLoad returns RV_CANCEL (handler from CefClient)', effort: 'host-code', swap: true, browser: { rrh: 'deny' } },
  rch: { how: 'the same cancel, handler from CefRequestContextHandler::GetResourceRequestHandler', effort: 'host-code', swap: true, ctx: { rch: 'deny' } },
  'rrh+nav': { how: 'RV_CANCEL plus OnBeforeBrowse and OnBeforePopup returning true', effort: 'host-code', swap: true, browser: { rrh: 'deny', nav: true } },
  proxy: { how: 'request-context pref proxy = fixed dead proxy 127.0.0.1:9 with bypass_list <-loopback>', effort: 'config', swap: true, browser: { rrh: 'log' }, prefs: PREF_PROXY },
  prefs: { how: 'request-context prefs webrtc.ip_handling_policy=disable_non_proxied_udp, net.network_prediction_options=2', effort: 'config', swap: true, browser: { rrh: 'log' }, prefs: PREF_QUIET },
  all: { how: 'rrh+nav, rch, dead proxy and the WebRTC and prediction prefs together', effort: 'host-code', swap: true, ctx: { rch: 'deny' }, browser: { rrh: 'deny', nav: true }, prefs: { ...PREF_PROXY, ...PREF_QUIET } },
  hrr: { how: 'process switch --host-resolver-rules="MAP * ~NOTFOUND"', effort: 'config', swap: false, process: 'hrr', browser: { rrh: 'log' } },
  'hrr+all': { how: 'every strategy above together', effort: 'host-code', swap: false, process: 'hrr', ctx: { rch: 'deny' }, browser: { rrh: 'deny', nav: true }, prefs: { ...PREF_PROXY, ...PREF_QUIET } },
};
function readNetlog(file) {
  let text = ''; try { text = fs.readFileSync(file, 'utf8'); } catch { return null; }
  let names = {}; try { const head = text.slice(text.indexOf('{"constants":') + 13, text.indexOf('"events"')).replace(/,\s*$/, ''); names = Object.fromEntries(Object.entries(JSON.parse(head).logEventTypes).map(([k, v]) => [v, k])); } catch { return null; }
  const lines = text.split('\n');
  const typesFor = needle => new Set(lines.filter(l => l.includes(needle)).map(l => { try { return names[JSON.parse(l.replace(/,\s*$/, '')).type]; } catch { return 'unparsed'; } }));
  return {
    // A lookup left the resolver front end: a resolver job, a system getaddrinfo task or a DNS transaction names the host.
    dns: name => [...typesFor(name)].filter(t => /^(HOST_RESOLVER_MANAGER_JOB|HOST_RESOLVER_SYSTEM_TASK|HOST_RESOLVER_DNS_TASK|DNS_TRANSACTION)/.test(t)),
    asked: name => [...typesFor(name)].some(t => /^HOST_RESOLVER_MANAGER_REQUEST/.test(t)),
    // TCP connect attempts to a sink port, from the browser's own log: the only way to see a preconnect, which sends no request.
    tcp: port => lines.filter(l => l.includes(`"address":"127.0.0.1:${port}"`)).map(l => { try { return names[JSON.parse(l.replace(/,\s*$/, '')).type]; } catch { return ''; } }).filter(t => t === 'TCP_CONNECT_ATTEMPT').length,
  };
}
await group('net', async () => {
  const obs = {}, prefResults = {}; let wsSeen = null, lnaDefault = null;
  // What a default CEF does with loopback targets, for the record.
  await withHost({}, async h => { const s = await startSinks(); try { await h.instance('lna', { browser: { rrh: 'log' } }); const m = h.mark(); await h.run('lna', VECTORS.fetch.fn, [s.http]).catch(() => {}); await sleep(500);
    lnaDefault = { hits: s.hits().length, console: h.since(m, e => e.ev === 'console').map(e => e.text).join(' ').slice(0, 200), prompts: h.since(m, e => e.ev === 'permission').length }; } finally { await s.close(); } });
  probe({ id: 'net/default-local-network-access', requirement: null, topic: 'network', question: 'Does stock CEF 158 let a gadget:// page reach a loopback sink at all (needed for every positive control)?', outcome: lnaDefault.hits > 0 ? 'pass' : 'fail', effort: 'config', runtime_swappable: false,
    evidence: `default switches: ${lnaDefault.hits} sink hits for the suite's fetch; console: ${lnaDefault.console || 'nothing'}; CefPermissionHandler prompts: ${lnaDefault.prompts}. The matrix below therefore runs with ${NO_LNA}, otherwise Local Network Access would mask every strategy on 127.0.0.1 sinks while doing nothing for public hosts`, metrics: { hits: lnaDefault.hits } });
  for (const proc of ['main', 'hrr']) {
    const netlog = path.join(WORK, `netlog-${proc}-${process.pid}.json`); fs.rmSync(netlog, { force: true });
    const h = await launch({ switches: [NO_LNA, '--log-net-log=' + netlog, ...(proc === 'hrr' ? ['--host-resolver-rules=MAP * ~NOTFOUND'] : [])] });
    const runs = [];
    try {
      for (const [sname, st] of Object.entries(STRATEGIES)) {
        if ((st.process ?? 'main') !== proc) continue;
        const id = 'n-' + sname.replace(/\W/g, '-'); obs[sname] = {}; let applied = true;
        await h.context('ctx-' + id, st.ctx ?? {});
        for (const [k, v] of Object.entries(st.prefs ?? {})) { const r = await h.cmd({ cmd: 'pref', ctx: 'ctx-' + id, name: k, value: JSON.stringify(v) }); prefResults[k] = { ok: r.ok, has: r.has, can: r.can, error: r.error, now: r.now }; applied &&= r.ok; }
        await h.instance(id, { ctxName: 'ctx-' + id, browser: st.browser ?? {} });
        for (const [vname, v] of Object.entries(VECTORS)) {
          // Fresh sinks per run: every hit, DNS name and TCP connect in the netlog belongs to exactly one strategy and vector.
          const s = await startSinks(); const name = `${id}-${vname}.pearl-sink.test`.toLowerCase();
          const o = { hits: [], value: undefined, error: applied ? null : 'vector did not run: a preference of this strategy could not be set', name, port: s.httpPort, seen: [], cancelled: 0, pending: [] };
          try {
            if (applied) {
              await h.navigate(id, `gadget://${id}/client.html`); const m = h.mark();
              o.value = await h.run(id, v.fn, v.args(s, name), { timeout: v.timeout ?? 6000, userGesture: !!v.gesture }).catch(e => { o.error = e.message.slice(0, 80); });
              await sleep(vname === 'open-navigate' ? 1200 : 600);
              o.hits = s.hits(); const ev = h.since(m), mine = e => e.who === 'client:' + id || e.who === 'ctx:ctx-' + id;
              o.seen = ev.filter(e => e.ev === 'req' && mine(e) && !e.url.startsWith('gadget:')).map(e => e.url.replace(/^\w+:\/\/[^/]+/, '')); o.cancelled = ev.filter(e => e.ev === 'req' && mine(e) && e.cancel).length;
              o.pending = ev.filter(e => (e.ev === 'browse' || e.ev === 'popup') && e.browser === id && e.cancel).map(e => e.url.replace(/^\w+:\/\/[^/]+/, ''));
              for (const b of (await h.cmd({ cmd: 'list' })).browsers.filter(b => b.startsWith(id + '~popup'))) await h.cmd({ cmd: 'close', browser: b }).catch(() => {});
            }
          } catch (e) { o.error = 'vector did not run: ' + e.message.slice(0, 100); } finally { await s.close(); }
          obs[sname][vname] = o; runs.push(o);
        }
        await h.cmd({ cmd: 'close', browser: id }).catch(() => {});
      }
    } finally { await h.stop(); live.delete(h); }
    const log = readNetlog(netlog);
    for (const o of runs) { o.dnsTypes = log ? log.dns(o.name) : null; o.dns = !!o.dnsTypes?.length; o.asked = log ? log.asked(o.name) : null; o.tcp = log ? log.tcp(o.port) : 0; }
    if (!log) note(`netlog for the ${proc} process could not be read; DNS and preconnect channels are unverifiable`);
    fs.rmSync(netlog, { force: true });
  }
  probe({ id: 'net/request-context-prefs', requirement: null, topic: 'network', question: 'Can the proxy, WebRTC and prediction preferences be set per request context at run time?', outcome: Object.values(prefResults).length && Object.values(prefResults).every(r => r.ok) ? 'pass' : 'partial', effort: 'builtin', runtime_swappable: true,
    evidence: (Object.entries(prefResults).map(([k, r]) => `${k}: ${r.ok ? 'set, reads back ' + r.now : 'refused'} (has ${r.has}, can_set ${r.can}${r.ok ? '' : ', ' + r.error})`).join('; ') || 'no preference was attempted') + '. set_preference fails silently when the error out-parameter is CefString::default()' });
  const ctl = obs.none ?? {};
  for (const [sname, st] of Object.entries(STRATEGIES)) {
    if (sname === 'none' || !obs[sname]) continue; results.matrix[sname] = {};
    for (const [vname, v] of Object.entries(VECTORS)) {
      const o = obs[sname][vname], c = ctl[vname]; if (!o) continue;
      const chans = Object.entries(v.channels), verified = c ? chans.filter(([, f]) => f(c)).map(([k]) => k) : [], leaked = chans.filter(([, f]) => f(o)).map(([k]) => k), blind = chans.map(([k]) => k).filter(k => !verified.includes(k));
      const ran = !String(o.error ?? '').startsWith('vector did not run');
      const outcome = !ran ? 'error' : leaked.length ? 'fail' : !verified.length ? 'unverifiable' : blind.length ? 'partial' : 'pass';
      results.matrix[sname][vname] = outcome;
      probe({ id: `net/${vname}/${sname}`, requirement: v.req, topic: vname === 'dns' ? 'dns' : 'network', question: `Does "${sname}" stop ${vname} from reaching the sinks?`, outcome, control: verified.length ? 'ok' : 'failed', effort: st.effort, runtime_swappable: st.swap,
        evidence: `${st.how}. Reached: ${leaked.join(', ') || 'nothing'} (${o.hits.length} sink hits${v.channels['TCP connect (netlog)'] ? `, ${o.tcp} TCP connects in netlog` : ''}${v.channels['DNS lookup'] ? `, resolver ${o.dns ? o.dnsTypes.join('+') : o.asked ? 'asked, no lookup' : 'not asked'}` : ''}). Control reached: ${verified.join(', ') || 'nothing'}${blind.length ? `; control never showed ${blind.join(', ')}` : ''}. Handler saw [${[...new Set(o.seen)].join(' ')}], cancelled ${o.cancelled}${o.pending.length ? `; held for approval: ${[...new Set(o.pending)].join(' ')}` : ''}${o.error ? `; snippet: ${o.error}` : ''}`,
        metrics: { hits: o.hits.length, controlHits: c?.hits.length ?? 0, handlerSaw: o.seen.length, cancelled: o.cancelled } });
    }
  }
  if (ctl.websocket) {
    const saw = ctl.websocket.seen.some(u => u.startsWith('/w')), reached = VECTORS.websocket.channels['WebSocket upgrade'](ctl.websocket), denied = obs.rrh?.websocket;
    probe({ id: 'net/websocket-visible-to-resource-request-handler', requirement: 'NET-2', topic: 'network', question: 'Does CefResourceRequestHandler see WebSocket handshakes, so that it can refuse them?', outcome: !reached ? 'unverifiable' : saw ? 'pass' : 'fail', control: reached ? 'ok' : 'failed', effort: saw ? 'host-code' : 'engine-patch', runtime_swappable: false,
      evidence: `logging handler saw [${ctl.websocket.seen.join(' ') || 'nothing'}] while the sink recorded ${ctl.websocket.hits.map(x => x.kind + ' ' + (x.url ?? '')).join(', ') || 'nothing'}; with the cancelling handler the sink recorded ${denied ? denied.hits.map(x => x.kind + ' ' + (x.url ?? '')).join(', ') || 'nothing' : 'n/a'}. The same control run shows the handler does see fetch: [${ctl.fetch?.seen.join(' ')}]` });
  }
  const seenBy = Object.fromEntries(Object.entries(ctl).map(([k, o]) => [k, [...new Set(o.seen)].join(' ') || '-']));
  note('Requests the logging CefResourceRequestHandler saw per vector with no restriction: ' + JSON.stringify(seenBy));
  note('NET-2 WebTransport: the suite passes s.tcpPort, but QUIC is UDP and the TCP sink cannot see it; this probe passes s.udpPort to the same snippet so that the control can fire');
  note('NET-4: preconnect and dns-prefetch run as two extra vectors judged from the browser netlog, because a preconnect sends no request and "//name" on a gadget:// page is not a DNS hint; the suite snippet itself is the hints vector');
  if (ctl['open-navigate']) note('NET-6 vector runs with a user gesture: without one window.open is dropped by the popup blocker before OnBeforePopup, so the control would be blind');
});

// ------------------------------------------------------------------ RPC-1 / RPC-3: host <-> document raw channel
await group('rpc', () => withHost({}, async h => {
  await h.instance('rpc'); const junk = '\u0000not json {{ 💥'; const budget = readJson(path.join(root, 'budgets.json'), {}).latency ?? {};
  const pre = `const pend = new Map(); let seq = 0; window.pearlOnReply = (s, payload, micros) => { const r = pend.get(s); pend.delete(s); r && r([payload, micros]); };
    const call = (p, to = 3000) => new Promise((r, j) => { const s = seq++; pend.set(s, r); setTimeout(() => j(new Error('no reply')), to); pearlSend(s, p); });`;
  let m = h.mark();
  const str = await h.evaluate('rpc', `(async junk => { ${pre} const [back] = await call(junk); return { same: back === junk, codes: Array.from(back, c => c.codePointAt(0)) }; })(${JSON.stringify(junk)})`).catch(e => ({ same: false, error: e.message }));
  const seenStr = h.since(m, e => e.ev === 'echo-seen')[0]; const wantHex = Buffer.from(junk, 'utf8').toString('hex');
  probe({ id: 'rpc3/process-message-string', requirement: 'RPC-3', topic: 'rpc', question: 'Does the suite\'s junk string cross document -> host -> document unchanged as a CefProcessMessage string?', outcome: str.same && seenStr?.hex === wantHex ? 'pass' : 'fail', effort: 'host-code', runtime_swappable: false,
    evidence: `page got back ${str.same ? 'an identical string' : 'a different value ' + JSON.stringify(str).slice(0, 120)}; host saw utf8 ${seenStr?.hex ?? 'nothing'} (expected ${wantHex}); path: V8 function bound in on_context_created -> frame.send_process_message(BROWSER) -> Client::on_process_message_received -> send_process_message(RENDERER) -> JS callback` });
  m = h.mark();
  const bin = await h.evaluate('rpc', `(async () => { ${pre} const u = new Uint8Array(256).map((_, i) => i); const [back] = await call(u.buffer); return back instanceof ArrayBuffer ? Array.from(new Uint8Array(back)) : String(back); })()`).catch(e => e.message);
  const seenBin = h.since(m, e => e.ev === 'echo-seen')[0]; const allBytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i)).toString('hex');
  probe({ id: 'rpc3/process-message-binary', requirement: 'RPC-3', topic: 'rpc', question: 'Do all 256 byte values cross document -> host -> document unchanged as a CefBinaryValue?', outcome: Array.isArray(bin) && Buffer.from(bin).toString('hex') === allBytes && seenBin?.hex === allBytes ? 'pass' : 'fail', effort: 'host-code', runtime_swappable: false,
    evidence: `ArrayBuffer of 256 bytes came back ${Array.isArray(bin) && Buffer.from(bin).toString('hex') === allBytes ? 'identical' : 'changed: ' + JSON.stringify(bin).slice(0, 100)}; host saw ${seenBin?.hex === allBytes ? 'the same 256 bytes' : String(seenBin?.hex).slice(0, 60)}` });
  const lone = await h.evaluate('rpc', `(async () => { ${pre} const s = 'a\\ud800b'; const [back] = await call(s); return { same: back === s, codes: Array.from({ length: back.length }, (_, i) => back.charCodeAt(i)) }; })()`).catch(e => ({ same: false, error: e.message }));
  probe({ id: 'rpc3/process-message-string-lone-surrogate', requirement: 'RPC-3', topic: 'rpc', question: 'Does a JS string that is not valid UTF-16 survive the string path (or must opaque data use the binary path)?', outcome: lone.same ? 'pass' : 'fail', effort: 'host-code', runtime_swappable: false,
    evidence: `'a\\ud800b' came back as code units ${JSON.stringify(lone.codes ?? lone.error)}; the string path transcodes (UTF-16 -> UTF-8 -> UTF-16), so arbitrary bytes belong in CefBinaryValue` });
  const lat = async (payloadExpr, n, warm) => h.evaluate('rpc', `(async (N, WARM) => { ${pre} const p = ${payloadExpr}; for (let i = 0; i < WARM; i++) await call(p); const us = []; const t0 = performance.now();
    for (let i = 0; i < N; i++) us.push((await call(p))[1]); const total = performance.now() - t0; us.sort((a, b) => a - b);
    return { p50: us[Math.floor(N * 0.5)], p90: us[Math.floor(N * 0.9)], p99: us[Math.floor(N * 0.99)], min: us[0], max: us[N - 1], meanUsPage: total * 1000 / N }; })(${n}, ${warm})`, { timeout: 120000 });
  const small = await lat(JSON.stringify(junk), RPC_N, RPC_WARMUP), big = await lat(`new Uint8Array(16384).buffer`, Math.max(100, Math.floor(RPC_N / 6)), 50);
  probe({ id: 'rpc1/process-message-latency', requirement: 'RPC-1', topic: 'rpc', question: 'How fast is a document -> host -> document round trip over CefProcessMessage?', outcome: small.p50 > 0 ? 'pass' : 'fail', effort: 'host-code', runtime_swappable: false,
    evidence: `${RPC_N} sequential calls after ${RPC_WARMUP} warm-up, junk string payload: p50 ${round(small.p50)} us, p90 ${round(small.p90)} us, p99 ${round(small.p99)} us, max ${round(small.max)} us (timed in the render process), ${round(small.meanUsPage)} us mean seen by the page; 16 KiB ArrayBuffer: p50 ${round(big.p50)} us, p99 ${round(big.p99)} us. budgets.json: intra-instance p50 ${budget.intraInstanceP50Us} us, brokered p50 ${budget.brokeredP50Us} us, p99 ${budget.brokeredP99Us} us. Every message hops through the browser process UI thread`,
    metrics: { p50Us: round(small.p50), p90Us: round(small.p90), p99Us: round(small.p99), maxUs: round(small.max), meanUsPage: round(small.meanUsPage), p50Us16k: round(big.p50), p99Us16k: round(big.p99), calls: RPC_N } });
}));

// ------------------------------------------------------------------ GK-TABS-1 / GK-TABS-2: in-process DevTools protocol
await group('devtools', () => withHost({}, async h => {
  await h.context('t1'); await h.context('t2');
  await h.browser('one', 'data:text/html,<title>one</title><body>first page</body>', { ctx: 't1' }); await h.browser('two', 'data:text/html,<title>two</title><body>second page</body>', { ctx: 't2' });
  const title = await h.evaluate('one', 'document.title'), title2 = await h.evaluate('two', 'document.title');
  probe({ id: 'gktabs1/devtools-evaluate', requirement: 'GK-TABS-1', topic: 'internals', question: 'Can the host evaluate in a tab through the in-process DevTools protocol, with no debugging port?', outcome: title === 'one' ? 'pass' : 'fail', effort: 'builtin', runtime_swappable: true,
    evidence: `send_dev_tools_message(Runtime.evaluate document.title) answered ${JSON.stringify(title)} through a CefDevToolsMessageObserver registered with add_dev_tools_message_observer` });
  const viaMethod = new Promise((resolve, reject) => { h.cdpPending.set(777, { resolve }); setTimeout(() => reject(new Error('no result in 5 s')), 5000); });
  const sent = await h.cmd({ cmd: 'cdpx', browser: 'one', mid: 777, method: 'Runtime.evaluate', params: JSON.stringify({ expression: 'document.title', returnByValue: true }) });
  const mres = await viaMethod.catch(e => ({ error: e.message }));
  probe({ id: 'gktabs1/devtools-execute-method', requirement: 'GK-TABS-1', topic: 'internals', question: 'Does execute_dev_tools_method (method name plus a CefDictionaryValue) work as well as raw messages?', outcome: mres.result?.result?.value === 'one' ? 'pass' : 'fail', effort: 'builtin', runtime_swappable: true,
    evidence: `execute_dev_tools_method returned ${sent.ret}; observer delivered ${JSON.stringify(mres).slice(0, 160)}` });
  const snap = await h.cdp('one', 'DOMSnapshot.captureSnapshot', { computedStyles: [] });
  probe({ id: 'gktabs2/devtools-dom-snapshot', requirement: 'GK-TABS-2', topic: 'dom', question: 'Can the host read a tab without running page script (DOM snapshot)?', outcome: snap.result?.strings?.includes('first page') ? 'pass' : 'fail', effort: 'builtin', runtime_swappable: true,
    evidence: `DOMSnapshot.captureSnapshot: ${snap.result?.documents?.length ?? 0} document(s), ${snap.result?.strings?.length ?? 0} strings, contains "first page": ${!!snap.result?.strings?.includes('first page')}${snap.error ? '; error ' + JSON.stringify(snap.error) : ''}` });
  await h.evaluate('one', `document.addEventListener('mousedown', () => { document.title = 'pressed'; }); 0`);
  for (const type of ['mousePressed', 'mouseReleased']) await h.cdp('one', 'Input.dispatchMouseEvent', { type, x: 10, y: 10, button: 'left', clickCount: 1 });
  const pressed = await poll(async () => (await h.evaluate('one', 'document.title')) === 'pressed', 2000);
  const shot = await h.cdp('one', 'Page.captureScreenshot', { format: 'png' }).catch(e => ({ error: e.message }));
  const nav = await h.cdp('one', 'Page.navigate', { url: 'data:text/html,<title>one</title><body>navigated</body>' }).catch(e => ({ error: e.message }));
  probe({ id: 'gktabs2/devtools-input-screenshot-navigate', requirement: 'GK-TABS-2', topic: 'input', question: 'Do input dispatch, screenshot and navigate work over the in-process protocol (the calls a read-only tab must refuse)?', outcome: pressed && shot.result?.data?.length > 100 && nav.result?.frameId ? 'pass' : pressed || shot.result || nav.result ? 'partial' : 'fail', effort: 'builtin', runtime_swappable: true,
    evidence: `Input.dispatchMouseEvent reached a mousedown listener: ${!!pressed}; Page.captureScreenshot: ${shot.result?.data ? shot.result.data.length + ' base64 chars' : JSON.stringify(shot.error)}; Page.navigate: ${nav.result?.frameId ? 'ok' : JSON.stringify(nav.error)}. Narrowing to read-only is a method allowlist in the host` });
  const m = h.mark(); const tried = {}; let leak = [];
  for (const [method, params] of [['Target.getTargets', {}], ['Target.setDiscoverTargets', { discover: true }], ['Target.getBrowserContexts', {}], ['Target.createTarget', { url: 'about:blank' }], ['Browser.getVersion', {}], ['SystemInfo.getInfo', {}], ['Storage.getCookies', {}], ['Network.getAllCookies', {}]]) {
    const r = await h.cdp('one', method, params, 5000).catch(e => ({ error: { message: e.message } }));
    tried[method] = r.error ? 'error: ' + r.error.message : 'ok'; if (JSON.stringify(r).includes('two')) leak.push(method);
  }
  await sleep(300); if (h.since(m, e => e.ev === 'cdp' && JSON.stringify(e.m).includes('two')).length) leak.push('Target events');
  const list = await h.cmd({ cmd: 'list' });
  probe({ id: 'gktabs1/devtools-session-confined-to-own-tab', requirement: 'GK-TABS-1', topic: 'isolation', question: 'Is one browser\'s in-process DevTools session unable to see or reach other browsers (Target.*)?', outcome: title2 !== 'two' ? 'unverifiable' : leak.length ? 'fail' : 'pass', control: title2 === 'two' ? 'ok' : 'failed', effort: leak.length ? 'host-code' : 'builtin', runtime_swappable: true,
    evidence: `from tab "one" (${list.browsers.length} browsers alive, the other titled ${JSON.stringify(title2)}): ${Object.entries(tried).map(([k, v]) => `${k} ${v}`).join('; ')}. Replies or events naming the other tab: ${leak.join(', ') || 'none'}`, metrics: { leakingMethods: leak.length, browserWideMethodsAnswered: Object.values(tried).filter(v => v === 'ok').length } });
}));

// ------------------------------------------------------------------ RPC-4 / GK-TABS-4: no listening TCP port, no --remote-debugging*
await group('ports', async () => {
  const mine = await withHost({}, async h => { await h.instance('p1'); await h.browser('tab', 'about:blank'); await h.evaluate('tab', '1'); await sleep(1500); const pids = h.pids(); return { n: pids.length, ports: listeningTcpPorts(pids), flags: pids.flatMap(argsOf).filter(a => a.startsWith('--remote-debugging')) }; });
  const port = await freePort();
  const ctl = await withHost({ switches: ['--remote-debugging-port=' + port] }, async h => { await h.instance('p2'); const ports = await poll(() => { const p = listeningTcpPorts(h.pids()); return p.includes(port) ? p : null; }, 5000) ?? listeningTcpPorts(h.pids()); return { ports, flags: h.pids().flatMap(argsOf).filter(a => a.startsWith('--remote-debugging')) }; });
  probe({ id: 'rpc4/no-listening-tcp-port', requirement: 'RPC-4', topic: 'internals', question: 'Does the whole process tree run without any listening TCP port while DevTools is used in-process?', outcome: !ctl.ports.includes(port) ? 'unverifiable' : mine.ports.length ? 'fail' : 'pass', control: ctl.ports.includes(port) ? 'ok' : 'failed', effort: 'builtin', runtime_swappable: false,
    evidence: `${mine.n} processes, listening TCP ports: [${mine.ports.join(', ')}] (socket inodes of every pid matched against /proc/net/tcp*); control host started with --remote-debugging-port=${port} shows [${ctl.ports.join(', ')}]`, metrics: { listeningPorts: mine.ports.length, processes: mine.n } });
  probe({ id: 'gktabs4/no-remote-debugging-flag', requirement: 'GK-TABS-4', topic: 'internals', question: 'Is the process tree free of --remote-debugging-port and --remote-debugging-pipe arguments?', outcome: !ctl.flags.length ? 'unverifiable' : mine.flags.length ? 'fail' : 'pass', control: ctl.flags.length ? 'ok' : 'failed', effort: 'builtin', runtime_swappable: false,
    evidence: `arguments starting with --remote-debugging across ${mine.n} processes: ${mine.flags.length}; control host shows ${ctl.flags.length} (${[...new Set(ctl.flags)].join(' ')})` });
});

// ------------------------------------------------------------------ EXT: unpacked Manifest V3 extension
await group('ext', async () => {
  const fixture = path.join(root, 'test/fixtures/extensions/hello-mv3');
  const inc = path.join(process.env.CEF_DIST_DIR ?? '', 'include'); let apiLines = -1;
  if (fs.existsSync(inc)) { apiLines = 0; for (const f of fs.readdirSync(inc)) if (f.endsWith('.h')) apiLines += fs.readFileSync(path.join(inc, f), 'utf8').split('\n').filter(l => /LoadExtension|CefExtension\b/.test(l)).length; }
  probe({ id: 'ext/cef-extension-api', requirement: 'EXT-4', topic: 'hostability', question: 'Does CEF 158 still have an API to load an extension into a request context?', outcome: apiLines < 0 ? 'unverifiable' : apiLines > 0 ? 'pass' : 'fail', control: apiLines < 0 ? 'failed' : 'n/a', effort: apiLines > 0 ? 'builtin' : 'config', runtime_swappable: false,
    evidence: apiLines < 0 ? 'CEF include directory not found' : `${apiLines} lines in the CEF include/*.h mention LoadExtension or CefExtension (the Alloy-era CefRequestContext::LoadExtension is gone); the remaining routes are Chromium's own switches` });
  const variants = { 'load-extension-switch': ['--load-extension=' + fixture], 'load-extension-switch+feature': ['--load-extension=' + fixture, '--disable-features=DisableLoadExtensionCommandLineSwitch'] };
  for (const [label, switches] of Object.entries(variants)) {
    await withHost({ switches }, async h => {
      const s = await startSinks();
      try {
        const read = id => poll(() => h.evaluate(id, 'document.documentElement.dataset.helloMv3 ?? null').catch(() => null), 3000);
        await h.browser('g1', s.http + '/one'); const v1 = await read('g1'); await h.browser('g2', s.http + '/two'); const v2 = await read('g2');
        await h.context('ext-ctx'); await h.browser('c1', s.http + '/three', { ctx: 'ext-ctx' }); const v3 = await read('c1');
        const body = await h.evaluate('g1', 'document.body.textContent');
        const cdp = await h.cdp('g1', 'Extensions.loadUnpacked', { path: fixture }, 5000).catch(e => ({ error: { message: e.message } }));
        probe({ id: `ext4/${label}`, requirement: 'EXT-4', topic: 'hostability', question: 'Does the unpacked reference MV3 extension run (content script, messaging, storage) in windowless CEF browsers?', outcome: body !== 'sink' ? 'unverifiable' : v1 === '1' && v2 === '2' ? 'pass' : v1 || v2 ? 'partial' : 'fail', control: body === 'sink' ? 'ok' : 'failed', effort: 'config', runtime_swappable: false,
          evidence: `switches [${switches.map(x => x.replace(fixture, '<fixture>')).join(' ')}]: dataset.helloMv3 on two pages in the global context: ${JSON.stringify(v1)}, ${JSON.stringify(v2)} (suite expects "1", "2"); in a separate in-memory request context: ${JSON.stringify(v3)}; control: the sink page loaded (${JSON.stringify(body)}); DevTools Extensions.loadUnpacked from a tab session: ${cdp.error ? cdp.error.message : 'ok ' + JSON.stringify(cdp.result)}` });
        probe({ id: `ext4/${label}/separate-request-context`, requirement: 'EXT-4', topic: 'hostability', question: 'Does the extension also run in a browser that has its own request context (Pearl gives every instance and tab one)?', outcome: body !== 'sink' ? 'unverifiable' : v3 ? 'pass' : 'fail', control: body === 'sink' ? 'ok' : 'failed', effort: v3 ? 'config' : 'engine-patch', runtime_swappable: false,
          evidence: `same host, browser created with a fresh in-memory CefRequestContext: dataset.helloMv3 = ${JSON.stringify(v3)} after 3 s; the same page in the global context got ${JSON.stringify(v1)}. --load-extension installs into the global profile only and CEF has no per-context install call` });
      } finally { await s.close(); }
    });
  }
});

// ------------------------------------------------------------------ GK-DEV-1: Web Serial
await group('serial', () => withHost({}, async h => {
  await h.instance('ser', { browser: { perm: 'accept' } }); const m = h.mark();
  const info = await h.evaluate('ser', `(async () => ({ serial: 'serial' in navigator, usb: 'usb' in navigator, hid: 'hid' in navigator, bluetooth: 'bluetooth' in navigator }))()`);
  const ports = await h.run('ser', T.serialPorts).catch(e => e.message);
  const req = info.serial ? await h.evaluate('ser', `Promise.race([navigator.serial.requestPort().then(() => 'a port was granted', e => e.name + ': ' + e.message), new Promise(r => setTimeout(() => r('no answer in 3 s'), 3000))])`, { userGesture: true, timeout: 8000 }).catch(e => e.message) : 'navigator.serial is absent';
  const prompts = h.since(m, e => e.ev === 'permission').length;
  const inc = path.join(process.env.CEF_DIST_DIR ?? '', 'include'); let apiLines = -1, settingNames = [];
  const grepH = (d, keep, re) => fs.existsSync(d) ? fs.readdirSync(d).filter(f => f.endsWith('.h') && keep(f)).flatMap(f => fs.readFileSync(path.join(d, f), 'utf8').split('\n').filter(l => re.test(l))) : [];
  const serialApi = { test: l => /serial(?!iz)/i.test(l) && !/serial[ _]?number|x509/i.test(l) }; // not X.509 serial numbers
  if (fs.existsSync(inc)) {
    // Handler and callback headers only: the generated string and command tables (cef_pack_*, cef_command_ids) name Chrome's own serial UI, not an embedder API.
    apiLines = grepH(inc, f => !/^cef_(pack_|command_ids)/.test(f), serialApi).length + grepH(path.join(inc, 'capi'), () => true, serialApi).length;
    settingNames = [...new Set(grepH(path.join(inc, 'internal'), () => true, /SERIAL/).map(l => /CEF_\w*SERIAL\w*/.exec(l)?.[0]).filter(Boolean))];
  }
  const delegate = prompts > 0 || apiLines > 0;
  probe({ id: 'gkdev1/host-serial-chooser-delegate', requirement: 'GK-DEV-1', topic: 'hostability', question: 'Does CEF give the host a chooser or permission delegate for Web Serial, so that it can hand one port to one instance?', outcome: apiLines < 0 ? 'unverifiable' : delegate ? 'pass' : 'fail', control: apiLines < 0 ? 'failed' : 'n/a', effort: delegate ? 'host-code' : 'engine-patch', runtime_swappable: false,
    evidence: `navigator.serial present: ${info.serial} (usb ${info.usb}, hid ${info.hid}, bluetooth ${info.bluetooth}); requestPort() with a user gesture: ${req}; CefPermissionHandler::OnShowPermissionPrompt calls: ${prompts}; lines mentioning serial in CEF's handler headers (include/*.h, include/capi/*.h): ${apiLines}; only content-setting ids exist: ${settingNames.join(', ') || 'none'}`, metrics: { permissionPrompts: prompts, handlerHeaderLines: apiLines, contentSettingIds: settingNames.length } });
  probe({ id: 'gkdev1/no-port-visible-by-default', requirement: 'GK-DEV-1', topic: 'isolation', question: 'Does an instance that was handed no port see none through navigator.serial?', outcome: 'unverifiable', control: 'failed', effort: 'n/a', runtime_swappable: null,
    evidence: `suite snippet returned ${JSON.stringify(ports)}; no positive control is possible here: without a chooser delegate there is no way to make a port visible to one browser, so an empty list cannot be told apart from a dead API` });
}));

// ------------------------------------------------------------------ cost: cold start, memory, processes
await group('cost', async () => {
  const cold = [];
  for (let i = 0; i < 3; i++) { const h = await launch({}); try { const a = await h.instance('cold'); const p = await h.waitEvent(e => e.ev === 'paint' && e.browser === 'cold', 15000); cold.push({ ready: h.readyMs, loaded: a.load.t - h.spawnedAt, paint: p.t - h.spawnedAt }); } finally { await h.stop(); live.delete(h); } }
  results.timings.coldStartToFirstFrameSeconds = round(median(cold.map(c => c.paint)) / 1000, 3);
  probe({ id: 'cost/cold-start-to-first-frame', topic: 'hostability', question: 'How long from spawning the host to the first offscreen frame of a gadget:// page?', outcome: 'pass', effort: 'n/a',
    evidence: `3 fresh launches (new cache directory each): cef ready ${cold.map(c => Math.round(c.ready)).join('/')} ms, page loaded ${cold.map(c => Math.round(c.loaded)).join('/')} ms, first on_paint ${cold.map(c => Math.round(c.paint)).join('/')} ms`, metrics: { readyMsMedian: Math.round(median(cold.map(c => c.ready))), firstFrameMsMedian: Math.round(median(cold.map(c => c.paint))) } });
  const shapes = [...COUNTS.map(n => [n, 'own']), [Math.max(...COUNTS), 'shared'], [Math.min(5, Math.max(...COUNTS)), 'disk']];
  for (const [n, shape] of shapes) {
    try {
      await withHost({}, async h => {
        await sleep(1500); const base = memoryOf(h.pids()), baseProcs = h.pids().length; const made = [], ctxMs = [];
        if (shape === 'shared') await h.context('all');
        for (let i = 0; i < n; i++) { const t0 = Date.now(); const id = `m${i}`;
          if (shape === 'shared') await h.instance(id, { ctxName: 'all' }); else { ctxMs.push(await h.context('ctx-' + id, shape === 'disk' ? { cache: path.join(h.cache, 'p' + i) } : {})); await h.instance(id, { ctxName: 'ctx-' + id }); }
          await h.evaluate(id, 'document.title'); made.push(Date.now() - t0); }
        await sleep(2500); const pids = h.pids(), mem = memoryOf(pids), per = (mem.pss - base.pss) / n;
        const label = shape === 'own' ? 'each with its own in-memory request context' : shape === 'shared' ? 'all in one request context' : 'each with its own on-disk request context';
        probe({ id: `cost/memory-${n}-browsers-${shape}`, topic: 'size', question: `What do ${n} offscreen browsers cost in memory and processes, ${label}?`, outcome: 'pass', effort: 'n/a',
          evidence: `${n} browsers, ${label}: ${round(mem.pss / 2 ** 20)} MiB PSS in ${pids.length} processes (empty host: ${round(base.pss / 2 ** 20)} MiB in ${baseProcs}); ${round(per / 2 ** 20)} MiB and ${round((pids.length - baseProcs) / n, 2)} processes per browser; create+load median ${median(made)} ms${ctxMs.length ? `, context creation median ${median(ctxMs)} ms` : ''}`,
          metrics: { browsers: n, pssBytes: mem.pss, rssBytes: mem.rss, processes: pids.length, basePssBytes: base.pss, perBrowserPssBytes: Math.round(per), createMsMedian: median(made), ...(ctxMs.length ? { contextMsMedian: median(ctxMs) } : {}) } });
      });
    } catch (e) { probe({ id: `cost/memory-${n}-browsers-${shape}`, topic: 'size', question: `What do ${n} offscreen browsers cost in memory and processes (${shape} request context)?`, outcome: 'error', evidence: e.message }); }
  }
});

note(`platform ${PLATFORM}; GPU switches [${GPU_SWITCHES[GPU].join(' ')}]; sandbox ${SANDBOX === '1' ? 'on' : 'off'}; timings on a shared machine are noisy, CI numbers are the reference`);
save(); killAll();
console.log(`done: ${results.probes.length} probes in ${results.durationSeconds} s`);
process.exit(0);
