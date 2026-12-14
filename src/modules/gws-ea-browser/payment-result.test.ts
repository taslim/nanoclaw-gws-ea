import type { Frame, Page } from 'playwright-core';
import { describe, expect, it, vi } from 'vitest';

import {
  isBaselineCoveredConfirmation,
  readPaymentBaseline,
  readPaymentConfirmations,
  waitForPaymentResult,
} from './payment-result.js';

function fakeFrame(url: string, text: string, references: readonly string[] = []): Frame {
  return {
    url: () => url,
    isDetached: () => false,
    evaluate: async () => ({ address: url, text, refs: references }),
    getByRole: () => ({
      first: () => ({
        isVisible: async () => false,
      }),
    }),
  } as unknown as Frame;
}

function fakePage(frames: readonly Frame[]): Page {
  return {
    frames: () => [...frames],
    isClosed: () => false,
  } as unknown as Page;
}

describe('payment-result checkout frame scoping', () => {
  it('extracts order confirmations from a declared checkout.platform frame without reporting merchant paid progress', async () => {
    const checkout = {
      site: 'atelier.example',
      origin: 'https://shop.atelier.example',
      platform: 'hosted-tickets.example',
    };
    const platformFrame = fakeFrame(
      'https://checkout.hosted-tickets.example/receipt',
      'Payment successful\nOrder confirmed\nOrder #PLT-99123',
    );
    const page = fakePage([platformFrame]);

    const confirmations = await readPaymentConfirmations(page, checkout);
    expect(confirmations).toMatchObject([
      {
        source: 'https://checkout.hosted-tickets.example/receipt',
        reference: 'PLT-99123',
      },
    ]);

    const baseline = await readPaymentBaseline(page, checkout);
    expect(baseline.progress).toEqual({ kind: 'processor' });
  });

  it('ignores confirmations on undeclared payment processor frames while allowing merchant confirmations and paid progress', async () => {
    const checkout = {
      site: 'atelier.example',
      origin: 'https://shop.atelier.example',
    };
    const processorFrame = fakeFrame(
      'https://js.stripe.com/v3/elements-inner',
      'Payment successful\nOrder confirmed\nOrder #STR-11223',
    );
    const processorOnlyPage = fakePage([processorFrame]);
    expect(await readPaymentConfirmations(processorOnlyPage, checkout)).toEqual([]);
    expect((await readPaymentBaseline(processorOnlyPage, checkout)).progress).toEqual({ kind: 'processor' });

    const merchantFrame = fakeFrame(
      'https://shop.atelier.example/thanks',
      'Payment successful\nOrder confirmed\nOrder #MRC-44556',
    );
    const merchantPage = fakePage([merchantFrame]);
    expect(await readPaymentConfirmations(merchantPage, checkout)).toMatchObject([
      {
        source: 'https://shop.atelier.example/thanks',
        reference: 'MRC-44556',
      },
    ]);
    expect((await readPaymentBaseline(merchantPage, checkout)).progress).toEqual({ kind: 'paid' });
  });

  it('treats a rejected final-order button visibility check as unreadable rather than paid', async () => {
    const checkout = {
      site: 'atelier.example',
      origin: 'https://shop.atelier.example',
    };
    const rejectingFrame = {
      url: () => 'https://shop.atelier.example/checkout',
      isDetached: () => false,
      evaluate: async () => ({
        address: 'https://shop.atelier.example/checkout',
        text: 'Payment successful',
        refs: [],
      }),
      getByRole: () => ({
        first: () => ({
          isVisible: async () => {
            throw new Error('Target crashed');
          },
        }),
      }),
    } as unknown as Frame;
    const page = fakePage([rejectingFrame]);

    const baseline = await readPaymentBaseline(page, checkout);
    expect(baseline.progress).toEqual({ kind: 'unreadable' });

    const waited = await waitForPaymentResult(
      {
        remaining: () => 50,
        signal: new AbortController().signal,
        assertActive: async () => undefined,
      },
      page,
      checkout,
      { kind: 'quiet' },
      async () => undefined,
    );
    expect(waited).toEqual({ kind: 'unconfirmed' });
  });

  it('uses single-snapshot button state without a second frame read when provided by readFrameDocument', async () => {
    const checkout = {
      site: 'atelier.example',
      origin: 'https://shop.atelier.example',
    };
    const getByRole = vi.fn(() => ({
      first: () => ({
        isVisible: async () => false,
      }),
    }));
    const withButtonFrame = {
      url: () => 'https://shop.atelier.example/checkout',
      isDetached: () => false,
      evaluate: async () => ({
        address: 'https://shop.atelier.example/checkout',
        text: 'Payment successful',
        refs: [],
        hasCompleteOrderButton: true,
      }),
      getByRole,
    } as unknown as Frame;
    expect((await readPaymentBaseline(fakePage([withButtonFrame]), checkout)).progress).toEqual({ kind: 'details' });
    expect(getByRole).not.toHaveBeenCalled();

    const withoutButtonFrame = {
      url: () => 'https://shop.atelier.example/checkout',
      isDetached: () => false,
      evaluate: async () => ({
        address: 'https://shop.atelier.example/checkout',
        text: 'Payment successful',
        refs: [],
        hasCompleteOrderButton: false,
      }),
      getByRole,
    } as unknown as Frame;
    expect((await readPaymentBaseline(fakePage([withoutButtonFrame]), checkout)).progress).toEqual({ kind: 'paid' });
    expect(getByRole).not.toHaveBeenCalled();
  });

  it('tracks baseline completeness and retries once when a confirmation-eligible frame is transiently unreadable', async () => {
    const checkout = {
      site: 'atelier.example',
      origin: 'https://shop.atelier.example',
    };

    // Permanently unreadable confirmation-eligible frame -> baseline.complete is false.
    const unreadableFrame = {
      url: () => 'https://shop.atelier.example/orders',
      isDetached: () => false,
      evaluate: async () => {
        throw new Error('Execution context was destroyed');
      },
      getByRole: () => ({ first: () => ({ isVisible: async () => false }) }),
    } as unknown as Frame;
    const incomplete = await readPaymentBaseline(fakePage([unreadableFrame]), checkout);
    expect(incomplete.complete).toBe(false);
    expect(incomplete.confirmations.size).toBe(0);

    // Transiently unreadable frame recovers on retry -> baseline.complete is true with pre-existing ref captured.
    let attempts = 0;
    const recoveringFrame = {
      url: () => 'https://shop.atelier.example/orders',
      isDetached: () => false,
      evaluate: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error('Execution context was destroyed');
        return {
          address: 'https://shop.atelier.example/orders',
          text: 'Order confirmed\nOrder #OLD-55555',
          refs: [],
          hasCompleteOrderButton: false,
        };
      },
      getByRole: () => ({ first: () => ({ isVisible: async () => false }) }),
    } as unknown as Frame;
    const recovered = await readPaymentBaseline(fakePage([recoveringFrame]), checkout);
    expect(recovered.complete).toBe(true);
    expect(recovered.confirmations.has('OLD-55555')).toBe(true);
  });

  it('keeps recordText within each receipt boundary so an adjacent receipt attempt ID does not leak across records', async () => {
    const checkout = {
      site: 'atelier.example',
      origin: 'https://shop.atelier.example',
    };

    // Adjacent lines without blank-line separator: attempt ID on second receipt must NOT leak into first receipt.
    const adjacentPage = fakePage([
      fakeFrame(
        'https://shop.atelier.example/orders',
        'Order confirmed\nOrder #ORD-11111\nOrder #ORD-22222 (attempt-2)',
      ),
    ]);
    const adjacent = await readPaymentConfirmations(adjacentPage, checkout);
    const firstAdjacent = adjacent.find((entry) => entry.reference === 'ORD-11111');
    const secondAdjacent = adjacent.find((entry) => entry.reference === 'ORD-22222');
    expect(firstAdjacent?.recordText).toBe('Order #ORD-11111');
    expect(firstAdjacent?.recordText).not.toContain('attempt-2');
    expect(secondAdjacent?.recordText).toContain('ORD-22222');
    expect(secondAdjacent?.recordText).toContain('attempt-2');

    // Blank-line separated multi-line receipts keep each receipt's own metadata isolated.
    const sectionedPage = fakePage([
      fakeFrame(
        'https://shop.atelier.example/orders',
        'Order confirmed\n\nOrder #ORD-33333\nTotal: $10.00\n\nOrder #ORD-44444\nAttempt: attempt-4',
      ),
    ]);
    const sectioned = await readPaymentConfirmations(sectionedPage, checkout);
    const firstSectioned = sectioned.find((entry) => entry.reference === 'ORD-33333');
    const secondSectioned = sectioned.find((entry) => entry.reference === 'ORD-44444');
    expect(firstSectioned?.recordText).toBe('Order #ORD-33333\nTotal: $10.00');
    expect(firstSectioned?.recordText).not.toContain('attempt-4');
    expect(secondSectioned?.recordText).toBe('Order #ORD-44444\nAttempt: attempt-4');

    // Two references on the same line fail closed rather than leaking the second receipt's attempt token.
    const sameLinePage = fakePage([
      fakeFrame(
        'https://shop.atelier.example/orders',
        'Order confirmed\nOrder #ORD-55555 | Order #ORD-66666 (attempt-6)',
      ),
    ]);
    const sameLine = await readPaymentConfirmations(sameLinePage, checkout);
    expect(sameLine.find((entry) => entry.reference === 'ORD-55555')?.recordText).toBe('');
  });

  it('binds child-frame baseline coverage to both Frame object identity and stamped document identity', async () => {
    const checkout = {
      site: 'atelier.example',
      origin: 'https://shop.atelier.example',
    };
    const parentFrame = fakeFrame('https://shop.atelier.example/checkout', 'Checkout');
    let childDocToken: string | undefined;
    let childText = 'Checkout form';
    const childFrame = {
      url: () => 'https://shop.atelier.example/embed',
      isDetached: () => false,
      parentFrame: () => parentFrame,
      evaluate: async (script: string) => {
        const match = /const stampToken = ("[^"]+"|null);/u.exec(script);
        const stamped = match && match[1] !== 'null' ? (JSON.parse(match[1]) as string) : null;
        if (stamped) childDocToken = stamped;
        return {
          address: 'https://shop.atelier.example/embed',
          text: childText,
          refs: [],
          hasCompleteOrderButton: false,
          documentToken: childDocToken,
        };
      },
      getByRole: () => ({ first: () => ({ isVisible: async () => false }) }),
    } as unknown as Frame;

    const baseline = await readPaymentBaseline(fakePage([parentFrame, childFrame]), checkout);
    expect(baseline.complete).toBe(true);
    expect(childDocToken).toBeTruthy();

    // 1. Same child Frame + same stamped document (in-place SPA update) -> covered by baseline.
    childText = 'Order confirmed\nOrder #SPA-10001';
    const sameDocConfirmations = await readPaymentConfirmations(fakePage([parentFrame, childFrame]), checkout);
    expect(sameDocConfirmations).toHaveLength(1);
    expect(isBaselineCoveredConfirmation(baseline, sameDocConfirmations[0]!)).toBe(true);

    // 2. Same child Frame object navigated to a different document (document token cleared) -> NOT covered.
    childDocToken = undefined;
    childText = 'Order confirmed\nOrder #NAV-20002';
    const navigatedConfirmations = await readPaymentConfirmations(fakePage([parentFrame, childFrame]), checkout);
    expect(navigatedConfirmations).toHaveLength(1);
    expect(isBaselineCoveredConfirmation(baseline, navigatedConfirmations[0]!)).toBe(false);

    // 3. Replacement child iframe with the exact same URL -> NOT covered even if a different token exists.
    const replacementFrame = {
      url: () => 'https://shop.atelier.example/embed',
      isDetached: () => false,
      parentFrame: () => parentFrame,
      evaluate: async () => ({
        address: 'https://shop.atelier.example/embed',
        text: 'Order confirmed\nOrder #REP-30003',
        refs: [],
        hasCompleteOrderButton: false,
        documentToken: 'different-token',
      }),
      getByRole: () => ({ first: () => ({ isVisible: async () => false }) }),
    } as unknown as Frame;
    const replacementConfirmations = await readPaymentConfirmations(
      fakePage([parentFrame, replacementFrame]),
      checkout,
    );
    expect(replacementConfirmations).toHaveLength(1);
    expect(isBaselineCoveredConfirmation(baseline, replacementConfirmations[0]!)).toBe(false);
  });
});
