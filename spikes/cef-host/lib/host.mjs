// Launches pearl-cef-host and drives it over its stdin/stdout JSON-lines protocol.
import fs from 'node:fs'; import path from 'node:path'; import { spawn } from 'node:child_process'; import readline from 'node:readline';

export const sleep = ms => new Promise(r => setTimeout(r, ms));
let seqDir = 0;

/** PIDs of `pid` and all of its descendants, from /proc. */
export function tree(pid) {
  const kids = new Map();
  for (const d of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    try { const stat = fs.readFileSync(`/proc/${d}/stat`, 'utf8'); const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]); kids.set(ppid, [...(kids.get(ppid) ?? []), Number(d)]); } catch {}
  }
  const out = []; const walk = p => { out.push(p); for (const k of kids.get(p) ?? []) walk(k); }; walk(pid); return out;
}
export const argsOf = pid => { try { return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean); } catch { return []; } };
/** Sum of proportional set sizes, in bytes; falls back to RSS where smaps_rollup is unreadable. */
export function memoryOf(pids) {
  let pss = 0, rss = 0;
  for (const p of pids) {
    try { pss += Number(/^Pss:\s+(\d+)/m.exec(fs.readFileSync(`/proc/${p}/smaps_rollup`, 'utf8'))?.[1] ?? 0) * 1024; } catch {}
    try { rss += Number(/^VmRSS:\s+(\d+)/m.exec(fs.readFileSync(`/proc/${p}/status`, 'utf8'))?.[1] ?? 0) * 1024; } catch {}
  }
  return { pss, rss };
}
/** TCP ports in LISTEN state owned by any of `pids` (socket inodes from /proc/net/tcp* matched against /proc/<pid>/fd). */
export function listeningTcpPorts(pids) {
  const listening = new Map();
  for (const f of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let text = ''; try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
    for (const line of text.split('\n').slice(1)) { const c = line.trim().split(/\s+/); if (c[3] === '0A') listening.set(c[9], parseInt(c[1].split(':').pop(), 16)); }
  }
  const ports = new Set();
  for (const p of pids) {
    let fds = []; try { fds = fs.readdirSync(`/proc/${p}/fd`); } catch { continue; }
    for (const fd of fds) { try { const m = /^socket:\[(\d+)\]$/.exec(fs.readlinkSync(`/proc/${p}/fd/${fd}`)); if (m && listening.has(m[1])) ports.add(listening.get(m[1])); } catch {} }
  }
  return [...ports].sort((a, b) => a - b);
}

export const gadgetFiles = id => ({
  '/client.html': { mime: 'text/html', body: `<!doctype html><meta charset=utf-8><title>gadget ${id}</title><body data-gadget="${id}">gadget ${id}<script src="client.js"></script></body>` },
  '/client.js': { mime: 'text/javascript', body: 'window.gadgetLoaded = true;' },
  '/worker.js': { mime: 'text/javascript', body: 'postMessage(self.origin);' },
  '/anim.html': { mime: 'text/html', body: `<!doctype html><meta charset=utf-8><title>anim</title><body style="margin:0;background:#fff"><div id=b style="position:absolute;width:120px;height:120px;background:#c03"></div>
<script>let n = 0; window.rafCount = 0; const b = document.getElementById('b'); (function tick() { window.rafCount++; n = (n + 7) % 600; b.style.transform = 'translate(' + n + 'px,' + (n / 2) + 'px)'; b.style.background = 'hsl(' + (n % 360) + ',80%,45%)'; requestAnimationFrame(tick); })();</script></body>` },
});

export class Host {
  /**
   * opts: bin, work (scratch dir), log (stderr file), platform 'headless' | 'x11', display, switches [], env {}
   */
  static async launch(opts) {
    const h = new Host(); h.opts = opts;
    h.cache = path.join(opts.work, 'cache', `${process.pid}-${++seqDir}`); fs.mkdirSync(h.cache, { recursive: true });
    const args = [opts.platform === 'x11' ? '--ozone-platform=x11' : '--ozone-platform=headless', ...(opts.switches ?? [])];
    const env = { ...process.env, PEARL_CACHE: h.cache, ...(opts.env ?? {}) };
    if (opts.platform === 'x11') env.DISPLAY = opts.display; else delete env.DISPLAY;
    delete env.WAYLAND_DISPLAY;
    h.args = args; h.spawnedAt = Date.now();
    h.errFd = fs.openSync(opts.log, 'a');
    h.proc = spawn(opts.bin, args, { env, stdio: ['pipe', 'pipe', h.errFd] });
    h.pid = h.proc.pid; h.events = []; h.waiters = []; h.pending = new Map(); h.nextId = 1; h.cdpId = 1000; h.cdpPending = new Map();
    h.exited = new Promise(r => h.proc.on('exit', (code, signal) => { h.exit = { code, signal }; r(h.exit); for (const p of h.pending.values()) p.reject(new Error(`host exited (${code ?? signal})`)); for (const w of h.waiters) w.reject(new Error(`host exited (${code ?? signal})`)); }));
    h.proc.on('error', e => { h.exit = { code: -1, signal: String(e) }; });
    h.proc.stdin.on('error', () => {});
    readline.createInterface({ input: h.proc.stdout }).on('line', line => h.onLine(line));
    const ready = await h.waitEvent(e => e.ev === 'ready' || e.ev === 'init-failed', opts.readyTimeout ?? 60000);
    if (ready.ev !== 'ready') throw new Error('cef initialize failed');
    h.readyMs = ready.t - h.spawnedAt;
    return h;
  }
  onLine(line) {
    if (line[0] !== '{') return;
    let m; try { m = JSON.parse(line); } catch { return; }
    if (m.re !== undefined) { const p = this.pending.get(m.re); if (p) { this.pending.delete(m.re); p.resolve(m); } return; }
    if (m.ev === 'cdp' && m.m?.id !== undefined) { const p = this.cdpPending.get(m.m.id); if (p) { this.cdpPending.delete(m.m.id); p.resolve(m.m); } return; }
    this.events.push(m);
    for (const w of [...this.waiters]) if (w.pred(m)) { this.waiters.splice(this.waiters.indexOf(w), 1); w.resolve(m); }
  }
  waitEvent(pred, timeout = 10000) {
    const seen = this.events.find(pred); if (seen) return Promise.resolve(seen);
    return new Promise((resolve, reject) => {
      const w = { pred, resolve: v => { clearTimeout(t); resolve(v); }, reject: e => { clearTimeout(t); reject(e); } };
      const t = setTimeout(() => { this.waiters.splice(this.waiters.indexOf(w), 1); reject(new Error('timeout waiting for host event')); }, timeout);
      this.waiters.push(w);
    });
  }
  /** Events recorded since `mark` (an index from mark()). */
  mark() { return this.events.length; }
  since(mark, pred = () => true) { return this.events.slice(mark).filter(pred); }
  cmd(obj, timeout = 20000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.pending.delete(id); reject(new Error(`timeout: ${obj.cmd}`)); }, timeout);
      this.pending.set(id, { resolve: v => { clearTimeout(t); resolve(v); }, reject: e => { clearTimeout(t); reject(e); } });
      this.proc.stdin.write(JSON.stringify({ id, ...obj }) + '\n');
    });
  }
  /** A DevTools protocol call through CefBrowserHost::SendDevToolsMessage; resolves with the raw protocol reply. */
  async cdp(browser, method, params = {}, timeout = 15000) {
    const id = this.cdpId++;
    const reply = new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.cdpPending.delete(id); reject(new Error(`timeout: ${method}`)); }, timeout);
      this.cdpPending.set(id, { resolve: v => { clearTimeout(t); resolve(v); } });
    });
    reply.catch(() => {});
    const sent = await this.cmd({ cmd: 'cdp', browser, msg: JSON.stringify({ id, method, params }) });
    if (!sent.ok) throw new Error(`send_dev_tools_message refused ${method}`);
    return reply;
  }
  /** Evaluate an expression in the page; promises are awaited; the value must be JSON-serialisable. */
  async evaluate(browser, expression, { timeout = 15000, userGesture = false } = {}) {
    const r = await this.cdp(browser, 'Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture }, timeout);
    if (r.error) throw new Error('cdp: ' + JSON.stringify(r.error));
    if (r.result.exceptionDetails) throw new Error('page threw: ' + (r.result.exceptionDetails.exception?.description ?? r.result.exceptionDetails.text));
    return r.result.result.value;
  }
  /** Run a conformance-suite snippet `(ctx, ...args) => ...` in the page, the way Half.run would. */
  run(browser, fn, args = [], opts) { return this.evaluate(browser, `(${fn})({}, ...${JSON.stringify(args)})`, opts); }
  async context(name, { rch = 'off', cache = '' } = {}) {
    const t0 = Date.now(); const r = await this.cmd({ cmd: 'ctx', name, rch, cache });
    if (!r.ok) throw new Error('context: ' + r.error); return Date.now() - t0;
  }
  /** Create a browser and wait for its main frame to finish loading (or fail). */
  async browser(name, url, opts = {}) {
    const mark = this.mark();
    const r = await this.cmd({ cmd: 'browser', name, url, ...opts });
    if (!r.ok) throw new Error('browser: ' + r.error);
    const done = e => (e.ev === 'load-end' || e.ev === 'load-error') && e.browser === name && e.main === 1;
    const end = this.since(mark).find(done) ?? await this.waitEventFrom(mark, done, opts.loadTimeout ?? 20000);
    return { ...r, load: end };
  }
  waitEventFrom(mark, pred, timeout = 10000) {
    const seen = this.since(mark).find(pred); if (seen) return Promise.resolve(seen);
    const after = this.events.length; return this.waitEvent(e => this.events.indexOf(e) >= after && pred(e), timeout);
  }
  async navigate(browser, url, timeout = 15000) {
    const mark = this.mark(); await this.cmd({ cmd: 'load', browser, url });
    return this.waitEventFrom(mark, e => (e.ev === 'load-end' || e.ev === 'load-error') && e.browser === browser && e.main === 1, timeout);
  }
  /** An instance in Pearl's shape: its own request context, gadget://<id> served only there, one browser. */
  async instance(id, { ctx = {}, browser = {}, page = 'client.html', files, ctxName } = {}) {
    const name = ctxName ?? 'ctx-' + id;
    if (!ctxName) await this.context(name, ctx);
    const reg = await this.cmd({ cmd: 'scheme', ctx: name, domain: id, files: files ?? gadgetFiles(id) });
    if (!reg.ok) throw new Error('register_scheme_handler_factory failed');
    const b = await this.browser(id, `gadget://${id}/${page}`, { ctx: name, ...browser });
    return { id, origin: 'gadget://' + id, ctx: name, load: b.load };
  }
  pids() { return this.exit ? [] : tree(this.pid); }
  /** Ask the host to quit; kill what is left of its process tree by PID if it does not. */
  async stop(grace = 8000) {
    const pids = this.pids();
    if (!this.exit) { try { this.proc.stdin.write(JSON.stringify({ id: 0, cmd: 'quit' }) + '\n'); } catch {} }
    const clean = await Promise.race([this.exited.then(() => true), sleep(grace).then(() => false)]);
    for (const p of pids.reverse()) { try { process.kill(p, 0); process.kill(p, 'SIGKILL'); } catch {} }
    await Promise.race([this.exited, sleep(2000)]);
    try { fs.closeSync(this.errFd); } catch {}
    this.cleanExit = clean && this.exit?.code === 0;
    if (!this.opts.keepCache) fs.rmSync(this.cache, { recursive: true, force: true });
    return this.cleanExit;
  }
}
