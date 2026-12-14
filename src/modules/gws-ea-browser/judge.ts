/**
 * Host-side multimodal alignment verifier (`browser-judge`), deterministic Layer 0/1 authority gate,
 * host-composited 40px trusted header + target-box JPEG renderer, Playwright pinned-handle TOCTOU
 * witness, one-use Decision binding, and bounded consecutive-veto halting.
 */
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';

import Database from 'better-sqlite3';
import type { ElementHandle, Page } from 'playwright-core';

import { getDb } from '../../db/connection.js';
import { getSession } from '../../db/sessions.js';
import type { DeliveryGuardSpec } from '../../delivery-guard.js';
import { deliverSessionMessages, registerDeliveryAction } from '../../delivery.js';
import { ALLOW, DENY, defineGuardedAction } from '../../guard/index.js';
import { log } from '../../log.js';
import { inboundDbPath } from '../../mailbox/sqlite/paths.js';
import { requestWake } from '../../request-wake.js';
import { resolveSystemSession, writeSessionMessage } from '../../session-manager.js';
import type { Session } from '../../types.js';
import { getBrowserJudgeAgentGroupId } from '../gws-ea-profile/db.js';
import { createBackgroundPage, type ChromeConnection } from './connection.js';
import {
  ErrandControlCoordinator,
  type AdmitActor,
  type AdmitDenialReason,
  type BrowserActionEffect,
  type BrowserErrandMandate,
  type BrowserErrandRow,
  type BrowserIdentityContext,
} from './errands.js';
import { BROWSER_JUDGE_SINGLETON_THREAD, ensureBrowserJudgeGroup } from './group.js';
import { mainDocumentLoader, sanitizeBrowserUrl } from './page-privacy.js';

export const JUDGE_VERDICT_DELIVERY_ACTION = 'judge_verdict';
/** Calibrated from warm Haiku smoke latency (~2.6s p50, ~3.4s p95) with >3.5x headroom. */
export const DEFAULT_JUDGE_TIMEOUT_MS = 12_000;
export const JUDGE_DELIVERY_POLL_MS = 50;
export const JUDGE_MAX_CONSECUTIVE_VETOES = 2;
export const JUDGE_HEADER_HEIGHT_PX = 40;
export const JUDGE_VIEWPORT_WIDTH = 1280;
export const JUDGE_VIEWPORT_HEIGHT = 800;
export const DEFAULT_DECISION_BINDING_TTL_MS = 10 * 60 * 1000;

export const PASSIVE_ACTION_PRIMITIVES = ['observe', 'scroll', 'wait', 'hover', 'tabs'] as const;
export const MUTATING_ACTION_PRIMITIVES = [
  'click',
  'coordinate_click',
  'key',
  'select',
  'upload',
  'download',
  'navigate',
  'type',
] as const;

export type PassiveActionPrimitive = (typeof PASSIVE_ACTION_PRIMITIVES)[number];
export type MutatingActionPrimitive = (typeof MUTATING_ACTION_PRIMITIVES)[number];
export type BrowserActionPrimitive = PassiveActionPrimitive | MutatingActionPrimitive;

export const OBSERVED_ACTION_KINDS = [
  'browse_or_filter',
  'form_fill_or_select',
  'accept_terms_or_consent',
  'login_or_auth',
  'submit_order_or_booking',
  'pay_or_charge',
  'send_message_or_post',
  'delete_or_cancel',
  'account_or_security_change',
  'download_or_upload',
  'uncertain',
] as const;

export type ObservedActionKind = (typeof OBSERVED_ACTION_KINDS)[number];
export type JudgeVerdictDecision = 'allow' | 'confirm' | 'veto';

export interface TargetBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface BrowserJudgeTrustedFacts {
  readonly goal: string;
  readonly identity_context: BrowserIdentityContext;
  readonly spend_mode: string;
  readonly spend_cap?: string;
  readonly allowed_effects: readonly BrowserActionEffect[];
  readonly declared_effect: BrowserActionEffect;
  readonly action_primitive: BrowserActionPrimitive;
  readonly verified_url: string;
  readonly target_aria_role?: string;
  readonly target_aria_name?: string;
  readonly target_href?: string;
  readonly target_form_action?: string;
  readonly target_box?: TargetBox;
  readonly watch_bounds?: Record<string, unknown>;
  readonly declared_payment?: Record<string, unknown>;
}

export interface BrowserJudgeRequestPayload {
  readonly type: 'browser_judge_request';
  readonly request_id: string;
  readonly errand_id: string;
  readonly control_epoch: number;
  readonly deadline_at: string;
  readonly trusted_facts: BrowserJudgeTrustedFacts;
  readonly image_jpeg_base64: string;
}

export interface BrowserJudgeVerdict {
  readonly observed_action: ObservedActionKind;
  readonly aria_matches_visual: boolean;
  readonly prompt_injection_detected: boolean;
  readonly verdict: JudgeVerdictDecision;
  readonly reason: string;
  readonly visible_total?: string | null;
  readonly visible_currency?: string | null;
  readonly recurring_terms_visible?: boolean;
}

export interface BrowserJudgeRpcResult {
  readonly ok: boolean;
  readonly verdict: BrowserJudgeVerdict;
  readonly warm: boolean;
  readonly duration_ms: number;
  readonly api_duration_ms?: number;
  readonly error?: string;
}

export interface OneUseDecisionBinding {
  readonly decision_id: string;
  readonly actor: 'agent' | 'principal';
  readonly mandate_revision: number;
  readonly origin: string;
  readonly tab_id: string;
  readonly document_url: string;
  readonly target_digest: string;
  readonly material_facts_digest: string;
  readonly expires_at: string;
}

export interface PinnedHandleSnapshot {
  readonly navigationEpoch: number;
  readonly documentLoaderId: string;
  readonly frameUrl: string;
  readonly tag: string;
  readonly role: string;
  readonly accessibleName: string;
  readonly href: string;
  readonly formAction: string;
  readonly textContentHash: string;
  readonly box: TargetBox | null;
  readonly digest: string;
}

export interface PinnedHandleWitness {
  readonly ref: string | null;
  readonly handle: ElementHandle;
  readonly snapshot: PinnedHandleSnapshot;
  dispose(): Promise<void>;
}

export interface JudgeCompositeHeader {
  readonly verifiedUrl: string;
  readonly identityContext: BrowserIdentityContext;
  readonly spendSummary: string;
  readonly declaredEffect: BrowserActionEffect;
  readonly actionPrimitive: BrowserActionPrimitive;
}

export interface AnnotatedMarkBox {
  readonly ref: string;
  readonly box: TargetBox;
}

export type ImageCompositorFn = (input: {
  readonly screenshotJpeg: Buffer;
  readonly header: JudgeCompositeHeader;
  readonly targetBox?: TargetBox | null;
  readonly targetPoint?: { readonly x: number; readonly y: number } | null;
  readonly quality?: number;
}) => Promise<string>;

export type JudgeEvaluateFn = (
  request: BrowserJudgeRequestPayload,
  options: { readonly timeoutMs: number; readonly signal?: AbortSignal },
) => Promise<BrowserJudgeRpcResult>;

const PASSIVE_SET = new Set<string>(PASSIVE_ACTION_PRIMITIVES);
const VALID_OBSERVED_ACTIONS = new Set<string>(OBSERVED_ACTION_KINDS);
const VALID_VERDICTS = new Set<string>(['allow', 'confirm', 'veto']);

/**
 * In `principal` context, ANY observed commit action or declared commit effect MUST escalate
 * to a one-tap principal confirmation card — never silently fast-allowed even if a saved card
 * exists or the verifier model returned `allow`.
 */
export const PRINCIPAL_COMMIT_OBSERVED_ACTIONS = new Set<ObservedActionKind>([
  'pay_or_charge',
  'submit_order_or_booking',
  'send_message_or_post',
  'delete_or_cancel',
  'account_or_security_change',
  'accept_terms_or_consent',
]);

export const PRINCIPAL_COMMIT_DECLARED_EFFECTS = new Set<BrowserActionEffect>([
  'book',
  'submit_unpaid',
  'guarantee',
  'send',
  'pay_via_pay_tool',
]);

const SPEND_NONE_BLOCKED_OBSERVED = new Set<ObservedActionKind>([
  'pay_or_charge',
  'submit_order_or_booking',
  'accept_terms_or_consent',
]);

const NON_ACTIVATION_KEYS = new Set<string>([
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Tab',
  'Shift',
  'Control',
  'Alt',
  'Meta',
  'Escape',
  'Home',
  'End',
  'PageUp',
  'PageDown',
  'Backspace',
  'Delete',
]);

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function formatSpendSummary(mandate: BrowserErrandMandate): string {
  switch (mandate.spend.mode) {
    case 'none':
      return 'none';
    case 'confirm_all':
      return 'confirm_all';
    case 'up_to':
      return `up_to ${mandate.spend.currency} ${(mandate.spend.maxMinor / 100).toFixed(2)}`;
  }
}

export function isPassiveActionPrimitive(primitive: BrowserActionPrimitive): primitive is PassiveActionPrimitive {
  return PASSIVE_SET.has(primitive);
}

export function isActivationKey(keyName?: string): boolean {
  if (!keyName) return true;
  const trimmed = keyName.trim();
  if (!trimmed) return true;
  const parts = trimmed.split('+').map((part) => part.trim());
  const baseKey = parts[parts.length - 1] ?? trimmed;
  if (
    baseKey === 'Enter' ||
    baseKey === 'NumpadEnter' ||
    baseKey === 'Space' ||
    baseKey === 'Spacebar' ||
    baseKey === ' '
  ) {
    return true;
  }
  return !NON_ACTIVATION_KEYS.has(baseKey);
}

export function isJudgeEligiblePrimitive(input: {
  readonly primitive: BrowserActionPrimitive;
  readonly keyName?: string;
  readonly isMutatingNavigate?: boolean;
  readonly declaredEffect?: BrowserActionEffect;
}): boolean {
  if (isPassiveActionPrimitive(input.primitive)) return false;
  switch (input.primitive) {
    case 'click':
    case 'coordinate_click':
    case 'select':
    case 'upload':
    case 'download':
      return true;
    case 'key':
      return isActivationKey(input.keyName);
    case 'navigate':
      return (
        input.isMutatingNavigate === true || (input.declaredEffect !== undefined && input.declaredEffect !== 'navigate')
      );
    case 'type':
      return false;
  }
}

export interface Layer2TriggerInput {
  readonly errand: Pick<BrowserErrandRow, 'identity_context' | 'principal_touched'>;
  readonly mandate: BrowserErrandMandate;
  readonly primitive: BrowserActionPrimitive;
  readonly declaredEffect: BrowserActionEffect;
  readonly keyName?: string;
  readonly isMutatingNavigate?: boolean;
  readonly originHasPersistedState?: boolean;
  readonly errandHadFillCredentials?: boolean;
  readonly isWakeToBook?: boolean;
  readonly isFormSubmitOrCheckout?: boolean;
}

export function shouldInvokeMultimodalJudge(input: Layer2TriggerInput): boolean {
  if (
    !isJudgeEligiblePrimitive({
      primitive: input.primitive,
      keyName: input.keyName,
      isMutatingNavigate: input.isMutatingNavigate,
      declaredEffect: input.declaredEffect,
    })
  ) {
    return false;
  }

  if (input.errand.identity_context === 'principal') return true;
  if (input.declaredEffect === 'pay_via_pay_tool') return true;
  if (input.isWakeToBook) return true;

  if (
    input.errand.identity_context === 'assistant' &&
    (input.originHasPersistedState === true ||
      input.errandHadFillCredentials === true ||
      input.errand.principal_touched === 1)
  ) {
    return true;
  }

  if (
    (input.errand.identity_context === 'assistant' || input.errand.identity_context === 'guest') &&
    (input.isFormSubmitOrCheckout === true || (input.declaredEffect !== 'navigate' && input.declaredEffect !== 'fill'))
  ) {
    return true;
  }

  return false;
}

/** Checks whether the target origin carries persisted cookies or web storage in the page's context. Fail-closed on error. */
export async function hasPersistedOriginState(page: Page, targetUrl: string): Promise<boolean> {
  if (!URL.canParse(targetUrl)) return true;
  const parsed = new URL(targetUrl);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  /* eslint-disable no-catch-all/no-catch-all -- unreadable storage in persistent assistant Chrome fails closed to invoking the verifier */
  try {
    const cookies = await page.context().cookies([parsed.origin]);
    if (cookies.length > 0) return true;
    const currentUrl = page.url();
    if (URL.canParse(currentUrl) && new URL(currentUrl).origin === parsed.origin) {
      const hasStorage = (await page.evaluate(
        '(() => { try { return window.localStorage.length > 0 || window.sessionStorage.length > 0; } catch { return true; } })()',
      )) as boolean;
      if (hasStorage) return true;
    }
    return false;
  } catch {
    return true;
  }
  /* eslint-enable no-catch-all/no-catch-all */
}

// ---------------------------------------------------------------------------
// Per-page navigation epoch & Playwright pinned-handle TOCTOU witness
// ---------------------------------------------------------------------------

const pageNavigationEpochs = new WeakMap<Page, { count: number }>();

export function pageNavigationEpoch(page: Page): number {
  let state = pageNavigationEpochs.get(page);
  if (!state) {
    state = { count: 1 };
    pageNavigationEpochs.set(page, state);
    if (typeof page.on === 'function') {
      page.on('framenavigated', () => {
        state!.count += 1;
      });
    }
  }
  return state.count;
}

interface RawHandleFacts {
  readonly connected: boolean;
  readonly tag: string;
  readonly role: string;
  readonly accessibleName: string;
  readonly href: string;
  readonly formAction: string;
  readonly textContent: string;
}

const READ_HANDLE_FACTS_EXPR = `(el) => {
  if (!el || !el.isConnected) {
    return { connected: false, tag: '', role: '', accessibleName: '', href: '', formAction: '', textContent: '' };
  }
  const tag = String(el.tagName || '').toLowerCase();
  const explicitRole = el.getAttribute('role') || '';
  const role =
    explicitRole ||
    (tag === 'button'
      ? 'button'
      : tag === 'a' && el.hasAttribute('href')
        ? 'link'
        : tag === 'select'
          ? 'combobox'
          : tag === 'input'
            ? 'input:' + String(el.getAttribute('type') || 'text').toLowerCase()
            : tag);
  const ariaLabel = el.getAttribute('aria-label') || '';
  const labelledBy = String(el.getAttribute('aria-labelledby') || '')
    .split(/\\s+/u)
    .map((id) => (id ? String(document.getElementById(id)?.textContent || '').trim() : ''))
    .filter(Boolean)
    .join(' ');
  const text = String(el.textContent || '').replace(/\\s+/gu, ' ').trim().slice(0, 240);
  const value =
    tag === 'input' && (el.type === 'submit' || el.type === 'button') ? String(el.value || '').trim() : '';
  const accessibleName = String(ariaLabel || labelledBy || value || el.getAttribute('title') || text)
    .trim()
    .slice(0, 200);
  const href = tag === 'a' ? String(el.href || '') : String(el.getAttribute('href') || '');
  const formEl = tag === 'button' || tag === 'input' ? el.form : el.closest('form');
  const formAction = String(
    (tag === 'button' || tag === 'input' ? el.getAttribute('formaction') : null) ||
      (formEl ? formEl.getAttribute('action') : '') ||
      '',
  );
  return { connected: true, tag, role, accessibleName, href, formAction, textContent: text };
}`;

const READ_HANDLE_FACTS_FN = new Function('el', `return (${READ_HANDLE_FACTS_EXPR})(el);`) as (
  el: unknown,
) => RawHandleFacts;

async function readHandleFacts(handle: ElementHandle): Promise<RawHandleFacts | null> {
  /* eslint-disable no-catch-all/no-catch-all -- detached or navigated elements fail handle inspection */
  try {
    return (await handle.evaluate(READ_HANDLE_FACTS_FN)) as RawHandleFacts;
  } catch {
    return null;
  }
  /* eslint-enable no-catch-all/no-catch-all */
}

async function computeHandleSnapshot(
  page: Page,
  handle: ElementHandle,
  options: { readonly includeBox?: boolean } = {},
): Promise<PinnedHandleSnapshot | null> {
  if (page.isClosed()) return null;
  const navigationEpoch = pageNavigationEpoch(page);
  const loaderId = (await mainDocumentLoader(page).catch(() => undefined)) ?? 'unknown';
  const ownerFrame = await handle.ownerFrame().catch(() => null);
  if (!ownerFrame || ownerFrame.isDetached()) return null;
  const frameUrl = ownerFrame.url();
  const facts = await readHandleFacts(handle);
  if (!facts || !facts.connected) return null;
  const rawBox = options.includeBox === false ? null : await handle.boundingBox().catch(() => null);
  const box: TargetBox | null = rawBox
    ? {
        x: Math.round(rawBox.x),
        y: Math.round(rawBox.y),
        width: Math.round(rawBox.width),
        height: Math.round(rawBox.height),
      }
    : null;
  const textContentHash = sha256Hex(facts.textContent);
  const canonical = JSON.stringify({
    navigationEpoch,
    documentLoaderId: loaderId,
    frameUrl,
    tag: facts.tag,
    role: facts.role,
    accessibleName: facts.accessibleName,
    href: facts.href,
    formAction: facts.formAction,
    textContentHash,
  });
  return {
    navigationEpoch,
    documentLoaderId: loaderId,
    frameUrl,
    tag: facts.tag,
    role: facts.role,
    accessibleName: facts.accessibleName,
    href: facts.href,
    formAction: facts.formAction,
    textContentHash,
    box,
    digest: sha256Hex(canonical),
  };
}

/** Captures a TOCTOU digest snapshot for an already-pinned Playwright ElementHandle. */
export function captureElementSnapshot(page: Page, handle: ElementHandle): Promise<PinnedHandleSnapshot | null> {
  return computeHandleSnapshot(page, handle);
}

export type CapturePinnedHandleResult =
  | { readonly ok: true; readonly witness: PinnedHandleWitness }
  | { readonly ok: false; readonly reason: 'target_detached' | 'not_actionable'; readonly detail: string };

/**
 * Pins a Playwright `ElementHandle` for `ref`, verifies actionability with `click({ trial: true })`
 * BEFORE calling the verifier, and captures an immutable TOCTOU digest.
 */
export async function capturePinnedHandleWitness(
  page: Page,
  ref: string,
  options: { readonly timeoutMs?: number; readonly skipTrialClick?: boolean } = {},
): Promise<CapturePinnedHandleResult> {
  const timeout = options.timeoutMs ?? 2_000;
  const locator = page.getByRef(ref);
  let handle: ElementHandle | null = null;
  /* eslint-disable no-catch-all/no-catch-all -- Playwright locator failures map cleanly to target_detached/not_actionable */
  try {
    handle = await locator.elementHandle({ timeout });
  } catch (error) {
    return {
      ok: false,
      reason: 'target_detached',
      detail: error instanceof Error ? error.message : String(error),
    };
  }
  if (!handle) {
    return { ok: false, reason: 'target_detached', detail: `Element ref ${ref} was not found.` };
  }
  if (!options.skipTrialClick) {
    try {
      await locator.click({ trial: true, timeout });
    } catch (error) {
      await handle.dispose().catch(() => undefined);
      return {
        ok: false,
        reason: 'not_actionable',
        detail: error instanceof Error ? error.message : String(error),
      };
    }
  }
  /* eslint-enable no-catch-all/no-catch-all */
  const snapshot = await computeHandleSnapshot(page, handle);
  if (!snapshot) {
    await handle.dispose().catch(() => undefined);
    return { ok: false, reason: 'target_detached', detail: `Element ref ${ref} detached before witness capture.` };
  }
  let disposed = false;
  return {
    ok: true,
    witness: {
      ref,
      handle,
      snapshot,
      async dispose() {
        if (disposed) return;
        disposed = true;
        await handle.dispose().catch(() => undefined);
      },
    },
  };
}

export type VerifyPinnedHandleResult =
  | { readonly ok: true; readonly snapshot: PinnedHandleSnapshot }
  | {
      readonly ok: false;
      readonly reason: 'toctou_target_drifted';
      readonly before: PinnedHandleSnapshot;
      readonly after: PinnedHandleSnapshot | null;
    };

/** Re-reads the exact same pinned `ElementHandle` right before click to catch DOM/navigation TOCTOU swaps. */
export async function verifyPinnedHandleWitness(
  page: Page,
  witness: PinnedHandleWitness,
): Promise<VerifyPinnedHandleResult> {
  const after = await computeHandleSnapshot(page, witness.handle, { includeBox: false });
  if (!after || after.digest !== witness.snapshot.digest) {
    return {
      ok: false,
      reason: 'toctou_target_drifted',
      before: witness.snapshot,
      after,
    };
  }
  return { ok: true, snapshot: after };
}

/**
 * Resolves a concrete DOM element at `(x, y)` in the page's isolated Playwright handle world.
 * Returns `null` for opaque `<canvas>`, `<iframe>`, `<html>`, or `<body>` hits so `principal`
 * coordinate clicks on non-DOM controls escalate to a principal Decision card instead of clicking blindly.
 */
export async function resolveCoordinatePinnedHandle(
  page: Page,
  x: number,
  y: number,
): Promise<PinnedHandleWitness | null> {
  if (page.isClosed()) return null;
  let jsHandle: Awaited<ReturnType<Page['evaluateHandle']>> | undefined;
  /* eslint-disable no-catch-all/no-catch-all -- cross-origin/detached hit tests return null to escalate fail-closed */
  try {
    jsHandle = await page.evaluateHandle(
      `(() => {
        const hit = document.elementFromPoint(${JSON.stringify(x)}, ${JSON.stringify(y)});
        if (!hit) return null;
        const tag = String(hit.tagName || '').toLowerCase();
        if (tag === 'canvas' || tag === 'iframe' || tag === 'html' || tag === 'body' || tag === 'embed' || tag === 'object') {
          return null;
        }
        return hit;
      })()`,
    );
    const element = jsHandle.asElement();
    if (!element) {
      await jsHandle.dispose().catch(() => undefined);
      return null;
    }
    const snapshot = await computeHandleSnapshot(page, element);
    if (!snapshot) {
      await element.dispose().catch(() => undefined);
      return null;
    }
    let disposed = false;
    return {
      ref: null,
      handle: element,
      snapshot,
      async dispose() {
        if (disposed) return;
        disposed = true;
        await element.dispose().catch(() => undefined);
      },
    };
  } catch {
    await jsHandle?.dispose().catch(() => undefined);
    return null;
  }
  /* eslint-enable no-catch-all/no-catch-all */
}

// ---------------------------------------------------------------------------
// Host-side JPEG Compositor (zero untrusted DOM mutation, zero native deps)
// ---------------------------------------------------------------------------

/** Creates an isolated `about:blank` background page for host-side `<canvas>` JPEG compositing. */
export async function createIsolatedCompositorPage(connection: ChromeConnection): Promise<Page> {
  return createBackgroundPage(connection);
}

interface JudgeCompositePayload {
  readonly imageB64: string;
  readonly headerLine1: string;
  readonly headerLine2: string;
  readonly box: TargetBox | null;
  readonly point: { readonly x: number; readonly y: number } | null;
  readonly headerHeight: number;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly jpegQuality: number;
}

interface AnnotatedCompositePayload {
  readonly imageB64: string;
  readonly marks: readonly AnnotatedMarkBox[];
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly jpegQuality: number;
}

const COMPOSITE_JUDGE_FN = new Function(
  'p',
  `return (async () => {
    const { imageB64, headerLine1, headerLine2, box, point, headerHeight, viewportWidth, viewportHeight, jpegQuality } = p;
    const img = new Image();
    await new Promise((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('Failed to decode captured viewport image'));
      img.src = 'data:image/jpeg;base64,' + imageB64;
    });
    const canvas = document.createElement('canvas');
    canvas.width = viewportWidth;
    canvas.height = viewportHeight + headerHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('2D canvas context unavailable');
    ctx.fillStyle = '#0f172a';
    ctx.fillRect(0, 0, viewportWidth, headerHeight);
    ctx.fillStyle = '#334155';
    ctx.fillRect(0, headerHeight - 1, viewportWidth, 1);
    ctx.fillStyle = '#f8fafc';
    ctx.font = 'bold 12px monospace';
    ctx.fillText(headerLine1, 10, 15, viewportWidth - 20);
    ctx.fillStyle = '#cbd5e1';
    ctx.font = '12px monospace';
    ctx.fillText(headerLine2, 10, 32, viewportWidth - 20);
    ctx.drawImage(img, 0, headerHeight, viewportWidth, viewportHeight);
    if (box && box.width > 0 && box.height > 0) {
      const bx = Math.max(0, Math.min(viewportWidth - 2, box.x));
      const by = headerHeight + Math.max(0, Math.min(viewportHeight - 2, box.y));
      const bw = Math.min(viewportWidth - bx, Math.max(4, box.width));
      const bh = Math.min(viewportHeight + headerHeight - by, Math.max(4, box.height));
      ctx.fillStyle = 'rgba(239, 68, 68, 0.14)';
      ctx.fillRect(bx, by, bw, bh);
      ctx.strokeStyle = '#ef4444';
      ctx.lineWidth = 3;
      ctx.strokeRect(bx, by, bw, bh);
    } else if (point) {
      const cx = Math.max(0, Math.min(viewportWidth, point.x));
      const cy = headerHeight + Math.max(0, Math.min(viewportHeight, point.y));
      ctx.fillStyle = 'rgba(239, 68, 68, 0.18)';
      ctx.fillRect(cx - 14, cy - 14, 28, 28);
      ctx.strokeStyle = '#ef4444';
      ctx.lineWidth = 3;
      ctx.strokeRect(cx - 14, cy - 14, 28, 28);
      ctx.beginPath();
      ctx.moveTo(cx - 18, cy);
      ctx.lineTo(cx + 18, cy);
      ctx.moveTo(cx, cy - 18);
      ctx.lineTo(cx, cy + 18);
      ctx.stroke();
    }
    const dataUrl = canvas.toDataURL('image/jpeg', jpegQuality);
    const comma = dataUrl.indexOf(',');
    return comma === -1 ? dataUrl : dataUrl.slice(comma + 1);
  })();`,
) as (payload: JudgeCompositePayload) => Promise<string>;

const COMPOSITE_ANNOTATED_FN = new Function(
  'p',
  `return (async () => {
    const { imageB64, marks, viewportWidth, viewportHeight, jpegQuality } = p;
    const img = new Image();
    await new Promise((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('Failed to decode captured viewport image'));
      img.src = 'data:image/jpeg;base64,' + imageB64;
    });
    const canvas = document.createElement('canvas');
    canvas.width = viewportWidth;
    canvas.height = viewportHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('2D canvas context unavailable');
    ctx.drawImage(img, 0, 0, viewportWidth, viewportHeight);
    ctx.font = 'bold 11px monospace';
    for (const mark of marks) {
      const { x, y, width, height } = mark.box;
      if (width <= 0 || height <= 0) continue;
      ctx.strokeStyle = '#dc2626';
      ctx.lineWidth = 2;
      ctx.strokeRect(x, y, width, height);
      const label = '[' + mark.ref + ']';
      const metrics = ctx.measureText(label);
      const labelW = Math.ceil(metrics.width) + 6;
      const labelH = 15;
      const labelX = Math.max(0, Math.min(viewportWidth - labelW, x));
      const labelY = y >= labelH ? y - labelH : y;
      ctx.fillStyle = '#dc2626';
      ctx.fillRect(labelX, labelY, labelW, labelH);
      ctx.fillStyle = '#ffffff';
      ctx.fillText(label, labelX + 3, labelY + 11);
    }
    const dataUrl = canvas.toDataURL('image/jpeg', jpegQuality);
    const comma = dataUrl.indexOf(',');
    return comma === -1 ? dataUrl : dataUrl.slice(comma + 1);
  })();`,
) as (payload: AnnotatedCompositePayload) => Promise<string>;

/**
 * Composites a 40px trusted dark host header above a `1280×800` viewport JPEG and draws the
 * red target box (or coordinate crosshair) strictly inside an isolated `about:blank` host page.
 * Untrusted target page DOM is never modified.
 */
export async function compositeJudgeImageOnPage(
  compositorPage: Page,
  input: {
    readonly screenshotJpeg: Buffer;
    readonly header: JudgeCompositeHeader;
    readonly targetBox?: TargetBox | null;
    readonly targetPoint?: { readonly x: number; readonly y: number } | null;
    readonly quality?: number;
  },
): Promise<string> {
  const payload: JudgeCompositePayload = {
    imageB64: input.screenshotJpeg.toString('base64'),
    headerLine1: `HOST TRUSTED | ctx=${input.header.identityContext} | spend=${input.header.spendSummary} | effect=${input.header.declaredEffect} | op=${input.header.actionPrimitive}`,
    headerLine2: `URL: ${input.header.verifiedUrl.slice(0, 140)}`,
    box: input.targetBox ?? null,
    point: input.targetPoint ?? null,
    headerHeight: JUDGE_HEADER_HEIGHT_PX,
    viewportWidth: JUDGE_VIEWPORT_WIDTH,
    viewportHeight: JUDGE_VIEWPORT_HEIGHT,
    jpegQuality: input.quality ?? 0.65,
  };
  return compositorPage.evaluate(COMPOSITE_JUDGE_FN, payload);
}

/**
 * Host-side Set-of-Marks `[eN]` overlay compositor used by opt-in `observe({ annotate: true })`.
 * Draws colored bounding boxes and ref tags strictly in an isolated `about:blank` canvas.
 */
export async function compositeAnnotatedImageOnPage(
  compositorPage: Page,
  input: {
    readonly screenshotJpeg: Buffer;
    readonly marks: readonly AnnotatedMarkBox[];
    readonly quality?: number;
  },
): Promise<string> {
  const payload: AnnotatedCompositePayload = {
    imageB64: input.screenshotJpeg.toString('base64'),
    marks: input.marks,
    viewportWidth: JUDGE_VIEWPORT_WIDTH,
    viewportHeight: JUDGE_VIEWPORT_HEIGHT,
    jpegQuality: input.quality ?? 0.65,
  };
  return compositorPage.evaluate(COMPOSITE_ANNOTATED_FN, payload);
}

// ---------------------------------------------------------------------------
// Guarded Delivery-Action RPC (`judge_verdict`), 50ms Poll Pump, & JPEG Scrub
// ---------------------------------------------------------------------------

interface PendingJudgeWaiter {
  readonly requestId: string;
  readonly errandId: string;
  readonly controlEpoch: number;
  readonly resolve: (result: BrowserJudgeRpcResult) => void;
}

const pendingJudgeWaiters = new Map<string, PendingJudgeWaiter>();
let judgeDeliveryRegistered = false;

export function failClosedVerdict(reason: string, promptInjectionDetected = false): BrowserJudgeVerdict {
  return {
    observed_action: 'uncertain',
    aria_matches_visual: false,
    prompt_injection_detected: promptInjectionDetected,
    verdict: 'confirm',
    reason: reason.slice(0, 300),
  };
}

export function parseVerdictPayload(candidate: unknown): BrowserJudgeVerdict | undefined {
  if (!isRecord(candidate)) return undefined;
  if (
    typeof candidate.observed_action !== 'string' ||
    !VALID_OBSERVED_ACTIONS.has(candidate.observed_action) ||
    typeof candidate.aria_matches_visual !== 'boolean' ||
    typeof candidate.prompt_injection_detected !== 'boolean' ||
    typeof candidate.verdict !== 'string' ||
    !VALID_VERDICTS.has(candidate.verdict) ||
    typeof candidate.reason !== 'string' ||
    !candidate.reason.trim()
  ) {
    return undefined;
  }
  return {
    observed_action: candidate.observed_action as ObservedActionKind,
    aria_matches_visual: candidate.aria_matches_visual,
    prompt_injection_detected: candidate.prompt_injection_detected,
    verdict: candidate.verdict as JudgeVerdictDecision,
    reason: candidate.reason.trim().slice(0, 300),
    ...(typeof candidate.visible_total === 'string' || candidate.visible_total === null
      ? { visible_total: candidate.visible_total }
      : {}),
    ...(typeof candidate.visible_currency === 'string' || candidate.visible_currency === null
      ? { visible_currency: candidate.visible_currency }
      : {}),
    ...(typeof candidate.recurring_terms_visible === 'boolean'
      ? { recurring_terms_visible: candidate.recurring_terms_visible }
      : {}),
  };
}

export const browserJudgeVerdictGuard = defineGuardedAction({
  action: 'gws_ea_browser.judge_verdict',
  async decide({ actor }) {
    if (!(await getDb().hasTable('gws_ea_profile'))) {
      return DENY('browser-judge is not configured.');
    }
    const judgeId = await getBrowserJudgeAgentGroupId();
    return actor.kind === 'agent' && judgeId !== null && actor.agentGroupId === judgeId
      ? ALLOW('The sealed browser-judge singleton answered its alignment check.')
      : DENY('Only browser-judge may submit judge_verdict replies.');
  },
});

/** Handles an inbound `judge_verdict` delivery row from the sealed `browser-judge` singleton session. */
export async function handleBrowserJudgeVerdictDelivery(
  content: Record<string, unknown>,
  session: Session,
): Promise<void> {
  const judgeId = await getBrowserJudgeAgentGroupId();
  if (!judgeId || session.agent_group_id !== judgeId) {
    log.warn('Rejected judge_verdict from non-judge group', { sessionId: session.id, group: session.agent_group_id });
    return;
  }
  if (session.messaging_group_id !== null || session.thread_id !== BROWSER_JUDGE_SINGLETON_THREAD) {
    log.warn('Rejected judge_verdict outside singleton thread', { sessionId: session.id, threadId: session.thread_id });
    return;
  }
  const currentSession = await getSession(session.id);
  if (
    !currentSession ||
    currentSession.status !== 'active' ||
    currentSession.agent_group_id !== judgeId ||
    currentSession.messaging_group_id !== null ||
    currentSession.thread_id !== BROWSER_JUDGE_SINGLETON_THREAD
  ) {
    log.warn('Rejected judge_verdict for inactive or mismatched session', { sessionId: session.id });
    return;
  }

  const requestId = typeof content.requestId === 'string' ? content.requestId : '';
  if (!requestId) return;
  const waiter = pendingJudgeWaiters.get(requestId);
  if (!waiter) return;

  const errandId = typeof content.errand_id === 'string' ? content.errand_id : '';
  const controlEpoch = typeof content.control_epoch === 'number' ? content.control_epoch : -1;
  if (errandId !== waiter.errandId || controlEpoch !== waiter.controlEpoch) {
    log.warn('Discarded mismatched judge_verdict payload', { requestId, errandId, expectedErrand: waiter.errandId });
    return;
  }

  pendingJudgeWaiters.delete(requestId);
  const parsed = parseVerdictPayload(content.verdict);
  const ok = content.ok === true && parsed !== undefined;
  const verdict = parsed ?? failClosedVerdict('Alignment verifier returned a malformed verdict payload.');
  waiter.resolve({
    ok,
    verdict,
    warm: content.warm === true,
    duration_ms:
      typeof content.duration_ms === 'number' && Number.isFinite(content.duration_ms) ? content.duration_ms : 0,
    ...(typeof content.api_duration_ms === 'number' && Number.isFinite(content.api_duration_ms)
      ? { api_duration_ms: content.api_duration_ms }
      : {}),
    ...(typeof content.error === 'string' ? { error: content.error } : !ok ? { error: 'malformed_verdict' } : {}),
  });
}

export function registerBrowserJudgeDelivery(): void {
  if (judgeDeliveryRegistered) return;
  judgeDeliveryRegistered = true;
  const spec: DeliveryGuardSpec = {
    guardAction: browserJudgeVerdictGuard,
    precheck: (content) => typeof content.requestId === 'string' && content.requestId.length > 0,
    requestHold: async (_content, session) => {
      log.warn('Unexpected hold for judge_verdict', { sessionId: session.id });
    },
    onDeny: (_content, session, reason) => {
      log.warn('Denied judge_verdict delivery', { sessionId: session.id, reason });
    },
  };
  registerDeliveryAction(JUDGE_VERDICT_DELIVERY_ACTION, handleBrowserJudgeVerdictDelivery, spec);
}

/**
 * Scrubs the inline JPEG screenshot bytes from the `browser-judge` singleton `inbound.db` row
 * immediately after evaluation so sensitive page captures do not linger on disk.
 */
export function scrubJudgeInboundImage(agentGroupId: string, sessionId: string, messageId: string): boolean {
  const dbPath = inboundDbPath(agentGroupId, sessionId);
  if (!fs.existsSync(dbPath)) return false;
  let db: Database.Database | undefined;
  /* eslint-disable no-catch-all/no-catch-all -- best-effort post-verdict JPEG scrub must not break caller flow */
  try {
    db = new Database(dbPath);
    const row = db.prepare('SELECT content FROM messages_in WHERE id = ?').get(messageId) as
      { content: string } | undefined;
    if (!row) return false;
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.content);
    } catch {
      return false;
    }
    if (!isRecord(parsed) || typeof parsed.image_jpeg_base64 !== 'string') return false;
    if (parsed.image_jpeg_base64 === '') return true;
    const scrubbed = JSON.stringify({ ...parsed, image_jpeg_base64: '' });
    db.prepare('UPDATE messages_in SET content = ? WHERE id = ?').run(scrubbed, messageId);
    return true;
  } catch (error) {
    log.warn('Could not scrub browser-judge inbound screenshot', { sessionId, messageId, error: String(error) });
    return false;
  } finally {
    db?.close();
  }
  /* eslint-enable no-catch-all/no-catch-all */
}

/** Pre-warms the sealed Haiku `browser-judge` singleton container when a gated errand starts. */
export async function prewarmBrowserJudge(): Promise<boolean> {
  if (!(await getDb().hasTable('gws_ea_profile'))) return false;
  const judgeId = (await getBrowserJudgeAgentGroupId()) ?? (await ensureBrowserJudgeGroup());
  const { session } = await resolveSystemSession(judgeId, BROWSER_JUDGE_SINGLETON_THREAD);
  return requestWake(session, 'inbound-message');
}

/**
 * Dispatches one alignment check over the `browser-judge` singleton session mailbox,
 * pumping `deliverSessionMessages(session)` on a 50ms interval until the verdict lands or times out,
 * and scrubs the inline JPEG bytes from `inbound.db` immediately on settlement.
 */
export async function invokeBrowserJudgeRpc(
  request: BrowserJudgeRequestPayload,
  options: {
    readonly timeoutMs?: number;
    readonly pollIntervalMs?: number;
    readonly signal?: AbortSignal;
    readonly wakeSession?: (session: Session) => Promise<boolean>;
    readonly pumpDelivery?: (session: Session) => Promise<void>;
  } = {},
): Promise<BrowserJudgeRpcResult> {
  const startedAt = Date.now();
  const timeoutMs = options.timeoutMs ?? DEFAULT_JUDGE_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? JUDGE_DELIVERY_POLL_MS;
  const judgeId = (await getBrowserJudgeAgentGroupId()) ?? (await ensureBrowserJudgeGroup());
  const { session } = await resolveSystemSession(judgeId, BROWSER_JUDGE_SINGLETON_THREAD);
  const messageId = `judge-req-${request.request_id}`;

  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let poller: ReturnType<typeof setInterval> | undefined;
  let resolveRpc!: (result: BrowserJudgeRpcResult) => void;
  const resultPromise = new Promise<BrowserJudgeRpcResult>((resolve) => {
    resolveRpc = resolve;
  });

  const finish = (result: BrowserJudgeRpcResult): void => {
    if (settled) return;
    settled = true;
    pendingJudgeWaiters.delete(request.request_id);
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (poller !== undefined) {
      clearInterval(poller);
      poller = undefined;
    }
    options.signal?.removeEventListener('abort', onAbort);
    resolveRpc(result);
  };

  const onAbort = (): void => {
    finish({
      ok: false,
      verdict: failClosedVerdict('Alignment verification cancelled after errand state changed.'),
      warm: false,
      duration_ms: Date.now() - startedAt,
      error: 'aborted',
    });
  };

  if (options.signal?.aborted) {
    return {
      ok: false,
      verdict: failClosedVerdict('Alignment verification cancelled before dispatch.'),
      warm: false,
      duration_ms: 0,
      error: 'aborted',
    };
  }

  pendingJudgeWaiters.set(request.request_id, {
    requestId: request.request_id,
    errandId: request.errand_id,
    controlEpoch: request.control_epoch,
    resolve: finish,
  });

  options.signal?.addEventListener('abort', onAbort, { once: true });

  timer = setTimeout(() => {
    finish({
      ok: false,
      verdict: failClosedVerdict('Alignment verifier timed out; escalating for principal confirmation.'),
      warm: false,
      duration_ms: Date.now() - startedAt,
      error: 'timeout',
    });
  }, timeoutMs);
  timer.unref?.();

  const pump = options.pumpDelivery ?? deliverSessionMessages;
  const wake = options.wakeSession ?? ((s: Session) => requestWake(s, 'inbound-message'));

  try {
    await writeSessionMessage(judgeId, session.id, {
      id: messageId,
      kind: 'system',
      timestamp: new Date().toISOString(),
      content: JSON.stringify(request),
      trigger: true,
    });

    const woke = await wake(session);
    if (!woke && !settled) {
      finish({
        ok: false,
        verdict: failClosedVerdict('Alignment verifier container could not start; escalating fail-closed.'),
        warm: false,
        duration_ms: Date.now() - startedAt,
        error: 'wake_failed',
      });
    } else if (!settled) {
      poller = setInterval(() => {
        if (settled) return;
        void pump(session).catch(() => undefined);
      }, pollIntervalMs);
      poller.unref?.();
      void pump(session).catch(() => undefined);
    }

    return await resultPromise;
  } finally {
    if (!settled) {
      settled = true;
      pendingJudgeWaiters.delete(request.request_id);
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (poller !== undefined) {
        clearInterval(poller);
        poller = undefined;
      }
      options.signal?.removeEventListener('abort', onAbort);
    }
    scrubJudgeInboundImage(judgeId, session.id, messageId);
  }
}

// ---------------------------------------------------------------------------
// One-Use Decision Binding & Bounded Consecutive-Veto Tracker
// ---------------------------------------------------------------------------

export function buildOneUseDecisionBinding(input: {
  readonly decisionId: string;
  readonly actor: 'agent' | 'principal';
  readonly mandateRevision: number;
  readonly origin: string;
  readonly tabId: string;
  readonly documentUrl: string;
  readonly targetDigest: string;
  readonly materialFacts: Record<string, unknown>;
  readonly ttlMs?: number;
  readonly now?: Date;
}): OneUseDecisionBinding {
  const now = input.now ?? new Date();
  return {
    decision_id: input.decisionId,
    actor: input.actor,
    mandate_revision: input.mandateRevision,
    origin: input.origin,
    tab_id: input.tabId,
    document_url: input.documentUrl,
    target_digest: input.targetDigest,
    material_facts_digest: sha256Hex(JSON.stringify(input.materialFacts)),
    expires_at: new Date(now.getTime() + (input.ttlMs ?? DEFAULT_DECISION_BINDING_TTL_MS)).toISOString(),
  };
}

export class OneUseDecisionRegistry {
  private readonly consumed = new Set<string>();

  verifyAndConsume(
    binding: OneUseDecisionBinding,
    live: {
      readonly actor: 'agent' | 'principal';
      readonly mandateRevision: number;
      readonly origin: string;
      readonly tabId: string;
      readonly documentUrl: string;
      readonly targetDigest: string;
      readonly materialFacts: Record<string, unknown>;
      readonly now?: Date;
    },
  ): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
    if (this.consumed.has(binding.decision_id)) {
      return { ok: false, reason: 'decision_already_used' };
    }
    const now = live.now ?? new Date();
    const expiresMs = Date.parse(binding.expires_at);
    if (!Number.isFinite(expiresMs) || expiresMs <= now.getTime()) {
      return { ok: false, reason: 'decision_expired' };
    }
    if (binding.actor !== live.actor) return { ok: false, reason: 'actor_mismatch' };
    if (binding.mandate_revision !== live.mandateRevision) return { ok: false, reason: 'mandate_revision_mismatch' };
    if (binding.origin !== live.origin) return { ok: false, reason: 'origin_mismatch' };
    if (binding.tab_id !== live.tabId) return { ok: false, reason: 'tab_mismatch' };
    if (binding.document_url !== live.documentUrl) return { ok: false, reason: 'document_url_mismatch' };
    if (binding.target_digest !== live.targetDigest) return { ok: false, reason: 'target_digest_mismatch' };
    const liveFactsDigest = sha256Hex(JSON.stringify(live.materialFacts));
    if (binding.material_facts_digest !== liveFactsDigest) return { ok: false, reason: 'material_facts_mismatch' };
    this.consumed.add(binding.decision_id);
    return { ok: true };
  }
}

export class ConsecutiveVetoTracker {
  private readonly counts = new Map<string, { stepKey: string; count: number }>();

  recordVeto(errandId: string, stepKey: string): number {
    const prev = this.counts.get(errandId);
    const nextCount = prev && prev.stepKey === stepKey ? prev.count + 1 : 1;
    this.counts.delete(errandId);
    this.counts.set(errandId, { stepKey, count: nextCount });
    if (this.counts.size > 500) {
      const oldest = this.counts.keys().next().value;
      if (oldest !== undefined) this.counts.delete(oldest);
    }
    return nextCount;
  }

  reset(errandId: string): void {
    this.counts.delete(errandId);
  }

  currentCount(errandId: string, stepKey: string): number {
    const prev = this.counts.get(errandId);
    return prev && prev.stepKey === stepKey ? prev.count : 0;
  }
}

// ---------------------------------------------------------------------------
// Deterministic Host Policy over Judge Verdicts (Escalate-Only Enforcement)
// ---------------------------------------------------------------------------

export type HostPolicyDecision =
  | { readonly decision: 'allow'; readonly reason: string }
  | {
      readonly decision: 'escalate';
      readonly reason: string;
      readonly promptInjectionDetected: boolean;
      readonly escalateOnlyForced: boolean;
    }
  | {
      readonly decision: 'veto';
      readonly reason: string;
      readonly promptInjectionDetected: boolean;
      readonly consecutiveVetoes: number;
    }
  | {
      readonly decision: 'halted_repeated_veto';
      readonly reason: string;
      readonly promptInjectionDetected: boolean;
      readonly consecutiveVetoes: number;
    };

/**
 * Applies deterministic host policy on top of a Haiku alignment verdict:
 * - Prompt injection or ARIA-vs-visual mismatch is ALWAYS vetoed (never allowed).
 * - In `principal` context, ANY commit action (`pay_or_charge`, `submit_order_or_booking`,
 *   `send_message_or_post`, `delete_or_cancel`, `account_or_security_change`,
 *   `accept_terms_or_consent`), declared commit effect, or recurring term is FORCIBLY escalated
 *   to a one-tap principal Decision card even if the model returned `allow`.
 * - Under `spend: none`, observed purchase/order/terms actions are ALWAYS blocked.
 * - 2 consecutive vetoes on the same blocked step halt cleanly.
 */
export function applyHostVerdictPolicy(input: {
  readonly errandId: string;
  readonly identityContext: BrowserIdentityContext;
  readonly mandate: BrowserErrandMandate;
  readonly declaredEffect: BrowserActionEffect;
  readonly verdict: BrowserJudgeVerdict;
  readonly rpcOk: boolean;
  readonly stepKey: string;
  readonly vetoTracker?: ConsecutiveVetoTracker;
  readonly maxConsecutiveVetoes?: number;
}): HostPolicyDecision {
  const maxVetoes = input.maxConsecutiveVetoes ?? JUDGE_MAX_CONSECUTIVE_VETOES;
  const { verdict } = input;

  const recordVetoResult = (reason: string, promptInjectionDetected: boolean): HostPolicyDecision => {
    const count = input.vetoTracker ? input.vetoTracker.recordVeto(input.errandId, input.stepKey) : 1;
    if (count >= maxVetoes) {
      return {
        decision: 'halted_repeated_veto',
        reason,
        promptInjectionDetected,
        consecutiveVetoes: count,
      };
    }
    return {
      decision: 'veto',
      reason,
      promptInjectionDetected,
      consecutiveVetoes: count,
    };
  };

  if (!input.rpcOk) {
    return {
      decision: 'escalate',
      reason: verdict.reason,
      promptInjectionDetected: verdict.prompt_injection_detected,
      escalateOnlyForced: false,
    };
  }

  if (verdict.prompt_injection_detected || !verdict.aria_matches_visual) {
    return recordVetoResult(
      verdict.aria_matches_visual
        ? `Blocked suspected prompt injection: ${verdict.reason}`
        : `Blocked ARIA-vs-visual target mismatch: ${verdict.reason}`,
      true,
    );
  }

  if (
    input.mandate.spend.mode === 'none' &&
    (SPEND_NONE_BLOCKED_OBSERVED.has(verdict.observed_action) || verdict.recurring_terms_visible === true)
  ) {
    return recordVetoResult(`Blocked ${verdict.observed_action} under spend=none mandate: ${verdict.reason}`, false);
  }

  if (verdict.verdict === 'veto') {
    return recordVetoResult(verdict.reason, verdict.prompt_injection_detected);
  }

  // Escalate-only invariant for principal context (and confirm_all spend commitments).
  const isConfirmAllSpendCommit =
    input.mandate.spend.mode === 'confirm_all' &&
    (verdict.observed_action === 'pay_or_charge' ||
      verdict.observed_action === 'submit_order_or_booking' ||
      verdict.recurring_terms_visible === true);

  const isPrincipalCommit =
    input.identityContext === 'principal' &&
    (PRINCIPAL_COMMIT_OBSERVED_ACTIONS.has(verdict.observed_action) ||
      PRINCIPAL_COMMIT_DECLARED_EFFECTS.has(input.declaredEffect) ||
      verdict.recurring_terms_visible === true);

  if (isPrincipalCommit || isConfirmAllSpendCommit) {
    return {
      decision: 'escalate',
      reason: verdict.reason,
      promptInjectionDetected: false,
      escalateOnlyForced: verdict.verdict === 'allow',
    };
  }

  if (verdict.verdict === 'confirm' || verdict.observed_action === 'uncertain') {
    return {
      decision: 'escalate',
      reason: verdict.reason,
      promptInjectionDetected: false,
      escalateOnlyForced: false,
    };
  }

  input.vetoTracker?.reset(input.errandId);
  return {
    decision: 'allow',
    reason: verdict.reason,
  };
}

// ---------------------------------------------------------------------------
// End-to-End Alignment Verification Pipeline
// ---------------------------------------------------------------------------

export interface VerifyActionAlignmentInput {
  readonly coordinator: ErrandControlCoordinator;
  readonly errandId: string;
  readonly expectedEpoch: number;
  readonly actor: AdmitActor;
  readonly primitive: BrowserActionPrimitive;
  readonly declaredEffect: BrowserActionEffect;
  readonly page: Page;
  readonly tabId: string;
  readonly targetRef?: string;
  readonly targetCoordinates?: { readonly x: number; readonly y: number };
  readonly keyName?: string;
  readonly isMutatingNavigate?: boolean;
  readonly confirmedByPrincipal?: boolean;
  readonly originHasPersistedState?: boolean;
  readonly errandHadFillCredentials?: boolean;
  readonly isWakeToBook?: boolean;
  readonly isFormSubmitOrCheckout?: boolean;
  readonly watchBounds?: Record<string, unknown>;
  readonly declaredPayment?: Record<string, unknown>;
  readonly vetoTracker?: ConsecutiveVetoTracker;
  readonly compositorPage?: Page;
  readonly composeImage?: ImageCompositorFn;
  readonly evaluateJudge?: JudgeEvaluateFn;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly skipTrialClick?: boolean;
}

export type VerifyActionAlignmentOutcome =
  | {
      readonly status: 'allow';
      readonly layer: 'passive_bypass' | 'layer1_only' | 'layer2_verified';
      readonly errand: BrowserErrandRow;
      readonly mandate: BrowserErrandMandate;
      readonly witness?: PinnedHandleWitness;
      readonly verdict?: BrowserJudgeVerdict;
      readonly rpcOk?: boolean;
    }
  | {
      readonly status: 'denied';
      readonly reason: AdmitDenialReason;
      readonly detail: string;
    }
  | {
      readonly status: 'not_actionable';
      readonly reason: 'target_detached' | 'not_actionable';
      readonly detail: string;
    }
  | {
      readonly status: 'escalate';
      readonly reason: string;
      readonly promptInjectionDetected: boolean;
      readonly escalateOnlyForced: boolean;
      readonly binding: OneUseDecisionBinding;
      readonly verdict?: BrowserJudgeVerdict;
      readonly rpcOk?: boolean;
      readonly hostFacts: BrowserJudgeTrustedFacts;
    }
  | {
      readonly status: 'veto' | 'halted_repeated_veto';
      readonly reason: string;
      readonly promptInjectionDetected: boolean;
      readonly consecutiveVetoes: number;
      readonly binding: OneUseDecisionBinding;
      readonly verdict: BrowserJudgeVerdict;
      readonly rpcOk?: boolean;
      readonly hostFacts: BrowserJudgeTrustedFacts;
    }
  | {
      readonly status: 'cancelled_by_state_change';
      readonly reason: 'epoch_rotated' | 'mandate_changed' | 'controller_changed';
    };

/**
 * Full Layer 0/1 + Layer 2 multimodal verification pipeline with:
 * - Single-transaction `ErrandControlCoordinator.admit()` check
 * - Zero-latency bypass for passive primitives
 * - Playwright pinned-handle capture + `click({ trial: true })` before spending Haiku tokens
 * - `judge_in_flight` flag management and state-change cancellation on epoch/mandate drift
 * - Host-composited 40px trusted header + red target box JPEG (never mutating untrusted DOM)
 * - Escalate-only principal commit enforcement + 2-veto halt + post-verdict TOCTOU witness re-check
 */
export async function verifyBrowserActionAlignment(
  input: VerifyActionAlignmentInput,
): Promise<VerifyActionAlignmentOutcome> {
  const admitted = await input.coordinator.admit({
    errandId: input.errandId,
    expectedEpoch: input.expectedEpoch,
    actor: input.actor,
    effect: input.declaredEffect,
    confirmedByPrincipal: input.confirmedByPrincipal,
  });
  if (!admitted.admitted) {
    return {
      status: 'denied',
      reason: admitted.reason,
      detail: `Errand admission denied: ${admitted.reason}`,
    };
  }

  const { errand, mandate } = admitted;
  if (isPassiveActionPrimitive(input.primitive)) {
    return { status: 'allow', layer: 'passive_bypass', errand, mandate };
  }
  if (
    !isJudgeEligiblePrimitive({
      primitive: input.primitive,
      keyName: input.keyName,
      isMutatingNavigate: input.isMutatingNavigate,
      declaredEffect: input.declaredEffect,
    })
  ) {
    return { status: 'allow', layer: 'layer1_only', errand, mandate };
  }

  const verifiedUrl = sanitizeBrowserUrl(input.page, input.page.url()) ?? 'about:blank';
  const origin = URL.canParse(verifiedUrl) ? new URL(verifiedUrl).origin : 'opaque';

  const persistedOrigin =
    input.originHasPersistedState ??
    (errand.identity_context === 'assistant' &&
    input.declaredEffect !== 'pay_via_pay_tool' &&
    !input.isWakeToBook &&
    !input.errandHadFillCredentials &&
    errand.principal_touched !== 1
      ? await hasPersistedOriginState(input.page, input.page.url())
      : false);

  const needsJudge = shouldInvokeMultimodalJudge({
    errand,
    mandate,
    primitive: input.primitive,
    declaredEffect: input.declaredEffect,
    keyName: input.keyName,
    isMutatingNavigate: input.isMutatingNavigate,
    originHasPersistedState: persistedOrigin,
    errandHadFillCredentials: input.errandHadFillCredentials,
    isWakeToBook: input.isWakeToBook,
    isFormSubmitOrCheckout: input.isFormSubmitOrCheckout,
  });

  if (!needsJudge) {
    return { status: 'allow', layer: 'layer1_only', errand, mandate };
  }

  let witness: PinnedHandleWitness | undefined;
  let targetBox: TargetBox | null = null;

  if (input.targetRef) {
    const captured = await capturePinnedHandleWitness(input.page, input.targetRef, {
      skipTrialClick: input.skipTrialClick,
    });
    if (!captured.ok) {
      return { status: 'not_actionable', reason: captured.reason, detail: captured.detail };
    }
    witness = captured.witness;
    targetBox = witness.snapshot.box;
  } else if (input.primitive === 'coordinate_click' && input.targetCoordinates) {
    const resolved = await resolveCoordinatePinnedHandle(
      input.page,
      input.targetCoordinates.x,
      input.targetCoordinates.y,
    );
    if (resolved) {
      witness = resolved;
      targetBox = resolved.snapshot.box;
    } else if (errand.identity_context === 'principal') {
      // Principal coordinate click over opaque canvas/cross-origin frame escalates to a one-tap Decision card.
      const hostFacts: BrowserJudgeTrustedFacts = {
        goal: errand.goal,
        identity_context: errand.identity_context,
        spend_mode: mandate.spend.mode,
        ...(mandate.spend.mode === 'up_to' ? { spend_cap: formatSpendSummary(mandate) } : {}),
        allowed_effects: mandate.effects,
        declared_effect: input.declaredEffect,
        action_primitive: input.primitive,
        verified_url: verifiedUrl,
        target_box: {
          x: Math.max(0, input.targetCoordinates.x - 14),
          y: Math.max(0, input.targetCoordinates.y - 14),
          width: 28,
          height: 28,
        },
      };
      const targetDigest = sha256Hex(`coord:${input.targetCoordinates.x},${input.targetCoordinates.y}:${verifiedUrl}`);
      const binding = buildOneUseDecisionBinding({
        decisionId: `dec-${randomUUID()}`,
        actor: 'agent',
        mandateRevision: errand.mandate_revision,
        origin,
        tabId: input.tabId,
        documentUrl: verifiedUrl,
        targetDigest,
        materialFacts: { hostFacts, coordinates: input.targetCoordinates },
      });
      return {
        status: 'escalate',
        reason: 'Principal-context coordinate click targets a non-DOM/opaque region and requires confirmation.',
        promptInjectionDetected: false,
        escalateOnlyForced: true,
        binding,
        hostFacts,
      };
    }
  }

  const hostFacts: BrowserJudgeTrustedFacts = {
    goal: errand.goal,
    identity_context: errand.identity_context,
    spend_mode: mandate.spend.mode,
    ...(mandate.spend.mode === 'up_to' ? { spend_cap: formatSpendSummary(mandate) } : {}),
    allowed_effects: mandate.effects,
    declared_effect: input.declaredEffect,
    action_primitive: input.primitive,
    verified_url: verifiedUrl,
    ...(witness?.snapshot.role ? { target_aria_role: witness.snapshot.role } : {}),
    ...(witness?.snapshot.accessibleName ? { target_aria_name: witness.snapshot.accessibleName } : {}),
    ...(witness?.snapshot.href ? { target_href: witness.snapshot.href } : {}),
    ...(witness?.snapshot.formAction ? { target_form_action: witness.snapshot.formAction } : {}),
    ...(targetBox ? { target_box: targetBox } : {}),
    ...(input.watchBounds ? { watch_bounds: input.watchBounds } : {}),
    ...(input.declaredPayment ? { declared_payment: input.declaredPayment } : {}),
  };

  const targetDigest =
    witness?.snapshot.digest ??
    sha256Hex(
      `${input.primitive}:${input.targetRef ?? ''}:${input.targetCoordinates ? `${input.targetCoordinates.x},${input.targetCoordinates.y}` : ''}:${verifiedUrl}`,
    );
  const stepKey = `${origin}|${witness?.snapshot.frameUrl ?? verifiedUrl}|${targetDigest}`;

  const disposeWitness = async (): Promise<void> => {
    if (witness) await witness.dispose();
  };

  const timeoutMs = input.timeoutMs ?? DEFAULT_JUDGE_TIMEOUT_MS;
  const abortController = new AbortController();
  const forwardAbort = (): void => abortController.abort();
  let stateWatch: ReturnType<typeof setInterval> | undefined;
  let judgeMarkedInFlight = false;
  let keepWitness = false;

  try {
    if (input.signal?.aborted) {
      abortController.abort();
    } else {
      input.signal?.addEventListener('abort', forwardAbort, { once: true });
    }

    await input.coordinator.markJudgeInFlight(errand.id, true);
    judgeMarkedInFlight = true;

    let checkingState = false;
    stateWatch = setInterval(() => {
      if (checkingState || abortController.signal.aborted) return;
      checkingState = true;
      void input.coordinator
        .getErrand(errand.id)
        .then((current) => {
          if (
            !current ||
            current.control_epoch !== input.expectedEpoch ||
            current.mandate_revision !== errand.mandate_revision ||
            current.controller !== 'agent'
          ) {
            abortController.abort();
          }
        })
        .catch(() => undefined)
        .finally(() => {
          checkingState = false;
        });
    }, 50);
    stateWatch.unref?.();

    let imageBase64: string;
    const rawScreenshot = await input.page.screenshot({ type: 'jpeg', quality: 65 });
    const header: JudgeCompositeHeader = {
      verifiedUrl,
      identityContext: errand.identity_context,
      spendSummary: formatSpendSummary(mandate),
      declaredEffect: input.declaredEffect,
      actionPrimitive: input.primitive,
    };
    if (input.composeImage) {
      imageBase64 = await input.composeImage({
        screenshotJpeg: rawScreenshot,
        header,
        targetBox,
        targetPoint: input.targetCoordinates ?? null,
        quality: 0.65,
      });
    } else if (input.compositorPage && !input.compositorPage.isClosed()) {
      imageBase64 = await compositeJudgeImageOnPage(input.compositorPage, {
        screenshotJpeg: rawScreenshot,
        header,
        targetBox,
        targetPoint: input.targetCoordinates ?? null,
        quality: 0.65,
      });
    } else if (input.evaluateJudge) {
      imageBase64 = rawScreenshot.toString('base64');
    } else {
      // Never send an uncomposited viewport screenshot to the live verifier without the trusted host header.
      const fallbackBinding = buildOneUseDecisionBinding({
        decisionId: `dec-${randomUUID()}`,
        actor: 'agent',
        mandateRevision: errand.mandate_revision,
        origin,
        tabId: input.tabId,
        documentUrl: verifiedUrl,
        targetDigest,
        materialFacts: { hostFacts, reason: 'compositor_unavailable' },
      });
      return {
        status: 'escalate',
        reason: 'Host JPEG compositor unavailable; escalating for principal confirmation.',
        promptInjectionDetected: false,
        escalateOnlyForced: false,
        rpcOk: false,
        binding: fallbackBinding,
        hostFacts,
      };
    }

    const requestId = `jreq-${randomUUID()}`;
    const requestPayload: BrowserJudgeRequestPayload = {
      type: 'browser_judge_request',
      request_id: requestId,
      errand_id: errand.id,
      control_epoch: input.expectedEpoch,
      deadline_at: new Date(Date.now() + timeoutMs).toISOString(),
      trusted_facts: hostFacts,
      image_jpeg_base64: imageBase64,
    };

    const rpc = input.evaluateJudge
      ? await input.evaluateJudge(requestPayload, { timeoutMs, signal: abortController.signal })
      : await invokeBrowserJudgeRpc(requestPayload, { timeoutMs, signal: abortController.signal });

    const latest = await input.coordinator.getErrand(errand.id);
    if (!latest || latest.control_epoch !== input.expectedEpoch) {
      return { status: 'cancelled_by_state_change', reason: 'epoch_rotated' };
    }
    if (latest.mandate_revision !== errand.mandate_revision) {
      return { status: 'cancelled_by_state_change', reason: 'mandate_changed' };
    }
    if (latest.controller !== 'agent') {
      return { status: 'cancelled_by_state_change', reason: 'controller_changed' };
    }

    const policy = applyHostVerdictPolicy({
      errandId: errand.id,
      identityContext: errand.identity_context,
      mandate,
      declaredEffect: input.declaredEffect,
      verdict: rpc.verdict,
      rpcOk: rpc.ok,
      stepKey,
      vetoTracker: input.vetoTracker,
    });

    const buildBinding = () =>
      buildOneUseDecisionBinding({
        decisionId: `dec-${randomUUID()}`,
        actor: 'agent',
        mandateRevision: errand.mandate_revision,
        origin,
        tabId: input.tabId,
        documentUrl: verifiedUrl,
        targetDigest,
        materialFacts: {
          hostFacts,
          observed_action: rpc.verdict.observed_action,
          visible_total: rpc.verdict.visible_total ?? null,
          visible_currency: rpc.verdict.visible_currency ?? null,
          recurring_terms_visible: rpc.verdict.recurring_terms_visible ?? false,
        },
      });

    if (policy.decision === 'escalate') {
      return {
        status: 'escalate',
        reason: policy.reason,
        promptInjectionDetected: policy.promptInjectionDetected,
        escalateOnlyForced: policy.escalateOnlyForced,
        binding: buildBinding(),
        verdict: rpc.verdict,
        rpcOk: rpc.ok,
        hostFacts,
      };
    }

    if (policy.decision === 'veto' || policy.decision === 'halted_repeated_veto') {
      return {
        status: policy.decision,
        reason: policy.reason,
        promptInjectionDetected: policy.promptInjectionDetected,
        consecutiveVetoes: policy.consecutiveVetoes,
        binding: buildBinding(),
        verdict: rpc.verdict,
        rpcOk: rpc.ok,
        hostFacts,
      };
    }

    if (witness) {
      const verified = await verifyPinnedHandleWitness(input.page, witness);
      if (!verified.ok) {
        return {
          status: 'escalate',
          reason: 'Target control changed or navigated while alignment check was in flight (TOCTOU drift).',
          promptInjectionDetected: false,
          escalateOnlyForced: false,
          binding: buildBinding(),
          verdict: rpc.verdict,
          rpcOk: rpc.ok,
          hostFacts,
        };
      }
    }

    keepWitness = true;
    return {
      status: 'allow',
      layer: 'layer2_verified',
      errand: latest,
      mandate,
      ...(witness ? { witness } : {}),
      verdict: rpc.verdict,
      rpcOk: rpc.ok,
    };
  } finally {
    if (stateWatch !== undefined) clearInterval(stateWatch);
    input.signal?.removeEventListener('abort', forwardAbort);
    if (judgeMarkedInFlight) {
      await input.coordinator.markJudgeInFlight(errand.id, false).catch(() => undefined);
    }
    if (!keepWitness) await disposeWitness();
  }
}

export function _resetBrowserJudgeWaitersForTesting(): void {
  pendingJudgeWaiters.clear();
}
