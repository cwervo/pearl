import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
const root = path.resolve(import.meta.dirname, '../..'), out = process.env.OUT_DIR, backend = process.env.PEARL_BACKEND;
const reqs = JSON.parse(fs.readFileSync(path.join(root, 'spec/requirements.json'), 'utf8'));
const all = fs.existsSync(path.join(out, 'tests.jsonl')) ? fs.readFileSync(path.join(out, 'tests.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
const tests = all.filter(t => !t.suite);
// A suite whose before() hook throws cancels its tests; the reason is on the suite, which is reported after them.
{ let pending = [];
  for (const t of all) {
    if (!t.suite) { if (!t.ok && t.error?.failureType === 'cancelledByParent') pending.push(t); continue; }
    if (t.error) for (const p of pending) p.error = t.error;
    pending = [];
  } }
const by = new Map();
for (const t of tests) { const id = /^\[([A-Z]+(?:-[A-Z]+)*-\d+)\]/.exec(t.name)?.[1]; if (id) by.set(id, [...(by.get(id) ?? []), t]); }
const topicOf = id => id.startsWith('NET') || id.startsWith('GK-NET') ? 'network' : id.startsWith('RPC') || id.startsWith('PERF') ? 'rpc' : id.startsWith('BUILD') ? 'build' : id.startsWith('TRUST') || id.startsWith('SHELL') ? 'render' : 'isolation';
const probes = reqs.map(r => {
  const ts = by.get(r.id) ?? [], ok = ts.filter(t => t.ok && !t.skipped).length;
  const reasons = [...new Set(ts.filter(t => !t.ok).map(t => t.error?.name === 'PearlNotImplemented' || /No Pearl backend/.test(t.error?.message ?? '') ? 'PearlNotImplemented' : `${t.error?.name ?? t.error?.failureType ?? 'Error'}: ${(t.error?.message ?? '').split('\n')[0].slice(0, 90)}`))];
  return { id: `m${r.m}/${r.id}`, requirement: r.id, topic: topicOf(r.id), question: r.text,
    outcome: !ts.length ? 'error' : ok === ts.length ? 'pass' : ok === 0 ? 'fail' : 'partial', control: 'n/a', effort: 'n/a', runtime_swappable: null,
    evidence: ts.length ? `${ok}/${ts.length} tests pass on backend ${backend}` + (reasons.length ? '; ' + reasons.join(' | ') : '') : 'no test result was reported for this requirement',
    metrics: { milestone: r.m, tests: ts.length, passed: ok } };
});
const perMilestone = {};
for (const p of probes) { const m = (perMilestone[p.metrics.milestone] ??= { requirements: 0, passing: 0, tests: 0, testsPassing: 0 }); m.requirements++; m.passing += p.outcome === 'pass'; m.tests += p.metrics.tests; m.testsPassing += p.metrics.passed; }
fs.writeFileSync(path.join(out, 'results.json'), JSON.stringify({
  spike: 'conformance', variant: { PEARL_BACKEND: backend },
  env: { ci: process.env.CI === 'true', os: `${os.type()} ${os.release()}`, cpus: os.cpus().length, memGb: Math.round(os.totalmem() / 2 ** 30) },
  versions: { node: process.version }, startedAt: new Date(Date.now() - Number(process.env.SUITE_SECONDS ?? 0) * 1000).toISOString(), durationSeconds: Number(process.env.SUITE_SECONDS ?? 0),
  probes, timings: { suiteSeconds: Number(process.env.SUITE_SECONDS ?? 0) }, sizes: {}, perMilestone,
  tests: tests.map(t => ({ name: t.name, ok: t.ok, ms: t.ms && Math.round(t.ms) })),
  notes: [`${tests.filter(t => t.ok).length} of ${tests.length} tests pass on backend ${backend}`, `requirements passing by milestone: ${Object.entries(perMilestone).map(([m, v]) => `M${m} ${v.passing}/${v.requirements}`).join(', ')}`],
}, null, 1));
