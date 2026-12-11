import { classifyControlFacts, classifyNavigationUrl, defaultStopCause, pressesControl } from './control-policy.js';
import {
  beginBrowserDiagnosticAction,
  BROWSER_DIAGNOSTIC_RULES,
  captureBrowserDiagnosticRefusal,
  type BrowserHostRefusal,
} from './diagnostics.js';
import type { BrowserStopCause } from './operational-codes.js';
import path from 'node:path';
import { errors, type ElementHandle, type Page } from 'playwright-core';

import { invalidArgs } from '../../cli/delivery-action.js';
import { sessionDir } from '../../session-manager.js';
import { isRecord } from '../../gws-ea/validation.js';
import { BrowserActivationError } from './activation.js';
import { freePressScope } from './authority.js';
import {
  activateControl,
  BrowserSiteBusyError,
  ensureBrowserNavigationGuard,
  framesUnreadyStop,
  registrableSite,
  withBrowserJobNavigation,
  type ActivationIntent,
  type ActivationResult,
  type BrowserNavigationGuard,
} from './commit-classifier.js';
import { readConfirmations, showsCharge, type ConfirmationEvidence } from './confirmation.js';
import { BrowserConsentStop, consentStopsForAgent, type ConsentStopView } from './consent.js';
import { settleCookieBanners } from './cookie-banners.js';
import { addressFields, personalDataStop } from './disclosures.js';
import { captureBrowserDownload, stageBrowserUpload, retainBrowserUpload } from './files.js';
import type { PurchaseFacts } from './fingerprint.js';
import type { FreePressAnswer, FreePressFacts } from './free-press.js';
import { stopForUnapprovedCommit, type UnapprovedCommit } from './incidents.js';
import { SiteLeaseStore } from './leases.js';
import { nativeClick, NativeClickActionabilityError } from './native-click.js';
import type { CoverMark } from './hit-test.js';
import {
  BrowserRefError,
  browserStructureFacts,
  coverRef,
  disposeBrowserRefs,
  observePage,
  observePageChanges,
  observedPageText,
  pinBrowserRefs,
  readBrowserRef,
  hasBrowserChallenge,
  isInteractiveChallenge,
  type BrowserRef,
  type PinnedBrowserRef,
} from './observe.js';
import { mainDocumentLoader, pageMayShowSecret, redactPageText, sanitizeBrowserUrl } from './page-privacy.js';
import {
  clearChallengeSuppression,
  getSuppressedChallengeOutcome,
  recordChallengeStop,
  supersedeOpenChallengeStops,
} from './takeover-store.js';
import { browserAvailability } from './availability.js';

import { browserOperationId, type BrowserOperationContext, type BrowserQueuedAction } from './actions.js';
import {
  reserveBrowserActionTrace,
  withinBrowserRecordingBudget,
  type BrowserActionTrace,
  type BrowserRecipeStep,
} from './recording.js';
import {
  isReadOnlyBrowserAction,
  browserKeyboardSubmitTarget,
  captureBrowserCommitTarget,
  resolveObservedCommitTarget,
  prepareBrowserActionFacts,
  enrichBrowserActionFacts,
  type BrowserActionControl,
  type CapturedBrowserCommitTarget,
} from './action-targets.js';
import {
  BrowserExecutionError,
  browserActionRefs,
  type BrowserAction,
  type BrowserActionData,
  type BrowserStopReason,
  type BrowserActionResult,
  type BrowserBatchResult,
  type BrowserBatchOptions,
  type BrowserBatch,
  type BrowserChallengeStopView,
  type BrowserCommitmentContinuation,
} from './actions.js';
import {
  ControlFactsUnavailableError,
  readPageControlFacts,
  withSuppressedFormSubmit,
  type ControlFacts,
} from './control-facts.js';
import { entryRefusal } from './authentication-signatures.js';
import { givenAddressStop } from './web-address.js';
import { BrowserLocatorError, resolveLocator } from './locators.js';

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
  if (
    !/^(?:(?:Shift\+)?(?:Enter|Space|Tab|Escape|Backspace|Delete|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|Home|End|PageUp|PageDown)|(?:Control|Meta)\+[aA])$/u.test(
      key,
    )
  )
    throw invalidArgs('This keyboard action is not allowed; clipboard shortcuts are refused.');
  return key;
}

export function validateBrowserBatch(content: Record<string, unknown>): BrowserBatch & Record<string, unknown> {
  keys(content, ['action', 'requestId', 'actions', 'budget_ms']);
  if (!Array.isArray(content.actions) || content.actions.length === 0)
    throw invalidArgs('actions must be a nonempty ordered list.');
  const actions = content.actions.map((raw): BrowserAction => {
    const value = record(raw);
    const kind = text(value.kind, 'kind');
    switch (kind) {
      case 'navigate':
        keys(value, ['kind', 'url']);
        return { kind, url: text(value.url, 'url') };
      case 'observe':
        keys(value, ['kind', 'within']);
        return value.within === undefined
          ? { kind }
          : { kind, within: readBrowserRef(value.within, 'within needs a ref and its snapshot generation.') };
      case 'screenshot':
        keys(value, ['kind']);
        return { kind };
      case 'click':
      case 'download':
        keys(value, ['kind', 'ref', 'generation']);
        return { kind, ...ref(value) };
      case 'type':
        keys(value, ['kind', 'ref', 'generation', 'text']);
        return { kind, ...ref(value), text: text(value.text, 'text') };
      case 'select':
        keys(value, ['kind', 'ref', 'generation', 'value']);
        return { kind, ...ref(value), value: text(value.value, 'value') };
      case 'key':
        keys(value, ['kind', 'ref', 'generation', 'key']);
        return { kind, ...ref(value), key: safeKey(value.key) };
      case 'upload':
        keys(value, ['kind', 'ref', 'generation', 'path']);
        return { kind, ...ref(value), path: text(value.path, 'path') };
      case 'scroll': {
        keys(value, ['kind', 'direction', 'amount']);
        if (
          typeof value.direction !== 'string' ||
          !['up', 'down', 'left', 'right'].includes(value.direction) ||
          (value.amount !== undefined &&
            (typeof value.amount !== 'number' || !Number.isFinite(value.amount) || value.amount <= 0))
        )
          throw invalidArgs('scroll needs a direction and a positive amount.');
        return {
          kind,
          direction: value.direction as 'up' | 'down' | 'left' | 'right',
          ...(value.amount !== undefined ? { amount: Number(value.amount) } : {}),
        };
      }
      case 'wait_for': {
        keys(value, ['kind', 'text', 'timeout_ms']);
        if (value.text !== undefined && typeof value.text !== 'string')
          throw invalidArgs('wait_for text must be text.');
        if (
          value.timeout_ms !== undefined &&
          (typeof value.timeout_ms !== 'number' || !Number.isInteger(value.timeout_ms) || value.timeout_ms < 1)
        )
          throw invalidArgs('wait_for timeout_ms must be positive.');
        return {
          kind,
          ...(value.text !== undefined ? { text: String(value.text) } : {}),
          ...(value.timeout_ms !== undefined ? { timeout_ms: Number(value.timeout_ms) } : {}),
        };
      }
      case 'form_input': {
        keys(value, ['kind', 'fields', 'submit']);
        if (!Array.isArray(value.fields) || !value.fields.length)
          throw invalidArgs('form_input fields must be nonempty.');
        const fields = value.fields.map((rawField) => {
          const field = record(rawField);
          keys(field, ['ref', 'generation', 'value']);
          return { ...ref(field), value: text(field.value, 'value') };
        });
        let submit: BrowserRef | undefined;
        if (value.submit !== undefined) {
          const target = record(value.submit);
          keys(target, ['ref', 'generation']);
          submit = ref(target);
        }
        return { kind, fields, ...(submit ? { submit } : {}) };
      }
      default:
        throw invalidArgs('Unknown browser action kind. JavaScript and field reads are unavailable.');
    }
  });
  if (actions.slice(0, -1).some((action) => action.kind === 'observe' && action.within))
    throw invalidArgs('An observation within a ref must be the last action.');
  return { actions };
}

/** The ordinary text an action gives a site: what it types or selects, and an address it opens, query decoded. */
function givenText(action: BrowserAction): string[] {
  if (action.kind === 'type') return [action.text];
  if (action.kind === 'select') return [action.value];
  if (action.kind === 'navigate') return addressFields(action.url);
  return action.kind === 'form_input' ? action.fields.map((field) => field.value) : [];
}

/** Payment details are never entered, and credentials only through the host's own fills; a code goes where a code fits. */
async function refuseFieldEntry(
  page: Page,
  target: PinnedBrowserRef,
  value: string | undefined,
): Promise<ControlFacts> {
  const facts = await readPageControlFacts(page, target.element);
  const refusal = entryRefusal(
    {
      card: facts.cardEntry === true,
      credential: facts.credentialEntry === true,
      masked: facts.masked === true,
      oneTimeCode: facts.oneTimeCode === true,
      inputMode: facts.inputMode ?? '',
      maxLength: facts.maxLength ?? -1,
    },
    value,
  );
  if (refusal) throw new BrowserBatchStop(refusal);
  return facts;
}

/**
 * Page script may submit or post as a field changes, so the fills run inside one script-request window, as a press
 * does. Typing presses nothing: no confirmation check follows.
 */
async function fieldInput(
  context: BrowserOperationContext,
  guard: BrowserNavigationGuard,
  fields: ReadonlyArray<{ readonly target: PinnedBrowserRef; readonly value: string }>,
): Promise<void> {
  await context.assertActive();
  await guard.duringAction(context.remaining(), async () => {
    for (const { target, value } of fields) {
      await context.assertActive();
      await target.element.fill(value, { timeout: context.remaining() });
    }
  });
}

/** The batch's reason already says the press's status. */
function pressFacts({ status: _status, ...facts }: FreePressAnswer): FreePressFacts {
  return facts;
}

class BrowserBatchStop extends Error {
  constructor(
    readonly reason: BrowserStopReason,
    readonly cause?: BrowserStopCause,
    readonly diagnosticRecorded?: boolean,
    /** What covers a control that is not actionable for being covered. */
    readonly cover?: CoverMark,
  ) {
    super(reason);
  }
}

/** An ordinary press landed on a confirmation that shows a charge: it bought something nobody approved. */
class UnapprovedCommitStop extends BrowserBatchStop {
  constructor(readonly commit: UnapprovedCommit) {
    super('unapproved_commit');
  }
}

/** How long Playwright retries an action's checks, the hit-target check included, before the control is not actionable. */
const ACTIONABLE_WAIT_MS = 5_000;
/** How long a press's resulting document may take to parse before its confirmation check reads it. */
const CONFIRMATION_LOAD_MS = 5_000;

/**
 * A native action on its element: never forced or dispatched, so a control another element covers is not
 * pressed through its cover. It never waits on a navigation it starts; the action's window does.
 */
async function nativeAction(
  context: BrowserOperationContext,
  act: (options: { timeout: number; noWaitAfter: true }) => Promise<void>,
): Promise<void> {
  await context.assertActive();
  try {
    await act({ timeout: Math.min(ACTIONABLE_WAIT_MS, context.remaining()), noWaitAfter: true });
  } catch (error) {
    // With no wait after it, an action that timed out never ran: its control stayed covered, hidden or disabled.
    if (error instanceof errors.TimeoutError && context.remaining() > 0 && !context.signal.aborted) {
      if (error instanceof NativeClickActionabilityError)
        throw new BrowserBatchStop('not_actionable', error.cause, undefined, error.cover);
      throw new BrowserBatchStop('not_actionable', 'actionability_timeout');
    }
    throw error;
  }
}

/** A field's Enter submits its form; Space presses the control it is on. */
const ENTER_KEY = /^(?:Shift\+)?Enter$/u;
const SPACE_KEY = /^(?:Shift\+)?Space$/u;

/** The control an action clicks: nothing around it is ever named as what covers it. */
function pressedRef(action: BrowserAction): string | undefined {
  if (action.kind === 'form_input') return action.submit?.ref;
  return 'ref' in action ? action.ref : undefined;
}

/** Whether an action may run an ordinary press, whose result the confirmation check reads. */
function mayPress(action: BrowserAction): boolean {
  if (action.kind === 'click') return true;
  if (action.kind === 'key') return ENTER_KEY.test(action.key) || SPACE_KEY.test(action.key);
  return action.kind === 'form_input' && action.submit !== undefined;
}

/**
 * The same order confirmed for the same charge, whichever document or path shows it: an order's page and its
 * receipt or tracking page show one order.
 */
function sameConfirmation(left: ConfirmationEvidence, right: ConfirmationEvidence): boolean {
  return (
    left.reference === right.reference &&
    left.charged?.amountMinor === right.charged?.amountMinor &&
    left.charged?.currency === right.charged?.currency
  );
}

/**
 * Whether `evidence` is the merchant's record of a purchase this job placed under an approval, confirmed for no more
 * than the approved total: the same order number for more is something added to that order. A free press was approved
 * for nothing, so a charge it shows is never its own.
 */
async function placedByJob(context: BrowserOperationContext, evidence: ConfirmationEvidence): Promise<boolean> {
  const { charged } = evidence;
  if (!charged) return false;
  const approved = await context.store.db.all<{ facts_json: string }>(
    `SELECT authority.facts_json FROM gws_ea_browser_purchase_attempts attempt
     JOIN gws_ea_browser_authorities authority ON authority.id = attempt.authority_id
     WHERE attempt.job_id = ? AND attempt.resolution = 'committed' AND attempt.merchant_record_id = ?`,
    context.job.id,
    evidence.reference,
  );
  return approved.some(({ facts_json }) => {
    const facts = JSON.parse(facts_json) as Pick<PurchaseFacts, 'currency' | 'totalMinor'>;
    return facts.currency === charged.currency && charged.amountMinor <= facts.totalMinor;
  });
}

/**
 * After an ordinary press: a new confirmation showing a charge means it bought something nobody approved. `site` is the
 * merchant, the page's site when it was pressed. An order the page showed for the same charge before the press
 * (`before`) bought nothing, wherever the press shows it again: a press on a thank-you page, or its receipt or
 * tracking. Nor did the order this job's own approved purchase placed, for up to its approved total.
 */
export async function unapprovedCommit(
  context: BrowserOperationContext,
  page: Page,
  site: string | undefined,
  before: readonly ConfirmationEvidence[],
): Promise<UnapprovedCommit | undefined> {
  if (page.isClosed()) return undefined;
  await page
    .waitForLoadState('domcontentloaded', { timeout: Math.min(CONFIRMATION_LOAD_MS, context.remaining()) })
    .catch(() => undefined);
  // Every document counts, not only the first that shows a charge: a frame beside an old confirmation can show a
  // new one.
  for (const evidence of await readConfirmations(page)) {
    if (!showsCharge(evidence) || before.some((shown) => sameConfirmation(shown, evidence))) continue;
    if (await placedByJob(context, evidence)) continue;
    return { site: site ?? registrableSite(evidence.source) ?? new URL(evidence.source).hostname, evidence };
  }
  return undefined;
}

function batchErrorStop(
  error: unknown,
  guard: BrowserNavigationGuard,
  context: BrowserOperationContext,
  page: Page,
): { readonly reason: BrowserStopReason; readonly cause?: BrowserStopCause } {
  if (error instanceof BrowserBatchStop || error instanceof BrowserActivationError || error instanceof BrowserRefError)
    return { reason: error.reason, ...(error.cause ? { cause: error.cause } : {}) };
  if (error instanceof BrowserConsentStop) return { reason: error.reason };
  const blocked = guard.reason();
  if (blocked) {
    const blockedCause = guard.cause();
    return { reason: blocked, ...(blockedCause ? { cause: blockedCause } : {}) };
  }
  if (error instanceof BrowserLocatorError) return { reason: 'stale_ref', cause: 'ref_not_found' };
  if (error instanceof ControlFactsUnavailableError) return { reason: 'not_actionable', cause: error.cause };
  if (error instanceof errors.TimeoutError || context.signal.aborted || !context.remaining())
    return { reason: 'timeout' };
  if (page.isClosed()) return { reason: 'window_closed' };
  if (
    error instanceof Error &&
    !(error instanceof TypeError) &&
    /(?:Execution context was destroyed|Cannot find context with specified id|Frame was detached)/u.test(error.message)
  )
    return { reason: 'stale_ref', cause: 'frame_changed' };
  if (error instanceof Error && /(?:element is not attached|element was detached)/iu.test(error.message))
    return { reason: 'not_actionable', cause: 'target_detached' };
  throw new BrowserExecutionError();
}

interface BatchStopState {
  readonly reason: BrowserStopReason;
  readonly cause?: BrowserStopCause;
}

function recordStopDiagnostic(
  page: Page,
  category: BrowserHostRefusal,
  error: unknown,
  guard: BrowserNavigationGuard,
  stop: BatchStopState,
): void {
  if (!diagnosticAlreadyRecorded(error, guard, stop.reason) && BROWSER_DIAGNOSTIC_RULES.has(stop.reason)) {
    captureBrowserDiagnosticRefusal(page)(category, undefined, stop.reason, stop.cause);
  }
}

function diagnosticAlreadyRecorded(
  error: unknown,
  guard: BrowserNavigationGuard,
  stopReason: BrowserStopReason,
): boolean {
  if (error instanceof BrowserBatchStop || error instanceof BrowserActivationError) {
    return error.diagnosticRecorded === true;
  }
  return guard.reason() === stopReason;
}

export async function executeBrowserBatch(
  context: BrowserOperationContext,
  payload: Record<string, unknown>,
  options: BrowserBatchOptions = {},
): Promise<BrowserBatchResult> {
  if (options.siteAccess && (!options.page || !options.readOnly))
    throw new Error('Signed-out site access requires an explicit read-only page');
  const { actions } = validateBrowserBatch(payload);
  // Before any action runs: an address the assistant converses from never goes onto a site.
  const addressStop = await givenAddressStop(actions.flatMap(givenText));
  if (addressStop) return { status: 'stopped', reason: addressStop, repeat_safe: true };
  const page = options.page ?? (await context.page());
  let ran: { answer: BrowserBatchResult; unapproved?: UnapprovedCommit };
  try {
    ran = await withBrowserJobNavigation(context, page, () => executeBatch(context, actions, page, options), {
      ...(options.siteAccess ? { siteAccess: options.siteAccess } : {}),
      ...(options.readOnly ? { readOnly: true } : {}),
    });
  } catch (error) {
    if (error instanceof BrowserSiteBusyError) return { status: 'stopped', reason: 'site_busy', repeat_safe: true };
    const refused = framesUnreadyStop(error);
    if (refused) return refused;
    throw error;
  }
  // Spending nobody approved stops the job, once its operation has ended.
  return ran.unapproved
    ? { ...ran.answer, incident: await stopForUnapprovedCommit(context, ran.unapproved) }
    : ran.answer;
}

async function executeBatch(
  context: BrowserOperationContext,
  actions: readonly BrowserAction[],
  page: Page,
  options: BrowserBatchOptions,
): Promise<{ answer: BrowserBatchResult; unapproved?: UnapprovedCommit }> {
  const results: BrowserActionResult[] = actions.map((_action, index) => ({ index, status: 'not_executed' }));
  const images: Array<{ mime_type: 'image/png'; data: string }> = [];
  // The guard starts each operation clean, before its readiness pass.
  const guard = await ensureBrowserNavigationGuard(page);
  let stop: BatchStopState | undefined;
  /** The wordings a consent stop names, with the stop ids the job asks the principal with. */
  let consent: readonly ConsentStopView[] | undefined;
  let challenge: BrowserChallengeStopView | undefined;
  let takeover: BrowserChallengeStopView | undefined;
  let unapproved: UnapprovedCommit | undefined;
  /** The covered control's action, and what covers it, named once the closing look gives it a ref. */
  let covered: { readonly index: number; readonly cover: CoverMark; readonly aimed: string | undefined } | undefined;
  let completedMutationOrNav = false;
  let completedNavOrSubmit = false;
  /** A free checkout's press, or the earlier one a repeat would have repeated: either ends the batch. */
  let press: FreePressAnswer | undefined;
  let repeatSafe = true;
  let refs = new Map<string, PinnedBrowserRef>();
  const recordings: Array<{
    trace: BrowserActionTrace | undefined;
    prepared: BrowserRecipeStep | undefined;
    facts: BrowserRecipeStep | undefined;
    index: number;
  }> = [];
  let navigation = 0;
  const navigated = (frame: ReturnType<Page['mainFrame']>): void => {
    if (frame === page.mainFrame()) ++navigation;
  };
  let controls = new Map<string, BrowserActionControl>();
  const recordField = (
    target: PinnedBrowserRef,
    facts: ControlFacts,
    kind: ActivationIntent['kind'] = 'click',
  ): void => {
    controls.set(target.ref, { facts, classification: classifyControlFacts(facts, kind) });
  };
  // A host replay stops at a commit point for the agent's purchase, and a watch's check never commits: neither
  // presses a free checkout itself.
  const freePress =
    options.readOnly || options.targets || context.kind === 'watch_check' ? undefined : freePressScope(context);
  const intent = (kind: ActivationIntent['kind'], target?: PinnedBrowserRef): ActivationIntent => ({
    ...(target ? { onFacts: (facts, classification) => controls.set(target.ref, { facts, classification }) } : {}),
    kind,
    scope: { jobId: context.job.id, db: context.store.db },
    assertActive: context.assertActive,
    remaining: context.remaining,
    ...(freePress && (kind === 'click' || kind === 'submit' || kind === 'form_submit') ? { freePress } : {}),
  });
  /** Whether a press ran, keeping a free checkout's press for the answer. */
  const pressedBy = (result: ActivationResult): boolean => {
    press = result.freePress;
    return result.ordinaryPress;
  };
  let commitAttempted = false;
  let capturedCommit: CapturedBrowserCommitTarget | undefined;
  const activatePress = async (
    element: ElementHandle,
    pressAction: () => Promise<void>,
    activationIntent: ActivationIntent,
    commitCandidate: ElementHandle | null | undefined = element,
  ): Promise<boolean> => {
    try {
      return pressedBy(await activateControl(page, element, pressAction, undefined, activationIntent));
    } catch (error) {
      if (error instanceof BrowserActivationError && error.reason === 'purchase_control') {
        commitAttempted = true;
        await capturedCommit?.dispose();
        capturedCommit = await captureBrowserCommitTarget(commitCandidate);
      }
      throw error;
    }
  };
  page.on('framenavigated', navigated);
  try {
    beginBrowserDiagnosticAction(page, 0);
    const requestedRefs = actions.flatMap(browserActionRefs);
    if (options.targets) {
      if (options.targets.length !== requestedRefs.length) throw new BrowserRefError('stale_ref', 'ref_not_found');
      for (const [index, ref] of requestedRefs.entries()) {
        if (refs.has(ref.ref)) continue;
        const element = await resolveLocator(page, options.targets[index]);
        try {
          const frame = await element.ownerFrame();
          if (!frame) throw new BrowserRefError('stale_ref', 'frame_changed');
          refs.set(ref.ref, { ...ref, element, frame });
        } catch (error) {
          await element.dispose();
          throw error;
        }
      }
    } else refs = await pinBrowserRefs(page, requestedRefs, { continuity: 'document' });
    // Before any action runs, the principal's personal data goes onto no site but where the errand's delegator
    // disclosed it: each field's value goes to the site of the frame the field is in.
    const dataStop = await personalDataStop(context.store.db, context.job.id, actions, refs);
    if (dataStop) return { answer: { status: 'stopped', reason: dataStop, repeat_safe: true } };
    for (let index = 0; index < actions.length; index++) {
      const action = actions[index];
      controls = new Map();
      beginBrowserDiagnosticAction(page, index);
      const before = navigation;
      // The merchant an ordinary press acts for: the page's site when it is pressed.
      const site = registrableSite(page.url());
      let data: BrowserActionData = {};
      let trace: BrowserActionTrace | undefined;
      // Whether an ordinary press ran, whose result the confirmation check reads.
      let pressed = false;
      try {
        await context.assertActive();
        if (action.kind !== 'navigate' && options.siteAccess && /^https?:/u.test(page.url())) {
          if ((await options.siteAccess(new URL(page.url()))) !== 'ordinary') throw new BrowserBatchStop('site_busy');
        }
        if (options.record !== false && context.kind !== 'watch_check') {
          const { db } = context.store;
          const jobId = context.job.id;
          const requestId = context.request.id;
          trace = await withinBrowserRecordingBudget(context.remaining(), () =>
            reserveBrowserActionTrace(db, jobId, requestId),
          );
          let facts: BrowserRecipeStep | undefined;
          if (trace && index === 0) {
            try {
              facts = prepareBrowserActionFacts(page, action, refs, options.targets);
            } catch {
              /* Optional projection cannot alter execution. */
            }
          }
          recordings.push({ trace, prepared: facts, facts: undefined, index });
          if (trace) data.trace_index = trace.index;
        }
        if (options.readOnly && !(await isReadOnlyBrowserAction(page, action, refs)))
          throw new BrowserBatchStop('read_only');
        await context.assertActive();
        // What the page already confirmed: a press that leaves it in place bought nothing.
        const confirmedBefore = mayPress(action) ? await readConfirmations(page) : [];
        const target = 'ref' in action ? refs.get(action.ref) : undefined;
        if (['click', 'type', 'select', 'key', 'form_input', 'upload', 'download'].includes(action.kind))
          repeatSafe = false;
        switch (action.kind) {
          case 'observe':
            break;
          case 'navigate': {
            const classification = classifyNavigationUrl(action.url, 'document');
            if (classification !== 'ordinary') {
              const navCause = defaultStopCause(classification, 'navigation');
              captureBrowserDiagnosticRefusal(page)(
                'address',
                { url: action.url, method: 'GET', resource: 'document' },
                classification,
                navCause,
              );
              throw new BrowserBatchStop(classification, navCause, true);
            }
            const lease = options.siteAccess
              ? { acquired: (await options.siteAccess(new URL(action.url))) === 'ordinary', waitingJobs: [] }
              : await new SiteLeaseStore(context.store.db).acquire(context.job.id, action.url);
            await context.wakeWaiters(lease.waitingJobs, `${browserOperationId(context)}:navigate-release`);
            if (!lease.acquired) throw new BrowserBatchStop('site_busy');
            const documentWait = new AbortController();
            const committed = page
              .waitForEvent('framenavigated', {
                predicate: (frame) => frame === page.mainFrame(),
                timeout: context.remaining(),
                signal: AbortSignal.any([context.signal, documentWait.signal]),
              })
              .catch(() => undefined);
            try {
              await page.goto(action.url, { waitUntil: 'domcontentloaded', timeout: context.remaining() });
            } catch (error) {
              if (
                !guard.reason() &&
                error instanceof Error &&
                /^page.goto: net::ERR_[A-Z0-9_]+\b/u.test(error.message)
              ) {
                // Failed DNS/TLS/connection navigation can reject before Chrome commits its error document.
                // That document belongs to this navigation; let it settle before another action can navigate.
                if (!/^page.goto: net::ERR_ABORTED\b/u.test(error.message)) {
                  const document = await committed;
                  if (document && !page.isClosed())
                    await page.waitForLoadState('domcontentloaded', { timeout: context.remaining() });
                  await context.assertActive();
                }
                throw new BrowserBatchStop('navigation_failed');
              }
              throw error;
            } finally {
              documentWait.abort();
            }
            break;
          }
          case 'click':
            if (target)
              pressed = await activatePress(
                target.element,
                () =>
                  nativeAction(context, (options) =>
                    nativeClick(target.element, { ...options, page, signal: context.signal }),
                  ),
                intent('click', target),
              );
            break;
          case 'type':
            if (target) {
              recordField(target, await refuseFieldEntry(page, target, action.text));
              await fieldInput(context, guard, [{ target, value: action.text }]);
            }
            break;
          case 'select':
            if (target) {
              recordField(target, await refuseFieldEntry(page, target, action.value));
              await activateControl(
                page,
                target.element,
                () =>
                  nativeAction(context, async (options) => {
                    await target.element.selectOption(action.value, options);
                  }),
                undefined,
                intent('select', target),
              );
            }
            break;
          case 'key':
            if (target) {
              // Space types a space; every other allowed key types no text.
              const facts = await refuseFieldEntry(page, target, SPACE_KEY.test(action.key) ? ' ' : undefined);
              recordField(target, facts, ENTER_KEY.test(action.key) ? 'submit' : 'click');
              const keyPress = (): Promise<void> =>
                nativeAction(context, (options) => target.element.press(action.key, options));
              if (ENTER_KEY.test(action.key)) {
                if (!pressesControl(facts, 'submit')) {
                  // Picker Enter selects an option rather than submitting its form; cancel implicit HTML5 submission
                  // in an isolated world whenever the control sits in a form while still checking unapproved commits.
                  const guardedKeyPress =
                    facts.inForm === true || facts.formAction !== undefined
                      ? () => withSuppressedFormSubmit(page, target.element, keyPress)
                      : keyPress;
                  await activatePress(target.element, guardedKeyPress, intent('submit', target), null);
                  pressed = true;
                } else {
                  const formSubmit = await browserKeyboardSubmitTarget(target.element);
                  try {
                    // A field's Enter submits its form through the form's own submit control; a formless field's
                    // Enter is the field's own press.
                    const submitElement = formSubmit.asElement();
                    pressed = await activatePress(
                      submitElement ?? target.element,
                      keyPress,
                      intent('submit', target),
                      submitElement,
                    );
                  } finally {
                    await formSubmit.dispose();
                  }
                }
              } else if (SPACE_KEY.test(action.key))
                pressed = await activatePress(target.element, keyPress, intent('click', target));
              // Any other key edits or moves within the field: typing, inside the same window as a fill.
              else await guard.duringAction(context.remaining(), keyPress);
            }
            break;
          case 'scroll': {
            const amount = action.amount ?? 600;
            await page.mouse.wheel(
              action.direction === 'left' ? -amount : action.direction === 'right' ? amount : 0,
              action.direction === 'up' ? -amount : action.direction === 'down' ? amount : 0,
            );
            break;
          }
          case 'wait_for': {
            const timeout = Math.min(context.remaining(), action.timeout_ms ?? context.remaining());
            if (action.text)
              await page.getByText(action.text, { exact: false }).first().waitFor({ state: 'visible', timeout });
            else await page.waitForLoadState('domcontentloaded', { timeout });
            break;
          }
          case 'form_input': {
            for (const field of action.fields) {
              const pinned = refs.get(field.ref);
              if (!pinned) throw new BrowserBatchStop('stale_ref', 'ref_not_found');
              recordField(pinned, await refuseFieldEntry(page, pinned, field.value));
            }
            await fieldInput(
              context,
              guard,
              action.fields.map((field) => ({ target: refs.get(field.ref)!, value: field.value })),
            );
            if (action.submit) {
              const submit = refs.get(action.submit.ref)!;
              pressed = await activatePress(
                submit.element,
                () =>
                  nativeAction(context, (options) =>
                    nativeClick(submit.element, { ...options, page, signal: context.signal }),
                  ),
                intent('form_submit', submit),
              );
            }
            break;
          }
          case 'screenshot':
            // The same isolated-world scan as the card's picture, shadow roots included.
            if (await pageMayShowSecret(page)) throw new BrowserBatchStop('secret_field');
            else {
              const image = {
                mime_type: 'image/png',
                data: (await page.screenshot({ type: 'png', timeout: Math.min(10_000, context.remaining()) })).toString(
                  'base64',
                ),
              } as const;
              data = { image_index: images.length };
              images.push(image);
            }
            break;
          case 'upload':
            if (target) {
              const policy = await browserAvailability();
              if (!policy.available) throw new BrowserBatchStop('browser_unavailable');
              const staged = await stageBrowserUpload(
                sessionDir(context.session.agent_group_id, context.session.id),
                path.join(policy.paths.stagingDir, 'uploads'),
                action.path,
              );
              let retained = false;
              try {
                await context.assertActive();
                // Choosing a file fills a field: page script reacting to it runs inside the same window as typing.
                await guard.duringAction(context.remaining(), () =>
                  target.element.setInputFiles(staged.path, { timeout: context.remaining() }),
                );
                retainBrowserUpload(page, staged);
                retained = true;
              } finally {
                if (!retained) await staged.remove();
              }
            }
            break;
          case 'download':
            if (context.kind === 'watch_check') throw new BrowserBatchStop('read_only');
            if (target) {
              const policy = await browserAvailability();
              if (!policy.available) throw new BrowserBatchStop('browser_unavailable');
              data = await captureBrowserDownload(
                context,
                page,
                path.join(policy.paths.stagingDir, 'downloads'),
                index,
                async () => {
                  await activateControl(
                    page,
                    target.element,
                    () =>
                      nativeAction(context, (options) =>
                        nativeClick(target.element, { ...options, page, signal: context.signal }),
                      ),
                    undefined,
                    intent('download', target),
                  );
                },
              );
            }
            break;
        }
        const recording = recordings.at(-1);
        if (recording?.index === index) recording.facts = enrichBrowserActionFacts(page, recording.prepared, controls);
        const blocked = guard.reason();
        if (blocked) throw new BrowserBatchStop(blocked, guard.cause(), true);
        if (pressed) {
          const commit = await unapprovedCommit(context, page, site, confirmedBefore);
          if (commit) throw new UnapprovedCommitStop(commit);
        }
        results[index] = { index, status: 'completed', ...data, ...(trace ? { trace_index: trace.index } : {}) };
        if (
          navigation !== before ||
          ['navigate', 'click', 'type', 'select', 'key', 'form_input', 'upload', 'download'].includes(action.kind)
        ) {
          completedMutationOrNav = true;
        }
        if (navigation !== before || action.kind === 'navigate' || pressed) {
          completedNavOrSubmit = true;
        }
        // Later actions were aimed at the checkout as it stood before the press; the agent reads what it opened.
        if (press) {
          stop = { reason: press.status };
          break;
        }
        if (navigation !== before) {
          stop = { reason: 'navigated' };
          break;
        }
      } catch (error) {
        const recording = recordings.at(-1);
        if (recording?.index === index) recording.facts = enrichBrowserActionFacts(page, recording.prepared, controls);
        stop = batchErrorStop(error, guard, context, page);
        recordStopDiagnostic(page, 'action', error, guard, stop);
        if (error instanceof BrowserConsentStop) consent = consentStopsForAgent(error.stops);
        if (error instanceof UnapprovedCommitStop) unapproved = error.commit;
        if (error instanceof BrowserBatchStop && error.cover)
          covered = { index, cover: error.cover, aimed: pressedRef(action) };
        results[index] = {
          index,
          status: 'stopped',
          reason: stop.reason,
          ...(stop.cause ? { cause: stop.cause } : {}),
          ...(consent ? { consent } : {}),
          ...(trace ? { trace_index: trace.index } : {}),
        };
        break;
      }
    }
  } catch (error) {
    stop = batchErrorStop(error, guard, context, page);
    recordStopDiagnostic(page, 'target', error, guard, stop);
    results[0] = { index: 0, status: 'stopped', reason: stop.reason, ...(stop.cause ? { cause: stop.cause } : {}) };
  } finally {
    page.off('framenavigated', navigated);
    await disposeBrowserRefs(refs);
  }
  const applyPostBatchStop = (nextStop: BatchStopState, error: unknown, markClosingObserve: boolean): void => {
    if (unapproved || (stop && stop.reason !== 'navigated')) return;
    stop = nextStop;
    recordStopDiagnostic(page, 'target', error, guard, nextStop);
    if (markClosingObserve) {
      const lastIndex = results.length - 1;
      if (lastIndex >= 0) {
        results[lastIndex] = {
          ...results[lastIndex],
          status: 'stopped',
          reason: nextStop.reason,
          ...(nextStop.cause ? { cause: nextStop.cause } : {}),
        };
      }
    }
  };
  let observation;
  let continuation: BrowserCommitmentContinuation | undefined;
  try {
    if (!page.isClosed()) {
      try {
        // Still inside the job's operation: the host settles a cookie banner before it observes.
        const cookieBanner = await settleCookieBanners(page, {
          scope: { jobId: context.job.id, db: context.store.db },
          assertActive: context.assertActive,
          remaining: context.remaining,
        });
        const look = { cookieBanner, remaining: context.remaining, signal: context.signal };
        const closing = actions.at(-1);
        const scopedWithin =
          closing?.kind === 'observe' && closing.within && results.at(-1)?.status === 'completed'
            ? closing.within
            : undefined;
        const needsFullSnapshot = closing?.kind === 'observe' || Boolean(press) || stop?.reason === 'stale_ref';
        try {
          observation = needsFullSnapshot
            ? await observePage(page, context.assertActive, {
                ...look,
                ...(scopedWithin ? { within: scopedWithin, continuity: 'document' as const } : {}),
              })
            : await observePageChanges(page, context.assertActive, look);
        } catch (withinError) {
          if (scopedWithin && withinError instanceof BrowserRefError) {
            applyPostBatchStop(
              { reason: withinError.reason, ...(withinError.cause ? { cause: withinError.cause } : {}) },
              withinError,
              true,
            );
            if (!page.isClosed()) {
              observation = await observePage(page, context.assertActive, look).catch(() => undefined);
            }
          } else {
            throw withinError;
          }
        }
      } catch (error) {
        if (!unapproved) {
          const failure = batchErrorStop(error, guard, context, page);
          const closingObserve = actions.at(-1)?.kind === 'observe' && results.at(-1)?.status === 'completed';
          applyPostBatchStop(failure, error, closingObserve);
        }
      }
    }
    // Playwright waits only for main-frame navigations, so a refusal inside a frame can land after its action.
    const blocked = guard.reason();
    if ((!stop || stop.reason === 'navigated') && blocked) {
      const blockedCause = guard.cause();
      stop = { reason: blocked, ...(blockedCause ? { cause: blockedCause } : {}) };
    }
    // The whole page, not the agent's cut of it, decides what the page shows.
    const pageText = observation ? observedPageText(page) : '';
    const canTrackChallengeStops =
      context.kind === 'request' &&
      !options.readOnly &&
      !options.siteAccess &&
      typeof context.store.db.hasTable === 'function' &&
      (await context.store.db.hasTable('gws_ea_browser_challenge_stops'));
    if (canTrackChallengeStops && (completedMutationOrNav || completedNavOrSubmit)) {
      await Promise.all([
        completedMutationOrNav ? supersedeOpenChallengeStops(context.store.db, context.job.id) : undefined,
        completedNavOrSubmit ? clearChallengeSuppression(context.store.db, context.job.id) : undefined,
      ]);
    }
    const hasHardSignInWall = /(?:sign in to continue|log in to continue)/iu.test(pageText);
    const hasPleaseSignIn = /\bplease sign in\b/iu.test(pageText);
    const hasOptionalSignInPrompt =
      /\bplease sign in\s+(?:to\s+(?:view|see|check|track|manage|save|access|leave|post|write|rate|review|favorite|bookmark)|for\s+)/iu.test(
        pageText,
      );
    if (
      observation &&
      (!stop || stop.reason === 'navigated') &&
      (hasHardSignInWall || (hasPleaseSignIn && !hasOptionalSignInPrompt))
    ) {
      stop = { reason: 'sign_in_wall' };
    }
    const interactiveChallenge =
      observation && !page.isClosed() && (!stop || stop.reason === 'navigated')
        ? await isInteractiveChallenge(page, pageText)
        : false;
    if (
      observation &&
      (!stop || stop.reason === 'navigated') &&
      (hasBrowserChallenge(pageText) || interactiveChallenge)
    ) {
      const stopSite = !page.isClosed() ? registrableSite(page.url()) : undefined;
      const stopUrl =
        stopSite && !page.isClosed()
          ? (sanitizeBrowserUrl(page, page.url()) ?? redactPageText(page, page.url()))
          : undefined;
      const documentLoader =
        canTrackChallengeStops && stopSite && !page.isClosed()
          ? ((await mainDocumentLoader(page).catch(() => undefined)) ?? null)
          : null;
      const suppressed =
        canTrackChallengeStops && stopUrl
          ? await getSuppressedChallengeOutcome(context.store.db, context.job.id, stopUrl, documentLoader)
          : undefined;
      const allowHandedBackContinue = suppressed?.status === 'handed_back' && !completedNavOrSubmit;
      if (!allowHandedBackContinue) {
        stop = { reason: 'challenge' };
        if (canTrackChallengeStops && interactiveChallenge && stopSite && stopUrl && !suppressed && !page.isClosed()) {
          const fallbackUrl = sanitizeBrowserUrl(page, page.url()) ?? '';
          const recorded = await recordChallengeStop(context.store.db, {
            jobId: context.job.id,
            site: stopSite,
            url: stopUrl,
            fallbackUrl,
            documentLoader,
          });
          challenge = { stop_id: recorded.id, site: recorded.site, url: recorded.url };
        }
      }
    }
    if (observation && (!stop || stop.reason === 'navigated') && hasPleaseSignIn) {
      stop = { reason: 'sign_in_wall' };
    }
    if (
      canTrackChallengeStops &&
      !page.isClosed() &&
      stop?.cause === 'script_request_blocked' &&
      (stop.reason === 'purchase_control' ||
        stop.reason === 'account_security' ||
        stop.reason === 'speaks_as_principal')
    ) {
      const stopSite = registrableSite(page.url());
      const stopUrl = stopSite ? (sanitizeBrowserUrl(page, page.url()) ?? redactPageText(page, page.url())) : undefined;
      if (stopSite && stopUrl) {
        const documentLoader = (await mainDocumentLoader(page).catch(() => undefined)) ?? null;
        const suppressed = await getSuppressedChallengeOutcome(
          context.store.db,
          context.job.id,
          stopUrl,
          documentLoader,
        );
        const suppressBlockedAction =
          suppressed !== undefined &&
          (suppressed.status === 'cancelled' ||
            suppressed.status === 'expired' ||
            suppressed.stopKind === 'blocked_action');
        if (!suppressBlockedAction && !page.isClosed()) {
          const fallbackUrl = sanitizeBrowserUrl(page, page.url()) ?? '';
          const recorded = await recordChallengeStop(context.store.db, {
            jobId: context.job.id,
            site: stopSite,
            url: stopUrl,
            fallbackUrl,
            documentLoader,
            stopKind: 'blocked_action',
          });
          takeover = { stop_id: recorded.id, site: recorded.site, url: recorded.url };
        }
      }
    }
    continuation =
      stop?.reason === 'purchase_control'
        ? commitAttempted
          ? await resolveObservedCommitTarget(page, capturedCommit, observation?.generation)
          : { status: 'refused' }
        : undefined;
  } finally {
    await capturedCommit?.dispose();
  }
  const coveredBy =
    covered && observation && stop?.reason === 'not_actionable' && stop.cause === 'target_covered'
      ? coverRef(page, covered.cover, covered.aimed)
      : undefined;
  const coveredResult = covered && results[covered.index];
  if (coveredBy && coveredResult?.status === 'stopped')
    results[coveredResult.index] = { ...coveredResult, covered_by: coveredBy };
  let recording: { status: 'complete' | 'unavailable'; trace_indices: number[] } | undefined;
  if (options.record !== false && context.kind !== 'watch_check') {
    let complete = true;
    for (const [ordinal, entry] of recordings.entries()) {
      const after = ordinal === recordings.length - 1 ? browserStructureFacts(page) : undefined;
      const trace = entry.trace;
      const facts = entry.facts;
      const actionResult = results[entry.index];
      const stopReason = actionResult.status === 'stopped' ? actionResult.reason : undefined;
      if (
        !trace ||
        !(await withinBrowserRecordingBudget(context.remaining(), () => trace.finish(facts, after, stopReason)))
      )
        complete = false;
    }
    recording = {
      status: complete ? 'complete' : 'unavailable',
      trace_indices: recordings.flatMap(({ trace }) => (trace ? [trace.index] : [])),
    };
  }
  return {
    answer: {
      ...(stop
        ? {
            status: 'stopped' as const,
            reason: stop.reason,
            ...(stop.cause ? { cause: stop.cause } : {}),
            ...(coveredBy ? { covered_by: coveredBy } : {}),
            ...(continuation ? { continuation } : {}),
          }
        : { status: 'completed' as const }),
      ...(consent ? { consent } : {}),
      ...(challenge ? { challenge } : {}),
      ...(takeover ? { takeover } : {}),
      ...(press ? { press: pressFacts(press) } : {}),
      actions: results,
      ...(recording ? { recording } : {}),
      ...(images.length ? { images } : {}),
      ...(observation ? { observation } : {}),
      repeat_safe: repeatSafe,
    },
    ...(unapproved ? { unapproved } : {}),
  };
}

export const browserAction: BrowserQueuedAction = { validate: validateBrowserBatch, execute: executeBrowserBatch };
