import { expect } from 'chai';
import { ApplePurchaseContextService } from '../../src/modules/review-access/application/ApplePurchaseContextService.js';
import type { ReviewAccessOptions } from '../../src/modules/review-access/domain/ReviewAccessOptions.js';
import type { BillingTestPurchaseAuthorizationDto } from '@billing/types';

describe('Apple Staging checkout availability', () => {
  const before = process.env.APP_ENVIRONMENT;
  const input = { productCode: 'notes', accountId: 'example', accountType: 'user' as const };
  const options: ReviewAccessOptions = {
    apple: { verificationMode: 'sandbox', recoveryEnvironment: 'sandbox', bundleId: 'example.notes' },
    testPurchaseAuthorizationMode: 'enforce'
  };
  beforeEach(() => { process.env.APP_ENVIRONMENT = 'staging'; });
  afterEach(() => {
    if (before === undefined) delete process.env.APP_ENVIRONMENT;
    else process.env.APP_ENVIRONMENT = before;
  });
  function fixture(selected: ReviewAccessOptions = options) {
    let reads = 0;
    const permissions: BillingTestPurchaseAuthorizationDto[] = [];
    const review = {
      async getOrCreateAppleAccountToken() { return 'fixture'; },
      async listTestPurchaseAuthorizations(product: string, account: number) {
        expect([product, account]).to.deep.equal(['notes', 47]);
        reads++;
        return permissions;
      }
    };
    const accounts = { async upsert() { return { id: 47 }; } };
    const service = new ApplePurchaseContextService(review as never, accounts as never, selected);
    return { permissions, get: () => service.getOrCreate(input), reads: () => reads };
  }
  function approval(change: Partial<BillingTestPurchaseAuthorizationDto> = {}): BillingTestPurchaseAuthorizationDto {
    const now = Date.now(), past = new Date(now - 5000).toISOString();
    return { id: 12, billingAccountId: 47, productCode: 'notes', provider: 'apple',
      providerEnvironment: 'sandbox', providerProductId: 'notes.monthly', purchaseKind: 'subscription',
      status: 'active', maxDistinctTransactions: 1, consumedDistinctTransactions: 0, remainingDistinctTransactions: 1,
      validFrom: past, createdAt: past, updatedAt: past, expiresAt: new Date(now + 180000).toISOString(),
      batchId: 'qa', reasonCode: 'ordinary', version: 1, revokedAt: null, ...change };
  }
  it('rechecks without consuming a slot and blocks a stale approval', async () => {
    const test = fixture();
    expect((await test.get()).sandboxSubscriptionProducts).to.deep.equal([]);
    test.permissions.push(approval(), approval({ id: 13 }));
    for (let i = 0; i < 2; ++i) expect(await test.get()).to.deep.equal({
      appAccountToken: 'fixture', resolutionVersion: 1, accountScope: 'example',
      recoveryEnvironments: ['sandbox'], sandboxSubscriptionProducts: ['notes.monthly']
    });
    test.permissions[0]!.remainingDistinctTransactions = 0;
    test.permissions[1]!.status = 'revoked';
    expect((await test.get()).sandboxSubscriptionProducts).to.deep.equal([]);
    expect(test.reads()).to.equal(4);
  });
  it('excludes recovery, cross-account, out-of-window, unrelated and revoked permissions', async () => {
    const test = fixture();
    const now = Date.now();
    test.permissions.push(approval({reasonCode:'apple_missed_123'}), approval({billingAccountId: 48}),
      approval({productCode:'different'}), approval({purchaseKind:'consumable'}), approval({provider:'google_play'}),
      approval({providerEnvironment:'test'}), approval({validFrom: new Date(now + 10000).toISOString()}),
      approval({expiresAt:new Date(now - 1).toISOString()}), approval({expiresAt:new Date(now + 45000).toISOString()}),
      approval({revokedAt:new Date(now - 10).toISOString()}), approval({status:'expired'}));
    expect((await test.get()).sandboxSubscriptionProducts).to.deep.equal([]);
  });
  it('leaves live, dual, development and unenforced contexts unchanged without a permission lookup', async () => {
    for (const mode of ['production', 'dual', 'sandbox'] as const) {
      for (const host of ['production', 'staging', 'development']) {
        for (const policy of ['enforce', 'disabled', 'audit'] as const) {
          if (host === 'staging' && policy === 'enforce' && mode === 'sandbox') continue;
          process.env.APP_ENVIRONMENT = host;
          const test = fixture({apple: {...options.apple, verificationMode:mode}, testPurchaseAuthorizationMode:policy});
          expect(await test.get()).not.to.have.property('sandboxSubscriptionProducts');
          expect(test.reads()).to.equal(0);
        }
      }
    }
  });
});
