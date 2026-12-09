/**
 * Native Chrome end-to-end takeover verification.
 * Exercises owned background Chrome + BrowserQueue + TakeoverSessionManager + WebRuntime HTTP/WS
 * across challenge stop recording, request_takeover, queue locking, 4009 device switch, cross-origin
 * OOPIF drag + POST verification, Hand back, 120s tab grace across container stop / releaseUnusedPages(),
 * post-handback stale_ref + fresh observe, cancel_job, web_unavailable fallback, and assistant-origin isolation.
 */
import fs from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import http, { request as httpRequest } from 'node:http';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';

const { dataRoot } = await vi.hoisted(async () => {
  const { realpathSync } = await import('node:fs');
  const { tmpdir: osTmpdir } = await import('node:os');
  const { join } = await import('node:path');
  return { dataRoot: join(realpathSync(osTmpdir()), `gws-ea-takeover-e2e-${process.pid}`) };
});

let containerRunning = true;

vi.mock('../../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../config.js')>()),
  DATA_DIR: dataRoot,
  GROUPS_DIR: `${dataRoot}/groups`,
}));
vi.mock('../../container-runner.js', () => ({
  getContainerStartedAtMs: vi.fn(() => Date.now()),
  isContainerRunning: vi.fn(() => containerRunning),
  killContainer: vi.fn(),
  registerSessionAdmissionPolicy: vi.fn(),
  setAutoGroupImageRefresh: vi.fn(),
  wakeContainer: vi.fn(async () => true),
}));
vi.mock('../../request-wake.js', () => ({ requestWake: vi.fn(async () => true) }));

import type { ResponseFrame } from '../../cli/frame.js';
import {
  closeDb,
  createAgentGroup,
  createMessagingGroup,
  createMessagingGroupAgent,
  getDb,
  initTestDb,
  runMigrations,
} from '../../db/index.js';
import { setDeliveryAdapter } from '../../delivery.js';
import { writeWebOperatorConfig } from '../../gws-ea/web-cloudflare.js';
import { resolveSession, resolveSystemSession, withExistingMailboxSession } from '../../session-manager.js';
import type { Session } from '../../types.js';
import { bindVerifiedPrincipalUser, reconcileGwsEaProfile } from '../gws-ea-profile/db.js';
import { upsertUser } from '../permissions/db/users.js';
import { upsertUserDm } from '../permissions/db/user-dms.js';
import { useFakeGateway } from '../gws-ea-sealed-gateway/testing/fake-gateway.js';
import '../gws-ea-profile/index.js';
import { webMounts } from '../gws-ea-web/mounts.js';
import { WEB_POLICY_FILE_ENV, type WebPolicyFile } from '../gws-ea-web/policy.js';
import { WebRuntime } from '../gws-ea-web/runtime.js';
import './index.js';
import { cancelBrowserJob, configureBrowserCancellation } from './cancel.js';
import { prepareChromeProfile, spawnChrome } from './chrome.js';
import { connectChrome, type ChromeConnection } from './connection.js';
import { BrowserStore, type BrowserJob } from './db.js';
import { setBrowserAdmissionReady } from './group.js';
import { createBrowserQueue, recoverAndStartBrowserQueue } from './index.js';
import * as loginStoreModule from './login-store.js';
import { blocksManagedLogins } from './management-url-policy.js';
import { browserPaths, writePrivateFile } from './paths.js';
import type { BrowserQueue } from './queue.js';
import { configureTakeoverQueue, configureTakeoverWebHost } from './takeover-approval.js';
import { takeoverSessions } from './takeover-session.js';
import { getChallengeStop } from './takeover-store.js';
import { useAvailableBrowser } from './testing/browser-runtime.js';
import { testLoginStore } from './testing/login-store.js';
import { JobWindows } from './windows.js';

const chromePath = process.env.GWS_EA_BROWSER_TEST_CHROME;
const HOST = 'aya.example.com';
const PRINCIPAL_EMAIL = 'morgan@example.com';
const PRINCIPAL_USER = 'gchat:users/principal-e2e';
const INSTANCE_ID = '8f2a9c1e-5b7d-4e8f-9a0b-1c2d3e4f5a6b';

function challengeHostPage(iframeSrc: string, unlocked: boolean): string {
  if (unlocked) {
    return `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>Tickets ready</title></head>
  <body style="margin:0;padding:24px;font-family:sans-serif;background:#e6f4ea;">
    <h1>Tickets unlocked</h1>
    <p id="checkout-ready">Two orchestra seats reserved for review.</p>
    <button id="continue-btn" type="button">Continue to details</button>
  </body>
</html>`;
  }
  return `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>Verify</title></head>
  <body style="margin:0;padding:24px;font-family:sans-serif;background:#f8f9fa;">
    <h1>Verify you are human</h1>
    <p id="host-status">waiting</p>
    <button id="pre-takeover-btn" type="button">Before check</button>
    <iframe id="challenge-frame" title="hCaptcha security challenge" src="${iframeSrc}" width="420" height="220" style="border:1px solid #ccc;display:block;"></iframe>
    <script>
      window.addEventListener('message', (event) => {
        if (event.data === 'puzzle-solved') {
          document.getElementById('host-status').textContent = 'solved';
          window.location.href = 'http://shop.example/unlocked';
        }
      });
    </script>
  </body>
</html>`;
}

function challengeIframePage(): string {
  return `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>hCaptcha Puzzle</title></head>
  <body style="margin:0;padding:16px;font-family:sans-serif;background:#fff;">
    <div id="track" style="position:relative;width:320px;height:60px;background:#e5e7eb;border-radius:8px;user-select:none;">
      <div id="handle" style="position:absolute;left:10px;top:10px;width:40px;height:40px;background:#2563eb;border-radius:6px;cursor:grab;"></div>
      <div id="target" style="position:absolute;left:250px;top:10px;width:40px;height:40px;border:2px dashed #16a34a;border-radius:6px;"></div>
    </div>
    <form id="verify-form" method="POST" action="http://hcaptcha.com/verify">
      <input type="hidden" name="solved" id="solved-field" value="0">
      <button id="submit-puzzle" type="submit" disabled>Verify</button>
    </form>
    <p id="iframe-status">drag-required</p>
    <script>
      const handle = document.getElementById('handle');
      const track = document.getElementById('track');
      const status = document.getElementById('iframe-status');
      const form = document.getElementById('verify-form');
      const solvedField = document.getElementById('solved-field');
      const submitBtn = document.getElementById('submit-puzzle');
      let dragging = false;
      let startOffset = 0;
      let lastButtons = 0;
      handle.addEventListener('mousedown', (event) => {
        dragging = true;
        lastButtons = event.buttons;
        startOffset = event.clientX - handle.getBoundingClientRect().left;
      });
      window.addEventListener('mousemove', (event) => {
        if (!dragging) return;
        lastButtons = event.buttons;
        if ((event.buttons & 1) === 0) return;
        const rect = track.getBoundingClientRect();
        const left = Math.max(0, Math.min(280, event.clientX - rect.left - startOffset));
        handle.style.left = left + 'px';
      });
      window.addEventListener('mouseup', () => {
        if (!dragging) return;
        dragging = false;
        const left = parseFloat(handle.style.left || '0');
        if (left >= 210 && (lastButtons & 1) === 1) {
          status.textContent = 'drag-complete';
          solvedField.value = '1';
          submitBtn.disabled = false;
          form.submit();
        }
      });
    </script>
  </body>
</html>`;
}

function rawHttpUpgrade(port: number, upgradePath: string, headers: Record<string, string>): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port }, () => {
      const lines = [
        `GET ${upgradePath} HTTP/1.1`,
        ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
        'Connection: Upgrade',
        'Upgrade: websocket',
        'Sec-WebSocket-Version: 13',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        '',
        '',
      ];
      socket.write(lines.join('\r\n'));
    });
    let raw = '';
    socket.on('data', (chunk) => {
      raw += chunk.toString('utf8');
    });
    socket.on('end', () => resolve(raw));
    socket.on('close', () => resolve(raw));
    socket.on('error', reject);
  });
}

function httpPostJson(
  port: number,
  route: string,
  headers: Record<string, string>,
  body: Record<string, unknown> = {},
): Promise<{ readonly status: number; readonly headers: http.IncomingHttpHeaders; readonly body: string }> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        method: 'POST',
        path: route,
        headers: {
          host: HOST,
          origin: `https://${HOST}`,
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(payload)),
          'sec-fetch-site': 'same-origin',
          ...headers,
        },
      },
      (res) => {
        let out = '';
        res.on('data', (chunk: Buffer) => {
          out += chunk.toString('utf8');
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: out }));
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

function openAuthenticatedWs(
  port: number,
  takeoverId: string,
): Promise<{
  readonly ws: WebSocket;
  readonly binaryFrames: Buffer[];
  readonly jsonMessages: Array<Record<string, unknown>>;
  readonly closed: Promise<{ readonly code: number; readonly reason: string }>;
  readonly waitForBinaryCount: (count: number) => Promise<void>;
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/browser/${takeoverId}/ws`, {
      headers: {
        Host: HOST,
        Origin: `https://${HOST}`,
        'Sec-Fetch-Site': 'same-origin',
        'Sec-Fetch-Mode': 'websocket',
        'cf-access-jwt-assertion': PRINCIPAL_EMAIL,
      },
    });
    const binaryFrames: Buffer[] = [];
    const jsonMessages: Array<Record<string, unknown>> = [];
    const waiters: Array<() => void> = [];
    let resolveClosed!: (info: { readonly code: number; readonly reason: string }) => void;
    const closed = new Promise<{ readonly code: number; readonly reason: string }>((res) => {
      resolveClosed = res;
    });
    ws.on('message', (data, isBinary) => {
      const buf = Buffer.isBuffer(data)
        ? data
        : Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.from(data as ArrayBuffer);
      if (isBinary) {
        binaryFrames.push(buf);
        for (const fn of waiters.splice(0)) fn();
      } else {
        jsonMessages.push(JSON.parse(buf.toString('utf8')) as Record<string, unknown>);
      }
    });
    ws.on('close', (code, reason) => resolveClosed({ code, reason: reason.toString('utf8') }));
    ws.once('error', reject);
    ws.once('open', () => {
      ws.off('error', reject);
      ws.on('error', () => undefined);
      resolve({
        ws,
        binaryFrames,
        jsonMessages,
        closed,
        waitForBinaryCount(count: number) {
          if (binaryFrames.length >= count) return Promise.resolve();
          return new Promise((res, rej) => {
            const timer = setTimeout(
              () => rej(new Error(`Timed out waiting for ${count} binary frames; got ${binaryFrames.length}`)),
              10_000,
            );
            const check = () => {
              if (binaryFrames.length >= count) {
                clearTimeout(timer);
                res();
              } else {
                waiters.push(check);
              }
            };
            waiters.push(check);
          });
        },
      });
    });
  });
}

describe.skipIf(!chromePath)(
  'native background Chrome takeover end-to-end (Chrome + Queue + WebRuntime + WS)',
  { timeout: 60_000 },
  () => {
    let chromeRoot: string;
    let proxy: http.Server;
    let connection: ChromeConnection | undefined;
    let windows: JobWindows | undefined;
    let webRuntime: WebRuntime | undefined;
    let webPort: number;
    let webConfig: WebPolicyFile;
    let queue: BrowserQueue | undefined;
    let browserSession: Session;
    let job: BrowserJob;
    let releaseUnusedPages: () => Promise<void>;
    let sentMessages: Array<{ platformId: string; content: string; messageId: string }>;
    let reqSeq = 0;

    async function sendBrowserAction(action: string, payload: Record<string, unknown>): Promise<ResponseFrame> {
      if (!queue) throw new Error('Expected queue');
      const requestId = `e2e-${action}-${++reqSeq}`;
      await queue.accept(action, payload, browserSession, requestId);
      await queue.idle();
      const row = await withExistingMailboxSession(
        browserSession.agent_group_id,
        browserSession.id,
        (mailbox) => mailbox.getInboundMessages([`action-resp-${requestId}`])[0],
      );
      if (!row) throw new Error(`Missing host response for ${requestId}`);
      return (JSON.parse(row.content) as { frame: ResponseFrame }).frame;
    }

    function expectOkData(frame: ResponseFrame): Record<string, unknown> {
      expect(frame.ok).toBe(true);
      if (!frame.ok) throw new Error(frame.error.message);
      return frame.data as Record<string, unknown>;
    }

    beforeAll(async () => {
      if (!chromePath) return;
      chromeRoot = await mkdtemp(path.join(tmpdir(), 'gws-ea-takeover-native-chrome-'));
      const paths = browserPaths(path.join(chromeRoot, 'browser'));
      await prepareChromeProfile(paths);

      proxy = http.createServer((request, response) => {
        const target = request.url ? URL.parse(request.url) : null;
        if (target?.hostname === 'shop.example' && target.pathname === '/challenge') {
          response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          response.end(challengeHostPage('http://hcaptcha.com/widget', false));
          return;
        }
        if (target?.hostname === 'shop.example' && target.pathname === '/unlocked') {
          response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          response.end(challengeHostPage('', true));
          return;
        }
        if (target?.hostname === 'shop.example' && target.pathname === '/scripted-checkout') {
          response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          response.end(`<!doctype html>
<html>
  <head><meta charset="utf-8"><title>Scripted Checkout</title></head>
  <body style="margin:0;padding:24px;font-family:sans-serif;background:#fff;">
    <h1>Checkout step</h1>
    <p id="scripted-status">idle</p>
    <button id="continue-scripted" type="button">Continue</button>
    <script>
      document.getElementById('continue-scripted').addEventListener('click', () => {
        fetch('/api/checkout/submit', { method: 'POST', body: 'step=1' })
          .then((res) => { document.getElementById('scripted-status').textContent = res.ok ? 'order-posted' : 'http-error'; })
          .catch(() => { document.getElementById('scripted-status').textContent = 'refused'; });
      });
    </script>
  </body>
</html>`);
          return;
        }
        if (
          target?.hostname === 'shop.example' &&
          target.pathname === '/api/checkout/submit' &&
          request.method === 'POST'
        ) {
          response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          response.end(JSON.stringify({ ok: true }));
          return;
        }
        if (target?.hostname === 'hcaptcha.com' && target.pathname === '/widget') {
          response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          response.end(challengeIframePage());
          return;
        }
        if (target?.hostname === 'hcaptcha.com' && target.pathname === '/verify' && request.method === 'POST') {
          response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          response.end(`<!doctype html>
<html><body><p id="verified">verified</p><script>window.parent.postMessage('puzzle-solved', '*');</script></body></html>`);
          return;
        }
        response.writeHead(404);
        response.end();
      });
      await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
      const address = proxy.address();
      if (!address || typeof address === 'string') throw new Error('Proxy address unavailable');
      const owned = await spawnChrome({
        chromePath,
        paths,
        proxyUrl: `http://127.0.0.1:${address.port}`,
      });
      connection = await connectChrome(owned, paths);
    }, 45_000);

    afterAll(async () => {
      await connection?.close();
      if (proxy) {
        proxy.closeAllConnections();
        await new Promise<void>((resolve) => proxy.close(() => resolve()));
      }
      if (chromeRoot) await rm(chromeRoot, { recursive: true, force: true });
    });

    beforeEach(async () => {
      if (!connection) return;
      containerRunning = true;
      fs.rmSync(dataRoot, { recursive: true, force: true });
      fs.mkdirSync(path.join(dataRoot, 'browser'), { recursive: true });
      vi.stubEnv('GWS_EA_BROWSER_ROOT', path.join(dataRoot, 'browser'));
      useFakeGateway();
      useAvailableBrowser();
      setBrowserAdmissionReady(true);

      const loginFixture = testLoginStore(path.join(dataRoot, 'login-store'));
      vi.spyOn(loginStoreModule, 'getLoginStore').mockResolvedValue(loginFixture.store);

      const db = await initTestDb();
      await runMigrations(db);
      const now = '2026-12-08T10:00:00.000Z';
      for (const [id, name] of [
        ['main-e2e', 'Main'],
        ['browser-e2e', 'Browser'],
      ]) {
        await createAgentGroup({ id, name, folder: id, agent_provider: null, created_at: now });
      }
      await reconcileGwsEaProfile({
        assistantName: { firstName: 'Juno', lastName: 'Hale' },
        assistantWorkspaceEmail: 'juno@example.test',
        principalName: { firstName: 'Morgan', lastName: 'Ellery' },
        principalTimezone: 'America/Los_Angeles',
        mainAgentGroupId: 'main-e2e',
        principalEmails: [PRINCIPAL_EMAIL],
      });
      await db.run("UPDATE gws_ea_profile SET browser_agent_group_id = 'browser-e2e' WHERE singleton = 1");
      await upsertUser({ id: PRINCIPAL_USER, kind: 'human', display_name: 'Morgan', created_at: now });
      await bindVerifiedPrincipalUser(PRINCIPAL_USER, now);
      await createMessagingGroup({
        id: 'mg-principal-e2e',
        channel_type: 'gchat',
        platform_id: 'spaces/dm-principal',
        instance: 'gchat',
        name: 'Principal DM',
        is_group: 0,
        unknown_sender_policy: 'strict',
        created_at: now,
      });
      await upsertUserDm({
        user_id: PRINCIPAL_USER,
        channel_type: 'gchat',
        messaging_group_id: 'mg-principal-e2e',
        resolved_at: now,
      });
      await db.run(
        `INSERT INTO user_roles (user_id, role, agent_group_id, granted_at) VALUES (?, 'owner', NULL, ?)`,
        PRINCIPAL_USER,
        now,
      );
      await db.run(
        `INSERT INTO agent_group_members (user_id, agent_group_id, added_at) VALUES (?, 'main-e2e', ?)`,
        PRINCIPAL_USER,
        now,
      );
      await createMessagingGroupAgent({
        id: 'mga-principal-e2e',
        messaging_group_id: 'mg-principal-e2e',
        agent_group_id: 'main-e2e',
        session_mode: 'agent-shared',
        engage_mode: 'pattern',
        engage_pattern: '.',
        sender_scope: 'known',
        ignored_message_policy: 'drop',
        priority: 0,
        created_at: now,
      });

      await resolveSession('main-e2e', 'mg-principal-e2e', null, 'agent-shared');
      browserSession = (await resolveSystemSession('browser-e2e', 'system:a2a:main-e2e:e2e-errand')).session;

      sentMessages = [];
      let msgSeq = 0;
      setDeliveryAdapter({
        deliver: async (_channel, platformId, _threadId, _kind, content) => {
          const messageId = `dm-msg-${++msgSeq}`;
          sentMessages.push({ platformId, content, messageId });
          return messageId;
        },
      });

      const probe = http.createServer();
      await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
      const addr = probe.address();
      if (!addr || typeof addr === 'string') throw new Error('Expected free port');
      webPort = addr.port;
      await new Promise<void>((resolve) => probe.close(() => resolve()));

      webConfig = {
        schemaVersion: 1,
        enabled: true,
        hostname: HOST,
        listenPort: webPort,
        accessIssuer: 'https://team.cloudflareaccess.com',
        accessAud: 'aud-e2e',
        cloudflare: {
          accountId: 'acc',
          applicationId: 'app',
          operatorConfigFile: path.join(dataRoot, 'web', 'config.json'),
        },
      };
      fs.mkdirSync(path.dirname(webConfig.cloudflare.operatorConfigFile), { recursive: true, mode: 0o700 });
      await writeWebOperatorConfig(webConfig.cloudflare.operatorConfigFile, {
        schemaVersion: 1,
        accountId: 'acc',
        zoneId: 'zone',
        zoneApex: 'example.com',
        teamName: 'team',
        credentialFile: path.join(dataRoot, 'web', 'management-token'),
        cloudflaredPath: '/usr/local/bin/cloudflared',
        dns: {},
        tunnelId: 'tunnel',
        pin: { id: 'pin', owned: true },
        assistants: {
          [INSTANCE_ID]: {
            claim: { hostname: HOST, listen_port: webPort },
            enabled: true,
            publicationReady: true,
            applicationId: 'app',
            policyId: 'policy',
            aud: 'aud-e2e',
          },
        },
      });
      await writePrivateFile(path.join(dataRoot, 'web-policy.json'), JSON.stringify(webConfig));
      vi.stubEnv(WEB_POLICY_FILE_ENV, path.join(dataRoot, 'web-policy.json'));
      vi.stubEnv('GWS_EA_CONFIG_ROOT', dataRoot);

      webRuntime = new WebRuntime(webMounts, {
        identityDetails: () => async (request) => {
          const header = request.headers['cf-access-jwt-assertion'];
          const token = Array.isArray(header) ? header[0] : header;
          return token === PRINCIPAL_EMAIL
            ? { email: PRINCIPAL_EMAIL, expiresAtMs: Date.now() + 60 * 60 * 1000 }
            : undefined;
        },
        reconcileAccess: async () => ({
          verified: true,
          emails: [PRINCIPAL_EMAIL],
          changed: false,
          clientDocumentPath: false,
        }),
      });
      await webRuntime.reconcile();

      windows = new JobWindows(connection);
      const store = new BrowserStore(db);
      const activeConnection = connection;
      releaseUnusedPages = async () => {
        for (const jobId of windows!.jobs()) {
          const candidate = await store.getJob(jobId);
          const keep =
            candidate !== undefined &&
            candidate.cancelled === 0 &&
            (containerRunning ||
              (await store.hasPending(jobId)) ||
              (await store.hasCheckoutPageHold(jobId)) ||
              (await store.hasTakeoverPageHold(jobId)));
          if (!keep) await windows!.closeJob(jobId);
        }
      };
      const fakeRuntime = {
        connection: async () => activeConnection,
        pageForJob: (jobId: string) => windows!.pageForJob(jobId),
        existingPageForJob: (jobId: string) => windows!.existingPageForJob(jobId),
        closeJob: (jobId: string) => windows!.closeJob(jobId),
        onDisconnected: () => () => undefined,
        withActivity: async <T>(work: () => Promise<T>): Promise<T> => work(),
      };
      queue = createBrowserQueue(store, fakeRuntime);
      configureBrowserCancellation(queue);
      configureTakeoverQueue(queue);
      configureTakeoverWebHost(async () => HOST);
      await recoverAndStartBrowserQueue(queue);
      job = (await store.jobForSession(browserSession, true))!;
    });

    afterEach(async () => {
      configureTakeoverWebHost(undefined);
      await takeoverSessions.closeAll();
      await queue?.stop();
      await windows?.close();
      await webRuntime?.stop();
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
      await closeDb();
      fs.rmSync(dataRoot, { recursive: true, force: true });
    });

    it('completes full native takeover lifecycle from challenge stop through 4009 switch, OOPIF drag+POST, Hand back, tab grace across container stop, to post-handback observe, plus security isolation', async () => {
      if (!queue || !windows) throw new Error('Expected queue and windows');

      // 1. Agent navigates to challenge page with cross-origin hCaptcha OOPIF widget.
      const navAnswer = await sendBrowserAction('browser', {
        actions: [{ kind: 'navigate', url: 'http://shop.example/challenge?cf_chl_tk=secret123&step=1' }],
      });
      const navData = expectOkData(navAnswer) as {
        status: string;
        reason?: string;
        challenge?: { stop_id: string; site: string; url: string };
        observation?: { generation: number; snapshot: string };
      };
      expect(navData.status).toBe('stopped');
      expect(navData.reason).toBe('challenge');
      expect(navData.challenge?.site).toBe('shop.example');
      expect(navData.challenge?.url).not.toContain('secret123');
      const stopId = navData.challenge!.stop_id;
      const preRefMatch = /\[ref=(e\d+)\]/u.exec(navData.observation?.snapshot ?? '');
      expect(preRefMatch).not.toBeNull();
      const preTakeoverRef = { ref: preRefMatch![1], generation: navData.observation!.generation };

      // 2. Agent calls request_takeover({ stop_id }) -> direct DM card posted, no takeover_id leaked to browser!
      const reqAnswer = await sendBrowserAction('request_takeover', { stop_id: stopId });
      const reqData = expectOkData(reqAnswer);
      expect(reqData).toMatchObject({ status: 'awaiting_principal', stop_id: stopId, site: 'shop.example' });
      expect(JSON.stringify(reqData)).not.toContain('/browser/');

      const cardMsg = sentMessages.find((m) => m.content.includes('/browser/'));
      expect(cardMsg).toBeDefined();
      const linkMatch = /https:\/\/aya\.example\.com\/browser\/([A-Za-z0-9_-]{32})/u.exec(cardMsg!.content);
      expect(linkMatch).not.toBeNull();
      const takeoverId = linkMatch![1];

      // 3. Container stops while waiting; browser actions stop with takeover_active.
      containerRunning = false;
      const blockedObs = await sendBrowserAction('browser', { actions: [{ kind: 'observe' }] });
      expect(blockedObs).toMatchObject({ ok: true, data: { status: 'stopped', reason: 'takeover_active' } });
      const blockedShot = await sendBrowserAction('browser', { actions: [{ kind: 'screenshot' }] });
      expect(blockedShot).toMatchObject({ ok: true, data: { status: 'stopped', reason: 'takeover_active' } });

      // 4. Security boundaries: owned Chrome refuses /, /browser, /browser/<id>, and Cloudflare Access issuer;
      // WebRuntime refuses Origin: null and cross-origin WS upgrades with raw 404 before auth.
      expect(await blocksManagedLogins(`https://${HOST}/`)).toBe(true);
      expect(await blocksManagedLogins(`https://${HOST}/browser`)).toBe(true);
      expect(await blocksManagedLogins(`https://${HOST}/browser/${takeoverId}`)).toBe(true);
      expect(await blocksManagedLogins('https://team.cloudflareaccess.com/cdn-cgi/access/login')).toBe(true);

      const opaqueOriginResp = await rawHttpUpgrade(webPort, `/browser/${takeoverId}/ws`, {
        Host: HOST,
        Origin: 'null',
        'Sec-Fetch-Site': 'same-origin',
        'cf-access-jwt-assertion': PRINCIPAL_EMAIL,
      });
      expect(opaqueOriginResp).toContain('HTTP/1.1 404 Not Found');

      const evilOriginResp = await rawHttpUpgrade(webPort, `/browser/${takeoverId}/ws`, {
        Host: HOST,
        Origin: 'https://evil.example',
        'cf-access-jwt-assertion': PRINCIPAL_EMAIL,
      });
      expect(evilOriginResp).toContain('HTTP/1.1 404 Not Found');

      // 5. Principal opens Viewer 1, starts a press, then Viewer 2 takes over (4009 switch with zero blank frame / stuck drag).
      const viewer1 = await openAuthenticatedWs(webPort, takeoverId);
      await viewer1.waitForBinaryCount(1);
      viewer1.ws.send(JSON.stringify({ type: 'pointerdown', x: 10, y: 10, button: 'left', clickCount: 1 }));

      const viewer2 = await openAuthenticatedWs(webPort, takeoverId);
      expect((await viewer1.closed).code).toBe(4009);
      await viewer2.waitForBinaryCount(1);
      expect(viewer2.binaryFrames[0][0]).toBe(0xff);
      expect(viewer2.binaryFrames[0][1]).toBe(0xd8);

      // 6. Viewer 2 drags the puzzle slider inside the cross-origin hCaptcha OOPIF, which submits the POST form and unlocks the page!
      const livePage = windows.existingPageForJob(job.id)!;
      expect(livePage.viewportSize()).toBeNull();
      const iframeBox = await livePage.locator('#challenge-frame').boundingBox();
      if (!iframeBox) throw new Error('Expected challenge iframe box');
      const startX = Math.round(iframeBox.x + 16 + 10 + 20);
      const startY = Math.round(iframeBox.y + 16 + 10 + 20);
      const endX = Math.round(iframeBox.x + 16 + 260 + 20);

      viewer2.ws.send(JSON.stringify({ type: 'pointerdown', x: startX, y: startY, button: 'left', clickCount: 1 }));
      for (const fraction of [0.25, 0.5, 0.75, 1]) {
        viewer2.ws.send(
          JSON.stringify({ type: 'pointermove', x: Math.round(startX + (endX - startX) * fraction), y: startY }),
        );
      }
      viewer2.ws.send(JSON.stringify({ type: 'pointerup', x: endX, y: startY, button: 'left', clickCount: 1 }));

      await expect.poll(() => livePage.url(), { timeout: 8_000 }).toBe('http://shop.example/unlocked');

      // 7. Principal clicks Hand back over real WebRuntime HTTP POST -> 200 terminal HTML, WS closes 4410, DM card edited.
      const handBackRes = await httpPostJson(webPort, `/browser/${takeoverId}/hand-back`, {
        'cf-access-jwt-assertion': PRINCIPAL_EMAIL,
      });
      expect(handBackRes.status).toBe(200);
      expect(handBackRes.headers['x-page-saved']).toBe('true');
      expect((await viewer2.closed).code).toBe(4410);
      expect((await getChallengeStop(getDb(), stopId))?.status).toBe('handed_back');

      // Terminal card edit was posted and browser outcome notice was written.
      expect(
        sentMessages.some((m) => m.content.includes('"operation":"edit"') && m.content.includes('Handed back')),
      ).toBe(true);
      const inbox = await withExistingMailboxSession(browserSession.agent_group_id, browserSession.id, (mailbox) =>
        mailbox.getInboundHistory(20),
      );
      expect(inbox).toBeDefined();
      expect(
        inbox!.some((msg) => msg.content.includes('browser_takeover_outcome') && msg.content.includes('handed_back')),
      ).toBe(true);

      // 8. releaseUnusedPages() runs BEFORE container restarts -> 120s grace preserves the solved tab!
      await releaseUnusedPages();
      expect(windows.existingPageForJob(job.id)).toBe(livePage);
      expect(livePage.isClosed()).toBe(false);

      // 9. Container restarts: pre-takeover ref fails stale_ref; fresh observe sees the unlocked checkout page!
      containerRunning = true;
      const stale = await sendBrowserAction('browser', {
        actions: [{ kind: 'click', ref: preTakeoverRef.ref, generation: preTakeoverRef.generation }],
      });
      expect(stale).toMatchObject({ ok: true, data: { status: 'stopped', reason: 'stale_ref' } });

      const fresh = await sendBrowserAction('browser', { actions: [{ kind: 'observe' }] });
      const freshData = expectOkData(fresh) as { status: string; observation?: { snapshot: string } };
      expect(freshData.status).toBe('completed');
      expect(freshData.observation?.snapshot).toContain('Tickets unlocked');
      expect(freshData.observation?.snapshot).toContain('Continue to details');
    });

    it('aborts cleanly on cancel_job during active takeover and falls back to safe redacted URL when web is unavailable', async () => {
      if (!queue || !windows) throw new Error('Expected queue and windows');

      // First test web_unavailable fallback with query-token scrubbing.
      configureTakeoverWebHost(async () => undefined);
      const nav1 = await sendBrowserAction('browser', {
        actions: [{ kind: 'navigate', url: 'http://shop.example/challenge?cf_chl_tk=topsecret&page=2' }],
      });
      const stop1 = (expectOkData(nav1) as { challenge?: { stop_id: string } }).challenge!.stop_id;
      const unavail = await sendBrowserAction('request_takeover', { stop_id: stop1 });
      const unavailData = expectOkData(unavail);
      expect(unavailData).toMatchObject({
        status: 'stopped',
        reason: 'web_unavailable',
        site: 'shop.example',
      });
      expect(String(unavailData.url)).toContain('page=2');
      expect(String(unavailData.url)).not.toContain('topsecret');
      expect(sentMessages).toHaveLength(0);

      // Now enable web, open a fresh stop, start takeover, connect WS, then cancel_job!
      configureTakeoverWebHost(async () => HOST);
      const nav2 = await sendBrowserAction('browser', {
        actions: [{ kind: 'navigate', url: 'http://shop.example/challenge?attempt=2' }],
      });
      const stop2 = (expectOkData(nav2) as { challenge?: { stop_id: string } }).challenge!.stop_id;
      const req2 = await sendBrowserAction('request_takeover', { stop_id: stop2 });
      expect(req2).toMatchObject({ ok: true, data: { status: 'awaiting_principal' } });
      const cardMsg = sentMessages.find((m) => m.content.includes('/browser/'))!;
      const takeoverId = /\/browser\/([A-Za-z0-9_-]{32})/u.exec(cardMsg.content)![1];

      const viewer = await openAuthenticatedWs(webPort, takeoverId);
      await viewer.waitForBinaryCount(1);

      const cancelled = await cancelBrowserJob(job.id);
      expect(cancelled.status).toBe('cancelled');
      expect((await viewer.closed).code).toBe(4410);
      expect((await getChallengeStop(getDb(), stop2))?.status).toBe('withdrawn');
      expect(windows.existingPageForJob(job.id)).toBeUndefined();
      expect(
        sentMessages.some((m) => m.content.includes('"operation":"edit"') && m.content.includes('Task cancelled')),
      ).toBe(true);
    });

    it('escalates script_request_blocked through takeover.stop_id and lets the principal allow the blocked endpoint live before handing back', async () => {
      if (!queue || !windows) throw new Error('Expected queue and windows');

      const navData = expectOkData(
        await sendBrowserAction('browser', {
          actions: [{ kind: 'navigate', url: 'http://shop.example/scripted-checkout' }],
        }),
      ) as { status: string; reason?: string; observation?: { generation: number; snapshot: string } };
      expect(navData).toMatchObject({ status: 'stopped', reason: 'navigated' });
      const btnMatch = /button "Continue" \[ref=(e\d+)\]/u.exec(navData.observation?.snapshot ?? '');
      expect(btnMatch).not.toBeNull();

      // Agent click triggers a blocked script POST -> returns stopped + script_request_blocked + takeover.stop_id.
      const clickData = expectOkData(
        await sendBrowserAction('browser', {
          actions: [{ kind: 'click', ref: btnMatch![1], generation: navData.observation!.generation }],
        }),
      ) as {
        status: string;
        reason?: string;
        cause?: string;
        takeover?: { stop_id: string; site: string; url: string };
      };
      expect(clickData).toMatchObject({
        status: 'stopped',
        reason: 'purchase_control',
        cause: 'script_request_blocked',
        takeover: { site: 'shop.example', url: 'http://shop.example/scripted-checkout' },
      });
      const stopId = clickData.takeover!.stop_id;
      expect((await getChallengeStop(getDb(), stopId))?.stop_kind).toBe('blocked_action');

      // Agent calls request_takeover({ stop_id }) -> principal DM card uses blocked_action wording.
      const reqData = expectOkData(await sendBrowserAction('request_takeover', { stop_id: stopId }));
      expect(reqData).toMatchObject({ status: 'awaiting_principal', stop_id: stopId, site: 'shop.example' });
      expect(JSON.stringify(reqData)).not.toContain('/browser/');
      const cardMsg = sentMessages.find((m) => m.content.includes('/browser/'));
      expect(cardMsg?.content).toContain('shop.example needs you to step in');
      const takeoverId = /\/browser\/([A-Za-z0-9_-]{32})/u.exec(cardMsg!.content)![1];

      // Principal connects, retries the button while guarded -> sees actionable blocked event, allows endpoint, succeeds.
      const viewer = await openAuthenticatedWs(webPort, takeoverId);
      await viewer.waitForBinaryCount(1);
      const livePage = windows.existingPageForJob(job.id)!;
      await livePage.locator('#continue-scripted').click();
      await expect
        .poll(
          () =>
            viewer.jsonMessages.find(
              (m) => m.type === 'blocked' && m.kind === 'script' && m.path === '/api/checkout/submit',
            ),
          { timeout: 5_000 },
        )
        .toMatchObject({
          type: 'blocked',
          kind: 'script',
          rule: 'purchase_control',
          method: 'POST',
          host: 'shop.example',
          path: '/api/checkout/submit',
          allowEligible: true,
        });
      const blockedMsg = viewer.jsonMessages.find(
        (m) => m.type === 'blocked' && m.kind === 'script' && m.path === '/api/checkout/submit',
      )!;
      viewer.ws.send(JSON.stringify({ type: 'allow_blocked', id: blockedMsg.id }));
      await expect
        .poll(() => viewer.jsonMessages.some((m) => m.type === 'state' && m.allowedEndpointCount === 1), {
          timeout: 5_000,
        })
        .toBe(true);

      await livePage.locator('#continue-scripted').click();
      await expect
        .poll(() => livePage.locator('#scripted-status').textContent(), { timeout: 5_000 })
        .toBe('order-posted');

      // Principal hands back -> agent observes the completed state.
      const handBackRes = await httpPostJson(webPort, `/browser/${takeoverId}/hand-back`, {
        'cf-access-jwt-assertion': PRINCIPAL_EMAIL,
      });
      expect(handBackRes.status).toBe(200);
      expect((await viewer.closed).code).toBe(4410);
      const afterObs = expectOkData(await sendBrowserAction('browser', { actions: [{ kind: 'observe' }] })) as {
        status: string;
        observation?: { snapshot: string };
      };
      expect(afterObs.status).toBe('completed');
      expect(afterObs.observation?.snapshot).toContain('order-posted');
    });
  },
);
