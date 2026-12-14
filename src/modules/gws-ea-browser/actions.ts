import type { BrowserRef } from './observe.js';
import type { BrowserStopCause } from './operational-codes.js';
import type { Page } from 'playwright-core';
import type { ResponseFrame } from '../../cli/frame.js';
import type { Session } from '../../types.js';
import type { BrowserStore, BrowserJob, BrowserRequest } from './db.js';
import type { BrowserRuntime } from './runtime.js';

interface BrowserContext {
  readonly job: BrowserJob;
  readonly session: Session;
  readonly signal: AbortSignal;
  readonly deadline: number;
  readonly store: BrowserStore;
  readonly runtime: Pick<BrowserRuntime, 'pageForJob' | 'connection' | 'closeJob' | 'onDisconnected' | 'withActivity'> &
    Partial<
      Pick<
        BrowserRuntime,
        'existingPageForJob' | 'existingPagesForErrand' | 'pageForErrand' | 'tabManagerForErrand' | 'compositorPage'
      >
    >;
  page(): Promise<Page>;
  /** Queued executors already own the exclusive job lock. Check again after any external wait. */
  assertActive(): Promise<void>;
  wakeWaiters(jobIds: readonly string[], eventId: string): Promise<void>;
  remaining(): number;
}

export interface BrowserExecutionContext extends BrowserContext {
  readonly kind: 'request';
  readonly request: Pick<BrowserRequest, 'id'>;
  markCommitStarted(): Promise<void>;
}

export interface BrowserWatchExecutionContext extends BrowserContext {
  readonly kind: 'watch_check';
  readonly check: { readonly id: string };
}

export type BrowserOperationContext = BrowserExecutionContext | BrowserWatchExecutionContext;

export function browserOperationId(context: BrowserOperationContext): string {
  return context.kind === 'watch_check' ? context.check.id : context.request.id;
}

export interface BrowserQueuedAction {
  validate(content: Record<string, unknown>): Record<string, unknown>;
  execute(context: BrowserExecutionContext, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** Host-only deferred callers receive every durable terminal outcome, including recovery and timeout. */
  deliverAnswer?(request: BrowserRequest, frame: ResponseFrame): Promise<void>;
  /**
   * The durable outcome of a request its worker cannot answer from its own
   * result (a crash, interruption, timeout or failure), recorded before the
   * answer. Undefined leaves the generic stop. Never a reason to run again.
   */
  recover?(request: BrowserRequest): Promise<Record<string, unknown> | undefined>;
  budgetMs?: number;
}

export const BROWSER_ACTION_NAMES = [
  'browser',
  'fill_credentials',
  'pay',
  'watch_page',
  'fill_secret',
  'credential_form',
  'sign_in_code',
  'save_recipe',
  'run_recipe',
  'request_consent',
  'request_takeover',
  'purchase',
  'browser_purchase_commit',
  'watch',
  'list_watches',
  'cancel_watch',
  'browser_watch_book',
] as const;

/** The 8 lean stop outcomes emitted by the site-agnostic errand browser executor. */
export const LEAN_BROWSER_OUTCOMES = [
  'completed',
  'navigated',
  'stale_ref',
  'not_actionable',
  'needs_principal',
  'blocked_policy',
  'waiting_for_profile',
  'transient_error',
] as const;

export type LeanBrowserOutcome = (typeof LEAN_BROWSER_OUTCOMES)[number];

export type BrowserActionName = (typeof BROWSER_ACTION_NAMES)[number];

export type BrowserActions = Readonly<Record<BrowserActionName, BrowserQueuedAction>>;

/** Unexpected execution faults carry no page-authored or credential-bearing error payload. */
export class BrowserExecutionError extends Error {
  constructor() {
    super('The browser action failed unexpectedly.');
  }
}

export type BrowserStopReason =
  | 'stale_ref'
  | 'not_actionable'
  | 'timeout'
  | 'navigation_failed'
  | 'navigated'
  | 'purchase_control'
  | 'speaks_as_principal'
  | 'account_security'
  | 'consent_control'
  | 'consent_required'
  | 'secret_field'
  | 'card_field'
  | 'read_only'
  | 'unapproved_commit'
  | 'blocked_address'
  | 'challenge'
  | 'sign_in_wall'
  | 'site_busy'
  | 'window_closed'
  | 'browser_unavailable'
  | 'alias_unavailable'
  | 'personal_data'
  | 'interrupted'
  | 'pressed'
  | 'already_pressed'
  | 'needs_principal'
  | 'blocked_policy'
  | 'waiting_for_profile'
  | 'transient_error';
export type BrowserActionEffectDecl = import('./errands.js').BrowserActionEffect;
export type BrowserAction =
  | { kind: 'navigate'; url: string; effect?: BrowserActionEffectDecl }
  | { kind: 'observe'; within?: BrowserRef; annotate?: boolean }
  | { kind: 'tabs'; operation: 'list' | 'select' | 'close'; tab_id?: string }
  | { kind: 'screenshot' }
  | ({ kind: 'click'; effect?: BrowserActionEffectDecl } & BrowserRef)
  | { kind: 'click'; x: number; y: number; effect?: BrowserActionEffectDecl }
  | ({ kind: 'hover' } & BrowserRef)
  | ({ kind: 'download'; effect?: BrowserActionEffectDecl } & BrowserRef)
  | ({ kind: 'type'; text: string; effect?: BrowserActionEffectDecl } & BrowserRef)
  | ({ kind: 'select'; value: string; effect?: BrowserActionEffectDecl } & BrowserRef)
  | ({ kind: 'key'; key: string; effect?: BrowserActionEffectDecl } & Partial<BrowserRef>)
  | { kind: 'scroll'; direction: 'up' | 'down' | 'left' | 'right'; amount?: number }
  | { kind: 'wait'; text?: string; ms?: number; timeout_ms?: number }
  | { kind: 'wait_for'; text?: string; timeout_ms?: number }
  | { kind: 'form_input'; fields: Array<BrowserRef & { value: string }>; submit?: BrowserRef }
  | ({ kind: 'upload'; path: string; effect?: BrowserActionEffectDecl } & BrowserRef)
  | {
      kind: 'exit_reconciliation';
      summary: string;
      confirmation_found?: boolean;
      proof?: Record<string, unknown>;
    };

export interface BrowserBatch {
  actions: BrowserAction[];
}
/** Host callers may replay on a signed-out page; none of these options are model inputs. */
export interface BrowserBatchOptions {
  page?: Page;
  record?: boolean;
  readOnly?: boolean;
  siteAccess?: (url: URL) => Promise<string>;
  /** Host-only persisted targets, in the action's target order. Never converted through model refs. */
  targets?: readonly import('./locators.js').StructuredBrowserLocator[];
  /** Optional isolated `about:blank` page for host-side judge / SoM compositing. */
  compositorPage?: Page;
  /** Optional alignment judge override for deterministic testing. */
  evaluateJudge?: import('./judge.js').JudgeEvaluateFn;
  /** Optional compositor override for deterministic testing. */
  composeJudgeImage?: import('./judge.js').ImageCompositorFn;
  /** Optional SoM compositor override for deterministic testing. */
  composeAnnotated?: import('./observe.js').ErrandObservationOptions['composeAnnotated'];
  /** Optional test hook to open a principal decision card without requiring a chat channel. */
  openDecision?: (input: {
    readonly errandId: string;
    readonly expectedEpoch: number;
    readonly title: string;
    readonly summary: string;
    readonly reason: string;
    readonly url?: string;
    readonly binding?: import('./judge.js').OneUseDecisionBinding;
  }) => Promise<{ readonly decisionId?: string; readonly browserUrl?: string }>;
}
export interface BrowserActionData {
  trace_index?: number;
  image_index?: number;
  path?: string;
  filename?: string;
  bytes?: number;
  tabs?: readonly {
    readonly tab_id: string;
    readonly url: string;
    readonly active: boolean;
    readonly opener_tab_id: string | null;
  }[];
  selected_tab_id?: string;
  closed_tab_id?: string;
  reconciled?: boolean;
  effect_state?: string;
}
export type BrowserActionResult = { index: number } & (
  | { status: 'not_executed' }
  | ({ status: 'completed' } & BrowserActionData)
  | {
      status: 'stopped';
      reason: BrowserStopReason;
      cause?: BrowserStopCause;
      /** The ref of what covers the control, when the stop is `target_covered` and the closing look shows it. */
      covered_by?: string;
      trace_index?: number;
      consent?: readonly import('./consent.js').ConsentStopView[];
    }
);

export interface BrowserChallengeStopView {
  readonly stop_id: string;
  readonly site: string;
  readonly url: string;
}

export type BrowserCommitmentContinuation =
  | { readonly status: 'ready'; readonly target: BrowserRef }
  | { readonly status: 'changed' }
  | { readonly status: 'refused' };

/** Core batch outcomes are closed; domain tools keep their own native result contracts. */
export type BrowserBatchResult = (
  | { status: 'completed'; reason?: never; cause?: never; actions: BrowserActionResult[]; continuation?: never }
  | {
      status: 'stopped';
      reason: BrowserStopReason;
      cause?: BrowserStopCause;
      covered_by?: string;
      actions?: BrowserActionResult[];
      /** Next step when `reason === 'purchase_control'`; grants no purchase authority. */
      continuation?: BrowserCommitmentContinuation;
    }
) & {
  repeat_safe: boolean;
  consent?: readonly import('./consent.js').ConsentStopView[];
  challenge?: BrowserChallengeStopView;
  recording?: { status: 'complete' | 'unavailable'; trace_indices: number[] };
  images?: ReadonlyArray<{ mime_type: 'image/png' | 'image/jpeg'; data: string }>;
  observation?: import('./observe.js').BrowserObservation | import('./observe.js').ErrandPageObservation;
  incident?: { readonly site: string; readonly reference: string; readonly charged?: string };
  /** A free booking's host press, or the earlier one a repeat would have repeated. */
  press?: import('./free-press.js').FreePressFacts;
  /** Newly opened tabs reported without silently changing the agent's active tab. */
  opened_by_last_action?: readonly { readonly tab_id: string; readonly url: string }[];
  /** Blocking JS dialog or filechooser modal reported via ModalState. */
  modal?: Record<string, unknown>;
  /** Synchronized principal Decision card id when alignment verifier or policy escalated. */
  decision_id?: string;
  browser_url?: string;
  detail?: string;
};

export function browserActionRefs(action: BrowserAction): BrowserRef[] {
  if ('ref' in action && typeof action.ref === 'string' && typeof action.generation === 'number') {
    return [{ ref: action.ref, generation: action.generation }];
  }
  return action.kind === 'form_input' ? [...action.fields, ...(action.submit ? [action.submit] : [])] : [];
}
