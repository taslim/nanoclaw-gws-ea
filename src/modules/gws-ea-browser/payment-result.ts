import { randomUUID } from 'node:crypto';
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
  readonly documentToken?: string;
  readonly isMainFrame?: boolean;
}

export interface PaymentBaseline {
  readonly confirmations: Set<string>;
  readonly progress: PaymentProgress;
  readonly complete: boolean;
  readonly coveredFrameDocuments: ReadonlyMap<Frame, string>;
}

/**
 * Returns true only when `entry` came from the main frame or from the exact same child `Frame`
 * AND the exact same `Document` instance stamped during `readPaymentBaseline`.
 */
export function isBaselineCoveredConfirmation(baseline: PaymentBaseline, entry: PaymentConfirmationEvidence): boolean {
  if (entry.isMainFrame === true) return true;
  if (!entry.frame || !entry.documentToken) return false;
  return baseline.coveredFrameDocuments.get(entry.frame) === entry.documentToken;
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
  readonly documentToken?: string;
  readonly recordTexts?: Readonly<Record<string, string>>;
}

interface FrameObservation {
  readonly progress: PaymentProgress;
  readonly confirmations: readonly PaymentConfirmationEvidence[];
  readonly confirmationReadable: boolean;
  readonly coveredFrameDocument?: readonly [Frame, string];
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

async function readFrameDocument(frame: Frame, stampDocumentToken?: string): Promise<FrameDocumentRead | undefined> {
  if (frame.isDetached()) return undefined;
  const address = frame.url();
  if (!address.startsWith('https://')) return undefined;
  try {
    const raw = (await frame.evaluate(`(() => {
      const docTokenSym = Symbol.for('gws-ea-payment-baseline-doc');
      const stampToken = ${stampDocumentToken ? JSON.stringify(stampDocumentToken) : 'null'};
      let documentToken;
      try {
        if (stampToken) {
          Object.defineProperty(document, docTokenSym, {
            value: stampToken,
            configurable: true,
            writable: true,
          });
        }
        if (typeof document[docTokenSym] === 'string') {
          documentToken = document[docTokenSym];
        }
      } catch {}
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
      const allRefSet = new Set(refs);
      const signalRe = /\\b(?:order\\s+(?:confirmed|placed|complete)|thank\\s+you\\s+for\\s+your\\s+(?:order|purchase|booking|reservation)|booking\\s+confirmed|reservation\\s+confirmed|payment\\s+(?:confirmed|succeeded|received))\\b/iu;
      const refRe = /\\b(?:order|confirmation|booking|reservation|reference|receipt|ticket)\\s*(?:#|no\\.?|number|id|code)?\\s*[:#]?\\s*([A-Z0-9][A-Z0-9-]{4,31})\\b/giu;
      if (signalRe.test(text) || refs.length > 0) {
        for (const m of text.matchAll(refRe)) {
          const candidate = m[1] ? m[1].trim() : '';
          if (candidate && /\\d/u.test(candidate)) allRefSet.add(candidate);
        }
      }
      const allRefs = [...allRefSet];
      const recordTexts = {};
      if (allRefs.length > 0 && document.body) {
        const escapeRe = (s) => s.replace(/[.*+?^$()|[\\]\\\\{}]/gu, '\\\\$&');
        const refPatterns = new Map(
          allRefs.map((r) => [r, new RegExp('(?:^|[^A-Za-z0-9_-])' + escapeRe(r) + '(?:$|[^A-Za-z0-9_-])', 'u')]),
        );
        const hasRef = (str, r) => {
          const pat = refPatterns.get(r);
          return pat ? pat.test(str) : false;
        };
        const isSemanticRecord = (el) => {
          const tag = el.tagName;
          if (tag === 'LI' || tag === 'TR' || tag === 'ARTICLE' || tag === 'DD') return true;
          const role = (el.getAttribute('role') || '').toLowerCase();
          return role === 'listitem' || role === 'row' || role === 'article';
        };
        const isRenderedElement = (el) => {
          if (!el || !el.isConnected || isHiddenOrInert(el)) return false;
          const selfStyle = window.getComputedStyle(el);
          if (selfStyle.visibility === 'hidden' || selfStyle.visibility === 'collapse') return false;
          let ancestor = el;
          while (ancestor) {
            if (ancestor.nodeType === 1) {
              const style = ancestor === el ? selfStyle : window.getComputedStyle(ancestor);
              if (style.display === 'none' || Number(style.opacity) === 0) return false;
              const root = ancestor.getRootNode ? ancestor.getRootNode() : null;
              ancestor = ancestor.parentElement || (root && root.host) || null;
            } else {
              ancestor = ancestor.host || null;
            }
          }
          if (selfStyle.display !== 'contents' && typeof el.getClientRects === 'function' && el.getClientRects().length === 0) {
            return false;
          }
          return true;
        };
        const refElements = new Map();
        for (const root of roots) {
          const rootNode = root === document ? document.body : root;
          if (!rootNode) continue;
          const walker = document.createTreeWalker(rootNode, NodeFilter.SHOW_TEXT);
          let node = walker.nextNode();
          while (node) {
            const val = node.nodeValue || '';
            if (val.trim() && node.parentElement && isRenderedElement(node.parentElement)) {
              for (const r of allRefs) {
                if (!refElements.has(r) && hasRef(val, r)) {
                  refElements.set(r, node.parentElement);
                }
              }
              if (refElements.size === allRefs.length) break;
            }
            node = walker.nextNode();
          }
          if (refElements.size === allRefs.length) break;
        }
        for (const r of allRefs) {
          const startEl = refElements.get(r);
          if (!startEl || !isRenderedElement(startEl)) continue;
          const others = allRefs.filter((o) => o !== r);
          const containsOther = (str) => others.some((o) => hasRef(str, o));
          const startText = (startEl.innerText || startEl.textContent || '').trim();
          if (!startText || containsOther(startText)) continue;
          let cur = startEl;
          if (others.length > 0) {
            while (
              !isSemanticRecord(cur) &&
              cur.parentElement &&
              cur.parentElement !== document.body &&
              cur.parentElement !== document.documentElement &&
              isRenderedElement(cur.parentElement)
            ) {
              const parentText = (cur.parentElement.innerText || '').trim();
              if (!parentText || parentText.length > 2000 || containsOther(parentText)) break;
              cur = cur.parentElement;
            }
            if (!isRenderedElement(cur)) continue;
            const curText = (cur.innerText || '').trim();
            if (curText && curText.length <= 2000 && !containsOther(curText)) {
              recordTexts[r] = curText;
            }
          } else {
            let semantic = isSemanticRecord(cur) ? cur : null;
            while (
              !semantic &&
              cur.parentElement &&
              cur.parentElement !== document.body &&
              cur.parentElement !== document.documentElement
            ) {
              cur = cur.parentElement;
              if (isSemanticRecord(cur) && isRenderedElement(cur)) {
                semantic = cur;
                break;
              }
            }
            if (semantic && isRenderedElement(semantic)) {
              const semText = (semantic.innerText || '').trim();
              if (semText && semText.length <= 2000) recordTexts[r] = semText;
            }
          }
        }
      }
      return { address: location.href, text, refs, hasCompleteOrderButton, documentToken, recordTexts };
    })()`)) as {
      address?: string;
      text?: string;
      refs?: unknown;
      hasCompleteOrderButton?: unknown;
      documentToken?: unknown;
      recordTexts?: unknown;
    };
    if (!raw || typeof raw.address !== 'string' || typeof raw.text !== 'string') return undefined;
    const refs = Array.isArray(raw.refs)
      ? raw.refs.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      : [];
    const recordTexts: Record<string, string> = {};
    if (raw.recordTexts && typeof raw.recordTexts === 'object' && !Array.isArray(raw.recordTexts)) {
      for (const [key, value] of Object.entries(raw.recordTexts as Record<string, unknown>)) {
        if (typeof value === 'string' && value.trim().length > 0) recordTexts[key] = value.trim();
      }
    }
    return {
      address: raw.address,
      text: raw.text,
      references: refs,
      ...(typeof raw.hasCompleteOrderButton === 'boolean'
        ? { hasCompleteOrderButton: raw.hasCompleteOrderButton }
        : {}),
      ...(typeof raw.documentToken === 'string' && raw.documentToken.length > 0
        ? { documentToken: raw.documentToken }
        : {}),
      ...(Object.keys(recordTexts).length > 0 ? { recordTexts } : {}),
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

const RECORD_DELIMITER_RE = /^[-=_*•·]{3,}$/u;

function textContainsReference(text: string, reference: string): boolean {
  const escaped = reference.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  return new RegExp(`(?:^|[^A-Za-z0-9_-])${escaped}(?:$|[^A-Za-z0-9_-])`, 'u').test(text);
}

function splitTextRecordBlocks(text: string): string[][] {
  const blocks: string[][] = [];
  let current: string[] = [];
  for (const rawLine of text.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed || RECORD_DELIMITER_RE.test(trimmed)) {
      if (current.length > 0) {
        blocks.push(current);
        current = [];
      }
    } else {
      current.push(trimmed);
    }
  }
  if (current.length > 0) blocks.push(current);
  return blocks;
}

function extractRecordSnippet(text: string, reference: string, allRefs: readonly string[]): string | undefined {
  const otherRefs = allRefs.filter((other) => other !== reference);
  const containsOther = (sample: string): boolean => otherRefs.some((other) => textContainsReference(sample, other));
  const blocks = splitTextRecordBlocks(text);
  const matchingBlocks = blocks.filter((block) => block.some((line) => textContainsReference(line, reference)));
  if (matchingBlocks.length === 0) return otherRefs.length > 0 ? '' : undefined;

  // Prefer a blank-line/delimiter-isolated block that contains only this receipt's reference.
  const isolatedBlock = matchingBlocks.find((block) => !block.some(containsOther));
  if (isolatedBlock) {
    const fullBlock = isolatedBlock.join('\n');
    if (fullBlock.length <= 2000) return fullBlock;
    const idx = isolatedBlock.findIndex((line) => textContainsReference(line, reference));
    let start = idx;
    let end = idx + 1;
    let size = isolatedBlock[idx]?.length ?? 0;
    while (start > 0 || end < isolatedBlock.length) {
      let grew = false;
      if (end < isolatedBlock.length && size + 1 + isolatedBlock[end]!.length <= 2000) {
        size += 1 + isolatedBlock[end]!.length;
        end += 1;
        grew = true;
      }
      if (start > 0 && size + 1 + isolatedBlock[start - 1]!.length <= 2000) {
        size += 1 + isolatedBlock[start - 1]!.length;
        start -= 1;
        grew = true;
      }
      if (!grew) break;
    }
    return isolatedBlock.slice(start, end).join('\n');
  }

  // Multiple references share one unbroken block: keep only the receipt's own line, never borrowing neighbors.
  for (const block of matchingBlocks) {
    const ownLine = block.find((line) => textContainsReference(line, reference) && !containsOther(line));
    if (ownLine !== undefined) return ownLine;
  }
  return '';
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
  const allRefs = [...refs];
  const nonEmptyLines = doc.text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const summary = nonEmptyLines.slice(0, 6).join(' · ').slice(0, 300);
  const isMainFrame = frame && typeof frame.parentFrame === 'function' ? frame.parentFrame() === null : undefined;
  return allRefs.map((reference) => {
    const otherRefs = allRefs.filter((other) => other !== reference);
    const domRecord = doc.recordTexts?.[reference];
    const recordText =
      domRecord !== undefined && !otherRefs.some((other) => textContainsReference(domRecord, other))
        ? domRecord
        : extractRecordSnippet(doc.text, reference, allRefs);
    return {
      source: url,
      reference,
      summary,
      ...(recordText !== undefined ? { recordText } : {}),
      documentText: doc.text,
      ...(frame ? { frame } : {}),
      ...(doc.documentToken ? { documentToken: doc.documentToken } : {}),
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

async function observeFrame(
  frame: Frame,
  checkout: CheckoutScope,
  options?: { readonly stampDocumentTokens?: boolean },
): Promise<FrameObservation> {
  if (frame.isDetached()) {
    return { progress: { kind: 'quiet' }, confirmations: [], confirmationReadable: true };
  }
  const url = frame.url();
  const scope = isRelevantCheckoutFrame(url, checkout);
  if (!scope.relevant) {
    return { progress: { kind: 'quiet' }, confirmations: [], confirmationReadable: true };
  }
  const stampToken = options?.stampDocumentTokens && scope.confirmationAllowed ? randomUUID() : undefined;
  const doc = await readFrameDocument(frame, stampToken);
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
    ...(scope.confirmationAllowed && doc.documentToken
      ? { coveredFrameDocument: [frame, doc.documentToken] as const }
      : {}),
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

async function observePayment(
  page: Page,
  checkout: CheckoutScope,
  options?: { readonly stampDocumentTokens?: boolean },
) {
  const observations = await Promise.all(page.frames().map((frame) => observeFrame(frame, checkout, options)));
  const coveredFrameDocuments = new Map<Frame, string>();
  for (const observation of observations) {
    if (observation.coveredFrameDocument) {
      coveredFrameDocuments.set(observation.coveredFrameDocument[0], observation.coveredFrameDocument[1]);
    }
  }
  return {
    progress: combineProgress(observations.map((observation) => observation.progress)),
    confirmations: observations.flatMap((observation) => observation.confirmations),
    complete: observations.every((observation) => observation.confirmationReadable),
    coveredFrameDocuments,
  };
}

export async function readPaymentBaseline(page: Page, checkout: CheckoutScope): Promise<PaymentBaseline> {
  const first = await observePayment(page, checkout, { stampDocumentTokens: true });
  const confirmations = new Set(first.confirmations.map((entry) => entry.reference));
  let latest = first;
  if (!first.complete && !page.isClosed()) {
    await delay(50);
    if (!page.isClosed()) {
      latest = await observePayment(page, checkout, { stampDocumentTokens: true });
      for (const entry of latest.confirmations) confirmations.add(entry.reference);
    }
  }
  return {
    confirmations,
    progress: latest.progress,
    complete: latest.complete,
    coveredFrameDocuments: latest.coveredFrameDocuments,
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
