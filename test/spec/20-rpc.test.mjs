import { test } from 'node:test'; import assert from 'node:assert/strict';
import { pearlSuite, newProbe } from '../harness/index.mjs';

pearlSuite('RPC and transport', P => {
  test('[RPC-1] calls between the halves of one instance leave no broker log entry', async () => {
    const g = await newProbe(P());
    await g.client.run(({ other }) => other.bump());
    assert.deepEqual(await P().log.entries({ instance: g.id }), []);
  });
  test('[RPC-2] a Gatekeeper call is logged with instance, Gatekeeper and method', async () => {
    const g = await newProbe(P());
    await P().grant(g, 'web', await P().gatekeepers.network.host('127.0.0.1'));
    await g.worker.run(({ caps }) => caps.web.fetch('/').catch(() => {}));
    const [e] = await P().log.entries({ instance: g.id });
    assert.equal(e.instance, g.id); assert.equal(e.gatekeeper, 'network'); assert.equal(e.method, 'fetch');
  });
  test('[RPC-2] a call from one Gadget to another goes through the broker', async () => {
    const a = await newProbe(P()), b = await newProbe(P());
    await P().grant(a, 'peer', await b.code.cap());
    await a.worker.run(({ caps }) => caps.peer.list());
    assert.equal((await P().log.entries({ instance: a.id })).length, 1);
  });
  test('[RPC-3] bytes that are not valid RPC pass between the halves unchanged', async () => {
    const g = await newProbe(P());
    const junk = '\u0000not json {{ 💥';
    assert.equal(await P().debug.rawEcho(g, junk), junk);
  });
  test('[RPC-4] the browser listens on no TCP port', async () => {
    await newProbe(P());
    assert.deepEqual(await P().debug.listeningTcpPorts(), []);
  });
  test('[GK-TABS-4] no remote debugging port or pipe flag is in use', async () => {
    await P().gatekeepers.tabs.open('about:blank');
    assert.equal((await P().debug.processArgs()).some(a => a.startsWith('--remote-debugging')), false);
  });
});
