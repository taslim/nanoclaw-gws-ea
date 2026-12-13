import fs from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type RequestListener,
  type Server,
} from 'node:http';
import { connect as netConnect, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { DENY, defineGuardedAction } from '../../guard/index.js';
import { createWebIdentity, createWebIdentityDetails } from './access.js';
import type { ArtifactReadersMount, PrincipalPageMount, PublicMount, WebMount } from './mounts.js';
import type { WebPolicyFile } from './policy.js';
import {
  createWebHandler,
  createWebUpgradeHandler,
  principalGate,
  principalUpgradeGate,
  type WebRoute,
  type WebUpgradeRoute,
} from './server.js';

vi.mock('../../log.js', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../gws-ea-profile/db.js', () => ({
  listPrincipalAddresses: async () => [{ email: 'morgan@example.com', added_at: '2026-11-01T00:00:00.000Z' }],
}));

const HOST = 'aya.example.com';
const SANDBOX = "default-src 'none'; frame-ancestors 'self'; sandbox allow-scripts";
const linkGuard = defineGuardedAction({ action: 'test.web-server-link', decide: () => DENY('test') });
let root: string;
let server: Server | undefined;
let verified: string[];

beforeEach(() => {
  root = fs.mkdtempSync(path.join(fs.realpathSync(tmpdir()), 'web-server-'));
  const config: WebPolicyFile = {
    schemaVersion: 1,
    enabled: true,
    hostname: HOST,
    listenPort: 8443,
    accessIssuer: 'https://team.cloudflareaccess.com',
    accessAud: 'aud',
    cloudflare: { accountId: 'account', applicationId: 'app', operatorConfigFile: path.join(root, 'config.json') },
  };
  fs.writeFileSync(path.join(root, 'policy.json'), JSON.stringify(config), { mode: 0o600 });
  vi.stubEnv('GWS_EA_WEB_POLICY_FILE', path.join(root, 'policy.json'));
  verified = [];
});
afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

function mount(
  overrides: Partial<PrincipalPageMount | ArtifactReadersMount> &
    Pick<PrincipalPageMount | ArtifactReadersMount, 'name' | 'audience' | 'path'>,
): WebMount {
  const handler = (): RequestListener => () => undefined;
  return overrides.audience === 'principal'
    ? {
        methods: ['GET', 'HEAD', 'POST'],
        title: 'Page',
        linkGuard,
        handler,
        ...overrides,
        audience: 'principal',
      }
    : {
        methods: ['GET', 'HEAD'],
        handler,
        admissionEmails: async () => [],
        authoredContent: (pathname: string) => pathname.endsWith('/frame'),
        ...overrides,
        audience: 'artifact-readers',
      };
}

async function fixture(
  artifact: RequestListener = (_request, response) => response.end('artifact'),
  principalPage: RequestListener = (_request, response) => response.end('logins'),
) {
  const artifacts = vi.fn<RequestListener>(artifact);
  const logins = vi.fn<RequestListener>(principalPage);
  const home = vi.fn<RequestListener>((_request, response) => response.end('home'));
  const connections = vi.fn<RequestListener>((_request, response) => response.end('connections'));
  const documents = vi.fn<RequestListener>((_request, response) => response.end('document'));
  const clientDocuments: PublicMount = {
    name: 'client-documents',
    audience: 'public',
    path: '/oauth-client',
    methods: ['GET', 'HEAD'],
    handler: () => documents,
  };
  const routes: WebRoute[] = [
    { mount: mount({ name: 'artifacts', audience: 'artifact-readers', path: '/artifacts' }), listener: artifacts },
    { mount: mount({ name: 'logins', audience: 'principal', path: '/logins' }), listener: logins },
    { mount: mount({ name: 'connections', audience: 'principal', path: '/connections' }), listener: connections },
    { mount: mount({ name: 'home', audience: 'principal', path: '/' }), listener: home },
    { mount: clientDocuments, listener: documents },
  ];
  const policy = JSON.parse(fs.readFileSync(path.join(root, 'policy.json'), 'utf8')) as WebPolicyFile;
  const identity = createWebIdentity(policy, async (token) => {
    if (token) verified.push(token);
    if (token === 'broken') throw new Error('Access keys unreachable');
    return token === 'principal' ? 'morgan@example.com' : token === 'reader' ? 'juno@example.com' : undefined;
  });
  const gate = vi.fn(principalGate(identity));
  server = createServer(createWebHandler(HOST, routes, gate));
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No fixture port');
  const request = (
    route: string,
    options: { method?: string; host?: string; as?: string } = {},
  ): Promise<{ status: number; headers: IncomingHttpHeaders; body: string } | { reset: true }> =>
    new Promise((resolve, reject) => {
      const req = httpRequest(
        {
          hostname: '127.0.0.1',
          port: address.port,
          method: options.method ?? 'GET',
          path: route,
          headers: { host: options.host ?? HOST, ...(options.as ? { 'cf-access-jwt-assertion': options.as } : {}) },
        },
        (res) => {
          let body = '';
          res.on('data', (chunk: Buffer) => {
            body += chunk.toString();
          });
          res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
          res.on('error', (error: NodeJS.ErrnoException) =>
            error.code === 'ECONNRESET' ? resolve({ reset: true }) : reject(error),
          );
        },
      );
      req.on('error', (error: NodeJS.ErrnoException) =>
        error.code === 'ECONNRESET' ? resolve({ reset: true }) : reject(error),
      );
      req.end();
    });
  const status = async (...args: Parameters<typeof request>): Promise<number | 'reset'> => {
    const response = await request(...args);
    return 'reset' in response ? 'reset' : response.status;
  };
  return { artifacts, logins, home, connections, documents, gate, request, status };
}

it('admits only the verified principal to a principal mount; an invited reader gets not-found unseen', async () => {
  const { logins, home, request, status } = await fixture();
  for (const as of ['reader', 'unverifiable', undefined]) {
    expect(await status('/logins', { as }), as).toBe(404);
    expect(await status('/logins/add', { method: 'POST', as }), as).toBe(404);
    expect(await status('/', { as }), as).toBe(404);
  }
  expect(logins).not.toHaveBeenCalled();
  expect(home).not.toHaveBeenCalled();
  expect(await request('/logins', { as: 'principal' })).toMatchObject({ status: 200, body: 'logins' });
  expect(await request('/logins/add', { method: 'POST', as: 'principal' })).toMatchObject({ body: 'logins' });
  expect(await request('/', { as: 'principal' })).toMatchObject({ status: 200, body: 'home' });
  expect(logins).toHaveBeenCalledTimes(2);
});

it('answers not-found without reaching the page when the identity check itself fails', async () => {
  const { logins, home, status } = await fixture();
  expect(await status('/logins', { as: 'broken' })).toBe(404);
  expect(await status('/', { as: 'broken' })).toBe(404);
  expect(verified).toEqual(['broken', 'broken']);
  expect(logins).not.toHaveBeenCalled();
  expect(home).not.toHaveBeenCalled();
});

it('ends the request when a verified principal page throws, resetting it once headers went out', async () => {
  const cases: readonly [RequestListener, number | 'reset'][] = [
    [
      () => {
        throw new Error('page failed before answering');
      },
      404,
    ],
    [
      (_request, response) => {
        response.writeHead(200, { 'content-type': 'text/plain' });
        response.write('partial');
        throw new Error('page failed mid-answer');
      },
      'reset',
    ],
  ];
  for (const [page, expected] of cases) {
    const { logins, status } = await fixture(undefined, page);
    expect(await status('/logins', { as: 'principal' }), page.toString()).toBe(expected);
    expect(logins).toHaveBeenCalledTimes(1);
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  }
});

it('refuses encoded slashes and dot segments before any handler or identity check', async () => {
  const { artifacts, logins, home, status } = await fixture();
  for (const route of [
    '/logins/%2e%2e/x',
    '/logins/%2E%2E/x',
    '/logins%2Fx',
    '/logins%2fx',
    '/artifacts/../logins',
    '/artifacts/./id',
    '/artifacts/%2e/id',
    '/artifacts%5c..%5clogins',
    '/artifacts\\..\\logins',
    '/artifacts//id',
    '/logins/',
  ])
    expect(await status(route, { as: 'principal' }), route).toBe(404);
  expect(artifacts).not.toHaveBeenCalled();
  expect(logins).not.toHaveBeenCalled();
  expect(home).not.toHaveBeenCalled();
  expect(verified).toEqual([]);
});

it('answers unregistered paths with closed not-found headers and disallowed methods with 405', async () => {
  const { artifacts, logins, request, status } = await fixture();
  for (const route of [
    '/artifact',
    '/artifactsx',
    '/other',
    '/%61rtifacts/id',
    '//artifacts/id',
    '/loginsx',
    '/%6cogins',
  ]) {
    const response = await request(route, { as: 'principal' });
    if ('reset' in response) throw new Error(`${route} was reset`);
    expect(response.status, route).toBe(404);
    expect(response.body).toBe('');
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['content-security-policy']).toBe("default-src 'none'; frame-ancestors 'none'");
  }
  for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS'])
    expect(await status('/artifacts/id', { method })).toBe(405);
  for (const method of ['PUT', 'DELETE']) {
    expect(await status('/logins', { method, as: 'principal' })).toBe(405);
    expect(await status('/logins', { method, as: 'reader' })).toBe(404);
  }
  expect(artifacts).not.toHaveBeenCalled();
  expect(logins).not.toHaveBeenCalled();
  expect(await request('/artifacts/id')).toMatchObject({ status: 200, body: 'artifact' });
  expect(await request('/artifacts/id', { method: 'HEAD' })).toMatchObject({ status: 200, body: '' });
});

it('refuses a wrong Host header before any mount or identity check runs', async () => {
  const { artifacts, logins, status } = await fixture();
  for (const host of ['juno.example.com', `${HOST}:443`, `${HOST}.`, 'AYA.example.com']) {
    expect(await status('/artifacts/id', { host })).toBe(404);
    expect(await status('/logins', { host, as: 'principal' })).toBe(404);
  }
  expect(artifacts).not.toHaveBeenCalled();
  expect(logins).not.toHaveBeenCalled();
  expect(verified).toEqual([]);
});

it('drops an authored-content response of any status unless every policy it sends has an opaque-origin sandbox', async () => {
  const cases: readonly [string, RequestListener, number | 'reset'][] = [
    [
      '/artifacts/id/frame',
      (_request, response) => response.writeHead(200, { 'content-security-policy': SANDBOX }).end('x'),
      200,
    ],
    ['/artifacts/id/frame', (_request, response) => response.writeHead(200).end('x'), 'reset'],
    [
      '/artifacts/id/frame',
      (_request, response) =>
        response.writeHead(200, { 'content-security-policy': `${SANDBOX} allow-same-origin` }).end('x'),
      'reset',
    ],
    [
      '/artifacts/id/frame',
      (_request, response) => {
        response.setHeader('content-security-policy', "default-src 'none'");
        response.end('x');
      },
      'reset',
    ],
    [
      '/artifacts/id/frame',
      (_request, response) => {
        response.setHeader('content-security-policy', SANDBOX);
        response.end('x');
      },
      200,
    ],
    [
      '/artifacts/id/frame',
      (_request, response) => {
        response.setHeader('content-security-policy', SANDBOX);
        response.writeHead(200, { 'content-security-policy': "default-src 'self' 'unsafe-inline'" }).end('x');
      },
      'reset',
    ],
    [
      '/artifacts/id/frame',
      (_request, response) =>
        response
          .writeHead(200, { 'content-security-policy': "default-src 'none'; sandbox\u00a0allow-scripts" })
          .end('x'),
      'reset',
    ],
    [
      '/artifacts/id/frame',
      (_request, response) =>
        response.writeHead(200, { 'content-security-policy': `default-src *, ${SANDBOX}` }).end('x'),
      'reset',
    ],
    [
      '/artifacts/id/frame',
      (_request, response) =>
        response
          .writeHead(200, { 'content-security-policy': `sandbox allow-same-origin allow-scripts; ${SANDBOX}` })
          .end('x'),
      'reset',
    ],
    [
      '/artifacts/id/frame',
      (_request, response) => response.writeHead(404, 'Not Found', { 'content-security-policy': SANDBOX }).end(),
      404,
    ],
    [
      '/artifacts/id/frame',
      (_request, response) =>
        response.writeHead(404, { 'content-type': 'text/html' }).end('<script>parent.postMessage(1, "*")</script>'),
      'reset',
    ],
    ['/artifacts/id/frame', (_request, response) => response.writeHead(503).end(), 'reset'],
    [
      '/artifacts/id',
      (_request, response) => response.writeHead(200, { 'content-security-policy': "default-src 'none'" }).end('shell'),
      200,
    ],
  ];
  for (const [route, listener, expected] of cases) {
    const { status } = await fixture(listener);
    expect(await status(route), `${route} ${listener.toString()}`).toBe(expected);
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  }
});

it('serves a public mount to anyone without consulting the principal gate', async () => {
  const { documents, gate, request } = await fixture();
  const id = '33333333-3333-4333-8333-333333333333';
  expect(await request(`/oauth-client/${id}`)).toMatchObject({ status: 200, body: 'document' });
  expect(await request(`/oauth-client/${id}`, { method: 'HEAD' })).toMatchObject({ status: 200, body: '' });
  expect(documents).toHaveBeenCalledTimes(2);
  expect(gate).not.toHaveBeenCalled();
  expect(verified).toEqual([]);
});

it('keeps every principal route closed to an unidentified caller beside a public mount', async () => {
  const { logins, home, connections, documents, status } = await fixture();
  for (const route of [
    '/connections',
    '/logins',
    '/',
    '/connections/app/33333333-3333-4333-8333-333333333333/connect',
    '/oauth-client/../connections',
    '/oauth-client%2f..%2fconnections',
    '/oauth-client/x/../../logins',
    '//oauth-client/x',
  ])
    expect(await status(route), route).toBe(404);
  expect(connections).not.toHaveBeenCalled();
  expect(logins).not.toHaveBeenCalled();
  expect(home).not.toHaveBeenCalled();
  expect(documents).not.toHaveBeenCalled();
});

it('refuses a public mount on a wrong Host header or a method it does not serve', async () => {
  const { documents, gate, status } = await fixture();
  for (const host of ['juno.example.com', `${HOST}:443`, `${HOST}.`])
    expect(await status('/oauth-client/x', { host }), host).toBe(404);
  for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS'])
    expect(await status('/oauth-client/x', { method }), method).toBe(405);
  expect(documents).not.toHaveBeenCalled();
  expect(gate).not.toHaveBeenCalled();
});

async function upgradeFixture(
  options: {
    ready?: () => boolean;
    onVerify?: (token: string | undefined) => Promise<{ email: string; expiresAtMs: number } | undefined>;
  } = {},
) {
  const policy = JSON.parse(fs.readFileSync(path.join(root, 'policy.json'), 'utf8')) as WebPolicyFile;
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 8192 });
  const receivedIdentities: Array<{ email: string; expiresAtMs: number }> = [];
  const handle = vi.fn((request, socket, head, verifiedIdentity) => {
    receivedIdentities.push(verifiedIdentity);
    wss.handleUpgrade(request, socket, head, (ws) => {
      ws.on('message', (data) => ws.send(`echo:${String(data)}`));
    });
  });
  const browserMount: PrincipalPageMount = {
    name: 'browser',
    audience: 'principal',
    path: '/browser',
    methods: ['GET', 'HEAD', 'POST'],
    title: 'Browser',
    summary: async () => ({ line: 'ready' }),
    linkGuard,
    handler: () => (_request, response) => response.end('browser'),
    upgrade: () => ({
      handle,
      close: async () => {
        for (const client of wss.clients) client.terminate();
        await new Promise<void>((resolve) => wss.close(() => resolve()));
      },
    }),
  };
  const inFlightSockets = new Set<Duplex>();
  const identityDetails = createWebIdentityDetails(
    policy,
    options.onVerify ??
      (async (token) => {
        if (token) verified.push(token);
        return token === 'principal'
          ? { email: 'morgan@example.com', expiresAtMs: Date.now() + 60_000 }
          : token === 'reader'
            ? { email: 'juno@example.com', expiresAtMs: Date.now() + 60_000 }
            : undefined;
      }),
  );
  const gate = vi.fn(principalUpgradeGate(identityDetails));
  const routes: WebUpgradeRoute[] = [{ mount: browserMount, upgrade: browserMount.upgrade!(policy) }];
  const upgradeHandler = createWebUpgradeHandler({
    hostname: HOST,
    routes,
    principal: gate,
    isReady: options.ready ?? (() => true),
    inFlightSockets,
  });
  server = createServer((_request, response) => response.writeHead(404).end());
  server.on('upgrade', (request, socket, head) => upgradeHandler(request, socket, head));
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No fixture port');
  const closeWss = async (): Promise<void> => {
    for (const client of wss.clients) client.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  };
  return { port: address.port, handle, gate, receivedIdentities, inFlightSockets, closeWss };
}

function rawUpgradeRequest(
  port: number,
  requestPath: string,
  headers: Readonly<Record<string, string | undefined>>,
  method = 'GET',
): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = netConnect({ host: '127.0.0.1', port });
    let data = '';
    socket.on('connect', () => {
      const lines = [`${method} ${requestPath} HTTP/1.1`];
      for (const [name, value] of Object.entries(headers)) {
        if (value !== undefined) lines.push(`${name}: ${value}`);
      }
      socket.write(`${lines.join('\r\n')}\r\n\r\n`);
    });
    socket.on('data', (chunk: Buffer) => {
      data += chunk.toString('utf8');
    });
    socket.on('close', () => resolve(data));
    socket.on('error', (error: NodeJS.ErrnoException) => (error.code === 'ECONNRESET' ? resolve(data) : reject(error)));
  });
}

it('upgrades authenticated principal WebSocket requests with valid Host, Origin, and Fetch Metadata', async () => {
  const { port, handle, receivedIdentities, closeWss } = await upgradeFixture();
  try {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/browser/abc/ws`, {
      headers: {
        host: HOST,
        origin: `https://${HOST}`,
        'sec-fetch-site': 'same-origin',
        'sec-fetch-mode': 'websocket',
        'cf-access-jwt-assertion': 'principal',
      },
    });
    const echoed = await new Promise<string>((resolve, reject) => {
      ws.on('open', () => ws.send('hello'));
      ws.on('message', (data) => resolve(String(data)));
      ws.on('error', reject);
    });
    expect(echoed).toBe('echo:hello');
    expect(handle).toHaveBeenCalledTimes(1);
    expect(receivedIdentities).toHaveLength(1);
    expect(receivedIdentities[0]?.email).toBe('morgan@example.com');
    ws.close();
    await new Promise<void>((resolve) => ws.once('close', () => resolve()));
  } finally {
    await closeWss();
  }
});

it('refuses CSWSH, missing/opaque Origin, bad Host, traversal, and cross-site Fetch Metadata with raw 404 before auth', async () => {
  const { port, handle, gate, closeWss } = await upgradeFixture();
  const baseHeaders = {
    Host: HOST,
    Upgrade: 'websocket',
    Connection: 'Upgrade',
    'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
    'Sec-WebSocket-Version': '13',
    Origin: `https://${HOST}`,
    'Sec-Fetch-Site': 'same-origin',
    'Sec-Fetch-Mode': 'websocket',
    'cf-access-jwt-assertion': 'principal',
  };
  try {
    const badCases: Array<{
      label: string;
      path?: string;
      method?: string;
      headers: Record<string, string | undefined>;
    }> = [
      { label: 'opaque null origin', headers: { ...baseHeaders, Origin: 'null' } },
      { label: 'missing origin', headers: { ...baseHeaders, Origin: undefined } },
      { label: 'cross-site origin', headers: { ...baseHeaders, Origin: 'https://evil.example' } },
      { label: 'http origin', headers: { ...baseHeaders, Origin: `http://${HOST}` } },
      { label: 'wrong host', headers: { ...baseHeaders, Host: 'other.example.com' } },
      { label: 'encoded slash traversal', path: '/browser%2f..%2flogins/ws', headers: baseHeaders },
      { label: 'dot segment traversal', path: '/browser/../logins/ws', headers: baseHeaders },
      { label: 'unregistered mount', path: '/logins/ws', headers: baseHeaders },
      { label: 'cross-site sec-fetch-site', headers: { ...baseHeaders, 'Sec-Fetch-Site': 'cross-site' } },
      { label: 'wrong sec-fetch-mode', headers: { ...baseHeaders, 'Sec-Fetch-Mode': 'navigate' } },
      { label: 'non-GET method', method: 'POST', headers: baseHeaders },
    ];
    for (const testCase of badCases) {
      const response = await rawUpgradeRequest(
        port,
        testCase.path ?? '/browser/abc/ws',
        testCase.headers,
        testCase.method,
      );
      expect(response, testCase.label).toContain('HTTP/1.1 404 Not Found\r\n');
      expect(response, testCase.label).toContain('Cache-Control: no-store\r\n');
    }
    expect(gate).not.toHaveBeenCalled();
    expect(handle).not.toHaveBeenCalled();
    expect(verified).toEqual([]);
  } finally {
    await closeWss();
  }
});

it('rejects non-principal JWT or unready server on WebSocket upgrade with raw 404', async () => {
  let ready = true;
  const { port, handle, closeWss } = await upgradeFixture({ ready: () => ready });
  const baseHeaders = {
    Host: HOST,
    Upgrade: 'websocket',
    Connection: 'Upgrade',
    'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
    'Sec-WebSocket-Version': '13',
    Origin: `https://${HOST}`,
    'Sec-Fetch-Site': 'same-origin',
    'Sec-Fetch-Mode': 'websocket',
  };
  try {
    for (const token of ['reader', 'invalid', undefined]) {
      const response = await rawUpgradeRequest(port, '/browser/abc/ws', {
        ...baseHeaders,
        'cf-access-jwt-assertion': token,
      });
      expect(response, String(token)).toContain('HTTP/1.1 404 Not Found\r\n');
    }
    ready = false;
    const unreadyResponse = await rawUpgradeRequest(port, '/browser/abc/ws', {
      ...baseHeaders,
      'cf-access-jwt-assertion': 'principal',
    });
    expect(unreadyResponse).toContain('HTTP/1.1 404 Not Found\r\n');
    expect(handle).not.toHaveBeenCalled();
  } finally {
    await closeWss();
  }
});

it('handles TCP reset mid-async principal verification without crashing or calling mount upgrade handler', async () => {
  let enteredResolve: (() => void) | undefined;
  const entered = new Promise<void>((resolve) => {
    enteredResolve = resolve;
  });
  let releaseVerify: (() => void) | undefined;
  const verifyGate = new Promise<void>((resolve) => {
    releaseVerify = resolve;
  });
  const { port, handle, inFlightSockets, closeWss } = await upgradeFixture({
    onVerify: async () => {
      enteredResolve?.();
      await verifyGate;
      return { email: 'morgan@example.com', expiresAtMs: Date.now() + 60_000 };
    },
  });
  try {
    const client: Socket = netConnect({ host: '127.0.0.1', port });
    await new Promise<void>((resolve) => client.once('connect', resolve));
    client.write(
      [
        'GET /browser/abc/ws HTTP/1.1',
        `Host: ${HOST}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version: 13',
        `Origin: https://${HOST}`,
        'Sec-Fetch-Site: same-origin',
        'Sec-Fetch-Mode: websocket',
        'cf-access-jwt-assertion: principal',
        '',
        '',
      ].join('\r\n'),
    );
    await entered;
    expect(inFlightSockets.size).toBe(1);
    client.resetAndDestroy();
    await new Promise((resolve) => setTimeout(resolve, 30));
    releaseVerify?.();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(handle).not.toHaveBeenCalled();
    expect(inFlightSockets.size).toBe(0);
  } finally {
    releaseVerify?.();
    await closeWss();
  }
});

it('enforces opaque-origin sandbox CSP on principal mounts declaring authoredContent', async () => {
  const routes: WebRoute[] = [
    {
      mount: mount({
        name: 'browser',
        audience: 'principal',
        path: '/browser',
        authoredContent: (pathname) => pathname.endsWith('/preview'),
      }),
      listener: (request, response) => {
        if (request.url === '/browser/e1/receipts/r1/preview') {
          response.writeHead(200, {
            'content-type': 'text/html; charset=utf-8',
            'content-security-policy':
              "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'self'",
          });
          response.end('<p>ok</p>');
          return;
        }
        if (request.url === '/browser/e1/receipts/bad/preview') {
          response.writeHead(200, {
            'content-type': 'text/html; charset=utf-8',
            'content-security-policy': "default-src 'none'",
          });
          response.end('<p>unsandboxed</p>');
          return;
        }
        response.writeHead(200, { 'content-type': 'text/plain' });
        response.end('page');
      },
    },
  ];
  const policy = JSON.parse(fs.readFileSync(path.join(root, 'policy.json'), 'utf8')) as WebPolicyFile;
  const identity = createWebIdentity(policy, async (token) =>
    token === 'principal' ? 'morgan@example.com' : undefined,
  );
  server = createServer(createWebHandler(HOST, routes, principalGate(identity)));
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };

  const call = (routePath: string): Promise<{ status: number; body: string } | { reset: true }> =>
    new Promise((resolve, reject) => {
      const req = httpRequest(
        {
          hostname: '127.0.0.1',
          port: address.port,
          path: routePath,
          headers: { host: HOST, 'cf-access-jwt-assertion': 'principal' },
        },
        (res) => {
          let body = '';
          res.on('data', (chunk: Buffer) => {
            body += chunk.toString();
          });
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
          res.on('error', (error: NodeJS.ErrnoException) =>
            error.code === 'ECONNRESET' ? resolve({ reset: true }) : reject(error),
          );
        },
      );
      req.on('error', (error: NodeJS.ErrnoException) =>
        error.code === 'ECONNRESET' ? resolve({ reset: true }) : reject(error),
      );
      req.end();
    });

  expect(await call('/browser/e1')).toEqual({ status: 200, body: 'page' });
  expect(await call('/browser/e1/receipts/r1/preview')).toEqual({ status: 200, body: '<p>ok</p>' });
  expect(await call('/browser/e1/receipts/bad/preview')).toEqual({ reset: true });
});
