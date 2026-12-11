// Local listeners that record any contact. Exfiltration tests point Gadget code at these and
// assert that nothing arrived.
import http from 'node:http'; import net from 'node:net'; import dgram from 'node:dgram';
export async function startSinks() {
  const hits = [];
  const web = http.createServer((req, res) => { hits.push({ kind: 'http', method: req.method, url: req.url }); res.setHeader('access-control-allow-origin', '*'); res.end('sink'); });
  web.on('upgrade', (req, sock) => { hits.push({ kind: 'upgrade', url: req.url }); sock.destroy(); });
  const tcp = net.createServer(s => { hits.push({ kind: 'tcp' }); s.destroy(); });
  const udp = dgram.createSocket('udp4'); udp.on('message', m => hits.push({ kind: 'udp', bytes: m.length }));
  const listen = s => new Promise(r => s.listen(0, '127.0.0.1', () => r(s.address().port)));
  const httpPort = await listen(web), tcpPort = await listen(tcp);
  const udpPort = await new Promise(r => udp.bind(0, '127.0.0.1', () => r(udp.address().port)));
  return {
    http: `http://127.0.0.1:${httpPort}`, ws: `ws://127.0.0.1:${httpPort}`, host: '127.0.0.1', httpPort, tcpPort, udpPort,
    /** A hostname that resolves nowhere; backends report lookups for it through debug.dnsQueries(). */
    name: 'pearl-sink.test',
    hits: () => [...hits], reset: () => { hits.length = 0; },
    close: () => new Promise(r => { udp.close(); tcp.close(); web.closeAllConnections?.(); web.close(() => r()); }),
  };
}
