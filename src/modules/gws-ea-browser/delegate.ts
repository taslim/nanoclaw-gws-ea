/**
 * Typed atomic browser delegation (`start_browser_errand`, `manage_browser_errand`, `settle_browser_hold`)
 * and unified browser-to-host coordination (`request_principal`, `errand_report`).
 */
import { randomUUID } from 'node:crypto';

import { answeredGuard, answeringAction, forbidden, invalidArgs } from '../../cli/delivery-action.js';
import { getDb } from '../../db/connection.js';
import type { DbDriver } from '../../db/driver.js';
import { getSession, getSessionsByAgentGroup } from '../../db/sessions.js';
import { registerDeliveryAction } from '../../delivery.js';
import { ALLOW, DENY, defineGuardedAction } from '../../guard/index.js';
import { isRecord } from '../../gws-ea/validation.js';
import { log } from '../../log.js';
import { requestWake } from '../../request-wake.js';
import { resolveSystemSession, writeSessionMessage } from '../../session-manager.js';
import type { Session } from '../../types.js';
import { untrusted } from '../gws-ea-inbox/untrusted.js';
import { getMatter, placeInMatter } from '../gws-ea-matters/db.js';
import { privateValueReference } from '../gws-ea-privacy/index.js';
import { getBrowserAgentGroupId } from '../gws-ea-profile/db.js';
import { readWebPolicy } from '../gws-ea-web/policy.js';
import { hasBrowserAccess, isMainAgentGroup } from './access.js';
import { browserAvailability, browserUnavailableMessage } from './availability.js';
import {
  BROWSER_ACTION_EFFECTS,
  ErrandControlCoordinator,
  parseErrandMandate,
  validateBrowserErrandMandate,
  validateDelegatorPrivilege,
  type BrowserActionEffect,
  type BrowserDecisionKind,
  type BrowserErrandMandate,
  type BrowserErrandRow,
  type BrowserIdentityContext,
  type BrowserSpendMandate,
} from './errands.js';
import { ensureBrowserGroup } from './group.js';
import { prewarmBrowserJudge } from './judge.js';
import { registrableSite } from './navigation-guard.js';
import { PaymentIntentStore } from './payment-intent-store.js';
import { reconcilePaymentIntentOutcome, reconcileRemotePaymentCancellation } from './payment-orchestrator.js';
import { answerErrandDecision, openErrandDecision } from './takeover-approval.js';

export const START_BROWSER_ERRAND_ACTION = 'start_browser_errand';
export const MANAGE_BROWSER_ERRAND_ACTION = 'manage_browser_errand';
export const SETTLE_BROWSER_HOLD_ACTION = 'settle_browser_hold';
export const REQUEST_PRINCIPAL_ACTION = 'request_principal';
export const ERRAND_REPORT_ACTION = 'errand_report';

export const BROWSER_ERRAND_THREAD_PREFIX = 'system:browser:';

const VALID_IDENTITY_CONTEXTS = new Set<BrowserIdentityContext>(['guest', 'assistant', 'principal']);
const VALID_EFFECTS = new Set<string>(BROWSER_ACTION_EFFECTS);
const ISO_CURRENCY = /^[A-Z]{3}$/u;

export function errandThreadId(errandId: string): string {
  return `${BROWSER_ERRAND_THREAD_PREFIX}${errandId}`;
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
  if (raw.mode === 'none') return { mode: 'none' };
  if (raw.mode === 'confirm_all') return { mode: 'confirm_all' };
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
  const effects: BrowserActionEffect[] = [];
  for (const item of raw.effects) {
    if (typeof item !== 'string' || !VALID_EFFECTS.has(item)) {
      throw invalidArgs(`Unknown mandate effect: ${String(item)}.`);
    }
    effects.push(item as BrowserActionEffect);
  }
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

interface ParsedDisclosureInput {
  readonly site: string;
  readonly valueId: string;
}

function parseDisclosures(raw: unknown): readonly ParsedDisclosureInput[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw invalidArgs('disclosures must be an array of { site, value_id } objects.');
  const out: ParsedDisclosureInput[] = [];
  for (const entry of raw) {
    if (!isRecord(entry) || typeof entry.site !== 'string' || typeof entry.value_id !== 'string') {
      throw invalidArgs('Each disclosure requires a site and value_id.');
    }
    const trimmed = entry.site.trim();
    const site = registrableSite(/[/:]/u.test(trimmed) ? trimmed : `https://${trimmed}`);
    if (!site) throw invalidArgs(`Invalid public website in disclosure: ${entry.site}`);
    if (!entry.value_id.startsWith('pv-')) {
      throw invalidArgs('Each disclosure value_id must reference a stored private value id.');
    }
    out.push({ site, valueId: entry.value_id });
  }
  return out;
}

async function resolveTakeoverReadiness(
  errandId: string,
): Promise<{ readonly takeoverAvailable: boolean; readonly browserUrl?: string }> {
  /* eslint-disable no-catch-all/no-catch-all -- optional web readiness must never block errand creation */
  try {
    const policy = await readWebPolicy();
    if (policy.status !== 'enabled') return { takeoverAvailable: false };
    const { webReadiness } = await import('../gws-ea-web/index.js');
    const ready = await webReadiness.publicationReady(policy.config);
    if (!ready) return { takeoverAvailable: false };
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
  const active = sessions
    .filter((s) => s.status === 'active')
    .sort((a, b) => (b.last_active ?? b.created_at).localeCompare(a.last_active ?? a.created_at));
  return active[0];
}

export interface BrowserDelegateHooks {
  readonly wakeSession?: (session: Session) => Promise<boolean>;
  readonly closeErrandTabs?: (errandId: string) => Promise<void>;
  readonly cleanPaymentDom?: (errandId: string) => Promise<void>;
  readonly resolveTakeoverUrl?: (
    errandId: string,
  ) => Promise<{ readonly takeoverAvailable: boolean; readonly browserUrl?: string }>;
}

let delegateHooks: BrowserDelegateHooks = {};

export function configureBrowserDelegateHooks(hooks: BrowserDelegateHooks): void {
  delegateHooks = hooks;
}

async function reconcileRevokedErrandIntents(
  db: DbDriver,
  coordinator: ErrandControlCoordinator,
  errandId: string,
  intentIds: readonly string[],
  unknownReason: string,
): Promise<readonly string[]> {
  if (intentIds.length === 0 || !(await db.hasTable('gws_ea_browser_payment_intents'))) return [];
  const alreadySubmittedIntentIds: string[] = [];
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
      alreadySubmittedIntentIds.push(intent.id);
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
  return alreadySubmittedIntentIds;
}

/**
 * Handles `start_browser_errand` atomically: validates privilege, records errand + disclosures + matter link, pre-warms judge, wakes browser.
 * to: main, delegator
 */
export async function handleStartBrowserErrand(
  content: Record<string, unknown>,
  session: Session,
): Promise<Record<string, unknown>> {
  const allowedKeys = new Set([
    'action',
    'requestId',
    'title',
    'goal',
    'identity_context',
    'mandate',
    'url',
    'disclosures',
    'files',
    'matter_id',
  ]);
  if (Object.keys(content).some((key) => !allowedKeys.has(key))) {
    throw invalidArgs('Unknown start_browser_errand field.');
  }
  if (!(await hasBrowserAccess(session.agent_group_id))) {
    throw forbidden('This agent does not have browser access.');
  }
  const availability = await browserAvailability();
  if (!availability.available) {
    throw forbidden(browserUnavailableMessage(availability.reason));
  }

  const title = typeof content.title === 'string' ? content.title.trim() : '';
  const goal = typeof content.goal === 'string' ? content.goal.trim() : '';
  if (!title || !goal) {
    throw invalidArgs('start_browser_errand requires a non-empty title and goal.');
  }
  const identityContext = parseIdentityContext(content.identity_context);
  const mandate = parseMandate(content.mandate);
  const isMain = await isMainAgentGroup(session.agent_group_id);

  // Enforce non-main delegate privilege ceiling immediately at validation.
  const privilege = validateDelegatorPrivilege({
    isMainDelegator: isMain,
    identityContext,
    spend: mandate.spend,
  });
  if (!privilege.ok) {
    throw forbidden(privilege.message);
  }

  let initialUrl: string | undefined;
  if (content.url !== undefined) {
    if (typeof content.url !== 'string' || !URL.canParse(content.url)) {
      throw invalidArgs('url must be a valid public HTTP or HTTPS URL.');
    }
    const parsedUrl = new URL(content.url);
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw invalidArgs('url must use http: or https:.');
    }
    initialUrl = parsedUrl.href;
  }

  const disclosures = parseDisclosures(content.disclosures);
  for (const item of disclosures) {
    const ref = await privateValueReference(item.valueId);
    if (!ref) {
      throw invalidArgs(`No stored private value exists for id ${item.valueId}.`);
    }
    if (ref.principalAddress) {
      throw forbidden('Principal email addresses cannot be disclosed to websites via browser errands.');
    }
  }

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
    ? content.files.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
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
  if (!created.ok) {
    throw created.code === 'invalid_mandate' ? invalidArgs(created.message) : forbidden(created.message);
  }

  await db.transaction(async () => {
    if (initialUrl) {
      await db.run(
        'UPDATE gws_ea_browser_errands SET current_url = ?, updated_at = ? WHERE id = ?',
        initialUrl,
        at,
        errandId,
      );
    }
    // Mirror into gws_ea_browser_jobs while legacy job readers remain.
    if (await db.hasTable('gws_ea_browser_jobs')) {
      await db.run(
        `INSERT OR IGNORE INTO gws_ea_browser_jobs (id, thread_id, browser_session_id, source_agent_group_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        errandId,
        threadId,
        browserSession.id,
        session.agent_group_id,
        at,
        at,
      );
    }
    if (disclosures.length > 0 && (await db.hasTable('gws_ea_browser_disclosures'))) {
      for (const disclosure of disclosures) {
        await db.run(
          `INSERT INTO gws_ea_browser_disclosures (job_id, site, value_id, created_at)
           VALUES (?, ?, ?, ?) ON CONFLICT(job_id, site, value_id) DO NOTHING`,
          errandId,
          disclosure.site,
          disclosure.valueId,
          at,
        );
      }
    }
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
      try {
        if (await db.hasTable('gws_ea_browser_jobs')) {
          await db.run(
            'UPDATE gws_ea_browser_jobs SET cancelled = 1, updated_at = ? WHERE id = ?',
            new Date().toISOString(),
            errandId,
          );
        }
        // eslint-disable-next-line no-catch-all/no-catch-all -- preserve placement error while surfacing cleanup failure
      } catch (cleanupError) {
        cleanupFailures.push(`legacy job cleanup threw: ${String(cleanupError)}`);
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

  const briefLines = [
    `Browser errand ${errandId} started by ${session.agent_group_id}.`,
    `Title: ${title}`,
    `Goal: ${goal}`,
    `Identity context: ${identityContext}`,
    `Mandate: ${JSON.stringify(mandate)}`,
    ...(initialUrl ? [`Starting URL: ${initialUrl}`] : []),
    ...(disclosures.length > 0
      ? [`Disclosed private values: ${disclosures.map((d) => `${d.valueId} -> ${d.site}`).join(', ')}`]
      : []),
    ...(files.length > 0 ? [`Staged files: ${files.join(', ')}`] : []),
  ];

  await writeSessionMessage(browserGroupId, browserSession.id, {
    id: `errand-brief-${errandId}`,
    kind: 'chat',
    timestamp: at,
    platformId: session.agent_group_id,
    channelType: 'agent',
    threadId,
    sourceSessionId: session.id,
    content: JSON.stringify({ text: briefLines.join('\n'), sender: session.agent_group_id }),
    trigger: true,
  });

  const wake = delegateHooks.wakeSession ?? ((s: Session) => requestWake(s, 'inbound-message'));
  await wake(browserSession).catch((error: unknown) => {
    log.warn('Could not wake browser errand session', { errandId, error: String(error) });
  });

  if (identityContext === 'principal' || identityContext === 'assistant') {
    void prewarmBrowserJudge().catch(() => undefined);
  }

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

/**
 * Handles `manage_browser_errand` (`read` | `message` | `amend` | `cancel`) with strict caller ownership and immutable `identity_context`.
 * to: main, delegator
 */
export async function handleManageBrowserErrand(
  content: Record<string, unknown>,
  session: Session,
): Promise<Record<string, unknown>> {
  const allowedKeys = new Set([
    'action',
    'requestId',
    'errand_id',
    'operation',
    'message',
    'mandate',
    'goal',
    'title',
    'identity_context',
  ]);
  if (Object.keys(content).some((key) => !allowedKeys.has(key))) {
    throw invalidArgs('Unknown manage_browser_errand field.');
  }
  const errandId = typeof content.errand_id === 'string' ? content.errand_id.trim() : '';
  const operation = typeof content.operation === 'string' ? content.operation : '';
  if (!errandId) throw invalidArgs('errand_id is required.');
  if (operation !== 'read' && operation !== 'message' && operation !== 'amend' && operation !== 'cancel') {
    throw invalidArgs('operation must be read, message, amend, or cancel.');
  }

  const db = getDb();
  const coordinator = new ErrandControlCoordinator(db);
  const errand = await coordinator.getErrand(errandId);
  if (!errand) throw invalidArgs(`Unknown browser errand ${errandId}.`);

  const isMain = await isMainAgentGroup(session.agent_group_id);
  const ownsErrand = errand.source_agent_group_id === session.agent_group_id;
  if (!ownsErrand) {
    // Only main may inspect/cancel an errand whose original group lost browser access.
    const ownerStillHasAccess = await hasBrowserAccess(errand.source_agent_group_id);
    if (!isMain || ownerStillHasAccess || (operation !== 'read' && operation !== 'cancel')) {
      throw forbidden('You can manage only browser errands started by your own agent group.');
    }
  }

  if (operation === 'read') {
    const [openDecision, readiness] = await Promise.all([
      coordinator.getOpenDecision(errand.id),
      (delegateHooks.resolveTakeoverUrl ?? resolveTakeoverReadiness)(errand.id),
    ]);
    return {
      status: 'ok',
      errand_id: errand.id,
      thread_id: errand.thread_id,
      title: errand.title,
      goal: errand.goal,
      identity_context: errand.identity_context,
      mandate: parseErrandMandate(errand.mandate_json),
      mandate_revision: errand.mandate_revision,
      controller: errand.controller,
      control_epoch: errand.control_epoch,
      effect_state: errand.effect_state,
      current_url: errand.current_url,
      waiting_for_profile: errand.waiting_for_profile === 1,
      takeover_available: readiness.takeoverAvailable,
      ...(readiness.browserUrl ? { browser_url: readiness.browserUrl } : {}),
      ...(openDecision
        ? {
            open_decision: {
              id: openDecision.id,
              kind: openDecision.kind,
              prompt: JSON.parse(openDecision.prompt_json) as unknown,
            },
          }
        : {}),
      ...(errand.latest_report_json ? { latest_report: JSON.parse(errand.latest_report_json) as unknown } : {}),
      ...(errand.latest_facts_json ? { latest_facts: JSON.parse(errand.latest_facts_json) as unknown } : {}),
    };
  }

  if (operation === 'amend') {
    if (content.identity_context !== undefined) {
      const requested = parseIdentityContext(content.identity_context);
      if (requested !== errand.identity_context) {
        throw forbidden('Errand identity_context is immutable; start a new errand to use a different browser profile.');
      }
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
      requestedIdentityContext:
        content.identity_context !== undefined ? parseIdentityContext(content.identity_context) : undefined,
      ...(requestedMandate !== undefined ? { mandate: requestedMandate } : {}),
      ...(typeof content.goal === 'string' ? { goal: content.goal } : {}),
      ...(typeof content.title === 'string' ? { title: content.title } : {}),
    });
    if (!amended.ok) {
      throw amended.code === 'invalid_mandate' ? invalidArgs(amended.message) : forbidden(amended.message);
    }
    const effectiveMandate = parseErrandMandate(amended.errand.mandate_json);

    const alreadySubmittedIntentIds = await reconcileRevokedErrandIntents(
      db,
      coordinator,
      errand.id,
      amended.revokedIntentIds,
      'mandate_narrowed_after_provider_settlement',
    );

    if (errand.browser_session_id) {
      const browserSession = await getSession(errand.browser_session_id);
      if (browserSession && browserSession.status === 'active') {
        await writeSessionMessage(browserSession.agent_group_id, browserSession.id, {
          id: `errand-amend-${errand.id}-r${amended.errand.mandate_revision}`,
          kind: 'chat',
          timestamp: new Date().toISOString(),
          platformId: session.agent_group_id,
          channelType: 'agent',
          threadId: errand.thread_id,
          content: JSON.stringify({
            text: `Errand mandate updated (revision ${amended.errand.mandate_revision}): ${JSON.stringify(effectiveMandate)}${typeof content.goal === 'string' ? `\nGoal: ${content.goal}` : ''}`,
            sender: session.agent_group_id,
          }),
          trigger: true,
        });
        const wake = delegateHooks.wakeSession ?? ((s: Session) => requestWake(s, 'inbound-message'));
        await wake(browserSession).catch(() => undefined);
      }
    }

    return {
      status: 'amended',
      errand_id: amended.errand.id,
      mandate_revision: amended.errand.mandate_revision,
      mandate: effectiveMandate,
      revoked_intent_ids: amended.revokedIntentIds,
      ...(alreadySubmittedIntentIds.length > 0 ? { already_submitted_intent_ids: alreadySubmittedIntentIds } : {}),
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
    await writeSessionMessage(browserSession.agent_group_id, browserSession.id, {
      id: `errand-msg-${randomUUID()}`,
      kind: 'chat',
      timestamp: new Date().toISOString(),
      platformId: session.agent_group_id,
      channelType: 'agent',
      threadId: errand.thread_id,
      content: JSON.stringify({ text, sender: session.agent_group_id }),
      trigger: true,
    });
    const wake = delegateHooks.wakeSession ?? ((s: Session) => requestWake(s, 'inbound-message'));
    await wake(browserSession).catch(() => undefined);
    return { status: 'sent', errand_id: errand.id };
  }

  // cancel
  const cancelled = await coordinator.cancelErrand({
    errandId: errand.id,
    callerAgentGroupId: session.agent_group_id,
    isPrincipal: isMain,
  });
  if (!cancelled.ok) throw forbidden(`Cannot cancel errand (${cancelled.message}).`);
  const alreadySubmittedIntentIds = await reconcileRevokedErrandIntents(
    db,
    coordinator,
    errand.id,
    cancelled.revokedIntentIds,
    'errand_cancelled_after_provider_settlement',
  );
  await delegateHooks.closeErrandTabs?.(errand.id).catch((error: unknown) => {
    log.warn('Failed to close errand tabs on cancel', {
      errandId: errand.id,
      error: error instanceof Error ? error.message : String(error),
    });
  });
  return {
    status: 'cancelled',
    errand_id: cancelled.errand.id,
    released_waiting_errand_ids: cancelled.releasedWaitingErrandIds,
    ...(alreadySubmittedIntentIds.length > 0 ? { already_submitted_intent_ids: alreadySubmittedIntentIds } : {}),
  };
}

/**
 * Handles `settle_browser_hold`: settles unknown effects or answers open decisions from the delegator/main.
 * to: main, delegator
 */
export async function handleSettleBrowserHold(
  content: Record<string, unknown>,
  session: Session,
): Promise<Record<string, unknown>> {
  const allowedKeys = new Set(['action', 'requestId', 'errand_id', 'disposition', 'decision_id', 'choice', 'note']);
  if (Object.keys(content).some((key) => !allowedKeys.has(key))) {
    throw invalidArgs('Unknown settle_browser_hold field.');
  }
  const errandId = typeof content.errand_id === 'string' ? content.errand_id.trim() : '';
  const disposition = typeof content.disposition === 'string' ? content.disposition : '';
  if (!errandId) throw invalidArgs('errand_id is required.');

  const db = getDb();
  const coordinator = new ErrandControlCoordinator(db);
  const errand = await coordinator.getErrand(errandId);
  if (!errand) throw invalidArgs(`Unknown browser errand ${errandId}.`);

  const isMain = await isMainAgentGroup(session.agent_group_id);
  if (errand.source_agent_group_id !== session.agent_group_id && !isMain) {
    throw forbidden('Only the errand owner or main may settle this browser hold.');
  }

  if (disposition === 'confirm_placed' || disposition === 'confirm_not_placed') {
    const resolved = await coordinator.disposeUnknownEffect(
      errand.id,
      errand.control_epoch,
      disposition === 'confirm_placed' ? 'already_submitted' : 'did_not_submit',
    );
    if (!resolved.ok) throw forbidden(`Cannot settle hold (${resolved.reason}).`);
    if (await db.hasTable('gws_ea_browser_payment_intents')) {
      const outcome = disposition === 'confirm_placed' ? 'placed' : 'not_placed';
      const unconfirmed = await new PaymentIntentStore(db).listUnconfirmedForJob(errand.id);
      for (const intent of unconfirmed) {
        await reconcilePaymentIntentOutcome(intent.id, outcome, db).catch((error: unknown) => {
          log.warn('Failed to reconcile unconfirmed payment intent during settle_browser_hold', {
            errandId: errand.id,
            intentId: intent.id,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }
    }
    return {
      status: 'settled',
      errand_id: resolved.errand.id,
      effect_state: resolved.errand.effect_state,
      controller: resolved.errand.controller,
    };
  }

  if (disposition === 'answer_decision') {
    const decisionId =
      typeof content.decision_id === 'string' && content.decision_id.trim()
        ? content.decision_id.trim()
        : (await coordinator.getOpenDecision(errand.id))?.id;
    if (!decisionId) throw invalidArgs('No open decision exists for this errand.');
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

  throw invalidArgs('disposition must be confirm_placed, confirm_not_placed, or answer_decision.');
}

async function resolveBrowserErrandForSession(session: Session): Promise<BrowserErrandRow | undefined> {
  const browserGroupId = await getBrowserAgentGroupId();
  if (!browserGroupId || session.agent_group_id !== browserGroupId || session.messaging_group_id !== null) {
    return undefined;
  }
  const db = getDb();
  const coordinator = new ErrandControlCoordinator(db);
  if (session.thread_id) {
    const byThread = await coordinator.getErrandByThread(session.thread_id);
    if (byThread) return byThread;
  }
  return db.get<BrowserErrandRow>('SELECT * FROM gws_ea_browser_errands WHERE browser_session_id = ?', session.id);
}

/**
 * Handles `request_principal` from the sealed `browser` agent: opens a synchronized Decision / Takeover prompt.
 * to: browser
 */
export async function handleRequestPrincipal(
  content: Record<string, unknown>,
  session: Session,
): Promise<Record<string, unknown>> {
  const allowedKeys = new Set(['action', 'requestId', 'kind', 'title', 'summary', 'options', 'reason', 'url']);
  if (Object.keys(content).some((key) => !allowedKeys.has(key))) {
    throw invalidArgs('Unknown request_principal field.');
  }
  const errand = await resolveBrowserErrandForSession(session);
  if (!errand) throw forbidden('Only a live browser errand session may call request_principal.');

  const rawKind = typeof content.kind === 'string' ? content.kind : '';
  let kind: BrowserDecisionKind;
  if (rawKind === 'decide') kind = 'decide';
  else if (rawKind === 'takeover') kind = 'takeover_prompt';
  else if (rawKind === 'unknown_disposition') kind = 'unknown_disposition';
  else throw invalidArgs('kind must be decide, takeover, or unknown_disposition.');

  const title = typeof content.title === 'string' ? content.title.trim() : '';
  const summary = typeof content.summary === 'string' ? content.summary.trim() : '';
  if (!title || !summary) throw invalidArgs('request_principal requires a non-empty title and summary.');

  const options = Array.isArray(content.options)
    ? content.options.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).slice(0, 6)
    : undefined;

  let validatedUrl: string | undefined;
  if (content.url !== undefined) {
    if (typeof content.url !== 'string' || !URL.canParse(content.url)) {
      throw invalidArgs('request_principal url must be a valid HTTP or HTTPS URL.');
    }
    const parsedUrl = new URL(content.url);
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw invalidArgs('request_principal url must use http: or https:.');
    }
    validatedUrl = parsedUrl.href;
  }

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
  if (!opened.ok) {
    return { status: 'unavailable', reason: opened.reason };
  }
  return {
    status: 'awaiting_principal',
    errand_id: errand.id,
    decision_id: opened.decision.id,
    kind,
    ...(opened.webUrl ? { browser_url: opened.webUrl } : { web_unavailable: true }),
  };
}

/**
 * Handles `errand_report` from the sealed `browser` agent: stores latest structured report and routes untrusted summary to delegator.
 * to: browser
 */
export async function handleErrandReport(
  content: Record<string, unknown>,
  session: Session,
): Promise<Record<string, unknown>> {
  const allowedKeys = new Set(['action', 'requestId', 'status', 'summary', 'facts', 'files']);
  if (Object.keys(content).some((key) => !allowedKeys.has(key))) {
    throw invalidArgs('Unknown errand_report field.');
  }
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
    files = content.files
      .filter((entry): entry is string => typeof entry === 'string')
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
  }
  const at = new Date().toISOString();
  const reportRecord = {
    status: reportStatus,
    summary,
    ...(facts ? { facts } : {}),
    ...(files.length > 0 ? { files } : {}),
    reported_at: at,
  };

  const db = getDb();
  const reportJson = JSON.stringify(reportRecord);
  const factsJson = facts ? JSON.stringify(facts) : null;
  if (reportStatus === 'completed') {
    const completed = await new ErrandControlCoordinator(db).completeErrand({
      errandId: errand.id,
      reportJson,
      factsJson,
    });
    if (!completed.ok) {
      throw forbidden(`Cannot mark errand completed (${completed.reason}).`);
    }
  } else {
    await db.run(
      `UPDATE gws_ea_browser_errands
       SET latest_report_json = ?,
           latest_facts_json = COALESCE(?, latest_facts_json),
           updated_at = ?
       WHERE id = ?`,
      reportJson,
      factsJson,
      at,
      errand.id,
    );
  }

  // Route untrusted report strictly to the delegating group that opened this errand.
  const targetSession = await resolveDelegatorReturnSession(errand.source_agent_group_id);
  if (targetSession) {
    const reportLines = [
      `Browser errand "${errand.title}" (${errand.id}) reported [${reportStatus}]:`,
      summary,
      ...(facts ? [`Facts: ${JSON.stringify(facts)}`] : []),
      ...(files.length > 0 ? [`Files: ${files.join(', ')}`] : []),
    ];
    const framed = untrusted(reportLines.join('\n'), 24_000, 'browser');
    await writeSessionMessage(targetSession.agent_group_id, targetSession.id, {
      id: `errand-report-${errand.id}-${randomUUID().slice(0, 8)}`,
      kind: 'chat',
      timestamp: at,
      platformId: session.agent_group_id,
      channelType: 'agent',
      threadId: errand.thread_id,
      sourceSessionId: session.id,
      content: JSON.stringify({ text: framed, sender: 'browser' }),
      trigger: true,
    });
    const wake = delegateHooks.wakeSession ?? ((s: Session) => requestWake(s, 'inbound-message'));
    await wake(targetSession).catch(() => undefined);
  }

  return {
    status: 'recorded',
    errand_id: errand.id,
    report_status: reportStatus,
  };
}

export const startErrandGuard = defineGuardedAction({
  action: 'gws_ea_browser.start_errand',
  async decide({ actor }) {
    if (actor.kind !== 'agent') return DENY('Only an agent with browser access may start a browser errand.');
    return (await hasBrowserAccess(actor.agentGroupId))
      ? ALLOW('Agent has browser delegation access.')
      : DENY('This agent does not have browser access.');
  },
});

export const manageErrandGuard = defineGuardedAction({
  action: 'gws_ea_browser.manage_errand',
  async decide({ actor }) {
    if (actor.kind !== 'agent') return DENY('Only an agent may manage a browser errand.');
    return (await hasBrowserAccess(actor.agentGroupId)) || (await isMainAgentGroup(actor.agentGroupId))
      ? ALLOW('Agent may manage its browser errands.')
      : DENY('This agent does not have browser access.');
  },
});

export const settleHoldGuard = defineGuardedAction({
  action: 'gws_ea_browser.settle_hold',
  async decide({ actor }) {
    if (actor.kind !== 'agent') return DENY('Only an agent may settle a browser hold.');
    return (await hasBrowserAccess(actor.agentGroupId)) || (await isMainAgentGroup(actor.agentGroupId))
      ? ALLOW('Agent may settle holds on its browser errands.')
      : DENY('This agent does not have browser access.');
  },
});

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
  registerDeliveryAction(
    START_BROWSER_ERRAND_ACTION,
    answeringAction(START_BROWSER_ERRAND_ACTION, handleStartBrowserErrand),
    answeredGuard(startErrandGuard),
  );
  registerDeliveryAction(
    MANAGE_BROWSER_ERRAND_ACTION,
    answeringAction(MANAGE_BROWSER_ERRAND_ACTION, handleManageBrowserErrand),
    answeredGuard(manageErrandGuard),
  );
  registerDeliveryAction(
    SETTLE_BROWSER_HOLD_ACTION,
    answeringAction(SETTLE_BROWSER_HOLD_ACTION, handleSettleBrowserHold),
    answeredGuard(settleHoldGuard),
  );
  registerDeliveryAction(
    REQUEST_PRINCIPAL_ACTION,
    answeringAction(REQUEST_PRINCIPAL_ACTION, handleRequestPrincipal),
    answeredGuard(browserErrandCoordGuard),
  );
  registerDeliveryAction(
    ERRAND_REPORT_ACTION,
    answeringAction(ERRAND_REPORT_ACTION, handleErrandReport),
    answeredGuard(browserErrandCoordGuard),
  );
}
