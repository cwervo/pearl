import { describe, before, after } from 'node:test';
import fs from 'node:fs'; import path from 'node:path';
export { startSinks } from './sinks.mjs';
const root = path.resolve(import.meta.dirname, '..');
export const fixture = (...p) => path.join(root, 'fixtures', ...p);
export async function launch() {
  const name = process.env.PEARL_BACKEND || 'none';
  const mod = await import(`./backends/${name}.mjs`);
  return mod.launch();
}
/** A describe block that launches one Pearl for its tests. `P()` returns it. */
export function pearlSuite(name, fn) {
  describe(name, () => { let pearl; before(async () => { pearl = await launch(); }); after(async () => { await pearl?.close(); }); fn(() => pearl); });
}
const readDir = dir => Object.fromEntries(fs.readdirSync(dir).map(f => [f, fs.readFileSync(path.join(dir, f), 'utf8')]));
/** The probe Blueprint: a minimal Gadget whose two halves do nothing until a test runs code in them. */
export const probe = pearl => pearl.blueprints.fromFiles(readDir(fixture('blueprints', 'probe')));
export const newProbe = async pearl => pearl.instances.create(await probe(pearl));
/** Resolves to 'blocked' if `p` rejects or does not settle within `ms`, else 'reached'. */
export const outcome = (p, ms = 1500) => Promise.race([p.then(() => 'reached', () => 'blocked'), new Promise(r => setTimeout(() => r('blocked'), ms))]);
export const tmpdir = () => fs.mkdtempSync('/tmp/pearl-test-');
