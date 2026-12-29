import Stripe from 'stripe';
import { chromium } from 'playwright';
import { expect } from 'chai';
import type { Knex } from 'knex';
import { submitStripeSandboxCard } from './stripe-sandbox-card.js';
import { checkedStripeTestUrl, completeManualStripeCheckout, manualStripeCheckoutEnabled } from './stripe-sandbox-manual.js';

export async function stripeSandboxAcceptance(input: {
  key: string;
  base: string;
  adminToken: string;
  token: string;
  db: Knex;
}): Promise<void> {
  if (!input.key.startsWith('sk_test_')) throw new Error('Refusing live Stripe credentials.');

  const manualCheckout = manualStripeCheckoutEnabled();
  const stripe = new Stripe(input.key);
  const adminHeaders = { 'content-type': 'application/json', 'x-billing-admin': input.adminToken };
  const headers = { 'content-type': 'application/json', authorization: 'Bearer ' + input.token };
  async function post(path: string, body: unknown, admin = false) {
    const response = await fetch(input.base + path, {
      method: 'POST',
      headers: admin ? adminHeaders : headers,
      body: JSON.stringify(body)
    });
    const data = await response.json();
    if (!response.ok)
      throw new Error(
        `Sandbox ${path} rejected: HTTP ${response.status}, code ${data.error?.code ?? data.code ?? 'unknown'}`
      );
    return data;
  }
  const product = await stripe.products.create({
    name: 'Disposable Billing integrity acceptance',
    metadata: { purpose: 'billing-integrity-acceptance' }
  });
  const price = await stripe.prices.create({ product: product.id, currency: 'usd', unit_amount: 100 });
  let customer: string | undefined;
  let pendingCheckout: string | undefined;

  try {
    await post(
      '/admin/products/integrity/plans',
      {
        planCode: 'sandbox',
        displayName: 'Sandbox',
        billingInterval: 'one_time',
        public: true,
        enabled: true,
        purchaseEntitlementPolicy: 'revoke_on_full_refund'
      },
      true
    );
    const entitlements = await fetch(input.base + '/admin/products/integrity/plans/sandbox/entitlements', {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({ entitlements: { sandbox_feature: true } })
    });
    expect(entitlements.ok).to.equal(true);
    await post(
      '/admin/provider-mappings',
      {
        productCode: 'integrity',
        planCode: 'sandbox',
        provider: 'stripe',
        priceVariantCode: 'default',
        providerProductId: product.id,
        providerPriceId: price.id,
        currency: 'usd',
        unitAmount: 100,
        active: true
      },
      true
    );
    const checkoutInput = {
      accountId: 'stripe-sandbox',
      accountType: 'user',
      email: 'integrity-sandbox@example.com',
      planCode: 'sandbox',
      successUrl: 'http://localhost:5173/account?checkout=success&session_id={CHECKOUT_SESSION_ID}',
      cancelUrl: 'http://localhost:5173/account?checkout=cancel'
    };
    const canceled = await post('/internal/checkout-session', { ...checkoutInput, idempotencyKey: 'canceled' });
    checkedStripeTestUrl(canceled.checkoutUrl, canceled.providerSessionId);
    await stripe.checkout.sessions.expire(canceled.providerSessionId);
    const canceledSession = await stripe.checkout.sessions.retrieve(canceled.providerSessionId);
    expect(canceledSession.status).to.equal('expired');
    if (typeof canceledSession.customer === 'string') customer = canceledSession.customer;
    console.log('Stripe sandbox: checkout creation and expiration passed.');
    const checkout = await post('/internal/checkout-session', { ...checkoutInput, idempotencyKey: 'paid' });
    if (!checkout.providerSessionId?.startsWith('cs_test_'))
      throw new Error('Expected a disposable Stripe test session.');
    pendingCheckout = checkout.providerSessionId;

    if (manualCheckout) {
      customer = await completeManualStripeCheckout({
        checkoutUrl: checkout.checkoutUrl,
        sessionId: checkout.providerSessionId,
        retrieve: sessionId => stripe.checkout.sessions.retrieve(sessionId)
      });
    } else {
      const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });

      try {
        const page = await browser.newPage();

        const url = checkedStripeTestUrl(checkout.checkoutUrl, checkout.providerSessionId);
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
        await page.waitForTimeout(2000);
        checkedStripeTestUrl(page.url(), checkout.providerSessionId);
        await submitStripeSandboxCard(page);

        let paid = false;

        for (let attempt = 0; attempt < 40; attempt++) {
          const session = await stripe.checkout.sessions.retrieve(checkout.providerSessionId);
          if (session.livemode) throw new Error('Stripe checkout returned a live session.');

          if (session.payment_status === 'paid') {
            if (typeof session.customer !== 'string') throw new Error('Checkout customer identity missing.');
            paid = true;
            customer = session.customer;
            break;
          }

          await page.waitForTimeout(1000);
        }

        if (!paid)
          throw new Error('Stripe sandbox payment did not finish; browser acceptance needs attention.');
      } finally {
        await browser.close();
      }
    }

    pendingCheckout = undefined;
    const finalize = {
      provider: 'stripe',
      providerSessionId: checkout.providerSessionId,
      accountId: 'stripe-sandbox',
      accountType: 'user'
    };
    expect((await post('/internal/checkout-session/finalize', finalize)).fulfilled).to.equal(true);
    await post('/internal/checkout-session/finalize', finalize);
    expect(await input.db('billing_purchases')).to.have.length(1);
    expect(await input.db('billing_entitlement_grants')).to.have.length(1);
    const session = await stripe.checkout.sessions.retrieve(checkout.providerSessionId);
    if (session.livemode || typeof session.payment_intent !== 'string')
      throw new Error('Sandbox payment guard failed.');
    const purchase = await input.db('billing_purchases').first();
    expect(purchase.provider_payment_intent_id).to.equal(session.payment_intent);
    expect(purchase.provider_charge_id).to.be.a('string').and.not.equal('');
    const refund = await post(`/admin/purchases/${purchase.id}/refund`, { reason: 'requested_by_customer' }, true);
    expect(refund.status).to.equal('succeeded');
    let event: Stripe.Event | undefined;
    for (let attempt = 0; attempt < 20 && !event; attempt++) {
      const events = await stripe.events.list({ type: 'charge.refunded', limit: 25 });
      event = events.data.find(
        (candidate) => (candidate.data.object as Stripe.Charge).payment_intent === session.payment_intent
      );
      if (!event) await new Promise((resolve) => setTimeout(resolve, 500));
    }
    if (!event || event.livemode) throw new Error('Real sandbox refund event unavailable.');
    const payload = JSON.stringify(event);
    const signature = stripe.webhooks.generateTestHeaderString({ payload, secret: 'whsec_integrity_local_only' });
    for (let repeat = 0; repeat < 2; repeat++) {
      const response = await fetch(input.base + '/stripe/webhook', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'stripe-signature': signature },
        body: payload
      });
      expect(response.status).to.equal(200);
    }
    expect((await post('/internal/checkout-session/finalize', finalize)).fulfilled).to.equal(false);
    expect((await input.db('billing_purchases').first()).status).to.equal('refunded');
    expect((await input.db('billing_entitlement_grants').first()).status).to.equal('revoked');
    const portal = await post('/internal/portal-session', {
      accountId: 'stripe-sandbox',
      accountType: 'user',
      returnUrl: 'http://localhost:5173/account?billing_portal=return'
    });
    expect(portal.url ?? portal.portalUrl).to.be.a('string');
    const portalBrowser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
    try {
      const page = await portalBrowser.newPage();
      await page.goto(portal.url ?? portal.portalUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
      const destination = 'http://localhost:5173/account?billing_portal=return';
      const returned = page.waitForRequest((request) => request.url() === destination, { timeout: 30000 });
      await page.locator(`a[href="${destination}"]`).first().click();
      await returned;
    } finally {
      await portalBrowser.close();
    }
    console.log(
      JSON.stringify({
        sandbox: true,
        checkout: checkout.providerSessionId,
        refund: refund.providerRefundId,
        event: event.id,
        purchaseCount: 1,
        revokedGrants: 1,
        replaySafe: true,
        portalCreated: true,
        portalReturnNavigation: true
      })
    );
  } finally {
    try {
      if (pendingCheckout) {
        const session = await stripe.checkout.sessions.retrieve(pendingCheckout);
        if (!session.livemode && session.status === 'open' && session.payment_status === 'unpaid')
          await stripe.checkout.sessions.expire(pendingCheckout);
      }
    } finally {
      await stripe.prices.update(price.id, { active: false });
      await stripe.products.update(product.id, { active: false });
      if (customer) await stripe.customers.del(customer);
    }
  }
}
