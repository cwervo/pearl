import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { execFileSync } from 'node:child_process';
const root = path.resolve(import.meta.dirname, '../..'), out = process.env.OUT_DIR;
const RUNS = Number(process.env.RUNS), started = new Date();
const budgets = JSON.parse(fs.readFileSync(path.join(root, 'budgets.json'), 'utf8')).latency;
const runs = [], failures = [];
for (let i = 0; i < RUNS; i++) {
  try { runs.push(JSON.parse(execFileSync(process.execPath, [path.join(root, 'bench/bench.mjs')], { env: process.env, encoding: 'utf8', timeout: 300000 }))); }
  catch (e) { failures.push(String(e.message).slice(0, 300)); }
  fs.writeFileSync(path.join(out, 'runs.json'), JSON.stringify(runs));   // partial data survives a killed job
}
const q = (a, p) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : NaN; };
const spread = a => ({ min: Math.min(...a), median: q(a, 0.5), max: Math.max(...a) });
const paths = {};
for (const name of Object.keys(runs[0]?.results ?? {})) paths[name] = { p50: spread(runs.map(r => r.results[name].tiny.p50)), p99: spread(runs.map(r => r.results[name].tiny.p99)), echo4kP50: spread(runs.map(r => r.results[name].echo4k?.p50 ?? NaN).filter(Number.isFinite)) };
const cold = {};
for (const name of Object.keys(runs[0]?.cold ?? {})) cold[name] = spread(runs.map(r => r.cold[name].p50));
const checks = [
  ['PERF-1', 'perf-1/intra-instance-p50', 'Does a direct call to a workerd dynamic worker meet the intra-instance median budget in every run?', r => r.results['workerd dynamic worker, unix socket'].tiny.p50, budgets.intraInstanceP50Us, 'us'],
  ['PERF-2', 'perf-2/brokered-p50', 'Does a call through the broker relay meet the brokered median budget in every run?', r => r.results['workerd dynamic worker, via broker relay'].tiny.p50, budgets.brokeredP50Us, 'us'],
  ['PERF-2', 'perf-2/brokered-p99', 'Does a call through the broker relay meet the brokered 99th percentile budget in every run?', r => r.results['workerd dynamic worker, via broker relay'].tiny.p99, budgets.brokeredP99Us, 'us'],
  ['PERF-3', 'perf-3/cold-start-p50', 'Does a new dynamic worker start within the cold-start budget in every run?', r => r.cold['workerd: new dynamic worker (new isolate), ms'].p50, budgets.instanceColdStartP50Ms, 'ms'],
];
const probes = checks.map(([requirement, id, question, get, budget, unit]) => {
  const v = runs.map(get), within = v.filter(x => x <= budget).length, s = v.length ? spread(v) : { min: NaN, median: NaN, max: NaN };
  return { id, requirement, topic: 'rpc', question, outcome: !v.length ? 'error' : within === v.length ? 'pass' : within === 0 ? 'fail' : 'partial', control: 'n/a', effort: 'n/a', runtime_swappable: null,
    evidence: v.length ? `${within}/${v.length} runs within ${budget} ${unit}; min ${s.min}, median ${s.median}, max ${s.max} ${unit}. Stand-in transport (Node client, workerd), not a browser.` : 'no run completed: ' + failures[0],
    metrics: v.length ? { budget, runs: v.length, within, min: s.min, median: s.median, max: s.max, headroomAtWorst: +(budget / s.max).toFixed(2) } : { runs: 0 } };
});
const cpu = os.cpus()[0]?.model ?? 'unknown';
fs.writeFileSync(path.join(out, 'results.json'), JSON.stringify({
  spike: 'latency-variance', variant: { RUNS: String(RUNS), BENCH_N: process.env.BENCH_N, REPEAT_INDEX: process.env.REPEAT_INDEX ?? '1' },
  env: { ci: process.env.CI === 'true', os: `${os.type()} ${os.release()}`, image: process.env.ImageOS ?? '', cpus: os.cpus().length, cpuModel: cpu, memGb: Math.round(os.totalmem() / 2 ** 30) },
  versions: { node: process.version, workerd: JSON.parse(fs.readFileSync(path.join(root, 'node_modules/workerd/package.json'), 'utf8')).version, capnweb: JSON.parse(fs.readFileSync(path.join(root, 'node_modules/capnweb/package.json'), 'utf8')).version },
  startedAt: started.toISOString(), durationSeconds: Math.round((Date.now() - started) / 1000), probes,
  timings: {}, sizes: {}, paths, cold, notes: [`${runs.length} of ${RUNS} benchmark runs completed`, ...failures.map(f => 'run failed: ' + f)],
}, null, 1));
