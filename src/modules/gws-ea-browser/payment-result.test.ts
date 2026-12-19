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

  it.each([
    ['', 'Your booking is confirmed'],
    ['Processing your payment', undefined],
    ['My orders', 'Your booking is confirmed'],
  ])('takes a placed notice unless the merchant is still processing (%s)', async (status, line) => {
    const checkout = { site: 'atelier.example', origin: 'https://shop.atelier.example' };
    const frame = fakeFrame('https://shop.atelier.example/checkout', `Your booking is confirmed\n${status}`);
    Object.assign(frame, { parentFrame: () => null });
    const waited = await waitForPaymentResult(
      { remaining: () => 50, signal: new AbortController().signal, assertActive: async () => undefined },
      fakePage([frame, fakeFrame('https://js.stripe.com/v3/elements-inner', 'Payment successful')]),
      checkout,
      { kind: 'quiet' },
      async (_confirmations, notices) => notices[0]?.line,
    );
    expect(waited).toEqual(line ? { kind: 'placed', placed: line } : { kind: 'unconfirmed' });
  });

  it('remembers a booking confirmed earlier beside a payment that was still processing', async () => {
    const frame = fakeFrame(
      'https://shop.atelier.example/checkout',
      'Your booking is confirmed\nProcessing your payment',
    );
    Object.assign(frame, { parentFrame: () => null });
    const baseline = await readPaymentBaseline(fakePage([frame]), {
      site: 'atelier.example',
      origin: 'https://shop.atelier.example',
    });
    expect([...baseline.notices]).toEqual(['Your booking is confirmed']);
  });

  it.each([
    ['Payment successful', 'Your booking is confirmed'],
    ['Processing your payment', undefined],
  ])('takes no notice from a platform frame that is still processing (%s)', async (status, line) => {
    const checkout = {
      site: 'atelier.example',
      origin: 'https://shop.atelier.example',
      platform: 'hosted-tickets.example',
    };
    const waited = await waitForPaymentResult(
      { remaining: () => 50, signal: new AbortController().signal, assertActive: async () => undefined },
      fakePage([fakeFrame('https://hosted-tickets.example/done', `Your booking is confirmed\n${status}`)]),
      checkout,
      { kind: 'quiet' },
      async (_confirmations, notices) => notices[0]?.line,
    );
    expect(waited).toEqual(line ? { kind: 'placed', placed: line } : { kind: 'unconfirmed' });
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

  it('excludes opacity:0 invisible descendants from both frame text and DOM recordText while preserving visible receipt text', async () => {
    const checkout = {
      site: 'atelier.example',
      origin: 'https://shop.atelier.example',
    };

    interface FakeTextNode {
      readonly nodeType: 3;
      readonly nodeValue: string;
      parentElement: FakeElement | null;
    }

    interface FakeElement {
      readonly nodeType: 1;
      readonly tagName: string;
      readonly isConnected: boolean;
      readonly attrs: Record<string, string>;
      readonly style: { display: string; visibility: string; opacity: string; whiteSpace: string };
      readonly children: Array<FakeElement | FakeTextNode>;
      parentElement: FakeElement | null;
      readonly shadowRoot: null;
      readonly innerText: string;
      readonly textContent: string;
      hasAttribute(name: string): boolean;
      getAttribute(name: string): string | null;
      getRootNode(): unknown;
      getClientRects(): readonly { width: number; height: number }[];
      getBoundingClientRect(): { width: number; height: number };
      querySelectorAll(selector: string): FakeElement[];
    }

    const makeText = (value: string): FakeTextNode => ({
      nodeType: 3,
      nodeValue: value,
      parentElement: null,
    });

    const makeEl = (
      tag: string,
      children: Array<FakeElement | FakeTextNode>,
      opts: {
        display?: string;
        visibility?: string;
        opacity?: string;
        whiteSpace?: string;
        attrs?: Record<string, string>;
      } = {},
    ): FakeElement => {
      const style = {
        display: opts.display ?? (['DIV', 'P', 'H1', 'UL', 'LI', 'BODY', 'ARTICLE'].includes(tag) ? 'block' : 'inline'),
        visibility: opts.visibility ?? 'visible',
        opacity: opts.opacity ?? '1',
        whiteSpace: opts.whiteSpace ?? 'normal',
      };
      const attrs = opts.attrs ?? {};
      const el: FakeElement = {
        nodeType: 1,
        tagName: tag,
        isConnected: true,
        attrs,
        style,
        children,
        parentElement: null,
        shadowRoot: null,
        // Intentionally mirror Chromium: innerText includes opacity:0 descendants because they still have layout boxes.
        get innerText() {
          const walk = (node: FakeElement | FakeTextNode): string => {
            if (node.nodeType === 3) return node.nodeValue;
            if (node.style.display === 'none' || node.style.visibility === 'hidden') return '';
            const joined = node.children.map(walk).join('');
            return node.style.display === 'block' ? `${joined}\n` : joined;
          };
          return walk(this).trim();
        },
        get textContent() {
          const walk = (node: FakeElement | FakeTextNode): string =>
            node.nodeType === 3 ? node.nodeValue : node.children.map(walk).join('');
          return walk(this);
        },
        hasAttribute: (name) => Object.prototype.hasOwnProperty.call(attrs, name),
        getAttribute: (name) => (Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name]! : null),
        getRootNode: () => fakeDocument,
        getClientRects: () => (style.display === 'none' ? [] : [{ width: 100, height: 20 }]),
        getBoundingClientRect: () => (style.display === 'none' ? { width: 0, height: 0 } : { width: 100, height: 20 }),
        querySelectorAll(selector: string) {
          const results: FakeElement[] = [];
          const visit = (node: FakeElement): void => {
            for (const child of node.children) {
              if (child.nodeType === 1) {
                if (selector === '*' || (selector === 'br' && child.tagName === 'BR')) results.push(child);
                visit(child);
              }
            }
          };
          visit(this);
          return results;
        },
      };
      for (const child of children) child.parentElement = el;
      return el;
    };

    const collectTextNodes = (root: FakeElement): FakeTextNode[] => {
      const nodes: FakeTextNode[] = [];
      const visit = (node: FakeElement): void => {
        for (const child of node.children) {
          if (child.nodeType === 3) nodes.push(child);
          else visit(child);
        }
      };
      visit(root);
      return nodes;
    };

    const runScriptOnBody = async (url: string, body: FakeElement) => {
      const doc = {
        body,
        documentElement: { nodeType: 1, tagName: 'HTML' },
        querySelectorAll: (selector: string) => (selector === '*' ? body.querySelectorAll('*') : []),
        getElementById: () => null,
        createTreeWalker: (root: FakeElement) => {
          const list = collectTextNodes(root);
          let idx = -1;
          return {
            nextNode: () => {
              idx += 1;
              return list[idx] ?? null;
            },
          };
        },
      };
      fakeDocument = doc;
      const win = {
        getComputedStyle: (el: FakeElement) => el.style,
      };
      const frame = {
        url: () => url,
        isDetached: () => false,
        parentFrame: () => null,
        evaluate: async (script: string) => {
          const fn = new Function(
            'window',
            'document',
            'location',
            'NodeFilter',
            'Node',
            'getComputedStyle',
            `return ${script}`,
          ) as (w: unknown, d: unknown, l: unknown, nf: unknown, n: unknown, gcs: unknown) => unknown;
          return fn(
            win,
            doc,
            { href: url },
            { SHOW_TEXT: 4 },
            { DOCUMENT_POSITION_FOLLOWING: 4 },
            win.getComputedStyle,
          );
        },
        getByRole: () => ({ first: () => ({ isVisible: async () => false }) }),
      } as unknown as Frame;
      return readPaymentConfirmations(fakePage([frame]), checkout);
    };

    let fakeDocument: unknown = null;

    // 1. Single-record receipt with an opacity:0 descendant containing an attempt ID.
    const singleReceiptLi = makeEl('LI', [
      makeEl('SPAN', [makeText('Order #ORD-11111')]),
      makeText(' '),
      makeEl('SPAN', [makeText('attempt-hidden-single')], { opacity: '0' }),
      makeText(' '),
      makeEl('SPAN', [makeText('Total: $25.00')]),
    ]);
    // Confirm innerText WOULD have leaked the hidden attempt ID.
    expect(singleReceiptLi.innerText).toContain('attempt-hidden-single');
    const singleBody = makeEl('BODY', [makeEl('H1', [makeText('Order confirmed')]), makeEl('UL', [singleReceiptLi])]);
    const singleConfirmations = await runScriptOnBody('https://shop.atelier.example/confirmed', singleBody);
    expect(singleConfirmations).toHaveLength(1);
    expect(singleConfirmations[0]?.reference).toBe('ORD-11111');
    expect(singleConfirmations[0]?.documentText).toContain('Order confirmed');
    expect(singleConfirmations[0]?.documentText).toContain('Order #ORD-11111');
    expect(singleConfirmations[0]?.documentText).toContain('Total: $25.00');
    expect(singleConfirmations[0]?.documentText).not.toContain('attempt-hidden-single');
    expect(singleConfirmations[0]?.recordText).toContain('Order #ORD-11111');
    expect(singleConfirmations[0]?.recordText).toContain('Total: $25.00');
    expect(singleConfirmations[0]?.recordText).not.toContain('attempt-hidden-single');

    // 2. Multi-record list where first receipt has opacity:0 attempt ID and second receipt has visible attempt ID.
    const multiBody = makeEl('BODY', [
      makeEl('H1', [makeText('Order confirmed')]),
      makeEl('UL', [
        makeEl('LI', [
          makeEl('SPAN', [makeText('Order #ORD-22222')]),
          makeText(' '),
          makeEl('SPAN', [makeText('attempt-hidden-multi')], { opacity: '0' }),
          makeText(' '),
          makeEl('SPAN', [makeText('$15.00')]),
        ]),
        makeEl('LI', [
          makeEl('SPAN', [makeText('Order #ORD-33333')]),
          makeText(' '),
          makeEl('SPAN', [makeText('attempt-visible-multi')]),
        ]),
      ]),
    ]);
    const multiConfirmations = await runScriptOnBody('https://shop.atelier.example/orders', multiBody);
    const firstMulti = multiConfirmations.find((entry) => entry.reference === 'ORD-22222');
    const secondMulti = multiConfirmations.find((entry) => entry.reference === 'ORD-33333');
    expect(firstMulti?.recordText).toContain('Order #ORD-22222');
    expect(firstMulti?.recordText).toContain('$15.00');
    expect(firstMulti?.recordText).not.toContain('attempt-hidden-multi');
    expect(firstMulti?.documentText).not.toContain('attempt-hidden-multi');
    expect(secondMulti?.recordText).toContain('Order #ORD-33333');
    expect(secondMulti?.recordText).toContain('attempt-visible-multi');
  });

  it('only accepts navigated main-frame confirmations on genuine single-order checkout receipts, never order-history listings or bare order numbers', async () => {
    const checkout = {
      site: 'atelier.example',
      origin: 'https://shop.atelier.example',
    };

    let currentUrl = 'https://shop.atelier.example/checkout';
    let currentText = 'Checkout\nTotal: $25.00';
    let currentRefs: readonly string[] = [];
    let currentDocToken: string | undefined;

    const mainFrame = {
      url: () => currentUrl,
      isDetached: () => false,
      parentFrame: () => null,
      evaluate: async (script: string) => {
        const match = /const stampToken = ("[^"]+"|null);/u.exec(script);
        const stamped = match && match[1] !== 'null' ? (JSON.parse(match[1]) as string) : null;
        if (stamped) currentDocToken = stamped;
        return {
          address: currentUrl,
          text: currentText,
          refs: currentRefs,
          hasCompleteOrderButton: false,
          ...(currentDocToken ? { documentToken: currentDocToken } : {}),
        };
      },
      getByRole: () => ({ first: () => ({ isVisible: async () => false }) }),
    } as unknown as Frame;

    const baseline = await readPaymentBaseline(fakePage([mainFrame]), checkout);
    expect(baseline.complete).toBe(true);
    expect(baseline.mainFrameUrl).toBe('https://shop.atelier.example/checkout');
    expect(currentDocToken).toBeTruthy();

    // 1. In-place SPA main-frame confirmation (same stamped document) -> covered.
    currentText = 'Order confirmed\nOrder #SPA-10001';
    const spaConfirmations = await readPaymentConfirmations(fakePage([mainFrame]), checkout);
    expect(isBaselineCoveredConfirmation(baseline, spaConfirmations[0]!, spaConfirmations)).toBe(true);

    // 2. Genuine navigated main-frame checkout-to-receipt redirect (new document, single order, positive confirmation signal, even with a "View your orders" footer link) -> covered.
    currentDocToken = undefined;
    currentUrl = 'https://shop.atelier.example/confirmed-order';
    currentText = 'Order confirmed\nOrder #NEW-20002\nThank you for your order.\nView your orders';
    const redirectConfirmations = await readPaymentConfirmations(fakePage([mainFrame]), checkout);
    expect(redirectConfirmations).toHaveLength(1);
    expect(isBaselineCoveredConfirmation(baseline, redirectConfirmations[0]!, redirectConfirmations)).toBe(true);

    // 3. Navigated main-frame order-history URL listing prior orders -> NOT covered.
    for (const historyUrl of [
      'https://shop.atelier.example/orders',
      'https://shop.atelier.example/orders/',
      'https://shop.atelier.example/order-history',
      'https://shop.atelier.example/my-orders',
      'https://shop.atelier.example/purchase-history',
      'https://shop.atelier.example/account/orders',
      'https://shop.atelier.example/account/orders/OLD-30003',
    ]) {
      currentUrl = historyUrl;
      currentText = 'Order confirmed\nOrder #OLD-30003\nThank you for your order.';
      const historyConfirmations = await readPaymentConfirmations(fakePage([mainFrame]), checkout);
      expect(historyConfirmations).toHaveLength(1);
      expect(isBaselineCoveredConfirmation(baseline, historyConfirmations[0]!, historyConfirmations), historyUrl).toBe(
        false,
      );
    }

    // 4. Navigated main-frame with an order-history heading on a generic path -> NOT covered.
    for (const heading of ['Order history', 'Past orders', 'Your orders', 'My orders', 'All orders']) {
      currentUrl = 'https://shop.atelier.example/account/summary';
      currentText = `${heading}\nOrder confirmed\nOrder #OLD-40004`;
      const headingConfirmations = await readPaymentConfirmations(fakePage([mainFrame]), checkout);
      expect(headingConfirmations).toHaveLength(1);
      expect(isBaselineCoveredConfirmation(baseline, headingConfirmations[0]!, headingConfirmations), heading).toBe(
        false,
      );
    }

    // 5. Navigated main-frame listing 2+ order references -> NOT covered (must bind via attempt token).
    currentUrl = 'https://shop.atelier.example/confirmed-order';
    currentText = 'Order confirmed\n\nOrder #OLD-50001\n\nOrder #NEW-50002';
    const multiConfirmations = await readPaymentConfirmations(fakePage([mainFrame]), checkout);
    expect(multiConfirmations).toHaveLength(2);
    expect(isBaselineCoveredConfirmation(baseline, multiConfirmations[0]!, multiConfirmations)).toBe(false);
    expect(isBaselineCoveredConfirmation(baseline, multiConfirmations[1]!, multiConfirmations)).toBe(false);

    // 6. Navigated main-frame with only a bare order number (via JSON-LD, no confirmation signal) -> NOT covered.
    currentUrl = 'https://shop.atelier.example/account/detail/60006';
    currentText = 'Order #OLD-60006\nDelivered Jan 5\nTotal: $25.00';
    currentRefs = ['OLD-60006'];
    const bareConfirmations = await readPaymentConfirmations(fakePage([mainFrame]), checkout);
    expect(bareConfirmations).toHaveLength(1);
    expect(isBaselineCoveredConfirmation(baseline, bareConfirmations[0]!, bareConfirmations)).toBe(false);

    // 7. Incomplete baseline -> navigated main-frame confirmation NOT covered.
    currentRefs = [];
    currentUrl = 'https://shop.atelier.example/confirmed-order';
    currentText = 'Order confirmed\nOrder #NEW-70007\nThank you for your order.';
    const incompleteConfirmations = await readPaymentConfirmations(fakePage([mainFrame]), checkout);
    expect(
      isBaselineCoveredConfirmation(
        { ...baseline, complete: false },
        incompleteConfirmations[0]!,
        incompleteConfirmations,
      ),
    ).toBe(false);
  });
});
