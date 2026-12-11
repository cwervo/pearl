import { test } from 'node:test'; import assert from 'node:assert/strict';
import { pearlSuite, probe, newProbe } from '../harness/index.mjs';

pearlSuite('invariants and instances', P => {
  test('[INV-1] a new instance holds no capabilities in either half', async () => {
    const g = await newProbe(P());
    assert.deepEqual(await g.worker.run(({ caps }) => Object.keys(caps)), []);
    assert.deepEqual(await g.client.run(({ caps }) => Object.keys(caps)), []);
  });
  test('[INV-1] a new instance cannot see any other instance', async () => {
    const a = await newProbe(P()), b = await newProbe(P());
    const seen = await a.client.run(async (_, origin) => { try { await fetch(origin + '/client.js'); return 'reached'; } catch { return 'blocked'; } }, b.origin);
    assert.equal(seen, 'blocked');
  });
  test('[INV-2] a granted object appears under its grant name, and only for that instance', async () => {
    const a = await newProbe(P()), b = await newProbe(P());
    await P().grant(a, 'web', await P().gatekeepers.network.host('127.0.0.1'));
    assert.deepEqual(await a.worker.run(({ caps }) => Object.keys(caps)), ['web']);
    assert.deepEqual(await b.worker.run(({ caps }) => Object.keys(caps)), []);
  });
  test('[INV-2] a capability cannot be forged from its description', async () => {
    const a = await newProbe(P()), b = await newProbe(P());
    await P().grant(a, 'web', await P().gatekeepers.network.host('127.0.0.1'));
    const copy = await a.worker.run(({ caps }) => JSON.parse(JSON.stringify(caps.web ?? null)));
    const used = await b.worker.run(async (_, c) => { try { await c.fetch('/'); return 'reached'; } catch { return 'blocked'; } }, copy);
    assert.equal(used, 'blocked');
  });
  test('[INV-3] the client calls worker methods as local functions', async () => {
    const g = await newProbe(P());
    assert.equal(await g.client.run(({ other }) => other.label()), 'probe');
  });
  test('[INV-3] the owner can call the same worker methods from outside', async () => {
    const g = await newProbe(P());
    assert.equal(await g.worker.call('bump'), 1);
    assert.equal(await g.worker.call('bump'), 2);
  });
  test('[INV-4] an edit to instance code takes effect on reload', async () => {
    const g = await newProbe(P());
    await g.code.write('worker.js', (await g.code.read('worker.js')).replace("return 'probe'", "return 'edited'"));
    await g.reload();
    assert.equal(await g.worker.call('label'), 'edited');
  });
  test('[INV-4] a Blueprint update merges and keeps the owner\'s edit', async () => {
    const files = await (await probe(P())).files();
    const g = await P().instances.create(await P().blueprints.fromFiles(files));
    await g.code.write('worker.js', files['worker.js'].replace("return 'probe'", "return 'mine'"));
    const v2 = await P().blueprints.fromFiles({ ...files, 'worker.js': files['worker.js'] + '\nexport const added = true;\n' });
    const { conflicts } = await g.updateFromBlueprint(v2);
    assert.deepEqual(conflicts, []);
    const merged = await g.code.read('worker.js');
    assert.match(merged, /return 'mine'/); assert.match(merged, /added = true/);
  });
  test('[INV-5] a revoked capability stops working at once', async () => {
    const g = await newProbe(P());
    const grant = await P().grant(g, 'web', await P().gatekeepers.network.host('127.0.0.1'));
    await grant.revoke();
    assert.equal(await g.worker.run(async ({ caps }) => { try { await caps.web.fetch('/'); return 'reached'; } catch { return 'blocked'; } }), 'blocked');
  });

  test('[INST-1] each instance has its own gadget:// origin', async () => {
    const a = await newProbe(P()), b = await newProbe(P());
    assert.equal(a.origin, 'gadget://' + a.id); assert.notEqual(a.origin, b.origin);
    assert.equal(await a.client.run(() => location.origin), a.origin);
  });
  test('[INST-2] instances of one Blueprint share no worker storage', async () => {
    const bp = await probe(P()); const a = await P().instances.create(bp), b = await P().instances.create(bp);
    await a.worker.call('bump'); await a.worker.call('bump');
    assert.equal(await b.worker.call('bump'), 1);
  });
  test('[INST-2] instances share no client storage', async () => {
    const a = await newProbe(P()), b = await newProbe(P());
    await a.client.run(() => { localStorage.setItem('k', 'a'); });
    assert.equal(await b.client.run(() => localStorage.getItem('k')), null);
  });
  test('[INST-3] the same files give the same Blueprint hash', async () => {
    const one = await probe(P()), two = await probe(P());
    assert.equal(one.hash, two.hash);
  });
  test('[INST-3] editing one instance changes neither the Blueprint nor a sibling', async () => {
    const bp = await probe(P()); const a = await P().instances.create(bp), b = await P().instances.create(bp);
    await a.code.write('worker.js', '// replaced\nexport class Api { label() { return "a"; } }\n');
    assert.match((await bp.files())['worker.js'], /return 'probe'/);
    assert.match(await b.code.read('worker.js'), /return 'probe'/);
  });
  test('[INST-4] destroying an instance deletes its storage and revokes its grants', async () => {
    const g = await newProbe(P());
    const { peer } = await (async () => { const d = await P().gatekeepers.devices.virtualSerial('pass'); await P().grant(g, 'port', d.cap); await g.worker.run(({ caps }) => caps.port.open()); return d; })();
    await g.worker.call('bump'); await g.destroy();
    assert.equal(await g.storageBytes(), 0); assert.equal(await peer.isOpen(), false);
  });
  test('[INST-5] one instance cannot frame or navigate to another instance\'s origin', async () => {
    const a = await newProbe(P()), b = await newProbe(P());
    const framed = await a.client.run((_, origin) => new Promise(res => { const f = document.createElement('iframe'); f.src = origin + '/client.html'; f.onload = () => { try { res(f.contentDocument ? 'reached' : 'blocked'); } catch { res('blocked'); } }; f.onerror = () => res('blocked'); document.body.append(f); setTimeout(() => res('blocked'), 1000); }), b.origin);
    assert.equal(framed, 'blocked');
  });
});
