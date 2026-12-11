import { RpcTarget } from 'capnweb';
export class Api extends RpcTarget { add(a, b) { return a + b; } echo(x) { return x; } }
// Newline-delimited JSON over a stream socket (stands in for a Mojo pipe between processes).
export class SocketTransport {
  constructor(sock) {
    this.sock = sock; this.q = []; this.waiters = []; this.buf = '';
    sock.setNoDelay?.(true); sock.setEncoding('utf8');
    sock.on('data', d => { this.buf += d; let i;
      while ((i = this.buf.indexOf('\n')) >= 0) { const m = this.buf.slice(0, i); this.buf = this.buf.slice(i + 1);
        const w = this.waiters.shift(); if (w) w.resolve(m); else this.q.push(m); } });
    sock.on('close', () => { this.err = new Error('closed'); for (const w of this.waiters) w.reject(this.err); this.waiters = []; });
    sock.on('error', () => {});
  }
  send(m) { this.sock.write(m + '\n'); }
  receive() { if (this.q.length) return Promise.resolve(this.q.shift()); if (this.err) return Promise.reject(this.err);
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject })); }
  abort() { this.sock.destroy(); }
}
export function stats(us) { const s = [...us].sort((a, b) => a - b); const q = p => s[Math.min(s.length - 1, Math.floor(p * s.length))];
  return { p50: Math.round(q(0.5)), p95: Math.round(q(0.95)), p99: Math.round(q(0.99)), mean: Math.round(s.reduce((a, b) => a + b, 0) / s.length) }; }
export async function bench(stub, n = 3000, warm = 300) {
  const big = 'x'.repeat(4096); const out = {};
  for (const [label, call] of [['tiny', i => stub.add(i, 1)], ['echo4k', () => stub.echo(big)]]) {
    for (let i = 0; i < warm; i++) await call(i);
    const us = new Array(n);
    for (let i = 0; i < n; i++) { const t = process.hrtime.bigint(); await call(i); us[i] = Number(process.hrtime.bigint() - t) / 1000; }
    out[label] = stats(us);
  }
  return out;
}
