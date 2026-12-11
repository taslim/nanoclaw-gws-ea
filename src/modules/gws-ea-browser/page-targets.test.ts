import { afterEach, expect, it, vi } from 'vitest';
import type { CDPSession, ElementHandle, Frame, Page } from 'playwright-core';
import {
  installReaders,
  openTargetSessions,
  PROTOCOL_READ_TIMEOUT_MS,
  withHandedElement,
  withinAllowance,
  withTargetSessions,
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

it('lets a stopped read undo what it set up before its sessions are detached', async () => {
  const order: string[] = [];
  const detached = async (): Promise<void> => {
    order.push('detached');
  };
  const opened = [session(detached), session(detached)];
  const { page } = pageWith(async () => opened.shift() ?? session());
  const controller = new AbortController();
  const read = withTargetSessions(
    page,
    () => false,
    async () => {
      try {
        controller.abort();
        await Promise.resolve();
        controller.signal.throwIfAborted();
      } finally {
        order.push('undone');
      }
    },
    controller.signal,
  );
  await expect(read).rejects.toThrow();
  expect(order).toEqual(['undone', 'detached', 'detached']);
});

it('detaches what opened as soon as a read stops while other sessions are still opening', async () => {
  const pageSession = session();
  const { page } = pageWith((target) =>
    target === page ? Promise.resolve(pageSession) : new Promise<CDPSession>(() => undefined),
  );
  const controller = new AbortController();
  const start = Date.now();
  const read = withTargetSessions(
    page,
    () => true,
    async () => 'read',
    controller.signal,
  );
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  await expect(read).rejects.toThrow();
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

it('sends no further reader request once the read stops', async () => {
  const controller = new AbortController();
  const sent: string[] = [];
  const reading = (id: string, stop: boolean): CDPSession =>
    ({
      send: vi.fn(async (method: string) => {
        sent.push(`${id} ${method}`);
        if (stop) controller.abort();
        return { frameTree: { frame: { id, url: `https://${id}.example/` } } };
      }),
    }) as unknown as CDPSession;
  const installing = installReaders(
    [reading('page', true), reading('frame', false)],
    { world: 'reader', global: 'reader', source: '({})' },
    { unreadTree: true, unreadFrame: () => true },
    controller.signal,
  );
  await expect(installing).rejects.toThrow();
  expect(sent).toEqual(['page Page.getFrameTree']);
});

it('installs no reader once the read stops while its world is made, and leaves no frame quietly unread', async () => {
  const controller = new AbortController();
  const sent: string[] = [];
  const reading = {
    send: vi.fn(async (method: string) => {
      sent.push(method);
      if (method === 'Page.createIsolatedWorld') controller.abort();
      return method === 'Page.getFrameTree'
        ? { frameTree: { frame: { id: 'main', url: 'https://shop.example/' } } }
        : { executionContextId: 1 };
    }),
  } as unknown as CDPSession;
  const installing = installReaders(
    [reading],
    { world: 'reader', global: 'reader', source: '({})' },
    { unreadTree: true, unreadFrame: () => true },
    controller.signal,
  );
  await expect(installing).rejects.toThrow();
  expect(sent).toEqual(['Page.getFrameTree', 'Page.createIsolatedWorld']);
});

it('hands nothing over once the read stops while the frames arm, yet still takes their listeners down', async () => {
  const controller = new AbortController();
  const sent: string[] = [];
  const reader = {
    send: vi.fn(async (_method: string, params: { expression: string }) => {
      const step = params.expression.replace('globalThis.reader.', '').split('(')[0];
      sent.push(step);
      if (step === 'arm') controller.abort();
      return { result: { value: true } };
    }),
  } as unknown as CDPSession;
  const frame = { parentFrame: () => null } as unknown as Frame;
  const element = { $: vi.fn() };
  const handing = withHandedElement(
    element as unknown as ElementHandle,
    frame,
    new Map([[frame, reader]]),
    new Map([['main', { id: 'main', url: 'https://shop.example/', session: reader, context: 1 }]]),
    { selectorName: 'handoff', global: 'reader', unavailable: () => new Error('unavailable') },
    async () => 'read',
    controller.signal,
  );
  await expect(handing).rejects.toThrow();
  expect(element.$).not.toHaveBeenCalled();
  expect(sent).toEqual(['arm', 'disarm']);
});
