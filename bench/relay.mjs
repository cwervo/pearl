// Message-level relay: parses and re-serializes each frame, as a broker that inspects and logs calls would.
import net from 'node:net'; import fs from 'node:fs'; import WebSocket from 'ws';
import { SocketTransport } from './lib.mjs';
const [listenPath, target] = process.argv.slice(2); try { fs.unlinkSync(listenPath); } catch {}
let seen = 0; const inspect = m => { seen++; return JSON.stringify(JSON.parse(m)); };
net.createServer(c => {
  const down = new SocketTransport(c);
  if (target.startsWith('ws')) {
    const up = new WebSocket(target, { perMessageDeflate: false }); const pend = [];
    up.on('open', () => { for (const m of pend) up.send(m); pend.length = 0; });
    up.on('message', d => down.send(inspect(d.toString())));
    (async () => { try { for (;;) { const m = inspect(await down.receive()); if (up.readyState === 1) up.send(m); else pend.push(m); } } catch { up.close(); } })();
  } else {
    const up = new SocketTransport(net.connect(target));
    const pump = async (a, b) => { try { for (;;) b.send(inspect(await a.receive())); } catch { b.abort(); } };
    pump(down, up); pump(up, down);
  }
}).listen(listenPath);
