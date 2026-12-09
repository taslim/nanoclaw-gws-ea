import { ALLOW, DENY, defineGuardedAction, type GuardActor } from '../../../guard/index.js';
import type { PageSummary, PrincipalPageMount } from '../../gws-ea-web/mounts.js';
import { hasBrowserAccess, isMainAgentGroup } from '../access.js';
import { CredentialAttempts } from '../credential-attempts.js';
import { getLoginStore, LoginStoreError } from '../login-store.js';
import { createLoginsPageHandler } from './page.js';

export const loginsPageGuard = defineGuardedAction({
  action: 'gws_ea_browser.logins_page',
  async decide({ actor }) {
    return actor.kind === 'agent' && (await hasBrowserAccess(actor.agentGroupId))
      ? ALLOW("An agent with browser access asks for the principal's logins page.")
      : DENY("Only an agent with browser access may obtain the principal's logins page.");
  },
});

export interface SavedLoginLinkFact {
  readonly domain: string;
  readonly title: string;
  readonly account: 'assistant' | 'principal';
}

export type LoginsLinkFacts =
  { readonly logins: readonly SavedLoginLinkFact[] } | { readonly vault_status: 'vault_unavailable' };

/** Main learns which sites have saved logins (domain, title, account kind), never usernames, handles or passwords. */
export async function loginsLinkFacts(actor: GuardActor): Promise<LoginsLinkFacts | undefined> {
  if (actor.kind !== 'agent' || !(await isMainAgentGroup(actor.agentGroupId))) return undefined;
  try {
    const store = await getLoginStore();
    const attempts = new CredentialAttempts({ store });
    const logins: SavedLoginLinkFact[] = [];
    for (const item of await store.all()) {
      logins.push({
        domain: item.domain,
        title: item.title,
        account: await attempts.accountForLogin(item),
      });
    }
    return { logins };
  } catch (error) {
    if (error instanceof LoginStoreError) return { vault_status: 'vault_unavailable' };
    throw error;
  }
}

async function loginsLine(): Promise<string> {
  try {
    const store = await getLoginStore();
    if (!(await store.availability()).available) return 'Unavailable';
    const count = (await store.all()).length;
    return count === 0 ? 'No logins yet' : count === 1 ? '1 login' : `${count} logins`;
  } catch (error) {
    if (error instanceof LoginStoreError) return 'Unavailable';
    throw error;
  }
}

export async function loginsSummary(): Promise<PageSummary> {
  return { line: await loginsLine() };
}

export const loginsWebMount: PrincipalPageMount = {
  name: 'logins',
  audience: 'principal',
  path: '/logins',
  methods: ['GET', 'HEAD', 'POST'],
  title: 'Logins',
  icon: 'key',
  summary: loginsSummary,
  linkGuard: loginsPageGuard,
  linkFacts: loginsLinkFacts,
  handler: (config, identity) => createLoginsPageHandler({ hostname: config.hostname, identity }),
};
