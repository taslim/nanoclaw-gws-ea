import { randomUUID } from 'node:crypto';

import type { BrowserContext, CDPSession, ElementHandle, Page } from 'playwright-core';

import { isRecord } from '../../gws-ea/validation.js';
import type { ClickPoint } from './click.js';
import {
  bounded,
  frameTreeFrames,
  openTargetSessions,
  PROTOCOL_READ_TIMEOUT_MS,
  withinTime,
  type FrameTreeNode,
} from './page-targets.js';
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

const inputEvents = [...new Set([...events.click, ...events.key])];
const activationEvents = inputEvents.filter((name) => name !== 'pointermove');
const recipientReady = `gws-ea-ready-${randomUUID()}`;
const recipientProbe = `gws-ea-recipient-${randomUUID()}`;

/** Playwright installs this before site scripts even in out-of-process frames,
 * where a CDP session may attach too late to beat a window capture listener.
 * The bridge can only veto input. Authority and the binding stay isolated. */
export async function installRecipientProbe(context: BrowserContext): Promise<void> {
  await context.addInitScript(`(() => {
    const dispatch = window.dispatchEvent.bind(window);
    const EventClass = Event;
    const prevent = Function.prototype.call.bind(Event.prototype.preventDefault);
    const stop = Function.prototype.call.bind(Event.prototype.stopImmediatePropagation);
    window.addEventListener('${recipientReady}', event => {
      stop(event);
      prevent(event);
    }, true);
    const capture = event => {
      if (event.isTrusted && !dispatch(new EventClass('${recipientProbe}', {cancelable:true}))) {
        prevent(event);
        stop(event);
      }
    };
    for (const type of ${JSON.stringify(activationEvents)})
      window.addEventListener(type, capture, {capture:true, passive:false});
  })()`);
}

interface InputRecipient {
  readonly page: Page;
  readonly worldName: string;
  readonly token: string;
}

/** Shield the other documents for just this gesture. Native input is routed
 * after the host's last authority read, so even a freshly verified hit test
 * cannot prevent a sibling document from stealing the release or focus. */
async function withInputRecipient(
  { page, worldName, token }: InputRecipient,
  deadline: number,
  dispatch: (unchanged: () => boolean) => Promise<void>,
): Promise<void> {
  const remaining = () => Math.max(1, Math.min(PROTOCOL_READ_TIMEOUT_MS, deadline - Date.now()));
  if (!(Date.now() < deadline)) return;
  let changed = false;
  const invalidate = () => {
    changed = true;
  };
  page.on('frameattached', invalidate);
  page.on('framenavigated', invalidate);
  page.on('framedetached', invalidate);
  const sessions = await openTargetSessions(page, () => false, AbortSignal.timeout(remaining())).catch(() => undefined);
  const run = (session: CDPSession, source: string, timeout: number) =>
    bounded(
      session.send('Page.addScriptToEvaluateOnNewDocument', { worldName, runImmediately: true, source }),
      timeout,
    );
  try {
    if (!sessions || changed || !(Date.now() < deadline)) return;
    const armed = await Promise.allSettled(
      [...sessions.values()].map(async (session) => {
        session.on('Page.documentOpened', invalidate);
        await bounded(session.send('Page.enable'), remaining());
        if (changed || !(Date.now() < deadline)) return invalidate();
        await run(
          session,
          `(() => {
        if (globalThis.gwsEaInputGuard?.active?.token === '${token}') return;
        const block = event => { event.preventDefault(); event.stopImmediatePropagation(); };
        const remove = () => {
          clearTimeout(timer);
          window.removeEventListener('${recipientProbe}', block, true);
          delete globalThis['${token}'];
        };
        const timer = setTimeout(remove, Math.max(0, ${deadline} - Date.now()) + 5000);
        globalThis['${token}'] = remove;
        window.addEventListener('${recipientProbe}', block, true);
      })()`,
          remaining(),
        );
        // A document.open() before attachment erases the document-start
        // bridge. A new isolated veto alone cannot intercept native events.
        const { frameTree } = await bounded(session.send('Page.getFrameTree'), remaining());
        return Promise.all(
          frameTreeFrames(frameTree).map(async ({ id }) => {
            if (!(Date.now() < deadline)) return false;
            const { executionContextId } = await bounded(
              session.send('Page.createIsolatedWorld', { frameId: id, worldName }),
              remaining(),
            );
            if (!(Date.now() < deadline)) return false;
            const proof = await bounded(
              session.send('Runtime.evaluate', {
                contextId: executionContextId,
                expression: `globalThis.gwsEaInputGuard?.active?.token === '${token}' ||
                (typeof globalThis['${token}'] === 'function' &&
                  !window.dispatchEvent(new Event('${recipientReady}', {cancelable:true})))`,
                returnByValue: true,
              }),
              remaining(),
            );
            return !proof.exceptionDetails && proof.result.value === true;
          }),
        );
      }),
    );
    const verified = armed.flatMap((r) => (r.status === 'fulfilled' && r.value ? r.value : [false]));
    if (changed || !(Date.now() < deadline) || verified.length !== page.frames().length || !verified.every(Boolean))
      return;
    await dispatch(() => !changed);
  } finally {
    page.off('frameattached', invalidate);
    page.off('framenavigated', invalidate);
    page.off('framedetached', invalidate);
    if (sessions)
      await Promise.all(
        [...sessions.values()].map(async (session) => {
          session.off('Page.documentOpened', invalidate);
          await run(session, `globalThis['${token}']?.()`, PROTOCOL_READ_TIMEOUT_MS).catch(() => undefined);
          await bounded(session.detach()).catch(() => undefined);
        }),
      );
  }
}

type FrameTransform = readonly [number, number, number, number, number, number];

/** Chrome reports each content quad in the target's viewport, including the
 * transforms of all its ancestors. Map the unit square to that quad so a
 * child's CSS pixels can be projected without guessing borders or scale. */
export async function frameContentTransform(session: CDPSession, backendNodeId: number): Promise<FrameTransform> {
  const {
    model: { content },
  } = await session.send('DOM.getBoxModel', { backendNodeId });
  const [x, y, rightX, rightY, farX, farY, bottomX, bottomY] = content;
  const [a, b, c, d] = [rightX - x, rightY - y, bottomX - x, bottomY - y];
  // Perspective can turn a rectangle into a non-parallelogram. Refuse
  // non-affine or collapsed frames even at review, before offering a grant.
  if (
    content.length !== 8 ||
    !content.every(Number.isFinite) ||
    Math.abs(a * d - b * c) < 1 ||
    Math.hypot(x + a + c - farX, y + b + d - farY) > 0.01
  )
    throw new Error('Cannot verify the input frame geometry.');
  return [a, b, c, d, x, y];
}

export async function inputFrameTransforms(
  session: CDPSession,
  tree: FrameTreeNode,
  frameId: string,
): Promise<FrameTransform[]> {
  if (frameId === tree.frame.id) return [];
  const frames = frameTreeFrames(tree);
  const path: string[] = [];
  while (frameId !== tree.frame.id) {
    const parent = frames.find((frame) => frame.id === frameId)?.parentId;
    if (!parent || path.includes(frameId)) throw new Error('Missing input frame ancestor.');
    path.push(frameId);
    frameId = parent;
  }
  return Promise.all(
    path.map(async (id) => {
      const { backendNodeId } = await session.send('DOM.getFrameOwner', { frameId: id });
      return frameContentTransform(session, backendNodeId);
    }),
  );
}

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
      for (const type of ${JSON.stringify(inputEvents)})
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
  // Keep the actual hit-tested point. CDP expects viewport coordinates
  // in the main frame, even when the approved control is inside an iframe.
  const hit = (target, x, y) => {
    const found = target.getRootNode().elementFromPoint(x, y);
    return found && target.contains(found);
  };
  const point = (frames, position) => {
    let aim = hover;
    if (position) {
      // prepareClick found a spot away from a covered centre. Its offset
      // starts at the control's padding edge in the child viewport.
      const box = node.getBoundingClientRect();
      const style = getComputedStyle(node);
      aim = {
        x:box.left + (parseInt(style.borderLeftWidth, 10) || 0) + position.x,
        y:box.top + (parseInt(style.borderTopWidth, 10) || 0) + position.y
      };
    }
    if (!aim) return null;
    let view = window;
    let target = node;
    const matrices = frames.map(frame => new DOMMatrixReadOnly(frame));
    const {x, y} = matrices.length
      ? matrices[0].transformPoint({x:aim.x / view.innerWidth, y:aim.y / view.innerHeight})
      : aim;
    // Project the same point back into each containing document. A sibling
    // overlay in any of them must still veto the press or release.
    for (const matrix of matrices) {
      const local = matrix.inverse().transformPoint({x, y});
      if (!hit(target, local.x * view.innerWidth, local.y * view.innerHeight)) return null;
      target = view.frameElement;
      if (!target) return null;
      view = view.parent;
    }
    return view === view.top && hit(target, x, y) ? {x, y} : null;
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
  guard.token = token;
  input.active = guard;
  // Also clean up after a host crash or loss of the debugger connection.
  const timer = setTimeout(remove, Math.max(0, deadline - Date.now()) + 5000);
  return (phase, frames, position) => {
    if (phase !== 'finish') {
      const required = phase === 'hover' || phase === 'press' ? 'armed' : 'pressed';
      if (input.active !== guard || state !== required || !matches()) return null;
      // Chrome suppresses keypress when the page cancels keydown. Preserve
      // that behavior when dispatching the character as a separate command.
      if (phase === 'character' && keyDown.defaultPrevented) return 'skip';
      return key ? true : point(frames, position);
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
const clickPhases = ['hover', 'press', 'release'] as const;
const keyPhases = ['press', 'character', 'release'] as const;
type InputPhase = (typeof clickPhases)[number] | (typeof keyPhases)[number];

/** A Playwright click can queue the release before the press handler has run.
 * Use separate native commands so the isolated guard can veto each step.
 * No synthetic release on failure. It could activate the replacement page. */
export async function dispatchGuardedInput({
  session,
  guard,
  recipient,
  handle,
  input,
  deadline,
  stillAuthorized,
  frameTransforms,
}: {
  readonly session: CDPSession;
  readonly guard: string;
  readonly recipient: InputRecipient;
  readonly handle: ElementHandle;
  readonly input: ApprovedInput;
  readonly deadline: number;
  readonly stillAuthorized: () => Promise<boolean>;
  readonly frameTransforms: () => Promise<FrameTransform[]>;
}): Promise<InputOutcome> {
  const check = async (phase: InputPhase | 'finish'): Promise<unknown> => {
    const position = phase === 'hover' && input.kind === 'click' ? input.position : undefined;
    if (phase === 'hover' && !position) return 'center';
    const frames = phase !== 'finish' && input.kind === 'click' ? await frameTransforms() : [];
    const response = await session.send('Runtime.callFunctionOn', {
      objectId: guard,
      functionDeclaration: 'function(phase, frames, position) {return this(phase, frames, position);}',
      arguments: [{ value: phase }, { value: frames }, { value: position ?? null }],
      returnByValue: true,
    });
    return response.exceptionDetails ? undefined : response.result.value;
  };
  let lastSent: InputPhase | undefined;
  const remaining = () => Math.max(1, deadline - Date.now());
  const dispatch = async (unchanged: () => boolean) => {
    for (const phase of input.kind === 'key' ? keyPhases : clickPhases) {
      if (!(Date.now() < deadline)) return;
      const permit = await withinTime(check(phase), remaining());
      if (!permit || !(Date.now() < deadline)) return;
      // A takeover can commit while Chrome is checking the document. Read
      // authority last, then enqueue this command without another await.
      // After a press, withholding the release leaves the outcome uncertain.
      if (!(await withinTime(stillAuthorized(), remaining())) || !unchanged() || !(Date.now() < deadline)) return;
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
        lastSent = phase;
        await withinTime(session.send('Input.dispatchKeyEvent', params), remaining());
      } else {
        if (phase === 'hover' && permit === 'center') {
          await handle.hover({ timeout: remaining() });
          continue;
        }
        if (!isRecord(permit) || typeof permit.x !== 'number' || typeof permit.y !== 'number') return;
        if (phase === 'hover') {
          await withinTime(
            session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: permit.x, y: permit.y }),
            remaining(),
          );
          continue;
        }
        lastSent = phase;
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
  await withInputRecipient(recipient, deadline, dispatch).catch(() => undefined);
  const receipt = await bounded(check('finish')).catch(() => undefined);
  if (!lastSent || receipt === 'changed') return 'changed';
  // A principal's own release can complete the renderer's event sequence.
  // Only credit a complete sequence to the worker if it sent the release.
  return lastSent === 'release' && receipt === 'activated' ? 'activated' : 'uncertain';
}
