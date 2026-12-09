import fs from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { WEB_PUBLIC_PATHS, writeWebOperatorConfig } from '../../gws-ea/web-cloudflare.js';
import { defineGuardedAction, DENY } from '../../guard/index.js';
import type { WebMount } from './mounts.js';
import { WebRuntime } from './runtime.js';
import type { WebPolicyFile } from './policy.js';
vi.mock('../../log.js', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../gws-ea-profile/db.js', () => ({
  listPrincipalAddresses: async () => [{ email: 'principal@example.com', added_at: '2026-11-01T00:00:00.000Z' }],
}));

const mounts: readonly WebMount[] = [
  {
    name: 'artifacts',
    audience: 'artifact-readers',
    path: '/artifacts',
    methods: ['GET', 'HEAD'],
    handler: () => (_request, response) => response.end('artifact'),
    admissionEmails: async () => readers,
    authoredContent: () => false,
  },
  {
    name: 'logins',
    audience: 'principal',
    path: '/logins',
    methods: ['GET', 'HEAD', 'POST'],
    title: 'Logins',
    linkGuard: defineGuardedAction({ action: 'test.web-runtime-logins-link', decide: () => DENY('test') }),
    handler: () => (_request, response) => response.end('logins'),
  },
];

let root: string;
let config: WebPolicyFile;
let runtime: WebRuntime;
let blocker: Server | undefined;
let unavailable: boolean;
let admitted: readonly string[] = [];
let checkedPublicPaths: readonly string[] | undefined;
let readers: readonly string[];
let documentPath: boolean;
let verifications: number;
const emails = ['juno@example.com', 'principal@example.com'];
beforeEach(async () => {
  root = fs.mkdtempSync(path.join(fs.realpathSync(tmpdir()), 'web-runtime-'));
  const port = createServer();
  await new Promise<void>((resolve) => port.listen(0, '127.0.0.1', resolve));
  const address = port.address();
  if (!address || typeof address === 'string') throw new Error('No fixture port');
  await new Promise<void>((resolve) => port.close(() => resolve()));
  config = {
    schemaVersion: 1,
    enabled: true,
    hostname: 'aya.example.com',
    listenPort: address.port,
    accessIssuer: 'https://team.cloudflareaccess.com',
    accessAud: 'aud',
    cloudflare: {
      accountId: 'account',
      applicationId: 'app',
      operatorConfigFile: path.join(root, 'web', 'config.json'),
    },
  };
  fs.mkdirSync(path.dirname(config.cloudflare.operatorConfigFile), { recursive: true, mode: 0o700 });
  await writeWebOperatorConfig(config.cloudflare.operatorConfigFile, {
    schemaVersion: 1,
    accountId: 'account',
    zoneId: 'zone',
    zoneApex: 'example.com',
    teamName: 'team',
    credentialFile: path.join(root, 'web', 'management-token'),
    cloudflaredPath: '/usr/local/bin/cloudflared',
    dns: {},
    tunnelId: 'tunnel',
    pin: { id: 'pin', owned: true },
    assistants: {
      '00000000-0000-4000-8000-000000000001': {
        claim: { hostname: config.hostname, listen_port: config.listenPort },
        enabled: true,
        publicationReady: true,
        applicationId: 'app',
        policyId: 'policy',
        aud: 'aud',
      },
    },
  });
  fs.writeFileSync(path.join(root, 'policy.json'), JSON.stringify(config), { mode: 0o600 });
  vi.stubEnv('GWS_EA_WEB_POLICY_FILE', path.join(root, 'policy.json'));
  unavailable = false;
  admitted = [];
  readers = ['juno@example.com'];
  documentPath = false;
  verifications = 0;
  runtime = new WebRuntime(() => mounts, {
    reconcileAccess: async (options) => {
      verifications++;
      if (unavailable) throw new Error('Admission unavailable');
      admitted = typeof options.emails === 'function' ? await options.emails() : options.emails;
      checkedPublicPaths = options.publicPaths;
      return { verified: true, emails: admitted, changed: false, clientDocumentPath: documentPath };
    },
  });
});
it('serves registered mounts through the same ready origin and closes publication readiness on stop', async () => {
  expect(await runtime.publicationReady(config)).toBe(false);
  await runtime.reconcile();
  expect(await runtime.publicationReady(config)).toBe(true);
  async function request(route: string, method = 'GET'): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const req = httpRequest(
        { hostname: '127.0.0.1', port: config.listenPort, path: route, method, headers: { host: config.hostname } },
        (res) => {
          let body = '';
          res.on('data', (chunk: Buffer) => {
            body += chunk.toString();
          });
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
        },
      );
      req.on('error', reject);
      req.end();
    });
  }
  expect(await request('/artifacts/id')).toEqual({ status: 200, body: 'artifact' });
  expect(await request('/artifacts/id', 'POST')).toEqual({ status: 405, body: '' });
  // Without a verified principal assertion the principal gate answers before the page handler.
  expect(await request('/logins', 'POST')).toEqual({ status: 404, body: '' });
  expect(admitted).toEqual(emails);
  await runtime.stop();
  expect(await runtime.publicationReady(config)).toBe(false);
});
it('verifies Access against the public paths its policy records, again whenever they change', async () => {
  await runtime.reconcile();
  expect(checkedPublicPaths).toEqual([]);
  const recorded = { ...config, publicPaths: ['/artifacts/public/*', '/oauth-client/*'] };
  fs.writeFileSync(path.join(root, 'policy.json'), JSON.stringify(recorded));
  await runtime.reconcile();
  expect(checkedPublicPaths).toEqual(['/artifacts/public/*', '/oauth-client/*']);
  expect(await runtime.publicationReady(recorded)).toBe(true);
});
afterEach(async () => {
  vi.useRealTimers();
  await runtime?.stop();
  await new Promise<void>((resolve) => (blocker ? blocker.close(() => resolve()) : resolve()));
  blocker = undefined;
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});
it('keeps a port conflict local and becomes ready after the port is released without rewriting enabled policy', async () => {
  blocker = createServer();
  await new Promise<void>((resolve) => blocker!.listen(config.listenPort, '127.0.0.1', resolve));
  await expect(runtime.reconcile()).resolves.toBeUndefined();
  expect(await runtime.health()).toMatchObject({
    enabled: true,
    availability: 'unavailable',
    listener: { state: 'stopped' },
  });
  await new Promise<void>((resolve) => blocker!.close(() => resolve()));
  blocker = undefined;
  await runtime.reconcile();
  expect(await runtime.health()).toMatchObject({
    availability: 'available',
    listener: { state: 'listening', port: config.listenPort },
  });
  expect(JSON.parse(fs.readFileSync(path.join(root, 'policy.json'), 'utf8'))).toEqual(config);
});
it('closes a listening origin on invalid policy or failed admission, without throwing from startup', async () => {
  await runtime.reconcile();
  expect(await runtime.publicationReady(config)).toBe(true);
  fs.writeFileSync(path.join(root, 'policy.json'), '{');
  await runtime.reconcile();
  expect(await runtime.health()).toMatchObject({
    availability: 'unavailable',
    reason: 'invalid-web-policy',
    listener: { state: 'stopped' },
  });
  fs.writeFileSync(path.join(root, 'policy.json'), JSON.stringify(config));
  unavailable = true;
  const controller = new AbortController();
  expect(() => runtime.start(controller.signal)).not.toThrow();
  await runtime.reconcile();
  expect(await runtime.health()).toMatchObject({
    enabled: true,
    availability: 'unavailable',
    reason: 'web-origin-unavailable',
  });
  expect(await runtime.publicationReady(config)).toBe(false);
  controller.abort();
});
it('reports client documents unserved while the policy records no public paths, even once Access lets them through', async () => {
  documentPath = true;
  await runtime.reconcile();
  expect(await runtime.health()).toMatchObject({ availability: 'available' });
  expect(runtime.clientDocumentsServed()).toBe(false);
});
it('reports client documents served only while a ready origin verified them under a policy recording their path', async () => {
  // The host first verifies the artifact-only Access app under a policy that records no public paths.
  await runtime.reconcile();
  expect(runtime.clientDocumentsServed()).toBe(false);
  // Provisioning converges the app and then records the paths; the digest change alone triggers verification.
  documentPath = true;
  const before = verifications;
  fs.writeFileSync(path.join(root, 'policy.json'), JSON.stringify({ ...config, publicPaths: [...WEB_PUBLIC_PATHS] }));
  await runtime.reconcile();
  expect(verifications).toBe(before + 1);
  expect(admitted).toEqual(emails);
  expect(runtime.clientDocumentsServed()).toBe(true);
  // A failed admission closes the listener.
  readers = ['remy@example.com'];
  unavailable = true;
  await runtime.reconcile();
  expect(await runtime.health()).toMatchObject({ availability: 'unavailable', listener: { state: 'stopped' } });
  expect(runtime.clientDocumentsServed()).toBe(false);
  // Recovery once the retry window has passed.
  unavailable = false;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + 16_000);
  await runtime.reconcile();
  expect(await runtime.health()).toMatchObject({ availability: 'available' });
  expect(runtime.clientDocumentsServed()).toBe(true);
  await runtime.stop();
  expect(runtime.clientDocumentsServed()).toBe(false);
});

it('closes active WebSockets and aborts in-flight async upgrades promptly on stop and policy change', async () => {
  let pendingEnteredResolve: (() => void) | undefined;
  let pendingRelease: (() => void) | undefined;
  const pendingEntered = new Promise<void>((resolve) => {
    pendingEnteredResolve = resolve;
  });
  const pendingGate = new Promise<void>((resolve) => {
    pendingRelease = resolve;
  });
  let upgradeHandles = 0;
  let closeCalls = 0;
  const openServers = new Set<WebSocketServer>();
  const browserMount: WebMount = {
    name: 'browser',
    audience: 'principal',
    path: '/browser',
    methods: ['GET', 'HEAD', 'POST'],
    title: 'Browser',
    summary: async () => ({ line: 'ready' }),
    linkGuard: defineGuardedAction({ action: 'test.web-runtime-browser-link', decide: () => DENY('test') }),
    handler: () => (_request, response) => response.end('browser'),
    upgrade: () => {
      const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 8192 });
      openServers.add(wss);
      return {
        handle: (request, socket, head) => {
          upgradeHandles++;
          wss.handleUpgrade(request, socket, head, (ws) => {
            ws.send('connected');
          });
        },
        close: async () => {
          closeCalls++;
          for (const client of wss.clients) {
            client.close(1001, 'shutdown');
            client.terminate();
          }
          await new Promise<void>((resolve) => wss.close(() => resolve()));
          openServers.delete(wss);
        },
      };
    },
  };
  const wsRuntime = new WebRuntime(() => [...mounts, browserMount], {
    reconcileAccess: async (options) => {
      const emailsList = typeof options.emails === 'function' ? await options.emails() : options.emails;
      return { verified: true, emails: emailsList, changed: false, clientDocumentPath: false };
    },
    identityDetails: () => async (request) => {
      const token = request.headers['cf-access-jwt-assertion'];
      if (token === 'hold') {
        pendingEnteredResolve?.();
        await pendingGate;
        return { email: 'principal@example.com', expiresAtMs: Date.now() + 60_000 };
      }
      return token === 'principal' ? { email: 'principal@example.com', expiresAtMs: Date.now() + 60_000 } : undefined;
    },
  });
  try {
    await wsRuntime.reconcile();
    const connectWs = (token: string): WebSocket =>
      new WebSocket(`ws://127.0.0.1:${config.listenPort}/browser/test/ws`, {
        headers: {
          host: config.hostname,
          origin: `https://${config.hostname}`,
          'sec-fetch-site': 'same-origin',
          'sec-fetch-mode': 'websocket',
          'cf-access-jwt-assertion': token,
        },
      });
    const active = connectWs('principal');
    await new Promise<void>((resolve, reject) => {
      active.once('message', (data) => {
        if (String(data) === 'connected') resolve();
      });
      active.once('error', reject);
    });
    expect(upgradeHandles).toBe(1);

    // Start a second upgrade that stalls inside async identity verification.
    const inFlight = connectWs('hold');
    const inFlightClosed = new Promise<void>((resolve) => {
      inFlight.once('error', () => resolve());
      inFlight.once('close', () => resolve());
    });
    await pendingEntered;

    // Policy disable triggers closeListener(): must not hang on active WS or in-flight upgrade.
    fs.writeFileSync(path.join(root, 'policy.json'), JSON.stringify({ ...config, enabled: false }));
    await Promise.race([
      wsRuntime.reconcile(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('closeListener hung on policy disable')), 2000),
      ),
    ]);
    await inFlightClosed;
    pendingRelease?.();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(closeCalls).toBe(1);
    expect(upgradeHandles).toBe(1);

    // Re-enable and verify stop() also tears down active WS cleanly without hanging.
    fs.writeFileSync(path.join(root, 'policy.json'), JSON.stringify(config));
    await wsRuntime.reconcile();
    const active2 = connectWs('principal');
    await new Promise<void>((resolve, reject) => {
      active2.once('message', (data) => {
        if (String(data) === 'connected') resolve();
      });
      active2.once('error', reject);
    });
    expect(upgradeHandles).toBe(2);
    await Promise.race([
      wsRuntime.stop(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('stop hung on active WS')), 2000)),
    ]);
    expect(closeCalls).toBe(2);
    expect(openServers.size).toBe(0);
  } finally {
    pendingRelease?.();
    await wsRuntime.stop();
  }
});
