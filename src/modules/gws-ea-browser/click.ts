import { setTimeout as delay } from 'node:timers/promises';

import type { ElementHandle } from 'playwright-core';

import { withinTime } from './page-targets.js';

type ScrollTo = 'nearest' | 'center' | 'end' | 'start';
/** Past the nearest edge, the alignments that bring a control out from behind a fixed header or footer. */
const SCROLLS: readonly ScrollTo[] = ['nearest', 'center', 'end', 'start'];
const COVER_POLL_MS = 100;

interface ClickPoint {
  readonly x: number;
  readonly y: number;
}

/**
 * Where the browser would land a click on the control itself: its centre, else a sampled point of it. The centre may
 * land on anything inside the control, or inside the button or link it is part of, as Playwright allows; another point
 * must not land on a control nested in it.
 * Points are from the padding edge with whole-pixel borders, which is how Playwright reads `position`.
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
    for (let node = hit; node; node = node.assignedSlot || node.parentNode || node.host) {
      if (node === el || (centre && node === owner)) return true;
      if (!centre && node.matches && node.matches(nested)) return false;
    }
    return false;
  };
  const rects = [...el.getClientRects()].filter((rect) => rect.width > 0 && rect.height > 0).slice(0, 4);
  if (!rects.length) return null;
  const middle = rects[0];
  if (lands(middle.x + middle.width / 2, middle.y + middle.height / 2, true)) return 'center';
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
        if (x > left && y > top && lands(x, y, false)) return { x: x - left, y: y - top };
      }
  return null;
}`;
const FIND_CLICK_POINT = new Function('el', 'scrollTo', `return (${FIND_CLICK_POINT_SOURCE})(el, scrollTo)`) as (
  el: unknown,
  scrollTo: ScrollTo,
) => 'center' | ClickPoint | null;

/**
 * Playwright's own click, with its hit-target check, aimed at a part of the control nothing else covers: booking
 * sites lay a tiny native input over the exact centre of a full-size button. A control covered everywhere is given
 * half the wait to clear, and is then left for Playwright to refuse.
 */
export async function clickControl(
  control: ElementHandle,
  options: { readonly timeout: number; readonly trial?: boolean },
): Promise<void> {
  const deadline = Date.now() + options.timeout;
  const left = (): number => Math.max(1, deadline - Date.now());
  const searchUntil = Date.now() + options.timeout / 2;
  let position: ClickPoint | undefined;
  for (let attempt = 0; Date.now() < searchUntil; attempt++) {
    const found = await withinTime(
      control.evaluate(FIND_CLICK_POINT, SCROLLS[attempt % SCROLLS.length]!),
      Math.max(1, searchUntil - Date.now()),
      // The control is gone or its page is not answering; the click itself reports which.
    ).catch(() => 'center' as const);
    if (found) {
      if (found !== 'center') position = found;
      break;
    }
    if (attempt >= SCROLLS.length - 1) await delay(Math.min(COVER_POLL_MS, Math.max(0, searchUntil - Date.now())));
  }
  await control.click({
    timeout: left(),
    ...(options.trial ? { trial: true } : {}),
    ...(position ? { position } : {}),
  });
}

/** Playwright's own words for a click held back because another element would have received it. */
export function clickWasCovered(message: string): boolean {
  return /intercepts pointer events/iu.test(message);
}
