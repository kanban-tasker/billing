import fs from 'node:fs';
import type { Frame, Locator, Page } from 'playwright';

const cardNumberSelector = 'input[name="cardNumber"], input[autocomplete="cc-number"]';
const challengeSelector = '.h-captcha, .g-recaptcha, iframe[title*="captcha" i], ' +
  '#challenge-stage, #cf-challenge-running, iframe[title*="challenge" i]';
const privateCardScreenshotPath = '/tmp/integrity-stripe-card-selection.jpg';

function privateCardScreenshotEnabled(): boolean {
  return process.platform === 'linux' &&
    process.env.BILLING_RUN_PROCESS_ACCEPTANCE === 'true' &&
    /^[a-f0-9]{32}$/.test(process.env.BILLING_STRIPE_FIXTURE_RUN ?? '') &&
    process.env.BILLING_STRIPE_CARD_DIAGNOSTIC === 'true';
}

function savePrivateCardScreenshot(bytes: Buffer): void {
  const descriptor = fs.openSync(privateCardScreenshotPath, 'wx', 0o600);

  try {
    fs.writeFileSync(descriptor, bytes);
  } catch (error) {
    fs.unlinkSync(privateCardScreenshotPath);

    throw error;
  } finally {
    fs.closeSync(descriptor);
  }
}

async function capturePrivateCardScreenshot(page: Page, remainingMilliseconds: number) {
  if (!privateCardScreenshotEnabled())
    return 'not-enabled';

  if (remainingMilliseconds <= 0)
    return 'budget-unavailable';

  try {
    const bytes = await page.screenshot({
      type: 'jpeg',
      quality: 20,
      fullPage: false,
      timeout: Math.min(500, remainingMilliseconds),
      mask: page.frames().map(frame => frame.locator('input, textarea, [contenteditable], a'))
    });

    if (bytes.length > 65_536)
      return 'omitted';

    savePrivateCardScreenshot(bytes);

    return 'captured';
  } catch {
    // Optional private diagnostics cannot replace the original action failure.
    return 'omitted';
  }
}

async function readCardChoiceCounts(scope: Page | Frame) {
  const counts = await Promise.all(['radio', 'button'].map(async role => ({
    exact: Math.min(2, await scope.getByRole(role as 'radio' | 'button', { name: /^Card$/i }).count()),
    cardPrefix: Math.min(2, await scope.getByRole(role as 'radio' | 'button', { name: /^Card\b/i }).count())
  })));

  return { radio: counts[0], button: counts[1] };
}

async function readCardSemantics(page: Page, label: Locator, deadline: number) {
  try {
    const counts = await readCardChoiceCounts(page);

    if (Date.now() >= deadline)
      return null;

    const relation = await label.evaluate(element => {
      const bounds = element.getBoundingClientRect();

      const button = element.ownerDocument.elementFromPoint(
        bounds.left + bounds.width / 2, bounds.top + bounds.height / 2
      )?.closest('button');

      return {
        hitButton: Boolean(button),
        labelDescendant: button?.contains(element) ?? false,
        labelReferenced: element.id !== '' &&
          (button?.getAttribute('aria-labelledby') ?? '').split(/\s+/).includes(element.id),
        hitRoleRadio: button?.getAttribute('role') === 'radio',
        hitAriaHidden: Boolean(button?.closest('[aria-hidden="true"]')),
        hitEmptyAriaLabel: Array.from(element.ownerDocument.querySelectorAll('button[aria-label=""]'))
          .some(candidate => candidate === button),
        mainDocument: element.ownerDocument.defaultView?.frameElement === null
      };
    });

    return {
      version: 1,
      ...counts,
      frameCount: Math.min(16, page.frames().length),
      ...relation
    };
  } catch {
    // Optional enum/count diagnostics cannot change the existing action failure.
    return null;
  }
}

async function readCardGeometry(label: Locator, deadline: number) {
  if (Date.now() >= deadline)
    return null;

  try {
    return await label.evaluate(element => {
      const geometry = {
        boundedNumber(value: number) {
          return Math.round(Math.max(-32_768, Math.min(32_768, value)));
        },

        rectangle(node: Element) {
          const bounds = node.getBoundingClientRect();

          return {
            x: this.boundedNumber(bounds.x),
            y: this.boundedNumber(bounds.y),
            width: this.boundedNumber(bounds.width),
            height: this.boundedNumber(bounds.height)
          };
        },

        pixelNumber(value: string) {
          return /^-?\d+(?:\.\d+)?px$/.test(value)
            ? this.boundedNumber(Number.parseFloat(value)) : null;
        },

        pseudoPaint(node: Element, pseudo: '::before' | '::after') {
          const style = getComputedStyle(node, pseudo);

          // Computed pixel offsets are not a transformed or containing-block paint rectangle.

          return {
            generated: style.content !== 'none' && style.content !== 'normal',
            pointerEventsNone: style.pointerEvents === 'none',
            fixed: style.position === 'fixed',
            absolute: style.position === 'absolute',
            transformed: style.transform !== 'none',
            left: this.pixelNumber(style.left),
            top: this.pixelNumber(style.top),
            width: this.pixelNumber(style.width),
            height: this.pixelNumber(style.height)
          };
        },

        hitPaint(node: Element | null, label: Element) {
          if (!node)
            return null;

          return {
            rect: this.rectangle(node),
            before: this.pseudoPaint(node, '::before'),
            after: this.pseudoPaint(node, '::after'),
            pointerEventsNone: getComputedStyle(node).pointerEvents === 'none',
            labelDescendant: node.contains(label),
            labelReferenced: label.id !== '' &&
              (node.getAttribute('aria-labelledby') ?? '').split(/\s+/).includes(label.id),
            nativeRadio: node instanceof HTMLInputElement && node.type === 'radio',
            roleRadio: node.getAttribute('role') === 'radio'
          };
        },

        ancestors(node: Element | null) {
          const result: Element[] = [];

          for (let current = node; current && result.length <= 8; current = current.parentElement) {
            result.push(current);
          }

          return result;
        }
      };

      const bounds = element.getBoundingClientRect();

      const hit = element.ownerDocument.elementFromPoint(
        bounds.left + bounds.width / 2,
        bounds.top + bounds.height / 2
      );

      const button = hit?.closest('button') ?? null;
      const root = element.getRootNode();
      const labelParents = geometry.ancestors(element);
      const buttonParents = geometry.ancestors(button);

      const distances = labelParents.map((node, index) => {
        const other = buttonParents.indexOf(node);

        return other < 0 ? 9 : index + other;
      }).filter(distance => distance <= 8);

      const buttonText = button?.textContent?.trim() ?? '';

      return {
        version: 1,
        labelRect: geometry.rectangle(element),
        hitButtonRect: button ? geometry.rectangle(button) : null,
        hitPaint: geometry.hitPaint(hit, element),
        viewport: {
          width: geometry.boundedNumber(window.innerWidth),
          height: geometry.boundedNumber(window.innerHeight)
        },
        rootIsShadowRoot: root instanceof ShadowRoot,
        rootHostIsHit: root instanceof ShadowRoot && root.host === hit,
        assignedSlot: element.assignedSlot != null,
        sharedAncestorDistance: distances[0] ?? null,
        sharedAncestorBound: 8,
        hitTextIsPay: /^pay\b/i.test(buttonText),
        hitTextIsCard: /^card\b/i.test(buttonText)
      };
    });
  } catch {
    return null;
  }
}

type CardFrameObservation = {
  index: number;
  mainDocument: boolean;
  state: 'observed' | 'unavailable';
  counts?: Awaited<ReturnType<typeof readCardChoiceCounts>>;
  exactLabels?: number;
  labelVisible?: boolean;
};

async function readCardFrames(page: Page, deadline: number, observations: CardFrameObservation[]) {
  const frames = page.frames().slice(0, 16);

  for (const [index, frame] of frames.entries()) {
    if (Date.now() >= deadline)
      return;

    const identity = { index, mainDocument: frame === page.mainFrame() };

    try {
      const counts = await readCardChoiceCounts(frame);

      if (Date.now() >= deadline)
        return;

      const label = frame.getByText('Card', { exact: true });
      const exactLabels = Math.min(2, await label.count());

      if (Date.now() >= deadline)
        return;

      const labelVisible = exactLabels > 0 && await label.first().isVisible();

      if (Date.now() >= deadline)
        return;

      observations.push({ ...identity, state: 'observed', counts, exactLabels, labelVisible });
    } catch {
      if (Date.now() >= deadline)
        return;

      observations.push({ ...identity, state: 'unavailable' });
    }
  }
}

async function captureCardSemantics(page: Page, label: Locator, remainingMilliseconds: number) {
  if (!privateCardScreenshotEnabled() || remainingMilliseconds <= 0)
    return { semantics: null, frames: null, geometry: null };

  const budget = Math.min(500, remainingMilliseconds);
  const deadline = Date.now() + budget;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const observations: CardFrameObservation[] = [];
  const frameTruncated = page.frames().length > 16;
  let budgetExhausted = false;

  try {
    const result = await Promise.race([
      Promise.all([
        readCardSemantics(page, label, deadline),
        readCardFrames(page, deadline, observations),
        readCardGeometry(label, deadline)
      ])
        .then(([semantics, , geometry]) => ({ semantics, geometry })),
      new Promise<{ semantics: null; geometry: null }>(resolve => {
        timer = setTimeout(() => {
          budgetExhausted = true;
          resolve({ semantics: null, geometry: null });
        }, budget);
      })
    ]);

    return {
      ...result,
      frames: {
        version: 1,
        truncated: frameTruncated,
        budgetExhausted: budgetExhausted || Date.now() >= deadline,
        observations: [...observations]
      }
    };
  } finally {
    clearTimeout(timer);
  }
}

async function hasVisibleCardNumber(page: Page): Promise<boolean> {
  for (const frame of page.frames()) {
    if (await frame.locator(cardNumberSelector).first().isVisible())
      return true;
  }

  return false;
}

async function hasCheckoutChallenge(page: Page): Promise<boolean> {
  const counts = await Promise.all(page.frames().map(frame => frame.locator(challengeSelector).count()));

  return counts.some(count => count > 0);
}

async function findCheckoutControl(page: Page, label: string, locate: (frame: Frame) => Locator) {
  let match: Locator | undefined;

  for (const frame of page.frames()) {
    const control = locate(frame);
    const count = await control.count();

    if (count > 1)
      throw new Error('Stripe sandbox ' + label + ' is ambiguous.');

    if (count === 1 && await control.isVisible()) {
      if (match)
        throw new Error('Stripe sandbox ' + label + ' is ambiguous.');

      match = control;
    }
  }

  return match;
}

async function selectVisibleCardButton(page: Page, remainingMilliseconds: number): Promise<boolean> {
  const deadline = Date.now() + remainingMilliseconds;
  const button = await findCheckoutControl(page, 'Card choice', frame =>
    frame.getByRole('button', { name: /^Card$/i }).and(frame.locator('button')));

  if (!button || await hasCheckoutChallenge(page))
    return false;

  const timeout = deadline - Date.now();

  if (timeout <= 0)
    return false;

  await button.click({ timeout });

  return true;
}

function resolveCardButtonAssociation(element: Element, button: Element) {
  const dialog = button.closest('dialog, [role="dialog"]');

  if (dialog && !dialog.contains(element))
    return 'dialog-excludes-label';

  if (button.contains(element))
    return 'descendant';

  const labelledBy = element.id !== '' &&
    (button.getAttribute('aria-labelledby') ?? '').split(/\s+/).includes(element.id);

  if (labelledBy)
    return 'aria-labelledby';

  // The final empty-string sentinel guarantees a non-null label.
  const explicitLabel = [button.getAttribute('aria-label'), button.textContent, '']
    .find(value => value !== null)!;

  if (explicitLabel.trim() !== '' && !/\bcard\b/i.test(explicitLabel))
    return 'unrelated-button';

  return null;
}

function resolveBoundedCardButtonAssociation(element: Element, button: Element) {
  let container = element.parentElement;

  for (let depth = 0; container && depth < 4; depth++, container = container.parentElement) {
    if (container.tagName === 'BODY' || container.tagName === 'HTML')
      return 'document-boundary';

    const buttons = container.querySelectorAll('button');

    if (buttons.length === 0)
      continue;

    if (buttons.length !== 1 || buttons[0] !== button)
      return 'ambiguous-container';

    return 'bounded-container';
  }

  return 'bounded-ancestor-exhausted';
}

async function selectAssociatedCardButton(label: Locator, remainingMilliseconds: number) {
  const hit = await label.evaluateHandle(element => {
    const bounds = element.getBoundingClientRect();

    return element.ownerDocument.elementFromPoint(
      bounds.left + bounds.width / 2, bounds.top + bounds.height / 2
    )?.closest('button') ?? null;
  });

  try {
    const button = hit.asElement();

    if (!button)
      return { selected: false, reason: 'no-native-button', association: null };

    const semantic = await label.evaluate(resolveCardButtonAssociation, button);
    const association = semantic ?? await label.evaluate(resolveBoundedCardButtonAssociation, button);

    if (['unrelated-button', 'dialog-excludes-label', 'document-boundary',
      'bounded-ancestor-exhausted', 'ambiguous-container'].includes(association)) {
      return { selected: false, reason: association, association: null };
    }

    try {
      await button.click({ timeout: remainingMilliseconds });
    } catch (error) {
      if (error instanceof Error) {
        try {
          Object.assign(error, {
            fixtureStage: 'cardSelection',
            fixtureFile: 'fixtures/stripe-sandbox-card.ts',
            fixtureCardBranch: { reason: 'associated', association }
          });
        } catch {
          // Diagnostic metadata must not replace the original action failure.
        }
      }

      throw error;
    }

    return { selected: true, reason: 'associated', association };
  } finally {
    await hit.dispose();
  }
}

async function selectAssociatedCardRadio(label: Locator, remainingMilliseconds: number): Promise<boolean> {
  const deadline = Date.now() + remainingMilliseconds;

  const resolved = await label.evaluateHandle(element => {
    const policy = {
      authoritativeNameAllowsCard(node: Element) {
        if (node.hasAttribute('aria-labelledby'))
          return false;

        const explicitName = node.getAttribute('aria-label');

        return explicitName === null || /^Card$/i.test(explicitName.trim());
      },

      nativeControl(node: Element, containers: Element[]) {
        if (!(node instanceof HTMLLabelElement))
          return null;

        const control = node.control;

        if (!(control instanceof HTMLInputElement) || control.type !== 'radio')
          return null;

        if (control.ownerDocument !== node.ownerDocument)
          return null;

        if (!this.authoritativeNameAllowsCard(control))
          return null;

        return containers.some(container => container.contains(control)) ? control : null;
      },

      semanticRadio(node: Element) {
        if (node.getAttribute('role') !== 'radio')
          return false;

        return this.authoritativeNameAllowsCard(node);
      }
    };

    const candidates = new Set<Element>();
    const containers: Element[] = [];
    let parent = element.parentElement;

    for (let depth = 0; parent && depth < 4; depth++, parent = parent.parentElement) {
      if (parent.tagName === 'BODY' || parent.tagName === 'HTML')
        break;

      containers.push(parent);

      if (policy.semanticRadio(parent))
        candidates.add(parent);
    }

    for (const node of [element, ...containers]) {
      const control = policy.nativeControl(node, containers);

      if (control)
        candidates.add(control);
    }

    return candidates.size === 1 ? [...candidates][0] : null;
  });

  try {
    const radio = resolved.asElement();

    if (!radio || !(await radio.isVisible()))
      return false;

    const nativeRadio = await radio.evaluate(element => element instanceof HTMLInputElement && element.type === 'radio');
    const actionBudget = deadline - Date.now();

    if (actionBudget <= 0)
      return false;

    if (nativeRadio)
      await radio.check({ timeout: actionBudget });
    else await radio.click({ timeout: actionBudget });

    return true;
  } finally {
    await resolved.dispose();
  }
}

async function selectVisibleCardChoice(
  page: Page,
  remainingMilliseconds: number,
  allowPlainLabelSelection: boolean
): Promise<boolean> {
  const deadline = Date.now() + remainingMilliseconds;
  const remaining = () => Math.max(0, deadline - Date.now());
  const choice = page.getByRole('radio', { name: /^Card$/i });
  const radioCount = await choice.count();

  if (radioCount > 1)
    throw new Error('Stripe sandbox Card choice is ambiguous.');

  if (radioCount === 1) {
    const visible = await choice.isVisible();
    const actionBudget = remaining();

    if (visible && actionBudget > 0)
      await choice.check({ timeout: actionBudget });

    return false;
  }

  if (!allowPlainLabelSelection)
    return false;

  const namedButtonBudget = remaining();

  if (namedButtonBudget <= 0)
    return false;

  if (await selectVisibleCardButton(page, namedButtonBudget))
    return true;

  return selectBoundedCardLabelChoice(page, deadline);
}

async function selectBoundedCardLabelChoice(page: Page, deadline: number): Promise<boolean> {
  const remaining = () => Math.max(0, deadline - Date.now());
  const label = page.getByText('Card', { exact: true });

  if ((await label.count()) > 1)
    throw new Error('Stripe sandbox Card choice is ambiguous.');

  if (!(await label.isVisible()))
    return false;

  if (await hasCheckoutChallenge(page)) {
    return false;
  }

  const radioBudget = remaining();

  if (radioBudget <= 0)
    return false;

  if (await selectAssociatedCardRadio(label, radioBudget))
    return true;

  const associatedButtonBudget = remaining();

  if (associatedButtonBudget <= 0)
    return false;

  const associatedButton = await selectAssociatedCardButton(label, associatedButtonBudget);

  if (associatedButton.selected)
    return true;

  const plainLabelBudget = remaining();

  if (plainLabelBudget <= 0)
    return false;

  return selectPlainCardLabel(page, label, plainLabelBudget, associatedButton);
}

async function selectPlainCardLabel(
  page: Page,
  label: Locator,
  remainingMilliseconds: number,
  associatedButton: { reason: string; association: string | null }
): Promise<boolean> {
  const selection = await label.evaluate(element => {
    const interactiveAncestor = element.closest(
      'button, input, summary, label, [role="button"], [role="tab"], ' +
      '[role="radio"], [role="checkbox"], [role="combobox"], [role="switch"]'
    ) !== null;

    let structure = null;

    try {
      const ancestors: Element[] = [];
      let parent = element.parentElement;

      while (parent && ancestors.length < 4) {
        ancestors.push(parent);
        parent = parent.parentElement;
      }

      const bounds = element.getBoundingClientRect();

      const hitTest = element.ownerDocument.elementsFromPoint(
        bounds.left + bounds.width / 2, bounds.top + bounds.height / 2
      ).slice(0, 3);

      const nodes = [element, ...ancestors, ...hitTest].map(node => {
        const tag = node.tagName.toLowerCase();
        const role = node.getAttribute('role');

        const knownRoles = ['button', 'tab', 'radio', 'checkbox', 'combobox', 'switch',
          'region', 'dialog', 'presentation', 'none'];

        return {
          tag: ['button', 'input', 'summary', 'label', 'div', 'span', 'body', 'html',
            'iframe', 'dialog', 'svg', 'path'].includes(tag) ? tag : 'other',
          role: role === null || knownRoles.includes(role) ? role : 'other'
        };
      });

      structure = {
        version: 1,
        matched: nodes[0],
        ancestors: nodes.slice(1, 1 + ancestors.length),
        hitTest: nodes.slice(1 + ancestors.length),
        observation: 'beforePlainCardClick'
      };
    } catch {
      // Structural diagnostics cannot change the existing selection or action.
    }

    return { interactiveAncestor, structure };
  });

  if (selection.interactiveAncestor) {
    return false;
  }

  const diagnosticStarted = Date.now();
  const semantics = await captureCardSemantics(page, label, remainingMilliseconds);

  const screenshot = await capturePrivateCardScreenshot(page,
    remainingMilliseconds - (Date.now() - diagnosticStarted));

  const clickBudget = remainingMilliseconds - (Date.now() - diagnosticStarted);

  if (clickBudget <= 0)
    return false;

  try {
    await label.click({ timeout: clickBudget });
  } catch (error) {
    if (error instanceof Error) {
      try {
        Object.assign(error, {
          fixtureStage: 'cardSelection',
          fixtureFile: 'fixtures/stripe-sandbox-card.ts',
          fixtureLocator: 'plainExactCardText',
          fixtureCardScreenshot: screenshot,
          fixtureCardSemantics: semantics.semantics,
          fixtureCardFrames: semantics.frames,
          fixtureCardGeometry: semantics.geometry,
          fixtureCardBranch: {
            reason: associatedButton.reason,
            association: associatedButton.association
          },
          fixtureCardStructure: selection.structure
        });
      } catch {
        // Diagnostic metadata must not replace the original action failure.
      }
    }

    throw error;
  }

  return true;
}

// Checkout may show the card form directly or require an explicit Card choice.
// Neither another payment method nor an absent/challenged form is accepted.
async function hasCardFormWithinDeadline(page: Page, deadline: number): Promise<boolean> {
  return Date.now() < deadline && await hasVisibleCardNumber(page) &&
    !(await hasCheckoutChallenge(page)) && Date.now() < deadline;
}

function assertCardSelectionTimeout(timeoutMilliseconds: number): void {
  if (!Number.isSafeInteger(timeoutMilliseconds) || timeoutMilliseconds <= 0 || timeoutMilliseconds > 30_000) {
    throw new Error('Stripe sandbox card selection requires its original bounded timeout.');
  }
}

export async function selectStripeSandboxCard(page: Page, timeoutMilliseconds = 30_000): Promise<void> {
  assertCardSelectionTimeout(timeoutMilliseconds);

  const deadline = Date.now() + timeoutMilliseconds;
  let plainLabelSelected = false;

  while (Date.now() < deadline) {
    if (await hasCheckoutChallenge(page))
      throw new Error('Stripe sandbox card form unavailable. Verification detected, use manual test checkout.');

    const cardNumberVisible = await hasVisibleCardNumber(page);

    if (Date.now() >= deadline)
      break;

    if (cardNumberVisible)
      return;

    const remaining = deadline - Date.now();

    if (remaining <= 0)
      break;

    if (await selectVisibleCardChoice(page, remaining, !plainLabelSelected)) {
      plainLabelSelected = true;

      if (await hasCardFormWithinDeadline(page, deadline))
        return;
    }

    await page.waitForTimeout(Math.min(250, Math.max(0, deadline - Date.now())));
  }

  throw new Error('Stripe sandbox card form unavailable within its original selection timeout.');
}

// Called only for the disposable Stripe test checkout. Never interact through a verification gate.
export async function submitStripeSandboxCard(page: Page): Promise<void> {
  async function checkForChallenge() {
    if (await hasCheckoutChallenge(page))
      throw new Error('Stripe sandbox checkout requires manual verification.');
  }

  async function declineSaveInfo() {
    const saveInfo = await findCheckoutControl(page, 'save preference', frame =>
      frame.getByRole('checkbox', { name: /^Save my information for faster checkout\b/i }));

    if (saveInfo && await saveInfo.isChecked()) {
      await checkForChallenge();
      await saveInfo.uncheck();
    }
  }

  async function fill(selector: string, value: string, optional = false) {
    for (let retry = 0; retry < 20; retry++) {
      const field = await findCheckoutControl(page, 'card form field', frame => frame.locator(selector));

      if (field) {
        await checkForChallenge();
        await field.fill(value);

        return;
      }

      if (optional)
        return;

      await page.waitForTimeout(250);
    }

    throw new Error('Stripe sandbox checkout field unavailable.');
  }

  await selectStripeSandboxCard(page);
  await declineSaveInfo();
  await fill('input[type="email"]', 'integrity-sandbox@example.com', true);
  await fill(cardNumberSelector, '4242424242424242');
  await fill('input[name="cardExpiry"], input[autocomplete="cc-exp"]', '1234');
  await fill('input[name="cardCvc"], input[autocomplete="cc-csc"]', '123');
  await fill('input[name="billingName"], input[autocomplete="cc-name"]', 'Disposable Sandbox Test', true);
  await fill('input[name="billingPostalCode"], input[name="postalCode"], input[autocomplete~="postal-code"]', '42424', true);
  await declineSaveInfo();

  const pay = await findCheckoutControl(page, 'Pay action', frame =>
    frame.getByRole('button', { name: /^Pay(?:\s+\$[\d,.]+)?$/i }).and(frame.locator('button')));

  if (!pay)
    throw new Error('Stripe sandbox Pay action unavailable.');

  await checkForChallenge();
  await pay.click();
}
