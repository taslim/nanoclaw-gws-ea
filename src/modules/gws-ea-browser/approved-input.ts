import { randomUUID } from 'node:crypto';

import type { CDPSession, ElementHandle } from 'playwright-core';

import { isRecord } from '../../gws-ea/validation.js';
import type { ClickPoint } from './click.js';
import { bounded, withinTime } from './page-targets.js';
import { buildKeyEventParams, CDP_MODIFIER_SHIFT, resolveKeyDescriptor } from './vendor/input-model.js';

export type ApprovedInput =
  { readonly kind: 'click'; readonly position?: ClickPoint } | { readonly kind: 'key'; readonly key: string };

export function isApprovedActivationKey(key: string | undefined): boolean {
  return key !== undefined && /^(?:Shift\+)?(?:Enter|Space)$/u.test(key);
}

const events = {
  click: ['pointermove', 'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'],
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
  const sameKey = event => event.key === (expectedKey === 'Space' ? ' ' : expectedKey)
    && event.shiftKey === key.startsWith('Shift+') && !event.altKey && !event.ctrlKey && !event.metaKey;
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
  let hover;
  let keyDown;
  // Keep Playwright's actual hit-tested point. CDP expects viewport coordinates
  // in the main frame, even when the approved control is inside an iframe.
  const point = () => {
    if (!hover) return null;
    let {x, y} = hover;
    let target = node;
    for (let view = window; ; view = view.parent) {
      const hit = target.getRootNode().elementFromPoint(x, y);
      if (!hit || !target.contains(hit)) return null;
      if (view === view.top) return {x, y};
      target = view.frameElement;
      if (!target) return null;
      const box = target.getBoundingClientRect();
      const style = view.parent.getComputedStyle(target);
      x += box.left + target.clientLeft + parseFloat(style.paddingLeft);
      y += box.top + target.clientTop + parseFloat(style.paddingTop);
    }
  };
  const guard = event => {
    if (!types.includes(event.type)) return;
    if (event.type === 'pointermove') {
      if (state === 'armed') hover = event.composedPath().includes(node) ? {x:event.clientX, y:event.clientY} : null;
      return;
    }
    try {
      if (state !== 'blocked' && state !== 'partial' && matches(event)) {
        if (key) {
          if (state === 'armed' && event.type === 'keydown' && sameKey(event)) {
            keyDown = event;
            state = 'pressed';
            return;
          }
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
  // A document.open() erases window listeners without destroying this world.
  // Stop compatibility events that Chrome may emit within the same dispatch.
  // Never reinstall the probe or authorize this replacement document.
  const block = event => {
    if (!event.isTrusted) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  const observer = new MutationObserver(() => {
    if (input.ready()) return;
    for (const type of types) window.addEventListener(type, block, {capture:true, passive:false});
  });
  observer.observe(document, {childList:true});
  const remove = () => {
    observer.disconnect();
    for (const type of types) window.removeEventListener(type, block, true);
    if (input.active === guard) input.active = null;
  };
  input.active = guard;
  // Also clean up after a host crash or loss of the debugger connection.
  const timer = setTimeout(remove, Math.max(0, deadline - Date.now()) + 5000);
  return phase => {
    if (phase !== 'finish') {
      if (input.active !== guard || state !== (phase === 'press' ? 'armed' : 'pressed') || !matches()) return null;
      // Chrome suppresses keypress when the page cancels keydown. Preserve
      // that behavior when dispatching the character as a separate command.
      if (phase === 'character' && keyDown.defaultPrevented) return 'skip';
      return key ? true : point();
    }
    clearTimeout(timer);
    const intact = input.active === guard && input.ready();
    remove();
    if (!intact) return 'uncertain';
    if (state === 'blocked') return 'changed';
    if (key ? state === 'released' : state === 'clicked') return 'activated';
    return 'uncertain';
  };
`;

export type InputOutcome = 'activated' | 'changed' | 'uncertain';
const clickPhases = ['press', 'release'] as const;
const keyPhases = ['press', 'character', 'release'] as const;

/** A Playwright click can queue the release before the press handler has run.
 * Use separate native commands so the isolated guard can veto each step.
 * No synthetic release on failure. It could activate the replacement page. */
export async function dispatchGuardedInput(
  session: CDPSession,
  guard: string,
  handle: ElementHandle,
  input: ApprovedInput,
  deadline: number,
  stillAuthorized: () => Promise<boolean>,
): Promise<InputOutcome> {
  const check = async (phase: (typeof keyPhases)[number] | 'finish'): Promise<unknown> => {
    const response = await session.send('Runtime.callFunctionOn', {
      objectId: guard,
      functionDeclaration: 'function(phase) {return this(phase);}',
      arguments: [{ value: phase }],
      returnByValue: true,
    });
    return response.exceptionDetails ? undefined : response.result.value;
  };
  let fallback: InputOutcome = 'changed';
  const remaining = () => Math.max(1, deadline - Date.now());
  const dispatch = async () => {
    const timeout = deadline - Date.now();
    if (!(timeout > 0)) return;
    if (input.kind === 'click') await handle.hover({ position: input.position, timeout });
    for (const phase of input.kind === 'key' ? keyPhases : clickPhases) {
      if (!(Date.now() < deadline) || !(await withinTime(stillAuthorized(), remaining()))) return;
      const permit = await withinTime(check(phase), remaining());
      if (!permit || !(Date.now() < deadline)) return;
      const down = phase === 'press';
      if (input.kind === 'key') {
        if (phase === 'character' && permit === 'skip') continue;
        if (permit !== true || !isApprovedActivationKey(input.key)) return;
        const keyboard = resolveKeyDescriptor(input.key.split('+').at(-1));
        if (!keyboard) return;
        const modifiers = input.key.startsWith('Shift+') ? CDP_MODIFIER_SHIFT : 0;
        const params = buildKeyEventParams(
          down ? 'rawKeyDown' : phase === 'character' ? 'char' : 'keyUp',
          keyboard,
          modifiers,
        );
        fallback = 'uncertain';
        await withinTime(session.send('Input.dispatchKeyEvent', params), remaining());
      } else {
        if (!isRecord(permit) || typeof permit.x !== 'number' || typeof permit.y !== 'number') return;
        fallback = 'uncertain';
        await withinTime(
          session.send('Input.dispatchMouseEvent', {
            type: down ? 'mousePressed' : 'mouseReleased',
            x: permit.x,
            y: permit.y,
            button: 'left',
            buttons: down ? 1 : 0,
            clickCount: 1,
          }),
          remaining(),
        );
      }
    }
  };
  await dispatch().catch(() => undefined);
  const receipt = await bounded(check('finish')).catch(() => undefined);
  if (fallback === 'changed') return 'changed';
  return receipt === 'activated' || receipt === 'changed' ? receipt : 'uncertain';
}
