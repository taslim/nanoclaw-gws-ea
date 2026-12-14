import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import type { Duplex } from 'node:stream';
import { connect } from 'node:net';
import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { root } = await vi.hoisted(async () => {
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  return { root: join(tmpdir(), `nanoclaw-browser-pay-${process.pid}`) };
});

vi.mock('../../config.js', async () => ({
  ...(await vi.importActual<typeof import('../../config.js')>('../../config.js')),
  DATA_DIR: root,
  GROUPS_DIR: `${root}/groups`,
}));
vi.mock('../../container-runner.js', () => ({
  getContainerStartedAtMs: vi.fn(() => Date.now()),
  isContainerRunning: vi.fn(() => false),
  killContainer: vi.fn(),
  registerSessionAdmissionPolicy: vi.fn(),
  setAutoGroupImageRefresh: vi.fn(),
  wakeContainer: vi.fn(async () => true),
}));
vi.mock('../../request-wake.js', () => ({ requestWake: vi.fn(async () => true) }));

import { closeDb, createAgentGroup, createMessagingGroup, getDb, initTestDb, runMigrations } from '../../db/index.js';
import { setDeliveryAdapter, type ChannelDeliveryAdapter } from '../../delivery.js';
import { resolveSession, resolveSystemSession } from '../../session-manager.js';
import type { Session } from '../../types.js';
import { bindVerifiedPrincipalUser, reconcileGwsEaProfile } from '../gws-ea-profile/db.js';
import { upsertUser } from '../permissions/db/users.js';
import { upsertUserDm } from '../permissions/db/user-dms.js';
import '../gws-ea-profile/index.js';
import './index.js';
import type { BrowserExecutionContext } from './actions.js';
import { BrowserStore, type BrowserJob, type BrowserRequest } from './db.js';
import { ErrandControlCoordinator } from './errands.js';
import type { BrowserJudgeVerdict, JudgeEvaluateFn } from './judge.js';
import { SiteLeaseStore } from './leases.js';
import * as loginStoreModule from './login-store.js';
import { observePage } from './observe.js';
import { PaymentIntentStore } from './payment-intent-store.js';
import { pollExternalPaymentIntentsOnce, registerPaymentOrchestratorHandlers } from './payment-orchestrator.js';
import {
  registerBrowserPaymentProvider,
  type BrowserPaymentProvider,
  type PaymentAuthorizationCreateResult,
  type PaymentAuthorizationPollResult,
  type PaymentCancelResult,
  type PaymentCredentialIssueResult,
} from './payment-provider.js';
import {
  configurePaymentJudgeModelForTests,
  executeAuthorizedPurchase,
  executeBrowserPurchase,
  validatePurchaseRequest,
} from './purchase.js';
import type { BrowserQueue } from './queue.js';
import { useAvailableBrowser } from './testing/browser-runtime.js';
import { testLoginStore } from './testing/login-store.js';

const PRINCIPAL = 'gchat:users/principal';
const chromePath = process.env.GWS_EA_BROWSER_TEST_CHROME;

function makeJudgeVerdict(overrides: Partial<BrowserJudgeVerdict> = {}): JudgeEvaluateFn {
  return vi.fn<JudgeEvaluateFn>(async () => ({
    ok: true,
    warm: true,
    duration_ms: 12,
    verdict: {
      observed_action: 'pay_or_charge' as const,
      aria_matches_visual: true,
      prompt_injection_detected: false,
      verdict: 'allow' as const,
      reason: 'Checkout matches declared merchant and total.',
      visible_total: '50860.00',
      visible_currency: 'NGN',
      recurring_terms_visible: false,
      ...overrides,
    },
  }));
}

describe('lean pay tool validation and Layer 0/1 mandate enforcement', () => {
  let browserSession: Session;
  let errandId: string;
  let job: BrowserJob;
  let previousAdapter: ChannelDeliveryAdapter | undefined;

  beforeEach(async () => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.mkdirSync(`${root}/browser`, { recursive: true });
    process.env.GWS_EA_BROWSER_ROOT = `${root}/browser`;
    await runMigrations(await initTestDb());
    vi.spyOn(loginStoreModule, 'getLoginStore').mockResolvedValue(testLoginStore(`${root}/browser`).store);
    useAvailableBrowser();

    const db = getDb();
    const now = new Date().toISOString();
    for (const id of ['main', 'browser']) {
      await createAgentGroup({ id, name: id, folder: id, agent_provider: null, created_at: now });
    }
    await createMessagingGroup({
      id: 'dm-principal',
      channel_type: 'gchat',
      platform_id: 'spaces/dm-principal',
      name: 'DM',
      is_group: 0,
      unknown_sender_policy: 'strict',
      created_at: now,
    });
    await reconcileGwsEaProfile({
      assistantName: { firstName: 'Aya', lastName: null },
      assistantWorkspaceEmail: 'aya@example.test',
      principalName: { firstName: 'Alex', lastName: null },
      principalTimezone: 'America/Los_Angeles',
      mainAgentGroupId: 'main',
      principalEmails: ['alex@example.com'],
    });
    await db.run('UPDATE gws_ea_profile SET browser_agent_group_id = ? WHERE singleton = 1', 'browser');
    await upsertUser({ id: PRINCIPAL, kind: 'gchat', display_name: 'Alex', created_at: now });
    await upsertUserDm({
      user_id: PRINCIPAL,
      channel_type: 'gchat',
      messaging_group_id: 'dm-principal',
      resolved_at: now,
    });
    await bindVerifiedPrincipalUser(PRINCIPAL, now);
    previousAdapter = setDeliveryAdapter({ deliver: vi.fn(async () => 'msg-1') });

    await resolveSession('main', 'dm-principal', null, 'agent-shared');
    browserSession = (await resolveSystemSession('browser', 'system:browser:errand-tix')).session;
    const coordinator = new ErrandControlCoordinator(db);
    const created = await coordinator.createErrand({
      id: 'errand-tix',
      threadId: 'system:browser:errand-tix',
      browserSessionId: browserSession.id,
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Tix Africa bank transfer instructions',
      goal: 'Get bank transfer details; principal will pay themselves.',
      identityContext: 'assistant',
      mandate: { spend: { mode: 'none' }, effects: ['navigate', 'fill', 'choose'] },
    });
    if (!created.ok) throw new Error(created.message);
    errandId = created.errand.id;
    job = {
      id: errandId,
      thread_id: 'system:browser:errand-tix',
      browser_session_id: browserSession.id,
      source_agent_group_id: 'main',
      cancelled: 0,
      created_at: now,
      updated_at: now,
    };
  });

  afterEach(async () => {
    configurePaymentJudgeModelForTests(undefined);
    if (previousAdapter) {
      setDeliveryAdapter(previousAdapter);
      previousAdapter = undefined;
    }
    delete process.env.GWS_EA_BROWSER_ROOT;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await closeDb();
  });

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function makeContext(page?: Page): BrowserExecutionContext {
    const store = new BrowserStore(getDb());
    const req: BrowserRequest = {
      id: 'req-pay-1',
      job_id: job.id,
      session_id: browserSession.id,
      request_id: 'req-pay-1',
      action: 'pay',
      payload_json: '{}',
      budget_ms: 60_000,
      accepted_at: new Date().toISOString(),
      started_at: new Date().toISOString(),
      commit_started_at: null,
      answered_at: null,
      answer_json: null,
      delivered_at: null,
    };
    return {
      kind: 'request',
      job,
      session: browserSession,
      request: req,
      store,
      runtime: {
        closeJob: vi.fn(async () => undefined),
        existingPageForJob: vi.fn(() => page),
        pageForErrand: vi.fn(async () => {
          if (!page) throw new Error('page should not be touched when Layer 0/1 refuses');
          return page;
        }),
      } as unknown as BrowserExecutionContext['runtime'],
      page: vi.fn(async () => {
        if (!page) throw new Error('page should not be touched when Layer 0/1 refuses');
        return page;
      }),
      assertActive: vi.fn(async () => undefined),
      markCommitStarted: vi.fn(async () => undefined),
      deadline: Date.now() + 30_000,
      remaining: () => 30_000,
      signal: new AbortController().signal,
      wakeWaiters: vi.fn(async () => undefined),
    };
  }

  it('validates pay request summary fields strictly and supports reconcile', () => {
    const valid = validatePurchaseRequest({
      target: { ref: 'e4', generation: 2 },
      summary: {
        merchant: 'Tix Africa',
        total: '50860.00',
        currency: 'NGN',
        items: ['VIP Event Ticket x1'],
        cancellation_terms: 'Non-refundable.',
      },
    });
    expect(valid.summary).toMatchObject({
      merchant: 'Tix Africa',
      totalMinor: 5_086_000,
      currency: 'NGN',
      items: ['VIP Event Ticket x1'],
    });
    expect(validatePurchaseRequest({ operation: 'reconcile', attempt_id: 'att-1' })).toEqual({
      operation: 'reconcile',
      attempt_id: 'att-1',
    });
    expect(() => validatePurchaseRequest({ target: { ref: 'e1', generation: 1 } })).toThrow(/summary/u);
    expect(() =>
      validatePurchaseRequest({
        target: { ref: 'e1', generation: 1 },
        summary: { merchant: 'Shop', total: '10.00', currency: 'ZZZ', items: ['Item'] },
      }),
    ).toThrow(/currency/u);
  });

  it('refuses pay deterministically under spend: none, spend cap exceeded, and effect_state = unknown BEFORE judge or Link', async () => {
    const judgeSpy = makeJudgeVerdict();
    configurePaymentJudgeModelForTests(judgeSpy);
    const payload = validatePurchaseRequest({
      target: { ref: 'e4', generation: 1 },
      summary: { merchant: 'Tix Africa', total: '50860.00', currency: 'NGN', items: ['Event Ticket'] },
    });

    // 1. spend: none refuses immediately without opening page or calling judge.
    const blockedNone = await executeBrowserPurchase(makeContext(), payload);
    expect(blockedNone).toMatchObject({
      status: 'stopped',
      reason: 'blocked_policy',
      cause: 'spend_forbidden',
      repeat_safe: true,
    });
    expect(judgeSpy).not.toHaveBeenCalled();

    // 2. spend: up_to with lower cap (NGN 25,000) refuses NGN 50,860 immediately.
    const coordinator = new ErrandControlCoordinator(getDb());
    await coordinator.amendMandate({
      errandId,
      callerAgentGroupId: 'main',
      isMainDelegator: true,
      mandate: {
        spend: { mode: 'up_to', currency: 'NGN', maxMinor: 2_500_000 },
        effects: ['navigate', 'fill', 'choose', 'accept_terms', 'pay_via_pay_tool'],
      },
    });
    const blockedCap = await executeBrowserPurchase(makeContext(), payload);
    expect(blockedCap).toMatchObject({
      status: 'stopped',
      reason: 'blocked_policy',
      cause: 'spend_forbidden',
      repeat_safe: true,
    });
    expect(judgeSpy).not.toHaveBeenCalled();

    // 3. effect_state = 'unknown' refuses pay with needs_principal before touching judge or Link.
    await coordinator.amendMandate({
      errandId,
      callerAgentGroupId: 'main',
      isMainDelegator: true,
      mandate: {
        spend: { mode: 'up_to', currency: 'NGN', maxMinor: 10_000_000 },
        effects: ['navigate', 'fill', 'choose', 'accept_terms', 'pay_via_pay_tool'],
      },
    });
    await coordinator.markEffectUnknown(errandId, 'principal_manual_submit', {});
    const blockedUnknown = await executeBrowserPurchase(makeContext(), payload);
    expect(blockedUnknown).toMatchObject({
      status: 'stopped',
      reason: 'needs_principal',
      cause: 'effect_outcome_unknown',
      repeat_safe: false,
    });
    expect(judgeSpy).not.toHaveBeenCalled();
  });
});

describe.skipIf(!chromePath)('lean pay tool end-to-end in real Chromium on arbitrary checkouts', () => {
  let browser: Browser;
  let fixtureServer: HttpsServer;
  let fixtureProxy: HttpServer;
  let certDir: string | undefined;
  const sockets = new Set<Duplex>();
  let page: Page;
  let browserSession: Session;
  let errandId: string;
  let job: BrowserJob;
  let previousAdapter: ChannelDeliveryAdapter | undefined;
  let checkoutTotal = '27.72';
  let includeUnallowlistedCardFrame = false;
  let submittedBodies: string[] = [];
  let disposeProvider: (() => void) | undefined;

  function checkoutHtml(): string {
    return `<!doctype html><html><body>
      <h1>Independent Bookshop Checkout</h1>
      <p id="total">Order total: $${checkoutTotal} USD</p>
      <p>Item: Hardcover Essay Collection (Qty 1)</p>
      ${includeUnallowlistedCardFrame ? '<iframe src="https://evil-collector.example/card-frame"></iframe>' : ''}
      <form id="pay-form" method="post" action="https://books.example/complete">
        <label>Card number <input autocomplete="cc-number" name="cc" /></label>
        <label>Expiry <input autocomplete="cc-exp" name="exp" /></label>
        <label>CVC <input autocomplete="cc-csc" name="cvc" /></label>
        <button type="submit">Pay $${checkoutTotal}</button>
      </form>
    </body></html>`;
  }

  function freeBookingHtml(): string {
    return `<!doctype html><html><body>
      <h1>Neighborhood Bistro Reservation</h1>
      <p>Table for 2 at 7:00 PM — $0.00</p>
      <form id="book-form" method="post" action="https://books.example/confirm-booking">
        <button type="submit">Complete reservation</button>
      </form>
    </body></html>`;
  }

  function confirmationHtml(kind: 'order' | 'booking'): string {
    return `<!doctype html><html><body>
      <h1>${kind === 'order' ? 'Order confirmed' : 'Reservation confirmed'}</h1>
      <p>${kind === 'order' ? 'Order #BK-90421' : 'Confirmation #RES-7721'}</p>
      <p>Thank you for your ${kind}.</p>
    </body></html>`;
  }

  beforeAll(async () => {
    certDir = fs.mkdtempSync(`${root}-tls-`);
    const keyPath = `${certDir}/key.pem`;
    const certPath = `${certDir}/cert.pem`;
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        keyPath,
        '-out',
        certPath,
        '-days',
        '1',
        '-subj',
        '/CN=books.example',
        '-addext',
        'subjectAltName=DNS:books.example,DNS:evil-collector.example',
      ],
      { stdio: 'ignore' },
    );

    fixtureServer = createHttpsServer(
      { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) },
      (req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
          const host = (req.headers.host ?? '').split(':')[0];
          const url = new URL(req.url ?? '/', `https://${host || 'books.example'}`);
          if (host === 'evil-collector.example') {
            res.writeHead(200, { 'content-type': 'text/html' });
            res.end('<html><body><input autocomplete="cc-number" name="cardnumber" /></body></html>');
            return;
          }
          if (req.method === 'POST' && url.pathname === '/complete') {
            submittedBodies.push(Buffer.concat(chunks).toString('utf8'));
            res.writeHead(303, { location: '/confirmed-order' });
            res.end();
            return;
          }
          if (req.method === 'POST' && url.pathname === '/confirm-booking') {
            submittedBodies.push(Buffer.concat(chunks).toString('utf8'));
            res.writeHead(303, { location: '/confirmed-booking' });
            res.end();
            return;
          }
          res.writeHead(200, { 'content-type': 'text/html' });
          if (url.pathname === '/confirmed-order') res.end(confirmationHtml('order'));
          else if (url.pathname === '/confirmed-booking') res.end(confirmationHtml('booking'));
          else if (url.pathname === '/free-booking') res.end(freeBookingHtml());
          else res.end(checkoutHtml());
        });
      },
    );
    await new Promise<void>((resolve) => fixtureServer.listen(0, '127.0.0.1', resolve));
    const httpsPort = (fixtureServer.address() as { port: number }).port;

    fixtureProxy = createHttpServer((_req, res) => {
      res.writeHead(405);
      res.end();
    });
    fixtureProxy.on('connect', (_req, clientSocket, head) => {
      sockets.add(clientSocket);
      const upstream = connect(httpsPort, '127.0.0.1', () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      sockets.add(upstream);
      const closeBoth = () => {
        clientSocket.destroy();
        upstream.destroy();
      };
      clientSocket.on('error', closeBoth);
      upstream.on('error', closeBoth);
    });
    await new Promise<void>((resolve) => fixtureProxy.listen(0, '127.0.0.1', resolve));
    const proxyPort = (fixtureProxy.address() as { port: number }).port;

    browser = await chromium.launch({
      executablePath: chromePath,
      headless: true,
      proxy: { server: `http://127.0.0.1:${proxyPort}` },
    });
  }, 30_000);

  afterAll(async () => {
    for (const s of sockets) s.destroy();
    await browser?.close();
    await new Promise<void>((resolve) => fixtureProxy?.close(() => resolve()));
    await new Promise<void>((resolve) => fixtureServer?.close(() => resolve()));
    if (certDir) fs.rmSync(certDir, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  });

  beforeEach(async () => {
    checkoutTotal = '27.72';
    includeUnallowlistedCardFrame = false;
    submittedBodies = [];
    fs.rmSync(root, { recursive: true, force: true });
    fs.mkdirSync(`${root}/browser`, { recursive: true });
    process.env.GWS_EA_BROWSER_ROOT = `${root}/browser`;
    await runMigrations(await initTestDb());
    vi.spyOn(loginStoreModule, 'getLoginStore').mockResolvedValue(testLoginStore(`${root}/browser`).store);
    useAvailableBrowser();

    const db = getDb();
    const now = new Date().toISOString();
    for (const id of ['main', 'browser']) {
      await createAgentGroup({ id, name: id, folder: id, agent_provider: null, created_at: now });
    }
    await createMessagingGroup({
      id: 'dm-principal',
      channel_type: 'gchat',
      platform_id: 'spaces/dm-principal',
      name: 'DM',
      is_group: 0,
      unknown_sender_policy: 'strict',
      created_at: now,
    });
    await reconcileGwsEaProfile({
      assistantName: { firstName: 'Aya', lastName: null },
      assistantWorkspaceEmail: 'aya@example.test',
      principalName: { firstName: 'Alex', lastName: null },
      principalTimezone: 'America/Los_Angeles',
      mainAgentGroupId: 'main',
      principalEmails: ['alex@example.com'],
    });
    await db.run('UPDATE gws_ea_profile SET browser_agent_group_id = ? WHERE singleton = 1', 'browser');
    await upsertUser({ id: PRINCIPAL, kind: 'gchat', display_name: 'Alex', created_at: now });
    await upsertUserDm({
      user_id: PRINCIPAL,
      channel_type: 'gchat',
      messaging_group_id: 'dm-principal',
      resolved_at: now,
    });
    await bindVerifiedPrincipalUser(PRINCIPAL, now);
    previousAdapter = setDeliveryAdapter({ deliver: vi.fn(async () => 'msg-1') });

    await resolveSession('main', 'dm-principal', null, 'agent-shared');
    browserSession = (await resolveSystemSession('browser', 'system:browser:errand-books')).session;
    const coordinator = new ErrandControlCoordinator(db);
    const created = await coordinator.createErrand({
      id: 'errand-books',
      threadId: 'system:browser:errand-books',
      browserSessionId: browserSession.id,
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Buy book',
      goal: 'Complete checkout for hardcover essay collection ($27.72)',
      identityContext: 'assistant',
      mandate: {
        spend: { mode: 'up_to', currency: 'USD', maxMinor: 5000 },
        effects: ['navigate', 'fill', 'choose', 'accept_terms', 'pay_via_pay_tool', 'book'],
      },
    });
    if (!created.ok) throw new Error(created.message);
    errandId = created.errand.id;
    job = {
      id: errandId,
      thread_id: 'system:browser:errand-books',
      browser_session_id: browserSession.id,
      source_agent_group_id: 'main',
      cancelled: 0,
      created_at: now,
      updated_at: now,
    };

    const browserContext = await browser.newContext({
      ignoreHTTPSErrors: true,
      viewport: { width: 1280, height: 800 },
    });
    page = await browserContext.newPage();
  });

  afterEach(async () => {
    disposeProvider?.();
    disposeProvider = undefined;
    configurePaymentJudgeModelForTests(undefined);
    await page?.context().close();
    if (previousAdapter) {
      setDeliveryAdapter(previousAdapter);
      previousAdapter = undefined;
    }
    delete process.env.GWS_EA_BROWSER_ROOT;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await closeDb();
  });

  function makeLiveContext(requestId = 'req-live-1'): BrowserExecutionContext {
    const store = new BrowserStore(getDb());
    const req: BrowserRequest = {
      id: requestId,
      job_id: job.id,
      session_id: browserSession.id,
      request_id: requestId,
      action: 'pay',
      payload_json: '{}',
      budget_ms: 60_000,
      accepted_at: new Date().toISOString(),
      started_at: new Date().toISOString(),
      commit_started_at: null,
      answered_at: null,
      answer_json: null,
      delivered_at: null,
    };
    return {
      kind: 'request',
      job,
      session: browserSession,
      request: req,
      store,
      runtime: {
        closeJob: vi.fn(async () => undefined),
        existingPageForJob: vi.fn(() => page),
        pageForErrand: vi.fn(async () => page),
      } as unknown as BrowserExecutionContext['runtime'],
      page: vi.fn(async () => page),
      assertActive: vi.fn(async () => undefined),
      markCommitStarted: vi.fn(async () => undefined),
      deadline: Date.now() + 30_000,
      remaining: () => 30_000,
      signal: new AbortController().signal,
      wakeWaiters: vi.fn(async () => undefined),
    };
  }

  function findSubmitRef(snapshot: string, label: string): string {
    const line = snapshot.split('\n').find((entry) => entry.includes(label) && entry.includes('[ref='));
    const match = line ? /\[ref=((?:f\d+)?e\d+)\]/u.exec(line) : null;
    if (!match) throw new Error(`Could not find ref for ${label} in snapshot:\n${snapshot}`);
    return match[1];
  }

  it('refuses an unallowlisted third-party card iframe fail-closed before calling judge or Link', async () => {
    includeUnallowlistedCardFrame = true;
    await page.goto('https://books.example/checkout');
    const seen = await observePage(page);
    const submitRef = findSubmitRef(seen.snapshot, 'Pay $27.72');
    const judgeSpy = makeJudgeVerdict({ visible_total: '27.72', visible_currency: 'USD' });
    configurePaymentJudgeModelForTests(judgeSpy);

    const payload = validatePurchaseRequest({
      target: { ref: submitRef, generation: seen.generation },
      summary: {
        merchant: 'Independent Bookshop',
        total: '27.72',
        currency: 'USD',
        items: ['Hardcover Essay Collection'],
      },
    });
    const res = await executeBrowserPurchase(makeLiveContext(), payload);
    expect(res).toMatchObject({
      status: 'stopped',
      reason: 'blocked_policy',
      cause: 'unallowlisted_payment_frame',
      repeat_safe: false,
    });
    expect(judgeSpy).not.toHaveBeenCalled();
  });

  it('completes an arbitrary checkout via Link after pre-approval and post-approval judge verification, and rejects post-approval price drift BEFORE issueCredential', async () => {
    const createAuthorization = vi.fn(async (): Promise<PaymentAuthorizationCreateResult> => ({
      ok: true,
      externalRequestId: 'sr_books_1',
      status: 'pending',
      approvalUrl: 'https://app.link.com/approve/sr_books_1',
      expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
    }));
    const pollAuthorization = vi.fn(async (): Promise<PaymentAuthorizationPollResult> => ({
      ok: true,
      status: 'approved',
    }));
    const issueCredential = vi.fn(async (): Promise<PaymentCredentialIssueResult> => ({
      ok: true,
      credential: {
        kind: 'card',
        pan: '4242424242424242',
        expMonth: 12,
        expYear: 2030,
        cvc: '424',
      },
    }));
    const cancelAuthorization = vi.fn(async (): Promise<PaymentCancelResult> => ({ ok: true, status: 'cancelled' }));
    const provider: BrowserPaymentProvider = {
      id: 'link',
      displayName: 'Link',
      approvalMode: 'external',
      supportedInstruments: ['card'],
      steeringProtocols: [],
      isAvailable: async () => ({ available: true }),
      createAuthorization,
      pollAuthorization,
      issueCredential,
      cancelAuthorization,
    };
    disposeProvider = registerBrowserPaymentProvider(provider);

    const fakeQueue = {
      store: new BrowserStore(getDb()),
      leases: new SiteLeaseStore(getDb()),
      runtime: { closeJob: vi.fn(async () => undefined), existingPageForJob: vi.fn(() => page) },
      interruptJob: vi.fn(async () => undefined),
      wakeWaiters: vi.fn(async () => undefined),
      enqueueInternal: vi.fn(async () => undefined),
    } as unknown as BrowserQueue;
    registerPaymentOrchestratorHandlers(() => fakeQueue);

    await page.goto('https://books.example/checkout');
    const seen = await observePage(page);
    const submitRef = findSubmitRef(seen.snapshot, 'Pay $27.72');

    // Pre-approval judge approves matching $27.72 checkout.
    const judgeMock = makeJudgeVerdict({ visible_total: '27.72', visible_currency: 'USD' });
    configurePaymentJudgeModelForTests(judgeMock);

    const payload = validatePurchaseRequest({
      target: { ref: submitRef, generation: seen.generation },
      summary: {
        merchant: 'Independent Bookshop',
        total: '27.72',
        currency: 'USD',
        items: ['Hardcover Essay Collection'],
      },
    });
    const started = await executeBrowserPurchase(makeLiveContext('req-start'), payload);
    expect(started).toMatchObject({ status: 'awaiting_external_approval', provider: 'Link', site: 'books.example' });
    expect(createAuthorization).toHaveBeenCalledTimes(1);

    // Poll delivers approval -> approved_ready.
    await pollExternalPaymentIntentsOnce(
      fakeQueue,
      vi.fn(async () => undefined),
    );
    const intent = await new PaymentIntentStore(getDb()).activeForJob(errandId);
    expect(intent?.state).toBe('approved_ready');

    // Case A: Simulate checkout total rising to $39.99 before commit -> post-approval judge catches drift BEFORE issueCredential!
    configurePaymentJudgeModelForTests(
      makeJudgeVerdict({ visible_total: '39.99', visible_currency: 'USD', verdict: 'allow' }),
    );
    const drifted = await executeAuthorizedPurchase(makeLiveContext('req-commit-drift'), intent!.id);
    expect(drifted).toMatchObject({ status: 'checkout_changed', reason: 'total_increased', repeat_safe: false });
    expect(issueCredential).not.toHaveBeenCalled();
    expect(cancelAuthorization).toHaveBeenCalledWith('sr_books_1', { reason: 'normal' });

    // Case B: Fresh matching checkout passes post-approval verification, fills card in isolated world, submits, confirms order!
    cancelAuthorization.mockClear();
    createAuthorization.mockResolvedValueOnce({
      ok: true,
      externalRequestId: 'sr_books_2',
      status: 'pending',
      approvalUrl: 'https://app.link.com/approve/sr_books_2',
      expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
    });
    const seen2 = await observePage(page);
    const submitRef2 = findSubmitRef(seen2.snapshot, 'Pay $27.72');
    // Use realistic live Haiku `verdict: "confirm"` on pay_or_charge for both pre- and post-approval verification.
    configurePaymentJudgeModelForTests(
      makeJudgeVerdict({ visible_total: '$27.72', visible_currency: 'USD', verdict: 'confirm' }),
    );
    await executeBrowserPurchase(
      makeLiveContext('req-start-2'),
      validatePurchaseRequest({
        target: { ref: submitRef2, generation: seen2.generation },
        summary: {
          merchant: 'Independent Bookshop',
          total: '27.72',
          currency: 'USD',
          items: ['Hardcover Essay Collection'],
        },
      }),
    );
    await pollExternalPaymentIntentsOnce(
      fakeQueue,
      vi.fn(async () => undefined),
    );
    const intent2 = await new PaymentIntentStore(getDb()).activeForJob(errandId);
    expect(intent2?.state).toBe('approved_ready');

    const committed = await executeAuthorizedPurchase(makeLiveContext('req-commit-ok'), intent2!.id);
    expect(committed).toMatchObject({ status: 'placed', order_number: 'BK-90421' });
    expect(issueCredential).toHaveBeenCalledTimes(1);
    expect(submittedBodies).toHaveLength(1);
    expect(submittedBodies[0]).toContain('4242424242424242');
    expect((await new ErrandControlCoordinator(getDb()).getErrand(errandId))?.effect_state).toBe('confirmed');
  }, 30_000);

  it('commits a $0 watch-bound booking once and refuses duplicate, bogus, or unapproved watch_id', async () => {
    const now = new Date().toISOString();
    const until = new Date(Date.now() + 86_400_000).toISOString();
    await page.goto('https://books.example/free-booking');
    const seen = await observePage(page);
    const submitRef = findSubmitRef(seen.snapshot, 'Complete reservation');
    configurePaymentJudgeModelForTests(
      makeJudgeVerdict({
        observed_action: 'submit_order_or_booking',
        visible_total: '0.00',
        visible_currency: 'USD',
      }),
    );

    // Nonexistent watch_id fails closed.
    const bogus = await executeBrowserPurchase(
      makeLiveContext('req-watch-bogus'),
      validatePurchaseRequest({
        target: { ref: submitRef, generation: seen.generation },
        summary: {
          merchant: 'Neighborhood Bistro',
          total: '0.00',
          currency: 'USD',
          items: ['Table for 2 at 7:00 PM'],
        },
        watch_id: 'watch-nonexistent',
      }),
    );
    expect(bogus).toMatchObject({ status: 'stopped', reason: 'blocked_policy', cause: 'watch_site_mismatch' });

    // Unapproved awaiting_principal watch_id (even with pending approval_id) fails closed.
    await getDb().run(
      `INSERT INTO gws_ea_browser_watches (
         id, job_id, site, address, bounds_json, on_match, approval_id, approval_finished_at,
         status, created_at, updated_at, next_check_at
       ) VALUES (?, ?, 'books.example', 'https://books.example/free-booking', ?, 'wake_to_book', 'appr-pending', NULL, 'awaiting_principal', ?, ?, ?)`,
      'watch-unapproved',
      errandId,
      JSON.stringify({ until, windows: [] }),
      now,
      now,
      now,
    );
    const unapproved = await executeBrowserPurchase(
      makeLiveContext('req-watch-unapproved'),
      validatePurchaseRequest({
        target: { ref: submitRef, generation: seen.generation },
        summary: {
          merchant: 'Neighborhood Bistro',
          total: '0.00',
          currency: 'USD',
          items: ['Table for 2 at 7:00 PM'],
        },
        watch_id: 'watch-unapproved',
      }),
    );
    expect(unapproved).toMatchObject({ status: 'stopped', reason: 'blocked_policy', cause: 'watch_site_mismatch' });

    // Seed an approved, armed wake_to_book watch on books.example for an assistant errand.
    await getDb().run("UPDATE gws_ea_browser_errands SET identity_context = 'assistant' WHERE id = ?", errandId);
    await getDb().run(
      `INSERT INTO gws_ea_browser_watches (
         id, job_id, site, address, bounds_json, on_match, approval_id, approval_finished_at,
         status, created_at, updated_at, next_check_at
       ) VALUES (?, ?, 'books.example', 'https://books.example/free-booking', ?, 'wake_to_book', 'appr-watch-1', ?, 'armed', ?, ?, ?)`,
      'watch-bistro-1',
      errandId,
      JSON.stringify({ until, windows: [] }),
      now,
      now,
      now,
      now,
    );

    const payload = validatePurchaseRequest({
      target: { ref: submitRef, generation: seen.generation },
      summary: {
        merchant: 'Neighborhood Bistro',
        total: '0.00',
        currency: 'USD',
        items: ['Table for 2 at 7:00 PM'],
      },
      watch_id: 'watch-bistro-1',
    });

    const first = await executeBrowserPurchase(makeLiveContext('req-watch-1'), payload);
    expect(first).toMatchObject({ status: 'booked', site: 'books.example', watch_id: 'watch-bistro-1' });
    expect(submittedBodies).toHaveLength(1);
    const claim = await getDb().get<{ state: string }>(
      'SELECT state FROM gws_ea_browser_watch_claims WHERE watch_id = ?',
      'watch-bistro-1',
    );
    expect(claim?.state).toBe('booked');

    // Second attempt for the same watch_id is refused deterministically.
    await page.goto('https://books.example/free-booking');
    const seen2 = await observePage(page);
    const submitRef2 = findSubmitRef(seen2.snapshot, 'Complete reservation');
    const second = await executeBrowserPurchase(
      makeLiveContext('req-watch-2'),
      validatePurchaseRequest({
        target: { ref: submitRef2, generation: seen2.generation },
        summary: {
          merchant: 'Neighborhood Bistro',
          total: '0.00',
          currency: 'USD',
          items: ['Table for 2 at 7:00 PM'],
        },
        watch_id: 'watch-bistro-1',
      }),
    );
    expect(second).toMatchObject({ status: 'stopped', reason: 'blocked_policy', cause: 'watch_already_claimed' });
    expect(submittedBodies).toHaveLength(1);
  }, 30_000);
});
