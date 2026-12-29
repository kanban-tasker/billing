import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import sinon from 'sinon';
import { checkedStripeTestUrl, completeManualStripeCheckout, manualStripeCheckoutEnabled } from './fixtures/stripe-sandbox-manual.js';

describe('Stripe sandbox manual-assisted checkout fixture', () => {
  const sessionId = 'cs_test_synthetic';
  const checkoutUrl = `https://checkout.stripe.com/c/pay/${sessionId}`;
  let sandbox: sinon.SinonSandbox;
  let previousEnvironment: NodeJS.ProcessEnv;
  let environmentReference: NodeJS.ProcessEnv;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    environmentReference = process.env;
    previousEnvironment = { ...process.env };
    sandbox.stub(process, 'platform').value('linux');
    process.env.BILLING_STRIPE_MANUAL_CHECKOUT = 'true';
    process.env.BILLING_RUN_PROCESS_ACCEPTANCE = 'true';
    process.env.BILLING_STRIPE_FIXTURE_RUN = 'a'.repeat(32);
    sandbox.stub(fs, 'openSync').returns(123);
    sandbox.stub(fs, 'writeFileSync');
    sandbox.stub(fs, 'fsyncSync');
    sandbox.stub(fs, 'closeSync');
  });

  afterEach(() => {
    sandbox.restore();
    // Preserve Node's native environment setter, including its timezone side effects.
    for (const field of Object.keys(process.env)) {
      if (!(field in previousEnvironment)) delete process.env[field];
    }
    Object.assign(process.env, previousEnvironment);
    assert.equal(process.env === environmentReference, true, 'Native environment object was replaced.');
  });

  it('is default off without creating private input', () => {
    delete process.env.BILLING_STRIPE_MANUAL_CHECKOUT;

    assert.equal(manualStripeCheckoutEnabled(), false);
    sinon.assert.notCalled(fs.openSync as sinon.SinonStub);
  });

  for (const field of ['BILLING_RUN_PROCESS_ACCEPTANCE', 'BILLING_STRIPE_FIXTURE_RUN']) {
    it(`rejects missing owned ${field}`, () => {
      delete process.env[field];

      assert.throws(manualStripeCheckoutEnabled);
      sinon.assert.notCalled(fs.openSync as sinon.SinonStub);
    });
  }

  it('rejects an opt-in outside Linux', () => {
    sandbox.stub(process, 'platform').value('win32');

    assert.throws(manualStripeCheckoutEnabled);
  });

  it('binds browser navigation to the original test session and rejects live checkout links', () => {
    assert.equal(checkedStripeTestUrl(checkoutUrl, sessionId), checkoutUrl);
    assert.throws(() => checkedStripeTestUrl(checkoutUrl, 'cs_test_other'));
    assert.throws(() => checkedStripeTestUrl('https://checkout.stripe.com/c/pay/cs_live_synthetic', 'cs_live_synthetic'));
    assert.throws(() => checkedStripeTestUrl('https://example.test/c/pay/' + sessionId, sessionId));
  });

  it('writes a private create-only same-session handoff and verifies paid TEST status', async () => {
    const retrieve = sandbox.stub().resolves({ payment_status: 'paid', livemode: false, customer: 'cus_synthetic' });

    assert.equal(await completeManualStripeCheckout({ checkoutUrl, sessionId, retrieve }), 'cus_synthetic');
    sinon.assert.calledOnceWithExactly(fs.openSync as sinon.SinonStub,
      '/tmp/integrity-stripe-manual-checkout.json', 'wx', 0o600);
    sinon.assert.calledOnceWithExactly(retrieve, sessionId);

    const bytes = (fs.writeFileSync as sinon.SinonStub).firstCall.args[1] as Buffer;
    const handoff = JSON.parse(bytes.toString()) as { run: string; sessionId: string; checkoutUrl: string };

    assert.equal(handoff.run, 'a'.repeat(32));
    assert.equal(handoff.sessionId, sessionId);
    assert.equal(handoff.checkoutUrl, checkoutUrl);
    assert.ok(bytes.length <= 4096);
  });

  for (const url of ['http://checkout.stripe.com/c/pay/cs_test_synthetic',
    'https://example.test/c/pay/cs_test_synthetic', 'https://checkout.stripe.com/c/pay/cs_test_other',
    'https://user@checkout.stripe.com/c/pay/cs_test_synthetic']) {
    it('rejects an unsafe or different-session handoff before provider retrieval', async () => {
      const retrieve = sandbox.stub();

      await assert.rejects(completeManualStripeCheckout({ checkoutUrl: url, sessionId, retrieve }));

      sinon.assert.notCalled(retrieve);
      sinon.assert.notCalled(fs.openSync as sinon.SinonStub);
    });
  }

  it('rejects a live session after a valid private handoff', async () => {
    const retrieve = sandbox.stub().resolves({ payment_status: 'paid', livemode: true, customer: 'cus_synthetic' });

    await assert.rejects(completeManualStripeCheckout({ checkoutUrl, sessionId, retrieve }), /live session/);
  });

  it('rejects an oversized private handoff before opening a file', async () => {
    const retrieve = sandbox.stub();

    await assert.rejects(completeManualStripeCheckout({
      checkoutUrl: checkoutUrl + '#' + 'x'.repeat(4096),
      sessionId,
      retrieve
    }), /private bound/);

    sinon.assert.notCalled(fs.openSync as sinon.SinonStub);
    sinon.assert.notCalled(retrieve);
  });

  it('closes the private descriptor and retains its original write failure', async () => {
    (fs.writeFileSync as sinon.SinonStub).throws(new Error('Synthetic write failure'));

    const retrieve = sandbox.stub();

    await assert.rejects(completeManualStripeCheckout({ checkoutUrl, sessionId, retrieve }), /write failure/);

    sinon.assert.calledOnceWithExactly(fs.closeSync as sinon.SinonStub, 123);
    sinon.assert.notCalled(retrieve);
  });

  it('retains the original forty one-second attempts without an extended clock', async () => {
    const clock = sandbox.useFakeTimers();
    const retrieve = sandbox.stub().resolves({ payment_status: 'unpaid', livemode: false, customer: null });
    const result = assert.rejects(completeManualStripeCheckout({ checkoutUrl, sessionId, retrieve }), /payment did not finish/);

    await clock.tickAsync(40_000);
    await result;

    assert.equal(retrieve.callCount, 40);
    assert.equal(Date.now(), 40_000);
  });

  it('does not accept a late paid response past the same clock', async () => {
    const clock = sandbox.useFakeTimers();

    const retrieve = sandbox.stub().callsFake(async () => {
      await new Promise(resolve => setTimeout(resolve, 40_001));

      return { payment_status: 'paid', livemode: false, customer: 'cus_synthetic' };
    });

    const result = assert.rejects(completeManualStripeCheckout({ checkoutUrl, sessionId, retrieve }), /payment did not finish/);

    await clock.tickAsync(40_001);
    await result;

    assert.equal(retrieve.callCount, 1);
  });

  it('preserves provider failure and does not retry it', async () => {
    const retrieve = sandbox.stub().rejects(new Error('Synthetic provider failure'));

    await assert.rejects(completeManualStripeCheckout({ checkoutUrl, sessionId, retrieve }), /Synthetic provider failure/);

    sinon.assert.calledOnce(retrieve);
  });

  it('refuses an existing handoff before retrieval', async () => {
    (fs.openSync as sinon.SinonStub).throws(new Error('Synthetic existing handoff'));

    const retrieve = sandbox.stub();

    await assert.rejects(completeManualStripeCheckout({ checkoutUrl, sessionId, retrieve }), /existing handoff/);

    sinon.assert.notCalled(retrieve);
  });
});
