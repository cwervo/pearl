// The suite checks itself: every requirement has a test, every test names a real requirement,
// and SPEC.md lists every requirement.
import { test } from 'node:test'; import assert from 'node:assert/strict'; import fs from 'node:fs'; import path from 'node:path';
const root = path.resolve(import.meta.dirname, '../..');
const reqs = JSON.parse(fs.readFileSync(path.join(root, 'spec/requirements.json'), 'utf8'));
const files = ['test/spec', 'test/budgets'].flatMap(d => fs.readdirSync(path.join(root, d)).filter(f => f.endsWith('.test.mjs')).map(f => path.join(root, d, f)));
const cited = new Map();
for (const f of files) for (const m of fs.readFileSync(f, 'utf8').matchAll(/test\(\s*[`'"]\[([A-Z]+(?:-[A-Z]+)*-\d+)\]/g)) cited.set(m[1], (cited.get(m[1]) ?? 0) + 1);
test('requirement ids are unique and well formed', () => {
  const ids = reqs.map(r => r.id); assert.equal(new Set(ids).size, ids.length);
  for (const r of reqs) { assert.match(r.id, /^[A-Z]+(-[A-Z]+)*-\d+$/); assert.ok(r.text.length > 10); assert.ok(r.m >= 1 && r.m <= 7); }
});
test('every requirement has at least one test', () => { assert.deepEqual(reqs.filter(r => !cited.has(r.id)).map(r => r.id), []); });
test('every test names a requirement that exists', () => { const known = new Set(reqs.map(r => r.id)); assert.deepEqual([...cited.keys()].filter(id => !known.has(id)), []); });
test('SPEC.md lists every requirement', () => { const spec = fs.readFileSync(path.join(root, 'SPEC.md'), 'utf8'); assert.deepEqual(reqs.filter(r => !spec.includes('`' + r.id + '`')).map(r => r.id), []); });
test('every backend module exports launch', async () => {
  for (const f of fs.readdirSync(path.join(root, 'test/harness/backends'))) assert.equal(typeof (await import(path.join(root, 'test/harness/backends', f))).launch, 'function', f);
});
