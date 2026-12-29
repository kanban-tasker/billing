import { randomUUID } from 'node:crypto';
import { expect } from 'chai';
import Stripe from 'stripe';
import { StripeProviderAdapter } from '../../src/modules/providers/infrastructure/stripe/StripeProviderAdapter.js';

// Explicit provider contract: creates unpaid TEST sessions only, with synthetic owned objects.
const acceptance = process.env.BILLING_RUN_STRIPE_STATEMENT_LABEL_ACCEPTANCE === 'true' ? describe : describe.skip;

acceptance('Stripe checkout statement label contract', function () {
  this.timeout(120_000);

  it('accepts credit-pack labels, preserves retries and leaves other checkouts unchanged', async () => {
    const key = process.env.STRIPE_STATEMENT_LABEL_TEST_KEY ?? '';
    expect(key.startsWith('sk_test_'), 'A dedicated Stripe TEST key is required').to.equal(true);
    const stripe = new Stripe(key, { maxNetworkRetries: 0, timeout: 15_000 });
    const adapter = new StripeProviderAdapter(stripe);
    const identity = `statement-label-${randomUUID()}`;
    const sessions: string[] = [];
    const prices: string[] = [];
    let productId: string | undefined;
    let customerId: string | undefined;

    try {
      const product = await stripe.products.create({ name: 'Disposable statement label contract', metadata: { fixture: identity } });
      productId = product.id;
      expect(product.livemode).to.equal(false);
      const customer = await stripe.customers.create({ name: 'Synthetic statement label fixture', metadata: { fixture: identity } });
      customerId = customer.id;
      expect(customer.livemode).to.equal(false);

      for (const sample of [
        { name: 'credits500', amount: 499, mode: 'payment' as const, label: 'NOTESDEMO1' },
        { name: 'credits1500', amount: 1299, mode: 'payment' as const, label: 'NOTESDEMO1' },
        { name: 'other-product', amount: 499, mode: 'payment' as const, label: undefined },
        { name: 'subscription', amount: 799, mode: 'subscription' as const, label: undefined }
      ]) {
        const price = await stripe.prices.create({ product: product.id, currency: 'usd', unit_amount: sample.amount,
          ...(sample.mode === 'subscription' ? { recurring: { interval: 'month' as const } } : {}) });
        prices.push(price.id);
        const request = {
          billingAccountId: 0, providerCustomerId: customer.id, providerPriceId: price.id,
          mode: sample.mode, paymentStatementLabel: sample.label,
          successUrl: 'https://example.com/success', cancelUrl: 'https://example.com/cancel',
          metadata: { fixture: identity }, idempotencyKey: `${identity}-${sample.name}`
        };
        const created = await adapter.createCheckoutSession(request);
        sessions.push(created.providerSessionId);
        const replay = await adapter.createCheckoutSession(request);
        expect(replay.providerSessionId).to.equal(created.providerSessionId);
        const saved = await stripe.checkout.sessions.retrieve(created.providerSessionId, { expand: ['line_items'] });
        expect(saved.livemode).to.equal(false);
        expect(saved.status).to.equal('open');
        expect(saved.payment_status).to.equal('unpaid');
        expect(saved.mode).to.equal(sample.mode);
        expect(saved.amount_total).to.equal(sample.amount);
        expect(saved.line_items?.data[0]?.price?.id).to.equal(price.id);
        expect(saved.line_items?.data[0]?.quantity).to.equal(1);
      }
    } finally {
      // Every created session is unpaid; never confirm a payment or change a retained customer.
      const cleanup = await Promise.allSettled([
        ...sessions.map(session => stripe.checkout.sessions.expire(session)),
        ...prices.map(price => stripe.prices.update(price, { active: false })),
        ...(productId ? [stripe.products.update(productId, { active: false })] : []),
        ...(customerId ? [stripe.customers.del(customerId)] : [])
      ]);
      expect(cleanup.every(result => result.status === 'fulfilled'), 'All owned test objects must be cleaned up').to.equal(true);
    }
  });
});
