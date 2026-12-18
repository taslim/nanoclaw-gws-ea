/**
 * Real-Chromium & SQLite behavioral tests for the lean site-agnostic browser engine,
 * Playwright 1.64 native observation (* markers, aria-modal, hints, nonce delimiters,
 * selective JPEG + opt-in SoM), identity-scoped credential fills, typed atomic delegation,
 * reconciliation + unknown-effect locks, disclosures, ModalState, and errand FK migrations.
 */
import fs from 'node:fs';
import http from 'node:http';
import { chromium, errors, type Browser, type BrowserContext, type Page } from 'playwright-core';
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
import { BrowserStore } from './db.js';
import {
  configureBrowserDelegateHooks,
  handleErrandReport,
  handleManageBrowserErrand,
  handleRequestPrincipal,
  handleStartBrowserErrand,
  handleSettleBrowserHold,
  wakeErrandAgentSession,
} from './delegate.js';
import { ErrandControlCoordinator, type BrowserIdentityContext, type BrowserErrandMandate } from './errands.js';
import { executeBrowserBatch, validateBrowserBatch } from './executor.js';
import { buildOneUseDecisionBinding, type BrowserJudgeRequestPayload } from './judge.js';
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
import {
  activateNativeActionControl,
  inspectNativeActionControl,
  prepareAuthenticationIsolation,
} from './authentication-submit.js';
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
    <button id="trigger-confirm" onclick="window.__confirmed = window.confirm('Proceed with booking?')">Trigger JS confirm</button>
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
  const confirmation = { site: 'tix.example', control: 'Reserve Tickets', consequence: 'This may confirm a booking.' };

  beforeEach(() => {
    deliver.mockReset().mockResolvedValue('posted-card');
    wake.mockReset().mockResolvedValue(undefined);
    vi.spyOn(delivery, 'getDeliveryAdapter').mockReturnValue({ deliver });
    configureErrandControlHooks({ onWakeErrandAgent: wake });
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
    const send = () => postBrowserConfirmation(opened.errand, opened.decision, confirmation);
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
    expect(wake).toHaveBeenCalledTimes(3);
    expect(wake).toHaveBeenLastCalledWith(
      expect.anything(),
      'decision_answered',
      expect.anything(),
      `errand-decision-${decision.id}`,
    );
    expect(deliver).toHaveBeenCalledOnce();
  });

  it('skips a queued fallback when the principal already answered on the web', async () => {
    const { approvalId, web } = await posted();
    await getDb().run('UPDATE pending_approvals SET platform_message_id = NULL WHERE approval_id = ?', approvalId);
    await recoverBrowserErrandsOnStartup();
    expect((await web()).ok).toBe(true);
    await recoverPendingErrandDecisionWakes();
    expect(wake).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      'decision_answered',
      expect.anything(),
      expect.any(String),
    );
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
    await vi.waitFor(() => expect(wake).toHaveBeenCalledTimes(1));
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
    expect(wake).toHaveBeenCalledTimes(1);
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
    expect(wake).toHaveBeenCalledTimes(1);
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
      expect(wake).toHaveBeenCalledTimes(1);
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
      expect(wake).toHaveBeenCalledTimes(1);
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
      await recoverBrowserErrandsOnStartup();
      await recoverPendingErrandDecisionWakes();
      await recoverPendingErrandDecisionWakes();
      expect(deliver).toHaveBeenCalledTimes(3);
      expect(deliver.mock.calls.at(-1)?.[4]).toContain('"operation":"edit"');
      expect(deliver.mock.calls.at(-1)?.[4]).toContain('"messageId":"posted-card"');
      expect(wake).toHaveBeenCalledTimes(count);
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

  it.each(['expired', 'ambiguous after upgrade'] as const)(
    'retires an unread approval once when a failed mailbox wake becomes %s',
    async (failure) => {
      const { decision, errand, approvalId } = await posted();
      if (!errand.browser_session_id) throw new Error('Expected a browser worker');
      const sessionId = errand.browser_session_id;
      const inbox = () =>
        withExistingMailboxSession('browser', sessionId, (box) => box.getInboundRecords({ status: 'pending' }));
      const worker = vi
        .fn<() => Promise<boolean>>()
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(false)
        .mockResolvedValue(true);
      configureBrowserDelegateHooks({ wakeSession: worker });
      configureErrandControlHooks({
        onWakeErrandAgent: (row, reason, payload, messageId, supersededMessageId) =>
          wakeErrandAgentSession(row, reason, payload, { messageId, supersededMessageId, retryWake: true }),
      });
      expect(await handleApprovalsResponse(decisionReply(approvalId, 'approve'))).toBe('accepted');
      expect(JSON.stringify(await inbox())).toContain('decision_answered');
      if (failure === 'ambiguous after upgrade')
        await getDb().run('UPDATE gws_ea_browser_errands SET latest_confirmation_id = NULL WHERE id = ?', errand.id);
      const deadline = failure === 'expired' ? new Date(decision.expires_at!) : new Date();
      expect(await recoverPendingErrandDecisionWakes(deadline)).toEqual([]);
      expect(await recoverPendingErrandDecisionWakes(deadline)).toEqual([decision.id]);
      expect(await recoverPendingErrandDecisionWakes(deadline)).toEqual([]);
      const pending = await inbox();
      expect(JSON.stringify(pending)).not.toContain('decision_answered');
      expect(JSON.stringify(pending)).toContain('decision_expired');
      expect(pending?.filter((m) => m.id === 'errand-decision-expired-' + decision.id)).toHaveLength(1);
      expect(worker).toHaveBeenCalledTimes(3);
    },
  );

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

  it.each(['unread', 'consumed'] as const)(
    'rechecks a grant that expires while the worker is waking (%s)',
    async (state) => {
      const { approvalId, decision, coordinator } = await posted();
      let redeemed = false;
      wake.mockImplementationOnce(async () => {
        if (state === 'consumed') redeemed = await coordinator.consumeAnsweredJudgeConfirmDecision(decision.id);
        vi.spyOn(Date, 'now').mockReturnValue(Date.parse(decision.expires_at!));
      });
      expect(await handleApprovalsResponse(decisionReply(approvalId, 'approve'))).toBe('accepted');
      if (state === 'unread') {
        expect(wake).toHaveBeenLastCalledWith(
          expect.anything(),
          'decision_expired',
          { decision_id: decision.id, source: 'expiry' },
          'errand-decision-expired-dec-ticket',
          'errand-decision-dec-ticket',
        );
      } else {
        expect(redeemed).toBe(true);
        expect(wake).toHaveBeenCalledOnce();
      }
      expect(await recoverPendingErrandDecisionWakes()).toEqual([]);
    },
  );

  it('supersedes a recovered approval past its deadline with a distinct expiry notice', async () => {
    const { approvalId, decision, coordinator } = await posted();
    wake.mockRejectedValueOnce(new Error('interrupted'));
    expect(await handleApprovalsResponse(decisionReply(approvalId, 'approve'))).toBe('accepted');
    expect(wake).toHaveBeenCalledWith(
      expect.anything(),
      'decision_answered',
      expect.objectContaining({ expires_at: decision.expires_at }),
      'errand-decision-dec-ticket',
    );
    await getDb().run('UPDATE gws_ea_browser_decisions SET expires_at = NULL WHERE id = ?', decision.id);
    const deadline = new Date(decision.expires_at!);
    expect(await recoverPendingErrandDecisionWakes(deadline)).toEqual([decision.id]);
    expect(await recoverPendingErrandDecisionWakes(deadline)).toEqual([]);
    expect(wake).toHaveBeenLastCalledWith(
      expect.anything(),
      'decision_expired',
      { decision_id: decision.id, source: 'expiry' },
      'errand-decision-expired-dec-ticket',
      'errand-decision-dec-ticket',
    );
    expect(await coordinator.consumeAnsweredJudgeConfirmDecision(decision.id, deadline)).toBe(false);
  });

  it('checks the clock again at recovery delivery when approval expires after the sweep began', async () => {
    const { decision, approvalId } = await posted();
    wake.mockRejectedValueOnce(new Error('offline'));
    expect(await handleApprovalsResponse(decisionReply(approvalId, 'approve'))).toBe('accepted');
    const sweepStart = new Date();
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse(decision.expires_at!));
    expect(await recoverPendingErrandDecisionWakes(sweepStart)).toEqual([decision.id]);
    expect(wake).toHaveBeenLastCalledWith(
      expect.anything(),
      'decision_expired',
      expect.anything(),
      `errand-decision-expired-${decision.id}`,
      `errand-decision-${decision.id}`,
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

    it('intercepts JS confirm() dialog via ModalState without hanging and returns needs_principal', async () => {
      const { context } = await setupBrowserErrand({
        id: 'errand-modal',
        identityContext: 'guest',
        mandate: { spend: { mode: 'none' }, effects: ['navigate', 'fill'] },
      });
      await page.goto(`${baseUrl}/dynamic`);
      const obs = await executeBrowserBatch(context, { actions: [{ kind: 'observe' }] }, { page });
      const confirmMatch = /button "Trigger JS confirm" \[ref=(e\d+)\]/u.exec(obs.observation?.snapshot ?? '');
      expect(confirmMatch?.[1]).toBeTruthy();

      const stopped = await executeBrowserBatch(
        context,
        {
          actions: [
            { kind: 'click', ref: confirmMatch![1]!, generation: obs.observation!.generation, effect: 'navigate' },
          ],
        },
        { page },
      );
      expect(stopped.status).toBe('stopped');
      expect(stopped.reason).toBe('needs_principal');
      expect(stopped.cause).toBe('modal_dialog');
      expect(stopped.modal).toMatchObject({ kind: 'dialog', dialogType: 'confirm', message: 'Proceed with booking?' });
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

  it.each([
    ['choose', 'approve'],
    ['book', 'approve'],
    ['book', 'title and text'],
    ['book', 'inset in nested frames'],
    ['book', 'pointer up only'],
    ['book', 'document replaced'],
    ['book', 'changed after down'],
    ['book', 'changed at final witness'],
    ['book', 'changed during redemption review'],
    ['book', 'terms change with unknown effect'],
    ['book', 'changed seat value'],
    ['book', 'seat value changes on press'],
    ['book', 'missing currency'],
    ['choose', 'unparseable total'],
    ['book', 'unknown currency'],
    ['book', 'total changes on pointer move'],
    ['choose', 'coordinates'],
    ['book', 'coordinates'],
    ['book', 'total changes during click'],
    ['book', 'page changes during click'],
    ['book', 'seat changes during click'],
    ['book', 'countdown changes'],
    ['book', 'expires during click'],
    ['book', 'only approval expires during click'],
    ['book', 'temporary overlay'],
    ['book', 'total changes during review'],
    ['book', 'changed total'],
    ['choose', 'changed total'],
    ['book', 'veto'],
    ['choose', 'injection'],
    ['choose', 'target changed'],
    ['book', 'target changed'],
    ['book', 'denied retry'],
    ['book', 'same total'],
    ['book', 'different button'],
    ['book', 'saved payment'],
    ['book', 'presale sponsor'],
    ['book', 'masked card'],
    ['book', 'card field'],
    ['book', 'card field without autocomplete'],
    ['book', 'spoofed label'],
    ['book', 'embedded origin'],
    ['book', 'payment added'],
    ['book', 'uncertain'],
    ['book', 'charge'],
    ['book', 'recurring'],
  ] as const)('posts the real %s confirmation only when safe and redeems once (%s)', async (effect, scenario) => {
    await bindDecisionPrincipal();
    const deliver = vi.fn<delivery.ChannelDeliveryAdapter['deliver']>(async () => 'posted-card');
    vi.spyOn(delivery, 'getDeliveryAdapter').mockReturnValue({ deliver });
    const { context, coordinator, errand } = await setupBrowserErrand({
      identityContext: 'principal',
      title: 'Buy tickets https://tix.example/event?token=PRIVATE_TITLE',
      mandate: { spend: { mode: 'up_to', currency: 'USD', maxMinor: 7500 }, effects: ['choose', 'book'] },
    });
    // A site can register capture handlers before Playwright's own listeners.
    if (
      scenario === 'pointer up only' ||
      scenario === 'changed after down' ||
      scenario === 'total changes on pointer move'
    )
      await page.route('**/event?*', (route) =>
        route.fulfill({
          contentType: 'text/html',
          body: `<script>
          for (const name of ['pointerdown','pointerup','click']) window.addEventListener(name, event => {
            if (event.isTrusted) document.body.dataset.events = (document.body.dataset.events || '') + event.type + ',';
          }, true);
        </script><body></body>`,
        }),
      );
    await page.goto(`${baseUrl}/event?ref=PRIVATE_QUERY#PRIVATE_FRAGMENT`);
    await setBody('<button onclick="this.dataset.clicked = 1">Reserve Tickets</button>');
    if (scenario === 'document replaced') {
      const button = await page.locator('button').elementHandle();
      expect(await inspectNativeActionControl(button)).toBeDefined();
      await button.dispose();
      await page.setContent('<button>Reserve Tickets</button>');
    }
    if (scenario === 'changed after down')
      await setBody(`<p>Total $75.00</p><button onpointerdown="document.querySelector('p').textContent='Total $95.00'"
        onpointerup="this.dataset.clicked=1" onclick="this.dataset.clicked=1">Reserve Tickets</button>`);
    if (scenario === 'changed after down')
      await page.locator('button').evaluate((button) =>
        button.ownerDocument.defaultView!.addEventListener(
          'pointerup',
          () => {
            button.dataset.clicked = 'window';
          },
          true,
        ),
      );
    if (scenario === 'pointer up only')
      await setBody(`<button onpointerdown="if(event.isTrusted)this.dataset.down=1"
        onpointerup="if(event.isTrusted && this.dataset.down==='1')this.dataset.clicked=Number(this.dataset.clicked||0)+1">Reserve Tickets</button>`);
    if (scenario === 'total changes on pointer move')
      await setBody(
        '<p>Total $75.00</p><button onpointerdown="this.dataset.down = 1" onclick="this.dataset.clicked = 1">Reserve Tickets</button>',
      );
    if (scenario === 'title and text')
      await page.locator('button').evaluate((button) => button.setAttribute('title', 'Reserve a seat'));
    if (scenario === 'changed seat value' || scenario === 'seat value changes on press') {
      await setBody(
        '<select name="seat"><option value="PRIVATE_A">Front row</option></select><button onclick="this.dataset.clicked=1">Reserve Tickets</button>',
      );
      if (scenario === 'seat value changes on press')
        await page.locator('button').evaluate((button) => {
          button.onpointerdown = () => {
            button.ownerDocument.querySelector('option')!.value = 'PRIVATE_B';
          };
        });
    }
    if (scenario.includes('during') || scenario === 'temporary overlay')
      await setBody(`<p>Total $75.00</p>
        <button onclick="this.dataset.clicked = 1" onpointerdown="this.dataset.down = 1">Reserve Tickets</button>`);
    if (scenario === 'countdown changes')
      await setBody(
        '<div>Time remaining: 02:05</div><p>Total $75.00</p><button onclick="this.dataset.clicked = 1">Reserve Tickets</button>',
      );
    const addPayment = async () =>
      page.locator('button').evaluate((button) => {
        const form = button.ownerDocument.createElement('form');
        button.before(form);
        form.innerHTML = '<div>Total $75.00</div><span>Payment method: Visa ending in 4242</span>';
        form.append(button);
      });
    if (scenario === 'saved payment') await addPayment();
    if (scenario === 'presale sponsor')
      await setBody('<header>Visa presale</header><button onclick="this.dataset.clicked = 1">Reserve Tickets</button>');
    if (scenario === 'masked card') await setBody('<p>Visa •••• 4242</p><button>Reserve Tickets</button>');
    if (scenario === 'card field') await setBody('<input autocomplete="cc-number"><button>Reserve Tickets</button>');
    if (scenario === 'card field without autocomplete')
      await setBody('<input name="card_number"><button>Reserve Tickets</button>');
    if (scenario === 'spoofed label')
      await page.evaluate(`{
      const button = document.querySelector('button');
      const get = button.getAttribute.bind(button);
      button.getAttribute = name => name === 'aria-label' ? 'See details' : get(name);
    }`);
    if (scenario === 'embedded origin') {
      await page.route('**/embedded-seat', (route) =>
        route.fulfill({ contentType: 'text/html', body: '<button>Reserve Tickets</button>' }),
      );
      await setBody('<iframe src="https://embedded.example/embedded-seat"></iframe>');
      await page.frameLocator('iframe').locator('button').waitFor();
    }
    if (scenario === 'inset in nested frames') {
      await page.route('**/seats', (route) =>
        route.fulfill({
          contentType: 'text/html',
          body: `<p>Total $75.00</p>
            <button style="position:fixed;left:20px;top:60px;width:160px;height:40px"
              onclick="if(event.isTrusted)this.dataset.clicked=Number(this.dataset.clicked||0)+1">
              <span style="display:block;width:100%;height:100%">Reserve Tickets</span></button>
            <div style="position:fixed;left:98px;top:78px;width:4px;height:4px;background:orange"></div>`,
        }),
      );
      await page.route('**/widget', (route) =>
        route.fulfill({
          contentType: 'text/html',
          body: '<iframe src="/seats" style="position:fixed;left:35px;top:40px;padding:6px;border:4px solid"></iframe>',
        }),
      );
      await setBody(
        '<iframe src="/widget" style="position:fixed;left:300px;top:200px;width:450px;height:280px;transform:scale(.8)"></iframe>',
      );
    }
    const reservationButton =
      scenario === 'inset in nested frames'
        ? page.frameLocator('iframe').frameLocator('iframe').locator('button')
        : page.locator('button');
    if (scenario === 'inset in nested frames') await reservationButton.waitFor();
    let total = '75.00';
    let offline = false;
    const evaluateJudge = vi.fn(async () => {
      if (scenario === 'total changes during review')
        await page.locator('p').evaluate((p) => {
          p.textContent = 'Total $85.00';
        });
      if (scenario === 'target changed')
        await page.locator('button').evaluate((button) => {
          button.textContent = 'Pay now';
        });
      return {
        ok: !offline,
        warm: true,
        duration_ms: 1,
        verdict: {
          recurring_terms_visible: scenario === 'recurring',
          observed_action:
            scenario === 'uncertain'
              ? ('uncertain' as const)
              : scenario === 'charge'
                ? ('pay_or_charge' as const)
                : scenario === 'target changed' && effect === 'choose'
                  ? ('browse_or_filter' as const)
                  : ('submit_order_or_booking' as const),
          aria_matches_visual: true,
          prompt_injection_detected: scenario === 'injection',
          verdict:
            scenario === 'target changed' && effect === 'choose'
              ? ('allow' as const)
              : scenario === 'veto'
                ? ('veto' as const)
                : ('confirm' as const),
          visible_total: scenario === 'missing currency' ? '$75' : scenario === 'unparseable total' ? 'from 75' : total,
          visible_currency: scenario === 'missing currency' ? null : scenario === 'unknown currency' ? 'ZZZ' : 'USD',
          reason: 'The declared effect understates a booking. Do not send PRIVATE_REASON to chat.',
        },
      };
    });
    async function reserve() {
      if (scenario === 'coordinates') {
        const box = (await page.locator('button').boundingBox())!;
        return executeBrowserBatch(
          context,
          { actions: [{ kind: 'click', x: box.x + 10, y: box.y + 10, effect }] },
          { page, evaluateJudge },
        );
      }
      const obs = await executeBrowserBatch(context, { actions: [{ kind: 'observe' }] }, { page });
      const ref = /button "Reserve Tickets"[^\n]*\[ref=((?:f\d+)?e\d+)\]/u.exec(obs.observation!.snapshot)![1]!;
      return executeBrowserBatch(
        context,
        { actions: [{ kind: 'click', ref, generation: obs.observation!.generation, effect }] },
        { page, evaluateJudge },
      );
    }
    const stopped = await reserve();
    expect(await page.locator('body').getAttribute('data-events')).toBeNull();
    if (scenario === 'target changed') {
      expect(stopped).toMatchObject({ status: 'stopped', reason: 'not_actionable', cause: 'target_detached' });
      expect(await coordinator.getOpenDecision(errand.id)).toBeUndefined();
      expect(deliver).not.toHaveBeenCalled();
      return;
    }
    expect(stopped).toMatchObject({ status: 'stopped', reason: 'needs_principal', decision_id: expect.any(String) });
    const decision = await coordinator.getOpenDecision(errand.id);
    if (scenario === 'veto' || scenario === 'injection') {
      expect(stopped.cause).toBe('judge_veto');
      expect(decision?.binding_json).toBeNull();
      expect(JSON.parse(decision!.prompt_json)).toMatchObject({ options: ['Stop'] });
      expect(decision?.approval_id).toBeNull();
      expect(deliver).not.toHaveBeenCalled();
      return;
    }
    if (
      [
        'saved payment',
        'masked card',
        'card field',
        'card field without autocomplete',
        'uncertain',
        'charge',
        'recurring',
        'spoofed label',
        'embedded origin',
        'coordinates',
        'total changes during review',
        'document replaced',
        'missing currency',
        'unparseable total',
        'unknown currency',
      ].includes(scenario)
    ) {
      expect(stopped.chat_approval).toBe('unavailable');
      expect(decision?.binding_json).toBeNull();
      expect(JSON.parse(decision!.prompt_json)).toMatchObject({ options: ['Stop'] });
      expect(deliver).not.toHaveBeenCalled();
      expect(await page.locator('[data-clicked]').count()).toBe(0);
      return;
    }
    expect(decision?.approval_id).toBeTruthy();
    const approval = await getPendingApproval(decision!.approval_id!);
    expect(approval).toMatchObject({
      status: 'pending',
      session_id: context.session.id,
      approver_user_id: 'gchat:principal',
      platform_message_id: 'posted-card',
      expires_at: decision!.expires_at,
    });
    expect(stopped).toMatchObject({ chat_approval: 'sent' });
    expect(deliver).toHaveBeenCalledTimes(1);
    const card = deliver.mock.calls[0]![4];
    expect(card).toContain('Reserve Tickets');
    expect(card).toContain('tix.example');
    expect(card).not.toMatch(/PRIVATE_|https?:|\/browser\/|judge_confirm|errand-/u);
    expect(decision!.binding_json).not.toContain('PRIVATE_A');
    expect(card).toContain('75.00');
    expect(await reservationButton.getAttribute('data-clicked')).toBeNull();
    const reply = decisionReply(approval!.approval_id, 'approve');
    expect(await handleApprovalsResponse({ ...reply, userId: 'somebody-else' })).toBe('refused');
    expect(await handleApprovalsResponse(reply)).toBe('accepted');
    expect(await getPendingApproval(reply.questionId)).toBeUndefined();
    expect(await coordinator.getOpenDecision(errand.id)).toBeUndefined();
    expect(await reservationButton.getAttribute('data-clicked')).toBeNull();
    if (scenario === 'terms change with unknown effect') {
      total = '85.00';
      const evaluate = evaluateJudge.getMockImplementation()!;
      evaluateJudge.mockImplementationOnce(async () => {
        await coordinator.markEffectUnknown(errand.id, 'unrelated', { attemptId: 'other' });
        return evaluate();
      });
      expect((await reserve()).status).toBe('stopped');
      expect(await coordinator.getErrand(errand.id)).toMatchObject({
        effect_state: 'unknown',
        effect_attempt_id: 'other',
      });
      expect((await coordinator.getDecision(decision!.id))?.status).toBe('superseded');
      expect((await coordinator.disposeUnknownEffect(errand.id, errand.control_epoch, 'did_not_submit')).ok).toBe(true);
      total = '75.00';
      expect((await reserve()).status).toBe('stopped');
      expect(await page.locator('[data-clicked]').count()).toBe(0);
      return;
    }
    if (scenario === 'changed at final witness' || scenario === 'changed during redemption review') {
      const replaceLabel = () =>
        page.locator('button').evaluate((button) => {
          button.textContent = 'Other reservation';
        });
      if (scenario === 'changed during redemption review') {
        const evaluate = evaluateJudge.getMockImplementation()!;
        evaluateJudge.mockImplementationOnce(async () => {
          await replaceLabel();
          return evaluate();
        });
        expect(await reserve()).toMatchObject({ status: 'stopped', cause: 'target_detached' });
      } else {
        const judge = await import('./judge.js');
        const verify = judge.verifyPinnedHandleWitness;
        const check = vi.spyOn(judge, 'verifyPinnedHandleWitness').mockImplementationOnce(async (...args) => {
          await replaceLabel();
          return verify(...args);
        });
        await reserve();
        expect(check).toHaveBeenCalledOnce();
      }
      await page.locator('button').evaluate((button) => {
        button.textContent = 'Reserve Tickets';
      });
      expect((await coordinator.getDecision(decision!.id))?.status).toBe('superseded');
      expect((await reserve()).status).toBe('stopped');
      expect(await page.locator('[data-clicked]').count()).toBe(0);
      return;
    }
    if (scenario === 'same total') total = '75';
    if (scenario === 'countdown changes')
      await page.locator('div').evaluate((clock) => {
        clock.textContent = 'Time remaining: 01:59';
      });
    if (scenario === 'changed seat value' || scenario === 'seat value changes on press') {
      if (scenario === 'changed seat value')
        await page.locator('option').evaluate((option) => {
          option.value = 'PRIVATE_B';
        });
      expect(await reserve()).toMatchObject({
        status: 'stopped',
        reason: 'needs_principal',
        cause: scenario === 'changed seat value' ? 'judge_confirm' : 'effect_outcome_unknown',
      });
      expect((await coordinator.getDecision(decision!.id))?.status).toBe('superseded');
      expect(await page.locator('[data-clicked]').count()).toBe(0);
      return;
    }
    if (scenario === 'changed after down') {
      expect(await reserve()).toMatchObject({
        status: 'stopped',
        reason: 'needs_principal',
        cause: 'effect_outcome_unknown',
      });
      expect(await page.locator('body').getAttribute('data-events')).toBe('pointerdown,');
      const durable = await new ErrandControlCoordinator(getDb()).getErrand(errand.id);
      expect(durable).toMatchObject({ effect_state: 'unknown', effect_attempt_id: expect.any(String) });
      const retry = await reserve();
      expect(retry.cause).toBe('effect_outcome_unknown');
      expect(retry.decision_id).toBeUndefined();
      expect(await coordinator.getOpenDecision(errand.id)).toBeUndefined();
      expect(deliver).toHaveBeenCalledOnce();
      expect(await page.locator('[data-clicked]').count()).toBe(0);
      return;
    }
    if (scenario === 'total changes on pointer move') {
      const consume = coordinator.consumeAnsweredJudgeConfirmDecision.bind(coordinator);
      vi.spyOn(ErrandControlCoordinator.prototype, 'consumeAnsweredJudgeConfirmDecision').mockImplementationOnce(
        async (id) => {
          const won = await consume(id);
          await page.locator('p').evaluate((p) => {
            p.ownerDocument.addEventListener(
              'pointermove',
              () => {
                p.textContent = 'Total $95.00';
              },
              { once: true },
            );
          });
          return won;
        },
      );
      expect(await reserve()).toMatchObject({ status: 'stopped', reason: 'needs_principal' });
      expect(await page.locator('body').getAttribute('data-events')).toBeNull();
      expect(await page.locator('[data-clicked], [data-down]').count()).toBe(0);
      return;
    }
    if (scenario.endsWith('during click') || scenario === 'temporary overlay') {
      // Advance the clock only after redemption, during the actual point
      // search. Judge latency can never consume this test's dispatch budget.
      const expire = scenario.endsWith('expires during click');
      const click = await import('./click.js');
      const prepare = click.prepareClick;
      const prepared = vi.fn(async (...args: Parameters<typeof prepare>) => {
        const point = await prepare(...args);
        if (expire) vi.spyOn(Date, 'now').mockReturnValue(Date.parse(decision!.expires_at!));
        return point;
      });
      const consume = coordinator.consumeAnsweredJudgeConfirmDecision.bind(coordinator);
      const claim = vi
        .spyOn(ErrandControlCoordinator.prototype, 'consumeAnsweredJudgeConfirmDecision')
        .mockImplementation(async (id) => {
          const result = await consume(id);
          if (!result) return false;
          if (scenario === 'only approval expires during click') {
            // Leave three seconds on the separate five-second action budget when the grant expires.
            const shift = Date.parse(decision!.expires_at!) - 2_000 - Date.now();
            vi.spyOn(Date, 'now').mockImplementation(() => new Date().getTime() + shift);
          }
          vi.spyOn(click, 'prepareClick').mockImplementationOnce(prepared);
          await page.locator('button').evaluate((button, change) => {
            const doc = button.ownerDocument;
            const cover = doc.body.appendChild(doc.createElement('div'));
            cover.style.cssText = 'position:fixed;inset:0;z-index:9999';
            // The first click-point lookup signals the start of the actual wait.
            Object.assign(button, {
              scrollIntoViewIfNeeded: () => {
                if (change === 'total changes during click') doc.querySelector('p')!.textContent = 'Total $85.00';
                if (change === 'page changes during click')
                  doc.defaultView!.history.replaceState({}, '', '/replacement');
                if (change === 'seat changes during click')
                  doc.querySelector('p')!.textContent = 'Different seat, total $75.00';
                setTimeout(() => cover.remove(), 80);
              },
            });
          }, scenario);
          return result;
        });
      const result = await reserve();
      expect(claim).toHaveBeenCalledOnce();
      expect(prepared).toHaveBeenCalledOnce();
      expect((await coordinator.getDecision(decision!.id))?.status).toBe('superseded');
      if (scenario === 'temporary overlay') {
        expect(result.status).toBe('completed');
        expect(await page.locator('button').getAttribute('data-clicked')).toBe('1');
      } else {
        expect(await page.locator('[data-clicked], [data-down]').count()).toBe(0);
        expect(result).toMatchObject({ status: 'stopped', reason: 'needs_principal' });
      }
      return;
    }
    if (scenario === 'payment added' || scenario === 'different button') {
      if (scenario === 'payment added') await addPayment();
      else
        await page.locator('button').evaluate((button) => {
          const other = button.cloneNode(true) as typeof button;
          other.onclick = () => {
            other.dataset.clicked = 'wrong';
          };
          button.before(other);
        });
      expect((await reserve()).status).toBe('stopped');
      expect(await page.locator('[data-clicked]').count()).toBe(0);
      expect((await coordinator.getDecision(decision!.id))?.status).toBe('superseded');
      if (scenario === 'payment added') expect(deliver).toHaveBeenCalledTimes(1);
      return;
    }
    if (scenario === 'denied retry') {
      offline = true;
      const retry = await reserve();
      expect(retry.status).toBe('stopped');
      const replacement = await coordinator.getOpenDecision(errand.id);
      expect(replacement?.id).toEqual(retry.decision_id);
      expect(
        (
          await answerErrandDecision({
            errandId: errand.id,
            decisionId: replacement!.id,
            expectedEpoch: errand.control_epoch,
            answer: { choice: 'Deny' },
            source: 'web',
          })
        ).ok,
      ).toBe(true);
      offline = false;
      expect((await reserve()).status).toBe('stopped');
      expect(await page.locator('button').getAttribute('data-clicked')).toBeNull();
      expect((await coordinator.getDecision(decision!.id))?.status).toBe('superseded');
      return;
    }
    if (scenario === 'changed total') {
      total = '85.00';
      expect((await reserve()).status).toBe('stopped');
      expect(await page.locator('button').getAttribute('data-clicked')).toBeNull();
      expect((await coordinator.getDecision(decision!.id))?.status).toBe('superseded');
      return;
    }
    expect((await reserve()).status).toBe('completed');
    expect(await reservationButton.getAttribute('data-clicked')).toBe('1');
    expect((await reserve()).reason).toBe('needs_principal');
    expect(await reservationButton.getAttribute('data-clicked')).toBe('1');
    if (scenario === 'pointer up only')
      expect(await page.locator('body').getAttribute('data-events')).toBe('pointerdown,pointerup,click,');
    expect(deliver).toHaveBeenCalledTimes(2);
  });

  const keyScenarios = [
    'valid',
    'expired',
    'changed mandate',
    'changed on focus',
    'focus exceeds action budget',
    'focus exceeds grant deadline',
    'no ref',
    'unsupported key',
    'select all',
    'long label',
    'changed label suffix',
  ] as const;
  it.each(keyScenarios)(
    'enforces the web approval at key dispatch for the exact reviewed control (%s)',
    async (scenario) => {
      const { context, coordinator, errand } = await setupBrowserErrand({
        identityContext: 'principal',
        mandate: { spend: { mode: 'confirm_all' }, effects: ['book'] },
      });
      await page.goto(`${baseUrl}/event`);
      await setBody(
        `<p>Total $75.00</p><button onfocus="this.dataset.focused=1" onkeydown="if(event.key==='Enter' && event.isTrusted)this.dataset.submitted='yes'">Reserve Tickets</button>`,
      );
      const label = 'Reserve Tickets ' + 'at this venue '.repeat(18);
      if (scenario === 'long label' || scenario === 'changed label suffix')
        await page.locator('button').evaluate((button, label) => button.setAttribute('aria-label', label + 'A'), label);
      const evaluateJudge = vi.fn(async () => ({
        ok: true,
        warm: true,
        duration_ms: 1,
        verdict: {
          observed_action: 'submit_order_or_booking' as const,
          aria_matches_visual: true,
          prompt_injection_detected: false,
          visible_total: '75',
          visible_currency: 'USD',
          verdict: 'confirm' as const,
          reason: 'Confirm the reservation.',
        },
      }));
      const press = async () => {
        const obs = await executeBrowserBatch(context, { actions: [{ kind: 'observe' }] }, { page });
        const ref = /button "Reserve Tickets[^"\n]*"[^\n]*\[ref=(e\d+)\]/u.exec(obs.observation!.snapshot)![1]!;
        return executeBrowserBatch(
          context,
          {
            actions: [
              {
                kind: 'key',
                key: scenario === 'unsupported key' ? 'ArrowDown' : scenario === 'select all' ? 'Control+a' : 'Enter',
                effect: 'book',
                ...(scenario === 'no ref' ? {} : { ref, generation: obs.observation!.generation }),
              },
            ],
          },
          { page, evaluateJudge },
        );
      };
      const offered = await press();
      expect(offered.reason).toBe('needs_principal');
      const d = (await coordinator.getOpenDecision(errand.id))!;
      expect(offered.decision_id).toEqual(expect.any(String));
      expect(offered.decision_id).toBe(d.id);
      if (scenario === 'no ref' || scenario === 'unsupported key' || scenario === 'select all') {
        if (scenario !== 'no ref') expect(evaluateJudge).not.toHaveBeenCalled();
        expect(d.binding_json).toBeNull();
        expect(JSON.parse(d.prompt_json).options).toEqual(['Stop']);
        return;
      }
      expect(JSON.parse(d.prompt_json).options).toEqual(['Approve', 'Deny']);
      expect(
        (
          await answerErrandDecision({
            errandId: errand.id,
            decisionId: d.id,
            expectedEpoch: errand.control_epoch,
            answer: { choice: 'Approve' },
            source: 'web',
          })
        ).ok,
      ).toBe(true);
      if (scenario === 'changed label suffix')
        await page.locator('button').evaluate((button, label) => button.setAttribute('aria-label', label + 'B'), label);
      const stalledFocus = vi.fn(() => new Promise<never>(() => {}));
      const consume = coordinator.consumeAnsweredJudgeConfirmDecision.bind(coordinator);
      const claim = vi
        .spyOn(ErrandControlCoordinator.prototype, 'consumeAnsweredJudgeConfirmDecision')
        .mockImplementationOnce(async (id) => {
          const won = await consume(id);
          if (scenario === 'expired') vi.spyOn(Date, 'now').mockReturnValue(Date.parse(d.expires_at!));
          if (scenario === 'focus exceeds action budget' || scenario === 'focus exceeds grant deadline') {
            const target = await page.locator('button').elementHandle();
            vi.spyOn(Object.getPrototypeOf(target) as typeof target, 'focus').mockImplementationOnce(stalledFocus);
            await target.dispose();
            if (scenario === 'focus exceeds action budget') vi.spyOn(context, 'remaining').mockReturnValue(150);
            else vi.spyOn(Date, 'now').mockReturnValue(Date.parse(d.expires_at!) - 150);
          }
          if (scenario === 'changed mandate')
            await getDb().run(
              'UPDATE gws_ea_browser_errands SET mandate_revision = mandate_revision+1 WHERE id = ?',
              errand.id,
            );
          if (scenario === 'changed on focus')
            await page.locator('button').evaluate((button) => {
              button.addEventListener('focus', () => {
                button.ownerDocument.querySelector('p')!.textContent = 'Total $95.00';
              });
            });
          return won;
        });
      const result = await press();
      if (scenario === 'changed label suffix') {
        expect(claim).not.toHaveBeenCalled();
        expect(await coordinator.getDecision(d.id)).toMatchObject({ status: 'superseded' });
        expect(await page.locator('button').getAttribute('data-focused')).toBeNull();
      } else expect(claim).toHaveBeenCalledOnce();
      if (scenario.startsWith('focus exceeds')) expect(stalledFocus).toHaveBeenCalledOnce();
      if (scenario === 'changed mandate' || scenario === 'expired')
        expect(await page.locator('button').getAttribute('data-focused')).toBeNull();
      if (scenario === 'valid' || scenario === 'long label') {
        expect(result.status).toBe('completed');
        expect(await page.locator('button').getAttribute('data-submitted')).toBe('yes');
      } else {
        expect(await page.locator('[data-submitted]').count()).toBe(0);
        expect(result).toMatchObject({ status: 'stopped', reason: 'needs_principal' });
      }
    },
  );

  it.each([
    '<p>Total $75</p><p>Pay<b>ment</b> method</p>',
    'Order<br>Pay<b>ment</b> method<br>Details',
    '<p><span>Payment</span><span>method</span></p>',
    '<div>Total</div><div><span>Pay</span>ment meth<i>od</i></div>',
  ])('recognizes payment terms next to a private draft (%s)', async (text) => {
    await page.goto(baseUrl);
    await setBody(`${text}<textarea>private notes</textarea><button>Reserve</button>`);
    const handle = await page.locator('button').elementHandle();
    const binding = await inspectNativeActionControl(handle);
    expect(binding?.facts.document).not.toContain('private');
    expect(binding?.facts.payment).toBe(true);
    await handle.dispose();
  });

  it.each(['draft', 'terms', 'payment'] as const)(
    'excludes editable drafts while still checking %s',
    async (change) => {
      await page.goto(baseUrl);
      await setBody(`<p>Total USD 75</p><button onclick="this.dataset.booked=1">Reserve</button>
      <div contenteditable><strong>private draft</strong></div><textarea>private notes</textarea>`);
      const handle = await page.locator('button').elementHandle();
      const binding = await inspectNativeActionControl(handle);
      if (!binding) throw new Error('Missing reservation binding');
      expect(binding.facts.document).not.toContain('private');
      expect(binding.facts.document).toContain('Total USD 75');
      await page.locator('[contenteditable]').fill('other notes');
      if (change === 'terms')
        await page.locator('p').evaluate((p) => {
          p.textContent = 'Total USD 90';
        });
      if (change === 'payment')
        await page.locator('p').evaluate((p) => {
          p.innerHTML = 'Pay<b>ment</b> method on file';
        });
      const result = await activateNativeActionControl(handle, binding, Date.now() + 4000, async () => true, {
        kind: 'click',
      });
      expect(result).toBe(change === 'draft' ? 'activated' : 'changed');
      expect(await handle.getAttribute('data-booked')).toBe(change === 'draft' ? '1' : null);
      if (change === 'payment') expect((await inspectNativeActionControl(handle))?.facts.payment).toBe(true);
      await handle.dispose();
    },
  );

  it.each([
    ['local', 'press'],
    ['local', 'release'],
    ['local', 'character'],
    ['remote', 'press'],
    ['remote', 'release'],
    ['remote', 'character'],
    ['rewritten', 'press'],
    ['rewritten', 'release'],
    ['rewritten', 'character'],
    ['rewritten during dispatch', 'release'],
    ['rewritten during dispatch', 'character'],
  ] as const)('withholds approved input if a %s iframe takes the %s during authorization', async (origin, phase) => {
    await page.goto(baseUrl);
    const contents = `<button style="position:fixed;inset:0">Other</button>
      <script>
        for (const name of ['pointerdown','mousedown','pointerup','mouseup','click','keydown','keypress','keyup'])
          window.addEventListener(name, () => document.body.dataset.received=name, true);
      </script>`;
    const src = origin === 'remote' ? baseUrl.replace('tix.example', 'other.example') + '/other' : baseUrl + '/other';
    await page.route(src, (route) => route.fulfill({ contentType: 'text/html', body: contents }));
    await setBody(`<button style="position:fixed;top:50px;left:50px;width:100px;height:50px"
      onpointermove="this.dataset.hover=1" onpointerdown="this.dataset.down=1" onkeydown="this.dataset.down=1">Reserve</button>
      <iframe style="position:fixed;top:300px;left:0;border:none;width:300px;height:200px" src="${src}"></iframe>`);
    const other = page.frameLocator('iframe').locator('button');
    await other.waitFor();
    const rewrite = () =>
      other.evaluate((node, html) => {
        const doc = node.ownerDocument;
        doc.open();
        doc.write(html);
        doc.close();
      }, contents);
    if (origin === 'rewritten') await rewrite();
    const handle = await page.locator('button').elementHandle();
    if (phase === 'character') await handle.focus();
    const binding = await inspectNativeActionControl(handle);
    if (!binding) throw new Error('Missing binding');
    let moved = false;
    const authorize = async () => {
      if (!moved && (await handle.getAttribute(phase === 'press' ? 'data-hover' : 'data-down'))) {
        moved = true;
        if (origin === 'rewritten during dispatch') await rewrite();
        if (phase === 'character') await other.focus();
        else
          await page.locator('iframe').evaluate((frame) => {
            frame.style.top = '0px';
          });
      }
      return true;
    };
    const result = await activateNativeActionControl(
      handle,
      binding,
      Date.now() + 4000,
      authorize,
      phase === 'character' ? { kind: 'key', key: 'Enter' } : { kind: 'click' },
    );
    if (origin === 'rewritten') {
      expect(result).toBe('changed');
      expect(await handle.getAttribute('data-down')).toBeNull();
    } else expect(moved).toBe(true);
    expect(await page.frameLocator('iframe').locator('body').getAttribute('data-received')).toBeNull();
    if (origin !== 'rewritten' && phase !== 'press') {
      expect(await handle.getAttribute('data-down')).toBe('1');
      expect(result).toBe('uncertain');
    } else {
      expect(await handle.getAttribute('data-down')).toBeNull();
      expect(result).not.toBe('activated');
    }
    // An interrupted agent gesture cannot leave the user's frame locked.
    await other.click({ timeout: 1500 });
    expect(await page.frameLocator('iframe').locator('body').getAttribute('data-received')).toBe('click');
    await handle.dispose();
  });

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

  it.each(['pointermove', 'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'keydown', 'keypress'] as const)(
    'withholds remaining input when the document rewrites on %s',
    async (phase) => {
      await page.goto(baseUrl);
      await setBody('<button>Reserve</button>');
      const button = await page.locator('button').elementHandle();
      await button.evaluate((node, phase) => {
        node.addEventListener(
          phase,
          () => {
            const doc = node.ownerDocument;
            doc.open();
            doc.write('<!doctype html><body></body>');
            doc.close();
            doc.body.append(node);
            node.textContent = 'Changed terms';
            for (const event of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'keypress', 'keyup']) {
              doc.defaultView!.addEventListener(
                event,
                () => {
                  node.dataset.received ??= event;
                },
                true,
              );
            }
          },
          { once: true },
        );
      }, phase);
      const keyboard = phase === 'keydown' || phase === 'keypress';
      if (keyboard) await button.focus();
      const binding = await inspectNativeActionControl(button);
      if (!binding) throw new Error('Missing reservation binding.');
      const result = await activateNativeActionControl(
        button,
        binding,
        Date.now() + 5000,
        async () => true,
        keyboard ? { kind: 'key', key: 'Enter' } : { kind: 'click' },
      );
      expect(await button.textContent()).toBe('Changed terms');
      expect(await button.getAttribute('data-received')).toBeNull();
      expect(result).toBe(phase === 'pointermove' ? 'changed' : 'uncertain');
      expect(await inspectNativeActionControl(button)).toBeUndefined();
      await button.dispose();
      // Aborting a press must not poison the next protected document.
      await page.goto(baseUrl);
      await setBody('<button onclick="this.dataset.placed=event.isTrusted">Reserve</button>');
      const next = await page.locator('button').elementHandle();
      const fresh = await inspectNativeActionControl(next);
      if (!fresh) throw new Error('Missing new reservation binding.');
      expect(
        await activateNativeActionControl(next, fresh, Date.now() + 5000, async () => true, { kind: 'click' }),
      ).toBe('activated');
      expect(await next.getAttribute('data-placed')).toBe('true');
      await next.dispose();
    },
  );

  it.each(['Enter', 'Space', 'Shift+Enter', 'Shift+Space'])(
    'sends only the reviewed activation key and modifiers (%s)',
    async (key) => {
      await page.goto(baseUrl);
      await setBody('<button>Reserve</button>');
      const button = await page.locator('button').elementHandle();
      await button.evaluate((node) => {
        node.onkeydown =
          node.onkeypress =
          node.onkeyup =
            (ev: Event & { shiftKey: boolean; code: string }) => {
              if (ev.isTrusted)
                node.dataset[ev.type] = (node.dataset[ev.type] ?? '') + (ev.shiftKey ? 'Shift+' : '') + ev.code;
            };
        node.onclick = (event: Event) => {
          if (event.isTrusted) node.dataset.click = String(Number(node.dataset.click ?? 0) + 1);
        };
        node.focus();
      });
      const binding = await inspectNativeActionControl(button);
      if (!binding) throw new Error('Missing reservation binding.');
      const result = await activateNativeActionControl(button, binding, Date.now() + 5000, async () => true, {
        kind: 'key',
        key,
      });
      expect(result).toBe('activated');
      expect(await button.evaluate((node) => ({ ...node.dataset }))).toEqual({
        keydown: key,
        keypress: key,
        keyup: key,
        click: '1',
      });
      await button.dispose();
    },
  );

  it('respects a cancelled keydown without duplicating the site action', async () => {
    await page.goto(baseUrl);
    await setBody(`<button onkeydown="event.preventDefault();this.dataset.handled=1"
      onkeypress="this.dataset.extra=1" onclick="this.dataset.extra=1"
      onkeyup="this.dataset.released=1">Reserve</button>`);
    const button = await page.locator('button').elementHandle();
    await button.focus();
    const binding = await inspectNativeActionControl(button);
    if (!binding) throw new Error('Missing reservation binding.');
    const result = await activateNativeActionControl(button, binding, Date.now() + 5000, async () => true, {
      kind: 'key',
      key: 'Enter',
    });
    expect(result).toBe('activated');
    expect(await button.evaluate((node) => ({ ...node.dataset }))).toEqual({ handled: '1', released: '1' });
    await button.dispose();
  });

  it.each([
    ['click', 'press', 'changed', ''],
    ['click', 'release', 'uncertain', 'D'],
    ['click', 'principal release', 'uncertain', 'DU'],
    ['click', 'none', 'activated', 'DU'],
    ['key', 'press', 'changed', ''],
    ['key', 'character', 'uncertain', 'D'],
    ['key', 'release', 'uncertain', 'DC'],
    ['key', 'none', 'activated', 'DCU'],
  ] as const)('checks control after the renderer permits a %s (%s)', async (kind, revoke, outcome, events) => {
    const { coordinator, errand } = await setupBrowserErrand({});
    await page.goto(baseUrl);
    await setBody(`<button data-events="" onpointerdown="this.dataset.events+='D'" onpointerup="this.dataset.events+='U'"
      onkeydown="this.dataset.events+='D'" onkeypress="this.dataset.events+='C'" onkeyup="this.dataset.events+='U'">Reserve</button>`);
    const button = await page.locator('button').elementHandle();
    if (kind === 'key') await button.focus();
    const binding = await inspectNativeActionControl(button);
    if (!binding) throw new Error('Missing reservation binding.');
    const session = await page.context().newCDPSession(page);
    const send = session.send.bind(session);
    let claimed = false;
    const sentAfterClaim: string[] = [];
    // Hold back the successful renderer reply until the takeover commits.
    vi.spyOn(session, 'send').mockImplementation(async (method, params) => {
      if (claimed && method.startsWith('Input.')) sentAfterClaim.push(method);
      const reply = await send(method, params);
      if (
        method === 'Runtime.callFunctionOn' &&
        params &&
        'arguments' in params &&
        params.arguments?.[0]?.value === (revoke === 'principal release' ? 'release' : revoke)
      ) {
        claimed = (await coordinator.requestTakeControl(errand.id, errand.control_epoch)).ok;
        // An independent trusted release can satisfy the renderer listener.
        // It is not a receipt for the command the worker withheld.
        if (revoke === 'principal release') await page.mouse.up();
      }
      return reply;
    });
    vi.spyOn(page.context(), 'newCDPSession').mockResolvedValueOnce(session);
    const authorized = async () => (await coordinator.getErrand(errand.id))?.control_epoch === errand.control_epoch;
    const result = await activateNativeActionControl(
      button,
      binding,
      Date.now() + 5000,
      authorized,
      kind === 'key' ? { kind, key: 'Enter' } : { kind },
    );
    expect(claimed).toBe(revoke !== 'none');
    expect(sentAfterClaim).toEqual([]);
    expect(await button.getAttribute('data-events')).toBe(events);
    expect(result).toBe(outcome);
    await button.dispose();
  });

  it('does not install an input veto after recipient setup exceeds the approval budget', async () => {
    await page.goto(baseUrl);
    await setBody('<button onclick="this.dataset.clicked=1">Reserve</button>');
    const button = await page.locator('button').elementHandle();
    const binding = await inspectNativeActionControl(button);
    if (!binding) throw new Error('Missing reservation binding.');
    const primary = await page.context().newCDPSession(page);
    const recipient = await page.context().newCDPSession(page);
    vi.spyOn(page.context(), 'newCDPSession').mockResolvedValueOnce(primary).mockResolvedValueOnce(recipient);
    const deadline = Date.now() + 5_000;
    const send = recipient.send.bind(recipient);
    const scripts: string[] = [];
    vi.spyOn(recipient, 'send').mockImplementation(async (method, params) => {
      const result = await send(method, params);
      if (method === 'Page.enable') vi.spyOn(Date, 'now').mockReturnValue(deadline);
      if (method === 'Page.addScriptToEvaluateOnNewDocument' && params && 'source' in params)
        scripts.push(params.source);
      return result;
    });
    const outcome = await activateNativeActionControl(button, binding, deadline, async () => true, { kind: 'click' });
    expect(outcome).toBe('changed');
    expect(scripts.some((source) => source.includes('addEventListener'))).toBe(false);
    expect(await button.getAttribute('data-clicked')).toBeNull();
    await button.dispose();
  });

  it('does not release after a takeover during the press', async () => {
    await page.goto(baseUrl);
    await setBody(
      `<button onpointerdown="this.dataset.pressed=1;this.setPointerCapture(event.pointerId)"
               onpointerup="this.dataset.released=1">Reserve</button>
       <button onclick="this.dataset.received=event.isTrusted">Cancel</button>`,
    );
    const button = await page.getByRole('button', { name: 'Reserve' }).elementHandle();
    const binding = await inspectNativeActionControl(button);
    if (!binding) throw new Error('Missing reservation binding.');
    const authorized = async () => !(await button.getAttribute('data-pressed'));
    const result = await activateNativeActionControl(button, binding, Date.now() + 5000, authorized, { kind: 'click' });
    expect(await button.getAttribute('data-pressed')).toBe('1');
    expect(await button.getAttribute('data-released')).toBeNull();
    expect(result).toBe('uncertain');
    await page.getByRole('button', { name: 'Cancel' }).click({ timeout: 1500 });
    expect(await page.getByRole('button', { name: 'Cancel' }).getAttribute('data-received')).toBe('true');
    expect(await button.getAttribute('data-released')).toBeNull();
    await button.dispose();
  });

  it('blocks a reused node if the document removes the guard during the authority check', async () => {
    await page.goto(`${baseUrl}/event`);
    await setBody('<button onclick="this.dataset.placed=1">Reserve</button>');
    const button = await page.locator('button').elementHandle();
    const binding = await inspectNativeActionControl(button);
    if (!binding) throw new Error('Missing reservation binding.');
    const authorize = async () => {
      await button.evaluate((node) => {
        const doc = node.ownerDocument;
        doc.open();
        doc.write('<!DOCTYPE html><html><body></body></html>');
        doc.close();
        doc.body.append(node);
        node.onclick = () => {
          node.dataset.placed = '1';
        };
      });
      return true;
    };
    expect(await activateNativeActionControl(button, binding, Date.now() + 5000, authorize, { kind: 'click' })).toBe(
      'changed',
    );
    expect(await button.getAttribute('data-placed')).toBeNull();
    await button.dispose();
  });

  it('allows only the reviewed radio group to change on activation', async () => {
    await page.goto(`${baseUrl}/event`);
    await setBody(`<label><input type="radio" name="seat" checked>Balcony</label>
      <label><input type="radio" name="seat">Stalls</label>`);
    const radio = await page.getByRole('radio', { name: 'Stalls' }).elementHandle();
    const binding = await inspectNativeActionControl(radio);
    if (!binding) throw new Error('Missing seat binding.');
    expect(
      await activateNativeActionControl(radio, binding, Date.now() + 5000, async () => true, { kind: 'click' }),
    ).toBe('activated');
    expect(await radio.isChecked()).toBe(true);
    await radio.dispose();
  });

  it('redeems an approved one-use judge_confirm decision once for a principal commit and blocks replay', async () => {
    const { context } = await setupBrowserErrand({
      id: 'errand-principal-redeem',
      identityContext: 'principal',
      mandate: { spend: { mode: 'confirm_all' }, effects: ['navigate', 'fill', 'choose', 'book'] },
    });
    const coordinator = new ErrandControlCoordinator(getDb());
    await page.goto(`${baseUrl}/checkout`);
    const obs = await executeBrowserBatch(context, { actions: [{ kind: 'observe' }] }, { page });
    const termsRef = /checkbox "I agree to the event terms" \[ref=(e\d+)\]/u.exec(obs.observation!.snapshot)![1]!;
    const allowJudge = vi.fn(async () => ({
      ok: true as const,
      warm: true,
      duration_ms: 5,
      verdict: {
        observed_action: 'submit_order_or_booking' as const,
        aria_matches_visual: true,
        prompt_injection_detected: false,
        verdict: 'allow' as const,
        reason: 'Matches goal.',
      },
    }));

    // First attempt under principal context with book effect escalates and stores a OneUseDecisionBinding.
    const escalated = await executeBrowserBatch(
      context,
      { actions: [{ kind: 'click', ref: termsRef, generation: obs.observation!.generation, effect: 'book' }] },
      { page, evaluateJudge: allowJudge },
    );
    expect(escalated.status).toBe('stopped');
    expect(escalated.decision_id).toBeTruthy();

    // Principal answers the judge_confirm decision affirmatively.
    const latest = (await coordinator.getErrand('errand-principal-redeem'))!;
    const answered = await coordinator.answerDecision({
      errandId: 'errand-principal-redeem',
      decisionId: escalated.decision_id!,
      expectedEpoch: latest.control_epoch,
      answer: { choice: 'Approve' },
    });
    expect(answered.ok).toBe(true);

    // Retrying the exact pinned target consumes the one-use decision and executes cleanly.
    const obs2 = await executeBrowserBatch(context, { actions: [{ kind: 'observe' }] }, { page });
    const termsRef2 = /checkbox "I agree to the event terms" \[ref=(e\d+)\]/u.exec(obs2.observation!.snapshot)![1]!;
    const approvedRun = await executeBrowserBatch(
      context,
      { actions: [{ kind: 'click', ref: termsRef2, generation: obs2.observation!.generation, effect: 'book' }] },
      { page, evaluateJudge: allowJudge },
    );
    expect(approvedRun.status).toBe('completed');
    expect(await page.locator('#terms-box').isChecked()).toBe(true);

    // A second replay cannot reuse the already-consumed decision.
    const obs3 = await executeBrowserBatch(context, { actions: [{ kind: 'observe' }] }, { page });
    const termsRef3 = /checkbox "I agree to the event terms"[^\n]*\[ref=(e\d+)\]/u.exec(
      obs3.observation!.snapshot,
    )![1]!;
    const replayed = await executeBrowserBatch(
      context,
      { actions: [{ kind: 'click', ref: termsRef3, generation: obs3.observation!.generation, effect: 'book' }] },
      { page, evaluateJudge: allowJudge },
    );
    expect(replayed.status).toBe('stopped');
    expect(replayed.reason).toBe('needs_principal');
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
