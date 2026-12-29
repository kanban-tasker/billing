import { expect } from 'chai';
import { randomUUID } from 'node:crypto';
import { disposableDatabase } from './fixtures/disposable-database.js';
import { BillingMutationDao } from '../../src/modules/mutations/infrastructure/persistence/BillingMutationDao.js';
import type { BillingMutationIdentity } from '../../src/modules/mutations/domain/BillingMutationRepository.js';

const url = process.env.INTEGRITY_DATABASE_URL;
for (const client of ['sqlite', 'pg'] as const) {
  (client === 'pg' && !url ? describe.skip : describe)(`Mutation receipt race ${client}`, function () {
    this.timeout(30_000);
    let database: Awaited<ReturnType<typeof disposableDatabase>>;
    beforeEach(async () => { database = await disposableDatabase(client, url); });
    afterEach(async () => { await database.cleanup(); });
    it('admits once or fences non-admission, including a concurrent recovery connection', async () => {
      const first = new BillingMutationDao(database.first);
      const second = new BillingMutationDao(database.second);
      for (let index = 0; index < 10; index++) {
        const identity: BillingMutationIdentity = { productCode: 'fixture', accountId: 'one', operationId: randomUUID(), kind: 'Apple' };
        const [admitted, receipt] = await Promise.all([first.admit(identity, 'hash'), second.reconcile(identity)]);
        expect(receipt.state).equal(admitted ? 'executing' : 'not_admitted');
        expect(await second.admit(identity, 'hash')).equal(false);
        if (admitted) await first.finish(identity, 'rejected', 'apple_account_binding_mismatch');
        expect((await new BillingMutationDao(database.second).reconcile(identity)).state).equal(admitted ? 'rejected' : 'not_admitted');
      }
    });
  });
}
