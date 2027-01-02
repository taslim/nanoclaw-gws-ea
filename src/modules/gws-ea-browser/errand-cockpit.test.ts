import { EventEmitter } from 'node:events';
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { BrowserQueue } from './queue.js';
import type { CDPSession, Dialog, FileChooser, Page } from 'playwright-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';

import { resolveSystemSession } from '../../session-manager.js';
import { handleManageBrowserErrand } from './delegate.js';
import { TIMEZONE } from '../../config.js';
import { closeDb, createAgentGroup, getDb, initTestDb, runMigrations } from '../../db/index.js';
import { createPendingApproval, getPendingApproval } from '../../db/sessions.js';
import { formatLocalTime } from '../../timezone.js';
import * as approvalLifecycle from '../approvals/lifecycle.js';
import '../gws-ea-profile/index.js';
import './index.js';
import { readShell } from '../gws-ea-web/kit/index.js';
import type { WebPolicyFile } from '../gws-ea-web/policy.js';
import { acknowledgeFrame, attachReservedViewer, renderedFrame } from './testing/cockpit-viewer.js';
import { ERRAND_COCKPIT_SCRIPT } from './errand-cockpit-client.js';
import { ErrandControlCoordinator } from './errands.js';
import { ErrandCockpitManager, errandCockpit } from './errand-cockpit-session.js';
import type { ErrandTabManager, ErrandTabSummary } from './windows.js';
import {
  abortErrandTakeoverClaim,
  answerErrandDecision,
  beginErrandTakeoverClaim,
  claimErrandControlOnDevice,
  configureErrandControlHooks,
  configureTakeoverQueue,
  configureTakeoverWebHost,
  confirmErrandClaimWithPaymentCancel,
  freezeErrandOnDisconnect,
  handbackErrand,
  openErrandDecision,
  recoverBrowserErrandsOnStartup,
  resetErrandControlHooks,
  resolveErrandWebUrl,
  recoverPendingErrandDecisionWakes,
  resumeErrandControl,
  sweepBrowserErrandHolds,
} from './takeover-approval.js';
import { browserTakeoverWebMount } from './takeover-mount.js';
import { BROWSER_JSON_FORMS_SCRIPT } from './takeover-page-view.js';
import { createTakeoverPageHandler } from './takeover-page.js';
import {
  buildEditingCommandParams,
  buildKeyEventParams,
  buildMouseButtonParams,
  isAllowedEditingCommand,
  resolveKeyDescriptor,
} from './vendor/input-model.js';
import { attachModalController } from './vendor/modal-state.js';

const HOST = 'aya.example.com';
const PRINCIPAL = 'morgan@example.com';
const TINY_JPEG_B64 =
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=';

interface FakeCdp extends EventEmitter {
  readonly calls: Array<{ readonly method: string; readonly params?: unknown }>;
  send: (method: string, params?: unknown) => Promise<Record<string, unknown>>;
  detach: () => Promise<void>;
}

function makeFakePage(initialUrl = 'https://tickets.example/checkout'): {
  readonly page: Page;
  readonly cdp: FakeCdp;
  readonly emitter: EventEmitter;
  emitFrame: (seq?: number) => void;
  setUrl: (nextUrl: string) => void;
  setClosed: (closed: boolean) => void;
} {
  let currentUrl = initialUrl;
  let closed = false;
  const emitter = new EventEmitter();
  const cdp = Object.assign(new EventEmitter(), {
    calls: [] as Array<{ readonly method: string; readonly params?: unknown }>,
    async send(method: string, params?: unknown): Promise<Record<string, unknown>> {
      cdp.calls.push({ method, params });
      if (method === 'Page.captureScreenshot') return { data: TINY_JPEG_B64 };
      if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 1280, clientHeight: 800 } };
      if (method === 'Page.getNavigationHistory') {
        return { currentIndex: 0, entries: [{ id: 1, url: currentUrl }] };
      }
      return {};
    },
    async detach(): Promise<void> {
      return undefined;
    },
  }) as FakeCdp;

  const mainFrame = {};
  const page = {
    url: () => currentUrl,
    isClosed: () => closed,
    mainFrame: () => mainFrame,
    frames: () => [mainFrame],
    on: (ev: string, fn: (...args: unknown[]) => void) => emitter.on(ev, fn),
    off: (ev: string, fn: (...args: unknown[]) => void) => emitter.off(ev, fn),
    once: (ev: string, fn: (...args: unknown[]) => void) => emitter.once(ev, fn),
    evaluate: vi.fn().mockResolvedValue(null),
    context: () => ({
      newCDPSession: async () => cdp as unknown as CDPSession,
    }),
    close: async () => {
      closed = true;
      emitter.emit('close');
    },
  } as unknown as Page;

  let sessionId = 1;
  return {
    page,
    cdp,
    emitter,
    emitFrame(customSessionId?: number) {
      cdp.emit('Page.screencastFrame', {
        data: TINY_JPEG_B64,
        metadata: { deviceWidth: 1280, deviceHeight: 800 },
        sessionId: customSessionId ?? sessionId++,
      });
    },
    setUrl(nextUrl: string) {
      currentUrl = nextUrl;
      emitter.emit('framenavigated', mainFrame);
    },
    setClosed(next: boolean) {
      closed = next;
    },
  };
}

interface HttpReply {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

function httpCall(
  port: number,
  options: {
    readonly method?: string;
    readonly path: string;
    readonly headers?: Record<string, string>;
    readonly body?: Buffer | string;
  },
): Promise<HttpReply> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        method: options.method ?? 'GET',
        path: options.path,
        headers: {
          host: HOST,
          ...options.headers,
        },
      },
      (res) => {
        let body = '';
        res.on('data', (chunk: Buffer) => {
          body += chunk.toString('utf8');
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

function makeMultipartBody(
  boundary: string,
  fields: Record<string, string>,
  files: ReadonlyArray<{ readonly field?: string; readonly filename: string; readonly data: Buffer | string }>,
): Buffer {
  const parts: Buffer[] = [];
  for (const [name, value] of Object.entries(fields)) {
    parts.push(
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`, 'utf8'),
    );
  }
  for (const file of files) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${file.field ?? 'file'}"; filename="${file.filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`,
        'utf8',
      ),
    );
    parts.push(Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data, 'utf8'));
    parts.push(Buffer.from('\r\n', 'utf8'));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
  return Buffer.concat(parts);
}

async function waitForMessage(
  messages: unknown[],
  predicate: (item: unknown) => boolean,
  timeoutMs = 2_000,
): Promise<unknown> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = messages.find(predicate);
    if (found !== undefined) return found;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for WS message; received ${JSON.stringify(messages)}`);
}

function flushViewer(ws: WebSocket): Promise<void> {
  return new Promise<void>((resolve) => {
    ws.once('pong', () => resolve());
    ws.ping();
  });
}

describe('InputModel (vendored BSD-3 translation)', () => {
  it('maps mouse, keyboard, and allowlisted editing commands cleanly without host clipboard access', () => {
    expect(isAllowedEditingCommand('selectAll')).toBe(true);
    expect(isAllowedEditingCommand('deleteWordBackward')).toBe(true);
    expect(isAllowedEditingCommand('paste')).toBe(false);
    expect(isAllowedEditingCommand('copy')).toBe(false);
    expect(buildEditingCommandParams('deleteWordBackward')).toEqual({
      type: 'keyDown',
      commands: ['deleteWordBackward'],
    });
    const desc = resolveKeyDescriptor('a');
    expect(desc).toEqual({ key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, text: 'a' });
    expect(buildKeyEventParams('char', desc!, 8)).toMatchObject({
      type: 'char',
      text: 'a',
      modifiers: 8,
    });
    expect(
      buildMouseButtonParams({ type: 'mousePressed', x: 100, y: 200, button: 'left', buttons: 1, clickCount: 1 }),
    ).toEqual({
      type: 'mousePressed',
      x: 100,
      y: 200,
      button: 'left',
      buttons: 1,
      clickCount: 1,
    });
  });
});

describe('Errand Cockpit: Watch, Decide, Payment × Takeover, FileChooser, and Non-Live Views', () => {
  let root: string;
  let server: Server | undefined;
  let port: number;
  let coordinator: ErrandControlCoordinator;
  let webPolicy: WebPolicyFile;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'gws-ea-cockpit-test-'));
    const db = await initTestDb();
    await runMigrations(db);
    const now = '2026-12-13T10:00:00.000Z';
    await createAgentGroup({ id: 'main', name: 'main', folder: 'main', agent_provider: null, created_at: now });
    await createAgentGroup({
      id: 'browser',
      name: 'browser',
      folder: 'browser',
      agent_provider: null,
      created_at: now,
    });
    await db.run('INSERT INTO gws_ea_principal_addresses (email, added_at) VALUES (?, ?)', PRINCIPAL, now);
    await db.run(
      "UPDATE gws_ea_profile SET assistant_first_name = 'Juno', principal_first_name = 'Morgan', main_agent_group_id = 'main', principal_timezone = 'America/Los_Angeles' WHERE singleton = 1",
    );
    coordinator = new ErrandControlCoordinator(db);
    configureTakeoverWebHost(async () => HOST);

    webPolicy = {
      schemaVersion: 1,
      enabled: true,
      hostname: HOST,
      listenPort: 0,
      accessIssuer: 'https://team.cloudflareaccess.com',
      accessAud: 'aud',
      cloudflare: { accountId: 'acc', applicationId: 'app', operatorConfigFile: path.join(root, 'cf.json') },
    };

    const pageHandler = createTakeoverPageHandler({
      hostname: HOST,
      identity: async (req) => {
        const hdr = req.headers['cf-access-jwt-assertion'];
        return typeof hdr === 'string' && hdr ? hdr : undefined;
      },
      stagingDir: path.join(root, 'staging'),
      readShell: async () =>
        readShell([
          { ...browserTakeoverWebMount, path: '/', title: 'Home', icon: 'home', name: 'home' },
          browserTakeoverWebMount,
        ]),
    });

    const upgradeHandler = errandCockpit.createUpgradeHandler(webPolicy);
    server = createServer(pageHandler);
    server.on('upgrade', (req, socket, head) => {
      upgradeHandler.handle(req, socket, head, {
        email: PRINCIPAL,
        expiresAtMs: Date.now() + 60_000,
      });
    });

    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP port');
    port = address.port;
  });

  afterEach(async () => {
    resetErrandControlHooks();
    configureTakeoverWebHost(undefined);
    configureTakeoverQueue(undefined);
    await errandCockpit.closeAll();
    await errandCockpit.closeAll();
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
    await closeDb();
    await rm(root, { recursive: true, force: true });
  });

  it('supports two concurrent watch-only clients with immediate Chrome ack, Overlay.highlightRect, secret masking, and private-mode pause', async () => {
    const created = await coordinator.createErrand({
      id: 'errand-watch-1',
      threadId: 'thread-watch-1',
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Tix Africa Checkout',
      goal: 'Prepare bank transfer',
      identityContext: 'assistant',
      mandate: { spend: { mode: 'none' }, effects: ['navigate', 'fill'] },
    });
    if (!created.ok) throw new Error(created.message);

    const fake = makeFakePage('https://tix.africa/checkout');
    errandCockpit.attachErrand('errand-watch-1', fake.page);

    const connectWs = async (mode = 'watch'): Promise<{ ws: WebSocket; msgs: unknown[]; bins: number[] }> => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/browser/errand-watch-1/ws?mode=${mode}`, {
        headers: { host: HOST },
      });
      const msgs: unknown[] = [];
      const bins: number[] = [];
      ws.on('message', (data, isBinary) => {
        if (isBinary) bins.push(Buffer.isBuffer(data) ? data.length : 1);
        else msgs.push(JSON.parse(data.toString('utf8')));
      });
      if (mode === 'control') await attachReservedViewer(ws, errandCockpit);
      else
        await new Promise<void>((resolve, reject) => {
          ws.once('open', () => resolve());
          ws.once('error', reject);
        });
      return { ws, msgs, bins };
    };

    const viewer1 = await connectWs('watch');
    const viewer2 = await connectWs('watch');

    await waitForMessage(viewer1.msgs, (m) => (m as { type?: string }).type === 'frame_meta');
    await waitForMessage(viewer2.msgs, (m) => (m as { type?: string }).type === 'frame_meta');

    // Chrome screencast frame is immediately acked without waiting on viewer send callbacks.
    const origSend = WebSocket.prototype.send;
    const heldViewerCallbacks: Array<() => void> = [];
    const sendSpy = vi.spyOn(WebSocket.prototype, 'send').mockImplementation(function (
      this: WebSocket,
      data: unknown,
      optionsOrCb?: unknown,
      maybeCb?: unknown,
    ) {
      const isBinarySend =
        Buffer.isBuffer(data) &&
        typeof optionsOrCb === 'object' &&
        optionsOrCb !== null &&
        (optionsOrCb as { binary?: boolean }).binary === true &&
        typeof maybeCb === 'function';
      if (isBinarySend) {
        const cb = maybeCb as (err?: Error) => void;
        return (origSend as (...args: unknown[]) => void).call(this, data, optionsOrCb, (err?: Error) => {
          heldViewerCallbacks.push(() => cb(err));
        });
      }
      return (origSend as (...args: unknown[]) => void).call(this, data, optionsOrCb, maybeCb);
    } as typeof WebSocket.prototype.send);

    try {
      fake.emitFrame(99);
      // ACK for sessionId 99 must already have been sent to Chrome before any viewer send callback is released.
      expect(
        fake.cdp.calls.some(
          (c) => c.method === 'Page.screencastFrameAck' && (c.params as { sessionId?: number })?.sessionId === 99,
        ),
      ).toBe(true);
      const deadline = Date.now() + 500;
      while (heldViewerCallbacks.length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(heldViewerCallbacks.length).toBeGreaterThan(0);
    } finally {
      sendSpy.mockRestore();
      for (const release of heldViewerCallbacks) release();
    }

    // Watch client input is dropped safely with a toast.
    viewer1.ws.send(JSON.stringify({ type: 'pointerdown', x: 50, y: 50, button: 'left', clickCount: 1 }));
    await waitForMessage(viewer1.msgs, (m) => (m as { code?: string }).code === 'watch_only');
    expect(fake.cdp.calls.filter((c) => c.method === 'Input.dispatchMouseEvent')).toHaveLength(0);

    // CDP Overlay.highlightRect works in Watch mode.
    await errandCockpit.highlightWatchRect('errand-watch-1', { x: 10, y: 20, width: 120, height: 40 });
    expect(fake.cdp.calls.some((c) => c.method === 'Overlay.highlightRect')).toBe(true);

    // Secret-fill masking suppresses Watch frames (even when Chrome emits new frames) and notifies Watch clients.
    errandCockpit.setSecretFillMask('errand-watch-1', true);
    await waitForMessage(
      viewer1.msgs,
      (m) => (m as { type?: string; masked?: boolean }).type === 'mask' && (m as { masked?: boolean }).masked === true,
    );
    const viewer1BinsBeforeMask = viewer1.bins.length;
    const viewer2BinsBeforeMask = viewer2.bins.length;
    fake.emitFrame(100);
    await new Promise((r) => setTimeout(r, 80));
    expect(viewer1.bins.length).toBe(viewer1BinsBeforeMask);
    expect(viewer2.bins.length).toBe(viewer2BinsBeforeMask);

    errandCockpit.setSecretFillMask('errand-watch-1', false);
    await waitForMessage(
      viewer1.msgs,
      (m) => (m as { type?: string; masked?: boolean }).type === 'mask' && (m as { masked?: boolean }).masked === false,
    );

    // Entering private_mode pauses secondary viewers.
    configureErrandControlHooks({
      onStateChange: (e) => errandCockpit.broadcastErrandState(e),
      onClearWatchOverlay: (id) => errandCockpit.clearWatchOverlay(id),
    });
    const claimRes = await beginErrandTakeoverClaim({ errandId: 'errand-watch-1', expectedEpoch: 1 });
    expect(claimRes.status).toBe('claimed');
    expect(fake.cdp.calls.some((c) => c.method === 'Overlay.hideHighlight')).toBe(true);

    const controllerSock = await connectWs('control');
    await waitForMessage(viewer1.msgs, (m) => (m as { pausedForPrivacy?: boolean }).pausedForPrivacy === true);

    // Editing commands & IME text dispatch on control socket.
    controllerSock.ws.send(JSON.stringify({ type: 'command', name: 'deleteWordBackward' }));
    controllerSock.ws.send(JSON.stringify({ type: 'text', text: 'hello world' }));
    await new Promise((r) => setTimeout(r, 50));
    expect(fake.cdp.calls.some((c) => c.method === 'Input.dispatchKeyEvent')).toBe(true);
    expect(fake.cdp.calls.some((c) => c.method === 'Input.insertText')).toBe(true);

    // Stale frame-age click is rejected with stale_frame toast.
    controllerSock.ws.send(
      JSON.stringify({
        type: 'pointerdown',
        x: 50,
        y: 50,
        button: 'left',
        clickCount: 1,
        frameSeq: renderedFrame(controllerSock.ws),
        frameCapturedAtMs: Date.now() - 60_000,
      }),
    );
    await waitForMessage(controllerSock.msgs, (m) => (m as { code?: string }).code === 'stale_frame');

    viewer1.ws.close();
    viewer2.ws.close();
    controllerSock.ws.close();
  });

  it('handles pre-press Link payment cancel/abort, post-press 3DS takeover, device eviction, disconnect freeze, and effect_state = unknown persistence', async () => {
    const db = getDb();
    const created = await coordinator.createErrand({
      id: 'errand-pay-1',
      threadId: 'thread-pay-1',
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Concert Purchase',
      goal: 'Buy 2 tickets',
      identityContext: 'principal',
      mandate: {
        spend: { mode: 'up_to', currency: 'USD', maxMinor: 20_000 },
        effects: ['navigate', 'pay_via_pay_tool'],
      },
    });
    if (!created.ok) throw new Error(created.message);

    // Seed parent job row for legacy payment_intents FK compatibility.
    const now = '2026-12-13T10:00:00.000Z';
    await db.run(
      `INSERT INTO sessions (id, agent_group_id, messaging_group_id, thread_id, agent_provider, status, container_status, last_active, created_at)
       VALUES ('sess-pay-1', 'browser', NULL, 'thread-pay-1', 'claude', 'active', 'idle', ?, ?)`,
      now,
      now,
    );
    await db.run(
      `INSERT INTO gws_ea_browser_payment_intents (
        id, job_id, request_id, attempt_seq, site, provider_id, approval_mode, instrument_kind,
        state, cancel_requested, idempotency_key, facts_json, bounds_json, surface_json, expires_at, created_at, updated_at
      ) VALUES (
        'intent-pre-1', 'errand-pay-1', 'req-1', 1, 'tix.africa', 'link', 'external', 'card',
        'awaiting_approval', 0, 'idem-1', '{"currency":"NGN","totalText":"50,860"}', '{}', '{}', '2026-12-13T12:00:00.000Z', ?, ?
      )`,
      now,
      now,
    );

    const remoteCancel = vi.fn().mockResolvedValue({ cancelled: true });
    const domClean = vi.fn().mockResolvedValue(undefined);
    const evicted = vi.fn();
    configureErrandControlHooks({
      onCancelRemotePayment: remoteCancel,
      onCleanPaymentDom: domClean,
      onControlEvict: evicted,
    });

    // 1. Pre-press Link payment prompts confirm_cancel_payment.
    const claim = await beginErrandTakeoverClaim({ errandId: 'errand-pay-1', expectedEpoch: 1 });
    expect(claim.status).toBe('confirm_cancel_payment');
    if (claim.status !== 'confirm_cancel_payment') throw new Error('expected confirm prompt');

    // 2. Declining ("Keep Link payment") returns cleanly to agent.
    const aborted = await abortErrandTakeoverClaim({
      errandId: 'errand-pay-1',
      expectedEpoch: claim.errand.control_epoch,
    });
    expect(aborted.ok).toBe(true);
    if (aborted.ok) expect(aborted.errand.controller).toBe('agent');

    // 3. Re-claim and confirm ("Cancel Link payment & take control").
    const claim2 = await beginErrandTakeoverClaim({
      errandId: 'errand-pay-1',
      expectedEpoch: aborted.ok ? aborted.errand.control_epoch : 1,
    });
    expect(claim2.status).toBe('confirm_cancel_payment');
    if (claim2.status !== 'confirm_cancel_payment') throw new Error('expected prompt');

    const confirmed = await confirmErrandClaimWithPaymentCancel({
      errandId: 'errand-pay-1',
      expectedEpoch: claim2.errand.control_epoch,
    });
    expect(confirmed.status).toBe('claimed');
    expect(remoteCancel).toHaveBeenCalledTimes(1);
    expect(domClean).toHaveBeenCalledTimes(1);
    if (confirmed.status !== 'claimed') throw new Error('expected claimed');

    // 4. "Take control on this device" rotates control_epoch and evicts the live prior control WS with 4409 + replaced.
    const fakePay = makeFakePage('https://tix.africa/pay');
    errandCockpit.attachErrand('errand-pay-1', fakePay.page);
    configureErrandControlHooks({
      onStateChange: (e) => errandCockpit.broadcastErrandState(e),
      onControlEvict: async (id, epoch) => {
        evicted(id, epoch);
        await errandCockpit.evictPriorController(id, epoch);
      },
    });
    const priorWs = new WebSocket(`ws://127.0.0.1:${port}/browser/errand-pay-1/ws`, {
      headers: { host: HOST },
    });
    const priorMsgs: unknown[] = [];
    const priorClose = new Promise<number>((resolve) => priorWs.once('close', (code) => resolve(code)));
    priorWs.on('message', (data, isBinary) => {
      if (!isBinary) priorMsgs.push(JSON.parse(data.toString('utf8')));
    });
    await attachReservedViewer(priorWs, errandCockpit);
    await waitForMessage(
      priorMsgs,
      (m) =>
        (m as { type?: string; role?: string }).type === 'errand_state' && (m as { role?: string }).role === 'control',
    );

    const promoted = await claimErrandControlOnDevice({
      errandId: 'errand-pay-1',
      expectedEpoch: confirmed.errand.control_epoch,
    });
    expect(promoted.ok).toBe(true);
    if (!promoted.ok) throw new Error('expected promote');
    expect(promoted.errand.control_epoch).toBe(confirmed.errand.control_epoch + 1);
    expect(evicted).toHaveBeenCalledWith('errand-pay-1', promoted.errand.control_epoch);
    await waitForMessage(priorMsgs, (m) => (m as { type?: string }).type === 'replaced');
    expect(await priorClose).toBe(4409);

    // 5. Disconnect transitions to principal_frozen (never returns to agent); Resume control returns to principal.
    const frozen = await freezeErrandOnDisconnect({
      errandId: 'errand-pay-1',
      expectedEpoch: promoted.errand.control_epoch,
    });
    expect(frozen.ok).toBe(true);
    if (!frozen.ok) throw new Error('expected freeze');
    expect(frozen.errand.controller).toBe('principal_frozen');

    const resumed = await resumeErrandControl({
      errandId: 'errand-pay-1',
      expectedEpoch: frozen.errand.control_epoch,
    });
    expect(resumed.ok).toBe(true);
    if (!resumed.ok) throw new Error('expected resume');
    expect(resumed.errand.controller).toBe('principal');

    // 6. Handback with possibleSubmission persists effect_state = 'unknown' and enters reconciling.
    const handedBack = await handbackErrand({
      errandId: 'errand-pay-1',
      expectedEpoch: resumed.errand.control_epoch,
      mode: 'continue',
      possibleSubmission: true,
    });
    expect(handedBack.ok).toBe(true);
    if (!handedBack.ok) throw new Error('expected handback');
    expect(handedBack.errand.controller).toBe('reconciling');
    expect(handedBack.errand.effect_state).toBe('unknown');

    // 7. Post-press committing payment allows scoped 3DS takeover without cancel prompt and sets effect_state = 'unknown' on escalation.
    const created3ds = await coordinator.createErrand({
      id: 'errand-pay-3ds',
      threadId: 'thread-pay-3ds',
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: '3DS Verification',
      goal: 'Complete 3DS challenge',
      identityContext: 'principal',
      mandate: {
        spend: { mode: 'up_to', currency: 'USD', maxMinor: 20_000 },
        effects: ['navigate', 'pay_via_pay_tool'],
      },
    });
    if (!created3ds.ok) throw new Error(created3ds.message);
    await db.run(
      `INSERT INTO sessions (id, agent_group_id, messaging_group_id, thread_id, agent_provider, status, container_status, last_active, created_at)
       VALUES ('sess-pay-3ds', 'browser', NULL, 'thread-pay-3ds', 'claude', 'active', 'idle', ?, ?)`,
      now,
      now,
    );
    await db.run(
      `INSERT INTO gws_ea_browser_payment_intents (
        id, job_id, request_id, attempt_seq, site, provider_id, approval_mode, instrument_kind,
        state, cancel_requested, idempotency_key, facts_json, bounds_json, surface_json, expires_at, created_at, updated_at
      ) VALUES (
        'intent-post-1', 'errand-pay-3ds', 'req-3ds', 1, 'tix.africa', 'link', 'external', 'card',
        'committing', 0, 'idem-3ds', '{"currency":"NGN","totalText":"50,860"}', '{}', '{}', '2026-12-13T12:00:00.000Z', ?, ?
      )`,
      now,
      now,
    );
    const claim3ds = await beginErrandTakeoverClaim({ errandId: 'errand-pay-3ds', expectedEpoch: 1 });
    expect(claim3ds.status).toBe('claimed');
    if (claim3ds.status !== 'claimed') throw new Error('expected 3ds claimed');
    expect(claim3ds.scoped3ds).toBe(true);
    expect(claim3ds.errand.controller).toBe('principal');
    const finished3ds = await handbackErrand({
      errandId: 'errand-pay-3ds',
      expectedEpoch: claim3ds.errand.control_epoch,
      mode: 'finished',
    });
    expect(finished3ds.ok).toBe(true);

    // Also verify pre-press race where remote cancel reports alreadySubmitted escalates to scoped 3DS + effect_state = 'unknown'.
    const createdRace = await coordinator.createErrand({
      id: 'errand-pay-race',
      threadId: 'thread-pay-race',
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Race Purchase',
      goal: 'Cancel racing payment',
      identityContext: 'principal',
      mandate: {
        spend: { mode: 'up_to', currency: 'USD', maxMinor: 20_000 },
        effects: ['navigate', 'pay_via_pay_tool'],
      },
    });
    if (!createdRace.ok) throw new Error(createdRace.message);
    await db.run(
      `INSERT INTO sessions (id, agent_group_id, messaging_group_id, thread_id, agent_provider, status, container_status, last_active, created_at)
       VALUES ('sess-pay-race', 'browser', NULL, 'thread-pay-race', 'claude', 'active', 'idle', ?, ?)`,
      now,
      now,
    );
    await db.run(
      `INSERT INTO gws_ea_browser_payment_intents (
        id, job_id, request_id, attempt_seq, site, provider_id, approval_mode, instrument_kind,
        state, cancel_requested, idempotency_key, facts_json, bounds_json, surface_json, expires_at, created_at, updated_at
      ) VALUES (
        'intent-race-1', 'errand-pay-race', 'req-race', 1, 'tix.africa', 'link', 'external', 'card',
        'issuing', 0, 'idem-race', '{"currency":"NGN","totalText":"50,860"}', '{}', '{}', '2026-12-13T12:00:00.000Z', ?, ?
      )`,
      now,
      now,
    );
    configureErrandControlHooks({
      onCancelRemotePayment: vi.fn().mockResolvedValue({ cancelled: false, alreadySubmitted: true }),
    });
    const claimRace = await beginErrandTakeoverClaim({ errandId: 'errand-pay-race', expectedEpoch: 1 });
    expect(claimRace.status).toBe('confirm_cancel_payment');
    if (claimRace.status !== 'confirm_cancel_payment') throw new Error('expected confirm_cancel_payment');
    const confirmedRace = await confirmErrandClaimWithPaymentCancel({
      errandId: 'errand-pay-race',
      expectedEpoch: claimRace.errand.control_epoch,
    });
    expect(confirmedRace.status).toBe('claimed');
    if (confirmedRace.status === 'claimed') {
      expect(confirmedRace.scoped3ds).toBe(true);
      expect(confirmedRace.errand.effect_state).toBe('unknown');
    }
  });

  it('serves /browser index, synchronized decisions, non-live views, open-principal, web_unavailable fallback, and hardened /filechooser', async () => {
    const created = await coordinator.createErrand({
      id: 'errand-ui-1',
      threadId: 'thread-ui-1',
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Hotel Reservation',
      goal: 'Book king room',
      identityContext: 'assistant',
      mandate: { spend: { mode: 'confirm_all' }, effects: ['navigate', 'fill', 'choose'] },
    });
    if (!created.ok) throw new Error(created.message);
    await coordinator.updateErrandLocation('errand-ui-1', { currentUrl: 'https://hotel.example/book' });

    // Open a decision and check web_unavailable fallback vs available link.
    configureTakeoverWebHost(async () => undefined);
    expect(await resolveErrandWebUrl('errand-ui-1')).toBeUndefined();
    const openedNoWeb = await openErrandDecision({
      errandId: 'errand-ui-1',
      expectedEpoch: 1,
      kind: 'decide',
      prompt: {
        title: 'Choose room rate',
        question: 'Refundable ($240) or Non-refundable ($200)?',
        options: [
          { label: 'Refundable ($240)', value: 'refundable' },
          { label: 'Non-refundable ($200)', value: 'non_refundable' },
        ],
      },
    });
    expect(openedNoWeb.ok).toBe(true);
    if (!openedNoWeb.ok) throw new Error(openedNoWeb.reason);
    expect(openedNoWeb.webUrl).toBeUndefined();
    configureTakeoverWebHost(async () => HOST);

    // Home mount summary & attention read strictly from SQLite.
    const summary = await browserTakeoverWebMount.summary!();
    expect(summary.line).toContain('needs you');
    const attention = await browserTakeoverWebMount.attention!();
    expect(attention.some((item) => item.href === '/browser/errand-ui-1')).toBe(true);

    // GET /browser index renders Needs you section.
    const indexRes = await httpCall(port, {
      path: '/browser',
      headers: { 'cf-access-jwt-assertion': PRINCIPAL },
    });
    expect(indexRes.status).toBe(200);
    expect(indexRes.body).toContain('Hotel Reservation');
    expect(indexRes.body).toContain('Needs you');

    // GET /browser/<errandId> renders live cockpit with decision, textarea IME bar, editing commands, no color/date inputs.
    const fake = makeFakePage('https://hotel.example/book');
    errandCockpit.attachErrand('errand-ui-1', fake.page);
    const cockpitRes = await httpCall(port, {
      path: '/browser/errand-ui-1',
      headers: { 'cf-access-jwt-assertion': PRINCIPAL },
    });
    expect(cockpitRes.status).toBe(200);
    expect(cockpitRes.body).toContain('Open in a new Principal errand');
    expect(cockpitRes.body).toMatch(/id="cockpit-open-principal-btn"[^>]+disabled/);
    expect(cockpitRes.body).not.toContain('data-current-url=');
    expect(cockpitRes.body).toContain('Choose room rate');
    expect(cockpitRes.body).toContain('role="img"');
    expect(cockpitRes.body).toContain('<textarea id="takeover-text-input"');
    expect(cockpitRes.body).toContain('data-edit-command="deleteWordBackward"');
    expect(cockpitRes.body).not.toContain('type="color"');
    expect(cockpitRes.body).not.toContain('type="date"');

    // POST /decide resolves custom/free-text decision and wakes agent.
    const woke = vi.fn();
    configureErrandControlHooks({ onWakeErrandAgent: woke });
    const decideRes = await httpCall(port, {
      method: 'POST',
      path: '/browser/errand-ui-1/decide',
      headers: {
        'cf-access-jwt-assertion': PRINCIPAL,
        origin: `https://${HOST}`,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        decisionId: openedNoWeb.decision.id,
        epoch: openedNoWeb.errand.control_epoch,
        choice: 'custom',
        customText: 'Book refundable if breakfast is included',
      }),
    });
    expect(decideRes.status).toBe(200);
    expect(woke).toHaveBeenCalledTimes(1);

    // POST /open-principal spawns a distinct Principal errand rather than migrating tabs.
    const openPrincipalRes = await httpCall(port, {
      method: 'POST',
      path: '/browser/errand-ui-1/open-principal',
      headers: {
        'cf-access-jwt-assertion': PRINCIPAL,
        origin: `https://${HOST}`,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ url: 'https://hotel.example/book' }),
    });
    expect(openPrincipalRes.status).toBe(200);
    const openPrincipalData = JSON.parse(openPrincipalRes.body) as { ok: boolean; errandId: string; href: string };
    expect(openPrincipalData.ok).toBe(true);
    expect(openPrincipalData.errandId).not.toBe('errand-ui-1');
    const spawned = await coordinator.getErrand(openPrincipalData.errandId);
    expect(spawned?.identity_context).toBe('principal');

    // Take control and exercise hardened POST /filechooser.
    const afterDecide = await coordinator.getErrand('errand-ui-1');
    const claim = await beginErrandTakeoverClaim({
      errandId: 'errand-ui-1',
      expectedEpoch: afterDecide!.control_epoch,
    });
    if (claim.status !== 'claimed') throw new Error('expected claimed');
    const controlEpoch = claim.errand.control_epoch;

    const modalController = attachModalController(fake.page, { autoDismissDialogs: false });
    const setFilesSpy = vi.fn().mockResolvedValue(undefined);
    const fakeChooser = {
      isMultiple: () => false,
      setFiles: setFilesSpy,
    } as unknown as FileChooser;
    fake.emitter.emit('filechooser', fakeChooser);
    const pendingModal = modalController.publicStates()[0];
    expect(pendingModal?.kind).toBe('filechooser');
    const modalId = pendingModal!.id;

    const boundary = '----GwsTestBoundary12345';
    // Reject cross-origin upload.
    const crossOrigin = await httpCall(port, {
      method: 'POST',
      path: '/browser/errand-ui-1/filechooser',
      headers: {
        'cf-access-jwt-assertion': PRINCIPAL,
        origin: 'https://evil.example',
        'sec-fetch-site': 'cross-site',
        'content-type': `multipart/form-data; boundary=${boundary}`,
      },
      body: makeMultipartBody(boundary, { modalId, epoch: String(controlEpoch) }, [
        { filename: 'id.pdf', data: 'PDFDATA' },
      ]),
    });
    expect(crossOrigin.status).toBe(404);

    // Reject host-path field.
    const hostPath = await httpCall(port, {
      method: 'POST',
      path: '/browser/errand-ui-1/filechooser',
      headers: {
        'cf-access-jwt-assertion': PRINCIPAL,
        origin: `https://${HOST}`,
        'sec-fetch-site': 'same-origin',
        'content-type': `multipart/form-data; boundary=${boundary}`,
      },
      body: makeMultipartBody(boundary, { modalId, epoch: String(controlEpoch), path: '/etc/passwd' }, [
        { filename: 'id.pdf', data: 'PDFDATA' },
      ]),
    });
    expect(hostPath.status).toBe(404);

    // Reject wrong epoch.
    const badEpoch = await httpCall(port, {
      method: 'POST',
      path: '/browser/errand-ui-1/filechooser',
      headers: {
        'cf-access-jwt-assertion': PRINCIPAL,
        origin: `https://${HOST}`,
        'sec-fetch-site': 'same-origin',
        'content-type': `multipart/form-data; boundary=${boundary}`,
      },
      body: makeMultipartBody(boundary, { modalId, epoch: String(controlEpoch + 99) }, [
        { filename: 'id.pdf', data: 'PDFDATA' },
      ]),
    });
    expect(badEpoch.status).toBe(404);

    const controller = await openViewer('errand-ui-1');
    expect(await errandCockpit.controlViewer('errand-ui-1', controller.viewerId).attach(claim.errand)).toBe(true);
    const observer = await openViewer('errand-ui-1');
    const wrongDevice = await httpCall(port, {
      method: 'POST',
      path: '/browser/errand-ui-1/filechooser',
      headers: {
        'cf-access-jwt-assertion': PRINCIPAL,
        origin: `https://${HOST}`,
        'sec-fetch-site': 'same-origin',
        'content-type': `multipart/form-data; boundary=${boundary}`,
      },
      body: makeMultipartBody(boundary, { modalId, viewerId: observer.viewerId, epoch: String(controlEpoch) }, [
        { filename: 'wrong.pdf', data: 'WRONG DEVICE' },
      ]),
    });
    expect(wrongDevice.status).toBe(404);
    expect(setFilesSpy).not.toHaveBeenCalled();
    observer.ws.close();

    // Happy path raw bytes upload stages with 0o600 and calls chooser.setFiles.
    const goodUpload = await httpCall(port, {
      method: 'POST',
      path: '/browser/errand-ui-1/filechooser',
      headers: {
        'cf-access-jwt-assertion': PRINCIPAL,
        origin: `https://${HOST}`,
        'sec-fetch-site': 'same-origin',
        'content-type': `multipart/form-data; boundary=${boundary}`,
      },
      body: makeMultipartBody(boundary, { modalId, viewerId: controller.viewerId, epoch: String(controlEpoch) }, [
        { filename: 'passport.pdf', data: 'RAW-UPLOAD-BYTES' },
      ]),
    });
    expect(goodUpload.status).toBe(200);
    expect(setFilesSpy).toHaveBeenCalledTimes(1);
    const [stagedPaths] = setFilesSpy.mock.calls[0] as [string[]];
    expect(stagedPaths).toHaveLength(1);
    expect(await readFile(stagedPaths[0], 'utf8')).toBe('RAW-UPLOAD-BYTES');
    expect((await stat(stagedPaths[0])).mode & 0o777).toBe(0o600);

    // Startup crash recovery moves principal -> principal_interrupted and renders dedicated non-live view.
    const interrupted = await recoverBrowserErrandsOnStartup();
    expect(interrupted).toContain('errand-ui-1');
    const interruptedView = await httpCall(port, {
      path: '/browser/errand-ui-1',
      headers: { 'cf-access-jwt-assertion': PRINCIPAL },
    });
    expect(interruptedView.status).toBe(200);
    expect(interruptedView.body).toContain('host restarted');
    expect(interruptedView.body).toContain('I finished');
    controller.ws.close();
  });

  it('synchronizes web decision answers with bound chat approval cards cleanly and keeps cockpit client XSS-sink free', async () => {
    const created = await coordinator.createErrand({
      id: 'errand-dec-sync',
      threadId: 'thread-dec-sync',
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Confirm Terms',
      goal: 'Tick terms checkbox',
      identityContext: 'assistant',
      mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
    });
    if (!created.ok) throw new Error(created.message);

    await createPendingApproval({
      approval_id: 'appr-dec-sync-1',
      request_id: 'req-dec-sync-1',
      action: 'gws_ea_browser.decision',
      payload: JSON.stringify({ errandId: 'errand-dec-sync' }),
      created_at: '2026-12-13T10:00:00.000Z',
      title: 'Accept terms?',
      options_json: JSON.stringify(['Approve', 'Decline']),
    });
    expect(await getPendingApproval('appr-dec-sync-1')).toBeDefined();

    const opened = await openErrandDecision({
      errandId: 'errand-dec-sync',
      expectedEpoch: 1,
      kind: 'judge_confirm',
      approvalId: 'appr-dec-sync-1',
      prompt: { title: 'Accept terms?', question: 'Website requires agreeing to refund policy.' },
    });
    if (!opened.ok) throw new Error(opened.reason);

    const clearedEvents: Array<unknown> = [];
    configureErrandControlHooks({
      onDecisionChange: (_id, dec) => clearedEvents.push(dec),
    });
    const answered = await answerErrandDecision({
      errandId: 'errand-dec-sync',
      decisionId: opened.decision.id,
      expectedEpoch: opened.errand.control_epoch,
      answer: { choice: 'approve' },
      source: 'web',
    });
    expect(answered.ok).toBe(true);
    expect(clearedEvents).toEqual([null]);
    expect(await getPendingApproval('appr-dec-sync-1')).toBeUndefined();

    // Verify sleeping paused/blocked watch offers Rearm watch after pausing via /watch-action.
    const db = getDb();
    const watchErrand = await coordinator.createErrand({
      id: 'errand-watch-ui',
      threadId: 'thread-watch-ui',
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Dinner Watch',
      goal: 'Watch table availability',
      identityContext: 'assistant',
      mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
    });
    if (!watchErrand.ok) throw new Error(watchErrand.message);
    const now = '2026-12-13T10:00:00.000Z';
    await db.run(
      `INSERT INTO sessions (id, agent_group_id, messaging_group_id, thread_id, agent_provider, status, container_status, last_active, created_at)
       VALUES ('sess-watch-ui', 'browser', NULL, 'thread-watch-ui', 'claude', 'active', 'idle', ?, ?)`,
      now,
      now,
    );
    await db.run(
      `INSERT INTO gws_ea_browser_watches (id, job_id, site, address, bounds_json, status, booking_parameters_json, next_check_at, created_at, updated_at)
       VALUES ('watch-ui-1', 'errand-watch-ui', 'resy.example', 'https://resy.example/r', '{}', 'armed', '{}', '2026-12-13T12:00:00.000Z', ?, ?)`,
      now,
      now,
    );
    const pauseRes = await httpCall(port, {
      method: 'POST',
      path: '/browser/errand-watch-ui/watch-action',
      headers: {
        'cf-access-jwt-assertion': PRINCIPAL,
        origin: `https://${HOST}`,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ watchId: 'watch-ui-1', op: 'pause' }),
    });
    expect(pauseRes.status).toBe(200);
    const pausedView = await httpCall(port, {
      path: '/browser/errand-watch-ui',
      headers: { 'cf-access-jwt-assertion': PRINCIPAL },
    });
    expect(pausedView.status).toBe(200);
    expect(pausedView.body).toContain('Rearm watch');

    // Client cockpit and JSON-form scripts must parse cleanly and never introduce HTML injection sinks or template interpolation.
    expect(() => new Function(ERRAND_COCKPIT_SCRIPT)).not.toThrow();
    expect(() => new Function(BROWSER_JSON_FORMS_SCRIPT)).not.toThrow();
    expect(ERRAND_COCKPIT_SCRIPT).not.toMatch(/\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/u);
    expect(ERRAND_COCKPIT_SCRIPT).not.toContain('${');
    expect(BROWSER_JSON_FORMS_SCRIPT).not.toMatch(/\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/u);
    expect(BROWSER_JSON_FORMS_SCRIPT).not.toContain('${');

    // Watch action fencing: 404 for unknown watch, 409 on stale rearm after cancel, and approval detachment on cancel.
    const missingWatchRes = await httpCall(port, {
      method: 'POST',
      path: '/browser/errand-watch-ui/watch-action',
      headers: {
        'cf-access-jwt-assertion': PRINCIPAL,
        origin: `https://${HOST}`,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ watchId: 'nonexistent-watch', op: 'pause' }),
    });
    expect(missingWatchRes.status).toBe(404);

    await createPendingApproval({
      approval_id: 'appr-watch-ui-1',
      request_id: 'req-watch-ui-1',
      action: 'browser_watch_setup',
      payload: JSON.stringify({ watchId: 'watch-ui-1' }),
      created_at: now,
      title: 'Approve table watch?',
      options_json: JSON.stringify(['Approve', 'Decline']),
    });

    const cancelWatchRes = await httpCall(port, {
      method: 'POST',
      path: '/browser/errand-watch-ui/watch-action',
      headers: {
        'cf-access-jwt-assertion': PRINCIPAL,
        origin: `https://${HOST}`,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ watchId: 'watch-ui-1', op: 'cancel' }),
    });
    expect(cancelWatchRes.status).toBe(200);
    expect(await getPendingApproval('appr-watch-ui-1')).toBeUndefined();

    const staleRearmRes = await httpCall(port, {
      method: 'POST',
      path: '/browser/errand-watch-ui/watch-action',
      headers: {
        'cf-access-jwt-assertion': PRINCIPAL,
        origin: `https://${HOST}`,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ watchId: 'watch-ui-1', op: 'rearm' }),
    });
    expect(staleRearmRes.status).toBe(409);
  });

  it('handles duplicate-name multi-file uploads, inline boundary-like file content, Unicode attachment headers, and >50 errand attention visibility', async () => {
    const db = getDb();
    const created = await coordinator.createErrand({
      id: 'errand-upload-edge',
      threadId: 'thread-upload-edge',
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Upload & Attention Edge Cases',
      goal: 'Test edge cases',
      identityContext: 'principal',
      mandate: { spend: { mode: 'none' }, effects: ['navigate', 'fill'] },
    });
    if (!created.ok) throw new Error(created.message);

    // Claim control and attach live page with a multiple file chooser.
    const fake = makeFakePage('https://upload.example/form?token=supersecret123#frag');
    errandCockpit.attachErrand('errand-upload-edge', fake.page);
    const claim = await beginErrandTakeoverClaim({ errandId: 'errand-upload-edge', expectedEpoch: 1 });
    if (claim.status !== 'claimed') throw new Error('expected claimed');

    const modalController = attachModalController(fake.page, { autoDismissDialogs: false });
    const setFilesSpy = vi.fn().mockResolvedValue(undefined);
    const fakeChooser = {
      isMultiple: () => true,
      setFiles: setFilesSpy,
    } as unknown as FileChooser;
    fake.emitter.emit('filechooser', fakeChooser);
    const modalId = modalController.publicStates()[0]!.id;

    const ws = new WebSocket(`ws://127.0.0.1:${port}/browser/errand-upload-edge/ws`, {
      headers: { host: HOST },
    });
    const msgs: unknown[] = [];
    ws.on('message', (data, isBinary) => {
      if (!isBinary) msgs.push(JSON.parse(data.toString('utf8')));
    });
    const viewerId = await attachReservedViewer(ws, errandCockpit);

    // Upload two files with the exact same filename, one containing inline boundary-like bytes.
    const boundary = '----GwsEdgeBoundary999';
    const inlineBoundaryContent = `line1\nprefix --${boundary}-- suffix\r\n--${boundary}not-a-boundary\r\nend`;
    const multiUpload = await httpCall(port, {
      method: 'POST',
      path: '/browser/errand-upload-edge/filechooser',
      headers: {
        'cf-access-jwt-assertion': PRINCIPAL,
        origin: `https://${HOST}`,
        'sec-fetch-site': 'same-origin',
        'content-type': `multipart/form-data; boundary=${boundary}`,
      },
      body: makeMultipartBody(boundary, { modalId, viewerId, epoch: String(claim.errand.control_epoch) }, [
        { filename: 'receipt.pdf', data: inlineBoundaryContent },
        { filename: 'receipt.pdf', data: 'SECOND-RECEIPT-BYTES' },
      ]),
    });
    expect(multiUpload.status).toBe(200);
    expect(setFilesSpy).toHaveBeenCalledTimes(1);
    const [paths] = setFilesSpy.mock.calls[0] as [string[]];
    expect(paths).toHaveLength(2);
    expect(paths[0]).not.toBe(paths[1]);
    expect(path.basename(paths[0])).toBe('receipt.pdf');
    expect(path.basename(paths[1])).toBe('receipt.pdf');
    expect(await readFile(paths[0], 'utf8')).toBe(inlineBoundaryContent);
    expect(await readFile(paths[1], 'utf8')).toBe('SECOND-RECEIPT-BYTES');

    // Verify broadcastPageMeta sanitizes query credentials even when unregistered in page redactor.

    const stateMsg = (await waitForMessage(msgs, (m) => (m as { type?: string }).type === 'state')) as {
      url?: string;
      path?: string;
    };
    expect(stateMsg.url).not.toContain('supersecret123');
    expect(stateMsg.url).not.toContain('#frag');
    expect(stateMsg.path).not.toContain('supersecret123');
    ws.close();

    // Verify SSR cockpit includes desktop Session actions button, Shift+Escape aria-label, and mobile #cockpit-root CSS.
    const cockpitHtml = await httpCall(port, {
      path: '/browser/errand-upload-edge',
      headers: { 'cf-access-jwt-assertion': PRINCIPAL },
    });
    expect(cockpitHtml.status).toBe(200);
    expect(cockpitHtml.body).toContain('id="cockpit-actions-toggle-desktop"');
    expect(cockpitHtml.body).toContain('Shift+Escape');
    expect(cockpitHtml.body).toContain('#cockpit-root');

    // Verify >50 newer active errands never hide an older errand with an open decision.
    const oldErrand = await coordinator.createErrand({
      id: 'errand-old-decision',
      threadId: 'thread-old-decision',
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Old Pending Decision',
      goal: 'Wait for choice',
      identityContext: 'assistant',
      mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
      now: new Date('2026-12-01T00:00:00.000Z'),
    });
    if (!oldErrand.ok) throw new Error(oldErrand.message);
    const opened = await openErrandDecision({
      errandId: 'errand-old-decision',
      expectedEpoch: 1,
      kind: 'decide',
      prompt: { title: 'Pick seat', question: 'Window or aisle?' },
      now: new Date('2026-12-01T00:01:00.000Z'),
    });
    expect(opened.ok).toBe(true);

    for (let i = 0; i < 55; i += 1) {
      const ts = new Date(Date.parse('2026-12-13T00:00:00.000Z') + i * 1_000);
      await coordinator.createErrand({
        id: `errand-bulk-${i}`,
        threadId: `thread-bulk-${i}`,
        sourceAgentGroupId: 'main',
        isMainDelegator: true,
        title: `Bulk Errand ${i}`,
        goal: 'Browse',
        identityContext: 'assistant',
        mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
        now: ts,
      });
    }

    const attention = await browserTakeoverWebMount.attention!();
    expect(attention.some((item) => item.href === '/browser/errand-old-decision')).toBe(true);
    const indexRes = await httpCall(port, {
      path: '/browser',
      headers: { 'cf-access-jwt-assertion': PRINCIPAL },
    });
    expect(indexRes.status).toBe(200);
    expect(indexRes.body).toContain('Old Pending Decision');
    expect(indexRes.body).not.toContain('Bulk Errand');
    expect(indexRes.body).toContain('Upload &amp; Attention Edge Cases');

    // Ensure vendor licenses and notices are intact.
    const vendorDir = path.join(process.cwd(), 'src/modules/gws-ea-browser/vendor');
    const noticeText = await readFile(path.join(vendorDir, 'NOTICE'), 'utf8');
    const apacheText = await readFile(path.join(vendorDir, 'LICENSE-APACHE-2.0'), 'utf8');
    expect(noticeText).toContain('LICENSE-APACHE-2.0');
    expect(noticeText).toContain('Redistribution and use in source and binary forms');
    expect(apacheText).toContain('Apache License');
    expect(apacheText).toContain('Version 2.0, January 2004');

    // Suppress unused variable warning on db if not directly used below.
    expect(db).toBeDefined();
  });

  it('enforces privateMode frame block during controller disconnect and click revalidation across navigation', async () => {
    const created = await coordinator.createErrand({
      id: 'errand-race-checks',
      threadId: 'thread-race-checks',
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Race Checks',
      goal: 'Verify cockpit fences',
      identityContext: 'principal',
      mandate: { spend: { mode: 'none' }, effects: ['navigate', 'fill'] },
    });
    if (!created.ok) throw new Error(created.message);

    const fake = makeFakePage('https://shop.example/step1');
    let releaseSelectInspect!: () => void;
    let inspectingStarted!: () => void;
    const inspectStartedPromise = new Promise<void>((r) => {
      inspectingStarted = r;
    });
    const evaluateMock = fake.page.evaluate as unknown as ReturnType<typeof vi.fn<() => Promise<unknown>>>;
    evaluateMock.mockImplementationOnce(async () => {
      inspectingStarted();
      await new Promise<void>((r) => {
        releaseSelectInspect = r;
      });
      return null;
    });

    errandCockpit.attachErrand('errand-race-checks', fake.page);

    // Connect watcher first.
    const watcher = new WebSocket(`ws://127.0.0.1:${port}/browser/errand-race-checks/ws?mode=watch`, {
      headers: { host: HOST },
    });
    const watcherBins: number[] = [];
    const watcherMsgs: unknown[] = [];
    watcher.on('message', (data, isBinary) => {
      if (isBinary) watcherBins.push(Buffer.isBuffer(data) ? data.length : 1);
      else watcherMsgs.push(JSON.parse(data.toString('utf8')));
    });
    await new Promise<void>((resolve, reject) => {
      watcher.once('open', () => resolve());
      watcher.once('error', reject);
    });
    await waitForMessage(watcherMsgs, (m) => (m as { type?: string }).type === 'frame_meta');

    // Claim control and connect controller.
    configureErrandControlHooks({
      onStateChange: (e) => errandCockpit.broadcastErrandState(e),
    });
    const claim = await beginErrandTakeoverClaim({ errandId: 'errand-race-checks', expectedEpoch: 1 });
    if (claim.status !== 'claimed') throw new Error('expected claimed');
    const ctrl = new WebSocket(`ws://127.0.0.1:${port}/browser/errand-race-checks/ws`, {
      headers: { host: HOST },
    });
    const ctrlMsgs: unknown[] = [];
    ctrl.on('message', (data, isBinary) => {
      if (!isBinary) ctrlMsgs.push(JSON.parse(data.toString('utf8')));
    });
    await attachReservedViewer(ctrl, errandCockpit);
    await waitForMessage(
      ctrlMsgs,
      (m) =>
        (m as { type?: string; role?: string }).type === 'errand_state' && (m as { role?: string }).role === 'control',
    );

    // Send pointerdown that pauses inside inspectNativeSelectAt; navigate mid-flight -> must emit stale_frame and NOT mousePressed.
    const pressesBefore = fake.cdp.calls.filter(
      (c) => c.method === 'Input.dispatchMouseEvent' && (c.params as { type?: string })?.type === 'mousePressed',
    ).length;
    ctrl.send(
      JSON.stringify({
        type: 'pointerdown',
        frameSeq: renderedFrame(ctrl),
        x: 100,
        y: 100,
        button: 'left',
        clickCount: 1,
      }),
    );
    await inspectStartedPromise;
    fake.setUrl('https://shop.example/step2');
    releaseSelectInspect();
    await waitForMessage(ctrlMsgs, (m) => (m as { code?: string }).code === 'stale_frame');
    const pressesAfter = fake.cdp.calls.filter(
      (c) => c.method === 'Input.dispatchMouseEvent' && (c.params as { type?: string })?.type === 'mousePressed',
    ).length;
    expect(pressesAfter).toBe(pressesBefore);

    // Watch client must receive zero frames even while controller disconnects in privateMode.
    const binsBeforeDisconnect = watcherBins.length;
    ctrl.close();
    await new Promise((r) => setTimeout(r, 40));
    fake.emitFrame(201);
    await new Promise((r) => setTimeout(r, 40));
    expect(watcherBins.length).toBe(binsBeforeDisconnect);

    watcher.close();
  });

  async function openViewer(id: string, acknowledge = true) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/browser/${id}/ws`, { headers: { host: HOST } });
    const messages: Array<{ type: string; role?: string; viewerId?: string; seq?: number; code?: string }> = [];
    ws.on('message', (data, binary) => {
      if (!binary) messages.push(JSON.parse(data.toString('utf8')));
      else if (acknowledge && ws.readyState === WebSocket.OPEN) {
        const seq = messages.at(-1)?.seq;
        if (seq !== undefined) acknowledgeFrame(ws, seq);
      }
    });
    await waitForMessage(messages, (m) => (m as { viewerId?: string }).viewerId !== undefined);
    const viewerId = messages.find((message) => message.viewerId)?.viewerId;
    if (!viewerId) throw new Error('missing viewer identity');
    return {
      ws,
      messages,
      viewerId,
      stopAcknowledging: () => {
        acknowledge = false;
      },
    };
  }

  const postControl = (routePath: string, payload: Record<string, unknown>): Promise<HttpReply> =>
    httpCall(port, {
      method: 'POST',
      path: routePath,
      headers: {
        'cf-access-jwt-assertion': PRINCIPAL,
        origin: `https://${HOST}`,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
      },
      body: JSON.stringify(payload),
    });

  async function createControlErrand(id: string) {
    const created = await coordinator.createErrand({
      id,
      threadId: id,
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Browse',
      goal: 'Check options',
      identityContext: 'principal',
      mandate: { spend: { mode: 'none' }, effects: ['navigate', 'fill'] },
    });
    if (!created.ok) throw new Error(created.message);
  }

  async function attachTestTab(id: string) {
    await createControlErrand(id);
    const target = makeFakePage('https://shop.example/browse');
    attachModalController(target.page, { autoDismissDialogs: false });
    errandCockpit.attachErrand(id, target.page);
    configureErrandControlHooks({ onStateChange: (e) => errandCockpit.broadcastErrandState(e) });
    return target;
  }

  it('recovers the saved page without putting its query or fragment in the form or the new errand summary', async () => {
    const id = 'recovery-page';
    const saved = 'https://booking.example/reserve?slot=42#confirm';
    await createControlErrand(id);
    await coordinator.updateErrandLocation(id, { currentUrl: saved });
    expect((await coordinator.requestTakeControl(id, 1)).ok).toBe(true);
    await coordinator.markInterruptedOnCrash();
    const row = await coordinator.getErrand(id);
    if (row?.controller !== 'principal_interrupted') throw new Error('Expected interrupted errand');
    const base = '/browser/' + id;
    const get = (path: string) => httpCall(port, { path, headers: { 'cf-access-jwt-assertion': PRINCIPAL } });
    const page = await get(base);
    expect(page.status).toBe(200);
    expect(page.body).toContain('https://booking.example/reserve');
    expect(page.body).not.toMatch(/slot=42|#confirm/);
    const form = page.body.match(/<form[^>]+open-principal"[^>]*>.*?<\/form>/u)?.[0];
    expect(form).toContain('name="epoch" value="' + row.control_epoch + '"');
    expect(form).not.toContain('name="url"');
    const action = base + '/open-principal';
    expect((await postControl(action, { epoch: row.control_epoch - 1 })).status).toBe(400);
    expect((await postControl(action, { url: 'https://booking.example/reserve' })).status).toBe(400);
    const result = await postControl(action, { epoch: row.control_epoch });
    expect(result.status).toBe(200);
    const spawned = JSON.parse(result.body) as { errandId: string; href: string };
    expect(await coordinator.getErrand(spawned.errandId)).toMatchObject({
      current_url: saved,
      identity_context: 'principal',
    });
    expect((await get(spawned.href)).body).not.toMatch(/slot=42|#confirm/);
    await getDb().run("UPDATE gws_ea_browser_errands SET controller = 'completed' WHERE id = ?", id);
    expect((await postControl(action, { epoch: row.control_epoch })).status).toBe(400);
  });

  it('only offers Resume on Home while the frozen tab still exists', async () => {
    const id = 'frozen-offline';
    await createControlErrand(id);
    await getDb().run("UPDATE gws_ea_browser_errands SET controller = 'principal_frozen' WHERE id = ?", id);
    const action = async () =>
      (await browserTakeoverWebMount.attention!()).find((item) => item.href === '/browser/' + id)?.action;
    const fake = makeFakePage();
    errandCockpit.attachErrand(id, fake.page);
    expect(await action()).toBe('Resume');
    fake.setClosed(true);
    expect(await action()).toBe('Open');
    const detail = await httpCall(port, { path: '/browser/' + id, headers: { 'cf-access-jwt-assertion': PRINCIPAL } });
    expect(detail.body).toContain('Ask assistant to check');
    expect(detail.body).not.toContain('/resume"');
  });

  it('explains an intentional pause without guessing a tab closed or the host restarted', async () => {
    const id = 'paused-offline';
    await createControlErrand(id);
    await getDb().run("UPDATE gws_ea_browser_errands SET controller = 'principal_paused' WHERE id = ?", id);
    const detail = await httpCall(port, { path: '/browser/' + id, headers: { 'cf-access-jwt-assertion': PRINCIPAL } });
    expect(detail.body).toContain('You paused this errand.');
    expect(detail.body).toContain('Ask assistant to check');
    expect(detail.body).not.toContain('tab closed or the host restarted');
  });

  it('clears a superseded request for connected and reconnecting viewers', async () => {
    const id = 'amended-decision';
    await attachTestTab(id);
    configureErrandControlHooks({
      onDecisionChange: (errandId, decision) => errandCockpit.broadcastErrandDecision(errandId, decision),
    });
    const main = (await resolveSystemSession('main', 'system:test:amend')).session;
    const opened = await openErrandDecision({
      errandId: id,
      expectedEpoch: 1,
      kind: 'judge_confirm',
      binding: { expires_at: new Date(Date.now() + 600_000).toISOString() },
      prompt: { title: 'Confirm' },
    });
    if (!opened.ok) throw new Error(opened.reason);
    const viewer = await openViewer(id);
    try {
      expect(viewer.messages.some((m) => m.type === 'decision')).toBe(true);
      const result = await handleManageBrowserErrand(
        { errand_id: id, operation: 'amend', goal: 'Look for a different seat' },
        main,
      );
      expect(result.superseded_decision_ids).toEqual([opened.decision.id]);
      await vi.waitFor(() => expect(viewer.messages.some((m) => m.type === 'decision_cleared')).toBe(true));
      expect(viewer.messages.filter((m) => m.type === 'errand_state').at(-1)).toMatchObject({ controller: 'agent' });
    } finally {
      viewer.ws.close();
    }
    const next = await openViewer(id);
    try {
      expect(next.messages.map((m) => m.type)).toContain('decision_cleared');
      expect(next.messages.map((m) => m.type)).not.toContain('decision');
    } finally {
      next.ws.close();
    }
  });

  it.each(['current', 'missing', 'later', 'expired grant'])(
    'applies the bound deadline in the principal timezone on the page, status and live viewer (%s)',
    async (outer) => {
      const id = 'decision-zone';
      await createControlErrand(id);
      const expired = outer === 'expired grant';
      const deadline = new Date(Date.now() + (expired ? -60_000 : 600_000)).toISOString();
      const expected = formatLocalTime(deadline, 'Asia/Tokyo');
      await getDb().run("UPDATE gws_ea_profile SET principal_timezone = 'Asia/Tokyo' WHERE singleton = 1");
      const opened = await coordinator.openDecision({
        errandId: id,
        expectedEpoch: 1,
        kind: 'judge_confirm',
        binding: { expires_at: deadline },
        prompt: { title: 'Confirm', options: ['Approve', 'Deny'] },
      });
      expect(opened.ok).toBe(true);
      if (outer !== 'current') {
        await getDb().run(
          'UPDATE gws_ea_browser_decisions SET expires_at = ? WHERE errand_id = ?',
          outer === 'missing' ? null : new Date(Date.parse(deadline) + 3_600_000).toISOString(),
          id,
        );
      }
      errandCockpit.attachErrand(id, makeFakePage().page);
      const get = (suffix: string) =>
        httpCall(port, { path: '/browser/' + id + suffix, headers: { 'cf-access-jwt-assertion': PRINCIPAL } });
      const html = (await get('')).body;
      if (expired) {
        expect(html).toContain('data-open-decision-id=""');
      } else {
        expect(html).toContain('Expires ' + expected);
        expect(html).toContain(`datetime="${deadline}"`);
        expect(html).toMatch(/data-server-now-ms="\d+"/u);
      }
      const expiry = expired ? null : { expiresAt: deadline, expiresLabel: expected, serverNowMs: expect.any(Number) };
      expect(JSON.parse((await get('/status')).body)).toMatchObject({ openDecision: expiry });
      const viewer = await openViewer(id);
      try {
        expect(
          viewer.messages.find((message) => message.type === 'decision' || message.type === 'decision_cleared'),
        ).toMatchObject(expired ? { type: 'decision_cleared' } : { type: 'decision', decision: expiry });
      } finally {
        viewer.ws.close();
      }
    },
  );

  it('uses the principal clock for hold deadlines on the page, status and viewer', async () => {
    const id = 'hold-zone';
    await createControlErrand(id);
    const deadline = '2026-12-15T00:30:00.000Z';
    const zone =
      formatLocalTime(deadline, TIMEZONE) === formatLocalTime(deadline, 'Asia/Tokyo')
        ? 'Pacific/Honolulu'
        : 'Asia/Tokyo';
    const expected = formatLocalTime(deadline, zone);
    const db = getDb();
    await db.run('UPDATE gws_ea_profile SET principal_timezone = ? WHERE singleton = 1', zone);
    await db.run(
      "UPDATE gws_ea_browser_errands SET controller = 'principal_frozen', hold_expires_at = ? WHERE id = ?",
      deadline,
      id,
    );
    const get = (suffix: string) =>
      httpCall(port, { path: '/browser/' + id + suffix, headers: { 'cf-access-jwt-assertion': PRINCIPAL } });
    expect((await get('')).body).toContain('until ' + expected);
    expect(JSON.parse((await get('/status')).body)).toMatchObject({ holdExpiresLabel: expected });
    errandCockpit.attachErrand(id, makeFakePage().page);
    const viewer = await openViewer(id);
    try {
      expect(viewer.messages.find((message) => message.viewerId)).toMatchObject({
        role: 'watch',
        holdExpiresLabel: expected,
      });
      for (const invalid of ['invalid', null]) {
        await db.run('UPDATE gws_ea_browser_errands SET hold_expires_at = ? WHERE id = ?', invalid, id);
        expect(JSON.parse((await get('/status')).body)).toMatchObject({ holdExpiresLabel: '' });
      }
    } finally {
      viewer.ws.close();
    }
  });

  it.each(['same device', 'new device'] as const)(
    'releases dispatched input after a blocking prompt before the first new action on the %s',
    async (device) => {
      const id = 'prompt-gesture';
      const target = await attachTestTab(id);
      configureErrandControlHooks({
        onDrainInput: (key, scope) => errandCockpit.beginDrain(key, scope),
        onDrainFinished: (key) => errandCockpit.finishDrain(key),
        onControlEvict: (key, epoch) => errandCockpit.evictPriorController(key, epoch),
      });
      const first = await openViewer(id);
      const next = device === 'same device' ? first : await openViewer(id);
      const send = target.cdp.send.bind(target.cdp);
      let finishPress!: () => void;
      const pressed = new Promise<void>((resolve) => {
        finishPress = resolve;
      });
      const dispatched: string[] = [];
      target.cdp.send = async (method, params) => {
        if (method.startsWith('Input.')) {
          const kind = (params as { type?: string }).type ?? method;
          dispatched.push(kind);
          if (kind === 'mousePressed') await pressed;
        }
        return send(method, params);
      };
      try {
        expect((await postControl('/browser/' + id + '/claim', { epoch: 1, viewerId: first.viewerId })).status).toBe(
          200,
        );
        const seq = renderedFrame(first.ws);
        first.ws.send(JSON.stringify({ type: 'key', key: 'Shift', action: 'down' }));
        first.ws.send(JSON.stringify({ type: 'pointerdown', x: 20, y: 30, button: 'left', frameSeq: seq }));
        await vi.waitFor(() => expect(dispatched).toContain('mousePressed'));
        first.ws.send(JSON.stringify({ type: 'pointerup', x: 20, y: 30, button: 'left' }));
        first.ws.send(JSON.stringify({ type: 'text', text: 'queued before prompt' }));
        await flushViewer(first.ws);
        target.emitter.emit('dialog', {
          type: () => 'confirm',
          message: () => 'Continue?',
          defaultValue: () => '',
          accept: vi.fn(),
          dismiss: vi.fn(),
        });
        const modalId = attachModalController(target.page).pending()[0]?.id;
        if (!modalId) throw new Error('Expected prompt');
        first.ws.send(JSON.stringify({ type: 'key', key: 'Shift', action: 'up' }));
        await flushViewer(first.ws);
        if (next !== first) {
          const move = postControl('/browser/' + id + '/claim-device', { epoch: 2, viewerId: next.viewerId });
          await vi.waitFor(() => expect(next.messages.some((m) => m.type === 'dialog_preview')).toBe(true));
          next.ws.send(JSON.stringify({ type: 'dialog_ack', id: modalId, controlEpoch: 3 }));
          expect((await move).status).toBe(200);
        } else {
          // Chrome can finish the down dispatch before the dialog closes.
          finishPress();
          await flushViewer(first.ws);
        }
        expect(dispatched).toEqual(['rawKeyDown', 'mouseMoved', 'mousePressed']);
        // The new device may only have a prompt preview until Chrome resumes.
        const beforeReply = renderedFrame(first.ws);
        next.ws.send(JSON.stringify({ type: 'modal_dialog_reply', id: modalId, accept: false }));
        await vi.waitFor(() => expect(renderedFrame(next.ws)).toBeGreaterThan(beforeReply));
        next.ws.send(JSON.stringify({ type: 'text', text: 'after prompt' }));
        await flushViewer(next.ws);
        finishPress();
        await vi.waitFor(() => expect(dispatched.at(-1)).toBe('Input.insertText'));
        expect(dispatched).toEqual([
          'rawKeyDown',
          'mouseMoved',
          'mousePressed',
          'mouseReleased',
          'keyUp',
          'Input.insertText',
        ]);
        expect(target.cdp.calls.filter((c) => c.method === 'Input.insertText').map((c) => c.params)).toEqual([
          { text: 'after prompt' },
        ]);
      } finally {
        finishPress();
        first.ws.close();
        if (next !== first) next.ws.close();
      }
    },
  );

  it.each(['switch', 'superseded', 'target closed', 'late prompt', 'file chooser', 'slow release'] as const)(
    'keeps the original tab’s dialog answerable until its input is released during a manager change (%s)',
    async (scenario) => {
      const id = 'switch-prompt';
      const source = await attachTestTab(id);
      const next = makeFakePage('https://shop.example/next');
      const last = makeFakePage('https://shop.example/last');
      const viewer = await openViewer(id);
      const order: string[] = [];
      let finishDown!: () => void;
      const pressed = new Promise<void>((resolve) => {
        finishDown = resolve;
      });
      const send = source.cdp.send.bind(source.cdp);
      source.cdp.send = async (method, params) => {
        const type = (params as { type?: string } | undefined)?.type;
        if (type === 'mousePressed') {
          order.push('press');
          await pressed;
        }
        if (type === 'mouseReleased') {
          // A release already claimed by the prompt cleanup can outlive
          // the ordinary one-second input drain limit.
          if (scenario === 'slow release') await new Promise((resolve) => setTimeout(resolve, 1100));
          order.push('release');
        }
        return send(method, params);
      };
      source.cdp.detach = async () => {
        order.push('detach');
      };
      const change = () => errandCockpit.attachErrand(id, next.page, { tabId: 'tab-2' });
      const modals = attachModalController(source.page);
      try {
        expect((await postControl('/browser/' + id + '/claim', { epoch: 1, viewerId: viewer.viewerId })).status).toBe(
          200,
        );
        const seq = renderedFrame(viewer.ws);
        viewer.ws.send(JSON.stringify({ type: 'pointerdown', x: 20, y: 30, button: 'left', frameSeq: seq }));
        await vi.waitFor(() => expect(order).toEqual(['press']));
        if (scenario === 'late prompt') change();
        if (scenario === 'file chooser')
          source.emitter.emit('filechooser', {
            isMultiple: () => false,
            setFiles: vi.fn().mockResolvedValue(undefined),
          });
        source.emitter.emit('dialog', {
          type: () => 'confirm',
          message: () => 'Confirm selection?',
          defaultValue: () => '',
          accept: vi.fn(),
          dismiss: async () => {
            order.push('answer');
            finishDown();
          },
        });
        const modalId = modals.pending().find((modal) => modal.kind === 'dialog')?.id;
        if (!modalId) throw new Error('Expected prompt');
        if (scenario !== 'late prompt') change();
        if (scenario === 'superseded') errandCockpit.attachErrand(id, last.page, { tabId: 'tab-3' });
        if (scenario === 'target closed') await next.page.close();
        await flushViewer(viewer.ws);
        expect(errandCockpit.getActivePage(id)).toBe(source.page);
        expect(order).toEqual(['press']);
        await vi.waitFor(() =>
          expect(viewer.messages).toContainEqual(
            expect.objectContaining({
              type: 'modal',
              modal: expect.objectContaining({ id: modalId }),
            }),
          ),
        );
        viewer.ws.send(JSON.stringify({ type: 'modal_dialog_reply', id: modalId, accept: false }));
        await vi.waitFor(() => expect(order).toContain('answer'));
        const expected = scenario === 'superseded' ? last : scenario === 'target closed' ? source : next;
        await vi.waitFor(
          () => {
            expect(errandCockpit.getActivePage(id)).toBe(expected.page);
            expect(renderedFrame(viewer.ws)).toBeGreaterThan(seq);
            expect(order).toContain('release');
          },
          { timeout: 2500 },
        );
        expect(order.slice(0, 3)).toEqual(['press', 'answer', 'release']);
        if (expected !== source) expect(order).toEqual(['press', 'answer', 'release', 'detach']);
        viewer.ws.send(JSON.stringify({ type: 'text', text: 'after change' }));
        await vi.waitFor(() => expect(expected.cdp.calls.some((c) => c.method === 'Input.insertText')).toBe(true));
        if (expected !== next) expect(next.cdp.calls).toHaveLength(0);
      } finally {
        finishDown();
        await modals.clearAll();
        viewer.ws.close();
      }
    },
  );

  it.each(['watch', 'control'] as const)(
    'stops %s frames and messages at viewer expiry even before heartbeat cleanup',
    async (role) => {
      const id = 'expired-private-viewer';
      const target = await attachTestTab(id);
      const viewer = await openViewer(id);
      const clock = vi.spyOn(Date, 'now');
      const packets: string[] = [];
      try {
        if (role === 'control') {
          expect((await postControl('/browser/' + id + '/claim', { epoch: 1, viewerId: viewer.viewerId })).status).toBe(
            200,
          );
        }
        const row = await coordinator.getErrand(id);
        if (!row) throw new Error('Expected errand');
        expect(row.controller).toBe(role === 'control' ? 'principal' : 'agent');
        await flushViewer(viewer.ws);
        viewer.ws.on('message', (data, binary) => packets.push(binary ? 'pixels' : JSON.parse(data.toString()).type));
        clock.mockReturnValue(Date.now() + 61_000);
        target.emitFrame();
        target.setUrl('https://shop.example/private');
        errandCockpit.broadcastErrandState(row);
        await flushViewer(viewer.ws);
        target.emitter.emit('dialog', {
          type: () => 'confirm',
          message: () => 'Private question',
          defaultValue: () => '',
          accept: vi.fn(),
          dismiss: vi.fn().mockResolvedValue(undefined),
        });
        await flushViewer(viewer.ws);
        expect(viewer.ws.readyState).toBe(WebSocket.OPEN);
        expect(packets).toEqual([]);
      } finally {
        clock.mockRestore();
        await attachModalController(target.page).clearAll();
        viewer.ws.close();
      }
    },
  );

  it.each(['keyUp', 'mouseReleased', 'mousePressed'] as const)(
    'applies the tab switch deadline to a stalled press but never to a release (%s)',
    async (blockedEvent) => {
      const id = 'in-flight-release';
      const source = await attachTestTab(id);
      const next = makeFakePage('https://shop.example/other');
      const viewer = await openViewer(id);
      const order: string[] = [];
      let finish!: () => void;
      const stalled = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const send = source.cdp.send.bind(source.cdp);
      source.cdp.send = async (method, params) => {
        const type = (params as { type?: string } | undefined)?.type;
        if (type === blockedEvent) {
          order.push('start');
          await stalled;
          order.push('settled');
        } else if (type === 'mouseReleased') {
          order.push('cleanup');
        }
        return send(method, params);
      };
      source.cdp.detach = async () => {
        order.push('detach');
      };
      try {
        expect((await postControl('/browser/' + id + '/claim', { epoch: 1, viewerId: viewer.viewerId })).status).toBe(
          200,
        );
        for (const action of ['down', 'up']) {
          const message =
            blockedEvent === 'keyUp'
              ? { type: 'key', key: 'Shift', action }
              : { type: 'pointer' + action, button: 'left', x: 12, y: 34, frameSeq: renderedFrame(viewer.ws) };
          viewer.ws.send(JSON.stringify(message));
        }
        await vi.waitFor(() => expect(order).toEqual(['start']));
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
          errandCockpit.attachErrand(id, next.page, { tabId: 'tab-2' });
          // Pass the one-second deadline for a hung press without settling the release.
          await vi.advanceTimersByTimeAsync(1100);
          if (blockedEvent === 'mousePressed') {
            expect(order).toEqual(['start', 'cleanup', 'detach']);
          } else {
            expect(order).toEqual(['start']);
            expect(errandCockpit.getActivePage(id)).toBe(source.page);
          }
        } finally {
          vi.useRealTimers();
        }
        finish();
        await vi.waitFor(() => expect(errandCockpit.getActivePage(id) === next.page).toBe(true));
        expect(order).toEqual(
          blockedEvent === 'mousePressed' ? ['start', 'cleanup', 'detach', 'settled'] : ['start', 'settled', 'detach'],
        );
        expect(next.cdp.calls.some((call) => call.method.startsWith('Input.'))).toBe(false);
      } finally {
        finish();
        viewer.ws.close();
      }
    },
  );

  it('coalesces wheel input only within one rendered frame when Chrome is busy', async () => {
    const id = 'wheel-resize';
    const target = await attachTestTab(id);
    const viewer = await openViewer(id);
    let finish!: () => void;
    const busy = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const send = target.cdp.send.bind(target.cdp);
    const wheel = (deltaY: number) =>
      viewer.ws.send(JSON.stringify({ type: 'wheel', x: 20, y: 30, deltaX: 0, deltaY }));
    try {
      expect((await postControl('/browser/' + id + '/claim', { epoch: 1, viewerId: viewer.viewerId })).status).toBe(
        200,
      );
      const seq = renderedFrame(viewer.ws);
      target.cdp.send = async (method, params) => {
        if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 1120, clientHeight: 720 } };
        const result = await send(method, params);
        if (method === 'Input.insertText') await busy;
        return result;
      };
      viewer.ws.send(JSON.stringify({ type: 'text', text: 'busy' }));
      await vi.waitFor(() => expect(target.cdp.calls.some((c) => c.method === 'Input.insertText')).toBe(true));
      wheel(110);
      await flushViewer(viewer.ws);
      target.cdp.emit('Page.screencastFrame', {
        data: TINY_JPEG_B64,
        metadata: { deviceWidth: 1120, deviceHeight: 720 },
        sessionId: 102,
      });
      await vi.waitFor(() => {
        expect(renderedFrame(viewer.ws)).toBeGreaterThan(seq);
        expect(viewer.messages.filter((m) => m.type === 'frame_meta').at(-1)).toMatchObject({
          width: 1120,
          height: 720,
        });
      });
      wheel(15);
      wheel(10);
      await flushViewer(viewer.ws);
      finish();
      await vi.waitFor(() =>
        expect(target.cdp.calls.filter((c) => c.method === 'Input.dispatchMouseEvent').map((c) => c.params)).toEqual([
          expect.objectContaining({ type: 'mouseWheel', deltaY: 25 }),
        ]),
      );
    } finally {
      finish();
      viewer.ws.close();
    }
  });

  it.each(['current', 'expired', 'expired on retry', 'navigated'] as const)(
    'handles a failed native select write when the frame is %s',
    async (frame) => {
      const id = 'retry-native-select';
      const target = await attachTestTab(id);
      const viewer = await openViewer(id);
      const clock = vi.spyOn(Date, 'now');
      const record = vi.spyOn(ErrandControlCoordinator.prototype, 'recordPrincipalInteraction');
      try {
        expect((await postControl('/browser/' + id + '/claim', { epoch: 1, viewerId: viewer.viewerId })).status).toBe(
          200,
        );
        const menu = {
          multiple: false,
          options: [{ index: 0, label: 'Afternoon', value: 'pm', disabled: false, selected: false }],
        };
        const expire = () => clock.mockReturnValue(Date.now() + 11_000);
        const evaluate = vi.mocked(target.page.evaluate);
        evaluate.mockResolvedValueOnce({ ...menu, selectId: 'sel-first' }).mockImplementationOnce(async () => {
          if (frame === 'expired on retry') expire();
          return { ...menu, selectId: 'sel-retry' };
        });
        const choose = (selectId: string) =>
          viewer.ws.send(JSON.stringify({ type: 'select_choose', selectId, indices: [0] }));
        viewer.ws.send(
          JSON.stringify({ type: 'pointerdown', x: 30, y: 50, button: 'left', frameSeq: renderedFrame(viewer.ws) }),
        );
        await vi.waitFor(() =>
          expect(viewer.messages).toContainEqual(
            expect.objectContaining({ type: 'select_overlay', selectId: 'sel-first' }),
          ),
        );
        record.mockImplementationOnce(async () => {
          if (frame === 'expired') expire();
          if (frame === 'navigated') target.setUrl('https://shop.example/next');
          throw new Error('temporary interaction write failure');
        });
        const callsBeforeChoice = evaluate.mock.calls.length;
        choose('sel-first');
        if (frame === 'navigated') {
          await vi.waitFor(() => expect(record).toHaveBeenCalledOnce());
          await flushViewer(viewer.ws);
          expect(viewer.messages.some((message) => message.code === 'select_record_failed')).toBe(false);
          expect(evaluate.mock.calls.length).toBe(callsBeforeChoice);
          return;
        }
        await vi.waitFor(() =>
          expect(viewer.messages).toContainEqual(expect.objectContaining({ code: 'select_record_failed' })),
        );
        if (frame !== 'current') {
          expect(evaluate.mock.calls.length - callsBeforeChoice).toBe(frame === 'expired on retry' ? 1 : 0);
          expect(viewer.messages.filter((message) => message.type === 'select_overlay')).toHaveLength(1);
          expect(viewer.messages).toContainEqual(
            expect.objectContaining({ code: 'select_record_failed', message: expect.stringMatching(/reopen/i) }),
          );
          return;
        }
        expect(viewer.messages).toContainEqual(
          expect.objectContaining({ type: 'select_overlay', selectId: 'sel-retry' }),
        );
        const applications = () =>
          evaluate.mock.calls.filter(([script]) => String(script).includes('delete s.dataset.gwsSelectOverlayId'));
        expect(applications()).toHaveLength(0);
        choose('sel-first');
        choose('sel-retry');
        await vi.waitFor(() => expect(applications()).toHaveLength(1));
        expect(String(applications()[0][0])).toContain('sel-retry');
        expect(record).toHaveBeenCalledTimes(2);
      } finally {
        clock.mockRestore();
        record.mockRestore();
        viewer.ws.close();
      }
    },
  );

  it('keeps new watchers masked and resyncs the open prompt and address only after unmasking', async () => {
    const id = 'masked-prompt';
    const target = await attachTestTab(id);
    const a = await openViewer(id);
    errandCockpit.setSecretFillMask(id, true);
    target.setUrl('https://private.example/signin');
    target.emitter.emit('dialog', {
      type: () => 'prompt',
      message: () => 'Private prompt',
      defaultValue: () => 'sensitive default',
      accept: vi.fn(),
      dismiss: vi.fn(),
    });
    const b = await openViewer(id);
    try {
      for (const viewer of [a, b]) {
        await vi.waitFor(() =>
          expect(viewer.messages).toContainEqual(expect.objectContaining({ type: 'mask', masked: true })),
        );
        expect(JSON.stringify(viewer.messages)).not.toMatch(/Private prompt|sensitive default|private\.example/);
      }
      errandCockpit.setSecretFillMask(id, false);
      for (const viewer of [a, b])
        await vi.waitFor(() => {
          expect(viewer.messages).toContainEqual(expect.objectContaining({ type: 'state', host: 'private.example' }));
          expect(viewer.messages).toContainEqual(
            expect.objectContaining({ type: 'modal', modal: expect.objectContaining({ message: 'Private prompt' }) }),
          );
        });
    } finally {
      a.ws.close();
      b.ws.close();
    }
  });

  it.each(['clean', 'retry'])(
    'keeps a claim on a blocked website prompt private through the field check (%s)',
    async (check) => {
      const id = 'blocked-dialog';
      const target = await attachTestTab(id);
      const accept = vi.fn(),
        dismiss = vi.fn();
      target.emitter.emit('dialog', {
        type: () => 'prompt',
        message: () => 'Day?',
        defaultValue: () => 'Saturday',
        accept,
        dismiss,
      });
      const ctrl = attachModalController(target.page);
      const modalId = ctrl.pending()[0]?.id;
      if (!modalId) throw new Error('Missing prompt');
      const first = await openViewer(id, false);
      const next = await openViewer(id, false);
      let unblock!: () => void;
      const barrier = new Promise<void>((resolve) => {
        unblock = resolve;
      });
      const clean = { scrubbedCount: 0, unreadableFrame: false, permanentlyTainted: false };
      const scrub = vi
        .fn()
        .mockImplementationOnce(async () => {
          await barrier;
          return check === 'clean' ? clean : { ...clean, unreadableFrame: true, retry: 'document_changed' };
        })
        .mockResolvedValue(clean);
      configureErrandControlHooks({
        onScrubErrandTabs: scrub,
        onDrainInput: (key, scope) => errandCockpit.beginDrain(key, scope),
        onDrainFinished: (key) => errandCockpit.finishDrain(key),
        onControlEvict: (key, epoch) => errandCockpit.evictPriorController(key, epoch),
      });
      const preview = { type: 'dialog_preview', modal: expect.objectContaining({ id: modalId }) };
      const acknowledge = (socket: WebSocket, controlEpoch: number, key = modalId) =>
        socket.send(JSON.stringify({ type: 'dialog_ack', id: key, controlEpoch }));
      const reply = (socket: WebSocket) =>
        socket.send(JSON.stringify({ type: 'modal_dialog_reply', id: modalId, accept: true, promptText: 'Tuesday' }));
      try {
        const claim = postControl('/browser/' + id + '/claim', { epoch: 1, viewerId: first.viewerId });
        await vi.waitFor(() =>
          expect(first.messages).toContainEqual(expect.objectContaining({ ...preview, controlEpoch: 2 })),
        );
        expect(next.messages.some((m) => m.type === 'dialog_preview')).toBe(false);
        acknowledge(first.ws, 2);
        expect((await claim).status).toBe(200);
        expect(scrub).not.toHaveBeenCalled();
        const move = postControl('/browser/' + id + '/claim-device', { epoch: 2, viewerId: next.viewerId });
        await vi.waitFor(() =>
          expect(next.messages).toContainEqual(expect.objectContaining({ ...preview, controlEpoch: 3 })),
        );
        acknowledge(next.ws, 2);
        acknowledge(next.ws, 3, 'stale-id');
        reply(next.ws);
        await vi.waitFor(() => expect(next.messages).toContainEqual(expect.objectContaining({ code: 'watch_only' })));
        expect(accept).not.toHaveBeenCalled();
        expect(next.messages.some((m) => m.role === 'control')).toBe(false);
        acknowledge(next.ws, 3);
        expect((await move).status).toBe(200);
        const start = next.messages.length;
        reply(next.ws);
        await vi.waitFor(() => expect(scrub).toHaveBeenCalledOnce());
        expect(accept).toHaveBeenCalledWith('Tuesday');
        expect(dismiss).not.toHaveBeenCalled();
        target.emitFrame();
        next.ws.send(JSON.stringify({ type: 'text', text: 'too soon' }));
        await vi.waitFor(() =>
          expect(next.messages.slice(start)).toContainEqual(expect.objectContaining({ type: 'modal', modal: null })),
        );
        expect(next.messages.slice(start).some((m) => m.type === 'frame_meta')).toBe(false);
        expect(target.cdp.calls.some((c) => c.method === 'Input.insertText')).toBe(false);
        unblock();
        if (check === 'retry') {
          await vi.waitFor(async () => expect((await coordinator.getErrand(id))?.controller).toBe('principal_frozen'));
          expect(next.messages.slice(start).some((m) => m.type === 'frame_meta')).toBe(false);
          const session = await coordinator.getErrand(id);
          const resume = postControl('/browser/' + id + '/resume', {
            epoch: session?.control_epoch,
            viewerId: next.viewerId,
          });
          await vi.waitFor(() => expect(scrub).toHaveBeenCalledTimes(2));
          await vi.waitFor(() => expect(next.messages.slice(start).some((m) => m.type === 'frame_meta')).toBe(true));
          const frame = next.messages.slice(start).find((m) => m.type === 'frame_meta');
          acknowledgeFrame(next.ws, frame!.seq!);
          expect((await resume).status).toBe(200);
        }
        await vi.waitFor(() => expect(next.messages.slice(start).some((m) => m.type === 'frame_meta')).toBe(true));
        expect(accept).toHaveBeenCalledOnce();
      } finally {
        unblock();
        first.ws.close();
        next.ws.close();
      }
    },
  );

  it('detaches a suspended Chrome tab without waiting for renderer cleanup to exit its prompt', async () => {
    const id = 'terminal-prompt';
    const target = await attachTestTab(id);
    const viewer = await openViewer(id);
    let unblock!: () => void;
    const blocked = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    const send = target.cdp.send.bind(target.cdp);
    const detached = vi.spyOn(target.cdp, 'detach').mockImplementation(() => blocked);
    try {
      expect((await postControl('/browser/' + id + '/claim', { epoch: 1, viewerId: viewer.viewerId })).status).toBe(
        200,
      );
      target.emitter.emit('dialog', {
        type: () => 'prompt',
        message: () => 'Day?',
        defaultValue: () => 'Saturday',
        accept: vi.fn(),
        dismiss: vi.fn(),
      });
      target.cdp.send = async (method, params) => {
        if (method === 'Page.stopScreencast' || method === 'Overlay.hideHighlight') await blocked;
        return send(method, params);
      };
      const closed = vi.fn();
      const closing = errandCockpit.detachErrand(id).then(closed);
      await vi.waitFor(() => expect(detached).toHaveBeenCalledOnce());
      await vi.waitFor(() => expect(closed).toHaveBeenCalledOnce());
      await closing;
    } finally {
      unblock();
      viewer.ws.close();
    }
  });

  it('rejects typing, editing and new keys after navigation until this controller paints the new page', async () => {
    const id = 'typing-after-redirect';
    const target = await attachTestTab(id);
    const viewer = await openViewer(id);
    try {
      expect((await postControl('/browser/' + id + '/claim', { epoch: 1, viewerId: viewer.viewerId })).status).toBe(
        200,
      );
      viewer.stopAcknowledging();
      const before = viewer.messages.length;
      target.setUrl('https://redirect.example/next');
      const nextFrame = () => viewer.messages.slice(before).find((m) => m.type === 'frame_meta');
      await vi.waitFor(() => expect(nextFrame()?.seq).toBeTypeOf('number'));
      const send = (data: object) => viewer.ws.send(JSON.stringify(data));
      const type = () => {
        send({ type: 'text', text: 'private text' });
        send({ type: 'command', name: 'selectAll' });
        send({ type: 'key', key: 'a', action: 'down' });
        send({ type: 'key', key: 'a', action: 'up' });
        send({ type: 'key', key: 'Enter', action: 'press' });
      };
      const inputs = () => target.cdp.calls.filter((c) => c.method.startsWith('Input.'));
      type();
      await vi.waitFor(() => expect(viewer.messages.filter((m) => m.code === 'stale_frame')).toHaveLength(4));
      expect(inputs()).toHaveLength(0);
      expect((await coordinator.getErrand(id))?.principal_touched).toBe(0);
      acknowledgeFrame(viewer.ws, nextFrame()!.seq!);
      type();
      await vi.waitFor(() => {
        expect(inputs()).toContainEqual(
          expect.objectContaining({ method: 'Input.insertText', params: { text: 'private text' } }),
        );
        expect(inputs().map((c) => c.params)).toContainEqual(
          expect.objectContaining({ key: 'Enter', type: 'rawKeyDown' }),
        );
      });
    } finally {
      viewer.ws.close();
    }
  });

  it.each(['claiming', 'already interrupted'])(
    'retires the decision abandoned by takeover (%s) on startup',
    async (phase) => {
      const id = 'lost-claim';
      await createControlErrand(id);
      const opened = await coordinator.openDecision({
        errandId: id,
        expectedEpoch: 1,
        kind: 'takeover_prompt',
        prompt: { title: 'Help' },
        approvalId: 'claim-card',
      });
      if (!opened.ok) throw new Error(opened.reason);
      await getDb().run(
        `INSERT INTO pending_approvals (approval_id, request_id, action, payload, created_at, status, title, options_json)
      VALUES ('claim-card','browser-request','browser_takeover','{}',?,'pending','Help','[]')`,
        new Date().toISOString(),
      );
      await coordinator.requestTakeControl(id, 1);
      if (phase === 'already interrupted') {
        await getDb().run(
          "UPDATE gws_ea_browser_errands SET controller='principal_interrupted',claim_return_to=NULL, control_epoch=control_epoch+1 WHERE id=?",
          id,
        );
      }
      await recoverBrowserErrandsOnStartup();
      expect(await coordinator.getOpenDecision(id)).toBeUndefined();
      expect(await coordinator.getDecision(opened.decision.id)).toMatchObject({
        status: 'superseded',
        answer_json: null,
      });
      expect(await getDb().get("SELECT 1 FROM pending_approvals WHERE approval_id='claim-card'")).toBeUndefined();
      expect(await recoverBrowserErrandsOnStartup()).toEqual([]);
      const interrupted = await coordinator.getErrand(id);
      expect(interrupted?.controller).toBe('principal_interrupted');
      const returned = await handbackErrand({
        errandId: id,
        expectedEpoch: interrupted!.control_epoch,
        mode: 'continue',
      });
      expect(returned).toMatchObject({ ok: true, errand: { controller: 'reconciling' } });
    },
  );

  it('bounds terminal drain time, retaining the profile until the periodic retry can finish', async () => {
    const id = 'drain-terminal';
    await createControlErrand(id);
    const grant = await beginErrandTakeoverClaim({ errandId: id, expectedEpoch: 1 });
    expect(grant.status).toBe('claimed');
    const drained = vi.fn().mockImplementation(() => new Promise<void>(() => {}));
    const close = vi.fn();
    configureErrandControlHooks({ onDrainInput: drained, onCloseErrandTabs: close });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const finished = handbackErrand({ errandId: id, expectedEpoch: 2, mode: 'finished' });
      await vi.waitFor(() => expect(drained).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(6100);
      expect(await Promise.race([finished, Promise.resolve('blocked')])).toMatchObject({
        ok: false,
        reason: 'input_draining',
      });
      expect(await coordinator.getErrand(id)).toMatchObject({
        controller: 'completed',
        input_draining: 1,
        principal_profile_lease: 'principal',
      });
      const retry = sweepBrowserErrandHolds();
      await vi.waitFor(() => expect(drained).toHaveBeenCalledTimes(2));
      await vi.advanceTimersByTimeAsync(6100);
      await retry;
      expect(close).not.toHaveBeenCalled();
      drained.mockResolvedValue(undefined);
      await sweepBrowserErrandHolds();
      expect(await coordinator.getErrand(id)).toMatchObject({ input_draining: 0, principal_profile_lease: null });
      expect(close).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('releases the site leases of a finished errand whose tab closed only on the second try', async () => {
    const id = 'slow-tab-close';
    await createControlErrand(id);
    const target = makeFakePage();
    const grant = await beginErrandTakeoverClaim({ errandId: id, expectedEpoch: 1 });
    expect(grant.status).toBe('claimed');
    configureTakeoverQueue({
      runtime: { existingPageForJob: () => target.page, closeJob: () => target.page.close() },
    } as unknown as BrowserQueue);
    const openAtRelease: boolean[] = [];
    configureErrandControlHooks({
      onScrubErrandTabs: async () => ({ scrubbedCount: 0, unreadableFrame: false, permanentlyTainted: false }),
      onCloseErrandTabs: async () => {
        openAtRelease.push(!target.page.isClosed());
      },
    });
    expect(await handbackErrand({ errandId: id, expectedEpoch: 2, mode: 'finished' })).toMatchObject({ ok: true });
    expect(openAtRelease).toEqual([true, false]);
  });

  it('preserves the private tab when its document changes during Continue', async () => {
    const id = 'retry-private';
    await createControlErrand(id);
    const grant = await beginErrandTakeoverClaim({ errandId: id, expectedEpoch: 1 });
    expect(grant.status).toBe('claimed');
    const close = vi.fn(),
      wake = vi.fn();
    configureErrandControlHooks({
      onCloseErrandTabs: close,
      onWakeErrandAgent: wake,
      onScrubErrandTabs: vi
        .fn()
        .mockResolvedValueOnce({
          scrubbedCount: 0,
          unreadableFrame: true,
          permanentlyTainted: true,
          retry: 'document_changed',
        })
        .mockResolvedValue({ scrubbedCount: 0, unreadableFrame: false, permanentlyTainted: false }),
    });
    const giveBack = () => handbackErrand({ errandId: id, expectedEpoch: 2, mode: 'continue' });
    expect(await giveBack()).toMatchObject({ ok: false, reason: 'page_changing' });
    expect(close).not.toHaveBeenCalled();
    expect(wake).not.toHaveBeenCalled();
    expect(await coordinator.getErrand(id)).toMatchObject({
      controller: 'principal',
      private_mode: 1,
      principal_profile_lease: 'principal',
    });
    expect(await giveBack()).toMatchObject({ ok: true, errand: { controller: 'agent' } });
    expect(wake).toHaveBeenCalledOnce();
  });

  it('unwinds a failed drain and only pauses after the last accepted input has settled', async () => {
    const id = 'control-flow-failure';
    await coordinator.createErrand({
      id,
      threadId: id,
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Browse',
      goal: 'Browse',
      identityContext: 'principal',
      mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
    });
    configureErrandControlHooks({
      onDrainInput: async () => {
        throw new Error('disconnected');
      },
    });
    expect(await beginErrandTakeoverClaim({ errandId: id, expectedEpoch: 1 })).toMatchObject({
      status: 'rejected',
      reason: 'input_draining',
    });
    expect(await coordinator.getErrand(id)).toMatchObject({
      controller: 'agent',
      principal_profile_lease: null,
      input_draining: 0,
    });
    resetErrandControlHooks();
    const next = await coordinator.getErrand(id);
    const grant = await beginErrandTakeoverClaim({ errandId: id, expectedEpoch: next!.control_epoch });
    if (grant.status !== 'claimed') throw new Error('Expected a clean retry');
    const epoch = grant.errand.control_epoch;
    let recorded = false;
    configureErrandControlHooks({
      onDrainInput: async () => {
        recorded = (await coordinator.recordPrincipalInteraction(id, epoch, { possibleSubmission: true })).ok;
      },
    });
    const paused = await handbackErrand({ errandId: id, expectedEpoch: epoch, mode: 'keep_paused' });
    expect(recorded).toBe(true);
    expect(paused).toMatchObject({ ok: true, errand: { controller: 'principal_paused', effect_state: 'unknown' } });
  });

  it.each(['answered', 'expired'] as const)(
    'defers an %s decision when takeover starts during card withdrawal',
    async (outcome) => {
      const id = 'decision-claim-' + outcome;
      await createControlErrand(id);
      const opened = await coordinator.openDecision({
        errandId: id,
        expectedEpoch: 1,
        kind: 'decide',
        approvalId: id,
        prompt: { title: 'Which time?' },
        expiresAt: outcome === 'expired' ? '2026-12-13T11:00:00.000Z' : null,
        now: new Date('2026-12-13T10:00:00.000Z'),
      });
      if (!opened.ok) throw new Error('Expected decision');
      const wake = vi.fn();
      const states: string[] = [];
      configureErrandControlHooks({ onWakeErrandAgent: wake, onStateChange: (e) => states.push(e.controller) });
      const detach = approvalLifecycle.detachApproval;
      const withdrawal = vi.spyOn(approvalLifecycle, 'detachApproval').mockImplementationOnce(async (approvalId) => {
        const claim = await coordinator.requestTakeControl(id, opened.errand.control_epoch);
        if (claim.ok) states.push(claim.errand.controller);
        return detach(approvalId);
      });
      try {
        const answer = await answerErrandDecision({
          errandId: id,
          decisionId: opened.decision.id,
          expectedEpoch: opened.errand.control_epoch,
          answer: { choice: 'afternoon' },
          source: 'web',
          now: new Date('2026-12-13T12:00:00.000Z'),
        });
        expect(answer.ok).toBe(outcome === 'answered');
        expect(withdrawal).toHaveBeenCalledWith(id);
      } finally {
        withdrawal.mockRestore();
      }
      const claimed = await coordinator.getErrand(id);
      if (claimed?.controller !== 'principal_claiming') throw new Error('Expected a claim in progress');
      await recoverPendingErrandDecisionWakes();
      expect(wake).not.toHaveBeenCalled();
      expect(states.at(-1)).toBe('principal_claiming');
      expect((await coordinator.getDecision(opened.decision.id))?.wake_delivered_at).toBeNull();
      await abortErrandTakeoverClaim({ errandId: id, expectedEpoch: claimed.control_epoch });
      await Promise.all([recoverPendingErrandDecisionWakes(), recoverPendingErrandDecisionWakes()]);
      expect(wake).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ controller: 'agent', control_epoch: claimed.control_epoch }),
        'decision_' + outcome,
        expect.objectContaining({ decision_id: opened.decision.id }),
        'errand-decision-' + opened.decision.id,
      );
    },
  );

  it('accepts a principal decision once even if waking the assistant needs a retry', async () => {
    const id = 'decision-retry';
    await coordinator.createErrand({
      id,
      threadId: id,
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Choose',
      goal: 'Choose',
      identityContext: 'principal',
      mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
    });
    const opened = await coordinator.openDecision({
      errandId: id,
      expectedEpoch: 1,
      kind: 'decide',
      prompt: { title: 'Which time?' },
    });
    if (!opened.ok) throw new Error('Expected a decision');
    const wake = vi.fn().mockRejectedValueOnce(new Error('Worker restarting')).mockResolvedValue(undefined);
    configureErrandControlHooks({ onWakeErrandAgent: wake });
    const req = { epoch: opened.errand.control_epoch, decisionId: opened.decision.id, choice: 'afternoon' };
    const posted = await postControl('/browser/' + id + '/decide', req);
    expect(posted.status).toBe(200);
    expect(await coordinator.getOpenDecision(id)).toBeUndefined();
    await recoverPendingErrandDecisionWakes();
    await recoverPendingErrandDecisionWakes();
    expect(wake).toHaveBeenCalledTimes(2);
    expect(wake.mock.calls[0][3]).toBe('errand-decision-' + opened.decision.id);
    expect(wake.mock.calls[1][3]).toBe(wake.mock.calls[0][3]);
  });

  it('refuses an absent or changing tab without claiming the principal profile or losing the page', async () => {
    const id = 'errand-claim-live';
    await coordinator.createErrand({
      id,
      threadId: 'live-claim',
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Checkout',
      goal: 'Check options',
      identityContext: 'principal',
      mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
    });
    const missing = await postControl(`/browser/${id}/claim`, { epoch: 1 });
    expect(missing.status).toBe(409);
    expect(JSON.parse(missing.body).error).toBe('no_live_tab');
    expect(await coordinator.getErrand(id)).toMatchObject({
      controller: 'agent',
      control_epoch: 1,
      principal_profile_lease: null,
    });
    const target = makeFakePage();
    errandCockpit.attachErrand(id, target.page);
    const viewer = await openViewer(id);
    const wrong = await postControl(`/browser/${id}/claim`, { epoch: 1, viewerId: 'unknown' });
    expect(wrong.status).toBe(409);
    expect(await coordinator.getErrand(id)).toMatchObject({ controller: 'agent', control_epoch: 1 });
    const close = vi.fn();
    configureErrandControlHooks({
      onStateChange: (e) => errandCockpit.broadcastErrandState(e),
      onCloseErrandTabs: close,
      onScrubErrandTabs: async () => ({
        scrubbedCount: 0,
        unreadableFrame: true,
        permanentlyTainted: true,
        retry: 'document_changed',
      }),
    });
    const unstable = await postControl(`/browser/${id}/claim`, { epoch: 1, viewerId: viewer.viewerId });
    expect(unstable.status).toBe(409);
    expect(JSON.parse(unstable.body).error).toBe('page_changing');
    expect(close).not.toHaveBeenCalled();
    expect(await coordinator.getErrand(id)).toMatchObject({ controller: 'agent', principal_profile_lease: null });
    expect(errandCockpit.hasLiveErrand(id)).toBe(true);
    configureErrandControlHooks({
      onScrubErrandTabs: async () => ({ scrubbedCount: 0, unreadableFrame: true, permanentlyTainted: true }),
      onCloseErrandTabs: async () => {
        target.setClosed(true);
      },
    });
    const failed = await postControl(`/browser/${id}/claim`, { epoch: 2, viewerId: viewer.viewerId });
    expect(failed.status).toBe(409);
    expect(JSON.parse(failed.body).error).toBe('no_live_tab');
    expect(await coordinator.getErrand(id)).toMatchObject({ controller: 'agent', principal_profile_lease: null });
    viewer.ws.close();
  });

  it('returns pending after a committed handback if only the acknowledgement fails', async () => {
    const id = 'handback-ack-failure';
    await createControlErrand(id);
    const wake = vi.fn().mockResolvedValue(undefined);
    configureErrandControlHooks({ onWakeErrandAgent: wake });
    const claim = await beginErrandTakeoverClaim({ errandId: id, expectedEpoch: 1 });
    expect(claim.status).toBe('claimed');
    const db = getDb();
    await db.exec(`
      CREATE TRIGGER fail_first_ack BEFORE UPDATE OF pending_handback_epoch ON gws_ea_browser_errands
      WHEN OLD.pending_handback_epoch IS NOT NULL AND NEW.pending_handback_epoch IS NULL
      BEGIN SELECT RAISE(ABORT, 'acknowledgement unavailable'); END
    `);
    const post = () => postControl('/browser/' + id + '/handback', { epoch: 2, mode: 'continue' });
    const result = await post();
    expect(result.status).toBe(200);
    expect(JSON.parse(result.body)).toMatchObject({ ok: true, controlEpoch: 3, delivery: 'pending' });
    expect(await coordinator.getErrand(id)).toMatchObject({
      control_epoch: 3,
      pending_handback_epoch: 3,
      principal_profile_lease: null,
    });
    expect(wake).toHaveBeenCalledOnce();
    await db.exec('DROP TRIGGER fail_first_ack');
    await Promise.all([sweepBrowserErrandHolds(), sweepBrowserErrandHolds()]);
    expect((await coordinator.getErrand(id))?.pending_handback_epoch).toBeNull();
    expect(JSON.parse((await post()).body)).toMatchObject({ ok: true, controlEpoch: 3, delivery: 'delivered' });
    expect(wake.mock.calls.map((args) => args[3])).toEqual([
      'errand-handback-' + id + '-3',
      'errand-handback-' + id + '-3',
    ]);
  });

  it('keeps an ambiguous handback fenced, recovers notification failure and accepts only the matching retry', async () => {
    const id = 'errand-handback-wake';
    await coordinator.createErrand({
      id,
      threadId: 'retry-wake',
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Checkout',
      goal: 'Check options',
      identityContext: 'principal',
      mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
    });
    const wake = vi.fn().mockRejectedValueOnce(new Error('temporary mailbox failure')).mockResolvedValue(undefined);
    configureErrandControlHooks({ onWakeErrandAgent: wake });
    await beginErrandTakeoverClaim({ errandId: id, expectedEpoch: 1 });
    const touched = await coordinator.recordPrincipalInteraction(id, 2, { possibleSubmission: true });
    if (!touched.ok) throw new Error('Expected pending submission');
    const post = () => postControl(`/browser/${id}/handback`, { epoch: 2, mode: 'continue' });
    const committed = await post();
    expect(committed.status).toBe(200);
    expect(JSON.parse(committed.body)).toMatchObject({
      controller: 'reconciling',
      effectState: 'unknown',
      delivery: 'pending',
    });
    expect((await coordinator.getErrand(id))?.effect_attempt_id).toBe(touched.errand.effect_attempt_id);
    await Promise.all([sweepBrowserErrandHolds(), sweepBrowserErrandHolds()]);
    expect(wake).toHaveBeenCalledTimes(2);
    expect(wake.mock.calls[0]?.[3]).toBe('errand-handback-' + id + '-3');
    expect(wake.mock.calls[1]?.[3]).toBe(wake.mock.calls[0]?.[3]);
    expect(JSON.parse((await post()).body)).toMatchObject({ ok: true, controlEpoch: 3, delivery: 'delivered' });
    const stale = await postControl(`/browser/${id}/handback`, {
      epoch: 2,
      mode: 'continue',
      possibleSubmission: false,
    });
    expect(stale.status).toBe(409);
    expect(wake).toHaveBeenCalledTimes(2);
  });

  it('only clears a touch from the current grant on an explicit no, preserving prior unknown outcomes', async () => {
    for (const prior of [true, false]) {
      const id = 'errand-touch-' + String(prior);
      await coordinator.createErrand({
        id,
        threadId: id,
        sourceAgentGroupId: 'main',
        isMainDelegator: true,
        title: 'Checkout',
        goal: 'Check options',
        identityContext: 'principal',
        mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
      });
      if (prior) await coordinator.markEffectUnknown(id, 'unknown_submit');
      const original = await coordinator.getErrand(id);
      await beginErrandTakeoverClaim({ errandId: id, expectedEpoch: 1 });
      const interaction = await coordinator.recordPrincipalInteraction(id, 2, { possibleSubmission: true });
      if (!interaction.ok) throw new Error('Expected principal control');
      const request = { errandId: id, expectedEpoch: 2, mode: 'continue', askBeforeReturn: true } as const;
      if (!prior) {
        const prompt = await handbackErrand(request);
        expect(prompt).toMatchObject({
          ok: false,
          reason: 'confirm_submission',
          touchId: interaction.errand.effect_attempt_id,
        });
      }
      const result = await handbackErrand({
        ...request,
        possibleSubmission: false,
        touchId: prior ? undefined : interaction.errand.effect_attempt_id!,
      });
      if (!result.ok) throw new Error(result.reason);
      expect(result.errand.effect_state).toBe(prior ? 'unknown' : 'none');
      expect(result.errand.effect_attempt_id).toBe(original?.effect_attempt_id);
    }
  });

  it('releases a lost tab without waking the agent, then offers an explicit return for verification', async () => {
    const id = 'errand-closed-tab';
    await coordinator.createErrand({
      id,
      threadId: 'closed-tab',
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Checkout',
      goal: 'Check options',
      identityContext: 'principal',
      mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
    });
    const target = makeFakePage();
    errandCockpit.attachErrand(id, target.page);
    const wake = vi.fn();
    configureErrandControlHooks({
      onStateChange: (e) => errandCockpit.broadcastErrandState(e),
      onViewerState: (key) => errandCockpit.viewerState(key),
      onWakeErrandAgent: wake,
    });
    const viewer = await openViewer(id);
    expect((await postControl(`/browser/${id}/claim`, { epoch: 1, viewerId: viewer.viewerId })).status).toBe(200);
    target.setClosed(true);
    target.emitter.emit('close');
    await vi.waitFor(async () =>
      expect(await coordinator.getErrand(id)).toMatchObject({
        controller: 'principal_interrupted',
        principal_profile_lease: null,
        private_mode: 0,
        control_epoch: 3,
      }),
    );
    expect(wake).not.toHaveBeenCalled();
    const detail = await httpCall(port, { path: `/browser/${id}`, headers: { 'cf-access-jwt-assertion': PRINCIPAL } });
    expect(detail.body).toContain('Ask assistant to check');
    const back = await postControl(`/browser/${id}/handback`, { epoch: 3, mode: 'continue' });
    expect(back.status).toBe(200);
    expect(await coordinator.getErrand(id)).toMatchObject({ controller: 'reconciling', reconciliation_required: 1 });
    expect(wake).toHaveBeenCalledTimes(1);
  });

  it('repairs missed disconnects and only interrupts after the last live tab is gone', async () => {
    const id = 'errand-lost-event';
    await coordinator.createErrand({
      id,
      threadId: 'lost-event',
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Checkout',
      goal: 'Check options',
      identityContext: 'principal',
      mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
    });
    const fake = makeFakePage();
    errandCockpit.attachErrand(id, fake.page);
    configureErrandControlHooks({ onViewerState: (key) => errandCockpit.viewerState(key) });
    await beginErrandTakeoverClaim({ errandId: id, expectedEpoch: 1 });
    await sweepBrowserErrandHolds();
    expect(await coordinator.getErrand(id)).toMatchObject({
      controller: 'principal_frozen',
      principal_profile_lease: 'principal',
    });
    await coordinator.updateErrandLocation(id, { currentUrl: 'https://private.example/account?ticket=private-link' });
    const detail = () => httpCall(port, { path: `/browser/${id}`, headers: { 'cf-access-jwt-assertion': PRINCIPAL } });
    expect((await detail()).body).not.toContain('private-link');
    const index = await httpCall(port, { path: '/browser', headers: { 'cf-access-jwt-assertion': PRINCIPAL } });
    expect(index.status).toBe(200);
    expect(index.body).not.toContain('private.example');
    fake.setClosed(true);
    const offline = await detail();
    expect(offline.body).not.toContain('private-link');
    expect(offline.body).not.toContain('/resume"');
    expect(offline.body).toContain('Ask assistant to check');
    await sweepBrowserErrandHolds();
    expect(await coordinator.getErrand(id)).toMatchObject({
      controller: 'principal_interrupted',
      principal_profile_lease: null,
    });
  });

  it.each([
    { type: 'text', text: 'one-time code' },
    { type: 'key', key: '6', action: 'press' },
    { type: 'key', key: 'ArrowDown', action: 'press' },
    { type: 'command', name: 'insertNewline' },
  ])('requires a handback decision after a potential auto-submit via $type (case %i)', async (message) => {
    const id = 'auto-submit';
    const page = await attachTestTab(id);
    const viewer = await openViewer(id);
    try {
      expect((await postControl('/browser/' + id + '/claim', { epoch: 1, viewerId: viewer.viewerId })).status).toBe(
        200,
      );
      viewer.ws.send(JSON.stringify(message));
      await vi.waitFor(() => expect(page.cdp.calls.some((c) => c.method.startsWith('Input.'))).toBe(true));
      const reply = await handbackErrand({ errandId: id, expectedEpoch: 2, mode: 'continue', askBeforeReturn: true });
      expect(reply).toMatchObject({ ok: false, reason: 'confirm_submission', touchId: expect.any(String) });
      expect(await coordinator.getErrand(id)).toMatchObject({ controller: 'principal', effect_state: 'unknown' });
    } finally {
      viewer.ws.close();
    }
  });

  it('retries a failed watch capture after a still cancels the motion refresh', async () => {
    const id = 'watch-refresh-retry';
    const target = await attachTestTab(id);
    const viewer = await openViewer(id);
    try {
      const send = target.cdp.send.bind(target.cdp);
      const requests: unknown[] = [];
      target.cdp.send = async (method, params) => {
        if (method === 'Page.captureScreenshot') {
          const attempt = requests.push(params);
          if (attempt === 1 || attempt === 4) throw new Error('Viewport temporarily unavailable');
          if (attempt === 2) await new Promise((resolve) => setTimeout(resolve, 100));
        }
        return send(method, params);
      };
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      // The navigation retry queues behind a motion capture. Its still then cancels the settle timer.
      target.setUrl('https://shop.example/checkout');
      await vi.advanceTimersByTimeAsync(880);
      target.emitFrame();
      await vi.advanceTimersByTimeAsync(300);
      expect(requests).toMatchObject([{ format: 'png' }, { format: 'jpeg' }, { format: 'png' }]);

      target.cdp.emit('Page.screencastFrame', {
        data: TINY_JPEG_B64,
        metadata: { deviceWidth: 1280, deviceHeight: 723 },
        sessionId: 2,
      });
      await vi.advanceTimersByTimeAsync(400);
      expect(requests).toHaveLength(4);
      await vi.advanceTimersByTimeAsync(1000);
      expect(requests).toHaveLength(5);
      expect(requests.at(-1)).toMatchObject({ format: 'png' });
    } finally {
      vi.useRealTimers();
      viewer.ws.close();
    }
  });

  it('coalesces cropped motion while a full-height capture is still encoding, then sharpens at rest', async () => {
    const id = 'motion-queue';
    const target = await attachTestTab(id);
    const viewer = await openViewer(id);
    try {
      expect((await postControl('/browser/' + id + '/claim', { epoch: 1, viewerId: viewer.viewerId })).status).toBe(
        200,
      );
      const send = target.cdp.send.bind(target.cdp);
      const requests: unknown[] = [];
      let release!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      target.cdp.send = async (method, params) => {
        if (method === 'Page.captureScreenshot') {
          requests.push(params);
          if (requests.length === 1) await pending;
        }
        return send(method, params);
      };
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const motion = async (seq: number) => {
        target.cdp.emit('Page.screencastFrame', {
          data: Buffer.from('motion-' + seq).toString('base64'),
          metadata: { deviceWidth: 1280, deviceHeight: 723 },
          sessionId: seq,
        });
        await vi.advanceTimersByTimeAsync(120);
      };
      for (let seq = 1; seq <= 6; seq++) await motion(seq);
      expect(requests).toHaveLength(1);
      expect(target.cdp.calls.filter((c) => c.method === 'Page.screencastFrameAck')).toHaveLength(6);
      release();
      await vi.advanceTimersByTimeAsync(220);
      expect(requests).toHaveLength(2);
      expect(requests[1]).toMatchObject({ format: 'jpeg', clip: { width: 1280, height: 800 } });
      await vi.advanceTimersByTimeAsync(500);
      expect(requests).toHaveLength(3);
      expect(requests[2]).toMatchObject({ format: 'png', clip: { width: 1280, height: 800 } });
    } finally {
      vi.useRealTimers();
      viewer.ws.close();
    }
  });

  it('uses Chrome viewport geometry for stills and rejects future or out-of-frame pointer presses', async () => {
    const id = 'tall-view';
    await coordinator.createErrand({
      id,
      threadId: id,
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Calendar',
      goal: 'Check dates',
      identityContext: 'principal',
      mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
    });
    const target = makeFakePage();
    const send = target.cdp.send.bind(target.cdp);
    target.cdp.send = async (method, params) =>
      method === 'Page.getLayoutMetrics'
        ? { cssVisualViewport: { pageX: 0, pageY: 87, scale: 1, clientWidth: 1200, clientHeight: 1224 } }
        : send(method, params);
    errandCockpit.attachErrand(id, target.page);
    configureErrandControlHooks({ onStateChange: (e) => errandCockpit.broadcastErrandState(e) });
    const viewer = await openViewer(id);
    expect((await postControl(`/browser/${id}/claim`, { epoch: 1, viewerId: viewer.viewerId })).status).toBe(200);
    const meta = viewer.messages.filter((m) => m.type === 'frame_meta').at(-1);
    expect(meta).toMatchObject({ width: 1200, height: 1224 });
    // A smaller Chrome window can clip the physical surface independently of the emulated page.
    const cropped = { data: TINY_JPEG_B64, metadata: { deviceWidth: 1200, deviceHeight: 1137 }, sessionId: 33 };
    const captures = () => target.cdp.calls.filter((c) => c.method === 'Page.captureScreenshot');
    const count = captures().length;
    target.cdp.emit('Page.screencastFrame', cropped);
    await vi.waitFor(() => {
      expect(captures().length).toBeGreaterThan(count);
      expect(captures().at(-1)?.params).toMatchObject({
        clip: { x: 0, y: 87, width: 1200, height: 1224, scale: 1 },
      });
      const frame = viewer.messages.filter((m) => m.type === 'frame_meta').at(-1);
      expect(frame?.seq).toBeGreaterThan(meta!.seq!);
      expect(frame).toMatchObject({ width: 1200, height: 1224 });
    });
    target.cdp.emit('Page.screencastFrame', cropped);
    expect(viewer.messages.filter((m) => m.type === 'frame_meta')).not.toContainEqual(
      expect.objectContaining({ height: 1137 }),
    );
    const fresh = viewer.messages.filter((m) => m.type === 'frame_meta').at(-1);
    const press = (x: number, y: number, frameSeq?: number | string) => {
      viewer.ws.send(JSON.stringify({ type: 'pointerdown', button: 'left', x, y, frameSeq }));
      viewer.ws.send(JSON.stringify({ type: 'pointerup', button: 'left', x, y }));
    };
    press(10, 10);
    press(10, 10, 'invalid');
    press(10, 10, 99999);
    press(10, 10, meta!.seq!);
    press(1200, 600, fresh!.seq!);
    press(10, 1224, fresh!.seq!);
    press(900, 1101, fresh!.seq!);
    const dispatched = () =>
      target.cdp.calls.filter(
        (c) => c.method === 'Input.dispatchMouseEvent' && (c.params as { type: string }).type === 'mousePressed',
      );
    await vi.waitFor(() => expect(dispatched().some((c) => (c.params as { y: number }).y === 1101)).toBe(true));
    expect(dispatched()).toHaveLength(1);
    viewer.ws.close();
  });

  it('waits for the initiating viewer to paint before allowing input and freezes on loss during attachment', async () => {
    const id = 'errand-first-paint';
    await coordinator.createErrand({
      id,
      threadId: 'paint',
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Checkout',
      goal: 'Check options',
      identityContext: 'principal',
      mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
    });
    const target = makeFakePage();
    errandCockpit.attachErrand(id, target.page);
    configureErrandControlHooks({ onStateChange: (e) => errandCockpit.broadcastErrandState(e) });
    const viewer = await openViewer(id, false);
    const transfer = postControl(`/browser/${id}/claim`, { epoch: 1, viewerId: viewer.viewerId });
    await waitForMessage(viewer.messages, (m) => (m as { role?: string }).role === 'attaching');
    const other = await openViewer(id);
    expect(other.messages.some((m) => m.role === 'control' || m.type === 'frame_meta')).toBe(false);
    viewer.ws.send(JSON.stringify({ type: 'frame_ack', seq: 999999 }));
    viewer.ws.send(JSON.stringify({ type: 'text', text: 'premature' }));
    viewer.ws.close();
    expect((await transfer).status).toBe(409);
    expect(target.cdp.calls.some((c) => c.method.startsWith('Input.'))).toBe(false);
    const current = await coordinator.getErrand(id);
    expect(current?.controller).toBe('principal_frozen');
    const resumed = await postControl(`/browser/${id}/resume`, {
      epoch: current?.control_epoch,
      viewerId: other.viewerId,
    });
    expect(resumed.status).toBe(200);
    expect(other.messages.some((m) => m.role === 'control')).toBe(true);
    other.ws.close();
  });

  it('exercises /status, /claim, /claim-abort, /claim-confirm, /claim-device, /resume, /handback routes, static data-browser-action forms, and judge_in_flight rollback', async () => {
    const db = getDb();
    const created = await coordinator.createErrand({
      id: 'errand-http-1',
      threadId: 'thread-http-1',
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Flight Booking',
      goal: 'Prepare checkout',
      identityContext: 'assistant',
      mandate: {
        spend: { mode: 'up_to', currency: 'USD', maxMinor: 50_000 },
        effects: ['navigate', 'pay_via_pay_tool'],
      },
    });
    if (!created.ok) throw new Error(created.message);

    const page = makeFakePage();
    errandCockpit.attachErrand('errand-http-1', page.page);
    const first = await openViewer('errand-http-1');
    let viewerId = first.viewerId;
    const postJson = (routePath: string, payload: Record<string, unknown>) =>
      postControl(routePath, { ...payload, viewerId });

    // GET /status returns live errand state JSON.
    const statusRes = await httpCall(port, {
      path: '/browser/errand-http-1/status',
      headers: { 'cf-access-jwt-assertion': PRINCIPAL, 'sec-fetch-site': 'same-origin' },
    });
    expect(statusRes.status).toBe(200);
    expect(JSON.parse(statusRes.body)).toMatchObject({
      kind: 'errand',
      errandId: 'errand-http-1',
      controller: 'agent',
      controlEpoch: 1,
    });

    // Seed pre-press payment intent so /claim returns confirm_cancel_payment, then test /claim-abort and /claim-confirm.
    const now = '2026-12-13T10:00:00.000Z';
    await db.run(
      `INSERT INTO sessions (id, agent_group_id, messaging_group_id, thread_id, agent_provider, status, container_status, last_active, created_at)
       VALUES ('sess-http-1', 'browser', NULL, 'thread-http-1', 'claude', 'active', 'idle', ?, ?)`,
      now,
      now,
    );
    await db.run(
      `INSERT INTO gws_ea_browser_payment_intents (
        id, job_id, request_id, attempt_seq, site, provider_id, approval_mode, instrument_kind,
        state, cancel_requested, idempotency_key, facts_json, bounds_json, surface_json, expires_at, created_at, updated_at
      ) VALUES (
        'intent-http-1', 'errand-http-1', 'req-http-1', 1, 'air.example', 'link', 'external', 'card',
        'awaiting_approval', 0, 'idem-http-1', '{"currency":"USD","totalText":"250.00"}', '{}', '{}', '2026-12-13T12:00:00.000Z', ?, ?
      )`,
      now,
      now,
    );
    configureErrandControlHooks({
      onStateChange: (e) => errandCockpit.broadcastErrandState(e),
      onControlEvict: (id, epoch) => errandCockpit.evictPriorController(id, epoch),
      onCancelRemotePayment: vi.fn().mockResolvedValue({ cancelled: true }),
      onCleanPaymentDom: vi.fn().mockResolvedValue(undefined),
    });

    const claim1 = await postJson('/browser/errand-http-1/claim', { epoch: 1 });
    expect(claim1.status).toBe(200);
    const claim1Body = JSON.parse(claim1.body) as { status: string; controlEpoch: number };
    expect(claim1Body.status).toBe('confirm_cancel_payment');

    const abort1 = await postJson('/browser/errand-http-1/claim-abort', { epoch: claim1Body.controlEpoch });
    expect(abort1.status).toBe(200);
    const abort1Body = JSON.parse(abort1.body) as { ok: boolean; controlEpoch: number; controller: string };
    expect(abort1Body).toMatchObject({ ok: true, controller: 'agent' });

    const claim2 = await postJson('/browser/errand-http-1/claim', { epoch: abort1Body.controlEpoch });
    expect(claim2.status).toBe(200);
    const claim2Body = JSON.parse(claim2.body) as { status: string; controlEpoch: number };
    expect(claim2Body.status).toBe('confirm_cancel_payment');

    const confirm2 = await postJson('/browser/errand-http-1/claim-confirm', { epoch: claim2Body.controlEpoch });
    expect(confirm2.status).toBe(200);
    const confirm2Body = JSON.parse(confirm2.body) as { status: string; controlEpoch: number };
    expect(confirm2Body.status).toBe('claimed');

    const second = await openViewer('errand-http-1');
    viewerId = second.viewerId;
    // /claim-device rotates epoch.
    const deviceRes = await postJson('/browser/errand-http-1/claim-device', { epoch: confirm2Body.controlEpoch });
    expect(deviceRes.status).toBe(200);
    const deviceBody = JSON.parse(deviceRes.body) as { ok: boolean; controlEpoch: number };
    expect(deviceBody.controlEpoch).toBe(confirm2Body.controlEpoch + 1);

    // A paused live tab can resume over a new or existing watch connection.
    const pauseRes = await postJson('/browser/errand-http-1/handback', {
      epoch: deviceBody.controlEpoch,
      mode: 'keep_paused',
    });
    expect(pauseRes.status).toBe(200);
    const pauseBody = JSON.parse(pauseRes.body) as { ok: boolean; controlEpoch: number; controller: string };
    expect(pauseBody.controller).toBe('principal_paused');
    expect(pauseBody.controlEpoch).toBe(deviceBody.controlEpoch + 1);

    const staticView = await httpCall(port, {
      path: '/browser/errand-http-1',
      headers: { 'cf-access-jwt-assertion': PRINCIPAL },
    });
    expect(staticView.status).toBe(200);
    expect(staticView.body).toContain('cockpit-root');
    expect(staticView.body).not.toMatch(/<form[^>]*data-send/iu);

    const resumeRes = await postJson('/browser/errand-http-1/resume', { epoch: pauseBody.controlEpoch });
    expect(resumeRes.status).toBe(200);
    const resumeBody = JSON.parse(resumeRes.body) as { ok: boolean; controlEpoch: number };
    expect(resumeBody.ok).toBe(true);
    expect(resumeBody.controlEpoch).toBe(pauseBody.controlEpoch + 1);

    const finishRes = await postJson('/browser/errand-http-1/handback', {
      epoch: resumeBody.controlEpoch,
      mode: 'finished',
    });
    expect(finishRes.status).toBe(200);
    expect(JSON.parse(finishRes.body)).toMatchObject({ ok: true, controller: 'completed' });

    // If confirmPrincipalControl fails (judge_in_flight stays 1), beginErrandTakeoverClaim rolls back cleanly instead of wedging in principal_claiming.
    const stuckJudge = await coordinator.createErrand({
      id: 'errand-judge-stuck',
      threadId: 'thread-judge-stuck',
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Judge Busy',
      goal: 'Check flight',
      identityContext: 'assistant',
      mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
    });
    if (!stuckJudge.ok) throw new Error(stuckJudge.message);
    await db.run("UPDATE gws_ea_browser_errands SET judge_in_flight = 1 WHERE id = 'errand-judge-stuck'");

    const rejectedClaim = await beginErrandTakeoverClaim({ errandId: 'errand-judge-stuck', expectedEpoch: 1 });
    expect(rejectedClaim).toMatchObject({ status: 'rejected', reason: 'judge_in_flight' });
    const afterReject = await coordinator.getErrand('errand-judge-stuck');
    expect(afterReject?.controller).toBe('agent');
  });

  it('handles modal_dialog_reply, modal_filechooser_cancel, switch_tab, default onPrincipalInteracted, concurrent control upgrades, and sweepBrowserErrandHolds', async () => {
    const created = await coordinator.createErrand({
      id: 'errand-ws-extra',
      threadId: 'thread-ws-extra',
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Interactive Errand',
      goal: 'Resolve dialogs and switch tabs',
      identityContext: 'assistant',
      mandate: { spend: { mode: 'none' }, effects: ['navigate', 'fill'] },
    });
    if (!created.ok) throw new Error(created.message);

    const fake1 = makeFakePage('https://tickets.example/step1');
    const fake2 = makeFakePage('https://tickets.example/step2');
    const selectViewerTab = vi.fn();
    let tabListener:
      | ((
          errandId: string,
          tabs: ReadonlyArray<{
            tabId: string;
            url: string;
            openerTabId: string | null;
            activeForAgent: boolean;
            activeForViewer: boolean;
          }>,
        ) => void)
      | undefined;
    let activeViewerPage = fake1.page;
    const fakeTabManager = {
      tabsForErrand: () => [
        {
          tabId: 'tab-1',
          url: fake1.page.url(),
          openerTabId: null,
          activeForAgent: true,
          activeForViewer: activeViewerPage === fake1.page,
        },
        {
          tabId: 'tab-2',
          url: fake2.page.url(),
          openerTabId: 'tab-1',
          activeForAgent: false,
          activeForViewer: activeViewerPage === fake2.page,
        },
      ],
      activeTabForViewer: () => activeViewerPage,
      selectViewerTab: (eid: string, tid: string) => {
        selectViewerTab(eid, tid);
        activeViewerPage = tid === 'tab-2' ? fake2.page : fake1.page;
        tabListener?.(eid, fakeTabManager.tabsForErrand());
      },
      onTabChange: (fn: NonNullable<typeof tabListener>) => {
        tabListener = fn;
        return () => {
          tabListener = undefined;
        };
      },
    };

    const modalController = attachModalController(fake1.page, { autoDismissDialogs: false });
    errandCockpit.attachErrand('errand-ws-extra', fake1.page, {
      tabManager: fakeTabManager as unknown as ErrandTabManager,
      tabId: 'tab-1',
    });

    const claimed = await beginErrandTakeoverClaim({ errandId: 'errand-ws-extra', expectedEpoch: 1 });
    if (claimed.status !== 'claimed') throw new Error('expected claimed');

    // An upgrade alone must never steal a pending grant, even from a second principal window.
    const [sockA, sockB] = await Promise.all([openViewer('errand-ws-extra'), openViewer('errand-ws-extra')]);
    expect([sockA, sockB].map((s) => s.messages[0]?.role)).toEqual(['watch', 'watch']);
    const bound = errandCockpit.controlViewer('errand-ws-extra', sockA.viewerId);
    expect(await bound.attach(claimed.errand)).toBe(true);
    expect(await errandCockpit.controlViewer('errand-ws-extra', sockB.viewerId).attach(claimed.errand)).toBe(false);
    const controller = { ws: sockA.ws, msgs: sockA.messages };
    const watcher = { ws: sockB.ws, msgs: sockB.messages };

    // Default onPrincipalInteracted records principal_touched = 1 & effect_state = 'unknown' on pointerdown.
    controller.ws.send(
      JSON.stringify({
        type: 'pointerdown',
        frameSeq: renderedFrame(controller.ws),
        x: 80,
        y: 120,
        button: 'left',
        clickCount: 1,
      }),
    );
    await vi.waitFor(async () => {
      await errandCockpit.drainInput('errand-ws-extra');
      const touched = await coordinator.getErrand('errand-ws-extra');
      expect(touched?.principal_touched).toBe(1);
      expect(touched?.effect_state).toBe('unknown');
    });

    // modal_dialog_reply resolves native JS dialog and clears modal banner.
    const acceptSpy = vi.fn().mockResolvedValue(undefined);
    const dismissSpy = vi.fn().mockResolvedValue(undefined);
    fake1.emitter.emit('dialog', {
      type: () => 'prompt',
      message: () => 'Enter promo code',
      defaultValue: () => '',
      accept: acceptSpy,
      dismiss: dismissSpy,
    });
    const dialogModal = (await waitForMessage(
      controller.msgs,
      (m) =>
        (m as { type?: string; modal?: { kind?: string } }).type === 'modal' &&
        (m as { modal?: { kind?: string } }).modal?.kind === 'dialog',
    )) as { modal: { id: string } };
    controller.msgs.length = 0;
    controller.ws.send(
      JSON.stringify({ type: 'modal_dialog_reply', id: dialogModal.modal.id, accept: true, promptText: 'VIP2026' }),
    );
    await waitForMessage(
      controller.msgs,
      (m) => (m as { type?: string; modal?: unknown }).type === 'modal' && (m as { modal?: unknown }).modal === null,
    );
    expect(acceptSpy).toHaveBeenCalledWith('VIP2026');
    expect(dismissSpy).not.toHaveBeenCalled();

    // modal_filechooser_cancel resolves pending filechooser with [] and clears modal.
    const setFilesSpy = vi.fn().mockResolvedValue(undefined);
    fake1.emitter.emit('filechooser', {
      isMultiple: () => false,
      setFiles: setFilesSpy,
    } as unknown as FileChooser);
    const chooserId = modalController.publicStates().find((m) => m.kind === 'filechooser')!.id;
    controller.ws.send(JSON.stringify({ type: 'modal_filechooser_cancel', id: chooserId }));
    await new Promise((r) => setTimeout(r, 40));
    expect(setFilesSpy).toHaveBeenCalledWith([]);

    // switch_tab invokes tabManager.selectViewerTab and updates cockpit active tab.
    controller.ws.send(JSON.stringify({ type: 'switch_tab', tabId: 'tab-2' }));
    await waitForMessage(
      controller.msgs,
      (m) =>
        (m as { type?: string; activeTabId?: string }).type === 'state' &&
        (m as { activeTabId?: string }).activeTabId === 'tab-2',
    );
    expect(selectViewerTab).toHaveBeenCalledWith('errand-ws-extra', 'tab-2');

    watcher.ws.close();
    controller.ws.close();

    // sweepBrowserErrandHolds expires past-TTL principal holds, closes tabs, and wakes waiting errands.
    const holder = await coordinator.createErrand({
      id: 'errand-hold-exp',
      threadId: 'thread-hold-exp',
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Expired Hold',
      goal: 'Sign in on example',
      identityContext: 'principal',
      mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
    });
    if (!holder.ok) throw new Error(holder.message);
    const startAt = new Date('2026-12-13T10:00:00.000Z');
    const cHold = await beginErrandTakeoverClaim({ errandId: 'errand-hold-exp', expectedEpoch: 1, now: startAt });
    if (cHold.status !== 'claimed') throw new Error('expected hold claim');
    const frozenHold = await freezeErrandOnDisconnect({
      errandId: 'errand-hold-exp',
      expectedEpoch: cHold.errand.control_epoch,
      now: startAt,
    });
    expect(frozenHold.ok).toBe(true);

    const waiter = await coordinator.createErrand({
      id: 'errand-hold-waiter',
      threadId: 'thread-hold-waiter',
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Waiting Principal Errand',
      goal: 'Next principal errand',
      identityContext: 'principal',
      mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
      now: startAt,
    });
    if (!waiter.ok) throw new Error(waiter.message);
    const waiterAdmit = await coordinator.admit({
      errandId: 'errand-hold-waiter',
      expectedEpoch: 1,
      actor: 'agent',
      effect: 'navigate',
    });
    expect(waiterAdmit).toMatchObject({ admitted: false, reason: 'waiting_for_profile' });

    const closedTabs: string[] = [];
    const wokenWaiters: string[][] = [];
    configureErrandControlHooks({
      onCloseErrandTabs: async (eid) => {
        closedTabs.push(eid);
      },
      onWakeWaitingErrands: async (ids) => {
        wokenWaiters.push([...ids]);
      },
    });

    const swept = await sweepBrowserErrandHolds(new Date('2026-12-13T13:00:00.000Z'));
    expect(swept).toContain('errand-hold-exp');
    expect(closedTabs).toContain('errand-hold-exp');
    expect(wokenWaiters.flat()).toContain('errand-hold-waiter');
    expect((await coordinator.getErrand('errand-hold-exp'))?.controller).toBe('cancelled');
  });

  it('revalidates control ownership across async upgrade gap and preserves grant when unchanged', async () => {
    const created = await coordinator.createErrand({
      id: 'errand-upgrade-race',
      threadId: 'thread-upgrade-race',
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Upgrade Race',
      goal: 'Verify control admission',
      identityContext: 'principal',
      mandate: { spend: { mode: 'none' }, effects: ['navigate', 'fill'] },
    });
    if (!created.ok) throw new Error(created.message);

    const fake = makeFakePage('https://shop.example/pay');
    errandCockpit.attachErrand('errand-upgrade-race', fake.page);
    configureErrandControlHooks({
      onStateChange: (e) => errandCockpit.broadcastErrandState(e),
    });

    const claimed = await beginErrandTakeoverClaim({ errandId: 'errand-upgrade-race', expectedEpoch: 1 });
    if (claimed.status !== 'claimed') throw new Error('expected claimed');

    // Pause getOpenDecision once so handback completes before upgrade finishes.
    let decisionEntered!: () => void;
    let releaseDecision!: () => void;
    const enteredPromise = new Promise<void>((r) => {
      decisionEntered = r;
    });
    const origGetOpenDecision = ErrandControlCoordinator.prototype.getOpenDecision;
    const decisionSpy = vi
      .spyOn(ErrandControlCoordinator.prototype, 'getOpenDecision')
      .mockImplementationOnce(async function (this: ErrandControlCoordinator, id: string) {
        decisionEntered();
        await new Promise<void>((r) => {
          releaseDecision = r;
        });
        return origGetOpenDecision.call(this, id);
      });

    try {
      const staleCtrl = new WebSocket(`ws://127.0.0.1:${port}/browser/errand-upgrade-race/ws?mode=control`, {
        headers: { host: HOST },
      });
      const staleMsgs: unknown[] = [];
      staleCtrl.on('message', (data, isBinary) => {
        if (!isBinary) staleMsgs.push(JSON.parse(data.toString('utf8')));
      });
      const openPromise = new Promise<void>((resolve, reject) => {
        staleCtrl.once('open', () => resolve());
        staleCtrl.once('error', reject);
      });

      await enteredPromise;
      const handedBack = await handbackErrand({
        errandId: 'errand-upgrade-race',
        expectedEpoch: claimed.errand.control_epoch,
        mode: 'continue',
        possibleSubmission: true,
      });
      expect(handedBack.ok).toBe(true);
      releaseDecision();
      await openPromise;

      const stateMsg = (await waitForMessage(staleMsgs, (m) => (m as { type?: string }).type === 'errand_state')) as {
        role?: string;
        controller?: string;
        controlEpoch?: number;
      };
      expect(stateMsg.role).toBe('watch');
      expect(stateMsg.controller).toBe('reconciling');
      expect(stateMsg.controlEpoch).toBe(handedBack.ok ? handedBack.errand.control_epoch : -1);

      // Stale socket must not be able to dispatch browser input.
      staleCtrl.send(JSON.stringify({ type: 'text', text: 'must-not-type' }));
      await waitForMessage(staleMsgs, (m) => (m as { code?: string }).code === 'watch_only');
      expect(fake.cdp.calls.some((c) => c.method === 'Input.insertText')).toBe(false);
      staleCtrl.close();
    } finally {
      decisionSpy.mockRestore();
    }

    // Positive path: fresh claim with unchanged epoch and no control socket grants control.
    const latest = await coordinator.getErrand('errand-upgrade-race');
    const reclaimed = await beginErrandTakeoverClaim({
      errandId: 'errand-upgrade-race',
      expectedEpoch: latest!.control_epoch,
    });
    if (reclaimed.status !== 'claimed') throw new Error('expected reclaimed');
    const goodCtrl = new WebSocket(`ws://127.0.0.1:${port}/browser/errand-upgrade-race/ws`, {
      headers: { host: HOST },
    });
    const goodMsgs: unknown[] = [];
    goodCtrl.on('message', (data, isBinary) => {
      if (!isBinary) goodMsgs.push(JSON.parse(data.toString('utf8')));
    });
    await attachReservedViewer(goodCtrl, errandCockpit);
    const granted = (await waitForMessage(goodMsgs, (m) => (m as { role?: string }).role === 'control')) as {
      role?: string;
      controller?: string;
    };
    expect(granted.role).toBe('control');
    expect(granted.controller).toBe('principal');
    goodCtrl.close();
  });

  it('fences tab switches, broadcasts new tab modal state, and discards stale navigation history', async () => {
    const created = await coordinator.createErrand({
      id: 'errand-tab-race',
      threadId: 'thread-tab-race',
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Tab Switch Race',
      goal: 'Verify tab switch ordering and modals',
      identityContext: 'principal',
      mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
    });
    if (!created.ok) throw new Error(created.message);

    const tabA = makeFakePage('https://a.example/step1');
    const tabB = makeFakePage('https://b.example/step2');
    const tabC = makeFakePage('https://c.example/step3');
    attachModalController(tabA.page, { autoDismissDialogs: false });
    attachModalController(tabB.page, { autoDismissDialogs: false });
    attachModalController(tabC.page, { autoDismissDialogs: false });

    // Open a file chooser on tab A.
    tabA.emitter.emit('filechooser', { isMultiple: () => false, setFiles: vi.fn() } as unknown as FileChooser);

    let detachAStarted!: () => void;
    let releaseDetachA!: () => void;
    const detachAStartedPromise = new Promise<void>((r) => {
      detachAStarted = r;
    });
    let detachACompleted = false;
    tabA.cdp.detach = async () => {
      detachAStarted();
      await new Promise<void>((r) => {
        releaseDetachA = r;
      });
      detachACompleted = true;
    };

    let historyAStarted!: () => void;
    let releaseHistoryA!: () => void;
    const historyAStartedPromise = new Promise<void>((r) => {
      historyAStarted = r;
    });
    let blockNextHistoryA = false;
    const origSendA = tabA.cdp.send.bind(tabA.cdp);
    tabA.cdp.send = async (method: string, params?: unknown) => {
      if (method === 'Page.getNavigationHistory' && blockNextHistoryA) {
        blockNextHistoryA = false;
        historyAStarted();
        await new Promise<void>((r) => {
          releaseHistoryA = r;
        });
        return {
          currentIndex: 1,
          entries: [
            { id: 1, url: 'https://a.example/prev' },
            { id: 2, url: 'https://a.example/step1' },
          ],
        };
      }
      return origSendA(method, params);
    };

    let activeViewerTabId = 'tab-a';
    const pages = new Map<string, Page>([
      ['tab-a', tabA.page],
      ['tab-b', tabB.page],
      ['tab-c', tabC.page],
    ]);
    const tabListeners = new Set<(id: string, tabs: readonly ErrandTabSummary[]) => void>();
    const makeSummaries = (): ErrandTabSummary[] => [
      {
        tabId: 'tab-a',
        url: tabA.page.url(),
        openerTabId: null,
        activeForAgent: true,
        activeForViewer: activeViewerTabId === 'tab-a',
      },
      {
        tabId: 'tab-b',
        url: tabB.page.url(),
        openerTabId: 'tab-a',
        activeForAgent: false,
        activeForViewer: activeViewerTabId === 'tab-b',
      },
      {
        tabId: 'tab-c',
        url: tabC.page.url(),
        openerTabId: 'tab-a',
        activeForAgent: false,
        activeForViewer: activeViewerTabId === 'tab-c',
      },
    ];
    const fakeTabManager = {
      tabsForErrand: () => makeSummaries(),
      activeTabForViewer: () => pages.get(activeViewerTabId),
      pageForTab: (_id: string, tabId: string) => pages.get(tabId),
      selectViewerTab: (id: string, tabId: string) => {
        activeViewerTabId = tabId;
        const summary = makeSummaries();
        for (const fn of tabListeners) fn(id, summary);
      },
      onTabChange: (fn: (id: string, tabs: readonly ErrandTabSummary[]) => void) => {
        tabListeners.add(fn);
        return () => tabListeners.delete(fn);
      },
    } as unknown as ErrandTabManager;

    errandCockpit.attachErrand('errand-tab-race', tabA.page, { tabManager: fakeTabManager, tabId: 'tab-a' });
    const ws = new WebSocket(`ws://127.0.0.1:${port}/browser/errand-tab-race/ws?mode=watch`, {
      headers: { host: HOST },
    });
    const msgs: unknown[] = [];
    ws.on('message', (data, isBinary) => {
      if (!isBinary) msgs.push(JSON.parse(data.toString('utf8')));
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    await waitForMessage(
      msgs,
      (m) =>
        (m as { type?: string; modal?: { kind?: string } }).type === 'modal' &&
        (m as { modal?: { kind?: string } }).modal?.kind === 'filechooser',
    );
    await waitForMessage(msgs, (m) => (m as { type?: string }).type === 'state');

    // Start a slow history lookup on tab A, then switch A -> B (slow detach) -> C.
    blockNextHistoryA = true;
    tabA.setUrl('https://a.example/step1-updated');
    await historyAStartedPromise;

    msgs.length = 0;
    fakeTabManager.selectViewerTab('errand-tab-race', 'tab-b');
    await detachAStartedPromise;
    fakeTabManager.selectViewerTab('errand-tab-race', 'tab-c');

    // Switching to tab C immediately clears tab A's modal and publishes tab C metadata.
    await waitForMessage(
      msgs,
      (m) => (m as { type?: string; modal?: unknown }).type === 'modal' && (m as { modal?: unknown }).modal === null,
    );
    const tabCState = (await waitForMessage(
      msgs,
      (m) =>
        (m as { type?: string; activeTabId?: string }).type === 'state' &&
        (m as { activeTabId?: string }).activeTabId === 'tab-c',
    )) as { canGoBack?: boolean; url?: string };
    expect(tabCState.canGoBack).toBe(false);
    expect(tabCState.url).toBe('https://c.example/step3');

    // Release slow detach A and slow history lookup A -> neither may overwrite C or publish A's canGoBack!
    releaseDetachA();
    releaseHistoryA();
    await new Promise((r) => setTimeout(r, 60));

    expect(detachACompleted).toBe(true);
    expect(errandCockpit.getActivePage('errand-tab-race')).toBe(tabC.page);
    const leakedBackStates = msgs.filter(
      (m) =>
        (m as { type?: string; canGoBack?: boolean }).type === 'state' &&
        (m as { canGoBack?: boolean }).canGoBack === true,
    );
    expect(leakedBackStates).toHaveLength(0);
    ws.close();
  });

  it('fences queued and coalesced input on navigation while preserving dispatched releases and dropping stale ones', async () => {
    const created = await coordinator.createErrand({
      id: 'errand-input-fence',
      threadId: 'thread-input-fence',
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Input Fence',
      goal: 'Fence queued input across navigation',
      identityContext: 'principal',
      mandate: { spend: { mode: 'none' }, effects: ['navigate', 'fill'] },
    });
    if (!created.ok) throw new Error(created.message);

    const fake = makeFakePage('https://shop.example/form1');
    let pauseFirstText = true;
    let firstTextStarted!: () => void;
    let releaseFirstText!: () => void;
    const firstTextStartedPromise = new Promise<void>((r) => {
      firstTextStarted = r;
    });
    const origSend = fake.cdp.send.bind(fake.cdp);
    fake.cdp.send = async (method: string, params?: unknown) => {
      if (method === 'Input.insertText' && pauseFirstText) {
        pauseFirstText = false;
        firstTextStarted();
        await new Promise<void>((r) => {
          releaseFirstText = r;
        });
      }
      return origSend(method, params);
    };

    errandCockpit.attachErrand('errand-input-fence', fake.page);
    const claimed = await beginErrandTakeoverClaim({ errandId: 'errand-input-fence', expectedEpoch: 1 });
    if (claimed.status !== 'claimed') throw new Error('expected claimed');

    const ctrl = new WebSocket(`ws://127.0.0.1:${port}/browser/errand-input-fence/ws`, {
      headers: { host: HOST },
    });
    const ctrlMsgs: unknown[] = [];
    ctrl.on('message', (data, isBinary) => {
      if (!isBinary) ctrlMsgs.push(JSON.parse(data.toString('utf8')));
    });
    await attachReservedViewer(ctrl, errandCockpit);
    await waitForMessage(
      ctrlMsgs,
      (m) =>
        (m as { type?: string; role?: string }).type === 'errand_state' && (m as { role?: string }).role === 'control',
    );
    await waitForMessage(ctrlMsgs, (m) => (m as { type?: string }).type === 'frame_meta');

    // First hold down a mouse button and key BEFORE navigation so they are dispatched.
    ctrl.send(
      JSON.stringify({
        type: 'pointerdown',
        frameSeq: renderedFrame(ctrl),
        x: 40,
        y: 40,
        button: 'left',
        clickCount: 1,
      }),
    );
    ctrl.send(JSON.stringify({ type: 'key', key: 'Shift', action: 'down', modifiers: 0 }));
    await new Promise((r) => setTimeout(r, 40));
    expect(
      fake.cdp.calls.some(
        (c) => c.method === 'Input.dispatchMouseEvent' && (c.params as { type?: string })?.type === 'mousePressed',
      ),
    ).toBe(true);

    // Send a text input that pauses in CDP, then queue stale text, command, move, wheel, and release events.
    ctrl.send(JSON.stringify({ type: 'text', text: 'first' }));
    await firstTextStartedPromise;

    ctrl.send(JSON.stringify({ type: 'text', text: 'stale-text-for-old-doc' }));
    ctrl.send(JSON.stringify({ type: 'command', name: 'selectAll' }));
    ctrl.send(JSON.stringify({ type: 'pointermove', x: 99, y: 99 }));
    ctrl.send(JSON.stringify({ type: 'wheel', x: 99, y: 99, deltaX: 0, deltaY: 120 }));
    // Release for already-dispatched left button & Shift key MUST still run after navigation;
    // release for never-dispatched right button MUST be dropped!
    ctrl.send(JSON.stringify({ type: 'pointerup', x: 40, y: 40, button: 'left', clickCount: 1 }));
    ctrl.send(JSON.stringify({ type: 'pointerup', x: 40, y: 40, button: 'right', clickCount: 1 }));
    ctrl.send(JSON.stringify({ type: 'key', key: 'Shift', action: 'up', modifiers: 0 }));
    ctrl.send(JSON.stringify({ type: 'key', key: 'Control', action: 'up', modifiers: 0 }));
    // Allow the WebSocket server to receive and enqueue all messages under the old generation before navigating.
    await new Promise((r) => setTimeout(r, 40));

    // Navigate while queued items are waiting behind the paused text call.
    fake.setUrl('https://shop.example/form2');
    releaseFirstText();
    await new Promise((r) => setTimeout(r, 60));

    expect(
      fake.cdp.calls.some(
        (c) => c.method === 'Input.insertText' && (c.params as { text?: string })?.text === 'stale-text-for-old-doc',
      ),
    ).toBe(false);
    expect(
      fake.cdp.calls.some(
        (c) =>
          c.method === 'Input.dispatchKeyEvent' &&
          Array.isArray((c.params as { commands?: unknown[] })?.commands) &&
          (c.params as { commands?: string[] }).commands?.includes('selectAll'),
      ),
    ).toBe(false);
    expect(
      fake.cdp.calls.some(
        (c) => c.method === 'Input.dispatchMouseEvent' && (c.params as { type?: string })?.type === 'mouseWheel',
      ),
    ).toBe(false);
    expect(
      fake.cdp.calls.some(
        (c) =>
          c.method === 'Input.dispatchMouseEvent' &&
          (c.params as { type?: string; x?: number })?.type === 'mouseMoved' &&
          (c.params as { x?: number }).x === 99,
      ),
    ).toBe(false);

    // Dispatched left button and Shift key were released; undispatched right button and Control key were NOT released.
    const releases = fake.cdp.calls.filter(
      (c) => c.method === 'Input.dispatchMouseEvent' && (c.params as { type?: string })?.type === 'mouseReleased',
    );
    expect(releases.some((c) => (c.params as { button?: string })?.button === 'left')).toBe(true);
    expect(releases.some((c) => (c.params as { button?: string })?.button === 'right')).toBe(false);

    const keyUps = fake.cdp.calls.filter(
      (c) => c.method === 'Input.dispatchKeyEvent' && (c.params as { type?: string })?.type === 'keyUp',
    );
    expect(keyUps.some((c) => (c.params as { key?: string })?.key === 'Shift')).toBe(true);
    expect(keyUps.some((c) => (c.params as { key?: string })?.key === 'Control')).toBe(false);

    ctrl.close();
  });

  it('keeps frames captured during secret fill ineligible for Watch across unmask and pending screenshots', async () => {
    const created = await coordinator.createErrand({
      id: 'errand-secret-fence',
      threadId: 'thread-secret-fence',
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Secret Fence',
      goal: 'Fence secret fill frames',
      identityContext: 'assistant',
      mandate: { spend: { mode: 'none' }, effects: ['navigate', 'fill'] },
    });
    if (!created.ok) throw new Error(created.message);

    const fake = makeFakePage('https://shop.example/login');
    const SECRET_BYTES = Buffer.from('SECRET-FILL-FRAME');
    const FRESH_BYTES = Buffer.from('FRESH-UNMASKED-FRAME');
    let screenshotCount = 0;
    const pendingPostUnmaskReleases: Array<() => void> = [];
    let postUnmaskShotStarted!: () => void;
    const postUnmaskShotPromise = new Promise<void>((r) => {
      postUnmaskShotStarted = r;
    });
    const origSend = fake.cdp.send.bind(fake.cdp);
    fake.cdp.send = async (method: string, params?: unknown) => {
      if (method === 'Page.captureScreenshot') {
        screenshotCount += 1;
        if (screenshotCount >= 2) {
          if (screenshotCount === 2) postUnmaskShotStarted();
          await new Promise<void>((r) => {
            pendingPostUnmaskReleases.push(r);
          });
          return { data: FRESH_BYTES.toString('base64') };
        }
      }
      return origSend(method, params);
    };

    errandCockpit.attachErrand('errand-secret-fence', fake.page);

    const connectWatcher = async (): Promise<{ ws: WebSocket; msgs: unknown[]; bins: Buffer[] }> => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/browser/errand-secret-fence/ws?mode=watch`, {
        headers: { host: HOST },
      });
      const msgs: unknown[] = [];
      const bins: Buffer[] = [];
      ws.on('message', (data, isBinary) => {
        if (isBinary) bins.push(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer));
        else msgs.push(JSON.parse(data.toString('utf8')));
      });
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
      });
      return { ws, msgs, bins };
    };

    const watcher1 = await connectWatcher();
    await waitForMessage(watcher1.msgs, (m) => (m as { type?: string }).type === 'frame_meta');
    await waitForMessage(watcher1.bins, () => true);
    const w1BinsBeforeMask = watcher1.bins.length;

    // Mask for secret fill, emit a distinct screencast frame during fill, then unmask while replacement screenshots are pending.
    errandCockpit.setSecretFillMask('errand-secret-fence', true);
    fake.cdp.emit('Page.screencastFrame', {
      data: SECRET_BYTES.toString('base64'),
      metadata: { deviceWidth: 1280, deviceHeight: 800 },
      sessionId: 501,
    });
    errandCockpit.setSecretFillMask('errand-secret-fence', false);
    await postUnmaskShotPromise;

    // Attach a brand-new watcher AND send frame_ack from watcher1 while post-unmask screenshots are still pending.
    const watcher2 = await connectWatcher();
    await waitForMessage(watcher2.msgs, (m) => (m as { type?: string }).type === 'errand_state');
    watcher1.ws.send(JSON.stringify({ type: 'frame_ack', seq: 999 }));
    await new Promise((r) => setTimeout(r, 50));

    // Neither watcher may receive the frame captured during secret fill.
    expect(watcher1.bins.length).toBe(w1BinsBeforeMask);
    expect(watcher2.bins.length).toBe(0);

    // Once the fresh post-unmask screenshots finish, both watchers receive ONLY the fresh frame (never secret bytes).
    while (pendingPostUnmaskReleases.length > 0) pendingPostUnmaskReleases.shift()!();
    await waitForMessage(watcher2.msgs, (m) => (m as { type?: string }).type === 'frame_meta');
    await new Promise((r) => setTimeout(r, 40));
    expect(watcher1.bins.length).toBeGreaterThan(w1BinsBeforeMask);
    expect(watcher2.bins.length).toBeGreaterThan(0);
    expect(watcher1.bins.some((b) => b.equals(SECRET_BYTES))).toBe(false);
    expect(watcher2.bins.some((b) => b.equals(SECRET_BYTES))).toBe(false);
    expect(watcher2.bins.some((b) => b.equals(FRESH_BYTES))).toBe(true);

    watcher1.ws.close();
    watcher2.ws.close();
  });

  it('shows live and waiting work ahead of dormant history and supports canonical older links end to end', async () => {
    const legacy = 'system:a2a:main:msg-1797324600000-z2r5bx';
    const get = (path: string) => httpCall(port, { path, headers: { 'cf-access-jwt-assertion': PRINCIPAL } });
    for (const [id, title] of [
      ['live-old', 'Older open tab'],
      ['retry', 'Pending notification'],
      [legacy, 'Dormant legacy tab'],
    ] as const) {
      const created = await coordinator.createErrand({
        id,
        threadId: id,
        sourceAgentGroupId: 'main',
        isMainDelegator: true,
        title,
        goal: 'Check availability',
        identityContext: 'principal',
        mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
      });
      if (!created.ok) throw new Error(created.message);
    }
    const db = getDb();
    await db.run("UPDATE gws_ea_browser_errands SET pending_handback_epoch = 1 WHERE id = 'retry'");
    await db.run("UPDATE gws_ea_browser_errands SET updated_at = '2026-01-01T00:00:00Z' WHERE id = 'live-old'");
    errandCockpit.attachErrand('live-old', makeFakePage().page);
    const index = await get('/browser');
    expect(index.body).toContain('Older open tab');
    expect(index.body).toContain('Pending notification');
    expect(index.body).not.toContain('Dormant legacy tab');
    expect(index.body).toContain('History');
    expect((await browserTakeoverWebMount.summary!()).line).toBe('1 live · 1 pending');
    const oldPath = '/browser/' + encodeURIComponent(legacy);
    const history = await get('/browser?history=1');
    expect(history.body).toContain(oldPath);
    expect(history.body).toContain('Dormant legacy tab');
    expect(await browserTakeoverWebMount.allowSubpathLink!(oldPath, { hostAuthored: true })).toBe(true);
    expect(await browserTakeoverWebMount.allowSubpathLink!(oldPath)).toBe(false);
    const info = await get(oldPath);
    expect(info.status).toBe(200);
    expect(info.body).toContain('Inactive');
    expect(info.body).not.toContain('id="cockpit-primary-action"');
    expect(info.body).not.toContain('>Completed<');
    expect((await get(oldPath + '/status')).status).toBe(200);
    for (const invalid of [
      legacy,
      encodeURIComponent(encodeURIComponent(legacy)),
      'system%3Aa2a%3Amain%3A..%2Fother',
      '%00bad',
      '%ZZ',
    ]) {
      expect((await get('/browser/' + invalid)).status).toBe(404);
    }
    // The same durable row can become live again, without recreating a session or mutating its controller.
    errandCockpit.attachErrand(legacy, makeFakePage().page);
    expect((await get('/browser')).body).toContain('Dormant legacy tab');
    expect((await get(oldPath)).body).toContain('id="cockpit-primary-action"');
    expect(errandCockpit.hasViewer(legacy)).toBe(false);
    const viewer = await openViewer(encodeURIComponent(legacy));
    expect(errandCockpit.hasViewer(legacy)).toBe(true);
    const claim = await postControl(oldPath + '/claim', { epoch: 1, viewerId: viewer.viewerId });
    expect(claim.status).toBe(200);
    viewer.ws.close();
    await vi.waitFor(() => expect(errandCockpit.hasViewer(legacy)).toBe(false));
  });

  it('opens the selected watch even beside other watches and never hides a decision behind one', async () => {
    const id = 'grouped-watches';
    const created = await coordinator.createErrand({
      id,
      threadId: id,
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Availability',
      goal: 'Check tables',
      identityContext: 'assistant',
      mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
    });
    if (!created.ok) throw new Error(created.message);
    const now = new Date().toISOString();
    for (const state of ['armed', 'blocked', 'booking', 'outcome_unknown']) {
      await getDb().run(
        `INSERT INTO gws_ea_browser_watches
        (id,job_id,site,address,bounds_json,status,booking_parameters_json,next_check_at,created_at,updated_at)
        VALUES (?,?,?,'https://dining.example/','{}',?,'{}',?,?,?)`,
        'w-' + state,
        id,
        state + '.example',
        state,
        now,
        now,
        now,
      );
    }
    const get = (path: string) => httpCall(port, { path, headers: { 'cf-access-jwt-assertion': PRINCIPAL } });
    const url = '/browser/' + id;
    const list = await get('/browser');
    expect(list.body).not.toContain('>Active<');
    expect(list.body).toContain(url + '?watch=w-armed');
    expect(list.body).toContain(url + '?watch=w-booking');
    const other = await get(url + '?watch=w-outcome_unknown');
    expect(other.body).toContain('outcome_unknown.example');
    expect(other.body).not.toContain('Cancel watch');
    expect((await get(url + '?watch=missing')).status).toBe(404);
    const decision = await coordinator.openDecision({
      errandId: id,
      expectedEpoch: 1,
      kind: 'decide',
      prompt: { title: 'Choose a table' },
    });
    expect(decision.ok).toBe(true);
    expect((await get(url)).body).toContain('Choose a table');
    expect((await get(url + '?watch=w-armed')).body).toContain('Pause watch');
  });

  it('gates watch rearm against host blocks and exposes mobile session controls', async () => {
    const db = getDb();
    const now = '2026-12-13T10:00:00.000Z';
    const created = await coordinator.createErrand({
      id: 'errand-sanitize-watch',
      threadId: 'thread-sanitize-watch',
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Watch & Mobile Controls',
      goal: 'Verify watch pause/block gating and mobile session controls',
      identityContext: 'assistant',
      mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
    });
    if (!created.ok) throw new Error(created.message);

    const mobile = makeFakePage();
    errandCockpit.attachErrand('errand-sanitize-watch', mobile.page);
    const detailRes = await httpCall(port, {
      path: '/browser/errand-sanitize-watch',
      headers: { 'cf-access-jwt-assertion': PRINCIPAL },
    });
    expect(detailRes.status).toBe(200);
    // Mobile Session actions sheet exposes remote Page back & Reload controls.
    expect(detailRes.body).toContain('id="cockpit-mobile-back"');
    expect(detailRes.body).toContain('data-mobile-back');
    expect(detailRes.body).toContain('id="cockpit-mobile-reload"');
    expect(detailRes.body).toContain('data-mobile-reload');

    await errandCockpit.detachErrand('errand-sanitize-watch');
    // Host-blocked watch vs principal-paused watch rearm gating.
    const futureUntil = new Date(Date.now() + 3_600_000).toISOString();
    const pastUntil = new Date(Date.now() - 3_600_000).toISOString();
    await db.run(
      `INSERT INTO gws_ea_browser_watches (id, job_id, site, address, bounds_json, status, booking_parameters_json, next_check_at, created_at, updated_at)
       VALUES ('watch-host-blocked', 'errand-sanitize-watch', 'resy.example', 'https://resy.example/r', ?, 'blocked', '{}', '2026-12-13T12:00:00.000Z', ?, ?)`,
      JSON.stringify({ until: futureUntil }),
      now,
      now,
    );

    // Host-blocked watch must NOT render Rearm watch and MUST reject rearm with 409.
    const blockedView = await httpCall(port, {
      path: '/browser/errand-sanitize-watch',
      headers: { 'cf-access-jwt-assertion': PRINCIPAL },
    });
    expect(blockedView.status).toBe(200);
    expect(blockedView.body).not.toContain('Rearm watch');

    const hostRearmRes = await httpCall(port, {
      method: 'POST',
      path: '/browser/errand-sanitize-watch/watch-action',
      headers: {
        'cf-access-jwt-assertion': PRINCIPAL,
        origin: `https://${HOST}`,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ watchId: 'watch-host-blocked', op: 'rearm' }),
    });
    expect(hostRearmRes.status).toBe(409);

    // Principal-paused watch CAN be rearmed while before its deadline, and rejected once past its deadline.
    await db.run(
      `INSERT INTO gws_ea_browser_watches (id, job_id, site, address, bounds_json, status, booking_parameters_json, next_check_at, created_at, updated_at)
       VALUES ('watch-principal-pause', 'errand-sanitize-watch', 'tock.example', 'https://tock.example/r', ?, 'armed', '{}', '2026-12-13T12:00:00.000Z', ?, ?)`,
      JSON.stringify({ until: futureUntil }),
      now,
      '2026-12-13T10:01:00.000Z',
    );
    const pauseOk = await httpCall(port, {
      method: 'POST',
      path: '/browser/errand-sanitize-watch/watch-action',
      headers: {
        'cf-access-jwt-assertion': PRINCIPAL,
        origin: `https://${HOST}`,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ watchId: 'watch-principal-pause', op: 'pause' }),
    });
    expect(pauseOk.status).toBe(200);

    const pausedHtml = await httpCall(port, {
      path: '/browser/errand-sanitize-watch',
      headers: { 'cf-access-jwt-assertion': PRINCIPAL },
    });
    expect(pausedHtml.body).toContain('Rearm watch');

    const rearmOk = await httpCall(port, {
      method: 'POST',
      path: '/browser/errand-sanitize-watch/watch-action',
      headers: {
        'cf-access-jwt-assertion': PRINCIPAL,
        origin: `https://${HOST}`,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ watchId: 'watch-principal-pause', op: 'rearm' }),
    });
    expect(rearmOk.status).toBe(200);

    // Pause again, expire deadline, verify rearm is rejected with 409.
    const pauseAgain = await httpCall(port, {
      method: 'POST',
      path: '/browser/errand-sanitize-watch/watch-action',
      headers: {
        'cf-access-jwt-assertion': PRINCIPAL,
        origin: `https://${HOST}`,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ watchId: 'watch-principal-pause', op: 'pause' }),
    });
    expect(pauseAgain.status).toBe(200);
    await db.run(
      'UPDATE gws_ea_browser_watches SET bounds_json = ? WHERE id = ?',
      JSON.stringify({ until: pastUntil }),
      'watch-principal-pause',
    );
    const expiredRearm = await httpCall(port, {
      method: 'POST',
      path: '/browser/errand-sanitize-watch/watch-action',
      headers: {
        'cf-access-jwt-assertion': PRINCIPAL,
        origin: `https://${HOST}`,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ watchId: 'watch-principal-pause', op: 'rearm' }),
    });
    expect(expiredRearm.status).toBe(409);
  });
});

describe('ErrandCockpitClient behavioral regressions', () => {
  interface MockElement {
    id: string;
    tagName: string;
    hidden: boolean;
    disabled: boolean;
    tabIndex: number;
    isConnected: boolean;
    textContent: string;
    value: string;
    multiple: boolean;
    files: Array<{ readonly name: string }>;
    dataset: Record<string, string>;
    attrs: Record<string, string>;
    children: MockElement[];
    parent: MockElement | null;
    visible: boolean;
    width: number;
    height: number;
    listeners: Map<string, Array<(ev: unknown) => void>>;
    addEventListener(type: string, fn: (ev: unknown) => void): void;
    dispatchEvent(type: string, ev?: Record<string, unknown>): void;
    setAttribute(name: string, value: string): void;
    getAttribute(name: string): string | null;
    querySelectorAll(selector: string): MockElement[];
    closest(selector: string): MockElement | null;
    contains(other: MockElement | null): boolean;
    getClientRects(): Array<{ width: number; height: number }>;
    getBoundingClientRect(): { left: number; top: number; width: number; height: number };
    setPointerCapture(): void;
    focus(): void;
    offsetParent: MockElement | null;
    getContext?: () => Record<string, unknown>;
  }

  function mountCockpitClient(
    initialDataset: Record<string, string>,
    initialDecision?: { readonly id: string; readonly expiresAt: string; readonly serverNowMs: number },
  ) {
    const byId = new Map<string, MockElement>();
    const allElements: MockElement[] = [];
    const docListeners = new Map<string, Array<(ev: unknown) => void>>();
    const winListeners = new Map<string, Array<(ev: unknown) => void>>();
    let activeElement: MockElement | null = null;

    class FakeHTMLElement {
      id = '';
      tagName = 'DIV';
      hidden = false;
      disabled = false;
      tabIndex = 0;
      isConnected = true;
      textContent = '';
      value = '';
      multiple = false;
      files: Array<{ readonly name: string }> = [];
      dataset: Record<string, string> = {};
      attrs: Record<string, string> = {};
      children: MockElement[] = [];
      parent: MockElement | null = null;
      visible = true;
      width = 1280;
      height = 800;
      listeners = new Map<string, Array<(ev: unknown) => void>>();

      get offsetParent(): MockElement | null {
        return this.visible && !this.hidden ? (this as unknown as MockElement) : null;
      }
      addEventListener(type: string, fn: (ev: unknown) => void): void {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      }
      dispatchEvent(type: string, ev: Record<string, unknown> = {}): void {
        if (type === 'click' && this.disabled) throw new Error('Tried to click disabled control ' + this.id);
        const event = { preventDefault: () => undefined, target: this, ...ev };
        for (const fn of this.listeners.get(type) ?? []) fn(event);
      }
      setAttribute(name: string, value: string): void {
        this.attrs[name] = value;
      }
      getAttribute(name: string): string | null {
        return this.attrs[name] ?? null;
      }
      querySelectorAll(selector: string): MockElement[] {
        const out: MockElement[] = [];
        const walk = (node: MockElement): void => {
          for (const child of node.children) {
            if (matchesSimpleSelector(child, selector)) out.push(child);
            walk(child);
          }
        };
        walk(this as unknown as MockElement);
        return out;
      }
      closest(selector: string): MockElement | null {
        let cur: MockElement | null = this as unknown as MockElement;
        while (cur) {
          if (selector === '[hidden]' && cur.hidden) return cur;
          cur = cur.parent;
        }
        return null;
      }
      contains(other: MockElement | null): boolean {
        let cur = other;
        while (cur) {
          if (cur === (this as unknown as MockElement)) return true;
          cur = cur.parent;
        }
        return false;
      }
      getClientRects(): Array<{ width: number; height: number }> {
        return this.visible && !this.hidden && !this.closest('[hidden]') ? [{ width: 40, height: 32 }] : [];
      }
      getBoundingClientRect(): { left: number; top: number; width: number; height: number } {
        return { left: 0, top: 0, width: this.width, height: this.height };
      }
      setPointerCapture(): void {
        return undefined;
      }
      focus(): void {
        activeElement = this as unknown as MockElement;
      }
    }
    class FakeHTMLCanvasElement extends FakeHTMLElement {
      readonly style = { setProperty: vi.fn() };
      override tagName = 'CANVAS';
      drawCalls: unknown[][] = [];
      getContext() {
        return {
          fillStyle: '',
          fillRect: () => undefined,
          drawImage: (...args: unknown[]) => {
            this.drawCalls.push(args);
          },
        };
      }
    }
    class FakeHTMLButtonElement extends FakeHTMLElement {
      override tagName = 'BUTTON';
    }
    class FakeHTMLInputElement extends FakeHTMLElement {
      override tagName = 'INPUT';
    }
    class FakeHTMLTextAreaElement extends FakeHTMLElement {
      override tagName = 'TEXTAREA';
    }

    function matchesSimpleSelector(el: MockElement, selector: string): boolean {
      for (const part of selector.split(',').map((s) => s.trim())) {
        if (part.startsWith('#') && el.id === part.slice(1)) return true;
        if (part.startsWith('[') && part.endsWith(']')) {
          const inner = part.slice(1, -1);
          if (inner in el.attrs) return true;
        }
        if (part === 'button[data-zoom]') return el.tagName === 'BUTTON' && 'data-zoom' in el.attrs;
        if (part.startsWith('button') && el.tagName === 'BUTTON' && !el.disabled) return true;
        if (part.startsWith('input') && el.tagName === 'INPUT' && !el.disabled) return true;
      }
      return false;
    }

    function makeEl<T extends FakeHTMLElement>(
      Ctor: new () => T,
      id: string,
      opts?: {
        attrs?: Record<string, string>;
        hidden?: boolean;
        disabled?: boolean;
        parent?: MockElement;
        width?: number;
        height?: number;
      },
    ): MockElement {
      const el = new Ctor() as unknown as MockElement;
      el.id = id;
      if (opts?.attrs) el.attrs = { ...opts.attrs };
      if (opts?.hidden !== undefined) el.hidden = opts.hidden;
      if (opts?.disabled !== undefined) el.disabled = opts.disabled;
      if (opts?.width !== undefined) el.width = opts.width;
      if (opts?.height !== undefined) el.height = opts.height;
      if (opts?.parent) {
        el.parent = opts.parent;
        opts.parent.children.push(el);
      }
      if (id) byId.set(id, el);
      allElements.push(el);
      return el;
    }

    const root = makeEl(FakeHTMLElement, 'cockpit-root');
    root.dataset = {
      errandId: 'errand-client-1',
      wsPath: '/browser/errand-client-1/ws',
      controller: 'agent',
      controlEpoch: '1',
      initialRole: 'watch',
      openDecisionId: initialDecision?.id ?? '',
      ...initialDataset,
    };
    const decisionBanner = makeEl(FakeHTMLElement, 'cockpit-decision-banner', { hidden: !initialDecision });
    const decisionExpiry = Object.assign(makeEl(FakeHTMLElement, 'cockpit-decision-expiry'), {
      dateTime: initialDecision?.expiresAt ?? '',
    });
    if (initialDecision) decisionExpiry.dataset.serverNowMs = String(initialDecision.serverNowMs);
    const frame = makeEl(FakeHTMLElement, 'takeover-frame');
    const stage = makeEl(FakeHTMLElement, 'takeover-stage');
    const canvas = makeEl(FakeHTMLCanvasElement, 'takeover-canvas', { width: 640, height: 400 });
    makeEl(FakeHTMLElement, 'takeover-host');
    makeEl(FakeHTMLElement, 'takeover-path');
    makeEl(FakeHTMLElement, 'takeover-status-banner', { hidden: true });
    makeEl(FakeHTMLElement, 'takeover-status-banner-text');
    makeEl(FakeHTMLElement, 'takeover-connecting-label');
    const toastEl = makeEl(FakeHTMLElement, 'takeover-toast', { hidden: true });
    const overlay = makeEl(FakeHTMLElement, 'takeover-overlay', { hidden: true });
    const overlayTitle = makeEl(FakeHTMLElement, 'takeover-overlay-title', { parent: overlay });
    const overlayMessage = makeEl(FakeHTMLElement, 'takeover-overlay-message', { parent: overlay });
    const overlayAction = makeEl(FakeHTMLButtonElement, 'takeover-overlay-action', { parent: overlay });
    const desktopBackBtn = makeEl(FakeHTMLButtonElement, 'takeover-back', { disabled: true });
    const desktopReloadBtn = makeEl(FakeHTMLButtonElement, 'takeover-reload');
    const zoomFitBtn = makeEl(FakeHTMLButtonElement, '', { attrs: { 'data-zoom': 'fit' } });
    const zoom100Btn = makeEl(FakeHTMLButtonElement, '', { attrs: { 'data-zoom': '1' } });
    const primaryActionBtn = makeEl(FakeHTMLButtonElement, 'cockpit-primary-action');
    const actionsToggleMobile = makeEl(FakeHTMLButtonElement, 'cockpit-actions-toggle', {
      attrs: { 'data-actions-toggle': '' },
    });
    const actionsToggleDesktop = makeEl(FakeHTMLButtonElement, 'cockpit-actions-toggle-desktop', {
      attrs: { 'data-actions-toggle': '' },
    });
    const actionsSheet = makeEl(FakeHTMLElement, 'cockpit-actions-sheet', { hidden: true });
    const openPrincipalBtn = makeEl(FakeHTMLButtonElement, 'cockpit-open-principal-btn', {
      disabled: true,
      parent: actionsSheet,
    });
    const mobileBackBtn = makeEl(FakeHTMLButtonElement, 'cockpit-mobile-back', {
      attrs: { 'data-mobile-back': '' },
      disabled: true,
      parent: actionsSheet,
    });
    const mobileReloadBtn = makeEl(FakeHTMLButtonElement, 'cockpit-mobile-reload', {
      attrs: { 'data-mobile-reload': '' },
      parent: actionsSheet,
    });
    const actionsCloseBtn = makeEl(FakeHTMLButtonElement, 'cockpit-actions-close', { parent: actionsSheet });
    const paymentModal = makeEl(FakeHTMLElement, 'cockpit-payment-modal', { hidden: true });
    makeEl(FakeHTMLElement, 'cockpit-payment-message', { parent: paymentModal });
    makeEl(FakeHTMLButtonElement, 'cockpit-payment-keep', { parent: paymentModal });
    makeEl(FakeHTMLButtonElement, 'cockpit-payment-cancel-confirm', { parent: paymentModal });
    const dialogModal = makeEl(FakeHTMLElement, 'cockpit-dialog-modal', { hidden: true });
    const dialogTitle = makeEl(FakeHTMLElement, 'cockpit-dialog-title', { parent: dialogModal });
    const dialogMessage = makeEl(FakeHTMLElement, 'cockpit-dialog-message', { parent: dialogModal });
    const dialogPromptWrap = makeEl(FakeHTMLElement, 'cockpit-dialog-prompt-wrap', {
      hidden: true,
      parent: dialogModal,
    });
    const dialogPromptInput = makeEl(FakeHTMLInputElement, 'cockpit-dialog-prompt-input', {
      parent: dialogPromptWrap,
    });
    const dialogAcceptBtn = makeEl(FakeHTMLButtonElement, 'cockpit-dialog-accept', { parent: dialogModal });
    const dialogDismissBtn = makeEl(FakeHTMLButtonElement, 'cockpit-dialog-dismiss', { parent: dialogModal });
    const fileModal = makeEl(FakeHTMLElement, 'cockpit-file-modal', { hidden: true });
    const fileForm = makeEl(FakeHTMLElement, 'cockpit-file-form', { parent: fileModal });
    const fileInput = makeEl(FakeHTMLInputElement, 'cockpit-file-input', { parent: fileForm });
    const textInput = makeEl(FakeHTMLTextAreaElement, 'takeover-text-input');

    interface FakeSocket {
      url: string;
      readyState: number;
      binaryType: string;
      sent: Array<Record<string, unknown>>;
      listeners: Map<string, Array<(ev: unknown) => void>>;
      addEventListener(type: string, fn: (ev: unknown) => void): void;
      send(raw: string): void;
      close(): void;
      emitMessage(data: unknown): void;
      emitClose(code: number): void;
    }
    const sockets: FakeSocket[] = [];
    class MockWebSocket implements FakeSocket {
      static readonly OPEN = 1;
      static readonly CLOSED = 3;
      readyState = 1;
      binaryType = 'blob';
      sent: Array<Record<string, unknown>> = [];
      listeners = new Map<string, Array<(ev: unknown) => void>>();
      constructor(public url: string) {
        sockets.push(this);
      }
      addEventListener(type: string, fn: (ev: unknown) => void): void {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      }
      send(raw: string): void {
        this.sent.push(JSON.parse(raw) as Record<string, unknown>);
      }
      close(): void {
        this.readyState = 3;
      }
      emitMessage(data: unknown): void {
        for (const fn of this.listeners.get('message') ?? []) fn({ data });
      }
      emitClose(code: number): void {
        this.readyState = 3;
        for (const fn of this.listeners.get('close') ?? []) fn({ code });
      }
    }

    const fetchMock = vi.fn<
      (
        url: string,
        init?: Record<string, unknown>,
      ) => Promise<{
        ok: boolean;
        status: number;
        text: () => Promise<string>;
        json: () => Promise<unknown>;
      }>
    >();
    const createImageBitmapMock =
      vi.fn<(blob: unknown) => Promise<{ width: number; height: number; close: ReturnType<typeof vi.fn> }>>();
    const rafQueue = new Map<number, () => void>();
    let nextRafId = 1;

    const fakeDoc = {
      body: { id: 'body', tabIndex: -1 },
      documentElement: { id: 'html', tabIndex: -1 },
      get activeElement() {
        return activeElement;
      },
      getElementById: (id: string) => byId.get(id) ?? null,
      querySelectorAll: (selector: string) => allElements.filter((el) => matchesSimpleSelector(el, selector)),
      createElement: (tag: string) => (tag === 'canvas' ? new FakeHTMLCanvasElement() : new FakeHTMLElement()),
      addEventListener: (type: string, fn: (ev: unknown) => void) => {
        const list = docListeners.get(type) ?? [];
        list.push(fn);
        docListeners.set(type, list);
      },
    };
    const fakeWin = {
      devicePixelRatio: 1,
      addEventListener: (type: string, fn: (ev: unknown) => void) => {
        const list = winListeners.get(type) ?? [];
        list.push(fn);
        winListeners.set(type, list);
      },
    };

    const runner = new Function(
      'document',
      'window',
      'location',
      'matchMedia',
      'getComputedStyle',
      'HTMLElement',
      'HTMLCanvasElement',
      'HTMLButtonElement',
      'HTMLInputElement',
      'HTMLTextAreaElement',
      'FormData',
      'Blob',
      'WebSocket',
      'fetch',
      'createImageBitmap',
      'requestAnimationFrame',
      'cancelAnimationFrame',
      ERRAND_COCKPIT_SCRIPT,
    );
    runner(
      fakeDoc,
      fakeWin,
      { protocol: 'https:', host: HOST, reload: vi.fn(), assign: vi.fn() },
      () => ({ matches: false }),
      (el: MockElement) => ({ display: el.visible && !el.hidden ? 'block' : 'none', visibility: 'visible' }),
      FakeHTMLElement,
      FakeHTMLCanvasElement,
      FakeHTMLButtonElement,
      FakeHTMLInputElement,
      FakeHTMLTextAreaElement,
      class {
        append(): void {
          return undefined;
        }
      },
      Blob,
      MockWebSocket,
      fetchMock,
      createImageBitmapMock,
      (cb: () => void) => {
        const id = nextRafId++;
        rafQueue.set(id, cb);
        return id;
      },
      (id: number) => {
        rafQueue.delete(id);
      },
    );

    return {
      root,
      decisionBanner,
      decisionExpiry,
      frame,
      stage,
      canvas: canvas as MockElement & { drawCalls: unknown[][] },
      desktopBackBtn,
      desktopReloadBtn,
      mobileBackBtn,
      mobileReloadBtn,
      zoomFitBtn,
      zoom100Btn,
      primaryActionBtn,
      openPrincipalBtn,
      actionsToggleMobile,
      actionsToggleDesktop,
      actionsSheet,
      actionsCloseBtn,
      paymentModal,
      toastEl,
      overlay,
      overlayTitle,
      overlayMessage,
      overlayAction,
      dialogModal,
      dialogTitle,
      dialogMessage,
      dialogPromptWrap,
      dialogPromptInput,
      dialogAcceptBtn,
      dialogDismissBtn,
      fileModal,
      fileForm,
      fileInput,
      textInput,
      sockets,
      fetchMock,
      createImageBitmapMock,
      getActiveElement: () => activeElement,
      flushRaf: () => {
        const entries = [...rafQueue.values()];
        rafQueue.clear();
        for (const fn of entries) fn();
      },
      dispose: () => {
        for (const fn of winListeners.get('pagehide') ?? []) fn({});
      },
    };
  }

  it.each(['page', 'socket', 'status'])(
    'times %s decisions against the server despite device clock skew',
    async (source) => {
      vi.useFakeTimers();
      const serverNowMs = Date.parse('2026-12-18T12:00:00Z');
      vi.setSystemTime(serverNowMs + 15 * 60_000);
      const decision = { id: 'confirm', expiresAt: new Date(serverNowMs + 600_000).toISOString(), serverNowMs };
      const client = mountCockpitClient({ controller: 'awaiting_decision' }, source === 'page' ? decision : undefined);
      try {
        const socket = client.sockets[0];
        if (source === 'socket') socket.emitMessage(JSON.stringify({ type: 'decision', decision }));
        if (source === 'status') {
          client.fetchMock.mockResolvedValueOnce({
            ...statusResponse(true, 1),
            json: async () => ({
              controller: 'awaiting_decision',
              controlEpoch: 1,
              live: true,
              openDecision: decision,
            }),
          });
          socket.emitClose(4410);
        }
        await vi.advanceTimersByTimeAsync(1);
        expect(client.decisionBanner.hidden).toBe(false);
        expect(client.decisionExpiry.dateTime).toBe(decision.expiresAt);
        vi.setSystemTime(serverNowMs - 15 * 60_000);
        await vi.advanceTimersByTimeAsync(599_998);
        expect(client.decisionBanner.hidden).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(client.decisionBanner.hidden).toBe(true);
      } finally {
        client.dispose();
        vi.useRealTimers();
      }
    },
  );

  it('cancels the previous expiry when a confirmation is replaced or cleared', () => {
    vi.useFakeTimers();
    const client = mountCockpitClient({ controller: 'awaiting_decision' });
    try {
      const socket = client.sockets[0];
      const show = (id: string, duration: number) =>
        socket.emitMessage(
          JSON.stringify({
            type: 'decision',
            decision: { id, expiresAt: new Date(Date.now() + duration).toISOString(), serverNowMs: Date.now() },
          }),
        );
      show('first', 100);
      show('second', 200);
      vi.advanceTimersByTime(100);
      expect(client.decisionBanner.hidden).toBe(false);
      socket.emitMessage(JSON.stringify({ type: 'decision_cleared' }));
      expect(client.decisionBanner.hidden).toBe(true);
      show('third', 300);
      vi.advanceTimersByTime(100);
      expect(client.decisionBanner.hidden).toBe(false);
      vi.advanceTimersByTime(200);
      expect(client.decisionBanner.hidden).toBe(true);
    } finally {
      client.dispose();
      vi.useRealTimers();
    }
  });

  it.each(['replaced', 'expired', 'disconnected', 'private'] as const)(
    'removes private forms and the modal focus trap on %s',
    (reason) => {
      const client = mountCockpitClient({ controller: 'principal', controlEpoch: '2' });
      try {
        const socket = client.sockets[0];
        const state = (role: string, controlEpoch = 2) =>
          socket.emitMessage(
            JSON.stringify({
              type: 'errand_state',
              controller: 'principal',
              role,
              controlEpoch,
              pausedForPrivacy: role === 'watch',
            }),
          );
        const prompt = JSON.stringify({
          type: 'modal',
          modal: {
            kind: 'dialog',
            dialogType: 'prompt',
            id: 'active',
            message: 'Private address',
            defaultValue: 'Site default',
          },
        });
        state('attaching');
        socket.emitMessage(prompt);
        expect(client.dialogModal.hidden).toBe(true);
        state('control');
        socket.emitMessage(prompt);
        expect(client.dialogModal.hidden).toBe(false);
        client.dialogPromptInput.value = 'Private reply';
        client.textInput.value = 'Draft';
        client.fileInput.value = 'statement.pdf';
        if (reason === 'replaced') socket.emitMessage(JSON.stringify({ type: 'replaced' }));
        if (reason === 'expired') socket.emitClose(4401);
        if (reason === 'disconnected') socket.emitClose(1006);
        if (reason === 'private') state('watch', 3);
        expect(client.dialogModal.hidden).toBe(true);
        expect(client.dialogModal.dataset.modalId).toBe('');
        expect(client.dialogMessage.textContent).toBe('');
        expect(client.dialogPromptInput.value).toBe('');
        expect(client.fileInput.value).toBe('');
        expect(client.textInput.value).toBe('');
        expect(socket.sent.some((m) => m.type === 'modal_dialog_reply')).toBe(false);
        if (reason === 'private') {
          state('control', 4);
          socket.emitMessage(prompt);
          expect(client.dialogModal.hidden).toBe(false);
          expect(client.dialogPromptInput.value).toBe('Site default');
        }
      } finally {
        client.dispose();
      }
    },
  );

  it('discards both an in-flight private decode and its delayed successor when HTTP handback arrives first', async () => {
    const client = mountCockpitClient({ controller: 'principal', controlEpoch: '3' });
    try {
      const socket = client.sockets[0];
      socket.emitMessage(
        JSON.stringify({
          type: 'errand_state',
          role: 'control',
          controller: 'principal',
          controlEpoch: 3,
          viewerId: 'handback-viewer',
        }),
      );
      const bitmap = { width: 1280, height: 800, close: vi.fn() };
      let finishDecode!: (image: typeof bitmap) => void;
      client.createImageBitmapMock
        .mockReturnValueOnce(
          new Promise<typeof bitmap>((resolve) => {
            finishDecode = resolve;
          }),
        )
        .mockResolvedValue(bitmap);
      const paint = (seq: number) => {
        socket.emitMessage(
          JSON.stringify({ type: 'frame_meta', seq, capturedAtMs: Date.now(), width: 1280, height: 800 }),
        );
        socket.emitMessage(new Blob([new Uint8Array([1, 2])]));
      };
      paint(1);
      const handback = { ok: true, controller: 'reconciling', controlEpoch: 4 };
      client.fetchMock.mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify(handback),
        json: async () => handback,
      });
      client.primaryActionBtn.dispatchEvent('click');
      await vi.waitFor(() => expect(client.frame.dataset.role).toBe('watch'));
      paint(2);
      finishDecode(bitmap);
      await new Promise((resolve) => setImmediate(resolve));
      client.flushRaf();
      expect(bitmap.close).toHaveBeenCalled();
      expect(socket.sent.some((m) => m.type === 'frame_ack')).toBe(false);
      socket.emitMessage(JSON.stringify({ type: 'errand_state', role: 'watch', ...handback }));
      paint(3);
      await new Promise((resolve) => setImmediate(resolve));
      client.flushRaf();
      expect(socket.sent).toContainEqual({ type: 'frame_ack', seq: 3 });
    } finally {
      client.dispose();
    }
  });

  it.each(['before', 'after'] as const)(
    'retains the Chrome point under a moving pinch midpoint for fingers down %s first paint',
    async (when) => {
      const client = mountCockpitClient({});
      try {
        // The CSS box stays fixed when the canvas backing store resizes.
        client.canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 640, height: 400 });
        const socket = client.sockets[0];
        client.createImageBitmapMock.mockResolvedValueOnce({ width: 1280, height: 800, close: vi.fn() });
        socket.emitMessage(
          JSON.stringify({ type: 'frame_meta', seq: 1, capturedAtMs: Date.now(), width: 1280, height: 800 }),
        );
        socket.emitMessage(new Blob([new Uint8Array([1])]));
        await new Promise((resolve) => setImmediate(resolve));
        if (when === 'after') client.flushRaf();
        const touch = (kind: string, pointerId: number, clientX: number) =>
          client.canvas.dispatchEvent(kind, { pointerId, clientX, clientY: 200, pointerType: 'touch', button: 0 });
        touch('pointerdown', 1, 240);
        touch('pointerdown', 2, 400);
        if (when === 'before') client.flushRaf();
        touch('pointermove', 1, 120);
        touch('pointermove', 2, 440);
        client.flushRaf();
        // Fit is 1:2. The source center (640,400) must stay under (280,200) at 1:1.
        expect(client.canvas.drawCalls.at(-1)?.slice(1, 5)).toEqual([360, 200, 640, 400]);
      } finally {
        client.dispose();
      }
    },
  );

  it.each(['pointerup', 'pointercancel', 'lostpointercapture'] as const)(
    'reanchors a three-finger pinch on %s without jumping when one finger moves a pixel',
    async (leave) => {
      const client = mountCockpitClient({});
      try {
        client.canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 640, height: 400 });
        const socket = client.sockets[0];
        client.createImageBitmapMock.mockResolvedValueOnce({ width: 1280, height: 800, close: vi.fn() });
        socket.emitMessage(
          JSON.stringify({ type: 'frame_meta', seq: 1, capturedAtMs: Date.now(), width: 1280, height: 800 }),
        );
        socket.emitMessage(new Blob([new Uint8Array([1])]));
        await new Promise((resolve) => setImmediate(resolve));
        client.flushRaf();
        const touch = (kind: string, pointerId: number, clientX: number) =>
          client.canvas.dispatchEvent(kind, { pointerId, clientX, clientY: 200, pointerType: 'touch', button: 0 });
        touch('pointerdown', 1, 100);
        touch('pointerdown', 2, 200);
        touch('pointerdown', 3, 500);
        touch(leave, 1, 100);
        touch('pointermove', 3, 501);
        client.flushRaf();
        const crop = client.canvas.drawCalls.at(-1)?.slice(1, 5);
        // One pixel is below the 2% threshold for leaving Fit.
        expect(crop).toEqual([0, 0, 1280, 800]);
        // A fourth finger joining and leaving cannot change the active pair.
        touch('pointerdown', 4, 12);
        touch('pointermove', 3, 560);
        touch(leave, 4, 12);
        touch('pointermove', 3, 600);
        client.flushRaf();
        const finalCrop = client.canvas.drawCalls.at(-1)?.slice(1, 5);
        expect(finalCrop?.[2]).toBeCloseTo(960, 0);
        expect(finalCrop?.[0]).toBeCloseTo(100, 0);
      } finally {
        client.dispose();
      }
    },
  );

  it('leaves a newer controller’s open actions alone when a handback response arrives late', async () => {
    const client = mountCockpitClient({ controller: 'principal', controlEpoch: '3' });
    try {
      const grant = (controlEpoch: number) =>
        client.sockets[0].emitMessage(
          JSON.stringify({
            type: 'errand_state',
            controller: 'principal',
            controlEpoch,
            role: 'control',
            viewerId: 'current-viewer',
          }),
        );
      grant(3);
      const reply = { ok: true, controller: 'reconciling', controlEpoch: 4 };
      client.fetchMock.mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify(reply),
        json: async () => reply,
      });
      expect(client.primaryActionBtn.disabled).toBe(false);
      client.primaryActionBtn.dispatchEvent('click');
      expect(client.fetchMock.mock.calls[0]?.[0]).toMatch(/\/handback$/);
      grant(5);
      client.actionsToggleDesktop.dispatchEvent('click');
      expect(client.actionsSheet.hidden).toBe(false);
      await new Promise((resolve) => setImmediate(resolve));
      expect(client.frame.dataset.role).toBe('control');
      expect(client.actionsSheet.hidden).toBe(false);
    } finally {
      client.dispose();
    }
  });

  it('opens a Principal errand only from the live address and preserves its allowed query', async () => {
    const client = mountCockpitClient({});
    const canParse = Object.getOwnPropertyDescriptor(URL, 'canParse');
    try {
      Reflect.deleteProperty(URL, 'canParse');
      const state = (url?: string) => client.sockets[0].emitMessage(JSON.stringify({ type: 'state', url }));
      expect(client.openPrincipalBtn.disabled).toBe(true);
      for (const url of ['[redacted]', 'about:blank', 'file:///private', 'https://', 'https://bad host']) {
        state(url);
        expect(client.openPrincipalBtn.disabled).toBe(true);
      }
      const url = 'https://shop.example/search?q=green';
      state(url);
      expect(client.openPrincipalBtn.disabled).toBe(false);
      const error = { ok: false, error: 'unavailable' };
      client.fetchMock.mockResolvedValueOnce({
        ok: false,
        status: 409,
        text: async () => JSON.stringify(error),
        json: async () => error,
      });
      client.openPrincipalBtn.dispatchEvent('click');
      const [path, init] = client.fetchMock.mock.calls[0];
      expect(path).toMatch(/\/open-principal$/);
      expect(JSON.parse(String(init?.body))).toMatchObject({ url });
      state();
      await new Promise((resolve) => setImmediate(resolve));
      expect(client.openPrincipalBtn.disabled).toBe(true);
      state(url);
      client.sockets[0].emitClose(1006);
      expect(client.openPrincipalBtn.disabled).toBe(true);
    } finally {
      if (canParse) Object.defineProperty(URL, 'canParse', canParse);
      client.dispose();
    }
  });

  it.each(['principal_frozen', 'principal_paused'] as const)(
    'shows recovery instead of resuming a missing tab for %s',
    async (controller) => {
      const client = mountCockpitClient({ controller, controlEpoch: '7', initialRole: 'watch' });
      try {
        const send = (live: boolean) =>
          client.sockets[0].emitMessage(
            JSON.stringify({
              type: 'errand_state',
              controller,
              controlEpoch: 7,
              role: 'watch',
              live,
              ...(live ? { viewerId: 'connected-viewer' } : {}),
            }),
          );
        expect(client.overlayAction.disabled).toBe(true);
        send(false);
        expect(client.primaryActionBtn.disabled).toBe(true);
        expect(client.overlayMessage.textContent).not.toContain('still open');
        expect(client.overlayAction.textContent).toBe('Check now');
        expect(client.overlayAction.disabled).toBe(false);
        client.overlayAction.dispatchEvent('click');
        expect(client.fetchMock.mock.calls.some(([path]) => String(path).endsWith('/resume'))).toBe(false);
        send(true);
        expect(client.primaryActionBtn.disabled).toBe(false);
        expect(client.overlayAction.textContent).toBe('Resume control');
        expect(client.overlayMessage.textContent).toContain('still open');
        client.overlayAction.dispatchEvent('click');
        expect(client.fetchMock.mock.calls.some(([path]) => String(path).endsWith('/resume'))).toBe(true);
      } finally {
        client.dispose();
      }
    },
  );

  it('keeps the newer handback action when a prior resume error arrives late', async () => {
    const client = mountCockpitClient({ controller: 'principal_frozen', controlEpoch: '7', initialRole: 'watch' });
    try {
      const error = { error: 'stale_epoch', controller: 'principal_frozen', controlEpoch: 7 };
      client.fetchMock.mockResolvedValueOnce({
        ok: false,
        status: 409,
        text: async () => JSON.stringify(error),
        json: async () => error,
      });
      const sock = client.sockets[0];
      expect(client.primaryActionBtn.disabled).toBe(true);
      sock.emitMessage(
        JSON.stringify({
          type: 'errand_state',
          controller: 'principal_frozen',
          controlEpoch: 7,
          role: 'watch',
          viewerId: 'resume-viewer',
        }),
      );
      expect(client.primaryActionBtn.disabled).toBe(false);
      client.primaryActionBtn.dispatchEvent('click');
      expect(client.fetchMock.mock.calls[0]?.[0]).toMatch(/\/resume$/);
      sock.emitMessage(
        JSON.stringify({ type: 'errand_state', controller: 'principal', controlEpoch: 8, role: 'control' }),
      );
      await new Promise((resolve) => setImmediate(resolve));
      expect(client.fetchMock).toHaveBeenCalledOnce();
      expect(client.frame.dataset.role).toBe('control');
      expect(client.primaryActionBtn.textContent).toBe('Hand back');
      sock.emitMessage(
        JSON.stringify({ type: 'errand_state', controller: 'principal_frozen', controlEpoch: 7, role: 'watch' }),
      );
      expect(client.primaryActionBtn.dataset.action).toBe('continue');
    } finally {
      client.dispose();
    }
  });

  it('closes only the submitted filechooser, discards stale status polls & socket bitmaps, syncs payment modal, keeps zoom coordinates in step, and restores modal focus', async () => {
    const client = mountCockpitClient({
      controller: 'principal_claiming',
      controlEpoch: '7',
      initialRole: 'watch',
      pendingPaymentAmount: '$42.00',
    });

    try {
      // 1. Payment modal opens on principal_claiming + pendingPaymentAmount, stays open on same claim, and closes when claim ends.
      expect(client.paymentModal.hidden).toBe(false);
      client.sockets[0].emitMessage(
        JSON.stringify({ type: 'errand_state', controller: 'principal_claiming', controlEpoch: 7, role: 'watch' }),
      );
      expect(client.paymentModal.hidden).toBe(false);
      client.sockets[0].emitMessage(
        JSON.stringify({ type: 'errand_state', controller: 'agent', controlEpoch: 7, role: 'watch' }),
      );
      expect(client.paymentModal.hidden).toBe(true);

      // 2. Mobile Page back & Reload mirror desktop state and dispatch WS commands.
      expect(client.desktopBackBtn.disabled).toBe(true);
      expect(client.mobileBackBtn.disabled).toBe(true);
      client.sockets[0].emitMessage(JSON.stringify({ type: 'state', canGoBack: true, host: 'a.example', path: '/p' }));
      expect(client.desktopBackBtn.disabled).toBe(false);
      expect(client.mobileBackBtn.disabled).toBe(false);

      // 3. Session actions dialog restores focus to opener, or local fallback when opener becomes hidden.
      client.actionsToggleDesktop.dispatchEvent('click');
      expect(client.actionsSheet.hidden).toBe(false);
      client.actionsCloseBtn.dispatchEvent('click');
      expect(client.actionsSheet.hidden).toBe(true);
      expect(client.getActiveElement()).toBe(client.actionsToggleDesktop);

      client.actionsToggleDesktop.dispatchEvent('click');
      client.actionsToggleDesktop.visible = false;
      client.actionsCloseBtn.dispatchEvent('click');
      expect(client.getActiveElement()).toBe(client.actionsToggleMobile);

      // Clicking mobile Back & Reload inside Session actions closes sheet and sends WS commands.
      client.actionsToggleMobile.dispatchEvent('click');
      client.mobileBackBtn.dispatchEvent('click');
      expect(client.actionsSheet.hidden).toBe(true);
      expect(client.sockets[0].sent.some((m) => m.type === 'back')).toBe(true);
      client.actionsToggleMobile.dispatchEvent('click');
      client.mobileReloadBtn.dispatchEvent('click');
      expect(client.sockets[0].sent.some((m) => m.type === 'reload')).toBe(true);

      // 4. Stale status poll response (epoch 7) cannot overwrite newer control transition (epoch 8).
      let resolveStaleStatus!: (val: {
        ok: boolean;
        status: number;
        text: () => Promise<string>;
        json: () => Promise<unknown>;
      }) => void;
      client.sockets[0].emitMessage(
        JSON.stringify({
          type: 'errand_state',
          controller: 'principal_frozen',
          controlEpoch: 7,
          role: 'watch',
          viewerId: 'resume-viewer',
        }),
      );
      expect(client.primaryActionBtn.dataset.action).toBe('resume');
      client.fetchMock.mockReset();
      client.fetchMock.mockImplementationOnce(async (url: string) => {
        if (url.endsWith('/resume')) throw new Error('network blip');
        throw new Error('unexpected');
      });
      client.fetchMock.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveStaleStatus = resolve;
          }),
      );
      client.fetchMock.mockImplementationOnce(async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ ok: true, controlEpoch: 8 }),
        json: async () => ({ ok: true, controlEpoch: 8 }),
      }));

      // First click triggers /resume network error -> starts in-flight GET /status (epoch 7).
      client.primaryActionBtn.dispatchEvent('click');
      await new Promise((r) => setTimeout(r, 10));
      // The successful HTTP reply alone cannot grant control. The same socket must confirm a paint.
      client.primaryActionBtn.dispatchEvent('click');
      await new Promise((r) => setTimeout(r, 10));
      expect(client.frame.dataset.role).toBe('watch');
      expect(client.sockets).toHaveLength(1);
      client.sockets[0].emitMessage(
        JSON.stringify({ type: 'errand_state', controller: 'principal', controlEpoch: 8, role: 'control' }),
      );
      expect(client.frame.dataset.role).toBe('control');

      // Now stale epoch-7 /status resolves -> MUST be discarded!
      resolveStaleStatus({
        ok: true,
        status: 200,
        text: async () => '',
        json: async () => ({ controller: 'principal_frozen', controlEpoch: 7, live: false }),
      });
      await new Promise((r) => setTimeout(r, 10));
      expect(client.frame.dataset.role).toBe('control');

      // 5. A bitmap decoding across two grants on the same socket must be discarded.
      let resolveBitmapA!: (bm: { width: number; height: number; close: ReturnType<typeof vi.fn> }) => void;
      const closeBitmapA = vi.fn();
      client.createImageBitmapMock.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveBitmapA = resolve;
          }),
      );
      const sockB = client.sockets[0];
      sockB.emitMessage(
        JSON.stringify({ type: 'frame_meta', seq: 10, capturedAtMs: Date.now(), width: 1280, height: 800 }),
      );
      sockB.emitMessage(new Blob([new Uint8Array([1, 2, 3])]));

      // Freeze while decoding, then resume privately on this device.
      client.fetchMock.mockImplementationOnce(async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ ok: true, controlEpoch: 9 }),
        json: async () => ({ ok: true, controlEpoch: 9 }),
      }));
      sockB.emitMessage(
        JSON.stringify({ type: 'errand_state', controller: 'principal_frozen', controlEpoch: 8, role: 'watch' }),
      );
      client.primaryActionBtn.dispatchEvent('click');
      await new Promise((r) => setTimeout(r, 10));
      expect(client.sockets).toHaveLength(1);
      const sockC = client.sockets[0];
      sockC.emitMessage(
        JSON.stringify({ type: 'errand_state', controller: 'principal', controlEpoch: 9, role: 'attaching' }),
      );

      const drawsBeforeStale = client.canvas.drawCalls.length;
      resolveBitmapA({ width: 1280, height: 800, close: closeBitmapA });
      await new Promise((r) => setTimeout(r, 10));
      client.flushRaf();
      expect(closeBitmapA).toHaveBeenCalledTimes(1);
      expect(client.canvas.drawCalls.length).toBe(drawsBeforeStale);
      expect(sockC.sent.some((m) => m.type === 'frame_ack' && m.seq === 10)).toBe(false);

      // Current socket C frame paints and acknowledges normally.
      const closeBitmapC = vi.fn();
      client.createImageBitmapMock.mockResolvedValueOnce({ width: 1280, height: 800, close: closeBitmapC });
      sockC.emitMessage(
        JSON.stringify({ type: 'frame_meta', seq: 11, capturedAtMs: Date.now(), width: 1280, height: 800 }),
      );
      sockC.emitMessage(new Blob([new Uint8Array([4, 5, 6])]));
      await new Promise((r) => setTimeout(r, 10));
      expect(sockC.sent.some((m) => m.type === 'frame_ack' && m.seq === 11)).toBe(false);
      client.flushRaf();
      sockC.emitMessage(
        JSON.stringify({ type: 'errand_state', controller: 'principal', controlEpoch: 9, role: 'control' }),
      );
      expect(closeBitmapC).toHaveBeenCalledTimes(1);
      expect(sockC.sent.some((m) => m.type === 'frame_ack' && m.seq === 11)).toBe(true);

      // 6. Desktop zoom change redraws synchronously so immediate click maps to the rendered 100% zoom frame (640px wide -> x=320 at midpoint).
      const drawsBeforeZoom = client.canvas.drawCalls.length;
      client.zoom100Btn.dispatchEvent('click');
      expect(client.canvas.drawCalls.length).toBe(drawsBeforeZoom + 1);
      client.canvas.dispatchEvent('pointerdown', {
        pointerId: 1,
        clientX: 320,
        clientY: 200,
        button: 0,
        detail: 1,
        pointerType: 'mouse',
      });
      const zoomedDown = sockC.sent.find((m) => m.type === 'pointerdown');
      expect(zoomedDown).toMatchObject({ type: 'pointerdown', x: 320, y: 200 });

      // 7. File chooser upload response only closes the chooser that submitted it.
      sockC.emitMessage(
        JSON.stringify({ type: 'modal', modal: { kind: 'filechooser', id: 'chooser-A', isMultiple: false } }),
      );
      expect(client.fileModal.hidden).toBe(false);
      expect(client.fileModal.dataset.modalId).toBe('chooser-A');
      client.fileInput.files = [{ name: 'doc.pdf' }];

      let resolveUploadA!: (val: {
        ok: boolean;
        status: number;
        text: () => Promise<string>;
        json: () => Promise<unknown>;
      }) => void;
      client.fetchMock.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveUploadA = resolve;
          }),
      );
      client.fileForm.dispatchEvent('submit');

      // Chooser B arrives before upload A's HTTP response returns!
      sockC.emitMessage(
        JSON.stringify({ type: 'modal', modal: { kind: 'filechooser', id: 'chooser-B', isMultiple: false } }),
      );
      expect(client.fileModal.dataset.modalId).toBe('chooser-B');

      resolveUploadA({ ok: true, status: 200, text: async () => '{}', json: async () => ({}) });
      await new Promise((r) => setTimeout(r, 10));
      expect(client.fileModal.hidden).toBe(false);
      expect(client.fileModal.dataset.modalId).toBe('chooser-B');

      // Normal single-chooser path for chooser B closes on HTTP 200.
      client.fileInput.files = [{ name: 'doc2.pdf' }];
      client.fetchMock.mockResolvedValueOnce({ ok: true, status: 200, text: async () => '{}', json: async () => ({}) });
      client.fileForm.dispatchEvent('submit');
      await new Promise((r) => setTimeout(r, 10));
      expect(client.fileModal.hidden).toBe(true);
      expect(client.fileModal.dataset.modalId).toBe('');
    } finally {
      client.dispose();
    }
  });

  function beginClaim(client: ReturnType<typeof mountCockpitClient>): () => void {
    client.sockets[0].emitMessage(
      JSON.stringify({
        type: 'errand_state',
        controller: 'agent',
        role: 'watch',
        controlEpoch: 5,
        viewerId: 'claim-viewer',
      }),
    );
    let fail!: (reason: Error) => void;
    client.fetchMock.mockImplementationOnce(
      () =>
        new Promise<never>((_, reject) => {
          fail = reject;
        }),
    );
    client.primaryActionBtn.dispatchEvent('click');
    expect(client.fetchMock.mock.calls.at(-1)?.[0]).toMatch(/\/claim$/);
    return () => fail(new Error('network error'));
  }

  function statusResponse(live: boolean, controlEpoch = 5) {
    return {
      ok: true,
      status: 200,
      text: async () => '',
      json: async () => ({ controller: 'agent', controlEpoch, live }),
    };
  }

  it.each([false, true])(
    'recovers while a claim fails after the tab disconnects (live on refresh = %s)',
    async (live) => {
      vi.useFakeTimers();
      const client = mountCockpitClient({ controller: 'agent', controlEpoch: '5' });
      try {
        const failClaim = beginClaim(client);
        client.sockets[0].emitClose(4404);
        expect(client.primaryActionBtn.disabled).toBe(true);
        client.fetchMock.mockResolvedValueOnce(statusResponse(live));
        failClaim();
        await vi.advanceTimersByTimeAsync(10);
        expect(client.fetchMock.mock.calls.at(-1)?.[0]).toMatch(/\/status$/);
        expect(client.sockets).toHaveLength(live ? 2 : 1);

        if (live) {
          // A fresh socket owns recovery. The scheduled poll must stop.
          const calls = client.fetchMock.mock.calls.length;
          await vi.advanceTimersByTimeAsync(20_000);
          expect(client.fetchMock).toHaveBeenCalledTimes(calls);
          return;
        }

        // A stale poll response must neither stop recovery nor open a socket.
        client.fetchMock.mockResolvedValueOnce(statusResponse(true, 4));
        await vi.advanceTimersByTimeAsync(2_000);
        expect(client.sockets).toHaveLength(1);
        client.fetchMock.mockResolvedValueOnce(statusResponse(true));
        await vi.advanceTimersByTimeAsync(3_600);
        expect(client.sockets).toHaveLength(2);
        expect(client.fetchMock.mock.calls.filter(([url]) => url.endsWith('/status'))).toHaveLength(3);
      } finally {
        client.dispose();
        vi.useRealTimers();
      }
    },
  );

  it('keeps polling when a delayed claim failure supersedes an in-flight no-tab poll', async () => {
    vi.useFakeTimers();
    const client = mountCockpitClient({ controller: 'agent', controlEpoch: '5' });
    try {
      const failClaim = beginClaim(client);
      client.sockets[0].emitClose(4404);
      let resolvePoll!: (response: ReturnType<typeof statusResponse>) => void;
      client.fetchMock.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolvePoll = resolve;
          }),
      );
      await vi.advanceTimersByTimeAsync(2_000);
      expect(client.fetchMock.mock.calls.at(-1)?.[0]).toMatch(/\/status$/);
      client.fetchMock.mockResolvedValueOnce(statusResponse(false));
      failClaim();
      await vi.advanceTimersByTimeAsync(10);
      expect(client.fetchMock.mock.calls.filter(([url]) => url.endsWith('/status'))).toHaveLength(2);

      // This stale poll must not reconnect. The next scheduled poll can.
      resolvePoll(statusResponse(true));
      await vi.advanceTimersByTimeAsync(10);
      expect(client.sockets).toHaveLength(1);
      client.fetchMock.mockResolvedValueOnce(statusResponse(true));
      await vi.advanceTimersByTimeAsync(3_600);
      expect(client.sockets).toHaveLength(2);
      expect(client.fetchMock.mock.calls.filter(([url]) => url.endsWith('/status'))).toHaveLength(3);
    } finally {
      client.dispose();
      vi.useRealTimers();
    }
  });

  it('recovers from 4410 when errand is active, keeps 4401/terminal out of recovery, and never reconnects after ended', async () => {
    vi.useFakeTimers();
    try {
      // 1. 4410 without confirmed terminal state checks /status and polls until live: true.
      const activeClient = mountCockpitClient({ controller: 'agent', controlEpoch: '5', initialRole: 'watch' });
      try {
        activeClient.fetchMock.mockResolvedValueOnce({
          ok: true,
          status: 200,
          text: async () => '',
          json: async () => ({ controller: 'agent', controlEpoch: 5, live: false }),
        });
        activeClient.sockets[0].emitClose(4410);
        await vi.advanceTimersByTimeAsync(10);
        expect(activeClient.fetchMock.mock.calls.filter(([u]) => u.endsWith('/status'))).toHaveLength(1);
        expect(activeClient.frame.dataset.connection).toBe('ended');
        expect(activeClient.sockets).toHaveLength(1);

        activeClient.fetchMock.mockResolvedValueOnce({
          ok: true,
          status: 200,
          text: async () => '',
          json: async () => ({ controller: 'agent', controlEpoch: 5, live: true }),
        });
        await vi.advanceTimersByTimeAsync(2000);
        expect(activeClient.sockets).toHaveLength(2);

        // 4401 stops recovery without probing /status or reconnecting.
        const statusCallsBefore4401 = activeClient.fetchMock.mock.calls.filter(([u]) => u.endsWith('/status')).length;
        activeClient.sockets[1].emitClose(4401);
        await vi.advanceTimersByTimeAsync(20000);
        expect(activeClient.fetchMock.mock.calls.filter(([u]) => u.endsWith('/status'))).toHaveLength(
          statusCallsBefore4401,
        );
        expect(activeClient.sockets).toHaveLength(2);
      } finally {
        activeClient.dispose();
      }

      // 2. 4410 when /status confirms terminal stops recovery with no further polls.
      const terminalClient = mountCockpitClient({ controller: 'agent', controlEpoch: '5', initialRole: 'watch' });
      try {
        terminalClient.fetchMock.mockResolvedValueOnce({
          ok: true,
          status: 200,
          text: async () => '',
          json: async () => ({ controller: 'completed', controlEpoch: 5, live: false }),
        });
        terminalClient.sockets[0].emitClose(4410);
        await vi.advanceTimersByTimeAsync(20000);
        expect(terminalClient.fetchMock.mock.calls.filter(([u]) => u.endsWith('/status'))).toHaveLength(1);
        expect(terminalClient.sockets).toHaveLength(1);
      } finally {
        terminalClient.dispose();
      }

      // 3. After an `ended` message, even a non-4410 close (1006) never schedules a reconnect.
      const endedClient = mountCockpitClient({ controller: 'agent', controlEpoch: '5', initialRole: 'watch' });
      try {
        endedClient.sockets[0].emitMessage(JSON.stringify({ type: 'ended', status: 'completed' }));
        endedClient.sockets[0].emitClose(1006);
        await vi.advanceTimersByTimeAsync(20000);
        expect(endedClient.sockets).toHaveLength(1);
        expect(endedClient.fetchMock).not.toHaveBeenCalled();
      } finally {
        endedClient.dispose();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops 4410 polling when a subsequent /status poll returns 403 and keeps recovery alive when a 4410 /status read is superseded', async () => {
    vi.useFakeTimers();
    try {
      // 1. Initial 4410 /status returns 503 (starts polling); subsequent poll returns 403 -> stops polling.
      const deniedClient = mountCockpitClient({ controller: 'agent', controlEpoch: '5', initialRole: 'watch' });
      try {
        deniedClient.fetchMock
          .mockResolvedValueOnce({
            ok: false,
            status: 503,
            text: async () => '',
            json: async () => ({}),
          })
          .mockResolvedValueOnce({
            ok: false,
            status: 403,
            text: async () => '',
            json: async () => ({}),
          });
        deniedClient.sockets[0].emitClose(4410);
        await vi.advanceTimersByTimeAsync(10);
        expect(deniedClient.fetchMock.mock.calls.filter(([u]) => u.endsWith('/status'))).toHaveLength(1);
        expect(deniedClient.overlay.hidden).toBe(false);
        expect(deniedClient.overlayMessage.textContent).toContain('Waiting for the browser to open…');
        expect(deniedClient.overlayAction.textContent).toBe('Check now');

        // Next scheduled poll gets 403 and stops recovery permanently, replacing "Waiting for the browser to open…".
        await vi.advanceTimersByTimeAsync(2000);
        expect(deniedClient.fetchMock.mock.calls.filter(([u]) => u.endsWith('/status'))).toHaveLength(2);
        expect(deniedClient.overlay.hidden).toBe(false);
        expect(deniedClient.overlayTitle.textContent).toBe('Access expired');
        expect(deniedClient.overlayMessage.textContent).not.toContain('Waiting for the browser to open…');
        expect(deniedClient.overlayAction.textContent).toBe('Reload page');

        await vi.advanceTimersByTimeAsync(30000);
        expect(deniedClient.fetchMock.mock.calls.filter(([u]) => u.endsWith('/status'))).toHaveLength(2);
        expect(deniedClient.sockets).toHaveLength(1);
      } finally {
        deniedClient.dispose();
      }

      // 1b. Initial 4410 /status returning 404 after noLiveTab was already shown updates the overlay to unavailable.
      const missingClient = mountCockpitClient({ controller: 'agent', controlEpoch: '5', initialRole: 'watch' });
      try {
        missingClient.sockets[0].emitMessage(
          JSON.stringify({ type: 'errand_state', controller: 'agent', controlEpoch: 5, role: 'watch', live: false }),
        );
        expect(missingClient.overlayMessage.textContent).toContain('Waiting for the browser to open…');
        missingClient.fetchMock.mockResolvedValueOnce({
          ok: false,
          status: 404,
          text: async () => '',
          json: async () => ({}),
        });
        missingClient.sockets[0].emitClose(4410);
        await vi.advanceTimersByTimeAsync(10);
        expect(missingClient.overlay.hidden).toBe(false);
        expect(missingClient.overlayTitle.textContent).toBe('Session unavailable');
        expect(missingClient.overlayMessage.textContent).not.toContain('Waiting for the browser to open…');
        expect(missingClient.overlayAction.textContent).toBe('Reload page');
        await vi.advanceTimersByTimeAsync(30000);
        expect(missingClient.fetchMock.mock.calls.filter(([u]) => u.endsWith('/status'))).toHaveLength(1);
      } finally {
        missingClient.dispose();
      }

      // 2. Superseded (stale) 4410 /status read schedules recovery poll when recovery is still unowned.
      const staleClient = mountCockpitClient({ controller: 'agent', controlEpoch: '5', initialRole: 'watch' });
      try {
        let resolveFirstStatus!: (value: {
          ok: boolean;
          status: number;
          text: () => Promise<string>;
          json: () => Promise<unknown>;
        }) => void;
        const firstStatusPromise = new Promise<{
          ok: boolean;
          status: number;
          text: () => Promise<string>;
          json: () => Promise<unknown>;
        }>((resolve) => {
          resolveFirstStatus = resolve;
        });

        let statusCallIndex = 0;
        staleClient.fetchMock.mockImplementation(async (url: string) => {
          if (url.endsWith('/status')) {
            statusCallIndex += 1;
            if (statusCallIndex === 1) return firstStatusPromise;
            if (statusCallIndex === 2) {
              // Claim network-error refresh supersedes gen 1 and fails with 503 without scheduling a poll.
              return { ok: false, status: 503, text: async () => '', json: async () => ({}) };
            }
            return {
              ok: true,
              status: 200,
              text: async () => '',
              json: async () => ({ controller: 'agent', controlEpoch: 5, live: true }),
            };
          }
          return { ok: true, status: 200, text: async () => '{}', json: async () => ({}) };
        });

        const failClaim = beginClaim(staleClient);
        staleClient.sockets[0].emitClose(4410);
        await vi.advanceTimersByTimeAsync(10);
        expect(statusCallIndex).toBe(1);

        // Claim POST fails with network error, firing a superseding /status read that returns 503.
        failClaim();
        await vi.advanceTimersByTimeAsync(10);
        expect(statusCallIndex).toBe(2);

        // Now the first 4410 /status resolves as stale while recovery is unowned -> must schedule a poll.
        resolveFirstStatus({
          ok: true,
          status: 200,
          text: async () => '',
          json: async () => ({ controller: 'agent', controlEpoch: 5, live: false }),
        });
        await vi.advanceTimersByTimeAsync(10);
        expect(staleClient.sockets).toHaveLength(1);

        await vi.advanceTimersByTimeAsync(2000);
        expect(statusCallIndex).toBe(3);
        expect(staleClient.sockets).toHaveLength(2);
      } finally {
        staleClient.dispose();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps website dialog modal open and retryable until the host confirms modal resolution', () => {
    const client = mountCockpitClient({ controller: 'principal', controlEpoch: '5', initialRole: 'control' });
    try {
      client.sockets[0].emitMessage(
        JSON.stringify({ type: 'errand_state', controller: 'principal', controlEpoch: 5, role: 'control' }),
      );
      const dialogPayload = {
        kind: 'dialog',
        id: 'dlg-retry-1',
        dialogType: 'prompt',
        message: 'Enter verification code',
        defaultValue: '',
      };
      client.sockets[0].emitMessage(JSON.stringify({ type: 'modal', modal: dialogPayload }));
      expect(client.dialogModal.hidden).toBe(false);
      expect(client.dialogModal.dataset.modalId).toBe('dlg-retry-1');
      expect(client.dialogAcceptBtn.disabled).toBe(false);

      // Submitting OK sends modal_dialog_reply and disables buttons without clearing/hiding the modal prematurely.
      client.dialogPromptInput.value = '123456';
      client.dialogAcceptBtn.dispatchEvent('click');
      expect(client.sockets[0].sent).toEqual([
        { type: 'modal_dialog_reply', id: 'dlg-retry-1', accept: true, promptText: '123456' },
      ]);
      expect(client.dialogModal.hidden).toBe(false);
      expect(client.dialogModal.dataset.modalId).toBe('dlg-retry-1');
      expect(client.dialogAcceptBtn.disabled).toBe(true);
      expect(client.dialogDismissBtn.disabled).toBe(true);

      // Host reports recording failure and re-broadcasts the still-pending dialog -> buttons re-enable and input stays intact.
      client.sockets[0].emitMessage(
        JSON.stringify({
          type: 'toast',
          code: 'dialog_record_failed',
          message: 'Could not record dialog response — please try again.',
        }),
      );
      client.sockets[0].emitMessage(JSON.stringify({ type: 'modal', modal: dialogPayload }));
      expect(client.toastEl.textContent).toBe('Could not record dialog response — please try again.');
      expect(client.dialogModal.hidden).toBe(false);
      expect(client.dialogModal.dataset.modalId).toBe('dlg-retry-1');
      expect(client.dialogPromptInput.value).toBe('123456');
      expect(client.dialogAcceptBtn.disabled).toBe(false);
      expect(client.dialogDismissBtn.disabled).toBe(false);

      // Retrying sends another reply; host confirming modal: null closes and clears the dialog.
      client.dialogAcceptBtn.dispatchEvent('click');
      expect(client.sockets[0].sent).toHaveLength(2);
      client.sockets[0].emitMessage(JSON.stringify({ type: 'modal', modal: null }));
      expect(client.dialogModal.hidden).toBe(true);
      expect(client.dialogModal.dataset.modalId).toBe('');
      expect(client.dialogAcceptBtn.disabled).toBe(false);
    } finally {
      client.dispose();
    }
  });
});

describe('ErrandCockpitManager standalone unit behavior', () => {
  it('exposes live status and detaches cleanly', async () => {
    const mgr = new ErrandCockpitManager();
    const fake = makeFakePage('https://shop.example/');
    mgr.attachErrand('solo-1', fake.page);
    expect(mgr.hasLiveErrand('solo-1')).toBe(true);
    await mgr.detachErrand('solo-1');
    expect(mgr.hasLiveErrand('solo-1')).toBe(false);
  });

  it('rejects new and in-flight input from an evicted controller during drain while still sending synthetic releases', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'gws-ea-evict-fence-'));
    const db = await initTestDb();
    await runMigrations(db);
    const now = '2026-12-13T10:00:00.000Z';
    await createAgentGroup({ id: 'main', name: 'main', folder: 'main', agent_provider: null, created_at: now });
    await createAgentGroup({
      id: 'browser',
      name: 'browser',
      folder: 'browser',
      agent_provider: null,
      created_at: now,
    });
    const coordinator = new ErrandControlCoordinator(db);
    const created = await coordinator.createErrand({
      id: 'errand-evict-drain',
      threadId: 'thread-evict-drain',
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Eviction drain fence',
      goal: 'Test drain rejection',
      identityContext: 'assistant',
      mandate: { spend: { mode: 'none' }, effects: ['navigate', 'fill'] },
    });
    if (!created.ok) throw new Error(created.message);
    const claimed = await beginErrandTakeoverClaim({
      errandId: 'errand-evict-drain',
      expectedEpoch: created.errand.control_epoch,
    });
    if (claimed.status !== 'claimed') throw new Error(`Expected claimed, got ${claimed.status}`);
    const controlEpoch = claimed.errand.control_epoch;

    const mgr = new ErrandCockpitManager({
      readPolicy: async () => ({ status: 'disabled', enabled: false }),
      isPrincipal: async () => true,
      onControlDisconnect: () => undefined,
    });
    const fake = makeFakePage('https://shop.example/pay');
    attachModalController(fake.page);

    let resolveSelectInspect!: () => void;
    let blockNextSelectInspect = false;
    (fake.page.evaluate as unknown as ReturnType<typeof vi.fn<() => Promise<unknown>>>).mockImplementation(async () => {
      if (blockNextSelectInspect) {
        blockNextSelectInspect = false;
        await new Promise<void>((resolve) => {
          resolveSelectInspect = resolve;
        });
      }
      return null;
    });

    let resolveHistory!: () => void;
    let blockNextHistory = false;
    const origSend = fake.cdp.send.bind(fake.cdp);
    fake.cdp.send = async (method: string, params?: unknown) => {
      if (method === 'Page.getNavigationHistory' && blockNextHistory) {
        blockNextHistory = false;
        await new Promise<void>((resolve) => {
          resolveHistory = resolve;
        });
        fake.cdp.calls.push({ method, params });
        return {
          currentIndex: 1,
          entries: [
            { id: 1, url: 'https://shop.example/start' },
            { id: 2, url: 'https://shop.example/pay' },
          ],
        };
      }
      return origSend(method, params);
    };

    mgr.attachErrand('errand-evict-drain', fake.page);

    const wss = new WebSocketServer({ noServer: true });
    const srv = createServer();
    srv.on('upgrade', (req, socket, head) => {
      void mgr.handleErrandUpgrade(
        wss,
        'errand-evict-drain',
        req,
        socket,
        head,
        { email: PRINCIPAL, expiresAtMs: Date.now() + 60_000 },
        'policy-digest',
      );
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const addr = srv.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP port');

    try {
      const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/browser/errand-evict-drain/ws`);
      const msgs: unknown[] = [];
      let closeCode: number | undefined;
      ws.on('message', (data, isBinary) => {
        if (!isBinary) msgs.push(JSON.parse(data.toString('utf8')));
      });
      const closedPromise = new Promise<void>((resolve) => {
        ws.once('close', (code) => {
          closeCode = code;
          resolve();
        });
      });
      await attachReservedViewer(ws, mgr);
      await waitForMessage(msgs, (m) => (m as { type?: string }).type === 'errand_state');
      await waitForMessage(msgs, (m) => (m as { type?: string }).type === 'state');

      // Hold a mouse button and a key down before eviction so synthetic releases have state to clear.
      ws.send(
        JSON.stringify({
          type: 'pointerdown',
          frameSeq: renderedFrame(ws),
          x: 100,
          y: 100,
          button: 'left',
          clickCount: 1,
        }),
      );
      ws.send(JSON.stringify({ type: 'key', key: 'Shift', action: 'down' }));
      await new Promise((r) => setTimeout(r, 40));
      expect(
        fake.cdp.calls.some(
          (c) => c.method === 'Input.dispatchMouseEvent' && (c.params as { type?: string })?.type === 'mousePressed',
        ),
      ).toBe(true);
      expect(
        fake.cdp.calls.some(
          (c) =>
            c.method === 'Input.dispatchKeyEvent' &&
            (c.params as { type?: string; key?: string })?.type === 'rawKeyDown' &&
            (c.params as { key?: string })?.key === 'Shift',
        ),
      ).toBe(true);

      // Open a pending file chooser whose cancellation blocks during drainInput.
      let resolveChooser!: () => void;
      const fakeChooser = {
        isMultiple: () => false,
        setFiles: async () => {
          await new Promise<void>((resolve) => {
            resolveChooser = resolve;
          });
        },
      } as unknown as FileChooser;
      fake.emitter.emit('filechooser', fakeChooser);
      await waitForMessage(msgs, (m) => (m as { type?: string }).type === 'modal');

      // Queue an in-flight click (blocked in inspectNativeSelectAt) and an in-flight toolbar back (blocked in getNavigationHistory).
      blockNextSelectInspect = true;
      blockNextHistory = true;
      ws.send(
        JSON.stringify({
          type: 'pointerdown',
          frameSeq: renderedFrame(ws),
          x: 250,
          y: 250,
          button: 'right',
          clickCount: 1,
        }),
      );
      ws.send(JSON.stringify({ type: 'back' }));
      await new Promise((r) => setTimeout(r, 30));

      const callsBeforeEvict = fake.cdp.calls.length;
      // Start eviction to next epoch: raises minControlEpoch before awaiting drainInput + file chooser cancellation.
      const evictPromise = mgr.evictPriorController('errand-evict-drain', controlEpoch + 1);

      // Unblock the in-flight click and toolbar back; both must fail dispatch fences because client epoch < minControlEpoch.
      resolveSelectInspect();
      resolveHistory();
      await new Promise((r) => setTimeout(r, 40));

      // While drain awaits file chooser cancellation, send brand-new inputs from the evicted socket.
      ws.send(JSON.stringify({ type: 'key', key: 'Enter', action: 'press' }));
      ws.send(JSON.stringify({ type: 'text', text: 'evicted-input' }));
      ws.send(
        JSON.stringify({
          type: 'pointerdown',
          frameSeq: renderedFrame(ws),
          x: 300,
          y: 300,
          button: 'middle',
          clickCount: 1,
        }),
      );
      ws.send(JSON.stringify({ type: 'reload' }));
      await new Promise((r) => setTimeout(r, 40));

      const callsDuringEvict = fake.cdp.calls.slice(callsBeforeEvict);
      // No new or in-flight inputs may reach CDP.
      expect(
        callsDuringEvict.some(
          (c) => c.method === 'Input.dispatchMouseEvent' && (c.params as { type?: string })?.type === 'mousePressed',
        ),
      ).toBe(false);
      expect(
        callsDuringEvict.some(
          (c) =>
            c.method === 'Input.dispatchKeyEvent' &&
            (c.params as { type?: string })?.type === 'rawKeyDown' &&
            (c.params as { key?: string })?.key === 'Enter',
        ),
      ).toBe(false);
      expect(callsDuringEvict.some((c) => c.method === 'Input.insertText')).toBe(false);
      expect(callsDuringEvict.some((c) => c.method === 'Page.navigateToHistoryEntry')).toBe(false);
      expect(callsDuringEvict.some((c) => c.method === 'Page.reload')).toBe(false);

      // Synthetic releases for the previously held left button and Shift key MUST still be sent.
      expect(
        callsDuringEvict.some(
          (c) =>
            c.method === 'Input.dispatchMouseEvent' &&
            (c.params as { type?: string; button?: string })?.type === 'mouseReleased' &&
            (c.params as { button?: string })?.button === 'left',
        ),
      ).toBe(true);
      expect(
        callsDuringEvict.some(
          (c) =>
            c.method === 'Input.dispatchKeyEvent' &&
            (c.params as { type?: string; key?: string })?.type === 'keyUp' &&
            (c.params as { key?: string })?.key === 'Shift',
        ),
      ).toBe(true);

      resolveChooser();
      await evictPromise;
      await closedPromise;
      expect(msgs.some((m) => (m as { type?: string }).type === 'replaced')).toBe(true);
      expect(closeCode).toBe(4409);
    } finally {
      await mgr.closeAll();
      wss.close();
      srv.closeAllConnections();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      await closeDb();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('discards out-of-order stale errand updates before modifying controller ownership or broadcasting', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'gws-ea-stale-broadcast-'));
    const db = await initTestDb();
    await runMigrations(db);
    const now = '2026-12-13T10:00:00.000Z';
    await createAgentGroup({ id: 'main', name: 'main', folder: 'main', agent_provider: null, created_at: now });
    await createAgentGroup({
      id: 'browser',
      name: 'browser',
      folder: 'browser',
      agent_provider: null,
      created_at: now,
    });
    const coordinator = new ErrandControlCoordinator(db);
    const created = await coordinator.createErrand({
      id: 'errand-stale-state',
      threadId: 'thread-stale-state',
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Stale broadcast guard',
      goal: 'Ensure stale updates are ignored',
      identityContext: 'assistant',
      mandate: { spend: { mode: 'none' }, effects: ['navigate', 'fill'] },
    });
    if (!created.ok) throw new Error(created.message);
    const claimed = await beginErrandTakeoverClaim({
      errandId: 'errand-stale-state',
      expectedEpoch: created.errand.control_epoch,
    });
    if (claimed.status !== 'claimed') throw new Error(`Expected claimed, got ${claimed.status}`);
    const controlEpoch = claimed.errand.control_epoch;

    const mgr = new ErrandCockpitManager({
      readPolicy: async () => ({ status: 'disabled', enabled: false }),
      isPrincipal: async () => true,
      onControlDisconnect: () => undefined,
    });
    const fake = makeFakePage('https://shop.example/checkout');
    mgr.attachErrand('errand-stale-state', fake.page);

    const wss = new WebSocketServer({ noServer: true });
    const srv = createServer();
    srv.on('upgrade', (req, socket, head) => {
      void mgr.handleErrandUpgrade(
        wss,
        'errand-stale-state',
        req,
        socket,
        head,
        { email: PRINCIPAL, expiresAtMs: Date.now() + 60_000 },
        'policy-digest',
      );
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const addr = srv.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP port');

    try {
      const connect = async (mode: 'control' | 'watch') => {
        const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/browser/errand-stale-state/ws?mode=${mode}`);
        const msgs: unknown[] = [];
        const bins: number[] = [];
        ws.on('message', (data, isBinary) => {
          if (isBinary) bins.push(Buffer.isBuffer(data) ? data.length : 1);
          else msgs.push(JSON.parse(data.toString('utf8')));
        });
        if (mode === 'control') await attachReservedViewer(ws, mgr);
        else
          await new Promise<void>((resolve, reject) => {
            ws.once('open', () => resolve());
            ws.once('error', reject);
          });
        await waitForMessage(msgs, (m) => (m as { type?: string }).type === 'errand_state');
        return { ws, msgs, bins };
      };

      const ctrl = await connect('control');
      const watcher = await connect('watch');
      await waitForMessage(ctrl.msgs, (m) => (m as { type?: string }).type === 'state');

      const latest = {
        ...claimed.errand,
        control_epoch: controlEpoch,
        controller: 'principal' as const,
        private_mode: 1,
        updated_at: '2026-12-13T10:05:00.000Z',
      };
      mgr.broadcastErrandState(latest);
      await new Promise((r) => setTimeout(r, 30));

      const ctrlStateCountBefore = ctrl.msgs.filter((m) => (m as { type?: string }).type === 'errand_state').length;
      const watcherStateCountBefore = watcher.msgs.filter(
        (m) => (m as { type?: string }).type === 'errand_state',
      ).length;
      const watcherBinsBefore = watcher.bins.length;

      // 1. Older epoch arriving out of order (e.g. stale decision expiry resuming agent at an older epoch).
      mgr.broadcastErrandState({
        ...latest,
        control_epoch: controlEpoch - 1,
        controller: 'agent',
        private_mode: 0,
        updated_at: '2026-12-13T10:06:00.000Z',
      });
      // 2. Same epoch with older updated_at arriving out of order.
      mgr.broadcastErrandState({
        ...latest,
        control_epoch: controlEpoch,
        controller: 'agent',
        private_mode: 0,
        updated_at: '2026-12-13T10:04:00.000Z',
      });
      await new Promise((r) => setTimeout(r, 40));

      // Neither socket may receive a stale errand_state broadcast.
      expect(ctrl.msgs.filter((m) => (m as { type?: string }).type === 'errand_state').length).toBe(
        ctrlStateCountBefore,
      );
      expect(watcher.msgs.filter((m) => (m as { type?: string }).type === 'errand_state').length).toBe(
        watcherStateCountBefore,
      );

      // Private mode must remain active (watcher gets zero frames) and controller must still own input.
      fake.emitFrame(501);
      ctrl.ws.send(JSON.stringify({ type: 'text', text: 'still-owner' }));
      await new Promise((r) => setTimeout(r, 40));
      expect(watcher.bins.length).toBe(watcherBinsBefore);
      expect(
        fake.cdp.calls.some(
          (c) => c.method === 'Input.insertText' && (c.params as { text?: string })?.text === 'still-owner',
        ),
      ).toBe(true);
      expect(ctrl.msgs.some((m) => (m as { type?: string; code?: string }).code === 'watch_only')).toBe(false);

      ctrl.ws.close();
      watcher.ws.close();
    } finally {
      await mgr.closeAll();
      wss.close();
      srv.closeAllConnections();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      await closeDb();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('invokes onPrincipalInteracted only after the dispatch fence passes, not when queued Enter is dropped by navigation', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'gws-ea-interacted-fence-'));
    const db = await initTestDb();
    await runMigrations(db);
    const now = '2026-12-13T10:00:00.000Z';
    await createAgentGroup({ id: 'main', name: 'main', folder: 'main', agent_provider: null, created_at: now });
    await createAgentGroup({
      id: 'browser',
      name: 'browser',
      folder: 'browser',
      agent_provider: null,
      created_at: now,
    });
    const coordinator = new ErrandControlCoordinator(db);
    const created = await coordinator.createErrand({
      id: 'errand-key-fence',
      threadId: 'thread-key-fence',
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Key dispatch fence',
      goal: 'Record submission only on dispatch',
      identityContext: 'assistant',
      mandate: { spend: { mode: 'none' }, effects: ['navigate', 'fill'] },
    });
    if (!created.ok) throw new Error(created.message);
    const claimed = await beginErrandTakeoverClaim({
      errandId: 'errand-key-fence',
      expectedEpoch: created.errand.control_epoch,
    });
    if (claimed.status !== 'claimed') throw new Error(`Expected claimed, got ${claimed.status}`);
    const controlEpoch = claimed.errand.control_epoch;

    const interactions: Array<{ errandId: string; epoch: number; possibleSubmission: boolean }> = [];
    const mgr = new ErrandCockpitManager({
      readPolicy: async () => ({ status: 'disabled', enabled: false }),
      isPrincipal: async () => true,
      onControlDisconnect: () => undefined,
      onPrincipalInteracted: (errandId, epoch, possibleSubmission) => {
        interactions.push({ errandId, epoch, possibleSubmission });
      },
    });
    const fake = makeFakePage('https://shop.example/form');

    let markTextStarted!: () => void;
    const textStarted = new Promise<void>((resolve) => {
      markTextStarted = resolve;
    });
    let resolveSlowText!: () => void;
    const slowText = new Promise<void>((resolve) => {
      resolveSlowText = resolve;
    });
    let blockNextText = true;
    let rejectNextKey = false;
    const origSend = fake.cdp.send.bind(fake.cdp);
    fake.cdp.send = async (method: string, params?: unknown) => {
      if (method === 'Input.insertText' && blockNextText) {
        blockNextText = false;
        fake.cdp.calls.push({ method, params });
        markTextStarted();
        await slowText;
        return {};
      }
      if (method === 'Input.dispatchKeyEvent' && rejectNextKey) {
        rejectNextKey = false;
        fake.cdp.calls.push({ method, params });
        throw new Error('CDP transport closed mid-send');
      }
      return origSend(method, params);
    };

    mgr.attachErrand('errand-key-fence', fake.page);

    const wss = new WebSocketServer({ noServer: true });
    const srv = createServer();
    srv.on('upgrade', (req, socket, head) => {
      void mgr.handleErrandUpgrade(
        wss,
        'errand-key-fence',
        req,
        socket,
        head,
        { email: PRINCIPAL, expiresAtMs: Date.now() + 60_000 },
        'policy-digest',
      );
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const addr = srv.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP port');

    try {
      const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/browser/errand-key-fence/ws`);
      const msgs: unknown[] = [];
      ws.on('message', (data, isBinary) => {
        if (!isBinary) msgs.push(JSON.parse(data.toString('utf8')));
      });
      await attachReservedViewer(ws, mgr);
      await waitForMessage(msgs, (m) => (m as { type?: string }).type === 'state');

      // Enqueue slow text followed by Enter press, Space down, and a click.
      ws.send(JSON.stringify({ type: 'text', text: 'slow' }));
      await textStarted;
      ws.send(JSON.stringify({ type: 'key', key: 'Enter', action: 'press' }));
      ws.send(JSON.stringify({ type: 'key', key: ' ', action: 'down' }));
      ws.send(
        JSON.stringify({
          type: 'pointerdown',
          frameSeq: renderedFrame(ws),
          x: 80,
          y: 80,
          button: 'left',
          clickCount: 1,
        }),
      );
      await flushViewer(ws);

      // Only the already-dispatched text task should have reported interaction so far.
      expect(interactions).toEqual([{ errandId: 'errand-key-fence', epoch: controlEpoch, possibleSubmission: true }]);

      // Navigate BEFORE slow text completes so queued Enter/Space/click fail their dispatch fences.
      const previousFrame = renderedFrame(ws);
      fake.setUrl('https://shop.example/next');
      resolveSlowText();
      await vi.waitFor(() => expect(renderedFrame(ws)).toBeGreaterThan(previousFrame));
      await flushViewer(ws);

      // None of the dropped tasks may dispatch to CDP or record possibleSubmission = true.
      expect(fake.cdp.calls.some((c) => c.method === 'Input.dispatchKeyEvent')).toBe(false);
      expect(
        fake.cdp.calls.some(
          (c) => c.method === 'Input.dispatchMouseEvent' && (c.params as { type?: string })?.type === 'mousePressed',
        ),
      ).toBe(false);
      expect(interactions).toHaveLength(1);

      // On the current document, an Enter press passes the fence and records possibleSubmission = true even if CDP rejects mid-send.
      rejectNextKey = true;
      ws.send(JSON.stringify({ type: 'key', key: 'Enter', action: 'press' }));
      await vi.waitFor(() => expect(rejectNextKey).toBe(false));
      expect(interactions).toHaveLength(2);
      expect(interactions.at(-1)).toEqual({
        errandId: 'errand-key-fence',
        epoch: controlEpoch,
        possibleSubmission: true,
      });
      expect(
        fake.cdp.calls.some(
          (c) =>
            c.method === 'Input.dispatchKeyEvent' &&
            (c.params as { type?: string; key?: string })?.type === 'rawKeyDown' &&
            (c.params as { key?: string })?.key === 'Enter',
        ),
      ).toBe(true);

      ws.close();
    } finally {
      resolveSlowText();
      await mgr.closeAll();
      wss.close();
      srv.closeAllConnections();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      await closeDb();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rebinds surviving page on abandoned switch, honors return to current tab, defers CDP during switch, and recovers across nav-interrupted CDP allocation', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'gws-ea-switch-cdp-'));
    const db = await initTestDb();
    await runMigrations(db);
    const now = '2026-12-13T10:00:00.000Z';
    await createAgentGroup({ id: 'main', name: 'main', folder: 'main', agent_provider: null, created_at: now });
    await createAgentGroup({
      id: 'browser',
      name: 'browser',
      folder: 'browser',
      agent_provider: null,
      created_at: now,
    });
    const coordinator = new ErrandControlCoordinator(db);
    for (const id of [
      'errand-sw-return',
      'errand-sw-abandon',
      'errand-sw-changed',
      'errand-sw-defer',
      'errand-nav-cdp',
    ]) {
      const created = await coordinator.createErrand({
        id,
        threadId: `thread-${id}`,
        sourceAgentGroupId: 'main',
        isMainDelegator: true,
        title: id,
        goal: 'Test switch and CDP lifecycle',
        identityContext: 'assistant',
        mandate: { spend: { mode: 'none' }, effects: ['navigate', 'fill'] },
      });
      if (!created.ok) throw new Error(created.message);
    }

    const mgr = new ErrandCockpitManager({
      readPolicy: async () => ({ status: 'disabled', enabled: false }),
      isPrincipal: async () => true,
      onControlDisconnect: () => undefined,
    });
    const wss = new WebSocketServer({ noServer: true });
    const srv = createServer();
    srv.on('upgrade', (req, socket, head) => {
      const match = /^\/browser\/([^/]+)\/ws/.exec(req.url ?? '');
      if (!match) {
        socket.destroy();
        return;
      }
      void mgr.handleErrandUpgrade(
        wss,
        match[1],
        req,
        socket,
        head,
        { email: PRINCIPAL, expiresAtMs: Date.now() + 60_000 },
        'policy-digest',
      );
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const addr = srv.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP port');

    const connectWatcher = async (errandId: string) => {
      const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/browser/${errandId}/ws?mode=watch`);
      const msgs: unknown[] = [];
      const bins: number[] = [];
      ws.on('message', (data, isBinary) => {
        if (isBinary) bins.push(Buffer.isBuffer(data) ? data.length : 1);
        else msgs.push(JSON.parse(data.toString('utf8')));
      });
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
      });
      return { ws, msgs, bins };
    };

    const makeMockTabs = (initial: ReadonlyArray<readonly [string, Page]>) => {
      const entries = new Map<string, Page>(initial);
      let activeViewerTabId = initial[0][0];
      const listeners = new Set<(id: string, tabs: readonly ErrandTabSummary[]) => void>();
      const summarize = (): ErrandTabSummary[] =>
        [...entries.entries()]
          .filter(([, p]) => !p.isClosed())
          .map(([tabId, p], idx) => ({
            tabId,
            url: p.url(),
            openerTabId: idx === 0 ? null : initial[0][0],
            activeForAgent: idx === 0,
            activeForViewer: tabId === activeViewerTabId,
          }));
      const emit = (errandId: string): void => {
        const s = summarize();
        for (const fn of listeners) fn(errandId, s);
      };
      const manager = {
        tabsForErrand: () => summarize(),
        activeTabForViewer: () => {
          const found = entries.get(activeViewerTabId);
          if (found && !found.isClosed()) return found;
          return [...entries.values()].find((p) => !p.isClosed());
        },
        pageForTab: (_id: string, tabId: string) => entries.get(tabId),
        selectViewerTab: (errandId: string, tabId: string) => {
          activeViewerTabId = tabId;
          emit(errandId);
        },
        setActiveViewerSilently: (tabId: string) => {
          activeViewerTabId = tabId;
        },
        onTabChange: (fn: (id: string, tabs: readonly ErrandTabSummary[]) => void) => {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
      } as unknown as ErrandTabManager & { setActiveViewerSilently: (tabId: string) => void };
      return manager;
    };

    try {
      // 1. Honor return to current tab A while switch A -> B is pending (and keep fast path when idle).
      {
        const tabA = makeFakePage('https://a.example/one');
        const tabB = makeFakePage('https://b.example/two');
        let cdpACount = 0;
        let pauseNextDetachA = false;
        let detachAStarted!: () => void;
        let releaseDetachA!: () => void;
        const detachAStartedPromise = new Promise<void>((r) => {
          detachAStarted = r;
        });
        const origDetachA = tabA.cdp.detach.bind(tabA.cdp);
        tabA.cdp.detach = async () => {
          if (pauseNextDetachA) {
            pauseNextDetachA = false;
            detachAStarted();
            await new Promise<void>((r) => {
              releaseDetachA = r;
            });
          }
          return origDetachA();
        };
        const origCtxA = tabA.page.context.bind(tabA.page);
        (tabA.page as unknown as { context: () => { newCDPSession: () => Promise<CDPSession> } }).context = () => ({
          newCDPSession: async () => {
            cdpACount += 1;
            return origCtxA().newCDPSession(tabA.page);
          },
        });
        const tabs = makeMockTabs([
          ['tab-a', tabA.page],
          ['tab-b', tabB.page],
        ]);
        mgr.attachErrand('errand-sw-return', tabA.page, { tabManager: tabs, tabId: 'tab-a' });
        const viewer = await connectWatcher('errand-sw-return');
        await waitForMessage(viewer.msgs, (m) => (m as { type?: string }).type === 'state');
        expect(cdpACount).toBe(1);

        // Idle re-selection of A uses metadata-only fast path (no new CDP allocation).
        viewer.msgs.length = 0;
        tabs.selectViewerTab('errand-sw-return', 'tab-a');
        await waitForMessage(
          viewer.msgs,
          (m) =>
            (m as { type?: string; activeTabId?: string }).type === 'state' &&
            (m as { activeTabId?: string }).activeTabId === 'tab-a',
        );
        expect(cdpACount).toBe(1);

        // Select B (pauses in detachA), then select A BEFORE B commits -> B MUST NOT commit!
        viewer.msgs.length = 0;
        pauseNextDetachA = true;
        tabs.selectViewerTab('errand-sw-return', 'tab-b');
        await detachAStartedPromise;
        tabs.selectViewerTab('errand-sw-return', 'tab-a');
        releaseDetachA();
        await waitForMessage(
          viewer.msgs,
          (m) =>
            (m as { type?: string; activeTabId?: string }).type === 'state' &&
            (m as { activeTabId?: string }).activeTabId === 'tab-a',
        );
        await new Promise((r) => setTimeout(r, 40));

        expect(mgr.getActivePage('errand-sw-return')).toBe(tabA.page);
        expect(
          viewer.msgs.some(
            (m) =>
              (m as { type?: string; activeTabId?: string }).type === 'state' &&
              (m as { activeTabId?: string }).activeTabId === 'tab-b',
          ),
        ).toBe(false);
        // A's listeners and screencast remain active.
        viewer.msgs.length = 0;
        tabA.setUrl('https://a.example/after-return');
        await waitForMessage(
          viewer.msgs,
          (m) =>
            (m as { type?: string; url?: string }).type === 'state' &&
            (m as { url?: string }).url === 'https://a.example/after-return',
        );
        viewer.ws.close();
      }

      // The manager can move back to A during detach, even without another notification.
      for (const id of ['errand-sw-abandon', 'errand-sw-changed']) {
        const tabA = makeFakePage('https://a.example/live');
        const tabB = makeFakePage('https://b.example/closing');
        let detachAStarted!: () => void;
        let releaseDetachA!: () => void;
        const detachAStartedPromise = new Promise<void>((r) => {
          detachAStarted = r;
        });
        let pauseDetach = false;
        const origDetachA = tabA.cdp.detach.bind(tabA.cdp);
        tabA.cdp.detach = async () => {
          if (pauseDetach) {
            pauseDetach = false;
            detachAStarted();
            await new Promise<void>((r) => {
              releaseDetachA = r;
            });
          }
          return origDetachA();
        };
        const tabs = makeMockTabs([
          ['tab-a', tabA.page],
          ['tab-b', tabB.page],
        ]);
        mgr.attachErrand(id, tabA.page, { tabManager: tabs, tabId: 'tab-a' });
        const viewer = await connectWatcher(id);
        await waitForMessage(viewer.msgs, (m) => (m as { type?: string }).type === 'frame_meta');

        viewer.msgs.length = 0;
        const startCountBefore = tabA.cdp.calls.filter((c) => c.method === 'Page.startScreencast').length;
        pauseDetach = true;
        tabs.selectViewerTab(id, 'tab-b');
        await detachAStartedPromise;

        if (id === 'errand-sw-abandon') tabB.setClosed(true);
        tabs.setActiveViewerSilently('tab-a');
        releaseDetachA();

        await waitForMessage(
          viewer.msgs,
          (m) =>
            (m as { type?: string; activeTabId?: string }).type === 'state' &&
            (m as { activeTabId?: string }).activeTabId === 'tab-a',
        );
        expect(mgr.getActivePage(id)).toBe(tabA.page);
        expect(tabB.cdp.calls).toHaveLength(0);
        expect(tabA.cdp.calls.filter((c) => c.method === 'Page.startScreencast').length).toBeGreaterThan(
          startCountBefore,
        );
        // Verify A's page listeners were rebound (navigation still broadcasts updated URL).
        viewer.msgs.length = 0;
        tabA.setUrl('https://a.example/rebound-ok');
        await waitForMessage(
          viewer.msgs,
          (m) =>
            (m as { type?: string; url?: string }).type === 'state' &&
            (m as { url?: string }).url === 'https://a.example/rebound-ok',
        );
        viewer.ws.close();
      }

      // 3. Connecting watcher during A -> B switch must NOT allocate CDP for outgoing tab A; reuses B's CDP once committed.
      {
        const tabA = makeFakePage('https://a.example/outgoing');
        const tabB = makeFakePage('https://b.example/incoming');
        let cdpACount = 0;
        let cdpBCount = 0;
        let detachAStarted!: () => void;
        let releaseDetachA!: () => void;
        const detachAStartedPromise = new Promise<void>((r) => {
          detachAStarted = r;
        });
        let pauseDetach = false;
        const origDetachA = tabA.cdp.detach.bind(tabA.cdp);
        tabA.cdp.detach = async () => {
          if (pauseDetach) {
            pauseDetach = false;
            detachAStarted();
            await new Promise<void>((r) => {
              releaseDetachA = r;
            });
          }
          return origDetachA();
        };
        const origCtxA = tabA.page.context.bind(tabA.page);
        (tabA.page as unknown as { context: () => { newCDPSession: () => Promise<CDPSession> } }).context = () => ({
          newCDPSession: async () => {
            cdpACount += 1;
            return origCtxA().newCDPSession(tabA.page);
          },
        });
        const origCtxB = tabB.page.context.bind(tabB.page);
        (tabB.page as unknown as { context: () => { newCDPSession: () => Promise<CDPSession> } }).context = () => ({
          newCDPSession: async () => {
            cdpBCount += 1;
            return origCtxB().newCDPSession(tabB.page);
          },
        });
        const tabs = makeMockTabs([
          ['tab-a', tabA.page],
          ['tab-b', tabB.page],
        ]);
        mgr.attachErrand('errand-sw-defer', tabA.page, { tabManager: tabs, tabId: 'tab-a' });
        const viewer1 = await connectWatcher('errand-sw-defer');
        await waitForMessage(viewer1.msgs, (m) => (m as { type?: string }).type === 'state');
        expect(cdpACount).toBe(1);

        pauseDetach = true;
        tabs.selectViewerTab('errand-sw-defer', 'tab-b');
        await detachAStartedPromise;

        // Second watcher connects mid-switch: MUST wait for switch commit rather than allocating CDP on A.
        const viewer2 = await connectWatcher('errand-sw-defer');
        await new Promise((r) => setTimeout(r, 30));
        expect(cdpACount).toBe(1);
        expect(cdpBCount).toBe(0);

        releaseDetachA();
        await waitForMessage(
          viewer2.msgs,
          (m) =>
            (m as { type?: string; activeTabId?: string }).type === 'state' &&
            (m as { activeTabId?: string }).activeTabId === 'tab-b',
        );
        expect(cdpACount).toBe(1);
        expect(cdpBCount).toBe(1);

        // Third watcher when idle reuses B's existing CDP session.
        const viewer3 = await connectWatcher('errand-sw-defer');
        await waitForMessage(viewer3.msgs, (m) => (m as { type?: string }).type === 'state');
        expect(cdpBCount).toBe(1);

        viewer1.ws.close();
        viewer2.ws.close();
        viewer3.ws.close();
      }

      // 4. Main-frame navigation while first viewer's newCDPSession is pending must NOT leave viewer stuck connecting.
      {
        const tab = makeFakePage('https://nav.example/start');
        let cdpStarted!: () => void;
        let releaseCdp!: () => void;
        const cdpStartedPromise = new Promise<void>((r) => {
          cdpStarted = r;
        });
        let detached = false;
        const origDetach = tab.cdp.detach.bind(tab.cdp);
        tab.cdp.detach = async () => {
          detached = true;
          return origDetach();
        };
        const origCtx = tab.page.context.bind(tab.page);
        (tab.page as unknown as { context: () => { newCDPSession: () => Promise<CDPSession> } }).context = () => ({
          newCDPSession: async () => {
            cdpStarted();
            await new Promise<void>((r) => {
              releaseCdp = r;
            });
            return origCtx().newCDPSession(tab.page);
          },
        });

        mgr.attachErrand('errand-nav-cdp', tab.page);
        const viewer = await connectWatcher('errand-nav-cdp');
        await cdpStartedPromise;

        // Same-page navigation fires while newCDPSession is in flight.
        tab.setUrl('https://nav.example/after-nav');
        releaseCdp();

        await waitForMessage(
          viewer.msgs,
          (m) =>
            (m as { type?: string; url?: string }).type === 'state' &&
            (m as { url?: string }).url === 'https://nav.example/after-nav',
        );
        await waitForMessage(viewer.msgs, (m) => (m as { type?: string }).type === 'frame_meta');
        expect(detached).toBe(false);
        expect(tab.cdp.calls.some((c) => c.method === 'Page.startScreencast')).toBe(true);
        viewer.ws.close();
      }
    } finally {
      await mgr.closeAll();
      wss.close();
      srv.closeAllConnections();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      await closeDb();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('matches explicit and synthetic input releases strictly to the page that received the press and clears held input before retiring a tab', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'gws-ea-release-target-'));
    const db = await initTestDb();
    await runMigrations(db);
    const now = '2026-12-13T10:00:00.000Z';
    await createAgentGroup({ id: 'main', name: 'main', folder: 'main', agent_provider: null, created_at: now });
    await createAgentGroup({
      id: 'browser',
      name: 'browser',
      folder: 'browser',
      agent_provider: null,
      created_at: now,
    });
    const coordinator = new ErrandControlCoordinator(db);
    const created = await coordinator.createErrand({
      id: 'errand-release-target',
      threadId: 'thread-release-target',
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Target-bound releases',
      goal: 'Verify release targeting across tab switches and navigation',
      identityContext: 'principal',
      mandate: { spend: { mode: 'none' }, effects: ['navigate', 'fill'] },
    });
    if (!created.ok) throw new Error(created.message);
    const claimed = await beginErrandTakeoverClaim({
      errandId: 'errand-release-target',
      expectedEpoch: created.errand.control_epoch,
    });
    if (claimed.status !== 'claimed') throw new Error(`Expected claimed, got ${claimed.status}`);

    const mgr = new ErrandCockpitManager({
      readPolicy: async () => ({ status: 'disabled', enabled: false }),
      isPrincipal: async () => true,
      onControlDisconnect: () => undefined,
    });
    const tabA = makeFakePage('https://a.example/drag');
    const tabB = makeFakePage('https://b.example/target');
    const detachOrderA: string[] = [];
    const origSendA = tabA.cdp.send.bind(tabA.cdp);
    tabA.cdp.send = async (method: string, params?: unknown) => {
      if (method === 'Input.dispatchMouseEvent' && (params as { type?: string })?.type === 'mouseReleased') {
        detachOrderA.push('mouseReleased');
      } else if (method === 'Input.dispatchKeyEvent' && (params as { type?: string })?.type === 'keyUp') {
        detachOrderA.push('keyUp');
      } else if (method === 'Page.stopScreencast') {
        detachOrderA.push('stopScreencast');
      }
      return origSendA(method, params);
    };
    const origDetachA = tabA.cdp.detach.bind(tabA.cdp);
    tabA.cdp.detach = async () => {
      detachOrderA.push('detach');
      return origDetachA();
    };

    let activeViewerTabId = 'tab-a';
    const pages = new Map<string, Page>([
      ['tab-a', tabA.page],
      ['tab-b', tabB.page],
    ]);
    const tabListeners = new Set<(id: string, tabs: readonly ErrandTabSummary[]) => void>();
    const summarize = (): ErrandTabSummary[] => [
      {
        tabId: 'tab-a',
        url: tabA.page.url(),
        openerTabId: null,
        activeForAgent: true,
        activeForViewer: activeViewerTabId === 'tab-a',
      },
      {
        tabId: 'tab-b',
        url: tabB.page.url(),
        openerTabId: 'tab-a',
        activeForAgent: false,
        activeForViewer: activeViewerTabId === 'tab-b',
      },
    ];
    const fakeTabManager = {
      tabsForErrand: () => summarize(),
      activeTabForViewer: () => pages.get(activeViewerTabId),
      pageForTab: (_id: string, tabId: string) => pages.get(tabId),
      selectViewerTab: (id: string, tabId: string) => {
        activeViewerTabId = tabId;
        const summary = summarize();
        for (const fn of tabListeners) fn(id, summary);
      },
      onTabChange: (fn: (id: string, tabs: readonly ErrandTabSummary[]) => void) => {
        tabListeners.add(fn);
        return () => tabListeners.delete(fn);
      },
    } as unknown as ErrandTabManager;

    mgr.attachErrand('errand-release-target', tabA.page, { tabManager: fakeTabManager, tabId: 'tab-a' });

    const wss = new WebSocketServer({ noServer: true });
    const srv = createServer();
    srv.on('upgrade', (req, socket, head) => {
      void mgr.handleErrandUpgrade(
        wss,
        'errand-release-target',
        req,
        socket,
        head,
        { email: PRINCIPAL, expiresAtMs: Date.now() + 60_000 },
        'policy-digest',
      );
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const addr = srv.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP port');

    try {
      const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/browser/errand-release-target/ws`);
      const msgs: unknown[] = [];
      ws.on('message', (data, isBinary) => {
        if (!isBinary) msgs.push(JSON.parse(data.toString('utf8')));
      });
      await attachReservedViewer(ws, mgr);
      await waitForMessage(msgs, (m) => (m as { type?: string }).type === 'state');

      // 1. Start drag & keydown on tab A, then switch to tab B.
      ws.send(
        JSON.stringify({
          type: 'pointerdown',
          frameSeq: renderedFrame(ws),
          x: 50,
          y: 60,
          button: 'left',
          clickCount: 1,
        }),
      );
      ws.send(JSON.stringify({ type: 'key', key: 'Shift', action: 'down', modifiers: 0 }));
      await new Promise((r) => setTimeout(r, 40));
      expect(
        tabA.cdp.calls.some(
          (c) => c.method === 'Input.dispatchMouseEvent' && (c.params as { type?: string })?.type === 'mousePressed',
        ),
      ).toBe(true);

      msgs.length = 0;
      fakeTabManager.selectViewerTab('errand-release-target', 'tab-b');
      await waitForMessage(
        msgs,
        (m) =>
          (m as { type?: string; activeTabId?: string }).type === 'state' &&
          (m as { activeTabId?: string }).activeTabId === 'tab-b',
      );

      // Held input MUST have been released on tab A BEFORE tab A stopped screencast and detached.
      expect(detachOrderA.indexOf('mouseReleased')).toBeGreaterThanOrEqual(0);
      expect(detachOrderA.indexOf('keyUp')).toBeGreaterThanOrEqual(0);
      expect(detachOrderA.indexOf('mouseReleased')).toBeLessThan(detachOrderA.indexOf('detach'));
      expect(detachOrderA.indexOf('keyUp')).toBeLessThan(detachOrderA.indexOf('detach'));

      // 2. Late pointerup / key up arriving on tab B for the drag started on tab A MUST NOT reach tab B.
      ws.send(JSON.stringify({ type: 'pointerup', x: 50, y: 60, button: 'left', clickCount: 1 }));
      ws.send(JSON.stringify({ type: 'key', key: 'Shift', action: 'up', modifiers: 0 }));
      await new Promise((r) => setTimeout(r, 40));
      expect(
        tabB.cdp.calls.some(
          (c) => c.method === 'Input.dispatchMouseEvent' && (c.params as { type?: string })?.type === 'mouseReleased',
        ),
      ).toBe(false);
      expect(
        tabB.cdp.calls.some(
          (c) => c.method === 'Input.dispatchKeyEvent' && (c.params as { type?: string })?.type === 'keyUp',
        ),
      ).toBe(false);

      // 3. A release after a dropped press on the SAME document (stale frame) MUST NOT reach tab B.
      ws.send(
        JSON.stringify({
          type: 'pointerdown',
          x: 70,
          y: 80,
          button: 'right',
          clickCount: 1,
          frameSeq: renderedFrame(ws),
          frameCapturedAtMs: Date.now() - 60_000,
        }),
      );
      ws.send(JSON.stringify({ type: 'pointerup', x: 70, y: 80, button: 'right', clickCount: 1 }));
      ws.send(JSON.stringify({ type: 'key', key: 'Control', action: 'up', modifiers: 0 }));
      await new Promise((r) => setTimeout(r, 40));
      expect(
        tabB.cdp.calls.some(
          (c) => c.method === 'Input.dispatchMouseEvent' && (c.params as { type?: string })?.type === 'mouseReleased',
        ),
      ).toBe(false);
      expect(
        tabB.cdp.calls.some(
          (c) => c.method === 'Input.dispatchKeyEvent' && (c.params as { type?: string })?.type === 'keyUp',
        ),
      ).toBe(false);

      // 4. Cleanup for presses that DID dispatch before same-tab navigation on tab B MUST still be preserved.
      ws.send(
        JSON.stringify({
          type: 'pointerdown',
          frameSeq: renderedFrame(ws),
          x: 90,
          y: 100,
          button: 'left',
          clickCount: 1,
        }),
      );
      ws.send(JSON.stringify({ type: 'key', key: 'Shift', action: 'down', modifiers: 0 }));
      await new Promise((r) => setTimeout(r, 40));
      tabB.setUrl('https://b.example/after-same-tab-nav');
      ws.send(JSON.stringify({ type: 'pointerup', x: 90, y: 100, button: 'left', clickCount: 1 }));
      ws.send(JSON.stringify({ type: 'key', key: 'Shift', action: 'up', modifiers: 0 }));
      await new Promise((r) => setTimeout(r, 40));
      expect(
        tabB.cdp.calls.some(
          (c) =>
            c.method === 'Input.dispatchMouseEvent' &&
            (c.params as { type?: string; button?: string })?.type === 'mouseReleased' &&
            (c.params as { button?: string })?.button === 'left',
        ),
      ).toBe(true);
      expect(
        tabB.cdp.calls.some(
          (c) =>
            c.method === 'Input.dispatchKeyEvent' &&
            (c.params as { type?: string; key?: string })?.type === 'keyUp' &&
            (c.params as { key?: string })?.key === 'Shift',
        ),
      ).toBe(true);

      // 5. Synthetic cleanup during drainInput while switching tabs back to tab A targets tab B's recorded CDP, never tab A.
      const tabAReleasesBeforeDrain = tabA.cdp.calls.filter(
        (c) => c.method === 'Input.dispatchMouseEvent' && (c.params as { type?: string })?.type === 'mouseReleased',
      ).length;
      const tabBReleasesBeforeDrain = tabB.cdp.calls.filter(
        (c) => c.method === 'Input.dispatchMouseEvent' && (c.params as { type?: string })?.type === 'mouseReleased',
      ).length;
      let pauseNextTextB = true;
      let textBStarted!: () => void;
      let releaseTextB!: () => void;
      const textBStartedPromise = new Promise<void>((r) => {
        textBStarted = r;
      });
      const origSendB = tabB.cdp.send.bind(tabB.cdp);
      tabB.cdp.send = async (method: string, params?: unknown) => {
        if (method === 'Input.insertText' && pauseNextTextB) {
          pauseNextTextB = false;
          textBStarted();
          await new Promise<void>((r) => {
            releaseTextB = r;
          });
        }
        return origSendB(method, params);
      };
      ws.send(
        JSON.stringify({
          type: 'pointerdown',
          frameSeq: renderedFrame(ws),
          x: 110,
          y: 120,
          button: 'left',
          clickCount: 1,
        }),
      );
      ws.send(JSON.stringify({ type: 'text', text: 'hold-drain' }));
      await textBStartedPromise;

      const drainPromise = mgr.drainInput('errand-release-target');
      fakeTabManager.selectViewerTab('errand-release-target', 'tab-a');
      releaseTextB();
      await drainPromise;
      await new Promise((r) => setTimeout(r, 40));

      const tabAReleasesAfterDrain = tabA.cdp.calls.filter(
        (c) => c.method === 'Input.dispatchMouseEvent' && (c.params as { type?: string })?.type === 'mouseReleased',
      ).length;
      const tabBReleasesAfterDrain = tabB.cdp.calls.filter(
        (c) => c.method === 'Input.dispatchMouseEvent' && (c.params as { type?: string })?.type === 'mouseReleased',
      ).length;
      expect(tabBReleasesAfterDrain).toBe(tabBReleasesBeforeDrain + 1);
      expect(tabAReleasesAfterDrain).toBe(tabAReleasesBeforeDrain);

      ws.close();
    } finally {
      await mgr.closeAll();
      wss.close();
      srv.closeAllConnections();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      await closeDb();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('accepts input only after a rendered frame and records interaction by default', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'gws-ea-cdp-resume-'));
    const db = await initTestDb();
    await runMigrations(db);
    const now = '2026-12-13T10:00:00.000Z';
    await createAgentGroup({ id: 'main', name: 'main', folder: 'main', agent_provider: null, created_at: now });
    await createAgentGroup({
      id: 'browser',
      name: 'browser',
      folder: 'browser',
      agent_provider: null,
      created_at: now,
    });
    const coordinator = new ErrandControlCoordinator(db);
    const created = await coordinator.createErrand({
      id: 'errand-cdp-resume',
      threadId: 'thread-cdp-resume',
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'CDP resume & default interaction',
      goal: 'Resume queued input once CDP attaches and persist principal interaction',
      identityContext: 'assistant',
      mandate: { spend: { mode: 'none' }, effects: ['navigate', 'fill'] },
    });
    if (!created.ok) throw new Error(created.message);
    const claimed = await beginErrandTakeoverClaim({
      errandId: 'errand-cdp-resume',
      expectedEpoch: created.errand.control_epoch,
    });
    if (claimed.status !== 'claimed') throw new Error(`Expected claimed, got ${claimed.status}`);

    // Use default onPrincipalInteracted (omitted from options) to verify DB recording.
    const mgr = new ErrandCockpitManager({
      readPolicy: async () => ({ status: 'disabled', enabled: false }),
      isPrincipal: async () => true,
      onControlDisconnect: () => undefined,
    });
    const fake = makeFakePage('https://shop.example/pending-cdp');
    let cdpStarted!: () => void;
    let releaseCdp!: () => void;
    const cdpStartedPromise = new Promise<void>((r) => {
      cdpStarted = r;
    });
    const cdpPermitted = new Promise<void>((resolve) => {
      releaseCdp = resolve;
    });
    const origCtx = fake.page.context.bind(fake.page);
    (fake.page as unknown as { context: () => { newCDPSession: () => Promise<CDPSession> } }).context = () => ({
      newCDPSession: async () => {
        cdpStarted();
        await cdpPermitted;
        return origCtx().newCDPSession(fake.page);
      },
    });
    mgr.attachErrand('errand-cdp-resume', fake.page);

    const wss = new WebSocketServer({ noServer: true });
    const srv = createServer();
    srv.on('upgrade', (req, socket, head) => {
      void mgr.handleErrandUpgrade(
        wss,
        'errand-cdp-resume',
        req,
        socket,
        head,
        { email: PRINCIPAL, expiresAtMs: Date.now() + 60_000 },
        'policy-digest',
      );
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const addr = srv.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP port');

    try {
      const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/browser/errand-cdp-resume/ws`);
      const attached = attachReservedViewer(ws, mgr);
      await new Promise<void>((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
      });
      await cdpStartedPromise;

      // Queue input BEFORE newCDPSession resolves, then release CDP allocation.
      ws.send(JSON.stringify({ type: 'text', text: 'queued-before-cdp' }));
      ws.send(JSON.stringify({ type: 'key', key: 'Enter', action: 'press', modifiers: 0 }));
      await new Promise((r) => setTimeout(r, 25));
      expect(fake.cdp.calls.some((c) => c.method === 'Input.insertText')).toBe(false);

      releaseCdp();
      await attached;
      expect(fake.cdp.calls.some((c) => c.method === 'Input.insertText')).toBe(false);
      ws.send(JSON.stringify({ type: 'text', text: 'after-paint' }));
      ws.send(JSON.stringify({ type: 'key', key: 'Enter', action: 'press', modifiers: 0 }));
      const deadline = Date.now() + 1_000;
      while (Date.now() < deadline) {
        const updated = await coordinator.getErrand('errand-cdp-resume');
        if (
          fake.cdp.calls.some(
            (c) => c.method === 'Input.insertText' && (c.params as { text?: string })?.text === 'after-paint',
          ) &&
          updated?.principal_touched === 1 &&
          updated.effect_state === 'unknown'
        ) {
          break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }

      expect(
        fake.cdp.calls.some(
          (c) => c.method === 'Input.insertText' && (c.params as { text?: string })?.text === 'after-paint',
        ),
      ).toBe(true);
      const persisted = await coordinator.getErrand('errand-cdp-resume');
      expect(persisted?.principal_touched).toBe(1);
      expect(persisted?.effect_state).toBe('unknown');

      ws.close();
    } finally {
      await mgr.closeAll();
      wss.close();
      srv.closeAllConnections();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      await closeDb();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('ignores stale or duplicate modal_dialog_reply without calling onPrincipalInteracted, and awaits interaction recording before accepting', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'gws-ea-stale-dialog-'));
    const db = await initTestDb();
    await runMigrations(db);
    const now = '2026-12-13T10:00:00.000Z';
    await createAgentGroup({ id: 'main', name: 'main', folder: 'main', agent_provider: null, created_at: now });
    await createAgentGroup({
      id: 'browser',
      name: 'browser',
      folder: 'browser',
      agent_provider: null,
      created_at: now,
    });
    const coordinator = new ErrandControlCoordinator(db);
    const created = await coordinator.createErrand({
      id: 'errand-stale-dialog',
      threadId: 'thread-stale-dialog',
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Stale dialog reply guard',
      goal: 'Ignore stale dialog replies',
      identityContext: 'assistant',
      mandate: { spend: { mode: 'none' }, effects: ['navigate', 'fill'] },
    });
    if (!created.ok) throw new Error(created.message);
    const claimed = await beginErrandTakeoverClaim({
      errandId: 'errand-stale-dialog',
      expectedEpoch: created.errand.control_epoch,
    });
    if (claimed.status !== 'claimed') throw new Error(`Expected claimed, got ${claimed.status}`);

    const order: string[] = [];
    const interactions: Array<{ errandId: string; epoch: number; possibleSubmission: boolean }> = [];
    const mgr = new ErrandCockpitManager({
      readPolicy: async () => ({ status: 'disabled', enabled: false }),
      isPrincipal: async () => true,
      onControlDisconnect: () => undefined,
      onPrincipalInteracted: async (errandId, epoch, possibleSubmission) => {
        order.push('interacted');
        interactions.push({ errandId, epoch, possibleSubmission });
        return true;
      },
    });
    const fake = makeFakePage('https://shop.example/confirm');
    const modalController = attachModalController(fake.page, { autoDismissDialogs: false });
    mgr.attachErrand('errand-stale-dialog', fake.page);

    const wss = new WebSocketServer({ noServer: true });
    const srv = createServer();
    srv.on('upgrade', (req, socket, head) => {
      void mgr.handleErrandUpgrade(
        wss,
        'errand-stale-dialog',
        req,
        socket,
        head,
        { email: PRINCIPAL, expiresAtMs: Date.now() + 60_000 },
        'policy-digest',
      );
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const addr = srv.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP port');

    try {
      const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/browser/errand-stale-dialog/ws`);
      await attachReservedViewer(ws, mgr);

      // Stale/unknown dialog id must not invoke onPrincipalInteracted.
      ws.send(JSON.stringify({ type: 'modal_dialog_reply', id: 'dlg-nonexistent', accept: true }));
      await new Promise((r) => setTimeout(r, 40));
      expect(interactions).toEqual([]);

      // Real pending dialog records interaction BEFORE dialog.accept() and ignores a duplicate reply.
      const acceptSpy = vi.fn(async () => {
        order.push('accept');
      });
      const fakeDialog = {
        type: () => 'confirm',
        message: () => 'Proceed with order?',
        defaultValue: () => '',
        accept: acceptSpy,
        dismiss: vi.fn(async () => undefined),
      } as unknown as Dialog;
      fake.emitter.emit('dialog', fakeDialog);
      const pending = modalController.publicStates()[0];
      expect(pending?.kind).toBe('dialog');
      const dialogId = pending!.id;

      ws.send(JSON.stringify({ type: 'modal_dialog_reply', id: dialogId, accept: true }));
      ws.send(JSON.stringify({ type: 'modal_dialog_reply', id: dialogId, accept: true }));

      const deadline = Date.now() + 1_000;
      while (Date.now() < deadline && acceptSpy.mock.calls.length === 0) {
        await new Promise((r) => setTimeout(r, 15));
      }
      await new Promise((r) => setTimeout(r, 40));

      expect(acceptSpy).toHaveBeenCalledTimes(1);
      expect(interactions).toHaveLength(1);
      expect(interactions[0]).toEqual({
        errandId: 'errand-stale-dialog',
        epoch: claimed.errand.control_epoch,
        possibleSubmission: true,
      });
      expect(order).toEqual(['interacted', 'accept']);

      ws.close();
    } finally {
      await mgr.closeAll();
      wss.close();
      srv.closeAllConnections();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      await closeDb();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('awaits onPrincipalInteracted before dispatching Enter, aborts when it returns false, and fences default recording against handbackErrand', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'gws-ea-enter-fence-'));
    const db = await initTestDb();
    await runMigrations(db);
    const now = '2026-12-13T10:00:00.000Z';
    await createAgentGroup({ id: 'main', name: 'main', folder: 'main', agent_provider: null, created_at: now });
    await createAgentGroup({
      id: 'browser',
      name: 'browser',
      folder: 'browser',
      agent_provider: null,
      created_at: now,
    });
    const coordinator = new ErrandControlCoordinator(db);

    // Part 1: Custom async onPrincipalInteracted controls dispatch ordering and aborts on false.
    const created1 = await coordinator.createErrand({
      id: 'errand-enter-await',
      threadId: 'thread-enter-await',
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Await Enter recording',
      goal: 'Block CDP dispatch until interaction is recorded',
      identityContext: 'assistant',
      mandate: { spend: { mode: 'none' }, effects: ['navigate', 'fill'] },
    });
    if (!created1.ok) throw new Error(created1.message);
    const claimed1 = await beginErrandTakeoverClaim({
      errandId: 'errand-enter-await',
      expectedEpoch: created1.errand.control_epoch,
    });
    if (claimed1.status !== 'claimed') throw new Error(`Expected claimed, got ${claimed1.status}`);

    const pendingRecorders: Array<(ok: boolean) => void> = [];
    const events: string[] = [];
    const mgr1 = new ErrandCockpitManager({
      readPolicy: async () => ({ status: 'disabled', enabled: false }),
      isPrincipal: async () => true,
      onControlDisconnect: () => undefined,
      onPrincipalInteracted: async (_errandId, _epoch, possibleSubmission) => {
        events.push(`record:start:${String(possibleSubmission)}`);
        const result = await new Promise<boolean>((resolve) => {
          pendingRecorders.push(resolve);
        });
        events.push(`record:done:${String(result)}`);
        return result;
      },
    });
    const fake1 = makeFakePage('https://shop.example/form');
    const origSend1 = fake1.cdp.send.bind(fake1.cdp);
    fake1.cdp.send = async (method: string, params?: unknown) => {
      if (method === 'Input.dispatchKeyEvent') {
        events.push(`cdp:${(params as { type?: string })?.type ?? 'unknown'}`);
      }
      return origSend1(method, params);
    };
    mgr1.attachErrand('errand-enter-await', fake1.page);

    const wss1 = new WebSocketServer({ noServer: true });
    const srv1 = createServer();
    srv1.on('upgrade', (req, socket, head) => {
      void mgr1.handleErrandUpgrade(
        wss1,
        'errand-enter-await',
        req,
        socket,
        head,
        { email: PRINCIPAL, expiresAtMs: Date.now() + 60_000 },
        'policy-digest',
      );
    });
    await new Promise<void>((resolve) => srv1.listen(0, '127.0.0.1', resolve));
    const addr1 = srv1.address();
    if (!addr1 || typeof addr1 === 'string') throw new Error('Expected TCP port');

    // Part 2: Default onPrincipalInteracted aborts Enter after handbackErrand finishes AND serializes cleanly with continue handback.
    const created2 = await coordinator.createErrand({
      id: 'errand-enter-handback-abort',
      threadId: 'thread-enter-handback-abort',
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Abort Enter after handback',
      goal: 'Prevent unrecorded submission after handback',
      identityContext: 'assistant',
      mandate: { spend: { mode: 'none' }, effects: ['navigate', 'fill'] },
    });
    if (!created2.ok) throw new Error(created2.message);

    const created3 = await coordinator.createErrand({
      id: 'errand-enter-handback-continue',
      threadId: 'thread-enter-handback-continue',
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Drain Enter before continue handback',
      goal: 'Keep Option 1 smooth Continue handback working without deadlock',
      identityContext: 'assistant',
      mandate: { spend: { mode: 'none' }, effects: ['navigate', 'fill'] },
    });
    if (!created3.ok) throw new Error(created3.message);

    const mgr2 = new ErrandCockpitManager({
      readPolicy: async () => ({ status: 'disabled', enabled: false }),
      isPrincipal: async () => true,
      onControlDisconnect: () => undefined,
    });
    const fake2 = makeFakePage('https://shop.example/checkout');
    const fake3 = makeFakePage('https://shop.example/cart');
    mgr2.attachErrand('errand-enter-handback-abort', fake2.page);
    mgr2.attachErrand('errand-enter-handback-continue', fake3.page);

    const wss2 = new WebSocketServer({ noServer: true });
    const srv2 = createServer();
    srv2.on('upgrade', (req, socket, head) => {
      const id = req.url?.includes('errand-enter-handback-continue')
        ? 'errand-enter-handback-continue'
        : 'errand-enter-handback-abort';
      void mgr2.handleErrandUpgrade(
        wss2,
        id,
        req,
        socket,
        head,
        { email: PRINCIPAL, expiresAtMs: Date.now() + 60_000 },
        'policy-digest',
      );
    });
    await new Promise<void>((resolve) => srv2.listen(0, '127.0.0.1', resolve));
    const addr2 = srv2.address();
    if (!addr2 || typeof addr2 === 'string') throw new Error('Expected TCP port');

    try {
      // --- Part 1 assertions ---
      const ws1 = new WebSocket(`ws://127.0.0.1:${addr1.port}/browser/errand-enter-await/ws`);
      await attachReservedViewer(ws1, mgr1);

      // Send Enter while onPrincipalInteracted is blocked: CDP must NOT receive key event yet.
      ws1.send(JSON.stringify({ type: 'key', key: 'Enter', action: 'press', modifiers: 0 }));
      const wait1 = Date.now() + 1_000;
      while (Date.now() < wait1 && pendingRecorders.length < 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(pendingRecorders).toHaveLength(1);
      expect(fake1.cdp.calls.some((c) => c.method === 'Input.dispatchKeyEvent')).toBe(false);

      // Returning false aborts CDP dispatch completely.
      pendingRecorders.shift()!(false);
      await new Promise((r) => setTimeout(r, 30));
      expect(fake1.cdp.calls.some((c) => c.method === 'Input.dispatchKeyEvent')).toBe(false);

      // Next Enter returns true -> CDP receives key event strictly AFTER recording resolves.
      ws1.send(JSON.stringify({ type: 'key', key: 'Enter', action: 'press', modifiers: 0 }));
      const wait2 = Date.now() + 1_000;
      while (Date.now() < wait2 && pendingRecorders.length < 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(fake1.cdp.calls.some((c) => c.method === 'Input.dispatchKeyEvent')).toBe(false);
      pendingRecorders.shift()!(true);
      const wait3 = Date.now() + 1_000;
      while (Date.now() < wait3 && !fake1.cdp.calls.some((c) => c.method === 'Input.dispatchKeyEvent')) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(events).toEqual([
        'record:start:true',
        'record:done:false',
        'record:start:true',
        'record:done:true',
        'cdp:rawKeyDown',
        'cdp:char',
        'cdp:keyUp',
      ]);
      ws1.close();
      // Release errand 1's assistant profile lease before claiming errand 2.
      const done1 = await handbackErrand({
        errandId: 'errand-enter-await',
        expectedEpoch: claimed1.errand.control_epoch,
        mode: 'finished',
      });
      expect(done1.ok).toBe(true);

      // --- Part 2a: handbackErrand(finished) commits before Enter -> default recorder returns false & aborts CDP ---
      const claimed2 = await beginErrandTakeoverClaim({
        errandId: 'errand-enter-handback-abort',
        expectedEpoch: created2.errand.control_epoch,
      });
      if (claimed2.status !== 'claimed') throw new Error(`Expected claimed, got ${claimed2.status}`);
      const ws2 = new WebSocket(`ws://127.0.0.1:${addr2.port}/browser/errand-enter-handback-abort/ws`);
      await attachReservedViewer(ws2, mgr2);
      // Do NOT broadcast state change to mgr2 yet so the socket still believes it owns control;
      // the DB-backed default onPrincipalInteracted must still reject the stale epoch and abort dispatch.
      const finished = await handbackErrand({
        errandId: 'errand-enter-handback-abort',
        expectedEpoch: claimed2.errand.control_epoch,
        mode: 'finished',
      });
      expect(finished.ok).toBe(true);

      ws2.send(JSON.stringify({ type: 'key', key: 'Enter', action: 'press', modifiers: 0 }));
      await new Promise((r) => setTimeout(r, 60));
      expect(fake2.cdp.calls.some((c) => c.method === 'Input.dispatchKeyEvent')).toBe(false);
      ws2.close();

      // --- Part 2b: Enter in flight + handbackErrand(continue) with onDrainInput wired overlaps DB write without deadlock ---
      const claimed3 = await beginErrandTakeoverClaim({
        errandId: 'errand-enter-handback-continue',
        expectedEpoch: created3.errand.control_epoch,
      });
      if (claimed3.status !== 'claimed') throw new Error(`Expected claimed, got ${claimed3.status}`);

      const origRecordPrincipalInteraction = ErrandControlCoordinator.prototype.recordPrincipalInteraction;
      let recorderEntered!: () => void;
      const recorderEnteredPromise = new Promise<void>((resolve) => {
        recorderEntered = resolve;
      });
      let releaseRecorder!: () => void;
      const recorderGate = new Promise<void>((resolve) => {
        releaseRecorder = resolve;
      });
      const recordSpy = vi
        .spyOn(ErrandControlCoordinator.prototype, 'recordPrincipalInteraction')
        .mockImplementation(async function (this: ErrandControlCoordinator, ...args) {
          recorderEntered();
          await recorderGate;
          return origRecordPrincipalInteraction.apply(this, args);
        });

      let drainStarted!: () => void;
      const drainStartedPromise = new Promise<void>((resolve) => {
        drainStarted = resolve;
      });
      let drainCompleted = false;
      configureErrandControlHooks({
        onDrainInput: async (id) => {
          drainStarted();
          await mgr2.drainInput(id);
          drainCompleted = true;
        },
        onStateChange: (errand) => mgr2.broadcastErrandState(errand),
      });
      const ws3 = new WebSocket(`ws://127.0.0.1:${addr2.port}/browser/errand-enter-handback-continue/ws`);
      await attachReservedViewer(ws3, mgr2);

      try {
        ws3.send(JSON.stringify({ type: 'key', key: 'Enter', action: 'press', modifiers: 0 }));
        await recorderEnteredPromise;
        // Recorder is paused before its DB write, so Enter has not reached CDP yet.
        expect(fake3.cdp.calls.some((c) => c.method === 'Input.dispatchKeyEvent')).toBe(false);

        const startedAt = Date.now();
        const continuePromise = handbackErrand({
          errandId: 'errand-enter-handback-continue',
          expectedEpoch: claimed3.errand.control_epoch,
          mode: 'continue',
        });
        await drainStartedPromise;
        // onDrainInput has started and is waiting for the in-flight Enter recorder to finish.
        expect(drainCompleted).toBe(false);

        releaseRecorder();
        const continued = await continuePromise;
        expect(drainCompleted).toBe(true);
        expect(Date.now() - startedAt).toBeLessThan(800);
        expect(fake3.cdp.calls.some((c) => c.method === 'Input.dispatchKeyEvent')).toBe(true);
        expect(continued.ok).toBe(true);
        if (continued.ok) {
          expect(continued.errand.controller).toBe('reconciling');
          expect(continued.errand.principal_touched).toBe(1);
          // A key dispatch finishing during the drain cannot count as proof that nothing was submitted.
          expect(continued.errand.effect_state).toBe('unknown');
        }
      } finally {
        releaseRecorder();
        recordSpy.mockRestore();
        ws3.close();
      }
    } finally {
      resetErrandControlHooks();
      await mgr1.closeAll();
      await mgr2.closeAll();
      wss1.close();
      wss2.close();
      srv1.closeAllConnections();
      srv2.closeAllConnections();
      await new Promise<void>((resolve) => srv1.close(() => resolve()));
      await new Promise<void>((resolve) => srv2.close(() => resolve()));
      await closeDb();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps website dialog retryable on host when onPrincipalInteracted returns false', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'gws-ea-dialog-retry-'));
    const db = await initTestDb();
    await runMigrations(db);
    const now = '2026-12-13T10:00:00.000Z';
    await createAgentGroup({ id: 'main', name: 'main', folder: 'main', agent_provider: null, created_at: now });
    await createAgentGroup({
      id: 'browser',
      name: 'browser',
      folder: 'browser',
      agent_provider: null,
      created_at: now,
    });
    const coordinator = new ErrandControlCoordinator(db);
    const created = await coordinator.createErrand({
      id: 'errand-dialog-retry',
      threadId: 'thread-dialog-retry',
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Retryable website dialog',
      goal: 'Keep dialog open when recording fails',
      identityContext: 'assistant',
      mandate: { spend: { mode: 'none' }, effects: ['navigate', 'fill'] },
    });
    if (!created.ok) throw new Error(created.message);
    const claimed = await beginErrandTakeoverClaim({
      errandId: 'errand-dialog-retry',
      expectedEpoch: created.errand.control_epoch,
    });
    if (claimed.status !== 'claimed') throw new Error(`Expected claimed, got ${claimed.status}`);

    let allowRecord = false;
    const mgr = new ErrandCockpitManager({
      readPolicy: async () => ({ status: 'disabled', enabled: false }),
      isPrincipal: async () => true,
      onControlDisconnect: () => undefined,
      onPrincipalInteracted: async () => allowRecord,
    });
    const fake = makeFakePage('https://shop.example/confirm');
    const modalController = attachModalController(fake.page, { autoDismissDialogs: false });
    mgr.attachErrand('errand-dialog-retry', fake.page);

    const wss = new WebSocketServer({ noServer: true });
    const srv = createServer();
    srv.on('upgrade', (req, socket, head) => {
      void mgr.handleErrandUpgrade(
        wss,
        'errand-dialog-retry',
        req,
        socket,
        head,
        { email: PRINCIPAL, expiresAtMs: Date.now() + 60_000 },
        'policy-digest',
      );
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const addr = srv.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP port');

    try {
      const received: Array<Record<string, unknown>> = [];
      const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/browser/errand-dialog-retry/ws`);
      ws.on('message', (data, isBinary) => {
        if (!isBinary) received.push(JSON.parse(data.toString('utf8')) as Record<string, unknown>);
      });
      await attachReservedViewer(ws, mgr);

      const acceptSpy = vi.fn(async () => undefined);
      const fakeDialog = {
        type: () => 'confirm',
        message: () => 'Confirm purchase?',
        defaultValue: () => '',
        accept: acceptSpy,
        dismiss: vi.fn(async () => undefined),
      } as unknown as Dialog;
      fake.emitter.emit('dialog', fakeDialog);
      const dialogId = modalController.publicStates()[0]!.id;
      received.length = 0;

      // Recording returns false -> host does NOT resolve dialog, sends failure toast, and re-broadcasts same dialog.
      ws.send(JSON.stringify({ type: 'modal_dialog_reply', id: dialogId, accept: true }));
      const waitFail = Date.now() + 1_000;
      while (
        Date.now() < waitFail &&
        !received.some((m) => m.type === 'modal' && (m.modal as { id?: string } | null)?.id === dialogId)
      ) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(acceptSpy).not.toHaveBeenCalled();
      expect(modalController.publicStates()[0]?.id).toBe(dialogId);
      expect(received.some((m) => m.type === 'toast' && m.code === 'dialog_record_failed')).toBe(true);
      expect(received.some((m) => m.type === 'modal' && (m.modal as { id?: string } | null)?.id === dialogId)).toBe(
        true,
      );

      // Retry once recording succeeds -> dialog resolves and host broadcasts modal: null.
      received.length = 0;
      allowRecord = true;
      ws.send(JSON.stringify({ type: 'modal_dialog_reply', id: dialogId, accept: true }));
      const waitSuccess = Date.now() + 1_000;
      while (Date.now() < waitSuccess && !received.some((m) => m.type === 'modal' && m.modal === null)) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(acceptSpy).toHaveBeenCalledTimes(1);
      expect(modalController.publicStates()).toEqual([]);
      expect(received.some((m) => m.type === 'modal' && m.modal === null)).toBe(true);
      ws.close();
    } finally {
      await mgr.closeAll();
      wss.close();
      srv.closeAllConnections();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      await closeDb();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('retains dispatchedKeys record when Space keyUp recording is refused so retry or disconnect still releases it', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'gws-ea-space-keyup-'));
    const db = await initTestDb();
    await runMigrations(db);
    const now = '2026-12-13T10:00:00.000Z';
    await createAgentGroup({ id: 'main', name: 'main', folder: 'main', agent_provider: null, created_at: now });
    await createAgentGroup({
      id: 'browser',
      name: 'browser',
      folder: 'browser',
      agent_provider: null,
      created_at: now,
    });
    const coordinator = new ErrandControlCoordinator(db);
    const created = await coordinator.createErrand({
      id: 'errand-space-keyup',
      threadId: 'thread-space-keyup',
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Space keyUp retention',
      goal: 'Keep Space release record when keyUp recording is refused',
      identityContext: 'assistant',
      mandate: { spend: { mode: 'none' }, effects: ['navigate', 'fill'] },
    });
    if (!created.ok) throw new Error(created.message);
    const claimed = await beginErrandTakeoverClaim({
      errandId: 'errand-space-keyup',
      expectedEpoch: created.errand.control_epoch,
    });
    if (claimed.status !== 'claimed') throw new Error(`Expected claimed, got ${claimed.status}`);

    const recordResults = [true, false, true, true, false];
    const mgr = new ErrandCockpitManager({
      readPolicy: async () => ({ status: 'disabled', enabled: false }),
      isPrincipal: async () => true,
      onControlDisconnect: () => undefined,
      onPrincipalInteracted: async () => recordResults.shift() ?? true,
    });
    const fake = makeFakePage('https://shop.example/form');
    mgr.attachErrand('errand-space-keyup', fake.page);

    const wss = new WebSocketServer({ noServer: true });
    const srv = createServer();
    srv.on('upgrade', (req, socket, head) => {
      void mgr.handleErrandUpgrade(
        wss,
        'errand-space-keyup',
        req,
        socket,
        head,
        { email: PRINCIPAL, expiresAtMs: Date.now() + 60_000 },
        'policy-digest',
      );
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const addr = srv.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP port');

    try {
      const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/browser/errand-space-keyup/ws`);
      await attachReservedViewer(ws, mgr);

      const spaceKeyUps = () =>
        fake.cdp.calls.filter(
          (c) =>
            c.method === 'Input.dispatchKeyEvent' &&
            (c.params as { type?: string; code?: string })?.type === 'keyUp' &&
            (c.params as { code?: string })?.code === 'Space',
        );

      // 1. Space keyDown succeeds; Space keyUp recording returns false -> no keyUp dispatched yet, record retained.
      ws.send(JSON.stringify({ type: 'key', key: ' ', code: 'Space', action: 'down', modifiers: 0 }));
      ws.send(JSON.stringify({ type: 'key', key: ' ', code: 'Space', action: 'up', modifiers: 0 }));
      await new Promise((r) => setTimeout(r, 60));
      expect(
        fake.cdp.calls.filter(
          (c) =>
            c.method === 'Input.dispatchKeyEvent' &&
            (c.params as { type?: string; code?: string })?.type === 'rawKeyDown' &&
            (c.params as { code?: string })?.code === 'Space',
        ),
      ).toHaveLength(1);
      expect(spaceKeyUps()).toHaveLength(0);

      // Retrying Space keyUp when recording returns true still finds the retained record and dispatches keyUp.
      ws.send(JSON.stringify({ type: 'key', key: ' ', code: 'Space', action: 'up', modifiers: 0 }));
      const waitRetry = Date.now() + 1_000;
      while (Date.now() < waitRetry && spaceKeyUps().length < 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(spaceKeyUps()).toHaveLength(1);

      // 2. Space keyDown succeeds; Space keyUp recording returns false -> disconnect still synthetically releases Space.
      ws.send(JSON.stringify({ type: 'key', key: ' ', code: 'Space', action: 'down', modifiers: 0 }));
      ws.send(JSON.stringify({ type: 'key', key: ' ', code: 'Space', action: 'up', modifiers: 0 }));
      await new Promise((r) => setTimeout(r, 60));
      expect(spaceKeyUps()).toHaveLength(1);

      ws.close();
      const waitCleanup = Date.now() + 1_000;
      while (Date.now() < waitCleanup && spaceKeyUps().length < 2) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(spaceKeyUps()).toHaveLength(2);
    } finally {
      await mgr.closeAll();
      wss.close();
      srv.closeAllConnections();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      await closeDb();
      await rm(root, { recursive: true, force: true });
    }
  });
});
