import { getDomain } from 'tldts';

import { getDb } from '../../db/connection.js';
import type { DbDriver } from '../../db/driver.js';
import type { BrowserIdentityContext, PersistentIdentityContext } from './errands.js';
import { getLoginStore } from './login-store.js';
import { ACTIVE_PAYMENT_INTENT_STATES_SQL } from './payment-intent-store.js';

export function browserSite(url: string): string {
  const parsed = new URL(url);
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Browser site requires HTTP or HTTPS');
  const domain = getDomain(parsed.hostname, { allowPrivateDomains: true });
  if (!domain) throw new Error('Browser site has no registrable domain');
  return domain;
}

function safeSiteOf(rawUrl: string | null): string | undefined {
  if (!rawUrl) return undefined;
  try {
    return browserSite(rawUrl);
  } catch (error) {
    if (error instanceof Error) return undefined;
    throw error;
  }
}

export async function heldCredentialSites(jobId: string): Promise<Set<string>> {
  return new Set(await (await getLoginStore()).heldSites(jobId));
}

export async function credentialSiteHeldByOther(jobId: string, site: string): Promise<boolean> {
  return (await getLoginStore()).siteHeldByOther(jobId, site);
}

const PRINCIPAL_TAKEOVER_CONTROLLERS = "'principal','principal_claiming','principal_frozen'";

/** Sites protected by this errand's active principal takeover. */
export async function heldTakeoverSites(jobId: string, db: DbDriver = getDb()): Promise<Set<string>> {
  const sites = new Set<string>();
  if (!(await db.hasTable('gws_ea_browser_errands'))) return sites;
  const rows = await db.all<{ current_url: string | null }>(
    `SELECT current_url FROM gws_ea_browser_errands
     WHERE id = ? AND controller IN (${PRINCIPAL_TAKEOVER_CONTROLLERS})`,
    jobId,
  );
  for (const row of rows) {
    const site = safeSiteOf(row.current_url);
    if (site) sites.add(site);
  }
  return sites;
}

/** Whether another errand currently holds `site` under an active principal takeover. */
export async function takeoverSiteHeldByOther(jobId: string, site: string, db: DbDriver = getDb()): Promise<boolean> {
  if (!(await db.hasTable('gws_ea_browser_errands'))) return false;
  const rows = await db.all<{ current_url: string | null }>(
    `SELECT current_url FROM gws_ea_browser_errands
     WHERE id <> ? AND controller IN (${PRINCIPAL_TAKEOVER_CONTROLLERS})`,
    jobId,
  );
  return rows.some((row) => safeSiteOf(row.current_url) === site);
}

/** Whether any errand currently holds `site` under an active principal takeover. */
export async function hasActiveTakeoverOnSite(site: string, db: DbDriver = getDb()): Promise<boolean> {
  if (!(await db.hasTable('gws_ea_browser_errands'))) return false;
  const rows = await db.all<{ current_url: string | null }>(
    `SELECT current_url FROM gws_ea_browser_errands
     WHERE controller IN (${PRINCIPAL_TAKEOVER_CONTROLLERS})`,
  );
  return rows.some((row) => safeSiteOf(row.current_url) === site);
}

export interface SiteLease {
  identity_context: PersistentIdentityContext;
  site: string;
  job_id: string;
  state: 'active' | 'idle' | 'purchase';
  updated_at: string;
}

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

/** Upserts `jobId`'s active non-purchase site lease (preserving `'purchase'`) and clears its waiter. */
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

/** Every mutation is atomic; ephemeral guest errands bypass persistent site leases. */
export class SiteLeaseStore {
  constructor(private readonly db: DbDriver) {}

  async acquire(
    jobId: string,
    url: string,
    identityContext: BrowserIdentityContext = 'principal',
  ): Promise<{ acquired: boolean; site: string; releasedSites: string[]; waitingJobs: string[] }> {
    const site = browserSite(url);
    if (identityContext === 'guest') {
      return { acquired: true, site, releasedSites: [], waitingJobs: [] };
    }
    return this.db.transaction(async () => {
      const at = new Date().toISOString();
      if (!(await isSiteHeldByOther(this.db, jobId, site, identityContext))) {
        await upsertActiveSiteLease(this.db, jobId, site, at, identityContext);
        return { acquired: true, site, releasedSites: [], waitingJobs: [] };
      }
      const { releasedSites, waitingJobs } = await enrollSiteWaiterAndEvictIdle(
        this.db,
        jobId,
        site,
        at,
        identityContext,
      );
      return { acquired: false, site, releasedSites, waitingJobs };
    });
  }

  async markIdle(jobId: string, site: string, identityContext: BrowserIdentityContext = 'principal'): Promise<void> {
    if (identityContext === 'guest') return;
    await this.db.transaction(async () => {
      const result = await this.db.run(
        "UPDATE gws_ea_browser_site_leases SET state = 'idle', updated_at = ? WHERE identity_context = ? AND job_id = ? AND site = ? AND state <> 'purchase'",
        new Date().toISOString(),
        identityContext,
        jobId,
        site,
      );
      if (!result.changes && !(await this.owned(jobId, site, identityContext))) {
        throw new Error('Site lease is not owned by this job');
      }
    });
  }

  async holdForPurchase(
    jobId: string,
    site: string,
    identityContext: BrowserIdentityContext = 'principal',
  ): Promise<void> {
    if (identityContext === 'guest') return;
    await this.db.transaction(async () => {
      const result = await this.db.run(
        "UPDATE gws_ea_browser_site_leases SET state = 'purchase', updated_at = ? WHERE identity_context = ? AND job_id = ? AND site = ?",
        new Date().toISOString(),
        identityContext,
        jobId,
        site,
      );
      if (!result.changes) throw new Error('Site lease is not owned by this job');
    });
  }

  async owned(jobId: string, site: string, identityContext: BrowserIdentityContext = 'principal'): Promise<boolean> {
    if (identityContext === 'guest') return true;
    return (
      (await this.db.get(
        'SELECT site FROM gws_ea_browser_site_leases WHERE identity_context = ? AND site = ? AND job_id = ?',
        identityContext,
        site,
        jobId,
      )) !== undefined
    );
  }

  /** Only active payment intents keep a site's purchase lease held. */
  async releaseUnheldPurchases(jobId: string, identityContext?: BrowserIdentityContext): Promise<string[]> {
    if (identityContext === 'guest') return [];
    if (!(await this.db.hasTable('gws_ea_browser_payment_intents'))) return [];
    return this.db.transaction(async () => {
      const intentSites = await this.db.all<{ site: string }>(
        `SELECT site FROM gws_ea_browser_payment_intents
         WHERE job_id = ? AND state IN (${ACTIVE_PAYMENT_INTENT_STATES_SQL})`,
        jobId,
      );
      const held = new Set(intentSites.map((row) => row.site));
      const leases =
        identityContext === undefined
          ? await this.db.all<{ site: string; identity_context: BrowserIdentityContext }>(
              "SELECT site, identity_context FROM gws_ea_browser_site_leases WHERE job_id = ? AND state = 'purchase'",
              jobId,
            )
          : await this.db.all<{ site: string; identity_context: BrowserIdentityContext }>(
              "SELECT site, identity_context FROM gws_ea_browser_site_leases WHERE identity_context = ? AND job_id = ? AND state = 'purchase'",
              identityContext,
              jobId,
            );
      const waiting = new Set<string>();
      for (const lease of leases) {
        if (!held.has(lease.site)) {
          for (const job of await this.release(jobId, lease.site, undefined, lease.identity_context)) waiting.add(job);
        }
      }
      return [...waiting];
    });
  }

  async release(
    jobId: string,
    site?: string,
    updatedBefore?: string,
    identityContext?: BrowserIdentityContext,
  ): Promise<string[]> {
    if (identityContext === 'guest') return [];
    const profiles: readonly ('principal' | 'assistant')[] =
      identityContext === undefined ? ['principal', 'assistant'] : [identityContext];
    return this.db.transaction(async () => {
      const credentials = await heldCredentialSites(jobId);
      const takeovers = await heldTakeoverSites(jobId, this.db);
      const cutoff = updatedBefore ?? null;
      const waiting = new Set<string>();
      for (const profile of profiles) {
        const held = (
          site === undefined
            ? await this.db.all<{ site: string }>(
                `SELECT site FROM gws_ea_browser_site_leases WHERE identity_context = ? AND job_id = ?
                   AND (CAST(? AS TEXT) IS NULL OR (state <> 'purchase' AND updated_at < ?))`,
                profile,
                jobId,
                cutoff,
                cutoff,
              )
            : await this.db.all<{ site: string }>(
                `SELECT site FROM gws_ea_browser_site_leases WHERE identity_context = ? AND job_id = ? AND site = ?
                   AND (CAST(? AS TEXT) IS NULL OR (state <> 'purchase' AND updated_at < ?))`,
                profile,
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
            profile,
            row.site,
            jobId,
            cutoff,
            cutoff,
          );
          if (!released.changes) continue;
          const waiters = await this.db.all<{ job_id: string }>(
            'SELECT job_id FROM gws_ea_browser_site_waiters WHERE identity_context = ? AND site = ? ORDER BY requested_at, job_id',
            profile,
            row.site,
          );
          for (const waiter of waiters) waiting.add(waiter.job_id);
          if (updatedBefore !== undefined) {
            await this.db.run(
              'DELETE FROM gws_ea_browser_site_waiters WHERE identity_context = ? AND job_id = ? AND site = ?',
              profile,
              jobId,
              row.site,
            );
          }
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
            profile,
            site,
          ))
        ) {
          for (const waiter of await this.db.all<{ job_id: string }>(
            'SELECT job_id FROM gws_ea_browser_site_waiters WHERE identity_context = ? AND site = ? ORDER BY requested_at, job_id',
            profile,
            site,
          )) {
            waiting.add(waiter.job_id);
          }
        }
        if (updatedBefore === undefined) {
          if (site === undefined) {
            await this.db.run(
              'DELETE FROM gws_ea_browser_site_waiters WHERE identity_context = ? AND job_id = ?',
              profile,
              jobId,
            );
          } else {
            await this.db.run(
              'DELETE FROM gws_ea_browser_site_waiters WHERE identity_context = ? AND job_id = ? AND site = ?',
              profile,
              jobId,
              site,
            );
          }
        }
      }
      return [...waiting];
    });
  }
}
