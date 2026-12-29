import fs from 'node:fs';

const handoffPath = '/tmp/integrity-stripe-manual-checkout.json';

export function manualStripeCheckoutEnabled(): boolean {
  if (process.env.BILLING_STRIPE_MANUAL_CHECKOUT !== 'true')
    return false;

  if (process.platform !== 'linux' || process.env.BILLING_RUN_PROCESS_ACCEPTANCE !== 'true' ||
    !/^[a-f0-9]{32}$/.test(process.env.BILLING_STRIPE_FIXTURE_RUN ?? '')) {
    throw new Error('Manual Stripe TEST checkout requires the owned acceptance fixture.');
  }

  return true;
}

export function checkedStripeTestUrl(checkoutUrl: string, sessionId: string): string {
  const url = new URL(checkoutUrl);

  if (url.protocol !== 'https:' || url.hostname !== 'checkout.stripe.com' || url.port !== '' ||
    url.username !== '' || url.password !== '' || !/^cs_test_[A-Za-z0-9]+$/.test(sessionId) ||
    !url.pathname.split('/').includes(sessionId)) {
    throw new Error('Stripe TEST checkout identity rejected.');
  }

  return url.href;
}

function writeManualHandoff(checkoutUrl: string, sessionId: string): void {
  const bytes = Buffer.from(JSON.stringify({
    version: 1,
    run: process.env.BILLING_STRIPE_FIXTURE_RUN,
    sessionId,
    checkoutUrl: checkedStripeTestUrl(checkoutUrl, sessionId),
    assisted: true
  }));

  if (bytes.length > 4096)
    throw new Error('Manual checkout handoff exceeds its private bound.');

  const descriptor = fs.openSync(handoffPath, 'wx', 0o600);

  try {
    fs.writeFileSync(descriptor, bytes);
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
}

export async function completeManualStripeCheckout(input: {
  checkoutUrl: string;
  sessionId: string;
  retrieve: (sessionId: string) => Promise<{
    payment_status: string;
    livemode: boolean;
    customer: unknown;
  }>;
}): Promise<string> {
  if (!manualStripeCheckoutEnabled())
    throw new Error('Manual Stripe checkout is not enabled.');

  const deadline = Date.now() + 40_000;

  writeManualHandoff(input.checkoutUrl, input.sessionId);

  for (let attempt = 0; attempt < 40 && Date.now() < deadline; attempt++) {
    const session = await input.retrieve(input.sessionId);

    if (Date.now() >= deadline)
      break;

    if (session.livemode)
      throw new Error('Manual Stripe checkout returned a live session.');

    if (session.payment_status === 'paid') {
      if (typeof session.customer !== 'string')
        throw new Error('Manual checkout customer identity missing.');

      return session.customer;
    }

    await new Promise(resolve => setTimeout(resolve, Math.min(1000, Math.max(0, deadline - Date.now()))));
  }

  throw new Error('Stripe sandbox payment did not finish; browser acceptance needs attention.');
}
