// Default backend: there is no Pearl yet. Every conformance test fails here, for this reason.
export class PearlNotImplemented extends Error {
  constructor() { super('No Pearl backend. Set PEARL_BACKEND to a module in test/harness/backends/ (see README).'); this.name = 'PearlNotImplemented'; }
}
export async function launch() { throw new PearlNotImplemented(); }
