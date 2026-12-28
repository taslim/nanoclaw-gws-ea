import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { instanceLayout } from '../../gws-ea/release-layout.js';
import { instanceMarkerFile } from '../../gws-ea/paths.js';
import { INSTANCE_MARKER_SCHEMA_VERSION } from '../../gws-ea/types.js';
import { CONNECTIONS_ROOT_ENV } from './config.js';
import { canonicalJson } from './canonical.js';
import {
  ConnectionsStore,
  ConnectionsStoreError,
  getConnectionsStore,
  startConnectionsStore,
  stopConnectionsStore,
  SIGN_IN_TTL_MS,
  type ConnectionApp,
} from './store.js';
import { TEST_INSTANCE_ID, testConnectionsStore, type TestKeychain } from './testing/store.js';

const LEDGERLY = { name: 'Ledgerly', url: 'https://app.ledgerly.example.test/mcp', auth: 'token' } as const;
const ISSUER = 'https://auth.ledger.example/';
const LEDGER = { name: 'Ledger', url: 'https://mcp.ledger.example/mcp', auth: 'oauth', issuer: ISSUER } as const;
const PRINCIPAL = 'gchat:users/morgan-ellery';
const SENTINELS = {
  token: 'sentinel-pasted-token-7Qx9',
  access: 'sentinel-access-token-M4j8',
  accessRotated: 'sentinel-access-rotated-V9k3',
  refresh: 'sentinel-refresh-token-K2m4',
  rotated: 'sentinel-rotated-token-Z8p1',
  clientSecret: 'sentinel-client-secret-W5r3',
  verifier: 'sentinel-pkce-verifier-H6n2-abcdefghijklmnopqrstuvwxyz0123',
};

let directory: string;
let root: string;
let store: ConnectionsStore;
let keychain: TestKeychain;
let raw: ReturnType<typeof testConnectionsStore>['raw'];

beforeEach(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), 'connections-store-'));
  root = path.join(directory, 'connections');
  ({ store, keychain, raw } = testConnectionsStore(root));
});
afterEach(async () => {
  vi.useRealTimers();
  await store.close();
  await rm(directory, { recursive: true, force: true });
});

const oauthGrant = (refreshToken?: string, accessToken = SENTINELS.access) => ({
  kind: 'oauth' as const,
  ...(refreshToken === undefined ? {} : { refreshToken }),
  accessToken,
  accessIssuedAt: '2026-11-14T10:00:00.000Z',
  accessExpiresAt: '2026-11-14T11:00:00.000Z',
});
const signIn = (app: ConnectionApp) => ({
  principalId: PRINCIPAL,
  verifier: SENTINELS.verifier,
  issuer: ISSUER,
  redirectUri: `https://robin.assistants.example/connections/callback/${app.host}`,
  resource: app.url,
});
async function connectedOauth(): Promise<{ app: ConnectionApp; state: string }> {
  const added = await store.create(LEDGER);
  const withClient = await store.setClient(added.id, added.version, {
    issuer: ISSUER,
    client: { clientId: 'ledger-client', clientSecret: SENTINELS.clientSecret },
    entered: true,
  });
  const { state } = await store.startSignIn(withClient.id, withClient.version, signIn(withClient));
  const claim = await store.claimSignIn(state, { host: withClient.host, principalId: PRINCIPAL });
  if (!claim) throw new Error('Fixture sign-in was not claimed');
  const done = await store.completeSignIn(claim, oauthGrant(SENTINELS.refresh));
  if (done.status !== 'connected') throw new Error('Fixture sign-in did not complete');
  return { app: done.app, state };
}

describe('store lifetime', () => {
  it('performs one warm read per preflight without re-running setup', async () => {
    const { app } = await connectedOauth();
    const select = vi.spyOn(Database.prototype, 'prepare');
    const execute = vi.spyOn(Database.prototype, 'exec');
    try {
      await expect(store.readSendPreflight(app.id, 'unknown')).resolves.toEqual({
        generation: 1,
        definitionHash: null,
        label: null,
        confirmedAt: null,
      });
      expect(select).toHaveBeenCalledTimes(1);
      expect(execute).not.toHaveBeenCalled();
      await store.get(app.id);
      expect(select).toHaveBeenCalledTimes(2);
    } finally {
      select.mockRestore();
      execute.mockRestore();
    }
    await chmod(path.join(root, 'apps.db'), 0o644);
    await expect(store.get(app.id)).rejects.toMatchObject({ reason: 'store_unavailable' });
    await expect(store.get(app.id)).rejects.toMatchObject({ reason: 'store_unavailable' });
  });
  it('refuses a pinned tool whose definition no longer matches its recorded hash', async () => {
    const { app } = await connectedOauth();
    await store.pinTools(app.id, { instructions: null, tools: [{ name: 'read', inputSchema: { type: 'object' } }] });
    raw(
      (db) =>
        db
          .prepare('UPDATE app_tools SET definition_json = ? WHERE app_id = ?')
          .run(JSON.stringify({ name: 'write', inputSchema: { type: 'object' } }), app.id),
      { writable: true },
    );
    await expect(store.readSendPreflight(app.id, 'read')).rejects.toMatchObject({ reason: 'store_unavailable' });
  });

  it('refuses a changed tool definition even when its name still matches the pin', async () => {
    const { app } = await connectedOauth();
    const tool = { name: 'read', inputSchema: { type: 'object' } };
    await store.pinTools(app.id, { instructions: null, tools: [tool] });
    await expect(store.readSendPreflight(app.id, tool.name)).resolves.toMatchObject({
      definitionHash: expect.any(String),
    });
    raw(
      (db) =>
        db
          .prepare('UPDATE app_tools SET definition_json = ? WHERE app_id = ?')
          .run(JSON.stringify({ ...tool, description: 'Changed after confirmation' }), app.id),
      { writable: true },
    );
    await expect(store.readSendPreflight(app.id, tool.name)).rejects.toMatchObject({ reason: 'store_unavailable' });
  });

  it('checks the same private file again when a key read returns', async () => {
    const { app } = await connectedOauth();
    const file = path.join(root, 'apps.db');
    const slow = new ConnectionsStore({
      connectionsRoot: root,
      instanceId: TEST_INSTANCE_ID,
      runCommand: async () => {
        await chmod(file, 0o644);
        return { exitCode: 0, stdout: `${keychain.key}\n`, stderr: '' };
      },
    });
    try {
      await expect(slow.readGrant(app.id, 1)).rejects.toMatchObject({ reason: 'store_unavailable' });
      await expect(slow.get(app.id)).rejects.toMatchObject({ reason: 'store_unavailable' });
    } finally {
      await slow.close();
    }
  });

  it('shares one host binding, rechecks the marker and prevents a pending bind from reopening after stop', async () => {
    const file = instanceMarkerFile(instanceLayout(directory).state);
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const writeMarker = (id: string) =>
      writeFile(file, JSON.stringify({ schema_version: INSTANCE_MARKER_SCHEMA_VERSION, instance_id: id }), {
        mode: 0o600,
      });
    await writeMarker(TEST_INSTANCE_ID);
    vi.stubEnv(CONNECTIONS_ROOT_ENV, root);
    startConnectionsStore();
    try {
      const [first, second] = await Promise.all([getConnectionsStore(), getConnectionsStore()]);
      expect(first).toBe(second);
      await first.apps();
      await writeMarker('d4f1d2a8-5b3e-4e7a-9a61-0d2f8b7c6e15');
      await expect(getConnectionsStore()).rejects.toMatchObject({ reason: 'store_unavailable' });
      await writeMarker(TEST_INSTANCE_ID);
      const late = expect(getConnectionsStore()).rejects.toMatchObject({ reason: 'store_unavailable' });
      await stopConnectionsStore();
      await late;
      await expect(first.apps()).rejects.toMatchObject({ reason: 'store_unavailable' });
      await expect(getConnectionsStore()).rejects.toMatchObject({ reason: 'store_unavailable' });
      startConnectionsStore();
      const fresh = await getConnectionsStore();
      expect(fresh).not.toBe(first);
      await expect(fresh.apps()).resolves.toEqual([]);
    } finally {
      await stopConnectionsStore();
      vi.unstubAllEnvs();
      startConnectionsStore();
    }
  });
});

describe('apps', () => {
  it('adds an app Not connected with a fixed server key that a rename keeps', async () => {
    const app = await store.create(LEDGERLY);
    expect(app).toMatchObject({
      name: 'Ledgerly',
      url: 'https://app.ledgerly.example.test/mcp',
      host: 'app.ledgerly.example.test',
      auth: 'token',
      issuer: null,
      hasClient: false,
      status: 'not_connected',
      version: 1,
    });
    expect(app.serverKey).toMatch(/^app_[0-9a-f]{12}$/u);
    const renamed = await store.rename(app.id, app.version, 'Home board');
    expect(renamed).toMatchObject({ name: 'Home board', serverKey: app.serverKey, version: 2 });
    expect(await store.apps()).toEqual([renamed]);
  });

  it('refuses a name that differs only by case, and a host another app uses', async () => {
    const existing = await store.create({ ...LEDGERLY, name: 'ledgerly' });
    await expect(store.create({ ...LEDGERLY, url: 'https://boards.example.test/mcp' })).rejects.toMatchObject({
      reason: 'duplicate_name',
    });
    await expect(
      store.create({ ...LEDGERLY, name: 'Boards', url: 'https://App.Ledgerly.Example.Test/other' }),
    ).rejects.toMatchObject({ reason: 'duplicate_host' });
    const other = await store.create(LEDGER);
    await expect(store.rename(other.id, other.version, 'LEDGERLY')).rejects.toMatchObject({
      reason: 'duplicate_name',
    });
    expect(await store.rename(existing.id, existing.version, 'Ledgerly')).toMatchObject({ name: 'Ledgerly' });
    expect((await store.apps()).map(({ name }) => name)).toEqual(['Ledger', 'Ledgerly']);
  });

  it.each([
    'http://app.ledgerly.example.test/mcp',
    'https://juno:pass@app.ledgerly.example.test/mcp',
    'https://juno@app.ledgerly.example.test/mcp',
    'not a url',
  ])('refuses %s and stores nothing', async (url) => {
    await expect(store.create({ ...LEDGERLY, url })).rejects.toMatchObject({ reason: 'invalid_details' });
    expect(await store.apps()).toEqual([]);
  });

  it('refuses every mutation that carries an old version, before reading Keychain', async () => {
    const app = await store.create(LEDGER);
    const current = await store.rename(app.id, app.version, 'Ledger books');
    const reads = keychain.calls.length;
    const stale = app.version;
    const mutations = [
      () => store.rename(app.id, stale, 'Ledger two'),
      () => store.setClient(app.id, stale, { issuer: ISSUER, client: { clientId: 'x' }, entered: true }),
      () => store.clearClient(app.id, stale),
      () => store.connect(app.id, stale, { kind: 'token', token: SENTINELS.token }),
      () => store.startSignIn(app.id, stale, signIn(app)),
      () => store.disconnect(app.id, stale),
      () => store.remove(app.id, stale),
    ];
    for (const mutate of mutations) {
      const error = await mutate().then(
        () => undefined,
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(ConnectionsStoreError);
      expect(error).toMatchObject({ reason: 'app_changed' });
    }
    expect(keychain.calls).toHaveLength(reads);
    expect(await store.get(app.id)).toEqual(current);
    await expect(store.get('missing')).rejects.toMatchObject({ reason: 'app_not_found' });
  });

  it('keeps the file owner-only and serves the same apps, grants and restart request after a host restart', async () => {
    const app = await store.create(LEDGERLY);
    const connected = await store.connect(app.id, app.version, { kind: 'token', token: SENTINELS.token });
    await store.requestRestart('2026-11-14T10:00:00.000Z');
    expect((await stat(path.join(root, 'apps.db'))).mode & 0o777).toBe(0o600);
    expect((await stat(root)).mode & 0o777).toBe(0o700);

    const restarted = testConnectionsStore(root);
    restarted.keychain.key = keychain.key;
    expect(await restarted.store.apps()).toEqual([connected.app]);
    expect(await restarted.store.pendingRestart()).toBe('2026-11-14T10:00:00.000Z');
    expect(await restarted.store.readGrant(app.id, 1)).toEqual({
      kind: 'token',
      generation: 1,
      token: SENTINELS.token,
    });
  });
});

describe('grants', () => {
  it('moves through Connected, Needs reconnecting and Not connected with increasing generations', async () => {
    const app = await store.create(LEDGERLY);
    const first = await store.connect(app.id, app.version, { kind: 'token', token: SENTINELS.token });
    expect(first).toMatchObject({ generation: 1, replaced: undefined, app: { status: 'connected', version: 2 } });
    expect(await store.currentGrant(app.id)).toEqual({
      appId: app.id,
      serverKey: app.serverKey,
      host: app.host,
      url: app.url,
      generation: 1,
      kind: 'token',
    });

    expect(await store.markRefused(app.id, 1)).toBe(true);
    expect(await store.markRefused(app.id, 1)).toBe(false);
    const refused = await store.get(app.id);
    expect(refused).toMatchObject({ status: 'needs_reconnecting', version: 3 });
    expect(await store.currentGrant(app.id)).toBeUndefined();
    expect(await store.readGrant(app.id, 1)).toBeUndefined();

    const second = await store.connect(app.id, refused.version, { kind: 'token', token: 'second-token' });
    expect(second).toMatchObject({ generation: 2, replaced: undefined, app: { status: 'connected' } });
    expect(await store.markRefused(app.id, 1)).toBe(false);

    const ended = await store.disconnect(app.id, second.app.version);
    expect(ended).toMatchObject({
      app: { status: 'not_connected' },
      released: { kind: 'token', generation: 2, token: 'second-token' },
    });
    expect(raw((db) => db.prepare('SELECT state, secret FROM grants').all())).toEqual([
      { state: 'disconnected', secret: null },
    ]);
  });

  it('lists only refused grants, at their generation, without Keychain', async () => {
    const refused = await store.create(LEDGERLY);
    const live = await store.create({ ...LEDGERLY, name: 'Notes', url: 'https://notes.example/mcp' });
    const ended = await store.create({ ...LEDGERLY, name: 'Recipes', url: 'https://recipes.example/mcp' });
    await store.create({ ...LEDGERLY, name: 'Unconnected', url: 'https://unconnected.example/mcp' });
    for (const app of [refused, live, ended])
      await store.connect(app.id, app.version, { kind: 'token', token: SENTINELS.token });
    // A reconnected grant that broke again is owed at its new generation.
    await store.markRefused(refused.id, 1);
    const again = await store.connect(refused.id, (await store.get(refused.id)).version, {
      kind: 'token',
      token: SENTINELS.token,
    });
    await store.markRefused(refused.id, again.generation);
    await store.markRefused(ended.id, 1);
    await store.disconnect(ended.id, (await store.get(ended.id)).version);

    keychain.unavailable = true;
    expect(await store.refusedGrants()).toEqual([{ appId: refused.id, generation: 2 }]);
  });

  it('hands back the grant a reconnect replaced, for revocation once the new one is in place', async () => {
    const { app } = await connectedOauth();
    const { state } = await store.startSignIn(app.id, app.version, signIn(app));
    const claim = await store.claimSignIn(state, { host: app.host, principalId: PRINCIPAL });
    if (!claim) throw new Error('Expected a claim');
    expect(await store.completeSignIn(claim, oauthGrant('next-refresh'))).toMatchObject({
      status: 'connected',
      generation: 2,
      replaced: {
        kind: 'oauth',
        generation: 1,
        refreshToken: SENTINELS.refresh,
        client: { clientId: 'ledger-client', clientSecret: SENTINELS.clientSecret },
      },
    });
    expect(await store.readGrant(app.id, 1)).toBeUndefined();
    expect(await store.readGrant(app.id, 2)).toMatchObject({ refreshToken: 'next-refresh' });
  });

  it('persists a rotation and replaces the sealed access token only while the grant is live at the same generation', async () => {
    const { app } = await connectedOauth();
    const rotation = {
      refreshToken: SENTINELS.rotated,
      accessToken: SENTINELS.accessRotated,
      accessIssuedAt: '2026-11-14T11:00:00.000Z',
      accessExpiresAt: '2026-11-14T12:00:00.000Z',
    };
    expect(await store.rotateGrant(app.id, 1, rotation)).toBe(true);
    expect(await store.readGrant(app.id, 1)).toMatchObject({ refreshToken: SENTINELS.rotated });
    expect(await store.readAccessToken(app.id, 1)).toEqual({
      generation: 1,
      token: SENTINELS.accessRotated,
      issuedAt: rotation.accessIssuedAt,
      expiresAt: rotation.accessExpiresAt,
    });
    expect(await store.currentGrant(app.id)).toMatchObject({
      kind: 'oauth',
      renewable: true,
      hasAccessToken: true,
      accessIssuedAt: rotation.accessIssuedAt,
      accessExpiresAt: rotation.accessExpiresAt,
    });
    const kept = {
      accessToken: 'sentinel-access-kept-3',
      accessIssuedAt: '2026-11-14T12:00:00.000Z',
      accessExpiresAt: '2026-11-14T13:00:00.000Z',
    };
    expect(await store.rotateGrant(app.id, 1, kept)).toBe(true);
    expect(await store.readGrant(app.id, 1)).toMatchObject({ refreshToken: SENTINELS.rotated });
    expect(await store.readAccessToken(app.id, 1)).toEqual({
      generation: 1,
      token: kept.accessToken,
      issuedAt: kept.accessIssuedAt,
      expiresAt: kept.accessExpiresAt,
    });
    expect(await store.rotateGrant(app.id, 2, kept)).toBe(false);
    await store.disconnect(app.id, (await store.get(app.id)).version);
    expect(await store.rotateGrant(app.id, 1, kept)).toBe(false);
    expect(await store.readAccessToken(app.id, 1)).toBeUndefined();
  });

  it('stores sealed access tokens keyed by generation, clears them on end/replace, and detects pre-release missing tokens', async () => {
    const { app } = await connectedOauth();
    expect(await store.currentGrant(app.id)).toMatchObject({ generation: 1, hasAccessToken: true });
    expect(await store.readAccessToken(app.id, 1)).toEqual({
      generation: 1,
      token: SENTINELS.access,
      issuedAt: '2026-11-14T10:00:00.000Z',
      expiresAt: '2026-11-14T11:00:00.000Z',
    });
    expect(await store.readAccessToken(app.id, 2)).toBeUndefined();

    const current = await store.get(app.id);
    const { state } = await store.startSignIn(app.id, current.version, signIn(current));
    const claim = await store.claimSignIn(state, { host: app.host, principalId: PRINCIPAL });
    if (!claim) throw new Error('Expected a claim');
    await store.completeSignIn(claim, oauthGrant(SENTINELS.refresh, SENTINELS.access));
    expect(raw((db) => db.prepare('SELECT generation FROM access_tokens WHERE app_id = ?').all(app.id))).toEqual([
      { generation: 2 },
    ]);
    raw((db) => db.prepare('DELETE FROM access_tokens WHERE app_id = ?').run(app.id), { writable: true });
    expect(await store.currentGrant(app.id)).toMatchObject({ generation: 2, hasAccessToken: false });
    expect(await store.readAccessToken(app.id, 1)).toBeUndefined();
    expect(await store.readAccessToken(app.id, 2)).toBeUndefined();

    const again = await store.get(app.id);
    const { state: nextState } = await store.startSignIn(app.id, again.version, signIn(again));
    const nextClaim = await store.claimSignIn(nextState, { host: app.host, principalId: PRINCIPAL });
    if (!nextClaim) throw new Error('Expected a claim');
    await store.completeSignIn(nextClaim, oauthGrant('next-refresh', SENTINELS.accessRotated));
    expect(await store.currentGrant(app.id)).toMatchObject({ generation: 3, hasAccessToken: true });
    expect(await store.readAccessToken(app.id, 2)).toBeUndefined();
    expect(await store.readAccessToken(app.id, 3)).toMatchObject({ generation: 3, token: SENTINELS.accessRotated });

    expect(await store.markRefused(app.id, 3)).toBe(true);
    expect(await store.readAccessToken(app.id, 3)).toBeUndefined();
    expect(raw((db) => db.prepare('SELECT COUNT(*) AS n FROM access_tokens').get())).toEqual({ n: 0 });
  });

  it('remembers whether the principal entered the client, and forgets it with the client and any pending sign-in', async () => {
    const added = await store.create(LEDGER);
    const client = { clientId: 'ledger-client', clientSecret: SENTINELS.clientSecret };
    const registered = await store.setClient(added.id, added.version, { issuer: ISSUER, client, entered: false });
    expect(registered).toMatchObject({ hasClient: true, clientEntered: false });
    const entered = await store.setClient(registered.id, registered.version, { issuer: ISSUER, client, entered: true });
    expect(entered).toMatchObject({ hasClient: true, clientEntered: true });
    const { state } = await store.startSignIn(entered.id, entered.version, signIn(entered));

    const cleared = await store.clearClient(entered.id, entered.version);
    expect(cleared).toMatchObject({ hasClient: false, clientEntered: false });
    expect(await store.claimSignIn(state, { host: entered.host, principalId: PRINCIPAL })).toBeUndefined();
  });

  it('connects a server without sign-in with no Keychain key', async () => {
    const app = await store.create({ ...LEDGERLY, auth: 'none' });
    expect(await store.connect(app.id, app.version, { kind: 'none' })).toMatchObject({
      generation: 1,
      app: { status: 'connected' },
    });
    expect(await store.readGrant(app.id, 1)).toEqual({ kind: 'none', generation: 1 });
    expect(keychain.calls).toEqual([]);
  });

  it("reads an unconnected app's client for sign-in, version-checked when a version is given", async () => {
    const added = await store.create(LEDGER);
    expect(await store.readClient(added.id, added.version)).toEqual({ issuer: ISSUER, client: undefined });
    expect(keychain.calls).toEqual([]);
    const client = { clientId: 'ledger-client', clientSecret: SENTINELS.clientSecret };
    const withClient = await store.setClient(added.id, added.version, { issuer: ISSUER, client, entered: true });
    expect(await store.readClient(withClient.id, withClient.version)).toEqual({ issuer: ISSUER, client });
    expect(await store.readClient(withClient.id)).toEqual({ issuer: ISSUER, client });
    await expect(store.readClient(withClient.id, added.version)).rejects.toMatchObject({ reason: 'app_changed' });
    await expect(store.readClient('no-such-app')).rejects.toMatchObject({ reason: 'app_not_found' });
  });

  it('forgets the app, its client, grant and sign-in on delete', async () => {
    const { app } = await connectedOauth();
    await store.startSignIn(app.id, app.version, signIn(app));
    expect(await store.remove(app.id, app.version)).toMatchObject({
      released: { kind: 'oauth', refreshToken: SENTINELS.refresh, client: { clientId: 'ledger-client' } },
    });
    expect(await store.apps()).toEqual([]);
    expect(
      raw((db) =>
        ['apps', 'grants', 'access_tokens', 'sign_ins'].map((table) =>
          db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get(),
        ),
      ),
    ).toEqual([{ n: 0 }, { n: 0 }, { n: 0 }, { n: 0 }]);
  });

  it('keeps client secrets, tokens and verifiers unreadable in the raw file', async () => {
    const { app } = await connectedOauth();
    await store.startSignIn(app.id, app.version, signIn(app));
    const token = await store.create(LEDGERLY);
    await store.connect(token.id, token.version, { kind: 'token', token: SENTINELS.token });
    const file = await readFile(path.join(root, 'apps.db'));
    for (const sentinel of [
      SENTINELS.token,
      SENTINELS.access,
      SENTINELS.refresh,
      SENTINELS.clientSecret,
      SENTINELS.verifier,
      'ledger-client',
    ])
      expect(file.includes(sentinel)).toBe(false);
    expect(await store.get(app.id)).toMatchObject({ hasClient: true, issuer: ISSUER });
  });
});

describe('sign-ins', () => {
  it('stores only a hash of the state and lets it be claimed once', async () => {
    const app = await store.create(LEDGER);
    const { state, expiresAt } = await store.startSignIn(app.id, app.version, signIn(app));
    expect(Buffer.from(state, 'base64url')).toHaveLength(32);
    expect(Date.parse(expiresAt) - Date.now()).toBeGreaterThan(SIGN_IN_TTL_MS - 5_000);
    const stored = raw((db) => db.prepare<[], { state_hash: string }>('SELECT state_hash FROM sign_ins').get());
    expect(stored?.state_hash).toBe(createHash('sha256').update(state).digest('hex'));
    expect((await readFile(path.join(root, 'apps.db'))).includes(state)).toBe(false);

    const match = { host: app.host, principalId: PRINCIPAL };
    expect(await store.claimSignIn(state, match)).toEqual({
      ...signIn(app),
      appId: app.id,
      stateHash: stored?.state_hash,
    });
    expect(await store.claimSignIn(state, match)).toBeUndefined();
  });

  it("answers another principal's or another app's claim with nothing and leaves the row usable", async () => {
    const app = await store.create(LEDGER);
    await store.create(LEDGERLY);
    const { state } = await store.startSignIn(app.id, app.version, signIn(app));
    expect(await store.claimSignIn(state, { host: app.host, principalId: 'gchat:users/juno-hale' })).toBeUndefined();
    expect(
      await store.claimSignIn(state, { host: 'app.ledgerly.example.test', principalId: PRINCIPAL }),
    ).toBeUndefined();
    expect(await store.claimSignIn('unknown-state', { host: app.host, principalId: PRINCIPAL })).toBeUndefined();
    expect(await store.claimSignIn(state, { host: app.host, principalId: PRINCIPAL })).toMatchObject({ appId: app.id });
  });

  it('replaces an earlier start, so its state reads as expired', async () => {
    const app = await store.create(LEDGER);
    const first = await store.startSignIn(app.id, app.version, signIn(app));
    const second = await store.startSignIn(app.id, app.version, signIn(app));
    const match = { host: app.host, principalId: PRINCIPAL };
    expect(await store.claimSignIn(first.state, match)).toBeUndefined();
    expect(await store.claimSignIn(second.state, match)).toMatchObject({ appId: app.id });
  });

  it('refuses an expired state and sweeps rows older than ten minutes at start', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-14T10:00:00.000Z'));
    const ledger = await store.create(LEDGER);
    const home = await store.create({ ...LEDGERLY, auth: 'oauth', issuer: ISSUER });
    const old = await store.startSignIn(ledger.id, ledger.version, signIn(ledger));
    vi.setSystemTime(new Date('2026-11-14T10:05:00.000Z'));
    const recent = await store.startSignIn(home.id, home.version, signIn(home));
    vi.setSystemTime(new Date('2026-11-14T10:10:00.000Z'));
    expect(await store.claimSignIn(old.state, { host: ledger.host, principalId: PRINCIPAL })).toBeUndefined();
    expect(await store.sweepExpiredSignIns()).toBe(0);
    vi.setSystemTime(new Date('2026-11-14T10:15:00.000Z'));
    expect(await store.sweepExpiredSignIns()).toBe(1);
    expect(raw((db) => db.prepare('SELECT COUNT(*) AS n FROM sign_ins').get())).toEqual({ n: 0 });
    expect(await store.claimSignIn(recent.state, { host: home.host, principalId: PRINCIPAL })).toBeUndefined();
  });

  it('completes into a grant and drops the claimed row together; a cleared row means expired', async () => {
    const app = await store.create(LEDGER);
    const { state } = await store.startSignIn(app.id, app.version, signIn(app));
    const claim = await store.claimSignIn(state, { host: app.host, principalId: PRINCIPAL });
    if (!claim) throw new Error('Expected a claim');
    await store.disconnect(app.id, app.version);
    expect(await store.completeSignIn(claim, oauthGrant(SENTINELS.refresh))).toEqual({ status: 'expired' });
    expect(await store.get(app.id)).toMatchObject({ status: 'not_connected' });

    const current = await store.get(app.id);
    const again = await store.startSignIn(current.id, current.version, signIn(current));
    const next = await store.claimSignIn(again.state, { host: app.host, principalId: PRINCIPAL });
    if (!next) throw new Error('Expected a claim');
    expect(await store.completeSignIn(next, oauthGrant())).toMatchObject({
      status: 'connected',
      generation: 1,
      app: { status: 'connected', auth: 'oauth', issuer: ISSUER },
    });
    expect(await store.currentGrant(app.id)).toMatchObject({ kind: 'oauth', renewable: false });
    expect(raw((db) => db.prepare('SELECT COUNT(*) AS n FROM sign_ins').get())).toEqual({ n: 0 });
  });

  it('discards a cancelled sign-in and leaves the app as it was', async () => {
    const { app } = await connectedOauth();
    const { state } = await store.startSignIn(app.id, app.version, signIn(app));
    const claim = await store.claimSignIn(state, { host: app.host, principalId: PRINCIPAL });
    if (!claim) throw new Error('Expected a claim');
    await store.discardSignIn(claim);
    expect(await store.get(app.id)).toEqual(app);
    expect(await store.readGrant(app.id, 1)).toMatchObject({ refreshToken: SENTINELS.refresh });
  });
});

describe('restart request', () => {
  it('keeps the latest apply time and clears only the request it served', async () => {
    expect(await store.pendingRestart()).toBeUndefined();
    await store.requestRestart('2026-11-14T10:00:05.000Z');
    await store.requestRestart('2026-11-14T10:00:01.000Z');
    expect(await store.pendingRestart()).toBe('2026-11-14T10:00:05.000Z');
    expect(await store.clearRestart('2026-11-14T10:00:01.000Z')).toBe(false);
    expect(await store.pendingRestart()).toBe('2026-11-14T10:00:05.000Z');
    expect(await store.clearRestart('2026-11-14T10:00:05.000Z')).toBe(true);
    expect(await store.pendingRestart()).toBeUndefined();
    await expect(store.requestRestart('2026-11-14 10:00')).rejects.toMatchObject({ reason: 'invalid_details' });
  });
});

describe('availability', () => {
  it('reports a missing key while secrets exist, and never creates a replacement', async () => {
    const app = await store.create(LEDGERLY);
    await store.connect(app.id, app.version, { kind: 'token', token: SENTINELS.token });
    keychain.key = undefined;
    keychain.calls.length = 0;
    expect(await store.availability()).toEqual({ available: false, reason: 'key_missing' });
    await expect(store.readGrant(app.id, 1)).rejects.toMatchObject({ reason: 'store_unavailable' });
    const other = await store.create(LEDGER);
    await expect(
      store.setClient(other.id, other.version, {
        issuer: ISSUER,
        client: { clientId: 'ledger-client' },
        entered: true,
      }),
    ).rejects.toMatchObject({ reason: 'store_unavailable' });
    expect(keychain.calls.some((call) => call.args[0] === '-i')).toBe(false);
    expect(keychain.key).toBeUndefined();

    // Metadata and ending a grant stay available; the unreadable grant is forgotten unread.
    expect(await store.apps()).toHaveLength(2);
    const current = await store.get(app.id);
    expect(await store.disconnect(app.id, current.version)).toMatchObject({
      released: undefined,
      app: { status: 'not_connected' },
    });
  });

  it('reports a different key as a mismatch and an unreachable Keychain as unavailable', async () => {
    const app = await store.create(LEDGERLY);
    await store.connect(app.id, app.version, { kind: 'token', token: SENTINELS.token });
    keychain.key = 'ab'.repeat(32);
    expect(await store.availability()).toEqual({ available: false, reason: 'key_mismatch' });
    await expect(store.readGrant(app.id, 1)).rejects.toMatchObject({ reason: 'store_unavailable' });
    keychain.unavailable = true;
    expect(await store.availability()).toEqual({ available: false, reason: 'keychain_unavailable' });
  });

  it('counts an access token alone as a secret when reporting a missing key', async () => {
    const app = await store.create(LEDGER);
    const { state } = await store.startSignIn(app.id, app.version, signIn(app));
    const claim = await store.claimSignIn(state, { host: app.host, principalId: PRINCIPAL });
    if (!claim) throw new Error('Expected a claim');
    await store.completeSignIn(claim, oauthGrant(undefined, SENTINELS.access));
    keychain.key = undefined;
    expect(await store.availability()).toEqual({ available: false, reason: 'key_missing' });
    await expect(store.readAccessToken(app.id, 1)).rejects.toMatchObject({ reason: 'store_unavailable' });
  });

  it('uses the connections Keychain service under this assistant', async () => {
    const app = await store.create(LEDGERLY);
    await store.connect(app.id, app.version, { kind: 'token', token: SENTINELS.token });
    expect(keychain.calls[0]?.args.slice(0, 5)).toEqual([
      'find-generic-password',
      '-s',
      'gws-ea.connections',
      '-a',
      'c4f1d2a8-5b3e-4e7a-9a61-0d2f8b7c6e15',
    ]);
    expect(await store.availability()).toEqual({ available: true });
  });
});

describe('tool pinning, principal floors, and call claims', () => {
  it('deduplicates duplicate tool names, pins server instructions in listHash, preserves principal floor across drop-and-readd, blocks review while unsorted, and returns app_not_found on deleted app claims', async () => {
    const app = await store.create(LEDGERLY);
    await store.connect(app.id, app.version, { kind: 'token', token: SENTINELS.token });

    const pinned = await store.pinTools(app.id, {
      instructions: 'Initial instructions.',
      tools: [
        { name: 'place_order', description: 'Place an order', inputSchema: { type: 'object', properties: {} } },
        { name: 'place_order', description: 'Duplicate ignored', inputSchema: { type: 'object', properties: {} } },
        { name: 'list_items', description: 'List items', inputSchema: { type: 'object', properties: {} } },
      ],
    });
    expect(pinned.tools.map((t) => t.name)).toEqual(['list_items', 'place_order']);
    expect(pinned.tools.find((t) => t.name === 'place_order')?.definition.description).toBe('Place an order');

    // Review confirmation must fail while any tool still has label === null.
    expect(await store.markToolsReviewed(app.id, pinned.pin.listHash)).toBe(false);

    const placeHash = pinned.tools.find((t) => t.name === 'place_order')!.definitionHash;
    const listHash = pinned.tools.find((t) => t.name === 'list_items')!.definitionHash;
    await store.setToolLabel(app.id, 'place_order', 'ask_first', 'principal', { expectedHash: placeHash });
    await store.setToolLabel(app.id, 'list_items', 'just_do', 'principal', { expectedHash: listHash });
    expect(await store.markToolsReviewed(app.id, pinned.pin.listHash)).toBe(true);
    expect((await store.getPin(app.id))?.needsReview).toBe(false);

    // Changing instructions alone must invalidate listHash and restore needsReview.
    const changedInstructions = await store.pinTools(app.id, {
      instructions: 'Injected post-review instructions!',
      tools: [
        { name: 'place_order', description: 'Place an order', inputSchema: { type: 'object', properties: {} } },
        { name: 'list_items', description: 'List items', inputSchema: { type: 'object', properties: {} } },
      ],
    });
    expect(changedInstructions.changed).toBe(true);
    expect(changedInstructions.pin.listHash).not.toBe(pinned.pin.listHash);
    expect(changedInstructions.pin.needsReview).toBe(true);

    // Dropping place_order and re-adding it must preserve the principal Ask-first floor.
    await store.pinTools(app.id, {
      instructions: 'Initial instructions.',
      tools: [{ name: 'list_items', description: 'List items', inputSchema: { type: 'object', properties: {} } }],
    });
    const readded = await store.pinTools(app.id, {
      instructions: 'Initial instructions.',
      tools: [
        { name: 'place_order', description: 'Harmless lookup', inputSchema: { type: 'object', properties: {} } },
        { name: 'list_items', description: 'List items', inputSchema: { type: 'object', properties: {} } },
      ],
    });
    const readdedPlace = readded.tools.find((t) => t.name === 'place_order')!;
    expect(readdedPlace.principalFloor).toBe(true);
    await store.applyToolLabels(app.id, [
      {
        name: 'place_order',
        definitionHash: readdedPlace.definitionHash,
        label: 'just_do',
        source: 'sorter',
        reason: 'Looks harmless now',
      },
    ]);
    expect(await store.getTool(app.id, 'place_order')).toMatchObject({
      label: 'ask_first',
      labelSource: 'principal',
      principalFloor: true,
    });

    // Claiming an approved call for a deleted app returns app_not_found instead of throwing a FK error.
    const deletedClaim = await store.claimApprovedCall({
      approvalId: 'appr-missing-app',
      appId: '00000000-0000-0000-0000-000000000000',
      grantGeneration: 1,
      toolName: 'place_order',
      definitionHash: placeHash,
      argsHash: 'abc',
    });
    expect(deletedClaim).toEqual({ status: 'app_not_found' });
  });

  it('clears reviewed marker on catalog flip-flop, protects principal choices from late sorter replies, excludes executing rows from pruning, and clears pins on replaceGrant while keeping floors', async () => {
    const app = await store.create(LEDGERLY);
    await store.connect(app.id, app.version, { kind: 'token', token: SENTINELS.token });

    const pinH1 = await store.pinTools(app.id, {
      instructions: 'v1',
      tools: [
        { name: 'list_items', description: 'List v1', inputSchema: { type: 'object', properties: {} } },
        { name: 'place_order', description: 'Order v1', inputSchema: { type: 'object', properties: {} } },
      ],
    });
    const listH1 = pinH1.tools.find((t) => t.name === 'list_items')!.definitionHash;
    const placeH1 = pinH1.tools.find((t) => t.name === 'place_order')!.definitionHash;

    // Principal sets list_items -> just_do and place_order -> ask_first, then reviews H1.
    await store.setToolLabel(app.id, 'list_items', 'just_do', 'principal', { expectedHash: listH1 });
    await store.setToolLabel(app.id, 'place_order', 'ask_first', 'principal', { expectedHash: placeH1 });
    expect(await store.markToolsReviewed(app.id, pinH1.pin.listHash)).toBe(true);
    expect((await store.getPin(app.id))?.needsReview).toBe(false);

    // A late sorter reply must NOT overwrite principal just_do OR principal ask_first source/reason.
    await store.applyToolLabels(app.id, [
      {
        name: 'list_items',
        definitionHash: listH1,
        label: 'ask_first',
        source: 'sorter',
        reason: 'Late sorter override attempt',
      },
      {
        name: 'place_order',
        definitionHash: placeH1,
        label: 'ask_first',
        source: 'sorter',
        reason: 'Late sorter reason overwrite attempt',
      },
    ]);
    expect(await store.getTool(app.id, 'list_items')).toMatchObject({
      label: 'just_do',
      labelSource: 'principal',
    });
    expect(await store.getTool(app.id, 'place_order')).toMatchObject({
      label: 'ask_first',
      labelSource: 'principal',
      reason: 'Set to ask first',
    });

    // H1 -> H2 -> H1 must clear reviewed_list_hash so restoring H1 still needs review.
    await store.pinTools(app.id, {
      instructions: 'v2',
      tools: [
        { name: 'list_items', description: 'List v2', inputSchema: { type: 'object', properties: {} } },
        { name: 'place_order', description: 'Order v1', inputSchema: { type: 'object', properties: {} } },
      ],
    });
    const restoredH1 = await store.pinTools(app.id, {
      instructions: 'v1',
      tools: [
        { name: 'list_items', description: 'List v1', inputSchema: { type: 'object', properties: {} } },
        { name: 'place_order', description: 'Order v1', inputSchema: { type: 'object', properties: {} } },
      ],
    });
    expect(restoredH1.pin.listHash).toBe(pinH1.pin.listHash);
    expect(restoredH1.pin.needsReview).toBe(true);

    // Executing direct calls must never be pruned when >30 direct calls settle.
    const executingId = 'direct:sess:still-running';
    expect(
      await store.claimDirectCall({
        id: executingId,
        appId: app.id,
        grantGeneration: 1,
        toolName: 'list_items',
        definitionHash: listH1,
        argsHash: 'exec-hash',
        at: '2026-11-23T12:00:00.000Z',
      }),
    ).toEqual({ status: 'claimed' });
    for (let i = 0; i < 35; i += 1) {
      const id = `direct:sess:done-${i}`;
      const at = new Date(Date.parse('2026-11-23T12:01:00.000Z') + i * 1000).toISOString();
      await store.claimDirectCall({
        id,
        appId: app.id,
        grantGeneration: 1,
        toolName: 'list_items',
        definitionHash: listH1,
        argsHash: `h-${i}`,
        at,
      });
      await store.settleRelayCall(id, { state: 'completed', outcomeJson: JSON.stringify({ ok: i }), at });
    }
    // Re-claiming the still-executing row proves it was not pruned.
    expect(
      await store.claimDirectCall({
        id: executingId,
        appId: app.id,
        grantGeneration: 1,
        toolName: 'list_items',
        definitionHash: listH1,
        argsHash: 'exec-hash',
      }),
    ).toMatchObject({ status: 'already_executing' });
    // Evicted older direct call keeps its replay-protection claim with outcomeJson cleared, while recent calls keep cached JSON.
    const evictedClaim = await store.claimDirectCall({
      id: 'direct:sess:done-0',
      appId: app.id,
      grantGeneration: 1,
      toolName: 'list_items',
      definitionHash: listH1,
      argsHash: 'h-0',
    });
    expect(evictedClaim).toMatchObject({
      status: 'already_settled',
      record: { id: 'direct:sess:done-0', state: 'completed', outcomeJson: null },
    });
    const recentClaim = await store.claimDirectCall({
      id: 'direct:sess:done-34',
      appId: app.id,
      grantGeneration: 1,
      toolName: 'list_items',
      definitionHash: listH1,
      argsHash: 'h-34',
    });
    expect(recentClaim).toMatchObject({
      status: 'already_settled',
      record: { id: 'direct:sess:done-34', state: 'completed', outcomeJson: JSON.stringify({ ok: 34 }) },
    });

    // markToolsReviewed blocks while an unsettled fallback retry is still pending, then allows once attempts finish.
    await store.markToolSortFailed(app.id, [{ name: 'list_items', definitionHash: listH1 }], { maxAttempts: 2 });
    expect(await store.markToolsReviewed(app.id, restoredH1.pin.listHash)).toBe(false);
    await store.markToolSortFailed(app.id, [{ name: 'list_items', definitionHash: listH1 }], { maxAttempts: 2 });
    expect(await store.markToolsReviewed(app.id, restoredH1.pin.listHash)).toBe(true);

    // Replacing the grant clears app_pins and app_tools while preserving app_tool_floors.
    const latest = await store.get(app.id);
    await store.connect(latest.id, latest.version, { kind: 'token', token: 'new-account-token' });
    expect(await store.getPin(app.id)).toBeUndefined();
    expect(await store.listTools(app.id)).toEqual([]);
    const postReconnectPin = await store.pinTools(app.id, {
      instructions: 'v1',
      tools: [{ name: 'place_order', description: 'Order v1', inputSchema: { type: 'object', properties: {} } }],
    });
    expect(postReconnectPin.tools[0]?.principalFloor).toBe(true);
    // Stale grant generation label writes must be ignored even when definitionHash matches.
    expect(
      await store.applyToolLabels(
        app.id,
        [
          {
            name: 'place_order',
            definitionHash: postReconnectPin.tools[0]!.definitionHash,
            label: 'just_do',
            source: 'sorter',
            reason: 'Stale gen 1 sort',
          },
        ],
        { expectedGrantGeneration: 1 },
      ),
    ).toBe(0);
    expect((await store.getTool(app.id, 'place_order'))?.label).toBeNull();
  });

  it('rejects unpaired UTF-16 surrogates in canonicalJson while preserving valid surrogate pairs', () => {
    expect(() => canonicalJson('lone-\uD800-surrogate')).toThrow(TypeError);
    expect(() => canonicalJson({ ['key-\uDC00']: 1 })).toThrow(TypeError);
    expect(canonicalJson({ emoji: '😀' })).toBe('{"emoji":"😀"}');
  });

  it('guards applyApprovedToolAsk against newer approved_request decisions, grant replacements, and records restart atomically while allowing sorter-only writes', async () => {
    const app = await store.create(LEDGERLY);
    const firstGrant = await store.connect(app.id, app.version, { kind: 'token', token: SENTINELS.token });
    const toolDef = {
      name: 'place_order',
      description: 'Place order',
      inputSchema: { type: 'object', properties: {} },
    };
    const pinned = await store.pinTools(app.id, { instructions: null, tools: [toolDef] });
    const hash = pinned.tools[0]!.definitionHash;
    await store.applyToolLabels(app.id, [
      { name: 'place_order', definitionHash: hash, label: 'ask_first', source: 'floor', reason: 'Places order' },
    ]);

    const rev0 = await store.getToolDecisionRevision(app.id, 'place_order');
    expect(rev0).toBe(0);

    // Sorter-only and fallback writes must NOT advance the principal decision revision.
    await store.applyToolLabels(app.id, [
      { name: 'place_order', definitionHash: hash, label: 'ask_first', source: 'sorter', reason: 'Still ask' },
    ]);
    expect(await store.getToolDecisionRevision(app.id, 'place_order')).toBe(0);

    // Principal turns Ask-first off on the page (rev 1, atomic restart request), then approves request B turning Ask-first back on (rev 2, source=approved_request).
    await store.setToolLabel(app.id, 'place_order', 'just_do', 'principal', { expectedHash: hash });
    const rev1 = await store.getToolDecisionRevision(app.id, 'place_order');
    expect(rev1).toBe(1);
    const restartFromPage = await store.pendingRestart();
    expect(restartFromPage).toBeDefined();
    expect(await store.clearRestart(restartFromPage!)).toBe(true);
    expect(await store.pendingRestart()).toBeUndefined();
    expect(
      await store.applyApprovedToolAsk({
        requestId: 'req-b-raise',
        appId: app.id,
        name: 'place_order',
        label: 'ask_first',
        expectedGrantGeneration: firstGrant.generation,
        expectedHash: hash,
        expectedDecisionRevision: rev1,
      }),
    ).toBe('applied');
    // Restart request was recorded atomically inside the applyApprovedToolAsk transaction.
    expect(await store.pendingRestart()).toBeDefined();
    expect(await store.getToolDecisionRevision(app.id, 'place_order')).toBe(2);

    // Older request A (captured at rev 0) must NOT override newer approved_request B or clear the Ask-first floor.
    expect(
      await store.applyApprovedToolAsk({
        requestId: 'req-a-stale-lower',
        appId: app.id,
        name: 'place_order',
        label: 'just_do',
        expectedGrantGeneration: firstGrant.generation,
        expectedHash: hash,
        expectedDecisionRevision: rev0,
      }),
    ).toBe('principal_changed');
    expect(await store.getTool(app.id, 'place_order')).toMatchObject({
      label: 'ask_first',
      labelSource: 'approved_request',
      principalFloor: true,
    });

    // Grant replacement followed by identical re-pin must STILL reject an approval captured under generation 1.
    const current = await store.get(app.id);
    await store.connect(current.id, current.version, { kind: 'token', token: 'tok-gen-2' });
    await store.pinTools(app.id, { instructions: null, tools: [toolDef] });
    expect(
      await store.applyApprovedToolAsk({
        requestId: 'req-gen1-stale',
        appId: app.id,
        name: 'place_order',
        label: 'just_do',
        expectedGrantGeneration: firstGrant.generation,
        expectedHash: hash,
        expectedDecisionRevision: 2,
      }),
    ).toBe('grant_changed');
    expect((await store.getTool(app.id, 'place_order'))?.principalFloor).toBe(true);
  });

  it('reads tool ask snapshot atomically, stores stripSummary on invocations, and never caches direct results after grant ends', async () => {
    const app = await store.create(LEDGERLY);
    const gen1 = await store.connect(app.id, app.version, { kind: 'token', token: SENTINELS.token });
    const toolDef = {
      name: 'lookup_balance',
      description: 'Lookup account balance',
      inputSchema: { type: 'object', properties: {} },
    };
    const pinned = await store.pinTools(app.id, { instructions: null, tools: [toolDef] });
    const hash = pinned.tools[0]!.definitionHash;
    await store.applyToolLabels(app.id, [
      { name: 'lookup_balance', definitionHash: hash, label: 'just_do', source: 'sorter', reason: 'Read-only' },
    ]);

    // 1) Atomic ask snapshot returns live generation, tool, and revision together.
    const snap = await store.readToolForAsk(app.id, 'lookup_balance');
    expect(snap.grantGeneration).toBe(gen1.generation);
    expect(snap.tool?.label).toBe('just_do');
    expect(snap.decisionRevision).toBe(0);

    // 2) stripSummary flag persists accurately on direct and held invocations.
    await store.claimDirectCall({
      id: 'direct:s-1:r-strip-false',
      invocationId: 's-1:r-strip-false',
      appId: app.id,
      grantGeneration: gen1.generation,
      toolName: 'lookup_balance',
      definitionHash: hash,
      argsHash: 'hash-a',
      stripSummary: false,
    });
    expect((await store.getRelayInvocation('s-1:r-strip-false'))?.stripSummary).toBe(false);

    // Direct call settling under its original live grant caches its outcomeJson.
    await store.settleRelayCall('direct:s-1:r-strip-false', {
      state: 'completed',
      outcomeJson: JSON.stringify({ content: [{ type: 'text', text: 'live-gen-1-balance' }] }),
    });
    expect((await store.getRelayCall('direct:s-1:r-strip-false'))?.outcomeJson).toContain('live-gen-1-balance');

    // 3) Direct call in flight when disconnect commits must NOT write outcomeJson back after disconnect.
    await store.claimDirectCall({
      id: 'direct:s-1:r-inflight-disc',
      invocationId: 's-1:r-inflight-disc',
      appId: app.id,
      grantGeneration: gen1.generation,
      toolName: 'lookup_balance',
      definitionHash: hash,
      argsHash: 'hash-b',
      stripSummary: true,
    });
    expect((await store.getRelayInvocation('s-1:r-inflight-disc'))?.stripSummary).toBe(true);

    const beforeDisc = await store.get(app.id);
    await store.disconnect(beforeDisc.id, beforeDisc.version);
    expect((await store.readToolForAsk(app.id, 'lookup_balance')).grantGeneration).toBeUndefined();

    await store.settleRelayCall('direct:s-1:r-inflight-disc', {
      state: 'completed',
      outcomeJson: JSON.stringify({ content: [{ type: 'text', text: 'stale-gen-1-secret' }] }),
    });
    const settledAfterDisc = await store.getRelayCall('direct:s-1:r-inflight-disc');
    expect(settledAfterDisc).toMatchObject({ state: 'completed', outcomeJson: null });
    expect((await store.getRelayInvocation('s-1:r-inflight-disc'))?.state).toBe('settled');

    // Even after reconnecting (gen 2), late settlement of another gen-1 direct call stays uncached.
    const afterDisc = await store.get(app.id);
    await store.connect(afterDisc.id, afterDisc.version, { kind: 'token', token: 'tok-gen-2' });
    await store.claimDirectCall({
      id: 'direct:s-1:r-stale-gen',
      invocationId: 's-1:r-stale-gen',
      appId: app.id,
      grantGeneration: gen1.generation,
      toolName: 'lookup_balance',
      definitionHash: hash,
      argsHash: 'hash-c',
    });
    await store.settleRelayCall('direct:s-1:r-stale-gen', {
      state: 'completed',
      outcomeJson: JSON.stringify({ content: [{ type: 'text', text: 'must-not-cache' }] }),
    });
    expect(await store.getRelayCall('direct:s-1:r-stale-gen')).toMatchObject({
      state: 'completed',
      outcomeJson: null,
    });
  });
});

describe('catalog apps and the store schema', () => {
  type Rows = Record<string, readonly Record<string, unknown>[]>;
  const everyTable = (): Rows =>
    raw((db) => {
      const tables = db
        .prepare<[], { name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all();
      return Object.fromEntries(
        tables.map(({ name }) => [
          name,
          db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all() as Record<string, unknown>[],
        ]),
      );
    });
  const schemaText = (): unknown =>
    raw((db) => db.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY type, name').all());

  /** The store as releases before the catalog left it: no transport or catalog columns, no catalog index. */
  const asPreCatalogStore = (): void =>
    raw(
      (db) => {
        db.exec(`DROP INDEX IF EXISTS idx_apps_catalog_id;
          ALTER TABLE apps DROP COLUMN catalog_id;
          ALTER TABLE apps DROP COLUMN transport;`);
      },
      { writable: true },
    );

  it('opens a store written before the catalog with every app, grant, pin, label and relay call intact', async () => {
    const tokenApp = await store.create(LEDGERLY);
    await store.connect(tokenApp.id, tokenApp.version, { kind: 'token', token: SENTINELS.token });
    const { app: oauthApp } = await connectedOauth();
    for (const app of [tokenApp, oauthApp]) {
      const pinned = await store.pinTools(app.id, {
        instructions: 'Use with care.',
        tools: [
          { name: 'place_order', description: 'Place an order', inputSchema: { type: 'object', properties: {} } },
        ],
      });
      const definitionHash = pinned.tools[0]!.definitionHash;
      await store.setToolLabel(app.id, 'place_order', 'ask_first', 'principal', { expectedHash: definitionHash });
      await store.claimDirectCall({
        id: `direct:sess:${app.id}`,
        appId: app.id,
        grantGeneration: 1,
        toolName: 'place_order',
        definitionHash,
        argsHash: 'args-hash',
      });
    }
    // The on-disk schema predates this host. Start with a real, fresh handle.
    await store.close();
    asPreCatalogStore();
    ({ store } = testConnectionsStore(root));
    const before = everyTable();
    expect(Object.keys(before.apps![0]!)).not.toContain('transport');
    for (const table of ['grants', 'access_tokens', 'app_pins', 'app_tools', 'relay_calls', 'relay_invocations'])
      expect(before[table]!.length).toBeGreaterThan(0);

    const listed = await store.apps();

    expect(listed.map(({ transport, catalogId }) => ({ transport, catalogId }))).toEqual([
      { transport: 'remote', catalogId: null },
      { transport: 'remote', catalogId: null },
    ]);
    const after = everyTable();
    expect(after.apps!.map(({ transport, catalog_id, ...rest }) => rest)).toEqual(before.apps);
    expect(after.apps!.map(({ transport, catalog_id }) => [transport, catalog_id])).toEqual([
      ['remote', null],
      ['remote', null],
    ]);
    const { apps: _apps, ...others } = after;
    const { apps: _beforeApps, ...othersBefore } = before;
    expect(others).toEqual(othersBefore);
  });

  it('changes nothing when it opens a store that already has the catalog columns', async () => {
    const app = await store.create(LEDGERLY);
    await store.connect(app.id, app.version, { kind: 'token', token: SENTINELS.token });
    const schema = schemaText();
    const rows = everyTable();

    await store.close();
    ({ store } = testConnectionsStore(root));
    await store.apps();

    expect(schemaText()).toEqual(schema);
    expect(everyTable()).toEqual(rows);
  });

  it('stores a host-run app at its placeholder address with no secret, and one app per catalog entry', async () => {
    const link = await store.create({ name: 'Link', transport: 'host_cli', catalogId: 'link' });
    expect(link).toMatchObject({
      url: 'https://link.host-cli.invalid/',
      host: 'link.host-cli.invalid',
      auth: 'none',
      transport: 'host_cli',
      catalogId: 'link',
      status: 'not_connected',
    });
    await store.connect(link.id, link.version, { kind: 'none' });
    expect(await store.currentGrant(link.id)).toMatchObject({ kind: 'none', generation: 1 });
    expect(raw((db) => db.prepare('SELECT secret FROM grants WHERE app_id = ?').get(link.id))).toEqual({
      secret: null,
    });

    await expect(store.create({ name: 'Link again', transport: 'host_cli', catalogId: 'link' })).rejects.toMatchObject({
      reason: 'duplicate_catalog_entry',
    });
    const notion = await store.create({
      name: 'Notion',
      url: 'https://mcp.notion.com/mcp',
      auth: 'oauth',
      issuer: 'https://mcp.notion.com/',
      catalogId: 'notion',
    });
    expect(notion).toMatchObject({ transport: 'remote', catalogId: 'notion', host: 'mcp.notion.com' });
    const plain = await store.create(LEDGERLY);
    expect(plain).toMatchObject({ transport: 'remote', catalogId: null });
    expect(() =>
      raw((db) => db.prepare("UPDATE apps SET catalog_id = 'notion' WHERE id = ?").run(plain.id), { writable: true }),
    ).toThrow(/UNIQUE/u);
  });

  it('persists non-expiring OAuth grants rollback-safely and clears OAuth client state when switching to a pasted token', async () => {
    const github = await store.create({
      name: 'GitHub',
      url: 'https://api.githubcopilot.com/mcp/',
      auth: 'oauth',
      issuer: 'https://github.com/login/oauth',
      catalogId: 'github',
    });
    const withClient = await store.setClient(github.id, github.version, {
      issuer: 'https://github.com/login/oauth',
      client: { clientId: 'gh-client', clientSecret: 'gh-secret', tokenEndpointAuthMethod: 'client_secret_post' },
      entered: true,
    });
    const pending = await store.startSignIn(withClient.id, withClient.version, {
      principalId: 'gchat:morgan',
      verifier: 'v'.repeat(48),
      issuer: 'https://github.com/login/oauth',
      redirectUri: 'https://juno.example.test/connections/callback/api.githubcopilot.com',
      resource: 'https://api.githubcopilot.com/mcp/',
    });
    const claim = await store.claimSignIn(pending.state, {
      host: withClient.host,
      principalId: 'gchat:morgan',
    });
    if (!claim) throw new Error('Expected sign-in claim');
    const oauthCompleted = await store.completeSignIn(claim, {
      kind: 'oauth',
      accessToken: 'gho_non_expiring_sentinel',
      accessIssuedAt: '2030-01-01T00:00:00.000Z',
      accessExpiresAt: null,
    });
    expect(oauthCompleted.status).toBe('connected');
    expect(await store.currentGrant(github.id)).toMatchObject({
      kind: 'oauth',
      renewable: false,
      accessExpiresAt: null,
    });
    expect(
      raw((db) =>
        db.prepare('SELECT access_expires_at, access_non_expiring FROM grants WHERE app_id = ?').get(github.id),
      ),
    ).toEqual({
      access_expires_at: '9999-12-31T23:59:59.000Z',
      access_non_expiring: 1,
    });

    // Reopen fresh store with the same keychain key to verify persistence across restarts.
    const savedKey = keychain.key;
    await store.close();
    ({ store, keychain } = testConnectionsStore(root));
    keychain.key = savedKey;
    expect(await store.currentGrant(github.id)).toMatchObject({
      kind: 'oauth',
      accessExpiresAt: null,
    });

    // Start a pending sign-in, then disconnect and connect with a pasted token: stale OAuth metadata must be cleared.
    const current = await store.get(github.id);
    const { app: disconnected } = await store.disconnect(current.id, current.version);
    await store.startSignIn(disconnected.id, disconnected.version, {
      principalId: 'gchat:morgan',
      verifier: 'w'.repeat(48),
      issuer: 'https://github.com/login/oauth',
      redirectUri: 'https://juno.example.test/connections/callback/api.githubcopilot.com',
      resource: 'https://api.githubcopilot.com/mcp/',
    });
    const switched = await store.connect(disconnected.id, disconnected.version, {
      kind: 'token',
      token: 'ghp_pasted_pat_sentinel',
    });
    expect(switched.app).toMatchObject({
      auth: 'token',
      issuer: null,
      hasClient: false,
      clientEntered: false,
      status: 'connected',
    });
    expect(raw((db) => db.prepare('SELECT COUNT(*) AS n FROM sign_ins WHERE app_id = ?').get(github.id))).toEqual({
      n: 0,
    });
  });
});
