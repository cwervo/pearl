// CI writes ci/build-timings.json after each build: { gadgetReloadSeconds, kernelIncrementalSeconds, pinBumpWarmCacheMinutes }.
import { test } from 'node:test'; import assert from 'node:assert/strict'; import fs from 'node:fs';
const budgets = JSON.parse(fs.readFileSync(new URL('../../budgets.json', import.meta.url))).build;
const file = new URL('../../ci/build-timings.json', import.meta.url);
const timings = () => { assert.ok(fs.existsSync(file), 'no build timings recorded yet (ci/build-timings.json)'); return JSON.parse(fs.readFileSync(file)); };
for (const key of Object.keys(budgets))
  test(`[BUILD-2] ${key} is within budget (${budgets[key]})`, () => { const t = timings(); assert.equal(typeof t[key], 'number'); assert.ok(t[key] <= budgets[key], `${t[key]} > ${budgets[key]}`); });
