import { randomUUID } from 'node:crypto';

import type { CDPSession, ElementHandle } from 'playwright-core';

import type { ClickPoint } from './click.js';

export type ApprovedInput =
  { readonly kind: 'click'; readonly position?: ClickPoint } | { readonly kind: 'key'; readonly key: string };

const events = {
  click: ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'],
  key: ['keydown', 'keypress', 'keyup', 'click'],
};

/** Install in Chrome's isolated world before the site's first script. This
 * lets the host reject a stale input even when the site commits on a window
 * capture listener. A late-attached popup must wait for a protected document. */
export async function installApprovedInput(session: CDPSession, worldName: string): Promise<void> {
  await session.send('Page.addScriptToEvaluateOnNewDocument', {
    worldName,
    source: `(() => {
      if (globalThis.gwsEaInputGuard) return;
      const probe = '${randomUUID()}';
      const input = globalThis.gwsEaInputGuard = {
        active: null,
        // document.open() clears listeners without replacing the global.
        // Each check needs a fresh event. preventDefault persists on a reused event.
        ready: () => !window.dispatchEvent(new Event(probe, {cancelable:true}))
      };
      window.addEventListener(probe, event => {
        event.stopImmediatePropagation();
        event.preventDefault();
      }, true);
      const capture = event => { if (event.isTrusted) input.active?.(event); };
      for (const type of ${JSON.stringify([...new Set([...events.click, ...events.key])])})
        window.addEventListener(type, capture, {capture:true,passive:false});
    })()`,
  });
}

/** Executed only in the host's isolated world. The page never sees the
 * binding or the guard's result. The first event that no longer matches
 * blocks the rest of the sequence. A partial dispatch has an unknown effect.
 * No page-script callback runs between the last check and event propagation. */
export const ARM_INPUT_SOURCE = String.raw`
  const input = globalThis.gwsEaInputGuard;
  if (!input?.ready() || input.active) return null;
  const node = this;
  const types = key ? ${JSON.stringify(events.key)} : ${JSON.stringify(events.click)};
  const expectedKey = key && key.split('+').at(-1);
  const sameKey = event => event.key === (expectedKey === 'Space' ? ' ' : expectedKey);
  // Chrome toggles checkboxes and switches radio groups before dispatching
  // click. Derive that one expected change from the original, verified DOM.
  const afterClick = node instanceof HTMLInputElement && (node.type === 'checkbox' || node.type === 'radio')
    ? readAction(node, true) : expected;
  const matches = (event) => {
    if (formFor(node) !== form || !node.isConnected) return false;
    if (event && !event.composedPath().includes(node)) return false;
    if (key && !event && node.getRootNode().activeElement !== node) return false;
    const current = readAction(node);
    const reviewed = event?.type === 'click' ? afterClick : expected;
    return current && !current.payment && JSON.stringify(current) === JSON.stringify(reviewed) && Date.now() < deadline;
  };
  if (!matches()) return null;
  let state = 'armed';
  const guard = event => {
    if (!types.includes(event.type)) return;
    try {
      if (state !== 'blocked' && state !== 'partial' && matches(event)) {
        if (key) {
          if (event.key === 'Shift' && key.startsWith('Shift+')) return;
          if (state === 'armed' && event.type === 'keydown' && sameKey(event)) { state = 'pressed'; return; }
          if (state === 'pressed' && event.type === 'keypress' && sameKey(event)) return;
          if (state === 'pressed' && event.type === 'keyup' && sameKey(event)) { state = 'released'; return; }
          if (event.type === 'click' && (state === 'pressed' || state === 'released')) return;
        } else if (event.button === 0) {
          if (state === 'armed' && event.type === 'pointerdown') { state = 'pressed'; return; }
          if (state === 'pressed' && event.type === 'mousedown') return;
          if (state === 'pressed' && event.type === 'pointerup') { state = 'released'; return; }
          if (state === 'released' && event.type === 'mouseup') return;
          if (state === 'released' && event.type === 'click') { state = 'clicked'; return; }
        }
      }
    } catch { /* A document the guard cannot read must not receive input. */ }
    state = state === 'armed' || state === 'blocked' ? 'blocked' : 'partial';
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  const remove = () => { if (input.active === guard) input.active = null; };
  input.active = guard;
  // Also clean up after a host crash or loss of the debugger connection.
  const timer = setTimeout(remove, Math.max(0, deadline - Date.now()) + 5000);
  return () => {
    clearTimeout(timer);
    remove();
    if (state === 'blocked') return 'changed';
    if (key ? state === 'released' : state === 'clicked') return 'activated';
    return 'uncertain';
  };
`;

export type InputOutcome = 'activated' | 'changed' | 'uncertain';

/** A missing acknowledgement could mean that the site navigated in response.
 * Never send another input to find out. */
export async function dispatchGuardedInput(
  session: CDPSession,
  guard: string,
  handle: ElementHandle,
  input: ApprovedInput,
  deadline: number,
): Promise<InputOutcome> {
  const timeout = deadline - Date.now();
  if (timeout > 0) {
    const options = { timeout, noWaitAfter: true };
    const send =
      input.kind === 'key' ? handle.press(input.key, options) : handle.click({ ...options, position: input.position });
    // A Playwright error can follow input. Only the guard can distinguish
    // total rejection from a partial or complete sequence.
    await send.catch(() => undefined);
  }
  const receipt = await session
    .send('Runtime.callFunctionOn', {
      objectId: guard,
      functionDeclaration: 'function() {return this();}',
      returnByValue: true,
    })
    .catch(() => undefined);
  if (!(timeout > 0)) return 'changed';
  const value: unknown = receipt?.result.value;
  return value === 'activated' || value === 'changed' ? value : 'uncertain';
}
