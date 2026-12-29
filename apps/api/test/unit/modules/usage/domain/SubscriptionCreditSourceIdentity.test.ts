import { expect } from 'chai';
import {
  belongsToSubscription,
  classifySubscriptionCreditGrant,
  normalizeProviderEnvironment,
  subscriptionCreditSourceId
} from '../../../../../src/modules/usage/domain/SubscriptionCreditSourceIdentity.js';

describe('SubscriptionCreditSourceIdentity', () => {
  describe('subscriptionCreditSourceId', () => {
    it('creates canonical source ids without parsing period-key delimiters', () => {
      expect(subscriptionCreditSourceId({
        provider: 'google_play',
        providerEnvironment: 'test',
        providerSubscriptionId: 'chain_1',
        periodKey: '2026-08-09T12:34:56.000Z'
      })).to.equal('google_play:test:chain_1:2026-08-09T12:34:56.000Z');
    });

    it('normalizes absent provider environments to default', () => {
      expect(normalizeProviderEnvironment(null)).to.equal('default');
      expect(subscriptionCreditSourceId({
        provider: 'stripe',
        providerEnvironment: null,
        providerSubscriptionId: 'sub_1',
        periodKey: 'period_1'
      })).to.equal('stripe:default:sub_1:period_1');
    });
  });

  describe('belongsToSubscription', () => {
    it('matches canonical provider, environment, and subscription identities', () => {
      expect(belongsToSubscription({
        provider: 'apple',
        providerEnvironment: 'sandbox',
        providerSubscriptionId: 'original_1',
        sourceProvider: 'apple',
        sourceId: 'apple:sandbox:original_1:period_1'
      })).to.equal(true);
    });

    it('keeps default-environment legacy grants compatible', () => {
      expect(classifySubscriptionCreditGrant({
        provider: 'stripe',
        providerEnvironment: 'default',
        providerSubscriptionId: 'sub_1',
        sourceProvider: 'stripe',
        sourceId: 'stripe:sub_1:period_1'
      })).to.equal('legacy');
    });

    it('requires matching metadata before accepting explicit-environment legacy grants', () => {
      const base = {
        provider: 'apple',
        providerEnvironment: 'sandbox',
        providerSubscriptionId: 'original_1',
        sourceProvider: 'apple',
        sourceId: 'apple:original_1:period_1'
      };

      expect(classifySubscriptionCreditGrant(base)).to.equal('ambiguous_legacy');
      expect(classifySubscriptionCreditGrant({
        ...base,
        metadata: { providerEnvironment: 'sandbox' }
      })).to.equal('legacy');
      expect(belongsToSubscription({
        ...base,
        metadata: { providerEnvironment: 'production' }
      })).to.equal(false);
    });
  });
});
