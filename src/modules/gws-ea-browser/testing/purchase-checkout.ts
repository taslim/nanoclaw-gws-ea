/** A real Chrome on a real checkout site, for the suites that press a purchase through it. */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import { connect } from 'node:net';
import type { Duplex } from 'node:stream';
import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import {
  closeDb,
  createAgentGroup,
  createMessagingGroup,
  getDb,
  initTestDb,
  runMigrations,
} from '../../../db/index.js';
import { setDeliveryAdapter, type ChannelDeliveryAdapter } from '../../../delivery.js';
import { resolveSession, resolveSystemSession } from '../../../session-manager.js';
import type { Session } from '../../../types.js';
import { handleApprovalsResponse } from '../../approvals/response-handler.js';
import { bindVerifiedPrincipalUser, reconcileGwsEaProfile } from '../../gws-ea-profile/db.js';
import { upsertUserDm } from '../../permissions/db/user-dms.js';
import { upsertUser } from '../../permissions/db/users.js';
import '../../gws-ea-profile/index.js';
import '../index.js';
import type { BrowserExecutionContext } from '../actions.js';
import { prepareAuthenticationIsolation } from '../authentication-submit.js';
import { BrowserStore, type BrowserJob, type BrowserRequest } from '../db.js';
import { ErrandControlCoordinator } from '../errands.js';
import { executeBrowserBatch } from '../executor.js';
import type { BrowserJudgeVerdict, JudgeEvaluateFn } from '../judge.js';
import * as loginStoreModule from '../login-store.js';
import {
  configurePaymentJudgeModelForTests,
  executeAuthorizedPurchase,
  executeBrowserPurchase,
  validatePurchaseRequest,
} from '../purchase.js';
import { useAvailableBrowser } from './browser-runtime.js';
import { testLoginStore } from './login-store.js';
import { purchaseTestRoot } from './purchase-mocks.js';

const PRINCIPAL = 'gchat:users/principal';
export const purchaseTestChrome = process.env.GWS_EA_BROWSER_TEST_CHROME;

export function makeJudgeVerdict(overrides: Partial<BrowserJudgeVerdict> = {}): JudgeEvaluateFn {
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

export interface PurchaseCheckout {
  page: Page;
  browserSession: Session;
  errandId: string;
  job: BrowserJob;
  checkoutTotal: string;
  /** The company whose frame takes the card, in place of the merchant's own fields. */
  cardFrameHost: string | undefined;
  /** That company's frame is the whole checkout, its Pay button and confirmation included. */
  payInCardFrame: boolean;
  cardsTaken: [host: string, body: string][];
  submittedBodies: string[];
  /** Extra pages the site serves, by path. */
  includePage: Record<string, string>;
  /** How many orders the site has taken. */
  orders: number;
  disposeProvider: (() => void) | undefined;
  makeLiveContext(requestId?: string): BrowserExecutionContext;
}

/** Registers the hooks that give each test of the calling suite a fresh errand and page. */
export function usePurchaseCheckout(): PurchaseCheckout {
  let browser: Browser;
  let fixtureServer: HttpsServer;
  let fixtureProxy: HttpServer;
  let certDir: string | undefined;
  const sockets = new Set<Duplex>();
  let previousAdapter: ChannelDeliveryAdapter | undefined;
  const checkout = {
    checkoutTotal: '27.72',
    cardFrameHost: undefined,
    payInCardFrame: false,
    cardsTaken: [],
    submittedBodies: [],
    includePage: {},
    orders: 0,
    disposeProvider: undefined,
    makeLiveContext,
  } as unknown as PurchaseCheckout;

  const cardFields = `
        <label>Card number <input autocomplete="cc-number" name="cc" /></label>
        <label>Expiry <input autocomplete="cc-exp" name="exp" /></label>
        <label>CVC <input autocomplete="cc-csc" name="cvc" /></label>`;

  const cardFrameHtml = (): string => `<!doctype html><html><body>${cardFields}
    ${checkout.payInCardFrame ? `<p>Order total: $${checkout.checkoutTotal} USD</p><button onclick="pay()">Pay $${checkout.checkoutTotal}</button>` : ''}
    <script>
      async function pay() {
        const body = [...document.querySelectorAll('input')].map((input) => input.value).join(' ');
        await fetch('/charge', { method: 'POST', body });
        if (${checkout.payInCardFrame}) document.body.innerHTML = '<h1>Order confirmed</h1><p>Order #BK-90421</p>';
        else parent.postMessage('paid', '*');
      }
      addEventListener('message', pay);
    </script></body></html>`;

  function checkoutHtml(): string {
    if (checkout.cardFrameHost) {
      return `<!doctype html><html><body>
        <h1>Independent Bookshop Checkout</h1>
        <p id="total">Order total: $${checkout.checkoutTotal} USD</p>
        <p>Item: Hardcover Essay Collection (Qty 1)</p>
        <iframe src="https://${checkout.cardFrameHost}/card-frame"></iframe>
        ${checkout.payInCardFrame ? '' : `<button onclick="document.querySelector('iframe').contentWindow.postMessage('pay', '*')">Pay $${checkout.checkoutTotal}</button>`}
        <script>addEventListener('message', () => location.assign('/confirmed-order'));</script>
      </body></html>`;
    }
    return `<!doctype html><html><body>
      <h1>Independent Bookshop Checkout</h1>
      <p id="total">Order total: $${checkout.checkoutTotal} USD</p>
      <p>Item: Hardcover Essay Collection (Qty 1)</p>
      <form id="pay-form" method="post" action="https://books.example/complete">${cardFields}
        <button type="submit">Pay $${checkout.checkoutTotal}</button>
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
    certDir = fs.mkdtempSync(`${purchaseTestRoot}-tls-`);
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
        'subjectAltName=DNS:books.example,DNS:cards.example,DNS:other-cards.example',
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
          if (host.endsWith('cards.example')) {
            if (url.pathname === '/charge') checkout.cardsTaken.push([host, Buffer.concat(chunks).toString('utf8')]);
            res.writeHead(200, { 'content-type': 'text/html' });
            res.end(cardFrameHtml());
            return;
          }
          if (req.method === 'POST' && url.pathname === '/complete') {
            checkout.submittedBodies.push(Buffer.concat(chunks).toString('utf8'));
            res.writeHead(303, { location: '/confirmed-order' });
            res.end();
            return;
          }
          if (req.method === 'POST' && url.pathname === '/confirm-booking') {
            checkout.submittedBodies.push(Buffer.concat(chunks).toString('utf8'));
            res.writeHead(303, { location: '/confirmed-booking' });
            res.end();
            return;
          }
          if (req.method === 'POST' && url.pathname === '/order') {
            checkout.orders += 1;
            res.writeHead(204).end();
            return;
          }
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          const extra = checkout.includePage[url.pathname];
          if (extra) res.end(extra);
          else if (url.pathname === '/confirmed-order') res.end(confirmationHtml('order'));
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
      executablePath: purchaseTestChrome,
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
    fs.rmSync(purchaseTestRoot, { recursive: true, force: true });
  });

  beforeEach(async () => {
    checkout.checkoutTotal = '27.72';
    checkout.cardFrameHost = undefined;
    checkout.payInCardFrame = false;
    checkout.cardsTaken = [];
    checkout.submittedBodies = [];
    fs.rmSync(purchaseTestRoot, { recursive: true, force: true });
    fs.mkdirSync(`${purchaseTestRoot}/browser`, { recursive: true });
    process.env.GWS_EA_BROWSER_ROOT = `${purchaseTestRoot}/browser`;
    await runMigrations(await initTestDb());
    vi.spyOn(loginStoreModule, 'getLoginStore').mockResolvedValue(testLoginStore(`${purchaseTestRoot}/browser`).store);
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
    checkout.browserSession = (await resolveSystemSession('browser', 'system:browser:errand-books')).session;
    const coordinator = new ErrandControlCoordinator(db);
    const created = await coordinator.createErrand({
      id: 'errand-books',
      threadId: 'system:browser:errand-books',
      browserSessionId: checkout.browserSession.id,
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
    checkout.errandId = created.errand.id;
    checkout.job = {
      id: checkout.errandId,
      thread_id: 'system:browser:errand-books',
      browser_session_id: checkout.browserSession.id,
      source_agent_group_id: 'main',
      cancelled: 0,
      created_at: now,
      updated_at: now,
    };

    const browserContext = await browser.newContext({
      ignoreHTTPSErrors: true,
      viewport: { width: 1280, height: 800 },
    });
    await prepareAuthenticationIsolation(browserContext, true);
    checkout.page = await browserContext.newPage();
  });

  afterEach(async () => {
    checkout.disposeProvider?.();
    checkout.disposeProvider = undefined;
    configurePaymentJudgeModelForTests(undefined);
    await checkout.page?.context().close();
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
      job_id: checkout.job.id,
      session_id: checkout.browserSession.id,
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
      job: checkout.job,
      session: checkout.browserSession,
      request: req,
      store,
      runtime: {
        closeJob: vi.fn(async () => undefined),
        existingPageForJob: vi.fn(() => checkout.page),
        pageForErrand: vi.fn(async () => checkout.page),
      } as unknown as BrowserExecutionContext['runtime'],
      page: vi.fn(async () => checkout.page),
      assertActive: vi.fn(async () => undefined),
      markCommitStarted: vi.fn(async () => undefined),
      deadline: Date.now() + 30_000,
      remaining: () => 30_000,
      signal: new AbortController().signal,
      wakeWaiters: vi.fn(async () => undefined),
    };
  }

  return checkout;
}

export function findSubmitRef(snapshot: string, label: string): string {
  const line = snapshot.split('\n').find((entry) => entry.includes(label) && entry.includes('[ref='));
  const match = line ? /\[ref=((?:f\d+)?e\d+)\]/u.exec(line) : null;
  if (!match) throw new Error(`Could not find ref for ${label} in snapshot:\n${snapshot}`);
  return match[1];
}

/** Drives a checkout that already knows how to charge: it needs only the principal's yes, no card. */
export function useKnownCheckout(checkout: PurchaseCheckout) {
  const { makeLiveContext } = checkout;
  const deliver = vi.fn<ChannelDeliveryAdapter['deliver']>();
  const charged = { observed_action: 'pay_or_charge', visible_currency: 'USD', verdict: 'confirm' } as const;

  beforeEach(() => {
    deliver.mockReset().mockResolvedValue('msg-card');
    setDeliveryAdapter({ deliver });
    checkout.includePage = {};
    checkout.orders = 0;
  });

  const act = (actions: readonly Record<string, unknown>[], judge?: JudgeEvaluateFn) =>
    executeBrowserBatch(
      makeLiveContext(),
      { actions },
      { page: checkout.page, ...(judge ? { evaluateJudge: judge } : {}) },
    );
  const observe = async () => (await act([{ kind: 'observe' }])).observation!;
  const errand = async () => (await new ErrandControlCoordinator(getDb()).getErrand(checkout.errandId))!;

  async function pay(label: string, total: string, judge: JudgeEvaluateFn, extra: Record<string, unknown> = {}) {
    configurePaymentJudgeModelForTests(judge);
    const seen = await observe();
    return executeBrowserPurchase(
      makeLiveContext(),
      validatePurchaseRequest({
        target: { ref: findSubmitRef(seen.snapshot, label), generation: seen.generation },
        summary: {
          merchant: 'Handy Tasks',
          total,
          currency: 'USD',
          items: ['One hour visit, Sunday 4 PM'],
          ...extra,
        },
      }),
    );
  }
  async function answer(choice: 'approve' | 'reject') {
    const row = await getDb().get<{ approval_id: string }>(
      "SELECT approval_id FROM pending_approvals WHERE action = 'browser_purchase' AND status = 'pending'",
    );
    return handleApprovalsResponse({
      questionId: row!.approval_id,
      value: choice,
      userId: 'users/principal',
      channelType: 'gchat',
      platformId: 'spaces/dm-principal',
      threadId: null,
    });
  }
  const commit = async (intentId: unknown) => executeAuthorizedPurchase(makeLiveContext(), String(intentId));

  return { deliver, charged, act, observe, errand, pay, answer, commit };
}

/** The script a page's button runs: place an order on the site, then do `after`. */
export const placing = (after: string) => `fetch('/order', { method: 'POST' }).then(() => { ${after} })`;

/** Each page follows a press the site did take, but never says so: the outcome has to stay open. */
export function itDoesNotTakeForAnOrder(
  rows: readonly (readonly [name: string, before: string, after: string])[],
): void {
  const checkout = usePurchaseCheckout();
  const { act, answer, charged, commit, pay } = useKnownCheckout(checkout);

  it.each(rows)(
    'does not take %s for an order',
    async (_name, before, after) => {
      checkout.includePage = {
        '/review': `<!doctype html><body>${before}<p>Your tickets are reserved for 07:59</p><p>Total $50.97</p><button onclick="${placing(`document.body.innerHTML = '${after}'`)}">Confirm and chat</button></body>`,
      };
      await act([{ kind: 'navigate', url: 'https://books.example/review' }]);
      const judge = makeJudgeVerdict({ ...charged, visible_total: '$50.97' });
      const asked = await pay('Confirm and chat', '50.97', judge, { payment_method: 'Visa ending in 4242' });
      await answer('approve');
      expect(await commit(asked.intent_id)).toMatchObject({ status: 'unconfirmed' });
    },
    30_000,
  );
}
