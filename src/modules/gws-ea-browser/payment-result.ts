import { setTimeout as delay } from 'node:timers/promises';
import type { Frame, Page } from 'playwright-core';

import type { BrowserExecutionContext } from './actions.js';
import type { PurchaseFacts } from './fingerprint.js';
import { confirmationEvidence, readConfirmationDocument, type ConfirmationEvidence } from './confirmation.js';
import { isGenericConfirmationOrigin, pressRefusalWording } from './generic-signature.js';

const RECEIPT_WAIT_MS = 8_000;
const PROCESSING_WAIT_MS = 40_000;
const POLL_MS = 500;
const SETTLEMENT_RESERVE_MS = 2_000;

type Checkout = Pick<PurchaseFacts, 'site' | 'origin' | 'generic'>;
type Progress =
  | { kind: 'unreadable' | 'processor' | 'quiet' | 'processing' | 'paid' | 'details' }
  | { kind: 'declined'; wording: string };

interface FrameObservation {
  progress: Progress;
  confirmation?: ConfirmationEvidence;
}

async function observeFrame(frame: Frame, checkout: Checkout): Promise<FrameObservation> {
  const url = frame.url();
  if (!url.startsWith('https://')) return { progress: { kind: 'quiet' } };
  const merchant = isGenericConfirmationOrigin(url, checkout.site);
  if (
    !merchant &&
    new URL(url).origin !== checkout.origin &&
    !isGenericConfirmationOrigin(url, checkout.site, checkout.generic?.platform)
  )
    return { progress: { kind: 'quiet' } };
  const document = await readConfirmationDocument(frame);
  if (!document || document.address !== url) return { progress: { kind: 'unreadable' } };
  const progress = await readProgress(frame, merchant, document.text).catch((error: unknown) => {
    // Playwright can reject isVisible when the checkout frame disappears between the two reads.
    if (frame.isDetached() || frame.url() !== url) return { kind: 'unreadable' } as const;
    throw error;
  });
  if (frame.url() !== url || frame.isDetached()) return { progress: { kind: 'unreadable' } };
  return { progress, confirmation: confirmationEvidence(url, document.text, document.structured, 'order') };
}

/** A merchant can acknowledge payment before collecting attendee details or issuing a ticket.
 * Only its own page can report that progress. The approved processor may report a decline. */
async function readProgress(frame: Frame, merchant: boolean, text: string): Promise<Progress> {
  const lines = text.split('\n').map((line) => line.trim());
  const decline = pressRefusalWording(lines);
  const processing = lines.some((line) => /^processing (?:your )?payment[.…]*$/iu.test(line));
  const paid = lines.some((line) => /^payment (?:was )?successful[.!]?$/iu.test(line));
  if (decline) return paid || processing ? { kind: 'unreadable' } : { kind: 'declined', wording: decline };
  if (!merchant) return { kind: paid || processing ? 'processor' : 'quiet' };
  if (processing) return { kind: 'processing' };
  if (!paid) return { kind: 'quiet' };
  const more = await frame
    .getByRole('button', { name: /^complete (?:your )?order$/iu })
    .first()
    .isVisible();
  return { kind: more ? 'details' : 'paid' };
}

function combineProgress(signals: readonly Progress[]): Progress {
  const relevant = signals.filter((signal) => signal.kind !== 'quiet' && signal.kind !== 'processor');
  const processor = signals.some((signal) => signal.kind === 'processor');
  if (
    new Set(relevant.map((signal) => signal.kind)).size > 1 ||
    (processor && relevant.some((signal) => signal.kind === 'declined'))
  )
    return { kind: 'unreadable' };
  return relevant[0] ?? { kind: processor ? 'processor' : 'quiet' };
}

async function observePayment(page: Page, checkout: Checkout) {
  const observations = await Promise.all(page.frames().map((frame) => observeFrame(frame, checkout)));
  return {
    progress: combineProgress(observations.map((observation) => observation.progress)),
    confirmations: observations.flatMap((observation) => (observation.confirmation ? [observation.confirmation] : [])),
  };
}

export async function merchantPaymentProgress(page: Page, checkout: Checkout): Promise<Progress> {
  return (await observePayment(page, checkout)).progress;
}

type Result<T> =
  | { kind: 'placed'; placed: T }
  | { kind: 'declined'; wording: string }
  | { kind: 'merchant_reported_paid' }
  | { kind: 'unconfirmed' };

/** A navigation settle can finish while a single-page checkout is still processing.
 * Observe only, outside the press admission, after the host has cleared the credential. */
export async function waitForPaymentResult<T>(
  context: Pick<BrowserExecutionContext, 'remaining' | 'signal' | 'assertActive'>,
  page: Page,
  checkout: Checkout,
  before: Progress,
  receipt: (confirmations: readonly ConfirmationEvidence[]) => Promise<T | undefined>,
): Promise<Result<T>> {
  const start = Date.now();
  let until = start + RECEIPT_WAIT_MS;
  let seen: 'unsettled' | 'reported' | 'uncertain' = 'unsettled';
  while (!page.isClosed() && !context.signal.aborted && context.remaining() > 0) {
    await context.assertActive();
    const { progress, confirmations } = await observePayment(page, checkout);
    await context.assertActive();
    const placed = await receipt(confirmations);
    await context.assertActive();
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
