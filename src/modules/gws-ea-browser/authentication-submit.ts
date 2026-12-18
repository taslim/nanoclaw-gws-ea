import { randomUUID } from 'node:crypto';
import { selectors, type BrowserContext, type CDPSession, type ElementHandle, type Frame } from 'playwright-core';

import {
  ARM_INPUT_SOURCE,
  dispatchGuardedInput,
  frameContentTransform,
  inputFrameTransforms,
  installRecipientProbe,
  type ApprovedInput,
  type InputOutcome,
} from './approved-input.js';
import { isRecord } from '../../gws-ea/validation.js';
import { FIND_CLICK_POINT_SOURCE, type ClickPoint } from './click.js';
import { attachFrameTarget, bounded, frameTreeFrames, type FrameTreeNode } from './page-targets.js';

const exactNodeRootsSource = String.raw`
  const exactNodeRoots = (doc = document) => {
    const roots = [doc];
    for (let index = 0; index < roots.length; index++)
      for (const element of roots[index].querySelectorAll('*')) if (element.shadowRoot) roots.push(element.shadowRoot);
    return roots;
  };`;

/**
 * Shared isolated-world root-match + WeakSet event filter for exact-node handoffs (`arm()`).
 * Slotted light-DOM elements cross both `document` and enclosing `<slot>` shadow roots during capture even with
 * `composed: false`; requiring `event.target.getRootNode() === event.currentTarget` and deduplicating each Event
 * instance eliminates slotted double-fire while still failing closed on forged second dispatches.
 */
export const EXACT_NODE_HANDOFF_SOURCE = String.raw`
  ${exactNodeRootsSource}
  const exactNodeFilter = () => {
    const seen = new WeakSet();
    return (event) => {
      if (seen.has(event)) return false;
      if (!(event.target instanceof Node) || event.target.getRootNode() !== event.currentTarget) return false;
      seen.add(event);
      return true;
    };
  };
`;

export const nativeWorldName = 'gws-ea-native-authentication';
// Unlike ElementHandle.evaluate/dispatchEvent, a contentScript selector runs in
// Playwright's isolated utility world. The selector receives the exact handle as
// its root; its only input is an unpredictable host event name, never JavaScript.
const selectorSource = `(() => {
    const query = (root, eventName) => {
      if (!/^gws-ea-auth-[a-f0-9-]{36}$/.test(eventName)) return null;
      EventTarget.prototype.dispatchEvent.call(root, new Event(eventName, {
        bubbles: false, composed: false, cancelable: false
      }));
      return root;
    };
    return { query, queryAll: (root, eventName) => {
      const result = query(root, eventName);
      return result ? [result] : [];
    }};
  })()`;
const contextSelectors = new WeakMap<BrowserContext, Promise<string>>();
let latestRegisteredSelector: Promise<string> | undefined;

/** CDP default contexts need registration after connecting, before creating pages. */
export async function prepareAuthenticationIsolation(
  context: BrowserContext,
  inheritsRegisteredSelectors = false,
): Promise<void> {
  let registered = contextSelectors.get(context);
  if (!registered) {
    if (inheritsRegisteredSelectors && latestRegisteredSelector) registered = latestRegisteredSelector;
    else {
      const name = `gws-ea-native-authentication-${randomUUID()}`;
      registered = selectors.register(name, selectorSource, { contentScript: true }).then(() => name);
      latestRegisteredSelector = registered;
    }
    registered = Promise.all([registered, installRecipientProbe(context)]).then(([selector]) => selector);
    contextSelectors.set(context, registered);
  }
  await registered;
}

export interface NativeFieldFacts {
  name: string;
  type: string;
  autocomplete: string;
  /** Neither can be changed by a fill: a read-only or disabled field only displays what the account already is. */
  readonly: boolean;
  disabled: boolean;
}
/** As the isolated world reads a credential-form node; `override` holds the submitter's own form attributes. */
export interface NativeCredentialFacts {
  origin: string;
  tag: string;
  id: string;
  name: string;
  type: string;
  autocomplete: string;
  /** `required` or `aria-required`. */
  required: boolean;
  /** Accessible or visible control label (excludes editable input values so fill validation stays stable). */
  label: string;
  /** Anchor destination when the bound node is an `<a>` link. */
  href: string;
  /** Whether a fill could change this node now; excluded from a binding's identity, like `required`. */
  readonly: boolean;
  disabled: boolean;
  override: { action: string; method: string; target: string } | null;
  form: { action: string; method: string; target: string; fields: NativeFieldFacts[] } | null;
}
interface NativeBinding<T> {
  frameId: string;
  loaderId: string;
  controlBackendNodeId: number;
  /** Null for a field or control outside any form: a JS-controlled, no-form flow. */
  formBackendNodeId: number | null;
  facts: T;
}
export type NativeCredentialBinding = NativeBinding<NativeCredentialFacts>;
interface NativeFrameTree {
  frame: { id: string; loaderId: string; url: string; urlFragment?: string };
  childFrames?: NativeFrameTree[];
}

// Native getters also avoid HTMLFormElement's named-control property clobbering.
const readControlSource = `
  const formFor = (control) => {
    const prototype = control instanceof HTMLButtonElement ? HTMLButtonElement.prototype
      : control instanceof HTMLInputElement ? HTMLInputElement.prototype : null;
    return prototype && Object.getOwnPropertyDescriptor(prototype, 'form').get.call(control);
  };
  const formProperty = (form, name) => Object.getOwnPropertyDescriptor(HTMLFormElement.prototype, name).get.call(form);
  const readCredentialNode = (node) => {
    const form = formFor(node);
    if (!node.isConnected || (form && !(form instanceof HTMLFormElement && form.isConnected))) return null;
    const overridden = ['formaction', 'formmethod', 'formtarget'].some(name => node.hasAttribute(name));
    return {
      origin: location.origin,
      tag: node.tagName, id: node.id || '', name: typeof node.name === 'string' ? node.name : '',
      type: typeof node.type === 'string' ? node.type : '', autocomplete: node.getAttribute('autocomplete') || '',
      required: node.required === true || node.getAttribute('aria-required') === 'true',
      label: (
        node.getAttribute('aria-label') ||
        (node instanceof HTMLInputElement
          ? (node.type === 'submit' || node.type === 'button' || node.type === 'reset' ? node.value : '')
          : (node.innerText || node.textContent || ''))
      ).trim(),
      href: node instanceof HTMLAnchorElement ? node.href : '',
      readonly: node.readOnly === true, disabled: node.matches(':disabled'),
      override: overridden ? { action: node.formAction, method: node.formMethod, target: node.formTarget } : null,
      form: form ? {
        action: formProperty(form, 'action'), method: formProperty(form, 'method'), target: formProperty(form, 'target'),
        fields: Array.from(formProperty(form, 'elements'), field => ({
          name: field.name || '', type: field.type || '', autocomplete: field.getAttribute('autocomplete') || '',
          readonly: field.readOnly === true, disabled: field.matches(':disabled')
        }))
      } : null
    };
  };`;

/**
 * Every native write and activation runs here: a CDP session on the frame's
 * own target, the bound document still loaded, and the bound nodes resolved
 * by backend identity into this module's isolated world, where page scripts
 * cannot reach the prototypes the operation calls. Any failure before the
 * operation runs refuses with `refused`; the operation owns its own errors.
 */
async function withBoundNodes<T>(
  frame: Frame,
  document: { readonly frameId: string; readonly loaderId: string },
  backendNodeIds: readonly number[],
  refused: T,
  operation: (session: CDPSession, objectIds: readonly string[], frameTree: FrameTreeNode) => Promise<T>,
): Promise<T> {
  let attached: Awaited<ReturnType<typeof attachFrameTarget>>;
  try {
    attached = await attachFrameTarget(frame);
    // eslint-disable-next-line no-catch-all/no-catch-all -- Renderer errors refuse the operation without exposing protocol prose.
  } catch (_error) {
    return refused;
  }
  if (!attached) return refused;
  const { session } = attached;
  const objectGroup = `gws-ea-auth-${randomUUID()}`;
  try {
    const objectIds: string[] = [];
    let tree: FrameTreeNode;
    try {
      tree = (await session.send('Page.getFrameTree')).frameTree;
      const selected = frameTreeFrames(tree).find((listed) => listed.id === document.frameId);
      if (!selected || selected.loaderId !== document.loaderId) return refused;
      const { executionContextId } = await session.send('Page.createIsolatedWorld', {
        frameId: document.frameId,
        worldName: nativeWorldName,
      });
      for (const backendNodeId of backendNodeIds) {
        const resolved = await session.send('DOM.resolveNode', { backendNodeId, executionContextId, objectGroup });
        if (!resolved.object.objectId) return refused;
        objectIds.push(resolved.object.objectId);
      }
      // eslint-disable-next-line no-catch-all/no-catch-all -- A vanished frame or node must refuse without exposing protocol prose.
    } catch (_error) {
      return refused;
    }
    return await operation(session, objectIds, tree);
  } finally {
    await session.send('Runtime.releaseObjectGroup', { objectGroup }).catch(() => undefined);
    await session.detach().catch(() => undefined);
  }
}

export type CredentialFillResult = 'filled' | 'not_inserted' | 'changed';
export type CredentialActivationResult = 'activated' | 'disabled' | 'changed' | 'uncertain';

export interface NativeCredentialGroup {
  readonly fields: readonly NativeCredentialBinding[];
  readonly control: NativeCredentialBinding;
}

/** Shared by the fill and the activation: the bound document, origin, nodes and facts, all unchanged. */
const credentialGroupSource = `
  ${readControlSource}
  // A controlled form enables its controls and marks them required as it fills: that does not change what the
  // group binds. A type does: a password field shown as text would put the value on screen.
  const shape = (facts) => JSON.stringify(facts, (key, value) =>
    key === 'readonly' || key === 'disabled' || key === 'required' ? undefined : value);
  const same = (left, right) => shape(left) === shape(right);
  const valueOf = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
  const bound = (control, expectedControl, expectedFields, form, fields) =>
    location.protocol === 'https:' && control.ownerDocument === document &&
    same(readCredentialNode(control), expectedControl) &&
    fields.length === expectedFields.length &&
    fields.every((field, index) => field instanceof HTMLInputElement && field.ownerDocument === document &&
      !field.matches(':disabled') && !field.readOnly && formFor(field) === form &&
      same(readCredentialNode(field), expectedFields[index]));
  const holds = (fields, values) => fields.every((field, index) => valueOf.get.call(field) === values[index]);`;
const credentialParameters = 'expectedControl, expectedFields, values, form, ...fields';

/** Resolved as `credentialNodes` orders them: the control, the shared form when there is one, then each field. */
function credentialArguments(group: NativeCredentialGroup, values: readonly string[], objects: readonly string[]) {
  const formless = group.fields[0].formBackendNodeId === null;
  let next = 1;
  const form = formless ? { value: null } : { objectId: objects[next++] };
  return [
    { value: group.control.facts },
    { value: group.fields.map((field) => field.facts) },
    { value: values },
    form,
    ...objects.slice(next).map((objectId) => ({ objectId })),
  ];
}

function credentialNodes(group: NativeCredentialGroup): number[] | undefined {
  const [first] = group.fields;
  if (
    !first ||
    group.fields.some(
      (field) =>
        field.frameId !== group.control.frameId ||
        field.loaderId !== group.control.loaderId ||
        field.formBackendNodeId !== first.formBackendNodeId ||
        field.facts.origin !== group.control.facts.origin,
    ) ||
    (group.control.formBackendNodeId !== null && group.control.formBackendNodeId !== first.formBackendNodeId)
  )
    return undefined;
  return [
    group.control.controlBackendNodeId,
    ...(first.formBackendNodeId === null ? [] : [first.formBackendNodeId]),
    ...group.fields.map((field) => field.controlBackendNodeId),
  ];
}

/**
 * Inserts one credential group atomically: every node, the document, origin
 * and form are revalidated and every value is set through the native setter
 * in one synchronous renderer call, before any page callback can run. Only
 * then are input and change events dispatched, so controlled (JS) forms see
 * the values; their callbacks may run arbitrary site code. Focus is
 * irrelevant throughout. `not_inserted` means nothing reached the page.
 */
export async function fillNativeCredentialGroup(
  frame: Frame,
  group: NativeCredentialGroup,
  values: readonly string[],
  assertActive: () => Promise<void>,
): Promise<CredentialFillResult> {
  const nodes = credentialNodes(group);
  if (!nodes || values.length !== group.fields.length) return 'not_inserted';
  return withBoundNodes(frame, group.control, nodes, 'not_inserted', async (session, objects) => {
    let started = false;
    try {
      await assertActive();
      started = true;
      const result = await session.send('Runtime.callFunctionOn', {
        objectId: objects[0],
        returnByValue: true,
        arguments: credentialArguments(group, values, objects),
        functionDeclaration: `function (${credentialParameters}) {
          ${credentialGroupSource}
          const intact = () => bound(this, expectedControl, expectedFields, form, fields);
          if (!intact()) return 'not_inserted';
          fields.forEach((field, index) => valueOf.set.call(field, values[index]));
          if (!holds(fields, values)) return 'changed';
          for (const field of fields) {
            EventTarget.prototype.dispatchEvent.call(field, new InputEvent('input', {
              bubbles: true, composed: true, inputType: 'insertReplacementText'
            }));
            EventTarget.prototype.dispatchEvent.call(field, new Event('change', { bubbles: true }));
          }
          return intact() && holds(fields, values) ? 'filled' : 'changed';
        }`,
      });
      const value: unknown = result.result.value;
      if (result.exceptionDetails) return 'changed';
      return value === 'filled' || value === 'not_inserted' || value === 'changed' ? value : 'changed';
      // eslint-disable-next-line no-catch-all/no-catch-all -- Never expose renderer exceptions, which may contain a credential value.
    } catch (_error) {
      // Once the call may have started, values may be in the page.
      return started ? 'changed' : 'not_inserted';
    }
  });
}

/**
 * Activates the bound control exactly once, by its own node and through the
 * isolated world's click, after revalidating the group and that every field
 * still holds its value. The consent engine made the form's choices before
 * (consent.ts). A native form submits natively; a JS-controlled or no-form
 * control runs its own handlers. `uncertain` means the click may have run;
 * `disabled` and `changed` mean it did not.
 */
export async function activateNativeCredentialControl(
  frame: Frame,
  group: NativeCredentialGroup,
  values: readonly string[],
  assertActive: () => Promise<void>,
): Promise<CredentialActivationResult> {
  const nodes = credentialNodes(group);
  if (!nodes || values.length !== group.fields.length) return 'changed';
  return withBoundNodes(frame, group.control, nodes, 'changed', async (session, objects) => {
    await assertActive();
    try {
      const result = await session.send('Runtime.callFunctionOn', {
        objectId: objects[0],
        returnByValue: true,
        arguments: credentialArguments(group, values, objects),
        functionDeclaration: `function (${credentialParameters}) {
          ${credentialGroupSource}
          if (!bound(this, expectedControl, expectedFields, form, fields) || !holds(fields, values)) return 'changed';
          if (this.matches(':disabled') || this.getAttribute('aria-disabled') === 'true') return 'disabled';
          // A native GET submission would carry the values in its address; one no page handler took over is cancelled.
          const address = (event) => {
            if (!form || event.target !== form) return;
            const method = event.submitter?.hasAttribute('formmethod')
              ? event.submitter.formMethod : formProperty(form, 'method');
            if (method === 'get') event.preventDefault();
          };
          addEventListener('submit', address);
          try {
            HTMLElement.prototype.click.call(this);
          } finally {
            removeEventListener('submit', address);
          }
          return 'activated';
        }`,
      });
      const value: unknown = result.result.value;
      if (result.exceptionDetails) return 'uncertain';
      return value === 'activated' || value === 'disabled' || value === 'changed' ? value : 'uncertain';
      // eslint-disable-next-line no-catch-all/no-catch-all -- The click may have run; never expose renderer prose.
    } catch (_error) {
      return 'uncertain';
    }
  });
}

/** A field beside a formless group, and what it holds compared with the account: never the value itself. */
export interface NativeDocumentField extends NativeFieldFacts {
  holds: 'empty' | 'account' | 'other';
}

/**
 * Every other field in a formless group's document, open shadow roots
 * included, as the isolated world reads it: with no form to bound it, the
 * site's own handler may read and send any of them with the group. The bound
 * nodes are left out. Each value is compared with the account there, an email
 * in any case, and only the comparison returns. Undefined when the bound
 * document or a node is gone.
 */
export async function readNativeDocumentFields(
  frame: Frame,
  group: Pick<NativeCredentialGroup, 'fields' | 'control'>,
  account: string,
): Promise<NativeDocumentField[] | undefined> {
  const bound = [group.control, ...group.fields];
  if (bound.some((node) => node.frameId !== group.control.frameId || node.loaderId !== group.control.loaderId))
    return undefined;
  return withBoundNodes<NativeDocumentField[] | undefined>(
    frame,
    group.control,
    bound.map((node) => node.controlBackendNodeId),
    undefined,
    async (session, objects) => {
      try {
        const result = await session.send('Runtime.callFunctionOn', {
          objectId: objects[0],
          returnByValue: true,
          arguments: [{ value: account }, ...objects.map((objectId) => ({ objectId }))],
          functionDeclaration: `function (account, ...bound) {
            if (bound.some((node) => node.ownerDocument !== document || !node.isConnected)) return null;
            const same = account.includes('@')
              ? (value) => value.toLowerCase() === account.toLowerCase()
              : (value) => value === account;
            const roots = [document];
            for (let index = 0; index < roots.length; index++)
              for (const node of roots[index].querySelectorAll('*'))
                if (node.shadowRoot) roots.push(node.shadowRoot);
            return roots.flatMap((root) => Array.from(root.querySelectorAll('input, select, textarea')))
              .filter((field) => !bound.includes(field))
              .map((field) => ({
                name: field.name || '', type: field.type || '', autocomplete: field.getAttribute('autocomplete') || '',
                readonly: field.readOnly === true, disabled: field.matches(':disabled'),
                holds: field.value === '' ? 'empty' : same(field.value) ? 'account' : 'other'
              }));
          }`,
        });
        const value: unknown = result.result.value;
        return !result.exceptionDetails && Array.isArray(value) ? (value as NativeDocumentField[]) : undefined;
        // eslint-disable-next-line no-catch-all/no-catch-all -- A vanished document refuses without exposing renderer prose.
      } catch (_error) {
        return undefined;
      }
    },
  );
}

function chosenFrame(tree: NativeFrameTree, frame: Frame, owner: Frame): NativeFrameTree | undefined {
  const path: string[] = [];
  let current: Frame | null = frame;
  while (current && current !== owner) {
    path.unshift(current.url());
    current = current.parentFrame();
  }
  // CDP splits fragments out of frame.url, Playwright includes them.
  const frameUrl = ({ frame: node }: NativeFrameTree) => node.url + (node.urlFragment ?? '');
  if (current !== owner || frameUrl(tree) !== owner.url()) return undefined;
  let candidates = [tree];
  for (const url of path)
    candidates = candidates.flatMap(
      (candidate) => candidate.childFrames?.filter((child) => frameUrl(child) === url) ?? [],
    );
  return candidates.length === 1 ? candidates[0] : undefined;
}

type NativeFacts = { action: NativeActionFacts; credential: NativeCredentialFacts; review: true };

/** Transfer exact DOM identity between public APIs without mutable DOM markers. */
async function inspectNativeNode<K extends keyof NativeFacts>(
  element: ElementHandle,
  frame: Frame,
  kind: K,
): Promise<NativeBinding<NativeFacts[K]> | undefined> {
  const registered = contextSelectors.get(frame.page().context());
  if (!registered) return undefined;
  const selectorName = await registered;
  let attached: Awaited<ReturnType<typeof attachFrameTarget>>;
  try {
    attached = await attachFrameTarget(frame);
    // eslint-disable-next-line no-catch-all/no-catch-all -- Protocol errors refuse authentication without exposing page prose.
  } catch (_error) {
    return undefined;
  }
  if (!attached) return undefined;
  const { session, owner } = attached;
  const eventName = `gws-ea-auth-${randomUUID()}`;
  let contextId: number | undefined;
  try {
    const { frameTree } = await session.send('Page.getFrameTree');
    const selected = chosenFrame(frameTree, frame, owner);
    if (!selected?.frame.loaderId || (await element.ownerFrame()) !== frame) return undefined;
    if (kind === 'action' && selected !== frameTree)
      await bounded(inputFrameTransforms(session, frameTree, selected.frame.id));
    const readNode =
      kind === 'action' ? readActionNode : kind === 'review' ? 'node => node.isConnected' : 'readCredentialNode';
    const isolated = await session.send('Page.createIsolatedWorld', {
      frameId: selected.frame.id,
      worldName: nativeWorldName,
    });
    contextId = isolated.executionContextId;
    await session.send('Runtime.evaluate', {
      contextId,
      expression: `(() => {
        ${readControlSource}
        ${EXACT_NODE_HANDOFF_SOURCE}
        const accept = exactNodeFilter();
        const slot = { count: 0, control: null, form: null, roots: exactNodeRoots() };
        slot.listener = event => {
          if (!accept(event)) return;
          slot.count++;
          slot.control = slot.count === 1 ? event.target : null;
          slot.form = slot.control && formFor(slot.control);
        };
        globalThis[${JSON.stringify(eventName)}] = slot;
        for (const root of slot.roots) root.addEventListener(${JSON.stringify(eventName)}, slot.listener, true);
      })()`,
    });
    const handed = await element.$(`${selectorName}=${eventName}`);
    await handed?.dispose();
    const factsResult = await session.send('Runtime.evaluate', {
      contextId,
      returnByValue: true,
      expression: `(() => {
        ${readControlSource}
        const slot = globalThis[${JSON.stringify(eventName)}];
        return slot.count === 1 && slot.control ? (${readNode})(slot.control) : null;
      })()`,
    });
    const facts = factsResult.result.value as NativeFacts[K] | null | undefined;
    if (factsResult.exceptionDetails || !facts) return undefined;
    const ids: Array<number | null> = [];
    for (const name of ['control', 'form'] as const) {
      const captured = await session.send('Runtime.evaluate', {
        contextId,
        objectGroup: eventName,
        expression: `globalThis[${JSON.stringify(eventName)}].${name}`,
      });
      if (name === 'form' && captured.result.subtype === 'null') {
        ids.push(null);
        continue;
      }
      if (!captured.result.objectId) return undefined;
      const { node } = await session.send('DOM.describeNode', { objectId: captured.result.objectId });
      ids.push(node.backendNodeId);
    }
    if (ids[0] === null) return undefined;
    return {
      frameId: selected.frame.id,
      loaderId: selected.frame.loaderId,
      controlBackendNodeId: ids[0],
      formBackendNodeId: ids[1],
      facts,
    };
    // eslint-disable-next-line no-catch-all/no-catch-all -- Protocol and selector errors must fail closed without leaking page prose.
  } catch (_error) {
    return undefined;
  } finally {
    if (contextId !== undefined)
      await session
        .send('Runtime.evaluate', {
          contextId,
          expression: `(() => {
          const slot = globalThis[${JSON.stringify(eventName)}];
          if (slot) for (const root of slot.roots) root.removeEventListener(${JSON.stringify(eventName)}, slot.listener, true);
          delete globalThis[${JSON.stringify(eventName)}];
        })()`,
        })
        .catch(() => undefined);
    await session.send('Runtime.releaseObjectGroup', { objectGroup: eventName }).catch(() => undefined);
    await session.detach().catch(() => undefined);
  }
}

/** The same exact-node handoff for a credential field or control, which may stand outside any form. */
export function inspectNativeCredentialControl(
  element: ElementHandle,
  frame: Frame,
): Promise<NativeCredentialBinding | undefined> {
  return inspectNativeNode(element, frame, 'credential');
}

// Both readers use the same precedence, but run independently in the page
// and in the isolated world. Never trust a name supplied by page overrides.
export const ACTION_LABEL_SOURCE = String.raw`node => {
  const labelled = (node.getAttribute('aria-labelledby') || '').split(/\s+/u)
    .map(id => id && node.getRootNode().getElementById(id)?.textContent?.trim()).filter(Boolean).join(' ');
  const visible = node instanceof HTMLInputElement
    ? (node.type === 'submit' || node.type === 'button' ? node.value : '')
    : (node.innerText || node.textContent);
  return [node.getAttribute('aria-label'), labelled, visible, node.getAttribute('title')]
    .map(value => (value || '').replace(/\s+/gu, ' ').trim()).find(Boolean) || '';
}`;

interface NativeActionFacts {
  /** Rendered terms live only for this inspection. Only the digest is persisted. */
  readonly document: string;
  readonly origin: string;
  readonly label: string;
  readonly tag: string;
  readonly id: string;
  readonly name: string;
  readonly type: string;
  readonly href: string;
  readonly action: string;
  readonly method: string;
  readonly target: string;
  readonly payment: boolean;
}

const readActionNode = String.raw`(node, predictClick = false) => {
  if (node.ownerDocument !== document || !globalThis.gwsEaInputGuard?.ready()) return null;
  const facts = readCredentialNode(node);
  if (!facts || facts.disabled || node.getAttribute('aria-disabled') === 'true' || !(node instanceof HTMLElement)) return null;
  const label = (${ACTION_LABEL_SOURCE})(node);
  ${exactNodeRootsSource}
  // Bind what each choice submits, including inherited fieldset and optgroup
  // disabling. Only read values on options, radios and checkboxes.
  const owner = formFor(node);
  const choice = field => {
    const identity = [field.type, field.name, field.form === owner, field.matches(':disabled')];
    if (field.tagName === 'SELECT')
      return [...identity, Array.from(field.selectedOptions, item => [item.index, item.label, item.value, item.matches(':disabled')])];
    let checked = field.checked;
    if (predictClick) {
      if (field === node) checked = node.type === 'radio' || !checked;
      else if (node.type === 'radio' && field.type === 'radio' && node.name && field.name === node.name &&
          field.getRootNode() === node.getRootNode() && field.form === owner) checked = false;
    }
    return [...identity, checked, field.value];
  };
  const hasPaymentField = root => {
    if (root.querySelector('input[autocomplete*="cc-" i],select[autocomplete*="cc-" i],iframe[title*="payment" i],iframe[title*="card number" i]')) return true;
    const cardField = /(?:card|cc)[_ -]?num|cvc|cvv/iu;
    return Array.from(root.querySelectorAll('input')).some(input => cardField.test(input.name) || cardField.test(input.id));
  };
  // Totals and terms are often outside the form. Bind the rendered document
  // and its enclosing same-origin documents, including history-only URL changes.
  // Never read free-text or password input values. A cross-origin boundary fails closed.
  // A ticking hold must not invalidate every review. Only elide a clock
  // with a countdown label, never event times, amounts or unlabelled numbers.
  const countdown = /\b(time (?:remaining|left)|(?:ends?|expires?) in)(\s*:?\s*)\d{1,3}:[0-5]\d(?::[0-5]\d)?(?=\s|$)/giu;
  const instrument = /[•*·x]{3,}\s*\d{4}|\b(?:visa|mastercard|amex|card)\s+(?:ending(?: in)?\s+)?\d{4}\b/iu;
  const paymentTerms = /\b(?:payment\s+(?:method|details)|pay\s+(?:now|with)|card\s+(?:ending|number|on file)|charge(?:d)?\s+(?:your|my|the)|credit card|debit card|auto[- ]?renew)\b/iu;
  // innerText stops at shadow boundaries. A range also covers bare text
  // directly under the root and display:contents wrappers without a box.
  const renderedTerms = (view, root) => {
    const walker = view.document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    const range = view.document.createRange();
    const parts = [];
    const fragments = [];
    let lastBlock;
    for (let text = walker.nextNode(); text; text = walker.nextNode()) {
      if (text.nodeType !== Node.TEXT_NODE) {
        if (text.tagName === 'BR') lastBlock = undefined;
        continue;
      }
      const parent = text.parentElement || root.host;
      if (parent.closest('script, style, textarea, input') || parent.isContentEditable) continue;
      range.selectNodeContents(text);
      if (!range.getClientRects().length || view.getComputedStyle(parent).visibility !== 'visible') continue;
      // Concatenate inline runs (Pay<b>ment</b>), keeping the word boundary
      // at a new paragraph or line break even when the HTML has no whitespace.
      let block = parent;
      while (block.parentElement && /^(?:inline.*|contents)$/.test(view.getComputedStyle(block).display))
        block = block.parentElement;
      fragments.push(text.data);
      if (block !== lastBlock) parts.push(text.data);
      else parts[parts.length - 1] += text.data;
      lastBlock = block;
    }
    // CSS can separate adjacent inline labels without a text space.
    // Check those boundaries for payment indicators too.
    if (fragments.length !== parts.length)
      paymentField ||= instrument.test(fragments.join(' ')) || paymentTerms.test(fragments.join(' '));
    return parts;
  };
  const documents = [];
  let paymentField = false;
  for (let view = window; ; view = view.parent) {
    const body = view.document.body;
    if (!body) return null;
    const choices = [];
    const rendered = [];
    for (const root of exactNodeRoots(view.document)) {
      // Keep Chrome’s fast layout-aware innerText for ordinary pages. Rich
      // text editors put the actual draft in text nodes, unlike input.value.
      if (root === view.document && !body.isContentEditable &&
          !body.querySelector('[contenteditable], textarea')) {
        rendered.push(body.innerText);
      } else {
        const parts = renderedTerms(view, root === view.document ? body : root);
        if (parts.length) rendered.push(parts.join(' '));
      }
      paymentField ||= hasPaymentField(root);
      for (const field of root.querySelectorAll('select, input[type=radio], input[type=checkbox]')) choices.push(choice(field));
    }
    const terms = rendered.map(part => part.replace(countdown, '$1$2[countdown]')).join('\n');
    documents.push([view.location.href, terms, choices]);
    if (view === view.top) break;
  }
  const text = documents.map(([, rendered]) => rendered).join('\n');
  // A brand name alone is common in presale or sponsorship copy. Look for
  // an actual payment field, an instrument, a charge or a paying action.
  const chargeAction = /\b(?:pay|paypal|purchase|subscribe|donate|buy now|place (?:your )?order|confirm (?:and )?payment)\b/iu;
  const payment = paymentField ||
    instrument.test(text) || paymentTerms.test(text) || chargeAction.test(label) || chargeAction.test(facts.label) ||
    chargeAction.test(node.innerText || '');
  return {document: JSON.stringify(documents), origin: globalThis.origin, label, tag: facts.tag.toLowerCase(), id: facts.id, name: facts.name,
    type: facts.type, href: facts.href, action: facts.override?.action || facts.form?.action || '',
    method: facts.override?.method || facts.form?.method || '', target: facts.override?.target || facts.form?.target || '', payment};
}`;

/** Inspect an approval target using the same exact node handoff as a credential action. */
export async function inspectNativeActionControl(element: ElementHandle): Promise<NativeActionBinding | undefined> {
  const frame = await element.ownerFrame().catch(() => null);
  return frame ? inspectNativeNode(element, frame, 'action') : undefined;
}

export type NativeActionBinding = NativeBinding<NativeActionFacts>;

interface ReviewTarget {
  readonly binding?: NativeActionBinding;
  readonly point?: ClickPoint;
  readonly pointer: boolean;
  readonly timeout: number;
}

// Check the exact control and its rendered terms on each frame. Both the
// hit test and geometry must come from Chrome, even if a page patches them.
// The observer also detects opaque overlays that pass pointer events through.
const WATCH_REVIEW_SOURCE = `function(expected, point, pointer, timeout) {
  const el = this;
  const exposed = ${FIND_CLICK_POINT_SOURCE};
  ${readControlSource}
  ${exactNodeRootsSource}
  const read = ${readActionNode};
  const terms = JSON.stringify(expected);
  const initial = el.getBoundingClientRect();
  const aim = pointer && !point ? exposed(el) : null;
  const width = innerWidth, height = innerHeight;
  // An unobstructed hit alone does not prove that a transparent or
  // filtered control (or its embedding frame) can be seen.
  const painted = () => {
    for (let node = aim?.label ?? el; node; node = node.assignedSlot || node.parentElement || node.getRootNode().host) {
      const css = getComputedStyle(node);
      if (css.opacity !== '1' || css.filter !== 'none' || css.maskImage !== 'none') return false;
    }
    return true;
  };
  const matches = () => {
    if (!el.isConnected || !el.checkVisibility({opacityProperty:true, visibilityProperty:true})) return false;
    if (innerWidth !== width || innerHeight !== height || !painted()) return false;
    const now = el.getBoundingClientRect();
    if (now.x !== initial.x || now.y !== initial.y || now.width !== initial.width || now.height !== initial.height)
      return false;
    if (expected && JSON.stringify(read(el)) !== terms) return false;
    if (point) return el.ownerDocument.elementFromPoint(point.x, point.y) === el;
    if (!pointer) return true;
    const current = exposed(el);
    return !!aim && !!current && current.label === aim.label && current.x === aim.x && current.y === aim.y &&
      JSON.stringify(current.position) === JSON.stringify(aim.position);
  };
  if (!matches()) return null;
  // Chrome reports even a tiny inset over the centre as occlusion of
  // the whole button. Only allow an alternative that also passes Chrome's
  // paint hit test with pointer-events:none layers included.
  let state = 'pending';
  const observe = entries => {
    for (const entry of entries) {
      const next = entry.isVisible ? 'visible' : 'obscured';
      state = entry.isIntersecting && (state === 'pending' || state === next) ? next : 'changed';
    }
  };
  const observer = new IntersectionObserver(observe, { trackVisibility: true, delay: 100 });
  observer.observe(el);
  const check = () => {
    try {
      if (state !== 'changed' && matches()) {
        // Chrome coalesces visibility changes for at least 100 ms. A cover
        // can be present only on the frame used for the JPEG. Drain each
        // frame before requesting a fresh initial visibility sample.
        observe(observer.takeRecords());
        observer.unobserve(el);
        observer.observe(el);
        frame = requestAnimationFrame(check);
        return;
      }
    } catch { /* A temporarily unreadable ancestor invalidates this capture. */ }
    state = 'changed';
  };
  let frame = requestAnimationFrame(check);
  const stop = () => {
    observer.disconnect();
    cancelAnimationFrame(frame);
  };
  // A lost protocol reply may leave the host without the cleanup handle.
  const expiry = setTimeout(() => {
    state = 'changed';
    stop();
  }, timeout);
  return {
    sample: aim && { width, height, inset: aim.position !== 'center', x: aim.x, y: aim.y },
    label: aim?.label,
    finish() {
      clearTimeout(expiry);
      observe(observer.takeRecords());
      stop();
      return matches() ? state : 'changed';
    }
  };
}`;

interface ReviewSample extends ClickPoint {
  readonly width: number;
  readonly height: number;
  readonly inset: boolean;
}

interface ReviewLayer {
  readonly session: CDPSession;
  readonly watchId: string;
  readonly backendNodeId: number;
  readonly root: boolean;
  readonly sample: ReviewSample;
}

function isReviewSample(value: unknown): value is ReviewSample {
  return (
    isRecord(value) &&
    typeof value.inset === 'boolean' &&
    typeof value.width === 'number' &&
    value.width > 0 &&
    typeof value.height === 'number' &&
    value.height > 0 &&
    typeof value.x === 'number' &&
    Number.isFinite(value.x) &&
    typeof value.y === 'number' &&
    Number.isFinite(value.y)
  );
}

/** The painted node may be the exact label hit by the pointer. Comparing
 * backend ids also rejects a click-through cover inside the same button. */
async function paintedLabel({ session, watchId }: ReviewLayer, backendNodeId: number): Promise<boolean> {
  const { result, exceptionDetails } = await session.send('Runtime.callFunctionOn', {
    objectId: watchId,
    functionDeclaration: 'function(){return this.label;}',
  });
  if (exceptionDetails || !result.objectId) return false;
  const { node } = await session.send('DOM.describeNode', { objectId: result.objectId, depth: 0 });
  return node.backendNodeId === backendNodeId;
}

/** Follow the button's one exposed point, never an arbitrary clear part of
 * its iframe. A local child shares the target's hit test and backend ids.
 * At a process boundary the host target can see only the embedding frame. */
async function reviewPointVisible(layers: readonly ReviewLayer[]): Promise<boolean> {
  if (!layers.at(-1)?.root) return false;
  let { x, y } = layers[0].sample;
  let expected = layers[0];
  for (const [index, layer] of layers.entries()) {
    const child = layers[index - 1];
    // Content quads already include every ancestor in this CDP target.
    // Project once from the leaf and once more per process boundary.
    if (child && (index === 1 || child.root)) {
      if (child.root) expected = layer;
      const [a, b, c, d, left, top] = await frameContentTransform(layer.session, layer.backendNodeId);
      const u = x / child.sample.width;
      const v = y / child.sample.height;
      x = left + a * u + c * v;
      y = top + b * u + d * v;
    }
    if (!layer.root) continue;
    const hit = await layer.session.send('DOM.getNodeForLocation', {
      x: Math.floor(x),
      y: Math.floor(y),
      ignorePointerEventsNone: true,
    });
    if (
      hit.backendNodeId !== expected.backendNodeId &&
      (expected !== layers[0] || !(await paintedLabel(expected, hit.backendNodeId)))
    )
      return false;
  }
  return true;
}

/** Style rules can change and be restored without a single DOM mutation.
 * When a partial obstruction already masks visibility notifications, we
 * also require a stable layout and style pass in each renderer. */
async function layoutRevision(layers: readonly ReviewLayer[], phase: 'before' | 'after'): Promise<string | undefined> {
  const revisions = await Promise.all(
    layers
      .filter((layer) => layer.root)
      .map(async ({ session }) => {
        // withBoundNodes owns this short-lived CDP session and detaches it on every exit.
        if (phase === 'before') await session.send('Performance.enable');
        const { metrics } = await session.send('Performance.getMetrics');
        const layout = metrics.find((metric) => metric.name === 'LayoutCount')?.value;
        const styles = metrics.find((metric) => metric.name === 'RecalcStyleCount')?.value;
        return Number.isSafeInteger(layout) && Number.isSafeInteger(styles) ? [layout, styles] : undefined;
      }),
  );
  return revisions.every(Boolean) ? JSON.stringify(revisions) : undefined;
}

interface ReviewedImage<T> {
  readonly visibility: 'observer' | 'verified_inset';
  readonly value: T;
}

/** Reject a photograph when the pinned control, its terms or an embedding
 * frame moved or disappeared, including a change reversed before the reply. */
export async function withNativeReviewTarget<T>(
  handle: ElementHandle,
  options: ReviewTarget,
  capture: () => Promise<T>,
): Promise<T | undefined> {
  return (await watchReviewFrame(handle, options, capture, []))?.value;
}

async function watchReviewFrame<T>(
  handle: ElementHandle,
  options: ReviewTarget,
  capture: () => Promise<T>,
  layers: readonly ReviewLayer[],
): Promise<ReviewedImage<T> | undefined> {
  const frame = await handle.ownerFrame().catch(() => null);
  if (!frame || (options.point && frame.parentFrame())) return undefined;
  const bound = options.binding ?? (await inspectNativeNode(handle, frame, 'review'));
  if (!bound) return undefined;
  return withBoundNodes<ReviewedImage<T> | undefined>(
    frame,
    bound,
    [bound.controlBackendNodeId],
    undefined,
    async (session, [objectId], tree) => {
      const watch = await bounded(
        session.send('Runtime.callFunctionOn', {
          objectId,
          functionDeclaration: WATCH_REVIEW_SOURCE,
          arguments: [
            { value: options.binding?.facts ?? null },
            { value: options.point ?? null },
            { value: options.pointer },
            { value: options.timeout },
          ],
        }),
      ).catch(() => undefined);
      if (watch?.exceptionDetails || !watch?.result.objectId) return undefined;
      let result: ReviewedImage<T> | undefined;
      let stable: boolean;
      try {
        let path = layers;
        if (options.pointer && !options.point) {
          const proof = await bounded(
            session.send('Runtime.callFunctionOn', {
              objectId: watch.result.objectId,
              functionDeclaration: 'function(){return this.sample;}',
              returnByValue: true,
            }),
          ).catch(() => undefined);
          const sample: unknown = proof?.result.value;
          if (proof?.exceptionDetails || !isReviewSample(sample)) return undefined;
          const root = tree.frame.id === bound.frameId;
          path = [
            ...layers,
            { session, watchId: watch.result.objectId, backendNodeId: bound.controlBackendNodeId, root, sample },
          ];
        }
        if (frame.parentFrame()) {
          const owner = await frame.frameElement().catch(() => undefined);
          if (!owner) return undefined;
          try {
            result = await watchReviewFrame(
              owner,
              { pointer: options.pointer, timeout: options.timeout },
              capture,
              path,
            );
          } finally {
            await owner.dispose().catch(() => undefined);
          }
        } else if (path.some((layer) => layer.sample.inset)) {
          const before = await bounded(layoutRevision(path, 'before')).catch(() => undefined);
          if (!before || !(await bounded(reviewPointVisible(path)).catch(() => false))) return undefined;
          const value = await capture();
          if (!(await bounded(reviewPointVisible(path)).catch(() => false))) return undefined;
          const after = await bounded(layoutRevision(path, 'after')).catch(() => undefined);
          if (after !== before) return undefined;
          result = { visibility: 'verified_inset', value };
        } else result = { visibility: 'observer', value: await capture() };
      } finally {
        const checked = await bounded(
          session.send('Runtime.callFunctionOn', {
            objectId: watch.result.objectId,
            functionDeclaration: 'function() {return this.finish();}',
            returnByValue: true,
          }),
        ).catch(() => undefined);
        const state: unknown = checked?.result.value;
        stable =
          !checked?.exceptionDetails &&
          (state === 'visible' || (state === 'obscured' && result?.visibility === 'verified_inset'));
      }
      return stable ? result : undefined;
    },
  );
}

/** Arm the exact reviewed control before dispatching trusted input. */
export async function activateNativeActionControl(
  handle: ElementHandle,
  binding: NativeActionBinding,
  deadline: number,
  stillAuthorized: () => Promise<boolean>,
  input: ApprovedInput,
): Promise<InputOutcome> {
  const frame = await handle.ownerFrame().catch(() => null);
  if (!frame || binding.facts.payment) return 'changed';
  const nodes = [binding.controlBackendNodeId];
  if (binding.formBackendNodeId !== null) nodes.push(binding.formBackendNodeId);
  return withBoundNodes<InputOutcome>(frame, binding, nodes, 'changed', async (session, [control, form], tree) => {
    if (!(await stillAuthorized().catch(() => false)) || !(Date.now() < deadline)) return 'changed';
    const token = randomUUID();
    const armed = await session
      .send('Runtime.callFunctionOn', {
        objectId: control,
        arguments: [
          { value: binding.facts },
          form ? { objectId: form } : { value: null },
          { value: deadline },
          { value: input.kind === 'key' ? input.key : null },
          { value: token },
        ],
        functionDeclaration: `function (expected, form, deadline, key, token) {
        ${readControlSource}
        const readAction = ${readActionNode};
        ${ARM_INPUT_SOURCE}
      }`,
      })
      .catch(() => undefined);
    if (!armed?.result.objectId || armed.exceptionDetails) return 'changed';
    return dispatchGuardedInput({
      session,
      guard: armed.result.objectId,
      recipient: { page: frame.page(), worldName: nativeWorldName, token },
      handle,
      input,
      deadline,
      stillAuthorized,
      frameTransforms: () => inputFrameTransforms(session, tree, binding.frameId),
    });
  });
}
