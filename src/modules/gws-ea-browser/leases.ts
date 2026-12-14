import { getDomain } from 'tldts';

import { getDb } from '../../db/connection.js';
import type { DbDriver } from '../../db/driver.js';
import type { BrowserIdentityContext, PersistentIdentityContext } from './errands.js';
import type { PurchaseFacts } from './fingerprint.js';
import { getLoginStore } from './login-store.js';
import { ACTIVE_PAYMENT_INTENT_STATES_SQL } from './payment-intent-store.js';

const CHALLENGE_STOPS_TABLE = 'gws_ea_browser_challenge_stops';
const ERRANDS_TABLE = 'gws_ea_browser_errands';
const PERSISTENT_IDENTITY_CONTEXTS: readonly PersistentIdentityContext[] = ['assistant', 'principal'];

/**
 * Resolves the browser identity context for `jobId` from `gws_ea_browser_errands` when the caller
 * does not supply one explicitly, falling back to `'principal'` for legacy jobs without an errand row.
 */
export async function resolveJobIdentityContext(
  db: DbDriver,
  jobId: string,
  explicit?: BrowserIdentityContext,
): Promise<BrowserIdentityContext> {
  if (explicit !== undefined) return explicit;
  if (!(await db.hasTable(ERRANDS_TABLE))) return 'principal';
  const row = await db.get<{ identity_context: BrowserIdentityContext }>(
    `SELECT identity_context FROM ${ERRANDS_TABLE}
     WHERE id = ? OR thread_id = ?
     ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END
     LIMIT 1`,
    jobId,
    jobId,
    jobId,
  );
  return row?.identity_context ?? 'principal';
}

function releaseContextsFor(identityContext?: BrowserIdentityContext): readonly PersistentIdentityContext[] {
  if (identityContext === 'guest') return [];
  if (identityContext === undefined) return PERSISTENT_IDENTITY_CONTEXTS;
  return [identityContext];
}

interface SettlementLockEntry {
  readonly jobId: string;
  readonly sites: Set<string>;
  sitesActive: boolean;
}

const activeSettlementLocks = new Set<SettlementLockEntry>();

export interface TakeoverSettlementLock {
  readonly extendSites: (sites: readonly string[]) => void;
  readonly releaseSites: () => void;
  readonly restoreSites: (sites: readonly string[]) => void;
  readonly releaseAll: () => void;
}

/**
 * Holds an in-memory barrier for a settling takeover so neither same-job browser requests nor competing
 * jobs/watches can access the tab or its leased sites until CDP teardown and fail-closed secret scan finish.
 */
export function beginTakeoverSettlementLock(jobId: string, sites: readonly string[]): TakeoverSettlementLock {
  const entry: SettlementLockEntry = {
    jobId,
    sites: new Set(sites.filter(Boolean)),
    sitesActive: true,
  };
  activeSettlementLocks.add(entry);
  return {
    extendSites(extraSites) {
      if (!entry.sitesActive) return;
      for (const site of extraSites) {
        if (site) entry.sites.add(site);
      }
    },
    releaseSites() {
      entry.sitesActive = false;
      entry.sites.clear();
    },
    restoreSites(sites) {
      if (!activeSettlementLocks.has(entry)) return;
      entry.sitesActive = true;
      for (const site of sites) {
        if (site) entry.sites.add(site);
      }
    },
    releaseAll() {
      entry.sitesActive = false;
      entry.sites.clear();
      activeSettlementLocks.delete(entry);
    },
  };
}

/** True while `jobId` has a takeover mid-teardown (after SQLite settle, before CDP/secret-scan finish). */
export function isTakeoverSettlingForJob(jobId: string): boolean {
  for (const entry of activeSettlementLocks) {
    if (entry.jobId === jobId) return true;
  }
  return false;
}

export function browserSite(url: string): string {
  const parsed = new URL(url);
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Browser site requires HTTP or HTTPS');
  const domain = getDomain(parsed.hostname, { allowPrivateDomains: true });
  if (!domain) throw new Error('Browser site has no registrable domain');
  return domain;
}

export async function heldCredentialSites(jobId: string): Promise<Set<string>> {
  return new Set(await (await getLoginStore()).heldSites(jobId));
}

export async function credentialSiteHeldByOther(jobId: string, site: string): Promise<boolean> {
  return (await getLoginStore()).siteHeldByOther(jobId, site);
}

/** Parse the deduplicated registrable sites held by a takeover stop row. */
export function parseTakeoverLeasedSites(raw: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    if (error instanceof SyntaxError) return [];
    throw error;
  }
  if (!Array.isArray(parsed)) return [];
  const sites = new Set<string>();
  for (const entry of parsed) {
    if (typeof entry === 'string' && entry) sites.add(entry);
  }
  return [...sites];
}

function collectTakeoverSites(rows: ReadonlyArray<{ site: string; leased_sites_json: string }>): Set<string> {
  const sites = new Set<string>();
  for (const row of rows) {
    if (row.site) sites.add(row.site);
    for (const site of parseTakeoverLeasedSites(row.leased_sites_json)) sites.add(site);
  }
  return sites;
}

/** Sites protected by this job's active or settling principal takeover, orthogonal to site-lease state. */
export async function heldTakeoverSites(jobId: string, db: DbDriver = getDb()): Promise<Set<string>> {
  const sites = new Set<string>();
  for (const entry of activeSettlementLocks) {
    if (entry.sitesActive && entry.jobId === jobId) {
      for (const site of entry.sites) sites.add(site);
    }
  }
  if (!(await db.hasTable(CHALLENGE_STOPS_TABLE))) return sites;
  const rows = await db.all<{ site: string; leased_sites_json: string }>(
    `SELECT site, leased_sites_json FROM ${CHALLENGE_STOPS_TABLE} WHERE job_id = ? AND status = 'active'`,
    jobId,
  );
  for (const site of collectTakeoverSites(rows)) sites.add(site);
  return sites;
}

/** Whether another job currently holds `site` under an active or settling principal takeover. */
export async function takeoverSiteHeldByOther(jobId: string, site: string, db: DbDriver = getDb()): Promise<boolean> {
  for (const entry of activeSettlementLocks) {
    if (entry.sitesActive && entry.jobId !== jobId && entry.sites.has(site)) return true;
  }
  if (!(await db.hasTable(CHALLENGE_STOPS_TABLE))) return false;
  const rows = await db.all<{ site: string; leased_sites_json: string }>(
    `SELECT site, leased_sites_json FROM ${CHALLENGE_STOPS_TABLE} WHERE job_id <> ? AND status = 'active'`,
    jobId,
  );
  return collectTakeoverSites(rows).has(site);
}

/** Whether any job currently holds `site` under an active or settling principal takeover (including scheduled-watch checks). */
export async function hasActiveTakeoverOnSite(site: string, db: DbDriver = getDb()): Promise<boolean> {
  for (const entry of activeSettlementLocks) {
    if (entry.sitesActive && entry.sites.has(site)) return true;
  }
  if (!(await db.hasTable(CHALLENGE_STOPS_TABLE))) return false;
  const rows = await db.all<{ site: string; leased_sites_json: string }>(
    `SELECT site, leased_sites_json FROM ${CHALLENGE_STOPS_TABLE} WHERE status = 'active'`,
  );
  return collectTakeoverSites(rows).has(site);
}

export interface SiteLease {
  identity_context: PersistentIdentityContext;
  site: string;
  job_id: string;
  state: 'active' | 'idle' | 'purchase';
  updated_at: string;
}

export type TryAcquireForTakeoverResult =
  | { readonly acquired: true; readonly site: string }
  | { readonly acquired: false; readonly site: string; readonly reason: 'no_active_takeover' | 'site_busy' };

/** True when another job owns a site lease, credential hold, or active takeover on `site` in `identityContext`. */
export async function isSiteHeldByOther(
  db: DbDriver,
  jobId: string,
  site: string,
  identityContext: PersistentIdentityContext = 'principal',
): Promise<boolean> {
  const existing = await db.get<Pick<SiteLease, 'job_id'>>(
    'SELECT job_id FROM gws_ea_browser_site_leases WHERE identity_context = ? AND site = ?',
    identityContext,
    site,
  );
  return (
    (existing !== undefined && existing.job_id !== jobId) ||
    (await credentialSiteHeldByOther(jobId, site)) ||
    (await takeoverSiteHeldByOther(jobId, site, db))
  );
}

/** Upserts `jobId`'s active non-purchase site lease (preserving any existing `'purchase'` state) and clears its waiter. */
export async function upsertActiveSiteLease(
  db: DbDriver,
  jobId: string,
  site: string,
  at: string,
  identityContext: PersistentIdentityContext = 'principal',
): Promise<void> {
  await db.run(
    `INSERT INTO gws_ea_browser_site_leases (identity_context, site, job_id, state, updated_at) VALUES (?, ?, ?, 'active', ?)
     ON CONFLICT (identity_context, site) DO UPDATE SET
       state = CASE WHEN gws_ea_browser_site_leases.state = 'purchase' THEN 'purchase' ELSE 'active' END,
       updated_at = excluded.updated_at
     WHERE gws_ea_browser_site_leases.job_id = excluded.job_id`,
    identityContext,
    site,
    jobId,
    at,
  );
  await db.run(
    'DELETE FROM gws_ea_browser_site_waiters WHERE identity_context = ? AND site = ? AND job_id = ?',
    identityContext,
    site,
    jobId,
  );
}

/** Enrolls `(identityContext, site, jobId)` as a site waiter and evicts unheld idle leases of `jobId` inside an active transaction. */
export async function enrollSiteWaiterAndEvictIdle(
  db: DbDriver,
  jobId: string,
  site: string,
  at: string,
  identityContext: PersistentIdentityContext = 'principal',
): Promise<{ readonly releasedSites: string[]; readonly waitingJobs: string[] }> {
  await db.run(
    'INSERT INTO gws_ea_browser_site_waiters (identity_context, site, job_id, requested_at) VALUES (?, ?, ?, ?) ON CONFLICT (identity_context, site, job_id) DO NOTHING',
    identityContext,
    site,
    jobId,
    at,
  );
  const held = await heldCredentialSites(jobId);
  const takeoverHeld = await heldTakeoverSites(jobId, db);
  const idle = (
    await db.all<{ site: string }>(
      "SELECT site FROM gws_ea_browser_site_leases WHERE identity_context = ? AND job_id = ? AND state = 'idle' ORDER BY site",
      identityContext,
      jobId,
    )
  ).filter((row) => !held.has(row.site) && !takeoverHeld.has(row.site));
  const waitingJobs = new Set<string>();
  for (const row of idle) {
    const waiters = await db.all<{ job_id: string }>(
      'SELECT job_id FROM gws_ea_browser_site_waiters WHERE identity_context = ? AND site = ? ORDER BY requested_at, job_id',
      identityContext,
      row.site,
    );
    for (const waiter of waiters) waitingJobs.add(waiter.job_id);
    await db.run(
      "DELETE FROM gws_ea_browser_site_leases WHERE identity_context = ? AND site = ? AND job_id = ? AND state = 'idle'",
      identityContext,
      row.site,
      jobId,
    );
  }
  return { releasedSites: idle.map((row) => row.site), waitingJobs: [...waitingJobs] };
}

/** Every mutation is atomic, including releasing idle sites while entering a wait. Ephemeral guest errands bypass persistent site leases. */
export class SiteLeaseStore {
  constructor(private readonly db: DbDriver) {}

  async acquire(
    jobId: string,
    url: string,
    identityContext?: BrowserIdentityContext,
  ): Promise<{ acquired: boolean; site: string; releasedSites: string[]; waitingJobs: string[] }> {
    const site = browserSite(url);
    const resolvedContext = await resolveJobIdentityContext(this.db, jobId, identityContext);
    if (resolvedContext === 'guest') {
      return { acquired: true, site, releasedSites: [], waitingJobs: [] };
    }
    return this.db.transaction(async () => {
      const at = new Date().toISOString();
      if (!(await isSiteHeldByOther(this.db, jobId, site, resolvedContext))) {
        await upsertActiveSiteLease(this.db, jobId, site, at, resolvedContext);
        return { acquired: true, site, releasedSites: [], waitingJobs: [] };
      }
      const { releasedSites, waitingJobs } = await enrollSiteWaiterAndEvictIdle(
        this.db,
        jobId,
        site,
        at,
        resolvedContext,
      );
      return { acquired: false, site, releasedSites, waitingJobs };
    });
  }

  /**
   * Non-waiting site acquisition for principal-driven cross-site redirects during an active takeover.
   * Refuses if the takeover is no longer active or another job holds the site, with zero waiter enrollment
   * and zero idle-lease eviction, and records newly acquired sites on the active takeover row.
   */
  async tryAcquireForTakeover(
    jobId: string,
    url: string,
    identityContext?: BrowserIdentityContext,
  ): Promise<TryAcquireForTakeoverResult> {
    const site = browserSite(url);
    const resolvedContext = await resolveJobIdentityContext(this.db, jobId, identityContext);
    if (resolvedContext === 'guest') return { acquired: true, site };
    return this.db.transaction(async () => {
      if (!(await this.db.hasTable(CHALLENGE_STOPS_TABLE))) {
        return { acquired: false, site, reason: 'no_active_takeover' };
      }
      const active = await this.db.get<{ id: string; leased_sites_json: string }>(
        `SELECT id, leased_sites_json FROM ${CHALLENGE_STOPS_TABLE} WHERE job_id = ? AND status = 'active' LIMIT 1`,
        jobId,
      );
      if (!active) return { acquired: false, site, reason: 'no_active_takeover' };
      if (await isSiteHeldByOther(this.db, jobId, site, resolvedContext))
        return { acquired: false, site, reason: 'site_busy' };
      await upsertActiveSiteLease(this.db, jobId, site, new Date().toISOString(), resolvedContext);
      const leased = parseTakeoverLeasedSites(active.leased_sites_json);
      if (!leased.includes(site)) {
        leased.push(site);
        await this.db.run(
          `UPDATE ${CHALLENGE_STOPS_TABLE} SET leased_sites_json = ? WHERE id = ? AND status = 'active'`,
          JSON.stringify(leased),
          active.id,
        );
      }
      return { acquired: true, site };
    });
  }

  /**
   * Releases each non-purchase site in `sites` owned by `jobId`, returning woken site-waiter job IDs
   * while leaving coexisting purchase holds intact.
   */
  async releaseNonPurchaseSites(
    jobId: string,
    sites: readonly string[],
    identityContext?: BrowserIdentityContext,
  ): Promise<string[]> {
    const contexts = releaseContextsFor(identityContext);
    if (!contexts.length) return [];
    const unique = [...new Set(sites.filter(Boolean))];
    if (!unique.length) return [];
    return this.db.transaction(async () => {
      const credentials = await heldCredentialSites(jobId);
      const takeovers = await heldTakeoverSites(jobId, this.db);
      const waiting = new Set<string>();
      for (const context of contexts) {
        const owned = new Map(
          (
            await this.db.all<Pick<SiteLease, 'site' | 'state'>>(
              'SELECT site, state FROM gws_ea_browser_site_leases WHERE identity_context = ? AND job_id = ?',
              context,
              jobId,
            )
          ).map((row) => [row.site, row.state]),
        );
        for (const site of unique) {
          const state = owned.get(site);
          if (state === 'purchase') continue;
          let released = false;
          if (state !== undefined && !credentials.has(site) && !takeovers.has(site)) {
            const result = await this.db.run(
              "DELETE FROM gws_ea_browser_site_leases WHERE identity_context = ? AND site = ? AND job_id = ? AND state <> 'purchase'",
              context,
              site,
              jobId,
            );
            released = result.changes > 0;
          }
          const freeToWake =
            released ||
            (!credentials.has(site) &&
              !takeovers.has(site) &&
              !(await isSiteHeldByOther(this.db, jobId, site, context)));
          if (freeToWake) {
            for (const waiter of await this.db.all<{ job_id: string }>(
              'SELECT job_id FROM gws_ea_browser_site_waiters WHERE identity_context = ? AND site = ? ORDER BY requested_at, job_id',
              context,
              site,
            )) {
              waiting.add(waiter.job_id);
            }
          }
          await this.db.run(
            'DELETE FROM gws_ea_browser_site_waiters WHERE identity_context = ? AND job_id = ? AND site = ?',
            context,
            jobId,
            site,
          );
        }
      }
      return [...waiting];
    });
  }

  async markIdle(jobId: string, site: string, identityContext?: BrowserIdentityContext): Promise<void> {
    const resolvedContext = await resolveJobIdentityContext(this.db, jobId, identityContext);
    if (resolvedContext === 'guest') return;
    await this.db.transaction(async () => {
      const result = await this.db.run(
        "UPDATE gws_ea_browser_site_leases SET state = 'idle', updated_at = ? WHERE identity_context = ? AND job_id = ? AND site = ? AND state <> 'purchase'",
        new Date().toISOString(),
        resolvedContext,
        jobId,
        site,
      );
      if (!result.changes && !(await this.owned(jobId, site, resolvedContext)))
        throw new Error('Site lease is not owned by this job');
    });
  }

  async holdForPurchase(jobId: string, site: string, identityContext?: BrowserIdentityContext): Promise<void> {
    const resolvedContext = await resolveJobIdentityContext(this.db, jobId, identityContext);
    if (resolvedContext === 'guest') return;
    await this.db.transaction(async () => {
      const result = await this.db.run(
        "UPDATE gws_ea_browser_site_leases SET state = 'purchase', updated_at = ? WHERE identity_context = ? AND job_id = ? AND site = ?",
        new Date().toISOString(),
        resolvedContext,
        jobId,
        site,
      );
      if (!result.changes) throw new Error('Site lease is not owned by this job');
    });
  }

  async owned(jobId: string, site: string, identityContext?: BrowserIdentityContext): Promise<boolean> {
    const resolvedContext = await resolveJobIdentityContext(this.db, jobId, identityContext);
    if (resolvedContext === 'guest') return true;
    return (
      (await this.db.get(
        'SELECT site FROM gws_ea_browser_site_leases WHERE identity_context = ? AND site = ? AND job_id = ?',
        resolvedContext,
        site,
        jobId,
      )) !== undefined
    );
  }

  /** Only a current card or unspent/in-progress authority keeps its own site's cart. */
  async releaseUnheldPurchases(jobId: string, identityContext?: BrowserIdentityContext): Promise<string[]> {
    const contexts = releaseContextsFor(identityContext);
    if (!contexts.length) return [];
    if (!(await this.db.hasTable('gws_ea_browser_authorities'))) return [];
    return this.db.transaction(async () => {
      const at = new Date().toISOString();
      const current = await this.db.all<{ facts_json: string }>(
        `SELECT facts_json FROM gws_ea_browser_purchase_cards WHERE job_id = ? AND status = 'open' AND expires_at > ?
         UNION ALL
         SELECT facts_json FROM gws_ea_browser_authorities WHERE job_id = ? AND (state = 'committing' OR (state = 'live' AND expires_at > ?))`,
        jobId,
        at,
        jobId,
        at,
      );
      const held = new Set(current.map((row) => (JSON.parse(row.facts_json) as PurchaseFacts).site));
      if (await this.db.hasTable('gws_ea_browser_payment_intents')) {
        const intentSites = await this.db.all<{ site: string }>(
          `SELECT site FROM gws_ea_browser_payment_intents
           WHERE job_id = ? AND state IN (${ACTIVE_PAYMENT_INTENT_STATES_SQL})`,
          jobId,
        );
        for (const row of intentSites) held.add(row.site);
      }
      const waiting = new Set<string>();
      for (const context of contexts) {
        const leases = await this.db.all<{ site: string }>(
          "SELECT site FROM gws_ea_browser_site_leases WHERE identity_context = ? AND job_id = ? AND state = 'purchase'",
          context,
          jobId,
        );
        for (const lease of leases)
          if (!held.has(lease.site))
            for (const job of await this.release(jobId, lease.site, undefined, context)) waiting.add(job);
      }
      return [...waiting];
    });
  }

  /**
   * The caller wakes returned jobs after commit; it never awaits delivery inside a transaction.
   * Sites the job holds for an unresolved credential attempt or an active principal takeover stay leased to it.
   * Historical cleanup may release only non-purchase leases last mutated strictly before its cutoff.
   */
  async release(
    jobId: string,
    site?: string,
    updatedBefore?: string,
    identityContext?: BrowserIdentityContext,
  ): Promise<string[]> {
    const contexts = releaseContextsFor(identityContext);
    if (!contexts.length) return [];
    return this.db.transaction(async () => {
      const credentials = await heldCredentialSites(jobId);
      const takeovers = await heldTakeoverSites(jobId, this.db);
      const cutoff = updatedBefore ?? null;
      const waiting = new Set<string>();
      for (const context of contexts) {
        const held = (
          site === undefined
            ? await this.db.all<{ site: string }>(
                `SELECT site FROM gws_ea_browser_site_leases WHERE identity_context = ? AND job_id = ?
                   AND (CAST(? AS TEXT) IS NULL OR (state <> 'purchase' AND updated_at < ?))`,
                context,
                jobId,
                cutoff,
                cutoff,
              )
            : await this.db.all<{ site: string }>(
                `SELECT site FROM gws_ea_browser_site_leases WHERE identity_context = ? AND job_id = ? AND site = ?
                   AND (CAST(? AS TEXT) IS NULL OR (state <> 'purchase' AND updated_at < ?))`,
                context,
                jobId,
                site,
                cutoff,
                cutoff,
              )
        ).filter((row) => !credentials.has(row.site) && !takeovers.has(row.site));
        for (const row of held) {
          const released = await this.db.run(
            `DELETE FROM gws_ea_browser_site_leases WHERE identity_context = ? AND site = ? AND job_id = ?
               AND (CAST(? AS TEXT) IS NULL OR (state <> 'purchase' AND updated_at < ?))`,
            context,
            row.site,
            jobId,
            cutoff,
            cutoff,
          );
          if (!released.changes) continue;
          const waiters = await this.db.all<{ job_id: string }>(
            'SELECT job_id FROM gws_ea_browser_site_waiters WHERE identity_context = ? AND site = ? ORDER BY requested_at, job_id',
            context,
            row.site,
          );
          for (const waiter of waiters) waiting.add(waiter.job_id);
          if (updatedBefore !== undefined)
            await this.db.run(
              'DELETE FROM gws_ea_browser_site_waiters WHERE identity_context = ? AND job_id = ? AND site = ?',
              context,
              jobId,
              row.site,
            );
        }
        if (
          site !== undefined &&
          updatedBefore === undefined &&
          !credentials.has(site) &&
          !takeovers.has(site) &&
          !(await credentialSiteHeldByOther(jobId, site)) &&
          !(await takeoverSiteHeldByOther(jobId, site, this.db)) &&
          !(await this.db.get(
            'SELECT 1 FROM gws_ea_browser_site_leases WHERE identity_context = ? AND site = ?',
            context,
            site,
          ))
        ) {
          for (const waiter of await this.db.all<{ job_id: string }>(
            'SELECT job_id FROM gws_ea_browser_site_waiters WHERE identity_context = ? AND site = ? ORDER BY requested_at, job_id',
            context,
            site,
          ))
            waiting.add(waiter.job_id);
        }
        if (updatedBefore === undefined) {
          if (site === undefined)
            await this.db.run(
              'DELETE FROM gws_ea_browser_site_waiters WHERE identity_context = ? AND job_id = ?',
              context,
              jobId,
            );
          else
            await this.db.run(
              'DELETE FROM gws_ea_browser_site_waiters WHERE identity_context = ? AND job_id = ? AND site = ?',
              context,
              jobId,
              site,
            );
        }
      }
      return [...waiting];
    });
  }
}
