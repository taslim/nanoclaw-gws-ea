import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FrameLocator, Page } from 'playwright-core';

import { openWebFixture, type OpenWebFixture } from './open-web-native-fixture.js';
import {
  BROWSER_SNAPSHOT_BUDGET,
  observePage,
  observePageChanges,
  observedPageText,
  type BrowserSnapshotObservation,
} from './observe.js';
import { REAL_CHECKOUT } from './testing/real-checkouts.js';

const chromePath = process.env.GWS_EA_BROWSER_TEST_CHROME;

/** The first line holding `text`, or the line count when none does: absent lines sort after every present one. */
function lineOf(snapshot: string, text: string): number {
  const lines = snapshot.split('\n');
  const index = lines.findIndex((line) => line.includes(text));
  return index === -1 ? lines.length : index;
}

describe.skipIf(!chromePath)('what the agent sees first on a real checkout', { timeout: 30_000 }, () => {
  let fixture: OpenWebFixture;
  let page: Page | undefined;
  beforeAll(async () => {
    if (chromePath) fixture = await openWebFixture(chromePath);
  }, 30_000);
  afterAll(async () => {
    await fixture?.close();
  });
  beforeEach(() => {
    fixture.reset();
  });
  afterEach(async () => {
    await page?.close();
    page = undefined;
  });

  /** The venue's event page with the ticketing checkout open in its modal frame, and the agent's first look at it. */
  async function openCheckout(waitUntil: 'load' | 'domcontentloaded' = 'load'): Promise<{
    page: Page;
    checkout: FrameLocator;
    card: FrameLocator;
    seen: BrowserSnapshotObservation;
  }> {
    page = await fixture.newPage();
    // As a job page bounds each wait.
    page.setDefaultTimeout(10_000);
    await page.goto(REAL_CHECKOUT.event, { waitUntil });
    const checkout = page.frameLocator('iframe[title="Checkout"]');
    // The checkout's script builds the card popup before it listens for "Enter card details".
    await checkout.locator('iframe[title="Payment details"]').waitFor({ state: 'attached' });
    // The agent looks before it acts, and Chrome can route a click into a cross-site frame that has only just
    // loaded to the page around it, while Playwright still reports the click as made.
    const seen = await observePage(page);
    return { page, checkout, card: checkout.frameLocator('iframe[title="Payment details"]'), seen };
  }

  it('serves a card popup that formats as it types and enables Pay only for a valid card typed by keys', async () => {
    const { checkout, card } = await openCheckout();
    await checkout.getByRole('button', { name: 'Enter card details' }).click();
    const pay = card.getByRole('button', { name: 'Pay' });
    await card.getByRole('textbox', { name: 'Card Number' }).evaluate((input, value) => {
      // The input's own native setter, as a script that fills fields without typing calls it.
      const set = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input) as object, 'value')?.set;
      set?.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }, '4242424242424242');
    await card.getByRole('textbox', { name: 'Expiration' }).pressSequentially('1234');
    await card.getByRole('textbox', { name: 'CVV' }).pressSequentially('1a23');
    await card.getByRole('textbox', { name: 'First Name' }).pressSequentially('Morgan');
    await card.getByRole('textbox', { name: 'Last Name' }).pressSequentially('Ellery');
    await card.getByRole('textbox', { name: 'ZIP Code' }).pressSequentially('94110');
    await expect.poll(() => card.getByRole('textbox', { name: 'CVV' }).inputValue()).toBe('123');
    await expect.poll(() => card.getByRole('textbox', { name: 'Expiration' }).inputValue()).toBe('12/34');
    // A value set without key presses keeps Pay disabled, however valid every field reads.
    expect(await pay.isDisabled()).toBe(true);

    await card.getByRole('textbox', { name: 'Card Number' }).clear();
    await card.getByRole('textbox', { name: 'Card Number' }).pressSequentially('4242424242424242');
    await expect
      .poll(() => card.getByRole('textbox', { name: 'Card Number' }).inputValue())
      .toBe('4242 4242 4242 4242');
    await expect.poll(() => pay.isEnabled()).toBe(true);
  });

  it('leads with the card popup once it opens on an over-budget page, ahead of the header, toast and FAQ', async () => {
    const { page, checkout, seen: before } = await openCheckout();
    expect(observedPageText(page).length).toBeGreaterThan(BROWSER_SNAPSHOT_BUDGET);
    expect(before.snapshot.length).toBeLessThanOrEqual(BROWSER_SNAPSHOT_BUDGET);
    expect(before.snapshot).not.toContain('Card Number');

    await checkout.getByRole('button', { name: 'Enter card details' }).click();
    const after = await observePage(page);
    const cardNumber = lineOf(after.snapshot, 'textbox "Card Number"');
    const pay = lineOf(after.snapshot, 'button "Pay" [disabled]');
    expect(cardNumber).toBeLessThan(pay);
    for (const later of ['dialog "Checkout"', 'banner', '14 people are looking at this event', 'Is there step-free'])
      expect(lineOf(after.snapshot, later), later).toBeGreaterThan(pay);
    expect(after.snapshot.length).toBeLessThanOrEqual(BROWSER_SNAPSHOT_BUDGET);
  });

  it('answers with the whole page when the popup comes on top, though a change list would be short', async () => {
    const { page, checkout } = await openCheckout();
    await checkout.getByRole('button', { name: 'Enter card details' }).click();
    const after = await observePageChanges(page);
    expect(after.snapshot).toContain('textbox "Card Number"');
    expect(after.delta).toBeUndefined();
  });

  it('lists a card frame cut below the fold by its origin alone and what it holds, readable within its ref', async () => {
    const { page, checkout } = await openCheckout();
    await checkout.locator('#AcceptUIContainer').evaluate((container) => {
      container.classList.add('show');
      container.setAttribute('style', 'position:static;margin:0;width:420px;height:560px');
    });
    const seen = await observePage(page);
    expect(seen.snapshot).not.toContain('textbox "Card Number"');
    const entry =
      /^# {3}iframe(?: "[^"]*")? \[ref=(f\d+e\d+)\] in https:\/\/cardsecure\.example, (\d+) unseen refs$/mu.exec(
        seen.snapshot,
      );
    expect(entry, seen.snapshot).not.toBeNull();
    expect(Number(entry?.[2])).toBeGreaterThanOrEqual(8);
    expect(seen.snapshot).not.toContain('/accept/');
    expect(seen.snapshot).not.toContain('total=');

    const inside = await observePage(page, undefined, {
      within: { ref: entry?.[1] ?? '', generation: seen.generation },
    });
    expect(inside.snapshot).toContain('textbox "Card Number"');
    expect(inside.snapshot).toContain('button "Pay" [disabled]');
  });

  it('marks a visible card frame that has not loaded as unreadable, never as holding nothing', async () => {
    fixture.serve(REAL_CHECKOUT.cardForm, () => ({ hold: new Promise<void>(() => undefined) }));
    const { page, checkout } = await openCheckout('domcontentloaded');
    // The held card frame keeps the checkout loading, and Chrome can route a click into a cross-site frame still
    // loading to the page around it even after a look, so the checkout's own handler gets the click directly.
    await checkout.getByRole('button', { name: 'Enter card details' }).dispatchEvent('click');
    // Playwright waits for a frame's document as long as the page's bound allows before giving up on it.
    page.setDefaultTimeout(2_000);
    const seen = await observePage(page);
    const frame = seen.snapshot.split('\n').find((line) => /- iframe \[ref=f1e\d+\]/u.test(line));
    expect(frame, seen.snapshot).toMatch(/\[unreadable\]$/u);
    expect(seen.snapshot).not.toMatch(/iframe \[ref=f1e\d+\][^\n]*, 0 unseen refs/u);
  });
});
