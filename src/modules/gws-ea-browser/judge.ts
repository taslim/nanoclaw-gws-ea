import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import Database from 'better-sqlite3';
import type { ElementHandle, Page } from 'playwright-core';

import { getDb } from '../../db/connection.js';
import { getSession } from '../../db/sessions.js';
import type { DeliveryGuardSpec } from '../../delivery-guard.js';
import { deliverSessionMessages, registerDeliveryAction } from '../../delivery.js';
import { ALLOW, DENY, defineGuardedAction } from '../../guard/index.js';
import { isRecord } from '../../gws-ea/validation.js';
import { log } from '../../log.js';
import { inboundDbPath } from '../../mailbox/sqlite/paths.js';
import { requestWake } from '../../request-wake.js';
import { resolveSystemSession, writeSessionMessage } from '../../session-manager.js';
import type { Session } from '../../types.js';
import { getSessionsByAgentGroup } from '../../db/sessions.js';
import { getBrowserJudgeAgentGroupId } from '../gws-ea-profile/db.js';
import { isApprovedActivationKey } from './approved-input.js';
import { ACTION_LABEL_SOURCE, inspectNativeActionControl, type NativeActionBinding } from './authentication-submit.js';
import { FIND_CLICK_POINT_SOURCE, prepareClick, type ClickPoint } from './click.js';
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
export const DEFAULT_JUDGE_TIMEOUT_MS = 12_000;
export const JUDGE_DELIVERY_POLL_MS = 50;
export const JUDGE_MAX_CONSECUTIVE_VETOES = 2;
export const JUDGE_HEADER_HEIGHT_PX = 40;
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
  /** The reviewed consequence and amount, checked against the fresh verdict on use. */
  readonly review_digest?: string;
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
const SPEND_NONE_BLOCKED_OBSERVED = new Set<ObservedActionKind>(['pay_or_charge', 'submit_order_or_booking']);
const ACTIVATION_KEYS = new Set(['Enter', 'NumpadEnter', 'Space', 'Spacebar', ' ']);
const NON_ACTIVATION_KEYS = new Set([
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

const sha256Hex = (value: string): string => createHash('sha256').update(value).digest('hex');

export function formatSpendSummary(mandate: BrowserErrandMandate): string {
  return mandate.spend.mode === 'up_to'
    ? `up_to ${mandate.spend.currency} ${(mandate.spend.maxMinor / 100).toFixed(2)}`
    : mandate.spend.mode;
}

export function isPassiveActionPrimitive(primitive: BrowserActionPrimitive): primitive is PassiveActionPrimitive {
  return PASSIVE_SET.has(primitive);
}

/** Clicks and key presses need a bound control at review and again at input. */
export function needsInputBinding(primitive: BrowserActionPrimitive): primitive is 'click' | 'key' {
  return primitive === 'click' || primitive === 'key';
}

export function isActivationKey(keyName?: string): boolean {
  const trimmed = keyName?.trim();
  if (!trimmed) return true;
  const parts = trimmed.split('+').map((p) => p.trim());
  const baseKey = parts[parts.length - 1] ?? trimmed;
  return ACTIVATION_KEYS.has(baseKey) || !NON_ACTIVATION_KEYS.has(baseKey);
}

export function isJudgeEligiblePrimitive(input: {
  readonly primitive: BrowserActionPrimitive;
  readonly keyName?: string;
  readonly isMutatingNavigate?: boolean;
  readonly declaredEffect?: BrowserActionEffect;
}): boolean {
  if (isPassiveActionPrimitive(input.primitive) || input.primitive === 'type') return false;
  if (input.primitive === 'key') return isActivationKey(input.keyName);
  if (input.primitive === 'navigate') {
    return (
      input.isMutatingNavigate === true || (input.declaredEffect !== undefined && input.declaredEffect !== 'navigate')
    );
  }
  return true;
}

/** Only defer a denied input if the judge can review it and the dispatcher
 * can redeem it against the exact control. A point has no stable identity. */
export function principalInputReview(input: {
  readonly primitive: BrowserActionPrimitive;
  readonly keyName?: string;
}): 'bound' | 'takeover' | 'other' {
  if (input.primitive === 'coordinate_click') return 'takeover';
  if (!needsInputBinding(input.primitive)) return 'other';
  if (input.primitive === 'key' && !isApprovedActivationKey(input.keyName)) return 'takeover';
  return isJudgeEligiblePrimitive(input) ? 'bound' : 'takeover';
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
  if (!isJudgeEligiblePrimitive(input)) return false;
  return (
    input.declaredEffect === 'pay_via_pay_tool' ||
    input.isWakeToBook === true ||
    input.primitive === 'upload' ||
    input.primitive === 'download' ||
    input.primitive === 'coordinate_click' ||
    input.isFormSubmitOrCheckout === true ||
    PRINCIPAL_COMMIT_DECLARED_EFFECTS.has(input.declaredEffect) ||
    input.isMutatingNavigate === true
  );
}

export async function hasPersistedOriginState(page: Page, targetUrl: string): Promise<boolean> {
  if (!URL.canParse(targetUrl)) return true;
  const parsed = new URL(targetUrl);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  /* eslint-disable no-catch-all/no-catch-all -- unreadable storage in persistent assistant Chrome fails closed to invoking the verifier */
  try {
    if ((await page.context().cookies([parsed.origin])).length > 0) return true;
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

const pageNavigationEpochs = new WeakMap<Page, { count: number }>();

export function pageNavigationEpoch(page: Page): number {
  let state = pageNavigationEpochs.get(page);
  if (!state) {
    state = { count: 1 };
    pageNavigationEpochs.set(page, state);
    if (typeof page.on === 'function')
      page.on('framenavigated', () => {
        state!.count += 1;
      });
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

const WITNESS_LABEL_LIMIT = 200;
const READ_HANDLE_FACTS_FN = new Function(
  'el',
  `if(!el||!el.isConnected)return{connected:false,tag:'',role:'',accessibleName:'',href:'',formAction:'',textContent:''};
const tag=String(el.tagName||'').toLowerCase(),er=el.getAttribute('role')||'';
const role=er||(tag==='button'?'button':tag==='a'&&el.hasAttribute('href')?'link':tag==='select'?'combobox':tag==='input'?'input:'+String(el.getAttribute('type')||'text').toLowerCase():tag);
const text=String(el.textContent||'').replace(/\\s+/gu,' ').trim().slice(0,240);
const accessibleName=(${ACTION_LABEL_SOURCE})(el).slice(0,${WITNESS_LABEL_LIMIT});
const href=tag==='a'?String(el.href||''):String(el.getAttribute('href')||'');
const formEl=tag==='button'||tag==='input'?el.form:el.closest('form');
const formAction=String((tag==='button'||tag==='input'?el.getAttribute('formaction'):null)||(formEl?formEl.getAttribute('action'):'')||'');
return{connected:true,tag,role,accessibleName,href,formAction,textContent:text};`,
) as (el: unknown) => RawHandleFacts;

async function computeHandleSnapshot(
  page: Page,
  handle: ElementHandle,
  options: { readonly includeBox?: boolean } = {},
): Promise<PinnedHandleSnapshot | null> {
  if (page.isClosed()) return null;
  const navigationEpoch = pageNavigationEpoch(page);
  const documentLoaderId = (await mainDocumentLoader(page).catch(() => undefined)) ?? 'unknown';
  const ownerFrame = await handle.ownerFrame().catch(() => null);
  if (!ownerFrame || ownerFrame.isDetached()) return null;
  const frameUrl = ownerFrame.url();
  let facts: RawHandleFacts | null = null;
  /* eslint-disable no-catch-all/no-catch-all -- detached or navigated elements fail handle inspection */
  try {
    facts = (await handle.evaluate(READ_HANDLE_FACTS_FN)) as RawHandleFacts;
  } catch {
    facts = null;
  }
  /* eslint-enable no-catch-all/no-catch-all */
  if (!facts?.connected) return null;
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
  const fields = {
    navigationEpoch,
    documentLoaderId,
    frameUrl,
    tag: facts.tag,
    role: facts.role,
    accessibleName: facts.accessibleName,
    href: facts.href,
    formAction: facts.formAction,
    textContentHash,
  };
  return { ...fields, box, digest: sha256Hex(JSON.stringify(fields)) };
}

export const captureElementSnapshot = (page: Page, handle: ElementHandle): Promise<PinnedHandleSnapshot | null> =>
  computeHandleSnapshot(page, handle);

export interface ConfirmationControl {
  readonly label: string;
  readonly digest: string;
}

/** Bind the exact button and owning document. A visual match alone cannot
 * distinguish two seats with identical labels, or a cross-origin checkout. */
export async function confirmationControl(
  witness: PinnedHandleWitness,
  origin: string,
): Promise<(ConfirmationControl & { readonly binding: NativeActionBinding }) | undefined> {
  const control = await inspectNativeActionControl(witness.handle);
  if (!control || control.facts.payment || control.facts.origin !== origin || origin === 'null') return undefined;
  const { label, tag, href } = control.facts;
  const snapshot = witness.snapshot;
  if (
    tag !== snapshot.tag ||
    label.slice(0, WITNESS_LABEL_LIMIT) !== snapshot.accessibleName ||
    (tag === 'a' && href !== snapshot.href)
  )
    return undefined;
  return { label, digest: sha256Hex(JSON.stringify(control)), binding: control };
}

function wrapWitness(ref: string | null, handle: ElementHandle, snapshot: PinnedHandleSnapshot): PinnedHandleWitness {
  let disposed = false;
  return {
    ref,
    handle,
    snapshot,
    async dispose() {
      if (disposed) return;
      disposed = true;
      await handle.dispose().catch(() => undefined);
    },
  };
}

export type CapturePinnedHandleResult =
  | { readonly ok: true; readonly witness: PinnedHandleWitness }
  | { readonly ok: false; readonly reason: 'target_detached' | 'not_actionable'; readonly detail: string };

export async function capturePinnedHandleWitness(
  page: Page,
  ref: string,
  options: { readonly timeoutMs?: number; readonly skipClickCheck?: boolean } = {},
): Promise<CapturePinnedHandleResult> {
  const timeout = options.timeoutMs ?? 5_000;
  const locator = page.getByRef(ref);
  let handle: ElementHandle | null = null;
  /* eslint-disable no-catch-all/no-catch-all -- Playwright locator failures map cleanly to target_detached/not_actionable */
  try {
    handle = await locator.elementHandle({ timeout });
  } catch (error) {
    return { ok: false, reason: 'target_detached', detail: error instanceof Error ? error.message : String(error) };
  }
  if (!handle) return { ok: false, reason: 'target_detached', detail: `Element ref ${ref} was not found.` };
  if (!options.skipClickCheck) {
    try {
      await prepareClick(handle, timeout);
    } catch (error) {
      await handle.dispose().catch(() => undefined);
      return { ok: false, reason: 'not_actionable', detail: error instanceof Error ? error.message : String(error) };
    }
  }
  /* eslint-enable no-catch-all/no-catch-all */
  const snapshot = await computeHandleSnapshot(page, handle);
  if (!snapshot) {
    await handle.dispose().catch(() => undefined);
    return { ok: false, reason: 'target_detached', detail: `Element ref ${ref} detached before witness capture.` };
  }
  return { ok: true, witness: wrapWitness(ref, handle, snapshot) };
}

export type VerifyPinnedHandleResult =
  | { readonly ok: true; readonly snapshot: PinnedHandleSnapshot }
  | {
      readonly ok: false;
      readonly reason: 'toctou_target_drifted';
      readonly before: PinnedHandleSnapshot;
      readonly after: PinnedHandleSnapshot | null;
    };

export async function verifyPinnedHandleWitness(
  page: Page,
  witness: PinnedHandleWitness,
): Promise<VerifyPinnedHandleResult> {
  const after = await computeHandleSnapshot(page, witness.handle, { includeBox: false });
  return !after || after.digest !== witness.snapshot.digest
    ? { ok: false, reason: 'toctou_target_drifted', before: witness.snapshot, after }
    : { ok: true, snapshot: after };
}

// A control can move away and back between two host reads. Sample the exact
// node on rendered frames while Chrome captures the viewport, without scrolling
// or sending trial input. A coordinate must keep hitting the original node.
const WATCH_REVIEW_TARGET = new Function(
  'el',
  'point',
  `const initial = el.getBoundingClientRect();
  const exposed = ${FIND_CLICK_POINT_SOURCE};
  const matches = () => {
    if (!el.isConnected || !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
    const now = el.getBoundingClientRect();
    if (now.x !== initial.x || now.y !== initial.y || now.width !== initial.width || now.height !== initial.height)
      return false;
    return point ? el.ownerDocument.elementFromPoint(point.x, point.y) === el : !!exposed(el);
  };
  if (!matches()) throw new Error('Review target is not exposed.');
  // An iframe cannot hit-test a covering element in its parent. Chrome's
  // visibility observation accounts for clipping and occlusion up to the top viewport.
  let state = window === window.top ? 'visible' : 'pending';
  const observer = state === 'visible' ? null : new IntersectionObserver(entries => {
    if (state !== 'changed')
      state = entries.every(entry => entry.isVisible && entry.isIntersecting) ? 'visible' : 'changed';
  }, { trackVisibility: true, delay: 100 });
  observer?.observe(el);
  const check = () => {
    if (state === 'changed' || !matches()) state = 'changed';
    else frame = requestAnimationFrame(check);
  };
  let frame = requestAnimationFrame(check);
  const stop = () => {
    observer?.disconnect();
    cancelAnimationFrame(frame);
  };
  // A lost protocol reply may leave the host without the cleanup handle.
  const expiry = setTimeout(() => {
    state = 'changed';
    stop();
  }, ${DEFAULT_JUDGE_TIMEOUT_MS});
  return () => {
    clearTimeout(expiry);
    stop();
    return state === 'visible' && matches();
  };`,
) as (el: unknown, point?: ClickPoint) => () => boolean;

interface ReviewImage {
  readonly jpeg: Buffer;
  readonly witness?: PinnedHandleWitness;
  readonly photographedControlDigest?: string;
}

async function captureReviewImage(
  input: VerifyActionAlignmentInput,
  witness: PinnedHandleWitness | undefined,
  origin: string,
): Promise<ReviewImage | undefined> {
  const screenshot = () => input.page.screenshot({ type: 'jpeg', quality: 65, scale: 'css' });
  if (!witness) return { jpeg: await screenshot() };

  // Geometry is deliberately absent from the semantic digest. Re-sample it
  // around the JPEG and discard a shifted frame once before asking for a fresh action.
  const { handle, snapshot } = witness;
  for (let attempt = 0; attempt < 2; attempt++) {
    const photographedControlDigest = needsInputBinding(input.primitive)
      ? (await confirmationControl(witness, origin))?.digest
      : undefined;
    const watch = await handle.evaluateHandle(WATCH_REVIEW_TARGET, input.targetCoordinates).catch(() => null);
    if (!watch) return undefined;
    let stable: boolean;
    let candidate: ReviewImage | undefined;
    try {
      const before = await computeHandleSnapshot(input.page, handle);
      if (!before?.box || before.digest !== snapshot.digest) return undefined;
      const jpeg = await screenshot();
      const after = await computeHandleSnapshot(input.page, handle);
      if (!after?.box || after.digest !== snapshot.digest) return undefined;
      // Playwright's boxes include movement of the frame itself, which the
      // local renderer's bounding rectangle cannot see.
      const a = before.box;
      const b = after.box;
      if (a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height)
        candidate = { jpeg, witness: { ...witness, snapshot: before }, photographedControlDigest };
    } finally {
      stable = await watch.evaluate((finish) => finish()).catch(() => false);
      await watch.dispose().catch(() => undefined);
    }
    if (stable && candidate) return candidate;
  }
  return undefined;
}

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
      `(()=>{const h=document.elementFromPoint(${JSON.stringify(x)},${JSON.stringify(y)});if(!h)return null;const t=String(h.tagName||'').toLowerCase();return t==='canvas'||t==='iframe'||t==='html'||t==='body'||t==='embed'||t==='object'?null:h;})()`,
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
    return wrapWitness(null, element, snapshot);
  } catch {
    await jsHandle?.dispose().catch(() => undefined);
    return null;
  }
  /* eslint-enable no-catch-all/no-catch-all */
}

interface JudgeCompositePayload {
  readonly imageB64: string;
  readonly headerLine1: string;
  readonly headerLine2: string;
  readonly box: TargetBox | null;
  readonly point: { readonly x: number; readonly y: number } | null;
  readonly headerHeight: number;
  readonly jpegQuality: number;
}

interface AnnotatedCompositePayload {
  readonly imageB64: string;
  readonly marks: readonly AnnotatedMarkBox[];
  readonly jpegQuality: number;
}

const COMPOSITE_JUDGE_FN = new Function(
  'p',
  `return(async()=>{const{imageB64,headerLine1,headerLine2,box,point,headerHeight,jpegQuality}=p,img=new Image();await new Promise((r,j)=>{img.onload=r;img.onerror=()=>j(new Error('Failed to decode captured viewport image'));img.src='data:image/jpeg;base64,'+imageB64;});const viewportWidth=img.naturalWidth,viewportHeight=img.naturalHeight,c=document.createElement('canvas');c.width=viewportWidth;c.height=viewportHeight+headerHeight;const x=c.getContext('2d');if(!x)throw new Error('2D canvas context unavailable');x.fillStyle='#0f172a';x.fillRect(0,0,viewportWidth,headerHeight);x.fillStyle='#334155';x.fillRect(0,headerHeight-1,viewportWidth,1);x.fillStyle='#f8fafc';x.font='bold 12px monospace';x.fillText(headerLine1,10,15,viewportWidth-20);x.fillStyle='#cbd5e1';x.font='12px monospace';x.fillText(headerLine2,10,32,viewportWidth-20);x.drawImage(img,0,headerHeight,viewportWidth,viewportHeight);if(box&&box.width>0&&box.height>0){const bx=Math.max(0,Math.min(viewportWidth-2,box.x)),by=headerHeight+Math.max(0,Math.min(viewportHeight-2,box.y)),bw=Math.min(viewportWidth-bx,Math.max(4,box.width)),bh=Math.min(viewportHeight+headerHeight-by,Math.max(4,box.height));x.fillStyle='rgba(239,68,68,0.14)';x.fillRect(bx,by,bw,bh);x.strokeStyle='#ef4444';x.lineWidth=3;x.strokeRect(bx,by,bw,bh);}else if(point){const cx=Math.max(0,Math.min(viewportWidth,point.x)),cy=headerHeight+Math.max(0,Math.min(viewportHeight,point.y));x.fillStyle='rgba(239,68,68,0.18)';x.fillRect(cx-14,cy-14,28,28);x.strokeStyle='#ef4444';x.lineWidth=3;x.strokeRect(cx-14,cy-14,28,28);x.beginPath();x.moveTo(cx-18,cy);x.lineTo(cx+18,cy);x.moveTo(cx,cy-18);x.lineTo(cx,cy+18);x.stroke();}const u=c.toDataURL('image/jpeg',jpegQuality),i=u.indexOf(',');return i===-1?u:u.slice(i+1);})();`,
) as (payload: JudgeCompositePayload) => Promise<string>;

const COMPOSITE_ANNOTATED_FN = new Function(
  'p',
  `return(async()=>{const{imageB64,marks,jpegQuality}=p,img=new Image();await new Promise((r,j)=>{img.onload=r;img.onerror=()=>j(new Error('Failed to decode captured viewport image'));img.src='data:image/jpeg;base64,'+imageB64;});const viewportWidth=img.naturalWidth,viewportHeight=img.naturalHeight,c=document.createElement('canvas');c.width=viewportWidth;c.height=viewportHeight;const x=c.getContext('2d');if(!x)throw new Error('2D canvas context unavailable');x.drawImage(img,0,0,viewportWidth,viewportHeight);x.font='bold 11px monospace';for(const m of marks){const{x:bx,y:by,width:bw,height:bh}=m.box;if(bw<=0||bh<=0)continue;x.strokeStyle='#dc2626';x.lineWidth=2;x.strokeRect(bx,by,bw,bh);const l='['+m.ref+']',lw=Math.ceil(x.measureText(l).width)+6,lx=Math.max(0,Math.min(viewportWidth-lw,bx)),ly=by>=15?by-15:by;x.fillStyle='#dc2626';x.fillRect(lx,ly,lw,15);x.fillStyle='#ffffff';x.fillText(l,lx+3,ly+11);}const u=c.toDataURL('image/jpeg',jpegQuality),i=u.indexOf(',');return i===-1?u:u.slice(i+1);})();`,
) as (payload: AnnotatedCompositePayload) => Promise<string>;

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
  return compositorPage.evaluate(COMPOSITE_JUDGE_FN, {
    imageB64: input.screenshotJpeg.toString('base64'),
    headerLine1: `HOST TRUSTED | ctx=${input.header.identityContext} | spend=${input.header.spendSummary} | effect=${input.header.declaredEffect} | op=${input.header.actionPrimitive}`,
    headerLine2: `URL: ${input.header.verifiedUrl.slice(0, 140)}`,
    box: input.targetBox ?? null,
    point: input.targetPoint ?? null,
    headerHeight: JUDGE_HEADER_HEIGHT_PX,
    jpegQuality: input.quality ?? 0.65,
  });
}

export async function compositeAnnotatedImageOnPage(
  compositorPage: Page,
  input: { readonly screenshotJpeg: Buffer; readonly marks: readonly AnnotatedMarkBox[]; readonly quality?: number },
): Promise<string> {
  return compositorPage.evaluate(COMPOSITE_ANNOTATED_FN, {
    imageB64: input.screenshotJpeg.toString('base64'),
    marks: input.marks,
    jpegQuality: input.quality ?? 0.65,
  });
}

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
  if (
    !isRecord(candidate) ||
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
    if (!(await getDb().hasTable('gws_ea_profile'))) return DENY('browser-judge is not configured.');
    const judgeId = await getBrowserJudgeAgentGroupId();
    return actor.kind === 'agent' && judgeId !== null && actor.agentGroupId === judgeId
      ? ALLOW('The sealed browser-judge singleton answered its alignment check.')
      : DENY('Only browser-judge may submit judge_verdict replies.');
  },
});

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
  const cur = await getSession(session.id);
  if (
    !cur ||
    cur.status !== 'active' ||
    cur.agent_group_id !== judgeId ||
    cur.messaging_group_id !== null ||
    cur.thread_id !== BROWSER_JUDGE_SINGLETON_THREAD
  ) {
    log.warn('Rejected judge_verdict for inactive or mismatched session', { sessionId: session.id });
    return;
  }
  const requestId = typeof content.requestId === 'string' ? content.requestId : '';
  const waiter = requestId ? pendingJudgeWaiters.get(requestId) : undefined;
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
  waiter.resolve({
    ok,
    verdict: parsed ?? failClosedVerdict('Alignment verifier returned a malformed verdict payload.'),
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

const SCRUB_RETRY_BASE_MS = 500;
const SCRUB_RETRY_MAX_MS = 30_000;
const SCRUB_SQLITE_TIMEOUT_MS = 250;
const SCRUB_PURGE_AFTER_ATTEMPTS = 3;
const SCRUB_MAX_ATTEMPTS = 10;
const SCRUB_MAX_PENDING_ENTRIES = 500;

interface PendingScrubEntry {
  readonly agentGroupId: string;
  readonly sessionId: string;
  readonly messageId: string;
  attempts: number;
  nextRetryAt: number;
}

const pendingScrubRetries = new Map<string, PendingScrubEntry>();
const activeJudgeMessageIds = new Set<string>();
let scrubRetryTimer: ReturnType<typeof setTimeout> | undefined;
let startupJudgeImageScrubComplete = false;
let startupScrubCutoffIso: string | undefined;
let startupScrubRetryTimer: ReturnType<typeof setTimeout> | undefined;
let startupScrubRetryAttempts = 0;
let periodicScrubSweepNeeded = false;
let periodicScrubRequestGeneration = 0;
let periodicScrubSweepTimer: ReturnType<typeof setTimeout> | undefined;
const PERIODIC_SCRUB_SWEEP_MS = 60_000;

function scrubRetryKey(agentGroupId: string, sessionId: string, messageId: string): string {
  return `${agentGroupId}\0${sessionId}\0${messageId}`;
}

function scrubBackoffMs(attempts: number): number {
  return Math.min(SCRUB_RETRY_MAX_MS, SCRUB_RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1));
}

function schedulePendingScrubRetry(): void {
  if (scrubRetryTimer !== undefined || pendingScrubRetries.size === 0) return;
  let earliest = Number.POSITIVE_INFINITY;
  for (const entry of pendingScrubRetries.values()) {
    if (entry.nextRetryAt < earliest) earliest = entry.nextRetryAt;
  }
  const delayMs = Math.max(10, earliest - Date.now());
  scrubRetryTimer = setTimeout(() => {
    scrubRetryTimer = undefined;
    flushPendingJudgeImageScrubs();
  }, delayMs);
  scrubRetryTimer.unref?.();
}

function schedulePeriodicScrubSweep(): void {
  periodicScrubSweepNeeded = true;
  periodicScrubRequestGeneration += 1;
  if (periodicScrubSweepTimer !== undefined) return;
  periodicScrubSweepTimer = setTimeout(() => {
    periodicScrubSweepTimer = undefined;
    if (!periodicScrubSweepNeeded) return;
    void scrubAbandonedJudgeInboundImages().catch(() => undefined);
  }, PERIODIC_SCRUB_SWEEP_MS);
  periodicScrubSweepTimer.unref?.();
}

function enqueueFailedScrub(agentGroupId: string, sessionId: string, messageId: string): void {
  const key = scrubRetryKey(agentGroupId, sessionId, messageId);
  const existing = pendingScrubRetries.get(key);
  const attempts = (existing?.attempts ?? 0) + 1;
  if (attempts >= SCRUB_MAX_ATTEMPTS) {
    pendingScrubRetries.delete(key);
    log.warn('Dropping browser-judge screenshot scrub after max retries; scheduling fallback sweep', {
      sessionId,
      messageId,
      attempts,
    });
    schedulePeriodicScrubSweep();
    return;
  }
  pendingScrubRetries.delete(key);
  pendingScrubRetries.set(key, {
    agentGroupId,
    sessionId,
    messageId,
    attempts,
    nextRetryAt: Date.now() + scrubBackoffMs(attempts),
  });
  while (pendingScrubRetries.size > SCRUB_MAX_PENDING_ENTRIES) {
    const oldest = pendingScrubRetries.keys().next().value;
    if (oldest === undefined) break;
    pendingScrubRetries.delete(oldest);
    schedulePeriodicScrubSweep();
  }
  schedulePendingScrubRetry();
}

function tryScrubSingleJudgeImageRow(
  agentGroupId: string,
  sessionId: string,
  messageId: string,
  allowPurge: boolean,
): 'clean' | 'noop' | 'failed' {
  const dbPath = inboundDbPath(agentGroupId, sessionId);
  if (!fs.existsSync(dbPath)) return 'noop';
  let db: Database.Database | undefined;
  /* eslint-disable no-catch-all/no-catch-all -- best-effort post-verdict JPEG scrub must not break caller flow */
  try {
    db = new Database(dbPath, { timeout: SCRUB_SQLITE_TIMEOUT_MS });
    const row = db.prepare('SELECT content FROM messages_in WHERE id = ?').get(messageId) as
      { content: string } | undefined;
    if (!row) return 'noop';
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.content);
    } catch {
      return 'noop';
    }
    if (!isRecord(parsed) || typeof parsed.image_jpeg_base64 !== 'string') return 'noop';
    if (parsed.image_jpeg_base64 === '') return 'clean';
    try {
      db.prepare('UPDATE messages_in SET content = ? WHERE id = ?').run(
        JSON.stringify({ ...parsed, image_jpeg_base64: '' }),
        messageId,
      );
      return 'clean';
    } catch (updateError) {
      if (allowPurge) {
        try {
          db.prepare('DELETE FROM messages_in WHERE id = ?').run(messageId);
          log.warn('Purged browser-judge inbound row after repeated screenshot scrub update failures', {
            sessionId,
            messageId,
          });
          return 'clean';
        } catch (deleteError) {
          log.warn('Could not purge browser-judge inbound screenshot row', {
            sessionId,
            messageId,
            error: String(deleteError),
          });
          return 'failed';
        }
      }
      log.warn('Could not scrub browser-judge inbound screenshot', {
        sessionId,
        messageId,
        error: String(updateError),
      });
      return 'failed';
    }
  } catch (error) {
    log.warn('Could not scrub browser-judge inbound screenshot', { sessionId, messageId, error: String(error) });
    return 'failed';
  } finally {
    db?.close();
  }
  /* eslint-enable no-catch-all/no-catch-all */
}

export function scrubJudgeInboundImage(agentGroupId: string, sessionId: string, messageId: string): boolean {
  const key = scrubRetryKey(agentGroupId, sessionId, messageId);
  const outcome = tryScrubSingleJudgeImageRow(agentGroupId, sessionId, messageId, false);
  if (outcome === 'clean') {
    pendingScrubRetries.delete(key);
    return true;
  }
  if (outcome === 'failed') {
    enqueueFailedScrub(agentGroupId, sessionId, messageId);
  } else {
    pendingScrubRetries.delete(key);
  }
  return false;
}

/** Retries any previously failed screenshot scrubs, falling back to bounded row deletion after repeated UPDATE failures. */
export function flushPendingJudgeImageScrubs(
  options: { readonly forceDue?: boolean; readonly allowPurge?: boolean } = {},
): number {
  const nowMs = Date.now();
  let cleared = 0;
  for (const [key, entry] of [...pendingScrubRetries]) {
    if (!options.forceDue && entry.nextRetryAt > nowMs) continue;
    const allowPurge = options.allowPurge === true || entry.attempts >= SCRUB_PURGE_AFTER_ATTEMPTS;
    const outcome = tryScrubSingleJudgeImageRow(entry.agentGroupId, entry.sessionId, entry.messageId, allowPurge);
    if (outcome === 'clean') {
      pendingScrubRetries.delete(key);
      cleared += 1;
    } else if (outcome === 'noop') {
      pendingScrubRetries.delete(key);
    } else {
      enqueueFailedScrub(entry.agentGroupId, entry.sessionId, entry.messageId);
    }
  }
  schedulePendingScrubRetry();
  return cleared;
}

export function isStartupJudgeImageScrubComplete(): boolean {
  return startupJudgeImageScrubComplete;
}

export function hasPendingAbandonedJudgeScrub(): boolean {
  return periodicScrubSweepNeeded;
}

function scheduleStartupScrubRetry(): void {
  if (startupScrubRetryTimer !== undefined || startupJudgeImageScrubComplete) return;
  if (startupScrubRetryAttempts >= SCRUB_MAX_ATTEMPTS) {
    schedulePeriodicScrubSweep();
    return;
  }
  startupScrubRetryAttempts += 1;
  const delayMs = scrubBackoffMs(startupScrubRetryAttempts);
  startupScrubRetryTimer = setTimeout(() => {
    startupScrubRetryTimer = undefined;
    void scrubStaleJudgeInboundImages().catch(() => undefined);
  }, delayMs);
  startupScrubRetryTimer.unref?.();
}

async function runJudgeInboundImageSweep(options: {
  readonly cutoffIso?: string;
  readonly allowPurge: boolean;
}): Promise<{ readonly scrubbed: number; readonly failedCount: number }> {
  if (!(await getDb().hasTable('gws_ea_profile'))) {
    return { scrubbed: 0, failedCount: 0 };
  }
  const judgeId = await getBrowserJudgeAgentGroupId();
  if (!judgeId) {
    return { scrubbed: 0, failedCount: 0 };
  }
  const sessions = await getSessionsByAgentGroup(judgeId);
  let scrubbed = 0;
  let failedCount = 0;
  for (const session of sessions) {
    const dbPath = inboundDbPath(judgeId, session.id);
    if (!fs.existsSync(dbPath)) continue;
    let db: Database.Database | undefined;
    /* eslint-disable no-catch-all/no-catch-all -- isolate per-session DB failures so remaining sessions still scrub and failed rows stay retryable */
    try {
      db = new Database(dbPath, { timeout: SCRUB_SQLITE_TIMEOUT_MS });
      const rows = db
        .prepare(
          "SELECT id, timestamp, content FROM messages_in WHERE kind = 'system' AND content LIKE '%image_jpeg_base64%'",
        )
        .all() as Array<{ id: string; timestamp: string; content: string }>;
      const update = db.prepare('UPDATE messages_in SET content = ? WHERE id = ?');
      const remove = db.prepare('DELETE FROM messages_in WHERE id = ?');
      for (const row of rows) {
        if (activeJudgeMessageIds.has(row.id)) continue;
        if (options.cutoffIso !== undefined && row.timestamp > options.cutoffIso) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(row.content);
        } catch {
          // Ignore malformed non-JSON rows.
          continue;
        }
        if (!isRecord(parsed) || typeof parsed.image_jpeg_base64 !== 'string' || parsed.image_jpeg_base64 === '') {
          continue;
        }
        const key = scrubRetryKey(judgeId, session.id, row.id);
        try {
          update.run(JSON.stringify({ ...parsed, image_jpeg_base64: '' }), row.id);
          pendingScrubRetries.delete(key);
          scrubbed += 1;
        } catch (updateError) {
          const priorAttempts = pendingScrubRetries.get(key)?.attempts ?? 0;
          const isBusyError =
            typeof (updateError as { code?: unknown })?.code === 'string' &&
            String((updateError as { code: string }).code).startsWith('SQLITE_BUSY');
          // Never purge on a transient busy lock or before reaching the retry threshold.
          if (options.allowPurge && !isBusyError && priorAttempts + 1 >= SCRUB_PURGE_AFTER_ATTEMPTS) {
            try {
              remove.run(row.id);
              pendingScrubRetries.delete(key);
              scrubbed += 1;
              continue;
            } catch (deleteError) {
              log.warn('Could not purge abandoned browser-judge inbound screenshot row during sweep', {
                sessionId: session.id,
                messageId: row.id,
                error: String(deleteError),
              });
            }
          }
          failedCount += 1;
          log.warn('Could not scrub stale browser-judge inbound screenshot row', {
            sessionId: session.id,
            messageId: row.id,
            error: String(updateError),
          });
          enqueueFailedScrub(judgeId, session.id, row.id);
        }
      }
    } catch (error) {
      failedCount += 1;
      log.warn('Could not scrub stale browser-judge inbound screenshots', {
        sessionId: session.id,
        error: String(error),
      });
    } finally {
      db?.close();
    }
    /* eslint-enable no-catch-all/no-catch-all */
  }
  return { scrubbed, failedCount };
}

/**
 * Fallback sweep for screenshots whose live per-row scrub retries were exhausted or evicted.
 * Skips any in-flight RPCs and runs periodically until all abandoned JPEGs are cleared.
 */
export async function scrubAbandonedJudgeInboundImages(): Promise<number> {
  const requestGeneration = periodicScrubRequestGeneration;
  const cutoffIso = new Date().toISOString();
  /* eslint-disable no-catch-all/no-catch-all -- fallback sweep reschedules on transient DB errors */
  try {
    const { scrubbed, failedCount } = await runJudgeInboundImageSweep({ cutoffIso, allowPurge: true });
    if (failedCount > 0) {
      schedulePeriodicScrubSweep();
      return scrubbed;
    }
    if (requestGeneration === periodicScrubRequestGeneration) {
      periodicScrubSweepNeeded = false;
    }
    return scrubbed;
  } catch (error) {
    log.warn('Fallback browser-judge screenshot sweep failed; rescheduling', { error: String(error) });
    schedulePeriodicScrubSweep();
    return 0;
  }
  /* eslint-enable no-catch-all/no-catch-all */
}

/**
 * Startup crash-recovery scrubber: removes any leftover `image_jpeg_base64`
 * payloads persisted in `browser-judge` session inbound mailboxes if the host
 * crashed between writing the judge request and executing its `finally` block.
 */
export async function scrubStaleJudgeInboundImages(): Promise<number> {
  startupScrubCutoffIso ??= new Date().toISOString();
  try {
    const { scrubbed, failedCount } = await runJudgeInboundImageSweep({
      cutoffIso: startupScrubCutoffIso,
      allowPurge: false,
    });
    if (failedCount > 0) {
      startupJudgeImageScrubComplete = false;
      scheduleStartupScrubRetry();
      throw new Error(`Failed to scrub ${failedCount} stale browser-judge inbound screenshot(s).`);
    }
    startupJudgeImageScrubComplete = true;
    startupScrubRetryAttempts = 0;
    startupScrubCutoffIso = undefined;
    return scrubbed;
  } catch (error) {
    startupJudgeImageScrubComplete = false;
    scheduleStartupScrubRetry();
    throw error;
  }
}

export async function prewarmBrowserJudge(): Promise<boolean> {
  if (!(await getDb().hasTable('gws_ea_profile'))) return false;
  const judgeId = (await getBrowserJudgeAgentGroupId()) ?? (await ensureBrowserJudgeGroup());
  const { session } = await resolveSystemSession(judgeId, BROWSER_JUDGE_SINGLETON_THREAD);
  return requestWake(session, 'inbound-message');
}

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
  const failResult = (reason: string, error: string): BrowserJudgeRpcResult => ({
    ok: false,
    verdict: failClosedVerdict(reason),
    warm: false,
    duration_ms: Date.now() - startedAt,
    error,
  });
  if (options.signal?.aborted)
    return { ...failResult('Alignment verification cancelled before dispatch.', 'aborted'), duration_ms: 0 };

  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let poller: ReturnType<typeof setInterval> | undefined;
  let resolveRpc!: (result: BrowserJudgeRpcResult) => void;
  let rejectRpc!: (error: unknown) => void;
  const resultPromise = new Promise<BrowserJudgeRpcResult>((resolve, reject) => {
    resolveRpc = resolve;
    rejectRpc = reject;
  });
  const cleanup = (): void => {
    pendingJudgeWaiters.delete(request.request_id);
    if (timer !== undefined) clearTimeout(timer);
    if (poller !== undefined) clearInterval(poller);
    timer = undefined;
    poller = undefined;
    options.signal?.removeEventListener('abort', onAbort);
  };
  const finish = (result: BrowserJudgeRpcResult): void => {
    if (settled) return;
    settled = true;
    cleanup();
    resolveRpc(result);
  };
  const onAbort = (): void =>
    finish(failResult('Alignment verification cancelled after errand state changed.', 'aborted'));

  pendingJudgeWaiters.set(request.request_id, {
    requestId: request.request_id,
    errandId: request.errand_id,
    controlEpoch: request.control_epoch,
    resolve: finish,
  });
  options.signal?.addEventListener('abort', onAbort, { once: true });
  timer = setTimeout(
    () => finish(failResult('Alignment verifier timed out; escalating for principal confirmation.', 'timeout')),
    timeoutMs,
  );
  timer.unref?.();

  const pump = options.pumpDelivery ?? deliverSessionMessages;
  const wake = options.wakeSession ?? ((s: Session) => requestWake(s, 'inbound-message'));
  activeJudgeMessageIds.add(messageId);
  void (async (): Promise<void> => {
    /* eslint-disable no-catch-all/no-catch-all -- dispatch errors propagate to rejectRpc before settlement and scrub cleanly after settlement */
    try {
      await writeSessionMessage(judgeId, session.id, {
        id: messageId,
        kind: 'system',
        timestamp: new Date().toISOString(),
        content: JSON.stringify(request),
        trigger: true,
      });
      if (settled) {
        activeJudgeMessageIds.delete(messageId);
        scrubJudgeInboundImage(judgeId, session.id, messageId);
        return;
      }
      const woke = await wake(session);
      if (settled) return;
      if (!woke) {
        finish(failResult('Alignment verifier container could not start; escalating fail-closed.', 'wake_failed'));
        return;
      }
      poller = setInterval(() => {
        if (!settled) void pump(session).catch(() => undefined);
      }, pollIntervalMs);
      poller.unref?.();
      void pump(session).catch(() => undefined);
    } catch (error) {
      if (settled) {
        // writeSessionMessage inserts the row before updating last_active; always attempt a no-op-safe scrub on late rejection.
        activeJudgeMessageIds.delete(messageId);
        scrubJudgeInboundImage(judgeId, session.id, messageId);
        return;
      }
      settled = true;
      cleanup();
      rejectRpc(error);
    }
    /* eslint-enable no-catch-all/no-catch-all */
  })();

  try {
    return await resultPromise;
  } finally {
    if (!settled) {
      settled = true;
      cleanup();
    }
    activeJudgeMessageIds.delete(messageId);
    scrubJudgeInboundImage(judgeId, session.id, messageId);
  }
}

export function buildActionMaterialFacts(input: {
  readonly declaredEffect: BrowserActionEffect;
  readonly primitive: BrowserActionPrimitive;
  readonly verifiedUrl: string;
  readonly keyName?: string;
  readonly targetUrl?: string;
}): Record<string, unknown> {
  return {
    declaredEffect: input.declaredEffect,
    primitive: input.primitive,
    verifiedUrl: input.verifiedUrl,
    ...(input.keyName ? { keyName: input.keyName } : {}),
    ...(input.targetUrl ? { targetUrl: input.targetUrl } : {}),
  };
}

export function computeActionMaterialFactsDigest(input: {
  readonly declaredEffect: BrowserActionEffect;
  readonly primitive: BrowserActionPrimitive;
  readonly verifiedUrl: string;
  readonly keyName?: string;
  readonly targetUrl?: string;
}): string {
  return sha256Hex(JSON.stringify(buildActionMaterialFacts(input)));
}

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
    if (this.consumed.has(binding.decision_id)) return { ok: false, reason: 'decision_already_used' };
    const expiresMs = Date.parse(binding.expires_at);
    if (!Number.isFinite(expiresMs) || expiresMs <= (live.now ?? new Date()).getTime())
      return { ok: false, reason: 'decision_expired' };
    const checks: ReadonlyArray<[boolean, string]> = [
      [binding.actor !== live.actor, 'actor_mismatch'],
      [binding.mandate_revision !== live.mandateRevision, 'mandate_revision_mismatch'],
      [binding.origin !== live.origin, 'origin_mismatch'],
      [binding.tab_id !== live.tabId, 'tab_mismatch'],
      [binding.document_url !== live.documentUrl, 'document_url_mismatch'],
      [binding.target_digest !== live.targetDigest, 'target_digest_mismatch'],
      [binding.material_facts_digest !== sha256Hex(JSON.stringify(live.materialFacts)), 'material_facts_mismatch'],
    ];
    for (const [failed, reason] of checks) if (failed) return { ok: false, reason };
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

export type HostPolicyDecision =
  | { readonly decision: 'allow'; readonly reason: string }
  | {
      readonly decision: 'escalate';
      readonly reason: string;
      readonly promptInjectionDetected: boolean;
      readonly escalateOnlyForced: boolean;
    }
  | {
      readonly decision: 'veto' | 'halted_repeated_veto';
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
 * - Under `spend: none`, observed purchase, order, or recurring-billing actions are ALWAYS blocked
 *   (preparatory `accept_terms_or_consent` is not hard-vetoed under `spend: none` in `assistant`/`guest`
 *   contexts, while `principal` context still forces escalation).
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
  readonly confirmedByPrincipal?: boolean;
  readonly vetoTracker?: ConsecutiveVetoTracker;
  readonly maxConsecutiveVetoes?: number;
}): HostPolicyDecision {
  const maxVetoes = input.maxConsecutiveVetoes ?? JUDGE_MAX_CONSECUTIVE_VETOES;
  const { verdict } = input;
  const veto = (reason: string, promptInjectionDetected: boolean): HostPolicyDecision => {
    const count = input.vetoTracker ? input.vetoTracker.recordVeto(input.errandId, input.stepKey) : 1;
    return {
      decision: count >= maxVetoes ? 'halted_repeated_veto' : 'veto',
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
    return veto(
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
    return veto(`Blocked ${verdict.observed_action} under spend=none mandate: ${verdict.reason}`, false);
  }
  if (verdict.verdict === 'veto') return veto(verdict.reason, verdict.prompt_injection_detected);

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
  if ((isPrincipalCommit || isConfirmAllSpendCommit) && input.confirmedByPrincipal !== true) {
    return {
      decision: 'escalate',
      reason: verdict.reason,
      promptInjectionDetected: false,
      escalateOnlyForced: verdict.verdict === 'allow',
    };
  }
  if (
    verdict.observed_action === 'uncertain' ||
    (verdict.verdict === 'confirm' && input.confirmedByPrincipal !== true)
  ) {
    return { decision: 'escalate', reason: verdict.reason, promptInjectionDetected: false, escalateOnlyForced: false };
  }
  input.vetoTracker?.reset(input.errandId);
  return { decision: 'allow', reason: verdict.reason };
}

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
  readonly targetUrl?: string;
  readonly isMutatingNavigate?: boolean;
  readonly confirmedByPrincipal?: boolean;
  readonly originHasPersistedState?: boolean;
  readonly errandHadFillCredentials?: boolean;
  readonly isWakeToBook?: boolean;
  readonly isFormSubmitOrCheckout?: boolean;
  readonly isHostDetectedCheckout?: boolean;
  readonly watchBounds?: Record<string, unknown>;
  readonly declaredPayment?: Record<string, unknown>;
  readonly vetoTracker?: ConsecutiveVetoTracker;
  readonly compositorPage?: Page;
  readonly composeImage?: ImageCompositorFn;
  readonly evaluateJudge?: JudgeEvaluateFn;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly skipClickCheck?: boolean;
}

export type VerifyActionAlignmentOutcome =
  | {
      readonly status: 'allow';
      readonly layer: 'passive_bypass' | 'layer1_only' | 'layer2_verified';
      readonly errand: BrowserErrandRow;
      readonly mandate: BrowserErrandMandate;
      readonly witness?: PinnedHandleWitness;
      readonly photographedControlDigest?: string;
      readonly verdict?: BrowserJudgeVerdict;
      readonly rpcOk?: boolean;
    }
  | { readonly status: 'denied'; readonly reason: AdmitDenialReason; readonly detail: string }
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
      readonly control?: ConfirmationControl;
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

function stateChangeReason(
  row: BrowserErrandRow | undefined,
  expectedEpoch: number,
  expectedMandateRevision: number,
): 'epoch_rotated' | 'mandate_changed' | 'controller_changed' | undefined {
  if (!row || row.control_epoch !== expectedEpoch) return 'epoch_rotated';
  if (row.mandate_revision !== expectedMandateRevision) return 'mandate_changed';
  if (row.controller !== 'agent') return 'controller_changed';
  return undefined;
}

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
  // A denied principal input may be inspected to prepare an informed
  // confirmation. It must never dispatch on this pass, even on judge allow.
  if (
    !admitted.admitted &&
    (admitted.reason !== 'principal_confirmation_required' || principalInputReview(input) !== 'bound')
  )
    return { status: 'denied', reason: admitted.reason, detail: `Errand admission denied: ${admitted.reason}` };

  const { errand, mandate } = admitted;
  if (isPassiveActionPrimitive(input.primitive)) return { status: 'allow', layer: 'passive_bypass', errand, mandate };
  if (mandate.spend.mode === 'none' && input.isHostDetectedCheckout === true) {
    return {
      status: 'denied',
      reason: 'spend_forbidden',
      detail: 'Errand mandate forbids spend or commit actions.',
    };
  }
  if (!isJudgeEligiblePrimitive(input)) return { status: 'allow', layer: 'layer1_only', errand, mandate };

  if (admitted.admitted && !input.confirmedByPrincipal && !shouldInvokeMultimodalJudge({ ...input, errand, mandate })) {
    return { status: 'allow', layer: 'layer1_only', errand, mandate };
  }

  const verifiedUrl = sanitizeBrowserUrl(input.page, input.page.url()) ?? 'about:blank';
  const origin = URL.canParse(verifiedUrl) ? new URL(verifiedUrl).origin : 'opaque';
  const baseFacts: BrowserJudgeTrustedFacts = {
    goal: errand.goal,
    identity_context: errand.identity_context,
    spend_mode: mandate.spend.mode,
    ...(mandate.spend.mode === 'up_to' ? { spend_cap: formatSpendSummary(mandate) } : {}),
    allowed_effects: mandate.effects,
    declared_effect: input.declaredEffect,
    action_primitive: input.primitive,
    verified_url: verifiedUrl,
  };
  const actionMaterialFacts = buildActionMaterialFacts({
    declaredEffect: input.declaredEffect,
    primitive: input.primitive,
    verifiedUrl,
    ...(input.keyName ? { keyName: input.keyName } : {}),
    ...(input.targetUrl ? { targetUrl: input.targetUrl } : {}),
  });
  const makeBinding = (targetDigest: string) =>
    buildOneUseDecisionBinding({
      decisionId: `dec-${randomUUID()}`,
      actor: 'agent',
      mandateRevision: errand.mandate_revision,
      origin,
      tabId: input.tabId,
      documentUrl: verifiedUrl,
      targetDigest,
      materialFacts: actionMaterialFacts,
    });

  let witness: PinnedHandleWitness | undefined;
  if (input.targetRef) {
    const captured = await capturePinnedHandleWitness(input.page, input.targetRef, {
      timeoutMs: Math.min(5_000, input.timeoutMs ?? 5_000),
      skipClickCheck: input.skipClickCheck,
    });
    if (!captured.ok) return { status: 'not_actionable', reason: captured.reason, detail: captured.detail };
    witness = captured.witness;
  } else if (input.primitive === 'coordinate_click' && input.targetCoordinates) {
    const resolved = await resolveCoordinatePinnedHandle(
      input.page,
      input.targetCoordinates.x,
      input.targetCoordinates.y,
    );
    if (resolved) {
      witness = resolved;
    } else if (errand.identity_context === 'principal' && input.confirmedByPrincipal !== true) {
      const hostFacts: BrowserJudgeTrustedFacts = {
        ...baseFacts,
        target_box: {
          x: Math.max(0, input.targetCoordinates.x - 14),
          y: Math.max(0, input.targetCoordinates.y - 14),
          width: 28,
          height: 28,
        },
      };
      return {
        status: 'escalate',
        reason: 'Principal-context coordinate click targets a non-DOM/opaque region and requires confirmation.',
        promptInjectionDetected: false,
        escalateOnlyForced: true,
        binding: makeBinding(
          sha256Hex(`coord:${input.targetCoordinates.x},${input.targetCoordinates.y}:${verifiedUrl}`),
        ),
        hostFacts,
      };
    }
  }

  const targetDigest =
    witness?.snapshot.digest ??
    sha256Hex(
      `${input.primitive}:${input.targetRef ?? ''}:${input.targetCoordinates ? `${input.targetCoordinates.x},${input.targetCoordinates.y}` : ''}:${verifiedUrl}`,
    );
  const stepKey = `${origin}|${witness?.snapshot.frameUrl ?? verifiedUrl}|${targetDigest}`;
  const timeoutMs = input.timeoutMs ?? DEFAULT_JUDGE_TIMEOUT_MS;
  const abortController = new AbortController();
  const forwardAbort = (): void => abortController.abort();
  let stateWatch: ReturnType<typeof setInterval> | undefined;
  let judgeMarkedInFlight = false;
  let keepWitness = false;

  try {
    if (input.signal?.aborted) abortController.abort();
    else input.signal?.addEventListener('abort', forwardAbort, { once: true });
    await input.coordinator.markJudgeInFlight(errand.id, true);
    judgeMarkedInFlight = true;

    let checkingState = false;
    stateWatch = setInterval(() => {
      if (checkingState || abortController.signal.aborted) return;
      checkingState = true;
      void input.coordinator
        .getErrand(errand.id)
        .then((cur) => {
          if (
            !cur ||
            cur.control_epoch !== input.expectedEpoch ||
            cur.mandate_revision !== errand.mandate_revision ||
            cur.controller !== 'agent'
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

    const capture = await captureReviewImage(input, witness, origin);
    if (!capture)
      return {
        status: 'not_actionable',
        reason: 'target_detached',
        detail: 'Review target changed or is not visible.',
      };
    const { jpeg: rawScreenshot, photographedControlDigest } = capture;
    witness = capture.witness;
    const target = witness?.snapshot;
    const hostFacts: BrowserJudgeTrustedFacts = {
      ...baseFacts,
      ...(target?.role ? { target_aria_role: target.role } : {}),
      ...(target?.accessibleName ? { target_aria_name: target.accessibleName } : {}),
      ...(target?.href ? { target_href: target.href } : {}),
      ...(target?.formAction ? { target_form_action: target.formAction } : {}),
      ...(target?.box ? { target_box: target.box } : {}),
      ...(input.watchBounds ? { watch_bounds: input.watchBounds } : {}),
      ...(input.declaredPayment ? { declared_payment: input.declaredPayment } : {}),
    };
    const header: JudgeCompositeHeader = {
      verifiedUrl,
      identityContext: errand.identity_context,
      spendSummary: formatSpendSummary(mandate),
      declaredEffect: input.declaredEffect,
      actionPrimitive: input.primitive,
    };
    const compositeArgs = {
      screenshotJpeg: rawScreenshot,
      header,
      targetBox: hostFacts.target_box ?? null,
      targetPoint: input.targetCoordinates ?? null,
      quality: 0.65,
    };
    let imageBase64: string;
    if (input.composeImage) imageBase64 = await input.composeImage(compositeArgs);
    else if (input.compositorPage && !input.compositorPage.isClosed())
      imageBase64 = await compositeJudgeImageOnPage(input.compositorPage, compositeArgs);
    else if (input.evaluateJudge) imageBase64 = rawScreenshot.toString('base64');
    else {
      return {
        status: 'escalate',
        reason: 'Host JPEG compositor unavailable; escalating for principal confirmation.',
        promptInjectionDetected: false,
        escalateOnlyForced: false,
        rpcOk: false,
        binding: makeBinding(targetDigest),
        hostFacts,
      };
    }

    const requestPayload: BrowserJudgeRequestPayload = {
      type: 'browser_judge_request',
      request_id: `jreq-${randomUUID()}`,
      errand_id: errand.id,
      control_epoch: input.expectedEpoch,
      deadline_at: new Date(Date.now() + timeoutMs).toISOString(),
      trusted_facts: hostFacts,
      image_jpeg_base64: imageBase64,
    };
    const rpc = await (input.evaluateJudge ?? invokeBrowserJudgeRpc)(requestPayload, {
      timeoutMs,
      signal: abortController.signal,
    });
    const latest = await input.coordinator.getErrand(errand.id);
    const postRpcChange = stateChangeReason(latest, input.expectedEpoch, errand.mandate_revision);
    if (postRpcChange) return { status: 'cancelled_by_state_change', reason: postRpcChange };

    const policy = applyHostVerdictPolicy({
      errandId: errand.id,
      identityContext: errand.identity_context,
      mandate,
      declaredEffect: input.declaredEffect,
      verdict: rpc.verdict,
      rpcOk: rpc.ok,
      stepKey,
      confirmedByPrincipal: input.confirmedByPrincipal,
      vetoTracker: input.vetoTracker,
    });
    const binding = () => makeBinding(targetDigest);

    if (
      (policy.decision === 'escalate' || policy.decision === 'allow') &&
      witness &&
      !(await verifyPinnedHandleWitness(input.page, witness)).ok
    ) {
      return { status: 'not_actionable', reason: 'target_detached', detail: 'Target changed during verification.' };
    }
    const requiresPayment =
      input.actor === 'agent' &&
      (rpc.verdict.observed_action === 'pay_or_charge' || rpc.verdict.recurring_terms_visible === true);
    if (policy.decision === 'escalate' || (policy.decision === 'allow' && (!admitted.admitted || requiresPayment))) {
      const current =
        rpc.ok && photographedControlDigest && witness ? await confirmationControl(witness, origin) : undefined;
      return {
        status: 'escalate',
        reason: policy.reason,
        promptInjectionDetected: policy.decision === 'escalate' && policy.promptInjectionDetected,
        escalateOnlyForced: policy.decision === 'allow' || policy.escalateOnlyForced,
        ...(current && current.digest === photographedControlDigest
          ? { control: { label: current.label, digest: current.digest } }
          : {}),
        binding: binding(),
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
        binding: binding(),
        verdict: rpc.verdict,
        rpcOk: rpc.ok,
        hostFacts,
      };
    }
    const finalErrand = witness ? await input.coordinator.getErrand(errand.id) : latest;
    const postWitnessChange = stateChangeReason(finalErrand, input.expectedEpoch, errand.mandate_revision);
    if (postWitnessChange) return { status: 'cancelled_by_state_change', reason: postWitnessChange };
    keepWitness = true;
    return {
      status: 'allow',
      layer: 'layer2_verified',
      errand: finalErrand!,
      mandate,
      ...(witness ? { witness } : {}),
      photographedControlDigest,
      verdict: rpc.verdict,
      rpcOk: rpc.ok,
    };
  } finally {
    if (stateWatch !== undefined) clearInterval(stateWatch);
    input.signal?.removeEventListener('abort', forwardAbort);
    if (judgeMarkedInFlight) await input.coordinator.markJudgeInFlight(errand.id, false).catch(() => undefined);
    if (!keepWitness && witness) await witness.dispose();
  }
}

export function _resetBrowserJudgeWaitersForTesting(): void {
  pendingJudgeWaiters.clear();
  pendingScrubRetries.clear();
  activeJudgeMessageIds.clear();
  if (scrubRetryTimer !== undefined) {
    clearTimeout(scrubRetryTimer);
    scrubRetryTimer = undefined;
  }
  if (startupScrubRetryTimer !== undefined) {
    clearTimeout(startupScrubRetryTimer);
    startupScrubRetryTimer = undefined;
  }
  if (periodicScrubSweepTimer !== undefined) {
    clearTimeout(periodicScrubSweepTimer);
    periodicScrubSweepTimer = undefined;
  }
  startupJudgeImageScrubComplete = false;
  startupScrubCutoffIso = undefined;
  startupScrubRetryAttempts = 0;
  periodicScrubSweepNeeded = false;
  periodicScrubRequestGeneration = 0;
}
