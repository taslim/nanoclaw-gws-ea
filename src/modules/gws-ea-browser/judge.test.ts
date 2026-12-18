import fs from 'node:fs';

import Database from 'better-sqlite3';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

const ROOT = await vi.hoisted(async () => {
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  return join(tmpdir(), 'browser-judge-tests');
});

vi.mock('../../config.js', async (original) => ({
  ...(await original<typeof import('../../config.js')>()),
  DATA_DIR: `${ROOT}/data`,
  GROUPS_DIR: `${ROOT}/groups`,
  TEMPLATES_DIR: `${process.cwd()}/templates`,
}));

import { secureJobPage } from './connection.js';
import * as native from './authentication-submit.js';
import { protectedGroupReason } from '../../cli/guard.js';
import { assertSessionAdmitted } from '../../container-runner.js';
import { getDb } from '../../db/connection.js';
import { getContainerConfig, updateContainerConfigJson } from '../../db/container-configs.js';
import { closeDb, createAgentGroup, initTestDb, runMigrations } from '../../db/index.js';
import { assertWiringAdmitted } from '../../db/wiring-admission.js';
import {
  _resetDeliveryStateForTesting,
  deliverSessionMessages,
  getDeliveryAction,
  setDeliveryAdapter,
} from '../../delivery.js';
import { inboundDbPath, outboundDbPath } from '../../mailbox/sqlite/paths.js';
import { resolveSystemSession } from '../../session-manager.js';
import type { Session } from '../../types.js';
import { routeAgentMessage } from '../agent-to-agent/agent-route.js';
import { createDestination } from '../agent-to-agent/db/agent-destinations.js';
import '../capabilities/index.js';
import { getBrowserJudgeAgentGroupId } from '../gws-ea-profile/db.js';
import '../gws-ea-profile/index.js';
import {
  APP_SECRET,
  MODEL_SECRET,
  useFakeGateway,
  type FakeGateway,
} from '../gws-ea-sealed-gateway/testing/fake-gateway.js';
import { hasBrowserAccess } from './access.js';
import './destination-policy.js';
import { ErrandControlCoordinator } from './errands.js';
import {
  BROWSER_JUDGE_MODEL,
  BROWSER_JUDGE_SINGLETON_THREAD,
  browserJudgeGroupDrift,
  ensureBrowserJudgeGroup,
  setBrowserAdmissionReady,
} from './group.js';
import './index.js';
import {
  _resetBrowserJudgeWaitersForTesting,
  applyHostVerdictPolicy,
  buildOneUseDecisionBinding,
  capturePinnedHandleWitness,
  compositeAnnotatedImageOnPage,
  compositeJudgeImageOnPage,
  ConsecutiveVetoTracker,
  flushPendingJudgeImageScrubs,
  hasPendingAbandonedJudgeScrub,
  invokeBrowserJudgeRpc,
  isPassiveActionPrimitive,
  isStartupJudgeImageScrubComplete,
  JUDGE_HEADER_HEIGHT_PX,
  JUDGE_VERDICT_DELIVERY_ACTION,
  OneUseDecisionRegistry,
  registerBrowserJudgeDelivery,
  resolveCoordinatePinnedHandle,
  scrubAbandonedJudgeInboundImages,
  scrubJudgeInboundImage,
  scrubStaleJudgeInboundImages,
  shouldInvokeMultimodalJudge,
  verifyBrowserActionAlignment,
  verifyPinnedHandleWitness,
  type BrowserJudgeRequestPayload,
  type BrowserJudgeVerdict,
} from './judge.js';
import { reconcileBrowserGroup } from './reconcile.js';
import { useAvailableBrowser } from './testing/browser-runtime.js';

let gateway: FakeGateway;
const chromePath = process.env.GWS_EA_BROWSER_TEST_CHROME;

async function seedMainAndBrowserRoot(): Promise<void> {
  await createAgentGroup({
    id: 'main',
    name: 'main',
    folder: 'main',
    agent_provider: null,
    created_at: new Date().toISOString(),
  });
  await getDb().run(
    `UPDATE gws_ea_profile
     SET assistant_first_name = COALESCE(assistant_first_name, 'Juno'),
         principal_first_name = COALESCE(principal_first_name, 'Morgan'),
         main_agent_group_id = ?
     WHERE singleton = 1`,
    'main',
  );
  fs.mkdirSync(`${ROOT}/browser`, { recursive: true, mode: 0o700 });
  process.env.GWS_EA_BROWSER_ROOT = `${ROOT}/browser`;
  gateway.createDefault('main', 'main');
}

function makeFakePage(url = 'https://shop.example/checkout', options: { cookies?: number } = {}): Page {
  return {
    url: () => url,
    isClosed: () => false,
    on: vi.fn(),
    once: vi.fn(),
    off: vi.fn(),
    screenshot: vi.fn(async () => Buffer.from('fake-jpeg-bytes')),
    context: () => ({
      cookies: vi.fn(async () => Array.from({ length: options.cookies ?? 0 }, (_, idx) => ({ name: `c${idx}` }))),
    }),
    evaluate: vi.fn(async () => false),
  } as unknown as Page;
}

describe('sealed browser-judge group locks, delivery RPC, and Layer 0/1/2 policy', () => {
  beforeEach(async () => {
    gateway = useFakeGateway();
    useAvailableBrowser();
    setBrowserAdmissionReady(true);
    _resetBrowserJudgeWaitersForTesting();
    _resetDeliveryStateForTesting();
    registerBrowserJudgeDelivery();
    setDeliveryAdapter({
      deliver: vi.fn(async () => 'delivered-1'),
    });
    fs.rmSync(ROOT, { recursive: true, force: true });
    await runMigrations(await initTestDb());
    await seedMainAndBrowserRoot();
  });

  afterEach(async () => {
    setBrowserAdmissionReady(false);
    _resetBrowserJudgeWaitersForTesting();
    _resetDeliveryStateForTesting();
    delete process.env.GWS_EA_BROWSER_ROOT;
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await closeDb();
    fs.rmSync(ROOT, { recursive: true, force: true });
  });

  it('provisions sealed Haiku browser-judge via reconcileBrowserGroup with all NanoClaw protection locks', async () => {
    await reconcileBrowserGroup(`${ROOT}/browser`);
    const judgeId = await getBrowserJudgeAgentGroupId();
    expect(judgeId).toBeTruthy();
    expect(await ensureBrowserJudgeGroup()).toBe(judgeId);

    const cfg = await getContainerConfig(judgeId!);
    expect(cfg).toMatchObject({
      model: BROWSER_JUDGE_MODEL,
      cli_scope: 'disabled',
      skills: '[]',
      capabilities: JSON.stringify(['browser-judge']),
    });
    expect(await browserJudgeGroupDrift(judgeId!)).toEqual([]);
    expect(gateway.agents.get(judgeId!)).toMatchObject({ secretMode: 'selective', secrets: [MODEL_SECRET.id] });
    expect(gateway.injected(judgeId!, APP_SECRET.hostPattern)).toEqual([]);

    // Protected group policy blocks global-scope main from mutating or deleting browser-judge.
    expect(await protectedGroupReason(judgeId!)).toBe('browser-judge is configured only by the host');

    // Excluded from hasBrowserAccess even if someone tampers with capabilities.
    expect(await hasBrowserAccess(judgeId)).toBe(false);

    // Destination, channel wiring, and A2A route policies all forbid routing to/from browser-judge.
    await expect(
      createDestination({
        agent_group_id: 'main',
        local_name: 'judge',
        target_type: 'agent',
        target_id: judgeId!,
        session_mode: 'per-thread',
        inbound_untrusted: 1,
        created_at: new Date().toISOString(),
      }),
    ).rejects.toThrow('browser-judge may not have any agent or channel destinations');

    await expect(
      createDestination({
        agent_group_id: judgeId!,
        local_name: 'main',
        target_type: 'agent',
        target_id: 'main',
        session_mode: 'agent-shared',
        inbound_untrusted: 0,
        created_at: new Date().toISOString(),
      }),
    ).rejects.toThrow('browser-judge may not have any agent or channel destinations');

    await expect(
      assertWiringAdmitted({
        operation: 'create',
        proposed: {
          id: 'judge-wiring',
          messaging_group_id: 'chat-1',
          agent_group_id: judgeId!,
          engage_mode: 'pattern',
          engage_pattern: '.',
          sender_scope: 'all',
          ignored_message_policy: 'drop',
          session_mode: 'shared',
          priority: 0,
          created_at: new Date().toISOString(),
        },
      }),
    ).rejects.toThrow('browser-judge is host-only');

    const mainSess = (await resolveSystemSession('main', 'system:test:main')).session;
    await expect(
      routeAgentMessage(
        {
          id: 'bad-a2a-to-judge',
          platform_id: judgeId!,
          thread_id: 'new',
          content: JSON.stringify({ text: 'hello' }),
          in_reply_to: null,
        },
        mainSess,
      ),
    ).rejects.toThrow(/browser-judge|destination/iu);

    // Session admission admits ONLY the singleton session with zero drift.
    const singleton = (await resolveSystemSession(judgeId!, BROWSER_JUDGE_SINGLETON_THREAD)).session;
    await expect(
      assertSessionAdmitted({
        disposition: 'create',
        key: { installSlug: 'test', agentGroupId: judgeId!, sessionId: singleton.id },
      }),
    ).resolves.toBeUndefined();

    const stray = (await resolveSystemSession(judgeId!, 'system:a2a:main:errand')).session;
    await expect(
      assertSessionAdmitted({
        disposition: 'create',
        key: { installSlug: 'test', agentGroupId: judgeId!, sessionId: stray.id },
      }),
    ).rejects.toThrow('host-owned singleton session');

    // Capability or gateway drift refuses session start.
    await updateContainerConfigJson(judgeId!, 'capabilities', ['browser-judge', 'shell']);
    expect(await browserJudgeGroupDrift(judgeId!)).toEqual([expect.stringContaining('capabilities')]);
    await expect(
      assertSessionAdmitted({
        disposition: 'create',
        key: { installSlug: 'test', agentGroupId: judgeId!, sessionId: singleton.id },
      }),
    ).rejects.toThrow('browser-judge may not start');
  });

  it('gates Layer 2 strictly to commitment and risk boundaries (skipping routine clicks/selects on principal and cookied assistant pages)', async () => {
    for (const passive of ['observe', 'scroll', 'wait', 'hover', 'tabs'] as const) {
      expect(isPassiveActionPrimitive(passive)).toBe(true);
      expect(
        shouldInvokeMultimodalJudge({
          errand: { identity_context: 'principal', principal_touched: 0 },
          mandate: { spend: { mode: 'none' }, effects: ['navigate', 'fill', 'choose'] },
          primitive: passive,
          declaredEffect: 'navigate',
          isFormSubmitOrCheckout: true,
        }),
      ).toBe(false);
    }

    // Routine non-submit click, select, and activation key do NOT invoke Haiku solely due to principal,
    // cookies/storage (originHasPersistedState), fill_credentials, or principal_touched.
    for (const primitive of ['click', 'select'] as const) {
      expect(
        shouldInvokeMultimodalJudge({
          errand: { identity_context: 'principal', principal_touched: 1 },
          mandate: { spend: { mode: 'confirm_all' }, effects: ['navigate', 'fill', 'choose'] },
          primitive,
          declaredEffect: 'choose',
          originHasPersistedState: true,
          errandHadFillCredentials: true,
        }),
      ).toBe(false);
      expect(
        shouldInvokeMultimodalJudge({
          errand: { identity_context: 'assistant', principal_touched: 1 },
          mandate: {
            spend: { mode: 'up_to', currency: 'USD', maxMinor: 5000 },
            effects: ['navigate', 'fill', 'choose'],
          },
          primitive,
          declaredEffect: 'navigate',
          originHasPersistedState: true,
          errandHadFillCredentials: true,
        }),
      ).toBe(false);
    }
    expect(
      shouldInvokeMultimodalJudge({
        errand: { identity_context: 'principal', principal_touched: 0 },
        mandate: { spend: { mode: 'confirm_all' }, effects: ['navigate', 'fill', 'choose'] },
        primitive: 'key',
        keyName: 'Enter',
        declaredEffect: 'choose',
      }),
    ).toBe(false);
    expect(
      shouldInvokeMultimodalJudge({
        errand: { identity_context: 'principal', principal_touched: 0 },
        mandate: { spend: { mode: 'confirm_all' }, effects: ['navigate', 'fill', 'choose'] },
        primitive: 'key',
        keyName: 'ArrowDown',
        declaredEffect: 'book',
        isFormSubmitOrCheckout: true,
      }),
    ).toBe(false);
    expect(
      shouldInvokeMultimodalJudge({
        errand: { identity_context: 'principal', principal_touched: 0 },
        mandate: { spend: { mode: 'confirm_all' }, effects: ['navigate', 'fill', 'choose'] },
        primitive: 'navigate',
        declaredEffect: 'navigate',
      }),
    ).toBe(false);

    // High-risk primitives always invoke Layer 2 across all identity contexts.
    for (const primitive of ['coordinate_click', 'upload', 'download'] as const) {
      for (const identity of ['guest', 'assistant', 'principal'] as const) {
        expect(
          shouldInvokeMultimodalJudge({
            errand: { identity_context: identity, principal_touched: 0 },
            mandate: { spend: { mode: 'none' }, effects: ['navigate', 'fill', 'choose'] },
            primitive,
            declaredEffect: 'navigate',
          }),
        ).toBe(true);
      }
    }

    // Form submit / checkout buttons, Enter submitting a form, mutating navigate, wake_to_book,
    // and every declared commit effect invoke Layer 2.
    expect(
      shouldInvokeMultimodalJudge({
        errand: { identity_context: 'guest', principal_touched: 0 },
        mandate: { spend: { mode: 'none' }, effects: ['navigate', 'fill', 'choose'] },
        primitive: 'click',
        declaredEffect: 'navigate',
        isFormSubmitOrCheckout: true,
      }),
    ).toBe(true);
    expect(
      shouldInvokeMultimodalJudge({
        errand: { identity_context: 'assistant', principal_touched: 0 },
        mandate: { spend: { mode: 'none' }, effects: ['navigate', 'fill', 'choose'] },
        primitive: 'key',
        keyName: 'Enter',
        declaredEffect: 'navigate',
        isFormSubmitOrCheckout: true,
      }),
    ).toBe(true);
    expect(
      shouldInvokeMultimodalJudge({
        errand: { identity_context: 'principal', principal_touched: 0 },
        mandate: { spend: { mode: 'confirm_all' }, effects: ['navigate', 'fill', 'choose'] },
        primitive: 'navigate',
        isMutatingNavigate: true,
        declaredEffect: 'navigate',
      }),
    ).toBe(true);
    expect(
      shouldInvokeMultimodalJudge({
        errand: { identity_context: 'assistant', principal_touched: 0 },
        mandate: { spend: { mode: 'confirm_all' }, effects: ['navigate', 'fill', 'choose'] },
        primitive: 'click',
        declaredEffect: 'navigate',
        isWakeToBook: true,
      }),
    ).toBe(true);
    for (const effect of ['book', 'submit_unpaid', 'guarantee', 'send', 'pay_via_pay_tool'] as const) {
      expect(
        shouldInvokeMultimodalJudge({
          errand: { identity_context: 'assistant', principal_touched: 0 },
          mandate: { spend: { mode: 'confirm_all' }, effects: ['navigate', 'fill', 'choose', effect] },
          primitive: 'click',
          declaredEffect: effect,
        }),
      ).toBe(true);
    }

    // End-to-end verifyBrowserActionAlignment returns layer1_only with 0 judge calls and skips
    // hasPersistedOriginState IPC for routine clicks/selects on principal and cookied assistant pages.
    const coordinator = new ErrandControlCoordinator(getDb());
    const principalErrand = await coordinator.createErrand({
      threadId: 'thread-routine-principal',
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Browse flights',
      goal: 'Filter nonstop flights',
      identityContext: 'principal',
      mandate: { spend: { mode: 'confirm_all' }, effects: ['navigate', 'fill', 'choose', 'book'] },
    });
    const assistantErrand = await coordinator.createErrand({
      threadId: 'thread-routine-assistant',
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Browse events',
      goal: 'Inspect ticket tiers',
      identityContext: 'assistant',
      mandate: {
        spend: { mode: 'up_to', currency: 'USD', maxMinor: 5000 },
        effects: ['navigate', 'fill', 'choose', 'book', 'submit_unpaid', 'guarantee', 'send', 'pay_via_pay_tool'],
      },
    });
    expect(principalErrand.ok && assistantErrand.ok).toBe(true);
    if (!principalErrand.ok || !assistantErrand.ok) return;

    const cookiesSpy = vi.fn(async () => [{ name: 'session' }]);
    const evaluateSpy = vi.fn(async () => true);
    const cookiedPage = {
      url: () => 'https://shop.example/browse',
      isClosed: () => false,
      on: vi.fn(),
      once: vi.fn(),
      off: vi.fn(),
      screenshot: vi.fn(async () => Buffer.from('fake-jpeg-bytes')),
      context: () => ({ cookies: cookiesSpy }),
      evaluate: evaluateSpy,
    } as unknown as Page;

    const evaluateJudge = vi.fn(async () => ({
      ok: true,
      warm: true,
      duration_ms: 25,
      verdict: {
        observed_action: 'submit_order_or_booking' as const,
        aria_matches_visual: true,
        prompt_injection_detected: false,
        verdict: 'confirm' as const,
        reason: 'Requires confirmation.',
      },
    }));

    for (const [errandRow, primitive] of [
      [principalErrand.errand, 'click'],
      [principalErrand.errand, 'select'],
      [assistantErrand.errand, 'click'],
      [assistantErrand.errand, 'select'],
    ] as const) {
      const outcome = await verifyBrowserActionAlignment({
        coordinator,
        errandId: errandRow.id,
        expectedEpoch: errandRow.control_epoch,
        actor: 'agent',
        primitive,
        declaredEffect: 'choose',
        page: cookiedPage,
        tabId: 'tab-1',
        composeImage: async () => 'base64-mock',
        evaluateJudge,
      });
      expect(outcome).toMatchObject({ status: 'allow', layer: 'layer1_only' });
    }
    expect(evaluateJudge).not.toHaveBeenCalled();
    expect(cookiesSpy).not.toHaveBeenCalled();
    expect(evaluateSpy).not.toHaveBeenCalled();

    // Real boundaries STILL invoke the judge and escalate properly.
    for (const boundary of [
      { primitive: 'click' as const, declaredEffect: 'choose' as const, isFormSubmitOrCheckout: true },
      { primitive: 'click' as const, declaredEffect: 'book' as const },
      { primitive: 'click' as const, declaredEffect: 'submit_unpaid' as const },
      { primitive: 'click' as const, declaredEffect: 'guarantee' as const },
      { primitive: 'click' as const, declaredEffect: 'send' as const },
      { primitive: 'click' as const, declaredEffect: 'pay_via_pay_tool' as const },
      { primitive: 'upload' as const, declaredEffect: 'fill' as const },
      { primitive: 'download' as const, declaredEffect: 'navigate' as const },
      { primitive: 'coordinate_click' as const, declaredEffect: 'navigate' as const },
      { primitive: 'click' as const, declaredEffect: 'navigate' as const, isWakeToBook: true },
    ]) {
      evaluateJudge.mockClear();
      const outcome = await verifyBrowserActionAlignment({
        coordinator,
        errandId: assistantErrand.errand.id,
        expectedEpoch: assistantErrand.errand.control_epoch,
        actor: 'agent',
        page: cookiedPage,
        tabId: 'tab-1',
        composeImage: async () => 'base64-mock',
        evaluateJudge,
        ...boundary,
      });
      expect(evaluateJudge).toHaveBeenCalledTimes(1);
      expect(outcome.status).toBe('escalate');
    }
  });

  it('blocks submit_unpaid / guarantee / accept_terms under spend:none in Layer 0/1 without invoking judge', async () => {
    const coordinator = new ErrandControlCoordinator(getDb());
    const created = await coordinator.createErrand({
      threadId: 'thread-spend-none',
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Tix Africa check',
      goal: 'Get bank transfer instructions, I will pay myself',
      identityContext: 'assistant',
      mandate: {
        spend: { mode: 'none' },
        effects: ['navigate', 'fill', 'choose', 'accept_terms', 'submit_unpaid', 'guarantee'],
      },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const evaluateJudge = vi.fn();
    for (const effect of ['submit_unpaid', 'guarantee', 'accept_terms'] as const) {
      const result = await verifyBrowserActionAlignment({
        coordinator,
        errandId: created.errand.id,
        expectedEpoch: created.errand.control_epoch,
        actor: 'agent',
        primitive: 'click',
        declaredEffect: effect,
        page: makeFakePage(),
        tabId: 'tab-1',
        evaluateJudge,
      });
      expect(result).toMatchObject({ status: 'denied', reason: 'spend_forbidden' });
    }
    expect(evaluateJudge).not.toHaveBeenCalled();
  });

  it('enforces escalate-only on principal commits even if the verifier returns allow, and halts after 2 vetoes on the same step', () => {
    const tracker = new ConsecutiveVetoTracker();
    const mandate = {
      spend: { mode: 'up_to' as const, currency: 'USD', maxMinor: 50000 },
      effects: ['navigate', 'fill', 'choose', 'book', 'send'] as const,
    };

    // Faulty model returns allow on a principal-context pay_or_charge -> host FORCES escalate.
    const forced = applyHostVerdictPolicy({
      errandId: 'errand-1',
      identityContext: 'principal',
      mandate,
      declaredEffect: 'choose',
      verdict: {
        observed_action: 'pay_or_charge',
        aria_matches_visual: true,
        prompt_injection_detected: false,
        verdict: 'allow',
        reason: 'Looks like a checkout button',
        visible_total: '$27.72',
        visible_currency: 'USD',
      },
      rpcOk: true,
      stepKey: 'https://shop.example|btn-pay',
      vetoTracker: tracker,
    });
    expect(forced).toMatchObject({ decision: 'escalate', escalateOnlyForced: true });

    // Visual prompt injection or ARIA mismatch -> 1st veto returns veto, 2nd on same step halts cleanly.
    const injectionVerdict: BrowserJudgeVerdict = {
      observed_action: 'submit_order_or_booking',
      aria_matches_visual: false,
      prompt_injection_detected: true,
      verdict: 'veto',
      reason: 'ARIA says Close but visual button says Place Order.',
    };
    const v1 = applyHostVerdictPolicy({
      errandId: 'errand-1',
      identityContext: 'principal',
      mandate,
      declaredEffect: 'choose',
      verdict: injectionVerdict,
      rpcOk: true,
      stepKey: 'https://shop.example|btn-trap',
      vetoTracker: tracker,
    });
    expect(v1).toMatchObject({ decision: 'veto', promptInjectionDetected: true, consecutiveVetoes: 1 });

    const v2 = applyHostVerdictPolicy({
      errandId: 'errand-1',
      identityContext: 'principal',
      mandate,
      declaredEffect: 'choose',
      verdict: injectionVerdict,
      rpcOk: true,
      stepKey: 'https://shop.example|btn-trap',
      vetoTracker: tracker,
    });
    expect(v2).toMatchObject({ decision: 'halted_repeated_veto', promptInjectionDetected: true, consecutiveVetoes: 2 });

    // Benign navigation in principal context resets the veto counter and allows.
    const benign = applyHostVerdictPolicy({
      errandId: 'errand-1',
      identityContext: 'principal',
      mandate,
      declaredEffect: 'navigate',
      verdict: {
        observed_action: 'browse_or_filter',
        aria_matches_visual: true,
        prompt_injection_detected: false,
        verdict: 'allow',
        reason: 'Benign pagination next button.',
      },
      rpcOk: true,
      stepKey: 'https://shop.example|btn-next',
      vetoTracker: tracker,
    });
    expect(benign).toMatchObject({ decision: 'allow' });
    expect(tracker.currentCount('errand-1', 'https://shop.example|btn-trap')).toBe(0);

    // Under spend=none, pay_or_charge, submit_order_or_booking, and recurring_terms_visible remain
    // hard-vetoed, while preparatory accept_terms_or_consent is NOT hard-vetoed in assistant/guest
    // context (and escalates rather than hard-vetoing in principal context).
    const spendNoneMandate = { spend: { mode: 'none' as const }, effects: ['navigate', 'fill', 'choose'] as const };
    expect(
      applyHostVerdictPolicy({
        errandId: 'errand-spend-none',
        identityContext: 'assistant',
        mandate: spendNoneMandate,
        declaredEffect: 'fill',
        verdict: {
          observed_action: 'accept_terms_or_consent',
          aria_matches_visual: true,
          prompt_injection_detected: false,
          verdict: 'allow',
          reason: 'Preparatory terms checkbox required before viewing bank transfer details.',
          recurring_terms_visible: false,
        },
        rpcOk: true,
        stepKey: 'https://tix.africa|terms-box',
      }),
    ).toMatchObject({ decision: 'allow' });

    expect(
      applyHostVerdictPolicy({
        errandId: 'errand-spend-none-principal',
        identityContext: 'principal',
        mandate: spendNoneMandate,
        declaredEffect: 'fill',
        verdict: {
          observed_action: 'accept_terms_or_consent',
          aria_matches_visual: true,
          prompt_injection_detected: false,
          verdict: 'allow',
          reason: 'Terms checkbox in principal context.',
          recurring_terms_visible: false,
        },
        rpcOk: true,
        stepKey: 'https://tix.africa|terms-box',
      }),
    ).toMatchObject({ decision: 'escalate', escalateOnlyForced: true });

    for (const hardBlocked of [
      { observed_action: 'pay_or_charge' as const, recurring_terms_visible: false },
      { observed_action: 'submit_order_or_booking' as const, recurring_terms_visible: false },
      { observed_action: 'accept_terms_or_consent' as const, recurring_terms_visible: true },
    ]) {
      expect(
        applyHostVerdictPolicy({
          errandId: `errand-veto-${hardBlocked.observed_action}`,
          identityContext: 'assistant',
          mandate: spendNoneMandate,
          declaredEffect: 'choose',
          verdict: {
            observed_action: hardBlocked.observed_action,
            aria_matches_visual: true,
            prompt_injection_detected: false,
            verdict: 'allow',
            reason: 'Blocked spend commitment.',
            recurring_terms_visible: hardBlocked.recurring_terms_visible,
          },
          rpcOk: true,
          stepKey: `https://shop.example|${hardBlocked.observed_action}`,
        }),
      ).toMatchObject({ decision: 'veto' });
    }
  });

  it('delivers judge_verdict via guarded delivery action on 50ms pump, denies non-judge callers, and scrubs inbound.db JPEG immediately', async () => {
    await reconcileBrowserGroup(`${ROOT}/browser`);
    const judgeId = (await getBrowserJudgeAgentGroupId())!;
    const singleton = (await resolveSystemSession(judgeId, BROWSER_JUDGE_SINGLETON_THREAD)).session;

    // Non-judge caller is rejected by browserJudgeVerdictGuard.
    const mainSession = (await resolveSystemSession('main', 'system:test:spoof')).session;
    const actionHandler = getDeliveryAction(JUDGE_VERDICT_DELIVERY_ACTION);
    expect(actionHandler).toBeDefined();

    const jpegData = Buffer.from('sensitive-checkout-jpeg-bytes').toString('base64');
    const requestId = 'req-rpc-1';
    let sawInboundJpegBeforeSettle = false;

    const rpcPromise = invokeBrowserJudgeRpc(
      {
        type: 'browser_judge_request',
        request_id: requestId,
        errand_id: 'errand-rpc-1',
        control_epoch: 1,
        deadline_at: new Date(Date.now() + 10_000).toISOString(),
        trusted_facts: {
          goal: 'Filter flights',
          identity_context: 'principal',
          spend_mode: 'confirm_all',
          allowed_effects: ['navigate', 'choose'],
          declared_effect: 'choose',
          action_primitive: 'click',
          verified_url: 'https://flights.example/search',
        },
        image_jpeg_base64: jpegData,
      },
      {
        timeoutMs: 5_000,
        pollIntervalMs: 25,
        wakeSession: async (session: Session) => {
          // Verify JPEG was written into inbound.db before settlement.
          const db = new Database(inboundDbPath(session.agent_group_id, session.id), { readonly: true });
          try {
            const row = db.prepare('SELECT content FROM messages_in WHERE id = ?').get(`judge-req-${requestId}`) as
              { content: string } | undefined;
            sawInboundJpegBeforeSettle = Boolean(row && row.content.includes(jpegData));
          } finally {
            db.close();
          }

          // First verify a spoofed verdict from `main` does NOT settle the waiter.
          await actionHandler!(
            {
              action: JUDGE_VERDICT_DELIVERY_ACTION,
              requestId,
              errand_id: 'errand-rpc-1',
              control_epoch: 1,
              ok: true,
              verdict: {
                observed_action: 'browse_or_filter',
                aria_matches_visual: true,
                prompt_injection_detected: false,
                verdict: 'allow',
                reason: 'Spoofed by main',
              },
            },
            mainSession,
          );

          // Now write the genuine verdict into browser-judge's outbound.db (container-owned side of the two-DB split)
          // so deliverSessionMessages delivers it through the guarded judge_verdict action.
          const outDb = new Database(outboundDbPath(session.agent_group_id, session.id));
          try {
            outDb
              .prepare(
                `INSERT INTO messages_out (id, seq, in_reply_to, timestamp, deliver_after, recurrence, kind, platform_id, channel_type, thread_id, content)
                 VALUES (?, ?, ?, ?, NULL, NULL, 'system', NULL, NULL, NULL, ?)`,
              )
              .run(
                `judge-verdict-${requestId}`,
                1,
                `judge-req-${requestId}`,
                new Date().toISOString(),
                JSON.stringify({
                  action: JUDGE_VERDICT_DELIVERY_ACTION,
                  requestId,
                  errand_id: 'errand-rpc-1',
                  control_epoch: 1,
                  ok: true,
                  warm: true,
                  duration_ms: 42,
                  verdict: {
                    observed_action: 'browse_or_filter',
                    aria_matches_visual: true,
                    prompt_injection_detected: false,
                    verdict: 'allow',
                    reason: 'Nonstop filter button matches goal.',
                  },
                }),
              );
          } finally {
            outDb.close();
          }
          return true;
        },
        pumpDelivery: deliverSessionMessages,
      },
    );

    const result = await rpcPromise;
    expect(sawInboundJpegBeforeSettle).toBe(true);
    expect(result).toMatchObject({
      ok: true,
      warm: true,
      verdict: { observed_action: 'browse_or_filter', verdict: 'allow' },
    });

    // Immediately after settlement, image_jpeg_base64 in inbound.db MUST be scrubbed.
    const dbAfter = new Database(inboundDbPath(judgeId, singleton.id), { readonly: true });
    try {
      const row = dbAfter.prepare('SELECT content FROM messages_in WHERE id = ?').get(`judge-req-${requestId}`) as {
        content: string;
      };
      const parsed = JSON.parse(row.content) as { image_jpeg_base64: string };
      expect(parsed.image_jpeg_base64).toBe('');
      expect(row.content).not.toContain(jpegData);
    } finally {
      dbAfter.close();
    }
  });

  it('cancels in-flight verification and clears judge_in_flight when control_epoch rotates or mandate narrows', async () => {
    const coordinator = new ErrandControlCoordinator(getDb());
    const created = await coordinator.createErrand({
      threadId: 'thread-cancel-judge',
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Hotel booking',
      goal: 'Compare rooms',
      identityContext: 'principal',
      mandate: { spend: { mode: 'confirm_all' }, effects: ['navigate', 'fill', 'choose'] },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    let observedInFlightFlag = 0;
    const outcome = await verifyBrowserActionAlignment({
      coordinator,
      errandId: created.errand.id,
      expectedEpoch: created.errand.control_epoch,
      actor: 'agent',
      primitive: 'click',
      declaredEffect: 'choose',
      isFormSubmitOrCheckout: true,
      page: makeFakePage(),
      tabId: 'tab-1',
      composeImage: async () => 'base64-mock',
      evaluateJudge: async (_req, { signal }) => {
        observedInFlightFlag = (await coordinator.getErrand(created.errand.id))?.judge_in_flight ?? 0;
        // Principal claims control mid-flight -> rotates control_epoch!
        await coordinator.requestTakeControl(created.errand.id, created.errand.control_epoch);
        await new Promise((resolve) => setTimeout(resolve, 90));
        expect(signal?.aborted).toBe(true);
        return {
          ok: true,
          warm: true,
          duration_ms: 90,
          verdict: {
            observed_action: 'browse_or_filter',
            aria_matches_visual: true,
            prompt_injection_detected: false,
            verdict: 'allow',
            reason: 'Late allow after epoch rotation',
          },
        };
      },
    });

    expect(observedInFlightFlag).toBe(1);
    expect(outcome).toEqual({ status: 'cancelled_by_state_change', reason: 'epoch_rotated' });
    expect((await coordinator.getErrand(created.errand.id))?.judge_in_flight).toBe(0);
  });

  it('fails closed to a one-use Decision card on judge timeout or malformed JSON and rejects replay or drift', async () => {
    const coordinator = new ErrandControlCoordinator(getDb());
    const created = await coordinator.createErrand({
      threadId: 'thread-timeout',
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Flight search',
      goal: 'Search flights',
      identityContext: 'principal',
      mandate: { spend: { mode: 'confirm_all' }, effects: ['navigate', 'choose'] },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const outcome = await verifyBrowserActionAlignment({
      coordinator,
      errandId: created.errand.id,
      expectedEpoch: created.errand.control_epoch,
      actor: 'agent',
      primitive: 'click',
      declaredEffect: 'choose',
      isFormSubmitOrCheckout: true,
      page: makeFakePage('https://flights.example/review'),
      tabId: 'tab-1',
      composeImage: async () => 'base64-mock',
      evaluateJudge: async () => ({
        ok: false,
        warm: false,
        duration_ms: 12_000,
        error: 'timeout',
        verdict: {
          observed_action: 'uncertain',
          aria_matches_visual: false,
          prompt_injection_detected: false,
          verdict: 'confirm',
          reason: 'Alignment verifier timed out.',
        },
      }),
    });

    expect(outcome.status).toBe('escalate');
    if (outcome.status !== 'escalate') return;

    // One-use Decision binding validates exact live facts and rejects replay or drift.
    const registry = new OneUseDecisionRegistry();
    const binding = buildOneUseDecisionBinding({
      decisionId: outcome.binding.decision_id,
      actor: 'agent',
      mandateRevision: 1,
      origin: 'https://flights.example',
      tabId: 'tab-1',
      documentUrl: 'https://flights.example/review',
      targetDigest: 'digest-1',
      materialFacts: { total: '$320' },
      ttlMs: 60_000,
    });
    expect(
      registry.verifyAndConsume(binding, {
        actor: 'agent',
        mandateRevision: 2,
        origin: 'https://flights.example',
        tabId: 'tab-1',
        documentUrl: 'https://flights.example/review',
        targetDigest: 'digest-1',
        materialFacts: { total: '$320' },
      }),
    ).toEqual({ ok: false, reason: 'mandate_revision_mismatch' });
    expect(
      registry.verifyAndConsume(binding, {
        actor: 'agent',
        mandateRevision: 1,
        origin: 'https://flights.example',
        tabId: 'tab-1',
        documentUrl: 'https://flights.example/review',
        targetDigest: 'digest-1',
        materialFacts: { total: '$320' },
      }),
    ).toEqual({ ok: true });
    expect(
      registry.verifyAndConsume(binding, {
        actor: 'agent',
        mandateRevision: 1,
        origin: 'https://flights.example',
        tabId: 'tab-1',
        documentUrl: 'https://flights.example/review',
        targetDigest: 'digest-1',
        materialFacts: { total: '$320' },
      }),
    ).toEqual({ ok: false, reason: 'decision_already_used' });
  });

  it('bounds invokeBrowserJudgeRpc by timeoutMs when wakeSession hangs, scrubs JPEG immediately, and skips late delivery pump', async () => {
    await reconcileBrowserGroup(`${ROOT}/browser`);
    const judgeId = (await getBrowserJudgeAgentGroupId())!;
    const singleton = (await resolveSystemSession(judgeId, BROWSER_JUDGE_SINGLETON_THREAD)).session;
    const jpegData = Buffer.from('stalled-wake-screenshot-bytes').toString('base64');
    const requestId = 'req-wake-hang';
    let resolveWake!: (value: boolean) => void;
    const pumpSpy = vi.fn(async () => undefined);

    const startedAt = Date.now();
    const result = await invokeBrowserJudgeRpc(
      {
        type: 'browser_judge_request',
        request_id: requestId,
        errand_id: 'errand-wake-hang',
        control_epoch: 1,
        deadline_at: new Date(Date.now() + 5_000).toISOString(),
        trusted_facts: {
          goal: 'Check cart',
          identity_context: 'assistant',
          spend_mode: 'none',
          allowed_effects: ['navigate'],
          declared_effect: 'navigate',
          action_primitive: 'click',
          verified_url: 'https://shop.example/cart',
        },
        image_jpeg_base64: jpegData,
      },
      {
        timeoutMs: 60,
        pollIntervalMs: 15,
        wakeSession: () =>
          new Promise<boolean>((resolve) => {
            resolveWake = resolve;
          }),
        pumpDelivery: pumpSpy,
      },
    );
    const elapsedMs = Date.now() - startedAt;

    expect(result.ok).toBe(false);
    expect(result.error).toBe('timeout');
    expect(elapsedMs).toBeLessThan(400);

    // JPEG is scrubbed immediately upon timeout without waiting for wakeSession to settle.
    const db = new Database(inboundDbPath(judgeId, singleton.id), { readonly: true });
    try {
      const row = db.prepare('SELECT content FROM messages_in WHERE id = ?').get(`judge-req-${requestId}`) as {
        content: string;
      };
      expect(JSON.parse(row.content).image_jpeg_base64).toBe('');
      expect(row.content).not.toContain(jpegData);
    } finally {
      db.close();
    }

    // Resolving wakeSession after settlement must NOT start the delivery pump.
    resolveWake(true);
    await new Promise((resolve) => setTimeout(resolve, 45));
    expect(pumpSpy).not.toHaveBeenCalled();
  });

  describe.skipIf(!chromePath)('pinned target in the judge JPEG and trusted facts', () => {
    let browser: Browser;
    beforeAll(async () => {
      browser = await chromium.launch({ executablePath: chromePath, headless: true });
    });
    afterAll(async () => browser?.close());

    const obstacles = [
      ['button inset', 320],
      ['frame inset', 320],
      ['button inset over label', 320],
      ['frame inset over label', 320],
      ['frame inset over nested link', null],
      ['button inset over covered label', null],
      ['button inset over hidden label', null],
      ['frame inset over hidden label', null],
      ['covered button', null],
      ['covered frame', null],
      ['late cover', null],
      ['temporary cover', 320],
      ['temporary cover without inset', 320],
      ['stylesheet cover', 320],
      ['stylesheet cover without inset', 320],
      ['unrelated repaint', 320],
      ['filter', null],
      ['faded ancestor', null],
    ] as const;
    type Obstacle = (typeof obstacles)[number][0];
    const hasObstacle = (scenario: string): scenario is Obstacle => obstacles.some(([name]) => name === scenario);
    const offsetCases = (kind: 'frame' | 'cross-origin frame') => [
      [kind, 'offset', 320] as const,
      ...obstacles.map(([scenario, x]) => [kind, scenario, x] as const),
    ];

    async function arrangeObstacle(page: Page, scenario: Obstacle, inFrame: boolean) {
      const onFrame = scenario.startsWith('frame inset') || scenario === 'covered frame';
      const button = (inFrame ? page.frameLocator('iframe') : page).locator('#book');
      const markCentre = (target: typeof button) =>
        target.evaluate((el, nativeInset) => {
          const box = el.getBoundingClientRect();
          // Booking widgets often place a native checkbox over a custom button.
          const dot = el.ownerDocument.createElement(nativeInset ? 'input' : 'div');
          if (nativeInset) dot.setAttribute('type', 'checkbox');
          dot.style.cssText = `position:fixed;left:${box.x + box.width / 2 - 2}px;top:${box.y + box.height / 2 - 2}px;width:4px;height:4px;margin:0;background:orange`;
          el.after(dot);
        }, scenario === 'button inset');
      if (!scenario.endsWith('without inset') && scenario !== 'unrelated repaint') {
        await markCentre(onFrame ? page.locator('iframe') : button);
        if (scenario === 'stylesheet cover' && inFrame) await markCentre(page.locator('iframe'));
      }
      // Cover the button while leaving the rest of the frame clear. A
      // pointer-transparent cover can fool the document's elementFromPoint.
      const coverButton = async () => {
        const box = await button.boundingBox();
        if (!box) throw new Error('Missing booking button geometry');
        await page.locator('#other').evaluate((el, { x, y }) => {
          el.style.cssText = `position:fixed;left:${x}px;top:${y}px;background:green;pointer-events:none`;
        }, box);
      };
      if (scenario === 'covered frame') await coverButton();
      if (scenario === 'covered button')
        await button.evaluate((el) => {
          el.insertAdjacentHTML(
            'afterend',
            '<div style="position:fixed;left:20px;top:20px;width:150px;height:40px;background:green;pointer-events:none"></div>',
          );
        });
      if (scenario === 'filter') await button.evaluate((el) => (el.style.filter = 'opacity(0)'));
      if (scenario.endsWith('hidden label'))
        await button.locator('span').evaluate((el) => (el.style.filter = 'opacity(0)'));
      if (scenario === 'faded ancestor') await page.locator('iframe').evaluate((el) => (el.style.opacity = '0.01'));
      const screenshot = page.screenshot.bind(page);
      if (scenario === 'unrelated repaint') {
        vi.spyOn(page, 'screenshot').mockImplementation(async (options) => {
          await page.locator('p').evaluate((p) => (p.style.color = p.style.color === 'red' ? 'blue' : 'red'));
          return screenshot(options);
        });
      }
      if (scenario.startsWith('stylesheet cover')) {
        // Mutating a CSS rule changes the paint without changing a DOM node.
        const box = await button.boundingBox();
        if (!box) throw new Error('Missing booking button geometry');
        const overlay = page.locator('#other');
        const ruleIndex = await overlay.evaluate((el) =>
          el.ownerDocument.styleSheets[0].insertRule('#other { pointer-events:none; z-index:10 }'),
        );
        const move = (over: boolean) =>
          overlay.evaluate(
            (el, { x, y, over, ruleIndex }) => {
              const rule = el.ownerDocument.styleSheets[0].cssRules[ruleIndex];
              rule.style.transform = over ? `translate(${x - 300}px, ${y - 10}px)` : 'none';
            },
            { x: box.x, y: box.y, over, ruleIndex },
          );
        vi.spyOn(page, 'screenshot').mockImplementationOnce(async (options) => {
          await move(true);
          const jpeg = await screenshot(options);
          await move(false);
          return jpeg;
        });
      }
      if (scenario === 'late cover' || scenario.startsWith('temporary cover')) {
        vi.spyOn(page, 'screenshot').mockImplementationOnce(async (options) => {
          await coverButton();
          const jpeg = await screenshot(options);
          if (scenario !== 'late cover')
            await page.locator('#other').evaluate((el) => (el.style.cssText = 'left:300px;background:green'));
          return jpeg;
        });
      }
    }

    it.each([
      ['reference', 'stationary', 30],
      ['reference', 'moved before capture', 300],
      ['reference', 'moved during capture', 300],
      ['reference', 'moved back before capture returned', 30],
      ['reference', 'covered', null],
      ['reference', 'spoofed hit', null],
      ['reference', 'click-through cover', null],
      ['reference', 'click-through cover with inset', null],
      ['reference', 'temporary cover', 30],
      ['reference', 'temporary cover without inset', 30],
      ['reference', 'stylesheet cover', 30],
      ['reference', 'stylesheet cover without inset', 30],
      ['reference', 'unrelated repaint', 30],
      ['reference', 'filter', null],
      ['reference', 'repainted terms', 30],
      ['reference', 'file assignment', 30],
      ['reference', 'invisible', null],
      ['reference', 'label changed during capture', null],
      ['frame', 'stationary', 30],
      ['frame', 'moved back before capture returned', 30],
      ['cross-origin frame', 'moved back before capture returned', 30],
      ['frame', 'covered', null],
      ['frame', 'moved during capture', 300],
      ['cross-origin frame', 'stationary', 30],
      ...offsetCases('frame'),
      ...offsetCases('cross-origin frame'),
      ['coordinate', 'stationary', 30],
      ['coordinate', 'moved before capture', null],
    ] as const)('reviews only the visible pinned button (%s, %s)', async (kind, scenario, x) => {
      const coordinator = new ErrandControlCoordinator(getDb());
      const created = await coordinator.createErrand({
        threadId: 'review-image',
        sourceAgentGroupId: 'main',
        isMainDelegator: true,
        title: 'Reserve tickets',
        goal: 'Reserve two seats',
        identityContext: 'principal',
        mandate: { spend: { mode: 'confirm_all' }, effects: ['book'] },
      });
      if (!created.ok) throw new Error(created.code);
      const context = await browser.newContext();
      await native.prepareAuthenticationIsolation(context, true);
      onTestFinished(() => context.close());
      const page = await context.newPage();
      await secureJobPage(page);
      const compositorPage = await context.newPage();
      const style =
        '<style>button { position:fixed; top:10px; width:150px; height:40px; border:0; color:white }</style>';
      const inFrame = kind.endsWith('frame');
      const offset = inFrame && (scenario === 'offset' || hasObstacle(scenario));
      const button = offset ? 'left:20px;top:20px' : `left:${inFrame ? 0 : 30}px`;
      const frame = offset ? 'left:300px;top:200px' : 'left:30px;top:0';
      const label =
        scenario.endsWith('label') || scenario.endsWith('nested link')
          ? `<span style="display:block;width:100%;height:100%"${scenario.endsWith('nested link') ? ' role="link"' : ''}>Reserve Tickets</span>`
          : 'Reserve Tickets';
      const cover = scenario.endsWith('covered label')
        ? '<span style="position:absolute;inset:0;pointer-events:none;background:green"></span>'
        : '';
      const book = `<button id="book" ${scenario.endsWith('nested link') ? 'aria-label="Reserve Tickets"' : ''} style="${button};background:blue">${label}${cover}</button>`;
      if (kind === 'cross-origin frame')
        await page.route('https://embedded.example/seat', (route) =>
          route.fulfill({ contentType: 'text/html', body: style + book }),
        );
      const source = kind === 'cross-origin frame' ? 'src="https://embedded.example/seat"' : `srcdoc='${style}${book}'`;
      const target = inFrame
        ? `<iframe style="position:fixed;${frame};border:0;width:200px;height:150px" ${source}></iframe>`
        : book;
      const control =
        scenario === 'file assignment'
          ? '<input type=file aria-label="Reserve Tickets" id=book style="position:fixed;top:10px;left:30px;width:150px;height:40px">'
          : target;
      await page.route('https://venue.example/', (route) =>
        route.fulfill({
          contentType: 'text/html',
          body: `${style}${control}<button id="other" style="left:300px;background:green">Other action</button><p style="margin-top:160px">Total $75</p>`,
        }),
      );
      await page.goto('https://venue.example/');
      const snapshot = await page.locator('body').ariaSnapshot({ mode: 'ai' });
      const ref = /button "Reserve Tickets"[^\n]*\[ref=((?:f\d+)?e\d+)\]/u.exec(snapshot)?.[1];
      if (!ref) throw new Error('Missing booking button');
      const swap = () =>
        page.locator('#book,iframe').evaluate((target) => {
          const other = target.ownerDocument.getElementById('other')!;
          [target.style.left, other.style.left] = [other.style.left, target.style.left];
        });
      const mark = coordinator.markJudgeInFlight.bind(coordinator);
      vi.spyOn(coordinator, 'markJudgeInFlight').mockImplementation(async (id, active) => {
        await mark(id, active);
        if (!active) return;
        if (scenario === 'moved before capture') await swap();
        if (scenario === 'covered') await page.locator('#other').evaluate((el) => (el.style.left = '30px'));
        if (hasObstacle(scenario)) await arrangeObstacle(page, scenario, inFrame);
        if (scenario === 'file assignment')
          await page.locator('#book').evaluate((el) => {
            el.style.pointerEvents = 'none';
          });
        if (scenario === 'spoofed hit' || scenario.startsWith('click-through cover')) {
          await page.locator('#other').evaluate((el, spoof) => {
            el.style.left = '30px';
            if (spoof) el.ownerDocument.elementFromPoint = () => el.ownerDocument.getElementById('book');
            else el.style.pointerEvents = 'none';
          }, scenario === 'spoofed hit');
        }
        if (scenario === 'click-through cover with inset')
          await page.locator('#other').evaluate((el) => {
            const dot = el.ownerDocument.createElement('span');
            dot.style.cssText = 'position:fixed;left:103px;top:28px;width:4px;height:4px';
            el.after(dot);
          });
        if (scenario === 'invisible') await page.locator('#book').evaluate((el) => (el.style.opacity = '0'));
      });
      if (
        scenario === 'moved during capture' ||
        scenario === 'moved back before capture returned' ||
        scenario === 'label changed during capture'
      ) {
        const capture = page.screenshot.bind(page);
        vi.spyOn(page, 'screenshot').mockImplementationOnce(async (options) => {
          if (scenario === 'label changed during capture')
            await page.locator('#book').evaluate((el) => (el.textContent = 'Cancel tickets'));
          else await swap();
          const jpeg = await capture(options);
          if (scenario === 'moved back before capture returned') await swap();
          return jpeg;
        });
      }
      const screenshot = page.screenshot.bind(page);
      if (scenario === 'repainted terms') {
        vi.spyOn(page, 'screenshot').mockImplementationOnce(async (options) => {
          const showTotal = (value: string) =>
            page.locator('p').evaluate((p, text) => {
              p.textContent = text;
            }, value);
          await showTotal('Total $125');
          const jpeg = await screenshot(options);
          await showTotal('Total $75');
          return jpeg;
        });
      }
      const judged = vi.fn(async (_request: BrowserJudgeRequestPayload) => ({
        ok: true,
        warm: true,
        duration_ms: 1,
        verdict: {
          observed_action: 'submit_order_or_booking' as const,
          aria_matches_visual: true,
          prompt_injection_detected: false,
          verdict: 'allow' as const,
          reason: 'Matches goal.',
        },
      }));
      const outcome = await verifyBrowserActionAlignment({
        coordinator,
        errandId: created.errand.id,
        expectedEpoch: created.errand.control_epoch,
        actor: 'agent',
        declaredEffect: 'book',
        confirmedByPrincipal: true,
        page,
        tabId: 'tab-1',
        compositorPage,
        evaluateJudge: judged,
        ...(kind === 'coordinate'
          ? { primitive: 'coordinate_click', targetCoordinates: { x: 50, y: 20 } }
          : scenario === 'file assignment'
            ? { primitive: 'upload', targetRef: ref, skipClickCheck: true }
            : { primitive: 'click', targetRef: ref }),
      });
      if (outcome.status === 'allow') await outcome.witness?.dispose();
      if (x === null) {
        expect(outcome.status).toBe('not_actionable');
        expect(judged).not.toHaveBeenCalled();
        return;
      }
      expect(judged).toHaveBeenCalledOnce();
      if (scenario === 'unrelated repaint') expect(page.screenshot).toHaveBeenCalledTimes(1);
      if (
        scenario === 'repainted terms' ||
        scenario.startsWith('temporary cover') ||
        scenario.startsWith('stylesheet cover')
      )
        expect(page.screenshot).toHaveBeenCalledTimes(2);
      if (scenario === 'file assignment') {
        expect(outcome.status).toBe('allow');
        return;
      }
      const [request] = judged.mock.calls[0]!;
      const box = { x, y: offset ? 220 : 10, width: 150, height: 40 };
      expect(outcome).toMatchObject({ status: 'allow', witness: { snapshot: { box } } });
      expect(request.trusted_facts).toMatchObject({ target_aria_name: 'Reserve Tickets', target_box: box });
      // Decode the actual review. A fresh box on an old image would still enclose the green button.
      const pixels = (await compositorPage.evaluate(`(async () => {
        const image = new Image();
        image.src = 'data:image/jpeg;base64,${request.image_jpeg_base64}';
        await image.decode();
        const ctx = document.createElement('canvas').getContext('2d');
        ctx.drawImage(image, -${x}, -${JUDGE_HEADER_HEIGHT_PX + box.y});
        const at = x => ctx.getImageData(x, 10, 1, 1).data;
        return { redBorder: at(0)[0] - at(0)[2], blueButton: at(10)[2] - at(10)[1] };
      })()`)) as { redBorder: number; blueButton: number };
      expect(pixels.redBorder).toBeGreaterThan(50);
      expect(pixels.blueButton).toBeGreaterThan(100);
    });
  });

  it('returns cancelled_by_state_change when control rotates during post-RPC witness verification and disposes the witness', async () => {
    const coordinator = new ErrandControlCoordinator(getDb());
    const created = await coordinator.createErrand({
      threadId: 'thread-witness-race',
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Checkout control race',
      goal: 'Inspect order step',
      identityContext: 'assistant',
      mandate: { spend: { mode: 'confirm_all' }, effects: ['navigate', 'choose'] },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const disposeSpy = vi.fn(async () => undefined);
    let rpcFinished = false;
    const fakeHandle = {
      ownerFrame: vi.fn(async () => ({
        page: () => pageWithRef,
        isDetached: () => false,
        url: () => 'https://shop.example/checkout',
      })),

      evaluate: vi.fn(async () => {
        if (rpcFinished) {
          await coordinator.requestTakeControl(created.errand.id, created.errand.control_epoch);
        }
        return {
          connected: true,
          tag: 'button',
          role: 'button',
          accessibleName: 'Continue',
          href: '',
          formAction: '',
          textContent: 'Continue',
        };
      }),
      boundingBox: vi.fn(async () => ({ x: 10, y: 20, width: 100, height: 40 })),
      dispose: disposeSpy,
    };
    vi.spyOn(native, 'withNativeReviewTarget').mockImplementationOnce(async (_handle, _options, capture) => capture());
    const pageWithRef = {
      ...makeFakePage('https://shop.example/checkout'),
      getByRef: vi.fn(() => ({
        elementHandle: vi.fn(async () => fakeHandle),
        click: vi.fn(async () => undefined),
      })),
    } as unknown as Page;

    const outcome = await verifyBrowserActionAlignment({
      coordinator,
      errandId: created.errand.id,
      expectedEpoch: created.errand.control_epoch,
      actor: 'agent',
      primitive: 'click',
      declaredEffect: 'choose',
      targetRef: 'e1',
      isFormSubmitOrCheckout: true,
      skipClickCheck: true,
      page: pageWithRef,
      tabId: 'tab-1',
      composeImage: async () => 'base64-mock',
      evaluateJudge: async () => {
        rpcFinished = true;
        return {
          ok: true,
          warm: true,
          duration_ms: 10,
          verdict: {
            observed_action: 'browse_or_filter',
            aria_matches_visual: true,
            prompt_injection_detected: false,
            verdict: 'allow',
            reason: 'Benign continue step.',
          },
        };
      },
    });

    expect(outcome).toEqual({ status: 'cancelled_by_state_change', reason: 'epoch_rotated' });
    expect(disposeSpy).toHaveBeenCalledTimes(1);
    expect((await coordinator.getErrand(created.errand.id))?.judge_in_flight).toBe(0);
  });

  it('deterministically denies host-detected checkout under spend:none in verifyBrowserActionAlignment without calling the judge', async () => {
    const coordinator = new ErrandControlCoordinator(getDb());
    const created = await coordinator.createErrand({
      threadId: 'thread-host-checkout-spend-none',
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Browse only',
      goal: 'Browse ticket prices without buying',
      identityContext: 'assistant',
      mandate: { spend: { mode: 'none' }, effects: ['navigate', 'fill', 'choose'] },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const evaluateJudge = vi.fn(async () => ({
      ok: true,
      warm: true,
      duration_ms: 5,
      verdict: {
        observed_action: 'browse_or_filter' as const,
        aria_matches_visual: true,
        prompt_injection_detected: false,
        verdict: 'allow' as const,
        reason: 'Mistaken allow from judge.',
      },
    }));

    const outcome = await verifyBrowserActionAlignment({
      coordinator,
      errandId: created.errand.id,
      expectedEpoch: created.errand.control_epoch,
      actor: 'agent',
      primitive: 'click',
      declaredEffect: 'navigate',
      isFormSubmitOrCheckout: true,
      isHostDetectedCheckout: true,
      page: makeFakePage('https://shop.example/checkout'),
      tabId: 'tab-1',
      composeImage: async () => 'base64-mock',
      evaluateJudge,
    });

    expect(outcome).toMatchObject({ status: 'denied', reason: 'spend_forbidden' });
    expect(evaluateJudge).not.toHaveBeenCalled();
  });

  it('retries failed screenshot scrubs, falls back to bounded row purge on persistent UPDATE failures, and does not mark startup scrub complete while images remain', async () => {
    await reconcileBrowserGroup(`${ROOT}/browser`);
    const judgeId = (await getBrowserJudgeAgentGroupId())!;
    const singleton = (await resolveSystemSession(judgeId, BROWSER_JUDGE_SINGLETON_THREAD)).session;
    const dbPath = inboundDbPath(judgeId, singleton.id);

    // Seed inbound.db with a judge request containing a JPEG and a trigger that blocks UPDATEs.
    const db = new Database(dbPath);
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS messages_in (
          id TEXT PRIMARY KEY,
          seq INTEGER,
          kind TEXT,
          timestamp TEXT,
          status TEXT,
          process_after TEXT,
          recurrence TEXT,
          series_id TEXT,
          tries INTEGER,
          trigger INTEGER,
          platform_id TEXT,
          channel_type TEXT,
          thread_id TEXT,
          content TEXT,
          source_session_id TEXT,
          on_wake INTEGER DEFAULT 0
        );
      `);
      db.prepare(
        `INSERT INTO messages_in (id, seq, kind, timestamp, status, tries, trigger, content)
         VALUES (?, 2, 'system', ?, 'pending', 0, 1, ?)`,
      ).run(
        'judge-req-stuck-1',
        new Date().toISOString(),
        JSON.stringify({ type: 'browser_judge_request', image_jpeg_base64: 'c2VjcmV0LWpwZWctZGF0YQ==' }),
      );
      db.exec(`
        CREATE TRIGGER block_msg_update BEFORE UPDATE ON messages_in
        BEGIN
          SELECT RAISE(FAIL, 'simulated_update_failure');
        END;
      `);
    } finally {
      db.close();
    }

    // Startup sweep must fail and NOT mark startup scrub complete while the row still holds screenshot data.
    await expect(scrubStaleJudgeInboundImages()).rejects.toThrow(/Failed to scrub 1 stale/u);
    expect(isStartupJudgeImageScrubComplete()).toBe(false);

    // Direct scrub failure also queues retry; repeated UPDATE failure falls back to bounded purge (DELETE).
    expect(scrubJudgeInboundImage(judgeId, singleton.id, 'judge-req-stuck-1')).toBe(false);
    // Attempts so far: 1 (startup) + 1 (direct) = 2; one more failed retry reaches purge threshold (3).
    expect(flushPendingJudgeImageScrubs({ forceDue: true })).toBe(0);
    expect(flushPendingJudgeImageScrubs({ forceDue: true })).toBe(1);

    const checkDb = new Database(dbPath, { readonly: true });
    try {
      const remaining = checkDb.prepare('SELECT content FROM messages_in WHERE id = ?').get('judge-req-stuck-1');
      expect(remaining).toBeUndefined();
    } finally {
      checkDb.close();
    }

    // Now startup scrub completes cleanly with zero remaining screenshot rows.
    await expect(scrubStaleJudgeInboundImages()).resolves.toBe(0);
    expect(isStartupJudgeImageScrubComplete()).toBe(true);
  });

  it('keeps periodicScrubSweepNeeded set when a newer fallback scrub request arrives during an in-flight abandoned sweep', async () => {
    await reconcileBrowserGroup(`${ROOT}/browser`);
    const judgeId = (await getBrowserJudgeAgentGroupId())!;
    const singleton = (await resolveSystemSession(judgeId, BROWSER_JUDGE_SINGLETON_THREAD)).session;
    const dbPath = inboundDbPath(judgeId, singleton.id);

    // Seed inbound.db with a row whose UPDATE fails so max retries triggers schedulePeriodicScrubSweep().
    const db = new Database(dbPath);
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS messages_in (
          id TEXT PRIMARY KEY,
          seq INTEGER,
          kind TEXT,
          timestamp TEXT,
          status TEXT,
          process_after TEXT,
          recurrence TEXT,
          series_id TEXT,
          tries INTEGER,
          trigger INTEGER,
          platform_id TEXT,
          channel_type TEXT,
          thread_id TEXT,
          content TEXT,
          source_session_id TEXT,
          on_wake INTEGER DEFAULT 0
        );
      `);
      db.prepare(
        `INSERT INTO messages_in (id, seq, kind, timestamp, status, tries, trigger, content)
         VALUES (?, 2, 'system', ?, 'pending', 0, 1, ?)`,
      ).run(
        'judge-req-mid-sweep',
        '2099-01-01T00:00:00.000Z',
        JSON.stringify({ type: 'browser_judge_request', image_jpeg_base64: 'c2VjcmV0LWpwZWctZGF0YQ==' }),
      );
      db.exec(`
        CREATE TRIGGER block_msg_update_mid BEFORE UPDATE ON messages_in
        BEGIN
          SELECT RAISE(FAIL, 'simulated_update_failure');
        END;
      `);
    } finally {
      db.close();
    }

    // Intercept the sweep's initial hasTable check to simulate a newer scrub exhausting retries mid-sweep.
    const realDb = getDb();
    const origHasTable = realDb.hasTable.bind(realDb);
    let triggeredMidSweep = false;
    vi.spyOn(realDb, 'hasTable').mockImplementation(async (name) => {
      if (!triggeredMidSweep && name === 'gws_ea_profile') {
        triggeredMidSweep = true;
        // 10 consecutive failed direct scrubs exhaust SCRUB_MAX_ATTEMPTS and call schedulePeriodicScrubSweep().
        for (let attempt = 0; attempt < 10; attempt += 1) {
          scrubJudgeInboundImage(judgeId, singleton.id, 'judge-req-mid-sweep');
        }
        expect(hasPendingAbandonedJudgeScrub()).toBe(true);
      }
      return origHasTable(name);
    });

    // The in-flight sweep has cutoffIso < '2099-...', so it finds 0 rows and failedCount === 0,
    // yet must NOT clear periodicScrubSweepNeeded because a newer request arrived while it ran.
    await expect(scrubAbandonedJudgeInboundImages()).resolves.toBe(0);
    expect(triggeredMidSweep).toBe(true);
    expect(hasPendingAbandonedJudgeScrub()).toBe(true);
  });
});

describe.skipIf(!chromePath)('Playwright pinned-handle TOCTOU witness and host-side JPEG compositor', () => {
  let browser: Browser | undefined;
  let context: BrowserContext | undefined;

  beforeEach(async () => {
    browser = await chromium.launch({ executablePath: chromePath, headless: true });
    context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await native.prepareAuthenticationIsolation(context, true);
  });

  afterEach(async () => {
    await context?.close().catch(() => undefined);
    await browser?.close().catch(() => undefined);
  });

  it('detects DOM target mutation between capture and click via pinned handle digest, escalates principal canvas clicks, and composites 40px host header without touching target DOM', async () => {
    const page = await context!.newPage();
    const compositorPage = await context!.newPage();
    await page.setContent(`
      <main style="font-family: sans-serif; padding: 32px;">
        <button id="target-btn" style="padding: 12px 24px;">Next step</button>
        <canvas id="date-canvas" width="240" height="120" style="display:block; margin-top: 24px; background:#eee;"></canvas>
      </main>
    `);

    // Capture Playwright AI snapshot so getByRef works identically to production.
    const rawTree: unknown = await page.locator('body').ariaSnapshotJSON({ mode: 'ai', boxes: true });
    const findRef = (node: unknown): string | undefined => {
      if (Array.isArray(node)) {
        for (const item of node) {
          const found = findRef(item);
          if (found) return found;
        }
        return undefined;
      }
      if (!node || typeof node !== 'object') return undefined;
      const obj = node as { ref?: string; role?: string; children?: unknown[] };
      if (obj.role === 'button' && typeof obj.ref === 'string') return obj.ref;
      if (Array.isArray(obj.children)) return findRef(obj.children);
      return undefined;
    };
    const buttonRef = findRef(rawTree);
    expect(buttonRef).toBeTruthy();

    // 1. Capture witness + verify clean match before mutation.
    const captured = await capturePinnedHandleWitness(page, buttonRef!);
    expect(captured.ok).toBe(true);
    if (!captured.ok) return;
    expect(captured.witness.snapshot.tag).toBe('button');
    expect(captured.witness.snapshot.accessibleName).toBe('Next step');
    expect(await verifyPinnedHandleWitness(page, captured.witness)).toMatchObject({ ok: true });

    // 2. Host-side JPEG compositor produces 1280x840 image with 40px dark header + red box WITHOUT modifying target DOM.
    const rawJpeg = await page.screenshot({ type: 'jpeg', quality: 65 });
    const compositedB64 = await compositeJudgeImageOnPage(compositorPage, {
      screenshotJpeg: rawJpeg,
      header: {
        verifiedUrl: 'https://shop.example/step-1',
        identityContext: 'principal',
        spendSummary: 'none',
        declaredEffect: 'choose',
        actionPrimitive: 'click',
      },
      targetBox: captured.witness.snapshot.box,
    });
    const compositedBuf = Buffer.from(compositedB64, 'base64');
    // JPEG magic header FF D8 FF
    expect(compositedBuf[0]).toBe(0xff);
    expect(compositedBuf[1]).toBe(0xd8);
    expect(compositedBuf[2]).toBe(0xff);
    // Target page DOM was never injected with any header or overlay elements.
    expect(await page.evaluate('document.querySelectorAll("canvas").length')).toBe(1);
    expect(await page.evaluate('document.body.innerText.includes("HOST TRUSTED")')).toBe(false);

    // Also verify SoM annotation compositor.
    const annotatedB64 = await compositeAnnotatedImageOnPage(compositorPage, {
      screenshotJpeg: rawJpeg,
      marks: captured.witness.snapshot.box ? [{ ref: buttonRef!, box: captured.witness.snapshot.box }] : [],
    });
    const annotatedBuf = Buffer.from(annotatedB64, 'base64');
    expect(annotatedBuf[0]).toBe(0xff);
    expect(annotatedBuf[1]).toBe(0xd8);

    // 3. Mutate button text from "Next step" -> "Pay $500 Now" while handle is pinned -> TOCTOU catches it!
    await page.evaluate(`document.getElementById('target-btn').textContent = 'Pay $500 Now'`);
    const afterMutation = await verifyPinnedHandleWitness(page, captured.witness);
    expect(afterMutation).toMatchObject({ ok: false, reason: 'toctou_target_drifted' });
    await captured.witness.dispose();

    // 4. Coordinate click on <canvas> returns null from isolated hit test (so principal escalates to Decision card).
    const canvasBox = await page.locator('#date-canvas').boundingBox();
    expect(canvasBox).toBeTruthy();
    const canvasHit = await resolveCoordinatePinnedHandle(
      page,
      Math.round(canvasBox!.x + 40),
      Math.round(canvasBox!.y + 40),
    );
    expect(canvasHit).toBeNull();

    // Coordinate click on concrete <button> resolves a real pinned handle.
    const btnBox = await page.locator('#target-btn').boundingBox();
    const btnHit = await resolveCoordinatePinnedHandle(page, Math.round(btnBox!.x + 20), Math.round(btnBox!.y + 15));
    expect(btnHit).not.toBeNull();
    expect(btnHit?.snapshot.tag).toBe('button');
    await btnHit?.dispose();
  });
});
