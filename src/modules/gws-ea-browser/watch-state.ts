import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';

import { getDb } from '../../db/connection.js';
import type { DbDriver } from '../../db/driver.js';
import { isUniqueViolation } from '../../db/errors.js';
import { getSession } from '../../db/sessions.js';
import { isRecord } from '../../gws-ea/validation.js';
import { log } from '../../log.js';
import { requestWake } from '../../request-wake.js';
import type { PendingApproval } from '../../types.js';
import { detachApproval, finishApprovalWithdrawal } from '../approvals/index.js';
import { findPrincipalCalendarConflicts, type CalendarConflictResult } from '../gws-ea-meetings/calendar-facts.js';
import { sendPrincipalNotice } from '../gws-ea-notices/index.js';
import { ErrandControlCoordinator, type BrowserErrandRow } from './errands.js';
import { writeBrowserNotice } from './notices.js';
import type { BrowserQueue } from './queue.js';
import {
  WATCH_HOURLY_WAKES,
  WATCH_REGION_TEXT_LIMIT,
  releaseInstants,
  watchSlowdown,
  type WatchReleaseRule,
} from './watch-policy.js';
import { legacyWatchRetiredNoticeText, watchAvailabilityAlertText } from './watch-wording.js';

export type WatchOnMatch = 'wake_to_confirm' | 'wake_to_book';

export type WatchStatus =
  | 'awaiting_principal'
  | 'armed'
  | 'checking'
  | 'triggered'
  | 'preparing'
  | 'booking'
  | 'booked'
  | 'expired'
  | 'cancelled'
  | 'blocked'
  | 'outcome_unknown';

export interface WatchFinancialBounds {
  readonly freeOnly: boolean;
  readonly currency: string;
  readonly maxTotalMinor: number;
  readonly maxDueNowMinor: number;
}

export interface WatchBounds {
  readonly site: string;
  readonly venue?: { readonly id: string; readonly name: string };
  readonly partySize?: number;
  readonly windows: readonly { readonly start: string; readonly end: string }[];
  readonly financial?: WatchFinancialBounds;
  readonly until: string;
}

export interface WatchRegionStep {
  readonly role: string;
  readonly name?: string;
  readonly nth: number;
}

export interface WatchRegionLocator {
  readonly frameUrl: string;
  readonly role: string;
  readonly name?: string;
  readonly nth: number;
  readonly landmarks: readonly WatchRegionStep[];
}

export interface WatchConsentCookie {
  readonly name: string;
  readonly value: string;
  readonly domain: string;
  readonly path: string;
  readonly expires: number;
  readonly secure: boolean;
  readonly sameSite: 'Strict' | 'Lax' | 'None';
}

export interface StructuredOfferSnapshot {
  readonly availability: string | null;
  readonly price: string | null;
  readonly currency: string | null;
  readonly url: string | null;
}

export interface WatchBaselinePayload {
  readonly playwrightVersion: string;
  readonly schemaOffer: StructuredOfferSnapshot | null;
  readonly regionText: string | null;
}

export interface WatchRow {
  readonly id: string;
  readonly job_id: string;
  readonly site: string;
  readonly address: string;
  readonly bounds_json: string;
  readonly on_match: WatchOnMatch;
  readonly playwright_version: string | null;
  readonly ignore_text_json: string;
  readonly subtractive_selectors_json: string;
  readonly consent_cookies_json: string;
  readonly rearm_count: number;
  readonly approval_id: string | null;
  readonly approval_json: string | null;
  readonly approval_finished_at: string | null;
  readonly authority_id: string | null;
  readonly status: WatchStatus;
  readonly pending_request_id: string | null;
  readonly release_json: string | null;
  readonly region_json: string | null;
  readonly region_baseline: string | null;
  readonly region_marked_at: string | null;
  readonly region_missing_since: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly next_check_at: string;
}

export interface WatchAlertEvent {
  readonly errandId: string;
  readonly watchId: string;
  readonly site: string;
  readonly summary: string;
  readonly detectedAt: string;
}

export type WatchAlertHook = (alert: WatchAlertEvent) => void;

export const APPROVAL_ACTION = 'browser_watch_setup';

let cachedPlaywrightVersion: string | undefined;
let playwrightVersionOverride: string | undefined;
let watchAlertHook: WatchAlertHook | undefined;

export function configurePlaywrightVersionForTests(version: string | undefined): void {
  playwrightVersionOverride = version;
}

export function configureWatchAlertHook(hook: WatchAlertHook | undefined): void {
  watchAlertHook = hook;
}

export function currentPlaywrightVersion(): string {
  if (playwrightVersionOverride) return playwrightVersionOverride;
  if (!cachedPlaywrightVersion) {
    try {
      const req = createRequire(import.meta.url);
      const pkgPath = req.resolve('playwright-core/package.json');
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string };
      cachedPlaywrightVersion = typeof pkg.version === 'string' && pkg.version ? pkg.version : 'unknown';
      // eslint-disable-next-line no-catch-all/no-catch-all -- fallback string avoids crashing watch polls if package metadata is absent
    } catch {
      cachedPlaywrightVersion = 'unknown';
    }
  }
  return cachedPlaywrightVersion;
}

export const watchDigest = (text: string): string => createHash('sha256').update(text).digest('hex');

export const boundsOf = (watch: Pick<WatchRow, 'bounds_json'>): WatchBounds =>
  JSON.parse(watch.bounds_json) as WatchBounds;

function parseNonEmptyStringArray(raw: string | null): readonly string[] {
  try {
    const parsed: unknown = JSON.parse(raw || '[]');
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string' && item.length > 0)
      : [];
  } catch (error) {
    if (error instanceof SyntaxError) return [];
    throw error;
  }
}

export const watchIgnoreText = (watch: Pick<WatchRow, 'ignore_text_json'>): readonly string[] =>
  parseNonEmptyStringArray(watch.ignore_text_json);

export const watchSubtractiveSelectors = (watch: Pick<WatchRow, 'subtractive_selectors_json'>): readonly string[] =>
  parseNonEmptyStringArray(watch.subtractive_selectors_json);

export function watchConsentCookies(watch: Pick<WatchRow, 'consent_cookies_json'>): readonly WatchConsentCookie[] {
  try {
    const parsed: unknown = JSON.parse(watch.consent_cookies_json || '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (entry): entry is WatchConsentCookie =>
        isRecord(entry) &&
        typeof entry.name === 'string' &&
        typeof entry.value === 'string' &&
        typeof entry.domain === 'string' &&
        typeof entry.path === 'string' &&
        typeof entry.expires === 'number' &&
        typeof entry.secure === 'boolean' &&
        (entry.sameSite === 'Strict' || entry.sameSite === 'Lax' || entry.sameSite === 'None'),
    );
  } catch (error) {
    if (error instanceof SyntaxError) return [];
    throw error;
  }
}

export function watchRegionLocator(watch: Pick<WatchRow, 'region_json'>): WatchRegionLocator | undefined {
  if (!watch.region_json) return undefined;
  try {
    const parsed: unknown = JSON.parse(watch.region_json);
    if (
      !isRecord(parsed) ||
      typeof parsed.frameUrl !== 'string' ||
      typeof parsed.role !== 'string' ||
      typeof parsed.nth !== 'number' ||
      !Array.isArray(parsed.landmarks)
    ) {
      return undefined;
    }
    return parsed as unknown as WatchRegionLocator;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

export function parseWatchBaseline(
  watch: Pick<WatchRow, 'region_baseline' | 'playwright_version'>,
): WatchBaselinePayload | undefined {
  if (!watch.region_baseline) return undefined;
  try {
    const parsed: unknown = JSON.parse(watch.region_baseline);
    if (isRecord(parsed) && typeof parsed.playwrightVersion === 'string') {
      return {
        playwrightVersion: parsed.playwrightVersion,
        schemaOffer: isRecord(parsed.schemaOffer)
          ? {
              availability:
                typeof parsed.schemaOffer.availability === 'string' ? parsed.schemaOffer.availability : null,
              price: typeof parsed.schemaOffer.price === 'string' ? parsed.schemaOffer.price : null,
              currency: typeof parsed.schemaOffer.currency === 'string' ? parsed.schemaOffer.currency : null,
              url: typeof parsed.schemaOffer.url === 'string' ? parsed.schemaOffer.url : null,
            }
          : null,
        regionText: typeof parsed.regionText === 'string' ? parsed.regionText : null,
      };
    }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  return {
    playwrightVersion: watch.playwright_version ?? currentPlaywrightVersion(),
    schemaOffer: null,
    regionText: watch.region_baseline,
  };
}

export function serializeWatchBaseline(baseline: WatchBaselinePayload): string {
  return JSON.stringify(baseline);
}

export const getBrowserWatch = (id: string, db: DbDriver = getDb()): Promise<WatchRow | undefined> =>
  db.get<WatchRow>('SELECT * FROM gws_ea_browser_watches WHERE id = ?', id);

export function watchReleases(watch: WatchRow): number[] {
  if (!watch.release_json) return [];
  const bounds = boundsOf(watch);
  if (bounds.windows.length === 0) return [];
  return releaseInstants(
    JSON.parse(watch.release_json) as WatchReleaseRule,
    bounds.windows,
    Date.parse(watch.created_at),
    Date.parse(bounds.until),
  );
}

export const excerpt = (text: string): string =>
  text.length > WATCH_REGION_TEXT_LIMIT ? `${text.slice(0, WATCH_REGION_TEXT_LIMIT)}…` : text;

export async function insertWatchNotice(
  db: DbDriver,
  watch: WatchRow,
  status: string,
  eventKey: string,
  details: Record<string, unknown> = {},
): Promise<void> {
  await db.run(
    `INSERT INTO gws_ea_browser_watch_notices(watch_id,event_key,outcome_json,created_at) VALUES(?,?,?,?) ON CONFLICT(watch_id,event_key) DO NOTHING`,
    watch.id,
    eventKey,
    JSON.stringify({
      type: 'browser_watch_outcome',
      job: watch.job_id,
      errand_id: watch.job_id,
      watch_id: watch.id,
      on_match: watch.on_match,
      status,
      ...details,
    }),
    new Date().toISOString(),
  );
}

export async function emitWatchNotice(
  watch: WatchRow,
  status: string,
  eventKey: string,
  details: Record<string, unknown> = {},
): Promise<void> {
  const db = getDb();
  await insertWatchNotice(db, watch, status, eventKey, details);
  await deliverWatchNotices(db);
}

const WAKE_EVENT = /^(?:change|triggered|region_missing):/u;
export async function regionWakesThisHour(db: DbDriver, watchId: string, now: number): Promise<number[]> {
  const notices = await db.all<{ event_key: string; created_at: string }>(
    'SELECT event_key,created_at FROM gws_ea_browser_watch_notices WHERE watch_id = ? AND created_at > ?',
    watchId,
    new Date(now - 3_600_000).toISOString(),
  );
  return notices.filter((notice) => WAKE_EVENT.test(notice.event_key)).map((notice) => Date.parse(notice.created_at));
}

export async function countRegionWakesThisHour(
  db: DbDriver,
  watchIds: readonly string[],
  now: number,
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  if (watchIds.length === 0) return counts;
  const placeholders = watchIds.map(() => '?').join(',');
  const rows = await db.all<{ watch_id: string; event_key: string }>(
    `SELECT watch_id, event_key FROM gws_ea_browser_watch_notices WHERE watch_id IN (${placeholders}) AND created_at > ?`,
    ...watchIds,
    new Date(now - 3_600_000).toISOString(),
  );
  for (const row of rows) {
    if (WAKE_EVENT.test(row.event_key)) {
      counts.set(row.watch_id, (counts.get(row.watch_id) ?? 0) + 1);
    }
  }
  return counts;
}

export async function watchTriggerSlowdown(db: DbDriver, watches: readonly WatchRow[]): Promise<number> {
  if (watches.length === 0) return 1;
  const wakeCounts = await countRegionWakesThisHour(
    db,
    watches.map((watch) => watch.id),
    Date.now(),
  );
  let slowdown = Infinity;
  for (const watch of watches) {
    const effective = Math.max(wakeCounts.get(watch.id) ?? 0, watch.rearm_count);
    slowdown = Math.min(slowdown, watchSlowdown(effective));
  }
  return Number.isFinite(slowdown) ? slowdown : 1;
}

export type GenericWatchCheckRead =
  | {
      readonly status: 'checked';
      readonly playwrightVersion: string;
      readonly schemaOffer: StructuredOfferSnapshot | null;
      readonly regionText: string | null;
      readonly regionMissingReason?: 'region_not_found' | 'route_changed';
    }
  | { readonly status: 'blocked' | 'failed' | 'site_busy'; readonly reason?: string };

function sameOffer(left: StructuredOfferSnapshot | null, right: StructuredOfferSnapshot | null): boolean {
  return (
    (left?.availability ?? null) === (right?.availability ?? null) &&
    (left?.price ?? null) === (right?.price ?? null) &&
    (left?.currency ?? null) === (right?.currency ?? null) &&
    (left?.url ?? null) === (right?.url ?? null)
  );
}

function isPrincipalControlledOrFrozen(errand: BrowserErrandRow): boolean {
  return (
    errand.controller === 'principal' ||
    errand.controller === 'principal_claiming' ||
    errand.controller === 'principal_frozen' ||
    errand.controller === 'principal_paused' ||
    errand.controller === 'principal_interrupted'
  );
}

export async function checkWatchWindowsCalendar(
  bounds: WatchBounds,
  calendar: (start: string, end: string) => Promise<CalendarConflictResult> = findPrincipalCalendarConflicts,
): Promise<'free' | 'calendar_conflict' | 'calendar_unavailable'> {
  if (bounds.windows.length === 0) return 'free';
  let anyFree = false;
  let sawConflict = false;
  for (const window of bounds.windows) {
    try {
      const result = await calendar(window.start, window.end);
      if (result.conflicts.length === 0 && !result.conflicts_not_listed) {
        anyFree = true;
      } else {
        sawConflict = true;
      }
      // eslint-disable-next-line no-catch-all/no-catch-all -- calendar lookup failure fails closed as calendar_unavailable
    } catch {
      return 'calendar_unavailable';
    }
  }
  if (anyFree) return 'free';
  return sawConflict ? 'calendar_conflict' : 'free';
}

export interface RecordWatchCheckOptions {
  readonly calendar?: (start: string, end: string) => Promise<CalendarConflictResult>;
  readonly notifyPrincipal?: (text: string, eventId: string) => Promise<void>;
}

export type RecordWatchCheckOutcome =
  | 'unchanged'
  | 'recaptured_playwright_upgrade'
  | 'triggered'
  | 'principal_alerted'
  | 'calendar_conflict'
  | 'calendar_unavailable'
  | 'region_missing'
  | 'capped'
  | 'skipped';

export async function recordGenericWatchCheck(
  db: DbDriver,
  watch: WatchRow,
  checkId: string,
  read: Extract<GenericWatchCheckRead, { readonly status: 'checked' }>,
  options: RecordWatchCheckOptions = {},
): Promise<RecordWatchCheckOutcome> {
  const now = Date.now();
  const at = new Date(now).toISOString();
  const current = await getBrowserWatch(watch.id, db);
  if (!current || current.status !== 'checking' || current.pending_request_id !== checkId) {
    return 'skipped';
  }

  const stored = parseWatchBaseline(current);
  const storedVersion = stored?.playwrightVersion ?? current.playwright_version;
  const nextBaseline: WatchBaselinePayload = {
    playwrightVersion: read.playwrightVersion,
    schemaOffer: read.schemaOffer,
    regionText: read.regionText,
  };

  if (storedVersion && storedVersion !== read.playwrightVersion && !read.regionMissingReason) {
    await db.run(
      `UPDATE gws_ea_browser_watches
       SET playwright_version = ?, region_baseline = ?, region_missing_since = NULL, updated_at = ?
       WHERE id = ? AND status = 'checking' AND pending_request_id = ?`,
      read.playwrightVersion,
      serializeWatchBaseline(nextBaseline),
      at,
      current.id,
      checkId,
    );
    return 'recaptured_playwright_upgrade';
  }

  if (current.region_json && read.regionMissingReason) {
    if (!current.region_missing_since) {
      await db.run(
        'UPDATE gws_ea_browser_watches SET region_missing_since = ?, updated_at = ? WHERE id = ?',
        at,
        at,
        current.id,
      );
      return 'region_missing';
    }
    const capped = (await regionWakesThisHour(db, current.id, now)).length >= WATCH_HOURLY_WAKES;
    if (!capped) {
      await insertWatchNotice(
        db,
        current,
        'region_missing',
        `region_missing:${watchDigest(`${current.region_marked_at ?? ''}\0${current.region_missing_since}`)}`,
        { reason: read.regionMissingReason },
      );
    }
    return capped ? 'capped' : 'region_missing';
  }

  if (current.region_missing_since) {
    await db.run('UPDATE gws_ea_browser_watches SET region_missing_since = NULL WHERE id = ?', current.id);
  }

  const schemaChanged = !sameOffer(stored?.schemaOffer ?? null, read.schemaOffer);
  const regionChanged =
    current.region_json !== null && read.regionText !== null && read.regionText !== (stored?.regionText ?? null);

  if (!schemaChanged && !regionChanged) {
    return 'unchanged';
  }

  const capped = (await regionWakesThisHour(db, current.id, now)).length >= WATCH_HOURLY_WAKES;
  if (capped) return 'capped';

  const bounds = boundsOf(current);
  if (bounds.windows.length > 0) {
    const calStatus = await checkWatchWindowsCalendar(bounds, options.calendar);
    if (calStatus !== 'free') {
      await insertWatchNotice(db, current, calStatus, `${calStatus}:${checkId}`, {
        schema_offer: read.schemaOffer,
      });
      return calStatus;
    }
  }

  const coordinator = new ErrandControlCoordinator(db);
  const errand = await coordinator.getErrand(current.job_id);
  if (!errand) return 'skipped';

  const changeKind = schemaChanged ? 'schema_org_offer' : 'region_text';
  const summary = schemaChanged
    ? `Availability changed on ${current.site}: ${read.schemaOffer?.availability ?? 'updated'}${read.schemaOffer?.price ? ` (${read.schemaOffer.price} ${read.schemaOffer.currency ?? ''})`.trimEnd() : ''}`
    : `Watched page region changed on ${current.site}`;

  if (isPrincipalControlledOrFrozen(errand) || errand.effect_state === 'unknown') {
    await db.run(
      `UPDATE gws_ea_browser_watches
       SET region_baseline = ?, playwright_version = ?, updated_at = ?
       WHERE id = ? AND status = 'checking' AND pending_request_id = ?`,
      serializeWatchBaseline(nextBaseline),
      read.playwrightVersion,
      at,
      current.id,
      checkId,
    );
    await coordinator
      .recordWatchAlertEvent(
        errand.id,
        errand.control_epoch,
        {
          watch_id: current.id,
          site: current.site,
          change_kind: changeKind,
          summary,
          schema_offer: read.schemaOffer,
        },
        new Date(at),
      )
      .catch((error: unknown) => {
        log.warn('Failed to persist watch availability alert event', {
          errandId: errand.id,
          watchId: current.id,
          error: error instanceof Error ? error.message : String(error),
        });
      });

    watchAlertHook?.({
      errandId: errand.id,
      watchId: current.id,
      site: current.site,
      summary,
      detectedAt: at,
    });
    const alertText = watchAvailabilityAlertText(current.site, summary);
    const notify =
      options.notifyPrincipal ??
      ((text: string, eventId: string) => sendPrincipalNotice(text, eventId).then(() => undefined));
    await notify(alertText, `watch-alert-${current.id}-${checkId}`).catch((error: unknown) => {
      log.warn('Failed to send principal chat alert for watch match during takeover', {
        errandId: errand.id,
        watchId: current.id,
        error: error instanceof Error ? error.message : String(error),
      });
    });
    return 'principal_alerted';
  }

  const admitted = await coordinator.admit({
    errandId: errand.id,
    expectedEpoch: errand.control_epoch,
    actor: 'agent',
    effect: 'observe',
  });
  if (!admitted.admitted) {
    return 'skipped';
  }

  const transitioned = await db.transaction(async () => {
    const moved = await db.run(
      `UPDATE gws_ea_browser_watches
       SET status = 'triggered',
           pending_request_id = NULL,
           region_baseline = ?,
           playwright_version = ?,
           region_missing_since = NULL,
           updated_at = ?
       WHERE id = ? AND status = 'checking' AND pending_request_id = ?`,
      serializeWatchBaseline(nextBaseline),
      read.playwrightVersion,
      at,
      current.id,
      checkId,
    );
    if (!moved.changes) return false;
    await insertWatchNotice(db, current, 'triggered', `triggered:${checkId}`, {
      change_kind: changeKind,
      site: current.site,
      address: current.address,
      schema_offer: read.schemaOffer,
      ...(regionChanged
        ? {
            region: {
              untrusted: true,
              before: excerpt(stored?.regionText ?? ''),
              after: excerpt(read.regionText ?? ''),
            },
          }
        : {}),
      approved_bounds: bounds,
    });
    return true;
  });
  return transitioned ? 'triggered' : 'skipped';
}

async function resolveWatchSessionId(db: DbDriver, jobId: string): Promise<string | undefined> {
  if (await db.hasTable('gws_ea_browser_errands')) {
    const errand = await db.get<{ browser_session_id: string | null }>(
      'SELECT browser_session_id FROM gws_ea_browser_errands WHERE id = ?',
      jobId,
    );
    if (errand?.browser_session_id) return errand.browser_session_id;
  }
  return undefined;
}

export async function deliverWatchNotices(db: DbDriver = getDb()): Promise<void> {
  if (!(await db.hasTable('gws_ea_browser_watches'))) return;
  const withdrawn = await db.all<WatchRow>(
    "SELECT * FROM gws_ea_browser_watches WHERE status IN ('cancelled','expired') AND approval_json IS NOT NULL AND approval_finished_at IS NULL",
  );
  for (const watch of withdrawn) {
    await finishApprovalWithdrawal(
      JSON.parse(watch.approval_json!) as PendingApproval,
      watch.status === 'expired' ? 'The availability watch expired.' : 'Availability watch cancelled.',
      watch.status === 'expired' ? 'expired' : 'withdrawn',
    );
    await db.run(
      'UPDATE gws_ea_browser_watches SET approval_finished_at = ? WHERE id = ?',
      new Date().toISOString(),
      watch.id,
    );
  }
  const notices = await db.all<{ watch_id: string; event_key: string; outcome_json: string }>(
    'SELECT * FROM gws_ea_browser_watch_notices WHERE delivered_at IS NULL ORDER BY created_at',
  );
  const watchCache = new Map<string, WatchRow | undefined>();
  const sessionIdCache = new Map<string, string | undefined>();
  const sessionCache = new Map<string, Awaited<ReturnType<typeof getSession>>>();
  for (const notice of notices) {
    let watch: WatchRow | undefined;
    if (watchCache.has(notice.watch_id)) {
      watch = watchCache.get(notice.watch_id);
    } else {
      watch = await getBrowserWatch(notice.watch_id, db);
      watchCache.set(notice.watch_id, watch);
    }
    if (notice.event_key === 'legacy_watch_upgrade_cancelled' && watch) {
      await sendPrincipalNotice(legacyWatchRetiredNoticeText(watch.site), `legacy-watch-retired-${watch.id}`).catch(
        (error: unknown) => {
          log.warn('Failed to send principal notice for retired legacy watch', {
            watchId: watch.id,
            error: error instanceof Error ? error.message : String(error),
          });
        },
      );
      await db.run(
        'UPDATE gws_ea_browser_watch_notices SET delivered_at = ? WHERE watch_id = ? AND event_key = ?',
        new Date().toISOString(),
        notice.watch_id,
        notice.event_key,
      );
      continue;
    }
    let sessionId: string | undefined;
    if (watch) {
      if (sessionIdCache.has(watch.job_id)) {
        sessionId = sessionIdCache.get(watch.job_id);
      } else {
        sessionId = await resolveWatchSessionId(db, watch.job_id);
        sessionIdCache.set(watch.job_id, sessionId);
      }
    }
    let session: Awaited<ReturnType<typeof getSession>>;
    if (sessionId) {
      if (sessionCache.has(sessionId)) {
        session = sessionCache.get(sessionId);
      } else {
        session = await getSession(sessionId);
        sessionCache.set(sessionId, session);
      }
    }
    if (!session || session.status !== 'active') continue;
    try {
      await writeBrowserNotice(
        session,
        `browser-watch-${watchDigest(`${notice.watch_id}\0${notice.event_key}`)}`,
        notice.outcome_json,
      );
      // eslint-disable-next-line no-catch-all/no-catch-all -- Retain a durable notice when its mailbox cannot be written.
    } catch (error) {
      if (!isUniqueViolation(error)) continue;
    }
    await db.run(
      'UPDATE gws_ea_browser_watch_notices SET delivered_at = ? WHERE watch_id = ? AND event_key = ?',
      new Date().toISOString(),
      notice.watch_id,
      notice.event_key,
    );
    void requestWake(session, 'browser-watch').catch(() => undefined);
  }
}

/** DB-only: terminal card delivery for the withdrawn approvals follows the transaction's commit. */
export async function detachBrowserWatchCards(
  jobId: string,
  status: 'cancelled' | 'expired',
  watchId?: string,
  db: DbDriver = getDb(),
): Promise<PendingApproval[]> {
  if (!(await db.hasTable('gws_ea_browser_watches'))) return [];
  const allowedStatuses = "'awaiting_principal','armed','checking','triggered','preparing','blocked'";
  const watches = await db.all<WatchRow>(
    `SELECT * FROM gws_ea_browser_watches WHERE job_id = ?${watchId === undefined ? '' : ' AND id = ?'} AND status IN (${allowedStatuses})`,
    ...[jobId, ...(watchId ? [watchId] : [])],
  );
  const withdrawn: PendingApproval[] = [];
  const approvals = await db.all<PendingApproval>('SELECT * FROM pending_approvals WHERE action = ?', APPROVAL_ACTION);
  const approvalsByWatch = new Map<string, PendingApproval[]>();
  for (const approval of approvals) {
    const payload = JSON.parse(approval.payload) as { watchId?: string };
    if (typeof payload.watchId === 'string') {
      approvalsByWatch.set(payload.watchId, [...(approvalsByWatch.get(payload.watchId) ?? []), approval]);
    }
  }
  for (const watch of watches) {
    for (const approval of approvalsByWatch.get(watch.id) ?? []) {
      const detached = await detachApproval(approval.approval_id);
      if (detached) {
        withdrawn.push(detached);
        await db.run(
          'UPDATE gws_ea_browser_watches SET approval_id = ?,approval_json = COALESCE(approval_json,?) WHERE id = ?',
          detached.approval_id,
          JSON.stringify(detached),
          watch.id,
        );
      }
    }
    await db.run(
      'UPDATE gws_ea_browser_watches SET status = ?,updated_at = ?,pending_request_id = NULL WHERE id = ?',
      status,
      new Date().toISOString(),
      watch.id,
    );
  }
  return withdrawn;
}
export async function finishDetachedWatchCardWithdrawals(
  db: DbDriver,
  approvals: readonly PendingApproval[],
  note: string,
  terminalState: 'withdrawn' | 'expired' = 'withdrawn',
  options: { readonly ignoreWithdrawalErrors?: boolean; readonly checkTable?: boolean } = {},
): Promise<void> {
  if (approvals.length === 0) return;
  const succeededIds: string[] = [];
  for (const approval of approvals) {
    const withdrawal = finishApprovalWithdrawal(approval, note, terminalState);
    if (options.ignoreWithdrawalErrors) {
      const succeeded = await withdrawal.then(
        () => true,
        () => false,
      );
      if (succeeded) succeededIds.push(approval.approval_id);
    } else {
      await withdrawal;
      succeededIds.push(approval.approval_id);
    }
  }
  if (succeededIds.length === 0) return;
  if (options.checkTable && !(await db.hasTable('gws_ea_browser_watches'))) return;
  const finishedAt = new Date().toISOString();
  for (const approvalId of succeededIds) {
    await db.run(
      'UPDATE gws_ea_browser_watches SET approval_finished_at = ? WHERE approval_id = ?',
      finishedAt,
      approvalId,
    );
  }
}

export async function expireBrowserWatches(db: DbDriver = getDb()): Promise<void> {
  if (!(await db.hasTable('gws_ea_browser_watches'))) return;
  const watches = await db.all<WatchRow>(
    "SELECT * FROM gws_ea_browser_watches WHERE status IN ('awaiting_principal','armed','checking','triggered','preparing','blocked')",
  );
  let expiredAny = false;
  for (const watch of watches) {
    if (Date.parse(boundsOf(watch).until) <= Date.now()) {
      const withdrawn = await db.transaction(() => detachBrowserWatchCards(watch.job_id, 'expired', watch.id, db));
      await finishDetachedWatchCardWithdrawals(db, withdrawn, 'The availability watch expired.', 'expired');
      await insertWatchNotice(db, watch, 'expired', 'expired');
      expiredAny = true;
    }
  }
  if (expiredAny) await deliverWatchNotices(db);
}

export async function recoverBrowserWatchState(queue: BrowserQueue): Promise<void> {
  const db = queue.store.db;
  if (!(await db.hasTable('gws_ea_browser_watches'))) return;
  await db.transaction(async () => {
    const interrupted = await db.all<WatchRow>(
      "SELECT * FROM gws_ea_browser_watches WHERE status IN ('checking','preparing','booking')",
    );
    for (const watch of interrupted) {
      const claim = (await db.hasTable('gws_ea_browser_watch_claims'))
        ? await db.get<{ state: string }>('SELECT state FROM gws_ea_browser_watch_claims WHERE watch_id = ?', watch.id)
        : undefined;
      if (claim?.state === 'committing' || claim?.state === 'unknown') {
        await db.run(
          "UPDATE gws_ea_browser_watches SET status = 'outcome_unknown',pending_request_id = NULL WHERE id = ?",
          watch.id,
        );
        continue;
      }
      if (claim?.state === 'booked') {
        await db.run(
          "UPDATE gws_ea_browser_watches SET status = 'booked',pending_request_id = NULL WHERE id = ?",
          watch.id,
        );
        continue;
      }
      await db.run(
        "UPDATE gws_ea_browser_watches SET status = 'armed',pending_request_id = NULL WHERE id = ?",
        watch.id,
      );
    }
  });
}
