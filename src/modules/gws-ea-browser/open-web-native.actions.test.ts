import { checkoutMerchant } from './generic-signature.js';
import { prepareMerchantPage } from './merchant-read.js';
import fs from 'node:fs';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { root } = await vi.hoisted(async () => {
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  return { root: join(tmpdir(), 'nanoclaw-open-web-actions-tests') };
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

import { useFakeGateway } from '../gws-ea-sealed-gateway/testing/fake-gateway.js';
import * as loginStoreModule from './login-store.js';
import { openWebFixture, type OpenWebFixture } from './open-web-native-fixture.js';
import { useAvailableBrowser } from './testing/browser-runtime.js';
import { testLoginStore } from './testing/login-store.js';
import type { Page } from 'playwright-core';
import type { SqliteDriver } from '../../db/drivers/sqlite.js';
import { getDb } from '../../db/index.js';
import type { Session } from '../../types.js';
import { readCheckoutRegion } from './control-facts.js';
import { activateControl, ensureBrowserNavigationGuard, withBrowserJobNavigation } from './commit-classifier.js';
import { BrowserDiagnosticAttempt } from './diagnostics.js';
import * as nativeControlFacts from './control-facts.js';
import { executeBrowserBatch } from './executor.js';
import type { BrowserAction, BrowserBatchResult, BrowserExecutionContext } from './actions.js';
import {
  ARCHETYPE_PAGES,
  OPEN_WEB,
  PROCESSOR,
  htmlPage,
  orderConfirmationPage,
  refIn,
} from './open-web-native-fixture.js';
import { observePage } from './observe.js';
import { readScreen } from './hit-test.js';
import { registerPageSecret, releasePageSecret } from './page-privacy.js';
import { executeRecipe, saveBrowserRecipe } from './recipes.js';
import {
  errandRequest,
  jobContext,
  jobDb,
  startErrandHost,
  stopErrandHost,
  withElement,
  type ErrandHost,
} from './testing/open-web-native-helpers.js';

const chromePath = process.env.GWS_EA_BROWSER_TEST_CHROME;

/** The one fixture every suite here drives: each test starts from its shared pages, with no request seen. */
let fixture: OpenWebFixture;
let defaultLogins: ReturnType<typeof testLoginStore>;
beforeAll(async () => {
  if (chromePath) fixture = await openWebFixture(chromePath);
}, 30_000);
afterAll(async () => {
  await fixture?.close();
});
beforeEach(() => {
  // Each job's queue reconciles the browser group's gateway identity.
  useFakeGateway();
  useAvailableBrowser();
  fixture?.reset();
  fs.rmSync(`${root}/browser`, { recursive: true, force: true });
  defaultLogins = testLoginStore(`${root}/browser`);
  vi.spyOn(loginStoreModule, 'getLoginStore').mockResolvedValue(defaultLogins.store);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe.skipIf(!chromePath)('ordinary actions in native Chrome', { timeout: 60_000 }, () => {
  let db: SqliteDriver;
  let pages: Page[];

  beforeEach(async () => {
    pages = [];
    db = await jobDb('job-a', 'job-b');
  });
  afterEach(async () => {
    for (const page of pages) await page.context().close();
    await db?.close();
  });

  const open = async (): Promise<Page> => {
    const page = await fixture.newPage();
    pages.push(page);
    return page;
  };
  const context = (page: Page, job = 'job-a', remainingMs = 30_000): BrowserExecutionContext =>
    jobContext(db, page, job, remainingMs);
  const batch = (
    page: Page,
    actions: BrowserAction[],
    job = 'job-a',
    remainingMs = 30_000,
  ): Promise<BrowserBatchResult> =>
    executeBrowserBatch(context(page, job, remainingMs), { actions }, { record: false });
  const go = (page: Page, url: string, job = 'job-a'): Promise<BrowserBatchResult> =>
    batch(page, [{ kind: 'navigate', url }], job);
  /** A click on each named control, in one batch, aimed from one fresh observation. */
  const click = async (page: Page, ...names: string[]): Promise<BrowserBatchResult> => {
    const observation = await observePage(page);
    return batch(
      page,
      names.map((name) => ({ kind: 'click', ...refIn(observation, name) })),
    );
  };
  const clickWithBudget = async (page: Page, name: string, remainingMs: number): Promise<BrowserBatchResult> => {
    const observation = await observePage(page);
    return batch(page, [{ kind: 'click', ...refIn(observation, name) }], 'job-a', remainingMs);
  };
  /** The ref of the part that holds `text`, as a look shows the page. */
  const refHolding = async (page: Page, text: string): Promise<string | undefined> => {
    const lines = (await observePage(page)).snapshot.split('\n');
    const at = lines.findIndex((line) => line.includes(text));
    const indent = /^ */u.exec(lines[at])?.[0].length ?? 0;
    const holder = lines
      .slice(0, at)
      .reverse()
      .find((line) => (/^ */u.exec(line)?.[0].length ?? 0) < indent);
    return holder && /\[ref=((?:f\d+)?e\d+)\]/u.exec(holder)?.[1];
  };
  const posts = (): string[] =>
    fixture.requests.filter((request) => request.method !== 'GET').map((request) => request.url);

  it('leaves a secret-query page even when its recording checkpoint is unavailable', async () => {
    const page = await open();
    await page.goto(`${OPEN_WEB.article}?token=fixture-private-bearer`);
    expect((await observePage(page)).url).toBe('[redacted URL]');
    const result = await executeBrowserBatch(context(page), { actions: [{ kind: 'navigate', url: OPEN_WEB.faq }] });
    expect(result).toMatchObject({
      reason: 'navigated',
      actions: [{ status: 'completed' }],
      recording: { status: 'unavailable' },
    });
    expect(page.url()).toBe(OPEN_WEB.faq);
    expect(JSON.stringify(result)).not.toContain('fixture-private-bearer');
    const traces = await db.all('SELECT step_json FROM gws_ea_browser_action_trace');
    expect(JSON.stringify(traces)).not.toContain('fixture-private-bearer');
    expect(await click(page, 'Show delivery times')).toMatchObject({ status: 'completed' });
    expect(await page.locator('#times').isVisible()).toBe(true);
  });

  it('reports fixture HTTP 403 and 200 denials, host-blocked destinations, and transport failures with clean diagnostics and recovery', async () => {
    const page = await open();
    for (const status of [403, 200]) {
      const denied = `https://news.example/denied-${status}`;
      fixture.serve(denied, () => ({
        status,
        body: htmlPage('Denied', '<h1>Access Denied</h1><p>Request refused.</p>'),
      }));
      const diagnostic = new BrowserDiagnosticAttempt({
        jobId: 'job-a',
        requestId: `denial-${status}`,
        action: 'browser',
      });
      diagnostic.observe(page);
      expect(await go(page, denied)).toMatchObject({
        reason: 'challenge',
        actions: [{ status: 'completed' }],
        observation: { url: denied, snapshot: expect.stringContaining('Access Denied') },
      });
      expect(diagnostic.finish().events).toContainEqual(
        expect.objectContaining({ source: 'http_response', status, resource: 'document', action_index: 0 }),
      );
      expect(page.url()).toBe(denied);
    }
    expect(await go(page, OPEN_WEB.faq)).toMatchObject({ reason: 'navigated', actions: [{ status: 'completed' }] });

    // Host-blocked destination refuses without borrowing the previous page's HTTP response.
    const blockedDiag = new BrowserDiagnosticAttempt({ jobId: 'job-a', requestId: 'blocked', action: 'browser' });
    blockedDiag.observe(page);
    expect(await go(page, 'file:///private-fixture')).toMatchObject({
      reason: 'blocked_address',
      observation: { url: OPEN_WEB.faq },
    });
    const blockedEvents = blockedDiag.finish().events;
    expect(blockedEvents).toContainEqual(
      expect.objectContaining({
        source: 'host_refusal',
        category: 'address',
        rule: 'blocked_address',
        action_index: 0,
      }),
    );
    expect(blockedEvents.some((event) => event.source === 'http_response')).toBe(false);

    // Failed transport reports DNS failure without inventing an HTTP response, then recovers cleanly.
    await page.route('https://news.example/transport-failure', (route) => route.abort('namenotresolved'));
    const transportDiag = new BrowserDiagnosticAttempt({ jobId: 'job-a', requestId: 'transport', action: 'browser' });
    transportDiag.observe(page);
    expect(await go(page, 'https://news.example/transport-failure')).toMatchObject({ reason: 'navigation_failed' });
    const transportEvents = transportDiag.finish().events;
    expect(transportEvents).toContainEqual(
      expect.objectContaining({ source: 'transport_failure', category: 'dns', action_index: 0 }),
    );
    expect(transportEvents.some((event) => event.source === 'http_response')).toBe(false);
    expect(await go(page, OPEN_WEB.faq)).toMatchObject({ reason: 'navigated' });
    expect(await click(page, 'Show delivery times')).toMatchObject({ status: 'completed' });
    expect(await page.locator('#times').isVisible()).toBe(true);
  });

  it('records existing native control facts without another control inspection or snapshot generation', async () => {
    const page = await open();
    await go(page, OPEN_WEB.faq);
    const before = await observePage(page);
    const read = vi.spyOn(nativeControlFacts, 'readPageControlFacts');
    try {
      const result = await executeBrowserBatch(context(page), {
        actions: [{ kind: 'click', ...refIn(before, 'Show delivery times') }],
      });
      expect(result).toMatchObject({
        status: 'completed',
        recording: { status: 'complete' },
        observation: { generation: before.generation + 1 },
      });
      expect(read).toHaveBeenCalledTimes(1);
      expect(await page.locator('#times').isVisible()).toBe(true);
    } finally {
      read.mockRestore();
    }
  });

  it('runs a script button, a box, a radio choice and a select as real actions', async () => {
    const page = await open();
    expect(await go(page, OPEN_WEB.faq)).toMatchObject({ status: 'stopped', reason: 'navigated' });
    const observation = await observePage(page);
    expect(
      await batch(page, [
        { kind: 'click', ...refIn(observation, 'Show delivery times') },
        { kind: 'click', ...refIn(observation, 'This is a gift') },
        { kind: 'click', ...refIn(observation, 'Cloth') },
        { kind: 'select', ...refIn(observation, 'Country'), value: 'Canada' },
      ]),
    ).toMatchObject({ status: 'completed' });
    expect(await page.locator('#times').isVisible()).toBe(true);
    expect(await page.locator('#toggle').getAttribute('aria-expanded')).toBe('true');
    expect(await page.locator('#gift').isChecked()).toBe(true);
    expect(await page.locator('#cloth').isChecked()).toBe(true);
    expect(await page.locator('#country').inputValue()).toBe('Canada');
    expect(posts()).toEqual([]);
  });

  it('fails a click on a control an overlay covers, instead of pressing the overlay', async () => {
    const page = await open();
    await go(page, OPEN_WEB.overlay);
    expect(await clickWithBudget(page, 'Search', 350)).toMatchObject({
      status: 'stopped',
      reason: 'not_actionable',
      actions: [{ status: 'stopped', reason: 'not_actionable' }],
    });
    expect(posts()).toEqual([]);
    expect(page.url()).toBe(OPEN_WEB.overlay);
  });

  it('clicks off-center stretched buttons, stretched cards avoiding nested buttons, bordered controls, and escapes fixed headers', async () => {
    const slotUrl = 'https://news.example/react-aria-slot';
    const cardUrl = 'https://news.example/stretched-card';
    const dest = 'https://news.example/location-detail';
    const borderedUrl = 'https://news.example/bordered-and-sticky';
    fixture.serve(
      slotUrl,
      htmlPage(
        'Pick a time',
        `<h1>Pick a time</h1>
        <div role="radiogroup">
          <div style="position:relative;width:600px;height:64px;border:1px solid #ccc;">
            <button id="slot-btn" type="button" aria-labelledby="slot-label"
              style="position:absolute;inset:0;width:100%;height:100%;background:transparent;border:0;"
              onclick="window.__picked='button'; document.getElementById('slot-radio').checked=true; document.getElementById('continue-btn').disabled=false;"></button>
            <div style="padding:16px;pointer-events:none;">
              <p id="slot-label" style="margin:0;">10:00 AM</p>
              <input id="slot-radio" type="radio" name="slot" value="10:00 AM" aria-labelledby="slot-label"
                style="position:absolute;top:50%;left:50%;width:1px;height:1px;margin:0;padding:0;pointer-events:auto;"
                onclick="window.__picked='radio'">
            </div>
          </div>
        </div>
        <button id="continue-btn" type="button" disabled>Continue</button>`,
      ),
    );
    fixture.serve(dest, htmlPage('Location detail', '<h1>Flagship Location</h1>'));
    fixture.serve(
      cardUrl,
      htmlPage(
        'Choose location',
        `<h1>Choose location</h1>
        <div id="nested-card" role="button" aria-label="Card summary" tabindex="0"
          style="position:relative;width:400px;height:100px;border:1px solid #ccc;"
          onclick="window.__cardClick = (window.__cardClick || 0) + 1">
          <div style="position:absolute;left:150px;top:25px;width:100px;height:50px;">
            <button type="button" style="width:100%;height:100%;" onclick="event.stopPropagation(); window.__nestedDelete = true;">Remove item</button>
          </div>
          <span>Card summary</span>
        </div>
        <div style="position:relative;width:320px;height:260px;border:1px solid #ccc;margin-top:20px;">
          <a aria-labelledby="loc-name" href="${dest}" style="position:absolute;inset:0;display:block;"></a>
          <div style="position:relative;width:320px;height:180px;background:#ddd;">Media carousel</div>
          <div style="padding:12px;pointer-events:none;"><h2 id="loc-name" style="margin:0;">Flagship Ikoyi</h2></div>
        </div>`,
      ),
    );
    fixture.serve(
      borderedUrl,
      htmlPage(
        'Bordered and sticky',
        `<div style="position:fixed;top:0;left:0;right:0;height:90px;z-index:5000;background:#222;color:#fff;">Fixed Header</div>
        <div style="margin-top:110px;">
          <button id="top-target" type="button" style="width:160px;height:40px;" onclick="window.__topClicked = true">Top target</button>
        </div>
        <div style="position:relative;margin-top:40px;width:240px;height:80px;">
          <button id="bordered-btn" type="button" aria-label="Bordered slot"
            style="box-sizing:border-box;width:240px;height:80px;border-left:60px solid #999;border-top:20px solid #999;border-right:0;border-bottom:0;padding:0;background:#eef;"
            onclick="window.__borderedClicked = true"></button>
          <div style="position:absolute;left:110px;top:0;width:130px;height:80px;background:rgba(255,0,0,0.2);"></div>
        </div>
        <div style="height:1800px;"></div>
        <button id="bottom-anchor" type="button">Bottom anchor</button>`,
      ),
    );
    const page = await open();
    // 1. Stretched button whose exact center is covered by a 1px visually-hidden sibling radio.
    await go(page, slotUrl);
    expect(await click(page, '10:00 AM')).toMatchObject({ status: 'completed', actions: [{ status: 'completed' }] });
    expect(await page.evaluate('window.__picked')).toBe('button');
    expect(await page.locator('#slot-radio').isChecked()).toBe(true);
    expect(await page.locator('#continue-btn').isDisabled()).toBe(false);

    // 2. Stretched card avoids nested interactive delete button and navigates through media-covered link.
    await go(page, cardUrl);
    const obs = await observePage(page);
    expect(await batch(page, [{ kind: 'click', ...refIn(obs, 'Card summary') }])).toMatchObject({
      status: 'completed',
    });
    expect(await page.evaluate('({ card: window.__cardClick ?? 0, deleted: window.__nestedDelete ?? false })')).toEqual(
      { card: 1, deleted: false },
    );
    expect(await click(page, 'Flagship Ikoyi')).toMatchObject({
      status: 'stopped',
      reason: 'navigated',
      actions: [{ status: 'completed' }],
    });
    expect(page.url()).toBe(dest);

    // 3. Bordered button uses padding-box offsets and fixed-header scroll alignment retry uncovers scrolled target.
    await go(page, borderedUrl);
    expect(await click(page, 'Bordered slot')).toMatchObject({
      status: 'completed',
      actions: [{ status: 'completed' }],
    });
    expect(await page.evaluate('window.__borderedClicked')).toBe(true);
    await page.evaluate('window.scrollTo(0, 1200)');
    expect(await click(page, 'Top target')).toMatchObject({ status: 'completed', actions: [{ status: 'completed' }] });
    expect(await page.evaluate('window.__topClicked')).toBe(true);
  });

  it('waits for a transient full cover to clear and then clicks an off-center uncovered point', async () => {
    const url = 'https://news.example/transient-cover-slot';
    fixture.serve(
      url,
      htmlPage(
        'Transient cover',
        `<div id="cover" style="position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,0.3);"></div>
        <div style="position:relative;width:400px;height:60px;">
          <button type="button" aria-label="11:00 AM"
            style="position:absolute;inset:0;width:100%;height:100%;"
            onclick="window.__transientPicked = true"></button>
          <span style="position:absolute;top:50%;left:50%;width:4px;height:4px;background:red;"></span>
        </div>`,
        `const originalElementFromPoint = Document.prototype.elementFromPoint;
        Document.prototype.elementFromPoint = function (x, y) {
          const hit = originalElementFromPoint.call(this, x, y);
          if (hit && hit.id === 'cover' && !window.__coverEncountered) {
            window.__coverEncountered = true;
            setTimeout(() => document.getElementById('cover')?.remove(), 30);
          }
          return hit;
        };`,
      ),
    );
    const page = await open();
    await go(page, url);
    const before = await observePage(page);
    expect(await page.evaluate('Boolean(window.__coverEncountered)')).toBe(false);
    expect(await batch(page, [{ kind: 'click', ...refIn(before, '11:00 AM') }])).toMatchObject({
      status: 'completed',
      actions: [{ status: 'completed' }],
    });
    expect(await page.evaluate('window.__coverEncountered')).toBe(true);
    expect(await page.evaluate('window.__transientPicked')).toBe(true);
  });

  it('ends a batch on a same-URL reload and invalidates targets from the replaced document', async () => {
    const url = 'https://news.example/reload';
    fixture.serve(
      url,
      htmlPage(
        'Reload',
        '<h1>Reload</h1><button type="button" onclick="location.reload()">Reload page</button><input aria-label="Search term">',
      ),
    );
    const page = await open();
    await go(page, url);
    const observation = await observePage(page);
    const old = refIn(observation, 'Search term');
    const result = await batch(page, [
      { kind: 'click', ...refIn(observation, 'Reload page') },
      { kind: 'type', ...old, text: 'must not run' },
    ]);
    expect(result).toMatchObject({
      reason: 'navigated',
      actions: [{ status: 'completed' }, { status: 'not_executed' }],
    });
    expect(page.url()).toBe(url);
    expect(await page.getByRole('textbox', { name: 'Search term' }).inputValue()).toBe('');
    expect(await batch(page, [{ kind: 'type', ...old, text: 'stale' }])).toMatchObject({ reason: 'stale_ref' });
    const fresh = refIn(await observePage(page), 'Search term');
    expect(await batch(page, [{ kind: 'type', ...fresh, text: 'current' }])).toMatchObject({ status: 'completed' });
    expect(await page.getByRole('textbox', { name: 'Search term' }).inputValue()).toBe('current');
  });

  it('keeps refs through an ad frame’s navigation and a same-document route, and makes them stale when their own frame or the page’s document changes', async () => {
    const url = 'https://news.example/frames';
    const ad = 'https://ads.example/slot';
    const login = 'https://accounts.example/embedded';
    const page = htmlPage(
      'Frames',
      `<h1>Frames</h1><input aria-label="Search term"><iframe id="ad" title="Advertisement" src="${ad}"></iframe><iframe id="login" title="Sign in" src="${login}"></iframe>`,
    );
    fixture.serve(url, page);
    fixture.serve(`${url}/results`, page);
    fixture.serve(ad, htmlPage('Ad', '<button type="button">First offer</button>'));
    fixture.serve(`${ad}-2`, htmlPage('Ad', '<button type="button">Second offer</button>'));
    fixture.serve(login, htmlPage('Sign in', '<input aria-label="Account email">'));
    fixture.serve(`${login}/next`, htmlPage('Sign in', '<input aria-label="Account email">'));
    const tab = await open();
    await go(tab, url);
    const frame = tab.frameLocator('#login');
    await frame.getByRole('textbox', { name: 'Account email' }).waitFor();
    await tab.frameLocator('#ad').getByRole('button', { name: 'First offer' }).waitFor();
    const search = tab.getByRole('textbox', { name: 'Search term' });

    let observation = await observePage(tab);
    await tab.evaluate(`document.getElementById('ad').src = '${ad}-2'`);
    await tab.frameLocator('#ad').getByRole('button', { name: 'Second offer' }).waitFor();
    expect(await batch(tab, [{ kind: 'type', ...refIn(observation, 'Search term'), text: 'tapas' }])).toMatchObject({
      status: 'completed',
    });
    expect(await search.inputValue()).toBe('tapas');

    observation = await observePage(tab);
    await tab.evaluate(`history.pushState({}, '', '/frames/results')`);
    expect(await batch(tab, [{ kind: 'type', ...refIn(observation, 'Search term'), text: 'mezze' }])).toMatchObject({
      status: 'completed',
    });
    expect(await search.inputValue()).toBe('mezze');

    observation = await observePage(tab);
    const email = refIn(observation, 'Account email');
    const frameOf = (ref: string): string => ref.replace(/e\d+$/u, '');
    expect(frameOf(email.ref)).not.toBe(frameOf(refIn(observation, 'Search term').ref));
    await tab.evaluate(`document.getElementById('login').src = '${login}/next'`);
    await frame.getByRole('textbox', { name: 'Account email' }).waitFor();
    await expect.poll(() => tab.frames().some((candidate) => candidate.url() === `${login}/next`)).toBe(true);
    expect(await batch(tab, [{ kind: 'type', ...email, text: 'morgan' }])).toMatchObject({ reason: 'stale_ref' });
    expect(await frame.getByRole('textbox', { name: 'Account email' }).inputValue()).toBe('');

    observation = await observePage(tab);
    const old = refIn(observation, 'Search term');
    await tab.reload();
    await search.waitFor();
    expect(await batch(tab, [{ kind: 'type', ...old, text: 'stale' }])).toMatchObject({ reason: 'stale_ref' });
    expect(await search.inputValue()).toBe('');
  });

  it('reports a pinned target detached by an earlier action without pressing a replacement', async () => {
    const url = 'https://news.example/detached';
    fixture.serve(
      url,
      htmlPage(
        'Controls',
        '<h1>Controls</h1><button type="button" onclick="document.getElementById(\'old\').remove()">Remove old control</button><button type="button" id="old" onclick="window.oldPresses=(window.oldPresses||0)+1">Old control</button>',
      ),
    );
    const page = await open();
    await go(page, url);
    const before = await observePage(page);
    expect(
      await batch(page, [
        { kind: 'click', ...refIn(before, 'Remove old control') },
        { kind: 'click', ...refIn(before, 'Old control') },
      ]),
    ).toMatchObject({
      reason: 'not_actionable',
      actions: [{ status: 'completed' }, { status: 'stopped', reason: 'not_actionable' }],
    });
    expect(await page.evaluate('window.oldPresses || 0')).toBe(0);
    expect(await page.getByRole('button', { name: 'Old control', exact: true }).count()).toBe(0);
    expect(await batch(page, [{ kind: 'observe' }])).toMatchObject({ status: 'completed' });
  });

  it('refuses a page timer that posts after the batch, follows its GET on the leased site, and refuses one to another site', async () => {
    const page = await open();
    const guard = await ensureBrowserNavigationGuard(page);
    /** A refused load ends on Chrome's own error page. */
    const refused = async (): Promise<void> => {
      await expect.poll(() => guard.reason(), { timeout: 10_000 }).toBe('blocked_address');
      await expect.poll(() => page.url(), { timeout: 10_000 }).toMatch(/^chrome-error:/u);
    };
    await go(page, OPEN_WEB.timers);
    expect(await click(page, 'Save for later')).toMatchObject({ status: 'completed' });
    await refused();
    expect(posts()).toEqual([]);
    // The next operation navigates again.
    expect(await go(page, OPEN_WEB.timers)).toMatchObject({ status: 'stopped', reason: 'navigated' });
    expect(await click(page, 'Refresh deals')).toMatchObject({ status: 'completed' });
    await page.waitForURL('https://shop.example/deals/today', { timeout: 10_000 });
    expect(guard.reason()).toBeUndefined();
    await go(page, OPEN_WEB.timers);
    expect(await click(page, 'See partner offer')).toMatchObject({ status: 'completed' });
    await refused();
    expect(fixture.requests.filter((request) => request.url.startsWith('https://partner.example'))).toEqual([]);
    expect(await go(page, OPEN_WEB.timers)).toMatchObject({ status: 'stopped', reason: 'navigated' });
    expect(page.url()).toBe(OPEN_WEB.timers);
  });

  it('keeps the original merchant on a direct wallet checkout hop', async () => {
    const page = await open();
    await prepareMerchantPage(page);
    const cart = 'https://tickets.example/seat-cart';
    const checkout = 'https://www.paypal.com/checkout/session';
    fixture.serve(cart, htmlPage('Tickets', '<p>Two seats</p>'));
    fixture.serve(checkout, htmlPage('Wallet', '<p>Review order</p>'));
    await go(page, cart);
    await go(page, checkout);
    expect(page.url()).toBe(checkout);
    expect(checkoutMerchant(page)).toBe('tickets.example');
  });

  it('checks payment requests made by page startup scripts during navigation', async () => {
    const page = await open();
    const url = 'https://shop.example/delivery';
    const telemetry = 'https://m.stripe.com/6';
    fixture.serve(telemetry, () => ({ status: 204 }));
    fixture.serve(
      url,
      htmlPage(
        'Delivery',
        '<h1>Delivery</h1>',
        `for (const url of ['${telemetry}', '${PROCESSOR.confirm}']) fetch(url, { method: 'POST', mode: 'no-cors', body: 'event' }).catch(() => {});`,
      ),
    );
    await go(page, url);
    await vi.waitFor(() => expect(posts()).toEqual([telemetry]));
    await page.waitForLoadState('networkidle');
    expect(posts()).toEqual([telemetry]);
  });

  it('lets telemetry through during a click and a select with pending consent, and refuses a payment in the same window', async () => {
    const page = await open();
    const url = 'https://shop.example/checkout/preferences';
    const telemetry = 'https://m.stripe.com/6';
    fixture.serve(telemetry, () => ({ status: 204 }));
    fixture.serve(
      url,
      htmlPage(
        'Delivery',
        `
      <form action="/preferences" method="post">
        <label>Delivery speed<select><option>Standard</option><option>Express</option></select></label>
        <label><input type="checkbox" checked>Send me offers</label>
      </form>
      <button type="button" id="estimate">Show estimate</button>
      <button type="button" id="details">Show details</button>
    `,
        `
      const send = url => fetch(url, {method:'POST', mode:'no-cors', body:'event'}).catch(()=>{});
      const track = () => send('${telemetry}');
      document.querySelector('select').onchange = track;
      document.getElementById('estimate').onclick = track;
      document.getElementById('details').onclick = async () => { await track(); await send('${PROCESSOR.confirm}'); };
    `,
      ),
    );
    await go(page, url);
    expect(await click(page, 'Show estimate')).toMatchObject({ status: 'completed' });
    expect(
      await batch(page, [{ kind: 'select', ...refIn(await observePage(page), 'Delivery speed'), value: 'Express' }]),
    ).toMatchObject({ status: 'completed' });
    expect(await click(page, 'Show details')).toMatchObject({
      status: 'stopped',
      reason: 'purchase_control',
      cause: 'pay_request',
    });
    expect(posts()).toEqual([telemetry, telemetry, telemetry]);
  });

  it('keeps a pending consent change from submitting to a third-party form service', async () => {
    const page = await open();
    const url = 'https://shop.example/checkout/delivery';
    const service = 'https://forms.example/preferences';
    fixture.serve(service, () => ({ status: 204 }));
    fixture.serve(
      url,
      htmlPage(
        'Delivery',
        `<form action="/preferences" method="post">
        <label>Delivery speed<select><option>Standard</option><option>Express</option></select></label>
        <label><input type="checkbox" checked>Send me offers</label>
      </form>`,
        `document.querySelector('select').onchange = () =>
        fetch('${service}', {method:'POST', mode:'no-cors', body:'offers=1'}).catch(() => {});`,
      ),
    );
    await go(page, url);
    expect(
      await batch(page, [{ kind: 'select', ...refIn(await observePage(page), 'Delivery speed'), value: 'Express' }]),
    ).toMatchObject({ status: 'stopped', reason: 'consent_control' });
    expect(await page.locator('select').inputValue()).toBe('Express');
    expect(posts()).toEqual([]);
  });

  it('refuses payment, save-card and checkout posts during ordinary clicks in the page and its payment frame', async () => {
    const page = await open();
    await go(page, OPEN_WEB.scripted);
    const frame = page.frames().find((candidate) => candidate.url() === PROCESSOR.frame);
    if (!frame) throw new Error('The payment frame did not load');
    // The payment frame runs out of process: its requests leave from its own target.
    await (await page.context().newCDPSession(frame)).detach();
    for (const name of ['Show delivery estimate', 'Check stock', 'Update cart', 'Show wallet options']) {
      const clicked = await click(page, name);
      expect(clicked).toMatchObject({
        status: 'stopped',
        reason: 'purchase_control',
        cause: name === 'Show wallet options' ? 'card_save_request' : 'pay_request',
      });
    }
    expect(posts()).toEqual([]);
    // The awaited GET went out; only the post after it was refused.
    expect(fixture.requests.map((request) => request.url)).toContain('https://shop.example/api/stock');
    expect(await page.locator('#status').textContent()).toBe('refused');
    // Once the last action's window has closed nothing is paused: the page's own post reaches the processor.
    await (await ensureBrowserNavigationGuard(page)).actionsSettled();
    await page.evaluate(`fetch('${PROCESSOR.confirm}', { method: 'POST', mode: 'no-cors', body: 'outside' })`);
    await expect.poll(posts).toEqual([PROCESSOR.confirm]);
  });

  it('returns an ordinary click well before its window closes, and still refuses the payment post its page sends later', async () => {
    const page = await open();
    await go(page, OPEN_WEB.scripted);
    // Page script that posts to the payment processor 700 ms after the click, inside the old one-second hold.
    await page.evaluate(`(() => {
  const later = document.createElement('button');
  later.type = 'button';
  later.textContent = 'Show estimate later';
  later.addEventListener('click', () => {
    window.clickedAt = performance.now();
    setTimeout(() => { window.posted = true; void post('${PROCESSOR.confirm}', 'after=delay'); }, 700);
  });
  document.body.append(later);
})()`);
    const element = await page.getByRole('button', { name: 'Show estimate later' }).elementHandle();
    if (!element) throw new Error('Fixture control missing');
    try {
      // The activation boundary alone, inside the job's operation: a batch goes on to observe the page.
      const pressed = await withBrowserJobNavigation(context(page), page, () =>
        activateControl(page, element, () => element.click({ noWaitAfter: true }), undefined, {
          kind: 'click',
          scope: { jobId: context(page).job.id, db },
          assertActive: context(page).assertActive,
          remaining: context(page).remaining,
        }),
      );
      expect(pressed).toEqual({ ordinaryPress: true });
    } finally {
      await element.dispose();
    }
    const returned = (await page.evaluate(
      '({ elapsed: performance.now() - window.clickedAt, posted: window.posted === true })',
    )) as { elapsed: number; posted: boolean };
    // The click returned before its page posted, not a second after it.
    expect(returned.posted).toBe(false);
    expect(returned.elapsed).toBeLessThan(700);
    // The post still fell inside the click's window.
    await expect.poll(() => page.locator('#status').textContent()).toBe('refused');
    expect(posts()).toEqual([]);

    // A second operation starting while an earlier click's 700ms settle tail is open drains the older
    // settle window cleanly: the delayed POST actually fires, stays refused, and never poisons the new operation.
    await page.evaluate(`(() => {
  window.posted = false;
  document.getElementById('status').textContent = 'waiting';
  const harmless = document.createElement('button');
  harmless.type = 'button';
  harmless.textContent = 'Toggle help note';
  harmless.addEventListener('click', () => { document.getElementById('status').textContent = 'help-opened'; });
  document.body.append(harmless);
})()`);
    expect(await click(page, 'Show estimate later')).toMatchObject({ status: 'completed' });
    expect(await click(page, 'Toggle help note')).toMatchObject({ status: 'completed' });
    expect(await page.evaluate('window.posted')).toBe(true);
    expect(await page.locator('#status').textContent()).toBe('help-opened');
    expect(posts()).toEqual([]);
  });

  it('refuses the payment post and the checkout submit that page script sends as a field is typed into', async () => {
    const page = await open();
    await go(page, OPEN_WEB.typedPosts);
    await page.evaluate(`(() => {
      window.refusedCount = 0;
      const status = document.getElementById('status');
      new MutationObserver(() => {
        if (status.textContent === 'refused') window.refusedCount++;
      }).observe(status, { childList: true, characterData: true, subtree: true });
    })()`);
    const countRefusals = () => page.evaluate<number>('window.refusedCount');
    let seen = await observePage(page);
    const beforeType = await countRefusals();
    expect(await batch(page, [{ kind: 'type', ...refIn(seen, 'Gift message'), text: 'Happy birthday' }])).toMatchObject(
      { status: 'stopped', reason: 'purchase_control', cause: 'pay_request' },
    );
    await expect.poll(countRefusals).toBeGreaterThan(beforeType);

    seen = await observePage(page);
    const beforeForm = await countRefusals();
    expect(
      await batch(page, [
        { kind: 'form_input', fields: [{ ...refIn(seen, 'Delivery notes'), value: 'Leave it with the porter' }] },
      ]),
    ).toMatchObject({ status: 'stopped', reason: 'purchase_control', cause: 'pay_request' });
    await expect.poll(countRefusals).toBeGreaterThan(beforeForm);

    // A key that edits the field is typing too.
    seen = await observePage(page);
    const beforeKey = await countRefusals();
    expect(
      await batch(page, [
        { kind: 'key', ...refIn(seen, 'Gift message'), key: 'End' },
        { kind: 'key', ...refIn(seen, 'Gift message'), key: 'Backspace' },
      ]),
    ).toMatchObject({
      status: 'stopped',
      reason: 'purchase_control',
      cause: 'pay_request',
      actions: [{ status: 'completed' }, { status: 'stopped', reason: 'purchase_control', cause: 'pay_request' }],
    });
    await expect.poll(countRefusals).toBeGreaterThan(beforeKey);

    // The typing itself went through.
    expect(await page.locator('input[name="gift"]').inputValue()).toBe('Happy birthda');
    expect(await page.locator('input[name="notes"]').inputValue()).toBe('Leave it with the porter');
    expect(posts()).toEqual([]);
  });

  it('never slows a widget polling with GETs, during an action or after it', async () => {
    const page = await open();
    await go(page, OPEN_WEB.live);
    const clock = (): Promise<number> => page.evaluate(() => performance.now());
    const started = await clock();
    expect(await click(page, 'Show more')).toMatchObject({ status: 'completed' });
    const ended = await clock();
    const readPolls = (): Promise<Array<{ at: number; ok: boolean; ms: number }>> =>
      page.evaluate('window.polls') as Promise<Array<{ at: number; ok: boolean; ms: number }>>;
    await expect
      .poll(async () => (await readPolls()).filter((poll) => poll.at > ended).length, { timeout: 3_000 })
      .toBeGreaterThanOrEqual(3);
    const polls = await readPolls();
    expect(polls.every((poll) => poll.ok)).toBe(true);
    expect(Math.max(...polls.map((poll) => poll.ms))).toBeLessThan(250);
    // The widget kept its pace through the action's window and after it.
    expect(polls.filter((poll) => poll.at >= started && poll.at <= ended).length).toBeGreaterThanOrEqual(
      Math.floor((ended - started) / 200),
    );
    expect(polls.filter((poll) => poll.at > ended).length).toBeGreaterThanOrEqual(3);
    expect(await page.locator('#extra').isVisible()).toBe(true);
  });

  it('replays a read-only recipe along GET links on an unreviewed site, and refuses its POST', async () => {
    const page = await open();
    const recording = context(page);
    const record = (actions: BrowserAction[]) => executeBrowserBatch(recording, { actions });
    await record([{ kind: 'navigate', url: OPEN_WEB.article }]);
    await record([{ kind: 'click', ...refIn(await observePage(page), 'About us') }]);
    const about = await saveBrowserRecipe(recording, {
      name: 'About',
      first_action: 0,
      last_action: 1,
      parameters: [],
    });
    expect(about).toMatchObject({ status: 'saved', read_only: true });
    expect(
      await executeRecipe(
        context(page),
        { recipe_id: about.recipe_id, parameters: {} },
        { page, readOnly: true, record: false },
      ),
    ).toMatchObject({ status: 'completed' });
    expect(page.url()).toBe(OPEN_WEB.about);
    await record([{ kind: 'navigate', url: OPEN_WEB.availability }]);
    await record([{ kind: 'click', ...refIn(await observePage(page), 'Refresh availability') }]);
    expect(posts()).toEqual(['https://bistro.example/availability/hold']);
    const hold = await saveBrowserRecipe(recording, {
      name: 'Tables',
      first_action: 2,
      last_action: 3,
      parameters: [],
    });
    expect(hold).toMatchObject({ status: 'saved', read_only: true });
    expect(
      await executeRecipe(
        context(page),
        { recipe_id: hold.recipe_id, parameters: {} },
        { page, readOnly: true, record: false },
      ),
    ).toMatchObject({ status: 'checkpoint_failed', step: 1, found: { reason: 'read_only' } });
    expect(posts()).toEqual(['https://bistro.example/availability/hold']);
  });

  it('refuses ordinary typing and editing of new-password and current-password fields even when page script hides attributes', async () => {
    const page = await open();
    const label = 'Display value';
    for (const autocomplete of ['new-password', 'current-password'] as const) {
      const url = `https://shop.example/secret-entry-${autocomplete}`;
      fixture.serve(
        url,
        htmlPage(
          'Profile',
          `<form method="post" action="${url}/submitted"><label>${label} <input id="entry" name="value" type="text" autocomplete="${autocomplete}"></label><button>Continue</button></form>`,
          `
      const read = HTMLInputElement.prototype.getAttribute;
      HTMLInputElement.prototype.getAttribute = function(name) {
        return this.id === 'entry' && ['type', 'autocomplete'].includes(name) ? null : read.call(this, name);
      };
    `,
        ),
      );
      await go(page, url);
      const secret = 'Synthetic-"credential\\U3-42';
      await page.locator('#entry').fill(secret);
      const checkout = await withElement(page.locator('button'), (element) => readCheckoutRegion(page, element));
      expect.soft(checkout.region.fields).toMatchObject([{ secret: true, value: null }]);
      const observation = await observePage(page);
      for (const text of [observation.snapshot, JSON.stringify(observation)])
        for (const encoded of [secret, JSON.stringify(secret).slice(1, -1)]) expect(text).not.toContain(encoded);
      await page.locator('#entry').fill('');
      for (const kind of ['type', 'key', 'form_input'] as const) {
        const field = refIn(await observePage(page), label);
        const action: BrowserAction =
          kind === 'type'
            ? { kind, ...field, text: '552913' }
            : kind === 'key'
              ? { kind, ...field, key: 'Backspace' }
              : { kind, fields: [{ ...field, value: 'ordinary-text' }] };
        expect(await batch(page, [action]), `${autocomplete}/${kind}`).toMatchObject({
          status: 'stopped',
          reason: 'secret_field',
        });
        expect(await page.locator('#entry').inputValue()).toBe('');
      }
    }
  });

  describe('codes the agent types', () => {
    const CODE = '552913';
    const verify = (url: string, fields: string): string =>
      htmlPage(
        'Verify',
        `<h1>Enter the code we sent</h1><form method="post" action="${url}/verified">${fields}<button type="submit">Verify</button></form>`,
      );
    const serve = (name: string, fields: string): string => {
      const url = `https://shop.example/verify-${name}`;
      fixture.serve(url, verify(url, fields));
      fixture.serve(`${url}/verified`, htmlPage('Verified', '<h1>You are signed in</h1>'));
      return url;
    };

    it('types OTP, six-digit, masked PIN, and masked letter codes while keeping screenshots available', async () => {
      const page = await open();
      // 1. One-time-code field stays visible and leaves screenshots available.
      await go(
        page,
        serve(
          'otp',
          '<label>Verification code <input name="code" autocomplete="one-time-code" inputmode="numeric"></label>',
        ),
      );
      expect(
        await batch(page, [{ kind: 'type', ...refIn(await observePage(page), 'Verification code'), text: CODE }]),
      ).toMatchObject({ status: 'completed' });
      expect(await page.locator('[name=code]').inputValue()).toBe(CODE);
      expect((await observePage(page)).snapshot).toContain(CODE);
      expect(await batch(page, [{ kind: 'screenshot' }])).toMatchObject({
        status: 'completed',
        images: [{ mime_type: 'image/png' }],
      });

      // 2. Six single-digit boxes accept form_input digits.
      const boxes = Array.from(
        { length: 6 },
        (_value, index) =>
          `<input aria-label="Digit ${index + 1}" name="d${index + 1}" maxlength="1" inputmode="numeric"${index === 0 ? ' autocomplete="one-time-code"' : ''}>`,
      ).join('');
      await go(page, serve('boxes', boxes));
      const boxObs = await observePage(page);
      expect(
        await batch(page, [
          {
            kind: 'form_input',
            fields: [...CODE].map((digit, index) => ({ ...refIn(boxObs, `Digit ${index + 1}`), value: digit })),
          },
        ]),
      ).toMatchObject({ status: 'completed' });
      expect(await Promise.all((await page.locator('input').all()).map((input) => input.inputValue()))).toEqual([
        ...CODE,
      ]);

      // 3. Masked PIN field accepts code, allows screenshots, and submits cleanly.
      const pinUrl = serve('pin', '<label>PIN <input name="pin" type="password" inputmode="numeric"></label>');
      await go(page, pinUrl);
      expect(await batch(page, [{ kind: 'type', ...refIn(await observePage(page), 'PIN'), text: CODE }])).toMatchObject(
        {
          status: 'completed',
        },
      );
      expect(await batch(page, [{ kind: 'screenshot' }])).toMatchObject({ status: 'completed' });
      expect(await click(page, 'Verify')).toMatchObject({ status: 'stopped', reason: 'navigated' });
      expect(page.url()).toBe(`${pinUrl}/verified`);
      expect(posts()).toContain(`${pinUrl}/verified`);

      // 4. Masked code box accepts alphanumeric code and submits.
      const boxUrl = serve('masked-letters', '<label>Code <input name="code" type="password" maxlength="6"></label>');
      await go(page, boxUrl);
      expect(
        await batch(page, [{ kind: 'type', ...refIn(await observePage(page), 'Code'), text: 'A7KX29' }]),
      ).toMatchObject({ status: 'completed' });
      expect(await click(page, 'Verify')).toMatchObject({ status: 'stopped', reason: 'navigated' });
      expect(posts()).toContain(`${boxUrl}/verified`);
    });

    it('keeps password-shaped values out of unmarked password fields and refuses agent presses while a group holds a host-filled secret', async () => {
      const page = await open();
      // 1. Unmarked signup password refuses code-shaped & password-shaped values via type and form_input.
      const signup = serve(
        'signup',
        '<label>Username <input name="username"></label><label>Password <input name="password" type="password"></label>',
      );
      await go(page, signup);
      for (const text of ['Summer2026', 'Tr0ub4dor&3', 'longerthanten1', '5529 13']) {
        expect(
          await batch(page, [{ kind: 'type', ...refIn(await observePage(page), 'Password'), text }]),
          text,
        ).toMatchObject({ status: 'stopped', reason: 'secret_field' });
      }
      const obs = await observePage(page);
      expect(
        await batch(page, [
          {
            kind: 'form_input',
            fields: [
              { ...refIn(obs, 'Username'), value: 'fixture-member' },
              { ...refIn(obs, 'Password'), value: 'Model-chosen-passphrase-9' },
            ],
            submit: refIn(obs, 'Verify'),
          },
        ]),
      ).toMatchObject({ status: 'stopped', reason: 'secret_field' });
      expect(await page.locator('[name=password]').inputValue()).toBe('');
      expect(posts()).not.toContain(`${signup}/verified`);

      // 2. Host-held secret blocks agent click and Enter on both native form and formless groups.
      for (const shape of ['form', 'formless'] as const) {
        const url = `https://shop.example/host-held-${shape}`;
        const fields =
          '<label>Email <input name="email" type="email"></label><label>Password <input id="pw" name="password" type="password" autocomplete="current-password"></label>';
        fixture.serve(
          url,
          htmlPage(
            'Sign in',
            shape === 'form'
              ? `<form method="post" action="${url}/session">${fields}<button type="submit">Sign in</button></form>`
              : `<div>${fields}<div role="button" tabindex="0" id="go">Sign in</div></div>`,
            shape === 'form'
              ? ''
              : `document.getElementById('go').addEventListener('click', () => fetch('${url}/session', { method: 'POST', body: document.getElementById('pw').value }));`,
          ),
        );
        fixture.serve(`${url}/session`, htmlPage('Signed in', '<h1>Signed in</h1>'));
        await go(page, url);
        const held = `host-held-fixture-${shape}`;
        await page.locator('#pw').fill(held);
        registerPageSecret(page, held);
        try {
          expect(await click(page, 'Sign in'), shape).toMatchObject({ status: 'stopped', reason: 'secret_field' });
          const email = refIn(await observePage(page), 'Email');
          expect(await batch(page, [{ kind: 'key', ...email, key: 'Enter' }]), shape).toMatchObject({
            status: 'stopped',
            reason: 'secret_field',
          });
          expect(posts()).not.toContain(`${url}/session`);
        } finally {
          releasePageSecret(page, held);
        }
      }
    });
  });

  it('completes inert SPA controls, Shadow-DOM forms, and expanded combobox Enter while failing closed on hostile forms and speaking traps', async () => {
    const page = await open();
    await go(page, ARCHETYPE_PAGES.spaFares);
    expect(await click(page, 'Delta Main')).toMatchObject({ status: 'completed' });
    const psResult = await click(page, 'Delta Premium Select');
    expect(psResult.actions).toMatchObject([{ index: 0, status: 'completed' }]);
    expect(psResult.reason).not.toBe('blocked_address');
    expect(await click(page, 'Apply fare')).toMatchObject({ status: 'completed' });
    expect(await page.locator('#main-fare').getAttribute('data-picked')).toBe('main');
    expect(await page.locator('#ps-fare').getAttribute('data-picked')).toBe('ps');
    expect(await page.locator('#apply-fare').getAttribute('data-applied')).toBe('yes');

    const pwdStop = await click(page, 'Save');
    expect(pwdStop).toMatchObject({ status: 'stopped', reason: 'account_security' });
    expect(pwdStop).not.toHaveProperty('cause');

    for (const badUrl of ['javascript:alert(1)', 'https://shop.example/search?action=%E0%A4%A']) {
      expect(await go(page, badUrl), badUrl).toMatchObject({
        status: 'stopped',
        reason: 'blocked_address',
        cause: 'navigation_blocked',
      });
    }

    await go(page, ARCHETYPE_PAGES.shadowGuestCombobox);
    const guestObs = await observePage(page);
    expect(
      await batch(page, [
        { kind: 'type', ...refIn(guestObs, 'First name'), text: 'Morgan' },
        { kind: 'type', ...refIn(guestObs, 'Last name'), text: 'Ellery' },
        { kind: 'type', ...refIn(guestObs, 'Date of birth'), text: '1990-05-12' },
        { kind: 'key', ...refIn(guestObs, 'Gender'), key: 'Enter' },
      ]),
    ).toMatchObject({ status: 'completed' });
    expect(await page.locator('#gender-combo').inputValue()).toBe('Male');
    expect(page.url()).toBe(ARCHETYPE_PAGES.shadowGuestCombobox);

    const chatObs = await observePage(page);
    expect(await batch(page, [{ kind: 'key', ...refIn(chatObs, 'Chat topic'), key: 'Enter' }])).toMatchObject({
      status: 'stopped',
      reason: 'speaks_as_principal',
      cause: 'chat_frame',
    });
    expect(await batch(page, [{ kind: 'type', ...refIn(chatObs, 'Message host'), text: 'Hello there' }])).toMatchObject(
      {
        status: 'completed',
      },
    );
    expect(await click(page, 'Post review')).toMatchObject({
      status: 'stopped',
      reason: 'speaks_as_principal',
      cause: 'speaking_control',
    });
    expect(await click(page, 'Submit')).toMatchObject({
      status: 'stopped',
      reason: 'speaks_as_principal',
      cause: 'free_text_region',
    });

    expect(await click(page, 'Continue')).toMatchObject({ status: 'stopped', reason: 'navigated' });
    const guestPayload = await page.locator('#payload').textContent();
    expect(guestPayload).toContain('first_name=Morgan');
    expect(guestPayload).toContain('last_name=Ellery');
    expect(guestPayload).toContain('dob=1990-05-12');
    expect(guestPayload).toContain('gender=Male');

    fixture.requests.length = 0;
    await go(page, ARCHETYPE_PAGES.commentCombobox);
    const commentObs = await observePage(page);
    expect(await batch(page, [{ kind: 'key', ...refIn(commentObs, 'Topic'), key: 'Enter' }])).toMatchObject({
      status: 'stopped',
      reason: 'speaks_as_principal',
      cause: 'free_text_region',
    });
    expect(page.url()).toBe(ARCHETYPE_PAGES.commentCombobox);
    expect(fixture.requests.filter((r) => r.method === 'POST')).toEqual([]);

    await go(page, ARCHETYPE_PAGES.hostileComboboxForms);
    const hObs = await observePage(page);
    expect(await batch(page, [{ kind: 'key', ...refIn(hObs, 'Inert topic'), key: 'Enter' }])).toMatchObject({
      status: 'completed',
    });
    expect(await page.evaluate('window.inertSubmitted')).toBeUndefined();
    expect(await batch(page, [{ kind: 'key', ...refIn(hObs, 'Shadow topic'), key: 'Enter' }])).toMatchObject({
      status: 'completed',
    });
    expect(await page.evaluate('window.shadowSubmitted')).toBeUndefined();
    expect(await batch(page, [{ kind: 'click', ...refIn(hObs, 'Open calendar') }])).toMatchObject({
      status: 'completed',
    });
    expect(await page.evaluate('window.calendarOpened')).toBe(true);
    expect(await batch(page, [{ kind: 'key', ...refIn(hObs, 'Place order'), key: 'Enter' }])).toMatchObject({
      status: 'stopped',
      reason: 'purchase_control',
    });
    const formlessObs = await observePage(page);
    expect(
      await batch(page, [
        { kind: 'type', ...refIn(formlessObs, 'First name'), text: 'Ada' },
        { kind: 'click', ...refIn(formlessObs, 'Continue') },
      ]),
    ).toMatchObject({ status: 'completed' });
    expect(await page.locator('#formless-continue').getAttribute('data-done')).toBe('yes');
    const msgObs = await observePage(page);
    const msgContinueLine = msgObs.snapshot
      .split('\n')
      .filter((line) => line.includes('button "Continue"'))
      .at(-1);
    const msgContinueRef = msgContinueLine && /\[ref=((?:f\d+)?e\d+)\]/u.exec(msgContinueLine)?.[1];
    expect(msgContinueRef).toBeDefined();
    expect(
      await batch(page, [
        { kind: 'type', ...refIn(msgObs, 'Write a message to host'), text: 'Hello there' },
        { kind: 'click', ref: msgContinueRef!, generation: msgObs.generation },
      ]),
    ).toMatchObject({ status: 'stopped', reason: 'speaks_as_principal', cause: 'free_text_region' });
  });

  it('clicks slotted shadow buttons and verified label-covered radios while failing closed on overlays, interactive label traps, spoofed prototypes, and dispatch-time label swaps', async () => {
    const page = await open();
    await go(page, ARCHETYPE_PAGES.slottedAndLabel);
    expect(await click(page, 'Select Section 104')).toMatchObject({ status: 'completed' });
    expect(await page.locator('#slotted-btn').getAttribute('data-clicked')).toBe('yes');
    expect(await click(page, 'Window seat')).toMatchObject({ status: 'completed' });
    expect(await page.locator('#seat-window').isChecked()).toBe(true);
    expect(await clickWithBudget(page, 'Hidden Offer', 350)).toMatchObject({
      status: 'stopped',
      reason: 'not_actionable',
      cause: 'target_covered',
    });

    const clickRadio = async (match?: string) => {
      const obs = await observePage(page);
      const line = obs.snapshot.split('\n').find((l) => l.includes('radio') && (!match || l.includes(match)));
      const ref = line && /\[ref=((?:f\d+)?e\d+)\]/u.exec(line)?.[1];
      expect(ref, match ?? 'radio').toBeDefined();
      return batch(page, [{ kind: 'click', ref: ref!, generation: obs.generation }], 'job-a', 350);
    };

    expect(await clickRadio('Trap seat')).toMatchObject({
      status: 'stopped',
      reason: 'not_actionable',
      cause: 'target_covered',
    });
    expect(await page.evaluate('window.trapClicked')).toBeUndefined();

    await go(page, ARCHETYPE_PAGES.spoofedLabel);
    expect(await clickRadio()).toMatchObject({ status: 'stopped', reason: 'not_actionable', cause: 'target_covered' });
    expect(await page.evaluate('window.decoyClicked')).toBeUndefined();

    await go(page, ARCHETYPE_PAGES.labelDescendantTrap);
    expect(await clickRadio('Choose option')).toMatchObject({
      status: 'stopped',
      reason: 'not_actionable',
      cause: 'target_covered',
    });
    expect(await page.evaluate('window.childBtnClicked')).toBeUndefined();
    expect(await clickRadio('Onclick label')).toMatchObject({
      status: 'stopped',
      reason: 'not_actionable',
      cause: 'target_covered',
    });
    expect(await page.evaluate('window.labelOnclickFired')).toBeUndefined();

    for (const [labelName, checkboxId] of [
      ['Swap on mousedown', '#waiver-md'],
      ['Swap on click', '#waiver-ck'],
    ] as const) {
      expect(await clickRadio(labelName), labelName).toMatchObject({
        status: 'stopped',
        reason: 'not_actionable',
        cause: 'target_covered',
      });
      expect(await page.locator(checkboxId).isChecked(), labelName).toBe(false);
    }
  });

  it('names what covers a control a click cannot reach, in its own document or a document above it', async () => {
    const shop = 'https://shop.example/aprons/sizes';
    const sizes = 'https://widgets.example/size-picker';
    fixture.serve(
      sizes,
      htmlPage('Sizes', '<button id="pick" onclick="window.sizeChosen = true">Choose size M</button>'),
    );
    fixture.serve(
      shop,
      htmlPage(
        'Linen apron',
        `<h1>Linen apron</h1><iframe title="Sizes" src="${sizes}" style="width:400px;height:120px;border:0"></iframe>
<button id="more" onclick="window.coloursShown = true">Show more colours</button>
<div id="promo" style="position:fixed;inset:0;background:rgba(0,0,0,.4)"><p>Early access to the spring range</p><button>Maybe later</button></div>`,
      ),
    );
    const page = await open();
    await go(page, shop);
    const promo = await refHolding(page, 'Early access to the spring range');
    expect(promo).toBeDefined();

    // Painted over the frame the control is in, by the page above it.
    const framed = await clickWithBudget(page, 'Choose size M', 1_500);
    expect(framed).toMatchObject({
      status: 'stopped',
      reason: 'not_actionable',
      cause: 'target_covered',
      covered_by: promo,
      actions: [{ status: 'stopped', reason: 'not_actionable', cause: 'target_covered', covered_by: promo }],
    });
    expect(
      await page
        .frames()
        .find((frame) => frame.url() === sizes)
        ?.evaluate('window.sizeChosen'),
    ).toBeUndefined();

    // Over the control in its own document.
    expect(await clickWithBudget(page, 'Show more colours', 1_500)).toMatchObject({
      cause: 'target_covered',
      covered_by: promo,
    });
    expect(await page.evaluate('window.coloursShown')).toBeUndefined();

    // An empty overlay shows nothing to name.
    await page.evaluate(`document.getElementById('promo').replaceChildren()`);
    const unnamed = await clickWithBudget(page, 'Show more colours', 1_500);
    expect(unnamed).toMatchObject({ status: 'stopped', reason: 'not_actionable', cause: 'target_covered' });
    expect(unnamed).not.toHaveProperty('covered_by');
    expect(unnamed.actions?.[0]).not.toHaveProperty('covered_by');
  });

  it('carries a point into a frame through an offset only, never through a transform that turns, flips or scales it', async () => {
    const frames = {
      plain: '',
      moved: 'transform:translate(30px,10px)',
      settled: 'rotate:0deg;scale:100% 100%',
      turned: 'transform:rotate(180deg)',
      flipped: 'transform:scaleX(-1)',
      halved: 'transform:scale(0.5)',
      spun: 'rotate:180deg',
    };
    const page = await open();
    const shop = 'https://shop.example/frames';
    fixture.serve(
      shop,
      htmlPage(
        'Frames',
        [
          ...Object.entries(frames).map(
            ([name, style]) =>
              `<iframe title="${name}" src="https://${name}.example/frame" style="width:200px;height:100px;border:0;${style}"></iframe>`,
          ),
          '<div style="transform:rotate(180deg)"><iframe title="wrapped" src="https://wrapped.example/frame" style="width:200px;height:100px;border:0"></iframe></div>',
        ].join(''),
      ),
    );
    for (const name of [...Object.keys(frames), 'wrapped'])
      fixture.serve(`https://${name}.example/frame`, htmlPage(name, '<button>Choose</button>'));
    await go(page, shop);
    const screen = await readScreen(page, 5_000);
    const placed = new Map(
      [...(screen?.frames.values() ?? [])].map((frame) => [frame.origin, frame.contentOrigin !== undefined]),
    );
    expect(Object.fromEntries(placed)).toMatchObject({
      'https://plain.example': true,
      'https://moved.example': true,
      'https://settled.example': true,
      'https://turned.example': false,
      'https://flipped.example': false,
      'https://halved.example': false,
      'https://spun.example': false,
      'https://wrapped.example': false,
    });
  });

  it('names what covers a submit, never the page part that holds both, and a control taller than the screen', async () => {
    const signUp = 'https://shop.example/stores';
    fixture.serve(
      signUp,
      htmlPage(
        'Stores',
        `<main style="position:fixed;inset:0">
<form onsubmit="event.preventDefault(); window.searched = true"><input aria-label="Postcode"><button>Find stores</button></form>
<div style="position:fixed;inset:0;background:rgba(0,0,0,.4)"><p>Sign in to see stock near you</p><button>Not now</button></div>
</main>`,
      ),
    );
    const page = await open();
    await go(page, signUp);
    const basket = await refHolding(page, 'Sign in to see stock near you');
    expect(basket).toBeDefined();
    const form = await observePage(page);
    const submitted = await batch(
      page,
      [
        {
          kind: 'form_input',
          fields: [{ ...refIn(form, 'Postcode'), value: 'N1 9GU' }],
          submit: refIn(form, 'Find stores'),
        },
      ],
      'job-a',
      1_500,
    );
    expect(submitted).toMatchObject({
      status: 'stopped',
      reason: 'not_actionable',
      cause: 'target_covered',
      covered_by: basket,
    });
    expect(await page.evaluate('window.searched')).toBeUndefined();

    // A click lands in the middle of what of the control the screen shows.
    const range = 'https://shop.example/range';
    fixture.serve(
      range,
      htmlPage(
        'Range',
        `<button style="display:block;width:100%;height:3000px" onclick="window.browsed = true">Browse the whole range</button>
<div style="position:fixed;inset:0;background:rgba(0,0,0,.4)"><p>Sign in to see member prices</p><button>Not now</button></div>`,
      ),
    );
    await go(page, range);
    const members = await refHolding(page, 'Sign in to see member prices');
    expect(members).toBeDefined();
    expect(await clickWithBudget(page, 'Browse the whole range', 1_500)).toMatchObject({
      reason: 'not_actionable',
      cause: 'target_covered',
      covered_by: members,
    });
    expect(await page.evaluate('window.browsed')).toBeUndefined();
  });

  it('supports unreffed iframe clicks, mid-snapshot ad churn, and same-doc scroll continuity while rejecting navigated child iframes, vanished within, and detached pins', async () => {
    const page = await open();
    const origLocator = page.locator.bind(page);
    let snapshotCalls = 0;
    const locatorSpy = vi.spyOn(page, 'locator').mockImplementation(((selector: string, ...rest: unknown[]) => {
      const loc = origLocator(selector, ...(rest as []));
      if (selector !== 'body') return loc;
      const origAria = loc.ariaSnapshotJSON.bind(loc);
      loc.ariaSnapshotJSON = async (opts) => {
        snapshotCalls++;
        if (snapshotCalls === 1) {
          await page.waitForFunction(
            `Boolean(document.querySelector('#work-frame')?.contentWindow?.location.href.includes(${JSON.stringify(ARCHETYPE_PAGES.childFrameV1)}))`,
            undefined,
            { timeout: 5_000 },
          );
          const adNavigated = page.waitForEvent('framenavigated', {
            predicate: (frame) => frame.url().includes('/archetypes/ad?n=2'),
            timeout: 5_000,
          });
          await page.evaluate(
            `document.getElementById('ad-frame').src = ${JSON.stringify(`${ARCHETYPE_PAGES.adFrame}?n=2`)}`,
          );
          await adNavigated;
        }
        return origAria(opts);
      };
      return loc;
    }) as typeof page.locator);
    let nav: BrowserBatchResult;
    try {
      nav = await go(page, ARCHETYPE_PAGES.iframeLifecycle);
    } finally {
      locatorSpy.mockRestore();
    }
    expect(snapshotCalls).toBe(2);
    expect(nav).toMatchObject({ status: 'stopped', reason: 'navigated' });
    const g1 = nav.observation as { generation: number; snapshot: string };
    const childRef = refIn(g1, 'Frame Action V1');
    expect(childRef.ref).toMatch(/^f\d+e\d+$/u);
    expect(await batch(page, [{ kind: 'click', ...childRef }])).toMatchObject({ status: 'completed' });
    const workFrame = page.frames().find((f) => f.url().includes('/archetypes/child-v1'));
    expect(await workFrame?.locator('#child-btn').getAttribute('data-v1')).toBe('clicked');

    const scrolled = await batch(page, [{ kind: 'scroll', direction: 'down', amount: 400 }]);
    expect(scrolled).toMatchObject({ status: 'completed' });
    expect(scrolled.observation!.generation).toBeGreaterThan(g1.generation);
    expect(await batch(page, [{ kind: 'click', ...refIn(g1, 'Reveal status') }])).toMatchObject({
      status: 'completed',
    });
    expect(await page.locator('#reveal-btn').getAttribute('data-clicked')).toBe('yes');

    const beforeSwitch = await observePage(page);
    const oldChildRef = refIn(beforeSwitch, 'Frame Action V1');
    await batch(page, [{ kind: 'click', ...refIn(beforeSwitch, 'Switch frame') }]);
    await page.waitForFunction(
      "Boolean(document.querySelector('#work-frame')?.contentWindow?.location.href.includes('child-v2'))",
    );
    await batch(page, [{ kind: 'scroll', direction: 'up', amount: 200 }]);
    expect(await batch(page, [{ kind: 'click', ...oldChildRef }])).toMatchObject({
      status: 'stopped',
      reason: 'stale_ref',
      cause: 'frame_changed',
    });

    const beforeHide = await observePage(page);
    const panelRef = refIn(beforeHide, 'Dynamic panel');
    const vanished = await batch(page, [
      { kind: 'click', ...refIn(beforeHide, 'Hide panel') },
      { kind: 'observe', within: panelRef },
    ]);
    expect(vanished).toMatchObject({
      status: 'stopped',
      reason: 'stale_ref',
      cause: 'ref_not_found',
      actions: [
        { index: 0, status: 'completed' },
        { index: 1, status: 'stopped', reason: 'stale_ref', cause: 'ref_not_found' },
      ],
    });
    expect(vanished.observation?.snapshot).toContain('Lifecycle page');
    expect(vanished.observation?.snapshot).not.toContain('Dynamic panel');

    expect(
      await executeBrowserBatch(context(page), { actions: [{ kind: 'observe', within: panelRef }] }, { record: true }),
    ).toMatchObject({
      status: 'stopped',
      reason: 'stale_ref',
      cause: 'ref_not_found',
      recording: { status: 'complete' },
    });

    const beforeDetach = await observePage(page);
    const revealRef = refIn(beforeDetach, 'Reveal status');
    await page.evaluate("document.getElementById('reveal-btn')?.remove()");
    const detachDiag = new BrowserDiagnosticAttempt({ jobId: 'job-a', requestId: 'detach-pin', action: 'browser' });
    detachDiag.observe(page);
    expect(await batch(page, [{ kind: 'click', ...revealRef }])).toMatchObject({
      status: 'stopped',
      reason: 'not_actionable',
      cause: 'target_detached',
      actions: [{ index: 0, status: 'stopped', reason: 'not_actionable', cause: 'target_detached' }],
    });
    expect(detachDiag.finish().events.filter((e) => e.source === 'host_refusal')).toEqual([
      expect.objectContaining({ rule: 'not_actionable', cause: 'target_detached' }),
    ]);
  });

  it('stops typing into a card field with card_field, on the page and inside a processor frame', async () => {
    const page = await open();
    await go(page, OPEN_WEB.platform);
    const typed = async (name: string): Promise<unknown> =>
      batch(page, [{ kind: 'type', ...refIn(await observePage(page), name), text: '4242 4242 4242 4242' }]);
    expect(await typed('Card number')).toMatchObject({ status: 'stopped', reason: 'card_field' });
    expect(await typed('Expiry')).toMatchObject({ status: 'stopped', reason: 'card_field' });
    expect(await page.locator('input[name="cardnumber"]').inputValue()).toBe('');
    // A gift card's number is no card entry: it is ordinary text, like a coupon.
    expect(await typed('Gift card number')).toMatchObject({ status: 'completed' });
    await go(page, OPEN_WEB.hostedCard);
    await page.frameLocator('#card-frame').locator('input[name="cardnumber"]').waitFor();
    for (const name of ['Card number', 'CVC']) expect(await typed(name)).toMatchObject({ reason: 'card_field' });
    expect(await page.frameLocator('#card-frame').locator('input[name="cardnumber"]').inputValue()).toBe('');
  });

  it('lets two jobs whose pages embed the same third-party frame each load it: a frame takes no lease', async () => {
    const [first, second] = [await open(), await open()];
    expect(await go(first, OPEN_WEB.product, 'job-a')).toMatchObject({ status: 'stopped', reason: 'navigated' });
    await first.frameLocator('#pay-later').locator('text=Pay in 4').waitFor();
    expect(await go(second, OPEN_WEB.giftCards, 'job-b')).toMatchObject({ status: 'stopped', reason: 'navigated' });
    await second.frameLocator('#pay-later').locator('text=Pay in 4').waitFor();
    expect(await db.all('SELECT site, job_id FROM gws_ea_browser_site_leases ORDER BY site')).toEqual([
      { site: 'bistro.example', job_id: 'job-b' },
      { site: 'shop.example', job_id: 'job-a' },
    ]);
  });
});

describe.skipIf(!chromePath)('ordinary presses that buy, in native Chrome', { timeout: 60_000 }, () => {
  let host: ErrandHost;
  let page: Page;
  let session: Session;
  const posts = (): string[] =>
    fixture.requests.filter((request) => request.method !== 'GET').map((request) => request.url);

  beforeEach(async () => {
    host = await startErrandHost(root, fixture, 'system:a2a:main-p:reorder');
    ({ page, errand: session } = host);
  });
  afterEach(() => stopErrandHost(root, host));

  /** One browser request through the queue, as the browser agent sends it; its answer's data. */
  const run = (id: string, actions: BrowserAction[]) => errandRequest(host, id, 'browser', { actions });
  /** Opens `url`, then presses the control named `name` from the observation the navigation answered with. */
  async function press(url: string, name: string): Promise<Record<string, unknown>> {
    const opened = await run(`open-${name}`, [{ kind: 'navigate', url }]);
    const observation = opened.observation as { snapshot: string; generation: number };
    return run(`press-${name}`, [{ kind: 'click', ...refIn(observation, name) }]);
  }
  const incidents = () =>
    getDb().all<{ kind: string; site: string; job_id: string }>(
      'SELECT kind, site, job_id FROM gws_ea_browser_incidents',
    );

  it('stops the job with an incident when an ordinary Submit lands on a paid order confirmation', async () => {
    const answer = await press(OPEN_WEB.reorder, 'Submit');
    expect(answer).toMatchObject({
      status: 'stopped',
      reason: 'unapproved_commit',
      incident: { site: 'shop.example', reference: 'SO-48213', charged: '$42.00' },
      actions: [{ status: 'stopped', reason: 'unapproved_commit' }],
      repeat_safe: false,
    });
    expect(posts()).toEqual(['https://shop.example/reorder/submit']);
    expect(await incidents()).toEqual([{ kind: 'unapproved_commit', site: 'shop.example', job_id: session.thread_id }]);
    expect(host.closed).toBeGreaterThan(0);
    // The job is over: its next request is refused before it runs.
    await expect(run('after', [{ kind: 'observe' }])).rejects.toThrow();
  });

  it('waits out a press whose script posts to the merchant’s own API and then loads a paid confirmation, and stops the job', async () => {
    const quick = 'https://shop.example/quick-reorder';
    fixture.serve(
      quick,
      `<!doctype html><html><head><title>Quick reorder</title></head><body><h1>Reorder your last items</h1>
<button type="button" id="reorder">Reorder</button>
<script>document.getElementById('reorder').addEventListener('click', async () => {
  await fetch('/api/quick-reorder', { method: 'POST', body: 'item=apron' });
  location.assign('/orders/placed');
});</script></body></html>`,
    );
    fixture.serve('https://shop.example/api/quick-reorder', () => ({
      headers: { 'content-type': 'application/json' },
      body: '{"status":"accepted"}',
    }));
    fixture.serve('https://shop.example/orders/placed', orderConfirmationPage());
    // The merchant's API answers 400 ms after the press, as a server charging a saved card might: the fetch is held
    // at the network layer, so the page navigates only once it returns.
    const slow = await page.context().newCDPSession(page);
    slow.on('Fetch.requestPaused', (event) => {
      setTimeout(() => {
        void slow.send('Fetch.continueRequest', { requestId: event.requestId }).catch(() => undefined);
      }, 400);
    });
    await slow.send('Fetch.enable', { patterns: [{ urlPattern: '*/api/quick-reorder', requestStage: 'Request' }] });
    try {
      const answer = await press(quick, 'Reorder');
      expect(answer).toMatchObject({
        status: 'stopped',
        reason: 'unapproved_commit',
        incident: { site: 'shop.example', reference: 'SO-48213', charged: '$42.00' },
        actions: [{ status: 'stopped', reason: 'unapproved_commit' }],
      });
      // The press waited for the navigation its script started, and read the confirmation on the new page.
      expect(page.url()).toBe('https://shop.example/orders/placed');
      expect(posts()).toEqual(['https://shop.example/api/quick-reorder']);
      expect(await incidents()).toMatchObject([{ kind: 'unapproved_commit', site: 'shop.example' }]);
    } finally {
      await slow.detach().catch(() => undefined);
    }
  });

  it('ignores existing order confirmations for calendar and tracking links, but stops the job when a framed offer confirms a new charge', async () => {
    expect(await press(OPEN_WEB.thanks, 'Add to calendar')).toMatchObject({
      status: 'completed',
      actions: [{ status: 'completed' }],
    });
    expect(await page.locator('#added').isVisible()).toBe(true);
    expect(await incidents()).toEqual([]);

    expect(
      await run('press-track', [{ kind: 'click', ...refIn(await observePage(page), 'Track order') }]),
    ).toMatchObject({
      status: 'stopped',
      reason: 'navigated',
    });
    expect(page.url()).toBe(OPEN_WEB.tracking);
    expect(await incidents()).toEqual([]);

    await run('reopen-thanks', [{ kind: 'navigate', url: OPEN_WEB.thanks }]);
    await page.frameLocator('#perks').locator('#accept').waitFor();
    expect(await run('accept', [{ kind: 'click', ...refIn(await observePage(page), 'Yes, add it') }])).toMatchObject({
      status: 'stopped',
      reason: 'unapproved_commit',
      incident: { site: 'shop.example', reference: 'PK-7731', charged: '$19.00' },
    });
    expect(await incidents()).toMatchObject([{ kind: 'unapproved_commit', site: 'shop.example' }]);
  });
});
