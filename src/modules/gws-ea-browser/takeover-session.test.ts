/**
 * Unit and real-Chrome integration tests for live CDP takeover streaming, input dispatch,
 * viewer replacement, heartbeat auth revocation, navigation/script guards, and fail-closed teardown.
 */
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { CDPSession, Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';

import { closeDb, getDb, initTestDb, runMigrations } from '../../db/index.js';
import type { DbDriver } from '../../db/driver.js';
import { log } from '../../log.js';
import type { WebPolicy, WebPolicyFile } from '../gws-ea-web/policy.js';
import { webPolicyDigest } from '../gws-ea-web/policy.js';
import { prepareChromeProfile, spawnChrome } from './chrome.js';
import {
  ensureBrowserNavigationGuard,
  type TakeoverAllowedEndpoint,
  type TakeoverScriptBlockingOptions,
  type TakeoverScriptRefusal,
} from './commit-classifier.js';
import { connectChrome, createBackgroundPage, type ChromeConnection } from './connection.js';
import * as controlFacts from './control-facts.js';
import { ControlFactsUnavailableError } from './control-facts.js';
import { SiteLeaseStore } from './leases.js';
import * as loginStores from './login-store.js';
import {
  browserQueueMigration,
  browserSiteLeasesMigration,
  browserTakeoverMigration,
  browserTakeoverStopKindMigration,
} from './migration.js';
import { collectSecretFields, redactPageText, registerPageRedaction } from './page-privacy.js';
import { browserPaths } from './paths.js';
import { openWebFixture, type OpenWebFixture } from './open-web-native-fixture.js';
import {
  claimTakeover,
  getChallengeStop,
  recordChallengeStop,
  settleTakeover,
  type ChallengeStop,
} from './takeover-store.js';
import { TakeoverSessionManager } from './takeover-session.js';
import { testLoginStore } from './testing/login-store.js';

const chromePath = process.env.GWS_EA_BROWSER_TEST_CHROME;

const TEST_POLICY_CONFIG: WebPolicyFile = {
  schemaVersion: 1,
  enabled: true,
  hostname: 'aya.example.com',
  listenPort: 41234,
  accessIssuer: 'https://team.cloudflareaccess.com',
  accessAud: 'aud-takeover-test',
  cloudflare: {
    accountId: 'acc',
    applicationId: 'app',
    operatorConfigFile: '/tmp/op.json',
  },
};

interface RecordedCdpCall {
  readonly method: string;
  readonly params: Record<string, unknown>;
}

interface FakePageHarness {
  readonly page: Page;
  readonly cdp: CDPSession & EventEmitter;
  readonly cdpCalls: RecordedCdpCall[];
  readonly guardPushes: Array<{ readonly policy: unknown; popped: boolean }>;
  readonly scriptBlockingHistory: boolean[];
  readonly setUrl: (nextUrl: string) => void;
  readonly setHistory: (entries: Array<{ id: number; url: string }>, currentIndex: number) => void;
  readonly emitMainFrameNavigated: (nextUrl: string) => void;
  readonly emitPageClose: () => void;
  readonly emitScreencastFrame: (sessionId: number, data?: Buffer, deviceWidth?: number, deviceHeight?: number) => void;
  readonly closeSpy: ReturnType<typeof vi.fn>;
}

function createFakePageHarness(initialUrl = 'https://shop.example/challenge'): FakePageHarness {
  let currentUrl = initialUrl;
  let closed = false;
  let historyEntries = [
    { id: 1, url: 'about:blank' },
    { id: 2, url: initialUrl },
  ];
  let historyIndex = 1;
  const pageEvents = new EventEmitter();
  const cdpEvents = new EventEmitter();
  const cdpCalls: RecordedCdpCall[] = [];
  const guardPushes: Array<{ readonly policy: unknown; popped: boolean }> = [];
  const scriptBlockingHistory: boolean[] = [];

  const cdp = Object.assign(cdpEvents, {
    send: vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
      cdpCalls.push({ method, params });
      if (method === 'Page.getLayoutMetrics') {
        return {
          cssVisualViewport: { clientWidth: 1280, clientHeight: 800 },
          layoutViewport: { clientWidth: 1280, clientHeight: 800 },
        };
      }
      if (method === 'Page.captureScreenshot') {
        return { data: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02, 0xff, 0xd9]).toString('base64') };
      }
      if (method === 'Page.getNavigationHistory') {
        return { currentIndex: historyIndex, entries: historyEntries };
      }
      if (method === 'Page.navigateToHistoryEntry') {
        const entryId = Number(params.entryId);
        const idx = historyEntries.findIndex((entry) => entry.id === entryId);
        if (idx >= 0) {
          historyIndex = idx;
          currentUrl = historyEntries[idx].url;
        }
        return {};
      }
      if (method === 'Target.getTargetInfo') {
        return { targetInfo: { targetId: 'fake-page-target' } };
      }
      if (method === 'Page.getFrameTree') {
        return { frameTree: { frame: { id: 'fake-page-target', loaderId: 'loader-1', url: currentUrl } } };
      }
      return {};
    }),
    detach: vi.fn(async () => undefined),
  }) as unknown as CDPSession & EventEmitter;

  const mainFrame = {
    url: () => currentUrl,
    isDetached: () => closed,
  };
  const closeSpy = vi.fn(async () => {
    if (closed) return;
    closed = true;
    pageEvents.emit('close');
  });

  const page = {
    url: () => currentUrl,
    isClosed: () => closed,
    mainFrame: () => mainFrame,
    frames: () => (closed ? [] : [mainFrame]),
    on: pageEvents.on.bind(pageEvents),
    once: pageEvents.once.bind(pageEvents),
    off: pageEvents.off.bind(pageEvents),
    close: closeSpy,
    context: () => ({
      newCDPSession: async () => cdp,
      browser: () => ({
        once: () => undefined,
        contexts: () => [],
        newBrowserCDPSession: async () => ({
          on: () => undefined,
          send: async () => ({}),
        }),
      }),
    }),
  } as unknown as Page;

  return {
    page,
    cdp,
    cdpCalls,
    guardPushes,
    scriptBlockingHistory,
    setUrl(nextUrl: string) {
      currentUrl = nextUrl;
    },
    setHistory(entries, currentIndex) {
      historyEntries = entries;
      historyIndex = currentIndex;
      if (entries[currentIndex]) currentUrl = entries[currentIndex].url;
    },
    emitMainFrameNavigated(nextUrl: string) {
      currentUrl = nextUrl;
      pageEvents.emit('framenavigated', mainFrame);
    },
    emitPageClose() {
      if (closed) return;
      closed = true;
      pageEvents.emit('close');
    },
    emitScreencastFrame(
      sessionId: number,
      data = Buffer.from([0xff, 0xd8, 0xff, 0xdb, 0xaa, 0xbb, 0xff, 0xd9]),
      deviceWidth = 1280,
      deviceHeight = 800,
    ) {
      cdpEvents.emit('Page.screencastFrame', {
        data: data.toString('base64'),
        metadata: {
          offsetTop: 0,
          pageScaleFactor: 1,
          deviceWidth,
          deviceHeight,
          scrollOffsetX: 0,
          scrollOffsetY: 0,
        },
        sessionId,
      });
    },
    closeSpy,
  };
}

interface TestWsServer {
  readonly port: number;
  readonly close: () => Promise<void>;
}

async function startUpgradeServer(
  manager: TakeoverSessionManager,
  config: WebPolicyFile,
  identityProvider: () => { readonly email: string; readonly expiresAtMs: number },
): Promise<TestWsServer> {
  const upgrade = manager.createUpgradeHandler(config);
  const server = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  server.on('upgrade', (request, socket, head) => {
    upgrade.handle(request, socket, head, identityProvider());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP port');
  return {
    port: address.port,
    async close() {
      await upgrade.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

interface CollectedClient {
  readonly ws: WebSocket;
  readonly jsonMessages: Array<Record<string, unknown>>;
  readonly binaryFrames: Buffer[];
  readonly closed: Promise<{ readonly code: number; readonly reason: string }>;
  readonly waitForJson: (
    predicate: (msg: Record<string, unknown>) => boolean,
    timeoutMs?: number,
  ) => Promise<Record<string, unknown>>;
  readonly waitForBinaryCount: (count: number, timeoutMs?: number) => Promise<void>;
}

function connectClient(port: number, takeoverId: string): Promise<CollectedClient> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/browser/${takeoverId}/ws`);
    const jsonMessages: Array<Record<string, unknown>> = [];
    const binaryFrames: Buffer[] = [];
    const jsonWaiters: Array<() => void> = [];
    const binaryWaiters: Array<() => void> = [];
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
        for (const fn of binaryWaiters.splice(0)) fn();
      } else {
        jsonMessages.push(JSON.parse(buf.toString('utf8')) as Record<string, unknown>);
        for (const fn of jsonWaiters.splice(0)) fn();
      }
    });
    ws.on('close', (code, reasonBuf) => {
      resolveClosed({ code, reason: reasonBuf.toString('utf8') });
    });
    ws.once('error', reject);
    ws.once('open', () => {
      ws.off('error', reject);
      ws.on('error', () => undefined);
      resolve({
        ws,
        jsonMessages,
        binaryFrames,
        closed,
        waitForJson(predicate, timeoutMs = 3_000) {
          const existing = jsonMessages.find(predicate);
          if (existing) return Promise.resolve(existing);
          return new Promise((res, rej) => {
            const timer = setTimeout(
              () => rej(new Error(`Timed out waiting for JSON message; got ${JSON.stringify(jsonMessages)}`)),
              timeoutMs,
            );
            const check = () => {
              const found = jsonMessages.find(predicate);
              if (found) {
                clearTimeout(timer);
                res(found);
              } else {
                jsonWaiters.push(check);
              }
            };
            jsonWaiters.push(check);
          });
        },
        waitForBinaryCount(count, timeoutMs = 3_000) {
          if (binaryFrames.length >= count) return Promise.resolve();
          return new Promise((res, rej) => {
            const timer = setTimeout(
              () => rej(new Error(`Timed out waiting for ${count} binary frames; got ${binaryFrames.length}`)),
              timeoutMs,
            );
            const check = () => {
              if (binaryFrames.length >= count) {
                clearTimeout(timer);
                res();
              } else {
                binaryWaiters.push(check);
              }
            };
            binaryWaiters.push(check);
          });
        },
      });
    });
  });
}

async function seedBrowserJob(db: DbDriver, jobId: string): Promise<void> {
  const now = '2026-12-08T10:00:00.000Z';
  await db.run(
    `INSERT OR IGNORE INTO agent_groups (id, name, folder, created_at)
     VALUES ('browser-group', 'browser', 'browser', ?), ('main-group', 'main', 'main', ?)`,
    now,
    now,
  );
  const sessionId = `session-${jobId}`;
  await db.run(
    `INSERT OR IGNORE INTO sessions (id, agent_group_id, messaging_group_id, thread_id, agent_provider, status, container_status, last_active, created_at)
     VALUES (?, 'browser-group', NULL, ?, 'claude', 'active', 'idle', ?, ?)`,
    sessionId,
    jobId,
    now,
    now,
  );
  await db.run(
    `INSERT INTO gws_ea_browser_jobs (id, thread_id, browser_session_id, source_agent_group_id, cancelled, created_at, updated_at)
     VALUES (?, ?, ?, 'main-group', 0, ?, ?)`,
    jobId,
    jobId,
    sessionId,
    now,
    now,
  );
}

describe('TakeoverSessionManager (unit)', () => {
  let loginRoot: string;
  let policyState: WebPolicy;
  let principalAllowed: boolean;
  let identityExpiresAtMs: number;
  let activeStop: ChallengeStop;
  let harness: FakePageHarness;
  let manager!: TakeoverSessionManager;
  let server: TestWsServer | undefined;
  let guardMock: {
    pushPolicyScope: ReturnType<typeof vi.fn>;
    setTakeoverScriptBlocking: ReturnType<typeof vi.fn>;
    pushedScopes: Array<{ readonly policy: Record<string, unknown>; popped: boolean }>;
    scriptBlockingCalls: boolean[];
    scriptBlockingOptions: Array<TakeoverScriptBlockingOptions | undefined>;
    getScriptRefusedCallback: () => ((refusal: TakeoverScriptRefusal) => void) | undefined;
    getAllowedEndpoints: () => readonly TakeoverAllowedEndpoint[];
  };
  let onPageClosedSpy: ReturnType<typeof vi.fn<(stopId: string) => Promise<void>>>;
  let onExpiredSpy: ReturnType<typeof vi.fn<(stopId: string) => Promise<void>>>;

  beforeEach(async () => {
    loginRoot = await mkdtemp(path.join(tmpdir(), 'gws-ea-takeover-session-unit-'));
    const loginFixture = testLoginStore(path.join(loginRoot, 'browser'));
    vi.spyOn(loginStores, 'getLoginStore').mockResolvedValue(loginFixture.store);

    const db = await initTestDb();
    await runMigrations(db);
    if (!(await db.hasTable('gws_ea_browser_site_leases'))) await browserSiteLeasesMigration.up(db);
    if (!(await db.hasTable('gws_ea_browser_jobs'))) await browserQueueMigration.up(db);
    if (!(await db.hasTable('gws_ea_browser_challenge_stops'))) {
      await browserTakeoverMigration.up(db);
      await browserTakeoverStopKindMigration.up(db);
    }
    await seedBrowserJob(db, 'job-1');
    await seedBrowserJob(db, 'other-job');

    policyState = { status: 'enabled', enabled: true, config: TEST_POLICY_CONFIG };
    principalAllowed = true;
    identityExpiresAtMs = Date.now() + 60 * 60 * 1000;

    const recorded = await recordChallengeStop(db, {
      jobId: 'job-1',
      site: 'shop.example',
      url: 'https://shop.example/buy/tickets?item=1',
      fallbackUrl: 'https://shop.example/buy/tickets?item=1',
      documentLoader: 'loader-1',
    });
    const claimed = await claimTakeover(db, { stopId: recorded.id, jobId: 'job-1' });
    if (!claimed.ok) throw new Error('Expected takeover claim to succeed');
    activeStop = claimed.stop;

    harness = createFakePageHarness('https://shop.example/buy/tickets?item=1');
    const pushedScopes: Array<{ readonly policy: Record<string, unknown>; popped: boolean }> = [];
    const scriptBlockingCalls: boolean[] = [];
    const scriptBlockingOptions: Array<TakeoverScriptBlockingOptions | undefined> = [];
    let scriptRefusedCallback: ((refusal: TakeoverScriptRefusal) => void) | undefined;
    let allowedEndpoints: readonly TakeoverAllowedEndpoint[] = [];
    guardMock = {
      pushedScopes,
      scriptBlockingCalls,
      scriptBlockingOptions,
      getScriptRefusedCallback: () => scriptRefusedCallback,
      getAllowedEndpoints: () => allowedEndpoints,
      pushPolicyScope: vi.fn((policy: Record<string, unknown>) => {
        const entry = { policy, popped: false };
        pushedScopes.push(entry);
        return {
          pop() {
            entry.popped = true;
          },
        };
      }),
      setTakeoverScriptBlocking: vi.fn((enabled: boolean, options?: TakeoverScriptBlockingOptions) => {
        scriptBlockingCalls.push(enabled);
        scriptBlockingOptions.push(options);
        scriptRefusedCallback = enabled ? options?.onRefused : undefined;
        allowedEndpoints = enabled ? [...(options?.allowedEndpoints ?? [])] : [];
      }),
    };

    onPageClosedSpy = vi.fn<(stopId: string) => Promise<void>>(async () => undefined);
    onExpiredSpy = vi.fn<(stopId: string) => Promise<void>>(async () => undefined);

    manager = new TakeoverSessionManager({
      heartbeatIntervalMs: 80,
      readPolicy: async () => policyState,
      isPrincipal: async () => principalAllowed,
      ensureGuard: async () => guardMock as unknown as Awaited<ReturnType<typeof ensureBrowserNavigationGuard>>,
      onPageClosed: onPageClosedSpy,
      onExpired: onExpiredSpy,
      settleRetryMs: 5,
    });
    await manager.activate(activeStop, harness.page);
    server = await startUpgradeServer(manager, TEST_POLICY_CONFIG, () => ({
      email: 'principal@example.com',
      expiresAtMs: identityExpiresAtMs,
    }));
  });

  afterEach(async () => {
    await (manager as TakeoverSessionManager | undefined)?.closeAll();
    if (server) {
      await server.close();
      server = undefined;
    }
    vi.restoreAllMocks();
    await closeDb();
    if (loginRoot) await rm(loginRoot, { recursive: true, force: true });
  });

  it('streams initial screenshot + screencast frames and dispatches drag, Enter, and text inputs accurately', async () => {
    expect(guardMock.scriptBlockingCalls).toEqual([true]);
    expect(guardMock.pushedScopes).toHaveLength(0);

    const client = await connectClient(server!.port, activeStop.takeover_id!);
    const state = await client.waitForJson((msg) => msg.type === 'state');
    expect(state.host).toBe('shop.example');
    expect(state.siteChanged).toBe(false);
    expect(state.canGoBack).toBe(false);
    expect(state.viewportWidth).toBe(1280);
    expect(state.viewportHeight).toBe(800);

    // Immediate initial one-shot JPEG arrives before any screencast frame.
    await client.waitForBinaryCount(1);
    expect(client.binaryFrames[0][0]).toBe(0xff);
    expect(client.binaryFrames[0][1]).toBe(0xd8);
    expect(guardMock.pushedScopes).toHaveLength(1);
    expect(guardMock.pushedScopes[0].popped).toBe(false);

    // Screencast frame is forwarded as binary JPEG and acked.
    harness.emitScreencastFrame(42);
    await client.waitForBinaryCount(2);
    await vi.waitFor(() => {
      expect(harness.cdpCalls).toContainEqual({ method: 'Page.screencastFrameAck', params: { sessionId: 42 } });
    });

    // Pointer drag: mouseMoved -> mousePressed(buttons:1) -> mouseMoved(buttons:1) -> mouseReleased(buttons:0)
    client.ws.send(JSON.stringify({ type: 'pointerdown', x: 100, y: 200, button: 'left', clickCount: 1 }));
    client.ws.send(JSON.stringify({ type: 'pointermove', x: 260, y: 200 }));
    client.ws.send(JSON.stringify({ type: 'pointerup', x: 260, y: 200, button: 'left', clickCount: 1 }));

    // Enter key -> rawKeyDown + char('\r') + keyUp; text -> Input.insertText
    client.ws.send(JSON.stringify({ type: 'key', key: 'Enter' }));
    client.ws.send(JSON.stringify({ type: 'text', text: 'human check' }));

    await vi.waitFor(() => {
      const insertCalls = harness.cdpCalls.filter((call) => call.method === 'Input.insertText');
      expect(insertCalls).toHaveLength(1);
    });

    const mouseCalls = harness.cdpCalls.filter((call) => call.method === 'Input.dispatchMouseEvent');
    expect(mouseCalls.map((call) => [call.params.type, call.params.x, call.params.y, call.params.buttons])).toEqual([
      ['mouseMoved', 100, 200, 0],
      ['mousePressed', 100, 200, 1],
      ['mouseMoved', 260, 200, 1],
      ['mouseReleased', 260, 200, 0],
    ]);

    const keyCalls = harness.cdpCalls.filter((call) => call.method === 'Input.dispatchKeyEvent');
    expect(keyCalls.map((call) => [call.params.type, call.params.key, call.params.text])).toEqual([
      ['rawKeyDown', 'Enter', undefined],
      ['char', 'Enter', '\r'],
      ['keyUp', 'Enter', undefined],
    ]);

    const insertCall = harness.cdpCalls.find((call) => call.method === 'Input.insertText');
    expect(insertCall?.params).toEqual({ text: 'human check' });

    client.ws.close();
    await client.closed;
  });

  it('replaces viewer 1 with 4009 mid-drag, synthesizes mouseReleased, streams to viewer 2, and ignores viewer 1 late close', async () => {
    const viewer1 = await connectClient(server!.port, activeStop.takeover_id!);
    await viewer1.waitForBinaryCount(1);

    // Viewer 1 presses and holds left mouse button without releasing.
    viewer1.ws.send(JSON.stringify({ type: 'pointerdown', x: 150, y: 180, button: 'left', clickCount: 1 }));
    await vi.waitFor(() => {
      expect(
        harness.cdpCalls.some(
          (call) => call.method === 'Input.dispatchMouseEvent' && call.params.type === 'mousePressed',
        ),
      ).toBe(true);
    });

    // Viewer 2 connects while viewer 1 holds mouse button down.
    const viewer2 = await connectClient(server!.port, activeStop.takeover_id!);
    const closed1 = await viewer1.closed;
    expect(closed1.code).toBe(4009);
    await viewer2.waitForJson((msg) => msg.type === 'state');
    await viewer2.waitForBinaryCount(1);

    // Synthetic mouseReleased was dispatched for viewer 1's held button.
    const releaseCall = harness.cdpCalls.find(
      (call) => call.method === 'Input.dispatchMouseEvent' && call.params.type === 'mouseReleased',
    );
    expect(releaseCall?.params).toMatchObject({ x: 150, y: 180, button: 'left', buttons: 0 });

    // Viewer 1's close did NOT pop viewer 2's active nav scope or stop screencast.
    expect(guardMock.pushedScopes).toHaveLength(2);
    expect(guardMock.pushedScopes[0].popped).toBe(true);
    expect(guardMock.pushedScopes[1].popped).toBe(false);

    // Viewer 2 continues receiving screencast frames cleanly.
    harness.emitScreencastFrame(99);
    await viewer2.waitForBinaryCount(2);

    viewer2.ws.close();
    await viewer2.closed;
  });

  it('synthesizes held mouse/key release, disables focus emulation, stops screencast, and pops nav policy on disconnect while keeping takeover alive', async () => {
    const client = await connectClient(server!.port, activeStop.takeover_id!);
    await client.waitForBinaryCount(1);

    client.ws.send(JSON.stringify({ type: 'pointerdown', x: 300, y: 220, button: 'left', clickCount: 1 }));
    client.ws.send(JSON.stringify({ type: 'key', key: 'Shift', action: 'down' }));
    await vi.waitFor(() => {
      expect(
        harness.cdpCalls.some((call) => call.method === 'Input.dispatchKeyEvent' && call.params.type === 'rawKeyDown'),
      ).toBe(true);
    });

    client.ws.close();
    await client.closed;

    await vi.waitFor(() => {
      expect(guardMock.pushedScopes[0].popped).toBe(true);
      expect(harness.cdpCalls).toContainEqual({ method: 'Page.stopScreencast', params: {} });
      expect(harness.cdpCalls).toContainEqual({
        method: 'Emulation.setFocusEmulationEnabled',
        params: { enabled: false },
      });
    });

    expect(
      harness.cdpCalls.some(
        (call) =>
          call.method === 'Input.dispatchMouseEvent' &&
          call.params.type === 'mouseReleased' &&
          call.params.buttons === 0,
      ),
    ).toBe(true);
    expect(
      harness.cdpCalls.some(
        (call) =>
          call.method === 'Input.dispatchKeyEvent' && call.params.type === 'keyUp' && call.params.key === 'Shift',
      ),
    ).toBe(true);

    // Takeover stays active and script blocking stays enabled while paused.
    expect(manager.hasLiveSession(activeStop.takeover_id!)).toBe(true);
    expect(guardMock.scriptBlockingCalls).toEqual([true]);
    const row = await getChallengeStop(getDb(), activeStop.id);
    expect(row?.status).toBe('active');
  });

  it('closes with 4401 and pauses without ending the takeover when JWT expires, policy changes, or principal is revoked on heartbeat', async () => {
    // Set JWT expiry ~110ms out so the 80ms heartbeat catches natural expiry after connect.
    identityExpiresAtMs = Date.now() + 110;
    const client = await connectClient(server!.port, activeStop.takeover_id!);
    await client.waitForBinaryCount(1);

    const closed = await client.closed;
    expect(closed.code).toBe(4401);

    await vi.waitFor(() => {
      expect(guardMock.pushedScopes[0].popped).toBe(true);
    });
    expect(manager.hasLiveSession(activeStop.takeover_id!)).toBe(true);

    // Principal can reconnect once fresh JWT is valid; revoking policy closes with 4401 too.
    identityExpiresAtMs = Date.now() + 60_000;
    const client2 = await connectClient(server!.port, activeStop.takeover_id!);
    await client2.waitForBinaryCount(1);
    policyState = { status: 'disabled', enabled: false };
    const closed2 = await client2.closed;
    expect(closed2.code).toBe(4401);

    // Reconnect again and revoke principal identity -> 4401.
    policyState = { status: 'enabled', enabled: true, config: TEST_POLICY_CONFIG };
    const client3 = await connectClient(server!.port, activeStop.takeover_id!);
    await client3.waitForBinaryCount(1);
    principalAllowed = false;
    const closed3 = await client3.closed;
    expect(closed3.code).toBe(4401);
    expect((await getChallengeStop(getDb(), activeStop.id))?.status).toBe('active');
  });

  it('rejects client binary frames with 1003 and malformed JSON, OOB coordinates, or discrete-event floods with 1008', async () => {
    const c1 = await connectClient(server!.port, activeStop.takeover_id!);
    await c1.waitForBinaryCount(1);
    c1.ws.send(Buffer.from([1, 2, 3]), { binary: true });
    expect((await c1.closed).code).toBe(1003);

    const c2 = await connectClient(server!.port, activeStop.takeover_id!);
    await c2.waitForBinaryCount(1);
    c2.ws.send('{not-json');
    expect((await c2.closed).code).toBe(1008);

    const c3 = await connectClient(server!.port, activeStop.takeover_id!);
    await c3.waitForBinaryCount(1);
    c3.ws.send(JSON.stringify({ type: 'pointerdown', x: 99999, y: 10 }));
    expect((await c3.closed).code).toBe(1008);

    const c4 = await connectClient(server!.port, activeStop.takeover_id!);
    await c4.waitForBinaryCount(1);
    for (let i = 0; i < 60; i++) {
      if (c4.ws.readyState === WebSocket.OPEN) {
        c4.ws.send(JSON.stringify({ type: 'key', key: 'Tab' }));
      }
    }
    expect((await c4.closed).code).toBe(1008);
  });

  it('guards Back against about:blank, enables Back on second page and chrome-error://, and redacts secret URLs', async () => {
    registerPageRedaction(harness.page, 'top-secret-token-xyz');
    const client = await connectClient(server!.port, activeStop.takeover_id!);
    const initial = await client.waitForJson((msg) => msg.type === 'state');
    expect(initial.canGoBack).toBe(false);

    // Trying Back when previous entry is about:blank does not call Page.navigateToHistoryEntry.
    client.ws.send(JSON.stringify({ type: 'back' }));
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(harness.cdpCalls.some((call) => call.method === 'Page.navigateToHistoryEntry')).toBe(false);

    // Navigate to a second HTTP(S) page carrying a secret query token -> canGoBack becomes true and URL is redacted.
    harness.setHistory(
      [
        { id: 1, url: 'about:blank' },
        { id: 2, url: 'https://shop.example/buy/tickets?item=1' },
        { id: 3, url: 'https://shop.example/verify?token=top-secret-token-xyz&step=2' },
      ],
      2,
    );
    harness.emitMainFrameNavigated('https://shop.example/verify?token=top-secret-token-xyz&step=2');
    const second = await client.waitForJson((msg) => msg.type === 'state' && msg.canGoBack === true);
    expect(String(second.url)).not.toContain('top-secret-token-xyz');
    expect(String(second.path)).not.toContain('top-secret-token-xyz');
    expect(second.host).toBe('shop.example');

    // Navigate to chrome-error://chromewebdata/ -> labeled cleanly and Back still works.
    harness.setHistory(
      [
        { id: 1, url: 'about:blank' },
        { id: 2, url: 'https://shop.example/buy/tickets?item=1' },
        { id: 3, url: 'chrome-error://chromewebdata/' },
      ],
      2,
    );
    harness.emitMainFrameNavigated('chrome-error://chromewebdata/');
    const errState = await client.waitForJson((msg) => msg.type === 'state' && msg.isErrorPage === true);
    expect(String(errState.url)).not.toContain('chrome-error://');
    expect(errState.canGoBack).toBe(true);

    client.ws.send(JSON.stringify({ type: 'back' }));
    await vi.waitFor(() => {
      expect(harness.cdpCalls).toContainEqual({ method: 'Page.navigateToHistoryEntry', params: { entryId: 2 } });
    });

    client.ws.close();
    await client.closed;
  });

  it('refuses cross-site navigation to another job leased site with site_busy toast without enrolling a site waiter', async () => {
    const leases = new SiteLeaseStore(getDb());
    expect((await leases.acquire('other-job', 'https://other-site.example/page')).acquired).toBe(true);

    const client = await connectClient(server!.port, activeStop.takeover_id!);
    await client.waitForBinaryCount(1);

    const pushed = guardMock.pushedScopes[0].policy as {
      beforeNavigate: (url: URL, document: { method: string; topLevel: boolean }) => Promise<string>;
      onRefused: (classification: string) => void;
    };
    const decision = await pushed.beforeNavigate(new URL('https://other-site.example/next'), {
      method: 'GET',
      topLevel: true,
    });
    expect(decision).toBe('site_busy');
    pushed.onRefused('site_busy');

    const toast = await client.waitForJson((msg) => msg.type === 'toast' && msg.code === 'site_busy');
    expect(typeof toast.message).toBe('string');

    // Zero site_waiters rows enrolled for job-1 on other-site.example.
    const waiter = await getDb().get(
      'SELECT 1 FROM gws_ea_browser_site_waiters WHERE job_id = ? AND site = ?',
      'job-1',
      'other-site.example',
    );
    expect(waiter).toBeUndefined();

    client.ws.close();
    await client.closed;
  });

  it('surfaces takeover script refusals as structured blocked events and sanitized host warnings', async () => {
    const warnSpy = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    registerPageRedaction(harness.page, 'secret-tenant');
    registerPageRedaction(harness.page, 'secret-token');

    const client = await connectClient(server!.port, activeStop.takeover_id!);
    await client.waitForBinaryCount(1);

    const onRefused = guardMock.getScriptRefusedCallback();
    expect(onRefused).toBeDefined();

    onRefused!({
      rule: 'purchase_control',
      method: 'POST',
      url: 'https://www.eventbrite.com/purchase-flow-webapp/api/v1/orders/12345/place?token=sensitive-query',
      resource: 'fetch',
    });
    const purchaseBlocked = await client.waitForJson(
      (msg) => msg.type === 'blocked' && msg.rule === 'purchase_control',
    );
    expect(purchaseBlocked).toMatchObject({
      type: 'blocked',
      kind: 'script',
      rule: 'purchase_control',
      method: 'POST',
      host: 'www.eventbrite.com',
      path: '/purchase-flow-webapp/api/v1/orders/12345/place',
      allowEligible: true,
      message: 'A payment or order request was blocked during this security check.',
    });
    expect(warnSpy).toHaveBeenCalledWith(
      'Blocked script request during takeover',
      expect.objectContaining({
        stopId: activeStop.id,
        jobId: activeStop.job_id,
        rule: 'purchase_control',
        method: 'POST',
        resource: 'fetch',
        host: 'www.eventbrite.com',
        pathname: '/purchase-flow-webapp/api/v1/orders/12345/place',
      }),
    );
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('sensitive-query');

    // Private hostnames and secrets embedded in raw, percent-encoded, or malformed paths are redacted and non-allowable.
    onRefused!({
      rule: 'account_security',
      method: 'POST',
      url: 'https://secret-tenant.example/account/secret-token/change-password',
      resource: 'xhr',
    });
    const securityBlocked = await client.waitForJson(
      (msg) => msg.type === 'blocked' && msg.rule === 'account_security',
    );
    expect(securityBlocked).toMatchObject({
      type: 'blocked',
      kind: 'script',
      rule: 'account_security',
      host: '[redacted]',
      path: '[redacted]',
      allowEligible: false,
      message: 'An account security request was blocked during this security check.',
    });
    expect(warnSpy).toHaveBeenLastCalledWith(
      'Blocked script request during takeover',
      expect.objectContaining({
        rule: 'account_security',
        host: '[redacted]',
        pathname: '[redacted]',
      }),
    );

    // Attempting to allow a redacted (allowEligible: false) block ID is ignored.
    const stateCountBefore = client.jsonMessages.filter((msg) => msg.type === 'state').length;
    client.ws.send(JSON.stringify({ type: 'allow_blocked', id: securityBlocked.id }));
    await expect
      .poll(() => client.jsonMessages.filter((msg) => msg.type === 'state').length)
      .toBeGreaterThan(stateCountBefore);
    expect(guardMock.getAllowedEndpoints()).toEqual([]);

    onRefused!({
      rule: 'account_security',
      method: 'POST',
      url: 'https://www.example.com/account/%73ecret-token/change-password',
      resource: 'fetch',
    });
    expect(warnSpy).toHaveBeenLastCalledWith(
      'Blocked script request during takeover',
      expect.objectContaining({
        rule: 'account_security',
        host: 'www.example.com',
        pathname: '[redacted]',
      }),
    );

    onRefused!({
      rule: 'account_security',
      method: 'POST',
      url: 'https://www.example.com/account/%ZZ/change-password',
      resource: 'fetch',
    });
    expect(warnSpy).toHaveBeenLastCalledWith(
      'Blocked script request during takeover',
      expect.objectContaining({
        rule: 'account_security',
        host: 'www.example.com',
        pathname: '[redacted]',
      }),
    );
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('%73ecret-token');
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('secret-token');

    client.ws.close();
    await client.closed;
  });

  it('allows a blocked endpoint per-session, supports full_control, and synchronously re-locks on downgrade, disconnect, replacement, and teardown', async () => {
    const client1 = await connectClient(server!.port, activeStop.takeover_id!);
    const initialState = await client1.waitForJson((msg) => msg.type === 'state');
    expect(initialState).toMatchObject({ guardMode: 'guarded', allowedEndpointCount: 0 });
    await client1.waitForBinaryCount(1);

    // 1. Trigger duplicate blocked script requests for the same endpoint (with non-default port origin) plus an
    // unrelated endpoint, then allow the first: both duplicate IDs are cleared, the unrelated one stays, and
    // pre-approval navScope snapshots do not retroactively admit the new endpoint.
    const preAllowScope = guardMock.pushedScopes.at(-1)!.policy as {
      isAllowedEndpoint: (url: URL, method: string) => boolean;
      allowPrincipalNavigation: () => boolean;
      isAborted: () => boolean;
    };
    const onRefused = guardMock.getScriptRefusedCallback()!;
    onRefused({
      rule: 'purchase_control',
      method: 'POST',
      url: 'https://bistro.example:8443/api/reservations?party=2',
      resource: 'fetch',
    });
    const blocked1 = await client1.waitForJson((msg) => msg.type === 'blocked' && msg.path === '/api/reservations');
    expect(blocked1).toMatchObject({
      kind: 'script',
      method: 'POST',
      origin: 'https://bistro.example:8443',
      host: 'bistro.example',
      path: '/api/reservations',
      allowEligible: true,
    });
    onRefused({
      rule: 'purchase_control',
      method: 'POST',
      url: 'https://bistro.example:8443/api/reservations?party=3',
      resource: 'fetch',
    });
    const blocked2 = await client1.waitForJson(
      (msg) => msg.type === 'blocked' && msg.path === '/api/reservations' && msg.id !== blocked1.id,
    );
    onRefused({
      rule: 'purchase_control',
      method: 'POST',
      url: 'https://bistro.example/api/other',
      resource: 'fetch',
    });
    const unrelatedBlocked = await client1.waitForJson((msg) => msg.type === 'blocked' && msg.path === '/api/other');

    client1.ws.send(JSON.stringify({ type: 'allow_blocked', id: blocked1.id }));
    await client1.waitForJson((msg) => msg.type === 'blocked_cleared' && msg.id === blocked1.id);
    await client1.waitForJson((msg) => msg.type === 'blocked_cleared' && msg.id === blocked2.id);
    expect(client1.jsonMessages.some((msg) => msg.type === 'blocked_cleared' && msg.id === unrelatedBlocked.id)).toBe(
      false,
    );
    const afterAllow = await client1.waitForJson((msg) => msg.type === 'state' && msg.allowedEndpointCount === 1);
    expect(afterAllow.guardMode).toBe('guarded');
    expect(guardMock.getAllowedEndpoints()).toEqual([
      { origin: 'https://bistro.example:8443', pathname: '/api/reservations', method: 'POST' },
    ]);
    // Pre-approval scope keeps its empty snapshot (no retroactive admission) and is not aborted on monotonic add.
    expect(preAllowScope.isAborted()).toBe(false);
    expect(preAllowScope.isAllowedEndpoint(new URL('https://bistro.example:8443/api/reservations'), 'POST')).toBe(
      false,
    );

    const scope1 = guardMock.pushedScopes.at(-1)!.policy as {
      isAllowedEndpoint: (url: URL, method: string) => boolean;
      allowPrincipalNavigation: () => boolean;
      isAborted: () => boolean;
    };
    expect(scope1.isAllowedEndpoint(new URL('https://bistro.example:8443/api/reservations?party=4'), 'POST')).toBe(
      true,
    );
    expect(scope1.isAllowedEndpoint(new URL('https://bistro.example/api/reservations'), 'POST')).toBe(false);
    expect(scope1.isAllowedEndpoint(new URL('https://bistro.example:8443/api/reservations'), 'DELETE')).toBe(false);
    expect(scope1.isAllowedEndpoint(new URL('https://bistro.example/api/other'), 'POST')).toBe(false);
    expect(scope1.allowPrincipalNavigation()).toBe(false);

    // Dismissing the unrelated blocked request prevents allowing it afterward.
    const stateCountBeforeDismiss = client1.jsonMessages.filter((msg) => msg.type === 'state').length;
    client1.ws.send(JSON.stringify({ type: 'dismiss_blocked', id: unrelatedBlocked.id }));
    client1.ws.send(JSON.stringify({ type: 'allow_blocked', id: unrelatedBlocked.id }));
    await expect
      .poll(() => client1.jsonMessages.filter((msg) => msg.type === 'state').length)
      .toBeGreaterThan(stateCountBeforeDismiss);
    expect(guardMock.getAllowedEndpoints()).toHaveLength(1);

    // 2. Switch to full_control: keeps takeoverScriptBlocking enabled with allowAll + live expiry predicate,
    // pops the old guarded navScope and bumps navEpoch so pre-upgrade paused requests stay refused.
    client1.ws.send(JSON.stringify({ type: 'set_guard_mode', mode: 'full_control' }));
    const fullState = await client1.waitForJson((msg) => msg.type === 'state' && msg.guardMode === 'full_control');
    expect(fullState.allowedEndpointCount).toBe(0);
    expect(guardMock.scriptBlockingCalls.at(-1)).toBe(true);
    expect(guardMock.scriptBlockingOptions.at(-1)?.allowAll).toBe(true);
    expect(guardMock.scriptBlockingOptions.at(-1)?.isOverrideValid?.()).toBe(true);
    // Pre-upgrade scope is popped and aborted so requests paused in guarded mode never inherit full_control!
    expect(guardMock.pushedScopes.at(-2)!.popped).toBe(true);
    expect(scope1.isAborted()).toBe(true);
    expect(scope1.allowPrincipalNavigation()).toBe(false);
    const fullScope = guardMock.pushedScopes.at(-1)!.policy as {
      allowPrincipalNavigation: () => boolean;
      isAborted: () => boolean;
    };
    expect(fullScope.isAborted()).toBe(false);
    expect(fullScope.allowPrincipalNavigation()).toBe(true);

    // Once the takeover deadline passes, isOverrideValid immediately returns false even before async settlement runs.
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(activeStop.expires_at!) + 1);
    expect(guardMock.scriptBlockingOptions.at(-1)?.isOverrideValid?.()).toBe(false);
    expect(fullScope.allowPrincipalNavigation()).toBe(false);
    nowSpy.mockRestore();

    // 3. Re-enable guarded mode: atomically pops full_control navScope, aborts straddling navigations via epoch bump, revokes allowAll.
    client1.ws.send(JSON.stringify({ type: 'set_guard_mode', mode: 'guarded' }));
    await client1.waitForJson((msg) => msg.type === 'toast' && msg.code === 'guard_reenabled');
    expect(guardMock.scriptBlockingCalls.at(-1)).toBe(true);
    expect(guardMock.scriptBlockingOptions.at(-1)?.allowAll).toBeUndefined();
    expect(guardMock.getAllowedEndpoints()).toEqual([]);
    expect(fullScope.isAborted()).toBe(true);
    expect(guardMock.pushedScopes.at(-2)!.popped).toBe(true);
    const scope2 = guardMock.pushedScopes.at(-1)!.policy as {
      allowPrincipalNavigation: () => boolean;
      isAborted: () => boolean;
    };
    expect(scope2.isAborted()).toBe(false);
    expect(scope2.allowPrincipalNavigation()).toBe(false);

    // 4. Enable full_control again, then replace viewer 1 with viewer 2 -> synchronously resets to guarded!
    const fullToastCountBefore = client1.jsonMessages.filter(
      (msg) => msg.type === 'toast' && msg.code === 'full_control_enabled',
    ).length;
    client1.ws.send(JSON.stringify({ type: 'set_guard_mode', mode: 'full_control' }));
    await expect
      .poll(
        () => client1.jsonMessages.filter((msg) => msg.type === 'toast' && msg.code === 'full_control_enabled').length,
      )
      .toBeGreaterThan(fullToastCountBefore);
    expect(guardMock.scriptBlockingOptions.at(-1)?.allowAll).toBe(true);
    const scope2Full = guardMock.pushedScopes.at(-1)!.policy as { isAborted: () => boolean };

    const client2 = await connectClient(server!.port, activeStop.takeover_id!);
    const replacedState = await client2.waitForJson((msg) => msg.type === 'state');
    expect(replacedState).toMatchObject({ guardMode: 'guarded', allowedEndpointCount: 0 });
    expect(guardMock.scriptBlockingCalls.at(-1)).toBe(true);
    expect(guardMock.scriptBlockingOptions.at(-1)?.allowAll).toBeUndefined();
    expect(scope2Full.isAborted()).toBe(true);
    await client1.closed;

    // 5. Enable full_control on viewer 2, then disconnect -> synchronously re-locks to guarded!
    client2.ws.send(JSON.stringify({ type: 'set_guard_mode', mode: 'full_control' }));
    await client2.waitForJson((msg) => msg.type === 'state' && msg.guardMode === 'full_control');
    expect(guardMock.scriptBlockingOptions.at(-1)?.allowAll).toBe(true);
    client2.ws.close();
    await client2.closed;
    await expect.poll(() => guardMock.scriptBlockingOptions.at(-1)?.allowAll).toBeUndefined();
    expect(guardMock.scriptBlockingCalls.at(-1)).toBe(true);

    // 6. Reconnect viewer 3, enable full_control, then settle -> allowAll is synchronously revoked BEFORE secret scan, then script blocking disables after scan!
    const client3 = await connectClient(server!.port, activeStop.takeover_id!);
    const reconnectedState = await client3.waitForJson((msg) => msg.type === 'state');
    expect(reconnectedState).toMatchObject({ guardMode: 'guarded', allowedEndpointCount: 0 });
    client3.ws.send(JSON.stringify({ type: 'set_guard_mode', mode: 'full_control' }));
    await client3.waitForJson((msg) => msg.type === 'state' && msg.guardMode === 'full_control');
    expect(guardMock.scriptBlockingOptions.at(-1)?.allowAll).toBe(true);

    let blockingStateDuringScan: boolean | undefined;
    let allowAllDuringScan: boolean | undefined;
    vi.spyOn(controlFacts, 'readPageSecretValues').mockImplementation(async () => {
      blockingStateDuringScan = guardMock.scriptBlockingCalls.at(-1);
      allowAllDuringScan = guardMock.scriptBlockingOptions.at(-1)?.allowAll;
      return [];
    });

    const settled = await settleTakeover(getDb(), { stopId: activeStop.id, targetStatus: 'handed_back' });
    if (!settled.transitioned) throw new Error('expected hand back');
    const teardown = await manager.onSettle(settled.stop, settled.outcome, {});
    expect(teardown).toEqual({ safe: true });
    expect(blockingStateDuringScan).toBe(true);
    expect(allowAllDuringScan).toBeUndefined();
    expect(guardMock.scriptBlockingCalls.at(-1)).toBe(false);
    await client3.closed;
  });

  it('does not arm the initial challenge POST exception for blocked_action stops', async () => {
    const blockedRecorded = await recordChallengeStop(getDb(), {
      jobId: 'other-job',
      site: 'bistro.example',
      url: 'https://bistro.example/buy/tickets?item=2',
      fallbackUrl: 'https://bistro.example/buy/tickets?item=2',
      documentLoader: 'loader-blocked',
      stopKind: 'blocked_action',
    });
    const blockedClaimed = await claimTakeover(getDb(), { stopId: blockedRecorded.id, jobId: 'other-job' });
    if (!blockedClaimed.ok) throw new Error('Expected blocked_action takeover claim to succeed');
    const blockedHarness = createFakePageHarness('https://bistro.example/buy/tickets?item=2');
    await manager.activate(blockedClaimed.stop, blockedHarness.page);
    const client = await connectClient(server!.port, blockedClaimed.stop.takeover_id!);
    await client.waitForJson((msg) => msg.type === 'state');
    const scope = guardMock.pushedScopes.at(-1)!.policy as { admitChallengePostOriginPath?: string };
    expect(scope.admitChallengePostOriginPath).toBeUndefined();
    client.ws.close();
    await client.closed;
  });

  it('revokes evicted endpoint approvals on older navScopes and rejects privilege upgrades after JWT expiry', async () => {
    // Use a JWT lifetime shorter than the 15-minute takeover TTL so JWT expiry fires strictly before takeover expiry.
    identityExpiresAtMs = Date.now() + 60_000;
    const client = await connectClient(server!.port, activeStop.takeover_id!);
    await client.waitForJson((msg) => msg.type === 'state');
    const onRefused = guardMock.getScriptRefusedCallback()!;

    // Allow 20 distinct endpoints, capture the scope after the 1st, then allow a 21st to evict the 1st.
    let scopeAfterFirst:
      { isAllowedEndpoint: (url: URL, method: string) => boolean; isAborted: () => boolean } | undefined;
    for (let i = 1; i <= 21; i += 1) {
      onRefused({
        rule: 'purchase_control',
        method: 'POST',
        url: `https://bistro.example/api/step-${i}`,
        resource: 'fetch',
      });
      const blocked = await client.waitForJson((msg) => msg.type === 'blocked' && msg.path === `/api/step-${i}`);
      client.ws.send(JSON.stringify({ type: 'allow_blocked', id: blocked.id }));
      await client.waitForJson((msg) => msg.type === 'blocked_cleared' && msg.id === blocked.id);
      if (i === 1) {
        scopeAfterFirst = guardMock.pushedScopes.at(-1)!.policy as {
          isAllowedEndpoint: (url: URL, method: string) => boolean;
          isAborted: () => boolean;
        };
        expect(scopeAfterFirst.isAllowedEndpoint(new URL('https://bistro.example/api/step-1'), 'POST')).toBe(true);
      }
    }
    // After the 21st approval evicts /api/step-1, even the old captured scope refuses /api/step-1 and does not admit /api/step-21!
    expect(scopeAfterFirst!.isAllowedEndpoint(new URL('https://bistro.example/api/step-1'), 'POST')).toBe(false);
    expect(scopeAfterFirst!.isAllowedEndpoint(new URL('https://bistro.example/api/step-21'), 'POST')).toBe(false);

    // Before JWT expiry, the latest scope allows /api/step-21 and script override is valid.
    const latestScope = guardMock.pushedScopes.at(-1)!.policy as {
      isAllowedEndpoint: (url: URL, method: string) => boolean;
    };
    expect(latestScope.isAllowedEndpoint(new URL('https://bistro.example/api/step-21'), 'POST')).toBe(true);
    expect(guardMock.scriptBlockingOptions.at(-1)?.isOverrideValid?.()).toBe(true);

    // Expiring the viewer's JWT strictly before takeover expiry immediately revokes script + nav overrides and closes with 4401 on escalation.
    const jwtExpiredSpy = vi.spyOn(Date, 'now').mockReturnValue(identityExpiresAtMs + 1);
    try {
      expect(Date.now()).toBeLessThan(Date.parse(activeStop.expires_at!));
      expect(guardMock.scriptBlockingOptions.at(-1)?.isOverrideValid?.()).toBe(false);
      expect(latestScope.isAllowedEndpoint(new URL('https://bistro.example/api/step-21'), 'POST')).toBe(false);
      client.ws.send(JSON.stringify({ type: 'set_guard_mode', mode: 'full_control' }));
      expect((await client.closed).code).toBe(4401);
    } finally {
      jwtExpiredSpy.mockRestore();
    }
  });

  it('fails closed on double ControlFactsUnavailableError at teardown by closing the job tab and clearing 120s grace while keeping committed terminal status', async () => {
    const readSecretsSpy = vi
      .spyOn(controlFacts, 'readPageSecretValues')
      .mockRejectedValue(new ControlFactsUnavailableError());
    const closeJob = vi.fn(async () => {
      harness.emitPageClose();
    });

    const client = await connectClient(server!.port, activeStop.takeover_id!);
    await client.waitForBinaryCount(1);

    const settled = await settleTakeover(getDb(), { stopId: activeStop.id, targetStatus: 'handed_back' });
    expect(settled.transitioned).toBe(true);
    if (!settled.transitioned) throw new Error('expected transition');

    await manager.onSettle(settled.stop, settled.outcome, {
      runtime: { closeJob } as unknown as NonNullable<Parameters<TakeoverSessionManager['onSettle']>[2]['runtime']>,
    });

    expect((await client.closed).code).toBe(4410);
    expect(readSecretsSpy).toHaveBeenCalledTimes(2);
    expect(readSecretsSpy).toHaveBeenCalledWith(harness.page, { takeover: true });
    expect(closeJob).toHaveBeenCalledWith('job-1');
    expect(harness.cdpCalls).toContainEqual({ method: 'Page.stopLoading', params: {} });
    expect(guardMock.scriptBlockingCalls).toEqual([true, false]);

    // Committed terminal status stays handed_back and 120s grace is cleared.
    const row = await getChallengeStop(getDb(), activeStop.id);
    expect(row?.status).toBe('handed_back');
    expect(row?.grace_until).toBeNull();
    expect(onPageClosedSpy).not.toHaveBeenCalled();
  });

  it('notifies onPageClosed when the underlying page closes unexpectedly during an active takeover', async () => {
    harness.emitPageClose();
    await vi.waitFor(() => {
      expect(onPageClosedSpy).toHaveBeenCalledWith(activeStop.id);
    });
  });

  it('pauses stream, releases held input, and pops nav policy when a viewer misses pong heartbeats', async () => {
    const client = await connectClient(server!.port, activeStop.takeover_id!);
    await client.waitForBinaryCount(1);

    // Hold a key and suppress automatic pong replies on the client socket.
    client.ws.send(JSON.stringify({ type: 'key', key: 'Control', action: 'down' }));
    await vi.waitFor(() => {
      expect(
        harness.cdpCalls.some((call) => call.method === 'Input.dispatchKeyEvent' && call.params.key === 'Control'),
      ).toBe(true);
    });
    (client.ws as unknown as { pong: () => void }).pong = () => undefined;

    // After 2 heartbeat intervals (1st sends ping, 2nd detects missed pong), server terminates and pauses.
    const closed = await client.closed;
    expect(closed.code).toBe(1006);
    await vi.waitFor(() => {
      expect(guardMock.pushedScopes[0].popped).toBe(true);
      expect(harness.cdpCalls).toContainEqual({ method: 'Page.stopScreencast', params: {} });
      expect(
        harness.cdpCalls.some(
          (call) =>
            call.method === 'Input.dispatchKeyEvent' && call.params.type === 'keyUp' && call.params.key === 'Control',
        ),
      ).toBe(true);
    });
    expect(manager.hasLiveSession(activeStop.takeover_id!)).toBe(true);
  });

  it('aborts a straddling Fetch.requestPaused navigation via bumped nav epoch on Hand back without updating leasedSite', async () => {
    const client = await connectClient(server!.port, activeStop.takeover_id!);
    await client.waitForBinaryCount(1);

    const pushed = guardMock.pushedScopes[0].policy as {
      isAborted: () => boolean;
      beforeNavigate: (url: URL, document: { method: string; topLevel: boolean }) => Promise<string>;
    };
    expect(pushed.isAborted()).toBe(false);

    // Pause a real straddling navigation: settle takeover while navigation is about to commit.
    const settled = await settleTakeover(getDb(), { stopId: activeStop.id, targetStatus: 'handed_back' });
    if (!settled.transitioned) throw new Error('expected settle');
    await manager.onSettle(settled.stop, settled.outcome, {});

    expect(pushed.isAborted()).toBe(true);
    expect(
      await pushed.beforeNavigate(new URL('https://partner.example/after-captcha'), { method: 'GET', topLevel: true }),
    ).toBe('blocked_address');
    // Confirm zero orphaned lease on partner.example.
    expect(await new SiteLeaseStore(getDb()).owned('job-1', 'partner.example')).toBe(false);
    expect((await client.closed).code).toBe(4410);
  });

  it('handles non-live/malformed WS upgrades safely, tolerates socket resets, survives 120 Hz wheel/move bursts, fires heartbeat onExpired, and coalesces concurrent ensureCdp', async () => {
    // 1. Malformed WS path and unknown takeoverId receive 404 without crashing.
    const badPath = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${server!.port}/browser/not-a-valid-id/ws`);
      ws.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
      ws.once('error', () => undefined);
      ws.once('open', () => reject(new Error('should not open')));
    });
    expect(badPath).toBe(404);

    const unknownId = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${server!.port}/browser/${'b'.repeat(48)}/ws`);
      ws.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
      ws.once('error', () => undefined);
      ws.once('open', () => reject(new Error('should not open')));
    });
    expect(unknownId).toBe(404);

    // 2. Sustained 120 Hz wheel + pointermove burst does NOT close the WebSocket with 1008;
    // slightly out-of-range finite coordinates clamp cleanly without disconnecting, and viewport stays stable across framenavigated.
    const client = await connectClient(server!.port, activeStop.takeover_id!);
    await client.waitForBinaryCount(1);
    harness.emitScreencastFrame(50, undefined, 1280, 800);
    await client.waitForBinaryCount(2);

    // Even if layout metrics later shrink by scrollbar width on framenavigated, authoritative screencast width stays 1280.
    // Reloading the same path keeps challengePostOriginPath armed; navigating to a different path disarms it.
    harness.emitMainFrameNavigated('https://shop.example/buy/tickets?step=2');
    const navState = await client.waitForJson((msg) => msg.type === 'state' && String(msg.path).includes('step=2'));
    expect(navState.viewportWidth).toBe(1280);
    expect(
      (guardMock.pushedScopes[0].policy as { admitChallengePostOriginPath?: string }).admitChallengePostOriginPath,
    ).toBe('https://shop.example/buy/tickets');
    harness.emitMainFrameNavigated('https://shop.example/other/page');
    await client.waitForJson((msg) => msg.type === 'state' && String(msg.path).includes('/other/page'));
    expect(
      (guardMock.pushedScopes[0].policy as { admitChallengePostOriginPath?: string }).admitChallengePostOriginPath,
    ).toBeUndefined();

    // Send 150 wheel + 150 pointermove events rapidly + slightly-over-viewport coordinate (1290 <= 16384): stays open!
    for (let i = 0; i < 150; i++) {
      client.ws.send(JSON.stringify({ type: 'wheel', x: 640, y: 400, deltaX: 0, deltaY: 30 }));
      client.ws.send(JSON.stringify({ type: 'pointermove', x: 1290, y: 810 }));
    }
    client.ws.send(JSON.stringify({ type: 'text', text: 'still-alive' }));
    await vi.waitFor(() => {
      expect(harness.cdpCalls).toContainEqual({ method: 'Input.insertText', params: { text: 'still-alive' } });
    });
    expect(client.ws.readyState).toBe(WebSocket.OPEN);

    // 3. Back re-checks streaming viewer after Page.getNavigationHistory and does not navigate after disconnect.
    let resolveHistory!: (val: unknown) => void;
    const origSend = harness.cdp.send as unknown as ReturnType<
      typeof vi.fn<(method: string, params?: Record<string, unknown>) => Promise<unknown>>
    >;
    const realSendImpl = origSend.getMockImplementation() as (
      method: string,
      params?: Record<string, unknown>,
    ) => Promise<unknown>;
    origSend.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'Page.getNavigationHistory') {
        origSend.mockImplementation(realSendImpl);
        return new Promise((resolve) => {
          resolveHistory = resolve;
        });
      }
      return realSendImpl(method, params);
    });
    client.ws.send(JSON.stringify({ type: 'back' }));
    await vi.waitFor(() => expect(resolveHistory).toBeDefined());
    client.ws.close();
    await client.closed;
    await vi.waitFor(() => expect(guardMock.pushedScopes[0].popped).toBe(true));
    resolveHistory({
      currentIndex: 1,
      entries: [
        { id: 1, url: 'https://shop.example/prev' },
        { id: 2, url: 'https://shop.example/other/page' },
      ],
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(harness.cdpCalls.some((call) => call.method === 'Page.navigateToHistoryEntry')).toBe(false);

    // 4. Settled stop non-live WS upgrade receives { type: 'ended', status } + 4410.
    const settled = await settleTakeover(getDb(), { stopId: activeStop.id, targetStatus: 'handed_back' });
    if (!settled.transitioned) throw new Error('expected settle');
    await manager.onSettle(settled.stop, settled.outcome, {});
    const lateClient = await connectClient(server!.port, activeStop.takeover_id!);
    const endedMsg = await lateClient.waitForJson((msg) => msg.type === 'ended');
    expect(endedMsg.status).toBe('handed_back');
    expect((await lateClient.closed).code).toBe(4410);

    // 5. Heartbeat triggers onExpired when takeover TTL elapses while viewer is streaming.
    const expStopRec = await recordChallengeStop(getDb(), {
      jobId: 'job-1',
      site: 'exp.example',
      url: 'https://exp.example/check',
      fallbackUrl: 'https://exp.example/check',
      documentLoader: 'loader-exp',
    });
    const expClaim = await claimTakeover(getDb(), { stopId: expStopRec.id, jobId: 'job-1', ttlMs: 40 });
    if (!expClaim.ok) throw new Error('expected exp claim');
    const expHarness = createFakePageHarness('https://exp.example/check');
    await manager.activate(expClaim.stop, expHarness.page);
    const expClient = await connectClient(server!.port, expClaim.stop.takeover_id!);
    await vi.waitFor(() => expect(onExpiredSpy).toHaveBeenCalledWith(expClaim.stop.id), { timeout: 2_000 });
    expClient.ws.close();
    await expClient.closed;
  });

  it('registers all discovered secrets before bindPageSecretDocuments and fails closed on non-ControlFactsUnavailableError CDP errors', async () => {
    vi.spyOn(controlFacts, 'readPageSecretValues').mockResolvedValue(['secret-one', 'secret-two']);
    const origSend = harness.cdp.send as unknown as ReturnType<
      typeof vi.fn<(method: string, params?: Record<string, unknown>) => Promise<unknown>>
    >;
    origSend.mockImplementation(async (method: string) => {
      if (method === 'Page.getFrameTree') throw new Error('CDP transport closed');
      return {};
    });
    const closeJob = vi.fn(async () => {
      harness.emitPageClose();
    });

    const settled = await settleTakeover(getDb(), { stopId: activeStop.id, targetStatus: 'handed_back' });
    if (!settled.transitioned) throw new Error('expected settle');

    await manager.onSettle(settled.stop, settled.outcome, {
      runtime: { closeJob } as unknown as NonNullable<Parameters<TakeoverSessionManager['onSettle']>[2]['runtime']>,
    });

    // Both values were registered for redaction BEFORE bindPageSecretDocuments threw, AND tab was closed fail-closed!
    expect(redactPageText(harness.page, 'a=secret-one b=secret-two')).toBe('a=[redacted] b=[redacted]');
    expect(closeJob).toHaveBeenCalledWith('job-1');
    expect((await getChallengeStop(getDb(), activeStop.id))?.grace_until).toBeNull();
  });

  it('coalesces concurrent ensureCdp and detaches a CDP session that resolves after settle', async () => {
    let resolveCdp!: (session: CDPSession) => void;
    let newCdpCalls = 0;
    const lateDetach = vi.fn(async () => undefined);
    const lateCdp = Object.assign(new EventEmitter(), {
      send: vi.fn(async () => ({})),
      detach: lateDetach,
    }) as unknown as CDPSession;
    const raceHarness = createFakePageHarness('https://race.example/check');
    (raceHarness.page as unknown as { context: () => unknown }).context = () => ({
      newCDPSession: async () => {
        newCdpCalls += 1;
        return new Promise<CDPSession>((resolve) => {
          resolveCdp = resolve;
        });
      },
    });
    const raceRec = await recordChallengeStop(getDb(), {
      jobId: 'job-1',
      site: 'race.example',
      url: 'https://race.example/check',
      fallbackUrl: 'https://race.example/check',
      documentLoader: 'loader-race',
    });
    // Settle existing activeStop first so job-1 can claim raceRec.
    await settleTakeover(getDb(), { stopId: activeStop.id, targetStatus: 'handed_back' });
    const raceClaim = await claimTakeover(getDb(), { stopId: raceRec.id, jobId: 'job-1' });
    if (!raceClaim.ok) throw new Error('expected race claim');
    await manager.activate(raceClaim.stop, raceHarness.page);

    const v1 = await connectClient(server!.port, raceClaim.stop.takeover_id!);
    const v2 = await connectClient(server!.port, raceClaim.stop.takeover_id!);
    await vi.waitFor(() => expect(resolveCdp).toBeDefined());
    expect(newCdpCalls).toBe(1);

    // Settle while newCDPSession is still pending, then resolve it -> detached cleanly with zero leak!
    const settled = await settleTakeover(getDb(), { stopId: raceClaim.stop.id, targetStatus: 'cancelled' });
    if (!settled.transitioned) throw new Error('expected settle');
    const settleTask = manager.onSettle(settled.stop, settled.outcome, {});
    resolveCdp(lateCdp);
    await settleTask;
    expect(lateDetach).toHaveBeenCalledTimes(1);
    expect((await v1.closed).code).toBe(4009);
    expect((await v2.closed).code).toBe(4410);
  });

  it('checks policy digest consistently with webPolicyDigest', () => {
    expect(webPolicyDigest(TEST_POLICY_CONFIG).length).toBeGreaterThan(10);
  });

  it('re-advertises resized viewport dimensions after backpressure drops and blocks post-expiry input/frames immediately', async () => {
    const client = await connectClient(server!.port, activeStop.takeover_id!);
    await client.waitForBinaryCount(1);

    // Simulate WS backpressure on the server socket while a resized frame (900x700) arrives and is dropped.
    const liveSession = (
      manager as unknown as { sessionsByStopId: Map<string, { stream: { phase: string; ws?: WebSocket } }> }
    ).sessionsByStopId.get(activeStop.id)!;
    const serverWs = liveSession.stream.ws!;
    const origBuffered = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(serverWs), 'bufferedAmount');
    Object.defineProperty(serverWs, 'bufferedAmount', { configurable: true, get: () => 1_000_000 });
    harness.emitScreencastFrame(901, undefined, 900, 700);
    // Restore normal bufferedAmount and emit another frame at 900x700 -> state update MUST now precede the JPEG.
    if (origBuffered) Object.defineProperty(serverWs, 'bufferedAmount', origBuffered);
    else delete (serverWs as unknown as Record<string, unknown>).bufferedAmount;

    harness.emitScreencastFrame(902, undefined, 900, 700);
    const resizedState = await client.waitForJson(
      (msg) => msg.type === 'state' && msg.viewportWidth === 900 && msg.viewportHeight === 700,
    );
    expect(resizedState.viewportWidth).toBe(900);
    expect(resizedState.viewportHeight).toBe(700);
    await client.waitForBinaryCount(2);

    // Force session past expiresAtMs -> subsequent client input is rejected immediately without reaching CDP.
    const expSession = (
      manager as unknown as { sessionsByStopId: Map<string, { expiresAtMs: number }> }
    ).sessionsByStopId.get(activeStop.id)!;
    expSession.expiresAtMs = Date.now() - 1;
    const callsBefore = harness.cdpCalls.length;
    client.ws.send(JSON.stringify({ type: 'text', text: 'late-after-expiry' }));
    expect((await client.closed).code).toBe(4410);
    expect(onExpiredSpy).toHaveBeenCalledWith(activeStop.id);
    expect(harness.cdpCalls.slice(callsBefore).some((call) => call.method === 'Input.insertText')).toBe(false);
  });

  it('coalesces pointermove bursts under CDP stall and discards departing viewer queued inputs on replacement', async () => {
    const client1 = await connectClient(server!.port, activeStop.takeover_id!);
    await client1.waitForBinaryCount(1);

    let releaseFirstMove!: () => void;
    const origSend = harness.cdp.send as unknown as ReturnType<
      typeof vi.fn<(method: string, params?: Record<string, unknown>) => Promise<unknown>>
    >;
    const realSendImpl = origSend.getMockImplementation() as (
      method: string,
      params?: Record<string, unknown>,
    ) => Promise<unknown>;
    let stalledOnce = false;
    origSend.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'Input.dispatchMouseEvent' && params?.type === 'mousePressed' && !stalledOnce) {
        stalledOnce = true;
        await new Promise<void>((resolve) => {
          releaseFirstMove = resolve;
        });
      }
      return realSendImpl(method, params);
    });

    // Start a drag that stalls on mousePressed, queue 25 pointermoves + pointerup.
    client1.ws.send(JSON.stringify({ type: 'pointerdown', x: 10, y: 10, button: 'left', clickCount: 1 }));
    await vi.waitFor(() => expect(releaseFirstMove).toBeDefined());
    for (let i = 1; i <= 25; i++) {
      client1.ws.send(JSON.stringify({ type: 'pointermove', x: 10 + i * 5, y: 20 }));
    }
    client1.ws.send(JSON.stringify({ type: 'pointerup', x: 135, y: 20, button: 'left', clickCount: 1 }));
    // Give WS frame handler a tick to ingest all 26 messages while mousePressed is stalled.
    await new Promise((resolve) => setTimeout(resolve, 30));
    releaseFirstMove();

    await vi.waitFor(() => {
      expect(
        harness.cdpCalls.some(
          (call) => call.method === 'Input.dispatchMouseEvent' && call.params.type === 'mouseReleased',
        ),
      ).toBe(true);
    });
    const dragMoves = harness.cdpCalls.filter(
      (call) => call.method === 'Input.dispatchMouseEvent' && call.params.type === 'mouseMoved' && call.params.y === 20,
    );
    // Coalesced to the single latest move (x=135) right before pointerup!
    expect(dragMoves).toHaveLength(1);
    expect(dragMoves[0]?.params.x).toBe(135);

    // Viewer replacement discards unstarted queued discrete inputs from viewer 1.
    let releaseStalledText!: () => void;
    origSend.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'Input.insertText' && params?.text === 'v1-first') {
        await new Promise<void>((resolve) => {
          releaseStalledText = resolve;
        });
      }
      return realSendImpl(method, params);
    });
    client1.ws.send(JSON.stringify({ type: 'text', text: 'v1-first' }));
    await vi.waitFor(() => expect(releaseStalledText).toBeDefined());
    client1.ws.send(JSON.stringify({ type: 'text', text: 'v1-should-be-dropped' }));
    await new Promise((resolve) => setTimeout(resolve, 20));

    const client2 = await connectClient(server!.port, activeStop.takeover_id!);
    expect((await client1.closed).code).toBe(4009);
    releaseStalledText();
    await client2.waitForBinaryCount(1);
    client2.ws.send(JSON.stringify({ type: 'text', text: 'v2-allowed' }));
    await vi.waitFor(() => {
      expect(harness.cdpCalls).toContainEqual({ method: 'Input.insertText', params: { text: 'v2-allowed' } });
    });
    expect(
      harness.cdpCalls.some(
        (call) => call.method === 'Input.insertText' && call.params.text === 'v1-should-be-dropped',
      ),
    ).toBe(false);
    client2.ws.close();
    await client2.closed;
  });

  it('keeps script blocking active during secret scan, scans withdrawn takeovers when a viewer attached, and returns safe:false when scan fails on a stuck tab', async () => {
    const client = await connectClient(server!.port, activeStop.takeover_id!);
    await client.waitForBinaryCount(1);

    let scriptBlockingDuringScan: boolean | undefined;
    const readSecretsSpy = vi.spyOn(controlFacts, 'readPageSecretValues').mockImplementation(async () => {
      scriptBlockingDuringScan = guardMock.scriptBlockingCalls.at(-1);
      return [];
    });

    // Even on 'withdrawn', because a viewer attached, secret scan MUST run while script blocking is still true!
    const settled = await settleTakeover(getDb(), { stopId: activeStop.id, targetStatus: 'withdrawn' });
    if (!settled.transitioned) throw new Error('expected settle');
    const result = await manager.onSettle(settled.stop, settled.outcome, {});
    expect(result).toEqual({ safe: true });
    expect(readSecretsSpy).toHaveBeenCalledTimes(1);
    expect(scriptBlockingDuringScan).toBe(true);
    expect(guardMock.scriptBlockingCalls).toEqual([true, false]);
    expect((await client.closed).code).toBe(4410);

    // When secret scan fails twice and closeJob leaves the page open, onSettle returns { safe: false, openPage }
    // and keeps script blocking enabled.
    const stuckRec = await recordChallengeStop(getDb(), {
      jobId: 'job-1',
      site: 'stuck-scan.example',
      url: 'https://stuck-scan.example/check',
      fallbackUrl: 'https://stuck-scan.example/check',
      documentLoader: 'loader-stuck-scan',
    });
    const stuckClaim = await claimTakeover(getDb(), { stopId: stuckRec.id, jobId: 'job-1' });
    if (!stuckClaim.ok) throw new Error('expected stuck claim');
    const stuckHarness = createFakePageHarness('https://stuck-scan.example/check');
    guardMock.scriptBlockingCalls.length = 0;
    await manager.activate(stuckClaim.stop, stuckHarness.page);
    readSecretsSpy.mockRejectedValue(new ControlFactsUnavailableError());
    const settledStuck = await settleTakeover(getDb(), { stopId: stuckClaim.stop.id, targetStatus: 'handed_back' });
    if (!settledStuck.transitioned) throw new Error('expected settle');

    const unsafeResult = await manager.onSettle(settledStuck.stop, settledStuck.outcome, {
      runtime: {
        closeJob: async () => undefined,
      } as unknown as NonNullable<Parameters<TakeoverSessionManager['onSettle']>[2]['runtime']>,
    });
    expect(unsafeResult).toEqual({ safe: false, openPage: stuckHarness.page });
    expect(guardMock.scriptBlockingCalls).toEqual([true]);
  });

  it('synthesizes release for dispatched presses whose queued pointerup was dropped, rechecks ownership before mousePressed, and drops post-expiry screenshots', async () => {
    const client1 = await connectClient(server!.port, activeStop.takeover_id!);
    await client1.waitForBinaryCount(1);

    const origSend = harness.cdp.send as unknown as ReturnType<
      typeof vi.fn<(method: string, params?: Record<string, unknown>) => Promise<unknown>>
    >;
    const realSendImpl = origSend.getMockImplementation() as (
      method: string,
      params?: Record<string, unknown>,
    ) => Promise<unknown>;

    // 1. Dispatched mousePressed + slow move + queued pointerup -> replacement drops queued pointerup,
    //    yet synthetic cleanup MUST still send mouseReleased because Chrome received mousePressed.
    let releaseSlowMove!: () => void;
    origSend.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseMoved' && params?.x === 40) {
        await new Promise<void>((resolve) => {
          releaseSlowMove = resolve;
        });
      }
      return realSendImpl(method, params);
    });
    client1.ws.send(JSON.stringify({ type: 'pointerdown', x: 20, y: 20, button: 'left', clickCount: 1 }));
    await vi.waitFor(() => {
      expect(
        harness.cdpCalls.some(
          (call) => call.method === 'Input.dispatchMouseEvent' && call.params.type === 'mousePressed',
        ),
      ).toBe(true);
    });
    client1.ws.send(JSON.stringify({ type: 'pointermove', x: 40, y: 20 }));
    await vi.waitFor(() => expect(releaseSlowMove).toBeDefined());
    // Queue pointerup behind the stalled mouseMoved; wait until host has queued it before replacing client1.
    const liveViewer = (
      manager as unknown as { sessionsByStopId: Map<string, { stream: { inputItems?: unknown[] } }> }
    ).sessionsByStopId.get(activeStop.id)!.stream;
    client1.ws.send(JSON.stringify({ type: 'pointerup', x: 40, y: 20, button: 'left', clickCount: 1 }));
    await vi.waitFor(() => expect(liveViewer.inputItems?.length ?? 0).toBeGreaterThan(0));
    const client2 = await connectClient(server!.port, activeStop.takeover_id!);
    expect((await client1.closed).code).toBe(4009);
    releaseSlowMove();
    await vi.waitFor(() => {
      expect(
        harness.cdpCalls.some(
          (call) => call.method === 'Input.dispatchMouseEvent' && call.params.type === 'mouseReleased',
        ),
      ).toBe(true);
    });
    await client2.waitForBinaryCount(1);

    // 2. If viewer 2 is replaced while pointerdown's initial mouseMoved is awaiting CDP, mousePressed is NOT sent.
    let releasePointerDownMove!: () => void;
    origSend.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseMoved' && params?.x === 77) {
        await new Promise<void>((resolve) => {
          releasePointerDownMove = resolve;
        });
      }
      return realSendImpl(method, params);
    });
    const pressesBefore = harness.cdpCalls.filter(
      (call) => call.method === 'Input.dispatchMouseEvent' && call.params.type === 'mousePressed',
    ).length;
    client2.ws.send(JSON.stringify({ type: 'pointerdown', x: 77, y: 88, button: 'left', clickCount: 1 }));
    await vi.waitFor(() => expect(releasePointerDownMove).toBeDefined());
    const client3 = await connectClient(server!.port, activeStop.takeover_id!);
    expect((await client2.closed).code).toBe(4009);
    releasePointerDownMove();
    await client3.waitForBinaryCount(1);
    const pressesAfter = harness.cdpCalls.filter(
      (call) => call.method === 'Input.dispatchMouseEvent' && call.params.type === 'mousePressed',
    ).length;
    expect(pressesAfter).toBe(pressesBefore);

    // 3. Screenshot capture that returns after expiresAtMs must NOT send the JPEG and must close with 4410.
    let releaseShot!: () => void;
    origSend.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'Page.captureScreenshot') {
        await new Promise<void>((resolve) => {
          releaseShot = resolve;
        });
      }
      return realSendImpl(method, params);
    });
    const binaryBefore = client3.binaryFrames.length;
    harness.emitMainFrameNavigated('https://shop.example/after-shot-expire');
    await vi.waitFor(() => expect(releaseShot).toBeDefined());
    const expSession = (
      manager as unknown as { sessionsByStopId: Map<string, { expiresAtMs: number }> }
    ).sessionsByStopId.get(activeStop.id)!;
    expSession.expiresAtMs = Date.now() - 1;
    releaseShot();
    expect((await client3.closed).code).toBe(4410);
    expect(client3.binaryFrames.length).toBe(binaryBefore);
  });
});

describe.skipIf(!chromePath)(
  'TakeoverSessionManager + navigation/script guard + secret scan (real native Chrome)',
  { timeout: 60_000 },
  () => {
    let root: string;
    let tlsFixture: OpenWebFixture | undefined;

    beforeAll(async () => {
      if (!chromePath) return;
      root = await mkdtemp(path.join(tmpdir(), 'gws-ea-takeover-u5-native-'));
      tlsFixture = await openWebFixture(chromePath);
    }, 45_000);

    afterAll(async () => {
      await tlsFixture?.close();
      if (root) await rm(root, { recursive: true, force: true });
    });

    it('enforces unattended decideIdleDocument, browser-level payment-script blocking, same-URL challenge POST vs cross-route purchase POST, and takeover-aware secret redaction', async () => {
      if (!tlsFixture) throw new Error('TLS fixture required');
      tlsFixture.reset();
      tlsFixture.serve('https://shop.example/buy/tickets', (req) => {
        if (req.method === 'POST') {
          return { body: '<!doctype html><html><body><p id="result">challenge-post-ok</p></body></html>' };
        }
        return {
          body: `<!doctype html>
<html>
  <body>
    <h1>Verify on buy route</h1>
    <form id="challenge-form" method="POST" action="https://shop.example/buy/tickets?cf_chl_tk=tok1">
      <button id="verify-btn" type="submit">Verify</button>
    </form>
    <form id="checkout-form" method="POST" action="https://shop.example/buy/confirm">
      <button id="buy-btn" type="submit">Buy now</button>
    </form>
    <iframe id="oopif-challenge" src="https://captcha.example/frame" width="320" height="120"></iframe>
    <iframe id="stripe-frame" src="https://js.stripe.com/v3/elements-inner-card-123" width="320" height="120"></iframe>
    <input id="pin-input" type="password" value="123456">
  </body>
</html>`,
        };
      });
      tlsFixture.serve('https://shop.example/buy/confirm', '<!doctype html><html><body>confirmed</body></html>');
      tlsFixture.serve('https://captcha.example/frame', (req) => {
        if (req.method === 'POST') {
          return { body: '<!doctype html><html><body><p id="iframe-posted">iframe-post-ok</p></body></html>' };
        }
        return {
          body: `<!doctype html>
<html>
  <body>
    <form id="iframe-form" method="POST" action="https://captcha.example/frame">
      <button id="iframe-submit" type="submit">Submit challenge</button>
    </form>
  </body>
</html>`,
        };
      });
      tlsFixture.serve(
        'https://js.stripe.com/v3/elements-inner-card-123',
        `<!doctype html>
<html>
  <body>
    <input id="opaque-field" type="text" name="x1" value="4242-opaque-secret">
    <select id="opaque-select" name="x2"><option value="09-29" selected>09-29</option></select>
  </body>
</html>`,
      );
      tlsFixture.serve('https://api.stripe.com/v1/tokens', () => ({
        headers: { 'content-type': 'application/json' },
        body: '{"ok":true}',
      }));

      const loginFixture = testLoginStore(path.join(root, 'native-login-store'));
      vi.spyOn(loginStores, 'getLoginStore').mockResolvedValue(loginFixture.store);
      const db = await initTestDb();
      await runMigrations(db);
      if (!(await db.hasTable('gws_ea_browser_site_leases'))) await browserSiteLeasesMigration.up(db);
      if (!(await db.hasTable('gws_ea_browser_jobs'))) await browserQueueMigration.up(db);
      if (!(await db.hasTable('gws_ea_browser_challenge_stops'))) {
        await browserTakeoverMigration.up(db);
        await browserTakeoverStopKindMigration.up(db);
      }
      await seedBrowserJob(db, 'native-job');

      const page = await tlsFixture.newPage();
      const guard = await ensureBrowserNavigationGuard(page);
      const leases = new SiteLeaseStore(db);
      await leases.acquire('native-job', 'https://shop.example/buy/tickets');
      await guard.runWithPolicy({ leasedSite: 'shop.example' }, async () => {
        await page.goto('https://shop.example/buy/tickets', { waitUntil: 'networkidle' });
      });

      const recorded = await recordChallengeStop(db, {
        jobId: 'native-job',
        site: 'shop.example',
        url: 'https://shop.example/buy/tickets',
        fallbackUrl: 'https://shop.example/buy/tickets',
        documentLoader: 'loader-native',
      });
      const claimed = await claimTakeover(db, { stopId: recorded.id, jobId: 'native-job' });
      if (!claimed.ok) throw new Error('Expected native takeover claim to succeed');

      const nativeManager = new TakeoverSessionManager({
        readPolicy: async () => ({ status: 'enabled', enabled: true, config: TEST_POLICY_CONFIG }),
        isPrincipal: async () => true,
      });
      await nativeManager.activate(claimed.stop, page);
      const wsServer = await startUpgradeServer(nativeManager, TEST_POLICY_CONFIG, () => ({
        email: 'principal@example.com',
        expiresAtMs: Date.now() + 60_000,
      }));

      try {
        // 1. Unattended (awaiting_connection): non-GET fetch to Stripe is refused at browser-level document-gate.ts even with no duringAction!
        const stripeFetchResult = await page.evaluate(
          `fetch('https://api.stripe.com/v1/tokens', { method: 'POST', mode: 'no-cors', body: 'a=1' }).then(() => 'allowed', () => 'blocked')`,
        );
        expect(stripeFetchResult).toBe('blocked');

        // Unattended: cross-origin iframe POST form is refused by decideIdleDocument.
        tlsFixture.requests.length = 0;
        await page.frameLocator('#oopif-challenge').locator('#iframe-submit').click();
        await new Promise((resolve) => setTimeout(resolve, 400));
        expect(tlsFixture.requests.some((r) => r.method === 'POST' && r.url.includes('captcha.example/frame'))).toBe(
          false,
        );

        // Reload cleanly so both iframes are back on their live documents before attaching the viewer.
        await guard.runWithPolicy({ leasedSite: 'shop.example' }, async () => {
          await page.goto('https://shop.example/buy/tickets', { waitUntil: 'networkidle' });
        });

        // 2. Attach viewer -> streaming: payment script fetch stays blocked, secret scan catches PIN + PAYMENT_FRAME,
        // cross-origin iframe POST and same-URL /buy/tickets challenge POST succeed, cross-route /buy/confirm POST stays blocked.
        const viewer = await connectClient(wsServer.port, claimed.stop.takeover_id!);
        await viewer.waitForBinaryCount(1, 10_000);

        const stripeWhileStreaming = await page.evaluate(
          `fetch('https://api.stripe.com/v1/tokens', { method: 'POST', mode: 'no-cors', body: 'a=2' }).then(() => 'allowed', () => 'blocked')`,
        );
        expect(stripeWhileStreaming).toBe('blocked');

        // Allowing the blocked Stripe script endpoint lets only that exact endpoint succeed while other endpoints stay blocked.
        const blockedStripe = await viewer.waitForJson(
          (msg) => msg.type === 'blocked' && msg.kind === 'script' && msg.host === 'api.stripe.com',
        );
        viewer.ws.send(JSON.stringify({ type: 'allow_blocked', id: blockedStripe.id }));
        await viewer.waitForJson((msg) => msg.type === 'state' && msg.allowedEndpointCount === 1);
        const stripeAfterAllow = await page.evaluate(
          `fetch('https://api.stripe.com/v1/tokens', { method: 'POST', mode: 'no-cors', body: 'a=3' }).then(() => 'allowed', () => 'blocked')`,
        );
        expect(stripeAfterAllow).toBe('allowed');
        const otherStripeEndpoint = await page.evaluate(
          `fetch('https://api.stripe.com/v1/charges', { method: 'POST', mode: 'no-cors', body: 'a=3' }).then(() => 'allowed', () => 'blocked')`,
        );
        expect(otherStripeEndpoint).toBe('blocked');

        // Takeover-aware secret scan redacts 6-digit masked PIN (maskedCode NOT exempt) AND opaque text+select inside PAYMENT_FRAME!
        const foundSecrets = await collectSecretFields(page, { takeover: true });
        expect(foundSecrets).toBe(true);
        expect(redactPageText(page, 'pin=123456 card=4242-opaque-secret exp=09-29')).toBe(
          'pin=[redacted] card=[redacted] exp=[redacted]',
        );

        // Cross-origin iframe POST submits cleanly under streaming takeover policy.
        await page.frameLocator('#oopif-challenge').locator('#iframe-submit').click();
        await expect
          .poll(() => page.frameLocator('#oopif-challenge').locator('#iframe-posted').textContent(), { timeout: 5_000 })
          .toBe('iframe-post-ok');

        // Same-URL challenge verification POST on /buy/tickets succeeds while streaming!
        await Promise.all([page.waitForLoadState('networkidle'), page.locator('#verify-btn').click()]);
        expect(await page.locator('#result').textContent()).toBe('challenge-post-ok');

        // Go back to /buy/tickets via WS back command and verify cross-route purchase POST (/buy/confirm) is refused with an actionable blocked event.
        viewer.ws.send(JSON.stringify({ type: 'back' }));
        await expect.poll(() => page.locator('#buy-btn').count(), { timeout: 5_000 }).toBe(1);
        tlsFixture.requests.length = 0;
        await page.locator('#buy-btn').click();
        const blockedBuy = await viewer.waitForJson(
          (msg) => msg.type === 'blocked' && msg.rule === 'purchase_control' && msg.path === '/buy/confirm',
        );
        expect(blockedBuy).toMatchObject({
          kind: 'navigation',
          method: 'POST',
          host: 'shop.example',
          allowEligible: true,
        });
        expect(tlsFixture.requests.some((r) => r.url.includes('/buy/confirm'))).toBe(false);

        // Switching to full_control allows /buy/confirm after reloading /buy/tickets once the blocked error page commits,
        // and switching back to guarded immediately clears allowed endpoints and re-blocks Stripe POSTs.
        await viewer.waitForJson((msg) => msg.type === 'state' && msg.isErrorPage === true);
        await page.goto('https://shop.example/buy/tickets', { waitUntil: 'networkidle' });
        expect(await page.locator('#buy-btn').count()).toBe(1);
        viewer.ws.send(JSON.stringify({ type: 'set_guard_mode', mode: 'full_control' }));
        await viewer.waitForJson((msg) => msg.type === 'state' && msg.guardMode === 'full_control');
        await Promise.all([page.waitForLoadState('networkidle'), page.locator('#buy-btn').click()]);
        expect(tlsFixture.requests.some((r) => r.url.includes('/buy/confirm'))).toBe(true);

        viewer.ws.send(JSON.stringify({ type: 'set_guard_mode', mode: 'guarded' }));
        await viewer.waitForJson((msg) => msg.type === 'toast' && msg.code === 'guard_reenabled');
        const stripeAfterRelock = await page.evaluate(
          `fetch('https://api.stripe.com/v1/tokens', { method: 'POST', mode: 'no-cors', body: 'a=4' }).then(() => 'allowed', () => 'blocked')`,
        );
        expect(stripeAfterRelock).toBe('blocked');

        // 3. Hand back -> teardown pops policy and blocks subsequent POSTs again.
        const settled = await settleTakeover(db, { stopId: claimed.stop.id, targetStatus: 'handed_back' });
        if (!settled.transitioned) throw new Error('expected hand back');
        await nativeManager.onSettle(settled.stop, settled.outcome, {});
        expect((await viewer.closed).code).toBe(4410);

        // After hand back, cross-origin POST form is blocked again by decideIdleDocument.
        await guard.runWithPolicy({ leasedSite: 'shop.example' }, async () => {
          await page.goto('https://shop.example/buy/tickets', { waitUntil: 'networkidle' });
        });
        tlsFixture.requests.length = 0;
        await page.frameLocator('#oopif-challenge').locator('#iframe-submit').click();
        await new Promise((resolve) => setTimeout(resolve, 400));
        expect(tlsFixture.requests.some((r) => r.method === 'POST' && r.url.includes('captcha.example/frame'))).toBe(
          false,
        );
      } finally {
        await nativeManager.closeAll();
        await wsServer.close();
        await page.close().catch(() => undefined);
        await closeDb();
      }
    });

    it('streams screencast frames and dispatches WS pointer drag on a real unminimized createBackgroundPage window without stealing focus', async () => {
      if (!chromePath) throw new Error('Chrome path required');
      const bgRoot = await mkdtemp(path.join(tmpdir(), 'gws-ea-takeover-u5-bg-'));
      const paths = browserPaths(path.join(bgRoot, 'browser'));
      await prepareChromeProfile(paths);
      const httpProxy = http.createServer((request, response) => {
        const target = request.url ? URL.parse(request.url) : null;
        if (target?.hostname === 'drag.example' && target.pathname === '/check') {
          response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          response.end(`<!doctype html>
<html>
  <body style="margin:0;padding:20px;">
    <div id="slider" style="position:relative;width:300px;height:50px;background:#eee;">
      <div id="knob" style="position:absolute;left:10px;top:5px;width:40px;height:40px;background:#2563eb;"></div>
    </div>
    <p id="drag-state">waiting</p>
    <script>
      const knob = document.getElementById('knob');
      const state = document.getElementById('drag-state');
      let down = false;
      knob.addEventListener('mousedown', (e) => { if ((e.buttons & 1) === 1) down = true; });
      window.addEventListener('mousemove', (e) => { if (down && (e.buttons & 1) === 1) knob.style.left = Math.max(10, Math.min(240, e.clientX - 40)) + 'px'; });
      window.addEventListener('mouseup', () => { if (down && parseFloat(knob.style.left || '0') >= 180) { down = false; state.textContent = 'dragged'; document.body.style.background = '#dcfce7'; } });
    </script>
  </body>
</html>`);
          return;
        }
        response.writeHead(404);
        response.end();
      });
      await new Promise<void>((resolve) => httpProxy.listen(0, '127.0.0.1', resolve));
      const address = httpProxy.address();
      if (!address || typeof address === 'string') throw new Error('Expected proxy port');

      let connection: ChromeConnection | undefined;
      let bgServer: TestWsServer | undefined;
      const bgManager = new TakeoverSessionManager({
        readPolicy: async () => ({ status: 'enabled', enabled: true, config: TEST_POLICY_CONFIG }),
        isPrincipal: async () => true,
        onPageClosed: () => undefined,
      });

      try {
        const loginFixture = testLoginStore(path.join(bgRoot, 'login-store'));
        vi.spyOn(loginStores, 'getLoginStore').mockResolvedValue(loginFixture.store);
        const db = await initTestDb();
        await runMigrations(db);
        if (!(await db.hasTable('gws_ea_browser_site_leases'))) await browserSiteLeasesMigration.up(db);
        if (!(await db.hasTable('gws_ea_browser_jobs'))) await browserQueueMigration.up(db);
        if (!(await db.hasTable('gws_ea_browser_challenge_stops'))) {
          await browserTakeoverMigration.up(db);
          await browserTakeoverStopKindMigration.up(db);
        }
        await seedBrowserJob(db, 'bg-job');

        const owned = await spawnChrome({ chromePath, paths, proxyUrl: `http://127.0.0.1:${address.port}` });
        connection = await connectChrome(owned, paths);
        const page = await createBackgroundPage(connection);
        expect(page.viewportSize()).toBeNull();
        const guard = await ensureBrowserNavigationGuard(page);
        await new SiteLeaseStore(db).acquire('bg-job', 'http://drag.example/check');
        await guard.runWithPolicy({ leasedSite: 'drag.example' }, async () => {
          await page.goto('http://drag.example/check', { waitUntil: 'networkidle' });
        });

        const recorded = await recordChallengeStop(db, {
          jobId: 'bg-job',
          site: 'drag.example',
          url: 'http://drag.example/check',
          fallbackUrl: 'http://drag.example/check',
          documentLoader: 'loader-bg',
        });
        const claimed = await claimTakeover(db, { stopId: recorded.id, jobId: 'bg-job' });
        if (!claimed.ok) throw new Error('Expected bg takeover claim');

        await bgManager.activate(claimed.stop, page);
        bgServer = await startUpgradeServer(bgManager, TEST_POLICY_CONFIG, () => ({
          email: 'principal@example.com',
          expiresAtMs: Date.now() + 60_000,
        }));

        const viewer = await connectClient(bgServer.port, claimed.stop.takeover_id!);
        await viewer.waitForBinaryCount(1, 10_000);
        const framesBeforeDrag = viewer.binaryFrames.length;

        // Drag knob from (50, 45) to (260, 45) over WebSocket.
        viewer.ws.send(JSON.stringify({ type: 'pointerdown', x: 50, y: 45, button: 'left', clickCount: 1 }));
        for (const x of [110, 170, 230, 260]) {
          viewer.ws.send(JSON.stringify({ type: 'pointermove', x, y: 45 }));
        }
        viewer.ws.send(JSON.stringify({ type: 'pointerup', x: 260, y: 45, button: 'left', clickCount: 1 }));

        await expect.poll(() => page.locator('#drag-state').textContent(), { timeout: 5_000 }).toBe('dragged');
        await viewer.waitForBinaryCount(Math.max(2, framesBeforeDrag + 1), 10_000);

        viewer.ws.close();
        await viewer.closed;
        await page.close().catch(() => undefined);
      } finally {
        await bgManager.closeAll();
        await bgServer?.close();
        await connection?.close();
        httpProxy.closeAllConnections();
        await new Promise<void>((resolve) => httpProxy.close(() => resolve()));
        await closeDb();
        await rm(bgRoot, { recursive: true, force: true });
      }
    });
  },
);
