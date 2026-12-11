#!/usr/bin/env node
// Validates a spike's results.json and prints a table. Usage:
//   node spikes/validate-results.mjs <results.json> [--md <summary.md>]
// Exit 0 when the file is well formed (whatever the probe outcomes), 1 otherwise.
import fs from 'node:fs'; import path from 'node:path';
const OUTCOME = ['pass', 'fail', 'partial', 'unverifiable', 'skipped', 'error'];
const CONTROL = ['ok', 'failed', 'n/a'];
const EFFORT = ['builtin', 'config', 'host-code', 'engine-patch', 'impossible', 'n/a'];
const TOPIC = ['isolation', 'network', 'rpc', 'render', 'input', 'build', 'dns', 'dom', 'internals', 'hostability', 'size', 'other'];
const [file, ...rest] = process.argv.slice(2);
if (!file) { console.error('usage: validate-results.mjs <results.json> [--md out.md]'); process.exit(1); }
const root = path.resolve(import.meta.dirname, '..');
const known = new Set(JSON.parse(fs.readFileSync(path.join(root, 'spec/requirements.json'), 'utf8')).map(r => r.id));
const errs = []; const bad = m => errs.push(m);
let r; try { r = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { console.error('not JSON: ' + e.message); process.exit(1); }
const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
if (typeof r.spike !== 'string' || !r.spike) bad('spike: string required');
for (const k of ['variant', 'env', 'versions', 'timings', 'sizes']) if (!isObj(r[k])) bad(`${k}: object required (may be empty)`);
for (const [k, v] of Object.entries(r.timings ?? {})) if (typeof v !== 'number') bad(`timings.${k}: number of seconds required`);
for (const [k, v] of Object.entries(r.sizes ?? {})) if (typeof v !== 'number') bad(`sizes.${k}: number of bytes required`);
if (typeof r.env?.ci !== 'boolean') bad('env.ci: boolean required');
if (isNaN(Date.parse(r.startedAt))) bad('startedAt: ISO date required');
if (typeof r.durationSeconds !== 'number') bad('durationSeconds: number required');
if (!Array.isArray(r.notes)) bad('notes: array required');
if (!Array.isArray(r.probes) || !r.probes.length) bad('probes: non-empty array required');
const ids = new Set();
for (const [i, p] of (r.probes ?? []).entries()) {
  const at = `probes[${i}]${p?.id ? ' (' + p.id + ')' : ''}`;
  if (!isObj(p)) { bad(`${at}: object required`); continue; }
  if (typeof p.id !== 'string' || !p.id) bad(`${at}.id: string required`); else if (ids.has(p.id)) bad(`${at}.id: duplicate`); else ids.add(p.id);
  if (p.requirement != null && !known.has(p.requirement)) bad(`${at}.requirement: ${p.requirement} is not in spec/requirements.json`);
  if (!TOPIC.includes(p.topic)) bad(`${at}.topic: one of ${TOPIC.join('|')}`);
  if (typeof p.question !== 'string' || p.question.length < 8) bad(`${at}.question: string required`);
  if (!OUTCOME.includes(p.outcome)) bad(`${at}.outcome: one of ${OUTCOME.join('|')}`);
  if (!CONTROL.includes(p.control)) bad(`${at}.control: one of ${CONTROL.join('|')}`);
  if (!EFFORT.includes(p.effort)) bad(`${at}.effort: one of ${EFFORT.join('|')}`);
  if (![true, false, null].includes(p.runtime_swappable)) bad(`${at}.runtime_swappable: true|false|null`);
  if (typeof p.evidence !== 'string' || !p.evidence) bad(`${at}.evidence: string required`);
  if (p.metrics != null && (!isObj(p.metrics) || Object.values(p.metrics).some(v => typeof v !== 'number'))) bad(`${at}.metrics: object of numbers`);
  if (p.outcome === 'pass' && p.control === 'failed') bad(`${at}: a pass with a failed control is not a pass; use unverifiable`);
}
if (errs.length) { console.error(`${file}: ${errs.length} problem(s)\n  ` + errs.join('\n  ')); process.exit(1); }
const count = o => r.probes.filter(p => p.outcome === o).length;
const cell = s => String(s ?? '').replace(/\|/g, '\\|').replace(/\s+/g, ' ').slice(0, 160);
const md = [`### ${r.spike} ${Object.entries(r.variant).map(([k, v]) => `${k}=${v}`).join(' ')}`, '',
  OUTCOME.map(o => `${o} ${count(o)}`).join(' · '), '',
  '| Probe | Req | Outcome | Control | Effort | Swappable | Evidence |', '| --- | --- | --- | --- | --- | --- | --- |',
  ...r.probes.map(p => `| ${cell(p.id)} | ${p.requirement ?? ''} | ${p.outcome} | ${p.control} | ${p.effort} | ${p.runtime_swappable ?? ''} | ${cell(p.evidence)} |`), '',
  Object.keys(r.timings).length ? 'Timings (s): ' + Object.entries(r.timings).map(([k, v]) => `${k} ${v}`).join(', ') : '',
  Object.keys(r.sizes).length ? 'Sizes (MB): ' + Object.entries(r.sizes).map(([k, v]) => `${k} ${(v / 1e6).toFixed(1)}`).join(', ') : '', ''].join('\n');
const mdAt = rest.indexOf('--md'); if (mdAt >= 0) fs.writeFileSync(rest[mdAt + 1], md);
console.log(md);
