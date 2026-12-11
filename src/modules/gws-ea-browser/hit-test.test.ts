import { expect, it, vi } from 'vitest';
import type { CDPSession, ElementHandle, Frame, Page } from 'playwright-core';
import { diagnoseCover, readScreen } from './hit-test.js';

/** A renderer that never answers: the control's frame is never found. */
const hung = (): { page: Page; element: ElementHandle } => ({
  page: { isClosed: () => false, context: () => ({}) } as unknown as Page,
  element: { ownerFrame: () => new Promise<never>(() => undefined) } as unknown as ElementHandle,
});

it('gives up on a cover read that does not answer within its allowance', async () => {
  const { page, element } = hung();
  const start = Date.now();
  await expect(diagnoseCover(page, element, undefined, 50)).resolves.toBeUndefined();
  expect(Date.now() - start).toBeLessThan(1_000);
});

it('gives up on a cover read as soon as the click is cancelled', async () => {
  const { page, element } = hung();
  const controller = new AbortController();
  const start = Date.now();
  const read = diagnoseCover(page, element, undefined, 60_000, controller.signal);
  controller.abort();
  await expect(read).resolves.toBeUndefined();
  expect(Date.now() - start).toBeLessThan(1_000);
});

it('sends nothing more for a screen read stopped while it finds a frame on the page', async () => {
  const controller = new AbortController();
  const sent: string[] = [];
  const session = {
    send: vi.fn(async (method: string) => {
      sent.push(method);
      if (method === 'DOM.getFrameOwner') {
        controller.abort();
        return { backendNodeId: 1 };
      }
      if (method === 'Page.getFrameTree')
        return {
          frameTree: {
            frame: { id: 'main', url: 'https://shop.example/' },
            childFrames: [{ frame: { id: 'pay', parentId: 'main', url: 'https://shop.example/pay' } }],
          },
        };
      return method === 'Page.createIsolatedWorld' ? { executionContextId: 1 } : { result: { value: true } };
    }),
    detach: vi.fn(async () => undefined),
  };
  const main = {} as Frame;
  const page = {
    isClosed: () => false,
    frames: () => [main],
    mainFrame: () => main,
    context: () => ({ newCDPSession: async () => session as unknown as CDPSession }),
  } as unknown as Page;
  await expect(readScreen(page, 60_000, controller.signal)).resolves.toBeUndefined();
  await vi.waitFor(() => expect(session.detach).toHaveBeenCalled());
  expect(sent.slice(-1)).toEqual(['DOM.getFrameOwner']);
});
