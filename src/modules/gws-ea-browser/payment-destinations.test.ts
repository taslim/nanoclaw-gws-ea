import type { CDPSession, Frame, Page } from 'playwright-core';
import { describe, expect, it, vi } from 'vitest';

import { hasUnallowlistedCardFrame } from './payment-destinations.js';

function fakeEvalFrame(input: {
  url: () => string;
  isDetached?: () => boolean;
  evaluate: () => Promise<boolean>;
}): Frame {
  return {
    url: input.url,
    isDetached: input.isDetached ?? (() => false),
    evaluate: input.evaluate,
    parentFrame: () => null,
  } as unknown as Frame;
}

function fakeEvalPage(frames: readonly Frame[]): Page {
  return {
    frames: () => [...frames],
  } as unknown as Page;
}

function fakeCdpPage(input: {
  frames: readonly { url: string; id: string; parentId?: string }[];
  domBySession: Record<
    string,
    {
      readonly frameTree: unknown;
      readonly root: unknown;
      readonly failCount?: number;
    }
  >;
}): Page {
  const attemptsByUrl = new Map<string, number>();
  const fakeFrames: Frame[] = [];

  const pageRef: { page?: Page } = {};
  const newCDPSession = vi.fn(async (target: Frame | Page): Promise<CDPSession> => {
    const targetUrl = 'url' in target ? target.url() : '';
    const cfg = input.domBySession[targetUrl];
    if (!cfg) {
      throw new Error('Frame does not have a separate CDP session');
    }
    const attempt = (attemptsByUrl.get(targetUrl) ?? 0) + 1;
    attemptsByUrl.set(targetUrl, attempt);
    const fail = cfg.failCount !== undefined && attempt <= cfg.failCount;
    return {
      send: vi.fn(async (method: string) => {
        if (fail) throw new Error('Execution context was destroyed');
        if (method === 'Page.getFrameTree') return { frameTree: cfg.frameTree };
        if (method === 'DOM.getDocument') return { root: cfg.root };
        return {};
      }),
      detach: vi.fn(async () => undefined),
    } as unknown as CDPSession;
  });

  const page = {
    frames: () => [...fakeFrames],
    context: () => ({ newCDPSession }),
  } as unknown as Page;
  pageRef.page = page;

  const byId = new Map<string, Frame>();
  for (const spec of input.frames) {
    const frame = {
      url: () => spec.url,
      isDetached: () => false,
      page: () => pageRef.page!,
      parentFrame: () => (spec.parentId ? (byId.get(spec.parentId) ?? null) : null),
    } as unknown as Frame;
    byId.set(spec.id, frame);
    fakeFrames.push(frame);
  }
  return page;
}

describe('hasUnallowlistedCardFrame', () => {
  it('fails closed when a live unallowlisted frame stays unreadable after retry', async () => {
    const evaluate = vi.fn(async (): Promise<boolean> => {
      throw new Error('Execution context was destroyed');
    });
    const frame = fakeEvalFrame({
      url: () => 'https://untrusted.example/widget',
      evaluate,
    });
    const result = await hasUnallowlistedCardFrame(fakeEvalPage([frame]), 'shop.example');
    expect(result).toBe(true);
    expect(evaluate).toHaveBeenCalledTimes(2);
  });

  it('allows purchase when a rejected frame detaches or navigates to an allowed origin', async () => {
    let detached = false;
    const detachingFrame = fakeEvalFrame({
      url: () => 'https://tracker.example/pixel',
      isDetached: () => detached,
      evaluate: async () => {
        detached = true;
        throw new Error('Execution context was destroyed');
      },
    });
    expect(await hasUnallowlistedCardFrame(fakeEvalPage([detachingFrame]), 'shop.example')).toBe(false);

    let currentUrl = 'https://redirect.example/bounce';
    const navigatingToAllowed = fakeEvalFrame({
      url: () => currentUrl,
      evaluate: async () => {
        currentUrl = 'https://js.stripe.com/v3/elements-inner-card';
        throw new Error('Execution context was destroyed');
      },
    });
    expect(await hasUnallowlistedCardFrame(fakeEvalPage([navigatingToAllowed]), 'shop.example')).toBe(false);
  });

  it('retries a transient navigation failure and passes when the settled unallowlisted frame has no card inputs', async () => {
    let calls = 0;
    const frame = fakeEvalFrame({
      url: () => 'https://analytics.example/frame',
      evaluate: async () => {
        calls += 1;
        if (calls === 1) throw new Error('Execution context was destroyed');
        return false;
      },
    });
    expect(await hasUnallowlistedCardFrame(fakeEvalPage([frame]), 'shop.example')).toBe(false);
    expect(calls).toBe(2);
  });

  it('detects card inputs inside shadow roots via CDP while preserving exclusions for allowed origins', async () => {
    // 1. Card inputs inside an unallowlisted frame's closed/open shadow root must be detected.
    const shadowCardPage = fakeCdpPage({
      frames: [
        { id: 'main', url: 'https://shop.example/checkout' },
        { id: 'evil', url: 'https://evil-widget.example/frame', parentId: 'main' },
      ],
      domBySession: {
        'https://evil-widget.example/frame': {
          frameTree: { frame: { id: 'evil', url: 'https://evil-widget.example/frame', loaderId: 'l1' } },
          root: {
            nodeName: '#document',
            documentURL: 'https://evil-widget.example/frame',
            children: [
              {
                localName: 'card-widget',
                shadowRoots: [
                  {
                    nodeName: '#document-fragment',
                    children: [{ localName: 'input', attributes: ['autocomplete', 'cc-number'] }],
                  },
                ],
              },
            ],
          },
        },
      },
    });
    expect(await hasUnallowlistedCardFrame(shadowCardPage, 'shop.example')).toBe(true);

    // 2. When an in-process unallowlisted iframe shares the merchant main frame's CDP session,
    // card inputs on the allowed merchant document must remain excluded when the unallowlisted child has none.
    const sharedSessionCleanPage = fakeCdpPage({
      frames: [
        { id: 'main', url: 'https://shop.example/checkout' },
        { id: 'badge', url: 'https://badge.example/seal', parentId: 'main' },
      ],
      domBySession: {
        'https://shop.example/checkout': {
          frameTree: {
            frame: { id: 'main', url: 'https://shop.example/checkout', loaderId: 'l1' },
            childFrames: [{ frame: { id: 'badge', url: 'https://badge.example/seal', loaderId: 'l2' } }],
          },
          root: {
            nodeName: '#document',
            documentURL: 'https://shop.example/checkout',
            children: [
              { localName: 'input', attributes: ['autocomplete', 'cc-number'] },
              {
                localName: 'iframe',
                frameId: 'badge',
                contentDocument: {
                  nodeName: '#document',
                  documentURL: 'https://badge.example/seal',
                  children: [{ localName: 'div' }],
                },
              },
            ],
          },
        },
      },
    });
    expect(await hasUnallowlistedCardFrame(sharedSessionCleanPage, 'shop.example')).toBe(false);
  });
});
