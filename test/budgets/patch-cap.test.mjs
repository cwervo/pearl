import { test } from 'node:test'; import assert from 'node:assert/strict'; import fs from 'node:fs';
const budgets = JSON.parse(fs.readFileSync(new URL('../../budgets.json', import.meta.url)));
test('[BUILD-1] patches outside //gadget stay within the cap', () => {
  const dir = new URL('../../patches/', import.meta.url);
  const patches = fs.readdirSync(dir).filter(f => f.endsWith('.patch'));
  assert.ok(patches.length <= budgets.patchCapOutsideGadget, `${patches.length} patches, cap is ${budgets.patchCapOutsideGadget}`);
});
test('[BUILD-1] no patch touches //gadget (that code lives in the overlay, not in patches)', () => {
  const dir = new URL('../../patches/', import.meta.url);
  for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.patch')))
    assert.equal(/^(\+\+\+|---) [ab]\/gadget\//m.test(fs.readFileSync(new URL(f, dir), 'utf8')), false, f);
});
