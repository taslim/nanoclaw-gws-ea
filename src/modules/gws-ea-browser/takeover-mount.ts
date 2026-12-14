import { getDb } from '../../db/connection.js';
import { ALLOW, DENY, defineGuardedAction } from '../../guard/index.js';
import { readMainAgentGroupId } from '../gws-ea-profile/db.js';
import type {
  AttentionItem,
  PageSummary,
  PrincipalPageMount,
  PrincipalSubpathLinkContext,
} from '../gws-ea-web/mounts.js';
import { ErrandControlCoordinator, type BrowserErrandRow } from './errands.js';
import { registrableSite } from './navigation-guard.js';
import { createTakeoverPageHandler, formatRemainingTime } from './takeover-page.js';
import { stripUnsafeChars, TAKEOVER_ID_PATTERN, TAKEOVER_ID_SOURCE, takeoverSessions } from './takeover-session.js';
import { getChallengeStopByTakeoverId, listActiveTakeovers } from './takeover-store.js';

export const ERRAND_ID_SOURCE = '[A-Za-z0-9][A-Za-z0-9_-]{0,63}';
export const ERRAND_ID_PATTERN = new RegExp(`^${ERRAND_ID_SOURCE}$`, 'u');
const BROWSER_SUBPATH = new RegExp(`^\\/browser\\/(${ERRAND_ID_SOURCE})$`, 'u');
const LEGACY_TAKEOVER_SUBPATH = new RegExp(`^\\/browser\\/(${TAKEOVER_ID_SOURCE})$`, 'u');

function displaySite(site: string): string {
  return stripUnsafeChars(site).replace(/^www\./u, '');
}

function errandDisplaySite(errand: Pick<BrowserErrandRow, 'title' | 'current_url'>): string {
  if (errand.current_url) {
    const site = registrableSite(errand.current_url);
    if (site) return displaySite(site);
  }
  return stripUnsafeChars(errand.title) || 'Browser errand';
}

export const browserTakeoverPageGuard = defineGuardedAction({
  action: 'gws_ea_browser.takeover_page',
  async decide({ actor }) {
    if (actor.kind !== 'agent') return DENY('Only the main assistant may obtain the principal browser link.');
    const mainGroupId = (await getDb().hasTable('gws_ea_profile')) ? await readMainAgentGroupId() : null;
    if (mainGroupId && actor.agentGroupId === mainGroupId) {
      return ALLOW('Main may obtain the principal browser page address.');
    }
    return DENY('Only the main assistant may obtain the principal browser page address.');
  },
});

async function browserTakeoverSummary(): Promise<PageSummary> {
  /* eslint-disable no-catch-all/no-catch-all -- Home summary stays fast and non-throwing when DB is uninitialized */
  try {
    const db = getDb();
    const [hasErrands, hasDecisions, hasStops] = await Promise.all([
      db.hasTable('gws_ea_browser_errands'),
      db.hasTable('gws_ea_browser_decisions'),
      db.hasTable('gws_ea_browser_challenge_stops'),
    ]);
    const [errands, openDecisionRows, stops] = await Promise.all([
      hasErrands
        ? db.all<Pick<BrowserErrandRow, 'id' | 'controller'>>(
            "SELECT id, controller FROM gws_ea_browser_errands WHERE controller NOT IN ('completed', 'cancelled') ORDER BY updated_at DESC, id DESC",
          )
        : Promise.resolve([]),
      hasErrands && hasDecisions
        ? db.all<{ errand_id: string }>("SELECT DISTINCT errand_id FROM gws_ea_browser_decisions WHERE status = 'open'")
        : Promise.resolve([]),
      hasStops ? listActiveTakeovers(db) : Promise.resolve([]),
    ]);

    let errandNeedsYou = 0;
    let legacyStops = 0;
    let active = 0;
    const seenIds = new Set<string>();
    const openDecisions = new Set(openDecisionRows.map((row) => row.errand_id));
    const validStops = stops.filter((stop) => stop.takeover_id !== null && TAKEOVER_ID_PATTERN.test(stop.takeover_id));
    const activeStopJobIds = new Set(validStops.map((stop) => stop.job_id));
    for (const errand of errands) {
      seenIds.add(errand.id);
      const needsAttention =
        openDecisions.has(errand.id) ||
        activeStopJobIds.has(errand.id) ||
        errand.controller === 'awaiting_decision' ||
        errand.controller === 'principal_frozen' ||
        errand.controller === 'principal_interrupted';
      if (needsAttention) errandNeedsYou += 1;
      else active += 1;
    }
    for (const stop of validStops) {
      if (!seenIds.has(stop.job_id)) legacyStops += 1;
    }
    const needsYou = errandNeedsYou + legacyStops;
    if (needsYou === 0 && active === 0) return { line: 'Nothing waiting' };
    if (errandNeedsYou === 0 && active === 0 && legacyStops > 0) {
      return { line: legacyStops === 1 ? '1 check waiting' : `${legacyStops} checks waiting` };
    }
    if (needsYou > 0 && active > 0) return { line: `${needsYou} needs you · ${active} active` };
    if (needsYou > 0) return { line: needsYou === 1 ? '1 needs you' : `${needsYou} need you` };
    return { line: active === 1 ? '1 active' : `${active} active` };
  } catch {
    return { line: '' };
  }
  /* eslint-enable no-catch-all/no-catch-all */
}

async function browserTakeoverAttention(): Promise<readonly AttentionItem[]> {
  /* eslint-disable no-catch-all/no-catch-all -- Home attention stays fast and non-throwing when DB is uninitialized */
  try {
    const db = getDb();
    const [hasErrands, hasDecisions, hasStops] = await Promise.all([
      db.hasTable('gws_ea_browser_errands'),
      db.hasTable('gws_ea_browser_decisions'),
      db.hasTable('gws_ea_browser_challenge_stops'),
    ]);
    const [errands, openDecisions, stops] = await Promise.all([
      hasErrands
        ? db.all<Pick<BrowserErrandRow, 'id' | 'title' | 'current_url' | 'controller' | 'hold_expires_at'>>(
            hasDecisions
              ? "SELECT id, title, current_url, controller, hold_expires_at FROM gws_ea_browser_errands WHERE controller NOT IN ('completed', 'cancelled') AND (controller IN ('awaiting_decision', 'principal', 'principal_frozen', 'principal_paused', 'principal_interrupted') OR id IN (SELECT errand_id FROM gws_ea_browser_decisions WHERE status = 'open')) ORDER BY updated_at DESC, id DESC"
              : "SELECT id, title, current_url, controller, hold_expires_at FROM gws_ea_browser_errands WHERE controller IN ('awaiting_decision', 'principal', 'principal_frozen', 'principal_paused', 'principal_interrupted') ORDER BY updated_at DESC, id DESC",
          )
        : Promise.resolve([]),
      hasErrands && hasDecisions
        ? db.all<{ errand_id: string; kind: string; expires_at: string | null }>(
            "SELECT errand_id, kind, expires_at FROM gws_ea_browser_decisions WHERE status = 'open' ORDER BY created_at ASC",
          )
        : Promise.resolve([]),
      hasStops ? listActiveTakeovers(db) : Promise.resolve([]),
    ]);

    const items: AttentionItem[] = [];
    const seenErrandIds = new Set<string>();
    const nowMs = Date.now();
    const decisionByErrand = new Map(openDecisions.map((row) => [row.errand_id, row]));

    for (const errand of errands) {
      const openDecision = decisionByErrand.get(errand.id);
      const needsAttention =
        openDecision !== undefined ||
        errand.controller === 'awaiting_decision' ||
        errand.controller === 'principal' ||
        errand.controller === 'principal_frozen' ||
        errand.controller === 'principal_paused' ||
        errand.controller === 'principal_interrupted';
      if (!needsAttention) continue;
      seenErrandIds.add(errand.id);
      const site = errandDisplaySite(errand);
      const remaining = formatRemainingTime(openDecision?.expires_at ?? errand.hold_expires_at, nowMs);
      let detail: string;
      let action = 'Open';
      let urgent = true;
      if (openDecision || errand.controller === 'awaiting_decision') {
        detail = remaining ? `Decision needed · ${remaining}` : 'Decision needed';
        action = 'Review';
      } else if (errand.controller === 'principal_frozen') {
        detail = remaining ? `Control paused · ${remaining}` : 'Control paused';
        action = 'Resume';
      } else if (errand.controller === 'principal_interrupted') {
        detail = 'Interrupted after restart';
      } else if (errand.controller === 'principal_paused') {
        detail = remaining ? `Paused · ${remaining}` : 'Paused';
        urgent = false;
      } else {
        detail = remaining ? `In your control · ${remaining}` : 'In your control';
      }
      items.push({
        title: stripUnsafeChars(errand.title) || site,
        detail,
        href: `/browser/${encodeURIComponent(errand.id)}`,
        action,
        app: { name: site },
        urgent,
      });
    }

    for (const stop of stops) {
      if (!stop.takeover_id || !TAKEOVER_ID_PATTERN.test(stop.takeover_id)) continue;
      if (seenErrandIds.has(stop.job_id)) continue;
      const site = displaySite(stop.site);
      const remaining = formatRemainingTime(stop.expires_at, nowMs);
      items.push({
        title: site,
        detail: remaining ? `Security check · ${remaining}` : 'Security check',
        href: `/browser/${encodeURIComponent(stop.takeover_id)}`,
        action: 'Open',
        app: { name: site },
        urgent: true,
      });
    }
    return items;
  } catch {
    return [];
  }
  /* eslint-enable no-catch-all/no-catch-all */
}

async function allowBrowserTakeoverSubpathLink(
  pathname: string,
  context?: PrincipalSubpathLinkContext,
): Promise<boolean> {
  const db = getDb();
  const errandMatch = BROWSER_SUBPATH.exec(pathname);
  if (errandMatch && (await db.hasTable('gws_ea_browser_errands'))) {
    const errand = await new ErrandControlCoordinator(db).getErrand(errandMatch[1]);
    if (errand) {
      return context?.hostAuthored === true || context?.sourceIsMain === true;
    }
  }
  if (context?.hostAuthored !== true) return false;
  const legacyMatch = LEGACY_TAKEOVER_SUBPATH.exec(pathname);
  if (!legacyMatch || !(await db.hasTable('gws_ea_browser_challenge_stops'))) return false;
  const stop = await getChallengeStopByTakeoverId(db, legacyMatch[1]);
  if (!stop) return false;
  if (context.terminalCardEdit === true) return true;
  return stop.status === 'active';
}

const RECEIPT_AUTHORED_PATH =
  /^\/browser\/(?:unmatched|[A-Za-z0-9][A-Za-z0-9_-]{0,63})\/receipts\/[A-Za-z0-9_-]+\/(?:preview|files\/[A-Za-z0-9_-]+)$/u;

export const browserTakeoverWebMount: PrincipalPageMount = {
  name: 'browser',
  audience: 'principal',
  path: '/browser',
  methods: ['GET', 'HEAD', 'POST'],
  title: 'Browser',
  icon: 'globe',
  summary: browserTakeoverSummary,
  attention: browserTakeoverAttention,
  linkGuard: browserTakeoverPageGuard,
  allowSubpathLink: allowBrowserTakeoverSubpathLink,
  authoredContent: (pathname) => RECEIPT_AUTHORED_PATH.test(pathname),
  handler: (config, identity) => createTakeoverPageHandler({ hostname: config.hostname, identity }),
  upgrade: (config) => takeoverSessions.createUpgradeHandler(config),
};
