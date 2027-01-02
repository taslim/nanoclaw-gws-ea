import { noVerifiedPrincipalMessage } from '../gws-ea-profile/approval-wording.js';
import { setTimeout as sleep } from 'node:timers/promises';

import type { ElementHandle, Frame, Page } from 'playwright-core';

import { ActionRefusal, answeredGuard, answeringAction, forbidden, invalidArgs } from '../../cli/delivery-action.js';
import { getDb } from '../../db/connection.js';
import { getSession } from '../../db/sessions.js';
import { registerDeliveryAction } from '../../delivery.js';
import { isRecord } from '../../gws-ea/validation.js';
import type { Session } from '../../types.js';
import { DENY, HOLD, defineGuardedAction, guard, type GuardActor } from '../../guard/index.js';
import { registerApprovalHandler, requestApproval, withdrawApproval } from '../approvals/index.js';
import type { ApprovalHandlerContext } from '../approvals/primitive.js';
import { isVerifiedPrincipalUser, principalApproverUserId } from '../gws-ea-profile/db.js';
import { errandSource, hasBrowserAccess, isMainAgentGroup } from './access.js';
import {
  ACCOUNT_INPUT_TYPES,
  codeFieldFits,
  credentialFieldFits,
  httpsOrigin,
  type CredentialFormField,
  type CredentialKind,
} from './authentication-signatures.js';
import {
  activateNativeCredentialControl,
  fillNativeCredentialGroup,
  inspectNativeCredentialControl,
  readNativeDocumentFields,
  type CredentialActivationResult,
  type NativeCredentialBinding,
  type NativeCredentialFacts,
  type NativeCredentialGroup,
  type NativeDocumentField,
  type NativeFieldFacts,
} from './authentication-submit.js';
import {
  browserDelegateGuard,
  browserManagementGuard,
  finishRequestedCancellation,
  resolveBrowserJob,
} from './cancel.js';
import { errandCockpit } from './errand-cockpit-session.js';
import { ErrandControlCoordinator } from './errands.js';
import { ensureLeanNavigationGuard, ErrandSiteBusyError } from './navigation-guard.js';
import type { BrowserStopCause } from './operational-codes.js';
import { BrowserStore, type BrowserRequest } from './db.js';
import {
  credentialAttempts,
  line,
  MAX_USERNAME,
  type DisclosedCredential,
  type CredentialAttempts,
  type CredentialReleaseResult,
} from './credential-attempts.js';
import {
  CredentialAttemptError,
  RELEASABLE_PHASES,
  HELD_CREDENTIAL_PHASES,
  type CredentialAttempt,
  type CredentialAttemptPhase,
  type CredentialEvidence,
} from './credential-types.js';
import {
  assertBrowserSecretDiagnosticsSafe,
  executeFillSecret,
  resolveErrandIdentityContext,
  sameNativeCredentialBinding,
  settleFilledSecrets,
  validateFillSecret,
  withCredentialPageGuard,
} from './fill.js';
import { resolveJobIdentityContext, SiteLeaseStore } from './leases.js';
import { isJobLive } from './payment-intent-store.js';
import {
  BrowserRefError,
  disposeBrowserRefs,
  pinBrowserRefs,
  readBrowserRef,
  type BrowserRef,
  type PinnedBrowserRef,
} from './observe.js';
import { bindPageSecretDocuments, registerPageSecret } from './page-privacy.js';
import { carriesSecret, holdOnSite } from './submission-hold.js';
import { registrableDomain } from './login-store.js';
import { type BrowserQueue } from './queue.js';
import type { BrowserExecutionContext, BrowserQueuedAction } from './actions.js';
import {
  executeSignInCode,
  finishSignupVerification,
  openSignupVerification,
  openVerificationLink,
  takeSignupVerification,
  validateSignInCode,
} from './sign-in-mail.js';
import { signupAccountStop } from './web-address.js';
import {
  credentialAuthorityMessage,
  credentialFormMessage,
  credentialReleaseTitle,
  credentialReleaseRefused,
  credentialReleased,
  credentialReleaseRejected,
  releaseQuestion,
  parsedEvidence,
  orphanCredentialNotice,
} from './credential-wording.js';

export interface CredentialOperationDependencies {
  readonly attempts: CredentialAttempts;
  /** Releases the site after the principal ends an unsettled attempt. */
  readonly queue?: () => BrowserQueue;
}
const DEFAULT_DEPENDENCIES: CredentialOperationDependencies = { attempts: credentialAttempts };

type Outcome = Record<string, unknown>;
const refused = (reason: string, cause?: BrowserStopCause): Outcome => ({
  status: 'refused',
  reason,
  ...(cause ? { cause } : {}),
});

/** Live pages with a credential request hold; a closed page needs no transport cleanup. */
const credentialHeldPages = new Map<string, Page>();

async function holdCredentialSubmissions(page: Page, authority: string): Promise<void> {
  await (await ensureLeanNavigationGuard(page)).holdSubmissions(authority);
  credentialHeldPages.set(authority, page);
  page.once('close', () => {
    if (credentialHeldPages.get(authority) === page) credentialHeldPages.delete(authority);
  });
}

/** A known outcome or informed release frees only that authority's hold, without opening a page. */
async function releaseCredentialSubmissions(authority: string): Promise<void> {
  const page = credentialHeldPages.get(authority);
  if (!page) return;
  if (!page.isClosed()) (await ensureLeanNavigationGuard(page)).allowSubmissions(authority);
  credentialHeldPages.delete(authority);
}

// ---------------------------------------------------------------- the delegator's authority

const AUTHORITY_FIELDS: ReadonlySet<string> = new Set([
  'action',
  'requestId',
  'thread',
  'operation',
  'site',
  'username',
  'authority',
]);

function recorded(attempt: CredentialAttempt, thread: string): Outcome {
  return {
    status: 'recorded',
    authority: attempt.id,
    operation: attempt.kind === 'signup' ? 'signup' : 'change_password',
    thread,
    site: attempt.site,
    username: attempt.username,
  };
}

/**
 * An agent with browser access records the principal's delegation of one
 * signup or one password change for an exact job of its own, site and
 * account. A change binds the assistant's own Login for that site and exact
 * username, checking ownership fresh. A principal account or an account with
 * no saved Login is refused before the browser can act. Sign-in email, phone,
 * two-factor and payment-method changes have no operation.
 * to: main, delegator
 */
export async function credentialAuthorityRequest(
  content: Record<string, unknown>,
  session: Session,
  dependencies: CredentialOperationDependencies = DEFAULT_DEPENDENCIES,
): Promise<Outcome> {
  if (!(await hasBrowserAccess(session.agent_group_id))) throw forbidden(credentialAuthorityMessage('accessRequired'));
  if (Object.keys(content).some((key) => !AUTHORITY_FIELDS.has(key)))
    throw invalidArgs(credentialAuthorityMessage('unknownField'));
  if (content.operation === 'release') return credentialReleaseRequest(content, session, dependencies);
  const { thread, operation, site, username } = content;
  if (
    content.authority !== undefined ||
    typeof thread !== 'string' ||
    (operation !== 'signup' && operation !== 'change_password') ||
    typeof site !== 'string' ||
    !line(username, MAX_USERNAME)
  )
    throw invalidArgs(credentialAuthorityMessage('authorityRequired'));
  const origin = httpsOrigin(site)?.origin;
  const domain = origin && registrableDomain(origin);
  if (!origin || !domain) throw invalidArgs(credentialAuthorityMessage('publicSite'));
  const job = await resolveBrowserJob(thread, undefined, session.agent_group_id);
  const live = job ? await isJobLive(getDb(), job.id) : false;
  if (!job || job.cancelled || !live) throw forbidden(credentialAuthorityMessage('liveJob'));
  const kind: CredentialKind = operation === 'signup' ? 'signup' : 'rotation';
  const { attempts } = dependencies;
  const unresolved = await attempts.unresolved();
  const open = unresolved.find(
    (attempt) =>
      attempt.job_id === job.id &&
      attempt.kind === kind &&
      attempt.site === domain &&
      attempt.username === username &&
      attempt.phase === 'saved',
  );
  if (open) return recorded(open, job.thread_id);
  if (kind === 'signup') {
    // Never an account in the principal's name, or under an address the assistant converses from.
    const stop = await signupAccountStop(username);
    if (stop) return { status: stop };
    // A signup that may have reached the site is settled through its own job, never retried.
    if (
      unresolved.some(
        (attempt) =>
          attempt.kind === 'signup' &&
          attempt.site === domain &&
          attempt.username === username &&
          HELD_CREDENTIAL_PHASES.some((phase) => phase === attempt.phase),
      )
    )
      return { status: 'busy' };
    const prepared = await attempts.prepareSignup({ jobId: job.id, origin, username });
    return prepared.status === 'prepared' ? recorded(prepared.attempt, job.thread_id) : { status: prepared.status };
  }
  const found = await attempts.ownedHandle(origin, username);
  if (found.status === 'not_owned') return { status: 'not_owned' };
  if (found.status !== 'found') return { status: found.status };
  const prepared = await attempts.prepareRotation({ jobId: job.id, origin, username, itemHandle: found.itemHandle });
  if (prepared.status === 'prepared') return recorded(prepared.attempt, job.thread_id);
  if (prepared.status === 'not_owned') return { status: 'not_owned' };
  return { status: prepared.status };
}

// ---------------------------------------------------------------- the principal's release

export const CREDENTIAL_RELEASE_APPROVAL = 'browser_credential_release';

const agentActor = (session: Session): GuardActor => ({
  kind: 'agent',
  agentGroupId: session.agent_group_id,
  sessionId: session.id,
});

/**
 * An attempt the host cannot settle ends only on the principal's informed
 * decision, as an inconclusive purchase does: the delegator asks, and the
 * principal confirms on their own card, knowing what may have happened.
 */
async function credentialJobAvailable(attempt: CredentialAttempt): Promise<boolean> {
  const job = await new BrowserStore(getDb()).getJob(attempt.job_id);
  const session = job && (await getSession(job.browser_session_id));
  const source = job?.source_agent_group_id ?? errandSource(attempt.job_id);
  return Boolean(
    job &&
    !job.cancelled &&
    session?.status === 'active' &&
    (session.thread_id === job.thread_id || session.thread_id === attempt.job_id) &&
    source &&
    (await hasBrowserAccess(source)),
  );
}

async function mayReleaseCredential(caller: string, attempt: CredentialAttempt): Promise<boolean> {
  const job = await new BrowserStore(getDb()).getJob(attempt.job_id);
  if (!job) return isMainAgentGroup(caller);
  if (job.source_agent_group_id === caller) return true;
  return (await isMainAgentGroup(caller)) && !(await credentialJobAvailable(attempt));
}

export const credentialReleaseGuard = defineGuardedAction({
  action: 'gws_ea_browser.credential_release',
  grantActionName: CREDENTIAL_RELEASE_APPROVAL,
  grantCoversRequest: (grant, input) => grant.payload === JSON.stringify(input.payload),
  async decide({ actor, payload, grant }) {
    if (actor.kind !== 'agent' || !(await hasBrowserAccess(actor.agentGroupId)))
      return DENY(credentialAuthorityMessage('releaseAccess'));
    const attempt = typeof payload.attemptId === 'string' ? await credentialAttempts.get(payload.attemptId) : undefined;
    if (!attempt || attempt.job_id !== payload.jobId || !RELEASABLE_PHASES.includes(attempt.phase))
      return DENY(credentialAuthorityMessage('settled'));
    if (!(await mayReleaseCredential(actor.agentGroupId, attempt)))
      return DENY(credentialAuthorityMessage('jobRequired'));
    const principal = await principalApproverUserId();
    if (!principal) return DENY(noVerifiedPrincipalMessage());
    if (grant && grant.approver_user_id !== principal) return DENY(credentialAuthorityMessage('principalOnly'));
    return HOLD(credentialAuthorityMessage('principalDecision'), principal);
  },
});

/** Asks for the principal's decision on an attempt only they can now end; never a release by itself. */
async function credentialReleaseRequest(
  content: Record<string, unknown>,
  session: Session,
  { attempts }: CredentialOperationDependencies,
): Promise<Outcome> {
  const { thread, authority } = content;
  if (
    (thread !== undefined && typeof thread !== 'string') ||
    typeof authority !== 'string' ||
    !AUTHORITY_ID.test(authority) ||
    content.site !== undefined ||
    content.username !== undefined
  )
    throw invalidArgs(credentialAuthorityMessage('releaseFields'));
  const attempt = await attempts.get(authority);
  if (!attempt || !RELEASABLE_PHASES.includes(attempt.phase)) return { status: 'not_releasable' };
  const trimmedThread = typeof thread === 'string' ? thread.trim() : '';
  const db = getDb();
  const hasErrandsTable = await db.hasTable('gws_ea_browser_errands');
  const resolved =
    trimmedThread && hasErrandsTable
      ? ((await new BrowserStore(db).getJob(trimmedThread)) ??
        (await db.get<{ id: string }>(
          'SELECT id FROM gws_ea_browser_errands WHERE thread_id = ? LIMIT 1',
          trimmedThread,
        )))
      : undefined;
  const matchesThread =
    trimmedThread.length > 0 &&
    (attempt.job_id === trimmedThread || (resolved !== undefined && attempt.job_id === resolved.id));
  const orphanedHold =
    resolved === undefined &&
    !(
      hasErrandsTable &&
      Boolean(
        await db.get<{ present: number }>(
          'SELECT 1 AS present FROM gws_ea_browser_errands WHERE id = ? LIMIT 1',
          attempt.job_id,
        ),
      )
    );
  if (!matchesThread && !orphanedHold) return { status: 'not_releasable' };
  const payload = { attemptId: attempt.id, jobId: attempt.job_id };
  const serializedPayload = JSON.stringify(payload);
  const decision = await guard(credentialReleaseGuard, { actor: agentActor(session), payload });
  if (decision.effect !== 'hold') throw forbidden(decision.reason);
  const open = await db.get<{ present: number }>(
    "SELECT 1 AS present FROM pending_approvals WHERE action = ? AND payload = ? AND approver_user_id = ? AND status = 'pending' LIMIT 1",
    CREDENTIAL_RELEASE_APPROVAL,
    serializedPayload,
    decision.approverUserId,
  );
  if (open) return { status: 'awaiting_principal' };
  const approvalId = await requestApproval({
    session,
    agentName: session.agent_group_id,
    action: CREDENTIAL_RELEASE_APPROVAL,
    payload,
    title: credentialReleaseTitle(attempt.kind),
    question: releaseQuestion(attempt),
    approverUserId: decision.approverUserId,
    details: { facts: { site: attempt.site, account: attempt.username } },
  });
  if (approvalId === null) throw forbidden(credentialAuthorityMessage('cannotAsk'));
  const superseded = await db.all<{ approval_id: string }>(
    "SELECT approval_id FROM pending_approvals WHERE action = ? AND payload = ? AND status = 'pending' AND approver_user_id <> ? AND approval_id <> ?",
    CREDENTIAL_RELEASE_APPROVAL,
    serializedPayload,
    decision.approverUserId,
    approvalId,
  );
  for (const stale of superseded) {
    await withdrawApproval(stale.approval_id, credentialAuthorityMessage('principalOnly'));
  }
  return { status: 'awaiting_principal' };
}

/** The release evidence: this approval's, and the phase it released, as a resumed approval finds it. */
function releasedFrom(attempt: CredentialAttempt, approvalId: string): CredentialAttemptPhase | undefined {
  const evidence: unknown = parsedEvidence(attempt);
  if (attempt.phase !== 'rejected' || !isRecord(evidence) || evidence.approval !== approvalId) return undefined;
  const from = evidence.released_from;
  return RELEASABLE_PHASES.find((phase) => phase === from) ?? 'unknown';
}

/**
 * An attempt that no longer holds its site, settled or released: the site
 * goes to its waiters now, unless its job is mid-request, whose end releases
 * it, and a cancellation waiting on it completes.
 */
async function freeSite(
  queue: BrowserQueue,
  attempt: Pick<CredentialAttempt, 'id' | 'job_id' | 'site'>,
  eventId: string,
  updatedBefore?: string,
): Promise<void> {
  await releaseCredentialSubmissions(attempt.id);
  const running = await queue.store.db.get<{ present: number }>(
    'SELECT 1 AS present FROM gws_ea_browser_requests WHERE job_id = ? AND started_at IS NOT NULL AND answered_at IS NULL LIMIT 1',
    attempt.job_id,
  );
  if (!running)
    await queue.wakeWaiters(await queue.leases.release(attempt.job_id, attempt.site, updatedBefore), eventId);
  await finishRequestedCancellation(attempt.job_id, queue);
}

async function applyCredentialRelease(
  { session, payload, approval, userId, notify }: ApprovalHandlerContext,
  queue: BrowserQueue,
  attempts: CredentialAttempts,
): Promise<void> {
  const currentPrincipal = await principalApproverUserId();
  if (!(await isVerifiedPrincipalUser(userId)) || approval.approver_user_id !== userId || currentPrincipal !== userId) {
    await notify(credentialAuthorityMessage('principalOnly'));
    return;
  }
  let current = typeof payload.attemptId === 'string' ? await attempts.get(payload.attemptId) : undefined;
  const from = current && releasedFrom(current, approval.approval_id);
  const finalized = current?.phase === 'finalized' && current.job_id === payload.jobId;
  if (!finalized && (!current || !from)) {
    const decision = await guard(credentialReleaseGuard, { actor: agentActor(session), payload, grant: approval });
    if (decision.effect !== 'allow' || !current) {
      await notify(credentialReleaseRefused(decision.reason));
      return;
    }
    let result: CredentialReleaseResult;
    try {
      result = await attempts.release(current.id, approval.approval_id);
    } catch (error) {
      if (!(error instanceof CredentialAttemptError)) throw error;
      await notify(credentialAuthorityMessage('settledFirst'));
      return;
    }
    current = result.attempt;
  }
  if (!current) return;
  watchedResponses.delete(current.id);
  await finishSignupVerification(current.id);
  await freeSite(queue, current, `credential-release-${current.id}`);
  await notify(
    current.phase === 'finalized' ? credentialAuthorityMessage('settledFirst') : credentialReleased(current),
  );
}

const credentialAuthorityGuard = defineGuardedAction({
  action: 'gws_ea_browser.credential_authority',
  decide(input) {
    return guard(input.payload.operation === 'release' ? browserManagementGuard : browserDelegateGuard, input);
  },
});

export function registerCredentialAuthorityDelivery(
  queue: () => BrowserQueue,
  dependencies: CredentialOperationDependencies = DEFAULT_DEPENDENCIES,
): void {
  registerDeliveryAction(
    'credential_authority',
    answeringAction('credential_authority', (content, session) =>
      credentialAuthorityRequest(content, session, { ...dependencies, queue }),
    ),
    answeredGuard(credentialAuthorityGuard),
  );
  // Releasing is idempotent and re-checked live, so an approved row resumes safely after a restart.
  registerApprovalHandler(
    CREDENTIAL_RELEASE_APPROVAL,
    (context) => applyCredentialRelease(context, queue(), dependencies.attempts),
    {
      restartSafe: true,
      rejectionNote: async (approval, reason) => {
        const { attemptId } = JSON.parse(approval.payload) as { attemptId?: unknown };
        const attempt = typeof attemptId === 'string' ? await dependencies.attempts.get(attemptId) : undefined;
        return credentialReleaseRejected(attempt, reason);
      },
    },
  );
}

// ---------------------------------------------------------------- the browser's request

const ROLES: readonly CredentialFormField[] = ['username', 'current_password', 'new_password', 'confirmation'];
const REQUEST_FIELDS = ['action', 'requestId', 'budget_ms', 'mode', 'authority', 'operation'];
const FORM_FIELDS: ReadonlySet<string> = new Set([...REQUEST_FIELDS, 'activate', ...ROLES]);
const VERIFY_FIELDS: ReadonlySet<string> = new Set([...REQUEST_FIELDS, 'code_field', 'activate']);
const RECONCILE_FIELDS: ReadonlySet<string> = new Set(REQUEST_FIELDS);
const AUTHORITY_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

export interface CredentialSubmitPayload extends Record<string, unknown> {
  authority: string;
  operation?: never;
  username?: BrowserRef;
  current_password?: BrowserRef;
  new_password?: BrowserRef;
  confirmation?: BrowserRef;
  activate: BrowserRef;
}
/** A signup's email verification: the code field and its control when the site asks for a code. */
export interface CredentialVerifyPayload extends Record<string, unknown> {
  authority: string;
  operation: 'verify';
  code_field?: BrowserRef;
  activate?: BrowserRef;
}
/** Read-only settlement of an attempt whose outcome is not established. */
export interface CredentialReconcilePayload extends Record<string, unknown> {
  authority: string;
  operation: 'reconcile';
}
export type CredentialFormPayload = CredentialSubmitPayload | CredentialVerifyPayload | CredentialReconcilePayload;

const REF_MESSAGE = credentialFormMessage('freshFields');

/** Only an authority and fresh refs: no value, selector or verdict is accepted. */
export function validateCredentialForm(content: Record<string, unknown>): CredentialFormPayload {
  const { authority, operation } = content;
  const fields =
    operation === 'reconcile'
      ? RECONCILE_FIELDS
      : operation === 'verify'
        ? VERIFY_FIELDS
        : operation === undefined || operation === 'submit'
          ? FORM_FIELDS
          : undefined;
  if (
    !fields ||
    Object.keys(content).some((key) => !fields.has(key)) ||
    typeof authority !== 'string' ||
    !AUTHORITY_ID.test(authority)
  )
    throw invalidArgs(credentialFormMessage('authorityAndFields'));
  if (operation === 'reconcile') return { authority, operation };
  if (operation === 'verify') {
    if ((content.code_field === undefined) !== (content.activate === undefined))
      throw invalidArgs(credentialFormMessage('verificationPair'));
    if (content.code_field === undefined) return { authority, operation };
    const codeField = readBrowserRef(content.code_field, REF_MESSAGE);
    const activate = readBrowserRef(content.activate, REF_MESSAGE);
    if (codeField.ref === activate.ref) throw invalidArgs(credentialFormMessage('verificationPair'));
    return { authority, operation, code_field: codeField, activate };
  }
  const payload: CredentialSubmitPayload = { authority, activate: readBrowserRef(content.activate, REF_MESSAGE) };
  for (const role of ROLES) if (content[role] !== undefined) payload[role] = readBrowserRef(content[role], REF_MESSAGE);
  const named = ROLES.flatMap((role) => payload[role]?.ref ?? []);
  const refs = [...named, payload.activate.ref];
  if (
    named.length < 1 ||
    new Set(refs).size !== refs.length ||
    ((payload.confirmation || payload.current_password) && !payload.new_password)
  )
    throw invalidArgs(credentialFormMessage('fieldGroup'));
  return payload;
}

async function confirmedOutcome(
  attempt: Pick<CredentialAttempt, 'id' | 'kind'>,
  attempts: CredentialAttempts,
  evidence: CredentialEvidence,
): Promise<Outcome> {
  await attempts.confirm(attempt.id, evidence);
  await releaseCredentialSubmissions(attempt.id);
  return websiteOutcome(attempt.kind);
}

function websiteOutcome(kind: CredentialKind): Outcome {
  return { status: kind === 'signup' ? 'account_created' : 'password_changed' };
}

/** An attempt past its one disclosure is reported, never filled again. */
async function settledOutcome(attempt: CredentialAttempt): Promise<Outcome | undefined> {
  switch (attempt.phase) {
    case 'saved':
      return undefined;
    case 'exposed':
    case 'unknown':
      return { status: 'outcome_unknown' };
    case 'awaiting_verification':
      return { status: 'verification_requested' };
    case 'rejected':
      return refused('no_authority');
    case 'finalized':
      return websiteOutcome(attempt.kind);
  }
}

export async function executeCredentialForm(
  context: BrowserExecutionContext,
  content: Record<string, unknown>,
  dependencies: CredentialOperationDependencies = DEFAULT_DEPENDENCIES,
): Promise<Outcome> {
  const payload = validateCredentialForm(content);
  const identityContext = await resolveErrandIdentityContext(context);
  if (identityContext === undefined) {
    throw forbidden(credentialFormMessage('unresolvedIdentity'));
  }
  if (identityContext !== 'assistant') {
    return {
      status: 'wrong_identity',
      reason: credentialFormMessage('wrongIdentity'),
    };
  }
  const { attempts } = dependencies;
  const attempt = await attempts.get(payload.authority);
  if (!attempt || attempt.job_id !== context.job.id) return refused('no_authority');
  if (payload.operation === 'reconcile') return reconcile(context, attempt, attempts, identityContext);
  if (payload.operation === 'verify') {
    if (attempt.kind !== 'signup') throw invalidArgs(credentialFormMessage('newAccountOnly'));
    return verify(context, attempt, payload, attempts, identityContext);
  }
  if (attempt.kind === 'signup' && payload.current_password)
    throw invalidArgs(credentialFormMessage('noCurrentPassword'));
  if (attempt.kind === 'rotation' && (!payload.new_password || payload.username))
    throw invalidArgs(credentialFormMessage('passwordFields'));
  const settled = await settledOutcome(attempt);
  if (settled) return settled;
  return onSitePage(context, (page) => runStep(context, page, attempt, payload, attempts), identityContext);
}

/** Every page step runs in the job's structural navigation scope; another job's site is a stop, safe to repeat. */
async function onSitePage(
  context: BrowserExecutionContext,
  step: (page: Page) => Promise<Outcome>,
  identityContext: 'assistant',
): Promise<Outcome> {
  const page = await context.page();
  try {
    return await withCredentialPageGuard(context, page, () => step(page), identityContext);
  } catch (error) {
    if (error instanceof ErrandSiteBusyError) return { status: 'stopped', reason: 'site_busy', repeat_safe: true };
    throw error;
  }
}

// ---------------------------------------------------------------- binding, before any disclosure

type StepRefusal =
  | 'stale_ref'
  | 'not_actionable'
  | 'origin_mismatch'
  | 'unsupported_form'
  | 'unsupported_control'
  | 'form_changed'
  | 'purchase_control'
  | 'account_security'
  | 'blocked_address';
class StepStop extends Error {
  constructor(readonly reason: StepRefusal) {
    super(reason);
  }
}

/** A field the host fills: one of the account's, or the code a signup's verification email carried. */
type FieldRole = CredentialFormField | 'code';
interface ChosenField {
  readonly role: FieldRole;
  readonly ref: BrowserRef;
}
interface BoundField {
  readonly role: FieldRole;
  readonly pinned: PinnedBrowserRef;
  readonly binding: NativeCredentialBinding;
}
interface BindingScope {
  readonly step: 'credentials' | 'verification';
}
const fieldsOf = (payload: CredentialSubmitPayload): ChosenField[] =>
  ROLES.flatMap((role) => {
    const ref = payload[role];
    return ref ? [{ role, ref }] : [];
  });
interface CredentialGroup {
  readonly kind: CredentialKind;
  readonly site: string;
  readonly frame: Frame;
  readonly fields: readonly BoundField[];
  readonly native: NativeCredentialGroup;
  /** The activation control's own handle, whose form the consent engine reads before each submission. */
  readonly element: ElementHandle;
}

const FINANCIAL_FIELD = /(?:cc-|credit.?card|card.?number|cvc|cvv|iban|routing)/iu;
const SECURITY_FIELD =
  /(?:e-?mail|phone|mobile|(?:^|[^a-z])tel(?:[^a-z]|$)|2fa|two.?factor|totp|mfa|otp|one-time-code)/iu;
const PASSWORD_CHANGE_PHRASE = /\b(?:change|update|set|save)\s+(?:(?:your|my)\s+)?(?:new\s+)?password\b/giu;
const CREDENTIAL_SECURITY_PHRASE =
  /\b(?:change|update|add|remove|manage|edit|replace|reset|delete)\s+(?:(?:your|my|sign.?in|login)\s+)?(?:e-?mail(?:\s+address)?|phone(?:\s+number)?|mobile|two.?factor|2fa|mfa|totp|authenticator|passkeys?|security\s+(?:keys?|questions?)|payment(?:\s+methods?)?|billing|cards?)\b/iu;
const CREDENTIAL_FINANCIAL_ROUTE =
  /\b(?:checkout|cart|basket|billing|payments?|orders?|subscriptions?|subscribe|trials?|donate|donations?|purchase|upgrade|plans?|pricing)\b/iu;
const CREDENTIAL_PURCHASE_LABEL =
  /\b(?:trial|subscribe|subscription|checkout|buy|pay|purchase|donate|upgrade|place\s+order)\b/iu;
const CREDENTIAL_TRANSACTION_CUE = /\b(?:order\s+total|total\s+due|due\s+today|charged\s+to\s+your)\b/iu;
const CREDENTIAL_ADJACENT_TRANSACTION_CUE =
  /\b(?:(?:order\s+total|total\s+due|due\s+today)\s*[:-]?\s*(?:[$€£¥₹]\s*|(?:USD|EUR|GBP|CAD|AUD)\s*)\d+(?:[.,]\d+)*|charged\s+to\s+your)\b/iu;

export interface BoundTransactionText {
  readonly formText: string;
  readonly adjacentText?: string;
}

/** Exported for testing: detects transaction cues associated with a bound credential form or adjacent checkout summary. */
export function hasCredentialTransactionCue(scope: BoundTransactionText): boolean {
  if (CREDENTIAL_TRANSACTION_CUE.test(scope.formText)) return true;
  return Boolean(scope.adjacentText && CREDENTIAL_ADJACENT_TRANSACTION_CUE.test(scope.adjacentText));
}

interface PageDomNode {
  readonly nodeType: number;
  readonly nodeValue?: string | null;
  readonly tagName?: string;
  readonly innerText?: string;
  readonly textContent?: string | null;
  readonly childNodes: Iterable<PageDomNode>;
  readonly children?: Iterable<PageDomNode>;
  readonly parentElement?: PageDomNode | null;
  readonly form?: PageDomNode | null;
  readonly labels?: Iterable<PageDomNode> | null;
  readonly type?: string;
  readonly value?: string;
  matches?(selector: string): boolean;
  querySelector?(selector: string): PageDomNode | null;
  getRootNode?(): { getElementById?(id: string): PageDomNode | null } | null;
  getAttribute?(name: string): string | null;
  closest?(selector: string): PageDomNode | null;
  contains?(other: PageDomNode): boolean;
}

interface PageDocumentLike {
  readonly body?: PageDomNode | null;
  readonly documentElement?: PageDomNode | null;
  getElementById?(id: string): PageDomNode | null;
}

/** Exported for testing: extracts text from the bound credential form and adjacent non-chrome siblings. */
export function readBoundTransactionTextInPage(nodes: readonly unknown[]): BoundTransactionText {
  const doc = (globalThis as { readonly document?: PageDocumentLike }).document;
  const isElement = (node: unknown): node is PageDomNode =>
    typeof node === 'object' && node !== null && (node as { nodeType?: unknown }).nodeType === 1;
  const elements = Array.isArray(nodes) ? nodes.filter(isElement) : [];
  if (elements.length === 0) return { formText: '', adjacentText: '' };
  const [control, ...fields] = elements;
  const chromeSelector =
    'header, footer, nav, aside, [role="banner"], [role="contentinfo"], [role="navigation"], [role="complementary"]';
  const skipTagSelector = 'script, style, noscript, template';
  const skipTags = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']);
  const isChrome = (el: PageDomNode | null | undefined): boolean =>
    Boolean(el && typeof el.matches === 'function' && el.matches(chromeSelector));
  const collectText = (root: PageDomNode | null | undefined, excludeChrome: boolean): string => {
    if (!root || (root.tagName && skipTags.has(root.tagName)) || (excludeChrome && isChrome(root))) return '';
    const excludedSelector = excludeChrome ? `${chromeSelector}, ${skipTagSelector}` : skipTagSelector;
    if (!root.querySelector?.(excludedSelector)) {
      return String(root.innerText || root.textContent || '').trim();
    }
    const parts: string[] = [];
    const walk = (node: PageDomNode): void => {
      if (node.nodeType === 3) {
        const text = String(node.nodeValue || '').trim();
        if (text) parts.push(text);
        return;
      }
      if (node.nodeType !== 1 || (node.tagName && skipTags.has(node.tagName)) || (excludeChrome && isChrome(node))) {
        return;
      }
      for (const child of node.childNodes) walk(child);
    };
    walk(root);
    return parts.join(' ');
  };
  const ariaRefText = (el: PageDomNode): string => {
    const parts: string[] = [];
    const rootNode = typeof el.getRootNode === 'function' ? el.getRootNode() : doc;
    for (const attr of ['aria-labelledby', 'aria-describedby']) {
      const ids = String(el.getAttribute?.(attr) || '')
        .trim()
        .split(/\s+/u)
        .filter(Boolean);
      for (const id of ids) {
        const ref =
          (rootNode && typeof rootNode.getElementById === 'function' ? rootNode.getElementById(id) : null) ||
          doc?.getElementById?.(id) ||
          null;
        if (ref) {
          const text = collectText(ref, false);
          if (text) parts.push(text);
        }
      }
    }
    const ariaLabel = String(el.getAttribute?.('aria-label') || '').trim();
    if (ariaLabel) parts.push(ariaLabel);
    return parts.join(' ');
  };
  const labelText = (el: PageDomNode): string => {
    const parts = [ariaRefText(el)];
    if (el.labels) {
      for (const label of el.labels) {
        const text = collectText(label, false);
        if (text) parts.push(text);
      }
    }
    const own =
      el.tagName === 'INPUT'
        ? el.type === 'submit' || el.type === 'button' || el.type === 'reset'
          ? String(el.value || '').trim()
          : ''
        : String(el.innerText || el.textContent || '').trim();
    if (own) parts.push(own);
    return parts.filter(Boolean).join(' ');
  };
  const formFor = (el: PageDomNode | undefined): PageDomNode | null =>
    el ? (el.form ?? el.closest?.('form') ?? null) : null;
  const formEl = formFor(fields[0] ?? control) ?? formFor(control);
  const formParts: string[] = [];
  const adjacentParts: string[] = [];
  const collectAdjacent = (container: PageDomNode): void => {
    const parent = container.parentElement;
    if (!parent?.children) return;
    for (const sibling of parent.children) {
      if (
        sibling === container ||
        sibling.tagName === 'FORM' ||
        (sibling.tagName && skipTags.has(sibling.tagName)) ||
        isChrome(sibling)
      ) {
        continue;
      }
      const text = collectText(sibling, true);
      if (text) adjacentParts.push(text);
    }
  };
  if (formEl) {
    const text = collectText(formEl, false);
    if (text) formParts.push(text);
    const formAria = ariaRefText(formEl);
    if (formAria) formParts.push(formAria);
    for (const el of elements) {
      const textPart = labelText(el);
      if (textPart) formParts.push(textPart);
    }
    collectAdjacent(formEl);
  } else {
    let lca: PageDomNode | null | undefined = elements[0];
    while (lca && elements.some((el) => !lca?.contains?.(el))) lca = lca.parentElement;
    if (lca && lca !== doc?.body && lca !== doc?.documentElement) {
      const text = collectText(lca, false);
      if (text) formParts.push(text);
      collectAdjacent(lca);
    } else {
      for (const el of elements) {
        const textPart = labelText(el);
        if (textPart) formParts.push(textPart);
      }
      if (doc?.body?.children) {
        for (const child of doc.body.children) {
          if (child.tagName === 'FORM' || (child.tagName && skipTags.has(child.tagName)) || isChrome(child)) continue;
          const text = collectText(child, true);
          if (text) adjacentParts.push(text);
        }
      }
    }
  }
  return {
    formText: formParts.join(' '),
    adjacentText: adjacentParts.join(' '),
  };
}

async function readBoundTransactionText(
  frame: Frame,
  control: ElementHandle,
  fields: readonly ElementHandle[],
): Promise<BoundTransactionText | undefined> {
  return frame.evaluate(readBoundTransactionTextInPage, [control, ...fields]).catch(() => undefined);
}

const ACTION_SELECTING_QUERY_PARAMS: ReadonlySet<string> = new Set([
  'action',
  'cmd',
  'op',
  'mode',
  'step',
  'intent',
  'do',
]);

function decodeQueryComponent(raw: string): string | undefined {
  try {
    return decodeURIComponent(raw.replace(/\+/gu, ' '));
  } catch (error) {
    if (error instanceof URIError) return undefined;
    throw error;
  }
}

function decodeRouteEvidence(url: URL): string | undefined {
  let pathEvidence: string;
  try {
    pathEvidence = decodeURIComponent(url.pathname).replace(/[-_/+=&?]/gu, ' ');
  } catch (error) {
    if (error instanceof URIError) return undefined;
    throw error;
  }
  const parts = [pathEvidence];
  const rawQuery = url.search.startsWith('?') ? url.search.slice(1) : url.search;
  if (rawQuery) {
    for (const pair of rawQuery.split('&')) {
      if (!pair) continue;
      const eq = pair.indexOf('=');
      const rawKey = eq === -1 ? pair : pair.slice(0, eq);
      const rawValue = eq === -1 ? '' : pair.slice(eq + 1);
      const decodedKey = decodeQueryComponent(rawKey);
      if (decodedKey === undefined) return undefined;
      if (!ACTION_SELECTING_QUERY_PARAMS.has(decodedKey.trim().toLowerCase())) continue;
      const decodedValue = decodeQueryComponent(rawValue);
      if (decodedValue === undefined) return undefined;
      const normalizedValue = decodedValue.replace(/[-_/+=&?]/gu, ' ');
      if (normalizedValue.trim()) parts.push(normalizedValue);
    }
  }
  return parts.join(' ');
}

/** A destination this operation may submit to: HTTPS on its own site, outside financial and unrelated security routes. */
function destination(action: string, kind: CredentialKind, site: string): void {
  const parsed = httpsOrigin(action);
  if (!parsed) throw new StepStop('blocked_address');
  if (registrableDomain(parsed.origin) !== site) throw new StepStop('unsupported_form');
  const routeEvidence = decodeRouteEvidence(parsed);
  if (routeEvidence === undefined) throw new StepStop('blocked_address');
  const securityEvidence = kind === 'rotation' ? routeEvidence.replace(PASSWORD_CHANGE_PHRASE, ' ') : routeEvidence;
  if (CREDENTIAL_SECURITY_PHRASE.test(securityEvidence)) throw new StepStop('account_security');
  if (CREDENTIAL_FINANCIAL_ROUTE.test(routeEvidence)) throw new StepStop('purchase_control');
}

/** Exported for testing: returns the refusal reason if a credential form destination is disallowed. */
export function credentialDestinationRefusal(
  action: string,
  kind: CredentialKind,
  site: string,
): StepRefusal | undefined {
  try {
    destination(action, kind, site);
    return undefined;
  } catch (error) {
    if (error instanceof StepStop) return error.reason;
    throw error;
  }
}

function checkCredentialControl(facts: NativeCredentialFacts, kind: CredentialKind): void {
  const label = facts.label;
  const securityEvidence = kind === 'rotation' ? label.replace(PASSWORD_CHANGE_PHRASE, ' ') : label;
  if (CREDENTIAL_SECURITY_PHRASE.test(securityEvidence)) throw new StepStop('account_security');
  if (CREDENTIAL_PURCHASE_LABEL.test(label)) throw new StepStop('purchase_control');
  if (facts.tag === 'A' || Boolean(facts.href)) throw new StepStop('unsupported_control');
}

/** A field the site marks as an account's name: an email input, or one whose autocomplete names the account. */
const accountField = (field: NativeFieldFacts): boolean =>
  ACCOUNT_INPUT_TYPES.includes(field.type) &&
  (field.type === 'email' ||
    field.autocomplete
      .toLowerCase()
      .split(/\s+/u)
      .some((token) => token === 'username' || token === 'email'));

/** A field a fill or the browser could change; a read-only, disabled or hidden one only carries what the account is. */
const editable = (field: NativeFieldFacts): boolean => field.type !== 'hidden' && !field.readonly && !field.disabled;

/**
 * The fields that may travel with the group: no payment or file field, and
 * for a change no editable sign-in field at all, since an email, phone or
 * code field there would change the account's security.
 */
function checkFields(fields: readonly NativeFieldFacts[], kind: CredentialKind): void {
  if (fields.some((field) => FINANCIAL_FIELD.test(`${field.name} ${field.autocomplete}`)))
    throw new StepStop('purchase_control');
  if (fields.some((field) => field.type === 'file')) throw new StepStop('unsupported_form');
  if (
    kind === 'rotation' &&
    fields.some(
      (field) =>
        editable(field) &&
        (['email', 'tel'].includes(field.type) || SECURITY_FIELD.test(`${field.name} ${field.autocomplete}`)),
    )
  )
    throw new StepStop('account_security');
}

/** The form the group submits: same-window, on its site, with only fields `checkFields` allows. */
function checkForm(facts: NativeCredentialFacts, group: Pick<CredentialGroup, 'kind' | 'site'>): void {
  const { form, override } = facts;
  for (const submission of [form, override])
    if (submission) {
      if (submission.target && submission.target !== '_self') throw new StepStop('unsupported_form');
      destination(submission.action, group.kind, group.site);
    }
  if (form) checkFields(form.fields, group.kind);
}

/**
 * A formless group has no form to bound what the site's handler sends: the
 * document stands in for one. Its address must be an ordinary page of the
 * operation's site, and every other field in it must pass `checkFields`.
 */
async function checkDocument(
  frame: Frame,
  group: Pick<CredentialGroup, 'kind' | 'site'>,
  native: Pick<NativeCredentialGroup, 'fields' | 'control'>,
  account: string,
): Promise<NativeDocumentField[]> {
  destination(frame.url(), group.kind, group.site);
  const others = await readNativeDocumentFields(frame, native, account);
  if (!others) throw new StepStop('unsupported_form');
  checkFields(others, group.kind);
  return others;
}

async function bindGroup(
  _page: Page,
  attempt: CredentialAttempt,
  chosenFields: readonly ChosenField[],
  activate: BrowserRef,
  refs: ReadonlyMap<string, PinnedBrowserRef>,
  scope: BindingScope,
): Promise<CredentialGroup> {
  const pinned = (ref: BrowserRef): PinnedBrowserRef => {
    const found = refs.get(ref.ref);
    if (!found) throw new StepStop('stale_ref');
    return found;
  };
  const control = pinned(activate);
  const chosen = chosenFields.map(({ role, ref }) => ({ role, pinned: pinned(ref) }));
  const { frame } = control;
  const origin = httpsOrigin(frame.url());
  if (
    !origin ||
    registrableDomain(origin.origin) !== attempt.site ||
    chosen.some((field) => field.pinned.frame !== frame)
  )
    throw new StepStop('origin_mismatch');
  for (const element of [control.element, ...chosen.map((field) => field.pinned.element)])
    if ((await element.ownerFrame()) !== frame) throw new StepStop('origin_mismatch');
  const controlBinding = await inspectNativeCredentialControl(control.element, frame);
  if (!controlBinding || controlBinding.facts.origin !== origin.origin) throw new StepStop('unsupported_form');
  const fields: BoundField[] = [];
  for (const field of chosen) {
    const binding = await inspectNativeCredentialControl(field.pinned.element, frame);
    if (!binding) throw new StepStop('unsupported_form');
    fields.push({ ...field, binding });
  }
  const form = fields[0].binding.formBackendNodeId;
  for (const { role, binding } of fields)
    if (
      binding.frameId !== controlBinding.frameId ||
      binding.loaderId !== controlBinding.loaderId ||
      binding.facts.origin !== origin.origin ||
      binding.facts.tag !== 'INPUT' ||
      binding.formBackendNodeId !== form ||
      !(role === 'code' ? codeFieldFits(binding.facts) : credentialFieldFits(role, binding.facts, attempt.kind))
    )
      throw new StepStop('unsupported_form');
  if (controlBinding.formBackendNodeId !== null && controlBinding.formBackendNodeId !== form)
    throw new StepStop('unsupported_form');
  const group = { kind: attempt.kind, site: attempt.site, frame, fields };
  if (scope.step === 'credentials') {
    checkCredentialControl(controlBinding.facts, attempt.kind);
  }
  checkForm(fields[0].binding.facts, group);
  checkForm(controlBinding.facts, group);
  if (scope.step === 'credentials') {
    const transactionScope = await readBoundTransactionText(
      frame,
      control.element,
      fields.map((field) => field.pinned.element),
    );
    if (transactionScope === undefined || hasCredentialTransactionCue(transactionScope))
      throw new StepStop('unsupported_control');
  }
  const others =
    form === null
      ? await checkDocument(
          frame,
          group,
          { control: controlBinding, fields: fields.map((field) => field.binding) },
          attempt.username,
        )
      : undefined;
  if (scope.step === 'credentials') {
    const namesAccount = (field: NativeFieldFacts): boolean => editable(field) && accountField(field);
    // The Login is saved under the authority's username: a form that names the account must receive exactly that,
    if (!fields.some((field) => field.role === 'username') && fields[0].binding.facts.form?.fields.some(namesAccount))
      throw new StepStop('unsupported_form');
    // and a formless signup page, whose handler may send any field on it, must name no other account.
    if (attempt.kind === 'signup' && others?.some((field) => namesAccount(field) && field.holds === 'other'))
      throw new StepStop('unsupported_form');
  }
  return {
    ...group,
    native: { fields: fields.map((field) => field.binding), control: controlBinding },
    element: control.element,
  };
}

/** Nothing the browser chose may move between the binding and the disclosure; enabling a control is not a move. */
const sameBinding = (left: CredentialGroup, right: CredentialGroup): boolean =>
  sameNativeCredentialBinding(left.native, right.native);

// ---------------------------------------------------------------- the website's response

/** Host signatures for the website's own response, never a model reading of the page. */
const SIGNALS = {
  exists:
    /\b(?:already (?:have an account|registered|exists?|in use|taken|associated)|account (?:already )?exists|(?:e-?mail|username)(?: address)? (?:is )?(?:already )?(?:registered|in use|taken))\b/iu,
  rejectedCurrent:
    /\b(?:(?:current|old|existing) password (?:is |was )?(?:incorrect|wrong|invalid|not correct)|incorrect (?:current )?password|wrong password)\b/iu,
  rejectedPassword:
    /\b(?:password (?:is )?(?:too (?:short|long|weak|common|simple)|must|should|needs? to|cannot|can't|does(?: not|n't) meet|not (?:strong|secure) enough|requirements?)|(?:weak|invalid|insecure) password|choose a (?:stronger|different) password|passwords? (?:do(?: not|n't) match|must match))\b/iu,
  verification:
    /\b(?:verify your (?:e-?mail|account|address)|check your (?:e-?mail|inbox)|we(?:'ve| have)? sent (?:you )?(?:an? )?(?:e-?mail|link|code|verification)|confirm your (?:e-?mail|account)|(?:verification|confirmation) (?:e-?mail|link|code) (?:has been |was )?sent)\b/iu,
  signupSuccess:
    /\b(?:account (?:has been |was )?(?:created|registered)|thanks for (?:signing up|registering|joining)|registration (?:is )?(?:complete|successful)|welcome to)\b/iu,
  changeSuccess:
    /\b(?:password (?:has been |was |is )?(?:successfully )?(?:changed|updated|saved)|(?:changed|updated|saved) your password|new password (?:has been |was )?saved)\b/iu,
  verified:
    /\b(?:(?:e-?mail|account)(?: address)? (?:has been |is |was )?(?:now )?(?:successfully )?(?:verified|confirmed|activated)|thanks?(?: you)? for (?:verifying|confirming)|verification (?:is |was )?(?:complete|successful))\b/iu,
  signedIn: /\b(?:sign|log)\s?out\b/iu,
} as const;
type Signal = keyof typeof SIGNALS;
/**
 * The site's text lines, so a new message is told apart from a hint already
 * on the page, and whether a password form is still, or again, on the site's
 * page, as a re-rendered rejection leaves it.
 */
interface SiteState {
  readonly lines: ReadonlySet<string>;
  readonly passwordForm: boolean;
}
const PASSWORD_INPUTS =
  'input[type="password"], input[autocomplete~="new-password"], input[autocomplete~="current-password"]';

/** Where a response is read: the bound frame and the page's main document, on the attempt's site. */
interface SiteScope {
  readonly frame: Frame;
  readonly site: string;
}

async function readSite(page: Page, scope: SiteScope): Promise<SiteState> {
  const lines = new Set<string>();
  let passwordForm = false;
  for (const frame of new Set([scope.frame, page.mainFrame()])) {
    if (frame.isDetached() || registrableDomain(frame.url()) !== scope.site) continue;
    try {
      const text = await frame.locator('body').innerText({ timeout: 1_000 });
      for (const line of text.split(/\n+/u)) if (line.trim()) lines.add(line.trim().toLowerCase());
      passwordForm ||= (await frame.locator(PASSWORD_INPUTS).count()) > 0;
      // eslint-disable-next-line no-catch-all/no-catch-all -- a document mid-navigation simply has no text yet
    } catch (_error) {
      continue;
    }
  }
  return { lines, passwordForm };
}

type WebsiteResult =
  | 'account_exists'
  | 'current_password_rejected'
  | 'password_rejected'
  | 'verification_requested'
  | 'confirmed'
  | 'none';

/** Whether a signal is in a line that appeared since `before`: a signal already on the page proves nothing. */
const freshSignal = (before: SiteState, now: SiteState, signal: Signal): boolean =>
  [...now.lines].some((line) => !before.lines.has(line) && SIGNALS[signal].test(line));

/**
 * The website's own response to one submission, from the lines it showed
 * after it. Only a signup is ever verified by email: a change's notice that
 * the site emailed the account says nothing about whether it took.
 */
export function websiteResult(kind: CredentialKind, before: SiteState, now: SiteState): WebsiteResult {
  const fresh = (signal: Signal): boolean => freshSignal(before, now, signal);
  if (kind === 'signup' && fresh('exists')) return 'account_exists';
  if (kind === 'rotation' && fresh('rejectedCurrent')) return 'current_password_rejected';
  if (fresh('rejectedPassword') && now.passwordForm) return 'password_rejected';
  if (kind === 'signup' && fresh('verification')) return 'verification_requested';
  if (kind === 'signup' ? fresh('signupSuccess') || (fresh('signedIn') && !now.passwordForm) : fresh('changeSuccess'))
    return 'confirmed';
  return 'none';
}

async function awaitSite<Result extends string>(
  context: BrowserExecutionContext,
  waitMs: number,
  read: () => Promise<Result | 'none'>,
): Promise<Result | 'none'> {
  const deadline = Date.now() + Math.max(0, Math.min(waitMs, context.remaining() - 1_500));
  for (;;) {
    const result = await read();
    if (result !== 'none' || Date.now() >= deadline) return result;
    await sleep(250);
    await context.assertActive();
  }
}

const awaitWebsite = (
  context: BrowserExecutionContext,
  page: Page,
  group: CredentialGroup,
  before: SiteState,
  waitMs: number,
): Promise<WebsiteResult> =>
  awaitSite(context, waitMs, async () => websiteResult(group.kind, before, await readSite(page, group)));

/** A new account's own confirmation that its email is verified. Signed-in state counts only within the same document. */
export function verificationResult(before: SiteState, now: SiteState, sameDocument: boolean): 'verified' | 'none' {
  return freshSignal(before, now, 'verified') ||
    freshSignal(before, now, 'signupSuccess') ||
    (sameDocument && freshSignal(before, now, 'signedIn') && !now.passwordForm)
    ? 'verified'
    : 'none';
}

// ---------------------------------------------------------------- one step

/** Binding and lease refusals become the step's own outcome; other errors cross as constant host prose. */
async function boundStep(
  page: Page,
  chosen: readonly BrowserRef[],
  step: (refs: ReadonlyMap<string, PinnedBrowserRef>) => Promise<Outcome>,
): Promise<Outcome> {
  let refs = new Map<string, PinnedBrowserRef>();
  try {
    refs = await pinBrowserRefs(page, chosen);
    return await step(refs);
  } catch (error) {
    if (error instanceof StepStop) return refused(error.reason);
    if (error instanceof BrowserRefError) return refused(error.reason, error.cause);
    if (error instanceof ErrandSiteBusyError || error instanceof ActionRefusal) throw error;
    // Playwright and protocol errors may carry page prose; only constant host prose crosses this boundary.
    throw forbidden(credentialFormMessage('cannotBind'));
  } finally {
    await disposeBrowserRefs(refs);
  }
}

/** The bound group's site, leased to this job before anything is filled. */
async function leaseSite(context: BrowserExecutionContext, group: CredentialGroup): Promise<void> {
  const identityContext = await resolveJobIdentityContext(context.store.db, context.job.id);
  const lease = await new SiteLeaseStore(context.store.db).acquire(context.job.id, group.frame.url(), identityContext);
  await context.wakeWaiters(lease.waitingJobs, `${context.request.id}:credential-lease`);
  if (!lease.acquired) throw new ErrandSiteBusyError();
}

async function runStep(
  context: BrowserExecutionContext,
  page: Page,
  attempt: CredentialAttempt,
  payload: CredentialSubmitPayload,
  attempts: CredentialAttempts,
): Promise<Outcome> {
  await context.assertActive();
  const fields = fieldsOf(payload);
  const scope: BindingScope = { step: 'credentials' };
  const chosen = [...fields.map((field) => field.ref), payload.activate];
  return boundStep(page, chosen, async (refs) => {
    const bind = (current: CredentialAttempt): Promise<CredentialGroup> =>
      bindGroup(page, current, fields, payload.activate, refs, scope);
    const group = await bind(attempt);
    await leaseSite(context, group);
    // Only a new password is a disclosure; a username-only step of a multi-step signup reveals nothing.
    return payload.new_password
      ? await disclosingStep(context, page, attempt, bind, group, attempts)
      : await usernameStep(context, page, attempt, group, attempts);
  });
}

function valuesFor(group: CredentialGroup, credential: DisclosedCredential): string[] {
  return group.fields.map(({ role }) => {
    if (role === 'username') return credential.username;
    if (role === 'current_password') return credential.currentPassword ?? '';
    return credential.password;
  });
}

/** The credential scope for this activation and the response that follows it, removed afterwards. */
async function activateWithin(
  context: BrowserExecutionContext,
  page: Page,
  group: CredentialGroup,
  values: readonly string[],
  secrets: readonly string[],
  run: (activation: CredentialActivationResult) => Promise<Outcome>,
): Promise<Outcome> {
  const guard = await ensureLeanNavigationGuard(page);
  return guard.runWithPolicy(
    {
      // A filled password stays on its site: no secret in URL and no non-GET document may leave the site.
      beforeNavigate: async (url, document) => {
        if (!httpsOrigin(url.href) || carriesSecret(url, secrets)) return 'deny';
        return document.method.toUpperCase() === 'GET' || registrableDomain(url.origin) === group.site
          ? 'allow'
          : 'deny';
      },
    },
    async () => {
      let activation: CredentialActivationResult = 'disabled';
      // A controlled form commonly enables its submit control only after its own state has the values.
      const until = Date.now() + Math.min(3_000, Math.max(0, context.remaining() - 2_000));
      for (;;) {
        if (secrets.length > 0) assertBrowserSecretDiagnosticsSafe();
        activation = await activateNativeCredentialControl(group.frame, group.native, values, context.assertActive);
        if (activation !== 'disabled' || Date.now() >= until) break;
        await sleep(100);
      }
      return run(activation);
    },
  );
}

async function usernameStep(
  context: BrowserExecutionContext,
  page: Page,
  attempt: CredentialAttempt,
  group: CredentialGroup,
  attempts: CredentialAttempts,
): Promise<Outcome> {
  const before = await readSite(page, group);
  const values = [attempt.username];
  await context.assertActive();
  const filled = await fillNativeCredentialGroup(group.frame, group.native, values, context.assertActive);
  if (filled === 'not_inserted') return refused('form_changed');
  return activateWithin(context, page, group, values, [], async (activation) => {
    if (activation === 'uncertain') return { status: 'outcome_unknown' };
    if (activation !== 'activated') return refused('form_changed');
    if ((await awaitWebsite(context, page, group, before, 3_000)) !== 'account_exists') return { status: 'continued' };
    // Nothing was disclosed: the account already exists, and this authority ends here.
    await attempts.abandon(attempt.id, context.assertActive);
    return { status: 'account_exists' };
  });
}

type Stopped = { readonly outcome: Outcome };

async function disclose(
  context: BrowserExecutionContext,
  attempt: CredentialAttempt,
  origin: string,
  attempts: CredentialAttempts,
): Promise<{ readonly credential: DisclosedCredential } | Stopped> {
  const disclosed = await attempts.disclose(attempt.id, { jobId: context.job.id, origin }, context.assertActive);
  if (disclosed.status === 'disclosed') return { credential: disclosed.credential };
  if (disclosed.status !== 'refused') return { outcome: { status: disclosed.status } };
  switch (disclosed.reason) {
    case 'not_owned':
      await attempts.abandon(attempt.id, context.assertActive);
      return { outcome: { status: 'not_owned' } };
    case 'source_changed':
      await attempts.abandon(attempt.id, context.assertActive);
      return { outcome: refused('login_changed') };
    case 'origin_mismatch':
      return { outcome: refused('origin_mismatch') };
    default:
      return { outcome: refused('no_authority') };
  }
}

/** Moves an exposed attempt without ever throwing past the step; a concurrent move already settled it. */
async function settle(move: () => Promise<unknown>): Promise<void> {
  try {
    await move();
  } catch (error) {
    if (!(error instanceof CredentialAttemptError)) throw error;
  }
}

/** An exposed attempt rejects only through unknown: a disclosure never moves straight to rejected. */
async function rejectExposed(attempts: CredentialAttempts, id: string, proof: CredentialEvidence): Promise<void> {
  await settle(() => attempts.markUnknown(id, proof));
  await settle(() => attempts.markRejected(id, proof));
}

/**
 * An error, or an activation the host cannot see through, after a value
 * reached the page, when nothing is safe to repeat: an attempt still in
 * flight becomes unknown, `watch` keeping the site's response for
 * reconciliation, and the answer is whatever the attempt recorded.
 */
async function interruptedOutcome(
  attempts: CredentialAttempts,
  attempt: Pick<CredentialAttempt, 'id' | 'kind'>,
  proof: CredentialEvidence,
  watch?: () => void,
): Promise<Outcome> {
  const current = await attempts.get(attempt.id);
  switch (current?.phase) {
    case 'exposed':
    case 'awaiting_verification':
      await settle(() => attempts.markUnknown(attempt.id, proof));
      watch?.();
      return { status: 'outcome_unknown' };
    case 'finalized':
      return websiteOutcome(attempt.kind);
    default:
      return { status: 'outcome_unknown' };
  }
}

async function disclosingStep(
  context: BrowserExecutionContext,
  page: Page,
  prepared: CredentialAttempt,
  bind: (attempt: CredentialAttempt) => Promise<CredentialGroup>,
  bound: CredentialGroup,
  attempts: CredentialAttempts,
): Promise<Outcome> {
  const saved = prepared;
  const group = await bind(saved).catch((error: unknown) => {
    throw error instanceof StepStop ? new StepStop('form_changed') : error;
  });
  if (!sameBinding(bound, group)) throw new StepStop('form_changed');
  const origin = httpsOrigin(group.frame.url())?.origin;
  if (!origin) throw new StepStop('origin_mismatch');
  let navigated = false;
  const navigation = (frame: Frame): void => {
    if (frame === group.frame) navigated = true;
  };
  const before = await readSite(page, group);
  // The site's verification email must not outrun its wait: it opens before anything is disclosed.
  const verifying =
    saved.kind === 'signup' &&
    (await openSignupVerification({
      jobId: context.job.id,
      claimId: `signup-${context.request.id}`,
      attemptId: saved.id,
      origin,
      username: saved.username,
    }));
  await context.assertActive();
  assertBrowserSecretDiagnosticsSafe();
  const disclosed = await disclose(context, saved, origin, attempts);
  if ('outcome' in disclosed) {
    if (verifying) await finishSignupVerification(saved.id);
    return disclosed.outcome;
  }
  const { credential } = disclosed;
  // From here the attempt is `exposed`: any failure leaves it for reconciliation, never for another fill.
  const secrets = [
    credential.password,
    ...(credential.currentPassword === undefined ? [] : [credential.currentPassword]),
  ];
  const evidence = (signal: string, fill: string, activation: string): CredentialEvidence => ({
    signal,
    fill,
    activation,
    navigated,
    form: group.native.fields[0].formBackendNodeId === null ? 'formless' : 'form',
  });
  const unknownAfterActivation = async (proof: CredentialEvidence): Promise<Outcome> => {
    await settle(() => attempts.markUnknown(saved.id, proof));
    watchResponse(saved.id, context, page, group, { step: 'credentials', before });
    return { status: 'outcome_unknown' };
  };
  let offered = false;
  let uninserted = false;
  let releaseOnSite: (() => void) | undefined;
  page.on('framenavigated', navigation);
  try {
    releaseOnSite = await holdOnSite(await ensureLeanNavigationGuard(page), group.site, secrets).catch(() => undefined);
    if (!releaseOnSite) {
      await rejectExposed(attempts, saved.id, evidence('none', 'not_inserted', 'none'));
      return refused('form_changed');
    }
    for (const secret of secrets) {
      registerPageSecret(page, secret);
      await bindPageSecretDocuments(page, secret);
    }
    assertBrowserSecretDiagnosticsSafe();
    const values = valuesFor(group, credential);
    // A page's input/change handlers can submit without navigating. Install this before any value reaches
    // them, and retain it through secret cleanup.
    await holdCredentialSubmissions(page, saved.id);
    offered = true;
    const filled = await fillNativeCredentialGroup(group.frame, group.native, values, context.assertActive);
    if (filled === 'not_inserted') {
      uninserted = true;
      // Proven: nothing reached the page, so no website could have acted on it.
      await rejectExposed(attempts, saved.id, evidence('none', filled, 'none'));
      return refused('form_changed');
    }
    await releaseCredentialSubmissions(saved.id);
    return await activateWithin(context, page, group, values, secrets, async (activation) => {
      if (activation === 'activated') await attempts.markAwaitingVerification(saved.id);
      const result = await awaitWebsite(context, page, group, before, activation === 'activated' ? 15_000 : 2_000);
      const proof = evidence(result, filled, activation);
      if (activation !== 'activated') {
        // The site refused the value itself, before any submission this host made.
        if (result === 'password_rejected') {
          await rejectExposed(attempts, saved.id, proof);
          return { status: 'password_rejected' };
        }
        if (activation === 'uncertain') return unknownAfterActivation(proof);
        await settle(() => attempts.markUnknown(saved.id, proof));
        return { status: 'outcome_unknown' };
      }
      switch (result) {
        case 'account_exists':
        case 'current_password_rejected':
        case 'password_rejected':
          await attempts.markRejected(saved.id, proof);
          return { status: result };
        case 'verification_requested':
          return { status: 'verification_requested' };
        case 'confirmed':
          return await confirmedOutcome(saved, attempts, proof);
        case 'none':
          return unknownAfterActivation(proof);
      }
    });
    // eslint-disable-next-line no-catch-all/no-catch-all -- after a disclosure nothing is safe to repeat, and no Playwright, or renderer prose crosses this boundary
  } catch (_error) {
    return await interruptedOutcome(attempts, saved, evidence('interrupted', 'unknown', 'unknown'), () =>
      watchResponse(saved.id, context, page, group, { step: 'credentials', before }),
    );
  } finally {
    page.off('framenavigated', navigation);
    if (await settleFilledSecrets(context.runtime, context.job.id, page, secrets, offered)) {
      releaseOnSite?.();
      if (uninserted) await releaseCredentialSubmissions(saved.id);
    }
    // The wait stays open while the site may still send its verification email: asked for, or unknown.
    if (verifying) {
      const phase = (await attempts.get(saved.id))?.phase;
      if (phase !== 'awaiting_verification' && phase !== 'unknown') await finishSignupVerification(saved.id);
    }
  }
}

// ---------------------------------------------------------------- read-only reconciliation

/**
 * The response this host was watching when an activation's outcome stayed
 * unknown, in host memory only: the document, the site, the step it
 * submitted, and the lines it showed before the activation. A restart
 * forgets it, and so can only leave the attempt unknown.
 */
interface WatchedResponse extends SiteScope {
  readonly page: Page;
  readonly kind: CredentialKind;
  readonly step: BindingScope['step'];
  readonly before: SiteState;
  readonly requestId: string;
  readonly at: string;
}
const watchedResponses = new Map<string, WatchedResponse>();

function watchResponse(
  id: string,
  context: BrowserExecutionContext,
  page: Page,
  { frame, site, kind }: CredentialGroup,
  submitted: Pick<WatchedResponse, 'step' | 'before'>,
): void {
  watchedResponses.set(id, {
    page,
    frame,
    site,
    kind,
    ...submitted,
    requestId: context.request.id,
    at: new Date().toISOString(),
  });
}

/** Browser actions that cannot change what a site shows: anything else since the activation makes its response unattributable. */
const READ_ONLY_ACTIONS: ReadonlySet<unknown> = new Set(['observe', 'wait']);
export function readOnlyRequest(request: Pick<BrowserRequest, 'action' | 'payload_json'>, authority: string): boolean {
  const payload: unknown = JSON.parse(request.payload_json);
  if (!isRecord(payload)) return false;
  if (request.action === 'fill_credentials')
    return payload.operation === 'reconcile' || (payload.authority === authority && payload.operation === undefined);
  return (
    request.action === 'browser' &&
    Array.isArray(payload.actions) &&
    payload.actions.every(
      (action: unknown) =>
        isRecord(action) &&
        (READ_ONLY_ACTIONS.has(action.kind) || (action.kind === 'tabs' && action.operation === 'list')),
    )
  );
}

/** The site's response is the activation's only if nothing since could have navigated or interacted. */
async function attributable(
  context: BrowserExecutionContext,
  watched: WatchedResponse,
  authority: string,
): Promise<boolean> {
  const { db } = context.store;
  if (watched.page.isClosed() || !(await db.hasTable('gws_ea_browser_requests'))) return !watched.page.isClosed();
  const later = await db.all<Pick<BrowserRequest, 'action' | 'payload_json'>>(
    'SELECT action, payload_json FROM gws_ea_browser_requests WHERE job_id = ? AND id <> ? AND id <> ? AND started_at >= ?',
    context.job.id,
    watched.requestId,
    context.request.id,
    watched.at,
  );
  return later.every((request) => readOnlyRequest(request, authority));
}

/**
 * Settles an attempt without submitting anything. From unknown, only the
 * website's own late response to the watched activation counts: a rejection,
 * a request to verify the email, or success; after a verification code, only
 * the account's confirmation. Otherwise it stays unknown, and its site stays
 * held.
 */
async function reconcile(
  context: BrowserExecutionContext,
  attempt: CredentialAttempt,
  attempts: CredentialAttempts,
  identityContext: 'assistant',
): Promise<Outcome> {
  switch (attempt.phase) {
    case 'saved':
      return refused('not_disclosed');
    case 'unknown': {
      const watched = watchedResponses.get(attempt.id);
      if (!watched || !(await attributable(context, watched, attempt.id))) return { status: 'inconclusive' };
      return onSitePage(context, (page) => reconcileResponse(page, attempt, watched, attempts), identityContext);
    }
    default:
      return (await settledOutcome(attempt)) ?? refused('not_disclosed');
  }
}

/** The site's late response as `enterCode` would read it for a code, or as the submission would. */
function lateResult(watched: WatchedResponse, now: SiteState): WebsiteResult {
  if (watched.step === 'credentials') return websiteResult(watched.kind, watched.before, now);
  return verificationResult(watched.before, now, true) === 'verified' ? 'confirmed' : 'none';
}

async function reconcileResponse(
  page: Page,
  attempt: CredentialAttempt,
  watched: WatchedResponse,
  attempts: CredentialAttempts,
): Promise<Outcome> {
  if (page !== watched.page) return { status: 'inconclusive' };
  const result = lateResult(watched, await readSite(page, watched));
  if (result === 'none') return { status: 'inconclusive' };
  const proof: CredentialEvidence = { signal: result, reconciled: true };
  let outcome: Outcome;
  switch (result) {
    case 'account_exists':
    case 'current_password_rejected':
    case 'password_rejected':
      await attempts.markRejected(attempt.id, proof);
      await releaseCredentialSubmissions(attempt.id);
      outcome = { status: result };
      break;
    case 'verification_requested':
      await attempts.markVerificationRequested(attempt.id, proof);
      await releaseCredentialSubmissions(attempt.id);
      outcome = { status: 'verification_requested' };
      break;
    case 'confirmed':
      outcome = await confirmedOutcome(attempt, attempts, proof);
      break;
  }
  watchedResponses.delete(attempt.id);
  return outcome;
}

// ---------------------------------------------------------------- email verification

/** Time kept for the host's own work after the verification email's answer arrives. */
const VERIFY_MARGIN_MS = 15_000;

/**
 * Completes a signup the site asked to confirm by email. Only the answer the
 * isolated interpreter returned for this signup's own claim is used, and only
 * by the host: a link is opened on the site, a code goes into the field the
 * browser named. Success needs the site's own fresh confirmation. The answer
 * stays for the next verify until the site may have it: once a link was
 * opened or a code entered, the wait ends, and without the site's
 * confirmation the signup is unknown, for reconcile to read the site's late
 * response or for the principal's release. With no wait for this signup's
 * mail, `not_watched`: the host cannot complete it, and the attempt stays for
 * the principal's release.
 */
async function verify(
  context: BrowserExecutionContext,
  attempt: CredentialAttempt,
  payload: CredentialVerifyPayload,
  attempts: CredentialAttempts,
  identityContext: 'assistant',
): Promise<Outcome> {
  if (attempt.phase !== 'awaiting_verification') return (await settledOutcome(attempt)) ?? refused('not_disclosed');
  const arrived = await takeSignupVerification(context, attempt.id, context.remaining() - VERIFY_MARGIN_MS);
  if (arrived.status === 'nothing_arrived' || arrived.status === 'not_watched') return { status: arrived.status };
  if (arrived.status === 'unavailable') {
    await finishSignupVerification(attempt.id);
    return { status: 'ambiguous' };
  }
  const { reply, claim } = arrived;
  if (reply.kind === 'link')
    return onSitePage(
      context,
      async (page) => {
        const scope = { frame: page.mainFrame(), site: attempt.site };
        const before = await readSite(page, scope);
        let opened: Awaited<ReturnType<typeof openVerificationLink<'verified' | 'none'>>>;
        try {
          opened = await openVerificationLink(context, page, claim, reply.value, async () =>
            verificationResult(before, await readSite(page, scope), false),
          );
        } catch (error) {
          await finishSignupVerification(attempt.id);
          if (!(error instanceof ActionRefusal)) throw error;
          // Opening began, so the site may have taken the link; its window is closed, leaving nothing to watch.
          return interruptedOutcome(attempts, attempt, { signal: 'interrupted', via: 'link' });
        }
        if (typeof opened !== 'string') {
          // Off the site, the link waits for a step on it.
          if (opened.status === 'origin_mismatch') return refused('origin_mismatch');
          await finishSignupVerification(attempt.id);
          throw forbidden(credentialFormMessage('verificationLink'));
        }
        await finishSignupVerification(attempt.id);
        // The link is spent: a landing without the site's confirmation leaves the signup unknown, the bearer page cleared.
        return opened === 'verified'
          ? confirmVerified(attempt, attempts, 'link')
          : interruptedOutcome(attempts, attempt, { signal: 'none', via: 'link' });
      },
      identityContext,
    );
  const { code_field: codeField, activate } = payload;
  // The code waits for a step that names its field.
  if (!codeField || !activate) return refused('code_field_needed');
  return onSitePage(
    context,
    (page) =>
      boundStep(page, [codeField, activate], async (refs) => {
        const group = await bindGroup(page, attempt, [{ role: 'code', ref: codeField }], activate, refs, {
          step: 'verification',
        });
        await leaseSite(context, group);
        return enterCode(context, page, attempt, group, reply.value, attempts);
      }),
    identityContext,
  );
}

async function enterCode(
  context: BrowserExecutionContext,
  page: Page,
  attempt: CredentialAttempt,
  group: CredentialGroup,
  code: string,
  attempts: CredentialAttempts,
): Promise<Outcome> {
  const before = await readSite(page, group);
  await context.assertActive();
  assertBrowserSecretDiagnosticsSafe();
  // Once the code is in the page the site may have taken it: only its late response can settle the signup.
  const unknownAfterCode = (proof: CredentialEvidence): Promise<Outcome> =>
    interruptedOutcome(attempts, attempt, proof, () =>
      watchResponse(attempt.id, context, page, group, { step: 'verification', before }),
    );
  let offered = false;
  let inserted = false;
  let releaseOnSite: (() => void) | undefined;
  try {
    releaseOnSite = await holdOnSite(await ensureLeanNavigationGuard(page), group.site, [code]);
    registerPageSecret(page, code);
    await bindPageSecretDocuments(page, code);
    offered = true;
    const filled = await fillNativeCredentialGroup(group.frame, group.native, [code], context.assertActive);
    // Nothing reached the page: the answer stays for the next verify.
    if (filled === 'not_inserted') return refused('form_changed');
    inserted = true;
    return await activateWithin(context, page, group, [code], [code], async (activation) => {
      await finishSignupVerification(attempt.id);
      if (activation === 'uncertain') return unknownAfterCode({ signal: 'none', activation, via: 'code' });
      // A control that never ran can still leave a code its field submits by itself, so the site is read either way.
      const result = await awaitSite(context, activation === 'activated' ? 15_000 : 2_000, async () =>
        verificationResult(before, await readSite(page, group), true),
      );
      return result === 'verified'
        ? confirmVerified(attempt, attempts, 'code')
        : unknownAfterCode({ signal: 'none', activation, via: 'code' });
    });
  } catch (error) {
    if (!inserted) throw error;
    await finishSignupVerification(attempt.id);
    return await unknownAfterCode({ signal: 'interrupted', via: 'code' });
  } finally {
    if (await settleFilledSecrets(context.runtime, context.job.id, page, [code], offered)) releaseOnSite?.();
  }
}

async function confirmVerified(
  attempt: CredentialAttempt,
  attempts: CredentialAttempts,
  via: 'code' | 'link',
): Promise<Outcome> {
  return await confirmedOutcome(attempt, attempts, { signal: 'verified', via });
}

// ---------------------------------------------------------------- recovery

/**
 * A credential_form its worker could not answer itself: a crash, cut-off or
 * failure. An attempt this request disclosed and left in flight becomes
 * unknown; the answer reports the attempt's recorded outcome. It is never a
 * purchase and never a reason to fill again.
 */
export async function recoverCredentialRequest(
  request: BrowserRequest,
  attempts: CredentialAttempts = credentialAttempts,
): Promise<Outcome | undefined> {
  const payload: unknown = JSON.parse(request.payload_json);
  const authority = isRecord(payload) && typeof payload.authority === 'string' ? payload.authority : undefined;
  const attempt = authority === undefined ? undefined : await attempts.get(authority);
  if (!attempt || attempt.job_id !== request.job_id) return undefined;
  if (attempt.phase === 'finalized') return websiteOutcome(attempt.kind);
  if (attempt.exposed_at === null || request.started_at === null) return undefined;
  // Only this request's own disclosure: an attempt another step disclosed keeps its state.
  if (attempt.exposed_at < request.started_at) return undefined;
  switch (attempt.phase) {
    case 'exposed':
    case 'awaiting_verification':
      await settle(() => attempts.markUnknown(attempt.id, { signal: 'interrupted' }));
      return { status: 'outcome_unknown' };
    case 'unknown':
      return { status: 'outcome_unknown' };
    default:
      return undefined;
  }
}

export async function recoverCredentialAttempts(attempts: CredentialAttempts = credentialAttempts): Promise<void> {
  await attempts.recover();
  for (const attempt of await attempts.unresolved()) {
    if (attempt.phase === 'saved' && !(await credentialJobAvailable(attempt)))
      await settle(() => attempts.abandon(attempt.id));
  }
  await notifyOrphanCredentialAttempts(attempts);
}

/** The current mailbox deduplicates notices; a rollback that lost one must receive it again. */
export async function notifyOrphanCredentialAttempts(attempts: CredentialAttempts = credentialAttempts): Promise<void> {
  for (const attempt of await attempts.unresolved()) {
    if (!RELEASABLE_PHASES.includes(attempt.phase) || (await credentialJobAvailable(attempt))) continue;
    const { writeNoteForMain } = await import('../gws-ea-profile/main-note.js');
    await writeNoteForMain({
      id: `browser-orphan-credential-${attempt.id}`,
      timestamp: attempt.updated_at,
      wake: true,
      text: orphanCredentialNotice(attempt),
    });
  }
}

export type FillCredentialsMode = 'saved_login' | 'email_code_or_link' | 'create_or_rotate';

/**
 * Unified validator for the lean `fill_credentials` browser tool.
 * to: browser
 */
export function validateFillCredentials(content: Record<string, unknown>): Record<string, unknown> {
  const mode = content.mode;
  if (mode === 'saved_login') {
    return { mode, ...validateFillSecret(content) };
  }
  if (mode === 'email_code_or_link') {
    return { mode, ...validateSignInCode(content) };
  }
  if (mode === 'create_or_rotate') {
    return { mode, ...validateCredentialForm(content) };
  }
  throw invalidArgs('fill_credentials requires mode: saved_login, email_code_or_link, or create_or_rotate.');
}

/**
 * Unified executor for `fill_credentials`, enforcing strict identity-context login isolation across all modes.
 * to: browser
 */
export async function executeFillCredentials(
  context: BrowserExecutionContext,
  content: Record<string, unknown>,
  dependencies: CredentialOperationDependencies = DEFAULT_DEPENDENCIES,
): Promise<Record<string, unknown>> {
  const mode = content.mode;
  errandCockpit.setSecretFillMask(context.job.id, true);
  try {
    let result: Record<string, unknown>;
    if (mode === 'saved_login') {
      result = await executeFillSecret(context, content);
    } else if (mode === 'email_code_or_link') {
      result = await executeSignInCode(context, content);
    } else if (mode === 'create_or_rotate') {
      result = await executeCredentialForm(context, content, dependencies);
    } else {
      throw invalidArgs('fill_credentials requires mode: saved_login, email_code_or_link, or create_or_rotate.');
    }
    const status = typeof result.status === 'string' ? result.status : '';
    const DID_TOUCH_SITE = new Set([
      'filled',
      'submitted',
      'cleared_after_submit',
      'code_filled',
      'link_opened',
      'continued',
      'account_created',
      'password_changed',
      'password_rejected',
      'account_exists',
      'current_password_rejected',
      'verification_requested',
      'outcome_unknown',
      'inconclusive',
    ]);
    if (DID_TOUCH_SITE.has(status)) {
      try {
        if (await context.store.db.hasTable('gws_ea_browser_errands')) {
          await new ErrandControlCoordinator(context.store.db).markCredentialFilled(context.job.id);
        }
        // eslint-disable-next-line no-catch-all/no-catch-all -- best-effort bookkeeping must never mask an already-completed credential fill result
      } catch {
        // Best-effort bookkeeping: ignore DB errors after the fill already completed.
      }
    }
    return result;
  } finally {
    errandCockpit.setSecretFillMask(context.job.id, false);
  }
}

export const fillCredentialsAction: BrowserQueuedAction = {
  validate: validateFillCredentials,
  execute: (context, payload) => executeFillCredentials(context, payload),
  recover: (request) => {
    const payload: unknown = JSON.parse(request.payload_json);
    if (isRecord(payload) && payload.mode === 'create_or_rotate') return recoverCredentialRequest(request);
    return Promise.resolve(undefined);
  },
};
