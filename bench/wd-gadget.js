import { newWorkersRpcResponse, RpcTarget } from './capnweb.js';
class Api extends RpcTarget { add(a, b) { return a + b; } echo(x) { return x; } }
export default { fetch(req) { return newWorkersRpcResponse(req, new Api()); } };
