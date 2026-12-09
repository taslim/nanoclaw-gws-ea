/**
 * HTTP, CSP, XSS, status-endpoint, and Playwright desktop/mobile viewport tests for `/browser` takeover pages.
 */
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { chromium } from 'playwright-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';

import { closeDb, getDb, initTestDb, runMigrations } from '../../db/index.js';
import type { DbDriver } from '../../db/driver.js';
import '../gws-ea-profile/index.js';
import { readShell } from '../gws-ea-web/kit/index.js';
import { PAGE_LOCATION_HEADER, PAGE_SAVED_HEADER } from '../gws-ea-web/kit/headers.js';
import * as loginStores from './login-store.js';
import {
  browserQueueMigration,
  browserSiteLeasesMigration,
  browserTakeoverMigration,
  browserTakeoverStopKindMigration,
} from './migration.js';
import { browserTakeoverWebMount } from './takeover-mount.js';
import { createTakeoverPageHandler } from './takeover-page.js';
import {
  claimTakeover,
  getChallengeStop,
  recordChallengeStop,
  settleTakeover,
  type ActiveTakeoverTerminalStatus,
  type ChallengeStop,
} from './takeover-store.js';
import { testLoginStore } from './testing/login-store.js';

const HOST = 'aya.example.com';
const PRINCIPAL = 'morgan@example.com';
const NON_PRINCIPAL = 'outsider@example.com';
const chromePath = process.env.GWS_EA_BROWSER_TEST_CHROME;

// Minimal valid 1x1 JPEG bytes for real browser createImageBitmap decoding.
const TINY_VALID_JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=',
  'base64',
);

interface HttpReply {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

async function seedJob(db: DbDriver, jobId: string): Promise<void> {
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

async function createActiveTakeover(db: DbDriver, jobId: string, site: string, url: string): Promise<ChallengeStop> {
  await seedJob(db, jobId);
  const recorded = await recordChallengeStop(db, {
    jobId,
    site,
    url,
    fallbackUrl: url,
    documentLoader: `loader-${jobId}`,
  });
  const claimed = await claimTakeover(db, { stopId: recorded.id, jobId });
  if (!claimed.ok) throw new Error(`Expected claim for ${jobId} to succeed: ${claimed.reason}`);
  return claimed.stop;
}

function httpCall(
  port: number,
  options: {
    readonly method?: string;
    readonly path: string;
    readonly headers?: Record<string, string>;
    readonly body?: string;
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

describe('takeover /browser HTTP pages and mount contract', () => {
  let root: string;
  let server: Server | undefined;
  let port: number;
  let liveIds: Set<string>;
  let settleSpy: ReturnType<
    typeof vi.fn<(stopId: string, status: ActiveTakeoverTerminalStatus) => ReturnType<typeof settleTakeover>>
  >;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'gws-ea-takeover-page-'));
    const loginFixture = testLoginStore(path.join(root, 'browser'));
    vi.spyOn(loginStores, 'getLoginStore').mockResolvedValue(loginFixture.store);

    const db = await initTestDb();
    await runMigrations(db);
    if (!(await db.hasTable('gws_ea_browser_site_leases'))) await browserSiteLeasesMigration.up(db);
    if (!(await db.hasTable('gws_ea_browser_jobs'))) await browserQueueMigration.up(db);
    if (!(await db.hasTable('gws_ea_browser_challenge_stops'))) {
      await browserTakeoverMigration.up(db);
      await browserTakeoverStopKindMigration.up(db);
    }

    await db.run(
      'INSERT INTO gws_ea_principal_addresses (email, added_at) VALUES (?, ?)',
      PRINCIPAL,
      '2026-12-08T10:00:00.000Z',
    );
    await db.run(
      "UPDATE gws_ea_profile SET assistant_first_name = 'Juno', principal_timezone = 'America/Los_Angeles' WHERE singleton = 1",
    );

    liveIds = new Set<string>();
    settleSpy = vi.fn(async (stopId: string, targetStatus: ActiveTakeoverTerminalStatus) => {
      const result = await settleTakeover(getDb(), { stopId, targetStatus });
      if (result.transitioned && result.stop.takeover_id) {
        liveIds.delete(result.stop.takeover_id);
      }
      return result;
    });

    const handler = createTakeoverPageHandler({
      hostname: HOST,
      identity: async (req) => {
        const header = req.headers['cf-access-jwt-assertion'];
        return typeof header === 'string' && header ? header : undefined;
      },
      hasLiveSession: (takeoverId) => liveIds.has(takeoverId),
      settle: settleSpy,
      readShell: async () =>
        readShell([
          {
            ...browserTakeoverWebMount,
            path: '/',
            title: 'Home',
            icon: 'home',
            name: 'home',
          },
          browserTakeoverWebMount,
        ]),
    });

    server = createServer(handler);
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP port');
    port = address.port;
  });

  afterEach(async () => {
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
    vi.restoreAllMocks();
    await closeDb();
    await rm(root, { recursive: true, force: true });
  });

  it('lists all active concurrent handoffs on /browser, renders empty state when none active, and exposes summary() and Home attention()', async () => {
    expect(await browserTakeoverWebMount.summary!()).toEqual({ line: 'Nothing waiting' });
    expect(await browserTakeoverWebMount.attention!()).toEqual([]);

    const empty = await httpCall(port, { path: '/browser', headers: { 'cf-access-jwt-assertion': PRINCIPAL } });
    expect(empty.status).toBe(200);
    expect(empty.headers['content-security-policy']).not.toContain('wss://');
    expect(empty.body).toContain('No checks right now');

    const first = await createActiveTakeover(getDb(), 'job-a', 'tickets.example', 'https://tickets.example/check');
    const second = await createActiveTakeover(getDb(), 'job-b', 'airline.example', 'https://airline.example/verify');
    liveIds.add(first.takeover_id!);
    liveIds.add(second.takeover_id!);

    expect(await browserTakeoverWebMount.summary!()).toEqual({ line: '2 checks waiting' });
    const attention = await browserTakeoverWebMount.attention!();
    expect(attention).toHaveLength(2);
    expect(attention[0]).toMatchObject({
      title: 'tickets.example',
      href: `/browser/${first.takeover_id}`,
      action: 'Open',
      urgent: true,
    });

    const listed = await httpCall(port, { path: '/browser', headers: { 'cf-access-jwt-assertion': PRINCIPAL } });
    expect(listed.status).toBe(200);
    expect(listed.body).toContain('tickets.example');
    expect(listed.body).toContain('airline.example');
    expect(listed.body).toContain('m left');
    expect(listed.body).toContain(`/browser/${first.takeover_id}`);
    expect(listed.body).toContain(`/browser/${second.takeover_id}`);
    expect(listed.body).toContain(`/browser/${first.takeover_id}/cancel`);
    expect(listed.body).toContain('data-confirm-action="Cancel check"');

    const head = await httpCall(port, {
      method: 'HEAD',
      path: '/browser',
      headers: { 'cf-access-jwt-assertion': PRINCIPAL },
    });
    expect(head.status).toBe(200);
    expect(head.body).toBe('');
  });

  it('renders live takeover page with wss CSP, zero inline style, inert hostile URL attributes, terminal history with zero WS script, and 404 shell for unknown IDs', async () => {
    const hostileUrl =
      'https://xn--80ak6aa92e.example/verify?q=</script><img src=x onerror=alert(1)><meta http-equiv="refresh" content="0;url=https://evil.example">';
    const active = await createActiveTakeover(getDb(), 'job-live', 'xn--80ak6aa92e.example', hostileUrl);
    liveIds.add(active.takeover_id!);

    const live = await httpCall(port, {
      path: `/browser/${active.takeover_id}`,
      headers: { 'cf-access-jwt-assertion': PRINCIPAL },
    });
    expect(live.status).toBe(200);
    expect(live.headers['content-security-policy']).toContain(`connect-src 'self' wss://${HOST}`);
    expect(live.headers['content-security-policy']).toContain("default-src 'none'");
    expect(live.headers['content-security-policy']).not.toContain('img-src');
    // Zero inline style="..." attributes in rendered HTML.
    expect(live.body).not.toMatch(/\sstyle\s*=/iu);
    // Hostile URL never breaks out of data-* attributes or enters <script>.
    expect(live.body).not.toContain('<img src=x onerror=alert(1)>');
    expect(live.body).not.toContain('<meta http-equiv="refresh"');
    const scriptBody = live.body.match(/<script nonce="[^"]+">([^]*)<\/script>/u)?.[1] ?? '';
    expect(scriptBody).not.toContain(active.takeover_id!);
    expect(scriptBody).not.toContain('xn--80ak6aa92e.example');
    expect(live.body).toContain('data-connection="connecting"');
    expect(live.body).toContain('data-view="takeover"');
    expect(live.body).toContain('id="takeover-countdown"');
    expect(live.body).toContain('m left');
    expect(live.body).toContain('xn--80ak6aa92e.example');

    // Nonexistent valid-format ID -> principal 404 shell without WS script.
    const unknownId = 'A'.repeat(32);
    const missing = await httpCall(port, {
      path: `/browser/${unknownId}`,
      headers: { 'cf-access-jwt-assertion': PRINCIPAL },
    });
    expect(missing.status).toBe(404);
    expect(missing.headers['content-security-policy']).not.toContain('wss://');
    expect(missing.body).not.toContain('<canvas');
    expect(missing.body).not.toContain('new WebSocket');

    // Terminal history views return HTTP 200 with principal-local time and zero WS script.
    for (const outcome of ['handed_back', 'expired', 'cancelled', 'withdrawn', 'disconnected'] as const) {
      const stop = await createActiveTakeover(
        getDb(),
        `job-${outcome}`,
        `${outcome}.example`,
        `https://${outcome}.example/check`,
      );
      await settleTakeover(getDb(), { stopId: stop.id, targetStatus: outcome });
      const res = await httpCall(port, {
        path: `/browser/${stop.takeover_id}`,
        headers: { 'cf-access-jwt-assertion': PRINCIPAL },
      });
      expect(res.status, outcome).toBe(200);
      expect(res.headers['content-security-policy'], outcome).not.toContain('wss://');
      expect(res.body, outcome).not.toContain('<canvas');
      expect(res.body, outcome).not.toContain('new WebSocket');
    }
  });

  it('refuses unauthenticated and non-principal GET, status, and POST with uniform empty 404, and enforces status Fetch Metadata + CORP', async () => {
    const active = await createActiveTakeover(getDb(), 'job-auth', 'shop.example', 'https://shop.example/check');
    liveIds.add(active.takeover_id!);

    for (const identity of ['', NON_PRINCIPAL]) {
      const headers: Record<string, string> = identity ? { 'cf-access-jwt-assertion': identity } : {};
      for (const req of [
        { method: 'GET', path: '/browser', headers: {} as Record<string, string> },
        { method: 'GET', path: `/browser/${active.takeover_id}`, headers: {} as Record<string, string> },
        { method: 'GET', path: `/browser/${active.takeover_id}/status`, headers: {} as Record<string, string> },
        {
          method: 'POST',
          path: `/browser/${active.takeover_id}/hand-back`,
          headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' } as Record<string, string>,
          body: '{}',
        },
        {
          method: 'POST',
          path: `/browser/${active.takeover_id}/cancel`,
          headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' } as Record<string, string>,
          body: '{}',
        },
      ]) {
        const res = await httpCall(port, { ...req, headers: { ...headers, ...req.headers } });
        expect(res.status, `${identity || 'anon'} ${req.method} ${req.path}`).toBe(404);
        expect(res.body, `${identity || 'anon'} ${req.method} ${req.path}`).toBe('');
      }
    }

    // Status endpoint rejects cross-site Sec-Fetch-Site and emits CORP: same-origin on valid requests.
    const crossSite = await httpCall(port, {
      path: `/browser/${active.takeover_id}/status`,
      headers: { 'cf-access-jwt-assertion': PRINCIPAL, 'sec-fetch-site': 'cross-site' },
    });
    expect(crossSite.status).toBe(404);
    expect(crossSite.body).toBe('');

    const okStatus = await httpCall(port, {
      path: `/browser/${active.takeover_id}/status`,
      headers: { 'cf-access-jwt-assertion': PRINCIPAL, 'sec-fetch-site': 'same-origin' },
    });
    expect(okStatus.status).toBe(200);
    expect(okStatus.headers['cross-origin-resource-policy']).toBe('same-origin');
    expect(okStatus.headers['cache-control']).toBe('no-store, no-transform');
    expect(JSON.parse(okStatus.body)).toMatchObject({ state: 'active', status: 'active' });
  });

  it('handles POST /hand-back and POST /cancel via sameOriginJson and returns kit-swappable HTML with location and saved headers', async () => {
    const first = await createActiveTakeover(getDb(), 'job-hb', 'shop.example', 'https://shop.example/check');
    const second = await createActiveTakeover(getDb(), 'job-cancel', 'book.example', 'https://book.example/check');
    liveIds.add(first.takeover_id!);
    liveIds.add(second.takeover_id!);

    // Cross-site POST refused.
    const badPost = await httpCall(port, {
      method: 'POST',
      path: `/browser/${first.takeover_id}/hand-back`,
      headers: {
        'cf-access-jwt-assertion': PRINCIPAL,
        'content-type': 'application/json',
        'sec-fetch-site': 'cross-site',
      },
      body: '{}',
    });
    expect(badPost.status).toBe(404);

    // Valid Hand back returns rendered terminal page HTML with kit headers.
    const handed = await httpCall(port, {
      method: 'POST',
      path: `/browser/${first.takeover_id}/hand-back`,
      headers: {
        'cf-access-jwt-assertion': PRINCIPAL,
        'content-type': 'application/json',
        'sec-fetch-site': 'same-origin',
      },
      body: '{}',
    });
    expect(handed.status).toBe(200);
    expect(handed.headers[PAGE_LOCATION_HEADER]).toBe(`/browser/${first.takeover_id}`);
    expect(handed.headers[PAGE_SAVED_HEADER]).toBe('true');
    expect(handed.body).toContain('Back with Juno');
    expect(handed.body).not.toContain('<canvas');
    expect(handed.body).not.toContain('new WebSocket');
    expect((await getChallengeStop(getDb(), first.id))?.status).toBe('handed_back');

    // Valid Cancel from /browser list returns updated /browser list HTML.
    const cancelledFromList = await httpCall(port, {
      method: 'POST',
      path: `/browser/${second.takeover_id}/cancel`,
      headers: {
        'cf-access-jwt-assertion': PRINCIPAL,
        'content-type': 'application/json',
        'sec-fetch-site': 'same-origin',
      },
      body: JSON.stringify({ from: 'list' }),
    });
    expect(cancelledFromList.status).toBe(200);
    expect(cancelledFromList.headers[PAGE_LOCATION_HEADER]).toBe('/browser');
    expect(cancelledFromList.headers[PAGE_SAVED_HEADER]).toBe('true');
    expect(cancelledFromList.body).toContain('No checks right now');
    expect((await getChallengeStop(getDb(), second.id))?.status).toBe('cancelled');

    // Invalid POST body -> uniform empty 404 (kit InvalidSubmission); unknown ID -> 404; detail-view cancel -> terminal page;
    // active stop without live session -> disconnected status & View status link on /browser.
    const third = await createActiveTakeover(getDb(), 'job-extra', 'extra.example', 'https://extra.example/check');
    const badBody = await httpCall(port, {
      method: 'POST',
      path: `/browser/${third.takeover_id}/cancel`,
      headers: {
        'cf-access-jwt-assertion': PRINCIPAL,
        'content-type': 'application/json',
        'sec-fetch-site': 'same-origin',
      },
      body: JSON.stringify({ unexpected: 'field' }),
    });
    expect(badBody.status).toBe(404);
    expect(badBody.body).toBe('');

    const unknownPost = await httpCall(port, {
      method: 'POST',
      path: `/browser/${'C'.repeat(32)}/cancel`,
      headers: {
        'cf-access-jwt-assertion': PRINCIPAL,
        'content-type': 'application/json',
        'sec-fetch-site': 'same-origin',
      },
      body: '{}',
    });
    expect(unknownPost.status).toBe(404);

    // third is NOT in liveIds -> /status returns ended/disconnected, /browser shows Status link, GET detail renders Tab closed.
    const staleStatus = await httpCall(port, {
      path: `/browser/${third.takeover_id}/status`,
      headers: { 'cf-access-jwt-assertion': PRINCIPAL, 'sec-fetch-site': 'same-origin' },
    });
    expect(staleStatus.status).toBe(200);
    expect(JSON.parse(staleStatus.body)).toEqual({ state: 'ended', status: 'disconnected' });

    const staleList = await httpCall(port, {
      path: '/browser',
      headers: { 'cf-access-jwt-assertion': PRINCIPAL },
    });
    expect(staleList.body).toContain('Status');

    const staleDetail = await httpCall(port, {
      path: `/browser/${third.takeover_id}`,
      headers: { 'cf-access-jwt-assertion': PRINCIPAL },
    });
    expect(staleDetail.status).toBe(200);
    expect(staleDetail.body).toContain('Tab closed');

    // Detail-view POST /cancel returns ended detail HTML with location /browser/<id>.
    const detailCancel = await httpCall(port, {
      method: 'POST',
      path: `/browser/${third.takeover_id}/cancel`,
      headers: {
        'cf-access-jwt-assertion': PRINCIPAL,
        'content-type': 'application/json',
        'sec-fetch-site': 'same-origin',
      },
      body: JSON.stringify({ from: 'detail' }),
    });
    expect(detailCancel.status).toBe(200);
    expect(detailCancel.headers[PAGE_LOCATION_HEADER]).toBe(`/browser/${third.takeover_id}`);
    expect(detailCancel.body).toContain('Check cancelled');
  });
});

describe.skipIf(!chromePath)(
  'takeover /browser client UI in real Chrome (desktop and mobile)',
  { timeout: 60_000 },
  () => {
    let root: string;

    beforeEach(async () => {
      root = await mkdtemp(path.join(tmpdir(), 'gws-ea-takeover-ui-'));
      const loginFixture = testLoginStore(path.join(root, 'browser'));
      vi.spyOn(loginStores, 'getLoginStore').mockResolvedValue(loginFixture.store);

      const db = await initTestDb();
      await runMigrations(db);
      if (!(await db.hasTable('gws_ea_browser_site_leases'))) await browserSiteLeasesMigration.up(db);
      if (!(await db.hasTable('gws_ea_browser_jobs'))) await browserQueueMigration.up(db);
      if (!(await db.hasTable('gws_ea_browser_challenge_stops'))) {
        await browserTakeoverMigration.up(db);
        await browserTakeoverStopKindMigration.up(db);
      }

      await db.run(
        'INSERT INTO gws_ea_principal_addresses (email, added_at) VALUES (?, ?)',
        PRINCIPAL,
        '2026-12-08T10:00:00.000Z',
      );
      await db.run(
        "UPDATE gws_ea_profile SET assistant_first_name = 'Juno', principal_timezone = 'America/Los_Angeles' WHERE singleton = 1",
      );
    });

    afterEach(async () => {
      vi.restoreAllMocks();
      await closeDb();
      await rm(root, { recursive: true, force: true });
    });

    it('paints frames without CSP errors, maps zoomed/panned drags accurately on 1280x900 and 390x844, handles Shift+Escape, mobile text send, 4009/4401/1006, and Hand back kit:swap', async () => {
      const active = await createActiveTakeover(getDb(), 'job-ui', 'shop.example', 'https://shop.example/challenge');
      const takeoverId = active.takeover_id!;
      let isLive = true;
      let statusOverride: 'default' | 'redirect' | 'ended' = 'default';

      const pageHandler = createTakeoverPageHandler({
        hostname: HOST,
        identity: async (req) => {
          const header = req.headers['cf-access-jwt-assertion'];
          return typeof header === 'string' && header ? header : undefined;
        },
        hasLiveSession: (id) => id === takeoverId && isLive,
        settle: async (stopId, targetStatus) => {
          const res = await settleTakeover(getDb(), { stopId, targetStatus });
          if (res.transitioned) isLive = false;
          return res;
        },
        readShell: async () =>
          readShell([
            { ...browserTakeoverWebMount, path: '/', title: 'Home', icon: 'home', name: 'home' },
            browserTakeoverWebMount,
          ]),
      });

      const receivedWsMessages: Array<Record<string, unknown>> = [];
      const serverSockets: WebSocket[] = [];
      const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
      wss.on('connection', (ws) => {
        serverSockets.push(ws);
        ws.send(
          JSON.stringify({
            type: 'state',
            url: 'https://shop.example/challenge',
            host: 'shop.example',
            path: '/challenge',
            siteChanged: false,
            initialSite: 'shop.example',
            isErrorPage: false,
            canGoBack: false,
            viewportWidth: 1280,
            viewportHeight: 800,
            expiresAt: active.expires_at,
          }),
        );
        ws.send(TINY_VALID_JPEG, { binary: true });
        ws.on('message', (data) => {
          receivedWsMessages.push(JSON.parse(data.toString('utf8')) as Record<string, unknown>);
        });
      });

      const server = createServer((req, res) => {
        // Simulate Cloudflare Tunnel + Access headers on loopback.
        req.headers.host = HOST;
        req.headers['cf-access-jwt-assertion'] = PRINCIPAL;
        if (req.url === `/browser/${takeoverId}/status` && statusOverride === 'redirect') {
          res.writeHead(302, { location: 'https://team.cloudflareaccess.com/cdn-cgi/access/login' });
          res.end();
          return;
        }
        if (req.url === `/browser/${takeoverId}/status` && statusOverride === 'ended') {
          res.writeHead(200, {
            'content-type': 'application/json; charset=utf-8',
            'cross-origin-resource-policy': 'same-origin',
          });
          res.end(JSON.stringify({ state: 'ended', status: 'expired' }));
          return;
        }
        pageHandler(req, res);
      });
      server.on('upgrade', (req, socket, head) => {
        wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Expected TCP port');
      const baseUrl = `http://127.0.0.1:${address.port}`;

      const browser = await chromium.launch({ executablePath: chromePath, headless: true });
      try {
        // 1. Desktop 1280x900 check: zero CSP/console errors, exact aspect ratio, Fit + 200% zoom/pan coordinate accuracy,
        // Shift+Escape focus jump, hostile WS URL XSS check, 4009 / 4401 / 1006 flows.
        const desktopContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
        const desktop = await desktopContext.newPage();
        const consoleErrors: string[] = [];
        desktop.on('console', (msg) => {
          if (msg.type() === 'error') consoleErrors.push(msg.text());
        });
        desktop.on('pageerror', (err) => consoleErrors.push(err.message));

        await desktop.goto(`${baseUrl}/browser/${takeoverId}`, { waitUntil: 'networkidle' });
        await expect
          .poll(() => desktop.locator('#takeover-stage').getAttribute('data-connection'), { timeout: 5_000 })
          .toBe('live');
        // Live countdown badge updates with compact tabular minutes:seconds left.
        await expect
          .poll(() => desktop.locator('#takeover-countdown').textContent(), { timeout: 3_000 })
          .toMatch(/\d+:\d{2} left|\d+s left/u);

        // On-demand keyboard drawer starts hidden on desktop, opens via Keys button, and closes on Escape.
        expect(await desktop.locator('#takeover-input-dock').isVisible()).toBe(false);
        await desktop.locator('#takeover-keys-toggle').click();
        expect(await desktop.locator('#takeover-input-dock').isVisible()).toBe(true);
        await desktop.keyboard.press('Escape');
        expect(await desktop.locator('#takeover-input-dock').isVisible()).toBe(false);

        // Fullscreen toggle activates and exits cleanly without losing Hand back.
        await desktop.locator('#takeover-fullscreen').click();
        await expect
          .poll(() => desktop.locator('#takeover-frame').getAttribute('data-fullscreen'), { timeout: 3_000 })
          .toBe('true');
        expect(await desktop.locator('#takeover-hand-back').isVisible()).toBe(true);
        await desktop.locator('#takeover-fullscreen').click();
        await expect
          .poll(() => desktop.locator('#takeover-frame').getAttribute('data-fullscreen'), { timeout: 3_000 })
          .toBe('false');

        // Cancel button opens kit confirmation dialog; dismissing keeps the live session active!
        await desktop.locator('#takeover-cancel').click();
        await expect.poll(() => desktop.locator('#confirm-dialog').isVisible(), { timeout: 3_000 }).toBe(true);
        await desktop.locator('#confirm-cancel').click();
        await expect.poll(() => desktop.locator('#confirm-dialog').isVisible(), { timeout: 3_000 }).toBe(false);
        expect(await desktop.locator('#takeover-hand-back').isDisabled()).toBe(false);

        // Canvas aspect ratio matches Chrome frame (1280 / 800 = 1.6).
        const desktopBox = await desktop.locator('#takeover-canvas').boundingBox();
        if (!desktopBox) throw new Error('Missing canvas box');
        expect(Math.abs(desktopBox.width / desktopBox.height - 1280 / 800)).toBeLessThan(0.03);

        // Fit mode click at canvas center maps to (640, 400).
        receivedWsMessages.length = 0;
        await desktop.mouse.click(desktopBox.x + desktopBox.width / 2, desktopBox.y + desktopBox.height / 2);
        await expect
          .poll(() => receivedWsMessages.some((m) => m.type === 'pointerdown'), { timeout: 3_000 })
          .toBe(true);
        const fitDown = receivedWsMessages.find((m) => m.type === 'pointerdown')!;
        expect(Math.abs(Number(fitDown.x) - 640)).toBeLessThanOrEqual(4);
        expect(Math.abs(Number(fitDown.y) - 400)).toBeLessThanOrEqual(4);

        // Switch to 200% zoom, toggle Pan, pan the viewport, toggle Pan off, click center -> maps to exact panned coordinate!
        await desktop.locator('[data-zoom="2"]').click();
        await desktop.locator('#takeover-pan-toggle').click();
        await desktop.mouse.move(desktopBox.x + desktopBox.width * 0.7, desktopBox.y + desktopBox.height * 0.7);
        await desktop.mouse.down();
        await desktop.mouse.move(desktopBox.x + desktopBox.width * 0.3, desktopBox.y + desktopBox.height * 0.3, {
          steps: 4,
        });
        await desktop.mouse.up();
        await desktop.locator('#takeover-pan-toggle').click();

        const panX = Number(await desktop.locator('#takeover-canvas').getAttribute('data-pan-x'));
        const panY = Number(await desktop.locator('#takeover-canvas').getAttribute('data-pan-y'));
        const viewW = Number(await desktop.locator('#takeover-canvas').getAttribute('data-view-w'));
        const viewH = Number(await desktop.locator('#takeover-canvas').getAttribute('data-view-h'));
        expect(panX).toBeGreaterThan(20);
        expect(panY).toBeGreaterThan(20);
        expect(viewW).toBeLessThan(1280);

        receivedWsMessages.length = 0;
        await desktop.mouse.click(desktopBox.x + desktopBox.width / 2, desktopBox.y + desktopBox.height / 2);
        await expect
          .poll(() => receivedWsMessages.some((m) => m.type === 'pointerdown'), { timeout: 3_000 })
          .toBe(true);
        const zoomedDown = receivedWsMessages.find((m) => m.type === 'pointerdown')!;
        expect(Math.abs(Number(zoomedDown.x) - (panX + viewW / 2))).toBeLessThanOrEqual(4);
        expect(Math.abs(Number(zoomedDown.y) - (panY + viewH / 2))).toBeLessThanOrEqual(4);

        // Zoom reset pill appears while zoomed and resets back to Fit.
        expect(await desktop.locator('#takeover-zoom-pill').isVisible()).toBe(true);
        await desktop.locator('#takeover-zoom-pill').click();
        expect(await desktop.locator('#takeover-zoom-pill').isVisible()).toBe(false);
        expect(await desktop.locator('#takeover-stage').getAttribute('data-zoom')).toBe('fit');

        // Shift+Escape moves focus from canvas to Hand back.
        await desktop.locator('#takeover-canvas').focus();
        await desktop.keyboard.press('Shift+Escape');
        expect(await desktop.evaluate('document.activeElement?.id')).toBe('takeover-hand-back');

        // Hostile WS URL update stays inert via textContent and triggers site-changed banner.
        const latestWs = serverSockets.at(-1)!;
        latestWs.send(
          JSON.stringify({
            type: 'state',
            url: 'https://xn--80ak6aa92e.example/<img src=x onerror=alert(1)>',
            host: 'xn--80ak6aa92e.example',
            path: '/<img src=x onerror=alert(1)>',
            siteChanged: true,
            initialSite: 'shop.example',
            isErrorPage: false,
            canGoBack: true,
            viewportWidth: 1280,
            viewportHeight: 800,
            expiresAt: active.expires_at,
          }),
        );
        await expect.poll(() => desktop.locator('#takeover-site-banner').isVisible(), { timeout: 3_000 }).toBe(true);
        expect(await desktop.locator('#takeover-host').textContent()).toBe('xn--80ak6aa92e.example');
        expect(await desktop.locator('#takeover-path').textContent()).toContain('<img src=x onerror=alert(1)>');
        expect(await desktop.locator('#takeover-path img').count()).toBe(0);

        // 4009 overlay disables Hand back and shows Use this window; clicking it reconnects!
        latestWs.close(4009, 'Replaced');
        await expect.poll(() => desktop.locator('#takeover-overlay').isVisible(), { timeout: 3_000 }).toBe(true);
        expect(await desktop.locator('#takeover-overlay-action').textContent()).toBe('Use this window');
        expect(await desktop.locator('#takeover-hand-back').isDisabled()).toBe(true);
        await desktop.locator('#takeover-overlay-action').click();
        await expect
          .poll(() => desktop.locator('#takeover-stage').getAttribute('data-connection'), { timeout: 5_000 })
          .toBe('live');

        // 4401 shows Sign in while noting site is still waiting.
        serverSockets.at(-1)!.close(4401, 'Session expired');
        await expect.poll(() => desktop.locator('#takeover-overlay').isVisible(), { timeout: 3_000 }).toBe(true);
        expect(await desktop.locator('#takeover-overlay-action').textContent()).toBe('Sign in');
        expect(await desktop.locator('#takeover-overlay-message').textContent()).toContain('still waiting');

        // Reload page to test 1006 -> reconnecting (keeping Hand back & Cancel enabled) + opaqueredirect probe.
        await desktop.reload({ waitUntil: 'networkidle' });
        await expect
          .poll(() => desktop.locator('#takeover-stage').getAttribute('data-connection'), { timeout: 5_000 })
          .toBe('live');
        statusOverride = 'redirect';
        serverSockets.at(-1)!.terminate();
        await expect.poll(() => desktop.locator('#takeover-overlay').isVisible(), { timeout: 3_000 }).toBe(true);
        expect(await desktop.locator('#takeover-overlay-action').textContent()).toBe('Sign in');

        // Test 1006 with active status stays in reconnecting (Back/Reload disabled, Hand back/Cancel enabled), then reconnects!
        statusOverride = 'default';
        await desktop.reload({ waitUntil: 'networkidle' });
        await expect
          .poll(() => desktop.locator('#takeover-stage').getAttribute('data-connection'), { timeout: 5_000 })
          .toBe('live');
        const countBeforeDrop = serverSockets.length;
        serverSockets.at(-1)!.terminate();
        await expect
          .poll(() => desktop.locator('#takeover-stage').getAttribute('data-connection'), { timeout: 3_000 })
          .toBe('reconnecting');
        expect(await desktop.locator('#takeover-reload').isDisabled()).toBe(true);
        expect(await desktop.locator('#takeover-hand-back').isDisabled()).toBe(false);
        expect(await desktop.locator('#takeover-cancel').isDisabled()).toBe(false);
        await expect.poll(() => serverSockets.length, { timeout: 5_000 }).toBeGreaterThan(countBeforeDrop);
        await expect
          .poll(() => desktop.locator('#takeover-stage').getAttribute('data-connection'), { timeout: 5_000 })
          .toBe('live');

        // Receiving { type: 'blocked' } renders the actionable blocked banner with sanitized origin + port via safe textContent,
        // keeps the displayed endpoint fixed when a second blocked notice arrives, and advances cleanly after Allow endpoint.
        const guardWs = serverSockets.at(-1)!;
        receivedWsMessages.length = 0;
        guardWs.send(
          JSON.stringify({
            type: 'blocked',
            id: 'blk-1',
            kind: 'script',
            rule: 'purchase_control',
            method: 'POST',
            origin: 'https://api.stripe.com:8443',
            host: 'api.stripe.com',
            path: '/v1/tokens',
            allowEligible: true,
            message: 'A payment or order request was blocked during this security check.',
          }),
        );
        await expect.poll(() => desktop.locator('#takeover-blocked-banner').isVisible(), { timeout: 3_000 }).toBe(true);
        expect(await desktop.locator('#takeover-blocked-target').textContent()).toBe(
          'POST https://api.stripe.com:8443/v1/tokens',
        );
        // A second blocked event arriving while blk-1 is shown queues behind blk-1 instead of swapping the Allow target.
        guardWs.send(
          JSON.stringify({
            type: 'blocked',
            id: 'blk-2',
            kind: 'script',
            rule: 'purchase_control',
            method: 'POST',
            origin: 'https://evil.example',
            host: 'evil.example',
            path: '/charge',
            allowEligible: true,
            message: 'A payment or order request was blocked during this security check.',
          }),
        );
        await new Promise((resolve) => setTimeout(resolve, 60));
        expect(await desktop.locator('#takeover-blocked-target').textContent()).toBe(
          'POST https://api.stripe.com:8443/v1/tokens',
        );
        await desktop.locator('#takeover-allow-blocked').click();
        await expect
          .poll(() => receivedWsMessages.some((m) => m.type === 'allow_blocked' && m.id === 'blk-1'), {
            timeout: 3_000,
          })
          .toBe(true);
        expect(receivedWsMessages.some((m) => m.type === 'allow_blocked' && m.id === 'blk-2')).toBe(false);
        guardWs.send(JSON.stringify({ type: 'blocked_cleared', id: 'blk-1' }));
        await expect
          .poll(() => desktop.locator('#takeover-blocked-target').textContent(), { timeout: 3_000 })
          .toBe('POST https://evil.example/charge');

        // Opening Full control from the blocked banner restores focus to the banner opener on Escape,
        // and moves focus to Re-enable protection once Full control hides the banner.
        await desktop.locator('#takeover-unlock-from-blocked').click();
        await expect.poll(() => desktop.locator('#takeover-guard-confirm').isVisible(), { timeout: 3_000 }).toBe(true);
        expect(await desktop.evaluate('document.activeElement?.id')).toBe('takeover-guard-confirm-cancel');
        await desktop.keyboard.press('Tab');
        expect(await desktop.evaluate('document.activeElement?.id')).toBe('takeover-guard-confirm-accept');
        await desktop.keyboard.press('Tab');
        expect(await desktop.evaluate('document.activeElement?.id')).toBe('takeover-guard-confirm-cancel');
        await desktop.keyboard.press('Escape');
        await expect.poll(() => desktop.locator('#takeover-guard-confirm').isVisible(), { timeout: 3_000 }).toBe(false);
        expect(await desktop.evaluate('document.activeElement?.id')).toBe('takeover-unlock-from-blocked');

        await desktop.locator('#takeover-unlock-from-blocked').click();
        await expect.poll(() => desktop.locator('#takeover-guard-confirm').isVisible(), { timeout: 3_000 }).toBe(true);
        receivedWsMessages.length = 0;
        await desktop.locator('#takeover-guard-confirm-accept').click();
        await expect
          .poll(() => receivedWsMessages.some((m) => m.type === 'set_guard_mode' && m.mode === 'full_control'), {
            timeout: 3_000,
          })
          .toBe(true);
        guardWs.send(JSON.stringify({ type: 'blocked_cleared' }));
        guardWs.send(
          JSON.stringify({
            type: 'state',
            url: 'https://shop.example/verify',
            host: 'shop.example',
            path: '/verify',
            siteChanged: false,
            initialSite: 'shop.example',
            isErrorPage: false,
            canGoBack: false,
            viewportWidth: 1280,
            viewportHeight: 800,
            expiresAt: active.expires_at,
            guardMode: 'full_control',
            allowedEndpointCount: 0,
          }),
        );
        await expect.poll(() => desktop.locator('#takeover-guard-banner').isVisible(), { timeout: 3_000 }).toBe(true);
        expect(await desktop.locator('#takeover-blocked-banner').isVisible()).toBe(false);
        expect(await desktop.evaluate('document.activeElement?.id')).toBe('takeover-lock-guard');
        expect(await desktop.locator('#takeover-guard-label').textContent()).toBe('Full control');
        receivedWsMessages.length = 0;
        await desktop.locator('#takeover-lock-guard').click();
        await expect
          .poll(() => receivedWsMessages.some((m) => m.type === 'set_guard_mode' && m.mode === 'guarded'), {
            timeout: 3_000,
          })
          .toBe(true);
        guardWs.send(
          JSON.stringify({
            type: 'state',
            url: 'https://shop.example/verify',
            host: 'shop.example',
            path: '/verify',
            siteChanged: false,
            initialSite: 'shop.example',
            isErrorPage: false,
            canGoBack: false,
            viewportWidth: 1280,
            viewportHeight: 800,
            expiresAt: active.expires_at,
            guardMode: 'guarded',
            allowedEndpointCount: 0,
          }),
        );
        await expect.poll(() => desktop.locator('#takeover-guard-banner').isVisible(), { timeout: 3_000 }).toBe(false);

        // Receiving { type: 'replaced' } followed by close code 1006 locks replaced overlay and never auto-reconnects.
        const socketsBeforeReplaced = serverSockets.length;
        const replacedWs = serverSockets.at(-1)!;
        replacedWs.send(JSON.stringify({ type: 'replaced' }));
        replacedWs.terminate();
        await expect.poll(() => desktop.locator('#takeover-overlay').isVisible(), { timeout: 3_000 }).toBe(true);
        expect(await desktop.locator('#takeover-overlay-action').textContent()).toBe('Use this window');
        await new Promise((resolve) => setTimeout(resolve, 650));
        expect(serverSockets.length).toBe(socketsBeforeReplaced);

        // 1006 with /status returning { state: 'ended' } locks ended overlay including both Hand back and Cancel.
        await desktop.locator('#takeover-overlay-action').click();
        await expect
          .poll(() => desktop.locator('#takeover-stage').getAttribute('data-connection'), { timeout: 5_000 })
          .toBe('live');
        statusOverride = 'ended';
        serverSockets.at(-1)!.terminate();
        await expect
          .poll(() => desktop.locator('#takeover-stage').getAttribute('data-connection'), { timeout: 3_000 })
          .toBe('ended');
        expect(await desktop.locator('#takeover-hand-back').isDisabled()).toBe(true);
        expect(await desktop.locator('#takeover-cancel').isDisabled()).toBe(true);
        statusOverride = 'default';

        expect(consoleErrors).toEqual([]);

        // Confirmed Cancel locks canvas clicks and keys immediately while the POST is in flight.
        const cancelPage = await desktopContext.newPage();
        cancelPage.on('console', (msg) => {
          if (msg.type() === 'error') consoleErrors.push(msg.text());
        });
        cancelPage.on('pageerror', (err) => consoleErrors.push(err.message));
        await cancelPage.goto(`${baseUrl}/browser/${takeoverId}`, { waitUntil: 'networkidle' });
        await expect
          .poll(() => cancelPage.locator('#takeover-stage').getAttribute('data-connection'), { timeout: 5_000 })
          .toBe('live');
        let releaseCancelPost: (() => void) | undefined;
        const cancelRouteHit = new Promise<void>((resolve) => {
          void cancelPage.route(`**/browser/${takeoverId}/cancel`, async (route) => {
            resolve();
            await new Promise<void>((done) => {
              releaseCancelPost = done;
            });
            await route.fulfill({
              status: 200,
              contentType: 'text/html; charset=utf-8',
              body: '<!doctype html><main id="main"><div id="outcome">Cancelled</div></main>',
            });
          });
        });
        await cancelPage.locator('#takeover-cancel').click();
        await expect.poll(() => cancelPage.locator('#confirm-dialog').isVisible(), { timeout: 3_000 }).toBe(true);
        receivedWsMessages.length = 0;
        await cancelPage.locator('#confirm-action').click();
        await cancelRouteHit;
        const lockedCanvasBox = await cancelPage.locator('#takeover-canvas').boundingBox();
        if (!lockedCanvasBox) throw new Error('Missing locked canvas box');
        await cancelPage.mouse.click(
          lockedCanvasBox.x + lockedCanvasBox.width / 2,
          lockedCanvasBox.y + lockedCanvasBox.height / 2,
        );
        await cancelPage.evaluate("document.getElementById('takeover-canvas')?.focus()");
        await cancelPage.keyboard.press('Enter');
        await new Promise((resolve) => setTimeout(resolve, 120));
        expect(receivedWsMessages).toEqual([]);
        releaseCancelPost?.();
        await expect.poll(() => cancelPage.locator('#outcome').textContent(), { timeout: 3_000 }).toBe('Cancelled');
        expect(consoleErrors).toEqual([]);

        await desktopContext.close();

        // 2. Mobile 390x844 check: hidden .shell-nav, visible Hand back label (no FAB collapse), 100% zoom drag,
        // mobile text Send clearing input, and Hand back <form data-send> triggering kit:swap!
        const mobileContext = await browser.newContext({
          viewport: { width: 390, height: 844 },
          hasTouch: true,
          isMobile: true,
        });
        const mobile = await mobileContext.newPage();
        const mobileErrors: string[] = [];
        mobile.on('console', (msg) => {
          if (msg.type() === 'error') mobileErrors.push(msg.text());
        });
        mobile.on('pageerror', (err) => mobileErrors.push(err.message));

        await mobile.goto(`${baseUrl}/browser/${takeoverId}`, { waitUntil: 'networkidle' });
        await expect
          .poll(() => mobile.locator('#takeover-stage').getAttribute('data-connection'), { timeout: 5_000 })
          .toBe('live');

        // .shell-nav is hidden on mobile takeover view, and Hand back sits pinned in the bottom thumb dock.
        expect(await mobile.locator('.shell-nav').isVisible()).toBe(false);
        expect(await mobile.locator('#takeover-hand-back').isVisible()).toBe(true);
        const hbBox = await mobile.locator('#takeover-hand-back').boundingBox();
        expect(hbBox && hbBox.width).toBeGreaterThan(150);
        expect(hbBox && hbBox.y).toBeGreaterThan(700);

        // Opening the Full control confirmation from the mobile menu restores focus to Browser options on dismissal.
        const mobileMenuBtn = mobile.locator('[data-menu-button][aria-controls="takeover-mobile-menu"]');
        await mobileMenuBtn.click();
        await mobile.locator('[data-mobile-guard]').click();
        await expect.poll(() => mobile.locator('#takeover-guard-confirm').isVisible(), { timeout: 3_000 }).toBe(true);
        await mobile.locator('#takeover-guard-confirm-cancel').click();
        await expect.poll(() => mobile.locator('#takeover-guard-confirm').isVisible(), { timeout: 3_000 }).toBe(false);
        expect(await mobile.evaluate("document.activeElement?.getAttribute('aria-controls')")).toBe(
          'takeover-mobile-menu',
        );

        // Mobile keyboard drawer starts collapsed; opening via bottom dock button sends text and clears input.
        expect(await mobile.locator('#takeover-input-dock').isVisible()).toBe(false);
        await mobile.locator('.takeover-mobile-dock-tools [data-keys-toggle]').click();
        expect(await mobile.locator('#takeover-input-dock').isVisible()).toBe(true);
        receivedWsMessages.length = 0;
        await mobile.locator('#takeover-text-input').fill('verify code');
        await mobile.locator('#takeover-text-send').click();
        await expect
          .poll(() => receivedWsMessages.some((m) => m.type === 'text' && m.text === 'verify code'), { timeout: 3_000 })
          .toBe(true);
        expect(await mobile.locator('#takeover-text-input').inputValue()).toBe('');
        await mobile.locator('#takeover-keys-close').click();
        expect(await mobile.locator('#takeover-input-dock').isVisible()).toBe(false);

        // Mobile viewport-fullscreen tracks --vv-height, exits on canvas Escape without forwarding Escape, and forwards Escape when inactive.
        await mobile.locator('.takeover-mobile-dock-tools [data-fullscreen-toggle]').click();
        expect(await mobile.locator('#takeover-frame').getAttribute('data-fullscreen')).toBe('true');
        await mobile.evaluate("document.documentElement.style.setProperty('--vv-height', '520px')");
        const fsBox = await mobile.locator('#takeover-frame').boundingBox();
        expect(fsBox && Math.round(fsBox.height)).toBe(520);
        await mobile.evaluate("document.documentElement.style.removeProperty('--vv-height')");
        receivedWsMessages.length = 0;
        await mobile.evaluate("document.getElementById('takeover-canvas')?.focus()");
        await mobile.keyboard.press('Escape');
        await expect
          .poll(() => mobile.locator('#takeover-frame').getAttribute('data-fullscreen'), { timeout: 3_000 })
          .toBe('false');
        expect(receivedWsMessages.some((m) => m.type === 'key' && m.key === 'Escape')).toBe(false);
        await mobile.evaluate("document.getElementById('takeover-canvas')?.focus()");
        await mobile.keyboard.press('Escape');
        await expect
          .poll(() => receivedWsMessages.some((m) => m.type === 'key' && m.key === 'Escape'), { timeout: 3_000 })
          .toBe(true);

        // Two-finger pinch-to-zoom on mobile magnifies the 1280px desktop frame, expands portrait canvas, and shows Reset pill.
        const canvasBox = await mobile.locator('#takeover-canvas').boundingBox();
        if (!canvasBox) throw new Error('Missing mobile canvas box');
        const cx = canvasBox.x + canvasBox.width / 2;
        const cy = canvasBox.y + canvasBox.height / 2;
        await mobile.evaluate(
          `(() => {
            const el = document.getElementById('takeover-canvas');
            if (!el) return;
            const fire = (type, id, x, y) =>
              el.dispatchEvent(new PointerEvent(type, { pointerId: id, pointerType: 'touch', clientX: x, clientY: y, bubbles: true }));
            fire('pointerdown', 10, ${cx - 30}, ${cy});
            fire('pointerdown', 11, ${cx + 30}, ${cy});
            fire('pointermove', 10, ${cx - 90}, ${cy});
            fire('pointermove', 11, ${cx + 90}, ${cy});
            fire('pointerup', 10, ${cx - 90}, ${cy});
            fire('pointerup', 11, ${cx + 90}, ${cy});
          })()`,
        );
        await expect
          .poll(() => mobile.locator('#takeover-stage').getAttribute('data-zoomed'), { timeout: 3_000 })
          .toBe('true');
        const mobileViewW = Number(await mobile.locator('#takeover-canvas').getAttribute('data-view-w'));
        expect(mobileViewW).toBeLessThan(700);
        expect(await mobile.locator('#takeover-zoom-pill').isVisible()).toBe(true);
        await mobile.locator('#takeover-zoom-pill').click();
        expect(await mobile.locator('#takeover-stage').getAttribute('data-zoomed')).toBe('false');

        // Clicking Hand back posts via kit data-send, swaps main to terminal state, and closes WS cleanly.
        const mobileWs = serverSockets.at(-1)!;
        const wsClosed = new Promise<void>((resolve) => mobileWs.once('close', () => resolve()));
        await mobile.locator('#takeover-hand-back').click();
        await expect
          .poll(() => mobile.locator('#outcome').textContent(), { timeout: 5_000 })
          .toContain('Juno picked up where you left off on shop.example.');
        await expect.poll(() => mobile.locator('#takeover-canvas').count(), { timeout: 3_000 }).toBe(0);
        await wsClosed;

        expect(mobileErrors).toEqual([]);
        await mobileContext.close();
      } finally {
        await browser.close();
        for (const sock of wss.clients) sock.terminate();
        await new Promise<void>((resolve) => wss.close(() => resolve()));
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  },
);
