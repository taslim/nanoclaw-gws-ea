import { randomUUID } from 'node:crypto';

import type { DbDriver } from '../../db/driver.js';
import { dkimAlignedToSite } from '../gws-ea-inbox/authentication.js';
import type { ParsedMail } from '../gws-ea-inbox/mime.js';
import { registerInboxObserver } from '../gws-ea-inbox/observers.js';
import { findPrincipalCalendarConflicts, type CalendarConflictResult } from '../gws-ea-meetings/calendar-facts.js';
import { browserAvailability, browserConfigured } from './availability.js';
import { cancelBrowserJob } from './cancel.js';
import type { BrowserQueue } from './queue.js';
import {
  loadPrincipalClock,
  nextWatchCheck,
  watchSitePolicy,
  watchStartAt,
  type WatchSitePolicy,
} from './watch-policy.js';
import { runBrowserWatchCheck } from './watch-runtime.js';
import {
  boundsOf,
  deliverWatchNotices,
  emitWatchNotice,
  expireBrowserWatches,
  recordGenericWatchCheck,
  recoverBrowserWatchState,
  watchConsentCookies,
  watchIgnoreText,
  watchRegionLocator,
  watchReleases,
  watchSubtractiveSelectors,
  watchTriggerSlowdown,
  type GenericWatchCheckRead,
  type WatchConsentCookie,
  type WatchRegionLocator,
  type WatchRow,
} from './watch-state.js';

export interface BrowserWatchCheckInput {
  readonly id: string;
  readonly jobId: string;
  readonly site: string;
  readonly address: string;
  readonly region?: WatchRegionLocator;
  readonly ignoreText: readonly string[];
  readonly subtractiveSelectors: readonly string[];
  readonly consentCookies: readonly WatchConsentCookie[];
}

export type BrowserWatchCheckResult = GenericWatchCheckRead;

export interface WatchSchedulerDeps {
  check(queue: BrowserQueue, input: BrowserWatchCheckInput, signal: AbortSignal): Promise<BrowserWatchCheckResult>;
  calendar(start: string, end: string): Promise<CalendarConflictResult>;
  policy(site: string): WatchSitePolicy;
  random(): number;
  notifyPrincipal?: (text: string, eventId: string) => Promise<void>;
}

interface SiteState {
  site: string;
  last_check_at: string | null;
  last_interval_ms: number | null;
  next_allowed_at: string | null;
  backoff_until: string | null;
  consecutive_blocks: number;
  budget_scale: number;
}

const MAX_CONCURRENT_SITES = 4;

function groupKey(watch: WatchRow): string {
  return JSON.stringify([
    watch.address,
    watch.region_json,
    watch.ignore_text_json,
    watch.subtractive_selectors_json,
    watch.consent_cookies_json,
  ]);
}

export class BrowserWatchScheduler {
  private timer: NodeJS.Timeout | undefined;
  private active: Promise<void> | undefined;
  private controller = new AbortController();
  private unobserve: (() => void) | undefined;
  private unsubscribeAbort: (() => void) | undefined;
  private readonly deps: WatchSchedulerDeps;

  constructor(
    private readonly queue: BrowserQueue,
    deps: Partial<WatchSchedulerDeps> = {},
  ) {
    this.deps = {
      check: runBrowserWatchCheck,
      calendar: findPrincipalCalendarConflicts,
      policy: watchSitePolicy,
      random: Math.random,
      ...deps,
    };
  }

  start(signal?: AbortSignal): void {
    if (this.timer || signal?.aborted) return;
    this.controller = new AbortController();
    if (signal) {
      const onAbort = (): void => {
        void this.stop();
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.unsubscribeAbort = () => signal.removeEventListener('abort', onAbort);
    }
    this.unobserve = registerInboxObserver((mail) => this.notify(mail));
    this.timer = setInterval(() => {
      void this.tick().catch(() => undefined);
    }, 1_000);
    this.timer.unref();
    void this.tick().catch(() => undefined);
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.unsubscribeAbort?.();
    this.unsubscribeAbort = undefined;
    this.controller.abort();
    this.unobserve?.();
    this.unobserve = undefined;
    await this.active;
  }

  tick(): Promise<void> {
    if (this.active) return this.active;
    const running = this.runTick();
    this.active = running;
    void running
      .finally(() => {
        if (this.active === running) this.active = undefined;
      })
      .catch(() => undefined);
    return running;
  }

  /** Only marks the site for an early check: it never claims, fetches or reroutes the mail. */
  async notify(mail: ParsedMail): Promise<void> {
    if (!mail.from) return;
    const db = this.queue.store.db;
    if (!(await db.hasTable('gws_ea_browser_watches'))) return;
    const sites = await db.all<{ site: string }>(
      "SELECT DISTINCT site FROM gws_ea_browser_watches WHERE status = 'armed'",
    );
    for (const { site } of sites) {
      if (
        this.deps.policy(site).notifySenders.includes(mail.from.address.toLowerCase()) &&
        dkimAlignedToSite(mail.headers, site)
      ) {
        await db.run(
          'INSERT INTO gws_ea_browser_watch_notify(site,message_id,received_at) VALUES(?,?,?) ON CONFLICT DO NOTHING',
          site,
          mail.id,
          new Date().toISOString(),
        );
      }
    }
  }

  private async loadArmedWatches(db: DbDriver): Promise<WatchRow[]> {
    if (!(await db.hasTable('gws_ea_browser_errands'))) return [];
    return db.all<WatchRow>(
      `SELECT w.* FROM gws_ea_browser_watches w
       JOIN gws_ea_browser_errands e ON e.id = w.job_id
       WHERE w.status = 'armed' AND e.controller NOT IN ('completed','cancelled')
       ORDER BY w.next_check_at, w.created_at, w.id`,
    );
  }

  private async runTick(): Promise<void> {
    const db = this.queue.store.db;
    if (!(await db.hasTable('gws_ea_browser_watches')) || this.controller.signal.aborted) return;
    if (!browserConfigured()) {
      const jobs = await db.all<{ job_id: string }>(
        "SELECT DISTINCT job_id FROM gws_ea_browser_watches WHERE status IN ('awaiting_principal','armed','checking','triggered','preparing','booking')",
      );
      for (const job of jobs) await cancelBrowserJob(job.job_id, this.queue.store);
      return;
    }
    await expireBrowserWatches(db);
    await deliverWatchNotices(db);
    if (!(await browserAvailability()).available) return;
    const rows = await this.loadArmedWatches(db);
    const sites = new Map<string, Map<string, WatchRow[]>>();
    for (const row of rows) {
      let groups = sites.get(row.site);
      if (!groups) {
        groups = new Map();
        sites.set(row.site, groups);
      }
      const key = groupKey(row);
      groups.set(key, [...(groups.get(key) ?? []), row]);
    }
    const pending = sites.values();
    const notifyRows = await db.all<{ site: string }>(
      'SELECT DISTINCT site FROM gws_ea_browser_watch_notify WHERE consumed_at IS NULL',
    );
    const notifiedSites = new Set(notifyRows.map((row) => row.site));
    let clockPromise: ReturnType<typeof loadPrincipalClock> | undefined;
    const getPrincipalClock = (): ReturnType<typeof loadPrincipalClock> => {
      clockPromise ??= loadPrincipalClock();
      return clockPromise;
    };
    const outcomes = await Promise.allSettled(
      Array.from({ length: Math.min(MAX_CONCURRENT_SITES, sites.size) }, async () => {
        for (const groups of pending) await this.runSite(groups, notifiedSites, getPrincipalClock);
      }),
    );
    for (const outcome of outcomes) if (outcome.status === 'rejected') throw outcome.reason;
  }

  private async runSite(
    groups: Map<string, WatchRow[]>,
    notifiedSites: ReadonlySet<string>,
    getPrincipalClock: () => ReturnType<typeof loadPrincipalClock>,
  ): Promise<void> {
    const db = this.queue.store.db;
    for (const watches of groups.values()) {
      if (this.controller.signal.aborted) return;
      const first = watches[0];
      const now = Date.now();
      const hasNotify = notifiedSites.has(first.site);
      if (Date.parse(first.next_check_at) > now && !hasNotify) continue;
      const notify = hasNotify
        ? await db.get(
            'SELECT message_id FROM gws_ea_browser_watch_notify WHERE site = ? AND consumed_at IS NULL LIMIT 1',
            first.site,
          )
        : undefined;
      if (Date.parse(first.next_check_at) > now && !notify) continue;
      const policy = this.deps.policy(first.site);
      const releases = watches.flatMap(watchReleases);
      if (watchStartAt(policy, now, releases, await getPrincipalClock()) > now) continue;
      const state = await this.reserveCheck(db, watches, policy, Boolean(notify));
      if (!state) continue;

      const id = `watch-check-${randomUUID()}`;
      const bounds = boundsOf(first);
      const at = new Date().toISOString();
      const claimedWatchIds: string[] = [];
      await db.transaction(async () => {
        await db.run(
          'INSERT INTO gws_ea_browser_watch_checks(id,site,trigger,scheduled_at,started_at) VALUES(?,?,?,?,?)',
          id,
          first.site,
          notify ? 'notify' : 'timer',
          first.next_check_at,
          at,
        );
        for (const watch of watches) {
          const changed = await db.run(
            "UPDATE gws_ea_browser_watches SET status = 'checking', pending_request_id = ? WHERE id = ? AND status = 'armed'",
            id,
            watch.id,
          );
          if (changed.changes) {
            claimedWatchIds.push(watch.id);
            await db.run('INSERT INTO gws_ea_browser_watch_check_members(check_id,watch_id) VALUES(?,?)', id, watch.id);
          }
        }
        if (notify) {
          await db.run(
            'UPDATE gws_ea_browser_watch_notify SET consumed_at = ? WHERE site = ? AND consumed_at IS NULL',
            at,
            first.site,
          );
        }
      });
      if (claimedWatchIds.length === 0) continue;

      const claimedSet = new Set(claimedWatchIds);
      const activeWatches = watches.filter((w) => claimedSet.has(w.id));
      const region = watchRegionLocator(first);

      let recordedCheck = false;
      let interrupted = false;
      try {
        let result: BrowserWatchCheckResult;
        try {
          result = await this.deps.check(
            this.queue,
            {
              id,
              jobId: first.job_id,
              site: first.site,
              address: first.address,
              ...(region ? { region } : {}),
              ignoreText: watchIgnoreText(first),
              subtractiveSelectors: watchSubtractiveSelectors(first),
              consentCookies: watchConsentCookies(first),
            },
            this.controller.signal,
          );
          // eslint-disable-next-line no-catch-all/no-catch-all -- every native browser check failure is recorded as failed
        } catch {
          result = { status: 'failed' };
        }

        if (this.controller.signal.aborted) {
          interrupted = true;
          return;
        }

        if (result.status === 'checked') {
          for (const watch of activeWatches) {
            if (this.controller.signal.aborted) {
              interrupted = true;
              return;
            }
            await recordGenericWatchCheck(db, watch, id, result, {
              calendar: this.deps.calendar,
              ...(this.deps.notifyPrincipal ? { notifyPrincipal: this.deps.notifyPrincipal } : {}),
            });
          }
        }

        if (this.controller.signal.aborted) {
          interrupted = true;
          return;
        }

        const blocks = result.status === 'blocked' ? state.consecutive_blocks + 1 : 0;
        const backoff =
          result.status === 'blocked'
            ? Date.now() + Math.min(24 * 60 * 60_000, policy.floorMs * 2 ** Math.min(blocks, 20))
            : 0;
        const arrival =
          bounds.windows.length > 0
            ? Math.min(...bounds.windows.map((window) => Date.parse(window.start)))
            : Date.parse(bounds.until);
        const plan = nextWatchCheck(policy, {
          now: Date.now(),
          arrival,
          releases,
          previous: state.last_interval_ms,
          random: this.deps.random,
          slowdown: await watchTriggerSlowdown(db, activeWatches),
        });
        const next = new Date(Math.max(plan.at, backoff)).toISOString();

        await db.transaction(async () => {
          await db.run(
            'UPDATE gws_ea_browser_watch_checks SET finished_at = ?, outcome = ?, next_check_at = ?, backoff_until = ? WHERE id = ?',
            new Date().toISOString(),
            result.status,
            next,
            backoff ? new Date(backoff).toISOString() : null,
            id,
          );
          await db.run(
            'UPDATE gws_ea_browser_watch_site_state SET consecutive_blocks = ?, budget_scale = ?, backoff_until = ?, last_interval_ms = ?, next_allowed_at = ? WHERE site = ?',
            blocks,
            result.status === 'blocked' ? Math.max(1 / policy.dailyCap, state.budget_scale / 2) : state.budget_scale,
            backoff ? new Date(backoff).toISOString() : null,
            plan.interval,
            new Date(Math.max(Date.now() + policy.floorMs, backoff)).toISOString(),
            first.site,
          );
          for (const watch of activeWatches) {
            await db.run(
              "UPDATE gws_ea_browser_watches SET status = ?, pending_request_id = NULL, next_check_at = ?, updated_at = ? WHERE id = ? AND status = 'checking'",
              blocks >= 3 ? 'blocked' : 'armed',
              next,
              new Date().toISOString(),
              watch.id,
            );
          }
        });
        recordedCheck = true;

        if (blocks >= 3) {
          for (const watch of activeWatches) {
            await emitWatchNotice(watch, 'blocked', 'blocked', {
              ...(result.status === 'blocked' && result.reason ? { reason: result.reason } : {}),
            });
          }
        }
        if (result.status === 'checked') {
          await deliverWatchNotices(db);
        }
      } finally {
        if (!recordedCheck) {
          const fallbackAt = new Date().toISOString();
          const retryAt = new Date(Date.now() + policy.floorMs).toISOString();
          const fallbackOutcome = interrupted ? 'interrupted' : 'failed';
          await db
            .transaction(async () => {
              await db.run(
                'UPDATE gws_ea_browser_watch_checks SET finished_at = COALESCE(finished_at, ?), outcome = COALESCE(outcome, ?) WHERE id = ?',
                fallbackAt,
                fallbackOutcome,
                id,
              );
              await db.run(
                "UPDATE gws_ea_browser_watches SET status = 'armed', pending_request_id = NULL, next_check_at = ?, updated_at = ? WHERE status = 'checking' AND pending_request_id = ?",
                retryAt,
                fallbackAt,
                id,
              );
            })
            .catch(() => undefined);
        }
      }
    }
  }

  private async reserveCheck(
    db: DbDriver,
    watches: WatchRow[],
    policy: WatchSitePolicy,
    notify: boolean,
  ): Promise<SiteState | undefined> {
    return db.transaction(async () => {
      const site = watches[0].site;
      const now = Date.now();
      await db.run('INSERT INTO gws_ea_browser_watch_site_state(site) VALUES(?) ON CONFLICT DO NOTHING', site);
      const state = (await db.get<SiteState>('SELECT * FROM gws_ea_browser_watch_site_state WHERE site = ?', site))!;
      let next = Math.max(
        Date.parse(state.next_allowed_at ?? '') || 0,
        Date.parse(state.backoff_until ?? '') || 0,
        (Date.parse(state.last_check_at ?? '') || 0) + policy.floorMs,
      );
      const checks = await db.all<{ started_at: string }>(
        'SELECT started_at FROM gws_ea_browser_watch_checks WHERE site = ? AND started_at > ? ORDER BY started_at',
        site,
        new Date(now - 86_400_000).toISOString(),
      );
      for (const [window, cap] of [
        [3_600_000, policy.hourlyCap],
        [86_400_000, policy.dailyCap],
      ]) {
        const times = checks.map((row) => Date.parse(row.started_at)).filter((time) => time > now - window);
        const limit = Math.max(1, Math.floor(cap * state.budget_scale));
        if (times.length >= limit) next = Math.max(next, times[times.length - limit] + window + 1);
      }
      if (next > now) {
        for (const watch of watches) {
          if (!notify || Date.parse(watch.next_check_at) < next) {
            await db.run(
              "UPDATE gws_ea_browser_watches SET next_check_at = ? WHERE id = ? AND status = 'armed'",
              new Date(next).toISOString(),
              watch.id,
            );
          }
        }
        return undefined;
      }
      await db.run(
        'UPDATE gws_ea_browser_watch_site_state SET last_check_at = ?, next_allowed_at = ? WHERE site = ?',
        new Date(now).toISOString(),
        new Date(now + policy.floorMs).toISOString(),
        site,
      );
      return state;
    });
  }
}

export function createBrowserWatchScheduler(
  queue: BrowserQueue,
  deps: Partial<WatchSchedulerDeps> = {},
): BrowserWatchScheduler {
  return new BrowserWatchScheduler(queue, deps);
}

/** Optional scheduled-check repair never gates required attempts or ordinary browser admission. */
export async function repairBrowserWatchChecks(queue: BrowserQueue): Promise<void> {
  const db = queue.store.db;
  if (!(await db.hasTable('gws_ea_browser_watches'))) return;
  await db.run(
    "UPDATE gws_ea_browser_watch_checks SET finished_at = ?, outcome = 'interrupted' WHERE finished_at IS NULL",
    new Date().toISOString(),
  );
  await recoverBrowserWatchState(queue);
  await expireBrowserWatches(db);
  await deliverWatchNotices(db);
}
