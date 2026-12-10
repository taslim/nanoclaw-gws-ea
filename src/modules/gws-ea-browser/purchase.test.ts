import * as loginStoreModule from './login-store.js';
import { testLoginStore } from './testing/login-store.js';
import { useAvailableBrowser } from './testing/browser-runtime.js';
import { createBrowserQueue, recoverAndStartBrowserQueue } from './index.js';
/** Real delivery, approval, central DB, mailbox and native DOM. Only the container wake is mocked. */
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { connect, type Socket } from 'node:net';
import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
const { root } = await vi.hoisted(async () => {
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  return { root: join(tmpdir(), 'nanoclaw-browser-purchase-tests') };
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
import { createPendingApproval } from '../../db/sessions.js';
import { getDeliveryAction, setDeliveryAdapter } from '../../delivery.js';
import { resolveSession, resolveSystemSession, withExistingMailboxSession } from '../../session-manager.js';
import type { PendingApproval, Session } from '../../types.js';
import type { OutboundFile } from '../../channels/adapter.js';
import { handleApprovalsResponse, resumeApprovedApprovals } from '../approvals/response-handler.js';
import { bindVerifiedPrincipalUser, reconcileGwsEaProfile } from '../gws-ea-profile/db.js';
import { upsertUser } from '../permissions/db/users.js';
import { upsertUserDm } from '../permissions/db/user-dms.js';
import '../gws-ea-profile/index.js';
import './index.js';
import { BrowserStore, browserRequestId } from './db.js';
import { BrowserQueue } from './queue.js';
import { readMerchantPurchase } from './merchant-read.js';
import { AMAZON_RETAIL } from './merchant-signatures.js';
import { observePage } from './observe.js';
import { type SpendingAuthority } from './authority.js';
import {
  purchaseBounds,
  registerBrowserPurchaseDelivery,
  resumeBrowserPurchaseCommits,
  validatePurchaseRequest,
} from './purchase.js';
import { cancelBrowserJob, readBrowserJob } from './cancel.js';
import { parseDeclaredCharge } from './connector-checkout.js';
import { ERRAND_ORIGIN_LINE } from './cards.js';
import { notes } from './principal-fixture.js';
import { recordPurchaseOutcome } from './purchase-outcome.js';
import { prepareAuthenticationIsolation } from './authentication-submit.js';
import { setBrowserAdmissionReady } from './group.js';
import { useFakeGateway } from '../gws-ea-sealed-gateway/testing/fake-gateway.js';

const PRINCIPAL = 'gchat:users/principal';
const OPERATOR = 'gchat:users/operator';
const chromePath = process.env.GWS_EA_BROWSER_TEST_CHROME;
let browser: Browser;
let fixtureServer: HttpsServer;
let fixtureProxy: HttpServer;
let certificateRoot: string;
const transportSockets = new Set<Socket>();
let page: Page;
let session: Session;
let main: Session;
let queue: BrowserQueue;
let submitted: number;
let cartAdded: number;
let total = '85.00';
let confirmation = true;
let cardDuringDelivery: (() => Promise<void>) | undefined;
let sent: Array<{ platformId: string; content: string; files?: readonly OutboundFile[] }>;
let orderedAt: string;
let holdPost: Promise<void> | undefined;
let sawPost: (() => void) | undefined;
/** Choices the review form also holds, for the consent engine's checkout cases. */
let reviewChoices: string;
/** Each order submission's body, as the merchant received it. */
let orderBodies: string[];

function reviewHtml(): string {
  return `<html><body><a id="nav-link-accountList"><span class="nav-line-1">Hello, Morgan</span></a>
<form id="spc-form" method="post" action="${AMAZON_RETAIL.origin}${AMAZON_RETAIL.submitPath}"><input type="hidden" name="purchaseId" value="checkout-1">
<div id="payment-information">Visa ending in 4242</div><div id="displayAddressDiv">Morgan, 10 Main St, Seattle WA 98101</div>
<table id="subtotals-marketplace-table"><tr><td>Order total:</td><td>$${total}</td></tr></table>
<div class="shipment"><div class="delivery-promise">Arriving Tuesday, October 20, 2026</div><div class="item-row" data-asin="B012345678"><a class="a-link-normal" href="/dp/B012345678">Tea kettle</a><span class="quantity">Qty: 1</span></div></div>
<div id="purchase-legal-text">By placing your order, you agree to Amazon's privacy notice and conditions of use.</div>${reviewChoices}
<div id="placeYourOrder"><input type="submit" name="placeYourOrder1" value="Place your order"></div><button type="button">Continue</button></form></body></html>`;
}
function productHtml(): string {
  return `<html><body><form id="addToCart" method="post" action="https://www.amazon.com/gp/product/handle-buy-box/ref=dp_start-bbf_1_glance"><input type="hidden" name="ASIN" value="B012345678"><select name="quantity"><option value="1" selected>1</option></select><input id="add-to-cart-button" type="submit" name="submit.add-to-cart" value="Add to Cart"><input id="buy-now-button" type="submit" name="submit.buy-now" value="Buy Now"><button type="button">Continue</button></form></body></html>`;
}
function cartHtml(): string {
  return `<html><body><form id="activeCartViewForm" method="post" action="https://www.amazon.com/gp/cart/desktop/go-to-checkout.html"><input type="submit" name="proceedToRetailCheckout" value="Proceed to checkout"></form></body></html>`;
}
function detailHtml(status = 'Order placed'): string {
  return `<html><body><a id="nav-link-accountList"><span class="nav-line-1">Hello, Morgan</span></a><div id="orderDetails"><span class="order-number">Order # 123-1234567-1234567</span><time class="order-date" datetime="${orderedAt}">October 15, 2026</time><span class="grand-total">Grand total: $${total}</span><div class="payment-method">Visa ending in 4242</div><div class="shipping-address">Morgan, 10 Main St, Seattle WA 98101</div><span class="order-status">${status}</span><input type="hidden" name="purchaseId" value="checkout-1"><div class="shipment"><div class="item-row" data-asin="B012345678"><a class="a-link-normal" href="/dp/B012345678">Tea kettle</a><span class="quantity">Qty: 1</span></div></div></div></body></html>`;
}
/** The element reference the first `[ref=…]` in `text` names. */
const refIn = (text: string): string | undefined => /\[ref=((?:f\d+)?e\d+)\]/u.exec(text)?.[1];
function fixturePage(pathname: string): string {
  switch (pathname) {
    case '/dp/B012345678':
      return productHtml();
    case '/gp/cart/view.html':
      return cartHtml();
    case AMAZON_RETAIL.reviewPath:
      return reviewHtml();
    case '/gp/your-account/order-details':
      return detailHtml();
    default:
      return '<html><body>Processing your order</body></html>';
  }
}
async function approvals(): Promise<PendingApproval[]> {
  return getDb().all('SELECT * FROM pending_approvals ORDER BY created_at');
}
async function click(approval: PendingApproval, value = 'approve', userId = PRINCIPAL): Promise<void> {
  await handleApprovalsResponse({
    questionId: approval.approval_id,
    value,
    userId,
    channelType: 'gchat',
    platformId: 'spaces/principal',
    threadId: null,
  });
}
async function request(id: string): Promise<Record<string, unknown> | undefined> {
  const row = await queue.store.request(browserRequestId(session.id, id));
  if (!row?.answer_json) return undefined;
  return (JSON.parse(row.answer_json) as { data: Record<string, unknown> }).data;
}
async function buy(id = 'buy'): Promise<void> {
  const observation = await observePage(page);
  const match =
    /- button "Place your order" \[ref=((?:f\d+)?e\d+)\]/u.exec(observation.snapshot) ??
    /\[ref=((?:f\d+)?e\d+)\].*Place your order/u.exec(observation.snapshot);
  if (!match) throw new Error(`Missing native purchase ref: ${observation.snapshot}`);
  const handler = getDeliveryAction('purchase');
  if (!handler) throw new Error('purchase delivery missing');
  await handler(
    { action: 'purchase', requestId: id, target: { ref: match[1], generation: observation.generation } },
    session,
  );
  await queue.idle();
}
async function navigate(url: string, id: string): Promise<void> {
  await queue.accept('browser', { actions: [{ kind: 'navigate', url }] }, session, id);
  await queue.idle();
}
async function reconcile(attemptId: string, id: string): Promise<Record<string, unknown> | undefined> {
  const observation = await observePage(page);
  const ref = refIn(observation.snapshot);
  if (!ref) throw new Error('Reconciliation fixture has no native ref');
  await queue.accept(
    'purchase',
    { operation: 'reconcile', attempt_id: attemptId, target: { ref, generation: observation.generation } },
    session,
    id,
  );
  await queue.idle();
  return request(id);
}
async function grant(): Promise<SpendingAuthority> {
  const rows = await getDb().all<SpendingAuthority>('SELECT * FROM gws_ea_browser_authorities');
  if (!rows[0]) throw new Error('Authority missing');
  return rows[0];
}
/** Main records what it learned of `attemptId`, as its tool does. */
function record(attemptId: string, outcome: 'placed' | 'not_placed', source: 'email' | 'principal') {
  return recordPurchaseOutcome(
    { thread: session.thread_id!, attempt_id: attemptId, outcome, source },
    main,
    () => queue,
  );
}

it('accepts delivery bounds with UTC offsets, keeping window dates as written and the deadline in UTC', () => {
  const target = { ref: 'e1', generation: 1 };
  expect(
    validatePurchaseRequest({
      target,
      delivery_window: { start: '2026-10-12T00:00:00-07:00', end: '2026-10-14T23:59:59-07:00' },
      needed_by: '2026-10-14T17:00:00-07:00',
    }),
  ).toMatchObject({
    delivery_window: { start: '2026-10-12', end: '2026-10-14' },
    needed_by: '2026-10-15T00:00:00.000Z',
  });
  expect(validatePurchaseRequest({ target, needed_by: '2026-10-14' })).toMatchObject({ needed_by: '2026-10-14' });
  expect(validatePurchaseRequest({ target, needed_by: '2026-10-14T17:00:00Z' })).toMatchObject({
    needed_by: '2026-10-14T17:00:00.000Z',
  });
  for (const needed_by of ['2026-10-14T17:00:00', '2026-10-14T17:00-07:00', 'next friday'])
    expect(() => validatePurchaseRequest({ target, needed_by })).toThrow('UTC offset');
  expect(() =>
    validatePurchaseRequest({
      target,
      delivery_window: { start: '2026-10-14T00:00:00Z', end: '2026-10-12T00:00:00Z' },
    }),
  ).toThrow('ordered');
});

it('reads a paid checkout’s declared charge in minor units of its currency, and takes one only on a commit', () => {
  const target = { ref: 'e1', generation: 1 };
  const charge = { total: '27.72', currency: 'usd', items: ['  1 x   General Admission '] };
  expect(parseDeclaredCharge(charge)).toEqual({ totalMinor: 2772, currency: 'USD', items: ['1 x General Admission'] });
  expect(parseDeclaredCharge({ total: 1500, currency: 'JPY', items: ['Plan'] })).toEqual({
    totalMinor: 1500,
    currency: 'JPY',
    items: ['Plan'],
  });
  expect(parseDeclaredCharge({ ...charge, recurring: { interval: 'week', interval_count: 2 } })).toMatchObject({
    recurring: { interval: 'week', intervalCount: 2 },
  });
  expect(parseDeclaredCharge({ ...charge, recurring: { interval: 'month' } })).toMatchObject({
    recurring: { interval: 'month', intervalCount: 1 },
  });
  expect(validatePurchaseRequest({ target, charge })).toMatchObject({ charge });
  for (const bad of [
    { ...charge, total: '0' },
    { ...charge, total: '27.725' },
    { ...charge, total: '$27.72' },
    { ...charge, currency: 'XYZ' },
    { ...charge, items: [] },
    { ...charge, items: [' '] },
    { ...charge, items: ['x'.repeat(121)] },
    { ...charge, note: 'extra' },
    { total: '27.72', currency: 'USD' },
  ])
    expect(() => validatePurchaseRequest({ target, charge: bad })).toThrow('charge needs total');
  for (const recurring of [
    { interval: 'fortnight' },
    { interval: 'month', interval_count: 1.5 },
    { interval: 'day', every: 2 },
  ])
    expect(() => validatePurchaseRequest({ target, charge: { ...charge, recurring } })).toThrow('charge.recurring');
  expect(() => validatePurchaseRequest({ operation: 'reconcile', attempt_id: 'att-1', target, charge })).toThrow();
});

it('reads a date-only needed-by as the end of that day on the principal’s clock', () => {
  expect(purchaseBounds({ needed_by: '2026-10-20' }, () => 'America/Los_Angeles')).toEqual({
    neededBy: '2026-10-21T06:59:59.999Z',
    principalTimeZone: 'America/Los_Angeles',
  });
  expect(purchaseBounds({ needed_by: '2026-10-20' }, () => 'Asia/Tokyo')).toEqual({
    neededBy: '2026-10-20T14:59:59.999Z',
    principalTimeZone: 'Asia/Tokyo',
  });
  expect(purchaseBounds({ needed_by: '2026-10-14T17:00:00.000Z' }, () => 'Asia/Tokyo')).toEqual({
    neededBy: '2026-10-14T17:00:00.000Z',
    principalTimeZone: 'Asia/Tokyo',
  });
  expect(purchaseBounds({ delivery_window: { start: '2026-10-12', end: '2026-10-14' } }, () => 'Asia/Tokyo')).toEqual({
    deliveryWindow: { start: '2026-10-12', end: '2026-10-14' },
  });
});

describe.skipIf(!chromePath)('reviewed merchant purchases through native host delivery', { timeout: 30_000 }, () => {
  beforeAll(async () => {
    if (!chromePath) throw new Error('Set GWS_EA_BROWSER_TEST_CHROME for the native merchant fixture.');
    certificateRoot = fs.mkdtempSync(`${root}-tls-`);
    execFileSync(
      '/usr/bin/openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        `${certificateRoot}/key.pem`,
        '-out',
        `${certificateRoot}/cert.pem`,
        '-days',
        '1',
        '-subj',
        '/CN=www.amazon.com',
      ],
      { stdio: 'ignore' },
    );
    fixtureServer = createHttpsServer(
      { key: fs.readFileSync(`${certificateRoot}/key.pem`), cert: fs.readFileSync(`${certificateRoot}/cert.pem`) },
      (request, response) => {
        const url = new URL(request.url ?? '/', AMAZON_RETAIL.origin);
        request.resume();
        if (request.method === 'POST' && url.pathname.startsWith('/gp/product/handle-buy-box')) {
          cartAdded++;
          response.writeHead(302, { location: `${AMAZON_RETAIL.origin}/gp/cart/view.html` });
          response.end();
        } else if (request.method === 'POST' && url.pathname === '/gp/cart/desktop/go-to-checkout.html') {
          response.writeHead(302, { location: `${AMAZON_RETAIL.origin}${AMAZON_RETAIL.reviewPath}` });
          response.end();
        } else if (request.method === 'POST') {
          submitted++;
          sawPost?.();
          let body = '';
          request.on('data', (chunk: Buffer) => {
            body += chunk.toString();
          });
          request.on('end', () => orderBodies.push(body));
          const finish = () => {
            response.writeHead(302, {
              location: `${AMAZON_RETAIL.origin}${confirmation ? '/gp/your-account/order-details?orderID=123-1234567-1234567' : AMAZON_RETAIL.confirmationPath}`,
            });
            response.end();
          };
          if (holdPost) void holdPost.then(finish);
          else finish();
        } else {
          response.writeHead(200, { 'content-type': 'text/html' });
          response.end(fixturePage(url.pathname));
        }
      },
    );
    await new Promise<void>((resolve) => fixtureServer.listen(0, '127.0.0.1', resolve));
    const address = fixtureServer.address();
    if (!address || typeof address === 'string') throw new Error('Fixture TLS port missing');
    fixtureProxy = createHttpServer((_request, response) => {
      response.writeHead(403);
      response.end();
    });
    // CONNECT upgrades leave closeAllConnections; retain both ends for teardown.
    fixtureProxy.on('connection', (socket) => {
      transportSockets.add(socket);
      socket.once('close', () => transportSockets.delete(socket));
    });
    fixtureProxy.on('connect', (request, socket, head) => {
      if (request.url !== `${new URL(AMAZON_RETAIL.origin).host}:443`) {
        socket.destroy();
        return;
      }
      const upstream = connect(address.port, '127.0.0.1', () => {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) upstream.write(head);
        socket.pipe(upstream);
        upstream.pipe(socket);
      });
      transportSockets.add(upstream);
      upstream.once('close', () => transportSockets.delete(upstream));
      socket.on('error', () => upstream.destroy());
      upstream.on('error', () => socket.destroy());
      socket.once('close', () => upstream.destroy());
    });
    await new Promise<void>((resolve) => fixtureProxy.listen(0, '127.0.0.1', resolve));
    const proxyAddress = fixtureProxy.address();
    if (!proxyAddress || typeof proxyAddress === 'string') throw new Error('Fixture proxy port missing');
    browser = await chromium.launch({
      executablePath: chromePath,
      headless: true,
      proxy: { server: `http://127.0.0.1:${proxyAddress.port}` },
      args: ['--ignore-certificate-errors'],
    });
  }, 30_000);
  afterAll(async () => {
    await browser?.close();
    for (const socket of transportSockets) socket.destroy();
    fixtureServer?.closeAllConnections();
    fixtureProxy?.closeAllConnections();
    await Promise.all([
      new Promise<void>((resolve) => (fixtureServer ? fixtureServer.close(() => resolve()) : resolve())),
      new Promise<void>((resolve) => (fixtureProxy ? fixtureProxy.close(() => resolve()) : resolve())),
    ]);
    if (certificateRoot) fs.rmSync(certificateRoot, { recursive: true, force: true });
  }, 30_000);
  beforeEach(async () => {
    // Each job's queue reconciles the browser group's gateway identity.
    useFakeGateway();
    vi.spyOn(loginStoreModule, 'getLoginStore').mockResolvedValue(testLoginStore(`${root}/browser`).store);
    useAvailableBrowser();
    fs.rmSync(root, { recursive: true, force: true });
    fs.mkdirSync(`${root}/browser`, { recursive: true });

    process.env.GWS_EA_BROWSER_ROOT = `${root}/browser`;
    await runMigrations(await initTestDb());
    for (const id of ['main-p', 'browser-p'])
      await createAgentGroup({ id, name: id, folder: id, agent_provider: null, created_at: new Date().toISOString() });
    for (const who of ['principal', 'operator'])
      await createMessagingGroup({
        id: `mg-${who}`,
        channel_type: 'gchat',
        platform_id: `spaces/${who}`,
        name: who,
        is_group: 0,
        unknown_sender_policy: 'strict',
        created_at: new Date().toISOString(),
      });
    await reconcileGwsEaProfile({
      assistantName: { firstName: 'Aya', lastName: null },
      assistantWorkspaceEmail: 'aya@example.test',
      principalName: { firstName: 'Morgan', lastName: null },
      principalTimezone: 'America/Los_Angeles',
      mainAgentGroupId: 'main-p',
      principalEmails: ['morgan@example.test'],
    });
    await getDb().run('UPDATE gws_ea_profile SET browser_agent_group_id = ? WHERE singleton = 1', 'browser-p');
    for (const [id, who] of [
      [PRINCIPAL, 'principal'],
      [OPERATOR, 'operator'],
    ]) {
      await upsertUser({ id, kind: 'gchat', display_name: who, created_at: new Date().toISOString() });
      await upsertUserDm({
        user_id: id,
        channel_type: 'gchat',
        messaging_group_id: `mg-${who}`,
        resolved_at: new Date().toISOString(),
      });
    }
    await bindVerifiedPrincipalUser(PRINCIPAL, new Date().toISOString());
    main = (await resolveSession('main-p', 'mg-principal', null, 'agent-shared')).session;
    session = (await resolveSystemSession('browser-p', 'system:a2a:main-p:purchase')).session;
    submitted = 0;
    cartAdded = 0;
    total = '85.00';
    confirmation = true;
    cardDuringDelivery = undefined;
    holdPost = undefined;
    sawPost = undefined;
    reviewChoices = '';
    orderBodies = [];
    sent = [];
    orderedAt = new Date().toISOString();
    setDeliveryAdapter({
      async deliver(_type, platformId, _thread, _kind, content, files) {
        sent.push({ platformId, content, files });
        if (cardDuringDelivery) await cardDuringDelivery();
        return `message-${sent.length}`;
      },
    });
    page = await browser.newPage();
    // Classification reads each control in an isolated world, through the handoff a job context registers.
    await prepareAuthenticationIsolation(page.context(), true);
    await page.goto(`${AMAZON_RETAIL.origin}${AMAZON_RETAIL.reviewPath}`);
    queue = createBrowserQueue(new BrowserStore(), {
      pageForJob: async () => page,
      connection: async (): Promise<never> => {
        throw new Error('Not used');
      },
      closeJob: async () => undefined,
      withActivity: <T>(operation: () => Promise<T>): Promise<T> => operation(),
      onDisconnected: () => () => undefined,
    });
    registerBrowserPurchaseDelivery(() => queue);
    await recoverAndStartBrowserQueue(queue);
    await resumeBrowserPurchaseCommits(queue);
    setBrowserAdmissionReady(true);
  }, 30_000);
  afterEach(async () => {
    vi.mocked(loginStoreModule.getLoginStore).mockRestore();
    setBrowserAdmissionReady(false);
    await queue?.stop();
    await page?.context().close();
    delete process.env.GWS_EA_BROWSER_ROOT;
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await closeDb();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('prepares a standard retail cart through reviewed native controls without a financial commit or approval', async () => {
    const activate = async (label: string, id: string) => {
      const observation = await observePage(page);
      const line = observation.snapshot.split('\n').find((line) => line.includes(`button "${label}"`));
      const ref = line ? refIn(line) : undefined;
      if (!ref) throw new Error(`Native fixture control missing: ${label}`);
      await queue.accept(
        'browser',
        { actions: [{ kind: 'click', ref, generation: observation.generation }] },
        session,
        id,
      );
      await queue.idle();
      await page.waitForLoadState('domcontentloaded');
      return request(id);
    };
    await navigate(`${AMAZON_RETAIL.origin}/dp/B012345678`, 'product');
    expect(await activate('Buy Now', 'no-oneclick')).toMatchObject({ status: 'stopped', reason: 'purchase_control' });
    // A control the reviewed flow does not know is left to the open rule: an ordinary, real click, which here
    // presses a script-less button and submits nothing.
    expect(await activate('Continue', 'unknown-prep')).toMatchObject({ status: 'completed' });
    expect(cartAdded).toBe(0);
    expect(submitted).toBe(0);
    await activate('Add to Cart', 'add-cart');
    expect(page.url()).toContain('/gp/cart/view.html');
    expect(cartAdded).toBe(1);
    expect(submitted).toBe(0);
    expect(await approvals()).toHaveLength(0);
    await activate('Proceed to checkout', 'review-cart');
    expect(page.url()).toContain(AMAZON_RETAIL.reviewPath);
    expect((await readMerchantPurchase(page)).status).toBe('ready');
    expect(submitted).toBe(0);
    expect(await approvals()).toHaveLength(0);
  });
  it('reads a complete standard retail checkout, refuses unreadable terms, and fails closed when its signature no longer matches', async () => {
    const read = await readMerchantPurchase(page);
    expect(read.status).toBe('ready');
    if (read.status === 'ready') {
      expect(read.facts).toMatchObject({
        currency: 'USD',
        totalMinor: 8500,
        dueNowMinor: 8500,
        cardEnding: '4242',
        items: [{ id: 'B012345678', quantity: 1 }],
      });
      await read.element.dispose();
    }
    await page.locator('#purchase-legal-text').evaluate((node) => {
      (node as unknown as { textContent: string }).textContent = 'Start free trial';
    });
    expect(await readMerchantPurchase(page)).toEqual({ status: 'terms_unavailable' });
    await page.locator('#placeYourOrder input').evaluate((node) => {
      (node as unknown as { name: string }).name = 'placeYourOrder2';
    });
    await buy();
    expect(await request('buy')).toMatchObject({
      status: 'facts_incomplete',
      missing: ['the checkout page in the form the site normally shows it'],
    });
    expect(await approvals()).toHaveLength(0);
    expect(sent).toHaveLength(0);
    expect(submitted).toBe(0);
  });
  it('posts one clipped card to the principal, rejects non-principal clicks, commits once on approval, and ignores approval replay', async () => {
    await buy();
    expect(await request('buy')).toMatchObject({ status: 'awaiting_principal' });
    expect(submitted).toBe(0);
    await buy('buy');
    expect(await approvals()).toHaveLength(1);
    expect(sent).toHaveLength(1);
    expect(sent[0].platformId).toBe('spaces/principal');
    const [approval] = await approvals();
    expect(approval.question).toMatch(/Place your order/);
    expect(approval.question).toMatch(/Due now: \$85.00/);
    expect(approval.question).toMatch(/Due later: none/);
    // The card names the errand in the principal's words, never its internal thread.
    expect(approval.question.endsWith(`\n\n${ERRAND_ORIGIN_LINE}`)).toBe(true);
    expect(approval.question).not.toContain(session.thread_id!);
    // The reviewed reader places its order total and commit control: the card's one picture is clipped to both.
    expect(JSON.parse(sent[0].content)).toMatchObject({ pictures: 1 });
    expect(sent[0].files).toHaveLength(1);
    const boxes = await Promise.all(
      [page.locator(AMAZON_RETAIL.total).filter({ hasText: 'Order total:' }), page.locator(AMAZON_RETAIL.control)].map(
        async (locator) => {
          const box = await locator.boundingBox();
          if (!box) throw new Error('Fixture checkout box missing');
          return box;
        },
      ),
    );
    const picture = sent[0].files![0].data;
    expect(picture.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const left = Math.floor(Math.min(...boxes.map((box) => box.x)));
    const top = Math.floor(Math.min(...boxes.map((box) => box.y)));
    expect({ width: picture.readUInt32BE(16), height: picture.readUInt32BE(20) }).toEqual({
      width: Math.ceil(Math.max(...boxes.map((box) => box.x + box.width))) - left,
      height: Math.ceil(Math.max(...boxes.map((box) => box.y + box.height))) - top,
    });
    expect(await readBrowserJob(session.thread_id!)).toMatchObject({
      state: 'awaiting_principal',
      held_sites: ['amazon.com'],
    });
    await click(approval, 'approve', OPERATOR);
    expect(submitted).toBe(0);
    expect(await approvals()).toHaveLength(1);
    await click(approval);
    await queue.idle();
    expect(submitted).toBe(1);
    expect(page.url()).toContain('/gp/your-account/order-details');
    expect(await page.content()).toContain('orderDetails');
    expect((await grant()).state).toBe('committed');
    expect(JSON.parse((await grant()).outcome_json!)).toMatchObject({
      status: 'placed',
      order_number: '123-1234567-1234567',
    });
    await click(approval);
    await queue.idle();
    expect(submitted).toBe(1);
    await createPendingApproval({ ...approval, status: 'approved' });
    await resumeApprovedApprovals();
    await queue.idle();
    expect(submitted).toBe(1);
    expect(await getDb().all('SELECT * FROM gws_ea_browser_pending_commits')).toHaveLength(0);
  });
  it('puts an age attestation on the purchase card itself; approving it ticks the box and stands as a grant, with no second card', async () => {
    reviewChoices = '<label><input type="checkbox" name="age" required> I confirm I am 21 or older</label>';
    await page.reload();
    await buy();
    const [approval] = await approvals();
    expect(approval.question).toContain(
      'Agreement: "I confirm I am 21 or older". Approving agrees to it, here and whenever this exact wording appears on amazon.com again, until you withdraw it.',
    );
    // Nothing is agreed before the principal decides.
    expect(await page.locator('input[name="age"]').isChecked()).toBe(false);
    await click(approval);
    await queue.idle();
    expect(submitted).toBe(1);
    expect(new URLSearchParams(orderBodies[0]).get('age')).toBe('on');
    expect(sent).toHaveLength(1);
    expect(
      await getDb().all('SELECT site,origin,wording,approval_id,withdrawn_at FROM gws_ea_browser_consent_grants'),
    ).toEqual([
      {
        site: 'amazon.com',
        origin: AMAZON_RETAIL.origin,
        wording: 'I confirm I am 21 or older',
        approval_id: approval.approval_id,
        withdrawn_at: null,
      },
    ]);
  });
  it('asks again before the commit when main withdrew an agreement the card approved', async () => {
    reviewChoices = '<label><input type="checkbox" name="age" required> I confirm I am 21 or older</label>';
    await page.reload();
    await buy();
    const [approval] = await approvals();
    // Withdrawn between the approval and the commit: the grant check inside begin() refuses the press.
    cardDuringDelivery = undefined;
    await getDb().run(
      "CREATE TRIGGER withdraw_after_grant AFTER INSERT ON gws_ea_browser_consent_grants BEGIN UPDATE gws_ea_browser_consent_grants SET withdrawn_at = '2026-10-17T00:00:00.000Z' WHERE id = NEW.id; END",
    );
    await click(approval);
    await queue.idle();
    expect(submitted).toBe(0);
    const [fresh] = await approvals();
    expect(fresh.approval_id).not.toBe(approval.approval_id);
    expect(fresh.question).toContain('An agreement on this checkout is no longer approved.');
    expect(fresh.question).toContain('Agreement: "I confirm I am 21 or older"');
  });
  it('unticks a removable add-on and re-reads the updated total, while keeping a persistent round-up as an approved charge on the card', async () => {
    total = '99.00';
    reviewChoices =
      '<label><input type="checkbox" id="round-up" name="round_up" checked> Protect this order with shipping insurance ($14.00)</label>' +
      `<script>document.getElementById('round-up').addEventListener('change', (e) => { if (!e.target.checked) document.querySelector('#subtotals-marketplace-table td:last-child').textContent = '$85.00'; });</script>`;
    await page.reload();
    await buy('reread-total');
    const [first] = await approvals();
    expect(first.question).toContain('$85.00');
    expect(first.question).not.toContain('$99.00');
    expect(first.question).not.toContain('Extra charge');
    expect(await page.locator('#round-up').isChecked()).toBe(false);
    // The merchant's order confirmation reflects the post-decline $85.00 total.
    total = '85.00';
    await click(first);
    await queue.idle();
    expect(submitted).toBe(1);
    expect(new URLSearchParams(orderBodies[0]).get('round_up')).toBeNull();

    reviewChoices =
      '<label><input type="checkbox" id="round-up" name="round_up" checked> Round up for charity ($0.58)</label>' +
      `<script>const box = document.getElementById('round-up'); box.addEventListener('change', () => { if (!box.checked) setTimeout(() => { box.checked = true; }, 50); });</script>`;
    await navigate(`${AMAZON_RETAIL.origin}${AMAZON_RETAIL.reviewPath}`, 'back-for-kept');
    await buy('kept-roundup');
    const [second] = await approvals();
    expect(second.question).toContain('Extra charge the site keeps selected: "Round up for charity ($0.58)"');
    expect(await page.locator('#round-up').isChecked()).toBe(true);
    await click(second);
    await queue.idle();
    expect(submitted).toBe(2);
    expect(new URLSearchParams(orderBodies[1]).get('round_up')).toBe('on');
  });
  it('keeps another job off a checkout while its principal card holds the site', async () => {
    await buy();
    const original = session;
    session = (await resolveSystemSession('browser-p', 'system:a2a:main-p:second-purchase')).session;
    await buy('busy');
    expect(await request('busy')).toMatchObject({ status: 'site_purchase_blocked', reason: 'site_busy' });
    expect(submitted).toBe(0);
    expect(await approvals()).toHaveLength(1);
    session = original;
  });
  it('replaces a card on material total increase, leaves the old approval inert, and accepts a lower total under the approved card', async () => {
    await buy();
    const [old] = await approvals();
    total = '86.00';
    await page
      .locator('#subtotals-marketplace-table tr td')
      .nth(1)
      .evaluate((node) => {
        (node as unknown as { textContent: string }).textContent = '$86.00';
      });
    await click(old);
    await queue.idle();
    expect(submitted).toBe(0);
    const [fresh] = await approvals();
    expect(fresh.approval_id).not.toBe(old.approval_id);
    expect(fresh.question).toMatch(/rose to \$86.00, from \$85.00/);
    expect((await grant()).state).toBe('revoked');
    await click(old);
    expect(submitted).toBe(0);
    total = '85.50';
    await page
      .locator('#subtotals-marketplace-table tr td')
      .nth(1)
      .evaluate((node) => {
        (node as unknown as { textContent: string }).textContent = '$85.50';
      });
    await click(fresh);
    await queue.idle();
    expect(submitted).toBe(1);
    expect(await getDb().get('SELECT state FROM gws_ea_browser_authorities ORDER BY created_at DESC LIMIT 1')).toEqual({
      state: 'committed',
    });
  });
  it('supports a principal click delivered before requestApproval returns its id', async () => {
    cardDuringDelivery = async () => {
      cardDuringDelivery = undefined;
      const [row] = await approvals();
      await click(row);
    };
    await buy();
    await queue.idle();
    expect(submitted).toBe(1);
    expect((await grant()).state).toBe('committed');
  });
  it.each([
    ['lapsed checkout', false, 'checkout_lapsed'],
    ['closed idle page', true, 'checkout_lapsed'],
  ] as const)(
    'resumes approval after restart with a %s and revalidates the rebuilt checkout',
    async (_name, closePage, status) => {
      await buy();
      const [row] = await approvals();
      await queue.accept(
        'browser',
        { actions: [{ kind: 'navigate', url: `${AMAZON_RETAIL.origin}/s?k=kettle` }] },
        session,
        'leave-review',
      );
      await queue.idle();
      await queue.stop();
      await recoverAndStartBrowserQueue(queue);
      await resumeBrowserPurchaseCommits(queue);
      if (closePage) {
        await page.context().close();
        page = await browser.newPage();
        await prepareAuthenticationIsolation(page.context(), true);
      }
      await click(row);
      await queue.idle();
      expect(submitted).toBe(0);
      const authority = await grant();
      expect(authority.state).toBe('live');
      const notices = await withExistingMailboxSession(session.agent_group_id, session.id, (mailbox) =>
        mailbox
          .getInboundHistory(100)
          .filter((message) =>
            (JSON.parse(message.content) as { text?: string }).text?.includes('"authority_unspent"'),
          ),
      );
      expect(notices).toHaveLength(1);
      const notice = notices?.[0];
      if (!notice) throw new Error('Expected native purchase continuation');
      expect(notice).toMatchObject({ kind: 'chat' });
      const envelope = JSON.parse(notice.content) as { text: string };
      expect(JSON.parse(envelope.text)).toMatchObject({
        type: 'browser_purchase_outcome',
        status,
        authority_id: authority.id,
        authority_unspent: true,
        safe_to_rebuild: true,
      });
      await queue.retryAnswers();
      expect(
        await withExistingMailboxSession(session.agent_group_id, session.id, (mailbox) =>
          mailbox
            .getInboundHistory(100)
            .filter((message) =>
              (JSON.parse(message.content) as { text?: string }).text?.includes('"authority_unspent"'),
            ),
        ),
      ).toHaveLength(1);
      await queue.accept(
        'browser',
        { actions: [{ kind: 'navigate', url: `${AMAZON_RETAIL.origin}${AMAZON_RETAIL.reviewPath}` }] },
        session,
        'rebuild-review',
      );
      await queue.idle();
      await buy('rebuilt');
      expect(submitted).toBe(1);
      expect(sent).toHaveLength(1);
      expect((await grant()).state).toBe('committed');
    },
  );
  it('retires pending_commits when the final pre-press consent check lapses before store.begin()', async () => {
    const consentModule = await import('./consent.js');
    const realPass = consentModule.runConsentPass;
    let passCalls = 0;
    vi.spyOn(consentModule, 'runConsentPass').mockImplementation(async (targetPage, control, options) => {
      passCalls++;
      if (passCalls === 3) return { status: 'unsettled', cause: 'actionability_timeout' };
      return realPass(targetPage, control, options);
    });
    await buy('pre-press-lapse');
    const [approval] = await approvals();
    await click(approval);
    await queue.idle();
    expect(submitted).toBe(0);
    expect(passCalls).toBe(3);
    expect(await getDb().all('SELECT * FROM gws_ea_browser_pending_commits')).toEqual([]);
    expect((await grant()).state).toBe('live');
  });
  it('releases a superseded card site while keeping the replacement card site held', async () => {
    await buy('old-card');
    const card = await getDb().get<{ id: string; facts_json: string }>(
      "SELECT id,facts_json FROM gws_ea_browser_purchase_cards WHERE status = 'open'",
    );
    if (!card) throw new Error('Missing initial card');
    // Seed the durable state of a card prepared on another supported site.
    await getDb().run(
      'UPDATE gws_ea_browser_purchase_cards SET facts_json = ? WHERE id = ?',
      JSON.stringify({ ...JSON.parse(card.facts_json), site: 'resy.com', origin: 'https://resy.com' }),
      card.id,
    );
    await getDb().run("UPDATE gws_ea_browser_site_leases SET site = 'resy.com' WHERE site = 'amazon.com'");
    const waiting = (await resolveSystemSession('browser-p', 'system:a2a:main-p:waiting-purchase')).session;
    const waitingJob = await queue.store.jobForSession(waiting);
    if (!waitingJob) throw new Error('Missing waiting job');
    expect(await queue.leases.acquire(waitingJob.id, 'https://resy.com/')).toMatchObject({ acquired: false });
    await buy('replacement-card');
    expect(await queue.leases.owned(session.thread_id!, 'resy.com')).toBe(false);
    expect(await queue.leases.owned(session.thread_id!, 'amazon.com')).toBe(true);
    const available = await withExistingMailboxSession(waiting.agent_group_id, waiting.id, (mailbox) =>
      mailbox
        .getInboundHistory(100)
        .filter((message) =>
          (JSON.parse(message.content) as { text?: string }).text?.includes('browser_site_available'),
        ),
    );
    expect(available).toHaveLength(1);
    expect(await queue.leases.acquire(waitingJob.id, 'https://resy.com/')).toMatchObject({ acquired: true });
    await click((await approvals())[0], 'reject');
    expect(await queue.leases.owned(session.thread_id!, 'amazon.com')).toBe(false);
    expect(submitted).toBe(0);
  });
  it('replays an early approved row as durable work and starts it after queue recovery only', async () => {
    await buy();
    const [row] = await approvals();
    await queue.stop();
    await getDb().run("UPDATE pending_approvals SET status = 'approved' WHERE approval_id = ?", row.approval_id);
    await resumeApprovedApprovals();
    expect(submitted).toBe(0);
    await recoverAndStartBrowserQueue(queue);
    await resumeBrowserPurchaseCommits(queue);
    await queue.idle();
    expect(submitted).toBe(1);
  });
  it('returns in_progress for cancellation during the native press and completes cancellation after its verified outcome', async () => {
    let release!: () => void;
    holdPost = new Promise<void>((resolve) => {
      release = resolve;
    });
    const posted = new Promise<void>((resolve) => {
      sawPost = resolve;
    });
    await buy();
    await queue.leases.acquire(session.thread_id!, 'https://resy.com/');
    await queue.leases.holdForPurchase(session.thread_id!, 'resy.com');
    await click((await approvals())[0]);
    await posted;
    expect((await grant()).state).toBe('committing');
    expect(await cancelBrowserJob(session.thread_id!)).toMatchObject({ status: 'in_progress' });
    expect((await queue.store.getJob(session.thread_id!))?.cancelled).toBe(0);
    expect(await getDb().all('SELECT * FROM gws_ea_browser_site_leases')).toHaveLength(2);
    release();
    await queue.idle();
    expect((await grant()).state).toBe('committed');
    expect((await queue.store.getJob(session.thread_id!))?.cancelled).toBe(1);
    expect(await getDb().all('SELECT * FROM gws_ea_browser_site_leases')).toHaveLength(0);
    expect(submitted).toBe(1);
  });
  it('keeps stale history inconclusive and clears a block only for complete matching host merchant evidence', async () => {
    confirmation = false;
    await buy();
    await click((await approvals())[0]);
    await queue.idle();
    const authority = await grant();
    expect(await reconcile(authority.attempt_id, 'inconclusive')).toMatchObject({
      status: 'inconclusive',
      purchase_blocked: true,
    });
    expect(await getDb().all('SELECT * FROM gws_ea_browser_purchase_blocks')).toHaveLength(1);
    await navigate(`${AMAZON_RETAIL.origin}/gp/your-account/order-details?orderID=123-1234567-1234567`, 'read-history');
    expect(await reconcile(authority.attempt_id, 'verified')).toMatchObject({
      status: 'confirmed_placed',
      order_number: '123-1234567-1234567',
    });
    expect(await getDb().all('SELECT * FROM gws_ea_browser_purchase_blocks')).toHaveLength(0);
    // The page's record resolves the attempt and its authority alike, from the page.
    expect((await grant()).state).toBe('committed');
    expect(
      await getDb().get(
        'SELECT resolution,resolution_source FROM gws_ea_browser_purchase_attempts WHERE id = ?',
        authority.attempt_id,
      ),
    ).toEqual({ resolution: 'committed', resolution_source: 'page' });
    expect(submitted).toBe(1);
    await navigate(`${AMAZON_RETAIL.origin}${AMAZON_RETAIL.reviewPath}`, 'another-cart');
    await buy('another-purchase');
    await click((await approvals())[0]);
    await queue.idle();
    const later = await getDb().get<SpendingAuthority>(
      'SELECT * FROM gws_ea_browser_authorities WHERE id <> ?',
      authority.id,
    );
    if (!later) throw new Error('A new authority was not persisted');
    await navigate(`${AMAZON_RETAIL.origin}/gp/your-account/order-details?orderID=123-1234567-1234567`, 'same-record');
    expect(await reconcile(later.attempt_id, 'record-already-used')).toMatchObject({
      status: 'inconclusive',
      purchase_blocked: true,
    });
    expect(await getDb().all('SELECT * FROM gws_ea_browser_purchase_blocks')).toHaveLength(1);
  });
  it('makes another purchase wait on an unconfirmed one while browsing continues, clears on placed email, and shows recorded not_placed once on the next card', async () => {
    confirmation = false;
    await buy();
    await click((await approvals())[0]);
    await queue.idle();
    const original = await grant();
    expect(JSON.parse(original.outcome_json!)).toMatchObject({
      status: 'unconfirmed',
      attempt_id: original.attempt_id,
    });
    await navigate(`${AMAZON_RETAIL.origin}/dp/B012345678`, 'browse-product');
    expect(await request('browse-product')).toMatchObject({ actions: [{ status: 'completed' }] });
    expect(page.url()).toBe(`${AMAZON_RETAIL.origin}/dp/B012345678`);
    await navigate(`${AMAZON_RETAIL.origin}${AMAZON_RETAIL.reviewPath}`, 'new-cart');
    await buy('second-purchase');
    expect(await request('second-purchase')).toMatchObject({ status: 'waiting_on_earlier', site: 'amazon.com' });
    expect(await getDb().all('SELECT id FROM gws_ea_browser_purchase_cards')).toHaveLength(1);
    expect(submitted).toBe(1);
    expect(await record(original.attempt_id, 'placed', 'email')).toMatchObject({ status: 'recorded' });
    expect((await grant()).state).toBe('committed');
    expect(await getDb().all('SELECT * FROM gws_ea_browser_purchase_blocks')).toEqual([]);
    const woken = (await notes(session)).filter(
      (text) => text.includes('browser_site_available') && text.includes('"site":"amazon.com"'),
    );
    expect(woken).toHaveLength(1);
    await buy('after-the-answer');
    expect(await request('after-the-answer')).toMatchObject({ status: 'awaiting_principal' });
    const [card] = await approvals();
    expect(card.question).not.toMatch(/Possible duplicate|Earlier purchase/u);
    expect(submitted).toBe(1);
    expect(await readBrowserJob(session.thread_id!)).toMatchObject({
      state: 'awaiting_principal',
      open_card: {
        site: 'amazon.com',
        total: '$85.00',
        due_now: '$85.00',
        expires: expect.stringMatching(/ Los Angeles time$/u),
      },
    });

    // Approving this second card leaves a second unconfirmed attempt; recording it as not_placed shows once on the next card.
    await click(card);
    await queue.idle();
    const second = await getDb().get<SpendingAuthority>(
      'SELECT * FROM gws_ea_browser_authorities WHERE id <> ?',
      original.id,
    );
    if (!second) throw new Error('Second authority missing');
    expect(await record(second.attempt_id, 'not_placed', 'principal')).toMatchObject({ status: 'recorded' });
    expect(await getDb().get('SELECT state FROM gws_ea_browser_authorities WHERE id = ?', second.id)).toEqual({
      state: 'revoked',
    });
    await navigate(`${AMAZON_RETAIL.origin}${AMAZON_RETAIL.reviewPath}`, 'retry-cart');
    await buy('retry');
    const [retryCard] = await approvals();
    expect(retryCard.question).toMatch(
      /Earlier purchase here, tried .+ Los Angeles time: I recorded it as not placed, from what you told me\./u,
    );
    expect(retryCard.question).not.toMatch(/attempt-|authority-|Possible duplicate/u);
    await click(retryCard, 'reject');
    await buy('retry-again');
    const [next] = await approvals();
    expect(next.question).not.toContain('recorded it as not placed');
    expect(submitted).toBe(2);
  });
});
