import { getDb } from '../../db/connection.js';
import { DENY, defineGuardedAction } from '../../guard/index.js';
import type { PageSummary, PrincipalPageMount, PrincipalSubpathLinkContext } from '../gws-ea-web/mounts.js';
import { createTakeoverPageHandler } from './takeover-page.js';
import { TAKEOVER_ID_SOURCE, takeoverSessions } from './takeover-session.js';
import { getChallengeStopByTakeoverId, listActiveTakeovers } from './takeover-store.js';

const TAKEOVER_SUBPATH = new RegExp(`^\\/browser\\/(${TAKEOVER_ID_SOURCE})$`, 'u');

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
    if (count === 0) return { line: 'No checks waiting' };
    return { line: count === 1 ? '1 security check waiting' : `${count} security checks waiting` };
  } catch {
    return { line: '' };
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
  linkGuard: browserTakeoverPageGuard,
  allowSubpathLink: allowBrowserTakeoverSubpathLink,
  handler: (config, identity) => createTakeoverPageHandler({ hostname: config.hostname, identity }),
  upgrade: (config) => takeoverSessions.createUpgradeHandler(config),
};
