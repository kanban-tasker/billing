import { expect } from 'chai';
import sinon from 'sinon';
import { AppleTransactionService } from '../../../../../src/modules/apple/application/AppleTransactionService.js';

function scenario() {
  const purchaseDate = Date.now() - 1000;
  const tx = { transactionId: 'period2', originalTransactionId: 'chain', productId: 'personal', type: 'Auto-Renewable Subscription',
    appAccountToken: 'old', inAppOwnershipType: 'PURCHASED', transactionReason: 'PURCHASE', purchaseDate, expiresDate: purchaseDate + 3600000 };
  const verified = { transaction: tx, signedTransactionInfo: 'signed', providerEnvironment: 'sandbox' };
  const provider = { verifySignedTransaction: sinon.stub().resolves(verified), currentSubscription: sinon.stub().callsFake(async () => ({ status: 1, verified })),
    setSubscriptionToken: sinon.stub().resolves(), recoveryPeriods: sinon.stub().resolves([]) };
  const accounts = { findRow: sinon.stub().resolves({ id: 2 }), upsert: sinon.stub().resolves({ id: 2 }),
    findById: sinon.stub().resolves({ id: 1, deleted_at: new Date(1) }) };
  const subscriptions = { findByProvider: sinon.stub().resolves({ id: 10, billingAccountId: 1 }),
    applyLifecycleTransition: sinon.stub().resolves({ status: 'active', stale: false, subscriptionEntitled: true }) };
  const recovery = { deletedOwnerDelivered: sinon.stub().resolves(false), missedPeriodRevoked: sinon.stub().resolves(false), eligibleDestination: sinon.stub().resolves(true), statusFor: sinon.stub().resolves(undefined), historicallyDelivered: sinon.stub().resolves(false), delivered: sinon.stub().resolves(false), recordDelivery: sinon.stub().resolves(), cutover: sinon.stub().resolves(),
    reserve: sinon.stub().resolves(), beginTokenUpdate: sinon.stub().resolves(true), link: sinon.stub().callsFake(async () => {
      subscriptions.findByProvider.resolves({ id: 10, billingAccountId: 2, status:'active',currentPeriodEnd:new Date(tx.expiresDate).toISOString() });
      recovery.delivered.resolves(true);
      recovery.cutover.resolves({ transaction: tx.transactionId, time: purchaseDate, suppressCredit: true });
    }) };
  const links = { findAppleAccountByToken: sinon.stub().callsFake(async input => input.appAccountToken === 'new' ? { billing_account_id: 2 } : undefined),
    getOrCreateAppleAccountToken: sinon.stub().resolves('new') };
  const usage = { prepareSubscriptionCredits: sinon.stub().resolves(null), grantSubscriptionCredits: sinon.stub().resolves() };
  const purchases = { authorize: sinon.stub().resolves({ authorized: true, expiresAt: null }), finalize: sinon.stub().resolves() };
  const service = new AppleTransactionService(accounts as any, { findActiveByProviderPrice: sinon.stub().resolves({ productCode: 'app', planCode: 'pro' }) } as any,
    subscriptions as any, {findByProviderSession:sinon.stub().resolves(null)} as any, {} as any, {} as any, { getProvider: () => provider } as any, { append: sinon.stub() } as any, usage as any,
    {} as any, { info: sinon.stub(), warn: sinon.stub() } as any, purchases as any, links as any, { apple: { bundleId: 'app', recoveryEnvironment: 'sandbox' } } as any, recovery as any);
  const resolve = () => service.resolve('app', 'user', 'signed');
  const recover = () => service.verify('app', { accountId: 'user', accountType: 'user', signedTransactionInfo: 'signed', recoverSubscription: true });
  return { tx, verified, provider, subscriptions, recovery, usage, accounts, purchases, links, resolve, recover };
}

describe('exact Apple delivery and explicit recovery', () => {
  it('distinguishes historical delivery from expiry and keeps resolution read-only', async () => {
    const f = scenario();
    f.tx.expiresDate = Date.now() - 100;
    expect(await f.resolve()).to.include({ disposition: 'expired_delivery_unconfirmed', finishAllowed: false, subscriptionState: 'active' });
    f.recovery.delivered.resolves(true);
    expect(await f.resolve()).to.include({ disposition: 'expired_previously_delivered', finishAllowed: true, transactionId: 'period2' });
    expect(f.accounts.upsert.called || f.purchases.authorize.called || f.provider.setSubscriptionToken.called).to.equal(false);
  });
  it('rejects a live owner, family sharing, grace and stale submissions before reservation', async () => {
    for (const reason of ['live','family','grace','old']) {
      const f = scenario();
      if (reason === 'live') f.accounts.findById.resolves({ id: 1 });
      if (reason === 'family') f.tx.inAppOwnershipType = 'FAMILY_SHARED';
      if (reason === 'grace') f.provider.currentSubscription.resolves({ status: 4, verified: f.verified });
      if (reason === 'old') f.provider.currentSubscription.resolves({ status: 1, verified: { ...f.verified, transaction: { ...f.tx, transactionId: 'newer' } } });
      expect((await Promise.allSettled([f.recover()]))[0]?.status).equal('rejected');
      expect(f.recovery.reserve.called || f.provider.setSubscriptionToken.called).equal(false);
    }
  });
  it('checks sandbox authorization before changing Apple and verifies the change before linking', async () => {
    const f = scenario();
    f.recovery.statusFor.resolves('approved');
    f.purchases.authorize.rejects(new Error('denied'));
    await Promise.allSettled([f.recover()]);
    expect(f.provider.setSubscriptionToken.called || f.recovery.link.called).equal(false);
    f.purchases.authorize.resolves({ authorized: true });
    await Promise.allSettled([f.recover()]);
    expect(f.provider.setSubscriptionToken.calledOnce).equal(true);
    expect(f.recovery.link.called).equal(false);
    f.tx.appAccountToken = 'new';
    expect((await f.recover()).subscriptionEntitled).equal(true);
    expect(f.provider.setSubscriptionToken.calledOnce && f.recovery.link.calledOnce).equal(true);
    expect(f.usage.grantSubscriptionCredits.called).equal(false);
    expect(f.recovery.link.calledOnce).equal(true);
  });
  it('never acknowledges a consumable from subscription state', async () => {
    const f = scenario();
    f.tx.type = 'Consumable';
    expect(await f.resolve()).to.include({ finishAllowed: false, disposition: 'ownership_unknown' });
    expect(f.provider.currentSubscription.called).equal(false);
  });
});
