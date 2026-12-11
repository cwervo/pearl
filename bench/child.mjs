import net from 'node:net'; import fs from 'node:fs';
import { RpcSession } from 'capnweb';
import { Api, SocketTransport } from './lib.mjs';
const path = process.argv[2]; try { fs.unlinkSync(path); } catch {}
net.createServer(s => { new RpcSession(new SocketTransport(s), new Api()); }).listen(path);
