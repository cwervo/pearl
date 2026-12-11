// Runs bench/bench.mjs and holds its numbers to budgets.json. Until a Pearl backend exists this
// measures the stand-in (Node client, workerd sidecar); it then has to be pointed at the real thing.
import { test, before } from 'node:test'; import assert from 'node:assert/strict'; import fs from 'node:fs';
import { execFileSync } from 'node:child_process'; import { fileURLToPath } from 'node:url';
const b = JSON.parse(fs.readFileSync(new URL('../../budgets.json', import.meta.url))).latency;
let r;
before(() => { r = JSON.parse(execFileSync(process.execPath, [fileURLToPath(new URL('../../bench/bench.mjs', import.meta.url))], { env: { ...process.env, BENCH_N: process.env.BENCH_N || '1500' }, encoding: 'utf8', timeout: 240000 })); });
test('[PERF-1] a call between the halves of an instance meets its median budget', () => {
  const us = r.results['workerd dynamic worker, unix socket'].tiny.p50; assert.ok(us <= b.intraInstanceP50Us, `${us} us > ${b.intraInstanceP50Us}`);
});
test('[PERF-2] a brokered call meets its median budget', () => {
  const us = r.results['workerd dynamic worker, via broker relay'].tiny.p50; assert.ok(us <= b.brokeredP50Us, `${us} us > ${b.brokeredP50Us}`);
});
test('[PERF-2] a brokered call meets its 99th percentile budget', () => {
  const us = r.results['workerd dynamic worker, via broker relay'].tiny.p99; assert.ok(us <= b.brokeredP99Us, `${us} us > ${b.brokeredP99Us}`);
});
test('[PERF-3] a new instance worker starts within its budget', () => {
  const ms = r.cold['workerd: new dynamic worker (new isolate), ms'].p50; assert.ok(ms <= b.instanceColdStartP50Ms, `${ms} ms > ${b.instanceColdStartP50Ms}`);
});
