import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { closeDb, getDb, initTestDb, runMigrations } from '../../../db/index.js';
import '../../gws-ea-profile/index.js';
import { recordWebAlias } from '../../gws-ea-profile/testing/web-alias.js';
import { log } from '../../../log.js';
import { CredentialAttempts } from '../credential-attempts.js';
import { type CredentialAttempt, type CredentialAttemptPhase } from '../credential-types.js';
import { browserRetiredCredentialsMigration } from '../migration.js';
import { testLoginStore, TEST_INSTANCE_ID } from '../testing/login-store.js';
import * as loginStoreModule from '../login-store.js';
import { createLoginsPageHandler } from './page.js';
import { homeWebMount } from '../../gws-ea-web/home.js';
import { registerWebMount } from '../../gws-ea-web/mounts.js';
import { loginsWebMount } from './mount.js';

const HOST = 'mira.example.com';
const PRINCIPAL = 'rowan@example.com';
const ALIAS = 'mira.web@example.com';
const SECRET = 'page-only-secret-7!';
const SITE = 'https://stream.example';
const postHeaders = { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' };
registerWebMount(homeWebMount);
registerWebMount(loginsWebMount);
let directory: string;
let server: Server;
let port: number;
let fixture: ReturnType<typeof testLoginStore>;
let attempts: CredentialAttempts;
let bodyReads: number;
interface Reply {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}
function request(
  route = '/logins',
  method = 'GET',
  headers: Readonly<Record<string, string>> = {},
  body?: string,
  headersOnly = false,
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path: route,
        headers: { host: HOST, 'cf-access-jwt-assertion': PRINCIPAL, ...headers },
      },
      (res) => {
        let output = '';
        res.on('data', (chunk: Buffer) => {
          output += chunk.toString();
        });
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: output });
          if (headersOnly) req.destroy();
        });
      },
    );
    req.on('error', reject);
    req.setTimeout(2000, () => req.destroy(new Error('Response waited for a refused body')));
    if (headersOnly) req.flushHeaders();
    else req.end(body);
  });
}

const post = (route: string, data: unknown): Promise<Reply> =>
  request(route, 'POST', postHeaders, JSON.stringify(data));
const login = (username = PRINCIPAL, site = SITE, title = 'Stream') =>
  fixture.store.create({ site, username, title, password: SECRET });
async function changing(
  phase: Exclude<CredentialAttemptPhase, 'rejected' | 'finalized'>,
): Promise<{ loginId: string; attempt: CredentialAttempt }> {
  const saved = await login(ALIAS);
  const result = await attempts.prepareRotation({
    jobId: 'system:a2a:main:stream',
    origin: SITE,
    username: ALIAS,
    itemHandle: saved.id,
  });
  if (result.status !== 'prepared') throw new Error(result.status);
  if (phase !== 'saved') {
    expect((await attempts.disclose(result.attempt.id, { jobId: result.attempt.job_id, origin: SITE })).status).toBe(
      'disclosed',
    );
    if (phase === 'awaiting_verification') await attempts.markAwaitingVerification(result.attempt.id);
    if (phase === 'unknown') await attempts.markUnknown(result.attempt.id);
  }
  return { loginId: saved.id, attempt: result.attempt };
}
beforeEach(async () => {
  directory = await realpath(await mkdtemp(path.join(os.tmpdir(), 'logins-page-')));
  fixture = testLoginStore(path.join(directory, 'browser'));
  vi.spyOn(loginStoreModule, 'getLoginStore').mockImplementation(async () => fixture.store);
  await runMigrations(await initTestDb());
  await browserRetiredCredentialsMigration.up(getDb());
  await recordWebAlias(ALIAS);
  await getDb().run(
    'INSERT INTO gws_ea_principal_addresses(email,added_at) VALUES(?,?)',
    PRINCIPAL,
    new Date().toISOString(),
  );
  attempts = new CredentialAttempts({ store: fixture.store });
  bodyReads = 0;
  const handler = createLoginsPageHandler({
    hostname: HOST,
    identity: async (incoming) => {
      const identity = incoming.headers['cf-access-jwt-assertion'];
      return typeof identity === 'string' && identity ? identity : undefined;
    },
    credentials: attempts,
  });
  server = createServer((incoming, response) => {
    const iterator = incoming.iterator.bind(incoming);
    incoming.iterator = (options) => {
      bodyReads += 1;
      return iterator(options);
    };
    handler(incoming, response);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No test server port');
  port = address.port;
});
afterEach(async () => {
  server?.closeAllConnections();
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await closeDb();
  await rm(directory, { recursive: true, force: true });
  vi.restoreAllMocks();
});

it('closes wrong hosts and missing or non-principal identities before any store or body read, on every action', async () => {
  const refused: Readonly<Record<string, string>>[] = [
    { host: `${HOST}:443` },
    { 'cf-access-jwt-assertion': '' },
    { 'cf-access-jwt-assertion': 'reader@example.com' },
    { 'cf-access-jwt-assertion': 'principal+tag@example.com' },
  ];
  for (const route of ['/logins/add', '/logins/update', '/logins/remove', '/logins/reveal']) {
    for (const headers of refused) {
      const response = await request(
        route,
        'POST',
        { ...postHeaders, ...headers, 'content-length': '80' },
        undefined,
        true,
      );
      expect(response.status).toBe(404);
      expect(response.body).toBe('');
      expect(response.headers['cache-control']).toBe('no-store, no-transform');
    }
  }
  await getDb().run('DELETE FROM gws_ea_principal_addresses');
  expect((await request()).status).toBe(404);
  expect(bodyReads).toBe(0);
  expect(loginStoreModule.getLoginStore).not.toHaveBeenCalled();
  expect(await fixture.store.all()).toEqual([]);
  expect(fixture.keyReads()).toBe(0);
});

it('draws the shared navigation for the principal and summarizes saved logins for home', async () => {
  const page = await request();
  expect(page.body).toMatch(
    /<a href="\/" data-navigation><svg class="icon tab-icon"[^]*?<\/svg><span class="tab-label">Home<\/span><\/a>/u,
  );
  expect(page.body).toMatch(
    /<a href="\/logins" data-navigation aria-current="page"><svg class="icon tab-icon"[^]*?<\/svg><span class="tab-label">Logins<\/span><\/a>/u,
  );
  const reader = await request('/logins', 'GET', { 'cf-access-jwt-assertion': 'reader@example.com' });
  expect(reader).toMatchObject({ status: 404, body: '' });
  expect(await loginsWebMount.summary?.()).toEqual({ line: 'No logins yet' });
  await login();
  expect(await loginsWebMount.summary?.()).toEqual({ line: '1 login' });
  await login(ALIAS);
  expect(await loginsWebMount.summary?.()).toEqual({ line: '2 logins' });
  fixture.setUnavailable(true);
  expect(await loginsWebMount.summary?.()).toEqual({ line: 'Unavailable' });
});

it('refuses cross-site, non-JSON and oversized submissions before reading their bodies', async () => {
  const refused: Readonly<Record<string, string>>[] = [
    { ...postHeaders, 'sec-fetch-site': 'cross-site', origin: `https://${HOST}` },
    { ...postHeaders, 'sec-fetch-site': 'same-site', origin: `https://${HOST}` },
    { 'content-type': 'application/json', origin: 'https://foreign.example.com' },
    { 'content-type': 'application/json' },
    { ...postHeaders, 'content-type': 'text/plain' },
    { ...postHeaders, 'content-length': '16385' },
  ];
  for (const route of ['/logins/add', '/logins/update', '/logins/remove', '/logins/reveal']) {
    for (const headers of refused) {
      const response = await request(route, 'POST', { 'content-length': '80', ...headers }, undefined, true);
      expect(response.status).toBe(404);
      expect(response.body).toBe('');
    }
  }
  expect(bodyReads).toBe(0);
  expect(loginStoreModule.getLoginStore).not.toHaveBeenCalled();
  expect(await fixture.store.all()).toEqual([]);
  expect(fixture.keyReads()).toBe(0);
});

it('lists metadata and account owners without the key, escaping text and keeping passwords and URL paths private', async () => {
  await login(ALIAS, 'stream.example');
  await login('other@example.com', 'https://www.stream.example/login?private=hidden', 'Other');
  await login('<script>alert(1)</script>', 'https://shop.example', '<img src=x onerror=alert(2)>');
  await login('unproven_user', 'https://another.example', 'Non-email account');
  fixture.setUnavailable(true);
  const reads = fixture.keyReads();
  const response = await request();
  expect(response.status).toBe(200);
  expect(response.body).toContain('stream.example');
  // Only the assistant's own account is marked in the list; the principal's is the unmarked default.
  const marked = response.body.split('<li data-login-row').filter((row) => row.includes('Assistant’s'));
  expect(marked).toHaveLength(1);
  expect(marked[0]).toContain(ALIAS);
  expect(response.body).toContain('unproven_user');
  expect(response.body).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  expect(response.body).toContain('&lt;img src=x onerror=alert(2)&gt;');
  expect(response.body).not.toMatch(/<script>alert|<img src=x|page-only-secret|private=hidden/u);
  expect(response.headers['cache-control']).toBe('no-store, no-transform');
  expect(response.headers['content-security-policy']).toMatch(/default-src 'none'; script-src 'nonce-[\w-]+'/u);
  expect(response.headers['content-security-policy']).toContain(
    "connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
  );
  expect(response.body).toContain('name="viewport"');
  expect(response.body).toContain('href="/logins/new"');
  expect(response.body.match(/<li data-login-row/gu)).toHaveLength(4);
  expect(response.body).not.toContain('data-login-action="update"');
  expect((await request('/logins', 'HEAD')).body).toBe('');
  expect(fixture.keyReads()).toBe(reads);
});

it.each(['stream.example', 'https://www.stream.example/login?next=profile'])(
  'adds %s and makes it available to the next errand',
  async (site) => {
    const output: string[] = [];
    for (const level of ['info', 'warn', 'error', 'debug'] as const)
      vi.spyOn(log, level).mockImplementation((message: string, data?: Record<string, unknown>) => {
        output.push(`${message} ${JSON.stringify(data ?? {})}`);
      });
    const response = await post('/logins/add', { site, title: '', username: PRINCIPAL, password: SECRET });
    expect(response.status).toBe(200);
    expect(response.body).toContain('Login added');
    const [saved] = await fixture.store.forOrigin('https://stream.example');
    expect(saved).toMatchObject({
      username: PRINCIPAL,
      hostname: site.startsWith('https') ? 'www.stream.example' : 'stream.example',
    });
    expect(await fixture.store.secret(saved.id, 'password', 'https://stream.example')).toBe(SECRET);
    expect(response.body).not.toContain(SECRET);
    expect(output.join(' ')).not.toMatch(/rowan@|page-only-secret/u);
  },
);

it('rejects unsafe sites, malformed JSON and over-limit streamed bodies before saving', async () => {
  for (const site of [
    'http://stream.example',
    'ftp://stream.example',
    'https://name:secret@stream.example',
    'localhost',
    'https://com',
  ]) {
    const response = await post('/logins/add', { site, title: '', username: PRINCIPAL, password: SECRET });
    expect(response.status, site).toBe(400);
    expect(response.body).not.toContain(SECRET);
  }
  for (const body of ['{', 'null', '[]', JSON.stringify({ site: SITE, username: PRINCIPAL }), ' '.repeat(16385)])
    expect(
      (await request('/logins/add', 'POST', { ...postHeaders, 'transfer-encoding': 'chunked' }, body)).status,
    ).toBe(404);
  expect(await fixture.store.all()).toEqual([]);
});

it('keeps separate list, add, detail and edit views, and a blank replacement preserves the saved password', async () => {
  const saved = await login();
  const detail = `/logins/item/${saved.id}`;
  expect((await request('/logins/new')).body).toContain('name="title"');
  expect((await request(detail)).body).toContain(`${detail}/edit`);
  const edit = await request(`${detail}/edit`);
  expect(edit.body).toContain('placeholder="Unchanged"');
  expect(edit.body).not.toContain(SECRET);
  const response = await post('/logins/update', {
    handle: saved.id,
    version: '1',
    title: 'Business account',
    site: 'https://accounts.example.com/login',
    username: 'business@example.com',
    password: '',
  });
  expect(response.status).toBe(200);
  expect(response.body).toContain('Changes saved');
  expect(response.headers['x-page-location']).toBe(detail);
  expect(await fixture.store.get(saved.id)).toMatchObject({
    title: 'Business account',
    hostname: 'accounts.example.com',
    username: 'business@example.com',
    version: 2,
  });
  expect(await fixture.store.forOrigin(SITE)).toEqual([]);
  expect(await fixture.store.secret(saved.id, 'password', 'https://accounts.example.com')).toBe(SECRET);
});

it('shows add, detail and edit beside the list, marking the open login, without reading a key', async () => {
  const selected = await login();
  const other = await login('other@example.com', 'https://notes.example', 'Other site');
  const reads = fixture.keyReads();
  expect((await request('/logins/new')).body).toContain('other@example.com');
  for (const route of [`/logins/item/${selected.id}`, `/logins/item/${selected.id}/edit`]) {
    const page = await request(route);
    expect(page.status).toBe(200);
    expect(page.body).toContain('other@example.com');
    // The navigation marks the page; the list marks the open login.
    expect(page.body.match(/data-navigation aria-current="page"/gu)).toHaveLength(2);
    expect(page.body).toContain(`href="/logins/item/${selected.id}" data-navigation aria-current="page"`);
    expect(page.body).not.toContain(`href="/logins/item/${other.id}" data-navigation aria-current`);
  }
  expect(fixture.keyReads()).toBe(reads);
  const missing = await request('/logins/item/vault_00000000-0000-0000-0000-000000000000');
  expect(missing.status).toBe(404);
  expect(missing.body).toContain('This login is no longer saved');
});

it('names the assistant by first name where it has one', async () => {
  await getDb().run("UPDATE gws_ea_profile SET assistant_first_name = 'Mira', assistant_last_name = 'Vance'");
  const owned = await login(ALIAS, 'https://www.stream.example');
  const list = await request();
  expect(list.body).toContain('<span class="badge badge-plain">Mira’s</span>');
  const detail = await request(`/logins/item/${owned.id}`);
  expect(detail.body).toContain('data-confirm-title="Remove the stream.example login?"');
  expect(detail.body).toContain(
    `data-confirm-message="Mira will stop signing in to stream.example as ${ALIAS}. The account there stays as it is."`,
  );
  const removed = await post('/logins/remove', { handle: owned.id, version: '1' });
  expect(removed.body).toContain('Login removed. If Mira’s browser is still signed in, ask Mira to sign out.');
  const { loginId } = await changing('exposed');
  const held = await post('/logins/reveal', { handle: loginId, version: '1' });
  expect(JSON.parse(held.body)).toEqual({ error: 'Mira is changing this password. Try again once it’s done.' });
});

it('refuses stale updates and removals without abandoning a current unsent password change', async () => {
  const saved = await login(ALIAS);
  const loginId = saved.id;
  await fixture.store.update(loginId, 1, { title: 'Newer title', password: '' });
  const prepared = await attempts.prepareRotation({
    jobId: 'system:a2a:main:stream',
    origin: SITE,
    username: ALIAS,
    itemHandle: loginId,
  });
  if (prepared.status !== 'prepared') throw new Error(prepared.status);
  const attempt = prepared.attempt;
  for (const action of ['update', 'remove']) {
    const response = await post(`/logins/${action}`, {
      handle: loginId,
      version: '1',
      ...(action === 'update' ? { title: 'Older title', password: '' } : {}),
    });
    expect(response.status).toBe(409);
    expect(response.body).toContain('This login changed');
  }
  expect(await fixture.store.get(loginId)).toMatchObject({ title: 'Newer title', version: 2 });
  expect((await attempts.get(attempt.id))?.phase).toBe('saved');
  expect(fixture.hasPending(attempt.id)).toBe(true);
});

it('refuses duplicate site and username edits without changing the existing login', async () => {
  await login();
  const other = await login('business@example.com', SITE, 'Business');
  const response = await post('/logins/update', {
    handle: other.id,
    version: '1',
    username: PRINCIPAL,
    password: 'replacement',
  });
  expect(response.status).toBe(400);
  expect(response.body).toContain('There’s already a login for this site and username.');
  expect(await fixture.store.get(other.id)).toMatchObject({ username: 'business@example.com', version: 1 });
});

it.each(['exposed', 'awaiting_verification', 'unknown'] as const)(
  'refuses update and removal while a password change is %s',
  async (phase) => {
    const { loginId, attempt } = await changing(phase);
    for (const action of ['update', 'remove']) {
      const response = await post(`/logins/${action}`, {
        handle: loginId,
        version: '1',
        ...(action === 'update' ? { password: 'replacement' } : {}),
      });
      expect(response.status).toBe(409);
      expect(response.body).toContain('Your assistant is changing this password. Try again once it’s done.');
    }
    expect((await fixture.store.get(loginId)).version).toBe(1);
    expect((await attempts.get(attempt.id))?.phase).toBe(phase);
    expect(fixture.hasPending(attempt.id)).toBe(true);
  },
);

it.each(['update', 'remove'])(
  'lets a saved change give way to page %s without reading the pending password',
  async (action) => {
    const { loginId, attempt } = await changing('saved');
    const response = await post(`/logins/${action}`, {
      handle: loginId,
      version: '1',
      ...(action === 'update' ? { password: 'replacement' } : {}),
    });
    expect(response.status).toBe(200);
    expect(await attempts.get(attempt.id)).toMatchObject({
      phase: 'rejected',
      evidence_json: JSON.stringify({ reason: 'login_edited' }),
    });
    expect(fixture.hasPending(attempt.id)).toBe(false);
    if (action === 'update') expect(await fixture.store.secret(loginId, 'password', SITE)).toBe('replacement');
    else expect(await fixture.store.all()).toEqual([]);
  },
);

it.each(['add', 'update'] as const)('refuses a page %s that would collide with an exposed signup', async (action) => {
  const existing = action === 'update' ? await login(PRINCIPAL, 'https://notes.example') : undefined;
  const prepared = await attempts.prepareSignup({ jobId: 'signup-job', origin: SITE, username: ALIAS });
  if (prepared.status !== 'prepared') throw new Error(prepared.status);
  const disclosed = await attempts.disclose(prepared.attempt.id, { jobId: 'signup-job', origin: SITE });
  if (disclosed.status !== 'disclosed') throw new Error(disclosed.status);
  const response = await post(`/logins/${action}`, {
    ...(existing ? { handle: existing.id, version: '1' } : {}),
    site: SITE,
    username: ALIAS,
    title: 'Stream',
    password: 'page-replacement',
  });
  expect(response.status).toBe(409);
  expect(response.body).toContain('Your assistant is changing this password.');
  expect(await fixture.store.forOrigin(SITE)).toEqual([]);
  if (existing) expect(await fixture.store.get(existing.id)).toEqual(existing);
  expect(await attempts.get(prepared.attempt.id)).toMatchObject({ phase: 'exposed' });
  await attempts.confirm(prepared.attempt.id, { signal: 'success_text' });
  const [created] = await fixture.store.forOrigin(SITE);
  expect(created).toBeDefined();
  expect(await fixture.store.secret(created!.id, 'password', SITE)).toBe(disclosed.credential.password);
  expect(fixture.hasPending(prepared.attempt.id)).toBe(false);
});

it.each(['add', 'update'] as const)('lets an undisclosed signup give way to a conflicting page %s', async (action) => {
  const existing = action === 'update' ? await login(PRINCIPAL, 'https://notes.example') : undefined;
  const prepared = await attempts.prepareSignup({ jobId: 'signup-job', origin: SITE, username: ALIAS });
  if (prepared.status !== 'prepared') throw new Error(prepared.status);
  const response = await post(`/logins/${action}`, {
    ...(existing ? { handle: existing.id, version: '1' } : {}),
    site: 'accounts.stream.example',
    username: ALIAS,
    title: 'Stream',
    password: 'page-replacement',
  });
  expect(response.status).toBe(200);
  expect(await attempts.get(prepared.attempt.id)).toMatchObject({
    phase: 'rejected',
    evidence_json: JSON.stringify({ reason: 'login_edited' }),
  });
  expect(fixture.hasPending(prepared.attempt.id)).toBe(false);
  const [saved] = await fixture.store.forOrigin(SITE);
  expect(saved).toMatchObject({ hostname: 'accounts.stream.example', username: ALIAS });
  expect(await fixture.store.secret(saved!.id, 'password', SITE)).toBe('page-replacement');
});

it('writes no new login when a conflicting signup wins disclosure during page give-way', async () => {
  const prepared = await attempts.prepareSignup({ jobId: 'signup-job', origin: SITE, username: ALIAS });
  if (prepared.status !== 'prepared') throw new Error(prepared.status);
  const create = fixture.store.create.bind(fixture.store);
  vi.spyOn(fixture.store, 'create').mockImplementationOnce(async (spec) => {
    await attempts.disclose(prepared.attempt.id, { jobId: 'signup-job', origin: SITE });
    return create(spec);
  });
  const response = await post('/logins/add', { site: SITE, username: ALIAS, title: '', password: SECRET });
  expect(response.status).toBe(409);
  expect(await fixture.store.forOrigin(SITE)).toEqual([]);
  expect(fixture.hasPending(prepared.attempt.id)).toBe(true);
});

it('writes nothing when giving way loses the compare-and-set to disclosure', async () => {
  const { loginId, attempt } = await changing('saved');
  const update = fixture.store.update.bind(fixture.store);
  vi.spyOn(fixture.store, 'update').mockImplementationOnce(async (...args) => {
    await attempts.disclose(attempt.id, { jobId: attempt.job_id, origin: SITE });
    return update(...args);
  });
  const response = await post('/logins/update', { handle: loginId, version: '1', password: 'replacement' });
  expect(response.status).toBe(409);
  expect(response.body).toContain('Your assistant is changing this password.');
  expect(await fixture.store.secret(loginId, 'password', SITE)).toBe(SECRET);
  expect(fixture.hasPending(attempt.id)).toBe(true);
});

it('lists and removes with a missing key while saving shows one operator message without secrets', async () => {
  const saved = await login();
  let reads = 0;
  fixture.store = new loginStoreModule.LoginStore({
    browserRoot: path.join(directory, 'browser'),
    instanceId: TEST_INSTANCE_ID,
    runCommand: async () => {
      reads++;
      return { exitCode: 44, stdout: '', stderr: '' };
    },
  });
  expect((await request()).body).toContain(PRINCIPAL);
  expect(reads).toBe(0);
  for (const action of ['add', 'update']) {
    const response = await post(
      `/logins/${action}`,
      action === 'add'
        ? { site: 'notes.example', title: '', username: PRINCIPAL, password: SECRET }
        : { handle: saved.id, version: '1', password: 'replacement' },
    );
    expect(response.status).toBe(503);
    expect(response.body.match(/Saved logins can’t be opened right now\. Ask your operator\./gu)).toHaveLength(1);
    expect(response.body).not.toMatch(/page-only-secret|replacement/u);
  }
  const removed = await post('/logins/remove', { handle: saved.id, version: '1' });
  expect(removed.status).toBe(200);
  expect(removed.body).toContain(
    'Login removed. If your assistant’s browser is still signed in, ask your assistant to sign out.',
  );
  expect(await fixture.store.all()).toEqual([]);
});

it('rejects missing handles and preserves the store version check if a login changes before the write', async () => {
  expect((await post('/logins/remove', { handle: 'vault_unlisted', version: '1' })).status).toBe(409);
  const saved = await login();
  const update = fixture.store.update.bind(fixture.store);
  vi.spyOn(fixture.store, 'update').mockImplementationOnce(async (...args) => {
    await update(saved.id, 1, { title: 'Concurrent title', password: '' });
    return update(...args);
  });
  const response = await post('/logins/update', { handle: saved.id, version: '1', password: 'replacement' });
  expect(response.status).toBe(409);
  expect(await fixture.store.get(saved.id)).toMatchObject({ title: 'Concurrent title', version: 2 });
  expect(await fixture.store.secret(saved.id, 'password', SITE)).toBe(SECRET);
});

it('keeps the successful save outcome if reading the displayed list fails', async () => {
  vi.spyOn(fixture.store, 'all').mockRejectedValueOnce(new Error(SECRET));
  const response = await post('/logins/add', { site: SITE, title: 'Personal', username: PRINCIPAL, password: SECRET });
  expect(response.status).toBe(503);
  expect(response.headers['x-page-saved']).toBe('true');
  expect(response.headers['x-page-location']).toBe('/logins');
  expect(response.body).toMatch(/<p id="outcome" role="status"[^>]*>Login added\.<\/p>/u);
  expect(response.body).toContain('<h2>Saved logins can’t be opened right now</h2>');
  expect(response.body.match(/Ask your operator\./gu)).toHaveLength(1);
  expect(response.body).not.toContain(SECRET);
  expect(await fixture.store.all()).toHaveLength(1);
});

it('accepts an exact Origin fallback without Sec-Fetch-Site and closes unknown routes', async () => {
  expect(
    (
      await request(
        '/logins/add',
        'POST',
        { origin: `https://${HOST}`, 'content-type': 'application/json' },
        JSON.stringify({ site: SITE, title: '', username: PRINCIPAL, password: SECRET }),
      )
    ).status,
  ).toBe(200);
  for (const [route, method] of [
    ['/logins/add?x=1', 'POST'],
    ['/logins?x=1', 'GET'],
    ['/logins/add', 'GET'],
    ['/logins', 'POST'],
  ])
    expect((await request(route, method, postHeaders)).status).toBe(404);
});

it('reveals one saved password only on an explicit versioned POST, without preloading other views', async () => {
  const { loginId, attempt } = await changing('saved');
  const reads = fixture.keyReads();
  for (const route of ['/logins', `/logins/item/${loginId}`, `/logins/item/${loginId}/edit`]) {
    const page = await request(route);
    expect(page.body).not.toContain(SECRET);
    expect(page.body).not.toContain(fixture.attemptPassword(attempt.id));
  }
  expect(fixture.keyReads()).toBe(reads);
  const response = await post('/logins/reveal', { handle: loginId, version: '1' });
  expect(response.status).toBe(200);
  expect(response.headers['cache-control']).toBe('no-store, no-transform');
  expect(response.headers['content-type']).toBe('application/json; charset=utf-8');
  expect(response.headers['x-content-type-options']).toBe('nosniff');
  expect(JSON.parse(response.body)).toEqual({ password: SECRET });
  expect((await attempts.get(attempt.id))?.phase).toBe('saved');
  expect(fixture.hasPending(attempt.id)).toBe(true);
  expect((await fixture.store.get(loginId)).version).toBe(1);
});

it('refuses reveal GET, HEAD, query strings and invalid payloads without reading a password', async () => {
  const saved = await login();
  const reads = fixture.keyReads();
  for (const method of ['GET', 'HEAD']) expect((await request('/logins/reveal', method)).status).toBe(404);
  expect((await post('/logins/reveal?handle=' + saved.id, { handle: saved.id, version: '1' })).status).toBe(404);
  for (const data of [
    { handle: saved.id },
    { handle: saved.id, version: 1 },
    { handle: saved.id, version: '0' },
    { handle: saved.id, version: '1', password: SECRET },
    { handle: saved.id, version: '1', extra: true },
  ]) {
    const response = await post('/logins/reveal', data);
    expect(response.status).toBe(404);
    expect(response.body).toBe('');
  }
  expect(fixture.keyReads()).toBe(reads);
});

it('returns constant reveal errors for changed, busy, missing and unavailable logins', async () => {
  const saved = await login();
  await fixture.store.update(saved.id, 1, { password: '', title: 'New title' });
  const stale = await post('/logins/reveal', { handle: saved.id, version: '1' });
  expect(stale.status).toBe(409);
  expect(JSON.parse(stale.body)).toEqual({ error: expect.stringContaining('This login changed') });
  const missing = await post('/logins/reveal', { handle: 'vault_00000000-0000-0000-0000-000000000000', version: '1' });
  expect(missing.status).toBe(409);
  expect(JSON.parse(missing.body)).toEqual({ error: expect.stringContaining('no longer saved') });
  const { loginId } = await changing('exposed');
  const held = await post('/logins/reveal', { handle: loginId, version: '1' });
  expect(held.status).toBe(409);
  expect(JSON.parse(held.body)).toEqual({ error: expect.stringContaining('Your assistant is changing this password') });
  fixture.setUnavailable(true);
  const unavailable = await post('/logins/reveal', { handle: saved.id, version: '2' });
  expect(unavailable.status).toBe(503);
  expect(JSON.parse(unavailable.body)).toEqual({
    error: 'Saved logins can’t be opened right now. Ask your operator.',
  });
  for (const response of [stale, missing, held, unavailable]) expect(response.body).not.toContain(SECRET);
});

const chromePath = process.env.GWS_EA_BROWSER_TEST_CHROME;
it.skipIf(!chromePath).each([320, 390, 1200])(
  'keeps JSON submission, edit protection, removal confirmation and layout usable in Chrome at %ipx',
  async (width) => {
    const browser = await chromium.launch({ executablePath: chromePath, headless: true });
    let releaseSave = (): void => undefined;
    try {
      const context = await browser.newContext({
        viewport: { width, height: width < 600 ? 568 : 900 },
        hasTouch: width < 600,
        isMobile: width < 600,
      });
      const actions: Array<{ path: string; contentType: string | undefined }> = [];
      let holdSave = false;
      let saveStarted = (): void => undefined;
      const started = new Promise<void>((resolve) => {
        saveStarted = resolve;
      });
      const held = new Promise<void>((resolve) => {
        releaseSave = resolve;
      });
      await context.route(`https://${HOST}/**`, async (route) => {
        const incoming = route.request();
        const pathname = new URL(incoming.url()).pathname;
        const incomingHeaders = await incoming.allHeaders();
        if (incoming.method() === 'POST' && pathname === '/logins/update' && holdSave) {
          holdSave = false;
          saveStarted();
          await held;
        }
        if (incoming.method() === 'POST')
          actions.push({ path: pathname, contentType: incomingHeaders['content-type'] });
        const reply = await request(pathname, incoming.method(), incomingHeaders, incoming.postData() ?? undefined);
        const outgoing: Record<string, string> = {};
        for (const [key, value] of Object.entries(reply.headers))
          if (typeof value === 'string' && !['connection', 'content-length', 'transfer-encoding'].includes(key))
            outgoing[key] = value;
        await route.fulfill({ status: reply.status, headers: outgoing, body: reply.body });
      });
      const page = await context.newPage();
      page.setDefaultTimeout(7000);
      const layout = async (): Promise<void> => {
        // Measure the settled layout, not a frame of an entrance transition (the dialog scales in).
        await page.evaluate(
          'Promise.all(document.getAnimations().map(animation => animation.finished.catch(() => undefined)))',
        );
        expect(await page.evaluate<boolean>('document.documentElement.scrollWidth <= innerWidth')).toBe(true);
        // A phone needs 44px targets; a desktop's pointer is precise enough for the kit's compact row buttons.
        const minimum = (await page.evaluate<number>('innerWidth')) < 720 ? 44 : 36;
        expect(
          await page.evaluate<string[]>(
            `[...document.querySelectorAll('a.button,button,input:not([type=hidden]),a.back-link,[data-login-row]')].filter(element => { const r=element.getBoundingClientRect(); return r.width>0 && r.height>0 && (r.width<${minimum} || r.height<${minimum}); }).map(element => element.textContent || element.getAttribute('name') || element.tagName)`,
          ),
        ).toEqual([]);
        // On a phone, Add login floats beside the tab bar, or above it where there is no room beside, never on it.
        if (minimum === 44 && (await page.locator('.button-floating').isVisible())) {
          expect(
            await page.evaluate<boolean>(
              "(() => { const button = document.querySelector('.button-floating').getBoundingClientRect(); const bar = document.querySelector('.shell-nav ul').getBoundingClientRect(); return getComputedStyle(document.querySelector('.button-floating')).position === 'fixed' && button.bottom <= innerHeight && (button.left >= bar.right || button.bottom <= bar.top); })()",
            ),
          ).toBe(true);
        }
      };
      await page.goto(`https://${HOST}/logins`);
      await page.evaluate('document.fonts.ready');
      expect(
        await page.evaluate<boolean>(
          "[...document.fonts].some(font => font.family === 'Geist' && font.status === 'loaded')",
        ),
      ).toBe(true);
      await page.getByRole('link', { name: 'Add login', exact: true }).click();
      await page.getByLabel('Website', { exact: true }).fill('stream.example');
      await page.getByLabel('Username', { exact: true }).fill(PRINCIPAL);
      await page.getByLabel('Password', { exact: true }).fill(SECRET);
      const toggle = page.getByRole('button', { name: 'Show password', exact: true });
      await toggle.click();
      expect(await page.locator('#password').getAttribute('type')).toBe('text');
      expect(await toggle.getAttribute('aria-pressed')).toBe('true');
      await toggle.click();
      expect(await page.locator('#password').getAttribute('type')).toBe('password');
      await page.getByRole('textbox', { name: 'Label', exact: true }).fill('Personal');
      await layout();
      expect(await page.evaluate<boolean>('document.activeElement.getBoundingClientRect().bottom <= innerHeight')).toBe(
        true,
      );
      await page.getByRole('button', { name: 'Add login', exact: true }).click();
      await page.getByText('Login added.', { exact: true }).waitFor();
      expect(actions).toEqual([{ path: '/logins/add', contentType: 'application/json' }]);
      expect(await page.locator('input[type=password]').count()).toBe(0);
      const [saved] = await fixture.store.all();
      expect(await fixture.store.secret(saved.id, 'password', SITE)).toBe(SECRET);
      await page.getByRole('searchbox', { name: 'Search logins' }).fill('missing site');
      expect(await page.getByText('No matching logins', { exact: true }).isVisible()).toBe(true);
      await page.getByRole('searchbox', { name: 'Search logins' }).fill('personal');
      expect(await page.locator('[data-login-row]:visible').count()).toBe(1);
      await page.locator('[data-login-row]').click();
      await page.getByRole('link', { name: 'Edit', exact: true }).click();
      await page.getByRole('textbox', { name: 'Label', exact: true }).fill('Unsaved change');
      // A phone leaves the form by its back link, so its Cancel would only crowd Save; a wider screen keeps Cancel.
      const cancel = page.getByRole('link', { name: 'Cancel', exact: true });
      expect(await cancel.isVisible()).toBe(width >= 720);
      const leave = width >= 720 ? cancel : page.locator('main .back-link');
      page.once('dialog', async (confirmation) => {
        expect(confirmation.type()).toBe('beforeunload');
        await confirmation.dismiss();
      });
      await leave.click();
      expect(await page.getByRole('textbox', { name: 'Label', exact: true }).inputValue()).toBe('Unsaved change');
      await page.getByRole('textbox', { name: 'Label', exact: true }).fill('Personal');
      await page.emulateMedia({ colorScheme: 'dark' });
      await layout();
      await page.getByLabel('New password', { exact: true }).fill('browser-replacement-password');
      holdSave = true;
      await page.getByRole('button', { name: 'Save changes', exact: true }).click();
      await started;
      const savingPath = new URL(page.url()).pathname;
      await leave.click({ force: true });
      expect(new URL(page.url()).pathname).toBe(savingPath);
      releaseSave();
      await page.getByText('Changes saved.', { exact: true }).waitFor();
      expect(actions[1]).toEqual({ path: '/logins/update', contentType: 'application/json' });
      expect(await fixture.store.secret(saved.id, 'password', SITE)).toBe('browser-replacement-password');
      await page.getByRole('main').getByRole('button', { name: 'Remove', exact: true }).click();
      const dialog = page.getByRole('dialog');
      expect(await dialog.textContent()).toContain('Remove the stream.example login?');
      expect(await dialog.textContent()).toContain(
        `Your assistant will stop signing in to stream.example as ${PRINCIPAL}. Your account there stays as it is.`,
      );
      await layout();
      expect(actions).toHaveLength(2);
      await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
      expect(await fixture.store.all()).toHaveLength(1);
      await dialog.waitFor({ state: 'hidden' });
      await page.getByRole('main').getByRole('button', { name: 'Remove', exact: true }).click();
      await dialog.getByRole('button', { name: 'Remove', exact: true }).click();
      await page.getByText('No logins yet', { exact: true }).waitFor();
      expect(actions[2]).toEqual({ path: '/logins/remove', contentType: 'application/json' });
      expect(await fixture.store.all()).toEqual([]);
      expect(await page.content()).not.toMatch(/page-only-secret|browser-replacement-password/u);
      expect(
        await page.evaluate<{ local: number; session: number }>(
          '({local:localStorage.length,session:sessionStorage.length})',
        ),
      ).toEqual({ local: 0, session: 0 });
      const longUsername = 'long-account-name.'.repeat(8) + '@example.com';
      const longLabel = 'Family Team ' + 'A'.repeat(188);
      const long = await login(longUsername, 'https://accounts.long-subdomain.example.com', longLabel);
      await login(ALIAS, 'https://notes.example', 'Team workspace');
      await page.goto(`https://${HOST}/logins`);
      for (const next of [320, 390, 768, 1200]) {
        await page.setViewportSize({ width: next, height: 844 });
        await layout();
      }
      await page.setViewportSize({ width: 320, height: 568 });
      await page.locator('[data-login-row]').filter({ hasText: longUsername }).click();
      await layout();
      // A phone keeps Edit and Remove within reach at the bottom, clear of the floating tab bar.
      expect(
        await page.evaluate<boolean>(
          "getComputedStyle(document.querySelector('.action-bar')).position === 'fixed' && [...document.querySelectorAll('.action-bar .button')].every(button => button.getBoundingClientRect().bottom <= document.querySelector('.shell-nav ul').getBoundingClientRect().top)",
        ),
      ).toBe(true);
      await page.getByRole('link', { name: 'Edit', exact: true }).click();
      await layout();
      if (width === 320) {
        await fixture.store.update(long.id, 1, { title: 'Concurrent edit', password: '' });
        await page.getByLabel('New password', { exact: true }).fill('stale-replacement');
        await page.getByRole('button', { name: 'Save changes', exact: true }).click();
        await page.getByText(/This login changed after you opened it/u).waitFor();
        expect(await page.getByRole('button', { name: 'Save changes', exact: true }).isEnabled()).toBe(true);
        await page.reload();
        const update = fixture.store.update.bind(fixture.store);
        vi.spyOn(fixture.store, 'update').mockImplementationOnce(async (...parameters) => {
          await update(...parameters);
          throw new Error('Synthetic response loss');
        });
        await page.getByLabel('New password', { exact: true }).fill('saved-with-lost-response');
        await page.getByRole('button', { name: 'Save changes', exact: true }).click();
        await page.getByRole('link', { name: 'Reload page', exact: true }).waitFor();
        expect(await page.getByRole('button', { name: 'Save changes', exact: true }).isDisabled()).toBe(true);
        expect(await fixture.store.secret(long.id, 'password', 'https://accounts.long-subdomain.example.com')).toBe(
          'saved-with-lost-response',
        );
        expect(await page.content()).not.toContain('saved-with-lost-response');
        await page.reload();
        vi.spyOn(fixture.store, 'update').mockImplementationOnce(async (...parameters) => {
          const result = await update(...parameters);
          vi.spyOn(fixture.store, 'all').mockRejectedValueOnce(new Error('Synthetic display failure'));
          return result;
        });
        await page.getByLabel('New password', { exact: true }).fill('saved-before-display-failed');
        await page.getByRole('button', { name: 'Save changes', exact: true }).click();
        await page.getByRole('heading', { name: 'Saved logins can’t be opened right now', exact: true }).waitFor();
        expect(await page.locator('#outcome').textContent()).toBe('Changes saved.');
        expect(await page.getByRole('button', { name: 'Save changes', exact: true }).count()).toBe(0);
        expect(await fixture.store.secret(long.id, 'password', 'https://accounts.long-subdomain.example.com')).toBe(
          'saved-before-display-failed',
        );
        expect(await page.content()).not.toContain('saved-before-display-failed');
      }
      await context.close();
    } finally {
      releaseSave();
      await browser.close();
    }
  },
  30_000,
);

it.skipIf(!chromePath).each([320, 390, 1200])(
  'reveals on demand, hides and clears late replies without storing passwords in Chrome at %ipx',
  async (width) => {
    const password = '<script>window.passwordExecuted=true</script>' + 'long-password-'.repeat(25);
    const saved = await fixture.store.create({ site: SITE, username: PRINCIPAL, title: 'Personal', password });
    const browser = await chromium.launch({ executablePath: chromePath, headless: true });
    let release = (): void => undefined;
    try {
      const context = await browser.newContext({
        viewport: { width, height: 900 },
        isMobile: width < 600,
        hasTouch: width < 600,
      });
      let revealCount = 0;
      let hold = false;
      let entered = (): void => undefined;
      let completed = (): void => undefined;
      let held: Promise<void> = Promise.resolve();
      await context.route(`https://${HOST}/**`, async (route) => {
        const incoming = route.request();
        const pathname = new URL(incoming.url()).pathname;
        const reply = await request(
          pathname,
          incoming.method(),
          await incoming.allHeaders(),
          incoming.postData() ?? undefined,
        );
        if (pathname === '/logins/reveal') {
          revealCount++;
          if (hold) {
            entered();
            await held;
            hold = false;
          }
        }
        const headers: Record<string, string> = {};
        for (const [key, value] of Object.entries(reply.headers))
          if (typeof value === 'string' && !['connection', 'content-length', 'transfer-encoding'].includes(key))
            headers[key] = value;
        await route.fulfill({ status: reply.status, headers, body: reply.body });
        if (pathname === '/logins/reveal') completed();
      });
      const page = await context.newPage();
      page.setDefaultTimeout(7000);
      await page.clock.install();
      await page.goto(`https://${HOST}/logins/item/${saved.id}`);
      expect(revealCount).toBe(0);
      expect(await page.content()).not.toContain(password);
      const show = () => page.getByRole('button', { name: 'Show password', exact: true }).click();
      const hidden = async (): Promise<void> => {
        await page.getByRole('button', { name: 'Show password', exact: true }).waitFor();
        expect(await page.locator('#password-value').textContent()).toBe('');
        expect(await page.getByRole('button', { name: 'Copy password', exact: true }).count()).toBe(0);
        expect(await page.content()).not.toContain(password);
      };
      const toggleAt = async (): Promise<string> => {
        const box = await page.locator('#show-password').boundingBox();
        return `${box?.x},${box?.y}`;
      };
      const concealedAt = await toggleAt();
      await show();
      await page.getByRole('button', { name: 'Hide password', exact: true }).waitFor();
      await expect.poll(() => page.locator('#password-value').textContent(), { timeout: 7000 }).toBe(password);
      expect(revealCount).toBe(1);
      expect(await page.evaluate<boolean>('window.passwordExecuted === true')).toBe(false);
      expect(await page.evaluate<boolean>('document.documentElement.scrollWidth <= innerWidth')).toBe(true);
      const box = await page.getByRole('button', { name: 'Hide password', exact: true }).boundingBox();
      const minimum = width < 720 ? 44 : 36;
      expect(box?.width).toBeGreaterThanOrEqual(minimum);
      expect(box?.height).toBeGreaterThanOrEqual(minimum);
      // The shown password can be copied, and says when it hides; its controls stay where they were.
      expect(await page.getByRole('button', { name: 'Copy password', exact: true }).isVisible()).toBe(true);
      await expect.poll(() => page.locator('#announcer').textContent()).toBe('Password shown. It hides in 30 seconds.');
      expect(await page.locator('.kv-row:has(#password-cell)').getAttribute('data-revealed')).toBe('');
      expect(await toggleAt()).toBe(concealedAt);
      await page.getByRole('button', { name: 'Hide password', exact: true }).click();
      await hidden();
      await show();
      await expect.poll(() => page.locator('#password-value').textContent(), { timeout: 7000 }).toBe(password);
      await page.clock.fastForward(30_000);
      await hidden();
      await show();
      await expect.poll(() => page.locator('#password-value').textContent(), { timeout: 7000 }).toBe(password);
      await page.evaluate<void>(`Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
        document.dispatchEvent(new Event('visibilitychange'));`);
      await hidden();
      await page.evaluate<void>(
        "Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });",
      );
      // Exercise late successful replies even if a browser ignores AbortController.
      await page.evaluate<void>(`window.fetch = ((fetcher) => (input, init) =>
        fetcher(input, { ...init, signal: undefined }))(window.fetch);`);
      for (const clear of ['hide', 'background', 'pagehide', 'navigation'] as const) {
        hold = true;
        held = new Promise<void>((resolve) => {
          release = resolve;
        });
        const started = new Promise<void>((resolve) => {
          entered = resolve;
        });
        const finished = new Promise<void>((resolve) => {
          completed = resolve;
        });
        await show();
        await started;
        if (clear === 'hide') await page.getByRole('button', { name: 'Hide password', exact: true }).click();
        else if (clear === 'background')
          await page.evaluate<void>(`Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
            document.dispatchEvent(new Event('visibilitychange'));`);
        else if (clear === 'pagehide')
          await page.evaluate<void>("window.dispatchEvent(new PageTransitionEvent('pagehide'));");
        else
          // Cancel navigation after the page handler to inspect clearing on the current document.
          await page.evaluate<void>(`document.addEventListener('click', event => event.preventDefault(), { once: true });
            document.querySelector('a[data-navigation]')?.click();`);
        release();
        await finished;
        await page.clock.runFor(50);
        await hidden();
        await page.evaluate<void>(
          "Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });",
        );
      }
      await show();
      await expect.poll(() => page.locator('#password-value').textContent(), { timeout: 7000 }).toBe(password);
      await page.getByRole('main').getByRole('button', { name: 'Remove', exact: true }).click();
      await hidden();
      await page.getByRole('dialog').getByRole('button', { name: 'Cancel', exact: true }).click();
      const storage = await page.evaluate<{ local: number; session: number }>(
        '({ local: localStorage.length, session: sessionStorage.length })',
      );
      expect(storage).toEqual({ local: 0, session: 0 });
      await page.reload();
      await hidden();
      await context.close();
    } finally {
      release();
      await browser.close();
    }
  },
  30_000,
);
