import { EventEmitter } from 'node:events';

import { afterEach, expect, it, vi } from 'vitest';
import type { CDPSession, Frame, Page } from 'playwright-core';
import {
  bounded,
  coverPageTargets,
  openTargetSessions,
  pageTargetsReady,
  PROTOCOL_READ_TIMEOUT_MS,
} from './page-targets.js';

afterEach(() => {
  vi.useRealTimers();
});

const session = (
  detach: () => Promise<void> = async () => undefined,
): CDPSession & { detach: ReturnType<typeof vi.fn> } =>
  ({ detach: vi.fn(detach) }) as unknown as CDPSession & { detach: ReturnType<typeof vi.fn> };

/** A page with one child frame, whose sessions open as `open` says. */
function pageWith(open: (target: unknown) => Promise<CDPSession>): { page: Page; child: Frame } {
  const main = {} as Frame;
  const child = {} as Frame;
  const page = {
    frames: () => [main, child],
    mainFrame: () => main,
    context: () => ({ newCDPSession: open }),
  } as unknown as Page;
  return { page, child };
}

it('detaches what opened as soon as a read stops while other sessions are still opening', async () => {
  const pageSession = session();
  const { page } = pageWith((target) =>
    target === page ? Promise.resolve(pageSession) : new Promise<CDPSession>(() => undefined),
  );
  const controller = new AbortController();
  const start = Date.now();
  const opening = openTargetSessions(page, () => false, controller.signal);
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  await expect(opening).resolves.toBeUndefined();
  expect(pageSession.detach).toHaveBeenCalled();
  expect(Date.now() - start).toBeLessThan(PROTOCOL_READ_TIMEOUT_MS / 2);
});

it('detaches a session that opens after its bound', async () => {
  vi.useFakeTimers();
  const pageSession = session();
  const late = session();
  let attach: (opened: CDPSession) => void = () => undefined;
  const { page } = pageWith((target) =>
    target === page
      ? Promise.resolve(pageSession)
      : new Promise<CDPSession>((resolve) => {
          attach = resolve;
        }),
  );
  const opening = openTargetSessions(page, () => false);
  await vi.advanceTimersByTimeAsync(PROTOCOL_READ_TIMEOUT_MS + 1);
  await expect(opening).resolves.toBeUndefined();
  expect(pageSession.detach).toHaveBeenCalled();
  attach(late);
  await vi.advanceTimersByTimeAsync(0);
  expect(late.detach).toHaveBeenCalled();
});

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it('is not ready while a frame it already checked is covered again in a new process', async () => {
  const main = {} as Frame;
  const swapped = { isDetached: () => false } as unknown as Frame;
  const arriving = { isDetached: () => false } as unknown as Frame;
  const frames = [main, swapped];
  const arrival = deferred();
  const secondCover = deferred();
  const sessions: EventEmitter[] = [];
  let covers = 0;
  const page: Page = Object.assign(new EventEmitter(), {
    frames: () => frames,
    mainFrame: () => main,
    context: () => ({
      newCDPSession: async (target: unknown) => {
        if (target === arriving) await arrival.promise;
        const opened = Object.assign(new EventEmitter(), {
          send: async () => ({ targetInfo: { targetId: 'page' } }),
          detach: async () => undefined,
          target,
        });
        if (target === swapped) sessions.push(opened);
        return opened;
      },
    }),
  }) as unknown as Page;
  await coverPageTargets(page, async (opened) => {
    if ((opened as unknown as { target: unknown }).target === swapped && ++covers === 2) await secondCover.promise;
  });
  frames.push(arriving);
  let ready: boolean | undefined;
  const checking = pageTargetsReady(page).then((result) => (ready = result));
  sessions[0].emit('close');
  arrival.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  expect(ready).toBeUndefined();
  secondCover.resolve();
  await expect(checking).resolves.toBe(true);
});

it('gives up on a page that answers neither its setup nor the detach', async () => {
  vi.useFakeTimers();
  const silent = new Promise<never>(() => undefined);
  const page = {
    context: () => ({
      newCDPSession: async () => ({
        send: async () => ({ targetInfo: { targetId: 'page' } }),
        detach: () => silent,
      }),
    }),
  } as unknown as Page;
  const covering = expect(coverPageTargets(page, () => bounded(silent))).rejects.toThrow('No answer');
  await vi.advanceTimersByTimeAsync(PROTOCOL_READ_TIMEOUT_MS + 1);
  await covering;
});
