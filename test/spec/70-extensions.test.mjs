import { test } from 'node:test'; import assert from 'node:assert/strict';
import { pearlSuite, fixture, startSinks, newProbe } from '../harness/index.mjs';

pearlSuite('WebExtensions shim', P => {
  const ext = () => P().blueprints.fromExtension(fixture('extensions', 'hello-mv3'));
  test('[EXT-1] an extension directory becomes a Blueprint', async () => { assert.match((await ext()).blueprint.hash, /\S+/); });
  test('[EXT-1] manifest permissions become capability requests, and nothing is granted by install', async () => {
    const { blueprint, requested } = await ext();
    assert.deepEqual([...requested].sort(), ['inject:http://127.0.0.1/*', 'scripting', 'storage', 'tabs']);
    const g = await P().instances.create(blueprint);
    assert.deepEqual(await g.worker.run(({ caps }) => Object.keys(caps)), []);
  });
  test('[EXT-2] the shim exposes the six first namespaces', async () => {
    const g = await P().instances.create((await ext()).blueprint);
    const have = await g.worker.run(() => ['tabs', 'scripting', 'storage', 'runtime', 'action', 'declarativeNetRequest'].filter(k => typeof chrome?.[k] === 'object'));
    assert.deepEqual(have, ['tabs', 'scripting', 'storage', 'runtime', 'action', 'declarativeNetRequest']);
  });
  test('[EXT-2] chrome.tabs.query returns nothing without the tabs capability', async () => {
    const g = await P().instances.create((await ext()).blueprint); await P().gatekeepers.tabs.open('about:blank');
    assert.deepEqual(await g.worker.run(() => chrome.tabs.query({})), []);
  });
  test('[EXT-3] a content script does not run without the injection capability', async () => {
    const s = await startSinks(); try { await P().instances.create((await ext()).blueprint);
      const probe = await newProbe(P()); await P().grant(probe, 't', await P().gatekeepers.tabs.open(s.http + '/'));
      assert.equal(await probe.worker.run(({ caps }) => caps.t.evaluate('document.documentElement.dataset.helloMv3 ?? null')), null); } finally { await s.close(); }
  });
  test('[EXT-3] a content script does not run on a page outside its match pattern', async () => {
    const g = await P().instances.create((await ext()).blueprint); await P().grant(g, 'inject', await P().gatekeepers.tabs.inject(['http://127.0.0.1/*']));
    const probe = await newProbe(P()); await P().grant(probe, 't', await P().gatekeepers.tabs.open('data:text/html,<p>elsewhere</p>'));
    assert.equal(await probe.worker.run(({ caps }) => caps.t.evaluate('document.documentElement.dataset.helloMv3 ?? null')), null);
  });
  test('[EXT-4] the reference extension runs unmodified: content script, messaging and storage', async () => {
    const s = await startSinks(); try { const g = await P().instances.create((await ext()).blueprint);
      await P().grant(g, 'inject', await P().gatekeepers.tabs.inject(['http://127.0.0.1/*']));
      const probe = await newProbe(P()); const read = 'new Promise(r => { const t = setInterval(() => { const v = document.documentElement.dataset.helloMv3; if (v) { clearInterval(t); r(v); } }, 20); })';
      await P().grant(probe, 'a', await P().gatekeepers.tabs.open(s.http + '/one')); assert.equal(await probe.worker.run(({ caps }, js) => caps.a.evaluate(js), read), '1');
      await P().grant(probe, 'b', await P().gatekeepers.tabs.open(s.http + '/two')); assert.equal(await probe.worker.run(({ caps }, js) => caps.b.evaluate(js), read), '2');
    } finally { await s.close(); }
  });
});
