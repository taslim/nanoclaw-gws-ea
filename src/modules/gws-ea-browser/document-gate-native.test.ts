/** Native Chrome OOPIF, nested-frame, popup, Service Worker, Referer, and file-chooser document-gate tests. */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { chromium, errors, type Browser, type Frame, type Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteDriver } from '../../db/drivers/sqlite.js';
import type { BrowserAction, BrowserExecutionContext } from './actions.js';
import { prepareAuthenticationIsolation } from './authentication-submit.js';
import { secureJobPage } from './connection.js';
import { BrowserStore } from './db.js';
import { ErrandControlCoordinator } from './errands.js';
import { executeBrowserBatch } from './executor.js';
import * as loginStoreModule from './login-store.js';
import {
  browserDisclosuresMigration,
  browserErrandFkRepointMigration,
  browserConfirmationMigration,
  browserErrandsMigration,
  browserHandbackMigration,
  browserLegacyCleanupMigration,
  browserPaymentIntentsMigration,
  browserPurchaseMigration,
  browserQueueMigration,
  browserSiteLeasesMigration,
  browserSiteLeasesProfileMigration,
} from './migration.js';
import { ensureLeanNavigationGuard } from './navigation-guard.js';
import { observePage } from './observe.js';
import { coverPageTargets } from './page-targets.js';
import { executeBrowserPurchase } from './purchase.js';
import { useAvailableBrowser } from './testing/browser-runtime.js';
import { testLoginStore } from './testing/login-store.js';

const chromePath = process.env.GWS_EA_BROWSER_TEST_CHROME;
const SHOP_ORIGIN = 'https://shop.example';
const WIDGET_ORIGIN = 'https://pay.example';
const OFFERS_ORIGIN = 'https://offers.example';

async function jobDb(...jobs: string[]): Promise<SqliteDriver> {
  const db = new SqliteDriver(new Database(':memory:'));
  await db.exec(
    `CREATE TABLE agent_groups (id TEXT PRIMARY KEY, name TEXT NOT NULL, folder TEXT NOT NULL, created_at TEXT NOT NULL);
     CREATE TABLE sessions (id TEXT PRIMARY KEY, agent_group_id TEXT NOT NULL REFERENCES agent_groups(id), thread_id TEXT, status TEXT NOT NULL DEFAULT 'active', created_at TEXT NOT NULL);`,
  );
  const now = new Date().toISOString();
  await db.run(
    'INSERT INTO agent_groups (id, name, folder, created_at) VALUES (?, ?, ?, ?)',
    'main',
    'main',
    'main',
    now,
  );
  await db.run(
    'INSERT INTO agent_groups (id, name, folder, created_at) VALUES (?, ?, ?, ?)',
    'browser',
    'browser',
    'browser',
    now,
  );
  await browserSiteLeasesMigration.up(db);
  await browserQueueMigration.up(db);
  await browserPurchaseMigration.up(db);
  await browserDisclosuresMigration.up(db);
  await browserPaymentIntentsMigration.up(db);
  await browserErrandsMigration.up(db);
  await browserSiteLeasesProfileMigration.up(db);
  await browserErrandFkRepointMigration.up(db);
  await browserLegacyCleanupMigration.up(db);
  await browserHandbackMigration.up(db);
  await browserConfirmationMigration.up(db);
  const coordinator = new ErrandControlCoordinator(db);
  for (const job of jobs) {
    await db.run(
      'INSERT INTO sessions (id, agent_group_id, thread_id, status, created_at) VALUES (?, ?, ?, ?, ?)',
      `sess-${job}`,
      'browser',
      job,
      'active',
      now,
    );
    await coordinator.createErrand({
      id: job,
      threadId: job,
      browserSessionId: `sess-${job}`,
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Doc gate errand',
      goal: 'Test document gate',
      identityContext: 'assistant',
      mandate: { spend: { mode: 'confirm_all' }, effects: ['navigate', 'fill', 'choose', 'pay_via_pay_tool'] },
    });
  }
  return db;
}

function jobContext(db: SqliteDriver, page: Page, job: string, remainingMs = 30_000): BrowserExecutionContext {
  return {
    job: { id: job, thread_id: job },
    request: { id: `request-${randomUUID()}` },
    session: {},
    runtime: {},
    store: new BrowserStore(db),
    page: async () => page,
    assertActive: async () => undefined,
    wakeWaiters: async () => undefined,
    remaining: () => remainingMs,
    signal: new AbortController().signal,
  } as unknown as BrowserExecutionContext;
}

// A chooser that reaches the browser returns to its input as a change or cancel event.
const statement = `<input type="file" id="statement" aria-label="Statement" oncancel="this.dataset.chooser = 'returned'" onchange="this.dataset.chooser = 'returned'">`;

const refIn = (text: string): string | undefined => /\[ref=((?:f\d+)?e\d+)\]/u.exec(text)?.[1];

function widgetHtml(): string {
  const link = (id: string, label: string, destination: string) =>
    `<a id="${id}" href="${SHOP_ORIGIN}/dp/B012345678" onclick="event.preventDefault(); location.assign('${destination}')">${label}</a>`;
  const back = `<a id="back" href="${SHOP_ORIGIN}/dp/B012345678">Kettle details</a>`;
  return `<html><body><h1>Payment plans</h1>${link('plans', 'Compare plans', '/checkout/placeorder')}${link('help', 'Plan help', '/help')}${back}${statement}</body></html>`;
}

function widgetHostHtml(widgetSrc?: string): string {
  const load = `const widget = document.getElementById('widget'); widget.onload = () => { document.getElementById('status').textContent = 'Plans loaded'; }; widget.src = '${WIDGET_ORIGIN}/';`;
  const control = (label: string, script: string) =>
    `<a href="${SHOP_ORIGIN}/dp/B012345678" onclick="event.preventDefault(); ${script}">${label}</a>`;
  return widgetSrc
    ? `<html><body><h1>Tea kettle</h1>${statement}${control('Hide plans', "document.getElementById('widget').remove();")}${control('Show plans', load)}<p id="status"></p><iframe id="widget" title="Payment plans" src="${widgetSrc}"></iframe></body></html>`
    : `<html><body><h1>Tea kettle</h1><input aria-label="Postcode" oninput="${load}"><p id="status"></p><iframe id="widget" title="Payment plans"></iframe></body></html>`;
}

function offerDocument(url: URL): string | undefined {
  const purchase = `top.postMessage('redirecting', '*'); location.replace('/checkout/placeorder');`;
  if (url.searchParams.has('redirect')) return `<html><body><script>${purchase}</script></body></html>`;
  if (url.searchParams.has('nest'))
    return `<html><body><iframe src="/?child=same"></iframe><iframe src="${OFFERS_ORIGIN}/?child=cross"></iframe></body></html>`;
  if (url.searchParams.has('nestnow'))
    return `<html><body><iframe src="/?redirect=${url.searchParams.get('nestnow')}"></iframe></body></html>`;
  if (url.searchParams.has('child'))
    return `<html><body><script>top.postMessage('ready', '*'); addEventListener('message', (event) => { if (event.data === 'go') { ${purchase} } });</script></body></html>`;
  return undefined;
}

function offersHostHtml(): string {
  const control = (id: string, label: string, script: string) =>
    `<a id="${id}" href="${SHOP_ORIGIN}/dp/B012345678" onclick="event.preventDefault(); ${script}">${label}</a>`;
  const count = `let ready = 0; let redirected = 0; addEventListener('message', (event) => { if (event.data === 'ready') document.getElementById('ready').textContent = 'Ready ' + ++ready; if (event.data === 'redirecting') document.getElementById('redirected').textContent = 'Redirected ' + ++redirected; });`;
  const insert = (query: string) =>
    `const offer = document.createElement('iframe'); offer.className = 'trial-frame'; offer.src = '${WIDGET_ORIGIN}/?' + ${query}; document.body.append(offer);`;
  return `<html><body><h1>Tea kettle</h1>${control('load-offers', 'Load offers', insert("'redirect=' + (++window.__seq || (window.__seq = 1))"))}${control('load-nested', 'Load nested offers', insert("'nest=1'"))}${control('start-offers', 'Start offers', "const widget = frames[frames.length - 1]; for (let i = 0; i < widget.length; i++) widget[i].postMessage('go', '*');")}${control('load-nested-now', 'Load nested now', insert("'nestnow=' + (++window.__seq || (window.__seq = 1))"))}${control('load-checkout-frame', 'Load checkout frame', "const frame = document.createElement('iframe'); frame.className = 'trial-frame'; frame.src = '/checkout/placeorder?frame=' + (++window.__seq || (window.__seq = 1)); document.body.append(frame);")}<a href="${SHOP_ORIGIN}/dp/B0POPUP001" target="_blank">Open deals</a>${control('open-deals-window', 'Open deals window', `window.open('${SHOP_ORIGIN}/dp/B0POPUP001?window')`)}<p id="ready"></p><p id="redirected"></p><script>${count}</script></body></html>`;
}

describe.skipIf(!chromePath)('document gate in native Chrome', { timeout: 30_000 }, () => {
  let browser: Browser;
  let fixtureServer: HttpsServer;
  let fixtureProxy: HttpServer;
  let certificateRoot: string;
  const transportSockets = new Set<Socket>();
  let db: SqliteDriver;
  let page: Page;
  let widgetRequests: string[];
  let signInReferers: Array<[string, string | undefined]>;
  let offerRequests: string[];
  let merchantDocuments: string[];

  const runBatch = (actions: BrowserAction[]) =>
    executeBrowserBatch(jobContext(db, page, 'job'), { actions }, { record: false });

  async function navigate(url: string): Promise<void> {
    await runBatch([{ kind: 'navigate', url }]);
  }

  async function nativeRef(control: string): Promise<{ ref: string; generation: number }> {
    const observation = await observePage(page);
    const line = observation.snapshot.split('\n').find((candidate) => candidate.includes(control));
    const ref = line ? refIn(line) : undefined;
    if (!ref) throw new Error(`Missing native ref for ${control}: ${observation.snapshot}`);
    return { ref, generation: observation.generation };
  }

  async function widgetFrame(): Promise<Frame> {
    const element = await page.locator('#widget').elementHandle();
    const frame = await element?.contentFrame();
    await element?.dispose();
    if (!frame) throw new Error('Widget frame missing');
    return frame;
  }

  async function assertOutOfProcess(frame: Frame): Promise<void> {
    await frame.locator('#plans').waitFor();
    await (await page.context().newCDPSession(frame)).detach();
  }

  beforeAll(async () => {
    if (!chromePath) throw new Error('Set GWS_EA_BROWSER_TEST_CHROME for the native document-gate fixture.');
    certificateRoot = fs.mkdtempSync(join(tmpdir(), 'nanoclaw-doc-gate-tls-'));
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
        '/CN=shop.example',
      ],
      { stdio: 'ignore' },
    );
    fixtureServer = createHttpsServer(
      { key: fs.readFileSync(`${certificateRoot}/key.pem`), cert: fs.readFileSync(`${certificateRoot}/cert.pem`) },
      (request, response) => {
        const url = new URL(request.url ?? '/', SHOP_ORIGIN);
        request.resume();
        if (request.headers.host === new URL(OFFERS_ORIGIN).host) {
          offerRequests.push(url.pathname);
          response.writeHead(200, { 'content-type': 'text/html' });
          response.end(offerDocument(url) ?? '<html><body>Offer details</body></html>');
        } else if (request.headers.host === new URL(WIDGET_ORIGIN).host && offerDocument(url)) {
          widgetRequests.push(url.pathname);
          response.writeHead(200, { 'content-type': 'text/html' });
          response.end(offerDocument(url));
        } else if (request.headers.host === new URL(WIDGET_ORIGIN).host) {
          widgetRequests.push(url.pathname);
          response.writeHead(200, { 'content-type': 'text/html' });
          response.end(url.pathname === '/' ? widgetHtml() : '<html><body>Plan details</body></html>');
        } else if (url.pathname === '/sw.js') {
          response.writeHead(200, { 'content-type': 'text/javascript' });
          response.end(
            `self.addEventListener('install', () => self.skipWaiting()); self.addEventListener('activate', (event) => event.waitUntil(clients.claim())); self.addEventListener('fetch', (event) => { if (event.request.mode === 'navigate' && new URL(event.request.url).pathname === '/checkout/placeorder') event.respondWith(new Response('<html><body>served by worker</body></html>', { headers: { 'content-type': 'text/html' } })); });`,
          );
        } else if (url.pathname === '/ap/signin/landing') {
          response.writeHead(200, { 'content-type': 'text/html' });
          response.end(
            '<html><body><img src="/ap/signin/pixel.png"><a id="next" href="/ap/signin/next">Next</a></body></html>',
          );
        } else if (url.pathname === '/ap/signin/pixel.png' || url.pathname === '/ap/signin/next') {
          signInReferers.push([url.pathname, request.headers.referer]);
          response.writeHead(200, { 'content-type': url.pathname.endsWith('.png') ? 'image/png' : 'text/html' });
          response.end();
        } else if (url.pathname === '/dp/B0POPUP001') {
          response.writeHead(302, { location: `${WIDGET_ORIGIN}/checkout/placeorder` });
          response.end();
        } else if (url.pathname === '/dp/B0PAYFRAME') {
          merchantDocuments.push(url.pathname);
          response.writeHead(200, { 'content-type': 'text/html' });
          response.end(widgetHostHtml(`${WIDGET_ORIGIN}/`));
        } else if (url.pathname === '/dp/B0PAYLATER') {
          merchantDocuments.push(url.pathname);
          response.writeHead(200, { 'content-type': 'text/html' });
          response.end(widgetHostHtml());
        } else if (url.pathname === '/dp/B0OFFERS01') {
          merchantDocuments.push(url.pathname);
          response.writeHead(200, { 'content-type': 'text/html' });
          response.end(offersHostHtml());
        } else if (url.pathname === '/dp/B0WORKER01') {
          merchantDocuments.push(url.pathname);
          response.writeHead(200, { 'content-type': 'text/html' });
          response.end(
            `<html><body><h1>Tea kettle</h1><script>navigator.serviceWorker.register('/sw.js').then(() => navigator.serviceWorker.ready).then(() => { document.body.dataset.worker = 'registered'; }, () => { document.body.dataset.worker = 'refused'; });</script></body></html>`,
          );
        } else {
          merchantDocuments.push(url.pathname);
          response.writeHead(200, { 'content-type': 'text/html' });
          response.end('<html><body><h1>Tea kettle</h1></body></html>');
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
    fixtureProxy.on('connection', (socket) => {
      transportSockets.add(socket);
      socket.once('close', () => transportSockets.delete(socket));
    });
    fixtureProxy.on('connect', (request, socket, head) => {
      if (
        ![SHOP_ORIGIN, WIDGET_ORIGIN, OFFERS_ORIGIN].some((origin) => request.url === `${new URL(origin).host}:443`)
      ) {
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

  let loginRoot: string;

  beforeEach(async () => {
    useAvailableBrowser();
    loginRoot = fs.mkdtempSync(join(tmpdir(), 'nanoclaw-doc-gate-logins-'));
    vi.spyOn(loginStoreModule, 'getLoginStore').mockResolvedValue(testLoginStore(loginRoot).store);
    db = await jobDb('job');
    widgetRequests = [];
    signInReferers = [];
    offerRequests = [];
    merchantDocuments = [];
    const context = await browser.newContext();
    await prepareAuthenticationIsolation(context, true);
    page = await context.newPage();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await page?.context().close();
    await db?.close();
    if (loginRoot) fs.rmSync(loginRoot, { recursive: true, force: true });
  });

  it('allows ordinary navigation inside an OOPIF and completes frame removal', async () => {
    await navigate(`${SHOP_ORIGIN}/dp/B0PAYFRAME`);
    const frame = await widgetFrame();
    await assertOutOfProcess(frame);
    expect(await runBatch([{ kind: 'click', ...(await nativeRef('link "Plan help"')) }])).toMatchObject({
      status: 'completed',
    });
    await expect.poll(() => frame.url()).toBe(`${WIDGET_ORIGIN}/help`);
    expect(widgetRequests).toEqual(['/', '/help']);

    expect(await runBatch([{ kind: 'click', ...(await nativeRef('link "Hide plans"')) }])).toMatchObject({
      status: 'completed',
    });
    expect(frame.isDetached()).toBe(true);
  });

  it('holds file choosers opened in the page and in an out-of-process frame instead of showing them', async () => {
    await secureJobPage(page);
    await navigate(`${SHOP_ORIGIN}/dp/B0PAYFRAME`);
    const frame = await widgetFrame();
    await assertOutOfProcess(frame);
    const targets = [page.mainFrame(), frame];
    for (const target of targets) await target.locator('#statement').click();
    const outcomes = await Promise.all(
      targets.map((target) =>
        target
          .locator('#statement[data-chooser]')
          .waitFor({ timeout: 600 })
          .then(
            () => 'returned',
            (error: unknown) => (error instanceof errors.TimeoutError ? 'held' : error),
          ),
      ),
    );
    expect(outcomes).toEqual(['held', 'held']);
  });

  it('refuses to start browser or purchase requests while a page-target setting cannot reach an out-of-process frame', async () => {
    await navigate(`${SHOP_ORIGIN}/dp/B0PAYFRAME`);
    await assertOutOfProcess(await widgetFrame());
    const target = await nativeRef('link "Hide plans"');
    let pageTarget = true;
    await coverPageTargets(page, async () => {
      if (!pageTarget) throw new Error('Fixture frame setup refused');
      pageTarget = false;
    });
    const batchResult = await runBatch([{ kind: 'observe' }]);
    expect(batchResult).toMatchObject({ status: 'stopped', reason: 'blocked_address', repeat_safe: true });
    expect(batchResult.actions).toBeUndefined();

    const purchaseResult = await executeBrowserPurchase(jobContext(db, page, 'job'), { target });
    expect(purchaseResult).toMatchObject({ status: 'stopped', reason: 'blocked_address', repeat_safe: true });
    expect(purchaseResult.actions).toBeUndefined();
  });

  it('does not abort when a paused OOPIF frame is removed before its navigation decision settles', async () => {
    await navigate(`${SHOP_ORIGIN}/dp/B0PAYFRAME`);
    const guard = await ensureLeanNavigationGuard(page);
    const frame = await widgetFrame();
    await assertOutOfProcess(frame);
    let reached!: () => void;
    const paused = new Promise<void>((resolve) => {
      reached = resolve;
    });
    let release!: () => void;
    const decided = new Promise<void>((resolve) => {
      release = resolve;
    });
    await guard.runWithPolicy(
      {
        async beforeNavigate() {
          reached();
          await decided;
          return 'allow';
        },
      },
      async () => {
        await frame.evaluate("location.assign('/help')");
        await paused;
        await page.evaluate("document.getElementById('widget').remove()");
        await expect.poll(() => frame.isDetached()).toBe(true);
        release();
        await page.evaluate('0');
      },
    );
    expect(widgetRequests).toEqual(['/']);
  });

  it('strips the Referer from what a sign-in scope loads, documents and subresources alike', async () => {
    const guard = await ensureLeanNavigationGuard(page);
    const landing = `${SHOP_ORIGIN}/ap/signin/landing`;
    const visit = async (scope: { stripReferrer?: boolean }) =>
      guard.runWithPolicy(scope, async () => {
        await page.goto(landing, { waitUntil: 'load' });
        await Promise.all([page.waitForURL('**/ap/signin/next'), page.click('#next')]);
      });
    await visit({ stripReferrer: true });
    expect(signInReferers).toEqual([
      ['/ap/signin/pixel.png', undefined],
      ['/ap/signin/next', undefined],
    ]);
    signInReferers = [];
    await visit({});
    expect(signInReferers).toEqual([
      ['/ap/signin/pixel.png', landing],
      ['/ap/signin/next', landing],
    ]);
  });

  it('still refuses a denied navigation that resolves after its operation scope ended', async () => {
    const guard = await ensureLeanNavigationGuard(page);
    let reached!: () => void;
    const paused = new Promise<void>((resolve) => {
      reached = resolve;
    });
    let release!: () => void;
    const decided = new Promise<void>((resolve) => {
      release = resolve;
    });
    let leaving: Promise<unknown> = Promise.resolve();
    await guard.runWithPolicy(
      {
        async beforeNavigate() {
          reached();
          await decided;
          return 'site_busy';
        },
      },
      async () => {
        leaving = page.goto(`${SHOP_ORIGIN}/dp/B012345678`).catch((error: unknown) => error);
        await paused;
      },
    );
    await guard.runWithPolicy({}, async () => {
      release();
      expect(String(await leaving)).toContain('ERR_BLOCKED_BY_CLIENT');
    });
  });

  it('never lets a service worker register and bypass the document gate', async () => {
    await navigate(`${SHOP_ORIGIN}/dp/B0WORKER01`);
    await ensureLeanNavigationGuard(page);
    await page.locator('body[data-worker]').waitFor({ timeout: 10_000 });
    expect(await page.locator('body').getAttribute('data-worker')).toBe('refused');
    expect(await page.content()).not.toContain('served by worker');
  });
});
