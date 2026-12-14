import { afterEach, expect, it, vi } from 'vitest';
import type { CDPSession, Frame, Page } from 'playwright-core';
import { openTargetSessions, PROTOCOL_READ_TIMEOUT_MS } from './page-targets.js';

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
