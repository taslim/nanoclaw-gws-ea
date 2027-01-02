import type { ElementHandle, Frame, Page } from 'playwright-core';
import { setTimeout as sleep } from 'node:timers/promises';
import { ActionRefusal, forbidden, invalidArgs } from '../../cli/delivery-action.js';
import { log } from '../../log.js';
import {
  browserDiagnosticsUnsafe,
  codeFieldFits,
  credentialFieldFits,
  httpsOrigin,
  type BrowserSecretField,
} from './authentication-signatures.js';
import {
  activateNativeCredentialControl,
  fillNativeCredentialGroup,
  inspectNativeCredentialControl,
  type NativeCredentialBinding,
  type NativeCredentialFacts,
  type NativeCredentialGroup,
} from './authentication-submit.js';
import { ErrandControlCoordinator, type BrowserIdentityContext } from './errands.js';
import { getLoginStore, LoginStoreError, registrableDomain } from './login-store.js';
import { credentialAttempts } from './credential-attempts.js';
import { SiteLeaseStore } from './leases.js';
import {
  ensureLeanNavigationGuard,
  ErrandFramesUnreadyError,
  ErrandSiteBusyError,
  withErrandNavigationGuard,
} from './navigation-guard.js';
import { withinTime } from './page-targets.js';
import {
  disposeBrowserRefs,
  pinBrowserRefs,
  readBrowserRef,
  type BrowserRef,
  type PinnedBrowserRef,
  type VaultSiteInfo,
} from './observe.js';
import {
  bindPageSecretDocuments,
  pageFieldHoldsHostSecret,
  registerPageAccount,
  registerPageRedaction,
  registerPageSecret,
  releasePageSecret,
} from './page-privacy.js';
import { carriesSecret, holdOnSite } from './submission-hold.js';
import { settleAfterAction } from './vendor/settling.js';
import { rememberWaitingPassword } from './waiting-password.js';
import type { BrowserExecutionContext } from './actions.js';

export interface BrowserSignInField {
  readonly field: BrowserSecretField;
  readonly target: PinnedBrowserRef;
}
export interface BoundBrowserSecretFields {
  readonly page: Page;
  readonly frame: Frame;
  readonly fields: readonly BrowserSignInField[];
  /** The control the host presses after filling; absent only for an account name the agent submits itself. */
  readonly submit?: PinnedBrowserRef;
  readonly origin: string;
  /** The registrable domain every filled value stays on. */
  readonly site: string;
  readonly native: NativeCredentialGroup;
}
export type BrowserSecretFillResult = {
  status:
    | 'filled'
    | 'submitted'
    | 'cleared_after_submit'
    | 'origin_mismatch'
    | 'wrong_identity'
    | 'no_item_for_site'
    | 'vault_unavailable'
    | 'site_busy';
  reason?: string;
};

export class BrowserOriginMismatchError extends Error {
  constructor() {
    super('origin_mismatch');
  }
}

export function assertBrowserSecretDiagnosticsSafe(): void {
  if (browserDiagnosticsUnsafe())
    throw forbidden(
      'Signing in is unavailable while browser diagnostics could expose credentials. Stop here and tell the agent that sent this errand that sign-in is unavailable.',
    );
}

const CLEAR_WAIT_MS = 5_000;

/** The page could not be held, so no value was offered to it. */
export class BrowserFillNotStartedError extends ActionRefusal {
  constructor() {
    super('forbidden', 'The host could not prepare this page for a sign-in. Take a fresh observation and try again.');
  }
}

const unsupported = (): ActionRefusal =>
  forbidden('The sign-in controls changed or include another action. Take a fresh observation.');
const unfit: Record<BrowserSecretField, string> = {
  username: 'A saved username goes only into an editable text, email or phone field. Take a fresh observation.',
  password: 'A saved password goes only into a masked password field. Take a fresh observation.',
  code: 'An emailed code goes only into a text field, never a card or password field. Take a fresh observation.',
};
const fits = (field: BrowserSecretField, facts: NativeCredentialFacts): boolean =>
  field === 'code'
    ? codeFieldFits(facts)
    : credentialFieldFits(field === 'username' ? 'username' : 'current_password', facts, 'rotation');

/** Why a saved login stays off this page, in words the agent can pass on. */
function siteMismatchReason(loginSite: string, pageSite: string | undefined): string {
  return `This saved login is for ${loginSite}, but this sign-in page is on ${pageSite ?? 'no public HTTPS site'}. The host fills a login only on its own site.`;
}

/** Nothing the browser chose may move between binding and disclosure; enabling a control is not a move. */
export const sameNativeCredentialBinding = (left: NativeCredentialGroup, right: NativeCredentialGroup): boolean => {
  const shape = (group: NativeCredentialGroup): string =>
    JSON.stringify(group, (key: string, value: unknown) =>
      key === 'readonly' || key === 'disabled' || key === 'required' ? undefined : value,
    );
  return shape(left) === shape(right);
};

export async function resolveErrandIdentityContext(
  context: Pick<BrowserExecutionContext, 'store' | 'job'>,
): Promise<BrowserIdentityContext | undefined> {
  if (!context.store?.db || !(await context.store.db.hasTable('gws_ea_browser_errands'))) return undefined;
  const errand = await new ErrandControlCoordinator(context.store.db).getErrand(context.job.id);
  return errand?.identity_context;
}

/** Runs a credential page step under the structural navigation guard and profile-scoped site lease. */
export async function withCredentialPageGuard<T>(
  context: BrowserExecutionContext,
  page: Page,
  step: () => Promise<T>,
  resolvedIdentity?: BrowserIdentityContext,
): Promise<T> {
  const identityContext = resolvedIdentity ?? (await resolveErrandIdentityContext(context));
  if (identityContext === undefined) {
    throw forbidden('Could not verify the errand account context; credential action refused.');
  }
  const windowId = context.runtime.tabManagerForErrand?.(context.job.id)?.windowIdForErrand(context.job.id);
  return withErrandNavigationGuard(
    {
      errandId: context.job.id,
      identityContext,
      leases: new SiteLeaseStore(context.store.db),
      ...(windowId !== undefined ? { windowId } : {}),
      onWakeWaiters: (ids) => context.wakeWaiters(ids, `${context.request.id}:credential-nav`),
    },
    page,
    step,
  );
}

/**
 * Bind the agent's fields as one group on `site`, its registrable domain: each field by its type, never by the
 * form around it, so JavaScript-controlled and formless pages bind like native forms. Where the values may go
 * once filled is decided at the submission, not here.
 */
export async function bindBrowserSecretFields(
  page: Page,
  fields: readonly BrowserSignInField[],
  submit: PinnedBrowserRef | undefined,
  site: string,
): Promise<BoundBrowserSecretFields> {
  const frame = fields[0]?.target.frame;
  const origin = frame && httpsOrigin(frame.url());
  if (
    !frame ||
    !origin ||
    registrableDomain(origin.origin) !== site ||
    fields.some(({ target }) => target.frame !== frame) ||
    (submit && submit.frame !== frame)
  )
    throw new BrowserOriginMismatchError();
  const elements = [...fields.map(({ target }) => target.element), ...(submit ? [submit.element] : [])];
  if (new Set(fields.map(({ field }) => field)).size !== fields.length || new Set(elements).size !== elements.length)
    throw unsupported();
  for (const element of elements) if ((await element.ownerFrame()) !== frame) throw new BrowserOriginMismatchError();
  const bound: NativeCredentialBinding[] = [];
  for (const { field, target } of fields) {
    const node = await inspectNativeCredentialControl(target.element, frame);
    if (!node || node.facts.tag !== 'INPUT' || node.facts.origin !== origin.origin) throw unsupported();
    // A read-only or disabled field only displays what the account already is; its value is not the host's to set.
    if (node.facts.readonly || node.facts.disabled) throw new BrowserOriginMismatchError();
    if (!fits(field, node.facts)) throw forbidden(unfit[field]);
    bound.push(node);
  }
  // A fill the agent submits itself anchors its document on its own field.
  const control = submit ? await inspectNativeCredentialControl(submit.element, frame) : bound[0];
  if (
    !control ||
    control.facts.origin !== origin.origin ||
    bound.some(
      (node) =>
        node.frameId !== control.frameId ||
        node.loaderId !== control.loaderId ||
        node.formBackendNodeId !== bound[0].formBackendNodeId,
    ) ||
    (control.formBackendNodeId !== null && control.formBackendNodeId !== bound[0].formBackendNodeId)
  )
    throw unsupported();
  return {
    page,
    frame,
    fields,
    ...(submit ? { submit } : {}),
    origin: origin.origin,
    site,
    native: { control, fields: bound },
  };
}

async function originMatches(binding: BoundBrowserSecretFields): Promise<boolean> {
  const origin = httpsOrigin(binding.frame.url());
  const elements = [
    ...binding.fields.map(({ target }) => target.element),
    ...(binding.submit ? [binding.submit.element] : []),
  ];
  return Boolean(
    origin &&
    origin.origin === binding.origin &&
    (await Promise.all(elements.map(async (element) => (await element.ownerFrame()) === binding.frame))).every(Boolean),
  );
}

/** No secret is ever passed to a Playwright evaluate expression, locator fill, logger or response. */
async function clearValueEverywhere(page: Page, value: string): Promise<boolean> {
  let complete = true;
  for (const frame of page.frames()) {
    let elements: ElementHandle[] = [];
    try {
      elements = await frame.locator('input,textarea').elementHandles();
      for (const element of elements) {
        if ((await element.inputValue()) !== value) continue;
        await element.evaluate((node) => {
          (node as unknown as { value: string }).value = '';
        });
        if ((await element.inputValue()) === value) complete = false;
      }
      // eslint-disable-next-line no-catch-all/no-catch-all -- unreadable frame leaves clear incomplete so caller closes page fail-closed
    } catch (_error) {
      if (!frame.isDetached()) complete = false;
    } finally {
      await Promise.all(elements.map((element) => element.dispose().catch(() => undefined)));
    }
  }
  return complete;
}

/** Resolves to whether `page` is gone for good, taking its Chrome with it if it will not close. */
export async function discardSecretPage(
  runtime: Pick<BrowserExecutionContext['runtime'], 'discardPage'>,
  jobId: string,
  page: Page,
): Promise<boolean> {
  return runtime.discardPage(jobId, page).then(
    () => true,
    () => {
      log.error('A page holding a filled secret could not be closed', { reason: 'browser_unavailable' });
      return false;
    },
  );
}

/**
 * After a host fill: clear every field still holding one of the values, then
 * release their active taint. Redaction and document taint stay for the
 * page's lifetime. A page that cannot be cleared is discarded instead. False
 * means a value may still be on a live page, so its hold must stay. Values
 * never `offered` to the page need no clearing, so a page that stopped
 * answering before its fill stays open.
 */
export async function settleFilledSecrets(
  context: {
    readonly runtime: Pick<BrowserExecutionContext['runtime'], 'discardPage'>;
    readonly job: Pick<BrowserExecutionContext['job'], 'id'>;
  },
  page: Page,
  values: readonly string[],
  offered: boolean,
): Promise<boolean> {
  const clear = async (): Promise<boolean> => {
    let complete = true;
    for (const value of values) if (!(await clearValueEverywhere(page, value))) complete = false;
    // A page's own script can put one value back while the next is cleared.
    return complete && (page.isClosed() || !(await pageFieldHoldsHostSecret(page)));
  };
  // A page whose script never yields answers no read.
  const cleared = !offered || (await withinTime(clear(), CLEAR_WAIT_MS).catch(() => false));
  if (!cleared && !page.isClosed() && !(await discardSecretPage(context.runtime, context.job.id, page))) return false;
  for (const value of values) releasePageSecret(page, value);
  return true;
}

/** Activate only within the caller's guarded action window. */
async function activateBoundBrowserSignIn(
  context: BrowserExecutionContext,
  binding: BoundBrowserSecretFields,
  values: readonly string[],
): Promise<void> {
  const until = Date.now() + Math.min(3000, Math.max(0, context.remaining() - 2000));
  for (;;) {
    assertBrowserSecretDiagnosticsSafe();
    const activated = await activateNativeCredentialControl(
      binding.frame,
      binding.native,
      values,
      context.assertActive,
    );
    if (activated === 'activated' || activated === 'uncertain') return;
    if (activated !== 'disabled' || Date.now() >= until) throw unsupported();
    await sleep(100);
  }
}

/**
 * Resolve only after the destination, current controls and profile-scoped site lease are checked.
 * A password or code is filled, submitted and cleared in this one call; while it is on the page,
 * no document request may carry it in its address, no document but a GET may leave its site
 * (which answers `origin_mismatch`), and no other request may carry it to another site.
 * An account name the agent submits itself stays in its field, redacted, for the agent's own press.
 */
export async function fillBoundBrowserSecrets(
  context: BrowserExecutionContext,
  binding: BoundBrowserSecretFields,
  resolve: () => Promise<readonly string[]>,
  usernameLabel?: string,
): Promise<BrowserSecretFillResult> {
  assertBrowserSecretDiagnosticsSafe();
  const { page, fields, submit } = binding;
  if (!submit && fields.some(({ field }) => field !== 'username')) throw unsupported();
  let values: readonly string[] = [];
  let navigated = false;
  let offered = false;
  let nativeFilled = false;
  let fillCompleted = false;
  let activationCompleted = false;
  let departed = false;
  let releaseHold: (() => void) | undefined;
  const navigation = (frame: Frame): void => {
    if (frame === binding.frame) navigated = true;
  };
  page.on('framenavigated', navigation);
  try {
    await context.assertActive();
    if (!(await originMatches(binding))) return { status: 'origin_mismatch' };
    const rebound = await bindBrowserSecretFields(page, fields, submit, binding.site);
    if (!sameNativeCredentialBinding(rebound.native, binding.native)) return { status: 'origin_mismatch' };
    const identityContext = await resolveErrandIdentityContext(context);
    const leases = new SiteLeaseStore(context.store.db);
    const lease = await leases.acquire(context.job.id, binding.origin, identityContext);
    await context.wakeWaiters(lease.waitingJobs, `${context.request.id}:sign-in-lease`);
    if (!lease.acquired) return { status: 'site_busy' };
    assertBrowserSecretDiagnosticsSafe();
    values = await resolve();
    await context.assertActive();
    if (values.length !== fields.length || values.some((value) => !value)) throw unsupported();
    if (!(await originMatches(binding))) return { status: 'origin_mismatch' };
    let current: BoundBrowserSecretFields;
    try {
      current = await bindBrowserSecretFields(page, fields, submit, binding.site);
      // eslint-disable-next-line no-catch-all/no-catch-all -- A changed or vanished renderer binding refuses without exposing page prose.
    } catch {
      return { status: 'origin_mismatch' };
    }
    if (!sameNativeCredentialBinding(current.native, rebound.native)) return { status: 'origin_mismatch' };
    const guard = await ensureLeanNavigationGuard(page);
    guard.setLeaseContext({ errandId: context.job.id, identityContext: identityContext ?? 'principal', leases });
    const secrets = values.filter((_value, index) => fields[index].field !== 'username');
    if (submit) {
      // From the first input callback until the values are cleared, page script cannot send them to another site.
      releaseHold = await holdOnSite(guard, binding.site, secrets, () => {
        departed = true;
      }).catch(() => {
        throw new BrowserFillNotStartedError();
      });
    }
    for (const [index, value] of values.entries()) {
      // An account name is no secret the page must hide: only redacted, it leaves the agent's own presses free.
      if (fields[index].field === 'username') {
        if (usernameLabel) registerPageAccount(page, value, usernameLabel);
        else registerPageRedaction(page, value);
      } else {
        registerPageSecret(page, value);
        await bindPageSecretDocuments(page, value);
      }
    }
    const fill = async (): Promise<void> => {
      assertBrowserSecretDiagnosticsSafe();
      offered = true;
      const filled = await fillNativeCredentialGroup(binding.frame, current.native, values, context.assertActive);
      nativeFilled = filled !== 'not_inserted';
      if (filled !== 'filled') throw unsupported();
      fillCompleted = true;
    };
    if (!submit) {
      await settleAfterAction(page, fill, {
        settleMs: 100,
        requestCapMs: Math.min(3_000, context.remaining()),
        capMs: Math.min(1_500, context.remaining()),
        signal: context.signal,
      });
      return { status: 'filled' };
    }
    await guard.runWithPolicy(
      {
        ...(binding.frame === page.mainFrame() ? { leasedSite: binding.site } : {}),
        async beforeNavigate(url, document) {
          if (!httpsOrigin(url.href) || carriesSecret(url, secrets)) {
            departed = true;
            return 'deny';
          }
          if (document.method.toUpperCase() !== 'GET' && registrableDomain(url.origin) !== binding.site) {
            departed = true;
            return 'deny';
          }
          return 'allow';
        },
      },
      async () => {
        await fill();
        await settleAfterAction(page, () => activateBoundBrowserSignIn(context, current, values), {
          settleMs: 250,
          requestCapMs: Math.min(5_000, context.remaining()),
          capMs: Math.min(2_500, context.remaining()),
          signal: context.signal,
        });
        activationCompleted = true;
      },
    );
    await context.assertActive();
    if (departed) return { status: 'origin_mismatch' };
    return { status: navigated ? 'submitted' : 'cleared_after_submit' };
  } catch (error) {
    if (error instanceof BrowserOriginMismatchError) return { status: 'origin_mismatch' };
    if (error instanceof ErrandSiteBusyError) return { status: 'site_busy' };
    if (error instanceof LoginStoreError) return { status: error.reason };
    // The guard refuses such a page before it runs the fill.
    if (error instanceof ErrandFramesUnreadyError) throw new BrowserFillNotStartedError();
    if (error instanceof ActionRefusal && !nativeFilled) throw error;
    throw forbidden('The host could not safely complete this sign-in. Take a fresh observation.');
  } finally {
    page.off('framenavigated', navigation);
    // Keep a carried account name after activation or navigation, or in its field for the agent's own press;
    // a refused fill has no next step to preserve.
    const clearUsername = nativeFilled && (submit ? !activationCompleted && !navigated : !fillCompleted);
    const secrets = values.filter((_value, index) => fields[index]?.field !== 'username' || clearUsername);
    if (!secrets.length || (await settleFilledSecrets(context, page, secrets, offered))) releaseHold?.();
  }
}

interface FillSecretPayload extends Record<string, unknown> {
  item_handle: string;
  username?: BrowserRef;
  password?: BrowserRef;
  submit?: BrowserRef;
}
export function validateFillSecret(content: Record<string, unknown>): FillSecretPayload {
  const handle = content.item_handle;
  if (
    Object.keys(content).some(
      (key) =>
        !['action', 'requestId', 'budget_ms', 'mode', 'item_handle', 'username', 'password', 'submit'].includes(key),
    ) ||
    typeof handle !== 'string' ||
    !/^vault_[a-z\d_-]{1,100}$/iu.test(handle) ||
    (content.username === undefined && content.password === undefined)
  )
    throw invalidArgs('Choose a listed saved login and its current username and/or password fields.');
  // The host submits a password in the same call it fills it, so a password always needs its control.
  if (content.password !== undefined && content.submit === undefined)
    throw invalidArgs('Choose the control that submits the password field.');
  const message = 'Choose the current sign-in fields and submit control from a fresh observation.';
  return {
    item_handle: handle,
    ...(content.username === undefined ? {} : { username: readBrowserRef(content.username, message) }),
    ...(content.password === undefined ? {} : { password: readBrowserRef(content.password, message) }),
    ...(content.submit === undefined ? {} : { submit: readBrowserRef(content.submit, message) }),
  };
}
export async function executeFillSecret(
  context: BrowserExecutionContext,
  content: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const payload = validateFillSecret(content);
  const identityContext = await resolveErrandIdentityContext(context);
  if (identityContext === undefined) {
    return {
      status: 'wrong_identity',
      reason: 'Could not verify the errand account context; saved logins cannot be filled.',
    };
  }
  if (identityContext === 'guest') {
    return {
      status: 'wrong_identity',
      reason: 'Guest errands cannot fill saved logins. Start an assistant or principal errand instead.',
    };
  }
  const page = await context.page();
  try {
    return await withCredentialPageGuard(
      context,
      page,
      async () => {
        let refs = new Map<string, PinnedBrowserRef>();
        try {
          await context.assertActive();
          const chosen = (['username', 'password'] as const).flatMap((field) =>
            payload[field] ? [{ field, ref: payload[field] }] : [],
          );
          refs = await pinBrowserRefs(page, [
            ...chosen.map(({ ref }) => ref),
            ...(payload.submit ? [payload.submit] : []),
          ]);
          const store = await getLoginStore();
          const login = await store.get(payload.item_handle);
          const loginAccount = await credentialAttempts.accountForLogin(login);
          if (identityContext !== loginAccount) {
            return {
              status: 'wrong_identity',
              reason: `This saved login belongs to ${loginAccount}, but this errand runs in ${identityContext} context.`,
            };
          }
          const pageSite = registrableDomain(refs.get(chosen[0].ref.ref)!.frame.url());
          if (pageSite !== login.domain)
            return { status: 'origin_mismatch', reason: siteMismatchReason(login.domain, pageSite) };
          const binding = await bindBrowserSecretFields(
            page,
            chosen.map(({ field, ref }) => ({ field, target: refs.get(ref.ref)! })),
            payload.submit && refs.get(payload.submit.ref),
            login.domain,
          );
          const label = savedUsernameLabel(login.id, loginAccount);
          const read = async (field: 'username' | 'password'): Promise<string> => {
            const value = await store.secret(payload.item_handle, field, binding.origin);
            if ((await store.get(payload.item_handle)).version !== login.version)
              throw new LoginStoreError('origin_mismatch');
            return value;
          };
          const result = await fillBoundBrowserSecrets(
            context,
            binding,
            async () => {
              const values: string[] = [];
              for (const { field } of chosen) {
                await context.assertActive();
                values.push(await read(field));
              }
              return values;
            },
            label,
          );
          const field = binding.native.fields[chosen.findIndex((choice) => choice.field === 'password')];
          if (field && result.status === 'cleared_after_submit')
            rememberWaitingPassword(page, {
              frame: binding.frame,
              site: binding.site,
              field,
              read: () => read('password'),
            });
          return result;
        } catch (error) {
          if (error instanceof BrowserOriginMismatchError) return { status: 'origin_mismatch' };
          if (error instanceof ErrandSiteBusyError) return { status: 'site_busy' };
          if (error instanceof LoginStoreError) return { status: error.reason };
          if (error instanceof ActionRefusal) throw error;
          throw forbidden('Choose current sign-in fields and their submit control from a fresh observation.');
        } finally {
          await disposeBrowserRefs(refs);
        }
      },
      identityContext,
    );
  } catch (error) {
    if (error instanceof ErrandSiteBusyError) return { status: 'site_busy' };
    throw error;
  }
}

function savedUsernameLabel(handle: string, account: 'assistant' | 'principal'): string {
  return `[the ${account}'s saved username (${handle})]`;
}

const OTHER_ACCOUNT_USERNAME_LABEL = '[saved account username]';

export async function readVaultSiteInfo(
  origins: readonly string[],
  assertActive: () => Promise<void>,
  identityContext?: BrowserIdentityContext,
): Promise<VaultSiteInfo> {
  if (identityContext === undefined || identityContext === 'guest') {
    return { info: { vault_items: [] }, accounts: [] };
  }
  try {
    const items = new Map<string, { item_handle: string; title: string; account: 'assistant' | 'principal' }>();
    const seenAccountIds = new Set<string>();
    const accounts: { name: string; label: string }[] = [];
    const store = await getLoginStore();
    for (const frameOrigin of origins) {
      await assertActive();
      const choices = await store.forOrigin(frameOrigin);
      for (const item of choices) {
        if (seenAccountIds.has(item.id)) continue;
        seenAccountIds.add(item.id);
        await assertActive();
        const account = await credentialAttempts.accountForLogin(item);
        // Always collect username redactions for both account types so mixed-account pages cannot leak raw usernames,
        // without disclosing another profile's vault handle in observation text.
        if (account !== identityContext) {
          accounts.push({ name: item.username, label: OTHER_ACCOUNT_USERNAME_LABEL });
          continue;
        }
        accounts.push({ name: item.username, label: savedUsernameLabel(item.id, account) });
        items.set(item.id, { item_handle: item.id, title: item.title, account });
      }
    }
    return { info: { vault_items: [...items.values()] }, accounts };
    // eslint-disable-next-line no-catch-all/no-catch-all -- optional login metadata becomes a constant status, never a failed observation
  } catch (_error) {
    return { info: { vault_status: 'vault_unavailable' }, accounts: [] };
  }
}
