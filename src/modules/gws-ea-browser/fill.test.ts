import { closeDb, getDb, initSqliteTestDb } from '../../db/connection.js';
import { initTestDb, runMigrations } from '../../db/index.js';
import Database from 'better-sqlite3';
import { SqliteDriver } from '../../db/drivers/sqlite.js';
import '../gws-ea-profile/index.js';
import { recordWebAlias } from '../gws-ea-profile/testing/web-alias.js';
import { BrowserStore } from './db.js';
import { browserSiteLeasesMigration, browserSiteLeasesProfileMigration } from './migration.js';
import { SiteLeaseStore } from './leases.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Page } from 'playwright-core';
import {
  readVaultSiteInfo,
  bindBrowserSecretFields,
  BrowserFillNotStartedError,
  BrowserOriginMismatchError,
  executeFillSecret,
  fillBoundBrowserSecrets,
  validateFillSecret,
} from './fill.js';
import type { BrowserExecutionContext } from './actions.js';
import type { PinnedBrowserRef } from './observe.js';
import { observePage, configureBrowserSiteInfo } from './observe.js';
import { pageFieldHoldsHostSecret, pageHasSecret, pageSecretHooks, registerPageSecret } from './page-privacy.js';
import * as navigation from './navigation-guard.js';
import * as nativeAuthentication from './authentication-submit.js';
import { credentialAttempts } from './credential-attempts.js';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as loginStoreModule from './login-store.js';
import { LoginStoreError } from './login-store.js';
import { testLoginStore } from './testing/login-store.js';

const SECRET = 'fixture-secret-must-stay-host-only';
let directory: string;
let storeFixture: ReturnType<typeof testLoginStore>;
beforeEach(async () => {
  const initDb = await initSqliteTestDb();
  await browserSiteLeasesMigration.up(initDb);
  await browserSiteLeasesProfileMigration.up(initDb);
  directory = await mkdtemp(path.join(os.tmpdir(), 'fill-store-'));
  storeFixture = testLoginStore(path.join(directory, 'browser'));
  vi.spyOn(loginStoreModule, 'getLoginStore').mockResolvedValue(storeFixture.store);
  vi.spyOn(pageSecretHooks, 'readPageSecretValues').mockResolvedValue({ values: [], expiry: [] });
  configureBrowserSiteInfo({ vault: readVaultSiteInfo });
  // A nonempty relative root is unavailable and cannot fall back to the operator's .env.
  vi.stubEnv('GWS_EA_BROWSER_ROOT', 'unconfigured-browser-root');
});
afterEach(async () => {
  await closeDb();
  await rm(directory, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
function fixture(origin = 'https://www.shop.example') {
  let url = `${origin}/login`;
  const nodes: Array<{ value: string }> = [];
  const form = {
    action: `${origin}/login`,
    method: 'post',
    target: '',
  };
  const field = {
    tagName: 'INPUT',
    type: 'password',
    name: 'password',
    value: '',
    form,
    isConnected: true,
    getAttribute(name: string): string | null {
      return (
        ({ autocomplete: 'current-password', type: this.type, name: this.name } as Record<string, string>)[name] ?? null
      );
    },
  };
  const button = {
    tagName: 'BUTTON',
    type: 'submit',
    name: '',
    textContent: 'Sign in',
    form,
    isConnected: true,
    getAttribute: (name: string) => (name === 'type' ? 'submit' : null),
  };
  nodes.push(field);
  const navigations = new Set<(frame: unknown) => void>();
  const handle = (node: unknown) => ({
    ownerFrame: async () => frame,
    inputValue: async () => (node as { value: string }).value,
    evaluate: async (fn: (value: unknown, arg: unknown) => unknown, argument?: unknown) =>
      fn(
        node,
        argument && typeof argument === 'object' && 'node' in argument
          ? (argument as { node: unknown }).node
          : argument,
      ),
    dispose: async () => undefined,
    node,
  });
  const frame = {
    url: () => url,
    evaluate: async () => [],
    locator: () => ({ elementHandles: async () => nodes.map(handle) }),
  };
  const page = {
    url: () => url,
    frames: () => [frame],
    mainFrame: () => frame,
    isClosed: () => false,
    locator: () => ({ innerText: async () => '', ariaSnapshotJSON: async () => [{ role: 'alert', text: SECRET }] }),
    getByRef: (ref: string) => ({ elementHandle: async () => handle(ref === 'e1' ? field : button) }),
    keyboard: {
      insertText: vi.fn(),
    },
    on: (event: string, callback: (frame: unknown) => void) => {
      if (event === 'framenavigated') navigations.add(callback);
    },
    off: (_event: string, callback: (frame: unknown) => void) => {
      navigations.delete(callback);
    },
    waitForEvent: async () => undefined,
    once: () => undefined,
    context: () => ({
      newCDPSession: async () => ({
        on: () => undefined,
        send: async () => ({
          frameTree: { frame: { loaderId: 'fixture-document' } },
          targetInfo: { targetId: 'fixture-page' },
        }),
      }),
      browser: () => ({
        once: () => undefined,
        newBrowserCDPSession: async () => ({ on: () => undefined, send: async () => undefined }),
      }),
    }),
  } as unknown as Page;
  const context = {
    page: async () => page,
    assertActive: vi.fn(async () => undefined),
    remaining: () => 10_000,
    runtime: { discardPage: vi.fn(async () => undefined) },
    job: { id: 'job' },
    kind: 'request',
    request: { id: 'fixture-sign-in' },
    wakeWaiters: vi.fn(async () => undefined),
    store: new BrowserStore(getDb()),
  } as unknown as BrowserExecutionContext;
  const allowSubmissions = vi.fn(() => undefined);
  vi.spyOn(navigation, 'ensureLeanNavigationGuard').mockResolvedValue({
    holdSubmissions: async () => undefined,
    allowSubmissions,
    hasSubmissionHold: () => false,
    setTakeoverActive: () => undefined,
    setLeaseContext: () => undefined,
    runWithPolicy: async <T>(_policy: unknown, operation: () => Promise<T>) => operation(),
    dispose: () => undefined,
  });
  // These tests double the external renderer boundary. Native node identity,
  // prototype isolation and submission are exercised in the real Chrome suite.
  void form;
  vi.spyOn(nativeAuthentication, 'inspectNativeCredentialControl').mockImplementation(async (element) => {
    const node = (element as unknown as { node: typeof field | typeof button }).node;
    return {
      frameId: 'fixture-frame',
      loaderId: 'fixture-document',
      controlBackendNodeId: node === field ? 1 : 3,
      formBackendNodeId: 2,
      facts: {
        origin: new URL(url).origin,
        tag: node.tagName,
        id: '',
        name: node.name,
        type: node.type,
        autocomplete: node.getAttribute('autocomplete') ?? '',
        required: false,
        label: '',
        href: '',
        readonly: false,
        disabled: false,
        override: null,
        form: {
          ...form,
          fields: [field, button].map((node) => ({
            name: node.name,
            type: node.type,
            autocomplete: node.getAttribute('autocomplete') ?? '',
            readonly: false,
            disabled: false,
          })),
        },
      },
    };
  });
  const nativeFill = vi.fn(async (value: string) => {
    field.value = value;
    return true;
  });
  vi.spyOn(nativeAuthentication, 'fillNativeCredentialGroup').mockImplementation(
    async (_frame, _group, values, assertActive) => {
      await assertActive();
      return (await nativeFill(values[0])) ? 'filled' : 'changed';
    },
  );
  const nativeSubmit = vi.fn(async () => undefined);
  vi.spyOn(nativeAuthentication, 'activateNativeCredentialControl').mockImplementation(
    async (_frame, _group, values, assertActive) => {
      await assertActive();
      if (field.value !== values[0]) return 'changed';
      await nativeSubmit();
      return 'activated';
    },
  );
  const target = { ref: 'e1', generation: 1, element: handle(field), frame } as unknown as PinnedBrowserRef;
  const submit = { ref: 'e2', generation: 1, element: handle(button), frame } as unknown as PinnedBrowserRef;
  return {
    page,
    frame,
    field,
    target,
    submit,
    site: new URL(origin).hostname.split('.').slice(-2).join('.'),
    context,
    nodes,
    nativeSubmit,
    nativeFill,
    allowSubmissions,
    setUrl: (value: string) => {
      url = value;
    },
    navigate: () => {
      url = `${origin}/`;
      for (const callback of navigations) callback(frame);
    },
  };
}

it('blocks screenshots during target-bound insertion, clears same-page errors and redacts forever', async () => {
  const f = fixture();
  const binding = await bindBrowserSecretFields(f.page, [{ field: 'password', target: f.target }], f.submit, f.site);
  const original = f.nativeFill.getMockImplementation()!;
  f.nativeFill.mockImplementation(async (value) => {
    expect(await pageHasSecret(f.page)).toBe(true);
    return original(value);
  });
  const result = await fillBoundBrowserSecrets(f.context, binding, async () => [SECRET]);
  expect(result).toEqual({ status: 'cleared_after_submit' });
  expect(f.field.value).toBe('');
  expect(JSON.stringify(await observePage(f.page))).not.toContain(SECRET);
  expect(JSON.stringify(result)).not.toContain(SECRET);
});

it('returns submitted after navigation and rechecks complete frame origin before resolving and inserting', async () => {
  const f = fixture();
  f.nativeSubmit.mockImplementation(async () => {
    f.navigate();
  });
  const binding = await bindBrowserSecretFields(f.page, [{ field: 'password', target: f.target }], f.submit, f.site);
  expect(await fillBoundBrowserSecrets(f.context, binding, async () => [SECRET])).toEqual({ status: 'submitted' });
  const resolve = vi.fn(async () => [SECRET]);
  f.setUrl('https://www.shop.example:8443/login');
  expect(await fillBoundBrowserSecrets(f.context, binding, resolve)).toEqual({ status: 'origin_mismatch' });
  expect(resolve).not.toHaveBeenCalled();
  f.setUrl('https://www.shop.example/login');
  resolve.mockImplementation(async () => {
    f.setUrl('http://www.shop.example/login');
    return [SECRET];
  });
  expect(await fillBoundBrowserSecrets(f.context, binding, resolve)).toEqual({ status: 'origin_mismatch' });
  expect(f.nativeFill).toHaveBeenCalledTimes(1);
  expect(f.page.keyboard.insertText).not.toHaveBeenCalled();
});

it('judges iframe origins and refuses HTTP and card targets before any resolver runs', async () => {
  const insecure = fixture('http://shop.example');
  await expect(
    bindBrowserSecretFields(
      insecure.page,
      [{ field: 'password', target: insecure.target }],
      insecure.submit,
      insecure.site,
    ),
  ).rejects.toBeInstanceOf(BrowserOriginMismatchError);
  const f = fixture('https://identity.example');
  f.page.url = () => 'https://shop.example/login';
  const binding = await bindBrowserSecretFields(f.page, [{ field: 'password', target: f.target }], f.submit, f.site);
  expect(binding.origin).toBe('https://identity.example');
  f.field.getAttribute = (name) => (name === 'autocomplete' ? 'cc-number' : null);
  await expect(
    bindBrowserSecretFields(f.page, [{ field: 'password', target: f.target }], f.submit, f.site),
  ).rejects.toMatchObject({
    code: 'forbidden',
  });
});

it('refuses a held iframe site before resolving any secret after its central lease disappeared', async () => {
  const result = await credentialAttempts.prepareSignup({
    jobId: 'another-job',
    origin: 'https://identity.example',
    username: 'soren_handle',
  });
  if (result.status !== 'prepared') throw new Error(result.status);
  await credentialAttempts.disclose(result.attempt.id, { jobId: 'another-job', origin: 'https://identity.example' });
  const f = fixture('https://identity.example');
  f.page.url = () => 'https://shop.example/login';
  const binding = await bindBrowserSecretFields(f.page, [{ field: 'password', target: f.target }], f.submit, f.site);
  const resolve = vi.fn(async () => [SECRET]);
  const reads = storeFixture.keyReads();
  expect(await fillBoundBrowserSecrets(f.context, binding, resolve)).toEqual({ status: 'site_busy' });
  expect(resolve).not.toHaveBeenCalled();
  expect(f.nativeFill).not.toHaveBeenCalled();
  expect(storeFixture.keyReads()).toBe(reads);
});

it('detects a changed target value and clears every field holding the value, including copied values', async () => {
  const f = fixture();
  const binding = await bindBrowserSecretFields(f.page, [{ field: 'password', target: f.target }], f.submit, f.site);
  const other = { ...f.field, value: '' };
  f.nodes.push(other);
  f.nativeFill.mockImplementation(async (value) => {
    other.value = value;
    return true;
  });
  await expect(fillBoundBrowserSecrets(f.context, binding, async () => [SECRET])).rejects.toMatchObject({
    code: 'forbidden',
  });
  expect(f.nodes.map((node) => node.value)).toEqual(['', '']);
});

it.each([
  { case: 'gone', gone: true },
  { case: 'still open', gone: false },
])('discards a page that keeps a filled value and holds its submissions while it is $case', async ({ gone }) => {
  const f = fixture();
  const binding = await bindBrowserSecretFields(f.page, [{ field: 'password', target: f.target }], f.submit, f.site);
  // A page copy of the value whose setter ignores clearing.
  let held = '';
  const stuck = {
    get value(): string {
      return held;
    },
    set value(value: string) {
      if (value) held = value;
    },
  };
  f.nodes.push(stuck);
  f.nativeFill.mockImplementation(async (value) => {
    f.field.value = value;
    stuck.value = value;
    return true;
  });
  if (!gone) vi.mocked(f.context.runtime.discardPage).mockRejectedValue(new Error('Chrome did not stop'));
  expect(await fillBoundBrowserSecrets(f.context, binding, async () => [SECRET])).toEqual({
    status: 'cleared_after_submit',
  });
  expect(f.context.runtime.discardPage).toHaveBeenCalledExactlyOnceWith('job', f.page);
  expect(f.allowSubmissions).toHaveBeenCalledTimes(gone ? 1 : 0);
  expect(await pageFieldHoldsHostSecret(f.page)).toBe(!gone);
});

it('offers no value to a page that could not be held', async () => {
  const f = fixture();
  const binding = await bindBrowserSecretFields(f.page, [{ field: 'password', target: f.target }], f.submit, f.site);
  const guard = await navigation.ensureLeanNavigationGuard(f.page);
  vi.spyOn(guard, 'holdSubmissions').mockRejectedValue(new Error('Not limited'));
  await expect(fillBoundBrowserSecrets(f.context, binding, async () => [SECRET])).rejects.toBeInstanceOf(
    BrowserFillNotStartedError,
  );
  expect(f.nativeFill).not.toHaveBeenCalled();
  expect(await pageFieldHoldsHostSecret(f.page)).toBe(false);
});

it.each(['holdSubmissions', 'runWithPolicy'] as const)(
  'leaves a page open, held by nothing, when %s stops its fill and a frame does not answer',
  async (step) => {
    const f = fixture();
    const binding = await bindBrowserSecretFields(f.page, [{ field: 'password', target: f.target }], f.submit, f.site);
    const guard = await navigation.ensureLeanNavigationGuard(f.page);
    vi.spyOn(guard, step).mockImplementation(async () => {
      vi.spyOn(f.page, 'frames').mockReturnValue([
        { isDetached: () => false, locator: () => ({ elementHandles: async () => Promise.reject(new Error('Gone')) }) },
      ] as unknown as ReturnType<Page['frames']>);
      throw new navigation.ErrandFramesUnreadyError();
    });
    await expect(fillBoundBrowserSecrets(f.context, binding, async () => [SECRET])).rejects.toBeInstanceOf(
      BrowserFillNotStartedError,
    );
    expect(f.context.runtime.discardPage).not.toHaveBeenCalled();
    expect(f.allowSubmissions).toHaveBeenCalledTimes(step === 'runWithPolicy' ? 1 : 0);
    expect(await pageFieldHoldsHostSecret(f.page)).toBe(false);
  },
);

it('starts no fill on a page whose frames cannot be covered', async () => {
  const f = fixture();
  const binding = await bindBrowserSecretFields(f.page, [{ field: 'password', target: f.target }], f.submit, f.site);
  const guard = await navigation.ensureLeanNavigationGuard(f.page);
  vi.spyOn(guard, 'runWithPolicy').mockRejectedValue(new navigation.ErrandFramesUnreadyError());
  await expect(fillBoundBrowserSecrets(f.context, binding, async () => [SECRET])).rejects.toBeInstanceOf(
    BrowserFillNotStartedError,
  );
  expect(f.nativeFill).not.toHaveBeenCalled();
});

it('discards a page that stops answering while its fields are cleared', async () => {
  const f = fixture();
  const binding = await bindBrowserSecretFields(f.page, [{ field: 'password', target: f.target }], f.submit, f.site);
  f.nativeFill.mockImplementation(async (value) => {
    f.field.value = value;
    vi.spyOn(f.page, 'frames').mockReturnValue([
      { url: () => f.page.url(), locator: () => ({ elementHandles: () => new Promise(() => undefined) }) },
    ] as unknown as ReturnType<Page['frames']>);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    return true;
  });
  try {
    const filling = fillBoundBrowserSecrets(f.context, binding, async () => [SECRET]).catch(() => undefined);
    await vi.waitFor(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
      expect(f.context.runtime.discardPage).toHaveBeenCalledOnce();
    });
    await filling;
  } finally {
    vi.useRealTimers();
  }
});

it('ignores a frame that detaches while the fields are checked', async () => {
  const f = fixture();
  registerPageSecret(f.page, SECRET);
  const frame = (detached: boolean) => ({
    isDetached: () => detached,
    locator: () => ({ elementHandles: async () => Promise.reject(new Error('Frame was detached')) }),
  });
  for (const detached of [true, false]) {
    vi.spyOn(f.page, 'frames').mockReturnValue([frame(detached)] as unknown as ReturnType<Page['frames']>);
    expect(await pageFieldHoldsHostSecret(f.page)).toBe(!detached);
  }
});

it('discards a page whose script puts the value back while another field is cleared', async () => {
  const f = fixture();
  const binding = await bindBrowserSecretFields(f.page, [{ field: 'password', target: f.target }], f.submit, f.site);
  let copy = '';
  f.nodes.push({
    get value(): string {
      return copy;
    },
    set value(value: string) {
      if (!value) f.field.value = copy;
      copy = value;
    },
  });
  f.nativeFill.mockImplementation(async (value) => {
    f.field.value = value;
    copy = value;
    return true;
  });
  await fillBoundBrowserSecrets(f.context, binding, async () => [SECRET]);
  expect(f.context.runtime.discardPage).toHaveBeenCalledOnce();
});

it('sanitizes browser and resolver failures and accepts no raw values or references', async () => {
  const f = fixture();
  const binding = await bindBrowserSecretFields(f.page, [{ field: 'password', target: f.target }], f.submit, f.site);
  const error = await fillBoundBrowserSecrets(f.context, binding, async () => {
    throw new Error(SECRET);
  }).catch((value: unknown) => value);
  expect(error).toMatchObject({
    code: 'forbidden',
    message: 'The host could not safely complete this sign-in. Take a fresh observation.',
  });
  expect(String(error)).not.toContain(SECRET);
  expect(f.nativeFill).not.toHaveBeenCalled();
  expect(f.nativeSubmit).not.toHaveBeenCalled();
  expect(() =>
    validateFillSecret({
      item_handle: 'op://vault/item/password',
      field: 'password',
      target: { ref: 'e1', generation: 1 },
      submit: { ref: 'e2', generation: 1 },
    }),
  ).toThrow();
  expect(() =>
    validateFillSecret({
      item_handle: 'vault_opaque',
      field: 'password',
      value: SECRET,
      target: { ref: 'e1', generation: 1 },
      submit: { ref: 'e2', generation: 1 },
    }),
  ).toThrow();
});

it('returns a vault refusal as its own bounded outcome before anything reaches the page', async () => {
  const f = fixture();
  const binding = await bindBrowserSecretFields(f.page, [{ field: 'password', target: f.target }], f.submit, f.site);
  for (const reason of ['vault_unavailable', 'no_item_for_site', 'origin_mismatch'] as const)
    expect(
      await fillBoundBrowserSecrets(f.context, binding, async () => {
        throw new LoginStoreError(reason);
      }),
    ).toEqual({ status: reason });
  expect(f.nativeFill).not.toHaveBeenCalled();
  expect(f.nativeSubmit).not.toHaveBeenCalled();
});

it('refuses secret resolution while Playwright protocol debugging could disclose native keyboard values', async () => {
  const f = fixture();
  const binding = await bindBrowserSecretFields(f.page, [{ field: 'password', target: f.target }], f.submit, f.site);
  const resolve = vi.fn(async () => [SECRET]);
  vi.stubEnv('DEBUG', 'pw:protocol');
  await expect(fillBoundBrowserSecrets(f.context, binding, resolve)).rejects.toMatchObject({ code: 'forbidden' });
  expect(resolve).not.toHaveBeenCalled();
});

it('lets a username fill leave its submission to the agent, but never a password fill', () => {
  const field = { ref: 'e1', generation: 1 };
  expect(validateFillSecret({ item_handle: 'vault_opaque', username: field })).toEqual({
    item_handle: 'vault_opaque',
    username: field,
  });
  expect(() => validateFillSecret({ item_handle: 'vault_opaque', password: field })).toThrow(
    'Choose the control that submits the password field.',
  );
  expect(() => validateFillSecret({ item_handle: 'vault_opaque', username: field, password: field })).toThrow();
});

it('rejects a stored code fill', () => {
  expect(() =>
    validateFillSecret({
      item_handle: 'vault_opaque',
      field: 'otp',
      target: { ref: 'e1', generation: 1 },
      submit: { ref: 'e2', generation: 1 },
    }),
  ).toThrow();
});

it('offers site logins across HTTPS subdomains without reading the key', async () => {
  const f = fixture('https://other.example');
  const item = await storeFixture.store.create({
    site: 'login.shop.example',
    username: 'mira@example.com',
    title: 'Site login',
    password: SECRET,
  });
  vi.spyOn(credentialAttempts, 'accountForLogin').mockResolvedValue('principal');
  storeFixture.setUnavailable(true);
  const reads = storeFixture.keyReads();
  expect((await observePage(f.page, undefined, { identityContext: 'principal' })).site?.vault_items).toEqual([]);
  f.setUrl('https://shop.example/login');
  expect((await observePage(f.page, undefined, { identityContext: 'principal' })).site?.vault_items).toEqual([
    { item_handle: item.id, title: 'Site login', account: 'principal' },
  ]);
  expect((await observePage(f.page, undefined, { identityContext: 'principal' })).site).toBeUndefined();
  expect(storeFixture.keyReads()).toBe(reads);
});

it('offers a newly attached login iframe origin without repeatedly refreshing an unchanged origin set', async () => {
  const f = fixture();
  const item = await storeFixture.store.create({
    site: 'identity.example',
    username: 'mira@example.com',
    title: 'Identity login',
    password: SECRET,
  });
  vi.spyOn(credentialAttempts, 'accountForLogin').mockResolvedValue('principal');
  expect((await observePage(f.page, undefined, { identityContext: 'principal' })).site?.vault_items).toEqual([]);
  const child = { url: () => 'https://identity.example/login', evaluate: async () => [] };
  f.page.frames = () => [f.frame, child] as unknown as ReturnType<Page['frames']>;
  expect((await observePage(f.page, undefined, { identityContext: 'principal' })).site?.vault_items).toEqual([
    { item_handle: item.id, title: 'Identity login', account: 'principal' },
  ]);
  expect((await observePage(f.page, undefined, { identityContext: 'principal' })).site).toBeUndefined();
});

it('labels each site login via real account ownership without exposing usernames or reading the key', async () => {
  await closeDb();
  await runMigrations(await initTestDb());
  await recordWebAlias('mira.web@example.com');
  const fAssistant = fixture();
  const fPrincipal = fixture();
  const assistant = await storeFixture.store.create({
    site: 'shop.example',
    username: 'mira.web@example.com',
    title: 'Assistant login',
    password: SECRET,
  });
  const principal = await storeFixture.store.create({
    site: 'shop.example',
    username: 'rowan@example.com',
    title: 'Principal login',
    password: SECRET,
  });
  storeFixture.setUnavailable(true);
  const reads = storeFixture.keyReads();
  const assistantObs = await observePage(fAssistant.page, undefined, { identityContext: 'assistant' });
  expect(assistantObs.site?.vault_items).toEqual([
    { item_handle: assistant.id, title: 'Assistant login', account: 'assistant' },
  ]);
  const principalObs = await observePage(fPrincipal.page, undefined, { identityContext: 'principal' });
  expect(principalObs.site?.vault_items).toEqual([
    { item_handle: principal.id, title: 'Principal login', account: 'principal' },
  ]);
  expect(JSON.stringify([assistantObs.site, principalObs.site])).not.toMatch(/username|password|rowan@|mira.web@/u);
  expect(storeFixture.keyReads()).toBe(reads);
});

it('shows whose saved login a page names in place of its username, from the first look on', async () => {
  await closeDb();
  await runMigrations(await initTestDb());
  await recordWebAlias('mira.web@example.com');
  const fPrincipal = fixture();
  const fAssistant = fixture();
  const assistant = await storeFixture.store.create({
    site: 'shop.example',
    username: 'mira.web@example.com',
    title: 'Assistant login',
    password: SECRET,
  });
  const principal = await storeFixture.store.create({
    site: 'shop.example',
    username: 'Rowan@Example.com',
    title: 'Principal login',
    password: SECRET,
  });
  fPrincipal.page.locator = (() => ({
    innerText: async () => '',
    ariaSnapshotJSON: async () => [{ role: 'paragraph', text: 'Signed in as rowan@example.com' }],
  })) as unknown as Page['locator'];
  fAssistant.page.locator = (() => ({
    innerText: async () => '',
    ariaSnapshotJSON: async () => [{ role: 'paragraph', text: 'Shared with mira.web@example.com' }],
  })) as unknown as Page['locator'];
  const principalLabel = `[the principal's saved username (${principal.id})]`;
  const assistantLabel = `[the assistant's saved username (${assistant.id})]`;
  const firstPrincipal = await observePage(fPrincipal.page, undefined, { identityContext: 'principal' });
  expect(firstPrincipal.snapshot).toContain(`Signed in as ${principalLabel}`);
  const againPrincipal = await observePage(fPrincipal.page, undefined, { identityContext: 'principal' });
  expect(againPrincipal.site).toBeUndefined();
  expect(againPrincipal.snapshot).toContain(`Signed in as ${principalLabel}`);
  const firstAssistant = await observePage(fAssistant.page, undefined, { identityContext: 'assistant' });
  expect(firstAssistant.snapshot).toContain(`Shared with ${assistantLabel}`);
  expect(JSON.stringify([firstPrincipal, againPrincipal, firstAssistant])).not.toMatch(/rowan@|mira\.web@/iu);
});

it('refuses saved-login fill and vault listing when errand identity is unresolved', async () => {
  const f = fixture('https://auth.example');
  const userField = {
    ...f.field,
    type: 'email',
    name: 'username',
    value: '',
    getAttribute: (name: string) => ({ autocomplete: 'username', type: 'email', name: 'username' })[name] ?? null,
  };
  f.nodes.unshift(userField);
  const handle = (node: unknown) => ({
    ownerFrame: async () => f.frame,
    inputValue: async () => (node as { value: string }).value,
    evaluate: async (fn: (value: unknown, arg: unknown) => unknown, arg?: unknown) => fn(node, arg),
    dispose: async () => undefined,
    node,
  });
  f.page.locator = (() => ({
    ariaSnapshotJSON: async () => [
      { role: 'textbox', name: 'Email', ref: 'e1' },
      { role: 'textbox', name: 'Password', ref: 'e2' },
      { role: 'button', name: 'Log in', ref: 'e3' },
    ],
  })) as unknown as Page['locator'];
  f.page.getByRef = ((ref: string) => ({
    elementHandle: async () =>
      handle(
        ref === 'e1' ? userField : ref === 'e2' ? f.field : (f.submit.element as unknown as { node: unknown }).node,
      ),
  })) as unknown as Page['getByRef'];

  const item = await storeFixture.store.create({
    site: 'auth.example',
    title: 'Principal site',
    username: 'principal@example.test',
    password: SECRET,
  });
  vi.spyOn(credentialAttempts, 'accountForLogin').mockResolvedValue('principal');

  // Unresolved identity returns empty vault listing and zero account redactions.
  const unresolvedVault = await readVaultSiteInfo(['https://auth.example'], async () => undefined, undefined);
  expect(unresolvedVault).toEqual({ info: { vault_items: [] }, accounts: [] });

  // Without errands table, executeFillSecret refuses with wrong_identity before any secret read.
  const secretSpy = vi.spyOn(storeFixture.store, 'secret');
  const obs1 = await observePage(f.page);
  const noTableRes = await executeFillSecret(f.context, {
    item_handle: item.id,
    username: { ref: 'e1', generation: obs1.generation },
    password: { ref: 'e2', generation: obs1.generation },
    submit: { ref: 'e3', generation: obs1.generation },
  });
  expect(noTableRes).toMatchObject({ status: 'wrong_identity' });
  expect(secretSpy).not.toHaveBeenCalled();

  // With errands table present but the errand row missing, executeFillSecret still refuses before any secret read.
  await getDb().exec(`
    CREATE TABLE gws_ea_browser_errands (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL UNIQUE,
      identity_context TEXT NOT NULL,
      controller TEXT NOT NULL DEFAULT 'agent',
      current_url TEXT,
      open_tabs_json TEXT NOT NULL DEFAULT '[]'
    );
  `);
  const obs2 = await observePage(f.page);
  const missingRowRes = await executeFillSecret(f.context, {
    item_handle: item.id,
    username: { ref: 'e1', generation: obs2.generation },
    password: { ref: 'e2', generation: obs2.generation },
    submit: { ref: 'e3', generation: obs2.generation },
  });
  expect(missingRowRes).toMatchObject({ status: 'wrong_identity' });
  expect(secretSpy).not.toHaveBeenCalled();
});

it('refuses a login saved for another site (naming both) and one edited between grouped field reads', async () => {
  await getDb().exec(`
    CREATE TABLE gws_ea_browser_errands (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL UNIQUE,
      identity_context TEXT NOT NULL,
      controller TEXT NOT NULL DEFAULT 'agent',
      current_url TEXT,
      open_tabs_json TEXT NOT NULL DEFAULT '[]'
    );
  `);
  const f = fixture('https://auth.example');
  await getDb().run(
    "INSERT INTO gws_ea_browser_errands (id, thread_id, identity_context) VALUES (?, ?, 'principal')",
    f.context.job.id,
    f.context.job.id,
  );
  const userField = {
    ...f.field,
    type: 'email',
    name: 'username',
    value: '',
    getAttribute: (name: string) => ({ autocomplete: 'username', type: 'email', name: 'username' })[name] ?? null,
  };
  f.nodes.unshift(userField);
  const handle = (node: unknown) => ({
    ownerFrame: async () => f.frame,
    inputValue: async () => (node as { value: string }).value,
    evaluate: async (fn: (value: unknown, arg: unknown) => unknown, arg?: unknown) => fn(node, arg),
    dispose: async () => undefined,
    node,
  });
  f.page.locator = (() => ({
    ariaSnapshotJSON: async () => [
      { role: 'textbox', name: 'Email', ref: 'e1' },
      { role: 'textbox', name: 'Password', ref: 'e2' },
      { role: 'button', name: 'Log in', ref: 'e3' },
    ],
  })) as unknown as Page['locator'];
  f.page.getByRef = ((ref: string) => ({
    elementHandle: async () =>
      handle(
        ref === 'e1' ? userField : ref === 'e2' ? f.field : (f.submit.element as unknown as { node: unknown }).node,
      ),
  })) as unknown as Page['getByRef'];
  vi.spyOn(nativeAuthentication, 'inspectNativeCredentialControl').mockImplementation(async (element) => {
    const node = (element as unknown as { node: typeof f.field }).node;
    return {
      frameId: 'fixture-frame',
      loaderId: 'fixture-document',
      controlBackendNodeId: node === userField ? 1 : node === f.field ? 2 : 3,
      formBackendNodeId: 10,
      facts: {
        origin: 'https://auth.example',
        tag: node.tagName,
        id: '',
        name: node.name,
        type: node.type,
        autocomplete: node.getAttribute('autocomplete') ?? '',
        required: false,
        label: '',
        href: '',
        readonly: false,
        disabled: false,
        override: null,
        form: {
          action: 'https://auth.example/login',
          method: 'post',
          target: '',
          fields: [userField, f.field].map((n) => ({
            name: n.name,
            type: n.type,
            autocomplete: n.getAttribute('autocomplete') ?? '',
            readonly: false,
            disabled: false,
          })),
        },
      },
    };
  });

  // 1. Login saved for another site refuses with both hostnames before any secret read.
  const foreign = await storeFixture.store.create({
    site: 'parent.example',
    title: 'Other site',
    username: 'principal@example.test',
    password: SECRET,
  });
  const secretSpy = vi.spyOn(storeFixture.store, 'secret');
  const obs1 = await observePage(f.page);
  const mismatched = await executeFillSecret(f.context, {
    item_handle: foreign.id,
    username: { ref: 'e1', generation: obs1.generation },
    password: { ref: 'e2', generation: obs1.generation },
    submit: { ref: 'e3', generation: obs1.generation },
  });
  expect(mismatched).toEqual({ status: 'origin_mismatch', reason: expect.stringContaining('parent.example') });
  expect(mismatched.reason).toContain('auth.example');
  expect(secretSpy).not.toHaveBeenCalled();

  // 2. Login edited between resolving username and password in one grouped fill returns origin_mismatch without inserting.
  const own = await storeFixture.store.create({
    site: 'auth.example',
    title: 'Own site',
    username: 'principal@example.test',
    password: SECRET,
  });
  secretSpy.mockRestore();
  const read = storeFixture.store.secret.bind(storeFixture.store);
  vi.spyOn(storeFixture.store, 'secret').mockImplementation(async (...args) => {
    const value = await read(...args);
    if (args[1] === 'username')
      await storeFixture.store.update(own.id, own.version, {
        username: 'changed@example.test',
        password: 'changed-fixture-password',
      });
    return value;
  });
  const obs2 = await observePage(f.page);
  expect(
    await executeFillSecret(f.context, {
      item_handle: own.id,
      username: { ref: 'e1', generation: obs2.generation },
      password: { ref: 'e2', generation: obs2.generation },
      submit: { ref: 'e3', generation: obs2.generation },
    }),
  ).toEqual({ status: 'origin_mismatch' });
  expect(f.nativeFill).not.toHaveBeenCalled();
  expect(f.nativeSubmit).not.toHaveBeenCalled();
});

// Isolated secret scans are stubbed in beforeEach because fake pages have no real DOM.

it('leases the iframe login site before resolving its secret so another errand waits', async () => {
  const db = new SqliteDriver(new Database(':memory:'));
  await browserSiteLeasesMigration.up(db);
  await browserSiteLeasesProfileMigration.up(db);
  try {
    const f = fixture('https://identity.example');
    f.page.url = () => 'https://shop.example/login';
    const binding = await bindBrowserSecretFields(f.page, [{ field: 'password', target: f.target }], f.submit, f.site);
    const prepared = await credentialAttempts.prepareSignup({
      jobId: 'another-job',
      origin: binding.origin,
      username: 'soren_handle',
    });
    if (prepared.status !== 'prepared') throw new Error(prepared.status);
    let otherAcquired = false;
    const context: BrowserExecutionContext = {
      ...f.context,
      kind: 'request',
      request: { id: 'iframe-sign-in' },
      store: new BrowserStore(db),
      wakeWaiters: async () => undefined,
    };
    expect(
      await fillBoundBrowserSecrets(context, binding, async () => {
        const lease = await new SiteLeaseStore(db).acquire('another-job', binding.origin);
        otherAcquired = lease.acquired;
        if (lease.acquired)
          await credentialAttempts.disclose(prepared.attempt.id, { jobId: 'another-job', origin: binding.origin });
        return [SECRET];
      }),
    ).toEqual({ status: 'cleared_after_submit' });
    expect(otherAcquired).toBe(false);
    expect(await credentialAttempts.get(prepared.attempt.id)).toMatchObject({ phase: 'saved' });
  } finally {
    await db.close();
  }
});

it('fillBoundBrowserSecrets acquires an assistant errand lease in the assistant namespace without colliding with principal', async () => {
  const db = new SqliteDriver(new Database(':memory:'));
  try {
    await browserSiteLeasesMigration.up(db);
    await browserSiteLeasesProfileMigration.up(db);
    await db.exec(`
      CREATE TABLE gws_ea_browser_errands (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL UNIQUE,
        identity_context TEXT NOT NULL,
        controller TEXT NOT NULL DEFAULT 'agent',
        current_url TEXT,
        open_tabs_json TEXT NOT NULL DEFAULT '[]'
      );
    `);
    const f = fixture('https://shop.example');
    await db.run(
      "INSERT INTO gws_ea_browser_errands (id, thread_id, identity_context) VALUES ('errand-asst-fill', ?, 'assistant')",
      f.context.job.id,
    );
    const leases = new SiteLeaseStore(db);
    const binding = await bindBrowserSecretFields(f.page, [{ field: 'password', target: f.target }], f.submit, f.site);
    // Principal job already holds the site lease in the principal namespace.
    expect(await leases.acquire('principal-holder', binding.origin, 'principal')).toMatchObject({ acquired: true });

    const context: BrowserExecutionContext = {
      ...f.context,
      kind: 'request',
      request: { id: 'assistant-fill' },
      store: new BrowserStore(db),
      wakeWaiters: async () => undefined,
    };
    expect(await fillBoundBrowserSecrets(context, binding, async () => [SECRET])).toEqual({
      status: 'cleared_after_submit',
    });
    expect(await leases.owned(f.context.job.id, binding.site, 'assistant')).toBe(true);
    expect(await leases.owned(f.context.job.id, binding.site, 'principal')).toBe(false);
    expect(await leases.owned('principal-holder', binding.site, 'principal')).toBe(true);
  } finally {
    await db.close();
  }
});
