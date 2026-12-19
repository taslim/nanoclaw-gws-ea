import { cardQuestionTooLong } from '../../channels/ask-question.js';
import { invalidArgs } from '../../cli/delivery-action.js';
import { getDb } from '../../db/connection.js';
import type { DbDriver } from '../../db/driver.js';
import { getPendingApproval } from '../../db/sessions.js';
import { DENY, HOLD, defineGuardedAction, guard } from '../../guard/index.js';
import { isRecord } from '../../gws-ea/validation.js';
import { log } from '../../log.js';
import { ianaTimezone } from '../../timezone.js';
import { registerApprovalHandler, requestApproval } from '../approvals/index.js';
import { registerApprovalResolvedHandler, type ApprovalResolvedEvent } from '../approvals/primitive.js';
import { noVerifiedPrincipalMessage } from '../gws-ea-profile/approval-wording.js';
import { getMainAgentGroupId, isVerifiedPrincipalUser, principalApproverUserId } from '../gws-ea-profile/db.js';
import type { BrowserExecutionContext, BrowserQueuedAction } from './actions.js';
import { browserDelegators } from './access.js';
import { browserAvailability } from './availability.js';
import { addressFields, personalDataStop } from './disclosures.js';
import { ErrandControlCoordinator, parseErrandMandate } from './errands.js';
import { readIsoTime } from './iso-time.js';
import { blocksManagedLogins } from './management-url-policy.js';
import { registrableSite } from './navigation-guard.js';
import { observePage, readBrowserRef, type BrowserRef } from './observe.js';
import { amountToMinor, ERRAND_PAYMENT_ORIGIN_LINE, formatMoney } from './payment-types.js';
import {
  loadPrincipalClock,
  nextWatchCheck,
  watchSitePolicy,
  watchSlowdown,
  watchStartAt,
  type WatchReleaseRule,
} from './watch-policy.js';
import { prepareGenericWatchSetup, refreshWatchBaseline, sameWatchAddress } from './watch-runtime.js';
import {
  APPROVAL_ACTION,
  boundsOf,
  countRegionWakesThisHour,
  deliverWatchNotices,
  detachBrowserWatchCards,
  excerpt,
  finishDetachedWatchCardWithdrawals,
  getBrowserWatch,
  insertWatchNotice,
  parseWatchBaseline,
  serializeWatchBaseline,
  watchConsentCookies,
  watchDigest,
  watchIgnoreText,
  watchRegionLocator,
  watchReleases,
  watchSubtractiveSelectors,
  type WatchBaselinePayload,
  type WatchBounds,
  type WatchOnMatch,
  type WatchRow,
} from './watch-state.js';
import {
  rejectedWatchMessage,
  renderWatchCard,
  watchCardTitle,
  watchCardWithdrawal,
  watchMessage,
  watchTermsOverMandate,
} from './watch-wording.js';
import { givenAddressStop } from './web-address.js';

interface WatchReleaseInput {
  readonly schedule: WatchReleaseRule['schedule'];
  readonly time: string;
  readonly wording: string;
  readonly timeZone?: string;
}

export interface WatchCreateInput extends Record<string, unknown> {
  readonly site: string;
  readonly on_match: WatchOnMatch;
  readonly venue?: { readonly id: string; readonly name: string };
  readonly party_size?: number;
  readonly windows: readonly { readonly start: string; readonly end: string }[];
  readonly financial?: { readonly currency: string; readonly max_total: string };
  readonly until: string;
  readonly release?: WatchReleaseInput;
  readonly region?: BrowserRef;
  readonly ignore_text: readonly string[];
  readonly subtractive_selectors: readonly string[];
}

export interface WatchRearmInput extends Record<string, unknown> {
  readonly watch_id: string;
  readonly region?: BrowserRef;
  readonly ignore_text?: readonly string[];
  readonly subtractive_selectors?: readonly string[];
}

function offsetInstant(value: unknown): string {
  const parsed = readIsoTime(value, 'required');
  if (!parsed) throw invalidArgs(watchMessage('times'));
  return parsed;
}

const RELEASE_FIELDS = ['wording', 'time', 'time_zone', 'days_ahead', 'day_of_month', 'months_ahead'];
const wholeBetween = (value: unknown, min: number, max: number): value is number =>
  Number.isSafeInteger(value) && Number(value) >= min && Number(value) <= max;

function validateRelease(raw: unknown): WatchReleaseInput {
  if (
    !isRecord(raw) ||
    Object.keys(raw).some((key) => !RELEASE_FIELDS.includes(key)) ||
    typeof raw.wording !== 'string' ||
    !raw.wording.trim() ||
    raw.wording.length > 500 ||
    typeof raw.time !== 'string' ||
    !/^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(raw.time)
  ) {
    throw invalidArgs(watchMessage('release'));
  }
  let schedule: WatchReleaseRule['schedule'];
  if (raw.day_of_month === undefined && raw.months_ahead === undefined && wholeBetween(raw.days_ahead, 0, 366)) {
    schedule = { kind: 'days_ahead', days: raw.days_ahead };
  } else if (
    raw.days_ahead === undefined &&
    wholeBetween(raw.day_of_month, 1, 31) &&
    wholeBetween(raw.months_ahead, 0, 12)
  ) {
    schedule = { kind: 'monthly', day: raw.day_of_month, monthsAhead: raw.months_ahead };
  } else {
    throw invalidArgs(watchMessage('release'));
  }
  const timeZone = typeof raw.time_zone === 'string' ? ianaTimezone(raw.time_zone) : undefined;
  if (raw.time_zone !== undefined && !timeZone) throw invalidArgs(watchMessage('releaseZone'));
  return { schedule, time: raw.time, wording: raw.wording.trim(), ...(timeZone ? { timeZone } : {}) };
}

function validateStringFilterList(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > 20) throw invalidArgs(watchMessage('filters'));
  const result: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') throw invalidArgs(watchMessage('filters'));
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > 120) throw invalidArgs(watchMessage('filters'));
    result.push(trimmed);
  }
  return result;
}

const CREATE_FIELDS: ReadonlySet<string> = new Set([
  'action',
  'requestId',
  'operation',
  'site',
  'on_match',
  'venue',
  'party_size',
  'windows',
  'financial',
  'until',
  'release',
  'region',
  'ignore_text',
  'subtractive_selectors',
  'budget_ms',
]);

export function validateWatchRequest(raw: Record<string, unknown>): WatchCreateInput {
  if (Object.keys(raw).some((key) => !CREATE_FIELDS.has(key))) {
    throw invalidArgs(watchMessage('unknownField'));
  }
  const onMatchRaw = raw.on_match ?? 'wake_to_confirm';
  if (onMatchRaw !== 'wake_to_confirm' && onMatchRaw !== 'wake_to_book') {
    throw invalidArgs(watchMessage('onMatch'));
  }
  if (typeof raw.site !== 'string' || !raw.site.trim() || raw.until === undefined) {
    throw invalidArgs(watchMessage('required'));
  }
  try {
    const parsedUrl = new URL(raw.site);
    if (parsedUrl.protocol !== 'https:' || !registrableSite(raw.site)) {
      throw new Error(watchMessage('https'));
    }
  } catch (error) {
    if (error instanceof Error) throw invalidArgs(watchMessage('site'));
    throw error;
  }

  let venue: { readonly id: string; readonly name: string } | undefined;
  if (raw.venue !== undefined) {
    if (
      !isRecord(raw.venue) ||
      typeof raw.venue.id !== 'string' ||
      !raw.venue.id.trim() ||
      typeof raw.venue.name !== 'string' ||
      !raw.venue.name.trim()
    ) {
      throw invalidArgs(watchMessage('required'));
    }
    venue = { id: raw.venue.id.trim(), name: raw.venue.name.trim() };
  }

  let partySize: number | undefined;
  if (raw.party_size !== undefined) {
    if (!Number.isSafeInteger(raw.party_size) || Number(raw.party_size) < 1) {
      throw invalidArgs(watchMessage('required'));
    }
    partySize = Number(raw.party_size);
  }

  let windows: Array<{ start: string; end: string }> = [];
  if (raw.windows !== undefined) {
    if (!Array.isArray(raw.windows)) throw invalidArgs(watchMessage('window'));
    windows = raw.windows.map((entry) => {
      if (!isRecord(entry)) throw invalidArgs(watchMessage('window'));
      const start = offsetInstant(entry.start);
      const end = offsetInstant(entry.end);
      if (start > end) throw invalidArgs(watchMessage('windowOrder'));
      return { start, end };
    });
  }

  let financial: { readonly currency: string; readonly max_total: string } | undefined;
  if (raw.financial !== undefined) {
    if (
      !isRecord(raw.financial) ||
      typeof raw.financial.currency !== 'string' ||
      !/^[A-Z]{3}$/u.test(raw.financial.currency) ||
      typeof raw.financial.max_total !== 'string' ||
      amountToMinor(raw.financial.max_total, raw.financial.currency) === undefined
    ) {
      throw invalidArgs(watchMessage('financial'));
    }
    financial = { currency: raw.financial.currency, max_total: raw.financial.max_total };
  }

  if (onMatchRaw === 'wake_to_book' && !financial) {
    throw invalidArgs(watchMessage('bookBoundsRequired'));
  }

  const until = offsetInstant(raw.until);
  if (until <= new Date().toISOString()) throw invalidArgs(watchMessage('deadline'));
  const release = raw.release === undefined ? undefined : validateRelease(raw.release);
  const region = raw.region === undefined ? undefined : readBrowserRef(raw.region, watchMessage('region'));
  const ignoreText = validateStringFilterList(raw.ignore_text);
  const subtractiveSelectors = validateStringFilterList(raw.subtractive_selectors);

  return {
    site: raw.site.trim(),
    on_match: onMatchRaw,
    ...(venue ? { venue } : {}),
    ...(partySize !== undefined ? { party_size: partySize } : {}),
    windows,
    ...(financial ? { financial } : {}),
    until,
    ...(release ? { release } : {}),
    ...(region ? { region } : {}),
    ignore_text: ignoreText,
    subtractive_selectors: subtractiveSelectors,
  };
}

const REARM_FIELDS: ReadonlySet<string> = new Set([
  'action',
  'requestId',
  'operation',
  'watch_id',
  'region',
  'ignore_text',
  'subtractive_selectors',
  'budget_ms',
]);

export function validateWatchRearmRequest(raw: Record<string, unknown>): WatchRearmInput {
  if (Object.keys(raw).some((key) => !REARM_FIELDS.has(key))) {
    throw invalidArgs(watchMessage('unknownField'));
  }
  if (typeof raw.watch_id !== 'string' || !raw.watch_id.trim()) {
    throw invalidArgs(watchMessage('rearm'));
  }
  const region = raw.region === undefined ? undefined : readBrowserRef(raw.region, watchMessage('region'));
  const ignoreText = raw.ignore_text === undefined ? undefined : validateStringFilterList(raw.ignore_text);
  const subtractiveSelectors =
    raw.subtractive_selectors === undefined ? undefined : validateStringFilterList(raw.subtractive_selectors);
  return {
    watch_id: raw.watch_id.trim(),
    ...(region ? { region } : {}),
    ...(ignoreText !== undefined ? { ignore_text: ignoreText } : {}),
    ...(subtractiveSelectors !== undefined ? { subtractive_selectors: subtractiveSelectors } : {}),
  };
}

function buildWatchBounds(input: WatchCreateInput, site: string): WatchBounds {
  const maxTotalMinor = input.financial
    ? amountToMinor(input.financial.max_total, input.financial.currency)!
    : undefined;
  return {
    site,
    ...(input.venue ? { venue: input.venue } : {}),
    ...(input.party_size !== undefined ? { partySize: input.party_size } : {}),
    windows: input.windows,
    ...(input.financial && maxTotalMinor !== undefined
      ? {
          financial: {
            freeOnly: maxTotalMinor === 0,
            currency: input.financial.currency,
            maxTotalMinor,
            maxDueNowMinor: maxTotalMinor,
          },
        }
      : {}),
    until: input.until,
  };
}

async function isErrandLiveForSession(
  errandId: string,
  expectedSessionId?: string,
): Promise<{ readonly live: boolean; readonly sourceAgentGroupId?: string }> {
  const db = getDb();
  if (await db.hasTable('gws_ea_browser_errands')) {
    const errand = await db.get<{
      browser_session_id: string | null;
      controller: string;
      source_agent_group_id: string;
    }>(
      'SELECT browser_session_id, controller, source_agent_group_id FROM gws_ea_browser_errands WHERE id = ?',
      errandId,
    );
    if (errand) {
      const live =
        errand.controller !== 'completed' &&
        errand.controller !== 'cancelled' &&
        (expectedSessionId === undefined || errand.browser_session_id === expectedSessionId);
      return { live, sourceAgentGroupId: errand.source_agent_group_id };
    }
  }
  return { live: false };
}

const watchSetupGuard = defineGuardedAction({
  action: 'gws_ea_browser.watch_setup',
  grantActionName: APPROVAL_ACTION,
  grantCoversRequest: (grant, input) => grant.payload === JSON.stringify(input.payload),
  async decide({ actor, payload }) {
    if (
      actor.kind !== 'agent' ||
      !actor.sessionId ||
      !(await browserAvailability()).available ||
      typeof payload.watchId !== 'string'
    ) {
      return DENY(watchMessage('live'));
    }
    const watch = await getBrowserWatch(payload.watchId);
    if (
      !watch ||
      !['awaiting_principal', 'armed'].includes(watch.status) ||
      Date.parse(boundsOf(watch).until) <= Date.now()
    ) {
      return DENY(watchMessage('unavailable'));
    }
    const owner = await isErrandLiveForSession(watch.job_id, actor.sessionId);
    if (!owner.live) return DENY(watchMessage('unavailable'));
    const principal = await principalApproverUserId();
    return principal ? HOLD(watchMessage('principalBounds'), principal) : DENY(noVerifiedPrincipalMessage());
  },
});

export async function createBrowserWatch(
  context: BrowserExecutionContext,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const input = validateWatchRequest(payload);
  const db = context.store.db;

  const id = `watch-${watchDigest(context.request.id)}`;
  const existing = await getBrowserWatch(id, db);
  if (existing) {
    return { status: existing.status, watch_id: existing.id, on_match: existing.on_match };
  }

  if (await blocksManagedLogins(input.site)) {
    return { status: 'refused', reason: 'blocked_address', message: watchMessage('siteBlocked') };
  }
  const urlAddressStop = await givenAddressStop(addressFields(input.site));
  if (urlAddressStop) {
    return { status: 'refused', reason: urlAddressStop, message: watchMessage('sitePersonalData') };
  }
  const urlPrivacyStop = await personalDataStop(db, context.job.id, [{ kind: 'navigate', url: input.site }], new Map());
  if (urlPrivacyStop) {
    return { status: 'refused', reason: 'personal_data', message: watchMessage('sitePersonalData') };
  }

  const site = registrableSite(input.site);
  if (!site) throw invalidArgs(watchMessage('site'));
  const bounds = buildWatchBounds(input, site);

  if (input.on_match === 'wake_to_book' && (await db.hasTable('gws_ea_browser_errands'))) {
    const errand = await new ErrandControlCoordinator(db).getErrand(context.job.id);
    if (errand) {
      if (errand.controller === 'completed' || errand.controller === 'cancelled') {
        throw invalidArgs(watchMessage('cannotArm'));
      }
      const mandate = parseErrandMandate(errand.mandate_json);
      if (mandate.spend.mode === 'none') {
        return { status: 'refused', reason: 'spend_forbidden', message: watchMessage('spendForbidden') };
      }
      const maxTotalMinor = bounds.financial?.maxTotalMinor ?? 0;
      const currency = bounds.financial?.currency ?? 'USD';
      const mainGroupId = await getMainAgentGroupId();
      if (mainGroupId && errand.source_agent_group_id !== mainGroupId && maxTotalMinor > 0) {
        return { status: 'refused', reason: 'spend_forbidden', message: watchMessage('spendForbidden') };
      }
      if (
        mandate.spend.mode === 'up_to' &&
        maxTotalMinor > 0 &&
        (currency !== mandate.spend.currency || maxTotalMinor > mandate.spend.maxMinor)
      ) {
        return watchTermsOverMandate(
          input.financial!.max_total,
          currency,
          formatMoney(mandate.spend.maxMinor, mandate.spend.currency),
          mandate.spend.currency,
        );
      }
    }
  }

  const releaseRule: WatchReleaseRule | undefined = input.release
    ? input.release.timeZone
      ? {
          schedule: input.release.schedule,
          time: input.release.time,
          timeZone: input.release.timeZone,
          wording: input.release.wording,
        }
      : undefined
    : undefined;
  if (input.release && !releaseRule) {
    return { status: 'refused', reason: 'release_zone_unknown' };
  }

  const prepared = await prepareGenericWatchSetup(context, {
    site,
    requestedUrl: input.site,
    ...(input.region ? { region: input.region } : {}),
    ignoreText: input.ignore_text,
    subtractiveSelectors: input.subtractive_selectors,
  });
  if (prepared.status === 'refused') return prepared;

  const baselinePayload: WatchBaselinePayload = {
    playwrightVersion: prepared.playwrightVersion,
    schemaOffer: prepared.schemaOffer,
    regionText: prepared.region?.text ?? null,
  };
  const at = new Date().toISOString();
  const initialStatus = input.on_match === 'wake_to_book' ? 'awaiting_principal' : 'armed';

  await db.transaction(async () => {
    const owner = await isErrandLiveForSession(context.job.id);
    if (!owner.live) {
      throw invalidArgs(watchMessage('cannotArm'));
    }
    await db.run(
      `INSERT INTO gws_ea_browser_watches (
         id, job_id, site, address, booking_parameters_json, bounds_json,
         on_match, playwright_version, ignore_text_json, subtractive_selectors_json, consent_cookies_json, rearm_count,
         release_json, region_json, region_baseline, region_marked_at,
         status, created_at, updated_at, next_check_at
       ) VALUES (?, ?, ?, ?, '{}', ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      context.job.id,
      site,
      prepared.address,
      JSON.stringify(bounds),
      input.on_match,
      prepared.playwrightVersion,
      JSON.stringify(input.ignore_text),
      JSON.stringify(input.subtractive_selectors),
      JSON.stringify(prepared.consentCookies),
      releaseRule ? JSON.stringify(releaseRule) : null,
      prepared.region ? JSON.stringify(prepared.region.locator) : null,
      serializeWatchBaseline(baselinePayload),
      prepared.region ? at : null,
      initialStatus,
      at,
      at,
      at,
    );
  });

  const marked = prepared.region ? { region: { untrusted: true, text: prepared.region.text } } : {};
  if (input.on_match === 'wake_to_confirm') {
    return {
      status: 'armed',
      watch_id: id,
      on_match: 'wake_to_confirm',
      schema_offer: prepared.schemaOffer,
      ...marked,
    };
  }

  const watch = (await getBrowserWatch(id, db))!;
  const approvalPayload = { watchId: id, jobId: watch.job_id, address: watch.address, bounds: boundsOf(watch) };
  const decision = await guard(watchSetupGuard, {
    actor: { kind: 'agent', agentGroupId: context.session.agent_group_id, sessionId: context.session.id },
    payload: approvalPayload,
  });
  if (decision.effect !== 'hold') {
    await db.run("UPDATE gws_ea_browser_watches SET status = 'cancelled', updated_at = ? WHERE id = ?", at, id);
    return { status: 'refused', reason: 'principal_unavailable' };
  }
  const clock = await loadPrincipalClock();
  const freeOnly = bounds.financial?.freeOnly ?? true;
  const title = watchCardTitle(freeOnly);
  const question = renderWatchCard(
    watch,
    releaseRule?.timeZone ?? clock(bounds.windows[0]?.start ?? bounds.until),
    clock,
  );
  const tooLong = cardQuestionTooLong(title, `${question}\n\n${ERRAND_PAYMENT_ORIGIN_LINE}`);
  const approvalId = tooLong
    ? null
    : await requestApproval({
        session: context.session,
        agentName: 'browser',
        action: APPROVAL_ACTION,
        payload: approvalPayload,
        title,
        question,
        approverUserId: decision.approverUserId,
        expiresAt: bounds.until,
        originLine: ERRAND_PAYMENT_ORIGIN_LINE,
      });
  if (approvalId) {
    const approval = await getPendingApproval(approvalId);
    await db.run(
      'UPDATE gws_ea_browser_watches SET approval_id = ?, approval_json = COALESCE(?, approval_json) WHERE id = ?',
      approvalId,
      approval ? JSON.stringify(approval) : null,
      id,
    );
  } else {
    await db.run(
      "UPDATE gws_ea_browser_watches SET status = 'cancelled', updated_at = ? WHERE id = ? AND status = 'awaiting_principal'",
      new Date().toISOString(),
      id,
    );
  }
  return {
    status: approvalId ? 'awaiting_principal' : 'refused',
    ...(tooLong ? { reason: 'card_too_long' } : {}),
    watch_id: id,
    on_match: 'wake_to_book',
    free_only: freeOnly,
    schema_offer: prepared.schemaOffer,
    ...(approvalId ? marked : {}),
  };
}

export async function rearmBrowserWatch(
  context: BrowserExecutionContext,
  rawPayload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const input = validateWatchRearmRequest(rawPayload);
  const db = context.store.db;
  const watch = await getBrowserWatch(input.watch_id, db);
  if (!watch || watch.job_id !== context.job.id) throw invalidArgs(watchMessage('belongs'));
  const rearmable = ['awaiting_principal', 'armed', 'checking', 'triggered', 'blocked'];
  if (!rearmable.includes(watch.status)) {
    return { status: watch.status, watch_id: watch.id };
  }

  const nextIgnoreText = input.ignore_text ?? watchIgnoreText(watch);
  const nextSubtractive = input.subtractive_selectors ?? watchSubtractiveSelectors(watch);
  const storedLocator = watchRegionLocator(watch);
  const storedCookies = watchConsentCookies(watch);

  const refreshed = input.region
    ? await prepareGenericWatchSetup(context, {
        site: watch.site,
        requestedUrl: watch.address,
        ...(watch.on_match === 'wake_to_book' ? { pinnedAddress: watch.address } : {}),
        region: input.region,
        ignoreText: nextIgnoreText,
        subtractiveSelectors: nextSubtractive,
      })
    : await refreshWatchBaseline(context, {
        site: watch.site,
        address: watch.address,
        ...(watch.on_match === 'wake_to_book' ? { pinnedAddress: watch.address } : {}),
        ...(storedLocator ? { region: storedLocator } : {}),
        consentCookies: storedCookies,
        ignoreText: nextIgnoreText,
        subtractiveSelectors: nextSubtractive,
      });

  if (refreshed.status === 'refused') {
    return { ...refreshed, watch_id: watch.id };
  }
  if (watch.on_match === 'wake_to_book' && !sameWatchAddress(watch.address, refreshed.address)) {
    return {
      status: 'refused',
      reason: 'address_changed',
      watch_id: watch.id,
      message: watchMessage('addressChanged'),
    };
  }

  const now = Date.now();
  const at = new Date(now).toISOString();
  const nextRearmCount = watch.rearm_count + 1;
  const bounds = boundsOf(watch);
  const arrival =
    bounds.windows.length > 0 ? Math.min(...bounds.windows.map((w) => Date.parse(w.start))) : Date.parse(bounds.until);
  const plan = nextWatchCheck(watchSitePolicy(watch.site), {
    now,
    arrival,
    releases: watchReleases(watch),
    previous: null,
    slowdown: watchSlowdown(nextRearmCount),
  });
  const nextCheckAt = new Date(plan.at).toISOString();
  const nextStatus = watch.status === 'awaiting_principal' ? 'awaiting_principal' : 'armed';
  const baselinePayload: WatchBaselinePayload = {
    playwrightVersion: refreshed.playwrightVersion,
    schemaOffer: refreshed.schemaOffer,
    regionText: refreshed.region?.text ?? null,
  };

  const updated = await db.run(
    `UPDATE gws_ea_browser_watches
     SET address = ?,
         region_json = ?,
         region_baseline = ?,
         playwright_version = ?,
         ignore_text_json = ?,
         subtractive_selectors_json = ?,
         consent_cookies_json = ?,
         rearm_count = ?,
         region_marked_at = ?,
         region_missing_since = NULL,
         pending_request_id = NULL,
         status = ?,
         next_check_at = ?,
         updated_at = ?
     WHERE id = ? AND status = ?`,
    watch.on_match === 'wake_to_book' ? watch.address : refreshed.address,
    refreshed.region ? JSON.stringify(refreshed.region.locator) : watch.region_json,
    serializeWatchBaseline(baselinePayload),
    refreshed.playwrightVersion,
    JSON.stringify(nextIgnoreText),
    JSON.stringify(nextSubtractive),
    JSON.stringify(refreshed.consentCookies),
    nextRearmCount,
    refreshed.region ? at : watch.region_marked_at,
    nextStatus,
    nextCheckAt,
    at,
    watch.id,
    watch.status,
  );
  if (!updated.changes) {
    const current = await getBrowserWatch(watch.id, db);
    return { status: current?.status ?? 'cancelled', watch_id: watch.id };
  }
  return {
    status: nextStatus,
    watch_id: watch.id,
    rearm_count: nextRearmCount,
    next_check_at: nextCheckAt,
    schema_offer: refreshed.schemaOffer,
    ...(refreshed.region ? { region: { untrusted: true, text: refreshed.region.text } } : {}),
  };
}

registerApprovalHandler(
  APPROVAL_ACTION,
  async ({ session, payload, approval, userId }) => {
    if (
      typeof payload.watchId !== 'string' ||
      !(await isVerifiedPrincipalUser(userId)) ||
      approval.approver_user_id !== userId
    ) {
      return;
    }
    const decision = await guard(watchSetupGuard, {
      actor: { kind: 'agent', agentGroupId: session.agent_group_id, sessionId: session.id },
      payload,
      grant: approval,
    });
    if (decision.effect !== 'allow') return;
    const clock = await loadPrincipalClock();
    await getDb().transaction(async () => {
      const watch = await getBrowserWatch(String(payload.watchId));
      if (
        !watch ||
        (watch.approval_id !== null && watch.approval_id !== approval.approval_id) ||
        JSON.stringify(payload.bounds) !== JSON.stringify(boundsOf(watch)) ||
        (typeof payload.address === 'string' && !sameWatchAddress(payload.address, watch.address)) ||
        Date.parse(boundsOf(watch).until) <= Date.now()
      ) {
        return;
      }
      const owner = await isErrandLiveForSession(watch.job_id);
      if (!owner.live) return;
      const now = Date.now();
      const nextAt = new Date(
        watchStartAt(watchSitePolicy(watch.site), now, watchReleases(watch), clock),
      ).toISOString();
      const nowIso = new Date(now).toISOString();
      await getDb().run(
        `UPDATE gws_ea_browser_watches
         SET status = 'armed', approval_id = ?, approval_json = ?, approval_finished_at = COALESCE(approval_finished_at, ?), next_check_at = ?, updated_at = ?
         WHERE id = ? AND status IN ('awaiting_principal','armed')`,
        approval.approval_id,
        JSON.stringify(approval),
        nowIso,
        nextAt,
        nowIso,
        watch.id,
      );
    });
  },
  {
    restartSafe: true,
    rejectionNote: () => null,
    finalizeRejection: settleWatchOutcome,
  },
);

async function settleWatchOutcome({ approval, outcome, reason }: ApprovalResolvedEvent): Promise<void> {
  if (approval.action !== APPROVAL_ACTION || outcome === 'approve') return;
  const payload = JSON.parse(approval.payload) as { watchId?: unknown; jobId?: unknown };
  if (typeof payload.watchId !== 'string') return;
  const watchId = payload.watchId;
  const db = getDb();
  const delegators =
    outcome === 'reject'
      ? await browserDelegators().catch((error: unknown) => {
          log.warn('watch-delegator-read-failed', { error });
          return [];
        })
      : [];
  await db.transaction(async () => {
    const watch = await getBrowserWatch(watchId, db);
    const status = outcome === 'expired' ? 'expired' : 'cancelled';
    if (
      !watch ||
      watch.job_id !== payload.jobId ||
      (watch.approval_id !== null && watch.approval_id !== approval.approval_id) ||
      (watch.status !== 'awaiting_principal' && watch.status !== status)
    ) {
      return;
    }
    const at = new Date().toISOString();
    await db.run(
      'UPDATE gws_ea_browser_watches SET status = ?, approval_finished_at = COALESCE(approval_finished_at, ?), updated_at = ? WHERE id = ?',
      status,
      at,
      at,
      watch.id,
    );
    if (outcome === 'reject') {
      const owner = await isErrandLiveForSession(watch.job_id);
      const delegator = delegators.find((entry) => entry.agentGroupId === owner.sourceAgentGroupId);
      await insertWatchNotice(db, watch, 'rejected', 'rejected', {
        message: rejectedWatchMessage(delegator?.name, reason),
      });
    }
  });
  if (outcome === 'reject') await deliverWatchNotices(db);
}

registerApprovalResolvedHandler(async (event) => {
  if (event.outcome !== 'reject') await settleWatchOutcome(event);
});

async function listErrandWatches(context: BrowserExecutionContext): Promise<Record<string, unknown>> {
  const watches = await context.store.db.all<WatchRow>(
    'SELECT * FROM gws_ea_browser_watches WHERE job_id = ? ORDER BY created_at, id',
    context.job.id,
  );
  const clock = await loadPrincipalClock();
  const now = Date.now();
  const wakeCounts = await countRegionWakesThisHour(
    context.store.db,
    watches.filter((watch) => watch.region_json !== null).map((watch) => watch.id),
    now,
  );
  const listed: Array<Record<string, unknown>> = [];
  for (const watch of watches) {
    const baseline = parseWatchBaseline(watch);
    listed.push({
      id: watch.id,
      status: watch.status,
      on_match: watch.on_match,
      site: watch.site,
      address: watch.address,
      bounds: boundsOf(watch),
      release: watch.release_json ? (JSON.parse(watch.release_json) as WatchReleaseRule) : null,
      playwright_version: watch.playwright_version,
      rearm_count: watch.rearm_count,
      ignore_text: watchIgnoreText(watch),
      subtractive_selectors: watchSubtractiveSelectors(watch),
      schema_offer: baseline?.schemaOffer ?? null,
      next_check_at:
        watch.status === 'armed'
          ? new Date(
              watchStartAt(
                watchSitePolicy(watch.site),
                Math.max(Date.parse(watch.next_check_at), now),
                watchReleases(watch),
                clock,
              ),
            ).toISOString()
          : watch.next_check_at,
      region: watch.region_json
        ? {
            marked_at: watch.region_marked_at,
            missing_since: watch.region_missing_since,
            wakes_this_hour: wakeCounts.get(watch.id) ?? 0,
            baseline: { untrusted: true, text: excerpt(baseline?.regionText ?? '') },
          }
        : null,
    });
  }
  return { watches: listed };
}

export async function applyPrincipalWatchAction(input: {
  readonly errandId: string;
  readonly watchId: string;
  readonly op: 'pause' | 'cancel' | 'rearm';
  readonly db?: DbDriver;
}): Promise<
  | { readonly ok: true; readonly watchId: string; readonly status: string }
  | { readonly ok: false; readonly reason: string }
> {
  const db = input.db ?? getDb();
  const watch = await getBrowserWatch(input.watchId, db);
  if (!watch || watch.job_id !== input.errandId) return { ok: false, reason: 'not_found' };
  if (watch.status === 'booking') return { ok: false, reason: 'booking_in_progress' };
  const at = new Date().toISOString();
  if (input.op === 'cancel') {
    const withdrawn = await db.transaction(() => detachBrowserWatchCards(watch.job_id, 'cancelled', watch.id, db));
    await finishDetachedWatchCardWithdrawals(db, withdrawn, watchCardWithdrawal(), 'withdrawn', {
      ignoreWithdrawalErrors: true,
    });
    return { ok: true, watchId: watch.id, status: 'cancelled' };
  }
  if (input.op === 'pause') {
    if (watch.status !== 'armed' && watch.status !== 'checking' && watch.status !== 'triggered') {
      return { ok: false, reason: 'invalid_state' };
    }
    const updated = await db.run(
      "UPDATE gws_ea_browser_watches SET status = 'blocked', pending_request_id = NULL, updated_at = ? WHERE id = ? AND job_id = ? AND status IN ('armed','checking','triggered')",
      at,
      watch.id,
      input.errandId,
    );
    if (!updated.changes) return { ok: false, reason: 'invalid_state' };
    return { ok: true, watchId: watch.id, status: 'blocked' };
  }
  if (watch.status !== 'blocked') return { ok: false, reason: 'invalid_state' };
  if (watch.on_match === 'wake_to_book' && (!watch.approval_id || !watch.approval_finished_at)) {
    return { ok: false, reason: 'approval_required' };
  }
  const clock = await loadPrincipalClock();
  const nextAt = new Date(
    watchStartAt(watchSitePolicy(watch.site), Date.now(), watchReleases(watch), clock),
  ).toISOString();
  const updated = await db.run(
    "UPDATE gws_ea_browser_watches SET status = 'armed', pending_request_id = NULL, next_check_at = ?, updated_at = ? WHERE id = ? AND job_id = ? AND status = 'blocked'",
    nextAt,
    at,
    watch.id,
    input.errandId,
  );
  if (!updated.changes) return { ok: false, reason: 'invalid_state' };
  return { ok: true, watchId: watch.id, status: 'armed' };
}

async function cancelErrandWatch(context: BrowserExecutionContext, watchId: string): Promise<Record<string, unknown>> {
  const watch = await getBrowserWatch(watchId, context.store.db);
  if (!watch || watch.job_id !== context.job.id) throw invalidArgs(watchMessage('belongs'));
  if (watch.status === 'booking') return { status: 'in_progress', watch_id: watch.id };
  const withdrawn = await context.store.db.transaction(() =>
    detachBrowserWatchCards(watch.job_id, 'cancelled', watch.id, context.store.db),
  );
  await finishDetachedWatchCardWithdrawals(context.store.db, withdrawn, watchCardWithdrawal());
  return { status: 'cancelled', watch_id: watch.id };
}

export const watchPageAction: BrowserQueuedAction = {
  validate(content) {
    const operation = content.operation;
    if (operation === 'list') return { operation: 'list' };
    if (operation === 'cancel') {
      if (typeof content.watch_id !== 'string' || !content.watch_id.trim()) throw invalidArgs(watchMessage('watchId'));
      return { operation: 'cancel', watch_id: content.watch_id.trim() };
    }
    if (operation === 'rearm') return { operation: 'rearm', ...validateWatchRearmRequest(content) };
    if (operation === 'create') {
      const rest = Object.fromEntries(
        Object.entries(content).filter(([key]) => !['operation', 'action', 'requestId', 'budget_ms'].includes(key)),
      );
      validateWatchRequest(rest);
      return { operation: 'create', ...rest };
    }
    throw invalidArgs(watchMessage('operation'));
  },
  async execute(context, payload) {
    if (payload.operation === 'list') return listErrandWatches(context);
    if (payload.operation === 'cancel') return cancelErrandWatch(context, String(payload.watch_id));
    const result =
      payload.operation === 'rearm'
        ? await rearmBrowserWatch(context, payload)
        : await createBrowserWatch(
            context,
            Object.fromEntries(Object.entries(payload).filter(([key]) => key !== 'operation')),
          );
    return result.region
      ? {
          ...result,
          observation: await observePage(await context.page(), context.assertActive, {
            remaining: context.remaining,
            signal: context.signal,
          }),
        }
      : result;
  },
};
