import { expect } from 'chai';
import sinon from 'sinon';
import { BillingProviderRegistryImpl } from '../../../../../src/modules/providers/infrastructure/BillingProviderRegistryImpl.js';

describe('BillingProviderRegistryImpl', () => {
  describe('getProvider', () => {
    it('returns enabled providers through lazy factories and caches instances', () => {
      const stripe = { provider: 'stripe' };
      const paypal = { provider: 'paypal' };
      const apple = { provider: 'apple' };
      const config = {
        getBoolean: sinon.stub().callsFake((key: string) => key === 'stripe.enabled' || key === 'apple.enabled')
      };
      const registry = new BillingProviderRegistryImpl(
        config as any,
        () => stripe as any,
        () => paypal as any,
        () => apple as any
      );

      expect(registry.getProvider('stripe')).to.equal(stripe);
      expect(registry.getProvider('stripe')).to.equal(stripe);
      expect(registry.getProvider('apple')).to.equal(apple);
      expect(() => registry.getProvider('paypal')).to.throw('PayPal provider is disabled');
    });

    it('allows PayPal when explicitly enabled and does not construct it while disabled', () => {
      let enabled = false;
      const factory = sinon.stub().returns({provider:'paypal'});
      const registry = new BillingProviderRegistryImpl({getBoolean:()=>enabled} as any, undefined, factory);
      expect(registry.isEnabled('paypal')).to.equal(false);
      expect(()=>registry.getProvider('paypal')).to.throw('disabled');
      expect(factory.called).to.equal(false);
      enabled = true;
      expect(registry.getProvider('paypal').provider).to.equal('paypal');
      expect(factory.calledOnce).to.equal(true);
    });

    it('rejects unknown provider names', () => {
      const registry = new BillingProviderRegistryImpl({ getBoolean: sinon.stub().returns(true) } as any);

      expect(() => registry.getProvider('unknown')).to.throw('Unsupported billing provider');
    });
  });
});
