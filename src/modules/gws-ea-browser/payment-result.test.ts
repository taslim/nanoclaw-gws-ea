import type { Frame, Page } from 'playwright-core';
import { describe, expect, it, vi } from 'vitest';

import { readPaymentBaseline, readPaymentConfirmations, waitForPaymentResult } from './payment-result.js';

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
});
