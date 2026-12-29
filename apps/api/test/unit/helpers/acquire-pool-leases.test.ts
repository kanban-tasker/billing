import { expect } from 'chai';
import { acquirePoolLeases } from '../../fixtures/acquire-pool-leases.js';

describe('acquirePoolLeases', () => {
  it('tracks every successful lease', async () => {
    let next = 0;
    const leases: number[] = [];
    await acquirePoolLeases(8, async () => ++next, leases);
    expect(leases).to.deep.equal([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it('waits for partial acquisitions and retains them for caller cleanup before rejecting', async () => {
    const failure = new Error('synthetic acquisition failure');
    let completeLate!: (lease: string) => void;
    const late = new Promise<string>(resolve => { completeLate = resolve; });
    const acquisitions = [Promise.resolve('early'), Promise.reject(failure), late];
    let next = 0;
    let settled = false;
    const leases: string[] = [];
    const result = acquirePoolLeases(3, () => acquisitions[next++]!, leases)
      .then(() => { settled = true; return undefined; }, error => { settled = true; return error as unknown; });

    await new Promise<void>(resolve => setImmediate(resolve));
    expect(settled).to.equal(false);
    expect(leases).to.deep.equal(['early']);
    completeLate('late');
    expect(await result).to.equal(failure);
    expect(leases).to.deep.equal(['early', 'late']);
    const released: string[] = [];
    await Promise.all(leases.map(async lease => { released.push(lease); }));
    expect(released).to.have.members(['early', 'late']);
  });

  for (const count of [0, -1, 17, 1.5, Number.NaN]) {
    it(`rejects invalid count ${count} without acquiring`, async () => {
      let acquired = 0;
      const result = await Promise.allSettled([
        acquirePoolLeases(count, async () => ++acquired, [])
      ]);
      expect(result[0]?.status).to.equal('rejected');
      expect(acquired).to.equal(0);
    });
  }
});
