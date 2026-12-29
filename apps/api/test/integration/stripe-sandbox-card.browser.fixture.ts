import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import sinon from 'sinon';
import { chromium, type Browser, type Page } from 'playwright';
import { selectStripeSandboxCard, submitStripeSandboxCard } from './fixtures/stripe-sandbox-card.js';

describe('Stripe sandbox card selection fixture', function() {
  this.timeout(15_000);

  let browser: Browser;
  let page: Page;

  before(async () => {
    browser = await chromium.launch({ headless: true });
  });

  beforeEach(async () => {
    page = await browser.newPage();
    await page.route('**/*', route => route.abort());
  });

  afterEach(async () => {
    await page.close();
  });

  after(async () => {
    await browser.close();
  });

  describe('hosted checkout frames', () => {
    async function nestedCheckout(outer = '', extra = '') {
      // setContent keeps both frame levels local. The suite aborts all external network requests.
      await page.setContent(outer + '<iframe title="checkout"></iframe>');
      const checkout = page.frames()[1]!;

      await checkout.setContent('<iframe title="payment" style="width:700px;height:500px"></iframe>');

      const payment = checkout.childFrames()[0]!;

      await payment.setContent('<button onclick="document.querySelector(\'form\').hidden=false">Card</button>' +
        '<form hidden onsubmit="event.preventDefault();this.dataset.paid=\'true\'">' +
        '<input name="number" autocomplete="cc-number"><input name="expiry" autocomplete="cc-exp">' +
        '<input name="cvc" autocomplete="cc-csc"><input name="name" autocomplete="cc-name">' +
        '<input name="postalCode" autocomplete="billing postal-code">' +
        '<label><input type="checkbox" checked>Save my information for faster checkout</label>' +
        '<button type="submit">Pay</button></form>' + extra);

      return payment;
    }

    it('fills the nested Stripe card form, opts out of saving and clicks only its Pay button', async () => {
      const payment = await nestedCheckout('<input type="checkbox" checked><input type="email">' +
        '<button type="submit" onclick="this.dataset.clicked=\'true\'">Other</button>');

      await submitStripeSandboxCard(page);

      assert.equal(await page.getByRole('checkbox').isChecked(), true);
      assert.equal(await page.locator('input[type="email"]').inputValue(), 'integrity-sandbox@example.com');
      assert.equal(await page.locator('button').getAttribute('data-clicked'), null);
      assert.equal(await payment.locator('[name="number"]').inputValue(), '4242424242424242');
      assert.equal(await payment.locator('[name="expiry"]').inputValue(), '1234');
      assert.equal(await payment.locator('[name="cvc"]').inputValue(), '123');
      assert.equal(await payment.locator('[name="name"]').inputValue(), 'Disposable Sandbox Test');
      assert.equal(await payment.locator('[name="postalCode"]').inputValue(), '42424');
      assert.equal(await payment.getByRole('checkbox').isChecked(), false);
      assert.equal(await payment.locator('form').getAttribute('data-paid'), 'true');
    });

    it('rejects duplicate Card choices across frames without clicking either', async () => {
      const payment = await nestedCheckout('<button onclick="this.dataset.clicked=\'true\'">Card</button>');

      await assert.rejects(selectStripeSandboxCard(page, 1000), /Card choice is ambiguous/);
      assert.equal(await page.locator('button').getAttribute('data-clicked'), null);
      assert.equal(await payment.locator('form').isVisible(), false);
    });

    it('does not select Card when the nested frame contains a challenge', async () => {
      const payment = await nestedCheckout('', '<div class="h-captcha"></div>');

      await assert.rejects(selectStripeSandboxCard(page, 500), /Verification detected/);
      assert.equal(await payment.locator('form').isVisible(), false);
    });

    it('stops before Pay if a verification gate appears while filling the nested form', async () => {
      const payment = await nestedCheckout();

      await payment.locator('[name="postalCode"]').evaluate(field => {
        field.addEventListener('input', () => { document.body.classList.add('g-recaptcha'); });
      });
      await assert.rejects(submitStripeSandboxCard(page), /requires manual verification/);
      assert.equal(await payment.locator('form').getAttribute('data-paid'), null);
    });

    it('never chooses between Pay actions in separate frames', async () => {
      const payment = await nestedCheckout('<button onclick="this.dataset.clicked=\'true\'">Pay</button>');

      await assert.rejects(submitStripeSandboxCard(page), /Pay action is ambiguous/);
      assert.equal(await payment.locator('form').getAttribute('data-paid'), null);
      assert.equal(await page.locator('button').getAttribute('data-clicked'), null);
    });
  });

  describe('bounded semantic Card radio association', () => {
    for (const association of ['native-label', 'role-ancestor'] as const) {
      it(`selects a proved bounded Card radio by ${association}`, async () => {
        const choice = association === 'native-label'
          ? '<label><input type="radio" onchange="document.getElementById(\'number\').hidden=false"><div>Card</div><span>Payment option</span></label>'
          : '<div role="radio" tabindex="0" onclick="document.getElementById(\'number\').hidden=false"><div>Card</div><span>Payment option</span></div>';

        await page.setContent(`${choice}<input id="number" name="cardNumber" hidden>`);
        await selectStripeSandboxCard(page, 500);

        assert.equal(await page.locator('#number').isVisible(), true);
      });
    }

    it('proves the card form immediately after a successful associated radio action', async () => {
      await page.setContent('<div role="radio" onclick="document.getElementById(\'number\').hidden=false">' +
        '<div>Card</div><span>Payment option</span></div><input id="number" name="cardNumber" hidden>');

      const sandbox = sinon.createSandbox();
      const wait = page.waitForTimeout.bind(page);

      try {
        sandbox.stub(page, 'waitForTimeout').callsFake(async milliseconds => {
          assert.equal(await page.locator('#number').isVisible(), false,
            'A visible card form must be proved before another polling wait.');

          await wait(milliseconds);
        });
        await selectStripeSandboxCard(page, 500);

        assert.equal(await page.locator('#number').isVisible(), true);
      } finally {
        sandbox.restore();
      }
    });

    for (const rejected of ['checkbox', 'outside-bound', 'pay', 'ambiguous', 'challenge', 'unrelated-label'] as const) {
      it(`does not act on an unproved Card radio association: ${rejected}`, async () => {
        const radio = '<input id="choice" type="radio" onclick="window.__acted=true">';

        const cases = {
          checkbox: '<label><input type="checkbox" onclick="window.__acted=true"><div>Card</div></label>',
          'outside-bound': `<label for="choice"><div><div><div><div><div>Card</div></div></div></div></div><span>Payment option</span></label>${radio}`,
          pay: '<div role="radio" aria-label="Pay" onclick="window.__acted=true"><div>Card</div></div>',
          ambiguous: '<div role="radio" onclick="window.__acted=true"><div role="radio"><div>Card</div><span>Payment option</span></div><span>Extra</span></div>',
          challenge: `<div class="h-captcha"></div><label>${radio}<div>Card</div><span>Payment option</span></label>`,
          'unrelated-label': `<label for="choice">Other</label>${radio}<div>Card</div>`
        };

        await page.setContent(`${cases[rejected]}<input name="cardNumber" hidden>`);
        await assert.rejects(selectStripeSandboxCard(page, 150));

        assert.equal(await page.evaluate(() => (window as Window & { __acted?: boolean }).__acted), undefined);
      });
    }

    for (const kind of ['native', 'role'] as const) {
      for (const authority of ['aria-label="Pay"', 'aria-labelledby="other"', 'aria-labelledby="missing"']) {
        it(`rejects ${kind} Card radio with conflicting or unresolved ${authority}`, async () => {
          const choice = kind === 'native'
            ? `<label><input type="radio" ${authority} onclick="window.__acted=true"><div>Card</div><span>Payment option</span></label>`
            : `<div role="radio" ${authority} onclick="window.__acted=true"><div>Card</div><span>Payment option</span></div>`;

          await page.setContent(`<span id="other">Pay</span>${choice}<input name="cardNumber" hidden>`);
          await assert.rejects(selectStripeSandboxCard(page, 150));

          assert.equal(await page.evaluate(() => (window as Window & { __acted?: boolean }).__acted), undefined);
        });
      }
    }
  });

  for (const outcome of ['disabled', 'captured', 'oversized', 'error'] as const) {
    it(`keeps optional private screenshot ${outcome} independent of the action failure`, async () => {
      await page.setContent('<div style="position:relative;width:100px;height:40px">' +
        '<div>Card</div><button aria-label="Other" style="position:absolute;inset:0"></button></div>');

      const sandbox = sinon.createSandbox();
      const previousEnvironment = { ...process.env };

      try {
        sandbox.stub(process, 'platform').value('linux');
        process.env.BILLING_RUN_PROCESS_ACCEPTANCE = 'true';
        process.env.BILLING_STRIPE_FIXTURE_RUN = 'a'.repeat(32);
        process.env.BILLING_STRIPE_CARD_DIAGNOSTIC = String(outcome !== 'disabled');

        const screenshot = sandbox.stub(page, 'screenshot');

        if (outcome === 'error')
          screenshot.rejects(new Error('private diagnostic failure'));
        else screenshot.resolves(Buffer.alloc(outcome === 'oversized' ? 65_537 : 100));

        const open = sandbox.stub(fs, 'openSync').returns(123);
        const write = sandbox.stub(fs, 'writeFileSync');
        const close = sandbox.stub(fs, 'closeSync');

        await assert.rejects(selectStripeSandboxCard(page, 300), error => {
          assert.equal((error as Error & { fixtureCardScreenshot: string }).fixtureCardScreenshot,
            outcome === 'disabled' ? 'not-enabled' : outcome === 'captured' ? 'captured' : 'omitted');
          assert.match((error as Error).message, /locator.click: Timeout/);

          return true;
        });

        assert.equal(screenshot.callCount, outcome === 'disabled' ? 0 : 1);
        assert.equal(open.callCount, outcome === 'captured' ? 1 : 0);

        if (outcome === 'captured') {
          assert.deepEqual(open.firstCall.args, ['/tmp/integrity-stripe-card-selection.jpg', 'wx', 0o600]);
          assert.equal(write.firstCall.args[0], 123);
          assert.equal(close.calledOnceWithExactly(123), true);
        }

        if (screenshot.called) {
          const options = screenshot.firstCall.args[0]!;

          assert.equal(options.type, 'jpeg');
          assert.equal(options.fullPage, false);
          assert.equal(options.timeout! > 0 && options.timeout! <= 300, true);
          assert.equal(options.mask!.length, 1);
        }
      } finally {
        sandbox.restore();
        process.env = previousEnvironment;
      }
    });
  }

  for (const layout of ['spatial', 'shadow-root', 'slotted'] as const) {
    it(`observes bounded Card geometry ${layout} without choosing a payment method`, async () => {
      const label = '<div><div><div><div><span style="display:block;width:100px;height:30px">Card</span>' +
        '</div></div></div></div>';

      if (layout === 'spatial') {
        await page.setContent(`<div style="position:relative;width:180px;height:40px">${label}
          <button aria-label="Other" style="position:absolute;inset:0">Pay</button></div>`);
      } else if (layout === 'shadow-root') {
        await page.setContent('<button aria-label="Other" style="width:180px;height:40px">' +
          '<div id="host" style="width:100px;height:30px"></div></button>');
        await page.locator('#host').evaluate((element, content) => {
          element.attachShadow({ mode: 'open' }).innerHTML = content;
        }, label);
      } else {
        await page.setContent('<x-choice id="host" style="display:block;width:180px;height:40px;position:relative">' +
          '<span slot="label" style="display:block;width:100px;height:30px">Card</span></x-choice>');
        await page.locator('#host').evaluate(element => {
          element.attachShadow({ mode: 'open' }).innerHTML = '<slot name="label"></slot>' +
            '<button aria-label="Other" style="position:absolute;inset:0"></button>';
        });
      }

      const sandbox = sinon.createSandbox();
      const previousEnvironment = { ...process.env };

      try {
        sandbox.stub(process, 'platform').value('linux');
        process.env.BILLING_RUN_PROCESS_ACCEPTANCE = 'true';
        process.env.BILLING_STRIPE_FIXTURE_RUN = 'a'.repeat(32);
        process.env.BILLING_STRIPE_CARD_DIAGNOSTIC = 'true';
        sandbox.stub(page, 'screenshot').rejects(new Error('optional screenshot omitted'));

        const originalText = page.getByText.bind(page);

        sandbox.stub(page, 'getByText').callsFake((text, options) => {
          const locator = originalText(text, options);

          sandbox.stub(locator, 'click').rejects(Object.assign(
            new Error('locator.click: Timeout synthetic'),
            { name: 'TimeoutError' }
          ));

          return locator;
        });

        await assert.rejects(selectStripeSandboxCard(page, 500), error => {
          const geometry = (error as Error & {
            fixtureCardGeometry: {
              version: number;
              rootIsShadowRoot: boolean;
              rootHostIsHit: boolean;
              assignedSlot: boolean;
              hitTextIsPay: boolean;
              hitPaint: {
                before: { generated: boolean };
                after: { generated: boolean };
              } | null;
              labelRect: { width: number };
              viewport: { width: number };
              sharedAncestorDistance: number | null;
              sharedAncestorBound: number;
            };
          }).fixtureCardGeometry;

          assert.equal(geometry.version, 1);
          assert.equal(geometry.rootIsShadowRoot, layout === 'shadow-root');
          assert.equal(geometry.rootHostIsHit, layout === 'shadow-root');
          assert.equal(geometry.assignedSlot, layout === 'slotted');
          assert.equal(geometry.hitTextIsPay, layout === 'spatial');

          if (layout === 'spatial') {
            assert.equal(geometry.hitPaint?.before.generated, false);
            assert.equal(geometry.hitPaint?.after.generated, false);
          }

          assert.ok(geometry.labelRect.width > 0 && geometry.viewport.width <= 32_768);
          assert.equal(geometry.sharedAncestorBound, 8);
          assert.ok(geometry.sharedAncestorDistance === null || geometry.sharedAncestorDistance <= 8);

          assert.equal(JSON.stringify(geometry).includes('Other'), false);
          assert.equal((error as Error).name, 'TimeoutError');

          return true;
        });
      } finally {
        sandbox.restore();
        process.env = previousEnvironment;
      }
    });
  }

  it('accepts an already-visible card form without requiring a payment radio', async () => {
    await page.setContent('<input autocomplete="cc-number" aria-label="Card number">');
    await selectStripeSandboxCard(page, 500);

    assert.equal(await page.getByRole('radio').count(), 0);
  });

  it('does not mistake a zero-box pseudo-element interceptor for the Card control', async () => {
    await page.setContent('<style>#interceptor{position:fixed;left:1077px;top:231px;width:0;height:0;padding:0;border:0}' +
      '#interceptor::before{content:"";position:fixed;left:793px;top:216px;width:30px;height:18px}</style>' +
      '<div><div><div><div><div><div id="card-label" style="position:fixed;left:793px;top:216px;width:30px;height:18px">' +
      'Card</div></div></div></div></div><div><button id="interceptor" onclick="window.__acted=true"></button></div></div>');

    const sandbox = sinon.createSandbox();
    const previousEnvironment = { ...process.env };

    try {
      sandbox.stub(process, 'platform').value('linux');
      process.env.BILLING_RUN_PROCESS_ACCEPTANCE = 'true';
      process.env.BILLING_STRIPE_FIXTURE_RUN = 'a'.repeat(32);
      process.env.BILLING_STRIPE_CARD_DIAGNOSTIC = 'true';
      sandbox.stub(page, 'screenshot').rejects(new Error('optional screenshot omitted'));
      await assert.rejects(selectStripeSandboxCard(page, 500), error => {
        const diagnostic = error as Error & {
          fixtureCardGeometry: {
            hitButtonRect: { width: number; height: number };
            hitPaint: {
              rect: { width: number; height: number };
              before: {
                generated: boolean;
                pointerEventsNone: boolean;
                fixed: boolean;
                absolute: boolean;
                transformed: boolean;
                left: number | null;
                top: number | null;
                width: number | null;
                height: number | null;
              };
              after: { generated: boolean };
              labelDescendant: boolean;
              labelReferenced: boolean;
              nativeRadio: boolean;
              roleRadio: boolean;
            };
            sharedAncestorDistance: number;
            rootIsShadowRoot: boolean;
            assignedSlot: boolean;
          };
          fixtureCardBranch: { reason: string };
        };

        assert.equal(diagnostic.fixtureCardGeometry.hitButtonRect.width, 0);
        assert.equal(diagnostic.fixtureCardGeometry.hitButtonRect.height, 0);
        assert.deepEqual(diagnostic.fixtureCardGeometry.hitPaint.before, {
          generated: true,
          pointerEventsNone: false,
          fixed: true,
          absolute: false,
          transformed: false,
          left: 793,
          top: 216,
          width: 30,
          height: 18
        });
        assert.equal(diagnostic.fixtureCardGeometry.hitPaint.after.generated, false);
        assert.equal(diagnostic.fixtureCardGeometry.hitPaint.rect.width, 0);
        assert.equal(diagnostic.fixtureCardGeometry.hitPaint.labelDescendant, false);
        assert.equal(diagnostic.fixtureCardGeometry.hitPaint.labelReferenced, false);
        assert.equal(diagnostic.fixtureCardGeometry.hitPaint.nativeRadio, false);
        assert.equal(diagnostic.fixtureCardGeometry.hitPaint.roleRadio, false);
        assert.equal(JSON.stringify(diagnostic.fixtureCardGeometry).includes('interceptor'), false);
        assert.equal(diagnostic.fixtureCardGeometry.sharedAncestorDistance, 7);
        assert.equal(diagnostic.fixtureCardGeometry.rootIsShadowRoot, false);
        assert.equal(diagnostic.fixtureCardGeometry.assignedSlot, false);
        assert.equal(diagnostic.fixtureCardBranch.reason, 'bounded-ancestor-exhausted');

        return true;
      });

      assert.equal(await page.evaluate(() => (window as Window & { __acted?: boolean }).__acted), undefined);
    } finally {
      sandbox.restore();
      process.env = previousEnvironment;
    }
  });

  for (const diagnostic of ['enabled', 'disabled', 'error', 'timeout'] as const) {
    it(`records sanitized Card semantics ${diagnostic} without changing selection`, async () => {
      await page.setContent(`<div style="position:relative;width:180px;height:40px">
        <div><div><div><div><div id="card-label" style="width:100px;height:30px">Card</div></div></div></div></div>
        <button role="radio" aria-label="Card Visa Mastercard private@example.test"
          style="position:absolute;inset:0" onclick="this.dataset.clicked='true'"></button></div>`);

      const sandbox = sinon.createSandbox();
      const previousEnvironment = { ...process.env };

      try {
        sandbox.stub(process, 'platform').value('linux');
        process.env.BILLING_RUN_PROCESS_ACCEPTANCE = 'true';
        process.env.BILLING_STRIPE_FIXTURE_RUN = 'a'.repeat(32);
        process.env.BILLING_STRIPE_CARD_DIAGNOSTIC = String(diagnostic !== 'disabled');
        sandbox.stub(page, 'screenshot').rejects(new Error('optional screenshot omitted'));

        if (diagnostic === 'error' || diagnostic === 'timeout') {
          const originalRole = page.getByRole.bind(page);

          sandbox.stub(page, 'getByRole').callsFake((role, options) => {
            const locator = originalRole(role, options);

            if (options?.name instanceof RegExp && options.name.source === '^Card\\b') {
              const count = sandbox.stub(locator, 'count');

              if (diagnostic === 'timeout')
                count.returns(new Promise<number>(() => {}));
              else count.rejects(new Error('optional semantic failure'));
            }

            return locator;
          });
        }

        const started = Date.now();

        await assert.rejects(selectStripeSandboxCard(page, diagnostic === 'timeout' ? 900 : 300), error => {
          const metadata = error as Error & { fixtureCardSemantics: unknown };

          if (diagnostic !== 'enabled')
            assert.equal(metadata.fixtureCardSemantics, null);
          else assert.deepEqual(metadata.fixtureCardSemantics, {
            version: 1,
            radio: { exact: 0, cardPrefix: 1 },
            button: { exact: 0, cardPrefix: 0 },
            frameCount: 1,
            hitButton: true,
            labelDescendant: false,
            labelReferenced: false,
            hitRoleRadio: true,
            hitAriaHidden: false,
            hitEmptyAriaLabel: false,
            mainDocument: true
          });

          assert.equal(JSON.stringify(metadata.fixtureCardSemantics).includes('private@example.test'), false);
          assert.equal(metadata.name, 'TimeoutError');

          const frames = (error as Error & { fixtureCardFrames: { budgetExhausted: boolean } | null }).fixtureCardFrames;

          if (diagnostic === 'disabled') {
            assert.equal(frames, null);
            assert.equal((error as Error & { fixtureCardGeometry: unknown }).fixtureCardGeometry, null);
          }

          if (diagnostic === 'timeout')
            assert.equal(frames?.budgetExhausted, true);

          return true;
        });

        assert.ok(Date.now() - started < (diagnostic === 'timeout' ? 1_500 : 1_000));
        assert.equal(await page.locator('button').getAttribute('data-clicked'), null);
      } finally {
        sandbox.restore();
        process.env = previousEnvironment;
      }
    });
  }

  for (const frameCase of ['child-radio', 'ambiguous-child', 'truncated'] as const) {
    it(`observes Card frame semantics ${frameCase} without choosing a payment method`, async () => {
      const choices = frameCase === 'ambiguous-child' ? 2 : 1;

      const child = Array.from({ length: choices }, () =>
        '<label><input type="radio" onclick="this.dataset.clicked=\'true\'"><span>Card</span> Visa</label>').join('');

      const frameCount = frameCase === 'truncated' ? 17 : 1;

      await page.setContent(`<div style="position:relative;width:180px;height:40px">
        <div><div><div><div><div style="width:100px;height:30px">Card</div></div></div></div></div>
        <button aria-label="" style="position:absolute;inset:0" onclick="this.dataset.clicked='true'"></button></div>
        ${Array.from({ length: frameCount }, () => `<iframe title="private fixture"
          srcdoc="${child.replaceAll('"', '&quot;')}"></iframe>`).join('')}`);
      await page.frameLocator('iframe').first().getByRole('radio').first().waitFor({ state: 'visible' });

      const sandbox = sinon.createSandbox();
      const previousEnvironment = { ...process.env };

      try {
        sandbox.stub(process, 'platform').value('linux');
        process.env.BILLING_RUN_PROCESS_ACCEPTANCE = 'true';
        process.env.BILLING_STRIPE_FIXTURE_RUN = 'a'.repeat(32);
        process.env.BILLING_STRIPE_CARD_DIAGNOSTIC = 'true';
        sandbox.stub(page, 'screenshot').rejects(new Error('optional screenshot omitted'));
        await assert.rejects(selectStripeSandboxCard(page, 1_000), error => {
          const frames = (error as Error & {
            fixtureCardFrames: {
              truncated: boolean; observations: Array<{
                index: number; mainDocument: boolean;
                counts: { radio: { exact: number; cardPrefix: number } }; exactLabels: number; labelVisible: boolean
              }>;
            }
          }).fixtureCardFrames;

          assert.equal(frames.truncated, frameCase === 'truncated');
          assert.ok(frames.observations.length <= 16);

          const observedChild = frames.observations.find(frame => !frame.mainDocument)!;

          assert.equal(observedChild.index, 1);
          assert.deepEqual(observedChild.counts.radio, { exact: 0, cardPrefix: choices });
          assert.equal(observedChild.exactLabels, choices);
          assert.equal(observedChild.labelVisible, true);
          assert.equal(JSON.stringify(frames).includes('private fixture'), false);
          assert.equal((error as Error).name, 'TimeoutError');

          return true;
        });

        assert.equal(await page.locator('button').getAttribute('data-clicked'), null);

        for (const frame of page.frames().slice(1)) {
          assert.equal(await frame.getByRole('radio').first().getAttribute('data-clicked'), null);
        }
      } finally {
        sandbox.restore();
        process.env = previousEnvironment;
      }
    });
  }

  it('selects only an explicit Card choice and then requires the visible card form', async () => {
    await page.setContent(`
      <label><input type="radio" name="method" value="other">Other payment</label>
      <label><input type="radio" name="method" value="card"
        onchange="document.querySelector('#card-number').hidden = false">Card</label>
      <input id="card-number" name="cardNumber" hidden>
    `);
    await selectStripeSandboxCard(page, 1_000);

    assert.equal(await page.getByRole('radio', { name: 'Card', exact: true }).isChecked(), true);
    assert.equal(await page.getByRole('radio', { name: 'Other payment', exact: true }).isChecked(), false);
  });

  it('selects the explicit Card button overlay instead of its intercepted plain label', async () => {
    await page.setContent(`
      <div><div><div><div style="position:relative;width:180px;height:40px">
        <div style="width:100px;height:30px">Card</div>
        <button aria-label="Card" style="position:absolute;inset:0"
          onclick="this.dataset.clicks = String(Number(this.dataset.clicks || 0) + 1);
            setTimeout(() => document.querySelector('#card-number').hidden = false, 350)"></button>
      </div></div></div></div>
      <input id="card-number" name="cardNumber" hidden>
    `);

    const structure = await page.getByText('Card', { exact: true }).evaluate(element => {
      const bounds = element.getBoundingClientRect();

      return {
        matched: element.tagName.toLowerCase(),
        hit: element.ownerDocument.elementFromPoint(
          bounds.left + bounds.width / 2, bounds.top + bounds.height / 2
        )?.tagName.toLowerCase(),
        interactiveAncestor: element.closest('button, [role="button"]') !== null
      };
    });

    assert.deepEqual(structure, { matched: 'div', hit: 'button', interactiveAncestor: false });

    await selectStripeSandboxCard(page, 1_000);

    assert.equal(await page.locator('#card-number').isVisible(), true);
    assert.equal(await page.getByRole('button', { name: 'Card', exact: true }).getAttribute('data-clicks'), '1');
  });

  it('rejects ambiguous explicit Card buttons', async () => {
    await page.setContent('<button>Card</button><button>Card</button>');
    await assert.rejects(selectStripeSandboxCard(page, 500), /Card choice is ambiguous/);
  });

  for (const association of ['descendant', 'aria-labelledby', 'bounded-container']) {
    it(`selects the unique visible Card-associated native button by ${association}`, async () => {
      const card = '<div id="card-label" style="width:100px;height:30px">Card</div>';
      const action = 'onclick="this.dataset.clicks=String(Number(this.dataset.clicks||0)+1); document.querySelector(\'#number\').hidden=false"';

      const content = association === 'descendant'
        ? `<button aria-label="Choose card payment" ${action}>${card}</button>`
        : `<div style="position:relative;width:180px;height:40px">${card}
          <button ${association === 'aria-labelledby' ? 'aria-labelledby="card-label detail"' : ''}
            style="position:absolute;inset:0" ${action}></button><span id="detail" hidden>payment method</span></div>`;

      await page.setContent(`${content}<input id="number" name="cardNumber" hidden>`);
      await selectStripeSandboxCard(page, 1_000);

      assert.equal(await page.locator('#number').isVisible(), true);
      assert.equal(await page.locator('button').getAttribute('data-clicks'), '1');
    });
  }

  it('does not click an unrelated native overlay inside the Card container', async () => {
    await page.setContent(`<div style="position:relative"><div style="width:100px;height:30px">Card</div>
      <button aria-label="Other payment" style="position:absolute;inset:0" onclick="this.dataset.clicked='true'"></button></div>`);
    await assert.rejects(selectStripeSandboxCard(page, 250), error => {
      assert.ok(error instanceof Error);

      const metadata = error as Error & {
        fixtureCardBranch?: { reason: string; association: string | null };
      };

      assert.deepEqual(metadata.fixtureCardBranch, { reason: 'unrelated-button', association: null });

      return true;
    });

    assert.equal(await page.locator('button').getAttribute('data-clicked'), null);
  });

  it('does not choose between multiple native buttons in the Card container', async () => {
    await page.setContent(`<div style="position:relative"><div style="width:100px;height:30px">Card</div>
      <button style="position:absolute;inset:0" onclick="this.dataset.clicked='true'"></button><button></button></div>`);
    await assert.rejects(selectStripeSandboxCard(page, 250));

    assert.equal(await page.locator('button').first().getAttribute('data-clicked'), null);
  });

  for (const overlay of ['body', 'dialog']) {
    it(`does not associate an unrelated ${overlay} overlay with the Card label`, async () => {
      await page.setContent(`<div style="width:100px;height:30px">Card</div>
        ${overlay === 'dialog' ? '<div role="dialog">' : ''}
        <button style="position:fixed;inset:0" onclick="this.dataset.clicked='true'"></button>
        ${overlay === 'dialog' ? '</div>' : ''}`);
      await assert.rejects(selectStripeSandboxCard(page, 250), error => {
        assert.ok(error instanceof Error);

        const metadata = error as Error & {
          fixtureCardBranch?: { reason: string; association: string | null };
        };

        assert.deepEqual(metadata.fixtureCardBranch, {
          reason: overlay === 'dialog' ? 'dialog-excludes-label' : 'document-boundary',
          association: null
        });

        return true;
      });

      assert.equal(await page.locator('button').getAttribute('data-clicked'), null);
    });
  }

  it('does not click a Card-associated native button alongside a known challenge', async () => {
    await page.setContent(`<div class="h-captcha"></div><div style="position:relative"><div>Card</div>
      <button style="position:absolute;inset:0" onclick="this.dataset.clicked='true'"></button></div>`);
    await assert.rejects(selectStripeSandboxCard(page, 250), /card form unavailable/);

    assert.equal(await page.locator('button').getAttribute('data-clicked'), null);
  });

  it('identifies exhaustion of the unchanged four-ancestor association bound', async () => {
    await page.setContent(`<div style="position:relative;width:180px;height:40px">
      <div><div><div><div><div style="width:100px;height:30px">Card</div></div></div></div></div>
      <button style="position:absolute;inset:0" onclick="this.dataset.clicked='true'"></button></div>`);
    await assert.rejects(selectStripeSandboxCard(page, 250), error => {
      assert.ok(error instanceof Error);

      const metadata = error as Error & {
        fixtureCardBranch?: { reason: string; association: string | null };
      };

      assert.deepEqual(metadata.fixtureCardBranch, { reason: 'bounded-ancestor-exhausted', association: null });

      return true;
    });

    assert.equal(await page.locator('button').getAttribute('data-clicked'), null);
  });

  it('does not qualify a Card-associated button click without a visible card form', async () => {
    await page.setContent(`<div style="position:relative"><div style="width:100px;height:30px">Card</div>
      <button style="position:absolute;inset:0" onclick="this.dataset.clicked='true'"></button></div>`);
    await assert.rejects(selectStripeSandboxCard(page, 250), /card form unavailable/);

    assert.equal(await page.locator('button').getAttribute('data-clicked'), 'true');
  });

  it('does not qualify an explicit Card button click without a visible card form', async () => {
    await page.setContent('<button aria-label="Card" onclick="this.dataset.clicked=\'true\'"></button>');
    await assert.rejects(selectStripeSandboxCard(page, 250), /card form unavailable/);

    assert.equal(await page.getByRole('button', { name: 'Card', exact: true }).getAttribute('data-clicked'), 'true');
  });

  it('does not click an explicit Card button alongside a known challenge indicator', async () => {
    await page.setContent(`
      <div class="h-captcha"></div>
      <button aria-label="Card" onclick="this.dataset.clicked='true'"></button>
    `);
    await assert.rejects(selectStripeSandboxCard(page, 250), /card form unavailable/);

    assert.equal(await page.getByRole('button', { name: 'Card', exact: true }).getAttribute('data-clicked'), null);
  });

  it('does not select an unrelated payment radio when no card form is available', async () => {
    await page.setContent('<label><input type="radio">Other payment</label>');
    await assert.rejects(selectStripeSandboxCard(page, 100), /card form unavailable/);

    assert.equal(await page.getByRole('radio').isChecked(), false);
  });

  it('rejects an absent or challenged card form without bypassing it', async () => {
    await page.setContent('<p>Verification required</p><input name="cardNumber" hidden>');
    await assert.rejects(selectStripeSandboxCard(page, 100), /card form unavailable/);

    assert.equal(await page.locator('input').inputValue(), '');
  });

  it('selects a unique visible plain Card accordion label and requires the card form', async () => {
    await page.setContent(`
      <div id="choice" onclick="
        this.dataset.clicks = String(Number(this.dataset.clicks || 0) + 1);
        this.dataset.open = this.dataset.open === 'true' ? 'false' : 'true';
        setTimeout(() => {
          document.querySelector('#card').hidden = this.dataset.open !== 'true';
        }, 600)
      ">Card</div>
      <input id="card" name="cardNumber" hidden>
    `);
    await selectStripeSandboxCard(page, 1_000);

    assert.equal(await page.locator('#card').isVisible(), true);
    assert.equal(await page.getByRole('radio').count(), 0);
    assert.equal(await page.locator('#choice').getAttribute('data-clicks'), '1');
  });

  it('rejects ambiguous plain exact Card labels', async () => {
    await page.setContent('<div>Card</div><div>Card</div>');
    await assert.rejects(selectStripeSandboxCard(page, 500), /Card choice is ambiguous/);
  });

  it('does not click a hidden plain Card label', async () => {
    await page.setContent('<div hidden onclick="this.dataset.clicked=\'true\'">Card</div>');
    await assert.rejects(selectStripeSandboxCard(page, 250), /card form unavailable/);

    assert.equal(await page.locator('div').getAttribute('data-clicked'), null);
  });

  it('does not qualify a plain Card click without a visible card form', async () => {
    await page.setContent('<div onclick="this.dataset.clicked=\'true\'">Card</div>');
    await assert.rejects(selectStripeSandboxCard(page, 250), /card form unavailable/);

    assert.equal(await page.locator('div').getAttribute('data-clicked'), 'true');
  });

  it('does not click a plain Card label alongside a known challenge indicator', async () => {
    await page.setContent('<div class="h-captcha"></div><div id="card" onclick="this.dataset.clicked=\'true\'">Card</div>');
    await assert.rejects(selectStripeSandboxCard(page, 250), /card form unavailable/);

    assert.equal(await page.locator('#card').getAttribute('data-clicked'), null);
  });

  it('preserves bounded structural evidence when another element intercepts the plain Card click', async () => {
    assert.equal(await page.evaluate('typeof __name'), 'undefined');

    await page.setContent(`
      <div><span style="display:block;width:100px;height:30px">Card</span></div>
      <div role="dialog" style="position:fixed;inset:0;z-index:10"></div>
    `);
    await assert.rejects(selectStripeSandboxCard(page, 250), error => {
      assert.ok(error instanceof Error);
      assert.equal(error.name, 'TimeoutError');

      const metadata = error as Error & {
        fixtureCardStructure?: {
          matched: { tag: string; role: string | null };
          ancestors: Array<{ tag: string; role: string | null }>;
          hitTest: Array<{ tag: string; role: string | null }>;
          observation: string;
        };
      };

      assert.equal(metadata.fixtureCardStructure?.matched.tag, 'span');
      assert.equal(metadata.fixtureCardStructure?.hitTest[0]?.role, 'dialog');
      assert.ok((metadata.fixtureCardStructure?.ancestors.length ?? 5) <= 4);
      assert.ok((metadata.fixtureCardStructure?.hitTest.length ?? 4) <= 3);
      assert.equal(metadata.fixtureCardStructure?.observation, 'beforePlainCardClick');

      return true;
    });
  });

  it('documents the hidden-first input limitation without changing the selection behavior', async () => {
    await page.setContent('<input name="cardNumber" hidden><input autocomplete="cc-number">');

    assert.equal(await page.locator('input').nth(1).isVisible(), true);

    await assert.rejects(selectStripeSandboxCard(page, 100), /card form unavailable/);
  });

});
