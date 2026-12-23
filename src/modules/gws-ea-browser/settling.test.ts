import { EventEmitter } from 'node:events';

import type { Page, Request } from 'playwright-core';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { waitForCompletion } from './vendor/settling.js';

const mainFrame = {};
const page = Object.assign(new EventEmitter(), {
  isClosed: () => false,
  mainFrame: () => mainFrame,
  waitForLoadState: async () => undefined,
}) as unknown as Page & EventEmitter;
const request = (resourceType: 'document' | 'fetch') =>
  ({
    resourceType: () => resourceType,
    isNavigationRequest: () => resourceType === 'document',
    frame: () => mainFrame,
  }) as unknown as Request;

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

/** How long an action that raises these page events is waited for, and whether it gave up on a request. */
async function settled(events: () => void) {
  const startedAt = Date.now();
  const outcome = waitForCompletion(page, async () => events(), { settleMs: 0, requestCapMs: 5_000 }).then(
    ({ pendingRequestsTimedOut }) => ({ pendingRequestsTimedOut, ms: Date.now() - startedAt }),
  );
  await vi.runAllTimersAsync();
  return outcome;
}

it('stops waiting for a request whose document a new one replaced', async () => {
  const next = request('document');
  expect(
    await settled(() => {
      page.emit('request', request('fetch'));
      page.emit('request', next);
      page.emit('framenavigated', mainFrame);
      page.emit('requestfinished', next);
      page.emit('domcontentloaded');
    }),
  ).toEqual({ pendingRequestsTimedOut: false, ms: 0 });
});

it("waits for the new document's own requests", async () => {
  const next = request('document');
  expect(
    await settled(() => {
      page.emit('request', next);
      page.emit('framenavigated', mainFrame);
      page.emit('requestfinished', next);
      page.emit('request', request('fetch'));
      page.emit('domcontentloaded');
    }),
  ).toEqual({ pendingRequestsTimedOut: true, ms: 5_000 });
});

it('keeps waiting for a request across a same-document navigation', async () => {
  expect(
    await settled(() => {
      page.emit('request', request('fetch'));
      page.emit('framenavigated', mainFrame);
    }),
  ).toEqual({ pendingRequestsTimedOut: true, ms: 5_000 });
});
