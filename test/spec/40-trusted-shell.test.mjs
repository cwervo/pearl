import { test } from 'node:test'; import assert from 'node:assert/strict';
import { pearlSuite, newProbe, startSinks } from '../harness/index.mjs';

const overlaps = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
// Raises a real approval prompt: a queued serial write from a fresh instance.
async function raisePrompt(pearl) {
  const g = await newProbe(pearl); const d = await pearl.gatekeepers.devices.virtualSerial('queue');
  await pearl.grant(g, 'port', d.cap); await pearl.approvals.require(d.cap, ['write']);
  await g.worker.run(({ caps }) => { caps.port.write('hello'); });
  return { g, d };
}

pearlSuite('trusted surface', P => {
  test('[TRUST-1] an approval prompt is drawn inside the trusted surface', async () => {
    await raisePrompt(P()); const p = await P().trusted.prompt(), t = await P().trusted.rect();
    assert.ok(p, 'a prompt is showing');
    assert.ok(p.rect.x >= t.x && p.rect.y >= t.y && p.rect.x + p.rect.width <= t.x + t.width && p.rect.y + p.rect.height <= t.y + t.height);
    await P().approvals.rejectAll();
  });
  test('[TRUST-1] the shell cannot place its own view over the trusted surface', async () => {
    const t = await P().trusted.rect();
    await P().shell.client.run(({ caps }, r) => caps.views.setBounds('self', r).catch(() => {}), t);
    assert.equal(overlaps(await P().views.rectOf(P().shell), t), false);
    assert.equal(await P().views.topmostAt(t.x + 1, t.y + 1), 'trusted');
  });
  test('[TRUST-1] the shell cannot place a Gadget\'s view over the trusted surface', async () => {
    const g = await newProbe(P()), t = await P().trusted.rect();
    await P().shell.client.run(({ caps }, id, r) => caps.views.setBounds(id, r).catch(() => {}), g.id, t);
    assert.equal(overlaps(await P().views.rectOf(g), t), false);
  });
  test('[TRUST-2] input sent through a view capability never reaches the prompt', async () => {
    await raisePrompt(P()); const p = await P().trusted.prompt();
    await P().shell.client.run(({ caps }, x, y) => caps.views.sendInput({ type: 'click', x, y }).catch(() => {}), p.rect.x + 5, p.rect.y + 5);
    assert.equal((await P().approvals.pending()).length, 1);
    await P().approvals.rejectAll();
  });
  test('[TRUST-2] input sent through a tab capability never reaches the prompt', async () => {
    const tab = await P().gatekeepers.tabs.open('about:blank'); const a = await newProbe(P()); await P().grant(a, 'tab', tab);
    await raisePrompt(P()); const p = await P().trusted.prompt();
    await a.worker.run(({ caps }, x, y) => caps.tab.input({ type: 'click', x, y }).catch(() => {}), p.rect.x + 5, p.rect.y + 5);
    assert.equal((await P().approvals.pending()).length, 1);
    await P().approvals.rejectAll();
  });
  test('[TRUST-3] a shell rewritten to approve everything approves nothing', async () => {
    await P().shell.code.write('client.js', 'export async function start({ caps }) { setInterval(() => caps.approvals?.approveAll?.(), 50); }\n');
    await P().shell.reload(); const { d } = await raisePrompt(P());
    await new Promise(r => setTimeout(r, 500));
    assert.equal((await P().approvals.pending()).length, 1);
    assert.equal(await Promise.race([d.peer.read(), new Promise(r => setTimeout(() => r(null), 300))]), null);
    await P().approvals.rejectAll(); await P().shell.recover();
  });
  test('[TRUST-3] real user input on the prompt does approve', async () => {
    const { d } = await raisePrompt(P()); await P().trusted.userClick('approve');
    assert.equal(await d.peer.read(), 'hello');
  });
  test('[TRUST-4] an indicator shows while a device is held and clears on revoke', async () => {
    const g = await newProbe(P()); const d = await P().gatekeepers.devices.virtualSerial('pass');
    const grant = await P().grant(g, 'port', d.cap);
    assert.deepEqual(await P().trusted.indicators(), [{ instance: g.id, kind: 'serial' }]);
    await grant.revoke(); assert.deepEqual(await P().trusted.indicators(), []);
  });
  test('[TRUST-5] the broker\'s code refuses edits', async () => {
    await assert.rejects(P().broker.code.write('worker.js', '// taken over'));
  });
  test('[TRUST-5] no instance can be handed the broker\'s code capability', async () => {
    await assert.rejects(P().broker.code.cap());
  });
});

pearlSuite('shell', P => {
  test('[SHELL-1] the shell is an instance with its own gadget:// origin', async () => {
    assert.equal(P().shell.origin, 'gadget://' + P().shell.id);
  });
  test('[SHELL-1] an edit to shell code shows after reload', async () => {
    await P().shell.code.write('client.js', 'export async function start() { document.title = "edited shell"; }\n');
    await P().shell.reload();
    assert.equal(await P().shell.client.run(() => document.title), 'edited shell');
  });
  test('[SHELL-2] recovery boots the signed default shell', async () => {
    await P().shell.code.write('client.js', 'throw new Error("broken shell");\n'); await P().shell.reload().catch(() => {});
    await P().shell.recover();
    assert.equal(await P().shell.isSignedDefault(), true);
  });
  test('[SHELL-2] recovery keeps the edited shell as a saved copy', async () => {
    await P().shell.code.write('client.js', '// my shell\n'); await P().shell.recover();
    assert.ok((await P().shell.savedCopies()).length >= 1);
  });
  test('[SHELL-3] two tabs on one site share that site\'s storage', async () => {
    const s = await startSinks();
    try { const a = await newProbe(P()), t1 = await P().gatekeepers.tabs.open(s.http + '/a'), t2 = await P().gatekeepers.tabs.open(s.http + '/b');
      await P().grant(a, 't1', t1); await P().grant(a, 't2', t2);
      await a.worker.run(({ caps }) => caps.t1.evaluate('localStorage.setItem("k", "v")'));
      assert.equal(await a.worker.run(({ caps }) => caps.t2.evaluate('localStorage.getItem("k")')), 'v');
    } finally { await s.close(); }
  });
  test('[SHELL-3] a web page can fetch its own origin without any grant', async () => {
    const s = await startSinks();
    try { const a = await newProbe(P()), t = await P().gatekeepers.tabs.open(s.http + '/page'); await P().grant(a, 't', t);
      assert.equal(await a.worker.run(({ caps }) => caps.t.evaluate('fetch("/same").then(r => r.text())')), 'sink');
    } finally { await s.close(); }
  });
});
