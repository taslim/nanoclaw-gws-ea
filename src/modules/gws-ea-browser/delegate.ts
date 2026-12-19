import { randomUUID } from 'node:crypto';
import { answeredGuard, answeringAction, forbidden, invalidArgs } from '../../cli/delivery-action.js';
import { getDb } from '../../db/connection.js';
import type { DbDriver } from '../../db/driver.js';
import { isUniqueViolation } from '../../db/errors.js';
import { getSession, getSessionsByAgentGroup } from '../../db/sessions.js';
import { registerDeliveryAction } from '../../delivery.js';
import { ALLOW, DENY, HOLD, defineGuardedAction, guard } from '../../guard/index.js';
import { isRecord } from '../../gws-ea/validation.js';
import { log } from '../../log.js';
import { requestWake } from '../../request-wake.js';
import { resolveSystemSession, withExistingMailboxSession, writeSessionMessage } from '../../session-manager.js';
import type { PendingApproval, Session } from '../../types.js';
import { finishApprovalWithdrawal, registerApprovalHandler, requestApproval } from '../approvals/index.js';
import { forwardAttachedFiles, type ForwardedAttachment } from '../agent-to-agent/agent-route.js';
import { untrusted } from '../gws-ea-inbox/untrusted.js';
import { getMatter, placeInMatter, updateMatter } from '../gws-ea-matters/db.js';
import { disclosedPrivateValue, loadPersonalData } from '../gws-ea-privacy/index.js';
import { noVerifiedPrincipalMessage } from '../gws-ea-profile/approval-wording.js';
import { getBrowserAgentGroupId, isVerifiedPrincipalUser, principalApproverUserId } from '../gws-ea-profile/db.js';
import { readWebPolicy } from '../gws-ea-web/policy.js';
import { hasBrowserAccess, isMainAgentGroup } from './access.js';
import { browserAvailability, browserUnavailableMessage } from './availability.js';
import { cancelBrowserJob } from './cancel.js';
import { credentialAuthorityRequest } from './credential-operations.js';
import { BrowserStore } from './db.js';
import { errandCockpit } from './errand-cockpit-session.js';
import {
  BROWSER_ACTION_EFFECTS,
  ErrandControlCoordinator,
  decisionDeadline,
  decisionExpired,
  parseErrandMandate,
  resolveErrandJobIds,
  validateBrowserErrandMandate,
  validateDelegatorPrivilege,
  type BrowserActionEffect,
  type BrowserDecisionKind,
  type BrowserDecisionRow,
  type BrowserErrandMandate,
  type BrowserErrandRow,
  type BrowserIdentityContext,
  type BrowserSpendMandate,
} from './errands.js';
import { decisionChatApproval, retireClosedDecisionCards } from './decision-approval.js';
import { disclosedValues } from './disclosures.js';
import { ensureBrowserGroup } from './group.js';
import { prewarmBrowserJudge } from './judge.js';
import { registrableSite } from './navigation-guard.js';
import { PaymentIntentStore } from './payment-intent-store.js';
import { reconcilePaymentIntentOutcome, reconcileRemotePaymentCancellation } from './payment-orchestrator.js';
import { answerErrandDecision, openErrandDecision, refreshErrandDecision } from './takeover-approval.js';

export const START_BROWSER_ERRAND_ACTION = 'start_browser_errand';
export const MANAGE_BROWSER_ERRAND_ACTION = 'manage_browser_errand';
export const SETTLE_BROWSER_HOLD_ACTION = 'settle_browser_hold';
export const SETTLE_HOLD_APPROVAL_ACTION = 'browser_settle_hold';
export const REQUEST_PRINCIPAL_ACTION = 'request_principal';
export const ERRAND_REPORT_ACTION = 'errand_report';
export const BROWSER_ERRAND_THREAD_PREFIX = 'system:browser:';

const VALID_IDENTITY_CONTEXTS = new Set<BrowserIdentityContext>(['guest', 'assistant', 'principal']);
const VALID_EFFECTS = new Set<string>(BROWSER_ACTION_EFFECTS);
const ISO_CURRENCY = /^[A-Z]{3}$/u;

export const errandThreadId = (errandId: string): string => `${BROWSER_ERRAND_THREAD_PREFIX}${errandId}`;

function assertAllowedKeys(content: Record<string, unknown>, keys: readonly string[], actionName: string): void {
  const allowed = new Set(['action', 'requestId', ...keys]);
  if (Object.keys(content).some((key) => !allowed.has(key))) throw invalidArgs(`Unknown ${actionName} field.`);
}

function parseHttpUrl(raw: unknown, label: string): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !URL.canParse(raw)) throw invalidArgs(`${label} must be a valid HTTP or HTTPS URL.`);
  const parsed = new URL(raw);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw invalidArgs(`${label} must use http: or https:.`);
  }
  return parsed.href;
}

function parseIdentityContext(raw: unknown): BrowserIdentityContext {
  if (typeof raw !== 'string' || !VALID_IDENTITY_CONTEXTS.has(raw as BrowserIdentityContext)) {
    throw invalidArgs('identity_context must be guest, assistant, or principal.');
  }
  return raw as BrowserIdentityContext;
}

function parseSpendMandate(raw: unknown): BrowserSpendMandate {
  if (!isRecord(raw) || typeof raw.mode !== 'string') {
    throw invalidArgs('mandate.spend must be an object with mode none, confirm_all, or up_to.');
  }
  if (raw.mode === 'none' || raw.mode === 'confirm_all') return { mode: raw.mode };
  if (raw.mode === 'up_to') {
    if (typeof raw.currency !== 'string' || !ISO_CURRENCY.test(raw.currency)) {
      throw invalidArgs('mandate.spend.currency must be a 3-letter uppercase ISO currency code.');
    }
    if (typeof raw.max_minor !== 'number' || !Number.isInteger(raw.max_minor) || raw.max_minor < 0) {
      throw invalidArgs('mandate.spend.max_minor must be a non-negative integer.');
    }
    return { mode: 'up_to', currency: raw.currency, maxMinor: raw.max_minor };
  }
  throw invalidArgs('mandate.spend.mode must be none, confirm_all, or up_to.');
}

function parseMandate(raw: unknown): BrowserErrandMandate {
  if (!isRecord(raw)) throw invalidArgs('mandate must be an object specifying spend and effects.');
  const spend = parseSpendMandate(raw.spend);
  if (!Array.isArray(raw.effects) || raw.effects.length === 0) {
    throw invalidArgs('mandate.effects must be a non-empty array of allowed action effects.');
  }
  const effects: BrowserActionEffect[] = raw.effects.map((item) => {
    if (typeof item !== 'string' || !VALID_EFFECTS.has(item))
      throw invalidArgs(`Unknown mandate effect: ${String(item)}.`);
    return item as BrowserActionEffect;
  });
  let timeBounds: BrowserErrandMandate['timeBounds'];
  if (raw.time_bounds !== undefined) {
    if (!isRecord(raw.time_bounds)) throw invalidArgs('mandate.time_bounds must be an object.');
    timeBounds = {
      ...(typeof raw.time_bounds.start_iso === 'string' ? { startIso: raw.time_bounds.start_iso } : {}),
      ...(typeof raw.time_bounds.end_iso === 'string' ? { endIso: raw.time_bounds.end_iso } : {}),
      ...(typeof raw.time_bounds.timezone === 'string' ? { timezone: raw.time_bounds.timezone } : {}),
    };
  }
  const validated = validateBrowserErrandMandate({ spend, effects, ...(timeBounds ? { timeBounds } : {}) });
  if (!validated.ok) throw invalidArgs(validated.message);
  return validated.normalized;
}

function parseDisclosures(raw: unknown): readonly { readonly site: string; readonly valueId: string }[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw invalidArgs('disclosures must be an array of { site, value_id } objects.');
  return raw.map((entry) => {
    if (!isRecord(entry) || typeof entry.site !== 'string' || typeof entry.value_id !== 'string') {
      throw invalidArgs('Each disclosure requires a site and value_id.');
    }
    const trimmed = entry.site.trim();
    const site = registrableSite(/[/:]/u.test(trimmed) ? trimmed : `https://${trimmed}`);
    if (!site) throw invalidArgs(`Invalid public website in disclosure: ${entry.site}`);
    if (!entry.value_id.startsWith('pv-')) {
      throw invalidArgs('Each disclosure value_id must reference a stored private value id.');
    }
    return { site, valueId: entry.value_id };
  });
}

interface Disclosures {
  /** What the browser agent may type, and where. */
  readonly brief: readonly string[];
  save(jobId: string): Promise<void>;
}

/**
 * Reads the stored values a delegator discloses. A value written into the instructions without a disclosure is refused
 * here, where the delegator can still add one, rather than at the website's form.
 */
async function readDisclosures(
  raw: unknown,
  instructions: readonly string[],
  earlier: ReadonlySet<string> = new Set(),
): Promise<Disclosures> {
  const db = getDb();
  const disclosures = parseDisclosures(raw);
  const brief: string[] = [];
  for (const { site, valueId } of disclosures) {
    const stored = await disclosedPrivateValue(valueId);
    if (!stored) throw invalidArgs(`No stored private value exists for id ${valueId}.`);
    if (stored.principalAddress)
      throw forbidden('Principal email addresses cannot be disclosed to websites via browser errands.');
    brief.push(`You may give ${site} this private ${stored.kind} (${stored.label}): ${stored.value}`);
  }
  const known = new Set([
    ...disclosures.map(({ valueId }) => valueId),
    ...[...earlier].map((entry) => entry.slice(entry.indexOf(' ') + 1)),
  ]);
  const undisclosed = (await loadPersonalData(db)).read(instructions).values.filter(({ id }) => !known.has(id));
  if (undisclosed.length > 0) {
    throw invalidArgs(
      `These instructions contain ${undisclosed.map(({ id, kind }) => `${id} (${kind})`).join(', ')}, which no website may receive without a disclosure. Add it to disclosures with each site that needs it, or leave it out.`,
    );
  }
  return {
    brief,
    async save(jobId) {
      const at = new Date().toISOString();
      for (const { site, valueId } of disclosures) {
        await db.run(
          'INSERT INTO gws_ea_browser_disclosures (job_id, site, value_id, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(job_id, site, value_id) DO NOTHING',
          jobId,
          site,
          valueId,
          at,
        );
      }
    },
  };
}

async function resolveTakeoverReadiness(
  errandId: string,
): Promise<{ readonly takeoverAvailable: boolean; readonly browserUrl?: string }> {
  /* eslint-disable no-catch-all/no-catch-all -- optional web readiness must never block errand creation */
  try {
    const policy = await readWebPolicy();
    if (policy.status !== 'enabled') return { takeoverAvailable: false };
    const { webReadiness } = await import('../gws-ea-web/index.js');
    if (!(await webReadiness.publicationReady(policy.config))) return { takeoverAvailable: false };
    return {
      takeoverAvailable: true,
      browserUrl: `https://${policy.config.hostname}/browser/${encodeURIComponent(errandId)}`,
    };
  } catch {
    return { takeoverAvailable: false };
  }
  /* eslint-enable no-catch-all/no-catch-all */
}

async function resolveDelegatorReturnSession(sourceAgentGroupId: string): Promise<Session | undefined> {
  const sessions = await getSessionsByAgentGroup(sourceAgentGroupId);
  return sessions
    .filter((s) => s.status === 'active')
    .sort((a, b) => (b.last_active ?? b.created_at).localeCompare(a.last_active ?? a.created_at))[0];
}

export interface BrowserDelegateHooks {
  readonly wakeSession?: (session: Session) => Promise<boolean>;
  readonly closeErrandTabs?: (errandId: string) => Promise<void>;
  readonly cleanPaymentDom?: (errandId: string) => Promise<void>;
  readonly wakeWaitingErrands?: (errandIds: readonly string[]) => Promise<void>;
  readonly resolveTakeoverUrl?: (
    errandId: string,
  ) => Promise<{ readonly takeoverAvailable: boolean; readonly browserUrl?: string }>;
}

let delegateHooks: BrowserDelegateHooks = {};

export function configureBrowserDelegateHooks(hooks: BrowserDelegateHooks): void {
  delegateHooks = hooks;
}

async function sendAndWake(
  target: Session,
  input: {
    id: string;
    timestamp: string;
    platformId: string;
    threadId: string;
    sourceSessionId?: string;
    text: string;
    sender: string;
    attachments?: readonly ForwardedAttachment[];
    idempotent?: boolean;
    retryWake?: boolean;
  },
): Promise<void> {
  let alreadyWritten = false;
  if (input.idempotent) {
    alreadyWritten = Boolean(
      await withExistingMailboxSession(target.agent_group_id, target.id, (mailbox) => mailbox.hasMessage(input.id)),
    );
  }
  if (!alreadyWritten) {
    try {
      await writeSessionMessage(target.agent_group_id, target.id, {
        id: input.id,
        kind: 'chat',
        timestamp: input.timestamp,
        platformId: input.platformId,
        channelType: 'agent',
        threadId: input.threadId,
        ...(input.sourceSessionId ? { sourceSessionId: input.sourceSessionId } : {}),
        content: JSON.stringify({
          text: input.text,
          sender: input.sender,
          ...(input.attachments && input.attachments.length > 0 ? { attachments: input.attachments } : {}),
        }),
        trigger: true,
      });
    } catch (error) {
      if (!(input.idempotent && isUniqueViolation(error))) throw error;
    }
  }
  const wake = delegateHooks.wakeSession ?? ((s: Session) => requestWake(s, 'inbound-message'));
  if (input.retryWake) {
    if (!(await wake(target))) throw new Error('Browser worker unavailable');
    return;
  }
  await wake(target).catch((error: unknown) => {
    log.warn('Could not wake browser errand session', { sessionId: target.id, error: String(error) });
  });
}

const BROWSER_REPORT_UNTRUSTED_LIMIT = 24_000;
const BROWSER_REPORT_STATUSES = new Set(['completed', 'blocked', 'update']);

function frameStoredBrowserReport(rawJson: string): unknown {
  const parsed: unknown = JSON.parse(rawJson);
  if (!isRecord(parsed)) {
    return untrusted(
      typeof parsed === 'string' ? parsed : JSON.stringify(parsed),
      BROWSER_REPORT_UNTRUSTED_LIMIT,
      'browser',
    );
  }
  const framed: Record<string, unknown> = {};
  const extra: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(parsed)) {
    if (key === 'status' && typeof entry === 'string' && BROWSER_REPORT_STATUSES.has(entry)) {
      framed.status = entry;
      continue;
    }
    if (
      key === 'reported_at' &&
      typeof entry === 'string' &&
      /^\d{4}-\d{2}-\d{2}T/u.test(entry) &&
      !Number.isNaN(Date.parse(entry))
    ) {
      framed.reported_at = entry;
      continue;
    }
    if (key === 'summary' && typeof entry === 'string') {
      framed.summary = untrusted(entry, BROWSER_REPORT_UNTRUSTED_LIMIT, 'browser');
      continue;
    }
    if (key === 'files' && Array.isArray(entry)) {
      framed.files = entry.map((item) =>
        untrusted(typeof item === 'string' ? item : JSON.stringify(item), BROWSER_REPORT_UNTRUSTED_LIMIT, 'browser'),
      );
      continue;
    }
    if (key === 'facts') {
      // Wrap the entire facts JSON payload so browser-supplied object keys and values stay inside the untrusted boundary.
      framed.facts = untrusted(
        typeof entry === 'string' ? entry : JSON.stringify(entry),
        BROWSER_REPORT_UNTRUSTED_LIMIT,
        'browser',
      );
      continue;
    }
    extra[key] = entry;
  }
  if (Object.keys(extra).length > 0) {
    framed.extra = untrusted(JSON.stringify(extra), BROWSER_REPORT_UNTRUSTED_LIMIT, 'browser');
  }
  return framed;
}

function frameStoredBrowserFacts(rawJson: string): string {
  // Wrap the serialized facts payload whole so neither browser-supplied keys nor values reach the delegator unmarked.
  return untrusted(rawJson, BROWSER_REPORT_UNTRUSTED_LIMIT, 'browser');
}

async function sendInitialBriefOrCancel(input: {
  readonly coordinator: ErrandControlCoordinator;
  readonly browserSession: Session;
  readonly errandId: string;
  readonly callerAgentGroupId: string;
  readonly threadId: string;
  readonly matterId?: string | null;
  readonly message: {
    readonly id: string;
    readonly timestamp: string;
    readonly platformId: string;
    readonly threadId: string;
    readonly sourceSessionId?: string;
    readonly text: string;
    readonly sender: string;
    readonly attachments?: readonly ForwardedAttachment[];
  };
}): Promise<void> {
  try {
    await sendAndWake(input.browserSession, input.message);
  } catch (error) {
    let briefPersisted = false;
    /* eslint-disable no-catch-all/no-catch-all -- confirm whether brief write persisted before cancelling errand */
    try {
      briefPersisted = Boolean(
        await withExistingMailboxSession(input.browserSession.agent_group_id, input.browserSession.id, (mailbox) =>
          mailbox.hasMessage(input.message.id),
        ),
      );
    } catch {
      briefPersisted = false;
    }
    /* eslint-enable no-catch-all/no-catch-all */
    if (briefPersisted) {
      const wake = delegateHooks.wakeSession ?? ((s: Session) => requestWake(s, 'inbound-message'));
      await wake(input.browserSession).catch((wakeError: unknown) => {
        log.warn('Could not wake browser errand session', {
          sessionId: input.browserSession.id,
          error: String(wakeError),
        });
      });
      return;
    }

    const cleanupFailures: string[] = [];
    /* eslint-disable no-catch-all/no-catch-all -- preserve brief write error while surfacing cleanup failures */
    try {
      const cancelled = await input.coordinator.cancelErrand({
        errandId: input.errandId,
        callerAgentGroupId: input.callerAgentGroupId,
        isPrincipal: true,
      });
      if (!cancelled.ok) {
        cleanupFailures.push(`cancelErrand returned ${cancelled.code}: ${cancelled.message}`);
      }
    } catch (cleanupError) {
      cleanupFailures.push(`cancelErrand threw: ${String(cleanupError)}`);
    }
    if (input.matterId) {
      try {
        await updateMatter({ id: input.matterId, unlink: [{ kind: 'job', reference: input.threadId }] });
      } catch (unlinkError) {
        cleanupFailures.push(`matter unlink threw: ${String(unlinkError)}`);
      }
    }
    /* eslint-enable no-catch-all/no-catch-all */
    if (cleanupFailures.length > 0) {
      log.error('Failed to clean up browser errand after initial brief write failed', {
        errandId: input.errandId,
        cleanupFailures,
      });
      const writeMessage = error instanceof Error ? error.message : String(error);
      throw new Error(
        `${writeMessage} (cleanup of errand ${input.errandId} also failed: ${cleanupFailures.join('; ')})`,
        { cause: error },
      );
    }
    throw error;
  }
}

/** Wakes a live browser errand's agent session after a principal decision, handback, or hold settlement. */
export async function wakeErrandAgentSession(
  errand: BrowserErrandRow,
  reason: string,
  payload: Record<string, unknown> = {},
  options?: { readonly messageId?: string; readonly retryWake?: boolean },
): Promise<void> {
  const browserSession = errand.browser_session_id ? await getSession(errand.browser_session_id) : undefined;
  if (!browserSession || browserSession.status !== 'active') {
    if (options?.retryWake) throw new Error('Browser worker unavailable');
    return;
  }
  const at = new Date().toISOString();
  const detail = Object.keys(payload).length > 0 ? `\nDetails: ${JSON.stringify(payload)}` : '';
  await sendAndWake(browserSession, {
    id: options?.messageId ?? `errand-wake-${errand.id}-${randomUUID().slice(0, 8)}`,
    timestamp: at,
    platformId: 'host',
    threadId: errand.thread_id,
    text: `Host update for browser errand ${errand.id} (${reason}; controller=${errand.controller}, effect_state=${errand.effect_state}).${detail}`,
    sender: 'host',
    idempotent: options?.messageId !== undefined,
    retryWake: options?.retryWake,
  });
}

/** Spawns a separate Principal-context errand backed by a real browser session and initial wake brief. */
export async function spawnPrincipalErrandWithSession(
  source: BrowserErrandRow,
  startUrl: string,
): Promise<BrowserErrandRow> {
  const browserGroupId = (await getBrowserAgentGroupId()) ?? (await ensureBrowserGroup());
  const errandId = `errand-${randomUUID().slice(0, 12)}`;
  const threadId = errandThreadId(errandId);
  const { session: browserSession } = await resolveSystemSession(browserGroupId, threadId);
  const db = getDb();
  const now = new Date();
  const at = now.toISOString();
  const mandate: BrowserErrandMandate = {
    spend: { mode: 'confirm_all' },
    effects: ['navigate', 'fill', 'choose', 'accept_terms'],
  };
  const coordinator = new ErrandControlCoordinator(db);
  const created = await coordinator.createErrand({
    id: errandId,
    threadId,
    browserSessionId: browserSession.id,
    sourceAgentGroupId: source.source_agent_group_id,
    isMainDelegator: true,
    matterId: source.matter_id,
    title: `${source.title} (Principal)`,
    goal: 'Continue in Principal browser',
    identityContext: 'principal',
    mandate,
    now,
  });
  if (!created.ok) throw new Error(`Could not spawn Principal errand: ${created.message}`);
  await coordinator.updateErrandLocation(created.errand.id, { currentUrl: startUrl, now });
  const fresh = (await coordinator.getErrand(created.errand.id)) ?? created.errand;
  const brief = [
    `Browser errand ${fresh.id} started in Principal browser from ${source.id}.`,
    `Title: ${fresh.title}`,
    `Goal: ${fresh.goal}`,
    'Identity context: principal',
    `Mandate: ${JSON.stringify(mandate)}`,
    `Starting URL: ${startUrl}`,
  ].join('\n');
  await sendInitialBriefOrCancel({
    coordinator,
    browserSession,
    errandId: fresh.id,
    callerAgentGroupId: source.source_agent_group_id,
    threadId,
    message: {
      id: `errand-brief-${fresh.id}`,
      timestamp: at,
      platformId: source.source_agent_group_id,
      threadId,
      text: brief,
      sender: source.source_agent_group_id,
    },
  });
  void prewarmBrowserJudge().catch(() => undefined);
  return fresh;
}

async function reconcileRevokedErrandIntents(
  db: DbDriver,
  coordinator: ErrandControlCoordinator,
  errandId: string,
  intentIds: readonly string[],
  unknownReason: string,
): Promise<readonly string[]> {
  if (intentIds.length === 0 || !(await db.hasTable('gws_ea_browser_payment_intents'))) return [];
  const alreadySubmitted: string[] = [];
  const intentStore = new PaymentIntentStore(db);
  for (const intentId of intentIds) {
    const intent = await intentStore.get(intentId);
    if (!intent) continue;
    const reconciled = await reconcileRemotePaymentCancellation(db, intent, errandId).catch((error: unknown) => {
      log.warn('Remote payment cancellation failed while reconciling revoked errand intent', {
        errandId,
        intentId,
        error: error instanceof Error ? error.message : String(error),
      });
      return { cancelled: false, alreadySubmitted: false, reason: 'remote_cancel_error' };
    });
    if (reconciled.alreadySubmitted) {
      alreadySubmitted.push(intent.id);
      await coordinator.markEffectUnknown(errandId, unknownReason, { intentId: intent.id }).catch((error: unknown) => {
        log.warn('Failed to mark errand effect_state unknown after remote settlement conflict', {
          errandId,
          intentId: intent.id,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }
  }
  await delegateHooks.cleanPaymentDom?.(errandId).catch((error: unknown) => {
    log.warn('Payment DOM cleanup failed for revoked errand intents', {
      errandId,
      error: error instanceof Error ? error.message : String(error),
    });
  });
  return alreadySubmitted;
}

/** to: main, delegator */
export async function handleStartBrowserErrand(
  content: Record<string, unknown>,
  session: Session,
  requestId?: string,
): Promise<Record<string, unknown>> {
  assertAllowedKeys(
    content,
    ['title', 'goal', 'identity_context', 'mandate', 'url', 'disclosures', 'files', 'matter_id'],
    'start_browser_errand',
  );
  if (!(await hasBrowserAccess(session.agent_group_id))) throw forbidden('This agent does not have browser access.');
  const availability = await browserAvailability();
  if (!availability.available) throw forbidden(browserUnavailableMessage(availability.reason));

  const title = typeof content.title === 'string' ? content.title.trim() : '';
  const goal = typeof content.goal === 'string' ? content.goal.trim() : '';
  if (!title || !goal) throw invalidArgs('start_browser_errand requires a non-empty title and goal.');
  const identityContext = parseIdentityContext(content.identity_context);
  const mandate = parseMandate(content.mandate);
  const isMain = await isMainAgentGroup(session.agent_group_id);
  const privilege = validateDelegatorPrivilege({ isMainDelegator: isMain, identityContext, spend: mandate.spend });
  if (!privilege.ok) throw forbidden(privilege.message);

  const initialUrl = parseHttpUrl(content.url, 'url');
  const disclosures = await readDisclosures(content.disclosures, [title, goal]);
  const matterId = typeof content.matter_id === 'string' && content.matter_id.trim() ? content.matter_id.trim() : null;
  if (matterId !== null && !isMain) {
    throw forbidden('Only main may link browser errands to matters.');
  }
  const db = getDb();
  const canLinkMatter =
    matterId !== null && (await db.hasTable('gws_ea_matters')) && (await db.hasTable('gws_ea_matter_links'));
  if (canLinkMatter) {
    const matter = await getMatter(matterId);
    if (!matter) {
      throw invalidArgs(`No matter ${JSON.stringify(matterId)} exists.`);
    }
    if (matter.closed_at !== null) {
      throw invalidArgs(`Matter ${matterId} is closed and cannot be linked to a new browser errand.`);
    }
  }
  const files = Array.isArray(content.files)
    ? content.files.filter((e): e is string => typeof e === 'string' && e.trim().length > 0)
    : [];

  const browserGroupId = (await getBrowserAgentGroupId()) ?? (await ensureBrowserGroup());
  const errandId = `errand-${randomUUID().slice(0, 12)}`;
  const threadId = errandThreadId(errandId);
  const { session: browserSession } = await resolveSystemSession(browserGroupId, threadId);
  const coordinator = new ErrandControlCoordinator(db);
  const now = new Date();
  const at = now.toISOString();
  const created = await coordinator.createErrand({
    id: errandId,
    threadId,
    browserSessionId: browserSession.id,
    sourceAgentGroupId: session.agent_group_id,
    isMainDelegator: isMain,
    matterId,
    title,
    goal,
    identityContext,
    mandate,
    now,
  });
  if (!created.ok) throw created.code === 'invalid_mandate' ? invalidArgs(created.message) : forbidden(created.message);

  await db.transaction(async () => {
    if (initialUrl) {
      await db.run(
        'UPDATE gws_ea_browser_errands SET current_url = ?, updated_at = ? WHERE id = ?',
        initialUrl,
        at,
        errandId,
      );
    }
    await disclosures.save(errandId);
  });
  if (canLinkMatter) {
    try {
      await placeInMatter(matterId, [{ kind: 'job', reference: threadId }]);
    } catch (error) {
      const cleanupFailures: string[] = [];
      try {
        const cancelled = await coordinator.cancelErrand({
          errandId,
          callerAgentGroupId: session.agent_group_id,
          isPrincipal: true,
        });
        if (!cancelled.ok) {
          cleanupFailures.push(`cancelErrand returned ${cancelled.code}: ${cancelled.message}`);
        }
        // eslint-disable-next-line no-catch-all/no-catch-all -- preserve placement error while surfacing cleanup failure
      } catch (cleanupError) {
        cleanupFailures.push(`cancelErrand threw: ${String(cleanupError)}`);
      }
      if (cleanupFailures.length > 0) {
        log.error('Failed to clean up browser errand after matter placement failed', {
          errandId,
          matterId,
          cleanupFailures,
        });
        const placementMessage = error instanceof Error ? error.message : String(error);
        throw new Error(
          `${placementMessage} (cleanup of errand ${errandId} also failed: ${cleanupFailures.join('; ')})`,
          { cause: error },
        );
      }
      throw error;
    }
  }

  const briefMessageId = `errand-brief-${errandId}`;
  const forwardedAttachments =
    files.length > 0 && requestId
      ? forwardAttachedFiles(
          { agentGroupId: session.agent_group_id, sessionId: session.id, messageId: requestId, filenames: files },
          { agentGroupId: browserSession.agent_group_id, sessionId: browserSession.id, messageId: briefMessageId },
        )
      : [];
  const brief = [
    `Browser errand ${errandId} started by ${session.agent_group_id}.`,
    `Title: ${title}`,
    `Goal: ${goal}`,
    `Identity context: ${identityContext}`,
    `Mandate: ${JSON.stringify(mandate)}`,
    ...(initialUrl ? [`Starting URL: ${initialUrl}`] : []),
    ...disclosures.brief,
    ...(forwardedAttachments.length > 0
      ? [`Attached files: ${forwardedAttachments.map((a) => a.localPath).join(', ')}`]
      : files.length > 0
        ? [`Staged files: ${files.join(', ')}`]
        : []),
  ].join('\n');
  await sendInitialBriefOrCancel({
    coordinator,
    browserSession,
    errandId,
    callerAgentGroupId: session.agent_group_id,
    threadId,
    matterId: canLinkMatter ? matterId : null,
    message: {
      id: briefMessageId,
      timestamp: at,
      platformId: session.agent_group_id,
      threadId,
      sourceSessionId: session.id,
      text: brief,
      sender: session.agent_group_id,
      ...(forwardedAttachments.length > 0 ? { attachments: forwardedAttachments } : {}),
    },
  });
  if (identityContext === 'principal' || identityContext === 'assistant')
    void prewarmBrowserJudge().catch(() => undefined);

  const readiness = await (delegateHooks.resolveTakeoverUrl ?? resolveTakeoverReadiness)(errandId);
  return {
    status: 'started',
    errand_id: errandId,
    thread_id: threadId,
    identity_context: identityContext,
    mandate_revision: created.errand.mandate_revision,
    controller: created.errand.controller,
    takeover_available: readiness.takeoverAvailable,
    ...(readiness.browserUrl ? { browser_url: readiness.browserUrl } : {}),
  };
}

/** to: main, delegator */
export async function handleManageBrowserErrand(
  content: Record<string, unknown>,
  session: Session,
): Promise<Record<string, unknown>> {
  assertAllowedKeys(
    content,
    [
      'errand_id',
      'operation',
      'message',
      'mandate',
      'goal',
      'title',
      'identity_context',
      'disclosures',
      'credential_operation',
      'site',
      'username',
    ],
    'manage_browser_errand',
  );
  const errandId = typeof content.errand_id === 'string' ? content.errand_id.trim() : '';
  const operation = typeof content.operation === 'string' ? content.operation : '';
  if (!errandId) throw invalidArgs('errand_id is required.');
  if (
    operation !== 'read' &&
    operation !== 'message' &&
    operation !== 'amend' &&
    operation !== 'cancel' &&
    operation !== 'authorize_credential'
  ) {
    throw invalidArgs('operation must be read, message, amend, cancel, or authorize_credential.');
  }
  const db = getDb();
  const coordinator = new ErrandControlCoordinator(db);
  const errand = await coordinator.getErrand(errandId);
  if (!errand) throw invalidArgs(`Unknown browser errand ${errandId}.`);

  const isMain = await isMainAgentGroup(session.agent_group_id);
  if (errand.source_agent_group_id !== session.agent_group_id) {
    const ownerStillHasAccess = await hasBrowserAccess(errand.source_agent_group_id);
    if (!isMain || ownerStillHasAccess || (operation !== 'read' && operation !== 'cancel')) {
      throw forbidden('You can manage only browser errands started by your own agent group.');
    }
  }

  if (operation === 'read') {
    // Resolve the web service before taking the snapshot. A reply or a
    // takeover can finish while readiness is being checked.
    const readiness = await (delegateHooks.resolveTakeoverUrl ?? resolveTakeoverReadiness)(errand.id);
    return db.transaction(async () => {
      const current = await coordinator.getErrand(errandId);
      if (!current || current.source_agent_group_id !== errand.source_agent_group_id)
        throw invalidArgs('Browser errand is no longer available.');
      const decision = await coordinator.getOpenDecision(errandId);
      const chatApproval = decision ? await decisionChatApproval(decision) : undefined;
      const openDecision = decision && !decisionExpired(decision, Date.now()) ? decision : undefined;
      return {
        status: 'ok',
        errand_id: current.id,
        thread_id: current.thread_id,
        title: current.title,
        goal: current.goal,
        identity_context: current.identity_context,
        mandate: parseErrandMandate(current.mandate_json),
        mandate_revision: current.mandate_revision,
        controller: current.controller,
        control_epoch: current.control_epoch,
        effect_state: current.effect_state,
        current_url: current.private_mode === 1 ? null : current.current_url,
        waiting_for_profile: current.waiting_for_profile === 1,
        takeover_available: readiness.takeoverAvailable,
        ...(readiness.browserUrl ? { browser_url: readiness.browserUrl } : {}),
        ...(openDecision
          ? {
              open_decision: {
                id: openDecision.id,
                kind: openDecision.kind,
                chat_approval: chatApproval,
                expires_at: decisionDeadline(openDecision),
                prompt: JSON.parse(openDecision.prompt_json) as unknown,
              },
            }
          : {}),
        ...(current.latest_report_json ? { latest_report: frameStoredBrowserReport(current.latest_report_json) } : {}),
        ...(current.latest_facts_json ? { latest_facts: frameStoredBrowserFacts(current.latest_facts_json) } : {}),
      };
    });
  }

  if (operation === 'amend') {
    const disclosures = await readDisclosures(
      content.disclosures,
      [content.goal, content.title].filter((text): text is string => typeof text === 'string'),
      await disclosedValues(db, errand.id),
    );
    const requestedCtx =
      content.identity_context !== undefined ? parseIdentityContext(content.identity_context) : undefined;
    if (requestedCtx !== undefined && requestedCtx !== errand.identity_context) {
      throw forbidden('Errand identity_context is immutable; start a new errand to use a different browser profile.');
    }
    const requestedMandate = content.mandate !== undefined ? parseMandate(content.mandate) : undefined;
    if (requestedMandate !== undefined) {
      const privilege = validateDelegatorPrivilege({
        isMainDelegator: isMain,
        identityContext: errand.identity_context,
        spend: requestedMandate.spend,
      });
      if (!privilege.ok) throw forbidden(privilege.message);
    }

    const amended = await coordinator.amendMandate({
      errandId: errand.id,
      callerAgentGroupId: session.agent_group_id,
      isMainDelegator: isMain,
      requestedIdentityContext: requestedCtx,
      ...(requestedMandate !== undefined ? { mandate: requestedMandate } : {}),
      ...(typeof content.goal === 'string' ? { goal: content.goal } : {}),
      ...(typeof content.title === 'string' ? { title: content.title } : {}),
    });
    if (!amended.ok)
      throw amended.code === 'invalid_mandate' ? invalidArgs(amended.message) : forbidden(amended.message);
    await disclosures.save(errand.id);
    if (amended.supersededDecisionIds.length) {
      await refreshErrandDecision(errand.id).catch(() => {
        log.warn('Could not refresh the browser view after amendment', { errandId: errand.id });
      });
      await retireClosedDecisionCards(errand.id).catch(() => {
        log.warn('Browser decision card cleanup deferred after amendment', { errandId: errand.id });
      });
    }
    const effectiveMandate = parseErrandMandate(amended.errand.mandate_json);

    const alreadySubmitted = await reconcileRevokedErrandIntents(
      db,
      coordinator,
      errand.id,
      amended.revokedIntentIds,
      'mandate_narrowed_after_provider_settlement',
    );
    if (errand.browser_session_id) {
      const browserSession = await getSession(errand.browser_session_id);
      if (browserSession?.status === 'active') {
        await sendAndWake(browserSession, {
          id: `errand-amend-${errand.id}-r${amended.errand.mandate_revision}`,
          timestamp: new Date().toISOString(),
          platformId: session.agent_group_id,
          threadId: errand.thread_id,
          text: `Errand mandate updated (revision ${amended.errand.mandate_revision}): ${[JSON.stringify(effectiveMandate), ...(typeof content.goal === 'string' ? [`Goal: ${content.goal}`] : []), ...disclosures.brief].join('\n')}`,
          sender: session.agent_group_id,
        });
      }
    }
    return {
      status: 'amended',
      errand_id: amended.errand.id,
      mandate_revision: amended.errand.mandate_revision,
      mandate: effectiveMandate,
      revoked_intent_ids: amended.revokedIntentIds,
      ...(alreadySubmitted.length > 0 ? { already_submitted_intent_ids: alreadySubmitted } : {}),
      superseded_decision_ids: amended.supersededDecisionIds,
      cancelled_watch_ids: amended.cancelledWatchIds,
    };
  }

  if (operation === 'message') {
    const text = typeof content.message === 'string' ? content.message.trim() : '';
    if (!text) throw invalidArgs('message operation requires a non-empty message string.');
    if (errand.controller === 'completed' || errand.controller === 'cancelled') {
      throw forbidden(`Cannot message a ${errand.controller} browser errand.`);
    }
    if (!errand.browser_session_id) throw forbidden('Browser errand has no active session.');
    const browserSession = await getSession(errand.browser_session_id);
    if (!browserSession || browserSession.status !== 'active') {
      throw forbidden('Browser errand session is no longer active.');
    }
    const disclosures = await readDisclosures(content.disclosures, [text], await disclosedValues(db, errand.id));
    await disclosures.save(errand.id);
    await sendAndWake(browserSession, {
      id: `errand-msg-${randomUUID()}`,
      timestamp: new Date().toISOString(),
      platformId: session.agent_group_id,
      threadId: errand.thread_id,
      text: [text, ...disclosures.brief].join('\n'),
      sender: session.agent_group_id,
    });
    return { status: 'sent', errand_id: errand.id };
  }

  if (operation === 'authorize_credential') {
    if (errand.identity_context !== 'assistant') {
      throw forbidden('Credential authorities are permitted only for assistant-context browser errands.');
    }
    return credentialAuthorityRequest(
      {
        thread: errand.thread_id,
        operation: content.credential_operation,
        site: content.site,
        username: content.username,
      },
      session,
    );
  }

  if (errand.controller === 'completed') {
    throw forbidden('Cannot cancel a completed browser errand.');
  }
  const cancelled = await cancelBrowserJob(errand.thread_id, new BrowserStore(db), errand.source_agent_group_id);
  if (cancelled.status === 'already_completed') {
    throw forbidden('Cannot cancel a completed browser errand.');
  }
  if (cancelled.status === 'cancelled') {
    const updatedErrand = await coordinator.getErrand(errand.id);
    if (updatedErrand) errandCockpit.broadcastErrandState(updatedErrand);
    await delegateHooks.closeErrandTabs?.(errand.id).catch((error: unknown) => {
      log.warn('Failed to close errand tabs on cancel', {
        errandId: errand.id,
        error: error instanceof Error ? error.message : String(error),
      });
    });
    if (cancelled.waitingJobs.length > 0) {
      await delegateHooks.wakeWaitingErrands?.(cancelled.waitingJobs).catch(() => undefined);
    }
  }
  return {
    status: cancelled.status === 'in_progress' ? 'in_progress' : 'cancelled',
    errand_id: errand.id,
    released_waiting_errand_ids: cancelled.waitingJobs,
  };
}

interface SettleHoldApprovalPayload {
  readonly errandId: string;
  readonly disposition: 'confirm_placed' | 'confirm_not_placed';
  readonly expectedEpoch: number;
  readonly effectAttemptId: string;
  readonly note?: string;
}

export const settleHoldPrincipalGuard = defineGuardedAction({
  action: 'gws_ea_browser.settle_hold_principal',
  grantActionName: SETTLE_HOLD_APPROVAL_ACTION,
  grantCoversRequest: (grant, input) => grant.payload === JSON.stringify(input.payload),
  async decide({ actor, payload }) {
    if (actor.kind !== 'agent') return DENY('Only an agent may request principal confirmation to settle a hold.');
    const allowed = (await hasBrowserAccess(actor.agentGroupId)) || (await isMainAgentGroup(actor.agentGroupId));
    if (!allowed) return DENY('This agent does not have browser access.');
    const errandId = typeof payload.errandId === 'string' ? payload.errandId : '';
    const effectAttemptId = typeof payload.effectAttemptId === 'string' ? payload.effectAttemptId.trim() : '';
    if (!effectAttemptId) return DENY('Hold settlement requires a bound unknown effect attempt.');
    const errand = errandId ? await new ErrandControlCoordinator(getDb()).getErrand(errandId) : undefined;
    if (!errand) return DENY('Browser errand no longer exists.');
    if (errand.source_agent_group_id !== actor.agentGroupId && !(await isMainAgentGroup(actor.agentGroupId))) {
      return DENY('Only the errand owner or main may settle this browser hold.');
    }
    const approver = await principalApproverUserId();
    return approver
      ? HOLD('Clearing or settling an unknown browser outcome requires the principal’s direct confirmation.', approver)
      : DENY(noVerifiedPrincipalMessage());
  },
});

interface RecordedDisposal {
  readonly createdAt: string;
  readonly effectAttemptId?: string;
  readonly reconcileIntentIds?: readonly string[];
  readonly releasedWaitingErrandIds?: readonly string[];
}

async function findDisposalByApproval(
  db: DbDriver,
  errandId: string,
  approvalId: string,
  disposition: 'already_submitted' | 'did_not_submit',
  expectedAttemptId?: string,
): Promise<RecordedDisposal | undefined> {
  const events = await db.all<{ payload_json: string; created_at: string }>(
    "SELECT payload_json, created_at FROM gws_ea_browser_errand_events WHERE errand_id = ? AND kind = 'unknown_effect_disposed' ORDER BY created_at DESC, id DESC",
    errandId,
  );
  for (const event of events) {
    try {
      const parsed: unknown = JSON.parse(event.payload_json);
      if (!isRecord(parsed)) continue;
      if (parsed.approval_id !== approvalId || parsed.disposition !== disposition) continue;
      if (expectedAttemptId !== undefined && parsed.effect_attempt_id !== expectedAttemptId) continue;
      const rawReconcileIds = parsed.reconcile_intent_ids;
      const reconcileIntentIds =
        Array.isArray(rawReconcileIds) && rawReconcileIds.every((item): item is string => typeof item === 'string')
          ? rawReconcileIds
          : undefined;
      const rawReleasedIds = parsed.released_waiting_errand_ids;
      const releasedWaitingErrandIds =
        Array.isArray(rawReleasedIds) && rawReleasedIds.every((item): item is string => typeof item === 'string')
          ? rawReleasedIds
          : undefined;
      return {
        createdAt: event.created_at,
        ...(typeof parsed.effect_attempt_id === 'string' ? { effectAttemptId: parsed.effect_attempt_id } : {}),
        ...(reconcileIntentIds !== undefined ? { reconcileIntentIds } : {}),
        ...(releasedWaitingErrandIds !== undefined ? { releasedWaitingErrandIds } : {}),
      };
    } catch (error) {
      if (error instanceof SyntaxError) continue;
      throw error;
    }
  }
  return undefined;
}

async function captureAttemptPaymentIntentIds(
  db: DbDriver,
  errand: Pick<BrowserErrandRow, 'id' | 'thread_id'>,
  attemptId?: string,
  options?: { readonly createdAtCeiling?: string },
): Promise<readonly string[]> {
  if (!(await db.hasTable('gws_ea_browser_payment_intents'))) return [];
  const jobIds = await resolveErrandJobIds(db, errand);
  if (jobIds.length === 0) return [];
  const placeholders = jobIds.map(() => '?').join(', ');
  if (attemptId) {
    const boundIntent = await db.get<{ id: string; state: string }>(
      `SELECT id, state FROM gws_ea_browser_payment_intents WHERE job_id IN (${placeholders}) AND id = ? LIMIT 1`,
      ...jobIds,
      attemptId,
    );
    return boundIntent && (boundIntent.state === 'unconfirmed' || boundIntent.state === 'revoking')
      ? [boundIntent.id]
      : [];
  }
  const rows =
    options?.createdAtCeiling !== undefined
      ? await db.all<{ id: string }>(
          `SELECT id FROM gws_ea_browser_payment_intents
           WHERE job_id IN (${placeholders})
             AND state IN ('unconfirmed', 'revoking')
             AND created_at <= ?
           ORDER BY created_at DESC`,
          ...jobIds,
          options.createdAtCeiling,
        )
      : await db.all<{ id: string }>(
          `SELECT id FROM gws_ea_browser_payment_intents
           WHERE job_id IN (${placeholders}) AND state IN ('unconfirmed', 'revoking')
           ORDER BY created_at DESC`,
          ...jobIds,
        );
  return rows.map((row) => row.id);
}

export async function applyPrincipalHoldSettlement(input: {
  readonly errandId: string;
  readonly disposition: 'confirm_placed' | 'confirm_not_placed';
  readonly expectedEpoch: number;
  readonly expectedAttemptId?: string;
  readonly proof?: Record<string, unknown>;
  readonly rethrowReconcileErrors?: boolean;
  readonly db?: DbDriver;
}): Promise<
  | {
      readonly ok: true;
      readonly errand: BrowserErrandRow;
      readonly releasedWaitingErrandIds: readonly string[];
    }
  | { readonly ok: false; readonly reason: string }
> {
  const db = input.db ?? getDb();
  const coordinator = new ErrandControlCoordinator(db);
  const disposalDisposition = input.disposition === 'confirm_placed' ? 'already_submitted' : 'did_not_submit';
  const approvalId = typeof input.proof?.approval_id === 'string' ? input.proof.approval_id : undefined;

  const txResult = await db.transaction(async () => {
    const beforeErrand = await coordinator.getErrand(input.errandId);
    const shouldCapture =
      beforeErrand !== undefined &&
      beforeErrand.effect_state === 'unknown' &&
      beforeErrand.control_epoch === input.expectedEpoch &&
      (input.expectedAttemptId === undefined || beforeErrand.effect_attempt_id === input.expectedAttemptId);
    const disposedAttemptId = input.expectedAttemptId ?? beforeErrand?.effect_attempt_id ?? undefined;
    const capturedIntentIds = shouldCapture
      ? await captureAttemptPaymentIntentIds(db, beforeErrand, disposedAttemptId)
      : [];
    const resolved = await coordinator.disposeUnknownEffect(
      input.errandId,
      input.expectedEpoch,
      disposalDisposition,
      new Date(),
      input.proof,
      {
        ...(input.expectedAttemptId !== undefined ? { expectedAttemptId: input.expectedAttemptId } : {}),
        capturedPaymentIntentIds: capturedIntentIds,
      },
    );
    if (!resolved.ok) return { resolved, capturedIntentIds: [] as readonly string[] };
    return { resolved, capturedIntentIds };
  });

  const { resolved } = txResult;
  let settledErrand: BrowserErrandRow;
  let releasedWaitingErrandIds: readonly string[] = [];
  let withdrawnApprovals: readonly PendingApproval[] = [];
  let capturedIntentIds: readonly string[] = txResult.capturedIntentIds;

  if (resolved.ok) {
    settledErrand = resolved.errand;
    releasedWaitingErrandIds = resolved.releasedWaitingErrandIds;
    withdrawnApprovals = resolved.withdrawnSettleApprovals ?? [];
  } else {
    const current = approvalId ? await coordinator.getErrand(input.errandId) : undefined;
    const recordedDisposal =
      approvalId !== undefined && current !== undefined
        ? await findDisposalByApproval(db, input.errandId, approvalId, disposalDisposition, input.expectedAttemptId)
        : undefined;
    if (!recordedDisposal || !current) return resolved;
    settledErrand = current;
    releasedWaitingErrandIds = recordedDisposal.releasedWaitingErrandIds ?? [];
    capturedIntentIds =
      recordedDisposal.reconcileIntentIds !== undefined
        ? recordedDisposal.reconcileIntentIds
        : await captureAttemptPaymentIntentIds(
            db,
            current,
            input.expectedAttemptId ?? recordedDisposal.effectAttemptId,
            { createdAtCeiling: recordedDisposal.createdAt },
          );
  }

  for (const detached of withdrawnApprovals) {
    await finishApprovalWithdrawal(detached, 'This browser hold has already been settled.', 'withdrawn').catch(
      () => undefined,
    );
  }

  if (capturedIntentIds.length > 0 && (await db.hasTable('gws_ea_browser_payment_intents'))) {
    const outcome = input.disposition === 'confirm_placed' ? 'placed' : 'not_placed';
    const idPlaceholders = capturedIntentIds.map(() => '?').join(', ');
    const intentsToReconcile = await db.all<{ id: string }>(
      `SELECT id FROM gws_ea_browser_payment_intents
       WHERE id IN (${idPlaceholders}) AND state IN ('unconfirmed', 'revoking')
       ORDER BY created_at DESC`,
      ...capturedIntentIds,
    );
    let firstReconcileError: unknown;
    for (const intent of intentsToReconcile) {
      await reconcilePaymentIntentOutcome(intent.id, outcome, db).catch((error: unknown) => {
        log.warn('Failed to reconcile unconfirmed payment intent during settle_browser_hold', {
          errandId: input.errandId,
          intentId: intent.id,
          error: error instanceof Error ? error.message : String(error),
        });
        firstReconcileError ??= error;
      });
    }
    if (input.rethrowReconcileErrors && firstReconcileError !== undefined) {
      throw firstReconcileError;
    }
  }
  const remainingDecision = await coordinator.getOpenDecision(input.errandId);
  errandCockpit.broadcastErrandDecision(input.errandId, remainingDecision ?? null);
  errandCockpit.broadcastErrandState(settledErrand);
  if (releasedWaitingErrandIds.length > 0 && delegateHooks.wakeWaitingErrands) {
    await delegateHooks
      .wakeWaitingErrands(releasedWaitingErrandIds)
      .then(() => coordinator.acknowledgeProfileWaitersWoken(releasedWaitingErrandIds))
      .catch(() => undefined);
  }
  if (
    input.disposition === 'confirm_not_placed' &&
    settledErrand.effect_state === 'none' &&
    settledErrand.controller !== 'completed' &&
    settledErrand.controller !== 'cancelled'
  ) {
    await wakeErrandAgentSession(
      settledErrand,
      'unknown_hold_cleared',
      { disposition: input.disposition },
      approvalId ? { messageId: `errand-hold-cleared-${approvalId}` } : undefined,
    );
  }
  return { ok: true, errand: settledErrand, releasedWaitingErrandIds };
}

/** to: main, delegator */
export async function handleSettleBrowserHold(
  content: Record<string, unknown>,
  session: Session,
): Promise<Record<string, unknown>> {
  assertAllowedKeys(
    content,
    ['errand_id', 'disposition', 'decision_id', 'choice', 'note', 'hold_id'],
    'settle_browser_hold',
  );
  const errandId = typeof content.errand_id === 'string' ? content.errand_id.trim() : '';
  const disposition = typeof content.disposition === 'string' ? content.disposition : '';
  const db = getDb();
  const coordinator = new ErrandControlCoordinator(db);
  const isMain = await isMainAgentGroup(session.agent_group_id);

  if (disposition === 'release_credential_hold') {
    const holdId = typeof content.hold_id === 'string' ? content.hold_id.trim() : '';
    if (!holdId) throw invalidArgs('release_credential_hold requires hold_id.');
    const errand = errandId ? await coordinator.getErrand(errandId) : undefined;
    if (errand) {
      if (errand.source_agent_group_id !== session.agent_group_id && !isMain) {
        throw forbidden('Only the errand owner or main may settle this browser hold.');
      }
      return credentialAuthorityRequest({ thread: errand.id, operation: 'release', authority: holdId }, session);
    }
    if (!isMain) {
      throw forbidden('Only the errand owner or main may settle this browser hold.');
    }
    return credentialAuthorityRequest({ thread: errandId, operation: 'release', authority: holdId }, session);
  }

  if (!errandId) throw invalidArgs('errand_id is required.');
  const errand = await coordinator.getErrand(errandId);
  if (!errand) throw invalidArgs(`Unknown browser errand ${errandId}.`);
  if (errand.source_agent_group_id !== session.agent_group_id && !isMain) {
    throw forbidden('Only the errand owner or main may settle this browser hold.');
  }

  if (disposition === 'confirm_placed' || disposition === 'confirm_not_placed') {
    if (errand.effect_state !== 'unknown') {
      throw forbidden('Cannot settle hold (errand effect_state is not unknown).');
    }
    if (!errand.effect_attempt_id) {
      throw forbidden('Cannot settle hold without an active unknown attempt.');
    }
    if (coordinator.isDispatchingInput(errand.effect_attempt_id)) {
      throw forbidden('Browser input is still in progress. Check the outcome after it finishes.');
    }
    const approvalPayload: SettleHoldApprovalPayload = {
      errandId: errand.id,
      disposition,
      expectedEpoch: errand.control_epoch,
      effectAttemptId: errand.effect_attempt_id,
      ...(typeof content.note === 'string' && content.note.trim() ? { note: content.note.trim() } : {}),
    };
    const decision = await guard(settleHoldPrincipalGuard, {
      actor: { kind: 'agent', agentGroupId: session.agent_group_id, sessionId: session.id },
      payload: approvalPayload as unknown as Record<string, unknown>,
    });
    if (decision.effect !== 'hold') throw forbidden(decision.reason);
    const existingApproval = await db.get<{ approval_id: string }>(
      "SELECT approval_id FROM pending_approvals WHERE action = ? AND payload = ? AND approver_user_id = ? AND status = 'pending' LIMIT 1",
      SETTLE_HOLD_APPROVAL_ACTION,
      JSON.stringify(approvalPayload),
      decision.approverUserId,
    );
    if (existingApproval) {
      return {
        status: 'awaiting_principal',
        approval_id: existingApproval.approval_id,
        errand_id: errand.id,
        disposition,
      };
    }
    const title =
      disposition === 'confirm_placed' ? 'Confirm order was already placed?' : 'Confirm nothing was submitted?';
    const question =
      disposition === 'confirm_placed'
        ? `Confirm that "${errand.title}" already went through so your assistant marks it complete without retrying.${approvalPayload.note ? `\nNote: ${approvalPayload.note}` : ''}`
        : `Confirm that "${errand.title}" did NOT go through so your assistant may retry submitting.${approvalPayload.note ? `\nNote: ${approvalPayload.note}` : ''}`;
    const approvalId = await requestApproval({
      session,
      agentName: session.agent_group_id,
      action: SETTLE_HOLD_APPROVAL_ACTION,
      payload: { ...approvalPayload },
      title,
      question,
      approverUserId: decision.approverUserId,
      details: { facts: { errand: errand.id, disposition } },
    });
    if (approvalId === null) throw forbidden('Could not deliver a confirmation card to the principal.');
    return {
      status: 'awaiting_principal',
      approval_id: approvalId,
      errand_id: errand.id,
      disposition,
    };
  }

  if (disposition === 'answer_decision') {
    const decisionId =
      typeof content.decision_id === 'string' && content.decision_id.trim()
        ? content.decision_id.trim()
        : (await coordinator.getOpenDecision(errand.id))?.id;
    if (!decisionId) throw invalidArgs('No open decision exists for this errand.');
    const targetDecision = await db.get<BrowserDecisionRow>(
      "SELECT * FROM gws_ea_browser_decisions WHERE id = ? AND errand_id = ? AND status = 'open'",
      decisionId,
      errand.id,
    );
    if (!targetDecision) throw invalidArgs('No open decision exists for this errand.');
    if (targetDecision.kind === 'judge_confirm' || targetDecision.kind === 'unknown_disposition') {
      throw forbidden(
        'Principal confirmation and unknown-outcome decisions can only be answered by the principal on the browser page or approval card.',
      );
    }
    const choice = typeof content.choice === 'string' ? content.choice.trim() : '';
    if (!choice) throw invalidArgs('answer_decision requires a non-empty choice.');
    const answered = await answerErrandDecision({
      errandId: errand.id,
      decisionId,
      expectedEpoch: errand.control_epoch,
      answer: { choice, ...(typeof content.note === 'string' ? { note: content.note } : {}) },
      source: 'chat',
    });
    if (!answered.ok) throw forbidden(`Could not answer decision (${answered.reason}).`);
    return {
      status: 'settled',
      errand_id: answered.errand.id,
      decision_id: answered.decision.id,
      controller: answered.errand.controller,
    };
  }
  throw invalidArgs(
    'disposition must be confirm_placed, confirm_not_placed, answer_decision, or release_credential_hold.',
  );
}

async function resolveBrowserErrandForSession(session: Session): Promise<BrowserErrandRow | undefined> {
  const browserGroupId = await getBrowserAgentGroupId();
  if (!browserGroupId || session.agent_group_id !== browserGroupId || session.messaging_group_id !== null) {
    return undefined;
  }
  const db = getDb();
  const coordinator = new ErrandControlCoordinator(db);
  return (
    (session.thread_id ? await coordinator.getErrandByThread(session.thread_id) : undefined) ??
    (await db.get<BrowserErrandRow>('SELECT * FROM gws_ea_browser_errands WHERE browser_session_id = ?', session.id))
  );
}

const REQUEST_PRINCIPAL_KINDS = new Map<string, BrowserDecisionKind>([
  ['decide', 'decide'],
  ['takeover', 'takeover_prompt'],
  ['unknown_disposition', 'unknown_disposition'],
]);

/** to: browser */
export async function handleRequestPrincipal(
  content: Record<string, unknown>,
  session: Session,
): Promise<Record<string, unknown>> {
  assertAllowedKeys(content, ['kind', 'title', 'summary', 'options', 'reason', 'url'], 'request_principal');
  const errand = await resolveBrowserErrandForSession(session);
  if (!errand) throw forbidden('Only a live browser errand session may call request_principal.');
  const kind = typeof content.kind === 'string' ? REQUEST_PRINCIPAL_KINDS.get(content.kind) : undefined;
  if (!kind) throw invalidArgs('kind must be decide, takeover, or unknown_disposition.');
  const title = typeof content.title === 'string' ? content.title.trim() : '';
  const summary = typeof content.summary === 'string' ? content.summary.trim() : '';
  if (!title || !summary) throw invalidArgs('request_principal requires a non-empty title and summary.');
  const options = Array.isArray(content.options)
    ? content.options.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).slice(0, 6)
    : undefined;
  const validatedUrl = parseHttpUrl(content.url, 'request_principal url');
  const opened = await openErrandDecision({
    errandId: errand.id,
    expectedEpoch: errand.control_epoch,
    kind,
    prompt: {
      title,
      summary,
      ...(options && options.length > 0 ? { options } : {}),
      ...(typeof content.reason === 'string' ? { reason: content.reason } : {}),
      ...(validatedUrl ? { url: validatedUrl } : {}),
    },
  });
  if (!opened.ok) return { status: 'unavailable', reason: opened.reason };
  return {
    status: 'awaiting_principal',
    errand_id: errand.id,
    decision_id: opened.decision.id,
    kind,
    ...(opened.webUrl ? { browser_url: opened.webUrl } : { web_unavailable: true }),
  };
}

/** to: browser */
export async function handleErrandReport(
  content: Record<string, unknown>,
  session: Session,
  requestId?: string,
): Promise<Record<string, unknown>> {
  assertAllowedKeys(content, ['status', 'summary', 'facts', 'files'], 'errand_report');
  const errand = await resolveBrowserErrandForSession(session);
  if (!errand) throw forbidden('Only a live browser errand session may call errand_report.');
  const reportStatus = typeof content.status === 'string' ? content.status : '';
  if (reportStatus !== 'completed' && reportStatus !== 'blocked' && reportStatus !== 'update') {
    throw invalidArgs('status must be completed, blocked, or update.');
  }
  const summary = typeof content.summary === 'string' ? content.summary.trim() : '';
  if (!summary) throw invalidArgs('errand_report requires a non-empty summary.');
  const facts = isRecord(content.facts) ? content.facts : undefined;
  let files: string[] = [];
  if (content.files !== undefined) {
    if (!Array.isArray(content.files)) {
      throw invalidArgs('errand_report files must be an array of file paths.');
    }
    files = [
      ...new Set(
        content.files
          .filter((entry): entry is string => typeof entry === 'string')
          .map((entry) => entry.trim())
          .filter((entry) => entry.length > 0),
      ),
    ];
  }
  const now = new Date();
  const at = now.toISOString();
  const reportRecord = {
    status: reportStatus,
    summary,
    ...(facts ? { facts } : {}),
    ...(files.length > 0 ? { files } : {}),
    reported_at: at,
  };
  const reportJson = JSON.stringify(reportRecord);
  const factsJson = facts ? JSON.stringify(facts) : null;
  const db = getDb();
  const coordinator = new ErrandControlCoordinator(db);
  if (reportStatus === 'completed') {
    const completed = await coordinator.completeErrand({
      errandId: errand.id,
      reportJson,
      factsJson,
      now,
    });
    if (!completed.ok) throw forbidden(`Cannot mark errand completed (${completed.reason}).`);
  } else {
    await coordinator.recordErrandReport({
      errandId: errand.id,
      reportJson,
      factsJson,
      now,
    });
  }
  const targetSession = await resolveDelegatorReturnSession(errand.source_agent_group_id);
  let forwardedAttachments: readonly ForwardedAttachment[] = [];
  if (targetSession) {
    const reportMessageId = `errand-report-${errand.id}-${randomUUID().slice(0, 8)}`;
    forwardedAttachments =
      files.length > 0 && requestId
        ? forwardAttachedFiles(
            { agentGroupId: session.agent_group_id, sessionId: session.id, messageId: requestId, filenames: files },
            { agentGroupId: targetSession.agent_group_id, sessionId: targetSession.id, messageId: reportMessageId },
          )
        : [];
    const reportLines = [
      `Browser errand "${errand.title}" (${errand.id}) reported [${reportStatus}]:`,
      summary,
      ...(facts ? [`Facts: ${JSON.stringify(facts)}`] : []),
      ...(files.length > 0 ? [`Files: ${files.join(', ')}`] : []),
      ...(forwardedAttachments.length > 0
        ? [`Attached files: ${forwardedAttachments.map((a) => a.localPath).join(', ')}`]
        : []),
    ];
    const framed = untrusted(reportLines.join('\n'), 24_000, 'browser');
    await sendAndWake(targetSession, {
      id: reportMessageId,
      timestamp: at,
      platformId: session.agent_group_id,
      threadId: errand.thread_id,
      sourceSessionId: session.id,
      text: framed,
      sender: 'browser',
      ...(forwardedAttachments.length > 0 ? { attachments: forwardedAttachments } : {}),
    });
  }
  const forwardedNames = new Set(forwardedAttachments.map((attachment) => attachment.filename));
  const missingFiles = files.filter((file) => !forwardedNames.has(file));
  return {
    status: 'recorded',
    errand_id: errand.id,
    report_status: reportStatus,
    ...(missingFiles.length > 0 ? { missing_files: missingFiles } : {}),
  };
}

function delegatorGuard(action: string, allowMain: boolean, verb: string) {
  return defineGuardedAction({
    action,
    async decide({ actor }) {
      if (actor.kind !== 'agent') return DENY(`Only an agent may ${verb} a browser errand.`);
      const ok =
        (await hasBrowserAccess(actor.agentGroupId)) || (allowMain && (await isMainAgentGroup(actor.agentGroupId)));
      return ok ? ALLOW(`Agent may ${verb} browser errands.`) : DENY('This agent does not have browser access.');
    },
  });
}

export const startErrandGuard = delegatorGuard('gws_ea_browser.start_errand', false, 'start');
export const manageErrandGuard = delegatorGuard('gws_ea_browser.manage_errand', true, 'manage');
export const settleHoldGuard = delegatorGuard('gws_ea_browser.settle_hold', true, 'settle holds on');

export const browserErrandCoordGuard = defineGuardedAction({
  action: 'gws_ea_browser.errand_coordination',
  async decide({ actor }) {
    if (actor.kind !== 'agent') return DENY('Only the sealed browser agent may use errand coordination actions.');
    const browserId = await getBrowserAgentGroupId();
    return browserId !== null && actor.agentGroupId === browserId
      ? ALLOW('Sealed browser agent coordinating its active errand.')
      : DENY('Only the sealed browser agent may call this action.');
  },
});

let delegateDeliveryRegistered = false;

export function registerBrowserDelegateDelivery(): void {
  if (delegateDeliveryRegistered) return;
  delegateDeliveryRegistered = true;
  const entries = [
    [START_BROWSER_ERRAND_ACTION, handleStartBrowserErrand, startErrandGuard],
    [MANAGE_BROWSER_ERRAND_ACTION, handleManageBrowserErrand, manageErrandGuard],
    [SETTLE_BROWSER_HOLD_ACTION, handleSettleBrowserHold, settleHoldGuard],
    [REQUEST_PRINCIPAL_ACTION, handleRequestPrincipal, browserErrandCoordGuard],
    [ERRAND_REPORT_ACTION, handleErrandReport, browserErrandCoordGuard],
  ] as const;
  for (const [name, handler, guardAction] of entries) {
    registerDeliveryAction(name, answeringAction(name, handler), answeredGuard(guardAction));
  }
  registerApprovalHandler(
    SETTLE_HOLD_APPROVAL_ACTION,
    async ({ session, payload, approval, userId }) => {
      if (!(await isVerifiedPrincipalUser(userId)) || approval.approver_user_id !== userId) return;
      const decision = await guard(settleHoldPrincipalGuard, {
        actor: { kind: 'agent', agentGroupId: session.agent_group_id, sessionId: session.id },
        payload,
        grant: approval,
      });
      if (decision.effect !== 'allow') return;
      const errandId = typeof payload.errandId === 'string' ? payload.errandId : '';
      const disposition = payload.disposition;
      const expectedEpoch = typeof payload.expectedEpoch === 'number' ? payload.expectedEpoch : 0;
      const effectAttemptId = typeof payload.effectAttemptId === 'string' ? payload.effectAttemptId.trim() : '';
      if (!errandId || !effectAttemptId || (disposition !== 'confirm_placed' && disposition !== 'confirm_not_placed'))
        return;
      const note = typeof payload.note === 'string' ? payload.note : undefined;
      await applyPrincipalHoldSettlement({
        errandId,
        disposition,
        expectedEpoch,
        expectedAttemptId: effectAttemptId,
        rethrowReconcileErrors: true,
        proof: {
          source: 'principal_approval',
          approval_id: approval.approval_id,
          ...(note ? { note } : {}),
        },
      });
    },
    {
      restartSafe: true,
      rejectionNote: (_approval, reason) =>
        reason
          ? `The principal declined to settle the uncertain browser hold ("${reason}"). The hold stays locked until confirmed.`
          : 'The principal declined to settle the uncertain browser hold. The hold stays locked until confirmed.',
    },
  );
}
