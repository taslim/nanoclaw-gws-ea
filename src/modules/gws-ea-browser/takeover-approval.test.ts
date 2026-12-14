/** Integration tests for host challenge recording, request_takeover, queue lock, card lifecycle, cancel, and recovery. */
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import type { Page } from 'playwright-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { root } = await vi.hoisted(async () => {
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  return { root: join(tmpdir(), 'nanoclaw-browser-takeover-approval-tests') };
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

import {
  closeDb,
  createAgentGroup,
  createMessagingGroup,
  createMessagingGroupAgent,
  getDb,
  initTestDb,
  runMigrations,
} from '../../db/index.js';
import { getPendingApprovalsByAction } from '../../db/sessions.js';
import { setDeliveryAdapter } from '../../delivery.js';
import { resolveSession, resolveSystemSession, withExistingMailboxSession } from '../../session-manager.js';
import type { Session } from '../../types.js';
import { sweepExpiredApprovals } from '../approvals/index.js';
import { handleApprovalsResponse } from '../approvals/response-handler.js';
import { bindVerifiedPrincipalUser, reconcileGwsEaProfile } from '../gws-ea-profile/db.js';
import { upsertUser } from '../permissions/db/users.js';
import { upsertUserDm } from '../permissions/db/user-dms.js';
import '../gws-ea-profile/index.js';
import './index.js';
import * as loginStoreModule from './login-store.js';
import { testLoginStore } from './testing/login-store.js';
import { useAvailableBrowser } from './testing/browser-runtime.js';
import { BrowserStore, browserRequestId, type BrowserJob } from './db.js';
import { setBrowserAdmissionReady } from './group.js';
import { createBrowserQueue, recoverAndStartBrowserQueue } from './index.js';
import { BrowserQueue } from './queue.js';
import { beginTakeoverSettlementLock, isTakeoverSettlingForJob } from './leases.js';
import { cancelBrowserJob, configureBrowserCancellation, readBrowserJob } from './cancel.js';
import { executeBrowserBatch } from './executor.js';
import { isInteractiveChallenge } from './observe.js';
import { redactPageText, registerPageSecret, releasePageSecret, sanitizeBrowserUrl } from './page-privacy.js';
import { reserveBrowserActionTrace } from './recording.js';
import { executeRecipe, saveBrowserRecipe } from './recipes.js';
import { runBrowserWatchCheck } from './watch-runtime.js';
import {
  claimTakeover,
  getChallengeStop,
  recordChallengeStop,
  settleTakeover,
  TAKEOVER_APPROVAL_ACTION,
} from './takeover-store.js';
import { ErrandControlCoordinator } from './errands.js';
import {
  abortErrandTakeoverClaim,
  answerErrandDecision,
  beginErrandTakeoverClaim,
  claimErrandControlOnDevice,
  configureErrandControlHooks,
  configureTakeoverSessionHooks,
  configureTakeoverWebHost,
  confirmErrandClaimWithPaymentCancel,
  getPendingPrePressPayment,
  handbackErrand,
  isTakeoverLockRetained,
  openErrandDecision,
  recoverBrowserTakeovers,
  recoverPendingErrandDecisionWakes,
  recoverTakeoverOutcomes,
  resetErrandControlHooks,
  settleActiveTakeover,
  shutdownBrowserTakeovers,
  sweepBrowserErrandHolds,
  sweepBrowserTakeovers,
  takeoverCardResolution,
  takeoverWaiterEventId,
} from './takeover-approval.js';
import type { BrowserExecutionContext, BrowserWatchExecutionContext } from './actions.js';

const PRINCIPAL = 'gchat:users/principal';

let mainSession: Session;
let browserSession: Session;
let job: BrowserJob;
let queue: BrowserQueue;
let livePages: Map<string, Page>;
let sent: Array<{ platformId: string; content: string; messageId: string }>;
let deliverHook: ((content: string) => Promise<void>) | undefined;

interface FakePageOptions {
  readonly url?: string;
  readonly snapshotTree?: unknown;
  readonly frames?: Array<{ url(): string }>;
  readonly interactiveDomWidget?: boolean;
  readonly closed?: boolean;
  readonly loaderId?: string;
  readonly secretInputValues?: readonly string[];
  readonly unreadableFrame?: boolean;
}

function makeFakePage(options: FakePageOptions = {}): Page {
  const emitter = new EventEmitter();
  const currentUrl = options.url ?? 'https://tickets.example/checkout';
  let closed = options.closed ?? false;
  const loaderId = options.loaderId ?? 'loader-1';
  const cdpFieldValues = [...(options.secretInputValues ?? [])];
  const inputHandles = cdpFieldValues.map((_value, index) => ({
    inputValue: async () => cdpFieldValues[index] ?? '',
    dispose: async () => undefined,
  }));
  const frameLocator = () => ({
    ariaSnapshotJSON: async () =>
      options.snapshotTree ?? { role: 'generic', children: [{ role: 'text', text: 'Checkout' }] },
    elementHandles: async () => inputHandles,
  });
  const frames = (options.frames ?? [{ url: () => currentUrl }]).map((f, index) => ({
    url: () => f.url(),
    locator: frameLocator,
    evaluate: async () => [],
    isDetached: () => false,
    parentFrame: () => null,
    childFrames: () => [],
    frameElement: async () =>
      index === 0
        ? null
        : {
            isVisible: async () => true,
            boundingBox: async () => ({ x: 0, y: 0, width: 300, height: 65 }),
            evaluate: async () => true,
            dispose: async () => undefined,
          },
  }));
  const fakeCdp = {
    on() {},
    once() {},
    off() {},
    send: async (method: string, params?: Record<string, unknown>) => {
      if (options.unreadableFrame && method === 'Page.getFrameTree') {
        throw new Error('Frame tree unreadable');
      }
      if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: `page-${loaderId}` } };
      if (method === 'Page.getFrameTree')
        return { frameTree: { frame: { id: 'main-frame', url: currentUrl, loaderId } } };
      if (method === 'DOM.getDocument') {
        return {
          root: {
            backendNodeId: 1,
            localName: 'document',
            children: cdpFieldValues.map((_value, index) => ({
              backendNodeId: 100 + index,
              localName: 'input',
            })),
          },
        };
      }
      if (method === 'DOM.resolveNode') {
        const nodeId = typeof params?.backendNodeId === 'number' ? params.backendNodeId : 100;
        return { object: { objectId: `field-${nodeId}` } };
      }
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 };
      if (method === 'Runtime.evaluate') return { result: { value: true } };
      if (method === 'Runtime.callFunctionOn') {
        const fnDecl = typeof params?.functionDeclaration === 'string' ? params.functionDeclaration : '';
        if (fnDecl.includes('scrubTakeoverFields')) {
          const nonEmpty = cdpFieldValues.filter((value) => value.length > 0);
          for (let i = 0; i < cdpFieldValues.length; i += 1) {
            cdpFieldValues[i] = '';
          }
          return {
            result: {
              value: {
                values: nonEmpty,
                clearedCount: nonEmpty.length,
                allCleared: true,
              },
            },
          };
        }
        return { result: { value: [] } };
      }
      return {};
    },
    detach: async () => undefined,
  };
  const fakeBrowser = {
    once() {},
    newBrowserCDPSession: async () => ({
      on() {},
      send: async () => undefined,
    }),
  };
  const page = Object.assign(emitter, {
    url: () => currentUrl,
    isClosed: () => closed,
    close: async () => {
      closed = true;
      emitter.emit('close');
    },
    frames: () => frames,
    mainFrame: () => frames[0],
    mouse: { wheel: async () => undefined },
    viewportSize: () => ({ width: 1280, height: 800 }),
    evaluate: async () => options.interactiveDomWidget ?? false,
    locator: frameLocator,
    context: () => ({
      newCDPSession: async () => fakeCdp,
      browser: () => fakeBrowser,
    }),
  }) as unknown as Page;
  return page;
}

function makeBatchContext(page: Page, overrides: Partial<BrowserExecutionContext> = {}): BrowserExecutionContext {
  return {
    kind: 'request',
    job,
    request: { id: 'req-1' },
    session: browserSession,
    signal: new AbortController().signal,
    deadline: Date.now() + 90_000,
    store: new BrowserStore(),
    runtime: {
      pageForJob: async () => page,
      existingPageForJob: () => page,
      connection: async (): Promise<never> => {
        throw new Error('No Chrome connection in unit test');
      },
      closeJob: async () => undefined,
      withActivity: <T>(operation: () => Promise<T>): Promise<T> => operation(),
      onDisconnected: () => () => undefined,
    },
    page: async () => page,
    assertActive: async () => undefined,
    wakeWaiters: async () => undefined,
    markCommitStarted: async () => undefined,
    remaining: () => 90_000,
    ...overrides,
  };
}

let requestSeq = 0;

async function runQueuedAction(action: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  const requestId = `req-${++requestSeq}`;
  await queue.accept(action, payload, browserSession, requestId);
  await queue.idle();
  const row = await queue.store.request(browserRequestId(browserSession.id, requestId));
  if (!row?.answer_json) throw new Error(`Missing answer for ${action}`);
  const frame = JSON.parse(row.answer_json) as { ok: boolean; data?: Record<string, unknown>; error?: unknown };
  return frame.ok ? (frame.data ?? {}) : { __error: frame.error };
}

beforeEach(async () => {
  vi.spyOn(loginStoreModule, 'getLoginStore').mockResolvedValue(testLoginStore(`${root}/browser`).store);
  useAvailableBrowser();
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(`${root}/browser`, { recursive: true });
  process.env.GWS_EA_BROWSER_ROOT = `${root}/browser`;
  await runMigrations(await initTestDb());

  for (const id of ['main-t', 'browser-t', 'other-t']) {
    await createAgentGroup({ id, name: id, folder: id, agent_provider: null, created_at: new Date().toISOString() });
  }
  await createMessagingGroup({
    id: 'mg-principal',
    channel_type: 'gchat',
    platform_id: 'spaces/principal',
    name: 'principal',
    is_group: 0,
    unknown_sender_policy: 'strict',
    created_at: new Date().toISOString(),
  });
  await reconcileGwsEaProfile({
    assistantName: { firstName: 'Soji', lastName: null },
    assistantWorkspaceEmail: 'soji@example.test',
    principalName: { firstName: 'Morgan', lastName: null },
    principalTimezone: 'America/Los_Angeles',
    mainAgentGroupId: 'main-t',
    principalEmails: ['morgan@example.test'],
  });
  await getDb().run('UPDATE gws_ea_profile SET browser_agent_group_id = ? WHERE singleton = 1', 'browser-t');
  await upsertUser({ id: PRINCIPAL, kind: 'gchat', display_name: 'Morgan', created_at: new Date().toISOString() });
  await upsertUserDm({
    user_id: PRINCIPAL,
    channel_type: 'gchat',
    messaging_group_id: 'mg-principal',
    resolved_at: new Date().toISOString(),
  });
  await bindVerifiedPrincipalUser(PRINCIPAL, new Date().toISOString());
  await getDb().run(
    "INSERT INTO user_roles(user_id, role, agent_group_id, granted_at) VALUES(?, 'owner', NULL, ?)",
    PRINCIPAL,
    new Date().toISOString(),
  );
  await getDb().run(
    'INSERT INTO agent_group_members(user_id, agent_group_id, added_at) VALUES(?, ?, ?)',
    PRINCIPAL,
    'main-t',
    new Date().toISOString(),
  );
  await createMessagingGroupAgent({
    id: 'mga-main-principal',
    messaging_group_id: 'mg-principal',
    agent_group_id: 'main-t',
    session_mode: 'agent-shared',
    engage_mode: 'pattern',
    engage_pattern: '.',
    sender_scope: 'known',
    ignored_message_policy: 'drop',
    priority: 0,
    created_at: new Date().toISOString(),
  });
  mainSession = (await resolveSession('main-t', 'mg-principal', null, 'agent-shared')).session;
  browserSession = (await resolveSystemSession('browser-t', 'system:a2a:main-t:tickets')).session;
  const created = await new BrowserStore().jobForSession(browserSession);
  if (!created) throw new Error('Browser job missing');
  job = created;

  livePages = new Map();
  sent = [];
  deliverHook = undefined;
  configureTakeoverWebHost(async () => 'soji.example.test');
  setDeliveryAdapter({
    async deliver(_type, platformId, _thread, _kind, content) {
      if (deliverHook) await deliverHook(content);
      const messageId = `msg-${sent.length + 1}`;
      sent.push({ platformId, content, messageId });
      return messageId;
    },
  });

  queue = createBrowserQueue(new BrowserStore(), {
    pageForJob: async (jobId) => {
      const existing = livePages.get(jobId);
      if (!existing) throw new Error(`No fake page for ${jobId}`);
      return existing;
    },
    existingPageForJob: (jobId) => livePages.get(jobId),
    connection: async (): Promise<never> => {
      throw new Error('No Chrome connection in unit test');
    },
    closeJob: async (jobId) => {
      const page = livePages.get(jobId);
      livePages.delete(jobId);
      if (page && !page.isClosed()) await page.close();
    },
    withActivity: <T>(operation: () => Promise<T>): Promise<T> => operation(),
    onDisconnected: () => () => undefined,
  });
  await recoverAndStartBrowserQueue(queue);
  configureBrowserCancellation(queue);
  setBrowserAdmissionReady(true);
});

afterEach(async () => {
  configureTakeoverWebHost(undefined);
  configureTakeoverSessionHooks(undefined);
  deliverHook = undefined;
  setBrowserAdmissionReady(false);
  await queue?.stop();
  delete process.env.GWS_EA_BROWSER_ROOT;
  await closeDb();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('interactive challenge detection and stop recording', () => {
  it('recognizes widget-only Turnstile and hCaptcha iframes while excluding static 403 Access Denied and passive reCAPTCHA footers', async () => {
    const turnstile = makeFakePage({
      url: 'https://tickets.example/checkout',
      frames: [
        { url: () => 'https://tickets.example/checkout' },
        { url: () => 'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2' },
      ],
    });
    expect(await isInteractiveChallenge(turnstile, 'Order summary $42.00')).toBe(true);

    const hcaptcha = makeFakePage({
      url: 'https://tickets.example/checkout',
      frames: [
        { url: () => 'https://tickets.example/checkout' },
        { url: () => 'https://newassets.hcaptcha.com/captcha/v1/abc/static/hcaptcha.html' },
      ],
    });
    expect(await isInteractiveChallenge(hcaptcha, 'Checkout')).toBe(true);

    const static403 = makeFakePage({ url: 'https://tickets.example/denied' });
    expect(await isInteractiveChallenge(static403, '403 Forbidden Access Denied')).toBe(false);

    const passiveFooter = makeFakePage({
      url: 'https://tickets.example/checkout',
      frames: [
        { url: () => 'https://tickets.example/checkout' },
        { url: () => 'https://www.google.com/recaptcha/api2/anchor?ar=1&size=invisible' },
      ],
    });
    expect(
      await isInteractiveChallenge(
        passiveFooter,
        'This site is protected by reCAPTCHA and the Google Privacy Policy and Terms of Service apply.',
      ),
    ).toBe(false);
  });

  it('scrubs secret-bearing query params without destroying normal path URLs', () => {
    const page = makeFakePage({
      url: 'https://tickets.example/e/show?event=9&cf_chl_tk=secret&session=s1&jwt=j1&otp=123456&h-captcha-response=tok#frag',
    });
    expect(sanitizeBrowserUrl(page, page.url())).toBe('https://tickets.example/e/show?event=9');
    registerPageSecret(page, 'secret-path-val');
    expect(sanitizeBrowserUrl(page, 'https://tickets.example/secret-path-val/buy')).toBe('https://tickets.example');
    releasePageSecret(page, 'secret-path-val');
  });
});

describe('request_takeover card delivery, queue lock, and fallback', () => {
  it.each([
    ['handed_back', 'Handed back. I’ll check the page.'],
    ['expired', 'The 10-minute window ended.'],
    ['cancelled', 'Security check cancelled.'],
    ['withdrawn', 'Task cancelled.'],
    ['disconnected', 'The tab closed.'],
  ] as const)('describes the %s outcome without asserting that the check passed', (status, outcome) => {
    expect(takeoverCardResolution(status)).toBe(outcome);
  });

  it('keeps the full site on a security check with a long domain', async () => {
    const site = 'a'.repeat(52) + '.example';
    const url = 'https://' + site + '/checkout';
    livePages.set(job.id, makeFakePage({ url, loaderId: 'loader-a' }));
    const stop = await recordChallengeStop(getDb(), {
      jobId: job.id,
      site,
      url,
      fallbackUrl: url,
      documentLoader: 'loader-a',
    });
    await runQueuedAction('request_takeover', { stop_id: stop.id });
    const [card] = await getPendingApprovalsByAction(TAKEOVER_APPROVAL_ACTION);
    expect(card.title).toBe('Security check');
    expect(card.question).toContain(site);
  });

  it('posts a 1-option Cancel handoff DM card without leaking takeover_id or URL in payload/title/details and handles idempotent retry', async () => {
    const page = makeFakePage({ url: 'https://tickets.example/checkout', loaderId: 'loader-a' });
    livePages.set(job.id, page);
    const stop = await recordChallengeStop(getDb(), {
      jobId: job.id,
      site: 'tickets.example',
      url: 'https://tickets.example/checkout',
      fallbackUrl: 'https://tickets.example/checkout',
      documentLoader: 'loader-a',
    });

    const first = await runQueuedAction('request_takeover', { stop_id: stop.id });
    expect(first).toMatchObject({
      status: 'awaiting_principal',
      stop_id: stop.id,
      site: 'tickets.example',
    });
    expect(JSON.stringify(first)).not.toContain('/browser/');

    const stored = await getChallengeStop(getDb(), stop.id);
    expect(stored?.status).toBe('active');
    expect(stored?.takeover_id).toMatch(/^[0-9a-f]{48}$/u);
    expect(stored?.takeover_id).not.toBe(stop.id);
    expect(JSON.stringify(first)).not.toContain(stored!.takeover_id!);

    const approvals = await getPendingApprovalsByAction(TAKEOVER_APPROVAL_ACTION);
    expect(approvals).toHaveLength(1);
    const approval = approvals[0]!;
    expect(JSON.parse(approval.payload)).toEqual({ stopId: stop.id, jobId: job.id });
    expect(approval.title).not.toContain(stored!.takeover_id!);
    expect(approval.title).not.toContain('/browser/');
    expect(approval.question).toContain(`https://soji.example.test/browser/${stored!.takeover_id}`);
    expect(approval.question).toMatch(/Complete the check by .+ Los Angeles time, then choose Hand back\./u);
    expect(approval.title).toBe('Security check on tickets.example');
    expect(JSON.parse(approval.options_json)).toEqual([
      expect.objectContaining({ label: 'Cancel check', selectedLabel: 'Check cancelled', value: 'reject' }),
    ]);
    expect(Date.parse(approval.expires_at!) - Date.parse(stored!.expires_at!)).toBe(60_000);

    // Main session received non-triggering posted note with no takeover_id.
    const mainNotes = await withExistingMailboxSession(mainSession.agent_group_id, mainSession.id, (mb) =>
      mb.getInboundHistory(10),
    );
    expect(
      (mainNotes ?? []).some(
        (m) => m.content.includes('Security check on tickets.example') && !m.content.includes(stored!.takeover_id!),
      ),
    ).toBe(true);

    // Idempotent retry returns awaiting_principal without a second card.
    const retry = await runQueuedAction('request_takeover', { stop_id: stop.id });
    expect(retry).toMatchObject({ status: 'awaiting_principal', stop_id: stop.id, site: 'tickets.example' });
    expect(sent).toHaveLength(1);
  });

  it('blocks all page-touching actions with takeover_active while preserving the site lease and blocks watches with site_busy', async () => {
    const page = makeFakePage({ url: 'https://tickets.example/checkout', loaderId: 'loader-b' });
    livePages.set(job.id, page);
    const stop = await recordChallengeStop(getDb(), {
      jobId: job.id,
      site: 'tickets.example',
      url: 'https://tickets.example/checkout',
      fallbackUrl: 'https://tickets.example/checkout',
      documentLoader: 'loader-b',
    });
    await runQueuedAction('request_takeover', { stop_id: stop.id });

    const blockedPayloads: Array<[string, Record<string, unknown>]> = [
      ['browser', { actions: [{ kind: 'observe' }] }],
      ['browser', { actions: [{ kind: 'screenshot' }] }],
      [
        'fill_secret',
        { item_handle: 'vault_item1', password: { ref: 'e1', generation: 1 }, submit: { ref: 'e2', generation: 1 } },
      ],
      ['save_recipe', { name: 'x', first_action: 0, last_action: 0, parameters: [] }],
      ['run_recipe', { recipe_id: 'recipe_1', parameters: {} }],
      ['request_consent', { stop_id: '00000000-0000-4000-8000-000000000001' }],
      ['list_watches', {}],
    ];
    for (const [action, payload] of blockedPayloads) {
      const res = await runQueuedAction(action, payload);
      if (action === 'list_watches') {
        expect(res).not.toMatchObject({ reason: 'takeover_active' });
      } else {
        expect(res, action).toMatchObject({ status: 'stopped', reason: 'takeover_active' });
      }
    }

    // Site lease is still intact for this job.
    const lease = await getDb().get<{ job_id: string; site: string }>(
      'SELECT job_id, site FROM gws_ea_browser_site_leases WHERE site = ?',
      'tickets.example',
    );
    expect(lease).toEqual({ job_id: job.id, site: 'tickets.example' });

    // Watch check on the same site (even for the same job) stops with site_busy.
    const watchResult = await runBrowserWatchCheck(
      queue,
      {
        id: 'check-1',
        jobId: job.id,
        site: 'tickets.example',
        address: 'https://tickets.example/checkout',
        venueId: 'v1',
        partySize: 2,
      },
      new AbortController().signal,
    );
    expect(watchResult).toEqual({ status: 'site_busy' });
  });

  it('marks stop unavailable and returns web_unavailable with scrubbed URL when web is unready', async () => {
    configureTakeoverWebHost(async () => undefined);
    const page = makeFakePage({
      url: 'https://tickets.example/checkout?item=2&cf_chl_tk=abc123&session=secret',
      loaderId: 'loader-u',
    });
    livePages.set(job.id, page);
    const stop = await recordChallengeStop(getDb(), {
      jobId: job.id,
      site: 'tickets.example',
      url: 'https://tickets.example/checkout?item=2',
      fallbackUrl: 'https://tickets.example/checkout?item=2',
      documentLoader: 'loader-u',
    });

    const result = await runQueuedAction('request_takeover', { stop_id: stop.id });
    expect(result).toMatchObject({
      status: 'stopped',
      reason: 'web_unavailable',
      site: 'tickets.example',
      url: 'https://tickets.example/checkout?item=2',
    });
    expect(sent).toHaveLength(0);
    expect((await getChallengeStop(getDb(), stop.id))?.status).toBe('unavailable');
  });

  it('reconciles and edits the delivered DM card in place if Hand back or cancel_job races during adapter.deliver', async () => {
    const page = makeFakePage({ url: 'https://tickets.example/checkout', loaderId: 'loader-race' });
    livePages.set(job.id, page);
    const stop = await recordChallengeStop(getDb(), {
      jobId: job.id,
      site: 'tickets.example',
      url: 'https://tickets.example/checkout',
      fallbackUrl: 'https://tickets.example/checkout',
      documentLoader: 'loader-race',
    });

    let raced = false;
    deliverHook = async () => {
      if (raced) return;
      raced = true;
      await settleActiveTakeover(stop.id, 'handed_back', { runtime: queue.runtime });
    };

    const result = await runQueuedAction('request_takeover', { stop_id: stop.id });
    expect(result).toMatchObject({ status: 'awaiting_principal', stop_id: stop.id });
    expect((await getChallengeStop(getDb(), stop.id))?.status).toBe('handed_back');
    expect(await getPendingApprovalsByAction(TAKEOVER_APPROVAL_ACTION)).toHaveLength(0);
    // Second delivery is the in-place terminal edit!
    expect(sent).toHaveLength(2);
    expect(JSON.parse(sent[1]!.content)).toMatchObject({
      operation: 'edit',
      messageId: 'msg-1',
      terminalCard: { resolution: expect.stringContaining('Handed back') },
    });
  });

  it('settles cancelled via chat Cancel handoff without cancelling the job and handles approval-expiry backstop', async () => {
    const page = makeFakePage({ url: 'https://tickets.example/checkout', loaderId: 'loader-chat' });
    livePages.set(job.id, page);
    const stop1 = await recordChallengeStop(getDb(), {
      jobId: job.id,
      site: 'tickets.example',
      url: 'https://tickets.example/checkout',
      fallbackUrl: 'https://tickets.example/checkout',
      documentLoader: 'loader-chat',
    });
    await runQueuedAction('request_takeover', { stop_id: stop1.id });
    const [approval1] = await getPendingApprovalsByAction(TAKEOVER_APPROVAL_ACTION);

    await handleApprovalsResponse({
      questionId: approval1!.approval_id,
      value: 'reject',
      userId: PRINCIPAL,
      channelType: 'gchat',
      platformId: 'spaces/principal',
      threadId: null,
    });
    expect((await getChallengeStop(getDb(), stop1.id))?.status).toBe('cancelled');
    expect((await new BrowserStore().getJob(job.id))?.cancelled).toBe(0);

    // Second stop tests sweepExpiredApprovals backstop.
    const stop2 = await recordChallengeStop(getDb(), {
      jobId: job.id,
      site: 'tickets.example',
      url: 'https://tickets.example/checkout?step=2',
      fallbackUrl: 'https://tickets.example/checkout?step=2',
      documentLoader: 'loader-chat',
    });
    await runQueuedAction('request_takeover', { stop_id: stop2.id });
    const [approval2] = await getPendingApprovalsByAction(TAKEOVER_APPROVAL_ACTION);
    await getDb().run(
      'UPDATE pending_approvals SET expires_at = ? WHERE approval_id = ?',
      new Date(Date.now() - 10_000).toISOString(),
      approval2!.approval_id,
    );
    await sweepExpiredApprovals();
    expect((await getChallengeStop(getDb(), stop2.id))?.status).toBe('expired');
    expect(await new BrowserStore().hasTakeoverPageHold(job.id)).toBe(true);
  });

  it('exposes open_takeover in readBrowserJob and withdraws active takeover even on in_progress cancel_job', async () => {
    const page = makeFakePage({ url: 'https://tickets.example/checkout', loaderId: 'loader-cancel' });
    livePages.set(job.id, page);
    const stop = await recordChallengeStop(getDb(), {
      jobId: job.id,
      site: 'tickets.example',
      url: 'https://tickets.example/checkout',
      fallbackUrl: 'https://tickets.example/checkout',
      documentLoader: 'loader-cancel',
    });
    await runQueuedAction('request_takeover', { stop_id: stop.id });

    const view = await readBrowserJob(job.thread_id);
    expect(view?.state).toBe('awaiting_principal');
    expect(view?.open_takeover?.site).toBe('tickets.example');

    // Simulate an in-progress purchase commit so cancelBrowserJob returns in_progress.
    await getDb().run(
      `INSERT INTO gws_ea_browser_authorities(id,job_id,approval_id,kind,state,facts_json,bounds_json,exception_ids_json,attempt_id,expires_at,created_at)
       VALUES('auth-1',?, 'appr-1', 'checkout', 'committing', '{}', '{}', '[]', 'att-1', ?, ?)`,
      job.id,
      new Date(Date.now() + 60_000).toISOString(),
      new Date().toISOString(),
    );
    const cancelled = await cancelBrowserJob(job.thread_id);
    expect(cancelled.status).toBe('in_progress');
    expect((await getChallengeStop(getDb(), stop.id))?.status).toBe('withdrawn');
    expect(
      sent.some((entry) => entry.content.includes('"operation":"edit"') && entry.content.includes('Task cancelled')),
    ).toBe(true);
  });

  it('recovers pre-restart active takeovers as disconnected and supersedes stale open stops on startup', async () => {
    const activeStop = await recordChallengeStop(getDb(), {
      jobId: job.id,
      site: 'tickets.example',
      url: 'https://tickets.example/a',
      fallbackUrl: 'https://tickets.example/a',
      documentLoader: 'loader-1',
    });
    const claimed = await claimTakeover(getDb(), { stopId: activeStop.id, jobId: job.id });
    expect(claimed.ok).toBe(true);
    const openStop = await recordChallengeStop(getDb(), {
      jobId: job.id,
      site: 'tickets.example',
      url: 'https://tickets.example/b',
      fallbackUrl: 'https://tickets.example/b',
      documentLoader: 'loader-2',
    });

    await recoverBrowserTakeovers(queue);
    expect((await getChallengeStop(getDb(), activeStop.id))?.status).toBe('disconnected');
    expect((await getChallengeStop(getDb(), openStop.id))?.status).toBe('superseded');
  });

  it('inserts a recipe trace barrier on takeover so save_recipe refuses ranges spanning a takeover', async () => {
    const db = getDb();
    const trace0 = await reserveBrowserActionTrace(db, job.id, 'req-0');
    await trace0?.finish(
      {
        action: { kind: 'navigate', url: 'https://tickets.example/start' },
        targets: [],
        before: { url: 'https://tickets.example/start' },
        readOnly: true,
      },
      {
        generation: 1,
        url: 'https://tickets.example/start',
        tree: [],
        replayUrl: 'https://tickets.example/start' as never,
      },
    );

    const stop = await recordChallengeStop(db, {
      jobId: job.id,
      site: 'tickets.example',
      url: 'https://tickets.example/start',
      fallbackUrl: 'https://tickets.example/start',
      documentLoader: 'loader-r',
    });
    await claimTakeover(db, { stopId: stop.id, jobId: job.id });
    await settleActiveTakeover(stop.id, 'handed_back', { runtime: queue.runtime });

    const traceAfter = await reserveBrowserActionTrace(db, job.id, 'req-2');
    await traceAfter?.finish(
      {
        action: { kind: 'observe' },
        targets: [],
        before: { url: 'https://tickets.example/after' },
        readOnly: true,
      },
      {
        generation: 2,
        url: 'https://tickets.example/after',
        tree: [],
        replayUrl: 'https://tickets.example/after' as never,
      },
    );

    expect(traceAfter?.index).toBe(2);
    const context = makeBatchContext(makeFakePage({ url: 'https://tickets.example/after' }));
    await expect(
      saveBrowserRecipe(context, { name: 'across-takeover', first_action: 0, last_action: 2, parameters: [] }),
    ).rejects.toThrow(/without safe recorded locators and checkpoints/iu);
  });

  it('expires active takeovers past TTL via sweepBrowserTakeovers while preserving the tab with 120s grace', async () => {
    const page = makeFakePage({ url: 'https://tickets.example/checkout', loaderId: 'loader-exp' });
    livePages.set(job.id, page);
    const stop = await recordChallengeStop(getDb(), {
      jobId: job.id,
      site: 'tickets.example',
      url: 'https://tickets.example/checkout',
      fallbackUrl: 'https://tickets.example/checkout',
      documentLoader: 'loader-exp',
    });
    await runQueuedAction('request_takeover', { stop_id: stop.id });
    await getDb().run(
      'UPDATE gws_ea_browser_challenge_stops SET expires_at = ? WHERE id = ?',
      new Date(Date.now() - 1_000).toISOString(),
      stop.id,
    );
    await sweepBrowserTakeovers(queue);
    expect((await getChallengeStop(getDb(), stop.id))?.status).toBe('expired');
    expect(page.isClosed()).toBe(false);
    expect(await new BrowserStore().hasTakeoverPageHold(job.id)).toBe(true);
  });

  it('refuses request_takeover during held host-secret or open-purchase flows', async () => {
    const secretPage = makeFakePage({
      url: 'https://tickets.example/checkout',
      loaderId: 'loader-sec',
      secretInputValues: ['host-secret-pw'],
    });
    registerPageSecret(secretPage, 'host-secret-pw');
    livePages.set(job.id, secretPage);
    const stop1 = await recordChallengeStop(getDb(), {
      jobId: job.id,
      site: 'tickets.example',
      url: 'https://tickets.example/checkout',
      fallbackUrl: 'https://tickets.example/checkout',
      documentLoader: 'loader-sec',
    });
    expect(await runQueuedAction('request_takeover', { stop_id: stop1.id })).toMatchObject({
      status: 'refused',
      reason: 'secret_field',
    });
    releasePageSecret(secretPage, 'host-secret-pw');

    // Open purchase card refuses takeover.
    await getDb().run(
      `INSERT INTO gws_ea_browser_purchase_cards(id,job_id,request_id,status,facts_json,bounds_json,exception_ids_json,expires_at,created_at)
       VALUES('pcard-1',?, 'preq-1', 'open', '{"site":"tickets.example"}', '{}', '[]', ?, ?)`,
      job.id,
      new Date(Date.now() + 60_000).toISOString(),
      new Date().toISOString(),
    );
    expect(await runQueuedAction('request_takeover', { stop_id: stop1.id })).toMatchObject({
      status: 'refused',
      reason: 'purchase_blocked',
    });
  });

  it('records challenge stops only on interactive challenges for interactive requests, handles post-takeover suppression, and forwards on run_recipe', async () => {
    const db = getDb();
    const hcaptchaPage = makeFakePage({
      url: 'https://tickets.example/checkout',
      loaderId: 'loader-h',
      frames: [
        { url: () => 'https://tickets.example/checkout' },
        { url: () => 'https://newassets.hcaptcha.com/captcha/v1/abc/static/hcaptcha.html' },
      ],
      snapshotTree: { role: 'generic', children: [{ role: 'text', text: 'Complete purchase' }] },
    });

    // 1. watch_check and readOnly/siteAccess never record challenge stops.
    const watchContext: BrowserWatchExecutionContext = {
      kind: 'watch_check',
      job,
      session: browserSession,
      check: { id: 'chk-1' },
      signal: new AbortController().signal,
      deadline: Date.now() + 90_000,
      store: new BrowserStore(),
      runtime: queue.runtime,
      page: async () => hcaptchaPage,
      assertActive: async () => undefined,
      wakeWaiters: async () => undefined,
      remaining: () => 90_000,
    };
    const watchBatch = await executeBrowserBatch(
      watchContext,
      { actions: [{ kind: 'observe' }] },
      { page: hcaptchaPage, record: false, readOnly: true, siteAccess: async () => 'ordinary' },
    );
    expect(watchBatch).toMatchObject({ status: 'stopped', reason: 'challenge' });
    expect(watchBatch.challenge).toBeUndefined();
    expect(await db.all('SELECT * FROM gws_ea_browser_challenge_stops')).toEqual([]);

    // 2. Static 403 Access Denied stops with challenge but records zero stops.
    const static403Page = makeFakePage({
      url: 'https://tickets.example/denied',
      loaderId: 'loader-403',
      snapshotTree: { role: 'generic', children: [{ role: 'text', text: '403 Forbidden Access Denied' }] },
    });
    const static403Res = await executeBrowserBatch(
      makeBatchContext(static403Page),
      { actions: [{ kind: 'observe' }] },
      { record: false },
    );
    expect(static403Res).toMatchObject({ status: 'stopped', reason: 'challenge' });
    expect(static403Res.challenge).toBeUndefined();
    expect(await db.all('SELECT * FROM gws_ea_browser_challenge_stops')).toEqual([]);

    // 3. Passive Protected by reCAPTCHA footer completes without stopping or recording a stop.
    const passivePage = makeFakePage({
      url: 'https://tickets.example/form',
      loaderId: 'loader-passive',
      snapshotTree: {
        role: 'generic',
        children: [
          { role: 'text', text: 'This site is protected by reCAPTCHA and the Google Privacy Policy applies.' },
        ],
      },
    });
    const passiveRes = await executeBrowserBatch(
      makeBatchContext(passivePage),
      { actions: [{ kind: 'observe' }] },
      { record: false },
    );
    expect(passiveRes).toMatchObject({ status: 'completed' });
    expect(passiveRes.challenge).toBeUndefined();

    // 4. Interactive hCaptcha overlay records an open challenge stop and returns challenge metadata.
    const first = await executeBrowserBatch(
      makeBatchContext(hcaptchaPage),
      { actions: [{ kind: 'observe' }] },
      { record: false },
    );
    expect(first).toMatchObject({
      status: 'stopped',
      reason: 'challenge',
      challenge: { site: 'tickets.example', url: 'https://tickets.example/checkout' },
    });
    const stopId = first.challenge!.stop_id;

    // 5. After handed_back on the unchanged (url, document_loader), both observe and non-submitting
    // follow-up actions (such as scroll) complete cleanly so inline SPA CAPTCHA forms can proceed to submit.
    const claimed = await claimTakeover(db, { stopId, jobId: job.id });
    expect(claimed.ok).toBe(true);
    await settleActiveTakeover(stopId, 'handed_back', { runtime: queue.runtime });

    const postHandback = await executeBrowserBatch(
      makeBatchContext(hcaptchaPage),
      { actions: [{ kind: 'observe' }] },
      { record: false },
    );
    expect(postHandback).toMatchObject({ status: 'completed' });
    expect(postHandback.challenge).toBeUndefined();

    const postHandbackScroll = await executeBrowserBatch(
      makeBatchContext(hcaptchaPage),
      { actions: [{ kind: 'scroll', direction: 'down' }] },
      { record: false },
    );
    expect(postHandbackScroll).toMatchObject({ status: 'completed' });
    expect(postHandbackScroll.challenge).toBeUndefined();

    // 6. After cancelled on an unchanged document, immediate observe stops with challenge but suppresses a fresh stop_id.
    await db.run(
      `UPDATE gws_ea_browser_challenge_stops SET status = 'cancelled', suppression_cleared_at = NULL WHERE id = ?`,
      stopId,
    );
    const postCancel = await executeBrowserBatch(
      makeBatchContext(hcaptchaPage),
      { actions: [{ kind: 'observe' }] },
      { record: false },
    );
    expect(postCancel).toMatchObject({ status: 'stopped', reason: 'challenge' });
    expect(postCancel.challenge).toBeUndefined();

    // 7. After navigation to a new document loader, a new interactive challenge mints a fresh stop_id.
    const nextLoaderPage = makeFakePage({
      url: 'https://tickets.example/checkout',
      loaderId: 'loader-h2',
      frames: [
        { url: () => 'https://tickets.example/checkout' },
        { url: () => 'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2' },
      ],
      snapshotTree: { role: 'generic', children: [{ role: 'text', text: 'Complete purchase' }] },
    });
    const freshStop = await executeBrowserBatch(
      makeBatchContext(nextLoaderPage),
      { actions: [{ kind: 'observe' }] },
      { record: false },
    );
    expect(freshStop).toMatchObject({ status: 'stopped', reason: 'challenge' });
    expect(freshStop.challenge?.stop_id).toBeDefined();
    expect(freshStop.challenge?.stop_id).not.toBe(stopId);

    // 8. run_recipe forwards challenge metadata on checkpoint_failed.
    await db.run(
      `INSERT INTO gws_ea_browser_recipes(id,site,name,version,source_job_id,first_action,last_action,parameters_json,steps_json,read_only,created_at)
       VALUES('recipe_challenge', 'tickets.example', 'checkout', 1, ?, 0, 0, '[]', ?, 1, ?)`,
      job.id,
      JSON.stringify([
        {
          action: { kind: 'observe' },
          targets: [],
          before: { url: 'https://tickets.example/checkout' },
          after: { url: 'https://tickets.example/done' },
          readOnly: true,
        },
      ]),
      new Date().toISOString(),
    );
    const recipeRes = await executeRecipe(
      makeBatchContext(nextLoaderPage),
      { recipe_id: 'recipe_challenge', parameters: {} },
      { page: nextLoaderPage, record: false },
    );
    expect(recipeRes).toMatchObject({
      status: 'checkpoint_failed',
      found: { reason: 'challenge' },
      challenge: { stop_id: freshStop.challenge!.stop_id, site: 'tickets.example' },
    });
  });

  it('clears the 120s post-takeover grace window once a subsequent browser request completes', async () => {
    const page = makeFakePage({ url: 'https://tickets.example/checkout', loaderId: 'loader-grace' });
    livePages.set(job.id, page);
    const stop = await recordChallengeStop(getDb(), {
      jobId: job.id,
      site: 'tickets.example',
      url: 'https://tickets.example/checkout',
      fallbackUrl: 'https://tickets.example/checkout',
      documentLoader: 'loader-grace',
    });
    await runQueuedAction('request_takeover', { stop_id: stop.id });
    await settleActiveTakeover(stop.id, 'handed_back', { runtime: queue.runtime });
    expect(await new BrowserStore().hasTakeoverPageHold(job.id)).toBe(true);

    // Running a subsequent page-touching action clears the post-takeover grace window once it finishes.
    await runQueuedAction('request_consent', { stop_id: '00000000-0000-4000-8000-000000000009' });
    expect(await new BrowserStore().hasTakeoverPageHold(job.id)).toBe(false);
  });

  it('withdraws an active takeover cleanly when DM card delivery returns null or onActivate throws after claim', async () => {
    const page = makeFakePage({ url: 'https://tickets.example/checkout', loaderId: 'loader-fail-deliver' });
    livePages.set(job.id, page);
    const stop1 = await recordChallengeStop(getDb(), {
      jobId: job.id,
      site: 'tickets.example',
      url: 'https://tickets.example/checkout',
      fallbackUrl: 'https://tickets.example/checkout',
      documentLoader: 'loader-fail-deliver',
    });

    // Simulate adapter.deliver throwing so requestApproval returns null and cannot post a DM card.
    setDeliveryAdapter({
      async deliver() {
        throw new Error('Chat delivery unavailable');
      },
    });
    const res1 = await runQueuedAction('request_takeover', { stop_id: stop1.id });
    expect(res1).toMatchObject({ status: 'withdrawn', stop_id: stop1.id, site: 'tickets.example' });
    const stored1 = await getChallengeStop(getDb(), stop1.id);
    expect(stored1?.status).toBe('withdrawn');
    expect(stored1?.outcome_delivered_at).not.toBeNull();
    expect(await queue.leases.owned(job.id, 'tickets.example')).toBe(false);

    // Simulate sessionHooks.onActivate throwing after claimTakeover committed: stop rolls back to withdrawn & lease released.
    const stop2 = await recordChallengeStop(getDb(), {
      jobId: job.id,
      site: 'tickets.example',
      url: 'https://tickets.example/checkout',
      fallbackUrl: 'https://tickets.example/checkout',
      documentLoader: 'loader-fail-deliver',
    });
    const onSettleSpy = vi.fn(async () => undefined);
    configureTakeoverSessionHooks({
      onActivate: async () => {
        throw new Error('CDP attach exploded');
      },
      onSettle: onSettleSpy,
      closeAll: async () => undefined,
    });
    const res2 = await runQueuedAction('request_takeover', { stop_id: stop2.id });
    expect(res2.__error).toMatchObject({ code: 'handler-error' });
    const stored2 = await getChallengeStop(getDb(), stop2.id);
    expect(stored2?.status).toBe('withdrawn');
    expect(stored2?.outcome_delivered_at).not.toBeNull();
    expect(await queue.leases.owned(job.id, 'tickets.example')).toBe(false);
    expect(onSettleSpy).toHaveBeenCalledWith(expect.objectContaining({ id: stop2.id }), 'withdrawn', expect.anything());
  });

  it('covers request_takeover refusals (unknown_stop, window_closed, loader mismatch stop_used, takeover_limit, and unverified principal guard)', async () => {
    // 1. unknown_stop
    expect(
      await runQueuedAction('request_takeover', { stop_id: '00000000-0000-4000-8000-000000000099' }),
    ).toMatchObject({ status: 'refused', reason: 'unknown_stop' });

    // 2. window_closed supersedes open stops
    const stopClosed = await recordChallengeStop(getDb(), {
      jobId: job.id,
      site: 'tickets.example',
      url: 'https://tickets.example/checkout',
      fallbackUrl: 'https://tickets.example/checkout',
      documentLoader: 'loader-closed',
    });
    expect(await runQueuedAction('request_takeover', { stop_id: stopClosed.id })).toMatchObject({
      status: 'stopped',
      reason: 'window_closed',
    });
    expect((await getChallengeStop(getDb(), stopClosed.id))?.status).toBe('superseded');

    // 3. Navigated site / document loader mismatch returns stop_used and supersedes open stop
    const page = makeFakePage({ url: 'https://tickets.example/checkout', loaderId: 'loader-new' });
    livePages.set(job.id, page);
    const stopStale = await recordChallengeStop(getDb(), {
      jobId: job.id,
      site: 'tickets.example',
      url: 'https://tickets.example/checkout',
      fallbackUrl: 'https://tickets.example/checkout',
      documentLoader: 'loader-old',
    });
    expect(await runQueuedAction('request_takeover', { stop_id: stopStale.id })).toMatchObject({
      status: 'refused',
      reason: 'stop_used',
    });
    expect((await getChallengeStop(getDb(), stopStale.id))?.status).toBe('superseded');

    // 4. 4th request hits takeover_limit at the queued action boundary
    for (let i = 0; i < 3; i++) {
      const s = await recordChallengeStop(getDb(), {
        jobId: job.id,
        site: 'tickets.example',
        url: 'https://tickets.example/checkout',
        fallbackUrl: 'https://tickets.example/checkout',
        documentLoader: `loader-cap-${i}`,
      });
      await claimTakeover(getDb(), { stopId: s.id, jobId: job.id });
      await settleTakeover(getDb(), { stopId: s.id, targetStatus: 'handed_back' });
    }
    const fourth = await recordChallengeStop(getDb(), {
      jobId: job.id,
      site: 'tickets.example',
      url: 'https://tickets.example/checkout',
      fallbackUrl: 'https://tickets.example/checkout',
      documentLoader: 'loader-new',
    });
    expect(await runQueuedAction('request_takeover', { stop_id: fourth.id })).toMatchObject({
      status: 'refused',
      reason: 'takeover_limit',
    });

    // 5. browserTakeoverGuard denies when no verified principal is bound
    await getDb().run('DELETE FROM gws_ea_principal_users');
    const resNoPrincipal = await runQueuedAction('request_takeover', { stop_id: fourth.id });
    expect(resNoPrincipal.__error).toMatchObject({ code: 'forbidden' });
  });

  it('repairs unbound active stops and orphaned pending takeover approvals in recoverTakeoverOutcomes', async () => {
    const db = getDb();
    const stopWithApproval = await recordChallengeStop(db, {
      jobId: job.id,
      site: 'bind.example',
      url: 'https://bind.example/check',
      fallbackUrl: 'https://bind.example/check',
      documentLoader: 'loader-bind',
    });
    const claimedBind = await claimTakeover(db, { stopId: stopWithApproval.id, jobId: job.id });
    if (!claimedBind.ok) throw new Error('expected claim');
    await db.run(
      `INSERT INTO pending_approvals
       (approval_id, session_id, request_id, agent_group_id, action, payload, status, created_at, expires_at, title, question, options_json, channel_type, platform_id, platform_message_id)
       VALUES ('appr-bind', ?, 'req-bind', 'browser-t', ?, ?, 'pending', ?, ?, 'Security check on bind.example', 'q', '[]', 'gchat', 'spaces/principal', 'msg-bind')`,
      browserSession.id,
      TAKEOVER_APPROVAL_ACTION,
      JSON.stringify({ stopId: stopWithApproval.id, jobId: job.id }),
      new Date().toISOString(),
      new Date(Date.now() + 60_000).toISOString(),
    );

    const job2Session = (await resolveSystemSession('browser-t', 'system:a2a:main-t:unbound')).session;
    const job2 = (await new BrowserStore().jobForSession(job2Session))!;
    const stopUnbound = await recordChallengeStop(db, {
      jobId: job2.id,
      site: 'orphan.example',
      url: 'https://orphan.example/check',
      fallbackUrl: 'https://orphan.example/check',
      documentLoader: 'loader-orphan',
    });
    const claimedOrphan = await claimTakeover(db, { stopId: stopUnbound.id, jobId: job2.id });
    if (!claimedOrphan.ok) throw new Error('expected claim');

    // Orphaned pending approval pointing to an already-terminal stop.
    const terminalStop = await recordChallengeStop(db, {
      jobId: job2.id,
      site: 'done.example',
      url: 'https://done.example/check',
      fallbackUrl: 'https://done.example/check',
      documentLoader: 'loader-done',
    });
    await claimTakeover(db, { stopId: terminalStop.id, jobId: job2.id });
    await settleTakeover(db, { stopId: terminalStop.id, targetStatus: 'expired' });
    await db.run(
      `INSERT INTO pending_approvals
       (approval_id, session_id, request_id, agent_group_id, action, payload, status, created_at, expires_at, title, question, options_json, channel_type, platform_id, platform_message_id)
       VALUES ('appr-stale', ?, 'req-stale', 'browser-t', ?, ?, 'pending', ?, ?, 'Security check on done.example', 'q', '[]', 'gchat', 'spaces/principal', 'msg-stale')`,
      job2Session.id,
      TAKEOVER_APPROVAL_ACTION,
      JSON.stringify({ stopId: terminalStop.id, jobId: job2.id }),
      new Date().toISOString(),
      new Date(Date.now() + 60_000).toISOString(),
    );

    await recoverTakeoverOutcomes(queue);

    // 1. Bound matching approval to active stop.
    expect((await getChallengeStop(db, stopWithApproval.id))?.approval_id).toBe('appr-bind');
    expect((await getChallengeStop(db, stopWithApproval.id))?.status).toBe('active');
    // 2. Withdrew unbound active stop and released its site lease.
    expect((await getChallengeStop(db, stopUnbound.id))?.status).toBe('withdrawn');
    expect(await queue.leases.owned(job2.id, 'orphan.example')).toBe(false);
    // 3. Detached orphaned pending approval for already-terminal stop.
    expect(await db.get('SELECT 1 FROM pending_approvals WHERE approval_id = ?', 'appr-stale')).toBeUndefined();
  });

  it('keeps job and leased sites locked across onSettle teardown, enrolls site_busy waiters, wakes waiters once on settle/cancel, and fails closed if onSettle throws', async () => {
    const db = getDb();
    const page = makeFakePage({ url: 'https://tickets.example/checkout', loaderId: 'loader-race' });
    livePages.set(job.id, page);
    const stop = await recordChallengeStop(db, {
      jobId: job.id,
      site: 'tickets.example',
      url: 'https://tickets.example/checkout',
      fallbackUrl: 'https://tickets.example/checkout',
      documentLoader: 'loader-race',
    });
    await runQueuedAction('request_takeover', { stop_id: stop.id });

    // Competing job requests takeover on the same busy site -> gets site_busy AND enrolls as a site waiter.
    const waiterSession = (await resolveSystemSession('browser-t', 'system:a2a:main-t:waiter')).session;
    const waiterJob = (await new BrowserStore().jobForSession(waiterSession))!;
    const waiterPage = makeFakePage({ url: 'https://tickets.example/other', loaderId: 'loader-waiter' });
    livePages.set(waiterJob.id, waiterPage);
    const waiterStop = await recordChallengeStop(db, {
      jobId: waiterJob.id,
      site: 'tickets.example',
      url: 'https://tickets.example/other',
      fallbackUrl: 'https://tickets.example/other',
      documentLoader: 'loader-waiter',
    });
    const waiterReqId = `req-${++requestSeq}`;
    await queue.accept('request_takeover', { stop_id: waiterStop.id }, waiterSession, waiterReqId);
    await queue.idle();
    const waiterRow = await queue.store.request(browserRequestId(waiterSession.id, waiterReqId));
    expect(JSON.parse(waiterRow!.answer_json!).data).toMatchObject({ status: 'stopped', reason: 'site_busy' });
    expect(
      await db.get(
        'SELECT 1 FROM gws_ea_browser_site_waiters WHERE job_id = ? AND site = ?',
        waiterJob.id,
        'tickets.example',
      ),
    ).toBeDefined();

    // Hold onSettle in flight and verify:
    // (a) same-job queued action is blocked with takeover_active while onSettle runs,
    // (b) a third job's SiteLeaseStore.acquire cannot grab tickets.example while onSettle runs!
    let releaseTeardown!: () => void;
    let teardownStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      teardownStarted = resolve;
    });
    configureTakeoverSessionHooks({
      onActivate: async () => undefined,
      onSettle: async () => {
        teardownStarted();
        await new Promise<void>((resolve) => {
          releaseTeardown = resolve;
        });
      },
      closeAll: async () => undefined,
    });

    const settlePromise = settleActiveTakeover(stop.id, 'handed_back', { runtime: queue.runtime });
    await startedPromise;

    const thirdJobSession = (await resolveSystemSession('browser-t', 'system:a2a:main-t:third')).session;
    const thirdJob = (await new BrowserStore().jobForSession(thirdJobSession))!;
    const midTeardownAcquire = await queue.leases.acquire(thirdJob.id, 'https://tickets.example/page');
    expect(midTeardownAcquire.acquired).toBe(false);

    // Release teardown -> leases drop cleanly and BOTH waiting jobs get woken with browser_site_available.
    releaseTeardown();
    await settlePromise;
    expect(await queue.leases.owned(job.id, 'tickets.example')).toBe(false);
    const waiterNotes = await withExistingMailboxSession(waiterSession.agent_group_id, waiterSession.id, (mb) =>
      mb.getInboundHistory(10),
    );
    expect((waiterNotes ?? []).some((m) => m.content.includes('browser_site_available'))).toBe(true);

    // Cancelling a job with an active takeover wakes waiting jobs exactly ONCE (not twice).
    const wakeSpy = vi.spyOn(queue, 'wakeWaiters');
    const stopForCancel = await recordChallengeStop(db, {
      jobId: job.id,
      site: 'once.example',
      url: 'https://once.example/check',
      fallbackUrl: 'https://once.example/check',
      documentLoader: 'loader-once',
    });
    const oncePage = makeFakePage({ url: 'https://once.example/check', loaderId: 'loader-once' });
    livePages.set(job.id, oncePage);
    configureTakeoverSessionHooks(undefined);
    await runQueuedAction('request_takeover', { stop_id: stopForCancel.id });
    expect((await queue.leases.acquire(waiterJob.id, 'https://once.example/page')).acquired).toBe(false);
    wakeSpy.mockClear();
    await cancelBrowserJob(job.thread_id);
    const onceWakes = wakeSpy.mock.calls.filter(([ids]) => ids.includes(waiterJob.id));
    expect(onceWakes).toHaveLength(1);
    expect(onceWakes[0]?.[1]).toBe(`takeover:${stopForCancel.id}:withdrawn`);

    // Failing onSettle on handed_back closes the job tab fail-closed and clears grace.
    const failPage = makeFakePage({ url: 'https://fail.example/check', loaderId: 'loader-fail' });
    livePages.set(waiterJob.id, failPage);
    const failStop = await recordChallengeStop(db, {
      jobId: waiterJob.id,
      site: 'fail.example',
      url: 'https://fail.example/check',
      fallbackUrl: 'https://fail.example/check',
      documentLoader: 'loader-fail',
    });
    await claimTakeover(db, { stopId: failStop.id, jobId: waiterJob.id });
    configureTakeoverSessionHooks({
      onActivate: async () => undefined,
      onSettle: async () => {
        throw new Error('Teardown crashed before secret scan');
      },
      closeAll: async () => undefined,
    });
    await settleActiveTakeover(failStop.id, 'handed_back', { runtime: queue.runtime });
    expect(failPage.isClosed()).toBe(true);
    expect((await getChallengeStop(db, failStop.id))?.grace_until).toBeNull();
    await shutdownBrowserTakeovers(queue);
  });

  it('prefers sign_in_wall over challenge when both appear and blocks request_takeover while a prior takeover is settling', async () => {
    const db = getDb();
    const bothPage = makeFakePage({
      url: 'https://tickets.example/login',
      loaderId: 'loader-signin-captcha',
      frames: [
        { url: () => 'https://tickets.example/login' },
        { url: () => 'https://newassets.hcaptcha.com/captcha/v1/abc/static/hcaptcha.html' },
      ],
      snapshotTree: {
        role: 'generic',
        children: [{ role: 'text', text: 'Sign in to continue and verify you are human' }],
      },
    });
    const res = await executeBrowserBatch(
      makeBatchContext(bothPage),
      { actions: [{ kind: 'observe' }] },
      { record: false },
    );
    expect(res).toMatchObject({ status: 'stopped', reason: 'sign_in_wall' });
    expect(res.challenge).toBeUndefined();
    expect(await db.all('SELECT * FROM gws_ea_browser_challenge_stops')).toEqual([]);

    // Incidental optional sign-in prompt ("Please sign in to view your past orders.") must not mask a visible hCaptcha.
    const publicChallengeWithSidebar = makeFakePage({
      url: 'https://tickets.example/seats',
      loaderId: 'loader-public-sidebar',
      frames: [
        { url: () => 'https://tickets.example/seats' },
        { url: () => 'https://newassets.hcaptcha.com/captcha/v1/abc/static/hcaptcha.html' },
      ],
      snapshotTree: {
        role: 'generic',
        children: [{ role: 'text', text: 'Select seats. Please sign in to view your past orders.' }],
      },
    });
    const publicRes = await executeBrowserBatch(
      makeBatchContext(publicChallengeWithSidebar),
      { actions: [{ kind: 'observe' }] },
      { record: false },
    );
    expect(publicRes).toMatchObject({
      status: 'stopped',
      reason: 'challenge',
      challenge: { site: 'tickets.example', url: 'https://tickets.example/seats' },
    });
    await db.run('DELETE FROM gws_ea_browser_challenge_stops');

    const openStop = await recordChallengeStop(db, {
      jobId: job.id,
      site: 'tickets.example',
      url: 'https://tickets.example/check',
      fallbackUrl: 'https://tickets.example/check',
      documentLoader: 'loader-settling',
    });
    const page = makeFakePage({ url: 'https://tickets.example/check', loaderId: 'loader-settling' });
    livePages.set(job.id, page);
    const lock = beginTakeoverSettlementLock(job.id, ['tickets.example']);
    try {
      expect(await runQueuedAction('request_takeover', { stop_id: openStop.id })).toMatchObject({
        status: 'stopped',
        reason: 'takeover_active',
        repeat_safe: true,
      });
      expect((await getChallengeStop(db, openStop.id))?.status).toBe('open');
    } finally {
      lock.releaseAll();
    }
  });

  it('serializes cancelBrowserJob takeover teardown before closeJob and lease release, retains locks on stuck unscanned tabs, and retries pending leases/notices safely', async () => {
    const db = getDb();
    const otherSession = (await resolveSystemSession('browser-t', 'system:a2a:main-t:other-cancel')).session;
    const otherJob = (await new BrowserStore().jobForSession(otherSession))!;

    // 1. cancelBrowserJob keeps site leased until onSettle finishes, then closes job, then releases lease.
    const events: string[] = [];
    let releaseCancelTeardown!: () => void;
    let cancelTeardownEntered!: () => void;
    const cancelTeardownReady = new Promise<void>((resolve) => {
      cancelTeardownEntered = resolve;
    });
    const cancelPage = makeFakePage({ url: 'https://serial.example/check', loaderId: 'loader-serial' });
    livePages.set(job.id, cancelPage);
    const cancelStop = await recordChallengeStop(db, {
      jobId: job.id,
      site: 'serial.example',
      url: 'https://serial.example/check',
      fallbackUrl: 'https://serial.example/check',
      documentLoader: 'loader-serial',
    });
    await runQueuedAction('request_takeover', { stop_id: cancelStop.id });
    const origCloseJob = queue.runtime.closeJob.bind(queue.runtime);
    const closeSpy = vi.spyOn(queue.runtime, 'closeJob').mockImplementation(async (jobId) => {
      events.push('closeJob');
      await origCloseJob(jobId);
    });
    configureTakeoverSessionHooks({
      onActivate: async () => undefined,
      onSettle: async () => {
        events.push('onSettle:start');
        cancelTeardownEntered();
        await new Promise<void>((resolve) => {
          releaseCancelTeardown = resolve;
        });
        events.push('onSettle:end');
        return { safe: true };
      },
      closeAll: async () => undefined,
    });

    const cancelPromise = cancelBrowserJob(job.thread_id);
    await cancelTeardownReady;
    expect(events).toEqual(['onSettle:start']);
    expect((await queue.leases.acquire(otherJob.id, 'https://serial.example/page')).acquired).toBe(false);
    releaseCancelTeardown();
    await cancelPromise;
    expect(events).toEqual(['onSettle:start', 'onSettle:end', 'closeJob']);
    expect(await queue.leases.owned(job.id, 'serial.example')).toBe(false);
    closeSpy.mockRestore();

    // 2. Stuck open unscanned tab retains settlement lock and site lease until the page actually closes.
    const stuckSession = (await resolveSystemSession('browser-t', 'system:a2a:main-t:stuck')).session;
    const stuckJob = (await new BrowserStore().jobForSession(stuckSession))!;
    const stuckPage = makeFakePage({ url: 'https://stuck.example/check', loaderId: 'loader-stuck' });
    livePages.set(stuckJob.id, stuckPage);
    const stuckStop = await recordChallengeStop(db, {
      jobId: stuckJob.id,
      site: 'stuck.example',
      url: 'https://stuck.example/check',
      fallbackUrl: 'https://stuck.example/check',
      documentLoader: 'loader-stuck',
    });
    expect((await claimTakeover(db, { stopId: stuckStop.id, jobId: stuckJob.id })).ok).toBe(true);
    configureTakeoverSessionHooks({
      onActivate: async () => undefined,
      onSettle: async () => ({ safe: false, openPage: stuckPage }),
      closeAll: async () => undefined,
    });

    await settleActiveTakeover(stuckStop.id, 'handed_back', { runtime: queue.runtime });
    expect(isTakeoverSettlingForJob(stuckJob.id)).toBe(true);
    expect(await queue.leases.owned(stuckJob.id, 'stuck.example')).toBe(true);
    expect((await queue.leases.acquire(otherJob.id, 'https://stuck.example/page')).acquired).toBe(false);
    expect((await getChallengeStop(db, stuckStop.id))?.outcome_delivered_at).toBeNull();

    // Once the stalled page finally closes, the lock and leases release and the notice delivers.
    await stuckPage.close();
    await vi.waitFor(async () => {
      expect(isTakeoverSettlingForJob(stuckJob.id)).toBe(false);
      expect(await queue.leases.owned(stuckJob.id, 'stuck.example')).toBe(false);
      expect((await getChallengeStop(db, stuckStop.id))?.outcome_delivered_at).not.toBeNull();
    });

    // 3. recoverTakeoverOutcomes retries unreleased leases for pending outcomes AND isolates unwritable mailbox failures.
    const retrySession = (await resolveSystemSession('browser-t', 'system:a2a:main-t:retry')).session;
    const retryJob = (await new BrowserStore().jobForSession(retrySession))!;
    const retryStop = await recordChallengeStop(db, {
      jobId: retryJob.id,
      site: 'retry.example',
      url: 'https://retry.example/check',
      fallbackUrl: 'https://retry.example/check',
      documentLoader: 'loader-retry',
    });
    expect((await claimTakeover(db, { stopId: retryStop.id, jobId: retryJob.id })).ok).toBe(true);
    await settleTakeover(db, { stopId: retryStop.id, targetStatus: 'handed_back', releaseLeases: false });
    expect(await queue.leases.owned(retryJob.id, 'retry.example')).toBe(true);

    const brokenSession = (await resolveSystemSession('browser-t', 'system:a2a:main-t:broken')).session;
    const brokenJob = (await new BrowserStore().jobForSession(brokenSession))!;
    const brokenStop = await recordChallengeStop(db, {
      jobId: brokenJob.id,
      site: 'broken.example',
      url: 'https://broken.example/check',
      fallbackUrl: 'https://broken.example/check',
      documentLoader: 'loader-broken',
    });
    expect((await claimTakeover(db, { stopId: brokenStop.id, jobId: brokenJob.id })).ok).toBe(true);
    await settleTakeover(db, { stopId: brokenStop.id, targetStatus: 'disconnected', releaseLeases: false });
    const brokenDir = `${root}/v2-sessions/${brokenSession.agent_group_id}/${brokenSession.id}`;
    fs.rmSync(brokenDir, { recursive: true, force: true });
    fs.mkdirSync(`${brokenDir}/inbound.db`, { recursive: true });

    await expect(recoverTakeoverOutcomes(queue)).resolves.toBeUndefined();
    expect(await queue.leases.owned(retryJob.id, 'retry.example')).toBe(false);
    expect((await getChallengeStop(db, retryStop.id))?.outcome_delivered_at).not.toBeNull();
    expect((await getChallengeStop(db, brokenStop.id))?.outcome_delivered_at).toBeNull();

    // 4. Retrying an undelivered notice whose takeover lease was already released must NOT delete a newer lease on the same site.
    expect((await queue.leases.acquire(brokenJob.id, 'https://broken.example/next')).acquired).toBe(true);
    await expect(recoverTakeoverOutcomes(queue)).resolves.toBeUndefined();
    expect(await queue.leases.owned(brokenJob.id, 'broken.example')).toBe(true);

    // 5. recoverTakeoverOutcomes skips a stop whose onSettle teardown is currently in flight.
    const inflightSession = (await resolveSystemSession('browser-t', 'system:a2a:main-t:inflight-rec')).session;
    const inflightJob = (await new BrowserStore().jobForSession(inflightSession))!;
    const inflightStop = await recordChallengeStop(db, {
      jobId: inflightJob.id,
      site: 'inflight.example',
      url: 'https://inflight.example/check',
      fallbackUrl: 'https://inflight.example/check',
      documentLoader: 'loader-inflight-rec',
    });
    expect((await claimTakeover(db, { stopId: inflightStop.id, jobId: inflightJob.id })).ok).toBe(true);
    let releaseInflight!: () => void;
    let enteredInflight!: () => void;
    const inflightEntered = new Promise<void>((resolve) => {
      enteredInflight = resolve;
    });
    configureTakeoverSessionHooks({
      onActivate: async () => undefined,
      onSettle: async () => {
        enteredInflight();
        await new Promise<void>((resolve) => {
          releaseInflight = resolve;
        });
        return { safe: true };
      },
      closeAll: async () => undefined,
    });
    const inflightPromise = settleActiveTakeover(inflightStop.id, 'handed_back', { runtime: queue.runtime });
    await inflightEntered;
    await recoverTakeoverOutcomes(queue);
    expect((await getChallengeStop(db, inflightStop.id))?.outcome_delivered_at).toBeNull();
    releaseInflight();
    await inflightPromise;
    expect((await getChallengeStop(db, inflightStop.id))?.outcome_delivered_at).not.toBeNull();

    // 6. cancelBrowserJob still runs closeJob and all-job lease release even if outcome notice delivery fails.
    const cancelFailSession = (await resolveSystemSession('browser-t', 'system:a2a:main-t:cancel-fail-mail')).session;
    const cancelFailJob = (await new BrowserStore().jobForSession(cancelFailSession))!;
    const cancelFailPage = makeFakePage({ url: 'https://cmail.example/check', loaderId: 'loader-cmail' });
    livePages.set(cancelFailJob.id, cancelFailPage);
    const cancelFailStop = await recordChallengeStop(db, {
      jobId: cancelFailJob.id,
      site: 'cmail.example',
      url: 'https://cmail.example/check',
      fallbackUrl: 'https://cmail.example/check',
      documentLoader: 'loader-cmail',
    });
    expect((await claimTakeover(db, { stopId: cancelFailStop.id, jobId: cancelFailJob.id })).ok).toBe(true);
    expect((await queue.leases.acquire(cancelFailJob.id, 'https://extra-site.example/page')).acquired).toBe(true);
    const cfDir = `${root}/v2-sessions/${cancelFailSession.agent_group_id}/${cancelFailSession.id}`;
    fs.rmSync(cfDir, { recursive: true, force: true });
    fs.mkdirSync(`${cfDir}/inbound.db`, { recursive: true });
    configureTakeoverSessionHooks(undefined);

    await expect(cancelBrowserJob(cancelFailJob.thread_id)).rejects.toThrow();
    expect(cancelFailPage.isClosed()).toBe(true);
    expect(await queue.leases.owned(cancelFailJob.id, 'cmail.example')).toBe(false);
    expect(await queue.leases.owned(cancelFailJob.id, 'extra-site.example')).toBe(false);

    // 7. Cancelled job with stuck unscanned tab still wakes site waiters and delivers outcome once page closes,
    //    and racing loser settleActiveTakeover does not leak its settlement lock.
    const raceSession = (await resolveSystemSession('browser-t', 'system:a2a:main-t:race-lock')).session;
    const raceJob = (await new BrowserStore().jobForSession(raceSession))!;
    const racePage = makeFakePage({ url: 'https://racelock.example/check', loaderId: 'loader-racelock' });
    livePages.set(raceJob.id, racePage);
    const raceStop = await recordChallengeStop(db, {
      jobId: raceJob.id,
      site: 'racelock.example',
      url: 'https://racelock.example/check',
      fallbackUrl: 'https://racelock.example/check',
      documentLoader: 'loader-racelock',
    });
    expect((await claimTakeover(db, { stopId: raceStop.id, jobId: raceJob.id })).ok).toBe(true);
    expect((await queue.leases.acquire(otherJob.id, 'https://racelock.example/page')).acquired).toBe(false);
    configureTakeoverSessionHooks({
      onActivate: async () => undefined,
      onSettle: async () => ({ safe: false, openPage: racePage }),
      closeAll: async () => undefined,
    });
    await Promise.all([
      settleActiveTakeover(raceStop.id, 'handed_back', { runtime: queue.runtime }),
      settleActiveTakeover(raceStop.id, 'expired', { runtime: queue.runtime }),
    ]);
    expect(isTakeoverSettlingForJob(raceJob.id)).toBe(true);
    await racePage.close();
    await vi.waitFor(async () => {
      expect(isTakeoverSettlingForJob(raceJob.id)).toBe(false);
      expect(await queue.leases.owned(raceJob.id, 'racelock.example')).toBe(false);
      expect((await getChallengeStop(db, raceStop.id))?.outcome_delivered_at).not.toBeNull();
    });

    // Deferred unsafe cancellation still wakes site waiters and delivers outcome when tab eventually closes.
    const deferredCancelSession = (await resolveSystemSession('browser-t', 'system:a2a:main-t:def-cancel')).session;
    const deferredCancelJob = (await new BrowserStore().jobForSession(deferredCancelSession))!;
    const deferredCancelPage = makeFakePage({ url: 'https://defcancel.example/check', loaderId: 'loader-defcancel' });
    livePages.set(deferredCancelJob.id, deferredCancelPage);
    const deferredCancelStop = await recordChallengeStop(db, {
      jobId: deferredCancelJob.id,
      site: 'defcancel.example',
      url: 'https://defcancel.example/check',
      fallbackUrl: 'https://defcancel.example/check',
      documentLoader: 'loader-defcancel',
    });
    expect((await claimTakeover(db, { stopId: deferredCancelStop.id, jobId: deferredCancelJob.id })).ok).toBe(true);
    expect((await queue.leases.acquire(otherJob.id, 'https://defcancel.example/page')).acquired).toBe(false);
    const wakeSpy = vi.spyOn(queue, 'wakeWaiters');
    const closeNoop = vi.spyOn(queue.runtime, 'closeJob').mockResolvedValue(undefined);
    configureTakeoverSessionHooks({
      onActivate: async () => undefined,
      onSettle: async () => ({ safe: false, openPage: deferredCancelPage }),
      closeAll: async () => undefined,
    });
    await cancelBrowserJob(deferredCancelJob.thread_id);
    expect(isTakeoverSettlingForJob(deferredCancelJob.id)).toBe(true);
    expect((await getChallengeStop(db, deferredCancelStop.id))?.outcome_delivered_at).toBeNull();
    closeNoop.mockRestore();
    wakeSpy.mockClear();
    await deferredCancelPage.close();
    await vi.waitFor(async () => {
      expect(isTakeoverSettlingForJob(deferredCancelJob.id)).toBe(false);
      expect(await queue.leases.owned(deferredCancelJob.id, 'defcancel.example')).toBe(false);
      expect((await getChallengeStop(db, deferredCancelStop.id))?.outcome_delivered_at).not.toBeNull();
      expect(wakeSpy.mock.calls.some(([ids]) => ids.includes(otherJob.id))).toBe(true);
    });
    wakeSpy.mockRestore();

    // 8. Durable pendingWaiters survive after lease deletion and wake on recoverTakeoverOutcomes without deleting newer leases.
    const wakePersistSession = (await resolveSystemSession('browser-t', 'system:a2a:main-t:wake-persist')).session;
    const wakePersistJob = (await new BrowserStore().jobForSession(wakePersistSession))!;
    const wakePersistStop = await recordChallengeStop(db, {
      jobId: wakePersistJob.id,
      site: 'wakepersist.example',
      url: 'https://wakepersist.example/check',
      fallbackUrl: 'https://wakepersist.example/check',
      documentLoader: 'loader-wakepersist',
    });
    expect((await claimTakeover(db, { stopId: wakePersistStop.id, jobId: wakePersistJob.id })).ok).toBe(true);
    expect((await queue.leases.acquire(otherJob.id, 'https://wakepersist.example/page')).acquired).toBe(false);
    // Settle with releaseLeases: true (persists pendingWaiters in leased_sites_json) without calling wakeWaiters.
    await settleTakeover(db, { stopId: wakePersistStop.id, targetStatus: 'disconnected', releaseLeases: true });
    expect((await getChallengeStop(db, wakePersistStop.id))?.leased_sites_json).toContain(otherJob.id);
    // Job re-acquires the site before recovery runs; recovery must wake otherJob WITHOUT deleting the newer lease.
    expect((await queue.leases.acquire(wakePersistJob.id, 'https://wakepersist.example/next')).acquired).toBe(true);
    const wakePersistSpy = vi.spyOn(queue, 'wakeWaiters');
    await recoverTakeoverOutcomes(queue);
    expect(wakePersistSpy.mock.calls.some(([ids]) => ids.includes(otherJob.id))).toBe(true);
    expect(await queue.leases.owned(wakePersistJob.id, 'wakepersist.example')).toBe(true);
    expect((await getChallengeStop(db, wakePersistStop.id))?.leased_sites_json).toBe('[]');
    wakePersistSpy.mockRestore();

    // 9. A failing waiter wake in recoverTakeoverOutcomes does NOT block delivering the owning job's handback notice,
    //    and keeps pendingWaiters durable for the next sweep.
    const wakeErrSession = (await resolveSystemSession('browser-t', 'system:a2a:main-t:wake-err')).session;
    const wakeErrJob = (await new BrowserStore().jobForSession(wakeErrSession))!;
    const wakeErrStop = await recordChallengeStop(db, {
      jobId: wakeErrJob.id,
      site: 'wakeerr.example',
      url: 'https://wakeerr.example/check',
      fallbackUrl: 'https://wakeerr.example/check',
      documentLoader: 'loader-wakeerr',
    });
    expect((await claimTakeover(db, { stopId: wakeErrStop.id, jobId: wakeErrJob.id })).ok).toBe(true);
    expect((await queue.leases.acquire(otherJob.id, 'https://wakeerr.example/page')).acquired).toBe(false);
    await settleTakeover(db, { stopId: wakeErrStop.id, targetStatus: 'handed_back', releaseLeases: true });
    const failingWake = vi.spyOn(queue, 'wakeWaiters').mockRejectedValueOnce(new Error('Waiter mailbox down'));
    await recoverTakeoverOutcomes(queue);
    expect((await getChallengeStop(db, wakeErrStop.id))?.outcome_delivered_at).not.toBeNull();
    const wakeErrNotes = await withExistingMailboxSession(wakeErrSession.agent_group_id, wakeErrSession.id, (mb) =>
      mb.getInboundHistory(10),
    );
    expect((wakeErrNotes ?? []).some((m) => m.content.includes('The principal handed the tab back.'))).toBe(true);
    expect((await getChallengeStop(db, wakeErrStop.id))?.leased_sites_json).toContain(otherJob.id);
    // Next sweep succeeds waking otherJob with the stop-scoped event ID and clears pendingWaiters.
    await recoverTakeoverOutcomes(queue);
    expect(failingWake).toHaveBeenLastCalledWith([otherJob.id], takeoverWaiterEventId(wakeErrStop.id, 'handed_back'));
    expect((await getChallengeStop(db, wakeErrStop.id))?.leased_sites_json).toBe('[]');
    failingWake.mockRestore();

    // 10. Unsafe cancel keeps the release barrier closed when queue.interruptJob fails mid-loop,
    //     and retries interruption for remaining requests before releasing leases or waking waiters.
    const interruptErrSession = (await resolveSystemSession('browser-t', 'system:a2a:main-t:interrupt-err')).session;
    const interruptErrJob = (await new BrowserStore().jobForSession(interruptErrSession))!;
    const unsafePage = makeFakePage({ url: 'https://interrupterr.example/check' });
    livePages.set(interruptErrJob.id, unsafePage);
    const interruptErrStop = await recordChallengeStop(db, {
      jobId: interruptErrJob.id,
      site: 'interrupterr.example',
      url: 'https://interrupterr.example/check',
      fallbackUrl: 'https://interrupterr.example/check',
      documentLoader: 'loader-interrupterr',
    });
    expect((await claimTakeover(db, { stopId: interruptErrStop.id, jobId: interruptErrJob.id })).ok).toBe(true);
    expect((await queue.leases.acquire(interruptErrJob.id, 'https://interrupterr.example/check')).acquired).toBe(true);
    expect((await queue.leases.acquire(otherJob.id, 'https://interrupterr.example/page')).acquired).toBe(false);
    // Seed two pending requests on interruptErrJob so a failure on request #1 leaves request #2 unvisited.
    const store = new BrowserStore(db);
    expect(await store.accept(interruptErrJob, interruptErrSession, 'req-interrupt-1', 'observe', {}, 30_000)).toBe(
      true,
    );
    expect(await store.accept(interruptErrJob, interruptErrSession, 'req-interrupt-2', 'observe', {}, 30_000)).toBe(
      true,
    );
    const req1Id = browserRequestId(interruptErrSession.id, 'req-interrupt-1');
    const req2Id = browserRequestId(interruptErrSession.id, 'req-interrupt-2');
    configureTakeoverSessionHooks({
      onActivate: () => undefined,
      onSettle: async () => ({ safe: false, openPage: unsafePage }),
      closeAll: () => undefined,
    });
    const origAnswer = queue.store.answer.bind(queue.store);
    const answerSpy = vi
      .spyOn(queue.store, 'answer')
      .mockRejectedValueOnce(new Error('DB write failed on first interrupted request'))
      .mockImplementation(origAnswer);
    const interruptWakeSpy = vi.spyOn(queue, 'wakeWaiters');
    await expect(cancelBrowserJob(interruptErrJob.thread_id, store)).rejects.toThrow(
      'DB write failed on first interrupted request',
    );
    // Tab closed during request #1, but interruption did NOT finish -> barrier stayed closed, leases held, no wake!
    expect(unsafePage.isClosed()).toBe(true);
    expect(isTakeoverLockRetained(interruptErrStop.id)).toBe(true);
    expect(await queue.leases.owned(interruptErrJob.id, 'interrupterr.example')).toBe(true);
    expect(new Set((await store.pending(interruptErrJob.id)).map((r) => r.id))).toEqual(new Set([req1Id, req2Id]));
    expect(interruptWakeSpy.mock.calls.some(([ids]) => ids.includes(otherJob.id))).toBe(false);

    // Sweep retries interruption for all remaining pending requests, then releases leases and wakes otherJob.
    await recoverTakeoverOutcomes(queue);
    expect(await store.pending(interruptErrJob.id)).toEqual([]);
    expect(isTakeoverLockRetained(interruptErrStop.id)).toBe(false);
    expect(await queue.leases.owned(interruptErrJob.id, 'interrupterr.example')).toBe(false);
    expect(interruptWakeSpy).toHaveBeenCalledWith(
      [otherJob.id],
      takeoverWaiterEventId(interruptErrStop.id, 'withdrawn'),
    );
    answerSpy.mockRestore();
    interruptWakeSpy.mockRestore();
  });
});

describe('errand takeover control, payment revocation, fenced handback, decision wake recovery, and hold sweep', () => {
  afterEach(() => {
    resetErrandControlHooks();
  });

  async function seedErrand(
    id: string,
    identityContext: 'guest' | 'assistant' | 'principal' = 'principal',
  ): Promise<ErrandControlCoordinator> {
    const db = getDb();
    const coordinator = new ErrandControlCoordinator(db);
    const created = await coordinator.createErrand({
      id,
      threadId: `thread-${id}`,
      sourceAgentGroupId: 'main-t',
      isMainDelegator: true,
      title: `Errand ${id}`,
      goal: 'Complete checkout',
      identityContext,
      mandate: {
        spend: { mode: 'up_to', currency: 'USD', maxMinor: 25_000 },
        effects: ['navigate', 'fill', 'choose', 'accept_terms', 'book', 'pay_via_pay_tool'],
      },
    });
    if (!created.ok) throw new Error(created.message);
    const now = new Date().toISOString();
    await db.run(
      `INSERT INTO sessions (id, agent_group_id, messaging_group_id, thread_id, agent_provider, status, container_status, last_active, created_at)
       VALUES (?, 'browser-t', NULL, ?, 'claude', 'active', 'idle', ?, ?)`,
      `sess-${id}`,
      `thread-${id}`,
      now,
      now,
    );
    await db.run(
      `INSERT INTO gws_ea_browser_jobs (id, thread_id, browser_session_id, source_agent_group_id, cancelled, created_at, updated_at)
       VALUES (?, ?, ?, 'main-t', 0, ?, ?)`,
      id,
      `thread-${id}`,
      `sess-${id}`,
      now,
      now,
    );
    return coordinator;
  }

  async function seedPaymentIntent(
    intentId: string,
    errandId: string,
    state: string,
    externalRequestId: string | null = 'ext-req-1',
  ): Promise<void> {
    const now = new Date().toISOString();
    await getDb().run(
      `INSERT INTO gws_ea_browser_payment_intents (
        id, job_id, request_id, attempt_seq, site, provider_id, approval_mode, instrument_kind,
        state, cancel_requested, idempotency_key, external_request_id, facts_json, bounds_json, surface_json,
        expires_at, created_at, updated_at
      ) VALUES (
        ?, ?, ?, 1, 'tix.africa', 'link', 'external', 'card',
        ?, 0, ?, ?, '{"currency":"USD","totalText":"42.00"}', '{}', '{}',
        '2026-12-15T12:00:00.000Z', ?, ?
      )`,
      intentId,
      errandId,
      `req-${intentId}`,
      state,
      `idem-${intentId}`,
      externalRequestId,
      now,
      now,
    );
  }

  it('rolls back principal_claiming cleanly on racing profile_leased_by_other during beginErrandTakeoverClaim', async () => {
    const coordinator = await seedErrand('errand-race-lease-a', 'principal');
    await seedErrand('errand-race-lease-b', 'principal');
    const stateChanges: Array<{ id: string; controller: string; epoch: number }> = [];

    configureErrandControlHooks({
      onStateChange: (e) => stateChanges.push({ id: e.id, controller: e.controller, epoch: e.control_epoch }),
      onYieldAgent: async (errandId) => {
        if (errandId !== 'errand-race-lease-b') return;
        // Simulate errand A winning the principal profile lease while errand B is mid-yield.
        await coordinator.requestTakeControl('errand-race-lease-a', 1);
        await coordinator.markInputDrained('errand-race-lease-a');
        await coordinator.confirmPrincipalControl('errand-race-lease-a', 2);
      },
    });

    const result = await beginErrandTakeoverClaim({ errandId: 'errand-race-lease-b', expectedEpoch: 1 });
    expect(result.status).toBe('rejected');
    if (result.status === 'rejected') {
      expect(result.reason).toBe('profile_leased_by_other');
      expect(result.leaseHolderErrandId).toBe('errand-race-lease-a');
      expect(result.errand?.controller).toBe('agent');
      expect(result.errand?.control_epoch).toBe(2);
    }
    expect((await coordinator.getErrand('errand-race-lease-b'))?.controller).toBe('agent');
    expect(stateChanges.at(-1)).toEqual({ id: 'errand-race-lease-b', controller: 'agent', epoch: 2 });
  });

  it('fails closed in confirmErrandClaimWithPaymentCancel when no remote provider can revoke the pre-press intent, and exposes getPendingPrePressPayment', async () => {
    const coordinator = await seedErrand('errand-fail-closed-pay', 'principal');
    await seedPaymentIntent('pi-fail-1', 'errand-fail-closed-pay', 'awaiting_approval', 'ext-1');

    expect(await getPendingPrePressPayment('errand-fail-closed-pay')).toEqual({
      amountSummary: 'USD 42.00',
      count: 1,
    });

    const claim = await beginErrandTakeoverClaim({ errandId: 'errand-fail-closed-pay', expectedEpoch: 1 });
    expect(claim.status).toBe('confirm_cancel_payment');
    if (claim.status !== 'confirm_cancel_payment') return;

    // Without onCancelRemotePayment and without a registered provider, revokeIntentInProvider returns false -> fail closed.
    const confirmed = await confirmErrandClaimWithPaymentCancel({
      errandId: 'errand-fail-closed-pay',
      expectedEpoch: claim.errand.control_epoch,
    });
    expect(confirmed.status).toBe('failed');
    if (confirmed.status === 'failed') {
      expect(confirmed.reason).toBe('remote_payment_cancel_failed');
    }
    const intent = await getDb().get<{ state: string }>(
      "SELECT state FROM gws_ea_browser_payment_intents WHERE id = 'pi-fail-1'",
    );
    expect(intent?.state).toBe('revoking');
    expect((await coordinator.getErrand('errand-fail-closed-pay'))?.controller).toBe('principal_claiming');
  });

  it('preserves post-press scoped 3DS and unknown effect across confirmErrandClaimWithPaymentCancel retries', async () => {
    await seedErrand('errand-retry-3ds', 'principal');
    await seedPaymentIntent('pi-retry-1', 'errand-retry-3ds', 'issuing', 'ext-r1');
    await seedPaymentIntent('pi-retry-2', 'errand-retry-3ds', 'revoking', 'ext-r2');

    const cancelAttempts = new Map<string, number>();
    configureErrandControlHooks({
      onCancelRemotePayment: async (intent) => {
        const count = (cancelAttempts.get(intent.id) ?? 0) + 1;
        cancelAttempts.set(intent.id, count);
        if (intent.id === 'pi-retry-1') return { cancelled: false, alreadySubmitted: true };
        if (count === 1) return { cancelled: false, reason: 'transient_network' };
        return { cancelled: true };
      },
    });

    const claim = await beginErrandTakeoverClaim({ errandId: 'errand-retry-3ds', expectedEpoch: 1 });
    expect(claim.status).toBe('confirm_cancel_payment');
    if (claim.status !== 'confirm_cancel_payment') return;

    // First attempt: pi-retry-1 becomes unconfirmed, pi-retry-2 fails transiently.
    const first = await confirmErrandClaimWithPaymentCancel({
      errandId: 'errand-retry-3ds',
      expectedEpoch: claim.errand.control_epoch,
    });
    expect(first.status).toBe('failed');

    // Second attempt: only pi-retry-2 is pre-press; persisted unconfirmed pi-retry-1 keeps scoped3ds = true and effect_state = 'unknown'.
    const second = await confirmErrandClaimWithPaymentCancel({
      errandId: 'errand-retry-3ds',
      expectedEpoch: claim.errand.control_epoch,
    });
    expect(second.status).toBe('claimed');
    if (second.status === 'claimed') {
      expect(second.scoped3ds).toBe(true);
      expect(second.errand.effect_state).toBe('unknown');
      expect(second.errand.effect_attempt_id).toMatch(/^eff-/u);
    }
  });

  it('fences stale-epoch handback before running drain, scrub, reset, or close hooks across all modes', async () => {
    const coordinator = await seedErrand('errand-fenced-hb', 'principal');
    await coordinator.requestTakeControl('errand-fenced-hb', 1);
    await coordinator.markInputDrained('errand-fenced-hb');
    await coordinator.confirmPrincipalControl('errand-fenced-hb', 2);

    const drained = vi.fn();
    const scrubbed = vi.fn().mockResolvedValue({ scrubbedCount: 0, unreadableFrame: false, permanentlyTainted: false });
    const reset = vi.fn();
    const closed = vi.fn();
    configureErrandControlHooks({
      onDrainInput: drained,
      onScrubErrandTabs: scrubbed,
      onResetErrandRefs: reset,
      onCloseErrandTabs: closed,
    });

    for (const mode of ['keep_paused', 'continue', 'finished', 'cancel'] as const) {
      const stale = await handbackErrand({
        errandId: 'errand-fenced-hb',
        expectedEpoch: 1,
        mode,
        possibleSubmission: true,
      });
      expect(stale).toEqual({ ok: false, reason: 'stale_epoch' });
    }
    expect(drained).not.toHaveBeenCalled();
    expect(scrubbed).not.toHaveBeenCalled();
    expect(reset).not.toHaveBeenCalled();
    expect(closed).not.toHaveBeenCalled();
    expect((await coordinator.getErrand('errand-fenced-hb'))?.effect_state).toBe('none');

    // Valid epoch finished bumps epoch, folds possibleSubmission, and runs teardown once.
    const done = await handbackErrand({
      errandId: 'errand-fenced-hb',
      expectedEpoch: 2,
      mode: 'finished',
      possibleSubmission: true,
    });
    expect(done.ok).toBe(true);
    if (done.ok) {
      expect(done.errand.controller).toBe('completed');
      expect(done.errand.control_epoch).toBe(3);
      expect(done.errand.effect_state).toBe('unknown');
    }
    expect(drained).toHaveBeenCalledTimes(1);
    expect(scrubbed).toHaveBeenCalledTimes(1);
    expect(reset).toHaveBeenCalledTimes(1);
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it('recovers failed decision wakes via both same-answer replay and recoverPendingErrandDecisionWakes', async () => {
    const coordinator = await seedErrand('errand-wake-1', 'assistant');
    await seedErrand('errand-wake-2', 'assistant');

    const d1 = await openErrandDecision({
      errandId: 'errand-wake-1',
      expectedEpoch: 1,
      kind: 'decide',
      prompt: { title: 'Confirm seat?' },
    });
    const d2 = await openErrandDecision({
      errandId: 'errand-wake-2',
      expectedEpoch: 1,
      kind: 'decide',
      prompt: { title: 'Confirm meal?' },
    });
    if (!d1.ok || !d2.ok) throw new Error('failed to open decisions');

    const wakeSpy = vi.fn().mockRejectedValueOnce(new Error('mailbox down')).mockResolvedValueOnce(undefined);
    configureErrandControlHooks({ onWakeErrandAgent: wakeSpy });

    // First answer commits the decision, but wake fails -> wake_delivered_at stays NULL.
    await expect(
      answerErrandDecision({
        errandId: 'errand-wake-1',
        decisionId: d1.decision.id,
        expectedEpoch: 1,
        answer: { choice: 'window' },
        source: 'web',
      }),
    ).rejects.toThrow('mailbox down');
    expect((await coordinator.listUndeliveredAnsweredDecisions()).map((d) => d.id)).toEqual([d1.decision.id]);

    // Same-answer replay succeeds and marks wake_delivered_at.
    const replayed = await answerErrandDecision({
      errandId: 'errand-wake-1',
      decisionId: d1.decision.id,
      expectedEpoch: 1,
      answer: { choice: 'window' },
      source: 'web',
    });
    expect(replayed.ok).toBe(true);
    expect(await coordinator.listUndeliveredAnsweredDecisions()).toEqual([]);

    // Second decision fails wake initially, then recoverPendingErrandDecisionWakes retries and delivers it.
    wakeSpy.mockRejectedValueOnce(new Error('mailbox down 2')).mockResolvedValueOnce(undefined);
    await expect(
      answerErrandDecision({
        errandId: 'errand-wake-2',
        decisionId: d2.decision.id,
        expectedEpoch: 1,
        answer: { choice: 'veg' },
        source: 'chat',
      }),
    ).rejects.toThrow('mailbox down 2');

    const recovered = await recoverPendingErrandDecisionWakes();
    expect(recovered).toEqual([d2.decision.id]);
    expect(await coordinator.listUndeliveredAnsweredDecisions()).toEqual([]);
  });

  it('skips resumed holds and isolates close failures in sweepBrowserErrandHolds', async () => {
    const coordinator = await seedErrand('errand-sweep-resumed', 'assistant');
    await seedErrand('errand-sweep-failclose', 'guest');
    await seedErrand('errand-sweep-ok', 'guest');

    const t0 = new Date('2026-12-14T10:00:00.000Z');
    const tExpired = new Date('2026-12-14T13:00:00.000Z');

    for (const id of ['errand-sweep-resumed', 'errand-sweep-failclose', 'errand-sweep-ok']) {
      await coordinator.requestTakeControl(id, 1, t0);
      await coordinator.markInputDrained(id, t0);
      await coordinator.confirmPrincipalControl(id, 2, { now: t0, holdTtlMs: 60_000 });
      await coordinator.pausePrincipalControl(id, 2, t0);
    }

    // Move errand-sweep-resumed back to active principal before sweep cancels it.
    await coordinator.resumeFromPause('errand-sweep-resumed', 2, t0);

    const closedIds: string[] = [];
    configureErrandControlHooks({
      onCloseErrandTabs: async (errandId) => {
        closedIds.push(errandId);
        if (errandId === 'errand-sweep-failclose') {
          throw new Error('tab close crashed');
        }
      },
    });

    const swept = await sweepBrowserErrandHolds(tExpired);
    expect(new Set(swept)).toEqual(new Set(['errand-sweep-failclose', 'errand-sweep-ok']));
    expect(closedIds).not.toContain('errand-sweep-resumed');
    expect(closedIds).toContain('errand-sweep-failclose');
    expect(closedIds).toContain('errand-sweep-ok');
    expect((await coordinator.getErrand('errand-sweep-resumed'))?.controller).toBe('principal');
    expect((await coordinator.getErrand('errand-sweep-failclose'))?.controller).toBe('cancelled');
    expect((await coordinator.getErrand('errand-sweep-ok'))?.controller).toBe('cancelled');
  });

  it('scrubs every live tab from existingPagesForErrand and closes the job if any tab has an unreadable frame', async () => {
    await seedErrand('errand-multitab-scrub', 'guest');
    const tab1 = makeFakePage({ url: 'https://shop.example/a', secretInputValues: ['pw-1'] });
    const tab2 = makeFakePage({ url: 'https://shop.example/b', unreadableFrame: true });
    const closeSpy = vi.spyOn(queue.runtime, 'closeJob').mockImplementation(async () => {
      await tab1.close();
      await tab2.close();
    });
    const runtimeWithMulti = queue.runtime as unknown as {
      existingPagesForErrand?: (errandId: string) => readonly Page[];
    };
    runtimeWithMulti.existingPagesForErrand = (id) => (id === 'errand-multitab-scrub' ? [tab1, tab2] : []);

    try {
      const beforeHandles = await tab1.locator('input').elementHandles();
      expect(await beforeHandles[0]?.inputValue()).toBe('pw-1');

      const claim = await beginErrandTakeoverClaim({ errandId: 'errand-multitab-scrub', expectedEpoch: 1 });
      expect(claim.status).toBe('claimed');
      expect(closeSpy).toHaveBeenCalledWith('errand-multitab-scrub');

      const afterHandles = await tab1.locator('input').elementHandles();
      expect(await afterHandles[0]?.inputValue()).toBe('');
      expect(redactPageText(tab1, 'secret pw-1 here')).not.toContain('pw-1');
    } finally {
      delete runtimeWithMulti.existingPagesForErrand;
      closeSpy.mockRestore();
    }
  });

  it('refuses to transfer control on Claim, PaymentCancel, and Continue when an unreadable tab fails to close, and succeeds on retry once closed', async () => {
    const coordinator = await seedErrand('errand-unreadable-claim', 'guest');
    await seedErrand('errand-unreadable-continue', 'guest');
    const badTabClaim = makeFakePage({ url: 'https://shop.example/a', unreadableFrame: true });
    const badTabContinue = makeFakePage({ url: 'https://shop.example/b', unreadableFrame: true });

    let shouldFailClose = true;
    const closeSpy = vi.spyOn(queue.runtime, 'closeJob').mockImplementation(async (id) => {
      if (shouldFailClose) throw new Error('CDP close failed');
      if (id === 'errand-unreadable-claim') await badTabClaim.close();
      if (id === 'errand-unreadable-continue') await badTabContinue.close();
    });
    const runtimeWithMulti = queue.runtime as unknown as {
      existingPagesForErrand?: (errandId: string) => readonly Page[];
    };
    runtimeWithMulti.existingPagesForErrand = (id) => {
      if (id === 'errand-unreadable-claim') return [badTabClaim];
      if (id === 'errand-unreadable-continue') return [badTabContinue];
      return [];
    };

    try {
      // Claim fails closed when unreadable tab cannot be closed, retaining principal_claiming fence.
      const failedClaim = await beginErrandTakeoverClaim({ errandId: 'errand-unreadable-claim', expectedEpoch: 1 });
      expect(failedClaim.status).toBe('rejected');
      if (failedClaim.status === 'rejected') {
        expect(failedClaim.reason).toBe('unreadable_tab_open');
      }
      expect((await coordinator.getErrand('errand-unreadable-claim'))?.controller).toBe('principal_claiming');

      // Once tab closure works, retrying claim at the claiming epoch completes the transfer.
      shouldFailClose = false;
      const retriedClaim = await beginErrandTakeoverClaim({ errandId: 'errand-unreadable-claim', expectedEpoch: 2 });
      expect(retriedClaim.status).toBe('claimed');
      expect((await coordinator.getErrand('errand-unreadable-claim'))?.controller).toBe('principal');

      // Continue also fails closed while unreadable tab remains open, retaining principal fence, then succeeds once closed.
      await coordinator.requestTakeControl('errand-unreadable-continue', 1);
      await coordinator.markInputDrained('errand-unreadable-continue');
      await coordinator.confirmPrincipalControl('errand-unreadable-continue', 2);
      shouldFailClose = true;
      const failedContinue = await handbackErrand({
        errandId: 'errand-unreadable-continue',
        expectedEpoch: 2,
        mode: 'continue',
      });
      expect(failedContinue).toEqual({ ok: false, reason: 'unreadable_tab_open' });
      expect((await coordinator.getErrand('errand-unreadable-continue'))?.controller).toBe('principal');

      shouldFailClose = false;
      const retriedContinue = await handbackErrand({
        errandId: 'errand-unreadable-continue',
        expectedEpoch: 2,
        mode: 'continue',
      });
      expect(retriedContinue.ok).toBe(true);
      if (retriedContinue.ok) {
        expect(retriedContinue.errand.controller).toBe('agent');
      }
    } finally {
      delete runtimeWithMulti.existingPagesForErrand;
      closeSpy.mockRestore();
    }
  });

  it('advances recoverPendingErrandDecisionWakes past 50 failing wakes via keyset pagination without retiring failed rows', async () => {
    const coordinator = await seedErrand('errand-wake-page-0', 'guest');
    const failingDecisionIds = new Set<string>();
    const succeedingDecisionIds: string[] = [];

    for (let i = 0; i < 52; i += 1) {
      const id = `errand-wake-page-${i}`;
      if (i > 0) await seedErrand(id, 'guest');
      const opened = await openErrandDecision({
        errandId: id,
        expectedEpoch: 1,
        kind: 'decide',
        prompt: { title: `Pick ${i}` },
      });
      if (!opened.ok) throw new Error(opened.reason);
      const answered = await coordinator.answerDecision({
        errandId: id,
        decisionId: opened.decision.id,
        expectedEpoch: 1,
        answer: { choice: `opt-${i}` },
        now: new Date(Date.UTC(2026, 11, 14, 10, 0, i)),
      });
      if (!answered.ok) throw new Error(answered.reason);
      if (i < 50) failingDecisionIds.add(opened.decision.id);
      else succeedingDecisionIds.push(opened.decision.id);
    }

    configureErrandControlHooks({
      onWakeErrandAgent: async (_errand, _reason, payload) => {
        const decisionId = typeof payload?.decision_id === 'string' ? payload.decision_id : '';
        if (failingDecisionIds.has(decisionId)) {
          throw new Error('transient mailbox failure');
        }
      },
    });

    const delivered = await recoverPendingErrandDecisionWakes();
    expect(delivered).toEqual(succeedingDecisionIds);
    // All 50 failing rows remain undelivered and eligible for retry on future sweeps.
    expect(await coordinator.listUndeliveredAnsweredDecisions(100)).toHaveLength(50);
  });

  it('does not retire an undelivered answered decision across a takeover claim and abort, and delivers it after abort', async () => {
    const coordinator = await seedErrand('errand-abort-wake', 'guest');
    const opened = await openErrandDecision({
      errandId: 'errand-abort-wake',
      expectedEpoch: 1,
      kind: 'decide',
      prompt: { title: 'Confirm seat' },
    });
    if (!opened.ok) throw new Error(opened.reason);

    const wakeSpy = vi.fn().mockRejectedValueOnce(new Error('mailbox down')).mockResolvedValue(undefined);
    configureErrandControlHooks({ onWakeErrandAgent: wakeSpy });

    await expect(
      answerErrandDecision({
        errandId: 'errand-abort-wake',
        decisionId: opened.decision.id,
        expectedEpoch: 1,
        answer: { choice: 'aisle' },
        source: 'web',
      }),
    ).rejects.toThrow('mailbox down');

    // Start takeover claim (epoch 1 -> 2): sweep during principal_claiming must NOT retire the wake.
    const claimed = await coordinator.requestTakeControl('errand-abort-wake', 1);
    expect(claimed.ok).toBe(true);
    expect(await recoverPendingErrandDecisionWakes()).toEqual([]);
    expect((await coordinator.getDecision(opened.decision.id))?.wake_delivered_at).toBeNull();

    // Abort claim back to agent (epoch stays 2): decision is rebound and recovery delivers the wake.
    const aborted = await abortErrandTakeoverClaim({ errandId: 'errand-abort-wake', expectedEpoch: 2 });
    expect(aborted.ok).toBe(true);
    const recovered = await recoverPendingErrandDecisionWakes();
    expect(recovered).toEqual([opened.decision.id]);
    expect(wakeSpy).toHaveBeenCalledTimes(2);
    expect((await coordinator.getDecision(opened.decision.id))?.wake_delivered_at).not.toBeNull();
  });

  it('expires overdue open decisions during recovery and on late answer, returning errands to agent and waking them', async () => {
    const coordinator = await seedErrand('errand-dec-exp-sweep', 'guest');
    await seedErrand('errand-dec-exp-late', 'guest');
    const t0 = new Date('2026-12-14T10:00:00.000Z');
    const tExp = new Date('2026-12-14T10:05:00.000Z');
    const tLate = new Date('2026-12-14T10:06:00.000Z');

    const dSweep = await openErrandDecision({
      errandId: 'errand-dec-exp-sweep',
      expectedEpoch: 1,
      kind: 'decide',
      prompt: { title: 'Sweep expiry' },
      expiresAt: tExp.toISOString(),
      now: t0,
    });
    const dLate = await openErrandDecision({
      errandId: 'errand-dec-exp-late',
      expectedEpoch: 1,
      kind: 'decide',
      prompt: { title: 'Late answer expiry' },
      expiresAt: tExp.toISOString(),
      now: t0,
    });
    if (!dSweep.ok || !dLate.ok) throw new Error('open failed');

    const wakeCalls: Array<{ errandId: string; reason: string; decisionId: unknown }> = [];
    const decisionChanges: Array<{ errandId: string; decision: unknown }> = [];
    configureErrandControlHooks({
      onDecisionChange: (errandId, decision) => decisionChanges.push({ errandId, decision }),
      onWakeErrandAgent: async (errand, reason, payload) => {
        wakeCalls.push({ errandId: errand.id, reason, decisionId: payload?.decision_id });
      },
    });

    // Late answer rejects, closes the decision as expired, returns errand to agent, and wakes agent.
    const lateResult = await answerErrandDecision({
      errandId: 'errand-dec-exp-late',
      decisionId: dLate.decision.id,
      expectedEpoch: 1,
      answer: { choice: 'yes' },
      source: 'web',
      now: tLate,
    });
    expect(lateResult).toEqual({ ok: false, reason: 'decision_not_open' });
    expect((await coordinator.getDecision(dLate.decision.id))?.status).toBe('expired');
    expect((await coordinator.getErrand('errand-dec-exp-late'))?.controller).toBe('agent');
    expect(wakeCalls).toContainEqual({
      errandId: 'errand-dec-exp-late',
      reason: 'decision_expired',
      decisionId: dLate.decision.id,
    });

    // Recovery sweep expires remaining overdue open decisions and wakes their agents.
    const recovered = await recoverPendingErrandDecisionWakes(tLate);
    expect(recovered).toEqual([dSweep.decision.id]);
    expect((await coordinator.getDecision(dSweep.decision.id))?.status).toBe('expired');
    expect((await coordinator.getErrand('errand-dec-exp-sweep'))?.controller).toBe('agent');
    expect(wakeCalls).toContainEqual({
      errandId: 'errand-dec-exp-sweep',
      reason: 'decision_expired',
      decisionId: dSweep.decision.id,
    });
    expect(decisionChanges).toContainEqual({ errandId: 'errand-dec-exp-sweep', decision: null });
  });

  it('preserves possibleSubmission on Cancel handback and keeps terminal teardown retryable while fencing the profile', async () => {
    const coordinator = await seedErrand('errand-cancel-ps', 'principal');
    await seedErrand('errand-profile-waiter', 'principal');
    await coordinator.requestTakeControl('errand-cancel-ps', 1);
    await coordinator.markInputDrained('errand-cancel-ps');
    await coordinator.confirmPrincipalControl('errand-cancel-ps', 2);

    // Waiter attempts admission while principal holds the profile.
    expect(
      await coordinator.admit({
        errandId: 'errand-profile-waiter',
        expectedEpoch: 1,
        actor: 'agent',
        effect: 'navigate',
      }),
    ).toMatchObject({ admitted: false, reason: 'waiting_for_profile', leaseHolderErrandId: 'errand-cancel-ps' });

    let failClose = true;
    const wokenWaiters: string[] = [];
    configureErrandControlHooks({
      onCloseErrandTabs: async () => {
        if (failClose) throw new Error('close tabs boom');
      },
      onWakeWaitingErrands: async (ids) => {
        wokenWaiters.push(...ids);
      },
    });

    // First Cancel attempt fails during onCloseErrandTabs: effect_state='unknown' is persisted, profile stays fenced.
    await expect(
      handbackErrand({
        errandId: 'errand-cancel-ps',
        expectedEpoch: 2,
        mode: 'cancel',
        possibleSubmission: true,
      }),
    ).rejects.toThrow('close tabs boom');
    const midTeardown = await coordinator.getErrand('errand-cancel-ps');
    expect(midTeardown).toMatchObject({
      controller: 'cancelled',
      effect_state: 'unknown',
      input_draining: 1,
      principal_profile_lease: 'principal',
    });
    expect(wokenWaiters).toEqual([]);
    expect(
      await coordinator.admit({
        errandId: 'errand-profile-waiter',
        expectedEpoch: 1,
        actor: 'agent',
        effect: 'navigate',
      }),
    ).toMatchObject({ admitted: false, reason: 'waiting_for_profile', leaseHolderErrandId: 'errand-cancel-ps' });

    // Retrying Cancel with the same epoch finishes teardown, releases the profile, and wakes waiters.
    failClose = false;
    const retried = await handbackErrand({
      errandId: 'errand-cancel-ps',
      expectedEpoch: 2,
      mode: 'cancel',
      possibleSubmission: true,
    });
    expect(retried.ok).toBe(true);
    if (retried.ok) {
      expect(retried.errand).toMatchObject({
        controller: 'cancelled',
        effect_state: 'unknown',
        input_draining: 0,
        principal_profile_lease: null,
      });
    }
    expect(wokenWaiters).toEqual(['errand-profile-waiter']);
    expect(
      await coordinator.admit({
        errandId: 'errand-profile-waiter',
        expectedEpoch: 1,
        actor: 'agent',
        effect: 'navigate',
      }),
    ).toMatchObject({ admitted: true });
  });

  it('retries failed sweepBrowserErrandHolds tab closes on subsequent sweeps and holds the profile until closed', async () => {
    const coordinator = await seedErrand('errand-sweep-retry', 'assistant');
    await seedErrand('errand-sweep-waiter', 'assistant');
    const t0 = new Date('2026-12-14T10:00:00.000Z');
    const tExpired = new Date('2026-12-14T13:00:00.000Z');

    await coordinator.requestTakeControl('errand-sweep-retry', 1, t0);
    await coordinator.markInputDrained('errand-sweep-retry', t0);
    await coordinator.confirmPrincipalControl('errand-sweep-retry', 2, { now: t0, holdTtlMs: 60_000 });
    await coordinator.pausePrincipalControl('errand-sweep-retry', 2, t0);
    await coordinator.admit({
      errandId: 'errand-sweep-waiter',
      expectedEpoch: 1,
      actor: 'agent',
      effect: 'navigate',
    });

    let closeAttempts = 0;
    const woken: string[] = [];
    configureErrandControlHooks({
      onCloseErrandTabs: async () => {
        closeAttempts += 1;
        if (closeAttempts === 1) throw new Error('temporary close failure');
      },
      onWakeWaitingErrands: async (ids) => {
        woken.push(...ids);
      },
    });

    // First sweep cancels the expired hold, fails to close tabs, and keeps the assistant profile fenced.
    await sweepBrowserErrandHolds(tExpired);
    expect(closeAttempts).toBe(1);
    expect((await coordinator.getErrand('errand-sweep-retry'))?.principal_profile_lease).toBe('assistant');
    expect((await coordinator.getErrand('errand-sweep-retry'))?.input_draining).toBe(1);
    expect(woken).toEqual([]);

    // Second sweep retries pending terminal teardown, closes tabs, releases the profile, and wakes waiter.
    await sweepBrowserErrandHolds(tExpired);
    expect(closeAttempts).toBe(2);
    expect((await coordinator.getErrand('errand-sweep-retry'))?.principal_profile_lease).toBeNull();
    expect((await coordinator.getErrand('errand-sweep-retry'))?.input_draining).toBe(0);
    expect(woken).toEqual(['errand-sweep-waiter']);
  });

  it('prevents confirmErrandClaimWithPaymentCancel from revoking or cancelling payment after the claim is aborted', async () => {
    const coordinator = await seedErrand('errand-abort-vs-pay', 'principal');
    await seedPaymentIntent('pi-keep-1', 'errand-abort-vs-pay', 'awaiting_approval', 'ext-keep-1');

    const claim = await beginErrandTakeoverClaim({ errandId: 'errand-abort-vs-pay', expectedEpoch: 1 });
    expect(claim.status).toBe('confirm_cancel_payment');
    if (claim.status !== 'confirm_cancel_payment') return;

    const remoteCalls = vi.fn().mockResolvedValue({ cancelled: true });
    configureErrandControlHooks({ onCancelRemotePayment: remoteCalls });

    // Interleave a direct abortPrincipalClaim right after the initial errand read in confirmErrandClaimWithPaymentCancel.
    const origGetErrand = ErrandControlCoordinator.prototype.getErrand;
    let injectedAbort = false;
    const getSpy = vi.spyOn(ErrandControlCoordinator.prototype, 'getErrand').mockImplementation(async function (
      this: ErrandControlCoordinator,
      id: string,
    ) {
      const row = await origGetErrand.call(this, id);
      if (!injectedAbort && id === 'errand-abort-vs-pay' && row?.controller === 'principal_claiming') {
        injectedAbort = true;
        await coordinator.abortPrincipalClaim(
          'errand-abort-vs-pay',
          claim.errand.control_epoch,
          'principal_kept_payment',
        );
      }
      return row;
    });

    try {
      const result = await confirmErrandClaimWithPaymentCancel({
        errandId: 'errand-abort-vs-pay',
        expectedEpoch: claim.errand.control_epoch,
      });
      expect(result.status).toBe('failed');
      if (result.status === 'failed') {
        expect(result.reason).toBe('stale_epoch');
      }
      expect(remoteCalls).not.toHaveBeenCalled();
      expect(
        await getDb().get<{ state: string }>("SELECT state FROM gws_ea_browser_payment_intents WHERE id = 'pi-keep-1'"),
      ).toEqual({ state: 'awaiting_approval' });
    } finally {
      getSpy.mockRestore();
    }

    // Also test concurrent abortErrandTakeoverClaim winning before confirmErrandClaimWithPaymentCancel runs.
    const claim2 = await beginErrandTakeoverClaim({ errandId: 'errand-abort-vs-pay', expectedEpoch: 2 });
    expect(claim2.status).toBe('confirm_cancel_payment');
    if (claim2.status !== 'confirm_cancel_payment') return;
    const remoteCallsAfterAbort = vi.fn().mockResolvedValue({ cancelled: true });
    configureErrandControlHooks({ onCancelRemotePayment: remoteCallsAfterAbort });

    const [abortRes, confirmRes] = await Promise.all([
      abortErrandTakeoverClaim({ errandId: 'errand-abort-vs-pay', expectedEpoch: claim2.errand.control_epoch }),
      confirmErrandClaimWithPaymentCancel({
        errandId: 'errand-abort-vs-pay',
        expectedEpoch: claim2.errand.control_epoch,
      }),
    ]);
    expect(abortRes.ok).toBe(true);
    expect(confirmRes.status).toBe('failed');
    expect(remoteCallsAfterAbort).not.toHaveBeenCalled();
    expect(
      await getDb().get<{ state: string }>("SELECT state FROM gws_ea_browser_payment_intents WHERE id = 'pi-keep-1'"),
    ).toEqual({ state: 'awaiting_approval' });
  });

  it('prevents a stale Continue from scrubbing or closing tabs after another device rotates the control epoch', async () => {
    const coordinator = await seedErrand('errand-stale-continue', 'guest');
    await coordinator.requestTakeControl('errand-stale-continue', 1);
    await coordinator.markInputDrained('errand-stale-continue');
    await coordinator.confirmPrincipalControl('errand-stale-continue', 2);

    const scrubbed = vi.fn().mockResolvedValue({ scrubbedCount: 0, unreadableFrame: false, permanentlyTainted: false });
    const reset = vi.fn();
    configureErrandControlHooks({
      onDrainInput: async () => {
        // Simulate Device B rotating the epoch while Device A awaits onDrainInput.
        await coordinator.rotatePrincipalDeviceEpoch('errand-stale-continue', 2);
      },
      onScrubErrandTabs: scrubbed,
      onResetErrandRefs: reset,
    });

    const stale = await handbackErrand({
      errandId: 'errand-stale-continue',
      expectedEpoch: 2,
      mode: 'continue',
    });
    expect(stale).toEqual({ ok: false, reason: 'stale_epoch' });
    expect(scrubbed).not.toHaveBeenCalled();
    expect(reset).not.toHaveBeenCalled();

    // Also verify concurrent claimErrandControlOnDevice serializes cleanly with Continue.
    let releaseDeviceDrain!: () => void;
    const deviceDrainStarted = new Promise<void>((resolve) => {
      configureErrandControlHooks({
        onDrainInput: async () => {
          resolve();
          await new Promise<void>((done) => {
            releaseDeviceDrain = done;
          });
        },
        onScrubErrandTabs: scrubbed,
        onResetErrandRefs: reset,
      });
    });

    const promotePromise = claimErrandControlOnDevice({ errandId: 'errand-stale-continue', expectedEpoch: 3 });
    await deviceDrainStarted;
    const continuePromise = handbackErrand({
      errandId: 'errand-stale-continue',
      expectedEpoch: 3,
      mode: 'continue',
    });
    releaseDeviceDrain();

    const [promoted, continued] = await Promise.all([promotePromise, continuePromise]);
    expect(promoted.ok).toBe(true);
    expect(continued).toEqual({ ok: false, reason: 'stale_epoch' });
    expect(scrubbed).not.toHaveBeenCalled();
    expect(reset).not.toHaveBeenCalled();
  });

  it('retries failed profile waiter wakes on subsequent sweepBrowserErrandHolds sweeps until acknowledged', async () => {
    const coordinator = await seedErrand('errand-wake-holder', 'principal');
    await seedErrand('errand-wake-waiter', 'principal');
    const t0 = new Date('2026-12-14T10:00:00.000Z');
    const tExpired = new Date('2026-12-14T13:00:00.000Z');

    await coordinator.requestTakeControl('errand-wake-holder', 1, t0);
    await coordinator.markInputDrained('errand-wake-holder', t0, 2);
    await coordinator.confirmPrincipalControl('errand-wake-holder', 2, { now: t0, holdTtlMs: 60_000 });
    await coordinator.pausePrincipalControl('errand-wake-holder', 2, t0);
    expect(
      await coordinator.admit({
        errandId: 'errand-wake-waiter',
        expectedEpoch: 1,
        actor: 'agent',
        effect: 'navigate',
      }),
    ).toMatchObject({ admitted: false, reason: 'waiting_for_profile', leaseHolderErrandId: 'errand-wake-holder' });

    const wakeSpy = vi.fn().mockRejectedValueOnce(new Error('mailbox down')).mockResolvedValue(undefined);
    configureErrandControlHooks({ onWakeWaitingErrands: wakeSpy });

    // First sweep releases the lease and fails to wake the waiter; waiting_for_profile stays set for recovery.
    await sweepBrowserErrandHolds(tExpired);
    expect(wakeSpy).toHaveBeenCalledTimes(1);
    expect(wakeSpy).toHaveBeenNthCalledWith(1, ['errand-wake-waiter']);
    expect((await coordinator.getErrand('errand-wake-holder'))?.principal_profile_lease).toBeNull();
    expect((await coordinator.getErrand('errand-wake-waiter'))?.waiting_for_profile).toBe(1);

    // Second sweep retries waking the unblocked waiter and clears waiting_for_profile on success.
    await sweepBrowserErrandHolds(tExpired);
    expect(wakeSpy).toHaveBeenCalledTimes(2);
    expect(wakeSpy).toHaveBeenNthCalledWith(2, ['errand-wake-waiter']);
    expect((await coordinator.getErrand('errand-wake-waiter'))?.waiting_for_profile).toBe(0);

    // Third sweep does not re-wake an already acknowledged waiter.
    await sweepBrowserErrandHolds(tExpired);
    expect(wakeSpy).toHaveBeenCalledTimes(2);
  });

  it('pages past 50 persistently failing pending teardowns in sweepBrowserErrandHolds so later rows still finalize', async () => {
    const coordinator = new ErrandControlCoordinator(getDb());
    const failingIds = new Set<string>();
    const succeedingIds: string[] = [];
    for (let i = 0; i < 52; i += 1) {
      const id = `errand-td-page-${String(i).padStart(2, '0')}`;
      const at = new Date(Date.UTC(2026, 11, 14, 10, 0, i));
      await seedErrand(id, 'guest');
      const seeded = await coordinator.getErrand(id);
      if (!seeded) throw new Error('missing seeded errand');
      const cancelled = await coordinator.cancelErrand({
        errandId: id,
        callerAgentGroupId: seeded.source_agent_group_id,
        isPrincipal: true,
        deferTeardown: true,
        now: at,
      });
      if (!cancelled.ok) throw new Error(cancelled.message);
      if (i < 50) failingIds.add(id);
      else succeedingIds.push(id);
    }

    configureErrandControlHooks({
      onCloseErrandTabs: async (errandId) => {
        if (failingIds.has(errandId)) throw new Error('persistent tab close failure');
      },
    });

    await sweepBrowserErrandHolds(new Date('2026-12-14T11:00:00.000Z'));

    for (const id of succeedingIds) {
      expect((await coordinator.getErrand(id))?.input_draining).toBe(0);
    }
    expect(await coordinator.listPendingTerminalTeardowns(100)).toHaveLength(50);
  });

  it('resumes and completes beginErrandTakeoverClaim at the claiming epoch after a failed input drain', async () => {
    const coordinator = await seedErrand('errand-drain-retry', 'principal');
    let failDrain = true;
    const drainCalls = vi.fn(async () => {
      if (failDrain) throw new Error('transient drain error');
    });
    const yieldCalls = vi.fn();
    configureErrandControlHooks({
      onYieldAgent: yieldCalls,
      onDrainInput: drainCalls,
    });

    await expect(beginErrandTakeoverClaim({ errandId: 'errand-drain-retry', expectedEpoch: 1 })).rejects.toThrow(
      'transient drain error',
    );
    expect(await coordinator.getErrand('errand-drain-retry')).toMatchObject({
      controller: 'principal_claiming',
      control_epoch: 2,
      input_draining: 1,
    });
    // Control still cannot be confirmed while input_draining === 1.
    expect(await coordinator.confirmPrincipalControl('errand-drain-retry', 2)).toMatchObject({
      ok: false,
      reason: 'input_draining',
    });

    // Retrying at the claiming epoch re-runs drain, clears input_draining, and grants principal control.
    failDrain = false;
    const retried = await beginErrandTakeoverClaim({ errandId: 'errand-drain-retry', expectedEpoch: 2 });
    expect(retried.status).toBe('claimed');
    if (retried.status === 'claimed') {
      expect(retried.errand).toMatchObject({
        controller: 'principal',
        control_epoch: 2,
        input_draining: 0,
        principal_profile_lease: 'principal',
      });
    }
    expect(drainCalls).toHaveBeenCalledTimes(2);
    expect(yieldCalls).toHaveBeenCalledTimes(2);
  });

  it('keeps the profile lease held if a snapshotted page remains open after onCloseErrandTabs unregisters it', async () => {
    const coordinator = await seedErrand('errand-stuck-tab', 'principal');
    await seedErrand('errand-stuck-waiter', 'principal');
    await coordinator.requestTakeControl('errand-stuck-tab', 1);
    await coordinator.markInputDrained('errand-stuck-tab', undefined, 2);
    await coordinator.confirmPrincipalControl('errand-stuck-tab', 2);
    expect(
      await coordinator.admit({
        errandId: 'errand-stuck-waiter',
        expectedEpoch: 1,
        actor: 'agent',
        effect: 'navigate',
      }),
    ).toMatchObject({ admitted: false, reason: 'waiting_for_profile', leaseHolderErrandId: 'errand-stuck-tab' });

    let allowClose = false;
    const stubbornPage = makeFakePage({ url: 'https://shop.example/checkout' });
    const realClose = stubbornPage.close.bind(stubbornPage);
    vi.spyOn(stubbornPage, 'close').mockImplementation(async () => {
      if (!allowClose) throw new Error('tab refused to close');
      await realClose();
    });

    const tracked = new Map<string, Page[]>([['errand-stuck-tab', [stubbornPage]]]);
    const runtimeWithMulti = queue.runtime as unknown as {
      existingPagesForErrand?: (errandId: string) => readonly Page[];
    };
    runtimeWithMulti.existingPagesForErrand = (id) => tracked.get(id) ?? [];
    const closeSpy = vi.spyOn(queue.runtime, 'closeJob').mockImplementation(async (id: string) => {
      // Simulate runtime.closeJob / ErrandTabManager.closeJob deleting tracking BEFORE page.close() fails and is swallowed.
      const pages = tracked.get(id) ?? [];
      tracked.delete(id);
      for (const page of pages) {
        await page.close().catch(() => undefined);
      }
    });

    const woken: string[] = [];
    configureErrandControlHooks({
      onCloseErrandTabs: async (id) => {
        await queue.runtime.closeJob(id);
      },
      onWakeWaitingErrands: async (ids) => {
        woken.push(...ids);
      },
    });

    try {
      // First Finish attempt: runtime unregistered the tab, but the page stayed open -> teardown fails closed and keeps lease.
      await expect(
        handbackErrand({ errandId: 'errand-stuck-tab', expectedEpoch: 2, mode: 'finished' }),
      ).rejects.toThrow('Unable to close remaining browser tabs during teardown');
      expect(await coordinator.getErrand('errand-stuck-tab')).toMatchObject({
        controller: 'completed',
        input_draining: 1,
        principal_profile_lease: 'principal',
      });
      expect(woken).toEqual([]);

      // Subsequent sweep while the orphaned page STILL refuses to close must ALSO retain the lease.
      await sweepBrowserErrandHolds();
      expect(await coordinator.getErrand('errand-stuck-tab')).toMatchObject({
        input_draining: 1,
        principal_profile_lease: 'principal',
      });
      expect(woken).toEqual([]);

      // Once the page actually closes, the next sweep finalizes teardown, releases the lease, and wakes the waiter.
      allowClose = true;
      await sweepBrowserErrandHolds();
      expect(await coordinator.getErrand('errand-stuck-tab')).toMatchObject({
        input_draining: 0,
        principal_profile_lease: null,
      });
      expect(stubbornPage.isClosed()).toBe(true);
      expect(woken).toEqual(['errand-stuck-waiter']);
    } finally {
      delete runtimeWithMulti.existingPagesForErrand;
      closeSpy.mockRestore();
    }
  });

  it('bounds a hanging fallback page.close() so the sweep retains the orphan, releases the lock, and processes later errands', async () => {
    const coordinator = await seedErrand('errand-hung-close', 'principal');
    await seedErrand('errand-after-hung', 'guest');
    const t0 = new Date('2026-12-14T10:00:00.000Z');
    const tLater = new Date('2026-12-14T10:01:00.000Z');

    await coordinator.requestTakeControl('errand-hung-close', 1, t0);
    await coordinator.markInputDrained('errand-hung-close', t0, 2);
    await coordinator.confirmPrincipalControl('errand-hung-close', 2, { now: t0 });

    const second = await coordinator.getErrand('errand-after-hung');
    if (!second) throw new Error('missing second errand');
    await coordinator.cancelErrand({
      errandId: 'errand-after-hung',
      callerAgentGroupId: second.source_agent_group_id,
      isPrincipal: true,
      deferTeardown: true,
      now: tLater,
    });

    let allowClose = false;
    const hungPage = makeFakePage({ url: 'https://shop.example/hung' });
    const realClose = hungPage.close.bind(hungPage);
    vi.spyOn(hungPage, 'close').mockImplementation(() => {
      if (!allowClose) return new Promise<void>(() => undefined);
      return realClose();
    });

    const tracked = new Map<string, Page[]>([['errand-hung-close', [hungPage]]]);
    const runtimeWithMulti = queue.runtime as unknown as {
      existingPagesForErrand?: (errandId: string) => readonly Page[];
    };
    runtimeWithMulti.existingPagesForErrand = (id) => tracked.get(id) ?? [];
    const closeSpy = vi.spyOn(queue.runtime, 'closeJob').mockImplementation(async (id: string) => {
      // Simulate ErrandTabManager.closeJob timing out and unregistering the errand while hungPage stays open.
      tracked.delete(id);
    });
    configureErrandControlHooks({
      onCloseErrandTabs: async (id) => {
        await queue.runtime.closeJob(id);
      },
    });

    vi.useFakeTimers();
    try {
      const finishPromise = handbackErrand({
        errandId: 'errand-hung-close',
        expectedEpoch: 2,
        mode: 'finished',
        now: t0,
      });
      const finishExpect = expect(finishPromise).rejects.toThrow(
        'Unable to close remaining browser tabs during teardown',
      );
      await vi.advanceTimersByTimeAsync(5_000);
      await finishExpect;

      expect(await coordinator.getErrand('errand-hung-close')).toMatchObject({
        controller: 'completed',
        input_draining: 1,
        principal_profile_lease: 'principal',
      });

      // Sweep hits the still-hung orphan, bounds its close at 5s, retains the fence, and STILL finalizes errand-after-hung.
      const sweepPromise = sweepBrowserErrandHolds(tLater);
      await vi.advanceTimersByTimeAsync(5_000);
      await sweepPromise;

      expect(await coordinator.getErrand('errand-hung-close')).toMatchObject({
        input_draining: 1,
        principal_profile_lease: 'principal',
      });
      expect(await coordinator.getErrand('errand-after-hung')).toMatchObject({
        controller: 'cancelled',
        input_draining: 0,
      });

      // Once Chrome responds to page.close(), a subsequent sweep closes the orphan and releases the profile fence.
      allowClose = true;
      await sweepBrowserErrandHolds(tLater);
      expect(hungPage.isClosed()).toBe(true);
      expect(await coordinator.getErrand('errand-hung-close')).toMatchObject({
        input_draining: 0,
        principal_profile_lease: null,
      });
    } finally {
      vi.useRealTimers();
      delete runtimeWithMulti.existingPagesForErrand;
      closeSpy.mockRestore();
    }
  });

  it('rejects confirmErrandClaimWithPaymentCancel while input_draining is set and allows retry after drain completes', async () => {
    const coordinator = await seedErrand('errand-drain-pay', 'principal');
    await seedPaymentIntent('pi-drain-1', 'errand-drain-pay', 'awaiting_approval', 'ext-drain-1');

    let failDrain = true;
    const remoteCancel = vi.fn().mockResolvedValue({ cancelled: true });
    configureErrandControlHooks({
      onDrainInput: async () => {
        if (failDrain) throw new Error('drain failed transiently');
      },
      onCancelRemotePayment: remoteCancel,
    });

    await expect(beginErrandTakeoverClaim({ errandId: 'errand-drain-pay', expectedEpoch: 1 })).rejects.toThrow(
      'drain failed transiently',
    );
    expect(await coordinator.getErrand('errand-drain-pay')).toMatchObject({
      controller: 'principal_claiming',
      control_epoch: 2,
      input_draining: 1,
    });

    // Reject before marking intent revoking or calling payment provider while input_draining === 1.
    const rejectedEarly = await confirmErrandClaimWithPaymentCancel({
      errandId: 'errand-drain-pay',
      expectedEpoch: 2,
    });
    expect(rejectedEarly).toMatchObject({ status: 'failed', reason: 'input_draining' });
    expect(remoteCancel).not.toHaveBeenCalled();
    expect(
      await getDb().get<{ state: string }>("SELECT state FROM gws_ea_browser_payment_intents WHERE id = 'pi-drain-1'"),
    ).toEqual({ state: 'awaiting_approval' });

    // Also verify the transaction re-checks input_draining if it flips to 1 after the initial read.
    failDrain = false;
    const resumed = await beginErrandTakeoverClaim({ errandId: 'errand-drain-pay', expectedEpoch: 2 });
    expect(resumed.status).toBe('confirm_cancel_payment');
    const origGetErrand = ErrandControlCoordinator.prototype.getErrand;
    let flippedDraining = false;
    const getSpy = vi.spyOn(ErrandControlCoordinator.prototype, 'getErrand').mockImplementation(async function (
      this: ErrandControlCoordinator,
      id: string,
    ) {
      const row = await origGetErrand.call(this, id);
      if (!flippedDraining && id === 'errand-drain-pay' && row?.controller === 'principal_claiming') {
        flippedDraining = true;
        await getDb().run('UPDATE gws_ea_browser_errands SET input_draining = 1 WHERE id = ?', id);
      }
      return row;
    });
    try {
      const rejectedInTx = await confirmErrandClaimWithPaymentCancel({
        errandId: 'errand-drain-pay',
        expectedEpoch: 2,
      });
      expect(rejectedInTx).toMatchObject({ status: 'failed', reason: 'input_draining' });
      expect(remoteCancel).not.toHaveBeenCalled();
      expect(
        await getDb().get<{ state: string }>(
          "SELECT state FROM gws_ea_browser_payment_intents WHERE id = 'pi-drain-1'",
        ),
      ).toEqual({ state: 'awaiting_approval' });
    } finally {
      getSpy.mockRestore();
    }

    // Retrying beginErrandTakeoverClaim finishes the drain, and confirmErrandClaimWithPaymentCancel now succeeds.
    const redrained = await beginErrandTakeoverClaim({ errandId: 'errand-drain-pay', expectedEpoch: 2 });
    expect(redrained.status).toBe('confirm_cancel_payment');
    const confirmed = await confirmErrandClaimWithPaymentCancel({
      errandId: 'errand-drain-pay',
      expectedEpoch: 2,
    });
    expect(confirmed.status).toBe('claimed');
    expect(remoteCancel).toHaveBeenCalledOnce();
    expect(
      await getDb().get<{ state: string }>("SELECT state FROM gws_ea_browser_payment_intents WHERE id = 'pi-drain-1'"),
    ).toEqual({ state: 'aborted' });
  });

  it('still sends principal_handback_reconcile on Continue when waking profile waiters fails and lets sweep retry waiters', async () => {
    const coordinator = await seedErrand('errand-cont-holder', 'principal');
    await seedErrand('errand-cont-waiter', 'principal');
    await coordinator.requestTakeControl('errand-cont-holder', 1);
    await coordinator.markInputDrained('errand-cont-holder', undefined, 2);
    await coordinator.confirmPrincipalControl('errand-cont-holder', 2);
    expect(
      await coordinator.admit({
        errandId: 'errand-cont-waiter',
        expectedEpoch: 1,
        actor: 'agent',
        effect: 'navigate',
      }),
    ).toMatchObject({ admitted: false, reason: 'waiting_for_profile', leaseHolderErrandId: 'errand-cont-holder' });

    const wakeWaiters = vi.fn().mockRejectedValueOnce(new Error('waiter mailbox down')).mockResolvedValue(undefined);
    const wakeAgent = vi.fn().mockResolvedValue(undefined);
    configureErrandControlHooks({
      onWakeWaitingErrands: wakeWaiters,
      onWakeErrandAgent: wakeAgent,
    });

    const continued = await handbackErrand({
      errandId: 'errand-cont-holder',
      expectedEpoch: 2,
      mode: 'continue',
    });
    expect(continued.ok).toBe(true);
    expect(wakeWaiters).toHaveBeenCalledTimes(1);
    expect(wakeAgent).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'errand-cont-holder', controller: 'agent' }),
      'principal_handback_reconcile',
      expect.objectContaining({ effect_state: 'none' }),
    );
    // Failed waiter stays pending for the sweep to retry.
    expect((await coordinator.getErrand('errand-cont-waiter'))?.waiting_for_profile).toBe(1);

    await sweepBrowserErrandHolds();
    expect(wakeWaiters).toHaveBeenCalledTimes(2);
    expect((await coordinator.getErrand('errand-cont-waiter'))?.waiting_for_profile).toBe(0);
  });

  it('clears click-only eff-* unknown effect on Continue handback while keeping reconciliation required before agent actions', async () => {
    const coordinator = await seedErrand('errand-captcha-continue', 'assistant');
    await coordinator.requestTakeControl('errand-captcha-continue', 1);
    await coordinator.markInputDrained('errand-captcha-continue', undefined, 2);
    await coordinator.confirmPrincipalControl('errand-captcha-continue', 2);

    const touched = await coordinator.recordPrincipalInteraction('errand-captcha-continue', 2, {
      possibleSubmission: true,
    });
    expect(touched.ok).toBe(true);
    if (!touched.ok) return;
    expect(touched.errand.principal_touched).toBe(1);
    expect(touched.errand.effect_state).toBe('unknown');
    expect(touched.errand.effect_attempt_id).toMatch(/^eff-/u);

    const wakeAgent = vi.fn().mockResolvedValue(undefined);
    configureErrandControlHooks({ onWakeErrandAgent: wakeAgent });

    const handedBack = await handbackErrand({
      errandId: 'errand-captcha-continue',
      expectedEpoch: 2,
      mode: 'continue',
    });
    expect(handedBack.ok).toBe(true);
    if (!handedBack.ok) return;
    expect(handedBack.errand).toMatchObject({
      controller: 'reconciling',
      control_epoch: 3,
      principal_touched: 1,
      reconciliation_required: 1,
      effect_state: 'none',
      effect_attempt_id: null,
      effect_proof_json: null,
    });
    expect(wakeAgent).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'errand-captcha-continue', controller: 'reconciling' }),
      'principal_handback_reconcile',
      expect.objectContaining({ effect_state: 'none' }),
    );

    // Agent still cannot act before reconciling the page, but can observe.
    expect(
      await coordinator.admit({
        errandId: 'errand-captcha-continue',
        expectedEpoch: 3,
        actor: 'agent',
        effect: 'book',
      }),
    ).toMatchObject({ admitted: false, reason: 'reconciliation_required' });
    expect(
      await coordinator.admit({
        errandId: 'errand-captcha-continue',
        expectedEpoch: 3,
        actor: 'agent',
        effect: 'observe',
      }),
    ).toMatchObject({ admitted: true });

    // Once reconciliation exits, agent can book and pay without hitting effect_outcome_unknown.
    const reconciled = await coordinator.exitReconciliation('errand-captcha-continue', 3, {
      kind: 'no_confirmation_visible',
    });
    expect(reconciled.ok).toBe(true);
    if (!reconciled.ok) return;
    expect(reconciled.errand).toMatchObject({
      controller: 'agent',
      principal_touched: 0,
      reconciliation_required: 0,
      effect_state: 'none',
    });
    expect(
      await coordinator.admit({
        errandId: 'errand-captcha-continue',
        expectedEpoch: 3,
        actor: 'agent',
        effect: 'book',
      }),
    ).toMatchObject({ admitted: true });
    expect(
      await coordinator.admit({
        errandId: 'errand-captcha-continue',
        expectedEpoch: 3,
        actor: 'payment_commit',
        effect: 'pay_via_pay_tool',
      }),
    ).toMatchObject({ admitted: true });
  });

  it('keeps effect_state unknown on Continue when a committing/unconfirmed payment intent or non-eff attempt exists', async () => {
    for (const intentState of ['committing', 'unconfirmed'] as const) {
      const errandId = `errand-cont-${intentState}`;
      const coordinator = await seedErrand(errandId, 'assistant');
      await seedPaymentIntent(`pi-${intentState}`, errandId, intentState, `ext-${intentState}`);
      await coordinator.requestTakeControl(errandId, 1);
      await coordinator.markInputDrained(errandId, undefined, 2);
      const confirmed = await coordinator.confirmPrincipalControl(errandId, 2, { scopedPostPress3ds: true });
      expect(confirmed.ok).toBe(true);
      const touched = await coordinator.recordPrincipalInteraction(errandId, 2, { possibleSubmission: true });
      expect(touched.ok).toBe(true);
      if (!touched.ok) return;
      const attemptId = touched.errand.effect_attempt_id;

      const handedBack = await handbackErrand({
        errandId,
        expectedEpoch: 2,
        mode: 'continue',
      });
      expect(handedBack.ok).toBe(true);
      if (!handedBack.ok) return;
      expect(handedBack.errand).toMatchObject({
        controller: 'reconciling',
        effect_state: 'unknown',
        effect_attempt_id: attemptId,
      });

      const reconciled = await coordinator.exitReconciliation(errandId, 3, { kind: 'no_confirmation_visible' });
      expect(reconciled.ok).toBe(true);
      expect(
        await coordinator.admit({
          errandId,
          expectedEpoch: 3,
          actor: 'payment_commit',
          effect: 'pay_via_pay_tool',
        }),
      ).toMatchObject({ admitted: false, reason: 'effect_outcome_unknown' });
    }

    // Also keep effect_state unknown when effect_attempt_id is not a principal-touch eff-* marker.
    const hostErrandId = 'errand-cont-host-attempt';
    const hostCoordinator = await seedErrand(hostErrandId, 'assistant');
    await hostCoordinator.requestTakeControl(hostErrandId, 1);
    await hostCoordinator.markInputDrained(hostErrandId, undefined, 2);
    await hostCoordinator.confirmPrincipalControl(hostErrandId, 2);
    await getDb().run(
      `UPDATE gws_ea_browser_errands
       SET principal_touched = 1, effect_state = 'unknown', effect_attempt_id = 'pay-host-1'
       WHERE id = ?`,
      hostErrandId,
    );

    const hostHandback = await handbackErrand({
      errandId: hostErrandId,
      expectedEpoch: 2,
      mode: 'continue',
    });
    expect(hostHandback.ok).toBe(true);
    if (!hostHandback.ok) return;
    expect(hostHandback.errand).toMatchObject({
      controller: 'reconciling',
      effect_state: 'unknown',
      effect_attempt_id: 'pay-host-1',
    });
  });

  it('keeps effect_state unknown on Continue when possibleSubmission is explicitly true', async () => {
    const coordinator = await seedErrand('errand-cont-explicit-ps', 'assistant');
    await coordinator.requestTakeControl('errand-cont-explicit-ps', 1);
    await coordinator.markInputDrained('errand-cont-explicit-ps', undefined, 2);
    await coordinator.confirmPrincipalControl('errand-cont-explicit-ps', 2);
    await coordinator.recordPrincipalInteraction('errand-cont-explicit-ps', 2, { possibleSubmission: true });

    const handedBack = await handbackErrand({
      errandId: 'errand-cont-explicit-ps',
      expectedEpoch: 2,
      mode: 'continue',
      possibleSubmission: true,
    });
    expect(handedBack.ok).toBe(true);
    if (!handedBack.ok) return;
    expect(handedBack.errand).toMatchObject({
      controller: 'reconciling',
      control_epoch: 3,
      principal_touched: 1,
      reconciliation_required: 1,
      effect_state: 'unknown',
    });
    expect(handedBack.errand.effect_attempt_id).toMatch(/^eff-/u);

    const reconciled = await coordinator.exitReconciliation('errand-cont-explicit-ps', 3, {
      kind: 'no_confirmation_visible',
    });
    expect(reconciled.ok).toBe(true);
    expect(
      await coordinator.admit({
        errandId: 'errand-cont-explicit-ps',
        expectedEpoch: 3,
        actor: 'agent',
        effect: 'book',
      }),
    ).toMatchObject({ admitted: false, reason: 'effect_outcome_unknown' });
  });
});
