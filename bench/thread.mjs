import { parentPort, workerData } from 'node:worker_threads';
import { newMessagePortRpcSession } from 'capnweb';
import { Api } from './lib.mjs';
newMessagePortRpcSession(workerData.port, new Api());
