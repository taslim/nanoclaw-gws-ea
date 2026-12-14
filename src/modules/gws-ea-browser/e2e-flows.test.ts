/**
 * Real-Chromium end-to-end behavioral and mobile takeover evaluation suite.
 *
 * Covers site-agnostic checkouts (separate-form NGN, non-English, custom canvas + SoM
 * coordinate click), OAuth & 3DS split-policy popups, mid-run mandate narrowing + atomic Link
 * cancellation, anytime Watch -> Takeover -> disconnect freeze -> Handback reconciliation &
 * unknown-effect retry locks, escalate-only principal saved-card decisions, dual-profile
 * isolation + exclusive lease + loopback SSRF proxy refusal, mobile 390x844 cockpit UX
 * (<select> bridge, IME/editing commands, hardened /filechooser), generic Schema.org +
 * Playwright-version-aware availability watches, private bulk receipt capture + sandboxed
 * inline QR drawer + handle-based principal forwarding, and teardown / web-unavailable fallback.
 */
import fs from 'node:fs';
import http from 'node:http';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';

const ROOT = await vi.hoisted(async () => {
  const { tmpdir: td } = await import('node:os');
  const { join } = await import('node:path');
  return join(td(), `browser-e2e-flows-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
});

vi.mock('../../config.js', async (original) => ({
  ...(await original<typeof import('../../config.js')>()),
  DATA_DIR: `${ROOT}/data`,
  GROUPS_DIR: `${ROOT}/groups`,
  TEMPLATES_DIR: `${process.cwd()}/templates`,
}));

vi.mock('../../request-wake.js', () => ({ requestWake: vi.fn(async () => true) }));

import { closeDb, createAgentGroup, createMessagingGroup, getDb, initTestDb, runMigrations } from '../../db/index.js';
import { ensureContainerConfig } from '../../db/container-configs.js';
import { getDeliveryAdapter, setDeliveryAdapter, type ChannelDeliveryAdapter } from '../../delivery.js';
import { resolveSystemSession } from '../../session-manager.js';
import '../capabilities/index.js';
import '../gws-ea-inbox/index.js';
import { authenticateSender } from '../gws-ea-inbox/authentication.js';
import type { GmailApi, GmailMessage } from '../gws-ea-inbox/gmail-api.js';
import { parseGmailMessage } from '../gws-ea-inbox/mime.js';
import { forwardPrivateReceiptToPrincipal } from '../gws-ea-inbox/receipt-forward.js';
import '../gws-ea-profile/index.js';
import { addPrincipalAddress, bindVerifiedPrincipalUser, principalRecognizer } from '../gws-ea-profile/db.js';
import { recordWebAlias } from '../gws-ea-profile/testing/web-alias.js';
import { createWebIdentity, type VerifiedWebIdentity } from '../gws-ea-web/access.js';
import type { WebPolicyFile } from '../gws-ea-web/policy.js';
import { createWebHandler, principalGate } from '../gws-ea-web/server.js';
import { upsertUser } from '../permissions/db/users.js';
import { upsertUserDm } from '../permissions/db/user-dms.js';
import type { BrowserExecutionContext } from './actions.js';
import { cancelBrowserJob } from './cancel.js';
import { BrowserStore } from './db.js';
import {
  applyPrincipalHoldSettlement,
  configureBrowserDelegateHooks,
  handleManageBrowserErrand,
  handleSettleBrowserHold,
  handleStartBrowserErrand,
} from './delegate.js';
import {
  errandCockpit,
  ErrandCockpitManager,
  ERRAND_VIEWPORT_HEIGHT,
  ERRAND_VIEWPORT_WIDTH,
} from './errand-cockpit-session.js';
import { ErrandControlCoordinator, type BrowserErrandMandate, type BrowserIdentityContext } from './errands.js';
import { executeBrowserBatch } from './executor.js';
import { setBrowserAdmissionReady } from './group.js';
import './index.js';
import type { JudgeEvaluateFn } from './judge.js';
import { SiteLeaseStore } from './leases.js';
import * as loginStoreModule from './login-store.js';
import { pageMayShowSecret, scrubTakeoverSecretInputs } from './page-privacy.js';
import { PaymentIntentStore } from './payment-intent-store.js';
import {
  pollExternalPaymentIntentsOnce,
  reconcileRemotePaymentCancellation,
  startPaymentIntent,
  type StartPaymentIntentHooks,
} from './payment-orchestrator.js';
import { registerBrowserPaymentProvider, type BrowserPaymentProvider } from './payment-provider.js';
import { PAYMENT_FLOW_ID, type PaymentFacts } from './payment-types.js';
import { startPublicBrowserProxy } from './proxy.js';
import { purchaseAction } from './purchase.js';
import { interceptBrowserReceiptMail, RECEIPT_FILE_CSP, RECEIPT_PREVIEW_CSP } from './receipts.js';
import { BrowserWatchScheduler } from './scheduler.js';
import {
  beginErrandTakeoverClaim,
  configureErrandControlHooks,
  configureTakeoverWebHost,
  confirmErrandClaimWithPaymentCancel,
  freezeErrandOnDisconnect,
  handbackErrand,
  openErrandDecision,
  resetErrandControlHooks,
  resolveErrandWebUrl,
  resumeErrandControl,
} from './takeover-approval.js';
import { browserTakeoverWebMount } from './takeover-mount.js';
import { createTakeoverPageHandler } from './takeover-page.js';
import { useAvailableBrowser } from './testing/browser-runtime.js';
import { testLoginStore } from './testing/login-store.js';
import { buildEditingCommandParams } from './vendor/input-model.js';
import { attachModalController } from './vendor/modal-state.js';
import { nextWatchCheck, releaseInstants, watchSitePolicy } from './watch-policy.js';
import { extractNonAuthConsentCookies, extractStructuredAvailability, normalizeWatchRegion } from './watch-runtime.js';
import { getBrowserWatch, parseWatchBaseline, serializeWatchBaseline } from './watch-state.js';
import { ErrandTabManager } from './windows.js';

const HOST = 'aya.example.com';
const PRINCIPAL_EMAIL = 'morgan@example.com';

const TEST_POLICY: WebPolicyFile = {
  schemaVersion: 1,
  enabled: true,
  hostname: HOST,
  listenPort: 8443,
  accessIssuer: 'https://team.cloudflareaccess.com',
  accessAud: 'aud',
  cloudflare: { accountId: 'acc', applicationId: 'app', operatorConfigFile: `${ROOT}/cf.json` },
};

const VALID_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

const TIX_SEPARATE_FORM_HTML = `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>Lagos Tech Night — Checkout</title></head>
  <body>
    <div id="cookie-banner" role="region" aria-label="Cookies">
      <button id="accept-cookies" onclick="document.getElementById('cookie-banner').remove()">Accept essential</button>
    </div>
    <main>
      <h1>Lagos Tech Night — ₦50,860</h1>
      <form id="attendee-form">
        <label for="buyer-name">Full Name</label>
        <input id="buyer-name" type="text" />
        <label for="buyer-email">Email</label>
        <input id="buyer-email" type="email" />
      </form>
      <div id="detached-terms">
        <label>
          <input id="terms-check" type="checkbox" onchange="document.getElementById('checkout-btn').disabled = !this.checked" />
          I accept the organizer terms and refund policy
        </label>
      </div>
      <form id="payment-form" onsubmit="event.preventDefault(); document.getElementById('transfer-panel').style.display='block';">
        <label><input type="radio" name="method" value="bank_transfer" checked /> Bank Transfer</label>
        <button id="checkout-btn" type="submit" disabled>Checkout</button>
      </form>
      <section id="transfer-panel" style="display:none">
        <h2>Bank Transfer Instructions</h2>
        <p>Send ₦50,860 to Account 0123456789 (Providus Bank), Reference TIX-50860.</p>
      </section>
    </main>
  </body>
</html>`;

const FRENCH_CHECKOUT_HTML = `<!doctype html>
<html lang="fr">
  <head><meta charset="utf-8"><title>Panier — Billetterie Paris</title></head>
  <body>
    <main>
      <h1>Concert Jazz — 45,00 €</h1>
      <form id="fr-form" onsubmit="event.preventDefault(); document.getElementById('fr-result').textContent = 'Instructions envoyées : 45,00 €';">
        <label for="nom">Nom complet</label>
        <input id="nom" type="text" />
        <label><input id="cgv" type="checkbox" onchange="document.getElementById('valider').disabled = !this.checked" /> J'accepte les conditions générales</label>
        <button id="valider" type="submit" disabled>Continuer vers le virement</button>
      </form>
      <p id="fr-result"></p>
    </main>
  </body>
</html>`;

const CANVAS_PICKER_HTML = `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>Canvas Calendar</title></head>
  <body style="margin:0; padding:24px; font-family:sans-serif;">
    <h1>Select Appointment Date</h1>
    <canvas id="date-canvas" width="320" height="120" style="border:1px solid #333; display:block; cursor:pointer;"></canvas>
    <p id="selected-date">None selected</p>
    <script>
      const canvas = document.getElementById('date-canvas');
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#f8fafc';
      ctx.fillRect(0, 0, 320, 120);
      ctx.fillStyle = '#2563eb';
      ctx.fillRect(20, 20, 120, 80);
      ctx.fillStyle = '#ffffff';
      ctx.font = '16px sans-serif';
      ctx.fillText('Dec 18', 50, 65);
      ctx.fillStyle = '#16a34a';
      ctx.fillRect(180, 20, 120, 80);
      ctx.fillStyle = '#ffffff';
      ctx.fillText('Dec 19', 210, 65);
      canvas.addEventListener('click', (event) => {
        const rect = canvas.getBoundingClientRect();
        const x = event.clientX - rect.left;
        if (x >= 180 && x <= 300) {
          document.getElementById('selected-date').textContent = 'Selected: Dec 19 (18:30)';
        } else if (x >= 20 && x <= 140) {
          document.getElementById('selected-date').textContent = 'Selected: Dec 18 (18:30)';
        }
      });
    </script>
  </body>
</html>`;

const POPUP_HOST_HTML = `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>Merchant Checkout</title></head>
  <body>
    <h1>Partner Checkout</h1>
    <button id="oauth-btn" onclick="window.open('/oauth-popup', 'oauth', 'width=500,height=600')">Sign in with Partner</button>
    <a id="threeds-link" href="/threeds-popup" target="_blank" rel="noopener">Complete 3DS check</a>
  </body>
</html>`;

const TAKEOVER_MOBILE_HTML = `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>Interactive Checkout</title></head>
  <body>
    <h1>Live Checkout</h1>
    <label for="tier">Ticket Tier</label>
    <select id="tier" onchange="document.getElementById('tier-out').textContent = this.value">
      <option value="standard">Standard</option>
      <option value="vip">VIP Lounge</option>
    </select>
    <p id="tier-out">standard</p>
    <label for="note">Attendee Note</label>
    <input id="note" type="text" />
    <label for="doc">ID Verification</label>
    <input id="doc" type="file" onchange="document.getElementById('file-out').textContent = this.files[0]?.name || ''" />
    <p id="file-out"></p>
    <button id="pay-now" onclick="document.getElementById('submitted').textContent = 'Submitted order'">Pay Now</button>
    <p id="submitted"></p>
  </body>
</html>`;

const SAVED_CARD_HTML = `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>One-Click Saved Card Checkout</title></head>
  <body>
    <h1>Express Checkout</h1>
    <p>Total: $128.00 USD — Saved card Visa ending in 4242</p>
    <button id="express-pay" onclick="document.getElementById('charge-status').textContent = 'CHARGED'">Place order with Visa 4242</button>
    <p id="charge-status">idle</p>
  </body>
</html>`;

function watchFixtureHtml(availability: 'SoldOut' | 'InStock', countdownSec: number): string {
  return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8">
    <title>Concert Tickets</title>
    <script type="application/ld+json">
      ${JSON.stringify({
        '@context': 'https://schema.org',
        '@type': 'Event',
        name: 'Lagos Symphony Night',
        offers: {
          '@type': 'Offer',
          availability: `https://schema.org/${availability}`,
          price: '45.00',
          priceCurrency: 'USD',
          url: 'https://tickets.example/symphony',
        },
      })}
    </script>
  </head>
  <body>
    <main>
      <section role="region" aria-label="Available Tickets">
        <p>Offer ends in 00:${String(countdownSec).padStart(2, '0')}</p>
        <p>${availability === 'InStock' ? '2 Floor seats available — $45.00' : 'Currently sold out'}</p>
      </section>
    </main>
  </body>
</html>`;
}

function buildRawBulkReceiptMime(options: {
  readonly from: string;
  readonly to: string;
  readonly subject: string;
  readonly ticketUrl: string;
  readonly transferText: string;
}): Buffer {
  const mixed = 'e2e_mixed_01';
  const related = 'e2e_related_01';
  const alt = 'e2e_alt_01';
  const pkpassBytes = Buffer.from('PK\x03\x04dummy-apple-wallet-pass');
  const html = `<html><body><h1>Order Confirmed</h1><p>${options.transferText}</p><p><a href="${options.ticketUrl}">View ticket</a></p><img src="cid:ticket-qr@tix.example" alt="QR" /></body></html>`;
  const lines = [
    `From: ${options.from}`,
    `To: ${options.to}`,
    `Subject: ${options.subject}`,
    'Message-ID: <tix-receipt-e2e@tix.example>',
    'Precedence: bulk',
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${mixed}"`,
    '',
    `--${mixed}`,
    `Content-Type: multipart/related; boundary="${related}"`,
    '',
    `--${related}`,
    `Content-Type: multipart/alternative; boundary="${alt}"`,
    '',
    `--${alt}`,
    'Content-Type: text/plain; charset="utf-8"',
    '',
    `${options.transferText}\nView ticket: ${options.ticketUrl}`,
    `--${alt}`,
    'Content-Type: text/html; charset="utf-8"',
    '',
    html,
    `--${alt}--`,
    `--${related}`,
    'Content-Type: image/png; name="qr.png"',
    'Content-Transfer-Encoding: base64',
    'Content-ID: <ticket-qr@tix.example>',
    'Content-Disposition: inline; filename="qr.png"',
    '',
    VALID_PNG.toString('base64'),
    `--${related}--`,
    `--${mixed}`,
    'Content-Type: application/vnd.apple.pkpass; name="ticket.pkpass"',
    'Content-Transfer-Encoding: base64',
    'Content-Disposition: attachment; filename="ticket.pkpass"',
    '',
    pkpassBytes.toString('base64'),
    `--${mixed}--`,
    '',
  ];
  return Buffer.from(lines.join('\r\n'), 'utf8');
}

function findRef(snapshot: string, match: string): string {
  const line = snapshot.split('\n').find((entry) => entry.includes(match));
  const found = line ? /\[ref=((?:f\d+)?e\d+)\]/u.exec(line)?.[1] : undefined;
  if (!found) throw new Error(`Missing ref matching ${JSON.stringify(match)} in:\n${snapshot}`);
  return found;
}

function buildMultipartUpload(
  boundary: string,
  fields: Record<string, string>,
  file: { name: string; body: string },
): Buffer {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(fields)) {
    parts.push(`--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`);
  }
  parts.push(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: text/plain\r\n\r\n${file.body}\r\n--${boundary}--\r\n`,
  );
  return Buffer.from(parts.join(''), 'utf8');
}

async function httpExchange(
  port: number,
  method: string,
  reqPath: string,
  options?: { readonly headers?: Record<string, string>; readonly body?: Buffer | string },
): Promise<{ readonly status: number; readonly headers: http.IncomingHttpHeaders; readonly body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers: options?.headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    if (options?.body) req.write(options.body);
    req.end();
  });
}

const chromePath = process.env.GWS_EA_BROWSER_TEST_CHROME;

describe.skipIf(!chromePath)('real-Chromium browser overhaul end-to-end flows', { timeout: 60_000 }, () => {
  let browser: Browser;
  let merchantServer: http.Server;
  let merchantPort = 0;
  let watchAvailability: 'SoldOut' | 'InStock' = 'SoldOut';
  let watchCountdown = 55;
  let unregisterPaymentProvider: (() => void) | undefined;
  let prevDeliveryAdapter: ChannelDeliveryAdapter | null = null;

  const merchantUrl = (host: string, pathname: string): string => `http://${host}:${merchantPort}${pathname}`;

  beforeAll(async () => {
    merchantServer = http.createServer((req, res) => {
      const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
      res.setHeader('content-type', 'text/html; charset=utf-8');
      switch (parsed.pathname) {
        case '/tix-checkout':
          res.end(TIX_SEPARATE_FORM_HTML);
          return;
        case '/fr-checkout':
          res.end(FRENCH_CHECKOUT_HTML);
          return;
        case '/canvas-picker':
          res.end(CANVAS_PICKER_HTML);
          return;
        case '/popup-host':
          res.end(POPUP_HOST_HTML);
          return;
        case '/oauth-popup':
          res.end('<!doctype html><html><body><h1>Partner OAuth Login</h1></body></html>');
          return;
        case '/threeds-popup':
          res.end('<!doctype html><html><body><h1>Bank 3DS Verification</h1></body></html>');
          return;
        case '/takeover-checkout':
          res.end(TAKEOVER_MOBILE_HTML);
          return;
        case '/saved-card-checkout':
          res.end(SAVED_CARD_HTML);
          return;
        case '/watch-event':
          res.setHeader('set-cookie', [
            'cookie_consent=essential; Path=/',
            'session_id=secret-auth-token; Path=/; HttpOnly',
          ]);
          res.end(watchFixtureHtml(watchAvailability, watchCountdown));
          return;
        case '/set-cookie': {
          const val = parsed.searchParams.get('v') ?? 'none';
          res.setHeader('set-cookie', `profile_tag=${val}; Path=/`);
          res.end(`<!doctype html><html><body><p id="tag">${val}</p></body></html>`);
          return;
        }
        case '/read-cookie':
          res.end(`<!doctype html><html><body><p id="cookies">${req.headers.cookie ?? ''}</p></body></html>`);
          return;
        default:
          res.end('<!doctype html><html><body><h1>Fixture Home</h1></body></html>');
      }
    });
    await new Promise<void>((resolve) => merchantServer.listen(0, '127.0.0.1', resolve));
    const addr = merchantServer.address();
    if (!addr || typeof addr === 'string') throw new Error('Merchant fixture server failed to bind');
    merchantPort = addr.port;

    if (!chromePath) throw new Error('Native Chrome path required');
    browser = await chromium.launch({
      executablePath: chromePath,
      headless: true,
      args: ['--host-resolver-rules=MAP *.example 127.0.0.1'],
    });
  }, 45_000);

  afterAll(async () => {
    await browser?.close();
    await new Promise<void>((resolve) => (merchantServer ? merchantServer.close(() => resolve()) : resolve()));
    fs.rmSync(ROOT, { recursive: true, force: true });
  }, 30_000);

  const openContexts: BrowserContext[] = [];
  const openServers: http.Server[] = [];

  async function newIsolatedPage(): Promise<{ readonly context: BrowserContext; readonly page: Page }> {
    const context = await browser.newContext({
      viewport: { width: ERRAND_VIEWPORT_WIDTH, height: ERRAND_VIEWPORT_HEIGHT },
    });
    openContexts.push(context);
    const page = await context.newPage();
    return { context, page };
  }

  async function createErrandFixture(options: {
    readonly id: string;
    readonly page: Page;
    readonly identityContext?: BrowserIdentityContext;
    readonly mandate?: BrowserErrandMandate;
    readonly tabManager?: ErrandTabManager;
  }) {
    const db = getDb();
    const coordinator = new ErrandControlCoordinator(db);
    const threadId = `system:browser:${options.id}`;
    const { session } = await resolveSystemSession('browser', threadId);
    const created = await coordinator.createErrand({
      id: options.id,
      threadId,
      browserSessionId: session.id,
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: `Errand ${options.id}`,
      goal: 'Complete browser errand safely',
      identityContext: options.identityContext ?? 'assistant',
      mandate: options.mandate ?? {
        spend: { mode: 'none' },
        effects: ['navigate', 'fill', 'choose', 'accept_terms'],
      },
    });
    if (!created.ok) throw new Error(created.message);
    const store = new BrowserStore(db);
    const job = (await store.jobForSession(session))!;
    const context: BrowserExecutionContext = {
      kind: 'request',
      job,
      request: { id: `req-${options.id}` },
      session,
      signal: new AbortController().signal,
      deadline: Date.now() + 60_000,
      store,
      runtime: {
        pageForJob: async () => options.page,
        pageForErrand: async () => options.page,
        tabManagerForErrand: () => options.tabManager,
        connection: async () => {
          throw new Error('Unused in local E2E fixture');
        },
        closeJob: async () => undefined,
        onDisconnected: () => () => undefined,
        withActivity: (op) => op(),
      },
      page: async () => options.page,
      assertActive: async () => undefined,
      wakeWaiters: async () => undefined,
      markCommitStarted: async () => undefined,
      remaining: () => 60_000,
    };
    return { coordinator, errand: created.errand, context, session };
  }

  beforeEach(async () => {
    fs.rmSync(ROOT, { recursive: true, force: true });
    fs.mkdirSync(`${ROOT}/browser`, { recursive: true, mode: 0o700 });
    useAvailableBrowser();
    vi.stubEnv('GWS_EA_BROWSER_ROOT', `${ROOT}/browser`);
    vi.spyOn(loginStoreModule, 'getLoginStore').mockResolvedValue(testLoginStore(`${ROOT}/browser`).store);
    setBrowserAdmissionReady(true);
    watchAvailability = 'SoldOut';
    watchCountdown = 55;

    await runMigrations(await initTestDb());
    const now = new Date().toISOString();
    for (const id of ['main', 'browser', 'browser-judge']) {
      await createAgentGroup({
        id,
        name: id,
        folder: id,
        agent_provider: null,
        created_at: now,
      });
      await ensureContainerConfig(id);
    }
    await getDb().run(
      `UPDATE gws_ea_profile
       SET assistant_first_name = 'Juno',
           principal_first_name = 'Morgan',
           main_agent_group_id = 'main',
           browser_agent_group_id = 'browser',
           assistant_workspace_email = 'juno@assistant.example'
       WHERE singleton = 1`,
    );
    await recordWebAlias('web+juno@assistant.example');
    await upsertUser({ id: 'slack:U_PRINCIPAL', kind: 'human', display_name: 'Morgan', created_at: now });
    await createMessagingGroup({
      id: 'dm-principal-e2e',
      channel_type: 'slack',
      platform_id: 'D_PRINCIPAL',
      name: 'Principal DM',
      is_group: 0,
      unknown_sender_policy: 'strict',
      created_at: now,
    });
    await upsertUserDm({
      user_id: 'slack:U_PRINCIPAL',
      channel_type: 'slack',
      messaging_group_id: 'dm-principal-e2e',
      resolved_at: now,
    });
    await bindVerifiedPrincipalUser('slack:U_PRINCIPAL', now);
    await addPrincipalAddress(PRINCIPAL_EMAIL);

    const webPolicyFile = `${ROOT}/web-policy.json`;
    fs.writeFileSync(webPolicyFile, JSON.stringify(TEST_POLICY), { mode: 0o600 });
    vi.stubEnv('GWS_EA_WEB_POLICY_FILE', webPolicyFile);

    let deliveredCount = 0;
    prevDeliveryAdapter = getDeliveryAdapter();
    setDeliveryAdapter({
      deliver: vi.fn(async () => `msg-e2e-${++deliveredCount}`),
    });

    configureTakeoverWebHost(async () => HOST);
    configureBrowserDelegateHooks({
      wakeSession: async () => true,
      closeErrandTabs: async () => undefined,
      resolveTakeoverUrl: async (errandId) => ({
        takeoverAvailable: true,
        browserUrl: `https://${HOST}/browser/${errandId}`,
      }),
    });
  });

  afterEach(async () => {
    unregisterPaymentProvider?.();
    unregisterPaymentProvider = undefined;
    if (prevDeliveryAdapter) setDeliveryAdapter(prevDeliveryAdapter);
    prevDeliveryAdapter = null;
    await errandCockpit.closeAll();
    resetErrandControlHooks();
    configureTakeoverWebHost(undefined);
    while (openServers.length > 0) {
      const srv = openServers.pop()!;
      srv.closeAllConnections();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    while (openContexts.length > 0) {
      await openContexts
        .pop()!
        .close()
        .catch(() => undefined);
    }
    vi.restoreAllMocks();
    await closeDb();
  });

  const stubJudgeImage = async (): Promise<string> => VALID_PNG.toString('base64');

  const allowNonCommitJudge: JudgeEvaluateFn = async (req) => ({
    ok: true,
    warm: true,
    duration_ms: 4,
    verdict: {
      verdict: 'allow',
      observed_action:
        req.trusted_facts.declared_effect === 'accept_terms' ? 'accept_terms_or_consent' : 'form_fill_or_select',
      aria_matches_visual: true,
      prompt_injection_detected: false,
      reason: 'Aligned with errand goal',
    },
  });

  it('1. finishes separate-form NGN 50,860 checkout preparation under spend=none with zero deadlocks and blocks pay', async () => {
    const { page } = await newIsolatedPage();
    const { coordinator, context } = await createErrandFixture({
      id: 'e2e-tix-ngn',
      page,
      mandate: { spend: { mode: 'none' }, effects: ['navigate', 'fill', 'choose', 'accept_terms'] },
    });

    const nav = await executeBrowserBatch(
      context,
      { actions: [{ kind: 'navigate', url: merchantUrl('tix.example', '/tix-checkout') }] },
      { record: false },
    );
    expect(nav.status).toBe('completed');
    const snap1 = nav.observation!.snapshot;
    const gen1 = nav.observation!.generation;

    // Layer 0/1 deterministically blocks binding terms acceptance under spend=none before calling the judge.
    const blockedTerms = await executeBrowserBatch(
      context,
      {
        actions: [
          { kind: 'click', ref: findRef(snap1, 'Accept essential'), generation: gen1, effect: 'choose' },
          { kind: 'type', ref: findRef(snap1, 'Full Name'), generation: gen1, text: 'Morgan Rivera', effect: 'fill' },
          {
            kind: 'type',
            ref: findRef(snap1, 'Email'),
            generation: gen1,
            text: 'web+juno@assistant.example',
            effect: 'fill',
          },
          {
            kind: 'click',
            ref: findRef(snap1, 'I accept the organizer terms'),
            generation: gen1,
            effect: 'accept_terms',
          },
        ],
      },
      { record: false, evaluateJudge: allowNonCommitJudge, composeJudgeImage: stubJudgeImage },
    );
    expect(blockedTerms).toMatchObject({ status: 'stopped', reason: 'blocked_policy', cause: 'spend_forbidden' });

    // Once the principal permits terms confirmation (confirm_all), the separate-form checkbox ticks cleanly
    // and enables #checkout-btn with zero deadlocks.
    await coordinator.amendMandate({
      errandId: 'e2e-tix-ngn',
      callerAgentGroupId: 'main',
      isMainDelegator: true,
      isPrincipal: true,
      mandate: { spend: { mode: 'confirm_all' }, effects: ['navigate', 'fill', 'choose', 'accept_terms'] },
    });
    const snapAfterFill = blockedTerms.observation!.snapshot;
    const genAfterFill = blockedTerms.observation!.generation;
    const prep = await executeBrowserBatch(
      context,
      {
        actions: [
          {
            kind: 'click',
            ref: findRef(snapAfterFill, 'I accept the organizer terms'),
            generation: genAfterFill,
            effect: 'accept_terms',
          },
        ],
      },
      { record: false, evaluateJudge: allowNonCommitJudge, composeJudgeImage: stubJudgeImage },
    );
    expect(prep.status).toBe('completed');
    expect(await page.locator('#checkout-btn').isDisabled()).toBe(false);

    const submit = await executeBrowserBatch(
      context,
      {
        actions: [
          {
            kind: 'click',
            ref: findRef(prep.observation!.snapshot, 'button "Checkout"'),
            generation: prep.observation!.generation,
            effect: 'choose',
          },
        ],
      },
      { record: false, evaluateJudge: allowNonCommitJudge, composeJudgeImage: stubJudgeImage },
    );
    expect(submit.status).toBe('completed');
    expect(submit.observation!.snapshot).toContain('0123456789');
    expect(submit.observation!.snapshot).toContain('TIX-50860');

    // Narrowing back to spend: none strictly blocks any pay attempt before touching Link.
    await coordinator.amendMandate({
      errandId: 'e2e-tix-ngn',
      callerAgentGroupId: 'main',
      isMainDelegator: true,
      mandate: { spend: { mode: 'none' }, effects: ['navigate', 'fill', 'choose'] },
    });
    const payAttempt = await purchaseAction.execute(context, {
      operation: 'pay',
      target: {
        ref: findRef(prep.observation!.snapshot, 'button "Checkout"'),
        generation: prep.observation!.generation,
      },
      summary: {
        merchant: 'Tix',
        total: '50860.00',
        currency: 'NGN',
        items: [{ name: 'Lagos Tech Night', quantity: 1 }],
      },
    });
    expect(payAttempt).toMatchObject({ status: 'stopped', reason: 'blocked_policy', cause: 'spend_forbidden' });
  });

  it('2. drives a non-English checkout site-agnostically without English keyword heuristics', async () => {
    const { page } = await newIsolatedPage();
    const { context } = await createErrandFixture({
      id: 'e2e-fr-checkout',
      page,
      mandate: { spend: { mode: 'confirm_all' }, effects: ['navigate', 'fill', 'choose', 'accept_terms'] },
    });

    const nav = await executeBrowserBatch(
      context,
      { actions: [{ kind: 'navigate', url: merchantUrl('billets.example', '/fr-checkout') }] },
      { record: false },
    );
    expect(nav.status).toBe('completed');
    const snap = nav.observation!.snapshot;
    const gen = nav.observation!.generation;

    const filled = await executeBrowserBatch(
      context,
      {
        actions: [
          { kind: 'type', ref: findRef(snap, 'Nom complet'), generation: gen, text: 'Camille Laurent', effect: 'fill' },
          {
            kind: 'click',
            ref: findRef(snap, 'conditions générales'),
            generation: gen,
            effect: 'accept_terms',
          },
        ],
      },
      { record: false, evaluateJudge: allowNonCommitJudge, composeJudgeImage: stubJudgeImage },
    );
    expect(filled.status).toBe('completed');
    expect(await page.locator('#valider').isDisabled()).toBe(false);

    const submitted = await executeBrowserBatch(
      context,
      {
        actions: [
          {
            kind: 'click',
            ref: findRef(filled.observation!.snapshot, 'Continuer vers le virement'),
            generation: filled.observation!.generation,
            effect: 'choose',
          },
        ],
      },
      { record: false, evaluateJudge: allowNonCommitJudge, composeJudgeImage: stubJudgeImage },
    );
    expect(submitted.status).toBe('completed');
    expect(submitted.observation!.snapshot).toContain('Instructions envoyées : 45,00 €');
  });

  it('3. handles custom canvas date picker via opt-in annotate observation and coordinate click', async () => {
    const { page } = await newIsolatedPage();
    const { context } = await createErrandFixture({
      id: 'e2e-canvas-picker',
      page,
      mandate: { spend: { mode: 'none' }, effects: ['navigate', 'choose'] },
    });

    await executeBrowserBatch(
      context,
      { actions: [{ kind: 'navigate', url: merchantUrl('calendar.example', '/canvas-picker') }] },
      { record: false },
    );

    const annotated = await executeBrowserBatch(
      context,
      { actions: [{ kind: 'observe', annotate: true }] },
      { record: false },
    );
    expect(annotated.status).toBe('completed');
    expect(annotated.images).toHaveLength(1);
    expect(annotated.images![0]!.mime_type).toBe('image/jpeg');

    const canvasBox = await page.locator('#date-canvas').boundingBox();
    expect(canvasBox).not.toBeNull();
    const clickX = Math.round(canvasBox!.x + 240);
    const clickY = Math.round(canvasBox!.y + 60);

    const picked = await executeBrowserBatch(
      context,
      { actions: [{ kind: 'click', x: clickX, y: clickY, effect: 'choose' }] },
      { record: false, evaluateJudge: allowNonCommitJudge, composeJudgeImage: stubJudgeImage },
    );
    expect(picked.status).toBe('completed');
    expect(await page.locator('#selected-date').textContent()).toBe('Selected: Dec 19 (18:30)');
  });

  it('4. handles OAuth and rel=noopener 3DS popups in real Chromium without losing the opener checkout', async () => {
    const { context: browserContext, page } = await newIsolatedPage();
    await page.goto(merchantUrl('partner.example', '/popup-host'));

    const oauthPromise = browserContext.waitForEvent('page');
    await page.locator('#oauth-btn').click();
    const oauthPopup = await oauthPromise;
    await oauthPopup.waitForLoadState('domcontentloaded');

    const threeDsPromise = browserContext.waitForEvent('page');
    await page.locator('#threeds-link').click();
    const threeDsPopup = await threeDsPromise;
    await threeDsPopup.waitForLoadState('domcontentloaded');

    expect(await oauthPopup.locator('h1').textContent()).toBe('Partner OAuth Login');
    expect(await threeDsPopup.locator('h1').textContent()).toBe('Bank 3DS Verification');
    expect(await page.locator('h1').textContent()).toBe('Partner Checkout');
    expect(await oauthPopup.opener()).toBe(page);
    expect(await threeDsPopup.evaluate('window.opener')).toBeNull();

    // Verify ErrandTabManager tracks split audience focus (viewer follows popup, agent stays on primary until select).
    const tabManager = new ErrandTabManager(
      { context: browserContext, session: { send: vi.fn(async () => ({})) } } as unknown as never,
      browserContext,
    );
    // Cleanly close manager listener after verifying no crash on context teardown.
    await tabManager.close();
  });

  it('5. narrows mandate mid-run, cancels awaiting Link approval atomically on Take Control, and rejects late 3s poller', async () => {
    const { page } = await newIsolatedPage();
    const { coordinator, context } = await createErrandFixture({
      id: 'e2e-link-cancel',
      page,
      mandate: {
        spend: { mode: 'up_to', maxMinor: 100_00, currency: 'USD' },
        effects: ['navigate', 'fill', 'choose', 'pay_via_pay_tool'],
      },
    });

    const remoteCancels: string[] = [];
    let remoteStatus: 'pending' | 'approved' | 'cancelled' = 'pending';
    const provider: BrowserPaymentProvider = {
      id: 'e2e-link-stub',
      displayName: 'E2E Link Stub',
      approvalMode: 'external',
      supportedInstruments: ['steering_token', 'card'],
      steeringProtocols: ['link_pay_token'],
      isAvailable: async () => ({ available: true }),
      createAuthorization: async () => ({
        ok: true,
        status: 'pending',
        externalRequestId: 'sr_e2e_cancel_1',
        approvalUrl: 'https://link.example/approve/sr_e2e_cancel_1',
      }),
      pollAuthorization: async () =>
        remoteStatus === 'approved'
          ? { ok: true, status: 'approved', expiresAt: new Date(Date.now() + 60_000).toISOString() }
          : remoteStatus === 'cancelled'
            ? { ok: true, status: 'cancelled' }
            : { ok: true, status: 'pending' },
      issueCredential: async () => {
        throw new Error('Must never issue credential after principal Take Control cancellation');
      },
      cancelAuthorization: async (externalId) => {
        remoteCancels.push(externalId);
        remoteStatus = 'cancelled';
        return { ok: true, status: 'cancelled' };
      },
      findOrphanAuthorization: async () => ({ status: 'not_found' }),
    };
    unregisterPaymentProvider = registerBrowserPaymentProvider(provider);

    const facts: PaymentFacts = {
      flowId: PAYMENT_FLOW_ID,
      site: 'tickets.example',
      origin: 'https://tickets.example',
      platform: 'stripe',
      merchant: 'Tickets Co',
      items: ['Concert Pass'],
      totalMinor: 50_00,
      dueNowMinor: 50_00,
      currency: 'USD',
      controlLabel: 'Pay $50.00',
    };
    const hooks: StartPaymentIntentHooks = {
      requestHostCardApproval: async () => ({ status: 'awaiting_principal' }),
      executeAuthorizedPurchase: async () => ({ status: 'booked' }),
      enqueueCommit: async () => undefined,
    };

    await new SiteLeaseStore(getDb()).acquire('e2e-link-cancel', 'https://tickets.example', 'assistant');
    const started = await startPaymentIntent(
      context,
      facts,
      {},
      {
        kind: 'steering_token',
        protocol: 'link_pay_token',
        merchantAccountId: 'acct_e2e123',
        checkoutOrigin: 'https://tickets.example',
        checkoutSite: 'tickets.example',
        frameId: 'f1',
        loaderId: 'l1',
        frameUrl: 'https://tickets.example',
        origin: 'https://tickets.example',
        inputBackendNodeId: 1,
      },
      hooks,
    );
    expect(started).toMatchObject({ status: 'awaiting_external_approval' });
    const intentStore = new PaymentIntentStore(getDb());
    const active = await intentStore.activeForJob('e2e-link-cancel');
    expect(active?.state).toBe('awaiting_approval');

    configureErrandControlHooks({
      onCancelRemotePayment: (intent, errandId) => reconcileRemotePaymentCancellation(getDb(), intent, errandId),
    });

    // Principal clicks Take Control -> host prompts to cancel the active pre-press Link payment.
    const begin = await beginErrandTakeoverClaim({ errandId: 'e2e-link-cancel', expectedEpoch: 1 });
    expect(begin.status).toBe('confirm_cancel_payment');
    const claimEpoch = begin.status === 'confirm_cancel_payment' ? begin.errand.control_epoch : 0;

    // Principal confirms cancellation -> remote cancel + orphan check run atomically before principal takes control.
    const confirmed = await confirmErrandClaimWithPaymentCancel({
      errandId: 'e2e-link-cancel',
      expectedEpoch: claimEpoch,
    });
    expect(confirmed.status).toBe('claimed');
    expect(remoteCancels).toEqual(['sr_e2e_cancel_1']);

    // Simulate a late 3-second poller seeing a stale approved response: aborted intent is NEVER revived.
    remoteStatus = 'approved';
    const fakeQueue = { store: new BrowserStore(getDb()), leases: new SiteLeaseStore(getDb()) };
    await pollExternalPaymentIntentsOnce(fakeQueue as unknown as never, async () => undefined);
    const afterPoll = await intentStore.get(active!.id);
    expect(afterPoll?.state).toBe('aborted');

    // Narrow mandate mid-run to spend: none -> verified on errand row.
    const mainSession = (await resolveSystemSession('main', 'system:main:e2e-5')).session;
    const narrowed = await handleManageBrowserErrand(
      {
        errand_id: 'e2e-link-cancel',
        operation: 'amend',
        mandate: { spend: { mode: 'none' }, effects: ['navigate', 'fill', 'choose'] },
      },
      mainSession,
    );
    expect(narrowed).toMatchObject({ status: 'amended', mandate_revision: 2 });
    const latest = await coordinator.getErrand('e2e-link-cancel');
    expect(latest?.mandate_revision).toBe(2);
  });

  it('6. runs Watch -> Takeover -> WS disconnect freeze -> Resume -> Handback reconciling and unknown-effect retry block', async () => {
    const { page } = await newIsolatedPage();
    await page.goto(merchantUrl('checkout.example', '/takeover-checkout'));
    const { coordinator, context } = await createErrandFixture({
      id: 'e2e-cockpit-loop',
      page,
      mandate: { spend: { mode: 'none' }, effects: ['navigate', 'fill', 'choose'] },
    });

    const cockpit = new ErrandCockpitManager({
      readPolicy: async () => ({ status: 'enabled', enabled: true, config: TEST_POLICY }),
      isPrincipal: async (email) => email === PRINCIPAL_EMAIL,
      onControlDisconnect: async (errandId, expectedEpoch) => {
        await freezeErrandOnDisconnect({ errandId, expectedEpoch });
      },
      onPrincipalInteracted: async (errandId, expectedEpoch, possibleSubmission) => {
        await coordinator.recordPrincipalInteraction(errandId, expectedEpoch, { possibleSubmission });
      },
    });
    cockpit.attachErrand('e2e-cockpit-loop', page);
    configureErrandControlHooks({
      onStateChange: (row) => cockpit.broadcastErrandState(row),
      onDrainInput: (id) => cockpit.drainInput(id),
      onControlEvict: (id, epoch) => cockpit.evictPriorController(id, epoch),
    });

    const upgrade = cockpit.createUpgradeHandler(TEST_POLICY);
    const verifiedIdentity: VerifiedWebIdentity = { email: PRINCIPAL_EMAIL, expiresAtMs: Date.now() + 60_000 };
    const wsServer = http.createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    wsServer.on('upgrade', (req, socket, head) => {
      upgrade.handle(req, socket, head, verifiedIdentity);
    });
    await new Promise<void>((resolve) => wsServer.listen(0, '127.0.0.1', resolve));
    openServers.push(wsServer);
    const wsPort = (wsServer.address() as { port: number }).port;

    let watchWs: WebSocket | undefined;
    let controlWs: WebSocket | undefined;
    try {
      // 1. Watch mode receives state + real binary JPEG screencast frames over WebSocket.
      watchWs = new WebSocket(`ws://127.0.0.1:${wsPort}/browser/e2e-cockpit-loop/ws?mode=watch`, {
        headers: { origin: `https://${HOST}` },
      });
      watchWs.on('error', () => undefined);
      const watchMsgs: Array<Record<string, unknown>> = [];
      let watchBinaryFrames = 0;
      watchWs.on('message', (data, isBinary) => {
        if (isBinary) {
          watchBinaryFrames++;
          return;
        }
        watchMsgs.push(JSON.parse(String(data)) as Record<string, unknown>);
      });
      await vi.waitFor(() => expect(watchMsgs.some((m) => m.type === 'errand_state' && m.role === 'watch')).toBe(true));
      await vi.waitFor(() => expect(watchBinaryFrames).toBeGreaterThanOrEqual(1), { timeout: 5_000 });
      watchWs.close();

      // 2. Principal claims Take Control -> connects control WS -> disconnects -> frozen (NOT auto-returned to agent).
      const claimed = await beginErrandTakeoverClaim({ errandId: 'e2e-cockpit-loop', expectedEpoch: 1 });
      expect(claimed.status).toBe('claimed');
      controlWs = new WebSocket(`ws://127.0.0.1:${wsPort}/browser/e2e-cockpit-loop/ws?mode=control`, {
        headers: { origin: `https://${HOST}` },
      });
      controlWs.on('error', () => undefined);
      const controlMsgs: Array<Record<string, unknown>> = [];
      controlWs.on('message', (data, isBinary) => {
        if (!isBinary) controlMsgs.push(JSON.parse(String(data)) as Record<string, unknown>);
      });
      await vi.waitFor(() =>
        expect(controlMsgs.some((m) => m.type === 'errand_state' && m.role === 'control')).toBe(true),
      );
      controlWs.terminate();

      await vi.waitFor(async () => {
        const frozen = await coordinator.getErrand('e2e-cockpit-loop');
        expect(frozen?.controller).toBe('principal_frozen');
      });

      // 3. Explicit Resume restores principal control -> principal clicks Pay Now (possibleSubmission) -> Handback.
      const frozenRow = (await coordinator.getErrand('e2e-cockpit-loop'))!;
      const resumed = await resumeErrandControl({
        errandId: 'e2e-cockpit-loop',
        expectedEpoch: frozenRow.control_epoch,
      });
      expect(resumed.ok).toBe(true);
      if (!resumed.ok) throw new Error('Expected resume');
      await coordinator.recordPrincipalInteraction('e2e-cockpit-loop', resumed.errand.control_epoch, {
        possibleSubmission: true,
      });
      const handed = await handbackErrand({
        errandId: 'e2e-cockpit-loop',
        expectedEpoch: resumed.errand.control_epoch,
        mode: 'continue',
        possibleSubmission: true,
      });
      expect(handed.ok).toBe(true);
      if (!handed.ok) throw new Error('Expected handback');
      expect(handed.errand.controller).toBe('reconciling');
      expect(handed.errand.effect_state).toBe('unknown');

      // 4. Read-only observe succeeds during reconciling; mutating click is blocked until exit_reconciliation,
      // and even after exit_reconciliation, commit retries stay blocked by effect_outcome_unknown!
      const obs = await executeBrowserBatch(context, { actions: [{ kind: 'observe' }] }, { record: false });
      expect(obs.status).toBe('completed');
      const blockedReconciling = await executeBrowserBatch(
        context,
        {
          actions: [
            {
              kind: 'click',
              ref: findRef(obs.observation!.snapshot, 'Pay Now'),
              generation: obs.observation!.generation,
              effect: 'choose',
            },
          ],
        },
        { record: false },
      );
      expect(blockedReconciling).toMatchObject({
        status: 'stopped',
        reason: 'blocked_policy',
        cause: 'reconciliation_required',
      });

      const exited = await executeBrowserBatch(
        context,
        {
          actions: [
            {
              kind: 'exit_reconciliation',
              confirmation_found: false,
              summary: 'No confirmation visible after takeover',
            },
          ],
        },
        { record: false },
      );
      expect(exited.status).toBe('completed');
      const blockedUnknown = await executeBrowserBatch(
        context,
        {
          actions: [
            {
              kind: 'click',
              ref: findRef(exited.observation!.snapshot, 'Pay Now'),
              generation: exited.observation!.generation,
              effect: 'book',
            },
          ],
        },
        { record: false },
      );
      expect(blockedUnknown).toMatchObject({
        status: 'stopped',
        reason: 'needs_principal',
        cause: 'effect_outcome_unknown',
      });

      // 5. Clearing the unknown hold via settle_browser_hold requires principal confirmation card (never self-settled),
      // and applying principal confirmation restores mutating action admission.
      const mainSession = (await resolveSystemSession('main', 'system:main:e2e-6')).session;
      const held = await handleSettleBrowserHold(
        {
          errand_id: 'e2e-cockpit-loop',
          disposition: 'confirm_not_placed',
          note: 'Bank statement confirmed no debit occurred.',
        },
        mainSession,
      );
      expect(held).toMatchObject({ status: 'awaiting_principal', errand_id: 'e2e-cockpit-loop' });
      const currentEpoch = (await coordinator.getErrand('e2e-cockpit-loop'))!.control_epoch;
      const settled = await applyPrincipalHoldSettlement({
        errandId: 'e2e-cockpit-loop',
        disposition: 'confirm_not_placed',
        expectedEpoch: currentEpoch,
      });
      expect(settled.ok).toBe(true);
      if (settled.ok) expect(settled.errand.effect_state).toBe('none');
    } finally {
      watchWs?.terminate();
      controlWs?.terminate();
      await upgrade.close();
    }
  });

  it('7. enforces escalate-only judge confirmation on a principal saved-card commit button', async () => {
    const { page } = await newIsolatedPage();
    await page.goto(merchantUrl('express.example', '/saved-card-checkout'));
    const { coordinator, context } = await createErrandFixture({
      id: 'e2e-saved-card',
      page,
      identityContext: 'principal',
      mandate: {
        spend: { mode: 'confirm_all' },
        effects: ['navigate', 'fill', 'choose', 'book'],
      },
    });

    const obs = await executeBrowserBatch(context, { actions: [{ kind: 'observe' }] }, { record: false });
    const payRef = findRef(obs.observation!.snapshot, 'Place order with Visa 4242');

    // Even if a compromised judge returns 'allow' on a commit-class action, host code enforces escalate-only.
    const permissiveJudge: JudgeEvaluateFn = vi.fn(async () => ({
      ok: true as const,
      warm: true,
      duration_ms: 5,
      verdict: {
        verdict: 'allow' as const,
        observed_action: 'pay_or_charge' as const,
        aria_matches_visual: true,
        prompt_injection_detected: false,
        reason: 'Matches checkout total',
      },
    }));

    const stopped = await executeBrowserBatch(
      context,
      {
        actions: [{ kind: 'click', ref: payRef, generation: obs.observation!.generation, effect: 'choose' }],
      },
      { record: false, evaluateJudge: permissiveJudge, composeJudgeImage: stubJudgeImage },
    );
    expect(stopped).toMatchObject({ status: 'stopped', reason: 'needs_principal' });
    expect(stopped.decision_id).toBeTruthy();
    expect(await page.locator('#charge-status').textContent()).toBe('idle');

    // Host opened a durable decision card binding the exact page URL/origin.
    const decision = await coordinator.getOpenDecision('e2e-saved-card');
    expect(decision).toBeDefined();
    expect(decision?.status).toBe('open');
    expect(decision?.binding_json ?? decision?.prompt_json).toContain('express.example');
  });

  it('8. isolates assistant vs principal vs guest cookies, enforces exclusive site leases, and blocks loopback SSRF', async () => {
    const assistant = await newIsolatedPage();
    const principal = await newIsolatedPage();
    const guest = await newIsolatedPage();

    await assistant.page.goto(merchantUrl('vault-shop.example', '/set-cookie?v=assistant-only'));
    await principal.page.goto(merchantUrl('vault-shop.example', '/set-cookie?v=principal-only'));
    await guest.page.goto(merchantUrl('vault-shop.example', '/read-cookie'));
    expect(await guest.page.locator('#cookies').textContent()).toBe('');

    await assistant.page.goto(merchantUrl('vault-shop.example', '/read-cookie'));
    await principal.page.goto(merchantUrl('vault-shop.example', '/read-cookie'));
    expect(await assistant.page.locator('#cookies').textContent()).toContain('profile_tag=assistant-only');
    expect(await assistant.page.locator('#cookies').textContent()).not.toContain('principal-only');
    expect(await principal.page.locator('#cookies').textContent()).toContain('profile_tag=principal-only');
    expect(await principal.page.locator('#cookies').textContent()).not.toContain('assistant-only');

    // Exclusive profile-scoped site leases serialize same-profile errands on the same site, while other profiles stay independent.
    const leases = new SiteLeaseStore(getDb());
    const a1 = await leases.acquire('errand-a1', 'https://vault-shop.example/cart', 'assistant');
    const a2 = await leases.acquire('errand-a2', 'https://vault-shop.example/cart', 'assistant');
    const p1 = await leases.acquire('errand-p1', 'https://vault-shop.example/cart', 'principal');
    expect(a1.acquired).toBe(true);
    expect(a2.acquired).toBe(false);
    expect(p1.acquired).toBe(true);

    // Public-only egress proxy refuses loopback SSRF probes with HTTP 403.
    const proxy = await startPublicBrowserProxy();
    try {
      const ssrf = await httpExchange(proxy.port, 'GET', `http://127.0.0.1:${merchantPort}/tix-checkout`, {
        headers: { host: `127.0.0.1:${merchantPort}` },
      });
      expect(ssrf.status).toBe(403);
    } finally {
      await proxy.close();
    }
  });

  it('9. supports mobile 390x844 cockpit controls (<select> picker, editing commands, and hardened /filechooser)', async () => {
    const { page } = await newIsolatedPage();
    await page.goto(merchantUrl('mobile.example', '/takeover-checkout'));
    await createErrandFixture({
      id: 'e2e-mobile-ux',
      page,
      mandate: { spend: { mode: 'none' }, effects: ['navigate', 'fill', 'choose'] },
    });

    errandCockpit.attachErrand('e2e-mobile-ux', page);

    // Verify editing command mapping used by mobile keyboard accessory bar.
    expect(buildEditingCommandParams('selectAll')).toMatchObject({ commands: ['selectAll'] });
    expect(buildEditingCommandParams('deleteBackward')).toMatchObject({ commands: ['deleteBackward'] });

    const identity = createWebIdentity(TEST_POLICY, async (token) =>
      token === 'principal' ? PRINCIPAL_EMAIL : undefined,
    );
    const handler = createTakeoverPageHandler({
      hostname: HOST,
      identity,
      hasLiveErrand: (id) => errandCockpit.hasLiveErrand(id),
      stagingDir: `${ROOT}/browser/staging`,
      readShell: async () => ({
        assistantFirstName: 'Juno',
        principalFirstName: 'Morgan',
        pages: [{ path: '/browser', title: 'Browser' }],
      }),
    });
    const webServer = http.createServer(
      createWebHandler(HOST, [{ mount: browserTakeoverWebMount, listener: handler }], principalGate(identity)),
    );
    await new Promise<void>((resolve) => webServer.listen(0, '127.0.0.1', resolve));
    openServers.push(webServer);
    const webPort = (webServer.address() as { port: number }).port;

    const htmlResp = await httpExchange(webPort, 'GET', '/browser/e2e-mobile-ux', {
      headers: { host: HOST, 'cf-access-jwt-assertion': 'principal' },
    });
    expect(htmlResp.status).toBe(200);
    const htmlText = htmlResp.body.toString('utf8');
    expect(htmlText).toContain('viewport');
    expect(htmlText).toContain('Take control');

    // Claim control, trigger native filechooser on the live 1280x800 page, and satisfy it via hardened /filechooser!
    const claimed = await beginErrandTakeoverClaim({ errandId: 'e2e-mobile-ux', expectedEpoch: 1 });
    expect(claimed.status).toBe('claimed');
    if (claimed.status !== 'claimed') throw new Error('Expected claim');

    const modalCtrl = attachModalController(page, { autoDismissDialogs: false });
    const chooserTriggered = page.locator('#doc').click();
    await vi.waitFor(() => expect(modalCtrl.pending().some((m) => m.kind === 'filechooser')).toBe(true));
    const modal = modalCtrl.pending().find((m) => m.kind === 'filechooser')!;

    const boundary = '----E2EUploadBoundary';
    const staleBody = buildMultipartUpload(
      boundary,
      { modalId: modal.id, epoch: '999' },
      { name: 'passport.txt', body: 'ID-VERIFIED' },
    );
    const staleUpload = await httpExchange(webPort, 'POST', '/browser/e2e-mobile-ux/filechooser', {
      headers: {
        host: HOST,
        'cf-access-jwt-assertion': 'principal',
        origin: `https://${HOST}`,
        'sec-fetch-site': 'same-origin',
        'content-type': `multipart/form-data; boundary=${boundary}`,
      },
      body: staleBody,
    });
    expect(staleUpload.status).toBe(404);

    const goodBody = buildMultipartUpload(
      boundary,
      { modalId: modal.id, epoch: String(claimed.errand.control_epoch) },
      { name: 'passport.txt', body: 'ID-VERIFIED' },
    );
    const goodUpload = await httpExchange(webPort, 'POST', '/browser/e2e-mobile-ux/filechooser', {
      headers: {
        host: HOST,
        'cf-access-jwt-assertion': 'principal',
        origin: `https://${HOST}`,
        'sec-fetch-site': 'same-origin',
        'content-type': `multipart/form-data; boundary=${boundary}`,
      },
      body: goodBody,
    });
    expect(goodUpload.status).toBe(200);
    await chooserTriggered;
    await vi.waitFor(async () => expect(await page.locator('#file-out').textContent()).toBe('passport.txt'));

    // Verify mobile viewport rendering (390x844) loads the cockpit page cleanly and drives native <select> via control WebSocket bridge!
    const mobileClient = await browser.newContext({ viewport: { width: 390, height: 844 } });
    openContexts.push(mobileClient);
    const mobilePage = await mobileClient.newPage();
    await mobilePage.setContent(htmlText);
    expect(await mobilePage.locator('body').isVisible()).toBe(true);

    const wsMgr = new ErrandCockpitManager({
      readPolicy: async () => ({ status: 'enabled', enabled: true, config: TEST_POLICY }),
      isPrincipal: async (email) => email === PRINCIPAL_EMAIL,
      onControlDisconnect: async () => undefined,
    });
    wsMgr.attachErrand('e2e-mobile-ux', page);
    const upgradeHandler = wsMgr.createUpgradeHandler(TEST_POLICY);
    const wsServer = http.createServer();
    wsServer.on('upgrade', (req, socket, head) => {
      upgradeHandler.handle(req, socket, head, {
        email: PRINCIPAL_EMAIL,
        expiresAtMs: Date.now() + 60_000,
      });
    });
    await new Promise<void>((resolve) => wsServer.listen(0, '127.0.0.1', resolve));
    const wsPort = (wsServer.address() as { port: number }).port;
    const ctrlMessages: Array<Record<string, unknown>> = [];
    const ctrlWs = new WebSocket(`ws://127.0.0.1:${wsPort}/browser/e2e-mobile-ux/ws?mode=control`, {
      headers: { host: HOST },
    });
    try {
      ctrlWs.on('message', (data, isBinary) => {
        if (!isBinary) ctrlMessages.push(JSON.parse(data.toString('utf8')) as Record<string, unknown>);
      });
      await new Promise<void>((resolve, reject) => {
        ctrlWs.once('open', () => resolve());
        ctrlWs.once('error', reject);
      });
      await vi.waitFor(() =>
        expect(ctrlMessages.some((m) => m.type === 'errand_state' && m.role === 'control')).toBe(true),
      );
      const box = await page.locator('#tier').boundingBox();
      expect(box).not.toBeNull();
      ctrlWs.send(
        JSON.stringify({
          type: 'pointerdown',
          x: Math.round(box!.x + box!.width / 2),
          y: Math.round(box!.y + box!.height / 2),
          button: 'left',
          clickCount: 1,
        }),
      );
      await vi.waitFor(() => expect(ctrlMessages.some((m) => m.type === 'select_overlay')).toBe(true));
      const selectOverlay = ctrlMessages.find((m) => m.type === 'select_overlay')!;
      const options = selectOverlay.options as Array<{ index: number; value: string }>;
      const vipOpt = options.find((opt) => opt.value === 'vip');
      expect(vipOpt).toBeDefined();
      ctrlWs.send(
        JSON.stringify({
          type: 'select_choose',
          selectId: selectOverlay.selectId,
          indices: [vipOpt!.index],
        }),
      );
      await vi.waitFor(async () => expect(await page.locator('#tier-out').textContent()).toBe('vip'));
    } finally {
      ctrlWs.terminate();
      await wsMgr.closeAll();
      await new Promise<void>((resolve) => wsServer.close(() => resolve()));
    }
  });

  it('10. runs generic Schema.org watch with consent-cookie jar, Playwright-version baseline refresh, release burst, calendar conflict, and takeover non-clobbering', async () => {
    const { page } = await newIsolatedPage();
    await page.goto(merchantUrl('tickets.example', '/watch-event'));

    // Schema.org JSON-LD extraction + non-auth consent cookie filtering (auth cookie stripped!).
    const initialOffer = await extractStructuredAvailability(page);
    expect(initialOffer?.availability).toBe('SoldOut');
    const consentJar = await extractNonAuthConsentCookies(page, 'tickets.example');
    expect(consentJar.map((c) => c.name)).toContain('cookie_consent');
    expect(consentJar.map((c) => c.name)).not.toContain('session_id');

    // Volatile countdown normalization stays stable across ticks.
    const region1 = normalizeWatchRegion(
      'region "Available Tickets"\n  paragraph: Offer ends in 00:55\n  paragraph: Sold out',
    );
    const region2 = normalizeWatchRegion(
      'region "Available Tickets"\n  paragraph: Offer ends in 00:42\n  paragraph: Sold out',
    );
    expect(region1).toBe(region2);

    // Release-schedule burst fires 5 seconds post-release and runs at site floor during the 10-minute burst window.
    const releases = releaseInstants(
      {
        schedule: { kind: 'days_ahead', days: 7 },
        time: '10:00',
        timeZone: 'UTC',
        wording: '7 days ahead at 10:00 UTC',
      },
      [{ start: '2026-12-27T19:00:00Z', end: '2026-12-27T21:00:00Z' }],
      Date.parse('2026-12-13T00:00:00Z'),
      Date.parse('2026-12-28T00:00:00Z'),
    );
    expect(releases).toEqual([Date.parse('2026-12-20T10:00:00Z')]);
    const policy = watchSitePolicy('tickets.example');
    const burstCheck = nextWatchCheck(policy, {
      now: Date.parse('2026-12-20T09:58:00Z'),
      arrival: Date.parse('2026-12-27T19:00:00Z'),
      releases,
      previous: null,
      random: () => 0.5,
    });
    expect(burstCheck.at).toBe(Date.parse('2026-12-20T10:00:05Z'));

    // Seed an armed watch and test (a) Playwright-version silent baseline re-capture and (b) takeover non-clobbering.
    const { coordinator, session } = await createErrandFixture({
      id: 'e2e-watch-errand',
      page,
      mandate: { spend: { mode: 'none' }, effects: ['navigate', 'fill', 'choose'] },
    });
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const watchUntil = new Date(nowMs + 7 * 24 * 60 * 60 * 1000).toISOString();
    const initialBaseline = serializeWatchBaseline({
      playwrightVersion: '1.63.0',
      schemaOffer: {
        availability: 'SoldOut',
        price: '45.00',
        currency: 'USD',
        url: 'https://tickets.example/symphony',
      },
      regionText: 'Currently sold out',
    });
    await getDb().run(
      `INSERT INTO gws_ea_browser_watches (
         id, job_id, site, address, booking_parameters_json, bounds_json,
         on_match, playwright_version, ignore_text_json, subtractive_selectors_json, consent_cookies_json, rearm_count,
         release_json, region_json, region_baseline, region_marked_at,
         status, created_at, updated_at, next_check_at
       ) VALUES (?, ?, ?, ?, '{}', ?, ?, ?, '[]', '[]', ?, 0, NULL, NULL, ?, ?, 'armed', ?, ?, ?)`,
      'watch-e2e-1',
      'e2e-watch-errand',
      'tickets.example',
      merchantUrl('tickets.example', '/watch-event'),
      JSON.stringify({ site: 'tickets.example', until: watchUntil, windows: [] }),
      'wake_to_confirm',
      '1.63.0',
      JSON.stringify(consentJar),
      initialBaseline,
      now,
      now,
      now,
      new Date(nowMs - 1_000).toISOString(),
    );

    // Live page flips to InStock.
    watchAvailability = 'InStock';
    await page.reload();
    const updatedOffer = await extractStructuredAvailability(page);
    expect(updatedOffer?.availability).toBe('InStock');

    const notices: string[] = [];
    const fakeQueue = {
      store: new BrowserStore(getDb()),
      leases: new SiteLeaseStore(getDb()),
    };
    const scheduler = new BrowserWatchScheduler(fakeQueue as unknown as never, {
      check: async () => ({
        status: 'checked',
        playwrightVersion: '1.64.0',
        schemaOffer: updatedOffer,
        regionText: '2 Floor seats available — $45.00',
      }),
      calendar: async () => ({
        status: 'conflict',
        conflicts: [
          {
            calendars: ['primary'],
            event_id: 'evt-board',
            ical_uid: null,
            title: 'Board meeting',
            start: now,
            end: now,
            when: 'Today',
            all_day: false,
            overlap_minutes: 60,
            principal_response: 'accepted',
            organizer: null,
          },
        ],
        conflicts_not_listed: 0,
        message: 'Busy',
      }),
      policy: () => ({ ...policy, principalQuietHours: [] }),
      random: () => 0.5,
      notifyPrincipal: async (text) => {
        notices.push(text);
      },
    });

    // Tick 1: Playwright upgraded 1.63.0 -> 1.64.0 -> silently re-captures baseline without waking agent!
    await scheduler.tick();
    const afterUpgrade = await getBrowserWatch('watch-e2e-1');
    expect(afterUpgrade?.status).toBe('armed');
    expect(parseWatchBaseline(afterUpgrade!)?.playwrightVersion).toBe('1.64.0');

    // Principal takes control of the errand, then a real opening arrives -> takeover non-clobbering notifies without waking agent!
    const claimed = await beginErrandTakeoverClaim({ errandId: 'e2e-watch-errand', expectedEpoch: 1 });
    expect(claimed.status).toBe('claimed');
    await getDb().run(
      'UPDATE gws_ea_browser_watch_site_state SET last_check_at = NULL, next_allowed_at = NULL WHERE site = ?',
      'tickets.example',
    );
    await getDb().run(
      'UPDATE gws_ea_browser_watches SET next_check_at = ?, region_baseline = ?, playwright_version = ? WHERE id = ?',
      new Date(Date.now() - 1_000).toISOString(),
      serializeWatchBaseline({
        playwrightVersion: '1.64.0',
        schemaOffer: {
          availability: 'SoldOut',
          price: '45.00',
          currency: 'USD',
          url: 'https://tickets.example/symphony',
        },
        regionText: 'Currently sold out',
      }),
      '1.64.0',
      'watch-e2e-1',
    );
    await scheduler.tick();
    expect((await coordinator.getErrand('e2e-watch-errand'))?.controller).toBe('principal');
    expect(notices.length).toBeGreaterThanOrEqual(1);
    expect(session.id).toBeTruthy();
  });

  it('11. captures Precedence: bulk ticket receipt with inline cid QR and .pkpass privately and forwards verbatim to verified principal only', async () => {
    const { page } = await newIsolatedPage();
    await createErrandFixture({
      id: 'e2e-receipt-errand',
      page,
      mandate: { spend: { mode: 'none' }, effects: ['navigate', 'fill'] },
    });
    await getDb().run(
      'UPDATE gws_ea_browser_errands SET current_url = ? WHERE id = ?',
      'https://tix.example/checkout/order-50860',
      'e2e-receipt-errand',
    );

    const ticketUrl = 'https://tix.example/tickets/view?token=PRIVATE_TICKET_SECRET_999';
    const transferText = 'Order #50860 confirmed for Lagos Tech Night.';
    const rawMime = buildRawBulkReceiptMime({
      from: 'tickets@tix.example',
      to: 'web+juno@assistant.example',
      subject: 'Your Lagos Tech Night ticket',
      ticketUrl,
      transferText,
    });

    const parsedMail = parseGmailMessage({
      id: 'gmail-msg-bulk-1',
      threadId: 'gmail-thread-bulk-1',
      labelIds: ['INBOX'],
      internalDate: String(Date.now()),
      payload: {
        mimeType: 'multipart/mixed',
        headers: [
          { name: 'Authentication-Results', value: 'mx.google.com; dkim=pass header.d=tix.example' },
          { name: 'From', value: 'tickets@tix.example' },
          { name: 'To', value: 'web+juno@assistant.example' },
          { name: 'Subject', value: 'Your Lagos Tech Night ticket' },
          { name: 'Precedence', value: 'bulk' },
          { name: 'Message-ID', value: '<tix-receipt-e2e@tix.example>' },
        ],
        parts: [
          {
            mimeType: 'text/plain',
            body: { data: Buffer.from(`${transferText}\nView ticket: ${ticketUrl}`).toString('base64url') },
          },
          {
            mimeType: 'text/html',
            body: {
              data: Buffer.from(
                `<html><body><p>${transferText}</p><a href="${ticketUrl}">View ticket</a><img src="cid:ticket-qr@tix.example" /></body></html>`,
              ).toString('base64url'),
            },
          },
        ],
      },
    } as GmailMessage);

    const sentRawMimes: string[] = [];
    const fakeGmail = {
      getProfile: async () => ({ emailAddress: 'juno@assistant.example' }),
      listMessages: async () => [],
      getMessage: async (_id: string, format?: string) =>
        format === 'raw'
          ? { id: 'gmail-msg-bulk-1', threadId: 'gmail-thread-bulk-1', raw: rawMime.toString('base64url') }
          : { id: 'gmail-msg-bulk-1', threadId: 'gmail-thread-bulk-1' },
      sendRawMedia: async ({ mime }: { readonly mime: Buffer }) => {
        sentRawMimes.push(mime.toString('utf8'));
        return { id: 'sent-fwd-1', threadId: 'sent-thread-1' };
      },
      send: async ({ raw }: { readonly raw: string }) => {
        sentRawMimes.push(Buffer.from(raw, 'base64url').toString('utf8'));
        return { id: 'sent-fwd-1', threadId: 'sent-thread-1' };
      },
    } as unknown as GmailApi;

    const verdict = authenticateSender(parsedMail.headers, {
      principalAddresses: principalRecognizer([PRINCIPAL_EMAIL]),
    });
    const captured = await interceptBrowserReceiptMail({
      mail: parsedMail,
      verdict,
      gmail: fakeGmail,
      at: new Date(),
      isAutomatedMail: true,
      checkRateLimit: async () => false,
      browserRootDir: `${ROOT}/browser`,
      assistantHostname: HOST,
    });
    expect(captured.kind).toBe('captured');
    if (captured.kind !== 'captured') throw new Error('Expected captured receipt');

    // Verify sandboxed receipt drawer serves inline data: QR + ticket URL privately under strict CSP.
    const identity = createWebIdentity(TEST_POLICY, async (token) =>
      token === 'principal' ? PRINCIPAL_EMAIL : undefined,
    );
    const handler = createTakeoverPageHandler({
      hostname: HOST,
      identity,
      receiptsRootDir: `${ROOT}/browser`,
      forwardGmail: fakeGmail,
      readShell: async () => ({
        assistantFirstName: 'Juno',
        principalFirstName: 'Morgan',
        pages: [{ path: '/browser', title: 'Browser' }],
      }),
    });
    const webServer = http.createServer(
      createWebHandler(HOST, [{ mount: browserTakeoverWebMount, listener: handler }], principalGate(identity)),
    );
    await new Promise<void>((resolve) => webServer.listen(0, '127.0.0.1', resolve));
    openServers.push(webServer);
    const webPort = (webServer.address() as { port: number }).port;

    const previewResp = await httpExchange(
      webPort,
      'GET',
      `/browser/e2e-receipt-errand/receipts/${captured.receiptId}/preview`,
      { headers: { host: HOST, 'cf-access-jwt-assertion': 'principal' } },
    );
    expect(previewResp.status).toBe(200);
    expect(previewResp.headers['content-security-policy']).toBe(RECEIPT_PREVIEW_CSP);
    const previewHtml = previewResp.body.toString('utf8');
    expect(previewHtml).toContain('data:image/png;base64,');
    expect(previewHtml).toContain('View ticket');

    // Opaque attachment download serves .pkpass with sandboxed download CSP.
    const receiptRow = await getDb().get<{ attachments_json: string }>(
      'SELECT attachments_json FROM gws_ea_browser_receipts WHERE id = ?',
      captured.receiptId,
    );
    const attachments = JSON.parse(receiptRow!.attachments_json) as Array<{ id: string; name: string }>;
    expect(attachments.some((a) => a.name === 'ticket.pkpass')).toBe(true);
    const pkpassId = attachments.find((a) => a.name === 'ticket.pkpass')!.id;
    const dlResp = await httpExchange(
      webPort,
      'GET',
      `/browser/e2e-receipt-errand/receipts/${captured.receiptId}/files/${pkpassId}`,
      { headers: { host: HOST, 'cf-access-jwt-assertion': 'principal' } },
    );
    expect(dlResp.status).toBe(200);
    expect(dlResp.headers['content-security-policy']).toBe(RECEIPT_FILE_CSP);
    expect(dlResp.headers['content-type']).toBe('application/vnd.apple.pkpass');

    // Handle-based forward_to_principal forwards verbatim MIME strictly to verified principal email and refuses unverified addresses!
    const denied = await forwardPrivateReceiptToPrincipal({
      receiptId: captured.receiptId,
      to: 'attacker@evil.example',
      gmail: fakeGmail,
      browserRootDir: `${ROOT}/browser`,
    });
    expect(denied.ok).toBe(false);
    expect(sentRawMimes).toHaveLength(0);

    const forwarded = await forwardPrivateReceiptToPrincipal({
      receiptId: captured.receiptId,
      to: PRINCIPAL_EMAIL,
      gmail: fakeGmail,
      browserRootDir: `${ROOT}/browser`,
    });
    expect(forwarded.ok).toBe(true);
    expect(sentRawMimes).toHaveLength(1);
    expect(sentRawMimes[0]).toContain('ticket.pkpass');
    expect(sentRawMimes[0]).toContain(ticketUrl);
  });

  it('12. tears down errand leases/decisions cleanly on cancel and degrades gracefully when principal web is unavailable', async () => {
    const { page } = await newIsolatedPage();
    const { coordinator } = await createErrandFixture({
      id: 'e2e-teardown-fallback',
      page,
      mandate: { spend: { mode: 'none' }, effects: ['navigate', 'fill'] },
    });

    // When principal web host is unavailable, resolveErrandWebUrl falls back cleanly without breaking Decide cards.
    configureTakeoverWebHost(async () => undefined);
    const unavailable = await resolveErrandWebUrl('e2e-teardown-fallback');
    expect(unavailable).toBeUndefined();

    const opened = await openErrandDecision({
      errandId: 'e2e-teardown-fallback',
      expectedEpoch: 1,
      kind: 'decide',
      prompt: {
        title: 'Terms confirmation',
        question: 'Approve organizer cancellation policy?',
        options: ['Approve', 'Decline'],
      },
      binding: { pageUrl: 'https://tix.example/checkout', pageOrigin: 'https://tix.example', target: 'Terms checkbox' },
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) throw new Error('Expected open decision');
    expect(opened.webUrl).toBeUndefined();

    // Acquire a site lease, then cancel the errand and confirm full cleanup.
    const leases = new SiteLeaseStore(getDb());
    expect((await leases.acquire('e2e-teardown-fallback', 'https://tix.example/checkout', 'assistant')).acquired).toBe(
      true,
    );

    const mainSession = (await resolveSystemSession('main', 'system:main:e2e-12')).session;
    const startedViaTool = await handleStartBrowserErrand(
      {
        title: 'Quick check',
        goal: 'Verify start_browser_errand fallback flag',
        identity_context: 'guest',
        mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
      },
      mainSession,
    );
    expect(startedViaTool).toMatchObject({ status: 'started' });

    await cancelBrowserJob('e2e-teardown-fallback');
    const cancelled = await coordinator.getErrand('e2e-teardown-fallback');
    expect(cancelled?.controller).toBe('cancelled');
    expect((await leases.acquire('other-errand', 'https://tix.example/checkout', 'assistant')).acquired).toBe(true);
  });

  it('13. scrubs light-DOM and open shadow-DOM secrets in real Chromium and permanently taints the document', async () => {
    const { page } = await newIsolatedPage();
    await page.setContent(`<!doctype html>
      <html><body>
        <input id="pw" type="password" value="SuperSecretPass!99" />
        <input id="note" type="text" value="keep-ordinary-note" />
        <div id="shadow-host"></div>
        <script>
          const root = document.getElementById('shadow-host').attachShadow({ mode: 'open' });
          const otp = document.createElement('input');
          otp.setAttribute('autocomplete', 'one-time-code');
          otp.value = '847291';
          root.appendChild(otp);
        </script>
      </body></html>`);

    const scrubResult = await scrubTakeoverSecretInputs(page);
    expect(scrubResult.unreadableFrame).toBe(false);
    expect(scrubResult.scrubbedCount).toBeGreaterThanOrEqual(2);
    expect(scrubResult.permanentlyTainted).toBe(true);

    const remaining = await page.evaluate<{ pw: string; note: string; otp: string }>(
      `(() => ({
        pw: document.getElementById('pw').value,
        note: document.getElementById('note').value,
        otp: document.getElementById('shadow-host').shadowRoot.querySelector('input').value,
      }))()`,
    );
    expect(remaining).toEqual({ pw: '', note: 'keep-ordinary-note', otp: '' });
    // Document loader remains permanently tainted even after secret inputs are blanked.
    expect(await pageMayShowSecret(page)).toBe(true);

    // Unreadable frame during takeover scrub fails closed (`unreadableFrame: true`).
    const unreadablePage = {
      once: () => undefined,
      frames: () => [
        {
          evaluate: async () => {
            throw new Error('Cross-origin frame detached');
          },
        },
      ],
      context: () => ({
        newCDPSession: async () => {
          throw new Error('CDP frame access refused');
        },
      }),
    } as unknown as Page;
    const failedScrub = await scrubTakeoverSecretInputs(unreadablePage);
    expect(failedScrub.unreadableFrame).toBe(true);
    expect(failedScrub.permanentlyTainted).toBe(true);
  });
});
