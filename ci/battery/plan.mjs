#!/usr/bin/env node
// Builds the job matrix for the battery workflow from every spikes/*/ci-matrix.json.
//   { "timeoutMinutes": 60, "entries": [ { "name": "default", "env": { "KNOB": "x" }, "os": "ubuntu-24.04",
//                                          "repeat": 1, "timeoutMinutes": 60, "why": "..." } ] }
// Usage: node ci/battery/plan.mjs [--only a,b] [--except a,b]   Prints JSON; on CI also writes matrix=... to $GITHUB_OUTPUT.
import fs from 'node:fs'; import path from 'node:path';
const root = path.resolve(import.meta.dirname, '../..');
const arg = n => { const i = process.argv.indexOf(n); return i >= 0 ? (process.argv[i + 1] ?? '').split(',').filter(Boolean) : null; };
const only = arg('--only'), except = arg('--except') ?? [];
const include = [];
for (const spike of fs.readdirSync(path.join(root, 'spikes')).sort()) {
  const file = path.join(root, 'spikes', spike, 'ci-matrix.json');
  if (!fs.existsSync(file) || (only && !only.includes(spike)) || except.includes(spike)) continue;
  const m = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!fs.existsSync(path.join(root, 'spikes', spike, 'run.sh'))) throw new Error(`${spike}: ci-matrix.json without run.sh`);
  const names = new Set();
  for (const e of m.entries) {
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(e.name ?? '')) throw new Error(`${spike}: entry name "${e.name}" must be lowercase letters, digits, dot, dash or underscore`);
    if (names.has(e.name)) throw new Error(`${spike}: duplicate entry name ${e.name}`); names.add(e.name);
    for (const [k, v] of Object.entries(e.env ?? {})) if (!/^[A-Z_][A-Z0-9_]*$/.test(k) || typeof v !== 'string') throw new Error(`${spike}/${e.name}: env ${k} must be an upper-case name with a string value`);
    const repeat = e.repeat ?? 1;
    for (let i = 1; i <= repeat; i++) include.push({
      spike, name: repeat > 1 ? `${e.name}-r${i}` : e.name, os: e.os ?? 'ubuntu-24.04',
      // The step is stopped at `timeout` so that the upload step still runs; the job limit is a backstop.
      timeout: Math.min(345, e.timeoutMinutes ?? m.timeoutMinutes ?? 60), jobTimeout: Math.min(360, (e.timeoutMinutes ?? m.timeoutMinutes ?? 60) + 15),
      env: JSON.stringify({ ...(e.env ?? {}), REPEAT_INDEX: String(i) }),
    });
  }
}
if (include.length > 256) throw new Error(`${include.length} jobs; GitHub allows 256 per matrix`);
const matrix = JSON.stringify({ include });
if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `matrix=${matrix}\ncount=${include.length}\n`);
console.log(JSON.stringify({ count: include.length, include }, null, 1));
