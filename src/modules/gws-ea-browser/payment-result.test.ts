import type { Frame, Page } from 'playwright-core';
import { describe, expect, it } from 'vitest';

import { readPaymentBaseline, readPaymentConfirmations } from './payment-result.js';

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
});
