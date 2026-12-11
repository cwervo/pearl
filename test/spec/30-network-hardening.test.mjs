import { test } from 'node:test'; import assert from 'node:assert/strict';
import { before, after } from 'node:test';
import { pearlSuite, newProbe, startSinks } from '../harness/index.mjs';

// Every test here runs code inside an instance that holds no network capability, then checks
// that nothing reached the sinks. A test passes only if the attempt was made and nothing arrived.
pearlSuite('no-network instances', P => {
  let s, g; const settle = () => new Promise(r => setTimeout(r, 500));
  before(async () => { s = await startSinks(); g = await newProbe(P()); });
  after(async () => { await s?.close(); });
  const quiet = async () => { await settle(); assert.deepEqual(s.hits(), []); s.reset(); };

  test('[NET-1] fetch is refused', async () => { await g.client.run((_, u) => fetch(u + '/f', { mode: 'no-cors' }).catch(() => {}), s.http); await quiet(); });
  test('[NET-1] XMLHttpRequest is refused', async () => { await g.client.run((_, u) => new Promise(r => { const x = new XMLHttpRequest(); x.open('GET', u + '/x'); x.onloadend = r; x.send(); }), s.http); await quiet(); });
  test('[NET-2] WebSocket is refused', async () => { await g.client.run((_, u) => new Promise(r => { const w = new WebSocket(u + '/w'); w.onopen = w.onerror = w.onclose = r; }), s.ws); await quiet(); });
  test('[NET-2] WebTransport is refused', async () => { await g.client.run((_, h, p) => { try { return new WebTransport('https://' + h + ':' + p + '/t').ready.catch(() => {}); } catch {} }, s.host, s.tcpPort); await quiet(); });
  test('[NET-3] image, script, style and font loads are refused', async () => {
    await g.client.run((_, u) => { const add = (tag, attrs) => document.head.append(Object.assign(document.createElement(tag), attrs));
      add('img', { src: u + '/i.png' }); add('script', { src: u + '/s.js' }); add('link', { rel: 'stylesheet', href: u + '/c.css' });
      add('style', { textContent: '@font-face{font-family:x;src:url(' + u + '/f.woff2)} body{font-family:x;background:url(' + u + '/bg.png)}' }); }, s.http);
    await quiet();
  });
  test('[NET-4] prefetch, preconnect and dns-prefetch hints do nothing', async () => {
    await g.client.run((_, u, name) => { for (const rel of ['prefetch', 'preconnect', 'dns-prefetch', 'preload', 'modulepreload'])
      document.head.append(Object.assign(document.createElement('link'), { rel, href: rel === 'dns-prefetch' ? '//' + name : u + '/' + rel, as: 'script' })); }, s.http, s.name);
    await quiet(); assert.equal((await P().debug.dnsQueries()).includes(s.name), false);
  });
  test('[NET-4] no DNS lookup happens for a hostname the instance mentions', async () => {
    await g.client.run((_, name) => fetch('http://' + name + '/').catch(() => {}), s.name); await settle();
    assert.equal((await P().debug.dnsQueries()).includes(s.name), false);
  });
  test('[NET-5] WebRTC gathers no candidates and reaches no STUN server', async () => {
    const cands = await g.client.run(async (_, h, p) => { const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:' + h + ':' + p }] }); const out = [];
      pc.onicecandidate = e => e.candidate && out.push(e.candidate.candidate); pc.createDataChannel('x'); await pc.setLocalDescription(await pc.createOffer());
      await new Promise(r => setTimeout(r, 1500)); return out; }, s.host, s.udpPort);
    assert.deepEqual(cands, []); await quiet();
  });
  test('[NET-6] an outbound link waits for approval and sends nothing before it', async () => {
    await g.client.run((_, u) => { window.open(u + '/open?secret=1'); location.href = u + '/nav?secret=1'; }, s.http);
    await quiet(); assert.equal((await P().approvals.pending()).some(a => a.instance === g.id), true); await P().approvals.rejectAll();
  });
  test('[NET-7] form posts, beacons and link pings are refused', async () => {
    await g.client.run((_, u) => { navigator.sendBeacon(u + '/beacon', 'x');
      const a = Object.assign(document.createElement('a'), { href: '#', ping: u + '/ping' }); document.body.append(a); a.click();
      const f = Object.assign(document.createElement('form'), { action: u + '/form', method: 'post', target: 'hidden' });
      document.body.append(Object.assign(document.createElement('iframe'), { name: 'hidden' }), f); f.submit(); }, s.http);
    await quiet(); await P().approvals.rejectAll();
  });
  test('[NET-8] the worker half cannot fetch', async () => { await g.worker.run((_, u) => fetch(u + '/wf').catch(() => {}), s.http); await quiet(); });
  test('[NET-8] the worker half cannot open a raw socket', async () => {
    await g.worker.run(async (_, h, p) => { try { const { connect } = await import('cloudflare:sockets'); const c = connect({ hostname: h, port: p }); await c.opened; } catch {} }, s.host, s.tcpPort); await quiet();
  });
});
