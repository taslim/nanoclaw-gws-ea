/**
 * Lean, site-agnostic browser execution engine built on Playwright 1.64 native AI refs,
 * vendored OSS bounded settling (`waitForCompletion` + `waitForStableDom`), Playwright MCP
 * `ModalState`, single-transaction `ErrandControlCoordinator.admit()`, primitive-based
 * Haiku alignment verification (`judge.ts`), explicit `tabs` management, and selective vision.
 */
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { errors, type ElementHandle, type Page } from 'playwright-core';

import { invalidArgs } from '../../cli/delivery-action.js';
import { isRecord } from '../../gws-ea/validation.js';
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
import { activateNativeActionControl, type NativeActionBinding } from './authentication-submit.js';
import { entryRefusal } from './authentication-signatures.js';
import { browserAvailability } from './availability.js';
import { clickControl, clickWasCovered, prepareClick, type ClickPoint } from './click.js';
import {
  confirmationAmount,
  describeConfirmation,
  postBrowserConfirmation,
  publishConfirmation,
  type BrowserConfirmation,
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
  decisionDeadline,
  decisionExpired,
  ErrandControlCoordinator,
  hasErrandCredentialFilled,
  type AdmitDenialReason,
  type ApprovedInputRequest,
  type BrowserActionEffect,
  type BrowserErrandRow,
  type BrowserIdentityContext,
} from './errands.js';
import { captureBrowserDownload, retainBrowserUpload, stageBrowserUpload } from './files.js';
import {
  buildActionMaterialFacts,
  buildOneUseDecisionBinding,
  captureElementSnapshot,
  computeActionMaterialFactsDigest,
  confirmationControl,
  needsInputBinding,
  principalInputReview,
  ConsecutiveVetoTracker,
  PRINCIPAL_COMMIT_DECLARED_EFFECTS,
  verifyBrowserActionAlignment,
  verifyPinnedHandleWitness,
  type BrowserActionPrimitive,
  type BrowserJudgeVerdict,
  type OneUseDecisionBinding,
  type PinnedHandleWitness,
  type VerifyActionAlignmentOutcome,
} from './judge.js';
import { SiteLeaseStore } from './leases.js';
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
import { withinTime } from './page-targets.js';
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
  readonly oneTimeCode: boolean;
  readonly inputMode: string;
  readonly maxLength: number;
}

const READ_FIELD_META_FN = new Function(
  'el',
  `if (!el) return { card: false, credential: false, masked: false, oneTimeCode: false, inputMode: '', maxLength: -1 };
  const type = String(el.getAttribute('type') || '').toLowerCase();
  const ac = String(el.getAttribute('autocomplete') || '').toLowerCase();
  const nameId = (String(el.getAttribute('name') || '') + ' ' + String(el.id || '')).toLowerCase();
  const masked = type === 'password' || (typeof window.getComputedStyle === 'function' && String(window.getComputedStyle(el).webkitTextSecurity || '') !== 'none' && String(window.getComputedStyle(el).webkitTextSecurity || '') !== '');
  const card = /cc-number|cc-csc|cc-exp|card.?number|cvv|cvc/u.test(ac + ' ' + nameId);
  const oneTimeCode = ac.split(/\\s+/u).includes('one-time-code') || /otp|totp|2fa|verification.?code/u.test(nameId);
  const credential = masked || ac.split(/\\s+/u).some((t) => t === 'current-password' || t === 'new-password');
  const maxLength = typeof el.maxLength === 'number' ? el.maxLength : -1;
  return { card, credential, masked, oneTimeCode, inputMode: String(el.getAttribute('inputmode') || ''), maxLength };`,
) as (el: unknown) => RawFieldMeta;

type HostSubmitClassification = 'none' | 'form_submit' | 'checkout_or_spend_commit';

const CHECK_FORM_SUBMIT_OR_CHECKOUT_BODY = `
  if (!el || !el.isConnected || el === document.body || el === document.documentElement) return 'none';
  const SPEND_CHECKOUT_LABEL_RE = /\\b(?:checkout|check\\s+out|place\\s+(?:your\\s+)?order|complete\\s+(?:order|purchase|booking|reservation|payment|enrollment)|confirm\\s+(?:and\\s+pay|order|purchase|booking|reservation|payment|transfer|wire)|pay\\s+(?:now|[$€£¥₦₹₩₺]|r\\$|nt\\$|\\d)|buy\\s+(?:now|[$€£¥₦₹₩₺]|\\d)|purchase(?:\\s+\\w+)?|authorize\\s+(?:\\S+\\s+)?payment|submit\\s+(?:order|payment|booking|buy\\s+order|wire)|send\\s+(?:wire|payment|money)|subscribe|donate)\\b|^(?:pay|purchase|book\\s+now|reserve(?:\\s+\\w+)?|subscribe|donate)$/iu;
  const OTHER_COMMIT_LABEL_RE = /\\b(?:complete\\s+registration|confirm\\s+(?:cancellation|appointment)|submit\\s+application|delete\\s+account|cancel\\s+(?:subscription|booking|flight|order))\\b|^submit$/iu;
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
  if (mode === 'enter' && tag0 === 'input' && type0 !== 'button' && type0 !== 'reset' && el.form) {
    const defaultSubmitter =
      typeof el.form.querySelector === 'function'
        ? el.form.querySelector('button:not([type="button"]):not([type="reset"]), input[type="submit"], input[type="image"]')
        : null;
    const submitLabel = labelFor(defaultSubmitter);
    if (submitLabel && submitLabel.length <= 80 && SPEND_CHECKOUT_LABEL_RE.test(submitLabel)) {
      return 'checkout_or_spend_commit';
    }
    return 'form_submit';
  }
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
    return 'none';
  }
  const label = labelFor(target);
  const isCheckoutLabel = Boolean(label && label.length <= 80 && SPEND_CHECKOUT_LABEL_RE.test(label));
  const isOtherCommitLabel = Boolean(label && label.length <= 80 && OTHER_COMMIT_LABEL_RE.test(label));
  if (tag === 'input') {
    const inputType = String(target.getAttribute('type') || 'text').toLowerCase();
    if (inputType !== 'submit' && inputType !== 'image') return 'none';
    return isCheckoutLabel ? 'checkout_or_spend_commit' : 'form_submit';
  }
  if (tag === 'button') {
    const explicitType = String(target.getAttribute('type') || '').toLowerCase();
    const isSubmitButton =
      explicitType === 'submit' ||
      target.hasAttribute('formaction') ||
      Boolean(target.form && explicitType !== 'button' && explicitType !== 'reset');
    if (isCheckoutLabel) return 'checkout_or_spend_commit';
    if (isSubmitButton || isOtherCommitLabel) return 'form_submit';
    return 'none';
  }
  if (tag !== 'a' && role !== 'button' && role !== 'link') {
    return 'none';
  }
  if (isCheckoutLabel) return 'checkout_or_spend_commit';
  if (isOtherCommitLabel) return 'form_submit';
  return 'none';
`;

const CHECK_ELEMENT_SUBMIT_OR_CHECKOUT_FN = new Function('el', 'mode', CHECK_FORM_SUBMIT_OR_CHECKOUT_BODY) as (
  el: unknown,
  mode: 'click' | 'enter' | 'space',
) => HostSubmitClassification;

const CHECK_ACTIVE_ELEMENT_SUBMIT_OR_CHECKOUT_FN = new Function(
  'mode',
  `const el = document.activeElement;\n${CHECK_FORM_SUBMIT_OR_CHECKOUT_BODY}`,
) as (mode: 'click' | 'enter' | 'space') => HostSubmitClassification;

async function detectHostFormSubmitOrCheckout(
  page: Page,
  action: BrowserAction,
  target: PinnedBrowserRef | undefined,
): Promise<HostSubmitClassification> {
  let mode: 'click' | 'enter' | 'space' | undefined;
  if (action.kind === 'click' && 'ref' in action) {
    mode = 'click';
  } else if (action.kind === 'key') {
    if (ENTER_KEY.test(action.key)) mode = 'enter';
    else if (SPACE_KEY.test(action.key)) mode = 'space';
  }
  if (!mode) return 'none';
  /* eslint-disable no-catch-all/no-catch-all -- detached targets fail during action execution rather than triggering the judge */
  try {
    if (target) {
      return await target.element.evaluate(CHECK_ELEMENT_SUBMIT_OR_CHECKOUT_FN, mode);
    }
    if (action.kind === 'key') {
      return await page.evaluate(CHECK_ACTIVE_ELEMENT_SUBMIT_OR_CHECKOUT_FN, mode);
    }
    return 'none';
  } catch {
    return 'none';
  }
  /* eslint-enable no-catch-all/no-catch-all */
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

interface ConfirmedInput {
  readonly witness: PinnedHandleWitness;
  readonly binding: NativeActionBinding;
  readonly deadline: number;
  readonly coordinator: ErrandControlCoordinator;
  readonly request: ApprovedInputRequest;
  readonly remaining: () => number;
  readonly stillAuthorized: (authorized: () => Promise<boolean>) => Promise<boolean>;
}

async function dispatchConfirmedInput(page: Page, grant: ConfirmedInput, key?: string): Promise<void> {
  const { handle } = grant.witness;
  const changed = new LeanBatchStop(
    'needs_principal',
    'judge_confirm',
    'The page changed or the approval expired before input. Stop and request fresh confirmation.',
  );
  const result = await grant.coordinator.runApprovedInput(grant.request, async (authorized) => {
    const waitUntil = Math.min(Date.now() + Math.min(ACTIONABLE_WAIT_MS, grant.remaining()), grant.deadline);
    const stillAuthorized = () => grant.stillAuthorized(authorized);
    // Focus and scroll run page handlers. A revoked grant must stop before
    // preparation as well as before the press, character and release.
    // Verify after claiming the grant so a changed target cannot revive it.
    const remaining = waitUntil - Date.now();
    if (
      !(remaining > 0) ||
      !(await withinTime(verifyPinnedHandleWitness(page, grant.witness), remaining).catch(() => null))?.ok
    )
      return 'changed';
    const left = waitUntil - Date.now();
    if (!(left > 0) || !(await withinTime(stillAuthorized(), left).catch(() => false))) return 'changed';
    const budget = waitUntil - Date.now();
    if (!(budget > 0)) return 'changed';
    let position: ClickPoint | undefined;
    try {
      if (key) await withinTime(handle.focus(), budget);
      else position = await prepareClick(handle, budget);
      // eslint-disable-next-line no-catch-all/no-catch-all -- No activation was sent if the control vanished or preparation timed out.
    } catch {
      return 'changed';
    }
    if (!(Date.now() < waitUntil)) return 'changed';
    return activateNativeActionControl(
      handle,
      grant.binding,
      waitUntil,
      stillAuthorized,
      key ? { kind: 'key', key } : { kind: 'click', position },
    );
  });
  if (result === 'changed') throw changed;
  if (result === 'uncertain') throw mapAdmitDenial('effect_outcome_unknown');
}

function mapAdmitDenial(reason: AdmitDenialReason, controller?: string): LeanBatchStop {
  switch (reason) {
    case 'waiting_for_profile':
      return new LeanBatchStop('waiting_for_profile', undefined, 'Another errand currently holds this profile.');
    case 'not_agent_controlled':
    case 'not_principal_controlled':
      return new LeanBatchStop(
        'needs_principal',
        'not_agent_controlled',
        controller ? `Errand is currently controlled by ${controller}.` : 'Errand is not under agent control.',
      );
    case 'principal_confirmation_required':
      return new LeanBatchStop(
        'needs_principal',
        'principal_confirmation_required',
        'Principal confirmation is required before committing in principal context.',
      );
    case 'effect_outcome_unknown':
      return new LeanBatchStop(
        'needs_principal',
        'effect_outcome_unknown',
        'Previous submission outcome is unknown; settle or confirm before retrying.',
      );
    case 'reconciliation_required':
      return new LeanBatchStop(
        'blocked_policy',
        'reconciliation_required',
        'Observe the page after takeover and call exit_reconciliation before mutating.',
      );
    case 'spend_forbidden':
      return new LeanBatchStop('blocked_policy', 'spend_forbidden', 'Errand mandate forbids spend or commit actions.');
    case 'effect_forbidden':
      return new LeanBatchStop('blocked_policy', 'effect_forbidden', 'Declared action effect is outside the mandate.');
    case 'errand_terminal':
      return new LeanBatchStop('blocked_policy', 'errand_terminal', 'Errand has already ended.');
    case 'stale_epoch':
      return new LeanBatchStop('transient_error', 'stale_epoch', 'Errand control epoch changed.');
    case 'not_found':
      return new LeanBatchStop('transient_error', undefined, 'Browser errand record was not found.');
    default: {
      const unreachable: never = reason;
      return new LeanBatchStop('transient_error', undefined, String(unreachable));
    }
  }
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
  const pub = toPublicModalState(entry);
  return new LeanBatchStop(
    'needs_principal',
    entry.kind === 'dialog' ? 'modal_dialog' : 'modal_filechooser',
    entry.kind === 'dialog'
      ? `A ${entry.dialogType} dialog is open on the page and needs principal input or takeover.`
      : 'A native file chooser is open on the page.',
    { modal: pub as unknown as Record<string, unknown> },
  );
}

async function runModalRaced<T>(page: Page, action: () => Promise<T>, allowExistingFileChooser = false): Promise<T> {
  const controller = attachModalController(page, { autoDismissDialogs: false });
  const pending = controller.pending();
  if (pending.length > 0) {
    const first = pending[0]!;
    if (!(allowExistingFileChooser && first.kind === 'filechooser')) {
      throw modalStopFromEntry(first);
    }
  }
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

type BrowserDecisionOffer =
  | { readonly kind: 'stop'; readonly expiresAt: string; readonly mandateRevision: number }
  | { readonly kind: 'web'; readonly binding: OneUseDecisionBinding }
  | {
      readonly kind: 'chat';
      readonly binding: OneUseDecisionBinding;
      readonly confirmation: BrowserConfirmation;
      readonly signal: AbortSignal;
    };

function stopOffer(binding: OneUseDecisionBinding): BrowserDecisionOffer {
  return { kind: 'stop', expiresAt: binding.expires_at, mandateRevision: binding.mandate_revision };
}

// Only a verified action can offer approval. An ambiguous charge, an opaque
// click or a failed inspection requires direct control on the browser page.
function decisionOffer(
  alignment: Extract<VerifyActionAlignmentOutcome, { binding: OneUseDecisionBinding }>,
  review: ReturnType<typeof principalInputReview>,
  declaredEffect: BrowserActionEffect,
  liveTargetDigest: string,
  page: Page,
  signal: AbortSignal,
): BrowserDecisionOffer {
  const stop = stopOffer(alignment.binding);
  if (review === 'takeover') return stop;
  if (alignment.status !== 'escalate' || !alignment.rpcOk || alignment.promptInjectionDetected) return stop;
  const { control, verdict } = alignment;
  if (
    !verdict?.aria_matches_visual ||
    verdict.recurring_terms_visible ||
    verdict.observed_action === 'pay_or_charge' ||
    verdict.observed_action === 'uncertain' ||
    declaredEffect === 'pay_via_pay_tool'
  )
    return stop;
  if (review === 'bound' && (!control || alignment.binding.target_digest !== liveTargetDigest)) return stop;
  const digest = reviewDigest(verdict, control?.digest);
  if (!digest) return stop;
  const binding = { ...alignment.binding, review_digest: digest };
  const confirmation =
    control && describeConfirmation(binding.origin, redactPageText(page, control.label), declaredEffect, verdict);
  return confirmation ? { kind: 'chat', binding, confirmation, signal } : { kind: 'web', binding };
}

async function openEscalationDecision(
  errand: BrowserErrandRow,
  page: Page,
  options: BrowserBatchOptions,
  input: {
    readonly title: string;
    readonly summary: string;
    readonly reason: string;
    readonly offer: BrowserDecisionOffer;
  },
): Promise<{
  readonly decisionId?: string;
  readonly browserUrl?: string;
  readonly chatApproval?: BrowserChatApproval;
}> {
  const { offer } = input;
  const binding = offer.kind === 'stop' ? undefined : offer.binding;
  const url = sanitizeBrowserUrl(page, page.url()) ?? page.url();
  if (options.openDecision) {
    return options.openDecision({
      errandId: errand.id,
      expectedEpoch: errand.control_epoch,
      title: input.title,
      summary: input.summary,
      reason: input.reason,
      url,
      binding,
    });
  }
  const publish = async () => {
    const opened = await openErrandDecision({
      errandId: errand.id,
      expectedEpoch: errand.control_epoch,
      expectedMandateRevision: offer.kind === 'stop' ? offer.mandateRevision : offer.binding.mandate_revision,
      kind: 'judge_confirm',
      // A restart before channel lookup must be recoverable once a reader
      // can see the decision as sending.
      ...(offer.kind === 'chat' ? { approvalId: `appr-${randomUUID()}` } : {}),
      prompt: {
        title: input.title,
        summary: input.summary,
        reason: input.reason,
        url,
        options: offer.kind === 'stop' ? ['Stop'] : ['Approve', 'Deny'],
      },
      expiresAt: offer.kind === 'stop' ? offer.expiresAt : offer.binding.expires_at,
      ...(binding ? { binding: { ...binding } } : {}),
    });
    if (!opened.ok) return {};
    const chatApproval: BrowserChatApproval =
      offer.kind === 'chat'
        ? await postBrowserConfirmation(opened.errand, opened.decision, offer.confirmation)
        : 'unavailable';
    return {
      decisionId: opened.decision.id,
      chatApproval,
      ...(opened.webUrl ? { browserUrl: opened.webUrl } : {}),
    };
  };
  if (offer.kind !== 'chat') return publish();
  return (await publishConfirmation(offer.binding.decision_id, offer.signal, publish)) ?? {};
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function reviewDigest(verdict: BrowserJudgeVerdict, controlDigest?: string): string | undefined {
  const amount = confirmationAmount(verdict);
  if (amount === 'ambiguous') return undefined;
  return sha256Hex(
    JSON.stringify([
      verdict.observed_action,
      controlDigest ?? null,
      amount?.minor ?? null,
      amount?.currency ?? null,
      verdict.recurring_terms_visible === true,
    ]),
  );
}

function parseDecisionBinding(bindingJson: string | null): OneUseDecisionBinding | undefined {
  if (!bindingJson) return undefined;
  try {
    const parsed: unknown = JSON.parse(bindingJson);
    if (
      !isRecord(parsed) ||
      typeof parsed.decision_id !== 'string' ||
      (parsed.actor !== 'agent' && parsed.actor !== 'principal') ||
      typeof parsed.mandate_revision !== 'number' ||
      typeof parsed.origin !== 'string' ||
      typeof parsed.tab_id !== 'string' ||
      typeof parsed.document_url !== 'string' ||
      typeof parsed.target_digest !== 'string' ||
      typeof parsed.material_facts_digest !== 'string' ||
      (parsed.review_digest !== undefined && typeof parsed.review_digest !== 'string') ||
      typeof parsed.expires_at !== 'string'
    ) {
      return undefined;
    }
    return parsed as unknown as OneUseDecisionBinding;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

async function computeLiveTargetDigest(
  page: Page,
  action: BrowserAction,
  primitive: BrowserActionPrimitive,
  target: PinnedBrowserRef | undefined,
  verifiedUrl: string,
): Promise<string> {
  if (target) {
    const snap = await captureElementSnapshot(page, target.element).catch(() => undefined);
    if (snap) return snap.digest;
  }
  if (action.kind === 'click' && 'x' in action) {
    return sha256Hex(`coord:${action.x},${action.y}:${verifiedUrl}`);
  }
  const ref = 'ref' in action && typeof action.ref === 'string' ? action.ref : '';
  return sha256Hex(`${primitive}:${ref}::${verifiedUrl}`);
}

async function findMatchingApprovedJudgeDecision(
  coordinator: ErrandControlCoordinator,
  errand: BrowserErrandRow,
  live: {
    readonly origin: string;
    readonly tabId: string;
    readonly documentUrl: string;
    readonly targetDigest: string;
    readonly materialFactsDigest: string;
  },
): Promise<{ id: string; binding: OneUseDecisionBinding } | undefined> {
  const row = await coordinator.latestJudgeConfirmation(errand.id);
  if (
    !row ||
    row.status !== 'answered' ||
    row.control_epoch !== errand.control_epoch ||
    decisionExpired(row, Date.now()) ||
    !approvedDecisionAnswer(row.answer_json)
  )
    return undefined;
  const binding = parseDecisionBinding(row.binding_json);
  if (
    binding?.actor === 'agent' &&
    binding.mandate_revision === errand.mandate_revision &&
    binding.origin === live.origin &&
    binding.tab_id === live.tabId &&
    binding.document_url === live.documentUrl &&
    binding.target_digest === live.targetDigest &&
    binding.material_facts_digest === live.materialFactsDigest
  )
    return { id: row.id, binding: { ...binding, expires_at: decisionDeadline(row) ?? binding.expires_at } };
  return undefined;
}

async function buildDeniedStop(
  errand: BrowserErrandRow,
  page: Page,
  options: BrowserBatchOptions,
  declaredEffect: BrowserActionEffect,
  reason: AdmitDenialReason,
  controller?: string,
  offer?: BrowserDecisionOffer,
): Promise<LeanBatchStop> {
  const mapped = mapAdmitDenial(reason, controller);
  if (reason === 'principal_confirmation_required' && offer) {
    const card = await openEscalationDecision(errand, page, options, {
      title: offer.kind === 'stop' ? 'Blocked browser action' : 'Confirm browser action',
      summary:
        offer.kind === 'stop'
          ? 'Take over to review this action or stop.'
          : `Confirm ${declaredEffect} on ${sanitizeBrowserUrl(page, page.url()) ?? page.url()}.`,
      reason: 'principal_confirmation_required',
      offer,
    });
    return new LeanBatchStop('needs_principal', 'principal_confirmation_required', mapped.detail, card);
  }
  return mapped;
}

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
      () => executeLeanBatch(context, actions, page, options, coordinator, errand, identityContext),
    );
  } catch (error) {
    if (error instanceof ErrandFramesUnreadyError) {
      return { status: 'stopped', reason: 'blocked_address', cause: 'frames_unready', repeat_safe: true };
    }
    if (error instanceof ErrandSiteBusyError) {
      return { status: 'stopped', reason: 'waiting_for_profile', repeat_safe: true };
    }
    throw error;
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
      let confirmedInput: ConfirmedInput | undefined;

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
          const verifiedUrl = sanitizeBrowserUrl(page, page.url()) ?? 'about:blank';
          const origin = URL.canParse(verifiedUrl) ? new URL(verifiedUrl).origin : 'opaque';
          const currentTabId = activeTabId();
          const primitive = primitiveForAction(action);
          const keyName = action.kind === 'key' ? action.key : undefined;
          const targetUrl = action.kind === 'navigate' ? action.url : undefined;
          const liveMaterialFacts = buildActionMaterialFacts({
            declaredEffect,
            primitive,
            verifiedUrl,
            ...(keyName ? { keyName } : {}),
            ...(targetUrl ? { targetUrl } : {}),
          });
          const liveMaterialFactsDigest = computeActionMaterialFactsDigest({
            declaredEffect,
            primitive,
            verifiedUrl,
            ...(keyName ? { keyName } : {}),
            ...(targetUrl ? { targetUrl } : {}),
          });
          const passive = isPassiveAction(action);
          const liveTargetDigest = !passive
            ? await computeLiveTargetDigest(page, action, primitive, target, verifiedUrl)
            : '';
          const review = principalInputReview({ primitive, keyName });
          const matchedApprovedDecision =
            passive || review === 'takeover'
              ? undefined
              : await findMatchingApprovedJudgeDecision(coordinator, errand, {
                  origin,
                  tabId: currentTabId,
                  documentUrl: verifiedUrl,
                  targetDigest: liveTargetDigest,
                  materialFactsDigest: liveMaterialFactsDigest,
                });
          const confirmedByPrincipal = matchedApprovedDecision !== undefined;
          const admitted = await coordinator.admit({
            errandId: errand.id,
            expectedEpoch: errand.control_epoch,
            actor: 'agent',
            effect: admitEffect,
            confirmedByPrincipal,
          });
          if (!admitted.admitted && (admitted.reason !== 'principal_confirmation_required' || review !== 'bound')) {
            const denyBinding =
              admitted.reason === 'principal_confirmation_required'
                ? buildOneUseDecisionBinding({
                    decisionId: `dec-${randomUUID()}`,
                    actor: 'agent',
                    mandateRevision: errand.mandate_revision,
                    origin,
                    tabId: currentTabId,
                    documentUrl: verifiedUrl,
                    targetDigest: liveTargetDigest,
                    materialFacts: liveMaterialFacts,
                  })
                : undefined;
            throw await buildDeniedStop(
              errand,
              page,
              options,
              declaredEffect,
              admitted.reason,
              admitted.controller,
              denyBinding && (review === 'takeover' ? stopOffer(denyBinding) : { kind: 'web', binding: denyBinding }),
            );
          }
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
            const hostSubmitKind: HostSubmitClassification =
              PRINCIPAL_COMMIT_DECLARED_EFFECTS.has(declaredEffect) && admitted.mandate.spend.mode !== 'none'
                ? 'none'
                : await detectHostFormSubmitOrCheckout(page, action, target);
            if (admitted.mandate.spend.mode === 'none' && hostSubmitKind === 'checkout_or_spend_commit') {
              throw mapAdmitDenial('spend_forbidden');
            }
            const isFormSubmitOrCheckout = hostSubmitKind !== 'none';
            const errandHadFillCredentials = hasErrandCredentialFilled(errand.latest_facts_json);
            const compositorPage = options.composeJudgeImage ? undefined : await getCompositorPage();
            const alignment = await verifyBrowserActionAlignment({
              coordinator,
              errandId: errand.id,
              expectedEpoch: errand.control_epoch,
              actor: 'agent',
              primitive,
              declaredEffect,
              page,
              tabId: currentTabId,
              confirmedByPrincipal,
              errandHadFillCredentials,
              ...(targetRef ? { targetRef } : {}),
              ...(targetCoordinates ? { targetCoordinates } : {}),
              ...(action.kind === 'key' ? { keyName: action.key } : {}),
              ...(targetUrl ? { targetUrl } : {}),
              ...(action.kind === 'navigate' && declaredEffect !== 'navigate' ? { isMutatingNavigate: true } : {}),
              ...(isFormSubmitOrCheckout ? { isFormSubmitOrCheckout: true } : {}),
              ...(hostSubmitKind === 'checkout_or_spend_commit' ? { isHostDetectedCheckout: true } : {}),
              vetoTracker: sharedVetoTracker,
              ...(compositorPage ? { compositorPage } : {}),
              ...(options.composeJudgeImage ? { composeImage: options.composeJudgeImage } : {}),
              ...(options.evaluateJudge ? { evaluateJudge: options.evaluateJudge } : {}),
              signal: context.signal,
              timeoutMs: Math.min(12_000, context.remaining()),
              skipClickCheck: action.kind !== 'click' && action.kind !== 'download',
            });

            if (alignment.status === 'denied') {
              throw await buildDeniedStop(errand, page, options, declaredEffect, alignment.reason);
            }
            if (alignment.status === 'not_actionable') {
              // The target can change while the judge is answering. Do not
              // revive a matched approval if the old label reappears later.
              if (matchedApprovedDecision && alignment.reason === 'target_detached')
                await coordinator.retireJudgeConfirmation(matchedApprovedDecision.id);
              throw new LeanBatchStop(
                'not_actionable',
                alignment.reason === 'target_detached'
                  ? 'target_detached'
                  : clickWasCovered(alignment.detail)
                    ? 'target_covered'
                    : 'actionability_timeout',
                alignment.detail,
              );
            }
            if (alignment.status === 'cancelled_by_state_change') {
              throw new LeanBatchStop(
                'transient_error',
                'stale_epoch',
                `Alignment check cancelled: ${alignment.reason}.`,
              );
            }
            if (
              alignment.status === 'escalate' ||
              alignment.status === 'veto' ||
              alignment.status === 'halted_repeated_veto'
            ) {
              const cause: BrowserStopCause =
                alignment.status === 'halted_repeated_veto'
                  ? 'halted_repeated_veto'
                  : alignment.status === 'veto'
                    ? 'judge_veto'
                    : 'judge_confirm';
              const offer = decisionOffer(alignment, review, declaredEffect, liveTargetDigest, page, context.signal);
              const summary =
                offer.kind !== 'stop' || alignment.status !== 'escalate'
                  ? alignment.reason
                  : 'This action could not be verified for one-time approval. Take over to review it or stop. Payments require separate authorization.';
              const card = await openEscalationDecision(errand, page, options, {
                title: offer.kind === 'stop' ? 'Blocked browser action' : 'Confirm browser action',
                summary,
                reason: cause,
                offer,
              });
              throw new LeanBatchStop('needs_principal', cause, summary, card);
            }
            if (alignment.status === 'allow') {
              witness = alignment.witness;
              if (!admitted.admitted) {
                throw mapAdmitDenial(admitted.reason);
              }
              if (navigatedCount !== verifiedNavCount) {
                throw new LeanBatchStop('navigated');
              }
              if (matchedApprovedDecision) {
                const grant = matchedApprovedDecision.binding;
                const control =
                  needsInputBinding(primitive) && witness ? await confirmationControl(witness, origin) : undefined;
                const changed =
                  (needsInputBinding(primitive) &&
                    (!control || !grant.review_digest || control.digest !== alignment.photographedControlDigest)) ||
                  (grant.review_digest !== undefined &&
                    (!alignment.verdict ||
                      !alignment.rpcOk ||
                      reviewDigest(alignment.verdict, control?.digest) !== grant.review_digest ||
                      (witness && witness.snapshot.digest !== grant.target_digest)));
                // Retire an obsolete approval even if the site later returns to its old total.
                if (changed) {
                  await coordinator.retireJudgeConfirmation(matchedApprovedDecision.id);
                  throw new LeanBatchStop(
                    'needs_principal',
                    'judge_confirm',
                    'The action or amount changed. Stop and report the change. The previous approval no longer applies.',
                  );
                }
                if (control && witness) {
                  confirmedInput = {
                    witness,
                    binding: control.binding,
                    deadline: Date.parse(grant.expires_at),
                    coordinator,
                    request: {
                      errandId: admitted.errand.id,
                      expectedEpoch: admitted.errand.control_epoch,
                      mandateRevision: grant.mandate_revision,
                      decisionId: matchedApprovedDecision.id,
                      effect: declaredEffect,
                    },
                    remaining: () => context.remaining(),
                    stillAuthorized: async (authorized) => {
                      await context.assertActive();
                      return (
                        (await authorized()) &&
                        !context.signal.aborted &&
                        context.remaining() > 0 &&
                        activeTabId() === grant.tab_id &&
                        navigatedCount === verifiedNavCount &&
                        computeActionMaterialFactsDigest({
                          primitive,
                          declaredEffect,
                          ...(keyName ? { keyName } : {}),
                          verifiedUrl: sanitizeBrowserUrl(page, page.url()) ?? 'about:blank',
                        }) === grant.material_facts_digest
                      );
                    },
                  };
                } else if (!(await coordinator.consumeAnsweredJudgeConfirmDecision(matchedApprovedDecision.id))) {
                  throw new LeanBatchStop(
                    'needs_principal',
                    'judge_confirm',
                    'Previously approved confirmation was already used or superseded; request fresh confirmation.',
                  );
                }
              }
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
                await settleAfterAction(
                  page,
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
                if (witness) {
                  await assertWitnessFresh(page, witness, 'Target changed before coordinate click.');
                  await settleAfterAction(
                    page,
                    () => clickControl(witness!.handle, { timeout: Math.min(ACTIONABLE_WAIT_MS, context.remaining()) }),
                    settleBudget,
                  );
                } else {
                  await settleAfterAction(page, () => page.mouse.click(action.x, action.y), settleBudget);
                }
              });
            } else if (target) {
              await runModalRaced(page, async () => {
                const clickHandle: ElementHandle = witness ? witness.handle : target.element;
                if (!confirmedInput) await assertWitnessFresh(page, witness, 'Target changed before click.');
                await settleAfterAction(
                  page,
                  () =>
                    confirmedInput
                      ? dispatchConfirmedInput(page, confirmedInput)
                      : clickControl(clickHandle, { timeout: Math.min(ACTIONABLE_WAIT_MS, context.remaining()) }),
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
                await settleAfterAction(
                  page,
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
                await settleAfterAction(
                  page,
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
              if (!confirmedInput) await assertWitnessFresh(page, witness, 'Target changed before key activation.');
              const keyHandle: ElementHandle | undefined = witness ? witness.handle : target?.element;
              const press = (): Promise<void> => {
                if (confirmedInput) return dispatchConfirmedInput(page, confirmedInput, action.key);
                return keyHandle
                  ? keyHandle.press(action.key, { timeout: Math.min(ACTIONABLE_WAIT_MS, context.remaining()) })
                  : page.keyboard.press(action.key);
              };
              if (isActivating) {
                await settleAfterAction(page, press, settleBudget);
              } else {
                await press();
              }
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
                const modalCtrl = attachModalController(page, { autoDismissDialogs: false });
                const pendingModals = modalCtrl.pending();
                const openDialog = pendingModals.find((entry) => entry.kind === 'dialog');
                if (openDialog) {
                  throw modalStopFromEntry(openDialog);
                }
                const openChoosers = pendingModals.filter(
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
                  const resolved = await modalCtrl.resolveFileChooser(matchingChooser.id, [staged.path]);
                  if (!resolved) {
                    throw new LeanBatchStop(
                      'not_actionable',
                      'target_detached',
                      'Pending file chooser is no longer active.',
                    );
                  }
                } else {
                  await runModalRaced(page, () =>
                    settleAfterAction(
                      page,
                      () => uploadHandle.setInputFiles(staged.path, { timeout: context.remaining() }),
                      { ...settleBudget, settleMs: 150 },
                    ),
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
                  await clickControl(clickHandle, { timeout: Math.min(ACTIONABLE_WAIT_MS, context.remaining()) });
                },
              );
            }
            break;
          }
        }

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

  // Skip post-action observation if a blocking JS dialog pauses Chrome's renderer thread.
  const hasBlockingDialog =
    !page.isClosed() &&
    attachModalController(page, { autoDismissDialogs: false })
      .pending()
      .some((entry) => entry.kind === 'dialog');

  let observation: ErrandPageObservation | undefined;
  if (!page.isClosed() && !hasBlockingDialog) {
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
      if (!stop) {
        stop = mapRuntimeError(obsError, context, page);
      }
    }
    /* eslint-enable no-catch-all/no-catch-all */
  }

  const images: Array<{ mime_type: 'image/jpeg'; data: string }> = observation?.screenshot_jpeg_base64
    ? [{ mime_type: 'image/jpeg', data: observation.screenshot_jpeg_base64 }]
    : [];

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
      : { status: 'completed' as const }),
    actions: results,
    ...(openedByLastAction.length > 0 ? { opened_by_last_action: openedByLastAction } : {}),
    ...(images.length > 0 ? { images } : {}),
    ...(observation ? { observation } : {}),
    repeat_safe: repeatSafe,
  };
}

export const browserAction: BrowserQueuedAction = {
  validate: validateBrowserBatch,
  execute: executeBrowserBatch,
};
