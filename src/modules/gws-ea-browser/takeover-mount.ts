import { getDb } from '../../db/connection.js';
import { ALLOW, DENY, defineGuardedAction } from '../../guard/index.js';
import { readMainAgentGroupId } from '../gws-ea-profile/db.js';
import type {
  AttentionItem,
  PageSummary,
  PrincipalPageMount,
  PrincipalSubpathLinkContext,
} from '../gws-ea-web/mounts.js';
import { ERRAND_ID_SOURCE, errandCockpit, stripUnsafeChars } from './errand-cockpit-session.js';
import { ErrandControlCoordinator, type BrowserErrandRow } from './errands.js';
import { registrableSite } from './navigation-guard.js';
import { createTakeoverPageHandler, formatRemainingTime } from './takeover-page.js';

export { ERRAND_ID_SOURCE };
const BROWSER_SUBPATH = new RegExp(`^\\/browser\\/(${ERRAND_ID_SOURCE})$`, 'u');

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
    const [hasErrands, hasDecisions] = await Promise.all([
      db.hasTable('gws_ea_browser_errands'),
      db.hasTable('gws_ea_browser_decisions'),
    ]);
    if (!hasErrands) return { line: 'Nothing waiting' };
    const [errands, openDecisionRows] = await Promise.all([
      db.all<Pick<BrowserErrandRow, 'id' | 'controller'>>(
        "SELECT id, controller FROM gws_ea_browser_errands WHERE controller NOT IN ('completed', 'cancelled') ORDER BY updated_at DESC, id DESC",
      ),
      hasDecisions
        ? db.all<{ errand_id: string }>("SELECT DISTINCT errand_id FROM gws_ea_browser_decisions WHERE status = 'open'")
        : Promise.resolve([]),
    ]);

    let needsYou = 0;
    let active = 0;
    const openDecisions = new Set(openDecisionRows.map((row) => row.errand_id));
    for (const errand of errands) {
      const needsAttention =
        openDecisions.has(errand.id) ||
        errand.controller === 'awaiting_decision' ||
        errand.controller === 'principal_frozen' ||
        errand.controller === 'principal_interrupted';
      if (needsAttention) needsYou += 1;
      else active += 1;
    }
    if (needsYou === 0 && active === 0) return { line: 'Nothing waiting' };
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
    const [hasErrands, hasDecisions] = await Promise.all([
      db.hasTable('gws_ea_browser_errands'),
      db.hasTable('gws_ea_browser_decisions'),
    ]);
    if (!hasErrands) return [];
    const [errands, openDecisions] = await Promise.all([
      db.all<Pick<BrowserErrandRow, 'id' | 'title' | 'current_url' | 'controller' | 'hold_expires_at'>>(
        hasDecisions
          ? "SELECT id, title, current_url, controller, hold_expires_at FROM gws_ea_browser_errands WHERE controller NOT IN ('completed', 'cancelled') AND (controller IN ('awaiting_decision', 'principal', 'principal_frozen', 'principal_paused', 'principal_interrupted') OR id IN (SELECT errand_id FROM gws_ea_browser_decisions WHERE status = 'open')) ORDER BY updated_at DESC, id DESC"
          : "SELECT id, title, current_url, controller, hold_expires_at FROM gws_ea_browser_errands WHERE controller IN ('awaiting_decision', 'principal', 'principal_frozen', 'principal_paused', 'principal_interrupted') ORDER BY updated_at DESC, id DESC",
      ),
      hasDecisions
        ? db.all<{ errand_id: string; kind: string; expires_at: string | null }>(
            "SELECT errand_id, kind, expires_at FROM gws_ea_browser_decisions WHERE status = 'open' ORDER BY created_at ASC",
          )
        : Promise.resolve([]),
    ]);

    const items: AttentionItem[] = [];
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
  return false;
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
  upgrade: (config) => errandCockpit.createUpgradeHandler(config),
};
