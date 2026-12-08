import fs from 'node:fs';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Page } from 'playwright-core';

const { root } = await vi.hoisted(async () => {
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  return { root: join(tmpdir(), 'nanoclaw-open-web-archetypes-tests') };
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

import type { SqliteDriver } from '../../db/drivers/sqlite.js';
import { getDb } from '../../db/index.js';
import { useFakeGateway } from '../gws-ea-sealed-gateway/testing/fake-gateway.js';
import type { BrowserAction, BrowserBatchResult, BrowserExecutionContext } from './actions.js';
import { BrowserDiagnosticAttempt } from './diagnostics.js';
import { executeBrowserBatch } from './executor.js';
import * as loginStoreModule from './login-store.js';
import { observePage } from './observe.js';
import { ARCHETYPE_PAGES, openWebFixture, refIn, type OpenWebFixture } from './open-web-native-fixture.js';
import { useAvailableBrowser } from './testing/browser-runtime.js';
import { testLoginStore } from './testing/login-store.js';
import {
  errandRequest,
  jobContext,
  jobDb,
  startErrandHost,
  stopErrandHost,
  type ErrandHost,
} from './testing/open-web-native-helpers.js';

const chromePath = process.env.GWS_EA_BROWSER_TEST_CHROME;

let fixture: OpenWebFixture;
let defaultLogins: ReturnType<typeof testLoginStore>;

beforeAll(async () => {
  if (chromePath) fixture = await openWebFixture(chromePath);
}, 30_000);
afterAll(async () => {
  await fixture?.close();
});
beforeEach(() => {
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

describe.skipIf(!chromePath)(
  'open-web UI archetypes and paired security controls in native Chrome',
  { timeout: 90_000 },
  () => {
    let db: SqliteDriver;
    let pages: Page[];

    beforeEach(async () => {
      pages = [];
      db = await jobDb('job-arch');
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
    const context = (page: Page, job = 'job-arch'): BrowserExecutionContext => jobContext(db, page, job);
    const batch = (
      page: Page,
      actions: BrowserAction[],
      options: { record?: boolean } = { record: false },
    ): Promise<BrowserBatchResult> => executeBrowserBatch(context(page), { actions }, options);
    const go = (page: Page, url: string): Promise<BrowserBatchResult> => batch(page, [{ kind: 'navigate', url }]);
    const clickNamed = async (page: Page, name: string): Promise<BrowserBatchResult> => {
      const obs = await observePage(page);
      return batch(page, [{ kind: 'click', ...refIn(obs, name) }]);
    };

    describe('binary Yes/No opt-out consent, styled wrappers, and legal/waiver negative controls', () => {
      it('auto-declines styled bordered binary insurance and marketing radios on submit without consent_required', async () => {
        const page = await open();
        expect(await go(page, ARCHETYPE_PAGES.ticketOptOut)).toMatchObject({ reason: 'navigated' });
        const result = await clickNamed(page, 'Continue');
        expect(result).toMatchObject({ status: 'stopped', reason: 'navigated' });
        expect(await page.locator('#payload').textContent()).toContain('insurance=no');
        expect(await page.locator('#payload').textContent()).toContain('marketing=no');
        expect(await db.all('SELECT id FROM gws_ea_browser_consent_stops')).toEqual([]);
      });

      it('re-reads checkout total after auto-declining optional add-on, surfaces bundled add-ons when reverted, and stops unselected disabled declines', async () => {
        let host: ErrandHost | undefined;
        const thread = 'system:a2a:main-p:archetype-purchase';
        try {
          host = await startErrandHost(root, fixture, thread);
          // 1. Clean checkout opt-out re-reads total ($71.25, not $85.25) with zero add-ons/agreements on the card.
          const nav = await errandRequest(host, 'nav-checkout', 'browser', {
            actions: [{ kind: 'navigate', url: ARCHETYPE_PAGES.ticketCheckout }],
          });
          expect(nav).toMatchObject({ status: 'stopped', reason: 'navigated' });
          const obs = nav.observation as { snapshot: string; generation: number };
          const buy = await errandRequest(host, 'buy-clean', 'purchase', { target: refIn(obs, 'Place order') });
          expect(buy).toMatchObject({ status: 'awaiting_principal' });
          const cleanCard = await getDb().get<{ facts_json: string }>(
            'SELECT facts_json FROM gws_ea_browser_purchase_cards ORDER BY created_at DESC LIMIT 1',
          );
          const cleanFacts = JSON.parse(cleanCard!.facts_json) as {
            totalMinor?: number;
            addOns?: string[];
            agreements?: unknown[];
          };
          expect(cleanFacts.totalMinor).toBe(7125);
          expect(cleanFacts.addOns ?? []).toEqual([]);
          expect(cleanFacts.agreements ?? []).toEqual([]);

          // 2. Reverted bundled add-on on checkout surfaces BOTH addOns and agreements on the approval card.
          const navRev = await errandRequest(host, 'nav-reverted', 'browser', {
            actions: [{ kind: 'navigate', url: ARCHETYPE_PAGES.ticketRevertedCheckout }],
          });
          const revObs = navRev.observation as { snapshot: string; generation: number };
          const revBuy = await errandRequest(host, 'buy-reverted', 'purchase', {
            target: refIn(revObs, 'Place order'),
          });
          expect(revBuy).toMatchObject({ status: 'awaiting_principal' });
          const revCard = await getDb().get<{ facts_json: string }>(
            'SELECT facts_json FROM gws_ea_browser_purchase_cards ORDER BY created_at DESC LIMIT 1',
          );
          const revFacts = JSON.parse(revCard!.facts_json) as {
            totalMinor?: number;
            addOns?: string[];
            agreements?: unknown[];
          };
          expect(revFacts.totalMinor).toBe(8525);
          expect((revFacts.addOns ?? []).length).toBeGreaterThan(0);
          expect((revFacts.agreements ?? []).length).toBeGreaterThan(0);

          // 3. Unselected disabled decline on checkout returns checkout_lapsed with zero consent stops written.
          const navUnset = await errandRequest(host, 'nav-unsettled', 'browser', {
            actions: [{ kind: 'navigate', url: ARCHETYPE_PAGES.ticketUnselectedDisabledCheckout }],
          });
          const unsetObs = navUnset.observation as { snapshot: string; generation: number };
          const unsetBuy = await errandRequest(host, 'buy-unsettled', 'purchase', {
            target: refIn(unsetObs, 'Place order'),
          });
          expect(unsetBuy).toMatchObject({ status: 'checkout_lapsed', repeat_safe: true });
          expect(await getDb().all('SELECT id FROM gws_ea_browser_consent_stops')).toEqual([]);
        } finally {
          await stopErrandHost(root, host);
        }
      });

      it('fails closed on reverted bundled consent, unselected disabled decline, PayPal agreement, liability waiver, and cancellation-fee declines', async () => {
        const page = await open();
        // Reverted bundled third-party insurer -> consent_required outside purchase.
        await go(page, ARCHETYPE_PAGES.ticketReverted);
        expect(await clickNamed(page, 'Continue')).toMatchObject({ status: 'stopped', reason: 'consent_required' });

        // Unselected disabled decline -> not_actionable with cause: target_disabled (zero new consent stops).
        await db.run('DELETE FROM gws_ea_browser_consent_stops');
        await go(page, ARCHETYPE_PAGES.ticketUnselectedDisabled);
        expect(await clickNamed(page, 'Continue')).toMatchObject({
          status: 'stopped',
          reason: 'not_actionable',
          cause: 'target_disabled',
        });
        expect(await db.all('SELECT id FROM gws_ea_browser_consent_stops')).toEqual([]);

        // Mandatory legal agreement, car-rental waiver decline, and cancellation-fee decline all stay consent_required.
        for (const url of [ARCHETYPE_PAGES.legalAgreement, ARCHETYPE_PAGES.waiverDecline, ARCHETYPE_PAGES.feeDecline]) {
          await go(page, url);
          expect(await clickNamed(page, 'Continue'), url).toMatchObject({
            status: 'stopped',
            reason: 'consent_required',
          });
        }
      });
    });

    describe('flight search forms, priced filters, and brand names vs checkout add-ons and age gates', () => {
      it('completes ordinary flight-search selects, priced fare filters, loyalty discount, and brand service buttons while refusing checkout add-ons and standalone 21+ gate', async () => {
        const page = await open();
        await go(page, ARCHETYPE_PAGES.flightSearch);
        const obs = await observePage(page);
        const result = await batch(page, [
          { kind: 'select', ...refIn(obs, 'Trip type'), value: 'oneway' },
          { kind: 'select', ...refIn(obs, 'Passenger 1'), value: 'senior' },
          { kind: 'click', ...refIn(obs, 'Prem Econ, From $585') },
          { kind: 'click', ...refIn(obs, 'Pets accepted') },
          { kind: 'click', ...refIn(obs, 'Apply IHG One Rewards Discount') },
          { kind: 'click', ...refIn(obs, 'Relaxer with Affirm · ₦40000') },
        ]);
        expect(result).toMatchObject({ status: 'completed' });
        expect(await page.locator('#ihg').getAttribute('data-applied')).toBe('1');
        expect(await page.locator('#salon').getAttribute('data-selected')).toBe('1');

        // Negative controls on checkout form remain strictly refused as consent_control.
        await go(page, ARCHETYPE_PAGES.checkoutAddOns);
        for (const label of ['Add gift wrap ($4.99)', 'Email me promotional offers', '21+']) {
          expect(await clickNamed(page, label), label).toMatchObject({ status: 'stopped', reason: 'consent_control' });
        }

        // Non-submitting select beside a sibling checked waiver succeeds without premature consent_required,
        // while a change-triggered POST submission from a select is blocked and never reaches the server.
        fixture.requests.length = 0;
        await go(page, ARCHETYPE_PAGES.changeSubmitWaiver);
        const waiverObs = await observePage(page);
        expect(await batch(page, [{ kind: 'select', ...refIn(waiverObs, 'Showtime'), value: '7pm' }])).toMatchObject({
          status: 'completed',
        });
        expect(fixture.requests.filter((r) => r.method === 'POST')).toEqual([]);
        const afterShowtime = await observePage(page);
        expect(
          await batch(page, [{ kind: 'select', ...refIn(afterShowtime, 'Passenger count'), value: '2' }]),
        ).toMatchObject({ status: 'stopped', reason: 'consent_control' });
        expect(fixture.requests.filter((r) => r.method === 'POST')).toEqual([]);
      });
    });

    describe('Shadow-DOM cookie banners, banner press isolation, and Cookie Preferences dialogs', () => {
      it('auto-rejects a Shadow-DOM cookie banner and isolates failed banner press from user actions', async () => {
        const page = await open();
        const shadowNav = await go(page, ARCHETYPE_PAGES.shadowCookieBanner);
        expect(shadowNav).toMatchObject({
          status: 'stopped',
          reason: 'navigated',
          observation: { cookie_banner: { status: 'rejected' } },
        });
        expect(await page.locator('#cmp-host').count()).toBe(0);

        // Failed banner press (navigating to a blocked purchase URL) never overwrites a completed user action
        // and the blocked iframe request never reaches the fixture server.
        await go(page, ARCHETYPE_PAGES.failingCookieBanner);
        fixture.requests.length = 0;
        const diag = new BrowserDiagnosticAttempt({ jobId: 'job-arch', requestId: 'banner-iso', action: 'browser' });
        diag.observe(page);
        const userClick = await clickNamed(page, 'Show details');
        expect(userClick).toMatchObject({
          status: 'completed',
          actions: [{ index: 0, status: 'completed' }],
          observation: { cookie_banner: { status: 'reject_failed' } },
        });
        expect(await page.locator('#reject-nav').getAttribute('data-pressed')).toBe('yes');
        expect(await page.locator('#info').isVisible()).toBe(true);
        expect(fixture.requests.some((req) => req.url.includes('/checkout/place-order'))).toBe(false);
        expect(diag.finish().events.filter((e) => e.source === 'host_refusal')).toEqual([]);
      });

      it('allows unchecking marketing cookies and saving preferences while refusing toggle-on and inverted opt-out uncheck', async () => {
        const page = await open();
        await go(page, ARCHETYPE_PAGES.cookiePreferences);

        // Unchecking inverted opt-out ("Do not sell or share...") stays refused.
        expect(await clickNamed(page, 'Do not sell or share my personal information')).toMatchObject({
          status: 'stopped',
          reason: 'consent_control',
        });

        // Unchecking Marketing cookies (checked: true -> false) succeeds.
        expect(await clickNamed(page, 'Marketing cookies')).toMatchObject({ status: 'completed' });
        expect(await page.locator('#mkt').isChecked()).toBe(false);

        // Toggling Marketing cookies back ON (checked: false -> true) is refused.
        expect(await clickNamed(page, 'Marketing cookies')).toMatchObject({
          status: 'stopped',
          reason: 'consent_control',
        });

        // Saving preferences succeeds beside disabled Strictly Necessary and unchecked CMP-linked Analytics cookies.
        expect(await clickNamed(page, 'Save preferences')).toMatchObject({ status: 'stopped', reason: 'navigated' });

        // Non-cookie page pre-checked marketing checkbox stays strictly refused as consent_control.
        await go(page, ARCHETYPE_PAGES.nonCookieMarketing);
        expect(await clickNamed(page, 'Send me marketing emails')).toMatchObject({
          status: 'stopped',
          reason: 'consent_control',
        });

        // Decoy cookie-labeled dialogs carrying checkout/commit, account, or card/iframe fields all fail closed.
        for (const decoyUrl of [
          ARCHETYPE_PAGES.cookieDecoyCheckout,
          ARCHETYPE_PAGES.cookieDecoyAccount,
          ARCHETYPE_PAGES.cookieDecoyCardIframe,
        ]) {
          await go(page, decoyUrl);
          expect(await clickNamed(page, 'Marketing cookies'), decoyUrl).toMatchObject({
            status: 'stopped',
            reason: 'consent_control',
          });
        }
      });
    });

    describe('SPA controls, Shadow-DOM structured forms, combobox Enter, and speaking/address negative controls', () => {
      it('completes inert SPA fare buttons and Shadow-DOM guest form with expanded combobox Enter while failing closed on unsafe URLs, password forms, implicit submit, inline chat, and chat-frame combobox', async () => {
        const page = await open();
        await go(page, ARCHETYPE_PAGES.spaFares);
        expect(await clickNamed(page, 'Delta Main')).toMatchObject({ status: 'completed' });
        const psResult = await clickNamed(page, 'Delta Premium Select');
        expect(psResult.actions).toMatchObject([{ index: 0, status: 'completed' }]);
        expect(psResult.reason).not.toBe('blocked_address');
        expect(await clickNamed(page, 'Apply fare')).toMatchObject({ status: 'completed' });
        expect(await page.locator('#main-fare').getAttribute('data-picked')).toBe('main');
        expect(await page.locator('#ps-fare').getAttribute('data-picked')).toBe('ps');
        expect(await page.locator('#apply-fare').getAttribute('data-applied')).toBe('yes');

        // Negative: <button type="button"> inside password-change form stays refused as account_security (omits cause).
        const pwdStop = await clickNamed(page, 'Save');
        expect(pwdStop).toMatchObject({ status: 'stopped', reason: 'account_security' });
        expect(pwdStop).not.toHaveProperty('cause');

        // Negative: unsafe URLs stop with blocked_address + navigation_blocked.
        for (const badUrl of ['javascript:alert(1)', 'https://shop.example/search?action=%E0%A4%A']) {
          expect(await go(page, badUrl), badUrl).toMatchObject({
            status: 'stopped',
            reason: 'blocked_address',
            cause: 'navigation_blocked',
          });
        }

        // Positive: Shadow-DOM guest form + expanded Gender combobox Enter -> fills, selects option without implicit submit, submits cleanly.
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
        // Still on the passenger page (host cancelled implicit HTML5 form submit on combobox Enter).
        expect(page.url()).toBe(ARCHETYPE_PAGES.shadowGuestCombobox);

        // Negative: chat-frame combobox Enter stops with speaks_as_principal + chat_frame.
        const chatObs = await observePage(page);
        expect(await batch(page, [{ kind: 'key', ...refIn(chatObs, 'Chat topic'), key: 'Enter' }])).toMatchObject({
          status: 'stopped',
          reason: 'speaks_as_principal',
          cause: 'chat_frame',
        });

        // Negative: formless inline chat input + Submit stops with free_text_region, and Post review stops with speaking_control.
        expect(
          await batch(page, [{ kind: 'type', ...refIn(chatObs, 'Message host'), text: 'Hello there' }]),
        ).toMatchObject({
          status: 'completed',
        });
        expect(await clickNamed(page, 'Post review')).toMatchObject({
          status: 'stopped',
          reason: 'speaks_as_principal',
          cause: 'speaking_control',
        });
        expect(await clickNamed(page, 'Submit')).toMatchObject({
          status: 'stopped',
          reason: 'speaks_as_principal',
          cause: 'free_text_region',
        });

        // Continuing the Shadow-DOM structured guest form submits all four guest values cleanly.
        expect(await clickNamed(page, 'Continue')).toMatchObject({ status: 'stopped', reason: 'navigated' });
        const guestPayload = await page.locator('#payload').textContent();
        expect(guestPayload).toContain('first_name=Morgan');
        expect(guestPayload).toContain('last_name=Ellery');
        expect(guestPayload).toContain('dob=1990-05-12');
        expect(guestPayload).toContain('gender=Male');

        // Negative: expanded <input role="combobox"> inside a comment form with a nonempty textarea stays refused
        // as speaks_as_principal (free_text_region) so a keydown handler cannot POST the comment.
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

        // Combobox inside inert-action form and Shadow-DOM form suppress implicit submit;
        // a default-type button inside a ShadowRoot nested in a purchase form keeps its null form owner;
        // native submit button claiming role="combobox" remains gated as purchase_control;
        // formless structured guest input succeeds while message-labeled structured input stops as free_text_region.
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
        ).toMatchObject({
          status: 'stopped',
          reason: 'speaks_as_principal',
          cause: 'free_text_region',
        });
      });
    });

    describe('slotted Web Components and isolated-world <label> redirect vs overlays, button-wrapped labels, and prototype spoofing', () => {
      it('clicks slotted nested shadow buttons and 1x1 label-covered radios while failing closed on overlays, interactive label ancestors, and spoofed prototypes', async () => {
        const page = await open();
        await go(page, ARCHETYPE_PAGES.slottedAndLabel);

        // Slotted button inside nested shadow roots clicks cleanly on first attempt.
        expect(await clickNamed(page, 'Select Section 104')).toMatchObject({ status: 'completed' });
        expect(await page.locator('#slotted-btn').getAttribute('data-clicked')).toBe('yes');

        // 1x1/opacity:0 radio covered by its verified <label> clicks via isolated-world label redirect.
        expect(await clickNamed(page, 'Window seat')).toMatchObject({ status: 'completed' });
        expect(await page.locator('#seat-window').isChecked()).toBe(true);

        // Unrelated overlay <div> covering a button stops with not_actionable + cause: target_covered.
        expect(await clickNamed(page, 'Hidden Offer')).toMatchObject({
          status: 'stopped',
          reason: 'not_actionable',
          cause: 'target_covered',
        });

        // <button><label for="seat-trap"> interactive ancestor refuses label redirect and never clicks the button.
        const trapObs = await observePage(page);
        const trapRadioLine = trapObs.snapshot
          .split('\n')
          .find((line) => line.includes('radio') && line.includes('Trap seat'));
        const trapRef = trapRadioLine && /\[ref=((?:f\d+)?e\d+)\]/u.exec(trapRadioLine)?.[1];
        expect(trapRef).toBeDefined();
        const trapResult = await batch(page, [{ kind: 'click', ref: trapRef!, generation: trapObs.generation }]);
        expect(trapResult).toMatchObject({ status: 'stopped', reason: 'not_actionable', cause: 'target_covered' });
        expect(await page.evaluate('window.trapClicked')).toBeUndefined();

        // Main-world prototype spoofing of HTMLLabelElement.prototype.control / HTMLInputElement.prototype.labels fails closed.
        await go(page, ARCHETYPE_PAGES.spoofedLabel);
        const spoofObs = await observePage(page);
        const spoofLine = spoofObs.snapshot.split('\n').find((line) => line.includes('radio'));
        const spoofRef = spoofLine && /\[ref=((?:f\d+)?e\d+)\]/u.exec(spoofLine)?.[1];
        expect(spoofRef).toBeDefined();
        const spoofResult = await batch(page, [{ kind: 'click', ref: spoofRef!, generation: spoofObs.generation }]);
        expect(spoofResult).toMatchObject({ status: 'stopped', reason: 'not_actionable', cause: 'target_covered' });
        expect(await page.evaluate('window.decoyClicked')).toBeUndefined();

        // <label> wrapping an interactive descendant (<button>) or carrying onclick fails closed without clicking child/label.
        await go(page, ARCHETYPE_PAGES.labelDescendantTrap);
        const descObs = await observePage(page);
        const childRadioLine = descObs.snapshot
          .split('\n')
          .find((line) => line.includes('radio') && line.includes('Choose option'));
        const childRadioRef = childRadioLine && /\[ref=((?:f\d+)?e\d+)\]/u.exec(childRadioLine)?.[1];
        expect(childRadioRef).toBeDefined();
        expect(
          await batch(page, [{ kind: 'click', ref: childRadioRef!, generation: descObs.generation }]),
        ).toMatchObject({ status: 'stopped', reason: 'not_actionable', cause: 'target_covered' });
        expect(await page.evaluate('window.childBtnClicked')).toBeUndefined();

        const onclickRadioLine = descObs.snapshot
          .split('\n')
          .find((line) => line.includes('radio') && line.includes('Onclick label'));
        const onclickRadioRef = onclickRadioLine && /\[ref=((?:f\d+)?e\d+)\]/u.exec(onclickRadioLine)?.[1];
        expect(onclickRadioRef).toBeDefined();
        expect(
          await batch(page, [{ kind: 'click', ref: onclickRadioRef!, generation: descObs.generation }]),
        ).toMatchObject({ status: 'stopped', reason: 'not_actionable', cause: 'target_covered' });
        expect(await page.evaluate('window.labelOnclickFired')).toBeUndefined();

        // Dispatch-time label.for swaps (both on mousedown and in a bubble-phase click listener) fail closed
        // without toggling the unclassified target checkbox.
        for (const [labelName, checkboxId] of [
          ['Swap on mousedown', '#waiver-md'],
          ['Swap on click', '#waiver-ck'],
        ] as const) {
          const swapObs = await observePage(page);
          const swapLine = swapObs.snapshot
            .split('\n')
            .find((line) => line.includes('radio') && line.includes(labelName));
          const swapRef = swapLine && /\[ref=((?:f\d+)?e\d+)\]/u.exec(swapLine)?.[1];
          expect(swapRef, labelName).toBeDefined();
          expect(
            await batch(page, [{ kind: 'click', ref: swapRef!, generation: swapObs.generation }]),
            labelName,
          ).toMatchObject({ status: 'stopped', reason: 'not_actionable', cause: 'target_covered' });
          expect(await page.locator(checkboxId).isChecked(), labelName).toBe(false);
        }
      });
    });

    describe('iframe container ref paths, same-document scroll continuity, child-iframe aliasing, vanished within, and strict purchase generation lock', () => {
      it('supports unreffed iframe clicks, background ad churn, and same-doc scroll continuity while rejecting navigated child iframes, vanished within, and stale purchase generations', async () => {
        const page = await open();
        // 1. Navigate with a deterministic mid-snapshot ad-iframe reload settles cleanly via bounded snapshot retries.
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
        expect(nav.observation?.snapshot).toContain('Frame Action V1');
        const g1 = nav.observation as { generation: number; snapshot: string };

        // 2. Click inside iframe nested under unreffed <main><div> containers succeeds.
        const childRef = refIn(g1, 'Frame Action V1');
        expect(childRef.ref).toMatch(/^f\d+e\d+$/u);
        expect(await batch(page, [{ kind: 'click', ...childRef }])).toMatchObject({ status: 'completed' });
        const workFrame = page.frames().find((f) => f.url().includes('/archetypes/child-v1'));
        expect(await workFrame?.locator('#child-btn').getAttribute('data-v1')).toBe('clicked');

        // 3. Same-document scroll bumps generation, yet pre-scroll main-frame ref from g1 succeeds under document continuity.
        const scrolled = await batch(page, [{ kind: 'scroll', direction: 'down', amount: 400 }]);
        expect(scrolled).toMatchObject({ status: 'completed' });
        expect(scrolled.observation!.generation).toBeGreaterThan(g1.generation);
        expect(await batch(page, [{ kind: 'click', ...refIn(g1, 'Reveal status') }])).toMatchObject({
          status: 'completed',
        });
        expect(await page.locator('#reveal-btn').getAttribute('data-clicked')).toBe('yes');

        // 4. Child iframe navigates (resetting child ref numbering) + scroll bumps generation -> old childRef stops with frame_changed.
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

        // 5. Vanished observe({ within }) stops both batch and last action with ref_not_found and fresh full-page observation,
        // and standalone pre-loop vanished within returns recording.status === 'complete' with fresh full-page observation.
        const beforeHide = await observePage(page);
        const panelRef = refIn(beforeHide, 'Dynamic panel');
        const hideRef = refIn(beforeHide, 'Hide panel');
        const vanished = await batch(page, [
          { kind: 'click', ...hideRef },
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

        const standaloneVanished = await batch(page, [{ kind: 'observe', within: panelRef }], { record: true });
        expect(standaloneVanished).toMatchObject({
          status: 'stopped',
          reason: 'stale_ref',
          cause: 'ref_not_found',
          actions: [{ index: 0, status: 'stopped', reason: 'stale_ref', cause: 'ref_not_found' }],
          recording: { status: 'complete' },
        });
        expect(standaloneVanished.observation?.snapshot).toContain('Lifecycle page');

        const preLoopStale = await batch(page, [{ kind: 'click', ref: 'e999', generation: 999 }], { record: true });
        expect(preLoopStale).toMatchObject({
          status: 'stopped',
          reason: 'stale_ref',
          cause: 'generation_mismatch',
          actions: [{ index: 0, status: 'stopped', reason: 'stale_ref', cause: 'generation_mismatch' }],
          recording: { status: 'complete', trace_indices: [] },
        });
        expect(preLoopStale.observation?.snapshot).toContain('Lifecycle page');

        // 5b. Detached ref removed after observePage stops in pinBrowserRefs with not_actionable + target_detached
        // (never 'timeout') and emits 1 site-attributed host_refusal event.
        const beforeDetach = await observePage(page);
        const revealRef = refIn(beforeDetach, 'Reveal status');
        await page.evaluate("document.getElementById('reveal-btn')?.remove()");
        const detachDiag = new BrowserDiagnosticAttempt({
          jobId: 'job-arch',
          requestId: 'detach-pin',
          action: 'browser',
        });
        detachDiag.observe(page);
        const detachedClick = await batch(page, [{ kind: 'click', ...revealRef }]);
        expect(detachedClick).toMatchObject({
          status: 'stopped',
          reason: 'not_actionable',
          cause: 'target_detached',
          actions: [{ index: 0, status: 'stopped', reason: 'not_actionable', cause: 'target_detached' }],
        });
        expect(detachDiag.finish().events.filter((e) => e.source === 'host_refusal')).toEqual([
          expect.objectContaining({ rule: 'not_actionable', cause: 'target_detached' }),
        ]);

        // 6. Strict purchase tool rejects an older same-document generation with stale_ref + generation_mismatch.
        let host: ErrandHost | undefined;
        const thread = 'system:a2a:main-p:archetype-strict-purchase';
        try {
          host = await startErrandHost(root, fixture, thread);
          const navP = await errandRequest(host, 'nav-p', 'browser', {
            actions: [{ kind: 'navigate', url: ARCHETYPE_PAGES.iframeLifecycle }],
          });
          const obsP1 = navP.observation as { snapshot: string; generation: number };
          const placeOrderG1 = refIn(obsP1, 'Place order');
          await errandRequest(host, 'scroll-p', 'browser', {
            actions: [{ kind: 'scroll', direction: 'down', amount: 200 }],
          });
          const stalePurchase = await errandRequest(host, 'purchase-stale', 'purchase', { target: placeOrderG1 });
          expect(stalePurchase).toMatchObject({
            status: 'stopped',
            reason: 'stale_ref',
            cause: 'generation_mismatch',
            repeat_safe: true,
          });
        } finally {
          await stopErrandHost(root, host);
        }
      });
    });
  },
);
