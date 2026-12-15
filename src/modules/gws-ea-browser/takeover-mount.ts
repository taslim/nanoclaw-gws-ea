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
import { readErrandActivity } from './errand-activity.js';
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
    if (!(await db.hasTable('gws_ea_browser_errands'))) return { line: 'Nothing waiting' };
    const counts = { attention: 0, live: 0, pending: 0, watch: 0, history: 0 };
    for (const { activity } of await readErrandActivity(db, (id) => errandCockpit.hasLiveErrand(id))) {
      counts[activity.kind] += 1;
    }
    const parts = [
      counts.attention ? (counts.attention === 1 ? '1 needs you' : `${counts.attention} need you`) : '',
      counts.live ? `${counts.live} live` : '',
      counts.pending ? `${counts.pending} pending` : '',
      counts.watch ? `${counts.watch} watching` : '',
    ];
    return { line: parts.filter(Boolean).join(' · ') || 'Nothing waiting' };
  } catch {
    return { line: '' };
  }
  /* eslint-enable no-catch-all/no-catch-all */
}

async function browserTakeoverAttention(): Promise<readonly AttentionItem[]> {
  /* eslint-disable no-catch-all/no-catch-all -- Home attention stays fast and non-throwing when DB is uninitialized */
  try {
    const db = getDb();
    if (!(await db.hasTable('gws_ea_browser_errands'))) return [];
    const items: AttentionItem[] = [];
    const nowMs = Date.now();
    for (const { errand, activity } of await readErrandActivity(db, (id) => errandCockpit.hasLiveErrand(id), {
      kind: 'attention',
    })) {
      if (activity.kind !== 'attention') continue;
      const site = errandDisplaySite(errand);
      const remaining = formatRemainingTime(activity.expiresAt, nowMs);
      items.push({
        title: stripUnsafeChars(errand.title) || site,
        detail: remaining ? `${activity.label} · ${remaining}` : activity.label,
        href: `/browser/${encodeURIComponent(errand.id)}`,
        action:
          errand.decision_id || errand.controller === 'awaiting_decision'
            ? 'Review'
            : errand.controller === 'principal_frozen' && errandCockpit.hasLiveErrand(errand.id)
              ? 'Resume'
              : 'Open',
        app: { name: site },
        urgent: errand.controller !== 'principal_paused' || Boolean(errand.decision_id),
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
    const errand = await new ErrandControlCoordinator(db).getErrand(decodeURIComponent(errandMatch[1]));
    if (errand) {
      return context?.hostAuthored === true || context?.sourceIsMain === true;
    }
  }
  return false;
}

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
  handler: (config, identity) => createTakeoverPageHandler({ hostname: config.hostname, identity }),
  upgrade: (config) => errandCockpit.createUpgradeHandler(config),
};
