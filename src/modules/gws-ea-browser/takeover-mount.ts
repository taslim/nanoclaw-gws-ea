import { getDb } from '../../db/connection.js';
import { DENY, defineGuardedAction } from '../../guard/index.js';
import type {
  AttentionItem,
  PageSummary,
  PrincipalPageMount,
  PrincipalSubpathLinkContext,
} from '../gws-ea-web/mounts.js';
import { createTakeoverPageHandler, formatRemainingTime } from './takeover-page.js';
import { stripUnsafeChars, TAKEOVER_ID_PATTERN, TAKEOVER_ID_SOURCE, takeoverSessions } from './takeover-session.js';
import { getChallengeStopByTakeoverId, listActiveTakeovers } from './takeover-store.js';

const TAKEOVER_SUBPATH = new RegExp(`^\\/browser\\/(${TAKEOVER_ID_SOURCE})$`, 'u');

function displaySite(site: string): string {
  return stripUnsafeChars(site).replace(/^www\./u, '');
}

export const browserTakeoverPageGuard = defineGuardedAction({
  action: 'gws_ea_browser.takeover_page',
  decide() {
    return DENY('Browser handoff links are sent directly by the host when a website asks for a security check.');
  },
});

async function browserTakeoverSummary(): Promise<PageSummary> {
  /* eslint-disable no-catch-all/no-catch-all -- Home summary stays fast and non-throwing when DB is uninitialized */
  try {
    const count = (await listActiveTakeovers(getDb())).length;
    if (count === 0) return { line: 'Nothing waiting' };
    return { line: count === 1 ? '1 check waiting' : `${count} checks waiting` };
  } catch {
    return { line: '' };
  }
  /* eslint-enable no-catch-all/no-catch-all */
}

async function browserTakeoverAttention(): Promise<readonly AttentionItem[]> {
  /* eslint-disable no-catch-all/no-catch-all -- Home attention stays fast and non-throwing when DB is uninitialized */
  try {
    const stops = await listActiveTakeovers(getDb());
    const nowMs = Date.now();
    return stops
      .filter((stop): stop is typeof stop & { readonly takeover_id: string } =>
        Boolean(stop.takeover_id && TAKEOVER_ID_PATTERN.test(stop.takeover_id)),
      )
      .map((stop): AttentionItem => {
        const site = displaySite(stop.site);
        const remaining = formatRemainingTime(stop.expires_at, nowMs);
        return {
          title: site,
          detail: remaining ? `Security check · ${remaining}` : 'Security check',
          href: `/browser/${encodeURIComponent(stop.takeover_id)}`,
          action: 'Open',
          app: { name: site },
          urgent: true,
        };
      });
  } catch {
    return [];
  }
  /* eslint-enable no-catch-all/no-catch-all */
}

async function allowBrowserTakeoverSubpathLink(
  pathname: string,
  context?: PrincipalSubpathLinkContext,
): Promise<boolean> {
  if (context?.hostAuthored !== true) return false;
  const match = TAKEOVER_SUBPATH.exec(pathname);
  if (!match) return false;
  const stop = await getChallengeStopByTakeoverId(getDb(), match[1]);
  if (!stop) return false;
  if (context.terminalCardEdit === true) return true;
  return stop.status === 'active';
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
  upgrade: (config) => takeoverSessions.createUpgradeHandler(config),
};
