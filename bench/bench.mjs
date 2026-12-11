import { Worker, MessageChannel } from 'node:worker_threads';
import { spawn } from 'node:child_process';
import net from 'node:net'; import fs from 'node:fs';
import WebSocket from 'ws';
import { RpcSession, newMessagePortRpcSession, newWebSocketRpcSession, newHttpBatchRpcSession } from 'capnweb';
import { Api, SocketTransport, bench, stats } from './lib.mjs';
const bench_ = stub => bench(stub, N, WARM);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const now = () => Number(process.hrtime.bigint()) / 1e6;
process.chdir(import.meta.dirname); fs.mkdirSync('/tmp/pearl', { recursive: true });
const WD = '../node_modules/.bin/workerd';
const N = Number(process.env.BENCH_N || 3000), WARM = Math.min(300, N);
const results = {}, cold = {};
const connectUnix = async path => { for (;;) { try { return await new Promise((res, rej) => { const s = net.connect(path); s.once('connect', () => res(s)); s.once('error', rej); }); } catch { await sleep(1); } } };
const wsOpen = async url => { for (;;) { try { return await new Promise((res, rej) => { const w = new WebSocket(url, { perMessageDeflate: false }); w.once('open', () => res(w)); w.once('error', rej); }); } catch { await sleep(1); } } };
const startWorkerd = () => { try { fs.unlinkSync('/tmp/pearl/workerd.sock'); } catch {} return spawn(WD, ['serve', '--experimental', 'config.capnp'], { stdio: 'ignore' }); };

// 1. same thread (floor: Cap'n Web + MessageChannel cost with no boundary)
{ const { port1, port2 } = new MessageChannel(); newMessagePortRpcSession(port2, new Api());
  results['same thread, MessageChannel'] = await bench_(newMessagePortRpcSession(port1)); port1.close(); }
// 2. worker thread
{ const { port1, port2 } = new MessageChannel(); const w = new Worker('./thread.mjs', { workerData: { port: port2 }, transferList: [port2] });
  results['worker thread, MessagePort'] = await bench_(newMessagePortRpcSession(port1)); port1.close(); await w.terminate(); }
// 3/4. child process, direct and via relay
{ const c = spawn(process.execPath, ['child.mjs', '/tmp/pearl/child.sock'], { stdio: 'ignore' });
  const s = await connectUnix('/tmp/pearl/child.sock');
  results['own process, direct pipe'] = await bench_(new RpcSession(new SocketTransport(s)).getRemoteMain()); s.destroy();
  const r = spawn(process.execPath, ['relay.mjs', '/tmp/pearl/relay.sock', '/tmp/pearl/child.sock'], { stdio: 'ignore' });
  const s2 = await connectUnix('/tmp/pearl/relay.sock');
  results['own process, via broker relay'] = await bench_(new RpcSession(new SocketTransport(s2)).getRemoteMain()); s2.destroy(); r.kill(); c.kill(); }
// 5-9. workerd
{ const wd = startWorkerd();
  let ws = await wsOpen('ws://127.0.0.1:8788/'); results['workerd, WebSocket on TCP loopback'] = await bench_(newWebSocketRpcSession(ws)); ws.close();
  ws = await wsOpen('ws+unix:/tmp/pearl/workerd.sock:/'); results['workerd, WebSocket on unix socket'] = await bench_(newWebSocketRpcSession(ws)); ws.close();
  ws = await wsOpen('ws+unix:/tmp/pearl/workerd.sock:/g/warm'); results['workerd dynamic worker, unix socket'] = await bench_(newWebSocketRpcSession(ws)); ws.close();
  const r = spawn(process.execPath, ['relay.mjs', '/tmp/pearl/relay2.sock', 'ws+unix:/tmp/pearl/workerd.sock:/g/warm'], { stdio: 'ignore' });
  const s = await connectUnix('/tmp/pearl/relay2.sock');
  results['workerd dynamic worker, via broker relay'] = await bench_(new RpcSession(new SocketTransport(s)).getRemoteMain()); s.destroy(); r.kill();
  { const us = []; for (let i = 0; i < 600; i++) { const t = now(); await newHttpBatchRpcSession('http://127.0.0.1:8788/').add(i, 1); if (i >= 100) us.push((now() - t) * 1000); }
    results['workerd, HTTP batch per call'] = { tiny: stats(us) }; }
  // per-instance cold start: new isolate vs. already-loaded instance (same connection cost)
  const fresh = [], warm = [];
  for (let i = 0; i < 40; i++) {
    let t = now(); let w = new WebSocket(`ws+unix:/tmp/pearl/workerd.sock:/g/cold-${process.pid}-${i}`, { perMessageDeflate: false }); await newWebSocketRpcSession(w).add(1, 1); fresh.push(now() - t); w.close();
    t = now(); w = new WebSocket('ws+unix:/tmp/pearl/workerd.sock:/g/warm', { perMessageDeflate: false }); await newWebSocketRpcSession(w).add(1, 1); warm.push(now() - t); w.close();
  }
  cold['workerd: new dynamic worker (new isolate), ms'] = stats(fresh.map(x => x * 1000));
  cold['workerd: reconnect to loaded worker, ms'] = stats(warm.map(x => x * 1000));
  wd.kill(); await sleep(200); }
// cold starts of the runtime itself
{ const a = []; for (let i = 0; i < 12; i++) { const t = now(); const { port1, port2 } = new MessageChannel(); const w = new Worker('./thread.mjs', { workerData: { port: port2 }, transferList: [port2] });
    await newMessagePortRpcSession(port1).add(1, 1); a.push(now() - t); port1.close(); await w.terminate(); }
  cold['worker thread spawn, ms'] = stats(a.map(x => x * 1000)); }
{ const a = []; for (let i = 0; i < 12; i++) { const t = now(); const c = spawn(process.execPath, ['child.mjs', '/tmp/pearl/c2.sock'], { stdio: 'ignore' });
    const s = await connectUnix('/tmp/pearl/c2.sock'); await new RpcSession(new SocketTransport(s)).getRemoteMain().add(1, 1); a.push(now() - t); s.destroy(); c.kill(); await sleep(30); try { fs.unlinkSync('/tmp/pearl/c2.sock'); } catch {} }
  cold['node process spawn, ms'] = stats(a.map(x => x * 1000)); }
{ const a = []; for (let i = 0; i < 12; i++) { const t = now(); const wd = startWorkerd(); const w = await wsOpen('ws+unix:/tmp/pearl/workerd.sock:/');
    await newWebSocketRpcSession(w).add(1, 1); a.push(now() - t); w.close(); wd.kill(); await sleep(150); }
  cold['workerd process spawn, ms'] = stats(a.map(x => x * 1000)); }
for (const k in cold) for (const f in cold[k]) cold[k][f] = +(cold[k][f] / 1000).toFixed(1);
console.log(JSON.stringify({ results, cold }, null, 1));
process.exit(0);
