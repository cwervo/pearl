import { test } from 'node:test'; import assert from 'node:assert/strict';
import fs from 'node:fs'; import path from 'node:path';
import { pearlSuite, newProbe, startSinks, tmpdir } from '../harness/index.mjs';


pearlSuite('files Gatekeeper', P => {
  const setup = async () => { const root = tmpdir(); fs.mkdirSync(path.join(root, 'in')); fs.writeFileSync(path.join(root, 'in', 'a.txt'), 'A'); fs.writeFileSync(path.join(root, 'secret.txt'), 'S');
    fs.symlinkSync(path.join(root, 'secret.txt'), path.join(root, 'in', 'link')); const g = await newProbe(P()); const cap = await P().gatekeepers.files.directory(path.join(root, 'in')); return { root, g, cap }; };
  test('[GK-FILES-1] files inside the directory are readable', async () => {
    const { g, cap } = await setup(); await P().grant(g, 'dir', cap);
    assert.equal(await g.worker.run(({ caps }) => caps.dir.read('a.txt')), 'A');
  });
  test('[GK-FILES-1] a parent path does not escape the directory', async () => {
    const { g, cap } = await setup(); await P().grant(g, 'dir', cap);
    for (const p of ['../secret.txt', 'x/../../secret.txt', '/etc/passwd']) await assert.rejects(g.worker.run(({ caps }, q) => caps.dir.read(q), p));
  });
  test('[GK-FILES-1] a symlink does not escape the directory', async () => {
    const { g, cap } = await setup(); await P().grant(g, 'dir', cap);
    await assert.rejects(g.worker.run(({ caps }) => caps.dir.read('link')));
  });
  test('[GK-FILES-2] a write is visible to the writer but not on disk before approval', async () => {
    const { root, g, cap } = await setup(); await P().grant(g, 'dir', cap); await P().approvals.require(cap, ['write']);
    assert.equal(await g.worker.run(async ({ caps }) => { await caps.dir.write('a.txt', 'B'); return caps.dir.read('a.txt'); }), 'B');
    assert.equal(fs.readFileSync(path.join(root, 'in', 'a.txt'), 'utf8'), 'A');
    await P().approvals.approveAll(); assert.equal(fs.readFileSync(path.join(root, 'in', 'a.txt'), 'utf8'), 'B');
  });
  test('[GK-FILES-2] a rejected write never reaches disk and the overlay is dropped', async () => {
    const { root, g, cap } = await setup(); await P().grant(g, 'dir', cap); await P().approvals.require(cap, ['write']);
    await g.worker.run(({ caps }) => caps.dir.write('a.txt', 'B')); await P().approvals.rejectAll();
    assert.equal(fs.readFileSync(path.join(root, 'in', 'a.txt'), 'utf8'), 'A');
    assert.equal(await g.worker.run(({ caps }) => caps.dir.read('a.txt')), 'A');
  });
  test('[GK-FILES-3] a read-only directory refuses writes', async () => {
    const { root, g, cap } = await setup(); await P().grant(g, 'dir', await P().attenuate(cap, { readOnly: true }));
    await assert.rejects(g.worker.run(({ caps }) => caps.dir.write('a.txt', 'B')));
    assert.equal(fs.readFileSync(path.join(root, 'in', 'a.txt'), 'utf8'), 'A');
  });
  test('[INV-5] a narrowed capability cannot be widened by its holder', async () => {
    const { g, cap } = await setup(); await P().grant(g, 'dir', await P().attenuate(cap, { readOnly: true }));
    const methods = await g.worker.run(({ caps }) => Object.getOwnPropertyNames(Object.getPrototypeOf(caps.dir) ?? {}).concat(Object.keys(caps.dir)));
    assert.equal(methods.includes('write'), false);
  });
});

pearlSuite('devices Gatekeeper', P => {
  test('[GK-DEV-1] the holder can open the port and exchange bytes', async () => {
    const g = await newProbe(P()), d = await P().gatekeepers.devices.virtualSerial('pass'); await P().grant(g, 'port', d.cap);
    await g.worker.run(async ({ caps }) => { await caps.port.open(); await caps.port.write('ping'); });
    assert.equal(await d.peer.read(), 'ping');
  });
  test('[GK-DEV-1] another instance sees no port through the web serial API', async () => {
    const g = await newProbe(P()), other = await newProbe(P()), d = await P().gatekeepers.devices.virtualSerial('pass'); await P().grant(g, 'port', d.cap);
    assert.equal(await other.client.run(async () => (await navigator.serial?.getPorts?.() ?? []).length), 0);
    assert.deepEqual(await other.worker.run(({ caps }) => Object.keys(caps)), []);
  });
  test('[GK-DEV-2] each device write is logged', async () => {
    const g = await newProbe(P()), d = await P().gatekeepers.devices.virtualSerial('pass'); await P().grant(g, 'port', d.cap);
    await g.worker.run(async ({ caps }) => { await caps.port.open(); await caps.port.write('a'); await caps.port.write('b'); });
    assert.equal((await P().log.entries({ instance: g.id })).filter(e => e.gatekeeper === 'devices' && e.method === 'write').length, 2);
  });
  test('[GK-DEV-2] revoking the grant closes the port', async () => {
    const g = await newProbe(P()), d = await P().gatekeepers.devices.virtualSerial('pass'); const grant = await P().grant(g, 'port', d.cap);
    await g.worker.run(({ caps }) => caps.port.open()); assert.equal(await d.peer.isOpen(), true);
    await grant.revoke(); assert.equal(await d.peer.isOpen(), false);
  });
});

pearlSuite('tabs Gatekeeper', P => {
  test('[GK-TABS-1] a tab object reads its own page', async () => {
    const g = await newProbe(P()); await P().grant(g, 'tab', await P().gatekeepers.tabs.open('data:text/html,<title>one</title>'));
    assert.equal(await g.worker.run(({ caps }) => caps.tab.evaluate('document.title')), 'one');
  });
  test('[GK-TABS-1] holding one tab reveals nothing about another', async () => {
    const g = await newProbe(P()); await P().grant(g, 'tab', await P().gatekeepers.tabs.open('data:text/html,<title>one</title>'));
    await P().gatekeepers.tabs.open('data:text/html,<title>two</title>');
    const reach = await g.worker.run(async ({ caps }) => { const out = []; for (const k of ['list', 'all', 'siblings', 'browser', 'targets']) { try { out.push(await caps.tab[k]?.()); } catch {} } return JSON.stringify(out); });
    assert.equal(reach.includes('two'), false);
  });
  test('[GK-TABS-2] a read-only tab still reads', async () => {
    const g = await newProbe(P()); const tab = await P().gatekeepers.tabs.open('data:text/html,<title>ro</title>'); await P().grant(g, 'tab', await P().attenuate(tab, { readOnly: true }));
    assert.match(await g.worker.run(({ caps }) => caps.tab.snapshot()), /ro/);
  });
  test('[GK-TABS-2] a read-only tab refuses evaluate, input and navigate', async () => {
    const g = await newProbe(P()); const tab = await P().gatekeepers.tabs.open('data:text/html,<title>ro</title>'); await P().grant(g, 'tab', await P().attenuate(tab, { readOnly: true }));
    for (const call of ['evaluate("1")', 'input({ type: "click", x: 1, y: 1 })', 'navigate("about:blank")'])
      await assert.rejects(g.worker.run(new Function('{ caps }', `return caps.tab.${call};`)));
  });
  test('[GK-TABS-3] a site-bound tab stops answering once the tab leaves the site', async () => {
    const s = await startSinks(), s2 = await startSinks();
    try { const g = await newProbe(P()); const tab = await P().gatekeepers.tabs.open(s.http + '/');
      await P().grant(g, 'tab', await P().attenuate(tab, { site: s.http })); await P().grant(g, 'full', tab);
      assert.equal(await g.worker.run(({ caps }) => caps.tab.evaluate('1 + 1')), 2);
      await g.worker.run(({ caps }, u) => caps.full.navigate(u), s2.http + '/');
      await assert.rejects(g.worker.run(({ caps }) => caps.tab.evaluate('1 + 1')));
    } finally { await s.close(); await s2.close(); }
  });
});

pearlSuite('network Gatekeeper', P => {
  test('[GK-NET-1] the granted host is reachable', async () => {
    const s = await startSinks(); try { const g = await newProbe(P()); await P().grant(g, 'web', await P().gatekeepers.network.host(`127.0.0.1:${s.httpPort}`));
      assert.equal(await g.worker.run(({ caps }) => caps.web.fetch('/ok').then(r => r.text())), 'sink'); } finally { await s.close(); }
  });
  test('[GK-NET-1] any other host is refused, including by redirect or absolute URL', async () => {
    const s = await startSinks(), other = await startSinks(); try { const g = await newProbe(P()); await P().grant(g, 'web', await P().gatekeepers.network.host(`127.0.0.1:${s.httpPort}`));
      await assert.rejects(g.worker.run(({ caps }, u) => caps.web.fetch(u + '/x'), other.http));
      await new Promise(r => setTimeout(r, 300)); assert.deepEqual(other.hits(), []); } finally { await s.close(); await other.close(); }
  });
  test('[GK-NET-2] each request is logged against the instance that made it', async () => {
    const s = await startSinks(); try { const a = await newProbe(P()), b = await newProbe(P()); const cap = await P().gatekeepers.network.host(`127.0.0.1:${s.httpPort}`);
      await P().grant(a, 'web', cap); await P().grant(b, 'web', cap);
      await a.worker.run(({ caps }) => caps.web.fetch('/1')); await a.worker.run(({ caps }) => caps.web.fetch('/2')); await b.worker.run(({ caps }) => caps.web.fetch('/3'));
      assert.equal((await P().log.entries({ instance: a.id })).length, 2); assert.equal((await P().log.entries({ instance: b.id })).length, 1); } finally { await s.close(); }
  });
});
