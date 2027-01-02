/**
 * Real-Chromium & SQLite behavioral tests for the lean site-agnostic browser engine,
 * Playwright 1.64 native observation (* markers, aria-modal, hints, nonce delimiters,
 * selective JPEG + opt-in SoM), identity-scoped credential fills, typed atomic delegation,
 * reconciliation + unknown-effect locks, disclosures, ModalState, and errand FK migrations.
 */
import fs from 'node:fs';
import http from 'node:http';
import { chromium, errors, type Browser, type BrowserContext, type Locator, type Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const ROOT = await vi.hoisted(async () => {
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  return join(tmpdir(), `browser-lean-executor-${process.pid}`);
});

vi.mock('../../config.js', async (original) => ({
  ...(await original<typeof import('../../config.js')>()),
  DATA_DIR: `${ROOT}/data`,
  GROUPS_DIR: `${ROOT}/groups`,
  TEMPLATES_DIR: `${process.cwd()}/templates`,
}));

import { closeDb, createAgentGroup, getDb, initTestDb, runMigrations } from '../../db/index.js';
import { ensureContainerConfig, updateContainerConfigJson } from '../../db/container-configs.js';
import * as sessions from '../../db/sessions.js';
import { getPendingApproval } from '../../db/sessions.js';
import * as delivery from '../../delivery.js';
import * as wakes from '../../request-wake.js';
import { dispatchResponse } from '../../response-registry.js';
import { handleApprovalsResponse } from '../approvals/response-handler.js';
import { resolveSystemSession, withExistingMailboxSession } from '../../session-manager.js';
import '../capabilities/index.js';
import '../gws-ea-profile/index.js';
import { addPrivateValue } from '../gws-ea-privacy/db.js';
import type { BrowserExecutionContext } from './actions.js';
import { executeFillCredentials, validateFillCredentials } from './credential-operations.js';
import { BrowserStore, type BrowserRequest } from './db.js';
import {
  configureBrowserDelegateHooks,
  handleErrandReport,
  handleManageBrowserErrand,
  handleRequestPrincipal,
  handleStartBrowserErrand,
  handleSettleBrowserHold,
} from './delegate.js';
import { ErrandControlCoordinator, type BrowserIdentityContext, type BrowserErrandMandate } from './errands.js';
import { confirmedAction, executeBrowserBatch, executeConfirmedAction, validateBrowserBatch } from './executor.js';
import {
  buildOneUseDecisionBinding,
  DECISION_TTL_MS,
  type BrowserJudgeRequestPayload,
  type BrowserJudgeVerdict,
  type JudgeEvaluateFn,
} from './judge.js';
import { postBrowserConfirmation } from './decision-approval.js';
import { expireApproval } from '../approvals/lifecycle.js';
import {
  beginErrandTakeoverClaim,
  configureErrandControlHooks,
  resetErrandControlHooks,
  answerErrandDecision,
  openErrandDecision,
  recoverPendingErrandDecisionWakes,
  recoverBrowserErrandsOnStartup,
} from './takeover-approval.js';
import * as loginStores from './login-store.js';
import { readVaultSiteInfo } from './fill.js';
import { observeErrandPage, resetPageObservation } from './observe.js';
import { bindPageSecretDocuments, registerPageSecret } from './page-privacy.js';
import { setBrowserAdmissionReady } from './group.js';
import { useAvailableBrowser } from './testing/browser-runtime.js';
import { testLoginStore } from './testing/login-store.js';
import { secureJobPage } from './connection.js';
import { prepareClick } from './click.js';
import { prepareAuthenticationIsolation } from './authentication-submit.js';
import { bindDecisionPrincipal, decisionReply } from './testing/decision-principal.js';
import './index.js';

const chromePath = process.env.GWS_EA_BROWSER_TEST_CHROME;

let browser: Browser | undefined;
let server: http.Server | undefined;
let baseUrl = '';

const SEPARATE_FORM_CHECKOUT_HTML = `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>Event Checkout</title></head>
  <body>
    <div id="cookie-banner" role="region" aria-label="Cookies">
      <button id="dismiss-cookie" onclick="document.getElementById('cookie-banner').remove()">Accept essential cookies</button>
    </div>
    <main>
      <h1>Lagos Tech Night — NGN 50,860</h1>
      <form id="attendee-form">
        <label for="buyer-name">Full Name</label>
        <input id="buyer-name" type="text" />
        <label for="buyer-phone">Phone Number</label>
        <input id="buyer-phone" type="tel" />
      </form>
      <div id="terms-container">
        <label><input id="terms-box" type="checkbox" onchange="document.getElementById('checkout-btn').disabled = !this.checked" /> I agree to the event terms</label>
      </div>
      <form id="payment-form" onsubmit="event.preventDefault(); document.getElementById('transfer-box').style.display='block';">
        <label><input type="radio" name="method" value="transfer" checked /> Bank Transfer</label>
        <button id="checkout-btn" type="submit" disabled>Checkout</button>
      </form>
      <div id="transfer-box" style="display:none">
        <p>Transfer NGN 50,860 to Account 0123456789 (Providus Bank) within 30 minutes.</p>
      </div>
    </main>
  </body>
</html>`;

const MODAL_AND_DYNAMIC_HTML = `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>Dynamic UI</title></head>
  <body>
    <button id="reveal-btn" onclick="
      const b = document.createElement('button');
      b.id = 'late-action';
      b.textContent = 'Continue to seats';
      document.getElementById('host').appendChild(b);
    ">Show seats</button>
    <button id="icon-only" data-testid="close-promo" class="icon-close"></button>
    <button id="open-modal" onclick="
      const d = document.getElementById('promo-dialog');
      d.setAttribute('aria-modal', 'true');
      d.style.display = 'block';
    ">Open dialog</button>
    <div id="host"></div>
    <div id="promo-dialog" role="dialog" style="display:none; position:fixed; top:20px; left:20px; width:320px; height:160px; background:#fff; border:1px solid #000;">
      <h2>Special Offer</h2>
      <button id="modal-dismiss" onclick="this.parentElement.style.display='none'; this.parentElement.removeAttribute('aria-modal');">No thanks</button>
    </div>
  </body>
</html>`;

const LOGIN_PAGE_HTML = `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>Sign In</title></head>
  <body>
    <form id="signin-form" onsubmit="event.preventDefault(); document.getElementById('status').textContent = 'Signed in!';">
      <label for="u">Email</label>
      <input id="u" type="email" autocomplete="username" />
      <label for="p">Password</label>
      <input id="p" type="password" autocomplete="current-password" />
      <button id="signin-btn" type="submit">Sign in</button>
    </form>
    <div id="status"></div>
  </body>
</html>`;

/** Each slot is a full-row button with a tiny native input over its exact centre, as booking sites build them. */
const SLOTS_HTML = `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>Choose a time</title><style>
    body { margin: 0; height: 2400px; }
    .slot { position: absolute; left: 40px; width: 600px; height: 60px; }
    .slot button { width: 100%; height: 100%; }
    .slot input { position: absolute; left: 298px; top: 28px; width: 4px; height: 4px; margin: 0; }
    footer { position: fixed; left: 0; right: 0; bottom: 0; height: 120px; background: #eee; }
    #veil { position: absolute; left: 0; top: 300px; width: 100%; height: 200px; background: rgba(0, 0, 0, 0.4); }
  </style></head>
  <body>
    <div class="slot" style="top: 40px"><button onclick="pick(this)">9:40 am</button><input type="radio" name="t"></div>
    <div class="slot" style="top: 720px"><button onclick="pick(this)">2:15 pm</button><input type="radio" name="t"></div>
    <div class="slot" style="top: 360px"><button onclick="pick(this)">6:05 pm</button></div>
    <div class="slot" style="top: 1000px">
      <div role="button" aria-label="7:30 pm" tabindex="0" style="height: 100%" onclick="pick({ textContent: '7:30 pm' })">
        <div role="combobox" aria-expanded="false" tabindex="0" style="width: 40%; height: 100%" onclick="event.stopPropagation(); pick({ textContent: 'seats' })">Seats</div>
      </div>
      <input type="radio" name="t">
    </div>
    <div id="veil"></div>
    <footer>Two guests</footer>
    <form style="position: absolute; top: 160px; left: 40px; margin: 0" onsubmit="event.preventDefault(); pick(this.elements[0])">
      <button style="width: 300px; height: 60px; border: 0; background: rgb(0, 0, 255); color: rgb(0, 0, 255)">Hold table</button>
      <input type="checkbox" aria-label="hold" style="position: absolute; left: 148px; top: 28px; width: 4px; height: 4px; margin: 0">
    </form>
    <script>window.picked = []; function pick(b) { window.picked.push(b.textContent); }</script>
  </body>
</html>`;

/** More list than a reading holds, with the step's own button in a panel beside it and another far below. */
const longListHtml = (attributes = ''): string => `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>Choose a person</title></head>
  <body style="margin: 0">
    <div style="display: flex" ${attributes}>
      <div style="width: 60%">${Array.from(
        { length: 260 },
        (_value, index) => `<div style="height: 64px"><button>Guide ${index + 1}, available this week</button></div>`,
      ).join('')}</div>
      <div style="position: sticky; top: 0; height: 300px"><p>Harbour tour</p><button>Continue</button></div>
    </div>
    <div style="height: 80px"><div><button>Join the waiting list</button></div></div>
  </body>
</html>`;

let pageContext: BrowserContext | undefined;
let page: Page;

async function setupBrowserErrand(options: {
  readonly title?: string;
  readonly id?: string;
  readonly identityContext?: BrowserIdentityContext;
  readonly mandate?: BrowserErrandMandate;
  readonly sourceAgentGroupId?: string;
  readonly isMainDelegator?: boolean;
}) {
  const db = getDb();
  const coordinator = new ErrandControlCoordinator(db);
  const id = options.id ?? 'errand-test-1';
  const threadId = `system:browser:${id}`;
  const browserGroupId = 'browser';
  const { session } = await resolveSystemSession(browserGroupId, threadId);
  const created = await coordinator.createErrand({
    id,
    threadId,
    browserSessionId: session.id,
    sourceAgentGroupId: options.sourceAgentGroupId ?? 'main',
    isMainDelegator: options.isMainDelegator ?? true,
    title: options.title ?? 'Test Errand',
    goal: 'Complete checkout safely',
    identityContext: options.identityContext ?? 'assistant',
    mandate: options.mandate ?? {
      spend: { mode: 'none' },
      effects: ['navigate', 'fill', 'accept_terms'],
    },
  });
  if (!created.ok) throw new Error(created.message);

  const store = new BrowserStore(db);
  const job = (await store.jobForSession(session))!;
  const abortController = new AbortController();
  const context: BrowserExecutionContext = {
    kind: 'request',
    job,
    request: { id: `req-${id}` },
    session,
    signal: abortController.signal,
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
  return { coordinator, errand: created.errand, context, session, abortController };
}

type ErrandState = Awaited<ReturnType<typeof setupBrowserErrand>>;

beforeEach(async () => {
  fs.rmSync(ROOT, { recursive: true, force: true });
  fs.mkdirSync(`${ROOT}/browser`, { recursive: true, mode: 0o700 });
  useAvailableBrowser();
  vi.spyOn(loginStores, 'getLoginStore').mockResolvedValue(testLoginStore(`${ROOT}/browser`).store);
  vi.stubEnv('GWS_EA_BROWSER_ROOT', `${ROOT}/browser`);
  setBrowserAdmissionReady(true);

  await runMigrations(await initTestDb());
  for (const id of ['main', 'research', 'browser']) {
    await createAgentGroup({
      id,
      name: id,
      folder: id,
      agent_provider: null,
      created_at: new Date().toISOString(),
    });
    await ensureContainerConfig(id);
  }
  await updateContainerConfigJson('research', 'capabilities', ['reply', 'browser-delegate']);
  await getDb().run(
    `UPDATE gws_ea_profile
     SET assistant_first_name = 'Juno',
         principal_first_name = 'Morgan',
         main_agent_group_id = 'main',
         browser_agent_group_id = 'browser'
     WHERE singleton = 1`,
  );

  configureBrowserDelegateHooks({
    wakeSession: async () => true,
    closeErrandTabs: async () => undefined,
    resolveTakeoverUrl: async (errandId) => ({
      takeoverAvailable: true,
      browserUrl: `https://ea.example/browser/${errandId}`,
    }),
  });
});

afterEach(async () => {
  setBrowserAdmissionReady(false);
  configureBrowserDelegateHooks({});
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await closeDb();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

describe('lean browser validation & FK migration integrity', () => {
  it('validates the lean browser primitives and rejects retired legacy kinds', () => {
    expect(
      validateBrowserBatch({
        actions: [
          { kind: 'navigate', url: 'https://example.com/' },
          { kind: 'click', ref: 'e1', generation: 1, effect: 'navigate' },
          { kind: 'click', x: 100, y: 200, effect: 'fill' },
          { kind: 'hover', ref: 'e2', generation: 1 },
          { kind: 'tabs', operation: 'list' },
          { kind: 'wait', ms: 100 },
          { kind: 'observe', annotate: true },
        ],
      }).actions,
    ).toHaveLength(7);

    expect(() => validateBrowserBatch({ actions: [{ kind: 'screenshot' }] })).toThrow();
    expect(() => validateBrowserBatch({ actions: [{ kind: 'form_input', fields: [] }] })).toThrow();
    expect(() => validateBrowserBatch({ actions: [{ kind: 'navigate', url: 'file:///etc/passwd' }] })).toThrow();
    expect(() => validateBrowserBatch({ actions: [{ kind: 'key', key: 'Control+c', effect: 'fill' }] })).toThrow();
    expect(() =>
      validateBrowserBatch({ actions: [{ kind: 'click', ref: 'e1', generation: 1, effect: 'invalid_effect' }] }),
    ).toThrow();
  });

  it('passes PRAGMA foreign_key_check after errand FK repoint migration onto gws_ea_browser_errands', async () => {
    const db = getDb();
    const { errand } = await setupBrowserErrand({ id: 'errand-fk-check' });
    const at = new Date().toISOString();
    await db.run(
      `INSERT INTO gws_ea_browser_requests
         (id, job_id, session_id, request_id, action, payload_json, budget_ms, accepted_at)
       VALUES (?, ?, ?, ?, 'browser', '{}', 90000, ?)`,
      'req-fk-1',
      errand.id,
      errand.browser_session_id,
      'rpc-fk-1',
      at,
    );
    await db.run(
      `INSERT INTO gws_ea_browser_disclosures (job_id, site, value_id, created_at) VALUES (?, ?, ?, ?)`,
      errand.id,
      'tix.africa',
      'pv-test1',
      at,
    );
    const fkErrors = await db.all<Record<string, unknown>>('PRAGMA foreign_key_check');
    expect(fkErrors).toEqual([]);
  });
});

describe('one decision shared by the browser page and principal chat', () => {
  const deliver = vi.fn<delivery.ChannelDeliveryAdapter['deliver']>();
  const wake = vi.fn<() => Promise<void>>();
  const act = vi.fn<() => Promise<void>>();
  const confirmation = { site: 'tix.example', control: 'Reserve Tickets', consequence: 'This may confirm a booking.' };

  beforeEach(() => {
    deliver.mockReset().mockResolvedValue('posted-card');
    wake.mockReset().mockResolvedValue(undefined);
    act.mockReset().mockResolvedValue(undefined);
    vi.spyOn(delivery, 'getDeliveryAdapter').mockReturnValue({ deliver });
    configureErrandControlHooks({ onWakeErrandAgent: wake, onApprovedAction: act });
    vi.spyOn(wakes, 'requestWake');
  });
  afterEach(() => resetErrandControlHooks());

  async function open(withContact = true) {
    if (withContact) await bindDecisionPrincipal();
    const { coordinator, errand } = await setupBrowserErrand({ identityContext: 'principal' });
    const opened = await openErrandDecision({
      errandId: errand.id,
      expectedEpoch: errand.control_epoch,
      kind: 'judge_confirm',
      prompt: { title: 'Confirm', options: ['Approve', 'Deny'] },
      binding: {
        ...buildOneUseDecisionBinding({
          decisionId: 'dec-ticket',
          actor: 'agent',
          mandateRevision: errand.mandate_revision,
          origin: 'https://tix.example',
          tabId: 't1',
          documentUrl: 'https://tix.example/event',
          targetDigest: 'control',
          materialFacts: { declaredEffect: 'choose' },
          observedAction: 'submit_order_or_booking',
        }),
      },
    });
    if (!opened.ok) throw new Error(opened.reason);
    const web = () =>
      answerErrandDecision({
        errandId: errand.id,
        decisionId: opened.decision.id,
        expectedEpoch: errand.control_epoch,
        answer: { choice: 'Approve' },
        source: 'web',
      });
    const send = () => postBrowserConfirmation(opened.errand, opened.decision, confirmation, null);
    return { coordinator, errand, decision: opened.decision, web, send };
  }

  async function posted() {
    const state = await open();
    expect(await state.send()).toBe('sent');
    const { approval_id } = (await state.coordinator.getOpenDecision(state.errand.id))!;
    if (!approval_id) throw new Error('Expected posted approval');
    const reply = () => handleApprovalsResponse(decisionReply(approval_id, 'reject'));
    return { ...state, approvalId: approval_id, reply };
  }

  it.each(['startup', 'cancellation'] as const)(
    'finishes %s while a terminal card edit is still pending',
    async (path) => {
      const { approvalId, coordinator, errand, decision, reply } = await posted();
      let release!: () => void;
      const pending = new Promise<string>((resolve) => {
        release = () => resolve('posted-card');
      });
      deliver.mockReturnValueOnce(pending);
      try {
        if (path === 'startup') {
          await recoverBrowserErrandsOnStartup(new Date(decision.expires_at!));
          expect((await coordinator.getDecision(decision.id))?.status).toBe('expired');
        } else {
          const { cancelBrowserJob } = await import('./cancel.js');
          expect((await cancelBrowserJob(errand.id)).status).toBe('cancelled');
          expect((await coordinator.getErrand(errand.id))?.controller).toBe('cancelled');
        }
        expect(await getPendingApproval(approvalId)).toMatchObject({ status: 'retiring' });
        expect(await reply()).not.toBe('accepted');
        expect(deliver).toHaveBeenCalledTimes(2);
      } finally {
        release();
      }
      await vi.waitFor(async () => expect(await getPendingApproval(approvalId)).toBeUndefined());
    },
  );

  it('reads a coherent status after a principal replies during web readiness', async () => {
    const { errand, reply } = await posted();
    const main = (await resolveSystemSession('main', 'system:test:read')).session;
    configureBrowserDelegateHooks({
      resolveTakeoverUrl: async () => {
        expect(await reply()).toBe('accepted');
        return { takeoverAvailable: true };
      },
    });
    const status = await handleManageBrowserErrand({ errand_id: errand.id, operation: 'read' }, main);
    expect(status.controller).toBe('agent');
    expect(status).not.toHaveProperty('open_decision');
  });

  it('recovers a post interrupted before its receipt without sending a second card', async () => {
    const { errand, decision, approvalId, coordinator, web, reply } = await posted();
    await getDb().run('UPDATE pending_approvals SET platform_message_id = NULL WHERE approval_id = ?', approvalId);
    await recoverBrowserErrandsOnStartup();
    await recoverBrowserErrandsOnStartup();
    expect(await getPendingApproval(approvalId)).toBeUndefined();
    expect(wake).not.toHaveBeenCalled();
    await recoverPendingErrandDecisionWakes();
    await recoverPendingErrandDecisionWakes();
    expect(wake).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: errand.id }),
      'decision_delivery_unavailable',
      expect.objectContaining({
        decision_id: decision.id,
        chat_approval: 'unavailable',
        expires_at: decision.expires_at,
      }),
      `errand-card-unavailable-${decision.id}`,
    );
    expect(await coordinator.getOpenDecision(errand.id)).toMatchObject({ id: decision.id, approval_id: null });
    const main = (await resolveSystemSession('main', 'system:test:read')).session;
    expect(await handleManageBrowserErrand({ errand_id: errand.id, operation: 'read' }, main)).toMatchObject({
      open_decision: { id: decision.id, chat_approval: 'unavailable' },
    });
    expect(await reply()).toBe(false);
    expect(deliver).toHaveBeenCalledOnce();
    expect((await web()).ok).toBe(true);
  });

  it('retries the same fallback wake after a crash, then still delivers the later decision', async () => {
    const { decision, approvalId, web } = await posted();
    await getDb().run('UPDATE pending_approvals SET platform_message_id = NULL WHERE approval_id = ?', approvalId);
    wake.mockRejectedValueOnce(new Error('worker not ready'));
    await recoverBrowserErrandsOnStartup();
    await recoverPendingErrandDecisionWakes();
    await recoverBrowserErrandsOnStartup();
    await recoverPendingErrandDecisionWakes();
    expect(wake).toHaveBeenCalledTimes(2);
    expect(wake.mock.calls[0]).toEqual(wake.mock.calls[1]);
    expect((await web()).ok).toBe(true);
    await recoverPendingErrandDecisionWakes();
    expect(wake).toHaveBeenCalledTimes(2);
    expect(act).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: decision.id }));
    expect(deliver).toHaveBeenCalledOnce();
  });

  it('skips a queued fallback when the principal already answered on the web', async () => {
    const { approvalId, web } = await posted();
    await getDb().run('UPDATE pending_approvals SET platform_message_id = NULL WHERE approval_id = ?', approvalId);
    await recoverBrowserErrandsOnStartup();
    expect((await web()).ok).toBe(true);
    await recoverPendingErrandDecisionWakes();
    expect(wake).not.toHaveBeenCalled();
    expect(act).toHaveBeenCalledOnce();
  });

  it('hides expired confirmations from main even before the sweep', async () => {
    const { decision, errand } = await posted();
    const main = (await resolveSystemSession('main', 'system:test:read')).session;
    await getDb().run(
      'UPDATE gws_ea_browser_decisions SET expires_at = NULL, binding_json = ? WHERE id = ?',
      JSON.stringify({ expires_at: new Date(Date.now() - 1000).toISOString() }),
      decision.id,
    );
    expect(await handleManageBrowserErrand({ errand_id: errand.id, operation: 'read' }, main)).not.toHaveProperty(
      'open_decision',
    );
  });

  it('delivers a decline to the browser once, with no second grant or generic approval wake', async () => {
    const { coordinator, decision, errand, reply, approvalId } = await posted();
    const main = (await resolveSystemSession('main', 'system:test:main')).session;
    expect(await handleManageBrowserErrand({ errand_id: errand.id, operation: 'read' }, main)).toMatchObject({
      open_decision: { id: decision.id, chat_approval: 'sent', expires_at: decision.expires_at },
    });
    expect(
      await handleApprovalsResponse({ ...decisionReply(approvalId, 'approve'), value: 'reject_with_reason' }),
    ).toBe('refused');
    expect(await reply()).toBe('accepted');
    expect(await reply()).toBe(false);
    expect(await getPendingApproval(approvalId)).toBeUndefined();
    expect((await coordinator.getDecision(decision.id))?.answer_json).toBe(JSON.stringify({ choice: 'Deny' }));
    expect(wake).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ controller: 'agent' }),
      'decision_answered',
      expect.objectContaining({ source: 'chat', answer: { choice: 'Deny' } }),
      'errand-decision-dec-ticket',
    );
    expect(wakes.requestWake).not.toHaveBeenCalled();
    expect(await coordinator.consumeAnsweredJudgeConfirmDecision(decision.id)).toBe(false);
    expect(await recoverPendingErrandDecisionWakes()).toEqual([]);
  });

  it('accepts a reaction through normal dispatch only for the posted DM and instance', async () => {
    const { approvalId, coordinator, decision } = await posted();
    const payload = { ...decisionReply(approvalId, 'approve'), instance: 'gchat', messageId: 'posted-card' };
    for (const invalid of [{ instance: 'other' }, { platformId: 'public' }, { messageId: 'another-card' }]) {
      expect(await dispatchResponse({ ...payload, ...invalid })).toBe('refused');
    }
    expect(await dispatchResponse(payload)).toBe('accepted');
    expect((await coordinator.getDecision(decision.id))?.answer_json).toBe(JSON.stringify({ choice: 'Approve' }));
    await vi.waitFor(() => expect(act).toHaveBeenCalledTimes(1));
    expect(await dispatchResponse(payload)).toBe('ignored');
  });

  it('settles only one of opposing simultaneous chat and web responses', async () => {
    const { reply, web, coordinator, decision, approvalId } = await posted();
    const [chatResult, webResult] = await Promise.all([reply(), web()]);
    expect([chatResult === 'accepted', webResult.ok].filter(Boolean)).toHaveLength(1);
    expect((await coordinator.getDecision(decision.id))?.answer_json).toEqual(
      JSON.stringify({ choice: webResult.ok ? 'Approve' : 'Deny' }),
    );
    expect(await getPendingApproval(approvalId)).toBeUndefined();
    expect([act.mock.calls.length, wake.mock.calls.length]).toEqual(webResult.ok ? [1, 0] : [0, 1]);
  });

  it('retires a late delivery when the web reply wins while its post is in flight', async () => {
    const { coordinator, errand, web, send } = await open();
    deliver.mockImplementationOnce(async () => {
      const linked = await coordinator.getOpenDecision(errand.id);
      expect(linked?.approval_id).toBeTruthy();
      expect((await web()).ok).toBe(true);
      return 'late-card';
    });
    expect(await send()).toBe('sent');
    expect(deliver).toHaveBeenCalledTimes(2);
    expect(deliver.mock.calls[1]?.[4]).toContain('"messageId":"late-card"');
    expect(await coordinator.getOpenDecision(errand.id)).toBeUndefined();
    expect(act).toHaveBeenCalledTimes(1);
  });

  it.each(['open', 'web answered'] as const)(
    'retains a delivered receipt across failed binding and a failed edit when %s',
    async (state) => {
      const { send, web, coordinator, errand, decision } = await open();
      const bind = vi.spyOn(sessions, 'bindPendingApprovalMessage').mockRejectedValue(new Error('binding failed'));
      let id: string | null = null;
      deliver
        .mockImplementationOnce(async () => {
          id = (await coordinator.getOpenDecision(errand.id))?.approval_id ?? null;
          if (state === 'web answered') await web();
          return 'delivered-receipt';
        })
        .mockRejectedValueOnce(new Error('edit failed'));
      const outcome = await send();
      expect(bind).toHaveBeenCalledTimes(2);
      if (!id) throw new Error('Missing linked request');
      expect(await getPendingApproval(id)).toMatchObject({
        status: 'retiring',
        platform_message_id: 'delivered-receipt',
      });
      expect(await handleApprovalsResponse(decisionReply(id, 'reject'))).not.toBe('accepted');
      if (state === 'open') {
        expect(outcome).toBe('unavailable');
        expect((await coordinator.getOpenDecision(errand.id))?.id).toBe(decision.id);
      }
      await recoverBrowserErrandsOnStartup();
      await recoverPendingErrandDecisionWakes();
      expect(await getPendingApproval(id)).toBeUndefined();
      expect(deliver.mock.calls.at(-1)?.[4]).toContain('"messageId":"delivered-receipt"');
      if (state === 'open') expect((await web()).ok).toBe(true);
      expect((await coordinator.getDecision(decision.id))?.answer_json).toBe(JSON.stringify({ choice: 'Approve' }));
      expect(act).toHaveBeenCalledTimes(1);
    },
  );

  it('does not post a request already answered in the browser', async () => {
    const { send, web } = await open();
    expect((await web()).ok).toBe(true);
    expect(await send()).toBe('unavailable');
    expect(deliver).not.toHaveBeenCalled();
  });

  it.each(['missing DM', 'delivery failure', 'missing message ID'])(
    'retains one answerable web decision after %s',
    async (scenario) => {
      const { send, web, errand, coordinator } = await open(scenario !== 'missing DM');
      if (scenario === 'missing message ID') deliver.mockResolvedValueOnce(undefined);
      else deliver.mockRejectedValueOnce(new Error('chat unavailable'));
      expect(await send()).toBe('unavailable');
      expect(deliver).toHaveBeenCalledTimes(scenario === 'missing DM' ? 0 : 1);
      expect((await coordinator.getOpenDecision(errand.id))?.approval_id).toBeNull();
      expect(await getDb().all('SELECT approval_id FROM pending_approvals')).toEqual([]);
      expect(wakes.requestWake).not.toHaveBeenCalled();
      expect(wake).not.toHaveBeenCalled();
      expect((await web()).ok).toBe(true);
      expect(act).toHaveBeenCalledTimes(1);
    },
  );

  it('refuses a once-verified recipient whose principal identity was revoked', async () => {
    const { reply, coordinator, errand } = await posted();
    await getDb().run("DELETE FROM gws_ea_principal_users WHERE user_id = 'gchat:principal'");
    expect(await reply()).toBe('refused');
    expect((await coordinator.getOpenDecision(errand.id))?.status).toBe('open');
    expect(wake).not.toHaveBeenCalled();
  });

  it('ignores a reply during takeover, then accepts it after the claim rolls back', async () => {
    const { reply, coordinator, errand } = await posted();
    const claim = await coordinator.requestTakeControl(errand.id, errand.control_epoch);
    if (!claim.ok) throw new Error(claim.reason);
    expect(await reply()).toBe('ignored');
    expect(wake).not.toHaveBeenCalled();
    expect((await coordinator.abortPrincipalClaim(errand.id, claim.errand.control_epoch, 'lost_viewer')).ok).toBe(true);
    expect(await reply()).toBe('accepted');
    expect(wake).toHaveBeenCalledTimes(1);
  });

  it.each(['takeover', 'cancellation', 'mandate change'] as const)(
    'withdraws obsolete cards after %s, including recovery from a missed edit',
    async (operation) => {
      const { reply, coordinator, errand, approvalId } = await posted();
      if (operation === 'takeover') {
        const claim = await coordinator.requestTakeControl(errand.id, errand.control_epoch);
        if (!claim.ok) throw new Error(claim.reason);
        await coordinator.markInputDrained(errand.id);
        expect((await coordinator.confirmPrincipalControl(errand.id, claim.errand.control_epoch)).ok).toBe(true);
      } else if (operation === 'cancellation') {
        expect((await coordinator.cancelErrand({ errandId: errand.id, callerAgentGroupId: 'main' })).ok).toBe(true);
      } else {
        expect(
          (
            await coordinator.amendMandate({
              errandId: errand.id,
              callerAgentGroupId: 'main',
              isMainDelegator: true,
              goal: 'A different goal',
            })
          ).ok,
        ).toBe(true);
      }
      expect(await reply()).not.toBe('accepted');
      await recoverPendingErrandDecisionWakes();
      expect(await getPendingApproval(approvalId)).toBeUndefined();
      expect(await coordinator.getOpenDecision(errand.id)).toBeUndefined();
      expect(wake).not.toHaveBeenCalled();
      expect(deliver.mock.calls.at(-1)?.[4]).toContain('"operation":"edit"');
    },
  );

  it.each(['cancel', 'web', 'expiry'] as const)(
    'retries a failed terminal edit after %s without another notification or usable grant',
    async (outcome) => {
      const { coordinator, errand, decision, approvalId, reply, web } = await posted();
      deliver.mockRejectedValueOnce(new Error('adapter down'));
      if (outcome === 'cancel') {
        expect((await coordinator.cancelErrand({ errandId: errand.id, callerAgentGroupId: 'main' })).ok).toBe(true);
        await recoverPendingErrandDecisionWakes();
      } else if (outcome === 'web') {
        expect((await web()).ok).toBe(true);
      } else {
        await expireApproval(approvalId, decision.expires_at!);
      }
      expect(deliver).toHaveBeenCalledTimes(2);
      expect(await reply()).not.toBe('accepted');
      const count = wake.mock.calls.length;
      const acted = act.mock.calls.length;
      await recoverBrowserErrandsOnStartup();
      await recoverPendingErrandDecisionWakes();
      await recoverPendingErrandDecisionWakes();
      expect(deliver).toHaveBeenCalledTimes(3);
      expect(deliver.mock.calls.at(-1)?.[4]).toContain('"operation":"edit"');
      expect(deliver.mock.calls.at(-1)?.[4]).toContain('"messageId":"posted-card"');
      expect(wake).toHaveBeenCalledTimes(count);
      expect(act).toHaveBeenCalledTimes(acted);
      expect(await getPendingApproval(approvalId)).toBeUndefined();
    },
  );

  it('settles card and decision expiry once even when both sweepers run', async () => {
    const { coordinator, decision, approvalId, reply } = await posted();
    const deadline = new Date(decision.expires_at!);
    await Promise.all([
      expireApproval(approvalId, deadline.toISOString()),
      recoverPendingErrandDecisionWakes(deadline),
    ]);
    expect(await getPendingApproval(approvalId)).toBeUndefined();
    expect((await coordinator.getDecision(decision.id))?.status).toBe('expired');
    expect(await reply()).toBe(false);
    expect(wake).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      'decision_expired',
      expect.anything(),
      'errand-decision-dec-ticket',
    );
    expect(deliver).toHaveBeenCalledTimes(2);
  });

  it('refuses settlement cards while the approved gesture is still being dispatched', async () => {
    const { coordinator, errand, decision, web } = await open();
    const main = (await resolveSystemSession('main', 'system:test:main-dispatch')).session;
    await web();
    const result = await coordinator.runApprovedInput(
      {
        errandId: errand.id,
        expectedEpoch: errand.control_epoch,
        decisionId: decision.id,
        mandateRevision: errand.mandate_revision,
        effect: 'navigate',
      },
      async () => {
        await expect(
          handleSettleBrowserHold({ errand_id: errand.id, disposition: 'confirm_not_placed' }, main),
        ).rejects.toThrow(/input.*in progress/iu);
        return 'activated';
      },
    );
    expect(result).toBe('activated');
    expect(await getDb().all("SELECT approval_id FROM pending_approvals WHERE action = 'browser_settle_hold'")).toEqual(
      [],
    );
  });

  it('hands an approval to the host again after a failed start, and only once', async () => {
    const { decision, approvalId } = await posted();
    act.mockRejectedValueOnce(new Error('queue not ready'));
    expect(await handleApprovalsResponse(decisionReply(approvalId, 'approve'))).toBe('accepted');
    expect(await recoverPendingErrandDecisionWakes()).toEqual([decision.id]);
    expect(await recoverPendingErrandDecisionWakes()).toEqual([]);
    expect(act).toHaveBeenCalledTimes(2);
    expect(wake).not.toHaveBeenCalled();
  });

  it('tells the agent an approval lapsed when the host could not act on it in time', async () => {
    const { decision, approvalId, coordinator } = await posted();
    act.mockRejectedValueOnce(new Error('offline'));
    expect(await handleApprovalsResponse(decisionReply(approvalId, 'approve'))).toBe('accepted');
    const sweepStart = new Date();
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse(decision.expires_at!));
    expect(await recoverPendingErrandDecisionWakes(sweepStart)).toEqual([decision.id]);
    expect(act).toHaveBeenCalledOnce();
    expect(wake).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      'decision_expired',
      { decision_id: decision.id, source: 'expiry' },
      `errand-decision-${decision.id}`,
    );
    expect(await coordinator.consumeAnsweredJudgeConfirmDecision(decision.id, new Date(decision.expires_at!))).toBe(
      false,
    );
  });

  it('recovers a durable chat answer with the same delivery ID if the first wake failed', async () => {
    const { reply, coordinator, decision } = await posted();
    wake.mockRejectedValueOnce(new Error('interrupted'));
    expect(await reply()).toBe('accepted');
    expect((await coordinator.getDecision(decision.id))?.wake_delivered_at).toBeNull();
    expect(await recoverPendingErrandDecisionWakes()).toEqual([decision.id]);
    expect(await recoverPendingErrandDecisionWakes()).toEqual([]);
    expect(wake).toHaveBeenCalledTimes(2);
    expect(wake).toHaveBeenLastCalledWith(
      expect.anything(),
      'decision_answered',
      expect.objectContaining({ answer: { choice: 'Deny' } }),
      'errand-decision-dec-ticket',
    );
  });
});

describe.skipIf(!chromePath)('real-Chromium browser executor', () => {
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      res.setHeader('content-type', 'text/html; charset=utf-8');
      if (pathname === '/checkout') {
        res.end(SEPARATE_FORM_CHECKOUT_HTML);
        return;
      }
      if (pathname === '/dynamic') {
        res.end(MODAL_AND_DYNAMIC_HTML);
        return;
      }
      if (pathname === '/login') {
        res.end(LOGIN_PAGE_HTML);
        return;
      }
      if (pathname === '/slots') {
        res.end(SLOTS_HTML);
        return;
      }
      if (pathname === '/long-list') {
        res.end(longListHtml());
        return;
      }
      if (pathname === '/long-dialog') {
        res.end(longListHtml('role="dialog" aria-modal="true" aria-label="Choose a person"'));
        return;
      }
      res.end('<!doctype html><html><body><h1>Home</h1></body></html>');
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Test HTTP server failed to bind');
    baseUrl = `http://tix.example:${addr.port}`;
    browser = await chromium.launch({
      executablePath: chromePath,
      headless: true,
      args: ['--host-resolver-rules=MAP *.example 127.0.0.1'],
    });
  });

  afterAll(async () => {
    await browser?.close();
    browser = undefined;
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    server = undefined;
  });

  beforeEach(async () => {
    pageContext = await browser!.newContext({ viewport: { width: 1280, height: 800 } });
    await prepareAuthenticationIsolation(pageContext, true);
    page = await pageContext.newPage();
    await secureJobPage(page);
  });

  // Preserve Chrome's document-start scripts, as a site updating its content does.
  const setBody = async (html: string) =>
    page.locator('body').evaluate((body, html) => {
      body.innerHTML = html;
    }, html);

  afterEach(async () => {
    await pageContext?.close();
    pageContext = undefined;
  });

  describe('controls and windows as real sites and real Chrome windows present them', () => {
    const refOf = (snapshot: string | undefined, name: string): string => {
      const found = new RegExp(`button "${name}" \\[ref=(e\\d+)\\]`, 'u').exec(snapshot ?? '')?.[1];
      if (!found) throw new Error(`${name} is not in the reading`);
      return found;
    };
    const mandate: BrowserErrandMandate = { spend: { mode: 'confirm_all' }, effects: ['navigate', 'choose', 'book'] };

    it('presses a button whose centre is covered, never a control nested in it, and one that starts behind a fixed bar', async () => {
      const { context } = await setupBrowserErrand({ id: 'errand-slots', mandate });
      await page.goto(`${baseUrl}/slots`);
      for (const slot of ['9:40 am', '2:15 pm', '7:30 pm']) {
        const { observation } = await executeBrowserBatch(context, { actions: [{ kind: 'observe' }] }, { page });
        const pressed = await executeBrowserBatch(
          context,
          {
            actions: [
              {
                kind: 'click',
                ref: refOf(observation?.snapshot, slot),
                generation: observation!.generation,
                effect: 'choose',
              },
            ],
          },
          { page },
        );
        expect(pressed.status).toBe('completed');
      }
      expect(await page.evaluate('window.picked')).toEqual(['9:40 am', '2:15 pm', '7:30 pm']);
    }, 30_000);

    it('never presses through a full cover, and says the control is covered', async () => {
      const { context } = await setupBrowserErrand({ id: 'errand-veiled', mandate });
      await page.goto(`${baseUrl}/slots`);
      const { observation } = await executeBrowserBatch(context, { actions: [{ kind: 'observe' }] }, { page });
      const refused = await executeBrowserBatch(
        context,
        {
          actions: [
            {
              kind: 'click',
              ref: refOf(observation?.snapshot, '6:05 pm'),
              generation: observation!.generation,
              effect: 'choose',
            },
          ],
        },
        { page },
      );
      expect(refused).toMatchObject({ status: 'stopped', reason: 'not_actionable', cause: 'target_covered' });
      expect(await page.evaluate('window.picked')).toEqual([]);
    }, 30_000);

    it('marks the judged control where the picture shows it, whatever the window size and pixel density', async () => {
      await pageContext!.close();
      pageContext = await browser!.newContext({ viewport: { width: 1000, height: 1300 }, deviceScaleFactor: 2 });
      await prepareAuthenticationIsolation(pageContext, true);
      page = await pageContext.newPage();
      await secureJobPage(page);
      const compositorPage = await pageContext.newPage();
      const { context } = await setupBrowserErrand({ id: 'errand-picture', mandate });
      await page.goto(`${baseUrl}/slots`);
      const { observation } = await executeBrowserBatch(context, { actions: [{ kind: 'observe' }] }, { page });
      const judged = vi.fn(async (_request: BrowserJudgeRequestPayload) => ({
        ok: true as const,
        warm: true,
        duration_ms: 5,
        verdict: {
          observed_action: 'browse_or_filter' as const,
          aria_matches_visual: true,
          prompt_injection_detected: false,
          verdict: 'allow' as const,
          reason: 'The marked control is the one named.',
        },
      }));
      const pressed = await executeBrowserBatch(
        context,
        {
          actions: [
            {
              kind: 'click',
              ref: refOf(observation?.snapshot, 'Hold table'),
              generation: observation!.generation,
              effect: 'choose',
            },
          ],
        },
        { page, compositorPage, evaluateJudge: judged },
      );
      expect(pressed.status).toBe('completed');
      const request = judged.mock.calls[0]![0];
      const box = request.trusted_facts.target_box!;
      const picture = (await compositorPage.evaluate(
        `(async () => {
          const image = new Image();
          image.src = 'data:image/jpeg;base64,${request.image_jpeg_base64}';
          await image.decode();
          const canvas = document.createElement('canvas');
          canvas.width = image.naturalWidth;
          canvas.height = image.naturalHeight;
          const context = canvas.getContext('2d');
          context.drawImage(image, 0, 0);
          const at = (x, y) => [...context.getImageData(x, y, 1, 1).data.slice(0, 3)];
          const top = image.naturalHeight - 1300;
          return {
            width: image.naturalWidth,
            inside: [[12, 12], [${box.width - 12}, ${box.height - 12}]].map(([x, y]) => at(${box.x} + x, top + ${box.y} + y)),
          };
        })()`,
      )) as { width: number; inside: [number, number, number][] };
      expect(picture.width).toBe(1000);
      for (const [red, , blue] of picture.inside) expect(blue - red).toBeGreaterThan(100);
      expect(await page.evaluate('window.picked')).toEqual(['Hold table']);
    }, 30_000);

    it('keeps what is on the screen in a cut reading of a native window, and names buttons left out of it', async () => {
      await pageContext!.close();
      pageContext = await browser!.newContext({ viewport: null });
      page = await pageContext.newPage();
      const { context } = await setupBrowserErrand({ id: 'errand-long-list', mandate });
      await page.goto(`${baseUrl}/long-list`);
      const { observation } = await executeBrowserBatch(context, { actions: [{ kind: 'observe' }] }, { page });
      const [shown, cut] = observation!.snapshot.split('# Cut to fit');
      expect(shown).toContain('button "Guide 1, available this week"');
      expect(shown).toContain('button "Continue"');
      expect(cut).toContain('button "Join the waiting list"');

      await page.goto(`${baseUrl}/long-dialog`);
      const dialog = await executeBrowserBatch(context, { actions: [{ kind: 'observe' }] }, { page });
      const [inDialog] = dialog.observation!.snapshot.split('# Cut to fit');
      expect(inDialog).not.toContain('Join the waiting list');
      expect(inDialog).toContain('button "Continue"');
    }, 30_000);
  });

  describe('site-agnostic separate-form checkout & observation enhancements', () => {
    it('completes separate-form checkout with spend=none (cookie dismiss, checkbox, form fill) with zero regex deadlocks', async () => {
      const { context } = await setupBrowserErrand({
        id: 'errand-tix',
        identityContext: 'assistant',
        mandate: { spend: { mode: 'none' }, effects: ['navigate', 'fill', 'accept_terms'] },
      });

      await page.goto(`${baseUrl}/checkout`);
      const obs1 = await executeBrowserBatch(context, { actions: [{ kind: 'observe' }] }, { page });
      expect(obs1.status).toBe('completed');
      expect(obs1.observation?.snapshot).toContain('<<<UNTRUSTED_PAGE_SNAPSHOT nonce=');

      const snap1 = obs1.observation?.snapshot ?? '';
      const cookieMatch = /button "Accept essential cookies" \[ref=(e\d+)\]/u.exec(snap1);
      const nameMatch = /textbox "Full Name" \[ref=(e\d+)\]/u.exec(snap1);
      const termsMatch = /checkbox "I agree to the event terms" \[ref=(e\d+)\]/u.exec(snap1);
      expect(cookieMatch?.[1]).toBeTruthy();
      expect(nameMatch?.[1]).toBeTruthy();
      expect(termsMatch?.[1]).toBeTruthy();

      // Dismiss cookie banner, fill attendee name, and tick the separate-form terms checkbox freely!
      const allowPrepJudge = vi.fn(async () => ({
        ok: true as const,
        warm: true,
        duration_ms: 5,
        verdict: {
          observed_action: 'browse_or_filter' as const,
          aria_matches_visual: true,
          prompt_injection_detected: false,
          verdict: 'allow' as const,
          reason: 'Preparation step on checkout page matches goal.',
        },
      }));
      const step = await executeBrowserBatch(
        context,
        {
          actions: [
            { kind: 'click', ref: cookieMatch![1]!, generation: obs1.observation!.generation, effect: 'navigate' },
            {
              kind: 'type',
              ref: nameMatch![1]!,
              generation: obs1.observation!.generation,
              text: 'Juno Assistant',
              effect: 'fill',
            },
            { kind: 'click', ref: termsMatch![1]!, generation: obs1.observation!.generation, effect: 'fill' },
          ],
        },
        { page, evaluateJudge: allowPrepJudge },
      );
      expect(step.status).toBe('completed');
      expect(allowPrepJudge).not.toHaveBeenCalled();
      expect(await page.locator('#checkout-btn').isDisabled()).toBe(false);

      // Calling click with declared effect `submit_unpaid` under `spend: none` is refused deterministically!
      const checkoutMatch = /button "Checkout" \[ref=(e\d+)\]/u.exec(step.observation?.snapshot ?? '');
      expect(checkoutMatch?.[1]).toBeTruthy();
      const blocked = await executeBrowserBatch(
        context,
        {
          actions: [
            {
              kind: 'click',
              ref: checkoutMatch![1]!,
              generation: step.observation!.generation,
              effect: 'submit_unpaid',
            },
          ],
        },
        { page },
      );
      expect(blocked.status).toBe('stopped');
      expect(blocked.reason).toBe('blocked_policy');
      expect(blocked.cause).toBe('spend_forbidden');
    });

    it('skips the multimodal judge on routine clicks/checkboxes/cookie banners and invokes it on form submit, checkout buttons, and Enter form submission', async () => {
      const { context } = await setupBrowserErrand({
        id: 'errand-judge-boundaries',
        identityContext: 'principal',
        mandate: { spend: { mode: 'confirm_all' }, effects: ['navigate', 'fill', 'choose'] },
      });

      await page.goto(`${baseUrl}/checkout`);
      await pageContext!.addCookies([{ name: 'session', value: 'abc', url: `${baseUrl}/checkout` }]);
      const obs1 = await executeBrowserBatch(context, { actions: [{ kind: 'observe' }] }, { page });
      const snap1 = obs1.observation?.snapshot ?? '';
      const cookieRef = /button "Accept essential cookies" \[ref=(e\d+)\]/u.exec(snap1)?.[1];
      const nameRef = /textbox "Full Name" \[ref=(e\d+)\]/u.exec(snap1)?.[1];
      const termsRef = /checkbox "I agree to the event terms" \[ref=(e\d+)\]/u.exec(snap1)?.[1];
      expect(cookieRef && nameRef && termsRef).toBeTruthy();

      const evaluateJudge = vi.fn(async () => ({
        ok: true,
        warm: true,
        duration_ms: 20,
        verdict: {
          observed_action: 'submit_order_or_booking' as const,
          aria_matches_visual: true,
          prompt_injection_detected: false,
          verdict: 'confirm' as const,
          reason: 'Confirm checkout submission.',
        },
      }));
      const openDecision = vi.fn(async () => ({ decisionId: 'dec-boundary-1' }));

      // 1. Cookie banner dismiss, text fill, and terms checkbox run with 0 judge invocations even in principal context.
      const routine = await executeBrowserBatch(
        context,
        {
          actions: [
            { kind: 'click', ref: cookieRef!, generation: obs1.observation!.generation, effect: 'navigate' },
            { kind: 'type', ref: nameRef!, generation: obs1.observation!.generation, text: 'Morgan', effect: 'fill' },
            { kind: 'click', ref: termsRef!, generation: obs1.observation!.generation, effect: 'fill' },
          ],
        },
        { page, composeJudgeImage: async () => 'base64-mock', evaluateJudge, openDecision },
      );
      expect(routine.status).toBe('completed');
      expect(evaluateJudge).not.toHaveBeenCalled();

      // 2. Clicking the Checkout submit button invokes the judge even when declaredEffect is 'navigate'.
      const checkoutRef = /button "Checkout" \[ref=(e\d+)\]/u.exec(routine.observation?.snapshot ?? '')?.[1];
      expect(checkoutRef).toBeTruthy();
      const submitBlocked = await executeBrowserBatch(
        context,
        {
          actions: [
            { kind: 'click', ref: checkoutRef!, generation: routine.observation!.generation, effect: 'navigate' },
          ],
        },
        { page, composeJudgeImage: async () => 'base64-mock', evaluateJudge, openDecision },
      );
      expect(evaluateJudge).toHaveBeenCalledTimes(1);
      expect(submitBlocked.status).toBe('stopped');
      expect(submitBlocked.reason).toBe('needs_principal');
      expect(submitBlocked.cause).toBe('judge_confirm');

      // 3. Pressing Enter inside a <form> input also sets isFormSubmitOrCheckout and invokes the judge.
      evaluateJudge.mockClear();
      const freshObs = await executeBrowserBatch(context, { actions: [{ kind: 'observe' }] }, { page });
      const nameRef2 = /textbox "Full Name" \[ref=(e\d+)\]/u.exec(freshObs.observation?.snapshot ?? '')?.[1];
      expect(nameRef2).toBeTruthy();
      const enterBlocked = await executeBrowserBatch(
        context,
        {
          actions: [
            {
              kind: 'key',
              ref: nameRef2!,
              generation: freshObs.observation!.generation,
              key: 'Enter',
              effect: 'navigate',
            },
          ],
        },
        { page, composeJudgeImage: async () => 'base64-mock', evaluateJudge, openDecision },
      );
      expect(evaluateJudge).toHaveBeenCalledTimes(1);
      expect(enterBlocked.status).toBe('stopped');
      expect(enterBlocked.reason).toBe('needs_principal');
      expect(enterBlocked.cause).toBe('judge_confirm');
    });

    it('annotates newly appeared controls with *, scopes active aria-modal, adds unnamed hints, wraps nonce delimiters, and composites opt-in SoM without DOM mutation', async () => {
      await page.goto(`${baseUrl}/dynamic`);
      resetPageObservation(page);

      const first = await observeErrandPage(page);
      expect(first.snapshot).toContain(`<<<UNTRUSTED_PAGE_SNAPSHOT nonce=${first.nonce}>>>`);
      expect(first.snapshot).toContain(`<<<END_UNTRUSTED_PAGE_SNAPSHOT nonce=${first.nonce}>>>`);
      expect(first.snapshot).toContain('[hint="close-promo"]');
      expect(first.modalActive).toBe(false);
      expect(first.screenshot_jpeg_base64).toBeUndefined();

      // Trigger a newly appeared button on the same document -> marked with `*`.
      await page.locator('#reveal-btn').click();
      const second = await observeErrandPage(page);
      expect(second.newElementCount).toBeGreaterThanOrEqual(1);
      expect(second.snapshot).toMatch(/\*- button "Continue to seats"/u);

      // Trigger an active aria-modal dialog -> scoped under `[MODAL ACTIVE]`.
      await page.locator('#open-modal').click();
      const modalObs = await observeErrandPage(page);
      expect(modalObs.modalActive).toBe(true);
      expect(modalObs.snapshot).toContain('[MODAL ACTIVE');
      expect(modalObs.snapshot).toContain('No thanks');

      // Opt-in SoM `annotate: true` passes marks to host compositor with zero page DOM injection.
      let capturedMarkCount = 0;
      const beforeHtml = await page.content();
      const annotated = await observeErrandPage(page, undefined, {
        annotate: true,
        composeAnnotated: async ({ screenshotJpeg, marks }) => {
          expect(screenshotJpeg.length).toBeGreaterThan(100);
          capturedMarkCount = marks.length;
          return screenshotJpeg.toString('base64');
        },
      });
      expect(annotated.annotated).toBe(true);
      expect(annotated.screenshot_jpeg_base64).toBeTruthy();
      expect(capturedMarkCount).toBeGreaterThan(0);
      expect(await page.content()).toBe(beforeHtml);

      // Tainted secret document suppresses screenshot capture fail-closed.
      registerPageSecret(page, 'super-secret-token');
      await bindPageSecretDocuments(page, 'super-secret-token');
      const suppressed = await observeErrandPage(page, undefined, { screenshotReason: 'navigation' });
      expect(suppressed.screenshot_jpeg_base64).toBeUndefined();
      expect(suppressed.screenshot_suppressed).toBe('secret_document');
    });
  });

  describe('reconciliation gate, unknown-effect lock, private-value disclosures, and identity-context credential isolation', () => {
    it('enforces read-only reconciling gate and preserves effect_state=unknown retry lock even after false-negative reconciliation', async () => {
      const { coordinator, errand, context } = await setupBrowserErrand({
        id: 'errand-reconcile',
        identityContext: 'assistant',
        mandate: { spend: { mode: 'confirm_all' }, effects: ['navigate', 'fill', 'submit_unpaid', 'accept_terms'] },
      });

      // Simulate takeover -> principal touched checkout -> handback into `reconciling` with `effect_state = 'unknown'`.
      const claimed = await coordinator.requestTakeControl(errand.id, errand.control_epoch);
      expect(claimed.ok).toBe(true);
      if (!claimed.ok) return;
      await coordinator.markInputDrained(errand.id);
      const confirmed = await coordinator.confirmPrincipalControl(errand.id, claimed.errand.control_epoch);
      expect(confirmed.ok).toBe(true);
      if (!confirmed.ok) return;
      await coordinator.recordPrincipalInteraction(errand.id, confirmed.errand.control_epoch, {
        possibleSubmission: true,
      });
      const handed = await coordinator.handbackContinue(errand.id, confirmed.errand.control_epoch);
      expect(handed.ok).toBe(true);
      if (!handed.ok) return;
      expect(handed.errand.controller).toBe('reconciling');
      expect(handed.errand.effect_state).toBe('unknown');

      await page.goto(`${baseUrl}/checkout`);
      const obs = await executeBrowserBatch(context, { actions: [{ kind: 'observe' }] }, { page });
      expect(obs.status).toBe('completed');
      // Post-handback observation automatically attaches a selective JPEG screenshot.
      expect(obs.images?.length).toBe(1);

      const btnMatch = /button "Accept essential cookies" \[ref=(e\d+)\]/u.exec(obs.observation?.snapshot ?? '');
      expect(btnMatch?.[1]).toBeTruthy();

      // Mutating click while in `reconciling` is refused with `reconciliation_required`.
      const blockedReconcile = await executeBrowserBatch(
        context,
        {
          actions: [{ kind: 'click', ref: btnMatch![1]!, generation: obs.observation!.generation, effect: 'navigate' }],
        },
        { page },
      );
      expect(blockedReconcile.status).toBe('stopped');
      expect(blockedReconcile.reason).toBe('blocked_policy');
      expect(blockedReconcile.cause).toBe('reconciliation_required');

      // Agent calls `exit_reconciliation` reporting no visible confirmation: controller returns to `agent`,
      // BUT `effect_state` remains `unknown`!
      const exited = await executeBrowserBatch(
        context,
        {
          actions: [
            {
              kind: 'exit_reconciliation',
              summary: 'Blank page after takeover; no confirmation visible.',
              confirmation_found: false,
            },
          ],
        },
        { page },
      );
      expect(exited.status).toBe('completed');
      const afterExit = await coordinator.getErrand(errand.id);
      expect(afterExit?.controller).toBe('agent');
      expect(afterExit?.effect_state).toBe('unknown');

      // Retrying a commit/submit effect while `effect_state = 'unknown'` STILL fails closed!
      const blockedRetry = await executeBrowserBatch(
        context,
        {
          actions: [
            { kind: 'click', ref: btnMatch![1]!, generation: exited.observation!.generation, effect: 'submit_unpaid' },
          ],
        },
        { page },
      );
      expect(blockedRetry.status).toBe('stopped');
      expect(blockedRetry.reason).toBe('needs_principal');
      expect(blockedRetry.cause).toBe('effect_outcome_unknown');
      const unlabeled = await executeBrowserBatch(context, { actions: [{ kind: 'click', x: 100, y: 50 }] }, { page });
      expect(unlabeled).toMatchObject({
        status: 'stopped',
        reason: 'needs_principal',
        cause: 'effect_outcome_unknown',
      });
    });

    it('blocks undisclosed stored private values in type and navigate with blocked_policy (undisclosed_private_value)', async () => {
      await addPrivateValue({ label: 'Personal mobile', kind: 'phone', value: '+1 415 555 0199' });
      const { context } = await setupBrowserErrand({
        id: 'errand-privacy',
        identityContext: 'assistant',
        mandate: { spend: { mode: 'none' }, effects: ['navigate', 'fill'] },
      });

      await page.goto(`${baseUrl}/checkout`);
      const obs = await executeBrowserBatch(context, { actions: [{ kind: 'observe' }] }, { page });
      const phoneMatch = /textbox "Phone Number" \[ref=(e\d+)\]/u.exec(obs.observation?.snapshot ?? '');
      expect(phoneMatch?.[1]).toBeTruthy();

      const blocked = await executeBrowserBatch(
        context,
        {
          actions: [
            {
              kind: 'type',
              ref: phoneMatch![1]!,
              generation: obs.observation!.generation,
              text: '415-555-0199',
              effect: 'fill',
            },
          ],
        },
        { page },
      );
      expect(blocked.status).toBe('stopped');
      expect(blocked.reason).toBe('blocked_policy');
      expect(blocked.cause).toBe('undisclosed_private_value');
    });

    it('scopes readVaultSiteInfo and fill_credentials strictly by errand identity_context (wrong_identity on cross-account)', async () => {
      const { store } = testLoginStore(`${ROOT}/browser`);
      const principalLogin = await store.create({
        title: 'Principal Example',
        site: 'https://example.com',
        username: 'morgan@personal.test',
        password: 'principal-secret-password',
      });
      vi.spyOn(loginStores, 'getLoginStore').mockResolvedValue(store);

      // Guest sees zero logins; assistant sees zero principal logins; principal sees its own login.
      const guestInfo = await readVaultSiteInfo(['https://example.com'], async () => undefined, 'guest');
      expect(guestInfo.info.vault_items).toEqual([]);
      const assistantInfo = await readVaultSiteInfo(['https://example.com'], async () => undefined, 'assistant');
      expect(assistantInfo.info.vault_items).toEqual([]);
      const principalInfo = await readVaultSiteInfo(['https://example.com'], async () => undefined, 'principal');
      const principalItems = (principalInfo.info.vault_items as Array<{ item_handle: string }>) ?? [];
      expect(principalItems).toHaveLength(1);
      expect(principalItems[0]?.item_handle).toBe(principalLogin.id);

      // Calling fill_credentials(saved_login) with a principal login inside an assistant errand returns wrong_identity!
      const { context: assistantCtx } = await setupBrowserErrand({
        id: 'errand-asst-cred',
        identityContext: 'assistant',
        mandate: { spend: { mode: 'none' }, effects: ['navigate', 'fill'] },
      });
      await page.goto(`${baseUrl}/login`);
      const obs = await observeErrandPage(page);
      const uRef = /textbox "Email" \[ref=(e\d+)\]/u.exec(obs.snapshot)?.[1];
      const pRef = /textbox "Password" \[ref=(e\d+)\]/u.exec(obs.snapshot)?.[1];
      const sRef = /button "Sign in" \[ref=(e\d+)\]/u.exec(obs.snapshot)?.[1];
      expect(uRef && pRef && sRef).toBeTruthy();

      const wrongIdentity = await executeFillCredentials(assistantCtx, {
        mode: 'saved_login',
        item_handle: principalLogin.id,
        username: { ref: uRef!, generation: obs.generation },
        password: { ref: pRef!, generation: obs.generation },
        submit: { ref: sRef!, generation: obs.generation },
      });
      expect(wrongIdentity).toMatchObject({ status: 'wrong_identity' });

      // Guest errands refuse all modes of fill_credentials.
      const { context: guestCtx } = await setupBrowserErrand({
        id: 'errand-guest-cred',
        identityContext: 'guest',
        mandate: { spend: { mode: 'none' }, effects: ['navigate', 'fill'] },
      });
      const guestRefused = await executeFillCredentials(guestCtx, {
        mode: 'email_code_or_link',
        email_field: { ref: uRef!, generation: obs.generation },
      });
      expect(guestRefused).toMatchObject({ status: 'wrong_identity' });

      expect(() => validateFillCredentials({ mode: 'unknown' })).toThrow();
    });
  });

  it.each(['sent', 'failed', 'taken over'] as const)(
    'keeps live chat delivery separate from browser input (%s)',
    async (outcome) => {
      await bindDecisionPrincipal();
      const { context, errand, coordinator, abortController } = await setupBrowserErrand({
        identityContext: 'principal',
        mandate: { spend: { mode: 'confirm_all' }, effects: ['book'] },
      });
      await page.goto(baseUrl);
      await setBody('<button>Reserve Tickets</button>');
      const main = (await resolveSystemSession('main', 'system:test:slow')).session;
      const status = () => handleManageBrowserErrand({ errand_id: errand.id, operation: 'read' }, main);
      const duringOpen: Promise<Record<string, unknown>>[] = [];
      let reserved: string | null = null;
      let finish!: () => void;
      const delay = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const deliver = vi.fn<delivery.ChannelDeliveryAdapter['deliver']>().mockImplementationOnce(async () => {
        await delay;
        if (outcome === 'failed') throw new Error('channel unavailable');
        return 'late-card';
      });
      vi.spyOn(delivery, 'getDeliveryAdapter').mockReturnValue({ deliver });
      const obs = await executeBrowserBatch(context, { actions: [{ kind: 'observe' }] }, { page });
      const ref = /button "Reserve Tickets"[^\n]*\[ref=((?:f\d+)?e\d+)\]/u.exec(obs.observation!.snapshot)![1]!;
      configureErrandControlHooks({
        onDecisionChange: (_id, decision) => {
          if (decision) {
            reserved = decision.approval_id;
            duringOpen.push(status());
          }
        },
      });
      const batch = executeBrowserBatch(
        context,
        { actions: [{ kind: 'click', ref, generation: obs.observation!.generation, effect: 'book' }] },
        {
          page,
          evaluateJudge: async () => ({
            ok: true,
            warm: true,
            duration_ms: 1,
            verdict: {
              observed_action: 'submit_order_or_booking',
              aria_matches_visual: true,
              prompt_injection_detected: false,
              verdict: 'confirm',
              reason: 'Reservation',
            },
          }),
        },
      );
      try {
        await vi.waitFor(() => expect(deliver).toHaveBeenCalledOnce());
        expect(reserved).toBeTruthy();
        expect((await coordinator.getOpenDecision(errand.id))?.approval_id).toBe(reserved);
        await recoverPendingErrandDecisionWakes();
        expect(await duringOpen[0]).toMatchObject({ open_decision: { chat_approval: 'sending' } });
        expect(await status()).toMatchObject({ open_decision: { chat_approval: 'sending' } });
        if (outcome === 'taken over') {
          configureErrandControlHooks({
            onYieldAgent: async () => {
              abortController.abort();
              await batch;
            },
          });
          const claim = await beginErrandTakeoverClaim({ errandId: errand.id, expectedEpoch: 1 });
          expect(claim.status).toBe('claimed');
          expect((await coordinator.getErrand(errand.id))?.controller).toBe('principal');
          expect(await status()).not.toHaveProperty('open_decision');
        }
      } finally {
        finish();
        resetErrandControlHooks();
      }
      const result = await batch;
      if (outcome === 'taken over') {
        await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(2));
        expect(deliver.mock.calls[1]?.[4]).toContain('"messageId":"late-card"');
        expect(await getDb().all('SELECT approval_id FROM pending_approvals')).toEqual([]);
      } else {
        const expected = outcome === 'sent' ? 'sent' : 'unavailable';
        expect(result.chat_approval).toBe(expected);
        expect(await status()).toMatchObject({ open_decision: { chat_approval: expected } });
      }
    },
  );

  it('distinguishes a stalled click-point search from a detached handle', async () => {
    await page.goto(baseUrl);
    await setBody('<button>Reserve</button>');
    const button = await page.locator('button').elementHandle();
    const detached = new Error('Element is not attached');
    const evaluate = vi
      .spyOn(button, 'evaluate')
      .mockRejectedValueOnce(detached)
      .mockImplementationOnce(() => new Promise<never>(() => {}));
    await expect(prepareClick(button, 500)).rejects.toBe(detached);
    await expect(prepareClick(button, 500)).rejects.toBeInstanceOf(errors.TimeoutError);
    expect(evaluate).toHaveBeenCalledTimes(2);
    await button.dispose();
  });

  describe('an action the principal approves in chat', () => {
    const deliver = vi.fn<delivery.ChannelDeliveryAdapter['deliver']>();
    let approved: string[] = [];

    beforeEach(async () => {
      approved = [];
      deliver.mockReset().mockResolvedValue('posted-card');
      vi.spyOn(delivery, 'getDeliveryAdapter').mockReturnValue({ deliver });
      vi.spyOn(wakes, 'requestWake').mockResolvedValue(true);
      configureErrandControlHooks({
        onWakeErrandAgent: async () => undefined,
        onApprovedAction: async (decision) => {
          approved.push(decision.id);
        },
      });
      await bindDecisionPrincipal();
    });
    afterEach(() => resetErrandControlHooks());

    // A page that never sits still, as booking pages rarely do.
    const BOOKING = `<p id="clock">Held for 10:00</p>
      <iframe srcdoc="<p>Ad 1</p>"></iframe>
      <button id="confirm" onclick="if(event.isTrusted)this.dataset.pressed=Number(this.dataset.pressed||0)+1">Confirm booking</button>`;
    const verdict = (over: Partial<BrowserJudgeVerdict> = {}): BrowserJudgeVerdict => ({
      observed_action: 'submit_order_or_booking',
      aria_matches_visual: true,
      prompt_injection_detected: false,
      verdict: 'confirm',
      reason: 'This confirms the booking.',
      ...over,
    });
    const judged = (over: Partial<BrowserJudgeVerdict> = {}, ok = true) =>
      vi.fn<JudgeEvaluateFn>(async () => ({ ok, warm: true, duration_ms: 1, verdict: verdict(over) }));
    const pressed = () => page.locator('#confirm').getAttribute('data-pressed');

    async function asking(body = BOOKING, judge = judged()) {
      const setup = await setupBrowserErrand({
        identityContext: 'principal',
        title: 'Book the cleaner',
        mandate: { spend: { mode: 'confirm_all' }, effects: ['book', 'navigate'] },
      });
      await page.goto(`${baseUrl}/event`);
      await setBody(body);
      const observed = await executeBrowserBatch(setup.context, { actions: [{ kind: 'observe' }] }, { page });
      const ref = /"Confirm booking"[^\n]*\[ref=((?:f\d+)?e\d+)\]/u.exec(observed.observation!.snapshot)?.[1] ?? '';
      const at = { ref, generation: observed.observation!.generation, effect: 'book' };
      const act = (action: Record<string, unknown>) =>
        executeBrowserBatch(setup.context, { actions: [action] }, { page, evaluateJudge: judge });
      return { ...setup, at, act };
    }

    async function approvedAction(make: (at: Record<string, unknown>) => Record<string, unknown>, body = BOOKING) {
      const state = await asking(body);
      const stopped = await state.act(make(state.at));
      expect(stopped).toMatchObject({ reason: 'needs_principal', cause: 'judge_confirm', chat_approval: 'sent' });
      const decisionId = stopped.decision_id!;
      const card = (await state.coordinator.getDecision(decisionId))!.approval_id!;
      expect(await handleApprovalsResponse(decisionReply(card, 'approve'))).toBe('accepted');
      expect(approved).toEqual([decisionId]);
      const perform = (judge = judged()) =>
        executeConfirmedAction(state.context, { decision_id: decisionId }, { evaluateJudge: judge });
      return { ...state, decisionId, perform };
    }
    const click = (at: Record<string, unknown>) => ({ kind: 'click', ...at });

    it('is done by the host exactly once while the rest of the page keeps changing', async () => {
      const { perform, coordinator, errand } = await approvedAction(click);
      const card = deliver.mock.calls[0]![4];
      expect(card).toContain('Confirm booking');
      expect(card).toContain('Book the cleaner');
      expect(await pressed()).toBeNull();

      await page.locator('#clock').evaluate((clock) => {
        clock.textContent = 'Held for 04:12';
      });
      await page.locator('iframe').evaluate(async (frame) => {
        const loaded = new Promise((resolve) => frame.addEventListener('load', resolve, { once: true }));
        frame.setAttribute('srcdoc', '<p>Ad 2</p>');
        await loaded;
      });

      expect(await perform()).toMatchObject({ status: 'completed' });
      expect(await pressed()).toBe('1');
      expect((await coordinator.getErrand(errand.id))?.effect_state).toBe('none');

      expect(await perform()).toMatchObject({ status: 'stopped', cause: 'judge_confirm' });
      expect(await pressed()).toBe('1');
      expect(deliver).toHaveBeenCalledTimes(1);
    });

    it.each([
      [
        'a click at a point',
        async () => {
          const box = (await page.locator('#confirm').boundingBox())!;
          return { kind: 'click', x: Math.round(box.x + 10), y: Math.round(box.y + 10), effect: 'book' };
        },
      ],
      ['Enter on the control', async (at: Record<string, unknown>) => ({ kind: 'key', key: 'Enter', ...at })],
      [
        'Enter on a control that something covers',
        async (at: Record<string, unknown>) => {
          await page.evaluate(
            `document.body.insertAdjacentHTML('beforeend', '<div style="position:fixed;inset:0"></div>')`,
          );
          return { kind: 'key', key: 'Enter', ...at };
        },
      ],
    ] as const)('also covers %s', async (_name, make) => {
      const state = await asking();
      const stopped = await state.act(await make(state.at));
      const decisionId = stopped.decision_id!;
      const card = (await state.coordinator.getDecision(decisionId))!.approval_id!;
      expect(await handleApprovalsResponse(decisionReply(card, 'approve'))).toBe('accepted');
      const done = await executeConfirmedAction(
        state.context,
        { decision_id: decisionId },
        { evaluateJudge: judged() },
      );
      expect(done.status).toBe('completed');
      expect(await pressed()).toBe('1');
    });

    const ASKING = `<button id="confirm" onclick="this.dataset.tries=Number(this.dataset.tries||0)+1;
      if(confirm(window.question||'Cancel your Tuesday visit?'))this.dataset.pressed=Number(this.dataset.pressed||0)+1">Confirm booking</button>`;

    it('answers a site’s own “are you sure” with the same approval', async () => {
      const state = await asking(ASKING, judged({ observed_action: 'browse_or_filter', verdict: 'allow' }));
      const stopped = await state.act({ ...click(state.at), effect: 'navigate' });
      expect(stopped).toMatchObject({
        reason: 'needs_principal',
        cause: 'judge_confirm',
        chat_approval: 'sent',
        dialogs: [{ type: 'confirm', message: 'Cancel your Tuesday visit?', answer: 'cancel' }],
      });
      // The question was declined, so the page is free while the principal decides.
      expect(await pressed()).toBeNull();
      expect(deliver.mock.calls[0]![4]).toContain('Cancel your Tuesday visit?');

      const decisionId = stopped.decision_id!;
      const card = (await state.coordinator.getDecision(decisionId))!.approval_id!;
      expect(await handleApprovalsResponse(decisionReply(card, 'approve'))).toBe('accepted');
      const done = await executeConfirmedAction(
        state.context,
        { decision_id: decisionId },
        { evaluateJudge: judged({ observed_action: 'browse_or_filter', verdict: 'allow' }) },
      );
      expect(done).toMatchObject({ status: 'completed', dialogs: [{ answer: 'ok' }] });
      expect(await pressed()).toBe('1');
      expect((await state.coordinator.getErrand(state.errand.id))?.effect_state).toBe('none');
    });

    it('answers the approved question once, and only for its own press', async () => {
      const state = await asking(
        `<button id="confirm" onclick="if(confirm('Go on?'))this.dataset.pressed=1;
          if(this.dataset.pressed&&confirm('Go on?'))this.dataset.second=1">Confirm booking</button>`,
      );
      const stopped = await state.act(click(state.at));
      expect(stopped).toMatchObject({ cause: 'judge_confirm', chat_approval: 'sent' });
      const approve = async (decisionId: string) => {
        const card = (await state.coordinator.getDecision(decisionId))!.approval_id!;
        expect(await handleApprovalsResponse(decisionReply(card, 'approve'))).toBe('accepted');
      };
      await approve(stopped.decision_id!);
      const asked = await executeConfirmedAction(
        state.context,
        { decision_id: stopped.decision_id! },
        { evaluateJudge: judged() },
      );
      expect(asked).toMatchObject({ status: 'stopped', chat_approval: 'sent' });
      expect(await pressed()).toBeNull();

      await approve(String(asked.decision_id));
      const early = judged();
      early.mockImplementationOnce(async () => {
        await page.evaluate("document.querySelector('#confirm').dataset.early = String(confirm('Go on?'))");
        return { ok: true, warm: true, duration_ms: 1, verdict: verdict() };
      });
      const done = await executeConfirmedAction(
        state.context,
        { decision_id: String(asked.decision_id) },
        { evaluateJudge: early },
      );
      // The site already went ahead once, so the second question must not lead to another press.
      expect(done).toMatchObject({
        status: 'stopped',
        cause: 'effect_outcome_unknown',
        dialogs: [{ answer: 'cancel' }, { answer: 'ok' }, { answer: 'cancel' }],
      });
      expect((await state.coordinator.getErrand(state.errand.id))?.effect_state).toBe('unknown');
      expect(await page.locator('#confirm').getAttribute('data-early')).toBe('false');
      expect(await pressed()).toBe('1');
      expect(await page.locator('#confirm').getAttribute('data-second')).toBeNull();
      expect(deliver).toHaveBeenCalledTimes(2);
    });

    it('answers a question the site asks late, while the possible effect is still on record', async () => {
      const late = `<button id="confirm" onclick="setTimeout(()=>{if(confirm('Go on?'))this.dataset.pressed=1},250)">Confirm booking</button>`;
      const reviewed = () => judged({ observed_action: 'browse_or_filter', verdict: 'allow' });
      const state = await asking(late, reviewed());
      const stopped = await state.act({ ...click(state.at), effect: 'navigate' });
      expect(deliver.mock.calls[0]![4]).toContain('Go on?');
      const card = (await state.coordinator.getDecision(stopped.decision_id!))!.approval_id!;
      expect(await handleApprovalsResponse(decisionReply(card, 'approve'))).toBe('accepted');
      const effects: unknown[] = [];
      page.once('dialog', () => {
        void state.coordinator.getErrand(state.errand.id).then((errand) => effects.push(errand?.effect_state));
      });
      const done = await executeConfirmedAction(
        state.context,
        { decision_id: stopped.decision_id! },
        { evaluateJudge: reviewed() },
      );
      expect(done).toMatchObject({ status: 'completed', dialogs: [{ answer: 'ok' }] });
      expect(effects).toEqual(['unknown']);
      expect((await state.coordinator.getErrand(state.errand.id))?.effect_state).toBe('none');
      expect(await pressed()).toBe('1');
    });

    it.each([
      [250, 'sent'],
      [320, undefined],
    ])('names a control in full on the card or not at all (%i characters)', async (length, sent) => {
      const name = `Confirm booking ${'x'.repeat(length - 16)}`;
      const state = await asking();
      await page.locator('#confirm').evaluate((button, text) => {
        button.textContent = text;
      }, name);
      await page.locator('#confirm').focus();
      const stopped = await state.act({ kind: 'key', key: 'Enter', effect: 'book' });
      expect(stopped).toMatchObject({ cause: 'judge_confirm' });
      if (sent) expect(deliver.mock.calls[0]![4]).toContain(name);
      else expect(deliver).not.toHaveBeenCalled();
    });

    it('keeps a control it cannot name out of chat, where nothing would say which one is meant', async () => {
      const unnamed = await asking(
        BOOKING.replace('Confirm booking', '<i></i>').replace(
          'id="confirm"',
          'id="confirm" style="width:90px;height:30px"',
        ),
      );
      const { x, y } = (await page.locator('#confirm').boundingBox())!;
      const stopped = await unnamed.act({
        kind: 'click',
        x: Math.round(x + 20),
        y: Math.round(y + 10),
        effect: 'book',
      });
      expect(stopped).toMatchObject({ cause: 'judge_confirm' });
      expect(stopped.chat_approval).not.toBe('sent');
      expect(deliver).not.toHaveBeenCalled();
    });

    it('says on the card when the page mentions a repeating charge', async () => {
      const state = await asking(
        BOOKING,
        judged({ observed_action: 'accept_terms_or_consent', recurring_terms_visible: true }),
      );
      await state.act(click(state.at));
      expect(deliver.mock.calls[0]![4]).toContain('a charge that repeats');
    });

    it('asks again when the site asks something the principal has not seen', async () => {
      const { perform, coordinator, errand } = await approvedAction(click, ASKING);
      await page.evaluate(() => Object.assign(globalThis, { question: 'A late fee applies. Go on?' }));
      expect(await perform()).toMatchObject({ status: 'stopped', cause: 'judge_confirm', chat_approval: 'sent' });
      expect(await pressed()).toBeNull();
      expect(deliver).toHaveBeenCalledTimes(2);
      expect(deliver.mock.calls[1]![4]).toContain('A late fee applies. Go on?');
      expect((await coordinator.getErrand(errand.id))?.effect_state).toBe('none');
    });

    it('closes a notice and carries on, and never answers a question that needs typing', async () => {
      const state = await asking(
        `<button id="confirm" onclick="alert('Only 2 left');this.dataset.pressed=1">Confirm booking</button>`,
        judged({ observed_action: 'browse_or_filter', verdict: 'allow' }),
      );
      const browse = { ...click(state.at), effect: 'navigate' };
      expect(await state.act(browse)).toMatchObject({
        status: 'completed',
        dialogs: [{ type: 'alert', message: 'Only 2 left', answer: 'ok' }],
      });
      expect(await pressed()).toBe('1');

      await page.locator('#confirm').evaluate((button) => {
        button.setAttribute('onclick', "this.dataset.typed=String(prompt('Your birthday?'))");
      });
      expect(await state.act(browse)).toMatchObject({ reason: 'needs_principal', cause: 'modal_dialog' });
      expect(await page.locator('#confirm').getAttribute('data-typed')).toBe('null');
      expect(deliver).not.toHaveBeenCalled();
    });

    it('tells the agent the press went through even when the page cannot be read afterwards', async () => {
      const { perform } = await approvedAction(click);
      const observe = await import('./observe.js');
      vi.spyOn(observe, 'observeErrandPage').mockRejectedValueOnce(
        new errors.TimeoutError('Timeout 10000ms exceeded.'),
      );
      expect(await perform()).toMatchObject({ status: 'completed', detail: expect.stringContaining('Observe') });
      expect(await pressed()).toBe('1');
      expect(deliver).toHaveBeenCalledTimes(1);
    });

    it('asks only about a control it can name, also in another site’s frame', async () => {
      await page.route('**/widget', (route) => route.fulfill({ contentType: 'text/html', body: BOOKING }));
      const state = await asking(
        `<iframe id="widget" style="margin:40px;border:7px solid;padding:9px;transform:scale(.5)" width="600" height="300"
          src="${baseUrl.replace('tix', 'widget')}/widget"></iframe><canvas id="map" width="200" height="100"></canvas>`,
      );
      const button = page.frameLocator('#widget').locator('#confirm');
      await button.waitFor();
      const corner = (target: Locator) =>
        target.evaluate((node) => {
          const { x, y } = node.getBoundingClientRect();
          return { x: Math.round(x + 5), y: Math.round(y + 5) };
        });
      const inFrame = await corner(button);
      const frame = (await page.locator('#widget').boundingBox())!;
      const onButton = { x: frame.x + (inFrame.x + 16) / 2, y: frame.y + (inFrame.y + 16) / 2 };
      expect(await state.act({ kind: 'click', effect: 'book', ...(await corner(page.locator('#map'))) })).toMatchObject(
        {
          reason: 'not_actionable',
          cause: 'unreadable_control',
        },
      );
      expect(deliver).not.toHaveBeenCalled();

      const mirror = (transform: string) =>
        page
          .locator('#widget')
          .evaluate(
            (node, value) => node.setAttribute('style', `${node.getAttribute('style')};transform:${value}`),
            transform,
          );
      await mirror('scale(-.5,.5)');
      expect(await state.act({ kind: 'click', effect: 'book', ...onButton })).toMatchObject({
        cause: 'unreadable_control',
      });
      expect(deliver).not.toHaveBeenCalled();
      await mirror('scale(.5)');

      await page.evaluate(`document.body.insertAdjacentHTML('beforeend', '<div id="host" style="transform:scale(-1,1)"></div>');
        document.querySelector('#host').attachShadow({ mode: 'open' }).innerHTML =
          '<iframe width="300" height="100" srcdoc="<button style=width:280px;height:80px>Confirm booking</button>"></iframe>'`);
      const hosted = (await page.locator('#host').boundingBox())!;
      expect(
        await state.act({
          kind: 'click',
          effect: 'book',
          x: Math.round(hosted.x + hosted.width - 150),
          y: Math.round(hosted.y + 50),
        }),
      ).toMatchObject({ cause: 'unreadable_control' });
      expect(deliver).not.toHaveBeenCalled();

      const stopped = await state.act({ kind: 'click', effect: 'book', ...onButton });
      expect(deliver.mock.calls[0]![4]).toContain('Confirm booking');
      const card = (await state.coordinator.getDecision(stopped.decision_id!))!.approval_id!;
      expect(await handleApprovalsResponse(decisionReply(card, 'approve'))).toBe('accepted');
      await button.evaluate((node) => {
        node.textContent = 'Cancel booking';
      });
      const perform = () =>
        executeConfirmedAction(state.context, { decision_id: stopped.decision_id! }, { evaluateJudge: judged() });
      expect(await perform()).toMatchObject({ status: 'stopped' });
      expect(await button.getAttribute('data-pressed')).toBeNull();
    });

    it.each(['a point', 'focus'])('names the whole control for %s inside a web component', async (by) => {
      const state = await asking('<div id="app"></div>');
      await page.evaluate(`document.querySelector('#app').attachShadow({ mode: 'open' }).innerHTML =
        '<button id="other">Cancel booking</button><button id="book">Confirm booking for <b>June 15</b></button>'`);
      const { x, y } = (await page.locator('#book b').boundingBox())!;
      await page.locator('#book').focus();
      await state.act(
        by === 'focus'
          ? { kind: 'key', key: 'Enter', effect: 'book' }
          : { kind: 'click', effect: 'book', x: Math.round(x + 5), y: Math.round(y + 5) },
      );
      expect(deliver).toHaveBeenCalledOnce();
      expect(deliver.mock.calls[0]![4]).toContain('Confirm booking for June 15');
    });

    it('binds a bare Enter to whatever has focus when it asks', async () => {
      const state = await asking();
      await page.locator('#confirm').focus();
      const stopped = await state.act({ kind: 'key', key: 'Enter', effect: 'book' });
      expect(deliver.mock.calls[0]![4]).toContain('Confirm booking');
      const card = (await state.coordinator.getDecision(stopped.decision_id!))!.approval_id!;
      await handleApprovalsResponse(decisionReply(card, 'approve'));
      await page.evaluate(`(() => { const other = document.createElement('button');
        other.textContent = 'Delete account'; other.onclick = () => { other.dataset.pressed = '1'; };
        document.body.append(other); other.focus(); })()`);
      const done = await executeConfirmedAction(
        state.context,
        { decision_id: stopped.decision_id! },
        { evaluateJudge: judged() },
      );
      expect(done.status).toBe('stopped');
      expect(await page.locator('[data-pressed]').count()).toBe(0);
    });

    it('reaches a control inside another site’s booking frame', async () => {
      await page.route('**/widget', (route) => route.fulfill({ contentType: 'text/html', body: BOOKING }));
      const state = await setupBrowserErrand({
        identityContext: 'principal',
        mandate: { spend: { mode: 'confirm_all' }, effects: ['book'] },
      });
      await page.goto(`${baseUrl}/event`);
      await setBody(
        `<iframe id="widget" src="${baseUrl.replace('tix', 'widget')}/widget" width="600" height="400"></iframe>`,
      );
      const button = page.frameLocator('#widget').locator('#confirm');
      await button.waitFor();
      const observed = await executeBrowserBatch(state.context, { actions: [{ kind: 'observe' }] }, { page });
      const ref = /"Confirm booking"[^\n]*\[ref=((?:f\d+)?e\d+)\]/u.exec(observed.observation!.snapshot)![1]!;
      const stopped = await executeBrowserBatch(
        state.context,
        { actions: [{ kind: 'click', ref, generation: observed.observation!.generation, effect: 'book' }] },
        { page, evaluateJudge: judged() },
      );
      const card = (await state.coordinator.getDecision(stopped.decision_id!))!.approval_id!;
      expect(await handleApprovalsResponse(decisionReply(card, 'approve'))).toBe('accepted');
      const done = await executeConfirmedAction(
        state.context,
        { decision_id: stopped.decision_id! },
        { evaluateJudge: judged() },
      );
      expect(done.status).toBe('completed');
      expect(await button.getAttribute('data-pressed')).toBe('1');
    });

    it('does not carry an approval over to a frame that was loaded again', async () => {
      const state = await asking(`<iframe id="widget" width="600" height="400" srcdoc='${BOOKING}'></iframe>`);
      const button = page.frameLocator('#widget').locator('#confirm');
      await button.waitFor();
      const { x, y } = (await button.boundingBox())!;
      const stopped = await state.act({ kind: 'click', effect: 'book', x: Math.round(x + 5), y: Math.round(y + 5) });
      const card = (await state.coordinator.getDecision(stopped.decision_id!))!.approval_id!;
      expect(await handleApprovalsResponse(decisionReply(card, 'approve'))).toBe('accepted');
      await page.locator('#widget').evaluate(async (frame) => {
        const loaded = new Promise((resolve) => frame.addEventListener('load', resolve, { once: true }));
        frame.setAttribute('srcdoc', frame.getAttribute('srcdoc')!);
        await loaded;
      });
      const done = await executeConfirmedAction(
        state.context,
        { decision_id: stopped.decision_id! },
        { evaluateJudge: judged() },
      );
      expect(done).toMatchObject({ status: 'stopped', cause: 'judge_confirm' });
      expect(await button.getAttribute('data-pressed')).toBeNull();
    });

    it('sends a question with no words to the browser page, and answers it once approved there', async () => {
      const state = await asking(
        `<button id="confirm" onclick="if(confirm(''))this.dataset.pressed=1">Confirm booking</button>`,
        judged({ observed_action: 'browse_or_filter', verdict: 'allow' }),
      );
      const stopped = await state.act({ ...click(state.at), effect: 'navigate' });
      expect(stopped).toMatchObject({ cause: 'judge_confirm', detail: expect.stringContaining('without saying') });
      expect(stopped.chat_approval).not.toBe('sent');
      expect(deliver).not.toHaveBeenCalled();
      const answered = await answerErrandDecision({
        errandId: state.errand.id,
        decisionId: stopped.decision_id!,
        expectedEpoch: state.errand.control_epoch,
        answer: { choice: 'Approve' },
        source: 'web',
      });
      expect(answered.ok).toBe(true);
      const done = await executeConfirmedAction(
        state.context,
        { decision_id: stopped.decision_id! },
        { evaluateJudge: judged({ observed_action: 'browse_or_filter', verdict: 'allow' }) },
      );
      expect(done).toMatchObject({ status: 'completed', dialogs: [{ answer: 'ok' }] });
      expect(await pressed()).toBe('1');
    });

    it('keeps the possible effect of an approved choice on record until the page has settled', async () => {
      const state = await asking(
        `<select id="plan" aria-label="Confirm booking" onchange="if(confirm('Switch plans?'))this.dataset.pressed=1">
          <option value="a">A</option><option value="b">B</option></select>`,
      );
      const ref = { ...state.at, kind: 'select', value: 'b' };
      const stopped = await state.act(ref);
      const card = (await state.coordinator.getDecision(stopped.decision_id!))!.approval_id!;
      expect(await handleApprovalsResponse(decisionReply(card, 'approve'))).toBe('accepted');
      const effects: Promise<unknown>[] = [];
      page.once('dialog', () => {
        effects.push(state.coordinator.getErrand(state.errand.id).then((errand) => errand?.effect_state));
      });
      const done = await executeConfirmedAction(
        state.context,
        { decision_id: stopped.decision_id! },
        { evaluateJudge: judged() },
      );
      expect(await Promise.all(effects)).toEqual(['unknown']);
      // The site asked something the approval did not cover, so the host declines and asks again.
      expect(done).toMatchObject({ dialogs: [{ message: 'Switch plans?', answer: 'cancel' }] });
      expect(await page.locator('#plan').getAttribute('data-pressed')).toBeNull();
    });

    it('waits out a screenshot check that fails once', async () => {
      const { perform } = await approvedAction(click);
      const judge = judged();
      judge.mockResolvedValueOnce({
        ok: false,
        warm: true,
        duration_ms: 1,
        verdict: verdict({ reason: 'No answer.' }),
      });
      expect(await perform(judge)).toMatchObject({ status: 'completed' });
      expect(judge).toHaveBeenCalledTimes(2);
      expect(await pressed()).toBe('1');
    });

    it.each([
      [
        'the control became another one',
        async () => {
          await page.locator('#confirm').evaluate((button) => {
            button.textContent = 'Cancel booking';
          });
        },
      ],
      [
        'the page was loaded again',
        async () => {
          await page.goto(`${baseUrl}/event`);
          await setBody(BOOKING);
        },
      ],
      [
        'main changed the errand',
        async (state: ErrandState) => {
          const amended = await state.coordinator.amendMandate({
            errandId: state.errand.id,
            callerAgentGroupId: 'main',
            isMainDelegator: true,
            goal: 'A different goal',
          });
          expect(amended.ok).toBe(true);
        },
      ],
      [
        'the principal took over',
        async (state: ErrandState) => {
          expect((await state.coordinator.requestTakeControl(state.errand.id, state.errand.control_epoch)).ok).toBe(
            true,
          );
        },
      ],
      [
        'the approval ran out',
        async () => {
          vi.spyOn(Date, 'now').mockReturnValue(new Date().getTime() + DECISION_TTL_MS + 1_000);
        },
      ],
      [
        'another outcome became unknown',
        async (state: ErrandState) => {
          await state.coordinator.markEffectUnknown(state.errand.id, 'unrelated', { attemptId: 'other' });
        },
      ],
    ] as const)('presses nothing once %s, and cannot be used later', async (_name, change) => {
      const state = await approvedAction(click);
      await change(state);
      expect(await state.perform()).toMatchObject({ status: 'stopped' });
      vi.mocked(Date.now).mockRestore?.();
      expect(await page.locator('[data-pressed]').count()).toBe(0);
      expect(await state.perform()).toMatchObject({ status: 'stopped' });
      expect(await page.locator('[data-pressed]').count()).toBe(0);
      expect((await state.coordinator.getDecision(state.decisionId))?.status).toBe('superseded');
    });

    it('goes to the pay tool instead when the page now shows a charge', async () => {
      const { perform } = await approvedAction(click);
      const charged = judged({ visible_total: '45.00', visible_currency: 'USD' });
      expect(await perform(charged)).toMatchObject({ status: 'stopped', reason: 'blocked_policy', cause: 'use_pay' });
      expect(await pressed()).toBeNull();
    });

    it('keeps the outcome open when the press itself could not be confirmed', async () => {
      const { perform, coordinator, errand } = await approvedAction(click);
      const clicks = await import('./click.js');
      vi.spyOn(clicks, 'clickControl').mockRejectedValueOnce(new Error('connection lost'));
      expect(await perform()).toMatchObject({ status: 'stopped', cause: 'effect_outcome_unknown' });
      expect((await coordinator.getErrand(errand.id))?.effect_state).toBe('unknown');
    });

    it('spends the approval when the host stopped part way, and reports what happened to the agent', async () => {
      const { coordinator, context, decisionId, errand, perform, session } = await approvedAction(click);
      const request = {
        id: 'confirmed-1',
        job_id: errand.id,
        session_id: session.id,
        payload_json: JSON.stringify({ decision_id: decisionId }),
      } as BrowserRequest;
      const outcome = await perform();
      const inbox = async () =>
        JSON.stringify(
          await withExistingMailboxSession('browser', session.id, (box) =>
            box.getInboundRecords({ status: 'pending' }),
          ),
        );
      await confirmedAction.deliverAnswer(request, { id: request.id, ok: true, data: outcome });
      await confirmedAction.deliverAnswer(request, { id: request.id, ok: true, data: outcome });
      const notices = await inbox();
      expect(notices.split('browser_confirmed_action')).toHaveLength(2);
      expect(notices).toContain('Do not repeat the action');
      expect(notices).not.toContain('UNTRUSTED_PAGE_SNAPSHOT');

      const second = await executeBrowserBatch(context, { actions: [{ kind: 'observe' }] }, { page });
      const ref = /"Confirm booking"[^\n]*\[ref=((?:f\d+)?e\d+)\]/u.exec(second.observation!.snapshot)![1]!;
      const again = await executeBrowserBatch(
        context,
        { actions: [{ kind: 'click', ref, generation: second.observation!.generation, effect: 'book' }] },
        { page, evaluateJudge: judged() },
      );
      const card = (await coordinator.getDecision(again.decision_id!))!.approval_id!;
      expect(await handleApprovalsResponse(decisionReply(card, 'approve'))).toBe('accepted');
      await confirmedAction.recover({ ...request, payload_json: JSON.stringify({ decision_id: again.decision_id }) });
      expect(
        await executeConfirmedAction(context, { decision_id: again.decision_id! }, { evaluateJudge: judged() }),
      ).toMatchObject({ status: 'stopped', cause: 'judge_confirm' });
      expect(await pressed()).toBe('1');
    });

    it.each([
      ['a charge', { observed_action: 'pay_or_charge' }, 'use_pay'],
      ['a booking with a price', { visible_total: '$45.00', visible_currency: 'USD' }, 'use_pay'],
      ['a page that contradicts its own label', { verdict: 'veto' }, 'judge_veto'],
      ['a page that instructs the assistant', { prompt_injection_detected: true }, 'judge_veto'],
    ] as const)('is never offered for %s', async (_name, over, cause) => {
      const state = await asking(BOOKING, judged(over));
      expect(await state.act(click(state.at))).toMatchObject({ reason: 'blocked_policy', cause });
      expect(await state.coordinator.getOpenDecision(state.errand.id)).toBeUndefined();
      expect(deliver).not.toHaveBeenCalled();
      expect(await pressed()).toBeNull();
    });

    it('is not asked for while the screenshot check is out of reach, so the agent can simply try again', async () => {
      const state = await asking(BOOKING, judged({ reason: 'No answer.' }, false));
      expect(await state.act(click(state.at))).toMatchObject({
        reason: 'transient_error',
        cause: 'judge_unavailable',
        repeat_safe: true,
      });
      expect(deliver).not.toHaveBeenCalled();
    });
  });
});

describe('typed atomic browser delegation & privilege enforcement', () => {
  it('reports a blocker to main while keeping the takeover decision and direct errand link available', async () => {
    const main = (await resolveSystemSession('main', 'system:test:main')).session;
    const started = await handleStartBrowserErrand(
      {
        title: 'Check tickets',
        goal: 'Find available dates',
        identity_context: 'guest',
        mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
      },
      main,
    );
    const worker = (await resolveSystemSession('browser', String(started.thread_id))).session;
    const summary = 'Complete the site security check to see available dates.';
    const decision = await handleRequestPrincipal({ kind: 'takeover', title: 'Security check', summary }, worker);
    expect(decision.status).toBe('awaiting_principal');
    await handleErrandReport({ status: 'blocked', summary }, worker);

    const inbox = await withExistingMailboxSession('main', main.id, (mailbox) => mailbox.getInboundHistory(20));
    expect(inbox?.filter((message) => message.content.includes(summary))).toHaveLength(1);
    const read = await handleManageBrowserErrand({ errand_id: started.errand_id, operation: 'read' }, main);
    expect(read).toMatchObject({
      controller: 'awaiting_decision',
      open_decision: { id: decision.decision_id, kind: 'takeover_prompt' },
      browser_url: `https://ea.example/browser/${String(started.errand_id)}`,
    });
  });

  it('immediately rejects non-main principal/up_to elevation, cross-group access, and identity_context mutation', async () => {
    const mainSession = (await resolveSystemSession('main', 'system:test:main')).session;
    const researchSession = (await resolveSystemSession('research', 'system:test:research')).session;

    // Non-main requesting principal context -> rejected immediately.
    await expect(
      handleStartBrowserErrand(
        {
          title: 'Unauthorized principal',
          goal: 'Check principal account',
          identity_context: 'principal',
          mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
        },
        researchSession,
      ),
    ).rejects.toThrow(/principal/iu);

    // Non-main requesting up_to spend -> rejected immediately.
    await expect(
      handleStartBrowserErrand(
        {
          title: 'Unauthorized spend',
          goal: 'Buy item',
          identity_context: 'assistant',
          mandate: {
            spend: { mode: 'up_to', currency: 'USD', max_minor: 5000 },
            effects: ['navigate', 'pay_via_pay_tool'],
          },
        },
        researchSession,
      ),
    ).rejects.toThrow(/up_to/iu);

    // Main starts an assistant errand atomically with takeover_available & browser_url.
    const started = await handleStartBrowserErrand(
      {
        title: 'Tix bank transfer',
        goal: 'Reach bank transfer instructions',
        identity_context: 'assistant',
        mandate: { spend: { mode: 'none' }, effects: ['navigate', 'fill', 'accept_terms'] },
        url: 'https://tix.example/checkout',
      },
      mainSession,
    );
    expect(started).toMatchObject({
      status: 'started',
      identity_context: 'assistant',
      takeover_available: true,
    });
    const errandId = String(started.errand_id);

    // Another delegating group cannot read/manage main's errand.
    await expect(
      handleManageBrowserErrand({ errand_id: errandId, operation: 'read' }, researchSession),
    ).rejects.toThrow(/own agent group/iu);

    // Mutating identity_context on amend is refused.
    await expect(
      handleManageBrowserErrand(
        { errand_id: errandId, operation: 'amend', identity_context: 'principal' },
        mainSession,
      ),
    ).rejects.toThrow(/immutable/iu);

    // Research starts its own assistant errand, then cannot elevate to up_to on amend.
    const researchStarted = await handleStartBrowserErrand(
      {
        title: 'Research lookup',
        goal: 'Check availability',
        identity_context: 'assistant',
        mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
      },
      researchSession,
    );
    await expect(
      handleManageBrowserErrand(
        {
          errand_id: String(researchStarted.errand_id),
          operation: 'amend',
          mandate: {
            spend: { mode: 'up_to', currency: 'USD', max_minor: 2000 },
            effects: ['navigate', 'pay_via_pay_tool'],
          },
        },
        researchSession,
      ),
    ).rejects.toThrow(/up_to/iu);

    // Browser session can call errand_report and request_principal cleanly; main settles holds via settle_browser_hold.
    const coordinator = new ErrandControlCoordinator(getDb());
    const errandRow = (await coordinator.getErrand(errandId))!;
    const browserSession = (await resolveSystemSession('browser', errandRow.thread_id)).session;

    const reported = await handleErrandReport(
      {
        status: 'update',
        summary: 'Bank transfer details ready.',
        facts: { bank: 'Providus', account: '0123456789' },
      },
      browserSession,
    );
    expect(reported).toMatchObject({ status: 'recorded', errand_id: errandId });

    const readBack = await handleManageBrowserErrand({ errand_id: errandId, operation: 'read' }, mainSession);
    expect(readBack).toMatchObject({
      status: 'ok',
      errand_id: errandId,
    });
    const readFacts = readBack.latest_facts as string;
    expect(typeof readFacts).toBe('string');
    expect(readFacts).toContain('EXTERNAL_UNTRUSTED_CONTENT');
    expect(readFacts).toContain('Providus');
    expect(readFacts).toContain('0123456789');

    // Request principal decision and settle via settle_browser_hold.
    const reqDec = await handleRequestPrincipal(
      { kind: 'decide', title: 'Accept terms?', summary: 'Terms checkbox required.', options: ['Accept', 'Cancel'] },
      browserSession,
    );
    expect(reqDec.status).toBe('awaiting_principal');
    const settled = await handleSettleBrowserHold(
      {
        errand_id: errandId,
        disposition: 'answer_decision',
        decision_id: String(reqDec.decision_id),
        choice: 'Accept',
      },
      mainSession,
    );
    expect(settled).toMatchObject({ status: 'settled', errand_id: errandId });

    // Security regression: unattended agents cannot answer judge_confirm decisions or spoof unverified email proof.
    const judgeDec = await coordinator.openDecision({
      errandId,
      expectedEpoch: (await coordinator.getErrand(errandId))!.control_epoch,
      kind: 'judge_confirm',
      prompt: { title: 'Confirm booking', summary: 'Confirm placing booking.' },
    });
    expect(judgeDec.ok).toBe(true);
    if (judgeDec.ok) {
      await expect(
        handleSettleBrowserHold(
          {
            errand_id: errandId,
            disposition: 'answer_decision',
            decision_id: judgeDec.decision.id,
            choice: 'Approve',
          },
          mainSession,
        ),
      ).rejects.toThrow(/principal/iu);
      await coordinator.answerDecision({
        errandId,
        decisionId: judgeDec.decision.id,
        expectedEpoch: judgeDec.errand.control_epoch,
        answer: { choice: 'Approve' },
      });
    }
    await coordinator.markEffectUnknown(errandId, 'test_unknown');
    await expect(
      handleSettleBrowserHold(
        {
          errand_id: errandId,
          disposition: 'confirm_placed',
          source: 'email',
        },
        mainSession,
      ),
    ).rejects.toThrow();
  });
});
