import { setTimeout as delay } from 'node:timers/promises';

import { errors, type ElementHandle } from 'playwright-core';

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
 * land on anything inside the control, or inside the button or link it is part of, as Playwright allows; another point,
 * and any point of a label, must not land on a control nested in it.
 * Points are from the padding edge with whole-pixel borders, which is how Playwright reads `position`.
 */
const FIND_CLICK_POINT_SOURCE = `(el, scrollTo) => {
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
  if (!el.matches('label') && lands(middle.x + middle.width / 2, middle.y + middle.height / 2, true)) return 'center';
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
 * Sites draw their own box over a radio or checkbox, or shrink it to nothing, and people press its label. A label
 * inside another button or link would press that too.
 */
const FIND_LABEL = new Function(
  'el',
  `const find = ${FIND_CLICK_POINT_SOURCE};
  if (!el.matches('input[type=radio], input[type=checkbox]') || find(el, 'nearest')) return null;
  const labels = [...el.labels].filter((label) => label.getClientRects().length && !label.closest('a[href], button, [role=button], [role=link]'));
  return labels.find((label) => find(label, 'nearest')) || labels[0] || null;`,
) as (el: unknown) => unknown;

/** What to press for a control: the control, or the label standing in for it. A label is the caller's to dispose. */
export async function pressedPart(
  control: ElementHandle,
  timeout: number,
): Promise<{ part: ElementHandle; label?: ElementHandle }> {
  const found = await withinTime(
    control.evaluateHandle(FIND_LABEL),
    timeout,
    () => new errors.TimeoutError('Timed out locating the control.'),
  );
  const label = found.asElement();
  if (label) return { part: label, label };
  await found.dispose();
  return { part: control };
}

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
export async function prepareClick(control: ElementHandle, timeout: number): Promise<void> {
  const deadline = Date.now() + timeout;
  const left = () => Math.max(1, deadline - Date.now());
  const { part, label } = await pressedPart(control, left());
  try {
    await part.waitForElementState('visible', { timeout: left() });
    await control.waitForElementState('enabled', { timeout: left() });
    if (!(await exposedPoint(part, deadline)))
      throw new errors.TimeoutError('Another element intercepts pointer events.');
    await part.waitForElementState('stable', { timeout: left() });
  } finally {
    await label?.dispose();
  }
}

/** Aim away from a covered centre, leaving at least half of the wait for
 * Playwright's final actionability and hit-target checks. */
export async function clickControl(control: ElementHandle, options: { readonly timeout: number }): Promise<void> {
  const start = Date.now();
  // If positioning fails, let Playwright perform its usual centre hit test
  // and report a detached handle or an unresponsive page itself.
  const { part, label } = await pressedPart(control, options.timeout / 4).catch(() => ({
    part: control,
    label: undefined,
  }));
  try {
    const point = await exposedPoint(part, start + options.timeout / 2).catch(() => null);
    if (label) {
      // Playwright would press a link inside the label as the label itself, and a disabled input's label is not disabled.
      if (!point) throw new errors.TimeoutError('Another element intercepts pointer events.');
      await control.waitForElementState('enabled', { timeout: Math.max(1, start + options.timeout - Date.now()) });
    }
    await part.click({
      timeout: Math.max(1, start + options.timeout - Date.now()),
      ...(point && point !== 'center' ? { position: point } : {}),
    });
  } finally {
    await label?.dispose().catch(() => undefined);
  }
}

/** Playwright's own words for a click held back because another element would have received it. */
export function clickWasCovered(message: string): boolean {
  return /intercepts pointer events/iu.test(message);
}
