#!/usr/bin/env node
// Folds every results.json under a directory (as laid out by scrape.sh: <run>/<artifact>/results.json) into one report.
//   node ci/battery/aggregate.mjs <dir>     prints markdown, writes <dir>/matrix.json
// Repeats of one variant (name-r1, name-r2, ...) and re-runs across workflow runs are counted together, so a probe whose
// outcome differs between them shows up as flaky.
import fs from 'node:fs'; import path from 'node:path';
const dir = path.resolve(process.argv[2] ?? 'battery-data');
const files = [];
(function walk(d, depth) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name);
  if (e.isDirectory() && depth < 4) walk(p, depth + 1); else if (e.name === 'results.json') files.push(p); } })(dir, 0);
const spikes = new Map(), broken = [];
for (const f of files.sort()) {
  let r; try { r = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { broken.push(`${path.relative(dir, f)}: ${e.message}`); continue; }
  if (!Array.isArray(r.probes)) { broken.push(`${path.relative(dir, f)}: no probes`); continue; }
  const artifact = path.basename(path.dirname(f)), variant = artifact.replace(new RegExp(`^spike-${r.spike}-`), '').replace(/-r\d+$/, '');
  const s = spikes.get(r.spike) ?? spikes.set(r.spike, { variants: new Map(), order: [] }).get(r.spike);
  const v = s.variants.get(variant) ?? s.variants.set(variant, { runs: 0, probes: new Map(), timings: {}, sizes: {}, knobs: r.variant, versions: r.versions, cpu: new Set(), notes: new Set() }).get(variant);
  v.runs++; if (r.env?.cpuModel) v.cpu.add(r.env.cpuModel);
  for (const n of r.notes ?? []) v.notes.add(n);
  for (const [k, x] of Object.entries(r.timings ?? {})) (v.timings[k] ??= []).push(x);
  for (const [k, x] of Object.entries(r.sizes ?? {})) (v.sizes[k] ??= []).push(x);
  for (const p of r.probes) { if (!s.order.includes(p.id)) s.order.push(p.id);
    const c = v.probes.get(p.id) ?? v.probes.set(p.id, { outcomes: {}, requirement: p.requirement, effort: p.effort, swappable: p.runtime_swappable, question: p.question, evidence: p.evidence, metrics: {} }).get(p.id);
    c.outcomes[p.outcome] = (c.outcomes[p.outcome] ?? 0) + 1; c.evidence = p.evidence;
    for (const [k, x] of Object.entries(p.metrics ?? {})) (c.metrics[k] ??= []).push(x); }
}
const med = a => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
const range = a => a.length === 1 ? `${a[0]}` : `${med(a)} (${Math.min(...a)} to ${Math.max(...a)}, n=${a.length})`;
const cell = c => { if (!c) return ''; const e = Object.entries(c.outcomes); return e.length === 1 ? (e[0][1] > 1 ? `${e[0][0]} x${e[0][1]}` : e[0][0]) : 'FLAKY ' + e.map(([o, n]) => `${o} ${n}`).join(', '); };
const esc = s => String(s ?? '').replace(/\|/g, '\\|').replace(/\s+/g, ' ');
const out = ['# Battery report', '', `${files.length} result files, ${spikes.size} spikes. Generated ${new Date().toISOString()}.`, ''];
const json = {};
for (const [name, s] of [...spikes].sort()) {
  const vs = [...s.variants.keys()].sort(); json[name] = {};
  out.push(`## ${name}`, '', `| Probe | Req | ${vs.join(' | ')} |`, `| --- | --- | ${vs.map(() => '---').join(' | ')} |`);
  for (const id of s.order) { const any = vs.map(v => s.variants.get(v).probes.get(id)).find(Boolean);
    out.push(`| ${esc(id)} | ${any?.requirement ?? ''} | ${vs.map(v => cell(s.variants.get(v).probes.get(id))).join(' | ')} |`); }
  out.push('');
  for (const v of vs) { const x = s.variants.get(v);
    json[name][v] = { runs: x.runs, knobs: x.knobs, versions: x.versions, cpu: [...x.cpu], timings: x.timings, sizes: x.sizes, notes: [...x.notes],
      probes: Object.fromEntries([...x.probes].map(([id, c]) => [id, c])) };
    const t = Object.entries(x.timings).map(([k, a]) => `${k} ${range(a)}`).join('; '), z = Object.entries(x.sizes).map(([k, a]) => `${k} ${(med(a) / 1e6).toFixed(1)} MB`).join('; ');
    out.push(`- **${v}** (${x.runs} run${x.runs > 1 ? 's' : ''}; ${Object.entries(x.knobs ?? {}).filter(([k]) => k !== 'REPEAT_INDEX').map(([k, val]) => `${k}=${val}`).join(' ') || 'defaults'})${t ? `: timings (s) ${t}` : ''}${z ? `; sizes ${z}` : ''}`); }
  const flaky = s.order.filter(id => vs.some(v => Object.keys(s.variants.get(v).probes.get(id)?.outcomes ?? {}).length > 1));
  if (flaky.length) out.push('', `Flaky probes (outcome differed between runs of one variant): ${flaky.join(', ')}`);
  const bad = s.order.flatMap(id => vs.flatMap(v => { const c = s.variants.get(v).probes.get(id); return c && !c.outcomes.pass ? [`- \`${id}\` [${v}] ${cell(c)}: ${esc(c.evidence).slice(0, 260)}`] : []; }));
  if (bad.length) out.push('', '<details><summary>Evidence for every probe that did not pass</summary>', '', ...bad, '', '</details>');
  out.push('');
}
if (broken.length) out.push('## Unreadable result files', '', ...broken.map(b => `- ${b}`), '');
fs.writeFileSync(path.join(dir, 'matrix.json'), JSON.stringify(json, null, 1));
console.log(out.join('\n'));
