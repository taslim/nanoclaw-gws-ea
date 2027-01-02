/**
 * Lean, site-agnostic browser execution engine built on Playwright 1.64 native AI refs,
 * vendored OSS bounded settling (`waitForCompletion` + `waitForStableDom`), Playwright MCP
 * `ModalState`, single-transaction `ErrandControlCoordinator.admit()`, primitive-based
 * Haiku alignment verification (`judge.ts`), explicit `tabs` management, and selective vision.
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { errors, type ElementHandle, type Page } from 'playwright-core';

import { invalidArgs } from '../../cli/delivery-action.js';
import { getDb } from '../../db/connection.js';
import { isUniqueViolation } from '../../db/errors.js';
import { getSession } from '../../db/sessions.js';
import { isRecord } from '../../gws-ea/validation.js';
import { requestWake } from '../../request-wake.js';
import { sessionDir } from '../../session-manager.js';
import {
  BrowserExecutionError,
  browserActionRefs,
  type BrowserAction,
  type BrowserActionData,
  type BrowserActionEffectDecl,
  type BrowserActionResult,
  type BrowserBatch,
  type BrowserBatchOptions,
  type BrowserBatchResult,
  type BrowserChatApproval,
  type BrowserExecutionContext,
  type BrowserQueuedAction,
  type LeanBrowserOutcome,
} from './actions.js';
import { admissionStop } from './admission-stops.js';
import { entryRefusal } from './authentication-signatures.js';
import { browserAvailability } from './availability.js';
import { clickControl, clickWasCovered, prepareClick } from './click.js';
import {
  captureViewportPicture,
  describeConfirmation,
  postBrowserConfirmation,
  publishConfirmation,
} from './decision-approval.js';
import {
  beginBrowserDiagnosticAction,
  BROWSER_DIAGNOSTIC_RULES,
  captureBrowserDiagnosticRefusal,
  type BrowserHostRefusal,
} from './diagnostics.js';
import { addressFields, personalDataStop } from './disclosures.js';
import {
  BROWSER_ACTION_EFFECTS,
  approvedDecisionAnswer,
  decisionExpired,
  ErrandControlCoordinator,
  type AdmitDenialReason,
  type ApprovedInputRequest,
  type BrowserActionEffect,
  type BrowserErrandRow,
  type BrowserIdentityContext,
} from './errands.js';
import { captureBrowserDownload, retainBrowserUpload, stageBrowserUpload } from './files.js';
import {
  approvalCovers,
  ConsecutiveVetoTracker,
  isOneUseDecisionBinding,
  PRINCIPAL_COMMIT_DECLARED_EFFECTS,
  verifyBrowserActionAlignment,
  verifyPinnedHandleWitness,
  type BrowserActionPrimitive,
  type OneUseDecisionBinding,
  type PinnedHandleWitness,
  type VerifyActionAlignmentInput,
  type VerifyActionAlignmentOutcome,
} from './judge.js';
import { SiteLeaseStore } from './leases.js';
import { writeBrowserNotice } from './notices.js';
import { ErrandFramesUnreadyError, ErrandSiteBusyError, withErrandNavigationGuard } from './navigation-guard.js';
import {
  BrowserRefError,
  disposeBrowserRefs,
  observeErrandPage,
  pinBrowserRefs,
  readBrowserRef,
  type BrowserRef,
  type ErrandPageObservation,
  type ObservationScreenshotReason,
  type PinnedBrowserRef,
} from './observe.js';
import type { BrowserStopCause } from './operational-codes.js';
import { redactPageText, sanitizeBrowserUrl } from './page-privacy.js';
import { openErrandDecision } from './takeover-approval.js';
import { attachModalController, toPublicModalState, type ModalStateEntry } from './vendor/modal-state.js';
import { abortableDelay, settleAfterAction } from './vendor/settling.js';
import { givenAddressStop } from './web-address.js';

const ACTIONABLE_WAIT_MS = 5_000;
const VALID_EFFECTS = new Set<string>(BROWSER_ACTION_EFFECTS);
const ENTER_KEY = /^(?:Shift\+)?Enter$/u;
const SPACE_KEY = /^(?:Shift\+)?Space$/u;
const SAFE_KEY_PATTERN =
  /^(?:(?:Shift\+)?(?:Enter|Space|Tab|Escape|Backspace|Delete|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|Home|End|PageUp|PageDown)|(?:Control|Meta)\+[aA])$/u;

const sharedVetoTracker = new ConsecutiveVetoTracker();

function record(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw invalidArgs('Each browser action must be an object.');
  return value;
}

function keys(value: Record<string, unknown>, allowed: readonly string[]): void {
  if (Object.keys(value).some((key) => !allowed.includes(key))) throw invalidArgs('Unknown browser action field.');
}

function text(value: unknown, name: string): string {
  if (typeof value !== 'string') throw invalidArgs(`${name} must be text.`);
  return value;
}

function ref(value: Record<string, unknown>): BrowserRef {
  return readBrowserRef(
    { ref: value.ref, generation: value.generation },
    'A browser ref needs ref and its snapshot generation.',
  );
}

function safeKey(value: unknown): string {
  const key = text(value, 'key');
  if (!SAFE_KEY_PATTERN.test(key)) {
    throw invalidArgs('This keyboard action is not allowed; clipboard shortcuts are refused.');
  }
  return key;
}

function parseOptionalEffect(value: unknown): BrowserActionEffectDecl | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !VALID_EFFECTS.has(value)) {
    throw invalidArgs(`Invalid declared action effect: ${String(value)}.`);
  }
  return value as BrowserActionEffectDecl;
}

function parseCoordinate(value: unknown, axis: 'x' | 'y'): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 10_000) {
    throw invalidArgs(`Coordinate ${axis} must be a finite non-negative pixel value.`);
  }
  return Math.round(value);
}

function parsePublicHttpUrl(raw: string): string {
  if (!URL.canParse(raw)) throw invalidArgs('navigate url must be a valid public HTTP or HTTPS URL.');
  const parsed = new URL(raw);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw invalidArgs('navigate url must use http: or https:.');
  }
  return parsed.href;
}

export function validateBrowserBatch(content: Record<string, unknown>): BrowserBatch & Record<string, unknown> {
  keys(content, ['action', 'requestId', 'actions', 'budget_ms']);
  if (!Array.isArray(content.actions) || content.actions.length === 0) {
    throw invalidArgs('actions must be a nonempty ordered list.');
  }

  const actions = content.actions.map((raw): BrowserAction => {
    const value = record(raw);
    const kind = text(value.kind, 'kind');
    switch (kind) {
      case 'navigate': {
        keys(value, ['kind', 'url', 'effect']);
        const effect = parseOptionalEffect(value.effect);
        return { kind, url: parsePublicHttpUrl(text(value.url, 'url')), ...(effect ? { effect } : {}) };
      }
      case 'observe': {
        keys(value, ['kind', 'within', 'annotate']);
        if (value.annotate !== undefined && typeof value.annotate !== 'boolean') {
          throw invalidArgs('observe annotate must be a boolean.');
        }
        return {
          kind,
          ...(value.within !== undefined
            ? { within: readBrowserRef(value.within, 'within needs a ref and its snapshot generation.') }
            : {}),
          ...(value.annotate === true ? { annotate: true } : {}),
        };
      }
      case 'tabs': {
        keys(value, ['kind', 'operation', 'tab_id']);
        const op = value.operation;
        if (op !== 'list' && op !== 'select' && op !== 'close') {
          throw invalidArgs('tabs operation must be list, select, or close.');
        }
        if ((op === 'select' || op === 'close') && (typeof value.tab_id !== 'string' || !value.tab_id.trim())) {
          throw invalidArgs(`tabs ${op} requires a non-empty tab_id.`);
        }
        if (op === 'list' && value.tab_id !== undefined) {
          throw invalidArgs('tabs list does not accept tab_id.');
        }
        return {
          kind,
          operation: op,
          ...(typeof value.tab_id === 'string' ? { tab_id: value.tab_id.trim() } : {}),
        };
      }
      case 'click': {
        const effect = parseOptionalEffect(value.effect);
        if (value.x !== undefined || value.y !== undefined) {
          keys(value, ['kind', 'x', 'y', 'effect']);
          return {
            kind,
            x: parseCoordinate(value.x, 'x'),
            y: parseCoordinate(value.y, 'y'),
            ...(effect ? { effect } : {}),
          };
        }
        keys(value, ['kind', 'ref', 'generation', 'effect']);
        return { kind, ...ref(value), ...(effect ? { effect } : {}) };
      }
      case 'hover': {
        keys(value, ['kind', 'ref', 'generation']);
        return { kind, ...ref(value) };
      }
      case 'type': {
        keys(value, ['kind', 'ref', 'generation', 'text', 'effect']);
        const effect = parseOptionalEffect(value.effect);
        return { kind, ...ref(value), text: text(value.text, 'text'), ...(effect ? { effect } : {}) };
      }
      case 'select': {
        keys(value, ['kind', 'ref', 'generation', 'value', 'effect']);
        const effect = parseOptionalEffect(value.effect);
        return { kind, ...ref(value), value: text(value.value, 'value'), ...(effect ? { effect } : {}) };
      }
      case 'key': {
        keys(value, ['kind', 'ref', 'generation', 'key', 'effect']);
        const effect = parseOptionalEffect(value.effect);
        const targetRef = value.ref !== undefined || value.generation !== undefined ? ref(value) : undefined;
        return {
          kind,
          ...(targetRef ?? {}),
          key: safeKey(value.key),
          ...(effect ? { effect } : {}),
        };
      }
      case 'scroll': {
        keys(value, ['kind', 'direction', 'amount']);
        if (
          typeof value.direction !== 'string' ||
          !['up', 'down', 'left', 'right'].includes(value.direction) ||
          (value.amount !== undefined &&
            (typeof value.amount !== 'number' || !Number.isFinite(value.amount) || value.amount <= 0))
        ) {
          throw invalidArgs('scroll needs a direction and a positive amount.');
        }
        return {
          kind,
          direction: value.direction as 'up' | 'down' | 'left' | 'right',
          ...(value.amount !== undefined ? { amount: Number(value.amount) } : {}),
        };
      }
      case 'wait': {
        keys(value, ['kind', 'text', 'ms', 'timeout_ms']);
        if (value.text !== undefined && typeof value.text !== 'string') {
          throw invalidArgs('wait text must be text.');
        }
        if (
          value.ms !== undefined &&
          (typeof value.ms !== 'number' || !Number.isInteger(value.ms) || value.ms < 1 || value.ms > 30_000)
        ) {
          throw invalidArgs('wait ms must be an integer between 1 and 30000.');
        }
        if (
          value.timeout_ms !== undefined &&
          (typeof value.timeout_ms !== 'number' || !Number.isInteger(value.timeout_ms) || value.timeout_ms < 1)
        ) {
          throw invalidArgs('wait timeout_ms must be positive.');
        }
        return {
          kind,
          ...(value.text !== undefined ? { text: value.text } : {}),
          ...(value.ms !== undefined ? { ms: value.ms } : {}),
          ...(value.timeout_ms !== undefined ? { timeout_ms: value.timeout_ms } : {}),
        };
      }
      case 'upload': {
        keys(value, ['kind', 'ref', 'generation', 'path', 'effect']);
        const effect = parseOptionalEffect(value.effect);
        return { kind, ...ref(value), path: text(value.path, 'path'), ...(effect ? { effect } : {}) };
      }
      case 'download': {
        keys(value, ['kind', 'ref', 'generation', 'effect']);
        const effect = parseOptionalEffect(value.effect);
        return { kind, ...ref(value), ...(effect ? { effect } : {}) };
      }
      case 'exit_reconciliation': {
        keys(value, ['kind', 'summary', 'confirmation_found', 'proof']);
        const summary = text(value.summary, 'summary').trim();
        if (!summary) throw invalidArgs('exit_reconciliation requires a non-empty summary.');
        if (value.confirmation_found !== undefined && typeof value.confirmation_found !== 'boolean') {
          throw invalidArgs('exit_reconciliation confirmation_found must be a boolean.');
        }
        if (value.proof !== undefined && !isRecord(value.proof)) {
          throw invalidArgs('exit_reconciliation proof must be an object.');
        }
        return {
          kind,
          summary,
          ...(value.confirmation_found !== undefined ? { confirmation_found: value.confirmation_found } : {}),
          ...(value.proof !== undefined ? { proof: value.proof } : {}),
        };
      }
      default:
        throw invalidArgs('Unknown browser action kind. JavaScript and field reads are unavailable.');
    }
  });

  if (actions.slice(0, -1).some((action) => action.kind === 'observe' && action.within)) {
    throw invalidArgs('An observation within a ref must be the last action.');
  }
  return { actions };
}

function givenText(action: BrowserAction): string[] {
  if (action.kind === 'type') return [action.text];
  if (action.kind === 'select') return [action.value];
  if (action.kind === 'navigate') return addressFields(action.url);
  return [];
}

function isPassiveAction(action: BrowserAction): boolean {
  return (
    action.kind === 'observe' ||
    action.kind === 'scroll' ||
    action.kind === 'wait' ||
    action.kind === 'hover' ||
    (action.kind === 'tabs' && action.operation === 'list')
  );
}

function defaultEffectForAction(action: BrowserAction): BrowserActionEffect {
  if ('effect' in action && action.effect !== undefined) return action.effect;
  switch (action.kind) {
    case 'type':
    case 'select':
    case 'upload':
      return 'fill';
    case 'navigate':
    case 'click':
    case 'key':
    case 'download':
    case 'tabs':
    case 'observe':
    case 'hover':
    case 'scroll':
    case 'wait':
    case 'exit_reconciliation':
      return 'navigate';
  }
}

function primitiveForAction(action: BrowserAction): BrowserActionPrimitive {
  switch (action.kind) {
    case 'observe':
    case 'exit_reconciliation':
      return 'observe';
    case 'scroll':
      return 'scroll';
    case 'wait':
      return 'wait';
    case 'hover':
      return 'hover';
    case 'tabs':
      return 'tabs';
    case 'navigate':
      return 'navigate';
    case 'type':
      return 'type';
    case 'select':
      return 'select';
    case 'key':
      return 'key';
    case 'upload':
      return 'upload';
    case 'download':
      return 'download';
    case 'click':
      return 'ref' in action ? 'click' : 'coordinate_click';
  }
}

interface RawFieldMeta {
  readonly card: boolean;
  readonly credential: boolean;
  readonly masked: boolean;
  readonly namedPassword: boolean;
  readonly oneTimeCode: boolean;
  readonly inputMode: string;
  readonly maxLength: number;
}

const READ_FIELD_META_FN = new Function(
  'el',
  `if (!el) return { card: false, credential: false, masked: false, namedPassword: false, oneTimeCode: false, inputMode: '', maxLength: -1 };
  const type = String(el.getAttribute('type') || '').toLowerCase();
  const ac = String(el.getAttribute('autocomplete') || '').toLowerCase();
  const nameId = (String(el.getAttribute('name') || '') + ' ' + String(el.id || '')).toLowerCase();
  const masked = type === 'password' || (typeof window.getComputedStyle === 'function' && String(window.getComputedStyle(el).webkitTextSecurity || '') !== 'none' && String(window.getComputedStyle(el).webkitTextSecurity || '') !== '');
  const card = /cc-number|cc-csc|cc-exp|card.?number|cvv|cvc/u.test(ac + ' ' + nameId);
  const oneTimeCode = ac.split(/\\s+/u).includes('one-time-code') || /otp|totp|2fa|verification.?code/u.test(nameId);
  const credential = ac.split(/\\s+/u).some((t) => t === 'current-password' || t === 'new-password');
  const labels = Array.from(el.labels || [], (label) => String(label.textContent || '')).join(' ');
  const labelledBy = String(el.getAttribute('aria-labelledby') || '').split(/\\s+/u).filter(Boolean)
    .map((id) => String(el.getRootNode().getElementById?.(id)?.textContent || '')).join(' ');
  const said = [nameId, el.getAttribute('aria-label'), el.getAttribute('placeholder'), labels, labelledBy].join(' ');
  const namedPassword = /passw|pwd/iu.test(said);
  const maxLength = typeof el.maxLength === 'number' ? el.maxLength : -1;
  return { card, credential, masked, namedPassword, oneTimeCode, inputMode: String(el.getAttribute('inputmode') || ''), maxLength };`,
) as (el: unknown) => RawFieldMeta;

/** Whether pressing may commit to something, so the judge looks first. Only the judge says what it does: words cannot. */
const MAY_COMMIT_BODY = `
  if (!el || !el.isConnected || el === document.body || el === document.documentElement) return false;
  const COMMIT_LABEL_RES = [
    /\\b(?:checkout|check\\s+out|place\\s+(?:your\\s+)?order|complete\\s+(?:order|purchase|booking|reservation|payment|enrollment)|confirm\\s+(?:and\\s+pay|order|purchase|booking|reservation|payment|transfer|wire)|pay\\s+(?:now|[$€£¥₦₹₩₺]|r\\$|nt\\$|\\d)|buy\\s+(?:now|[$€£¥₦₹₩₺]|\\d)|purchase(?:\\s+\\w+)?|authorize\\s+(?:\\S+\\s+)?payment|submit\\s+(?:order|payment|booking|buy\\s+order|wire)|send\\s+(?:wire|payment|money)|subscribe|donate)\\b|^(?:pay|purchase|book\\s+now|reserve(?:\\s+\\w+)?|subscribe|donate)$/iu,
    /\\b(?:complete\\s+registration|confirm\\s+(?:cancellation|appointment)|submit\\s+application|delete\\s+account|cancel\\s+(?:subscription|booking|flight|order))\\b|^submit$/iu,
  ];
  const labelFor = (node) => {
    if (!node) return '';
    const ariaLabel = String(typeof node.getAttribute === 'function' ? node.getAttribute('aria-label') || '' : '');
    const nodeTag = String(node.tagName || '').toLowerCase();
    const inputVal = nodeTag === 'input' ? String(node.value || (typeof node.getAttribute === 'function' ? node.getAttribute('value') || '' : '')) : '';
    const text = String(node.textContent || '').replace(/\\s+/gu, ' ').trim();
    return (ariaLabel || inputVal || text).trim();
  };
  const tag0 = String(el.tagName || '').toLowerCase();
  const type0 = tag0 === 'input' ? String(el.getAttribute('type') || 'text').toLowerCase() : '';
  if (mode === 'enter' && tag0 === 'input' && type0 !== 'button' && type0 !== 'reset' && el.form) return true;
  const target =
    typeof el.closest === 'function'
      ? el.closest(
          'button, input, a, select, textarea, [role="button"], [role="link"], [role="checkbox"], [role="radio"], [role="switch"], [role="tab"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [role="option"], [role="combobox"], [role="listbox"]',
        ) || el
      : el;
  const tag = String(target.tagName || '').toLowerCase();
  const role = String(typeof target.getAttribute === 'function' ? target.getAttribute('role') || '' : '').toLowerCase();
  if (
    role === 'checkbox' ||
    role === 'radio' ||
    role === 'switch' ||
    role === 'tab' ||
    role === 'menuitem' ||
    role === 'menuitemcheckbox' ||
    role === 'menuitemradio' ||
    role === 'option' ||
    role === 'combobox' ||
    role === 'listbox' ||
    role === 'textbox' ||
    role === 'searchbox' ||
    role === 'spinbutton' ||
    role === 'slider' ||
    tag === 'select' ||
    tag === 'textarea'
  ) {
    return false;
  }
  const label = labelFor(target);
  const commitLabel = Boolean(label && label.length <= 80 && COMMIT_LABEL_RES.some((words) => words.test(label)));
  if (tag === 'input') {
    const inputType = String(target.getAttribute('type') || 'text').toLowerCase();
    return inputType === 'submit' || inputType === 'image' || (inputType === 'button' && commitLabel);
  }
  if (tag === 'button') {
    const explicitType = String(target.getAttribute('type') || '').toLowerCase();
    const isSubmitButton =
      explicitType === 'submit' ||
      target.hasAttribute('formaction') ||
      Boolean(target.form && explicitType !== 'button' && explicitType !== 'reset');
    return isSubmitButton || commitLabel;
  }
  return commitLabel && (tag === 'a' || role === 'button' || role === 'link');
`;

const ELEMENT_MAY_COMMIT_FN = new Function('el', 'mode', MAY_COMMIT_BODY) as (
  el: unknown,
  mode: 'click' | 'enter' | 'space',
) => boolean;

const ACTIVE_ELEMENT_MAY_COMMIT_FN = new Function('mode', `const el = document.activeElement;\n${MAY_COMMIT_BODY}`) as (
  mode: 'click' | 'enter' | 'space',
) => boolean;

async function mayCommit(page: Page, action: BrowserAction, target: PinnedBrowserRef | undefined): Promise<boolean> {
  let mode: 'click' | 'enter' | 'space' | undefined;
  if (action.kind === 'click' && 'ref' in action) {
    mode = 'click';
  } else if (action.kind === 'key') {
    if (ENTER_KEY.test(action.key)) mode = 'enter';
    else if (SPACE_KEY.test(action.key)) mode = 'space';
  }
  if (!mode) return false;
  /* eslint-disable no-catch-all/no-catch-all -- detached targets fail during action execution rather than triggering the judge */
  try {
    if (target) {
      return await target.element.evaluate(ELEMENT_MAY_COMMIT_FN, mode);
    }
    if (action.kind === 'key') {
      return await page.evaluate(ACTIVE_ELEMENT_MAY_COMMIT_FN, mode);
    }
    return false;
  } catch {
    return false;
  }
  /* eslint-enable no-catch-all/no-catch-all */
}

/** The button Enter presses from a form field. The field is what the judge sees, so it is told this too. */
const ENTER_PRESSES_FN = new Function(
  'el',
  `const field = el || document.activeElement;
  if (!field || String(field.tagName).toLowerCase() !== 'input' || !field.form) return '';
  const submits = (item) => item.type === 'submit' || item.type === 'image';
  if (submits(field) || field.type === 'button' || field.type === 'reset') return '';
  // form.elements leaves image buttons out.
  const controls = Array.from(field.getRootNode().querySelectorAll('button, input'));
  const button = controls.find((item) => item.form === field.form && submits(item));
  if (!button) return '';
  const label = button.getAttribute('aria-label') || (button.tagName === 'INPUT' ? button.value || button.alt : button.textContent);
  return String(label || '').replace(/\\s+/gu, ' ').trim().slice(0, 120);`,
) as (el: unknown) => string;

async function enterPresses(page: Page, action: BrowserAction, target: PinnedBrowserRef | undefined): Promise<string> {
  if (action.kind !== 'key' || !ENTER_KEY.test(action.key)) return '';
  const read = target ? target.element.evaluate(ENTER_PRESSES_FN) : page.evaluate(ENTER_PRESSES_FN, null);
  return read.catch(() => '');
}

/**
 * While a suggestion is highlighted, Enter means that suggestion. A site that leaves the key alone would have the
 * browser submit the form around it instead. The keypress arrives only when the site left the keydown alone, and
 * cancelling it cancels that submit.
 */
const GUARD_SUGGESTION_ENTER_FN = new Function(
  'el',
  `const view = el.ownerDocument.defaultView;
  const box = el.closest('[role=combobox]') || el;
  let choosing = false;
  const guard = (event) => {
    if (!event.isTrusted || event.key !== 'Enter') return;
    if (event.type === 'keypress') { if (choosing) event.preventDefault(); return; }
    choosing = [el, box].some((node) => node.getAttribute('aria-expanded') === 'true') && Boolean(el.getAttribute('aria-activedescendant'));
  };
  for (const type of ['keydown', 'keypress']) view.addEventListener(type, guard, true);
  return () => { for (const type of ['keydown', 'keypress']) view.removeEventListener(type, guard, true); };`,
) as (el: unknown) => () => void;

async function pressKey(field: ElementHandle, key: string, timeout: number): Promise<void> {
  if (!ENTER_KEY.test(key)) return field.press(key, { timeout });
  const release = await field.evaluateHandle(GUARD_SUGGESTION_ENTER_FN);
  try {
    await field.press(key, { timeout });
  } finally {
    // A page that moved on took the listener with it.
    await release.evaluate((remove) => remove()).catch(() => undefined);
    await release.dispose().catch(() => undefined);
  }
}

async function refuseSensitiveFieldEntry(target: PinnedBrowserRef, value: string | undefined): Promise<void> {
  let meta: RawFieldMeta;
  try {
    meta = (await target.element.evaluate(READ_FIELD_META_FN)) as RawFieldMeta;
  } catch {
    throw new LeanBatchStop('not_actionable', 'target_detached');
  }
  const refusal = entryRefusal(meta, value);
  if (refusal === 'card_field' || refusal === 'secret_field') {
    throw new LeanBatchStop('blocked_policy', 'effect_forbidden', `Refused raw entry into ${refusal}.`);
  }
}

async function assertWitnessFresh(page: Page, witness: PinnedHandleWitness | undefined, detail: string): Promise<void> {
  if (!witness) return;
  const verified = await verifyPinnedHandleWitness(page, witness);
  if (!verified.ok) {
    throw new LeanBatchStop('stale_ref', 'toctou_target_drifted', detail);
  }
}

class LeanBatchStop extends Error {
  constructor(
    readonly reason: Exclude<LeanBrowserOutcome, 'completed'>,
    readonly cause?: BrowserStopCause,
    readonly detail?: string,
    readonly extra?: {
      readonly modal?: Record<string, unknown>;
      readonly decisionId?: string;
      readonly chatApproval?: BrowserChatApproval;
      readonly browserUrl?: string;
    },
  ) {
    super(detail ?? reason);
  }
}

const APPROVAL_LAPSED =
  'The page or the action changed after the principal approved it, so nothing was pressed. Observe, then try the action again to ask for a fresh approval.';

/**
 * Performs an input the principal approved, at most once. The approval is spent and the possible effect is on record
 * before the press; a press whose delivery is uncertain leaves that record for the agent to settle.
 */
async function pressApproved(
  page: Page,
  approved: ApprovedPress,
  witness: PinnedHandleWitness | undefined,
  byPointer: boolean,
  press: () => Promise<void>,
): Promise<void> {
  const { coordinator, request } = approved;
  const outcome = await coordinator.runApprovedInput(request, async (authorized) => {
    if (witness && byPointer) {
      const ready = await prepareClick(witness.handle, ACTIONABLE_WAIT_MS).then(
        () => true,
        () => false,
      );
      if (!ready) return 'changed';
    }
    // Checked together, so neither the control nor the approval can go stale while waiting for the other.
    const [granted, control] = await Promise.all([
      authorized(),
      witness ? verifyPinnedHandleWitness(page, witness) : { ok: true },
    ]);
    if (!granted || !control.ok || !approved.current()) return 'changed';
    return press().then(
      () => 'activated' as const,
      () => 'uncertain' as const,
    );
  });
  if (outcome === 'changed') throw new LeanBatchStop('needs_principal', 'judge_confirm', APPROVAL_LAPSED);
  if (outcome === 'uncertain') throw mapAdmitDenial('effect_outcome_unknown');
}

interface ApprovedPress {
  readonly coordinator: ErrandControlCoordinator;
  readonly request: ApprovedInputRequest;
  /** Whether the reviewed document is still the one in front of the agent. */
  readonly current: () => boolean;
}

/** Every charge goes through the pay tool, whose card shows the principal what it pays. */
const usePay = (): LeanBatchStop =>
  new LeanBatchStop(
    'blocked_policy',
    'use_pay',
    'This spends money, so nothing was pressed. Call pay with this control as its target and the charge as the page shows it. The host asks the principal and presses it for you.',
  );

function mapAdmitDenial(reason: AdmitDenialReason, controller?: string): LeanBatchStop {
  const stop = admissionStop(reason, controller);
  return new LeanBatchStop(stop.reason, stop.cause, stop.detail);
}

type NotAllowed = Exclude<VerifyActionAlignmentOutcome, { status: 'allow' | 'escalate' }>;

function alignmentStop(outcome: NotAllowed): LeanBatchStop {
  switch (outcome.status) {
    case 'denied':
      return mapAdmitDenial(outcome.reason);
    case 'use_pay':
      return usePay();
    case 'unavailable':
      return new LeanBatchStop('transient_error', 'judge_unavailable', `${outcome.detail} Try the action again.`);
    case 'not_actionable':
      return new LeanBatchStop(
        'not_actionable',
        outcome.reason !== 'not_actionable'
          ? outcome.reason
          : clickWasCovered(outcome.detail)
            ? 'target_covered'
            : 'actionability_timeout',
        outcome.detail,
      );
    case 'cancelled_by_state_change':
      return new LeanBatchStop('transient_error', 'stale_epoch', `Alignment check cancelled: ${outcome.reason}.`);
    case 'veto':
      return new LeanBatchStop('blocked_policy', 'judge_veto', outcome.reason);
    case 'halted_repeated_veto':
      return new LeanBatchStop('blocked_policy', 'halted_repeated_veto', outcome.reason);
  }
}

/** The site asked something before acting and was told no. The principal may approve the action with its question. */
async function declinedQuestionStop(
  question: { readonly type: string; readonly message: string },
  askWith: ((question: string) => Promise<LeanBatchStop>) | undefined,
): Promise<LeanBatchStop> {
  if (question.type === 'confirm' && askWith) return askWith(question.message);
  return new LeanBatchStop(
    'needs_principal',
    'modal_dialog',
    'The page asked for an answer in a native pop-up, and the host closed it without one. Only the principal can answer it, in the browser.',
  );
}

function mapRuntimeError(error: unknown, context: BrowserExecutionContext, page: Page): LeanBatchStop {
  if (error instanceof LeanBatchStop) return error;
  if (error instanceof BrowserRefError) return new LeanBatchStop(error.reason, error.cause);
  if (error instanceof ErrandSiteBusyError) return new LeanBatchStop('waiting_for_profile');
  if (error instanceof errors.TimeoutError) {
    if (context.remaining() > 0 && !context.signal.aborted) {
      return new LeanBatchStop(
        'not_actionable',
        clickWasCovered(error.message) ? 'target_covered' : 'actionability_timeout',
      );
    }
    return new LeanBatchStop('transient_error');
  }
  if (context.signal.aborted || !context.remaining() || page.isClosed()) {
    return new LeanBatchStop('transient_error');
  }
  if (error instanceof Error) {
    if (
      /(?:Execution context was destroyed|Cannot find context with specified id|Frame was detached)/u.test(
        error.message,
      )
    ) {
      return new LeanBatchStop('stale_ref', 'frame_changed');
    }
    if (/(?:element is not attached|element was detached)/iu.test(error.message)) {
      return new LeanBatchStop('not_actionable', 'target_detached');
    }
    if (/element is disabled/iu.test(error.message)) {
      return new LeanBatchStop('not_actionable', 'target_disabled');
    }
    if (/element is not visible|outside of the viewport/iu.test(error.message)) {
      return new LeanBatchStop('not_actionable', 'target_hidden');
    }
  }
  throw new BrowserExecutionError();
}

function modalStopFromEntry(entry: ModalStateEntry): LeanBatchStop {
  return new LeanBatchStop('needs_principal', 'modal_filechooser', 'A native file chooser is open on the page.', {
    modal: { ...toPublicModalState(entry) },
  });
}

const DIALOG_TEXT_LIMIT = 500;
/** Actions a site may question. One that opens by itself on a page that just loaded is only reported. */
const INPUT_KINDS: ReadonlySet<BrowserAction['kind']> = new Set(['click', 'key', 'type', 'select']);

/**
 * Answers the page's native pop-ups while the host works on it. A notice, or a warning about leaving, is closed. A
 * question is declined, so nothing happens on it, unless it is exactly the one the principal already approved.
 */
class BatchDialogs {
  readonly answered: NonNullable<BrowserBatchResult['dialogs']>[number][] = [];
  private declined: { readonly type: string; readonly message: string } | undefined;
  private release: () => void = () => undefined;
  private armed = false;
  private wentAhead = false;

  constructor(private readonly approvedQuestion: string | undefined) {}

  /** Lets the approved question be answered OK once, from the moment the approval is spent until the page settles. */
  arm(): void {
    this.armed = this.approvedQuestion !== undefined;
  }

  disarm(): void {
    this.armed = false;
  }

  async attend(page: Page): Promise<void> {
    this.release();
    this.release = await attachModalController(page).answerDialogs(({ type, message }) => {
      const approved = this.armed && type === 'confirm' && message === this.approvedQuestion;
      if (approved) {
        this.armed = false;
        this.wentAhead = true;
      }
      const accept = approved || type === 'alert' || type === 'beforeunload';
      if (!accept) this.declined ??= { type, message };
      this.answered.push({
        type,
        message: redactPageText(page, message).slice(0, DIALOG_TEXT_LIMIT),
        answer: accept ? 'ok' : 'cancel',
      });
      return accept;
    });
  }

  /** The question the last action ran into, once. */
  takeDeclined(): { readonly type: string; readonly message: string } | undefined {
    const { declined } = this;
    this.declined = undefined;
    return declined;
  }

  /** Whether the site had its OK and was then refused something more, so pressing again could act twice. */
  get stoppedHalfway(): boolean {
    return this.wentAhead && this.declined !== undefined;
  }

  leave(): void {
    this.release();
  }
}

async function runModalRaced<T>(page: Page, action: () => Promise<T>): Promise<T> {
  const controller = attachModalController(page);
  const raced = await controller.raceAgainstModalStates(action);
  if (!raced.ok) {
    throw modalStopFromEntry(raced.modal);
  }
  return raced.value;
}

async function fileChooserMatchesHandle(
  chooser: Extract<ModalStateEntry, { readonly kind: 'filechooser' }>['chooser'],
  targetHandle: ElementHandle,
): Promise<boolean> {
  if (typeof chooser.element !== 'function') return false;
  /* eslint-disable no-catch-all/no-catch-all -- cross-frame or detached element checks fail closed rather than delivering to an unverified chooser */
  try {
    const chooserHandle = chooser.element();
    const [targetFrame, chooserFrame] = await Promise.all([targetHandle.ownerFrame(), chooserHandle.ownerFrame()]);
    if (!targetFrame || !chooserFrame || targetFrame !== chooserFrame) return false;
    return await targetHandle.evaluate((el, other) => el === other, chooserHandle);
  } catch {
    return false;
  }
  /* eslint-enable no-catch-all/no-catch-all */
}

/** Asks the principal to approve the reviewed action. The host performs it itself once they do. */
async function askToConfirm(
  errand: BrowserErrandRow,
  page: Page,
  options: BrowserBatchOptions,
  review: Extract<VerifyActionAlignmentOutcome, { status: 'escalate' }>,
  action: BrowserAction,
  declaredEffect: BrowserActionEffect,
  signal: AbortSignal,
): Promise<LeanBatchStop> {
  const binding = { ...review.binding, action };
  const siteAsks = binding.confirm_dialog === undefined ? undefined : redactPageText(page, binding.confirm_dialog);
  const reason =
    siteAsks === undefined
      ? review.reason
      : `${review.reason} ${siteAsks ? `The site then asks: “${siteAsks}”` : 'The site then asks for an OK without saying what for.'}`;
  const title = 'Confirm browser action';
  const url = sanitizeBrowserUrl(page, page.url()) ?? page.url();
  const stop = (card: {
    readonly decisionId?: string;
    readonly browserUrl?: string;
    readonly chatApproval?: BrowserChatApproval;
  }) =>
    new LeanBatchStop(
      'needs_principal',
      'judge_confirm',
      `${reason} The principal decides this one. If they approve, the host does it and tells you, so do not repeat the action.`,
      card,
    );
  if (options.openDecision) {
    return stop(
      await options.openDecision({
        errandId: errand.id,
        expectedEpoch: errand.control_epoch,
        title,
        summary: reason,
        reason: 'judge_confirm',
        url,
        binding,
      }),
    );
  }
  // Chat shows exactly what would be answered, so an empty question, or one with a private value in it, goes to the
  // browser page.
  const confirmation =
    siteAsks !== '' && siteAsks === binding.confirm_dialog
      ? describeConfirmation(
          binding.origin,
          redactPageText(page, review.label),
          declaredEffect,
          review.verdict,
          siteAsks,
        )
      : undefined;
  const picture = confirmation ? await captureViewportPicture(page, new URL(binding.origin).hostname) : null;
  const publish = async () => {
    const opened = await openErrandDecision({
      errandId: errand.id,
      expectedEpoch: errand.control_epoch,
      expectedMandateRevision: binding.mandate_revision,
      kind: 'judge_confirm',
      // A restart before channel lookup must be recoverable once a reader
      // can see the decision as sending.
      ...(confirmation ? { approvalId: `appr-${randomUUID()}` } : {}),
      prompt: { title, summary: reason, reason: 'judge_confirm', url, options: ['Approve', 'Deny'] },
      expiresAt: binding.expires_at,
      binding,
    });
    if (!opened.ok) return {};
    return {
      decisionId: opened.decision.id,
      chatApproval: confirmation
        ? await postBrowserConfirmation(opened.errand, opened.decision, confirmation, picture)
        : ('unavailable' as const),
      ...(opened.webUrl ? { browserUrl: opened.webUrl } : {}),
    };
  };
  return stop((confirmation ? await publishConfirmation(binding.decision_id, signal, publish) : await publish()) ?? {});
}

/** The approved action of an answered decision, while it still grants anything. */
async function grantedAction(
  coordinator: ErrandControlCoordinator,
  errandId: string,
  decisionId: string,
): Promise<{ readonly binding: OneUseDecisionBinding; readonly action: BrowserAction } | undefined> {
  const [errand, decision] = await Promise.all([
    coordinator.getErrand(errandId),
    coordinator.latestJudgeConfirmation(errandId),
  ]);
  if (
    !errand ||
    decision?.id !== decisionId ||
    decision.status !== 'answered' ||
    decision.control_epoch !== errand.control_epoch ||
    decisionExpired(decision, Date.now()) ||
    !approvedDecisionAnswer(decision.answer_json)
  )
    return undefined;
  const stored: unknown = JSON.parse(decision.binding_json ?? 'null');
  if (!isRecord(stored) || !isOneUseDecisionBinding(stored)) return undefined;
  const [action] = validateBrowserBatch({ actions: [stored.action] }).actions;
  return action && { binding: stored, action };
}

const CONFIRMED_ATTEMPTS = 3;

/** Performs the action the principal approved, so an approval never depends on the agent repeating itself. */
export async function executeConfirmedAction(
  context: BrowserExecutionContext,
  payload: Record<string, unknown>,
  options: BrowserBatchOptions = {},
): Promise<Record<string, unknown>> {
  const decisionId = String(payload.decision_id);
  const coordinator = new ErrandControlCoordinator(context.store.db);
  let last: BrowserBatchResult | undefined;
  try {
    for (let attempt = 1; ; attempt += 1) {
      const granted = await grantedAction(coordinator, context.job.id, decisionId);
      // Once an attempt has spent the approval, its own result is what happened.
      if (!granted)
        return last
          ? { ...last }
          : { status: 'stopped', reason: 'needs_principal', cause: 'judge_confirm', detail: APPROVAL_LAPSED };
      const result = (last = await executeBrowserBatch(
        context,
        { actions: [granted.action] },
        { ...options, approval: granted.binding },
      ));
      const passing =
        result.status === 'stopped' && (result.reason === 'transient_error' || result.reason === 'not_actionable');
      if (!passing || attempt === CONFIRMED_ATTEMPTS || context.remaining() < ACTIONABLE_WAIT_MS) return { ...result };
      await abortableDelay(1_000, context.signal);
    }
  } finally {
    // One approval allows one try. Nothing may redeem it after the agent has moved on.
    await coordinator.retireJudgeConfirmation(decisionId);
  }
}

export const confirmedAction = {
  validate(content) {
    if (typeof content.decision_id !== 'string') throw invalidArgs('decision_id is required.');
    return { decision_id: content.decision_id };
  },
  execute: (context, payload) => executeConfirmedAction(context, payload),
  async deliverAnswer(request, frame) {
    const errand = await new ErrandControlCoordinator(getDb()).getErrand(request.job_id);
    const session = await getSession(request.session_id);
    if (!errand || !session) return;
    const {
      observation: _observation,
      images: _images,
      ...outcome
    } = frame.ok && isRecord(frame.data) ? frame.data : { status: 'stopped', reason: 'browser_unavailable' };
    try {
      await writeBrowserNotice(
        session,
        `browser-confirmed-${request.id}`,
        JSON.stringify({
          type: 'browser_confirmed_action',
          job: request.job_id,
          effect_state: errand.effect_state,
          message:
            outcome.status === 'completed'
              ? 'The principal approved this action and the host performed it. Observe the page and continue from there. Do not repeat the action.'
              : 'The principal approved this action, but the host could not finish it. Observe the page and go by the reason given here.',
          ...outcome,
        }),
      );
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
    }
    void requestWake(session, 'approval-response').catch(() => undefined);
  },
  async recover(request) {
    const payload: unknown = JSON.parse(request.payload_json);
    if (isRecord(payload) && typeof payload.decision_id === 'string')
      await new ErrandControlCoordinator(getDb()).retireJudgeConfirmation(payload.decision_id);
    return undefined;
  },
} satisfies BrowserQueuedAction;

export async function executeBrowserBatch(
  context: BrowserExecutionContext,
  payload: Record<string, unknown>,
  options: BrowserBatchOptions = {},
): Promise<BrowserBatchResult> {
  const { actions } = validateBrowserBatch(payload);

  // Never send the assistant's conversational email address onto any website.
  const addressStop = await givenAddressStop(actions.flatMap(givenText));
  if (addressStop) {
    return {
      status: 'stopped',
      reason: 'blocked_policy',
      detail: 'Assistant conversational email addresses cannot be submitted to websites.',
      repeat_safe: true,
    };
  }

  const db = context.store.db;
  const hasErrandsTable = typeof db.hasTable === 'function' && (await db.hasTable('gws_ea_browser_errands'));
  const coordinator = hasErrandsTable ? new ErrandControlCoordinator(db) : undefined;
  const errand: BrowserErrandRow | undefined = coordinator ? await coordinator.getErrand(context.job.id) : undefined;
  const identityContext: BrowserIdentityContext = errand?.identity_context ?? 'assistant';

  const page =
    options.page ??
    (context.runtime?.pageForErrand
      ? await context.runtime.pageForErrand(context.job.id, identityContext)
      : await context.page());

  const tabManager = context.runtime.tabManagerForErrand?.(context.job.id);
  const windowId = tabManager?.windowIdForErrand(context.job.id);
  const dialogs = new BatchDialogs(options.approval?.confirm_dialog);

  try {
    return await withErrandNavigationGuard(
      {
        errandId: context.job.id,
        identityContext,
        leases: new SiteLeaseStore(db),
        ...(windowId !== undefined ? { windowId } : {}),
        onWakeWaiters: (ids) => context.wakeWaiters(ids, `${context.request.id}:nav`),
      },
      page,
      () => executeLeanBatch(context, actions, page, options, coordinator, errand, identityContext, dialogs),
    );
  } catch (error) {
    if (error instanceof ErrandFramesUnreadyError) {
      return { status: 'stopped', reason: 'blocked_address', cause: 'frames_unready', repeat_safe: true };
    }
    if (error instanceof ErrandSiteBusyError) {
      return { status: 'stopped', reason: 'waiting_for_profile', repeat_safe: true };
    }
    throw error;
  } finally {
    dialogs.leave();
  }
}

async function executeLeanBatch(
  context: BrowserExecutionContext,
  actions: readonly BrowserAction[],
  initialPage: Page,
  options: BrowserBatchOptions,
  coordinator: ErrandControlCoordinator | undefined,
  initialErrand: BrowserErrandRow | undefined,
  identityContext: BrowserIdentityContext,
  dialogs: BatchDialogs,
): Promise<BrowserBatchResult> {
  const results: BrowserActionResult[] = actions.map((_action, index) => ({ index, status: 'not_executed' }));
  let page = initialPage;
  let errand = initialErrand;
  const tabManager = context.runtime.tabManagerForErrand?.(context.job.id);
  const knownTabIds = new Set((tabManager?.tabsForErrand(context.job.id) ?? []).map((t) => t.tabId));

  let stop: LeanBatchStop | undefined;
  let repeatSafe = true;
  let navigatedCount = 0;
  let tabChanged = false;
  const postHandbackSnapshot = errand?.controller === 'reconciling';
  const compositorProfile = identityContext === 'assistant' ? 'assistant' : 'principal';
  let compositorPromise: Promise<Page | undefined> | undefined;
  const getCompositorPage = (): Promise<Page | undefined> => {
    if (options.compositorPage) return Promise.resolve(options.compositorPage);
    compositorPromise ??= context.runtime.compositorPage
      ? context.runtime.compositorPage(compositorProfile).catch(() => undefined)
      : Promise.resolve(undefined);
    return compositorPromise;
  };
  let refs = new Map<string, PinnedBrowserRef>();

  const onNavigated = (frame: ReturnType<Page['mainFrame']>): void => {
    if (frame === page.mainFrame()) navigatedCount += 1;
  };
  page.on('framenavigated', onNavigated);

  const activeTabId = (): string => {
    const active = tabManager?.tabsForErrand(context.job.id).find((t) => t.activeForAgent);
    return active?.tabId ?? 'tab-main';
  };

  try {
    await dialogs.attend(page);
    beginBrowserDiagnosticAction(page, 0);
    const requestedRefs = actions.flatMap(browserActionRefs);
    refs = await pinBrowserRefs(page, requestedRefs, { continuity: 'document' });

    // Enforce ALL stored private-value & principal-email disclosure rules before any action runs.
    const dataStop = await personalDataStop(context.store.db, context.job.id, actions, refs);
    if (dataStop) {
      return {
        status: 'stopped',
        reason: 'blocked_policy',
        cause: 'undisclosed_private_value',
        detail: dataStop,
        repeat_safe: true,
      };
    }

    const verifiedNavCount = navigatedCount;

    for (let index = 0; index < actions.length; index += 1) {
      if (index > 0 && navigatedCount !== verifiedNavCount) {
        stop = new LeanBatchStop('navigated');
        break;
      }
      const action = actions[index]!;
      beginBrowserDiagnosticAction(page, index);
      let data: BrowserActionData = {};
      let witness: PinnedHandleWitness | undefined;
      let approved: ApprovedPress | undefined;
      let askWith: ((question: string) => Promise<LeanBatchStop>) | undefined;
      const clicks = action.kind === 'click' || action.kind === 'download';
      // Settling belongs to the press: a site may ask its question late, and its answer needs the same effect record.
      const press = async (
        input: () => Promise<unknown>,
        settle?: Parameters<typeof settleAfterAction>[2],
      ): Promise<void> => {
        const pressAndSettle = async () => {
          if (settle) await settleAfterAction(page, input, settle);
          else await input();
        };
        if (!approved) return pressAndSettle();
        return pressApproved(page, approved, witness, clicks, async () => {
          dialogs.arm();
          try {
            await pressAndSettle();
          } finally {
            dialogs.disarm();
          }
          // The site went ahead on its OK and then wanted more, so the effect on record has to stay open.
          if (dialogs.stoppedHalfway) throw new Error('declined_after_ok');
        });
      };

      try {
        await context.assertActive();

        if (coordinator && errand) {
          const refreshed = await coordinator.getErrand(errand.id);
          if (!refreshed) throw mapAdmitDenial('not_found');
          errand = refreshed;
        }

        if (action.kind === 'exit_reconciliation') {
          if (!coordinator || !errand) {
            data = { reconciled: true };
          } else {
            const outcome =
              action.confirmation_found === true
                ? {
                    kind: 'confirmed' as const,
                    proof: action.proof ?? { summary: action.summary, url: page.url() },
                  }
                : { kind: 'no_confirmation_visible' as const };
            const exited = await coordinator.exitReconciliation(errand.id, errand.control_epoch, outcome);
            if (!exited.ok) {
              throw new LeanBatchStop(
                'blocked_policy',
                'reconciliation_required',
                `Cannot exit reconciliation: ${exited.reason}.`,
              );
            }
            errand = exited.errand;
            data = { reconciled: true, effect_state: errand.effect_state };
          }
          results[index] = { index, status: 'completed', ...data };
          continue;
        }

        // Single-transaction admission check + Layer 0/1/2 alignment verification.
        const target = 'ref' in action && typeof action.ref === 'string' ? refs.get(action.ref) : undefined;
        if (coordinator && errand) {
          const declaredEffect = defaultEffectForAction(action);
          const admitEffect = isPassiveAction(action) ? 'observe' : declaredEffect;
          const currentTabId = activeTabId();
          const primitive = primitiveForAction(action);
          const targetUrl = action.kind === 'navigate' ? action.url : undefined;
          const { approval } = options;
          const admitted = await coordinator.admit({
            errandId: errand.id,
            expectedEpoch: errand.control_epoch,
            actor: 'agent',
            effect: admitEffect,
            confirmedByPrincipal: approval !== undefined,
            ...(action.kind === 'navigate' && declaredEffect === 'navigate' ? { opensAddress: true } : {}),
          });
          if (!admitted.admitted && admitted.reason !== 'principal_confirmation_required')
            throw mapAdmitDenial(admitted.reason, admitted.controller);
          if (!isPassiveAction(action) && declaredEffect === 'pay_via_pay_tool') throw usePay();
          errand = admitted.errand;

          // Layer 1 deterministic secret-field refusal runs before Layer 2 judge or screenshots.
          if (target) {
            if (action.kind === 'type') {
              await refuseSensitiveFieldEntry(target, action.text);
            } else if (action.kind === 'select') {
              await refuseSensitiveFieldEntry(target, action.value);
            } else if (action.kind === 'key') {
              await refuseSensitiveFieldEntry(target, SPACE_KEY.test(action.key) ? ' ' : undefined);
            }
          }

          // Primitive-based alignment verifier for mutating actions.
          if (!isPassiveAction(action)) {
            const targetRef = 'ref' in action && typeof action.ref === 'string' ? action.ref : undefined;
            const targetCoordinates =
              action.kind === 'click' && 'x' in action ? { x: action.x, y: action.y } : undefined;
            // A declared commitment reaches the judge whatever the control says.
            const isFormSubmitOrCheckout =
              !PRINCIPAL_COMMIT_DECLARED_EFFECTS.has(declaredEffect) && (await mayCommit(page, action, target));
            const pressesOnEnter = await enterPresses(page, action, target);
            const compositorPage = options.composeJudgeImage ? undefined : await getCompositorPage();
            const review = {
              coordinator,
              errandId: errand.id,
              expectedEpoch: errand.control_epoch,
              actor: 'agent',
              primitive,
              declaredEffect,
              page,
              tabId: currentTabId,
              ...(targetRef ? { targetRef } : {}),
              ...(targetCoordinates ? { targetCoordinates } : {}),
              ...(action.kind === 'key' ? { keyName: action.key } : {}),
              ...(pressesOnEnter ? { enterPresses: pressesOnEnter } : {}),
              ...(targetUrl ? { targetUrl } : {}),
              ...(action.kind === 'navigate' && declaredEffect !== 'navigate' ? { isMutatingNavigate: true } : {}),
              ...(isFormSubmitOrCheckout ? { isFormSubmitOrCheckout: true } : {}),
              vetoTracker: sharedVetoTracker,
              ...(compositorPage ? { compositorPage } : {}),
              ...(options.composeJudgeImage ? { composeImage: options.composeJudgeImage } : {}),
              ...(options.evaluateJudge ? { evaluateJudge: options.evaluateJudge } : {}),
              signal: context.signal,
              skipClickCheck: !clicks,
            } satisfies Omit<VerifyActionAlignmentInput, 'timeoutMs'>;
            const stopFor = async (
              outcome: Exclude<VerifyActionAlignmentOutcome, { status: 'allow' }>,
            ): Promise<LeanBatchStop> =>
              outcome.status === 'escalate'
                ? askToConfirm(admitted.errand, page, options, outcome, action, declaredEffect, context.signal)
                : alignmentStop(outcome);
            const reviewTimeout = () => Math.min(12_000, context.remaining());
            askWith = async (question) => {
              const asked = await verifyBrowserActionAlignment({
                ...review,
                confirmDialog: question,
                timeoutMs: reviewTimeout(),
              });
              // A site's question always goes to the principal, so a pass here means the review itself broke.
              if (asked.status === 'allow') throw new BrowserExecutionError();
              return stopFor(asked);
            };
            const alignment = await verifyBrowserActionAlignment({
              ...review,
              confirmedByPrincipal: approval !== undefined,
              ...(approval?.confirm_dialog !== undefined ? { confirmDialog: approval.confirm_dialog } : {}),
              timeoutMs: reviewTimeout(),
            });
            if (alignment.status !== 'allow') throw await stopFor(alignment);
            witness = alignment.witness;
            if (!admitted.admitted) throw mapAdmitDenial(admitted.reason);
            if (navigatedCount !== verifiedNavCount) throw new LeanBatchStop('navigated');
            if (approval) {
              if (!alignment.binding || !approvalCovers(approval, alignment.binding)) {
                throw new LeanBatchStop('needs_principal', 'judge_confirm', APPROVAL_LAPSED);
              }
              approved = {
                coordinator,
                request: {
                  errandId: errand.id,
                  expectedEpoch: errand.control_epoch,
                  mandateRevision: approval.mandate_revision,
                  decisionId: approval.decision_id,
                  effect: declaredEffect,
                },
                current: () =>
                  !context.signal.aborted &&
                  context.remaining() > 0 &&
                  activeTabId() === currentTabId &&
                  navigatedCount === verifiedNavCount,
              };
            }
          }
        }

        // The judge verdict covers the document at admission. Stop before a ref-free or mutating action runs on a newer document.
        if (!isPassiveAction(action) && navigatedCount !== verifiedNavCount) {
          throw new LeanBatchStop('navigated');
        }

        if (!isPassiveAction(action)) repeatSafe = false;

        const settleBudget = {
          settleMs: 500,
          loadCapMs: Math.min(10_000, context.remaining()),
          requestCapMs: Math.min(5_000, context.remaining()),
          quietMs: 100,
          capMs: Math.min(3_000, context.remaining()),
          signal: context.signal,
        };

        dialogs.takeDeclined();
        switch (action.kind) {
          case 'observe':
            break;

          case 'tabs': {
            if (action.operation === 'list') {
              const list = tabManager
                ? tabManager.tabsForErrand(context.job.id).map((t) => ({
                    tab_id: t.tabId,
                    url: sanitizeBrowserUrl(page, t.url) ?? t.url,
                    active: t.activeForAgent,
                    opener_tab_id: t.openerTabId,
                  }))
                : [
                    {
                      tab_id: 'tab-main',
                      url: sanitizeBrowserUrl(page, page.url()) ?? page.url(),
                      active: true,
                      opener_tab_id: null,
                    },
                  ];
              data = { tabs: list };
            } else if (action.operation === 'select') {
              if (!tabManager || !action.tab_id) {
                throw new LeanBatchStop('not_actionable', 'target_detached', 'Tab not found.');
              }
              const nextPage = tabManager.selectAgentTab(context.job.id, action.tab_id);
              if (!nextPage || nextPage.isClosed()) {
                throw new LeanBatchStop('not_actionable', 'target_detached', `Tab ${action.tab_id} is unavailable.`);
              }
              page.off('framenavigated', onNavigated);
              page = nextPage;
              page.on('framenavigated', onNavigated);
              await dialogs.attend(page);
              tabChanged = true;
              data = { selected_tab_id: action.tab_id };
            } else if (action.operation === 'close') {
              if (!tabManager || !action.tab_id) {
                throw new LeanBatchStop('not_actionable', 'target_detached', 'Tab not found.');
              }
              const allTabs = tabManager.tabsForErrand(context.job.id);
              if (allTabs.length <= 1) {
                throw new LeanBatchStop(
                  'blocked_policy',
                  'effect_forbidden',
                  'Cannot close the last open tab in an errand.',
                );
              }
              const closed = await tabManager.closeTab(context.job.id, action.tab_id);
              if (!closed) {
                throw new LeanBatchStop('not_actionable', 'target_detached', `Tab ${action.tab_id} was not found.`);
              }
              const nextActive = tabManager.activeTabForAgent(context.job.id);
              if (nextActive && nextActive !== page && !nextActive.isClosed()) {
                page.off('framenavigated', onNavigated);
                page = nextActive;
                page.on('framenavigated', onNavigated);
                await dialogs.attend(page);
              }
              tabChanged = true;
              data = { closed_tab_id: action.tab_id };
            }
            break;
          }

          case 'navigate': {
            if (identityContext !== 'guest') {
              const lease = await new SiteLeaseStore(context.store.db).acquire(
                context.job.id,
                action.url,
                identityContext,
              );
              await context.wakeWaiters(lease.waitingJobs, `${context.request.id}:navigate`);
              if (!lease.acquired) throw new LeanBatchStop('waiting_for_profile');
            }
            await runModalRaced(page, async () => {
              try {
                await press(
                  () => page.goto(action.url, { waitUntil: 'domcontentloaded', timeout: context.remaining() }),
                  settleBudget,
                );
              } catch (error) {
                if (error instanceof Error && /^page\.goto: net::ERR_[A-Z0-9_]+\b/u.test(error.message)) {
                  throw new LeanBatchStop('transient_error', undefined, 'Navigation network error.');
                }
                throw error;
              }
            });
            break;
          }

          case 'click': {
            if ('x' in action) {
              await runModalRaced(page, async () => {
                await assertWitnessFresh(page, witness, 'Target changed before coordinate click.');
                await press(
                  () =>
                    witness
                      ? clickControl(witness.handle, { timeout: Math.min(ACTIONABLE_WAIT_MS, context.remaining()) })
                      : page.mouse.click(action.x, action.y),
                  settleBudget,
                );
              });
            } else if (target) {
              await runModalRaced(page, async () => {
                const clickHandle: ElementHandle = witness ? witness.handle : target.element;
                await assertWitnessFresh(page, witness, 'Target changed before click.');
                await press(
                  () => clickControl(clickHandle, { timeout: Math.min(ACTIONABLE_WAIT_MS, context.remaining()) }),
                  settleBudget,
                );
              });
            }
            break;
          }

          case 'hover': {
            if (target) {
              await target.element.hover({ timeout: Math.min(ACTIONABLE_WAIT_MS, context.remaining()) });
            }
            break;
          }

          case 'type': {
            if (target) {
              await refuseSensitiveFieldEntry(target, action.text);
              await runModalRaced(page, async () => {
                await assertWitnessFresh(page, witness, 'Target changed before typing.');
                const typeHandle: ElementHandle = witness ? witness.handle : target.element;
                await press(
                  () => typeHandle.fill(action.text, { timeout: Math.min(ACTIONABLE_WAIT_MS, context.remaining()) }),
                  { ...settleBudget, settleMs: 150 },
                );
              });
            }
            break;
          }

          case 'select': {
            if (target) {
              await refuseSensitiveFieldEntry(target, action.value);
              await runModalRaced(page, async () => {
                await assertWitnessFresh(page, witness, 'Target changed before select.');
                const selectHandle: ElementHandle = witness ? witness.handle : target.element;
                await press(
                  () =>
                    selectHandle.selectOption(action.value, {
                      timeout: Math.min(ACTIONABLE_WAIT_MS, context.remaining()),
                    }),
                  { ...settleBudget, settleMs: 150 },
                );
              });
            }
            break;
          }

          case 'key': {
            if (target) {
              await refuseSensitiveFieldEntry(target, SPACE_KEY.test(action.key) ? ' ' : undefined);
            }
            const isActivating = ENTER_KEY.test(action.key) || SPACE_KEY.test(action.key);
            await runModalRaced(page, async () => {
              await assertWitnessFresh(page, witness, 'Target changed before key activation.');
              const keyHandle: ElementHandle | undefined = witness ? witness.handle : target?.element;
              await press(
                () =>
                  keyHandle
                    ? pressKey(keyHandle, action.key, Math.min(ACTIONABLE_WAIT_MS, context.remaining()))
                    : page.keyboard.press(action.key),
                isActivating ? settleBudget : undefined,
              );
            });
            break;
          }

          case 'scroll': {
            const amount = action.amount ?? 600;
            await page.mouse.wheel(
              action.direction === 'left' ? -amount : action.direction === 'right' ? amount : 0,
              action.direction === 'up' ? -amount : action.direction === 'down' ? amount : 0,
            );
            break;
          }

          case 'wait': {
            if (action.ms !== undefined) {
              await abortableDelay(Math.min(action.ms, context.remaining()), context.signal);
            } else if (action.text) {
              const timeout = Math.min(context.remaining(), action.timeout_ms ?? 10_000);
              await page.getByText(action.text, { exact: false }).first().waitFor({ state: 'visible', timeout });
            } else {
              const timeout = Math.min(context.remaining(), action.timeout_ms ?? 10_000);
              await page.waitForLoadState('domcontentloaded', { timeout });
            }
            break;
          }

          case 'upload': {
            if (target) {
              const policy = await browserAvailability();
              if (!policy.available) throw new LeanBatchStop('transient_error', undefined, 'Browser is unavailable.');
              const staged = await stageBrowserUpload(
                sessionDir(context.session.agent_group_id, context.session.id),
                path.join(policy.paths.stagingDir, 'uploads'),
                action.path,
              );
              let retained = false;
              try {
                await context.assertActive();
                await assertWitnessFresh(page, witness, 'Target changed before file upload.');
                const uploadHandle: ElementHandle = witness ? witness.handle : target.element;
                const modalCtrl = attachModalController(page);
                const openChoosers = modalCtrl
                  .pending()
                  .filter(
                    (entry): entry is Extract<ModalStateEntry, { readonly kind: 'filechooser' }> =>
                      entry.kind === 'filechooser',
                  );
                if (openChoosers.length > 0) {
                  let matchingChooser: Extract<ModalStateEntry, { readonly kind: 'filechooser' }> | undefined;
                  for (const entry of openChoosers) {
                    if (await fileChooserMatchesHandle(entry.chooser, uploadHandle)) {
                      matchingChooser = entry;
                      break;
                    }
                  }
                  if (!matchingChooser) {
                    throw modalStopFromEntry(openChoosers[0]!);
                  }
                  const chooserId = matchingChooser.id;
                  let resolved = false;
                  await press(async () => {
                    resolved = await modalCtrl.resolveFileChooser(chooserId, [staged.path]);
                  });
                  if (!resolved) {
                    throw new LeanBatchStop(
                      'not_actionable',
                      'target_detached',
                      'Pending file chooser is no longer active.',
                    );
                  }
                } else {
                  await runModalRaced(page, () =>
                    press(() => uploadHandle.setInputFiles(staged.path, { timeout: context.remaining() }), {
                      ...settleBudget,
                      settleMs: 150,
                    }),
                  );
                }
                retainBrowserUpload(page, staged);
                retained = true;
              } finally {
                if (!retained) await staged.remove();
              }
            }
            break;
          }

          case 'download': {
            if (target) {
              const policy = await browserAvailability();
              if (!policy.available) throw new LeanBatchStop('transient_error', undefined, 'Browser is unavailable.');
              data = await captureBrowserDownload(
                context,
                page,
                path.join(policy.paths.stagingDir, 'downloads'),
                index,
                async () => {
                  const clickHandle = witness ? witness.handle : target.element;
                  await assertWitnessFresh(page, witness, 'Target changed before download click.');
                  await press(() =>
                    clickControl(clickHandle, { timeout: Math.min(ACTIONABLE_WAIT_MS, context.remaining()) }),
                  );
                },
              );
            }
            break;
          }
        }

        if (dialogs.stoppedHalfway) throw mapAdmitDenial('effect_outcome_unknown');
        const question = dialogs.takeDeclined();
        if (question && INPUT_KINDS.has(action.kind)) throw await declinedQuestionStop(question, askWith);

        results[index] = { index, status: 'completed', ...data };

        // Stop the batch if the active document or tab changed so subsequent refs are never clicked blindly.
        const switchedTab = action.kind === 'tabs' && (action.operation === 'select' || action.operation === 'close');
        if ((navigatedCount !== verifiedNavCount || switchedTab) && index < actions.length - 1) {
          stop = new LeanBatchStop('navigated');
          break;
        }
        // eslint-disable-next-line no-catch-all/no-catch-all -- Action failures map into structured browser stop reasons.
      } catch (error) {
        stop = mapRuntimeError(error, context, page);
        if (BROWSER_DIAGNOSTIC_RULES.has(stop.reason)) {
          captureBrowserDiagnosticRefusal(page)('action' as BrowserHostRefusal, undefined, stop.reason, stop.cause);
        }
        results[index] = {
          index,
          status: 'stopped',
          reason: stop.reason,
          ...(stop.cause ? { cause: stop.cause } : {}),
        };
        break;
      } finally {
        await witness?.dispose();
      }
    }
    // eslint-disable-next-line no-catch-all/no-catch-all -- Batch-level failures map into structured browser stop reasons.
  } catch (error) {
    stop = mapRuntimeError(error, context, page);
    if (BROWSER_DIAGNOSTIC_RULES.has(stop.reason)) {
      captureBrowserDiagnosticRefusal(page)('target' as BrowserHostRefusal, undefined, stop.reason, stop.cause);
    }
    results[0] = { index: 0, status: 'stopped', reason: stop.reason, ...(stop.cause ? { cause: stop.cause } : {}) };
  } finally {
    page.off('framenavigated', onNavigated);
    await disposeBrowserRefs(refs);
  }

  // Detect any newly opened tabs without silently switching the agent's active tab.
  const openedByLastAction: Array<{ readonly tab_id: string; readonly url: string }> = [];
  if (tabManager) {
    for (const tab of tabManager.tabsForErrand(context.job.id)) {
      if (!knownTabIds.has(tab.tabId)) {
        openedByLastAction.push({
          tab_id: tab.tabId,
          url: sanitizeBrowserUrl(page, tab.url) ?? tab.url,
        });
      }
    }
  }

  // A batch finishing after a handoff must not publish the principal's private URL.
  if (coordinator && errand && !page.isClosed()) {
    const safeUrl = sanitizeBrowserUrl(page, page.url());
    if (safeUrl) {
      await context.store.db
        .run(
          'UPDATE gws_ea_browser_errands SET current_url = ?, updated_at = ? WHERE id = ? AND control_epoch = ? AND private_mode = 0',
          safeUrl,
          new Date().toISOString(),
          errand.id,
          errand.control_epoch,
        )
        .catch(() => undefined);
    }
  }

  // Selective vision + Playwright 1.64 native AI ref observation with *, aria-modal, hints, and nonce framing.
  const closingAction = actions.at(-1);
  const explicitAnnotate = closingAction?.kind === 'observe' && closingAction.annotate === true;
  const scopedWithin =
    closingAction?.kind === 'observe' && closingAction.within && results.at(-1)?.status === 'completed'
      ? closingAction.within
      : undefined;

  let screenshotReason: ObservationScreenshotReason | undefined;
  if (explicitAnnotate) screenshotReason = 'explicit_annotate';
  else if (postHandbackSnapshot) screenshotReason = 'post_handback';
  else if (tabChanged || openedByLastAction.length > 0) screenshotReason = 'tab_change';
  else if (stop?.reason === 'not_actionable') screenshotReason = 'not_actionable';
  else if (navigatedCount > 0 || actions.some((a) => a.kind === 'navigate')) screenshotReason = 'navigation';

  let observation: ErrandPageObservation | undefined;
  let unread = false;
  if (!page.isClosed()) {
    /* eslint-disable no-catch-all/no-catch-all -- observation failure after action degrades cleanly without masking primary stop */
    try {
      const obsCompositorPage = explicitAnnotate && !options.composeAnnotated ? await getCompositorPage() : undefined;
      observation = await observeErrandPage(page, context.assertActive, {
        remaining: context.remaining,
        signal: context.signal,
        identityContext: errand?.identity_context,
        ...(scopedWithin ? { within: scopedWithin, continuity: 'document' as const } : {}),
        ...(screenshotReason ? { screenshotReason } : {}),
        ...(explicitAnnotate ? { annotate: true } : {}),
        ...(obsCompositorPage ? { compositorPage: obsCompositorPage } : {}),
        ...(options.composeAnnotated ? { composeAnnotated: options.composeAnnotated } : {}),
      });
    } catch (obsError) {
      // What the batch did already happened, so a page that cannot be read afterwards must not look like a failed action.
      if (!stop && repeatSafe) stop = mapRuntimeError(obsError, context, page);
      else unread = true;
    }
    /* eslint-enable no-catch-all/no-catch-all */
  }

  const screenshot = observation?.screenshot_jpeg_base64;
  const images = screenshot ? [{ mime_type: 'image/jpeg' as const, data: screenshot }] : [];
  // The picture travels once, as an image the agent can see rather than text it cannot read.
  if (observation) observation = { ...observation, screenshot_jpeg_base64: undefined };

  return {
    ...(stop
      ? {
          status: 'stopped' as const,
          reason: stop.reason,
          ...(stop.cause ? { cause: stop.cause } : {}),
          ...(stop.detail ? { detail: stop.detail } : {}),
          ...(stop.extra?.modal ? { modal: stop.extra.modal } : {}),
          ...(stop.extra?.decisionId ? { decision_id: stop.extra.decisionId } : {}),
          ...(stop.extra?.chatApproval ? { chat_approval: stop.extra.chatApproval } : {}),
          ...(stop.extra?.browserUrl ? { browser_url: stop.extra.browserUrl } : {}),
        }
      : {
          status: 'completed' as const,
          ...(unread ? { detail: 'The page could not be read afterwards. Observe before going on.' } : {}),
        }),
    actions: results,
    ...(openedByLastAction.length > 0 ? { opened_by_last_action: openedByLastAction } : {}),
    ...(dialogs.answered.length > 0 ? { dialogs: dialogs.answered } : {}),
    ...(images.length > 0 ? { images } : {}),
    ...(observation ? { observation } : {}),
    repeat_safe: repeatSafe,
  };
}

export const browserAction: BrowserQueuedAction = {
  validate: validateBrowserBatch,
  execute: executeBrowserBatch,
};
