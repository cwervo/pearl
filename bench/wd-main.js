import { newWorkersRpcResponse, RpcTarget } from 'capnweb';
class Api extends RpcTarget { add(a, b) { return a + b; } echo(x) { return x; } }
export default { async fetch(req, env) {
  const u = new URL(req.url);
  if (u.pathname.startsWith('/g/')) {
    const w = env.LOADER.get(u.pathname.slice(3), () => ({ compatibilityDate: '2026-11-01', mainModule: 'g.js',
      modules: { 'g.js': env.GADGET_SRC, 'capnweb.js': env.CAPNWEB_SRC }, globalOutbound: null }));
    return w.getEntrypoint().fetch(req);
  }
  return newWorkersRpcResponse(req, new Api());
} };
