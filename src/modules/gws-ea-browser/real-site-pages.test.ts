/** Ordinary steps on pages shaped like real sites, in real Chrome: each must finish, and none may reach past itself. */
import fs from 'node:fs';
import http from 'node:http';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const ROOT = await vi.hoisted(async () => {
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  return join(tmpdir(), `browser-real-site-pages-${process.pid}`);
});

vi.mock('../../config.js', async (original) => ({
  ...(await original<typeof import('../../config.js')>()),
  DATA_DIR: `${ROOT}/data`,
  GROUPS_DIR: `${ROOT}/groups`,
  TEMPLATES_DIR: `${process.cwd()}/templates`,
}));

import { ensureContainerConfig } from '../../db/container-configs.js';
import { closeDb, createAgentGroup, getDb, initTestDb, runMigrations } from '../../db/index.js';
import { resolveSystemSession } from '../../session-manager.js';
import '../capabilities/index.js';
import '../gws-ea-profile/index.js';
import type { BrowserExecutionContext } from './actions.js';
import { prepareAuthenticationIsolation } from './authentication-submit.js';
import { secureJobPage } from './connection.js';
import { BrowserStore } from './db.js';
import { ErrandControlCoordinator, type BrowserErrandMandate } from './errands.js';
import { executeBrowserBatch, validateBrowserBatch } from './executor.js';
import { setBrowserAdmissionReady } from './group.js';
import './index.js';
import type { BrowserJudgeVerdict, JudgeEvaluateFn } from './judge.js';
import * as loginStores from './login-store.js';
import { redactAriaText } from './observe.js';
import { pageMayShowSecret } from './page-privacy.js';
import { useAvailableBrowser } from './testing/browser-runtime.js';
import { testLoginStore } from './testing/login-store.js';
import { REAL_SITE_PAGES } from './testing/real-site-pages.js';

const chromePath = process.env.GWS_EA_BROWSER_TEST_CHROME;
const NO_SPEND: BrowserErrandMandate = {
  spend: { mode: 'none' },
  effects: ['navigate', 'fill', 'choose', 'accept_terms', 'book'],
};

/** An action without the ref, which each step reads from the page as it stands. */
type Step = { readonly kind: 'click' | 'type' | 'key' | 'select' } & Record<string, unknown>;

describe.skipIf(!chromePath)('pages shaped like real sites', { timeout: 30_000 }, () => {
  let browser: Browser;
  let server: http.Server;
  let origin = '';
  let browserContext: BrowserContext;
  let page: Page;
  let context: BrowserExecutionContext;
  const verdict = vi.fn<() => Partial<BrowserJudgeVerdict>>();
  const judge = vi.fn<JudgeEvaluateFn>(async () => ({
    ok: true,
    warm: true,
    duration_ms: 1,
    verdict: {
      observed_action: 'browse_or_filter',
      aria_matches_visual: true,
      prompt_injection_detected: false,
      verdict: 'allow',
      reason: 'Aligned with the goal.',
      ...verdict(),
    },
  }));

  beforeAll(async () => {
    server = http.createServer((request, response) => {
      response.setHeader('content-type', 'text/html; charset=utf-8');
      response.end(REAL_SITE_PAGES[new URL(request.url ?? '/', 'http://localhost').pathname] ?? '<h1>Home</h1>');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('The page server failed to bind');
    origin = `http://site.example:${address.port}`;
    browser = await chromium.launch({
      executablePath: chromePath,
      headless: true,
      args: ['--host-resolver-rules=MAP *.example 127.0.0.1'],
    });
  });

  afterAll(async () => {
    await browser?.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(async () => {
    fs.mkdirSync(`${ROOT}/browser`, { recursive: true, mode: 0o700 });
    useAvailableBrowser();
    vi.stubEnv('GWS_EA_BROWSER_ROOT', `${ROOT}/browser`);
    vi.spyOn(loginStores, 'getLoginStore').mockResolvedValue(testLoginStore(`${ROOT}/browser`).store);
    setBrowserAdmissionReady(true);
    judge.mockClear();
    verdict.mockReset().mockReturnValue({});

    await runMigrations(await initTestDb());
    for (const id of ['main', 'browser']) {
      await createAgentGroup({ id, name: id, folder: id, agent_provider: null, created_at: new Date().toISOString() });
      await ensureContainerConfig(id);
    }
    await getDb().run(
      "UPDATE gws_ea_profile SET assistant_first_name = 'Juno', principal_first_name = 'Morgan', main_agent_group_id = 'main', browser_agent_group_id = 'browser' WHERE singleton = 1",
    );
    browserContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await prepareAuthenticationIsolation(browserContext, true);
    page = await browserContext.newPage();
    await secureJobPage(page);
  });

  afterEach(async () => {
    await browserContext?.close();
    setBrowserAdmissionReady(false);
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await closeDb();
    fs.rmSync(ROOT, { recursive: true, force: true });
  });

  async function open(pathname: string, mandate: BrowserErrandMandate = NO_SPEND): Promise<void> {
    const threadId = 'system:browser:real-site';
    const { session } = await resolveSystemSession('browser', threadId);
    const created = await new ErrandControlCoordinator(getDb()).createErrand({
      id: 'real-site',
      threadId,
      browserSessionId: session.id,
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Plan the evening',
      goal: 'Plan the evening',
      identityContext: 'assistant',
      mandate,
    });
    if (!created.ok) throw new Error(created.message);
    const store = new BrowserStore(getDb());
    context = {
      kind: 'request',
      job: (await store.jobForSession(session))!,
      request: { id: 'req-real-site' },
      session,
      signal: new AbortController().signal,
      deadline: Date.now() + 60_000,
      store,
      runtime: {
        pageForJob: async () => page,
        pageForErrand: async () => page,
        connection: async () => {
          throw new Error('unused');
        },
        discardPage: async () => undefined,
        closeJob: async () => undefined,
        onDisconnected: () => () => undefined,
        withActivity: (op) => op(),
      },
      page: async () => page,
      assertActive: async () => undefined,
      wakeWaiters: async () => undefined,
      markCommitStarted: async () => undefined,
      remaining: () => 60_000,
    };
    await page.goto(`${origin}${pathname}`);
  }

  const look = async () =>
    (await executeBrowserBatch(context, { actions: [{ kind: 'observe' }] }, { page })).observation!;

  /** One step as the agent takes it: read the page, find the control by name, act. */
  async function step(name: string, action: Step) {
    const { snapshot, generation } = await look();
    const line = snapshot.split('\n').find((entry) => entry.includes(`"${name}`) && entry.includes('[ref='));
    const ref = line && /\[ref=((?:f\d+)?e\d+)\]/u.exec(line)?.[1];
    if (!ref) throw new Error(`${name} is not in the reading:\n${snapshot}`);
    return executeBrowserBatch(context, validateBrowserBatch({ actions: [{ ...action, ref, generation }] }), {
      page,
      evaluateJudge: judge,
    });
  }
  const choose: Step = { kind: 'click', effect: 'choose' };

  it('searches for a flight and picks a fare, cookie banner, hidden radios and suggestion list included', async () => {
    await open('/flights');
    expect(await step('Accept all', { kind: 'click', effect: 'accept_terms' })).toMatchObject({ status: 'completed' });
    expect(await step('One way', choose)).toMatchObject({ status: 'completed' });
    expect(await step('From', { kind: 'type', text: 'Lag', effect: 'fill' })).toMatchObject({ status: 'completed' });
    expect(await step('From', { kind: 'key', key: 'ArrowDown', effect: 'choose' })).toMatchObject({
      status: 'completed',
    });
    // The site picks the option on Enter without cancelling the key, which would also submit the form.
    expect(await step('From', { kind: 'key', key: 'Enter', effect: 'choose' })).toMatchObject({ status: 'completed' });
    expect(new URL(page.url()).pathname).toBe('/flights');
    expect(await step('Passengers', { kind: 'select', value: '2 adults', effect: 'choose' })).toMatchObject({
      status: 'completed',
    });
    // With the list closed, Enter submits as it does for anyone.
    expect(await step('From', { kind: 'key', key: 'Enter', effect: 'navigate' })).toMatchObject({
      status: 'completed',
    });
    expect(Object.fromEntries(new URL(page.url()).searchParams)).toEqual({
      trip: 'oneway',
      from: 'LOS',
      pax: '2 adults',
    });

    expect(await step('Main Cabin from $184', choose)).toMatchObject({ status: 'completed' });
    expect(await page.locator('#picked').textContent()).toBe('Main Cabin from $184');
    expect(await step('Comfort from $241', choose)).toMatchObject({ status: 'completed' });
    expect(await page.locator('#picked').textContent()).toBe('Comfort from $241');
  });

  it('never submits the form from a highlighted suggestion, and still submits a search with none highlighted', async () => {
    await open('/airport-unhandled');
    expect(await step('Airport', { kind: 'key', key: 'Enter', effect: 'choose' })).toMatchObject({
      status: 'completed',
    });
    expect(new URL(page.url()).pathname).toBe('/airport-unhandled');

    await page.goto(`${origin}/search`);
    await step('Search', { kind: 'type', text: 'jazz', effect: 'fill' });
    expect(await step('Search', { kind: 'key', key: 'Enter', effect: 'navigate' })).toMatchObject({
      status: 'completed',
    });
    expect(new URL(page.url()).pathname).toBe('/results');
  });

  it('declines the add-on and agrees to terms through their labels without opening the link inside', async () => {
    await open('/tickets');
    const started = Date.now();
    // A radio with no size has no ref of its own, so the agent presses the row around it.
    const { snapshot, generation } = await look();
    const row = /\[ref=(e\d+)\]:\n *- radio "No, do not protect/u.exec(snapshot)![1]!;
    const declined = await executeBrowserBatch(
      context,
      { actions: [{ kind: 'click', ref: row, generation, effect: 'choose' }] },
      { page, evaluateJudge: judge },
    );
    expect(declined).toMatchObject({ status: 'completed' });
    expect(await step('Terms of purchase agreed', { kind: 'click', effect: 'accept_terms' })).toMatchObject({
      status: 'completed',
    });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(await step('Next', choose)).toMatchObject({ status: 'completed' });
    expect(page.url()).toBe(`${origin}/review?insurance=no&agree=on`);
  });

  it('chooses seats and sections, and presses nothing when a label belongs to another button or a dialog covers it', async () => {
    await open('/seats');
    expect(await step('Window seat', choose)).toMatchObject({ status: 'completed' });
    expect(await page.locator('#window').isChecked()).toBe(true);
    expect(await step('Section 104', choose)).toMatchObject({ status: 'completed' });
    expect(await page.getByText('Section 104 chosen').count()).toBe(1);

    const { snapshot, generation } = await look();
    const ref = /radio "Aisle seat"[^\n]*\[ref=(e\d+)\]/u.exec(snapshot)?.[1];
    expect(
      await executeBrowserBatch(
        context,
        { actions: [{ kind: 'click', ref: ref!, generation, effect: 'choose' }] },
        { page, evaluateJudge: judge },
      ),
    ).toMatchObject({ status: 'stopped', cause: 'target_covered' });
    expect(await page.evaluate('window.bought')).toBeUndefined();

    await page.goto(`${origin}/newsletter-over-seats`);
    expect(await step('Balcony', choose)).toMatchObject({ status: 'stopped', cause: 'target_covered' });
    expect(await step('No thanks', choose)).toMatchObject({ status: 'completed' });
    expect(await step('Balcony', choose)).toMatchObject({ status: 'completed' });
  });

  it('presses nothing through a label that is all button, or for a choice the site turned off', async () => {
    await open('/waiver');
    const { snapshot, generation } = await look();
    for (const [control, cause] of [
      ['checkbox "I read the waiver"', 'target_covered'],
      ['radio "Morning session"', 'actionability_timeout'],
    ] as const) {
      const ref = snapshot
        .split('\n')
        .find((line) => line.includes(control))
        ?.match(/\[ref=(e\d+)\]/u)?.[1];
      const result = await executeBrowserBatch(
        context,
        { actions: [{ kind: 'click', ref: ref!, generation, effect: 'choose' }] },
        { page, evaluateJudge: judge },
      );
      expect(result, control).toMatchObject({ status: 'stopped', cause });
    }
    expect(await page.evaluate('window.bought')).toBeUndefined();
  });

  it('shows the judge the label it would press for a hidden radio', async () => {
    await open('/seats');
    const { snapshot, generation } = await look();
    const ref = /radio "Window seat"[^\n]*\[ref=(e\d+)\]/u.exec(snapshot)![1]!;
    const result = await executeBrowserBatch(
      context,
      { actions: [{ kind: 'click', ref, generation, effect: 'book' }] },
      { page, evaluateJudge: judge },
    );
    expect(result).toMatchObject({ status: 'completed' });
    const label = (await page.locator('label[for=window]').boundingBox())!;
    expect(judge.mock.calls[0]![0].trusted_facts).toMatchObject({
      target_box: { width: Math.round(label.width), height: Math.round(label.height) },
    });
  });

  it('lets the judge, not the words, decide what an errand that may not spend can press', async () => {
    await open('/hotel');
    for (const words of ['Check in Add dates', 'Check out Add dates', 'Book now', 'Reserve seats', 'Subscribe'])
      expect(await step(words, choose), words).toMatchObject({ status: 'completed' });
    expect(await page.evaluate('window.pressed')).toHaveLength(5);

    await page.goto(`${origin}/review`);
    await page.evaluate(
      "document.querySelector('button').addEventListener('click', () => { window.pressed = ['paid'] })",
    );
    verdict.mockReturnValue({
      observed_action: 'pay_or_charge',
      visible_total: '71.25',
      visible_currency: 'USD',
    });
    expect(await step('Pay $71.25', choose)).toMatchObject({ status: 'stopped', cause: 'spend_forbidden' });
    judge.mockRejectedValueOnce(new Error('unreachable'));
    expect((await step('Pay $71.25', choose).catch(() => ({ status: 'failed' }))).status).not.toBe('completed');
    expect(await page.evaluate('window.pressed')).toBeUndefined();

    await page.goto(`${origin}/hotel`);
    // A free booking waits for the principal's yes, as it does under every other spend rule.
    verdict.mockReturnValue({ observed_action: 'submit_order_or_booking', visible_total: '0' });
    expect(await step('Complete reservation', { kind: 'click', effect: 'book' })).toMatchObject({
      status: 'stopped',
      reason: 'needs_principal',
      cause: 'judge_confirm',
    });
  });

  it('tells the judge which button Enter would press, since the red box only shows the field', async () => {
    await open('/card-by-name');
    await step('Coupon', { kind: 'key', key: 'Enter', effect: 'choose' });
    expect(judge.mock.calls[0]![0].trusted_facts).toMatchObject({
      enter_presses: 'Place order',
    });
    // On a button, Enter presses that button, which the red box shows already.
    await page.goto(`${origin}/card-by-name`);
    judge.mockClear();
    await step('Apply coupon', { kind: 'key', key: 'Enter', effect: 'choose' });
    expect(judge.mock.calls[0]![0].trusted_facts).not.toHaveProperty('enter_presses');
  });

  it('accepts a cookie banner only when the errand may accept terms', async () => {
    await open('/flights', { ...NO_SPEND, effects: ['navigate', 'choose'] });
    expect(await step('Accept all', { kind: 'click', effect: 'accept_terms' })).toMatchObject({
      status: 'stopped',
      cause: 'effect_forbidden',
    });
  });

  it('hides a code in its own boxes only, and leaves the prices, dates and times around it', async () => {
    await open('/code');
    for (const [index, digit] of ['4', '8', '2', '1'].entries())
      expect(await step(`Digit ${index + 1}`, { kind: 'type', text: digit, effect: 'fill' })).toMatchObject({
        status: 'completed',
      });
    const filled = (await look()).snapshot;
    expect(filled.match(/textbox "Digit \d"[^\n]*: "\[redacted\]"/gu)).toHaveLength(4);
    expect(filled).toContain('Code for 4 guests on 8 January, table 12');
    expect(await pageMayShowSecret(page)).toBe(true);

    await page.goto(`${origin}/booking`);
    const after = (await look()).snapshot;
    for (const words of ['Dinner for 2 on January 14 at 8:30 PM', 'Deposit $48.20, table 12', 'Change to 8:45 PM'])
      expect(after).toContain(words);

    await page.goto(`${origin}/card`);
    const card = (await look()).snapshot;
    expect(card.match(/: "\[redacted\]"/gu)).toHaveLength(3);
    expect(card).toContain('Suite 123, arriving 08 August 2027');
    // A watch reads the page as text, by the same rule.
    const watched = redactAriaText(page, await page.locator('body').ariaSnapshot());
    expect(watched.match(/: "?\[redacted\]/gu)).toHaveLength(3);
    expect(watched).toContain('Suite 123, arriving 08 August 2027');

    // What the field is decides, not how its value looks: an expiry stays a date, and a year-like PIN a secret.
    await page.goto(`${origin}/card-by-name`);
    expect((await look()).snapshot).toContain('Flight 0127, gate [redacted], ref [redacted]');
  });

  it('types a code into a masked box that reads as a code, and no password anywhere', async () => {
    await open('/code');
    expect(await step('PIN', { kind: 'type', text: '4821', effect: 'fill' })).toMatchObject({ status: 'completed' });
    expect(await page.locator('#pin').inputValue()).toBe('4821');
    expect((await look()).snapshot).not.toContain('4821');
    for (const [field, text] of [
      ['Password', '482193'],
      ['Choose a password', '48213765'],
      ['Repeat password', '48213765'],
      ['Choose a password', 'Harbour7'],
      ['Choose a password', 'harbour lights 7'],
    ] as const)
      expect(await step(field, { kind: 'type', text, effect: 'fill' }), field).toMatchObject({
        status: 'stopped',
        cause: 'effect_forbidden',
      });
  });
});
