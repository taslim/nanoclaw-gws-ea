import { expect, it } from 'vitest';
import type { ElementHandle, Page } from 'playwright-core';
import { diagnoseCover } from './hit-test.js';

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
