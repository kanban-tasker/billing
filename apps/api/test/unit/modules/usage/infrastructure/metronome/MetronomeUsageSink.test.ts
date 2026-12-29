import { expect } from 'chai';
import sinon from 'sinon';
import Metronome from '@metronome/sdk';
import type { UsageEventDto } from '@billing/types';
import { configService } from '../../../../../../src/config.js';
import { MetronomeUsageSink } from '../../../../../../src/modules/usage/infrastructure/metronome/MetronomeUsageSink.js';
import { UsageExportError } from '../../../../../../src/modules/usage/domain/UsageExportError.js';

const event = {
  id: 'stable-transaction', productCode: 'test-product', externalAccountId: 'test-account',
  billingAccountId: 7, occurredAt: '2026-09-20T00:00:00Z', meterCode: 'credits', featureKey: 'ai.chat',
  quantity: 3, pricingPolicyVersion: 'original-policy',
  metadata: { credits: 999, account_id: 'other-account', product_code: 'other-product',
    pricing_policy_version: 'changed', model: 'injected', marker: 'preserved' }
} as UsageEventDto;

describe('MetronomeUsageSink', () => {
  beforeEach(() => {
    sinon.stub(configService, 'getOptionalString').withArgs('usage.metronome.bearerToken').returns('test-token');
  });
  afterEach(() => sinon.restore());

  describe('exportEvent', () => {
    it('replays an identical payload and protects authoritative fields from caller metadata', async () => {
      const post = sinon.stub(Metronome.prototype, 'post').resolves();
      const sink = new MetronomeUsageSink();
      await sink.exportEvent(event);
      await sink.exportEvent(event);
      const request = post.firstCall.args[1] as { body: Array<Record<string, unknown>> };
      expect(request).to.deep.equal(post.secondCall.args[1]);
      expect(request.body[0]).to.include({ transaction_id: event.id,
        customer_id: 'test-product:test-account', timestamp: event.occurredAt });
      expect(request.body[0]?.properties).to.deep.equal({
        credits: '3', account_id: 'test-account', product_code: 'test-product',
        pricing_policy_version: 'original-policy', marker: 'preserved', meter: 'credits', feature: 'ai.chat'
      });
    });

    for (const status of [400, 401, 403, 408, 409, 422, 429, 500, 503]) {
      it(`classifies HTTP ${status} without exposing provider response bodies`, async () => {
        sinon.stub(Metronome.prototype, 'post').rejects(new Metronome.APIError(status,
          { detail: 'private provider response' }, 'private provider response', new Headers({ 'Retry-After': '60' })));
        const error = await new MetronomeUsageSink().exportEvent(event).catch((failure: unknown) => failure);
        expect(error).to.be.instanceOf(UsageExportError);
        expect((error as UsageExportError).retryable).to.equal(status === 429 || status >= 500);
        expect((error as UsageExportError).retryAfterMs).to.equal(60_000);
        expect((error as Error).message).not.to.contain('private');
      });
    }

    it('retries uncertain network failures using the persisted event identity', async () => {
      sinon.stub(Metronome.prototype, 'post').rejects(new Error('connection reset'));
      const error = await new MetronomeUsageSink().exportEvent(event).catch((failure: unknown) => failure);
      expect(error).to.be.instanceOf(UsageExportError);
      expect((error as UsageExportError).retryable).to.equal(true);
    });

    it('passes cancellation to the SDK and preserves the ownership-loss reason', async () => {
      const controller = new AbortController();
      const reason = new Error('ownership lost');
      const post = sinon.stub(Metronome.prototype, 'post').callsFake(() => {
        controller.abort(reason);
        throw new Error('aborted');
      });
      const error = await new MetronomeUsageSink().exportEvent(event, controller.signal).catch((failure: unknown) => failure);
      expect(error).to.equal(reason);
      expect((await post.firstCall.args[1])?.signal).to.equal(controller.signal);
    });
  });
});
