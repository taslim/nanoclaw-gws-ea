import { setTimeout as delay } from 'node:timers/promises';

import { errors, type ElementHandle } from 'playwright-core';

import { withinTime } from './page-targets.js';

type ScrollTo = 'nearest' | 'center' | 'end' | 'start';
/** Past the nearest edge, the alignments that bring a control out from behind a fixed header or footer. */
const SCROLLS: readonly ScrollTo[] = ['nearest', 'center', 'end', 'start'];
const COVER_POLL_MS = 100;

export interface ClickPoint {
  readonly x: number;
  readonly y: number;
}

/**
 * Where the browser would land a click on the control itself: its centre, else a sampled point of it. The centre may
 * land on anything inside the control, or inside the button or link it is part of, as Playwright allows; another point
 * must not land on a control nested in it.
 * Keep the viewport hit for Chrome's paint check and the same point relative to
 * the padding edge with whole-pixel borders, which is how Playwright reads `position`.
 */
export const FIND_CLICK_POINT_SOURCE = `(el, scrollTo) => {
  if (!el.isConnected) return null;
  if (scrollTo === 'nearest') el.scrollIntoViewIfNeeded();
  else if (scrollTo) el.scrollIntoView({ block: scrollTo, inline: scrollTo, behavior: 'instant' });
  const nested = 'a[href], button, input, select, textarea, summary, [role=button], [role=link], [role=checkbox], [role=radio], [role=switch], [role=tab], [role=option], [role^=menuitem], [role=combobox], [role=listbox], [role=textbox], [role=searchbox], [role=spinbutton], [role=slider], [contenteditable]:not([contenteditable=false])';
  const owner = el.matches('input, textarea, select') || el.isContentEditable ? el : el.closest('button, [role=button], a, [role=link]') || el;
  const lands = (x, y, centre) => {
    let hit = el.ownerDocument.elementFromPoint(x, y);
    while (hit && hit.shadowRoot) {
      const inner = hit.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    // A styled label can be the painted node. Keep its exact identity
    // for review, but never count another interactive control as a label.
    let label = hit === el ? null : hit;
    for (let node = hit; node; node = node.assignedSlot || node.parentNode || node.host) {
      if (node === el) return { label };
      if (centre && node === owner) return { label: null };
      if (node.matches && node.matches(nested)) {
        if (!centre) return null;
        label = null;
      }
    }
    return null;
  };
  const rects = [...el.getClientRects()].filter((rect) => rect.width > 0 && rect.height > 0).slice(0, 4);
  if (!rects.length) return null;
  const middle = rects[0];
  const centerX = middle.x + middle.width / 2, centerY = middle.y + middle.height / 2;
  const center = lands(centerX, centerY, true);
  if (center) return { ...center, x: centerX, y: centerY, position: 'center' };
  const box = el.getBoundingClientRect();
  const style = getComputedStyle(el);
  const left = box.x + (parseInt(style.borderLeftWidth, 10) || 0);
  const top = box.y + (parseInt(style.borderTopWidth, 10) || 0);
  const steps = [0.25, 0.75, 0.5, 0.1, 0.9];
  for (const rect of rects)
    for (const down of [0.5, 0.25, 0.75, 0.1, 0.9])
      for (const across of steps) {
        const x = rect.x + rect.width * across;
        const y = rect.y + rect.height * down;
        if (x <= left || y <= top) continue;
        const point = lands(x, y, false);
        if (point) return { ...point, x, y, position: { x: x - left, y: y - top } };
      }
  return null;
}`;
const FIND_CLICK_POINT = new Function(
  'el',
  'scrollTo',
  `return (${FIND_CLICK_POINT_SOURCE})(el, scrollTo)?.position ?? null`,
) as (el: unknown, scrollTo: ScrollTo) => 'center' | ClickPoint | null;

async function exposedPoint(control: ElementHandle, searchUntil: number): Promise<ClickPoint | 'center' | null> {
  for (let attempt = 0; Date.now() < searchUntil; attempt++) {
    const found = await withinTime(
      control.evaluate(FIND_CLICK_POINT, SCROLLS[attempt % SCROLLS.length]!),
      Math.max(1, searchUntil - Date.now()),
      () => new errors.TimeoutError('Timed out locating an exposed click point.'),
    );
    if (found) return found;
    if (attempt >= SCROLLS.length - 1) await delay(Math.min(COVER_POLL_MS, Math.max(0, searchUntil - Date.now())));
  }
  return null;
}

/** No trial clicks. Site capture listeners can see trusted pointer events
 * before Playwright suppresses a trial, even without the user's approval. */
export async function prepareClick(control: ElementHandle, timeout: number): Promise<ClickPoint | undefined> {
  const deadline = Date.now() + timeout;
  const left = () => Math.max(1, deadline - Date.now());
  await control.waitForElementState('visible', { timeout: left() });
  await control.waitForElementState('enabled', { timeout: left() });
  const point = await exposedPoint(control, deadline);
  if (!point) throw new errors.TimeoutError('Another element intercepts pointer events.');
  await control.waitForElementState('stable', { timeout: left() });
  return point === 'center' ? undefined : point;
}

/** Aim away from a covered centre, leaving at least half of the wait for
 * Playwright's final actionability and hit-target checks. */
export async function clickControl(control: ElementHandle, options: { readonly timeout: number }): Promise<void> {
  const start = Date.now();
  // If positioning fails, let Playwright perform its usual centre hit test
  // and report a detached handle or an unresponsive page itself.
  const point = await exposedPoint(control, start + options.timeout / 2).catch(() => null);
  await control.click({
    timeout: Math.max(1, start + options.timeout - Date.now()),
    ...(point && point !== 'center' ? { position: point } : {}),
  });
}

/** Playwright's own words for a click held back because another element would have received it. */
export function clickWasCovered(message: string): boolean {
  return /intercepts pointer events/iu.test(message);
}
