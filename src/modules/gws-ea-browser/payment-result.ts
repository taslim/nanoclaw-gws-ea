import { setTimeout as delay } from 'node:timers/promises';
import type { Frame, Page } from 'playwright-core';

import type { BrowserExecutionContext } from './actions.js';
import { registrableSite } from './navigation-guard.js';
import { hostedCheckoutHost, isPaymentFrameUrl } from './payment-destinations.js';
import type { PaymentFacts } from './payment-types.js';

const RECEIPT_WAIT_MS = 8_000;
const PROCESSING_WAIT_MS = 40_000;
const POLL_MS = 500;
const SETTLEMENT_RESERVE_MS = 2_000;

export interface PaymentConfirmationEvidence {
  readonly source: string;
  readonly reference: string;
  readonly summary: string;
  readonly recordText?: string;
  readonly documentText?: string;
  readonly frame?: Frame;
  readonly isMainFrame?: boolean;
}

export interface PaymentBaseline {
  readonly confirmations: Set<string>;
  readonly progress: PaymentProgress;
  readonly complete: boolean;
  readonly coveredSources: ReadonlySet<string>;
  readonly coveredFrames: ReadonlySet<Frame>;
}

type CheckoutScope = Pick<PaymentFacts, 'site' | 'origin' | 'platform'>;
export type PaymentProgress =
  | { readonly kind: 'unreadable' | 'processor' | 'quiet' | 'processing' | 'paid' | 'details' }
  | { readonly kind: 'declined'; readonly wording: string };

interface FrameDocumentRead {
  readonly address: string;
  readonly text: string;
  readonly references: readonly string[];
  readonly hasCompleteOrderButton?: boolean;
}

interface FrameObservation {
  readonly progress: PaymentProgress;
  readonly confirmations: readonly PaymentConfirmationEvidence[];
  readonly confirmationReadable: boolean;
  readonly coveredSource?: string;
  readonly coveredFrame?: Frame;
}

const DECLINE_PATTERNS: readonly RegExp[] = [
  /\b(?:card|payment|transaction|charge)\s+(?:was\s+)?(?:declined|refused|rejected|failed|not\s+authorized)\b/iu,
  /\b(?:your\s+)?(?:card|payment\s+method)\s+(?:could\s+not\s+be\s+(?:charged|processed|verified)|is\s+invalid)\b/iu,
  /\binsufficient\s+funds\b/iu,
  /\bunable\s+to\s+process\s+(?:your\s+)?payment\b/iu,
  /\bpayment\s+could\s+not\s+be\s+processed\b/iu,
  /\b(?:do\s+not\s+honor|security\s+code\s+is\s+incorrect|invalid\s+card\s+number)\b/iu,
];

const CONFIRMATION_REF_PATTERN =
  /\b(?:order|confirmation|booking|reservation|reference|receipt|ticket)\s*(?:#|no\.?|number|id|code)?\s*[:#]?\s*([A-Z0-9][A-Z0-9-]{4,31})\b/giu;

const CONFIRMATION_SIGNAL_PATTERN =
  /\b(?:order\s+(?:confirmed|placed|complete)|thank\s+you\s+for\s+your\s+(?:order|purchase|booking|reservation)|booking\s+confirmed|reservation\s+confirmed|payment\s+(?:confirmed|succeeded|received))\b/iu;

function isRelevantCheckoutFrame(
  url: string,
  checkout: CheckoutScope,
): { readonly relevant: boolean; readonly merchant: boolean; readonly confirmationAllowed: boolean } {
  if (!url.startsWith('https://') || !URL.canParse(url)) {
    return { relevant: false, merchant: false, confirmationAllowed: false };
  }
  const parsed = new URL(url);
  const site = registrableSite(url);
  const merchant = site !== undefined && site === checkout.site.toLowerCase();
  if (merchant) return { relevant: true, merchant: true, confirmationAllowed: true };
  if (parsed.origin === checkout.origin) return { relevant: true, merchant: true, confirmationAllowed: true };
  if (checkout.platform && site === checkout.platform.toLowerCase()) {
    return { relevant: true, merchant: false, confirmationAllowed: true };
  }
  if (isPaymentFrameUrl(url) || hostedCheckoutHost(parsed.hostname)) {
    return { relevant: true, merchant: false, confirmationAllowed: false };
  }
  return { relevant: false, merchant: false, confirmationAllowed: false };
}

async function readFrameDocument(frame: Frame): Promise<FrameDocumentRead | undefined> {
  if (frame.isDetached()) return undefined;
  const address = frame.url();
  if (!address.startsWith('https://')) return undefined;
  try {
    const raw = (await frame.evaluate(`(() => {
      const text = (document.body && document.body.innerText ? document.body.innerText : '').slice(0, 32000);
      const refs = [];
      for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
        try {
          const parsed = JSON.parse(script.textContent || '');
          const stack = Array.isArray(parsed) ? [...parsed] : [parsed];
          while (stack.length > 0) {
            const item = stack.pop();
            if (!item || typeof item !== 'object') continue;
            if (Array.isArray(item['@graph'])) stack.push(...item['@graph']);
            const type = String(item['@type'] || '');
            if (/Order|Reservation|Ticket/i.test(type)) {
              for (const key of ['orderNumber', 'confirmationNumber', 'reservationId', 'ticketNumber']) {
                if (typeof item[key] === 'string' && item[key].trim()) refs.push(item[key].trim());
              }
            }
          }
        } catch {}
      }
      const isHiddenOrInert = (node) => {
        let cur = node;
        while (cur) {
          if (cur.nodeType === 1) {
            if (cur.hasAttribute('hidden') || cur.hasAttribute('inert') || cur.getAttribute('aria-hidden') === 'true') {
              return true;
            }
            const root = cur.getRootNode ? cur.getRootNode() : null;
            cur = cur.parentElement || (root && root.host) || null;
          } else {
            cur = cur.host || null;
          }
        }
        return false;
      };
      const isButtonVisible = (el) => {
        if (!el.isConnected || isHiddenOrInert(el)) return false;
        const style = getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };
      const accessibleName = (el) => {
        const labelledBy = el.getAttribute('aria-labelledby');
        if (labelledBy) {
          const root = el.getRootNode ? el.getRootNode() : document;
          const parts = [];
          for (const id of labelledBy.split(/\\s+/)) {
            if (!id) continue;
            const ref = (root && typeof root.getElementById === 'function' ? root.getElementById(id) : null) || document.getElementById(id);
            if (ref && ref.textContent) parts.push(ref.textContent);
          }
          const joined = parts.join(' ').replace(/\\s+/g, ' ').trim();
          if (joined) return joined;
        }
        const ariaLabel = (el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
        if (ariaLabel) return ariaLabel;
        if (el.tagName === 'INPUT') {
          const val = (el.value || '').replace(/\\s+/g, ' ').trim();
          if (val) return val;
          const type = (el.type || '').toLowerCase();
          if (type === 'submit') return 'Submit';
          if (type === 'reset') return 'Reset';
          return '';
        }
        return (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
      };
      const roots = [document];
      for (let i = 0; i < roots.length; i++) {
        for (const node of roots[i].querySelectorAll('*')) {
          if (node.shadowRoot) roots.push(node.shadowRoot);
        }
      }
      let hasCompleteOrderButton = false;
      for (const root of roots) {
        for (const btn of root.querySelectorAll('button, [role="button"], input[type="submit"], input[type="button"], input[type="reset"]')) {
          if (/^complete (?:your )?order$/i.test(accessibleName(btn)) && isButtonVisible(btn)) {
            hasCompleteOrderButton = true;
            break;
          }
        }
        if (hasCompleteOrderButton) break;
      }
      return { address: location.href, text, refs, hasCompleteOrderButton };
    })()`)) as { address?: string; text?: string; refs?: unknown; hasCompleteOrderButton?: unknown };
    if (!raw || typeof raw.address !== 'string' || typeof raw.text !== 'string') return undefined;
    const refs = Array.isArray(raw.refs)
      ? raw.refs.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      : [];
    return {
      address: raw.address,
      text: raw.text,
      references: refs,
      ...(typeof raw.hasCompleteOrderButton === 'boolean'
        ? { hasCompleteOrderButton: raw.hasCompleteOrderButton }
        : {}),
    };
    // eslint-disable-next-line no-catch-all/no-catch-all -- cross-origin/navigating frame read fails closed as unreadable
  } catch {
    return undefined;
  }
}

function findDeclineLine(lines: readonly string[]): string | undefined {
  for (const line of lines) {
    if (!line || line.length > 220) continue;
    if (DECLINE_PATTERNS.some((pattern) => pattern.test(line))) return line;
  }
  return undefined;
}

function extractRecordSnippet(lines: readonly string[], reference: string): string | undefined {
  const idx = lines.findIndex((line) => line.includes(reference));
  if (idx < 0) return undefined;
  return lines.slice(Math.max(0, idx - 1), Math.min(lines.length, idx + 2)).join('\n');
}

function extractConfirmations(url: string, doc: FrameDocumentRead, frame?: Frame): PaymentConfirmationEvidence[] {
  const refs = new Set<string>(doc.references);
  const hasConfirmationText = CONFIRMATION_SIGNAL_PATTERN.test(doc.text) || doc.references.length > 0;
  if (hasConfirmationText) {
    for (const match of doc.text.matchAll(CONFIRMATION_REF_PATTERN)) {
      const candidate = match[1]?.trim();
      if (candidate && /\d/u.test(candidate)) refs.add(candidate);
    }
  }
  const nonEmptyLines = doc.text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const summary = nonEmptyLines.slice(0, 6).join(' · ').slice(0, 300);
  const isMainFrame = frame && typeof frame.parentFrame === 'function' ? frame.parentFrame() === null : undefined;
  return [...refs].map((reference) => {
    const recordText = extractRecordSnippet(nonEmptyLines, reference);
    return {
      source: url,
      reference,
      summary,
      ...(recordText !== undefined ? { recordText } : {}),
      documentText: doc.text,
      ...(frame ? { frame } : {}),
      ...(isMainFrame !== undefined ? { isMainFrame } : {}),
    };
  });
}

async function readProgress(frame: Frame, merchant: boolean, doc: FrameDocumentRead): Promise<PaymentProgress> {
  const lines = doc.text.split('\n').map((line) => line.trim());
  const decline = findDeclineLine(lines);
  const processing = lines.some((line) => /^processing (?:your )?payment[.…]*$/iu.test(line));
  const paid = lines.some((line) => /^payment (?:was )?(?:successful|succeeded|complete|received)[.!]?$/iu.test(line));
  if (decline) return paid || processing ? { kind: 'unreadable' } : { kind: 'declined', wording: decline };
  if (!merchant) return { kind: paid || processing ? 'processor' : 'quiet' };
  if (processing) return { kind: 'processing' };
  if (!paid) return { kind: 'quiet' };
  if (typeof doc.hasCompleteOrderButton === 'boolean') {
    return { kind: doc.hasCompleteOrderButton ? 'details' : 'paid' };
  }
  try {
    const more = await frame
      .getByRole('button', { name: /^complete (?:your )?order$/iu })
      .first()
      .isVisible();
    return { kind: more ? 'details' : 'paid' };
    // eslint-disable-next-line no-catch-all/no-catch-all -- failed button visibility check must fail closed as unreadable, never paid
  } catch {
    return { kind: 'unreadable' };
  }
}

async function observeFrame(frame: Frame, checkout: CheckoutScope): Promise<FrameObservation> {
  if (frame.isDetached()) {
    return { progress: { kind: 'quiet' }, confirmations: [], confirmationReadable: true };
  }
  const url = frame.url();
  const scope = isRelevantCheckoutFrame(url, checkout);
  if (!scope.relevant) {
    return { progress: { kind: 'quiet' }, confirmations: [], confirmationReadable: true };
  }
  const doc = await readFrameDocument(frame);
  if (!doc || doc.address !== url) {
    return {
      progress: { kind: 'unreadable' },
      confirmations: [],
      confirmationReadable: !scope.confirmationAllowed,
    };
  }
  const progress = await readProgress(frame, scope.merchant, doc);
  if (frame.url() !== url || frame.isDetached()) {
    return {
      progress: { kind: 'unreadable' },
      confirmations: [],
      confirmationReadable: !scope.confirmationAllowed,
    };
  }
  return {
    progress,
    confirmations: scope.confirmationAllowed ? extractConfirmations(url, doc, frame) : [],
    confirmationReadable: true,
    ...(scope.confirmationAllowed ? { coveredSource: url, coveredFrame: frame } : {}),
  };
}

function combineProgress(signals: readonly PaymentProgress[]): PaymentProgress {
  const relevant = signals.filter((signal) => signal.kind !== 'quiet' && signal.kind !== 'processor');
  const processor = signals.some((signal) => signal.kind === 'processor');
  if (
    new Set(relevant.map((signal) => signal.kind)).size > 1 ||
    (processor && relevant.some((signal) => signal.kind === 'declined'))
  )
    return { kind: 'unreadable' };
  return relevant[0] ?? { kind: processor ? 'processor' : 'quiet' };
}

async function observePayment(page: Page, checkout: CheckoutScope) {
  const observations = await Promise.all(page.frames().map((frame) => observeFrame(frame, checkout)));
  const coveredSources = new Set<string>();
  const coveredFrames = new Set<Frame>();
  for (const observation of observations) {
    if (observation.coveredSource) coveredSources.add(observation.coveredSource);
    if (observation.coveredFrame) coveredFrames.add(observation.coveredFrame);
  }
  return {
    progress: combineProgress(observations.map((observation) => observation.progress)),
    confirmations: observations.flatMap((observation) => observation.confirmations),
    complete: observations.every((observation) => observation.confirmationReadable),
    coveredSources,
    coveredFrames,
  };
}

export async function readPaymentBaseline(page: Page, checkout: CheckoutScope): Promise<PaymentBaseline> {
  const first = await observePayment(page, checkout);
  const confirmations = new Set(first.confirmations.map((entry) => entry.reference));
  let latest = first;
  if (!first.complete && !page.isClosed()) {
    await delay(50);
    if (!page.isClosed()) {
      latest = await observePayment(page, checkout);
      for (const entry of latest.confirmations) confirmations.add(entry.reference);
    }
  }
  return {
    confirmations,
    progress: latest.progress,
    complete: latest.complete,
    coveredSources: latest.coveredSources,
    coveredFrames: latest.coveredFrames,
  };
}

export async function readPaymentConfirmations(
  page: Page,
  checkout: CheckoutScope,
): Promise<readonly PaymentConfirmationEvidence[]> {
  return (await observePayment(page, checkout)).confirmations;
}

export type PaymentWaitResult<T> =
  | { readonly kind: 'placed'; readonly placed: T }
  | { readonly kind: 'declined'; readonly wording: string }
  | { readonly kind: 'merchant_reported_paid' }
  | { readonly kind: 'unconfirmed' };

/**
 * Observes post-submit page updates outside the payment press window after secrets have been cleared.
 */
export async function waitForPaymentResult<T>(
  context: Pick<BrowserExecutionContext, 'remaining' | 'signal' | 'assertActive'>,
  page: Page,
  checkout: CheckoutScope,
  before: PaymentProgress,
  receipt: (confirmations: readonly PaymentConfirmationEvidence[]) => Promise<T | undefined>,
): Promise<PaymentWaitResult<T>> {
  const start = Date.now();
  let until = start + RECEIPT_WAIT_MS;
  let seen: 'unsettled' | 'reported' | 'uncertain' = 'unsettled';
  while (!page.isClosed() && !context.signal.aborted && context.remaining() > 0) {
    await context.assertActive();
    const { progress, confirmations } = await observePayment(page, checkout);
    const placed = await receipt(confirmations);
    if (placed) return { kind: 'placed', placed };
    if (progress.kind === 'declined') {
      if (before.kind !== 'quiet' || seen !== 'unsettled') return { kind: 'unconfirmed' };
      return progress;
    }
    if ((progress.kind === 'processor' || progress.kind === 'unreadable') && seen === 'unsettled') seen = 'uncertain';
    if (progress.kind === 'processing') until = start + PROCESSING_WAIT_MS;
    const reported = before.kind === 'quiet' && (progress.kind === 'paid' || progress.kind === 'details');
    if (reported) seen = 'reported';
    const remaining = Math.min(until - Date.now(), context.remaining() - SETTLEMENT_RESERVE_MS);
    if (remaining <= 0 || (reported && progress.kind === 'details')) {
      return { kind: seen === 'reported' ? 'merchant_reported_paid' : 'unconfirmed' };
    }
    try {
      await delay(Math.min(POLL_MS, remaining), undefined, { signal: context.signal });
    } catch (error) {
      if (context.signal.aborted && error instanceof Error && error.name === 'AbortError') break;
      throw error;
    }
  }
  return { kind: seen === 'reported' ? 'merchant_reported_paid' : 'unconfirmed' };
}
