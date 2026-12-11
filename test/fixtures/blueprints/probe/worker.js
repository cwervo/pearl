// The worker half. Its public methods are the instance's automation API.
export class Api {
  constructor({ storage }) { this.storage = storage; }
  label() { return 'probe'; }
  async bump() { const n = ((await this.storage.get('n')) ?? 0) + 1; await this.storage.put('n', n); return n; }
}
