import { readWebPolicy } from '../gws-ea-web/policy.js';
import { getLoginStore, loginStoreAvailability, LoginStoreError, type LoginStoreAvailability } from './login-store.js';
import type { BrowserRuntime } from './runtime.js';

export interface BrowserWebReadiness {
  readonly available: boolean;
  readonly hostname?: string;
  readonly reason?: string;
}

/** Host-only listener facts never include endpoints, browser IDs, page text or credentials. */
export async function browserHealth(state: ReturnType<BrowserRuntime['state']>): Promise<
  {
    schemaVersion: 1;
    credentialAttempts: number | null;
    loginStore: LoginStoreAvailability;
    web: BrowserWebReadiness;
  } & ReturnType<BrowserRuntime['state']>
> {
  let credentialAttempts: number | null = null;
  let loginStore: LoginStoreAvailability;
  try {
    const store = await getLoginStore();
    credentialAttempts = await store.unresolvedAttemptCount();
    loginStore = await loginStoreAvailability(store);
  } catch (error) {
    if (!(error instanceof LoginStoreError)) throw error;
    loginStore = { available: false, reason: 'keychain_unavailable' };
  }
  let web: BrowserWebReadiness;
  try {
    const policy = await readWebPolicy();
    web =
      policy.status === 'enabled'
        ? { available: true, hostname: policy.config.hostname }
        : { available: false, reason: policy.status === 'disabled' ? 'web_disabled' : policy.reason };
    // eslint-disable-next-line no-catch-all/no-catch-all -- Web readiness never fails browser health observation.
  } catch {
    web = { available: false, reason: 'web_unavailable' };
  }
  return { schemaVersion: 1, ...state, credentialAttempts, loginStore, web };
}
