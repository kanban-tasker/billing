import { expect } from 'chai';
import sinon from 'sinon';
import { configService } from '../../../../../../src/config.js';
import { MissingSandboxChain } from '../../../../../../src/modules/apple/domain/AppleSubscriptionObservation.js';
import { AppleProviderAdapter } from '../../../../../../src/modules/providers/infrastructure/apple/AppleProviderAdapter.js';

describe('AppleProviderAdapter', () => {
  it('binds both signed status documents to one application, group, chain and environment', async () => {
    const fake = sinon.createSandbox();
    try {
      const adapter = new AppleProviderAdapter();
      const config = fake.stub(configService, 'getString').callThrough();
      config.withArgs('apple.bundleId').returns('test.bundle');
      config.withArgs('apple.verificationMode').returns('sandbox');
      const item = { status: 1, originalTransactionId: 'chain', signedTransactionInfo: 'tx', signedRenewalInfo: 'renew' };
      const response = { environment: 'Sandbox', bundleId: 'test.bundle', data: [
        { subscriptionGroupIdentifier: 'group', lastTransactions: [item] }
      ] };
      const get = fake.stub().resolves(response);
      (adapter as any).appStoreClient = (env: string) => { expect(env).equal('sandbox'); return { getAllSubscriptionStatuses:get }; };
      const verifier = {
        verifyAndDecodeTransaction: fake.stub().resolves({ originalTransactionId:'chain', environment:'Sandbox',
          subscriptionGroupIdentifier:'group', productId:'monthly', bundleId:'test.bundle' }),
        verifyAndDecodeRenewalInfo: fake.stub().resolves({ originalTransactionId:'chain',environment:'Sandbox',productId:'monthly' })
      };
      (adapter as any).signedDataVerifier = (env: string) => { expect(env).equal('sandbox'); return verifier; };
      const check = () => adapter.subscriptionSnapshot('chain','sandbox');
      expect((await check()).status).equal(1);
      expect(verifier.verifyAndDecodeRenewalInfo.calledOnceWith('renew')).equal(true);
      expect(verifier.verifyAndDecodeTransaction.calledOnceWith('tx')).equal(true);
      for (const patch of [{ environment:'Production' }, { bundleId:'other' }, { data:[] }, { data:[...response.data,...response.data] },
        { data:[{subscriptionGroupIdentifier:'other',lastTransactions:[item]}] },
        { data:[{subscriptionGroupIdentifier:'group',lastTransactions:[{...item,signedRenewalInfo:null}]}] }]) {
        get.resolves({ ...response, ...patch });
        expect((await Promise.allSettled([check()]))[0]?.status).equal('rejected');
      }
      for (const data of [[], [{ subscriptionGroupIdentifier:'group',lastTransactions:[{...item,originalTransactionId:'other'}] }]]) {
        get.resolves({ ...response,data });
        expect(await check().catch(e => e)).instanceOf(MissingSandboxChain);
      }
      for (const patch of [{ data:undefined }, { data:[{}] }, { bundleId:'other',data:[] }, { environment:'Production',data:[] }]) {
        get.resolves({ ...response,...patch });
        expect(await check().catch(e => e)).instanceOf(Error).and.not.instanceOf(MissingSandboxChain);
      }
      get.resolves(response);
      for (const patch of [{ originalTransactionId:'other' },{ environment:'Production' },{productId:'other'}]) {
        verifier.verifyAndDecodeRenewalInfo.resolves({ originalTransactionId:'chain',environment:'Sandbox',productId:'monthly',...patch });
        expect((await Promise.allSettled([check()]))[0]?.status).equal('rejected');
      }
      verifier.verifyAndDecodeRenewalInfo.rejects(new Error('unverified renewal'));
      expect((await Promise.allSettled([check()]))[0]?.status).equal('rejected');
      verifier.verifyAndDecodeTransaction.rejects(new Error('unverified receipt'));
      expect((await Promise.allSettled([check()]))[0]?.status).equal('rejected');
    } finally { fake.restore(); }
  });
  it('reads the requested subscription chain and verifies Apple signed state', async () => {
    const adapter = new AppleProviderAdapter();
    const client = { getAllSubscriptionStatuses: sinon.stub().resolves({ data: [{ lastTransactions: [
      { originalTransactionId: 'requested', signedTransactionInfo: 'signed', status: 1 }
    ] }] }) };
    (adapter as any).appStoreClient = (environment: string) => { expect(environment).equal('sandbox'); return client; };
    const verify = sinon.stub(adapter, 'verifySignedTransaction').resolves({
      transaction: { originalTransactionId: 'requested' }, providerEnvironment: 'sandbox', signedTransactionInfo: 'signed'
    });
    expect((await adapter.currentSubscription('requested', 'sandbox')).status).equal(1);
    expect(verify.calledOnceWith('signed', 'sandbox')).equal(true);
    verify.resolves({ transaction: { originalTransactionId: 'other' }, providerEnvironment: 'sandbox', signedTransactionInfo: 'signed' });
    expect((await Promise.allSettled([adapter.currentSubscription('requested', 'sandbox')]))[0]?.status).equal('rejected');
  });
  it('requires complete signed history showing a lapse before a fresh period', async () => {
    const adapter = new AppleProviderAdapter();
    const tx = { originalTransactionId: 'chain', transactionId: 'renew', purchaseDate: 200, expiresDate: 300,
      productId: 'monthly', appAccountToken: 'destination', subscriptionGroupIdentifier: 'group',
      type: 'Auto-Renewable Subscription', inAppOwnershipType: 'PURCHASED', price: 7990, transactionReason: 'RENEWAL' };
    const paid = { ...tx, transactionId: 'buy', purchaseDate: 100, expiresDate: 200, transactionReason: 'PURCHASE' };
    const prior = { ...paid, transactionId: 'old', purchaseDate: 1, expiresDate: 50, appAccountToken: 'old' };
    const history = sinon.stub().callsFake(async (_id, revision) => revision ?
      { signedTransactions: ['renew'], hasMore: false } : { signedTransactions: ['old','buy'], hasMore: true, revision: 'page2' });
    (adapter as any).appStoreClient = () => ({ getTransactionHistory: history });
    const signed = { old: prior, buy: paid, renew: tx };
    sinon.stub(adapter, 'verifySignedTransaction').callsFake(async key => ({ providerEnvironment: 'sandbox', signedTransactionInfo: key,
      transaction: signed[key as keyof typeof signed] }));
    const current = { providerEnvironment: 'sandbox' as const, signedTransactionInfo: 'renew', transaction: tx };
    const eligible = () => adapter.recoveryPeriods(current, 60);
    expect((await eligible()).map(x => x.transaction)).deep.equal(['buy','renew']);
    expect(history.firstCall.args[3]).equal('v2');
    for (const [field, value] of Object.entries({ appAccountToken:'other', expiresDate:199, revocationDate:125, price:0,
        inAppOwnershipType:'FAMILY_SHARED', transactionReason:'RENEWAL' })) {
      signed.buy = { ...paid, [field]:value };
      expect(await eligible(), field).deep.equal([]);
    }
    signed.buy = paid;
    expect(await adapter.recoveryPeriods(current, 101)).deep.equal([]);
    signed.old = { ...prior, expiresDate:101 };
    expect(await eligible()).deep.equal([]);
    history.callsFake(async () => ({ signedTransactions: [], hasMore: true }));
    expect(await eligible()).deep.equal([]);
  });
  describe('verifyWebhook', () => {
    it('builds verified provider events from App Store signed notifications', async () => {
      const adapter = new AppleProviderAdapter();
      (adapter as any).signedDataVerifier = () => ({
        verifyAndDecodeNotification: sinon.stub().resolves({
          notificationUUID: 'APPLE-WH-1',
          notificationType: 'TEST',
          data: { environment: 'Sandbox' }
        })
      });
      const signedPayload = [
        Buffer.from('{}').toString('base64url'),
        Buffer.from(JSON.stringify({ data: { environment: 'Sandbox' } })).toString('base64url'),
        'signature'
      ].join('.');

      const event = await adapter.verifyWebhook(Buffer.from(JSON.stringify({ signedPayload })));

      expect(event).to.include({
        provider: 'apple',
        providerEnvironment: 'sandbox',
        providerEventId: 'APPLE-WH-1',
        eventType: 'TEST'
      });
      expect(event.payload).to.deep.include({ providerEnvironment: 'sandbox' });
      expect(event.payload).not.to.have.property('signedPayload');
    });
  });
});
