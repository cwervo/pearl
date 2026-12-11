import { test } from 'node:test'; import assert from 'node:assert/strict';
import fs from 'node:fs'; import path from 'node:path';
import { pearlSuite, newProbe, tmpdir } from '../harness/index.mjs';

pearlSuite('approval and simulation', P => {
  const dir = async () => { const root = tmpdir(); const g = await newProbe(P()); const cap = await P().gatekeepers.files.directory(root); await P().grant(g, 'dir', cap); await P().approvals.require(cap, ['write', 'remove']); return { root, g }; };
  test('[APPR-1] a caller is not blocked while its action waits for approval', async () => {
    const { g } = await dir();
    const ms = await g.worker.run(async ({ caps }) => { const t = Date.now(); await caps.dir.write('1', 'x'); await caps.dir.write('2', 'y'); return Date.now() - t; });
    assert.ok(ms < 1000); assert.equal((await P().approvals.pending()).length, 2); await P().approvals.rejectAll();
  });
  test('[APPR-1] later reads see the simulated result of earlier queued writes', async () => {
    const { g } = await dir();
    assert.deepEqual(await g.worker.run(async ({ caps }) => { await caps.dir.write('n', '1'); await caps.dir.write('n', (Number(await caps.dir.read('n')) + 1).toString()); return caps.dir.read('n'); }), '2');
    await P().approvals.rejectAll();
  });
  test('[APPR-2] approving a batch applies the queued actions in order', async () => {
    const { root, g } = await dir();
    await g.worker.run(async ({ caps }) => { await caps.dir.write('f', 'first'); await caps.dir.write('f', 'second'); await caps.dir.write('g', 'kept'); await caps.dir.remove('g'); });
    await P().approvals.approveAll();
    assert.equal(fs.readFileSync(path.join(root, 'f'), 'utf8'), 'second'); assert.equal(fs.existsSync(path.join(root, 'g')), false);
    assert.deepEqual(await P().approvals.pending(), []);
  });
  test('[APPR-2] rejecting a batch leaves the real resource untouched', async () => {
    const { root, g } = await dir(); await g.worker.run(({ caps }) => caps.dir.write('f', 'x')); await P().approvals.rejectAll();
    assert.deepEqual(fs.readdirSync(root), []);
  });
  test('[APPR-3] a queued hardware write reaches the device only after approval', async () => {
    const g = await newProbe(P()), d = await P().gatekeepers.devices.virtualSerial('queue'); await P().grant(g, 'port', d.cap); await P().approvals.require(d.cap, ['write']);
    await g.worker.run(async ({ caps }) => { await caps.port.open(); caps.port.write('go'); });
    assert.equal(await Promise.race([d.peer.read(), new Promise(r => setTimeout(() => r(null), 300))]), null);
    await P().trusted.userClick('approve'); assert.equal(await d.peer.read(), 'go');
  });
  test('[APPR-3] a read from hardware with a write queued is refused, not invented', async () => {
    const g = await newProbe(P()), d = await P().gatekeepers.devices.virtualSerial('queue'); await P().grant(g, 'port', d.cap); await P().approvals.require(d.cap, ['write']);
    await assert.rejects(g.worker.run(async ({ caps }) => { await caps.port.open(); caps.port.write('AT'); return caps.port.read({ timeoutMs: 200 }); }));
    await P().approvals.rejectAll();
  });
});
