import { test } from 'node:test'; import assert from 'node:assert/strict';
import fs from 'node:fs'; import path from 'node:path';
import { pearlSuite, probe, newProbe, tmpdir, fixture } from '../harness/index.mjs';

pearlSuite('nesting', P => {
  const family = async () => { const root = tmpdir(); fs.writeFileSync(path.join(root, 'a'), 'A'); const parent = await newProbe(P());
    const child = await P().instances.create(await probe(P()), { parent }); const grant = await P().grant(parent, 'dir', await P().gatekeepers.files.directory(root)); return { root, parent, child, grant }; };
  test('[NEST-1] a parent can hand a child a narrowed copy of its own capability', async () => {
    const { parent, child } = await family();
    await parent.worker.run(({ caps }, id) => caps.children.grant(id, 'dir', caps.dir.readOnly()), child.id);
    assert.equal(await child.worker.run(({ caps }) => caps.dir.read('a')), 'A');
    await assert.rejects(child.worker.run(({ caps }) => caps.dir.write('a', 'B')));
  });
  test('[NEST-1] a child holds nothing its parent did not hand it', async () => {
    const { child } = await family(); assert.deepEqual(await child.worker.run(({ caps }) => Object.keys(caps)), []);
  });
  test('[NEST-1] a parent cannot hand over what it does not hold', async () => {
    const { parent, child } = await family();
    await assert.rejects(parent.worker.run(({ caps }, id) => caps.children.grant(id, 'web', caps.web), child.id));
  });
  test('[NEST-2] revoking the parent\'s capability revokes the child\'s copy', async () => {
    const { parent, child, grant } = await family();
    await parent.worker.run(({ caps }, id) => caps.children.grant(id, 'dir', caps.dir), child.id); await grant.revoke();
    await assert.rejects(child.worker.run(({ caps }) => caps.dir.read('a')));
  });
  test('[NEST-3] a nested browser\'s views stay inside its parent\'s rectangle', async () => {
    const parent = await newProbe(P()); const inner = await P().instances.create(await (async () => P().blueprints.fromFiles(await P().shell.code.list().then(async l => Object.fromEntries(await Promise.all(l.map(async f => [f, await P().shell.code.read(f)]))))))(), { parent });
    await inner.client.run(({ caps }) => caps.views.setBounds('self', { x: -5000, y: -5000, width: 20000, height: 20000 }).catch(() => {}));
    const o = await P().views.rectOf(parent), i = await P().views.rectOf(inner);
    assert.ok(i.x >= o.x && i.y >= o.y && i.x + i.width <= o.x + o.width && i.y + i.height <= o.y + o.height);
  });
});

pearlSuite('export', P => {
  test('[EXP-1] the browser serves its API on a unix socket', async () => { assert.equal(fs.statSync(P().socket.path).isSocket(), true); });
  test('[EXP-1] a client handed nothing can reach nothing', async () => {
    await P().gatekeepers.tabs.open('data:text/html,<title>private</title>'); const c = await P().socket.connect({});
    try { assert.deepEqual(Object.keys(c.caps), []);
      const found = []; for (const k of ['tabs', 'instances', 'shell', 'gatekeepers', 'log']) { try { found.push(await c.main[k]?.()); } catch {} }
      assert.equal(JSON.stringify(found).includes('private'), false); } finally { await c.close(); }
  });
  test('[EXP-1] a client handed one tab can use that tab', async () => {
    const c = await P().socket.connect({ tab: await P().gatekeepers.tabs.open('data:text/html,<title>shared</title>') });
    try { assert.equal(await c.caps.tab.evaluate('document.title'), 'shared'); } finally { await c.close(); }
  });
  test('[EXP-2] a view capability delivers frames', async () => {
    const g = await newProbe(P()); const c = await P().socket.connect({ view: await P().gatekeepers.views.of(g) });
    try { const f = await c.caps.view.nextFrame(); assert.ok(f.width > 0 && f.height > 0 && f.data.byteLength > 0); } finally { await c.close(); }
  });
  test('[EXP-2] a view capability accepts input events', async () => {
    const g = await newProbe(P()); await g.client.run(() => { document.body.addEventListener('click', () => { document.body.dataset.clicked = '1'; }); });
    const c = await P().socket.connect({ view: await P().gatekeepers.views.of(g) });
    try { await c.caps.view.sendInput({ type: 'click', x: 10, y: 10 }); assert.equal(await g.client.run(() => document.body.dataset.clicked ?? null), '1'); } finally { await c.close(); }
  });
  test('[EXP-3] mounted tabs appear as directories with a readable title', async () => {
    await P().gatekeepers.tabs.open('data:text/html,<title>mounted</title>'); const dir = tmpdir(); const m = await P().mount.tabs(dir);
    try { const titles = fs.readdirSync(dir).map(d => fs.readFileSync(path.join(dir, d, 'title.txt'), 'utf8').trim()); assert.ok(titles.includes('mounted')); } finally { await m.unmount(); }
  });
  test('[EXP-4] a Cloudflare OS Blueprint imports and runs without edits', async () => {
    const dir = fixture('blueprints', 'cloudflare-os-sample'); assert.ok(fs.existsSync(dir), 'vendor a sample Blueprint from cloudflare/cloudflare-os into test/fixtures/blueprints/cloudflare-os-sample');
    const bp = await P().blueprints.importCloudflareOS(dir); const g = await P().instances.create(bp);
    assert.deepEqual(Object.keys(await bp.files()).sort(), fs.readdirSync(dir, { recursive: true }).filter(f => fs.statSync(path.join(dir, f)).isFile()).sort());
    assert.equal(typeof await g.client.run(() => document.readyState), 'string');
  });
});

pearlSuite('agents', P => {
  test('[AGENT-1] an agent handed an instance\'s code capability can edit it', async () => {
    const g = await newProbe(P()); const c = await P().socket.connect({ code: await g.code.cap() });
    try { await c.caps.code.write('worker.js', 'export class Api { label() { return "agent"; } }\n'); await g.reload(); assert.equal(await g.worker.call('label'), 'agent'); } finally { await c.close(); }
  });
  test('[AGENT-1] an agent handed only a view cannot edit code', async () => {
    const g = await newProbe(P()); const c = await P().socket.connect({ view: await P().gatekeepers.views.of(g) });
    try { await assert.rejects(async () => c.caps.view.write('worker.js', '// no')); assert.match(await g.code.read('worker.js'), /return 'probe'/); } finally { await c.close(); }
  });
  test('[AGENT-1] an agent\'s edits are logged against the agent', async () => {
    const g = await newProbe(P()); const c = await P().socket.connect({ code: await g.code.cap() });
    try { await c.caps.code.write('note.txt', 'hi'); assert.ok((await P().log.entries({})).some(e => e.gatekeeper === 'code' && e.method === 'write')); } finally { await c.close(); }
  });
});
