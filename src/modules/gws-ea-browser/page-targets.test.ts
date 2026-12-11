import { afterEach, expect, it, vi } from 'vitest';
import type { CDPSession, Frame, Page } from 'playwright-core';
import { openTargetSessions, PROTOCOL_READ_TIMEOUT_MS, withinAllowance, withTargetSessions } from './page-targets.js';

afterEach(() => {
  vi.useRealTimers();
});

const session = (): CDPSession & { detach: ReturnType<typeof vi.fn> } =>
  ({ detach: vi.fn(async () => undefined) }) as unknown as CDPSession & { detach: ReturnType<typeof vi.fn> };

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

it("stops a read's work when its allowance ends", async () => {
  let seen: AbortSignal | undefined;
  const answer = await withinAllowance(20, undefined, (signal) => {
    seen = signal;
    return new Promise<string>(() => undefined);
  });
  expect(answer).toBeUndefined();
  expect(seen?.aborted).toBe(true);
});

it("stops a read's work as soon as its caller stops", async () => {
  const controller = new AbortController();
  let seen: AbortSignal | undefined;
  const read = withinAllowance(60_000, controller.signal, (signal) => {
    seen = signal;
    return new Promise<string>(() => undefined);
  });
  controller.abort();
  await expect(read).resolves.toBeUndefined();
  expect(seen?.aborted).toBe(true);
});

it('ends whatever an answered read left running', async () => {
  let seen: AbortSignal | undefined;
  const answer = await withinAllowance(60_000, undefined, async (signal) => {
    seen = signal;
    return 'read';
  });
  expect(answer).toBe('read');
  expect(seen?.aborted).toBe(true);
});

it("detaches a read's sessions as soon as it is stopped, ending its protocol work", async () => {
  const opened = [session(), session()];
  const { page } = pageWith(async () => opened.shift() ?? session());
  const sessions = [...opened];
  const controller = new AbortController();
  let running: () => void = () => undefined;
  const started = new Promise<void>((resolve) => {
    running = resolve;
  });
  void withTargetSessions(
    page,
    () => false,
    () => {
      running();
      return new Promise<never>(() => undefined);
    },
    controller.signal,
  );
  await started;
  expect(sessions[0].detach).not.toHaveBeenCalled();
  controller.abort();
  await vi.waitFor(() => {
    for (const each of sessions) expect(each.detach).toHaveBeenCalled();
  });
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
