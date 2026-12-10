import { getDb } from '../../db/connection.js';
import { isUniqueViolation } from '../../db/errors.js';
import { getSession } from '../../db/sessions.js';
import { writeBrowserNotice } from './notices.js';
import { requestWake } from '../../request-wake.js';
import { formatLocalTime, formatLocalTimeWithZone, timeZoneLabel } from '../../timezone.js';
import { detachApproval, finishApprovalWithdrawal } from '../approvals/index.js';
import type { PendingApproval } from '../../types.js';
import { identityMatchKey } from '../../gws-ea/validation.js';
import {
  bookedReservation,
  currencyExponent,
  formatMoney,
  hasPurchaseDueNow,
  hasPurchaseTotal,
  recurringCadence,
  type PurchaseBounds,
  type PurchaseFacts,
} from './fingerprint.js';
import { quoted } from '../approvals/request-text.js';
import type { PrincipalClock } from './watch-policy.js';

export const PURCHASE_CARD_LIFE_MS = 24 * 60 * 60 * 1000;
/** How many changed cards one checkout gets before its job stops. */
export const MAX_CHANGED_CARDS = 3;

export interface PurchaseCard {
  id: string;
  job_id: string;
  request_id: string;
  approval_id: string | null;
  approval_json: string | null;
  status: 'open' | 'approved' | 'rejected' | 'expired' | 'withdrawn' | 'superseded';
  facts_json: string;
  bounds_json: string;
  exception_ids_json: string;
  expires_at: string;
  created_at: string;
  notified_at: string | null;
}
/**
 * Where a browser errand's card (purchase, consent or watch) says it comes from: the errand, in words the
 * principal knows, never its internal thread.
 */
export const ERRAND_ORIGIN_LINE = "From a website errand I'm working on for you.";
/** The longest seller-controlled string a card quotes without a bound of its own; each is quoted (`quoted`). */
export const SELLER_TEXT_LIMIT = 360;
function cardSpan(start: string, end: string, startZone: string, endZone: string): string {
  if (startZone !== endZone)
    return `${formatLocalTimeWithZone(start, startZone)} through ${formatLocalTimeWithZone(end, endZone)}`;
  const from = formatLocalTime(start, startZone),
    to = formatLocalTime(end, endZone);
  const day = from.slice(0, from.lastIndexOf(', ') + 2);
  return `${from} through ${to.startsWith(day) ? to.slice(day.length) : to} ${timeZoneLabel(startZone, start)}`;
}
/**
 * An event's span on the venue's clock, where it happens, with the principal's equivalent
 * alongside when their clocks read differently: a 7 PM dinner in Tokyo never reads as 3 AM.
 */
export function cardEventSpan(start: string, end: string, venueTimeZone: string, clock: PrincipalClock): string {
  const venue = cardSpan(start, end, venueTimeZone, venueTimeZone);
  const sameClock = [start, end].every((at) => formatLocalTime(at, venueTimeZone) === formatLocalTime(at, clock(at)));
  return sameClock ? venue : `${venue} (${cardSpan(start, end, clock(start), clock(end))})`;
}
/**
 * A moment on the venue's clock, where it happens, with the principal's equivalent alongside when their clocks
 * read differently.
 */
export function cardEventTime(at: string, venueTimeZone: string, clock: PrincipalClock): string {
  const principalTimeZone = clock(at);
  const venue = formatLocalTimeWithZone(at, venueTimeZone);
  return formatLocalTime(at, venueTimeZone) === formatLocalTime(at, principalTimeZone)
    ? venue
    : `${venue} (${formatLocalTimeWithZone(at, principalTimeZone)})`;
}
/** An earlier purchase on the site recorded as not placed, from the merchant's email or the principal. */
export interface RecordedNotPlaced {
  readonly attemptedAt: string;
  readonly source: 'email' | 'principal';
}
/**
 * What a card says of earlier purchases on its site, never by id, which means nothing to the principal: how many
 * have no recorded outcome (the card's one-attempt exception), and each recorded as not placed since the site's
 * last card.
 */
export interface EarlierPurchases {
  readonly unresolved: number;
  readonly recordedNotPlaced: readonly RecordedNotPlaced[];
}
export const NO_EARLIER_PURCHASES: EarlierPurchases = { unresolved: 0, recordedNotPlaced: [] };
function earlierLines(earlier: EarlierPurchases, clock: PrincipalClock): string[] {
  const lines = earlier.recordedNotPlaced.map(
    (recorded) =>
      `Earlier purchase here, tried ${formatLocalTimeWithZone(recorded.attemptedAt, clock(recorded.attemptedAt))}: I recorded it as not placed, from ${recorded.source === 'email' ? "the merchant's email" : 'what you told me'}.`,
  );
  if (!earlier.unresolved) return lines;
  const count =
    earlier.unresolved > 1
      ? `${earlier.unresolved} earlier purchases on this site have`
      : 'An earlier purchase on this site has';
  return [
    ...lines,
    `Possible duplicate: ${count} no recorded outcome. Approving permits exactly one new attempt and may buy the same thing twice.`,
  ];
}
/** What the card knows beyond its facts. */
export interface CardContext {
  /** The assistant's web address, which the principal knows as their assistant's. */
  readonly alias?: string | null;
  /** Whether a picture of the checkout goes out with the card. */
  readonly pictured?: boolean;
}
function isAssistantAddress(address: string, identity: CardContext): boolean {
  return (
    Boolean(identity.alias) && identityMatchKey(`email:${address}`) === identityMatchKey(`email:${identity.alias}`)
  );
}
export function termLines(
  facts: PurchaseFacts,
  partySize: number | undefined,
  money: ((amount: number) => string) | undefined,
  clock: PrincipalClock,
): string[] {
  const lines: string[] = [];
  for (const term of facts.commitments) {
    lines.push(`Financial commitment: ${term.kind}; ${quoted(term.terms, 700)}`);
    if (term.amountMinor !== undefined && money)
      lines.push(
        `Amount due later/exposure: ${money(term.amountMinor)}${term.perPerson ? ` per person × ${partySize ?? 'unknown party size'}` : ' total'}`,
      );
    if (term.trigger) lines.push(`Trigger: ${quoted(term.trigger, SELLER_TEXT_LIMIT)}`);
    if (term.cancellationDeadline)
      lines.push(
        `Cancellation deadline: ${formatLocalTimeWithZone(term.cancellationDeadline, clock(term.cancellationDeadline))}`,
      );
    if (term.cancellationTerms) lines.push(`Cancellation terms: ${quoted(term.cancellationTerms, 700)}`);
    if (term.conversionAt)
      lines.push(`Trial conversion: ${formatLocalTimeWithZone(term.conversionAt, clock(term.conversionAt))}`);
    if (term.frequency) lines.push(`Recurring frequency: ${quoted(term.frequency, SELLER_TEXT_LIMIT)}`);
  }
  return lines;
}
export function choiceLines(facts: PurchaseFacts): string[] {
  return [
    ...(facts.addOns ?? []).map((addOn) => `Extra charge the site keeps selected: ${quoted(addOn, SELLER_TEXT_LIMIT)}`),
    ...(facts.agreements ?? []).map(
      (agreement) =>
        `Agreement: ${quoted(agreement.wording, 2000)}. Approving agrees to it, here and whenever this exact wording appears on ${facts.site} again, until you withdraw it.`,
    ),
  ];
}
/** An unreviewed checkout's card. The assistant's own web address reads as the assistant's; no internal id appears. */
function renderGenericCard(
  facts: PurchaseFacts,
  earlier: EarlierPurchases,
  clock: PrincipalClock,
  change: string | undefined,
  card: CardContext,
): string {
  const generic = facts.generic;
  if (!generic) throw new Error('A generic card needs the generic facts');
  const review = generic.review;
  const hasCurrency = currencyExponent(facts.currency) !== undefined;
  const money = hasCurrency ? (amount: number): string => formatMoney(amount, facts.currency) : undefined;
  const hasTotal = hasPurchaseTotal(facts);
  const hasDueNow = hasPurchaseDueNow(facts);
  const assistant = (address: string): boolean => isAssistantAddress(address, card);
  const booking = generic.booking;
  const entry = generic.paymentEntry;
  const accountText = generic.guest
    ? 'guest checkout'
    : assistant(facts.account)
      ? "your assistant's account"
      : review?.missing.includes('the account the purchase signs in with')
        ? facts.account
        : quoted(facts.account, SELLER_TEXT_LIMIT);
  const lines = [
    review
      ? "I'd like to place this purchase, but I couldn't read every detail automatically. Check the attached screenshot before approving."
      : entry
        ? `I'd like to place this purchase. These are the details as I read them from the checkout; the card I pay with can't be charged more than the total.${card.pictured ? ' Check the attached picture before approving.' : ''}`
        : "I'd like to place this purchase using the facts I read from the checkout.",
    ...(change ? [change] : []),
    ...earlierLines(earlier, clock),
    `Site: ${facts.site}`,
    ...(generic.platform ? [`Checkout on: ${generic.platform} (for ${facts.site})`] : []),
    ...(review ? [`Button I'll press: ${quoted(facts.control.label, SELLER_TEXT_LIMIT)}`] : []),
    ...(entry ? [] : [`Account: ${accountText}`]),
    ...(generic.contactEmail
      ? [
          `Contact email: ${assistant(generic.contactEmail) ? "your assistant's email" : quoted(generic.contactEmail, SELLER_TEXT_LIMIT)}`,
        ]
      : review?.contactEmails?.length
        ? [
            `Contact emails shown: ${review.contactEmails
              .map((address) => (assistant(address) ? "your assistant's email" : quoted(address, SELLER_TEXT_LIMIT)))
              .join(', ')}`,
          ]
        : []),
    ...generic.items.map((item) => `Item: ${quoted(item, SELLER_TEXT_LIMIT)}`),
    ...(hasTotal && money ? [`Total: ${money(facts.totalMinor)} (${facts.currency})`] : []),
    ...(hasDueNow && money ? [`Due now: ${money(facts.dueNowMinor)}`] : []),
    ...(generic.payment ? [`Payment: ${quoted(generic.payment, SELLER_TEXT_LIMIT)}`] : []),
    ...(generic.note ? [`Note: ${quoted(generic.note, 700)}`] : []),
    ...(booking?.venue ? [`Venue: ${quoted(booking.venue, SELLER_TEXT_LIMIT)}`] : []),
    ...(booking?.partySize !== undefined ? [`Party size: ${booking.partySize}`] : []),
    ...(booking?.at && booking.timeZone
      ? [`Time: ${cardEventTime(booking.at, booking.timeZone, clock)}`]
      : booking?.timeText
        ? [`Time as the page shows it: ${quoted(booking.timeText, SELLER_TEXT_LIMIT)}`]
        : []),
    ...choiceLines(facts),
    ...termLines(facts, bookedReservation(facts)?.partySize ?? booking?.partySize, money, clock),
    ...(review ? [`Could not verify automatically: ${review.missing.join(', ')}.`] : []),
  ];
  if (entry?.recurring && money)
    lines.push(`Repeats: ${recurringCadence(entry.recurring)}, at most ${money(facts.totalMinor)} each time.`);
  else if (!review && !entry && !facts.commitments.length)
    lines.push('Due later: none shown. The checkout states no hold, deposit, fee, trial or subscription.');
  return lines.join('\n');
}
/** Deadlines, charge dates and conversions read on the principal's clock; events on the venue's. */
export function renderPurchaseCard(
  facts: PurchaseFacts,
  bounds: PurchaseBounds,
  earlier: EarlierPurchases,
  clock: PrincipalClock,
  change?: string,
  card: CardContext = {},
): string {
  if (facts.generic) return renderGenericCard(facts, earlier, clock, change, card);
  const money = (amount: number): string => formatMoney(amount, facts.currency);
  const lines = [
    "I'd like to place this purchase using the facts I read from the merchant's review page.",
    ...(change ? [change] : []),
    ...earlierLines(earlier, clock),
    `Site: ${quoted(facts.origin, SELLER_TEXT_LIMIT)}`,
    `Account: ${isAssistantAddress(facts.account, card) ? "your assistant's account" : quoted(facts.account, SELLER_TEXT_LIMIT)}`,
    `Button I'll press: ${quoted(facts.control.label, SELLER_TEXT_LIMIT)}`,
    ...facts.items.map((item) => `Item: ${quoted(item.title, SELLER_TEXT_LIMIT)}; quantity ${item.quantity}`),
    `Total: ${money(facts.totalMinor)} (${facts.currency})`,
    `Due now: ${money(facts.dueNowMinor)}`,
    ...(facts.reservation
      ? [
          `Venue: ${quoted(facts.reservation.venueName, SELLER_TEXT_LIMIT)}`,
          `Party size: ${facts.reservation.partySize}`,
          `Reservation time: ${cardEventSpan(facts.reservation.at, facts.reservation.endAt, facts.reservation.timeZone, clock)}`,
        ]
      : []),
    facts.cardEnding === null ? 'Payment card: not required' : `Card ending: ${facts.cardEnding}`,
    facts.address === null ? 'Address: not applicable' : `Address: ${quoted(facts.address, SELLER_TEXT_LIMIT)}`,
    `Delivery: ${facts.delivery ? quoted(facts.delivery.text, SELLER_TEXT_LIMIT) : 'Not applicable'}`,
    ...(bounds.deliveryWindow
      ? [
          `Approved delivery window: ${quoted(bounds.deliveryWindow.start, SELLER_TEXT_LIMIT)} through ${quoted(bounds.deliveryWindow.end, SELLER_TEXT_LIMIT)}`,
        ]
      : []),
    ...(bounds.neededBy ? [`Needed by: ${formatLocalTimeWithZone(bounds.neededBy, clock(bounds.neededBy))}`] : []),
    ...choiceLines(facts),
    ...termLines(facts, facts.reservation?.partySize, money, clock),
  ];
  if (facts.noCommitmentTerms) lines.push(`No financial commitment: ${quoted(facts.noCommitmentTerms, 1200)}`);
  if (facts.commitments.length && facts.commitments.every((term) => term.kind === 'retail'))
    lines.push('Due later: none. One-time retail purchase; no hold, deposit, conditional fee, trial or subscription.');
  return lines.join('\n');
}

/** DB-only half. Includes cards whose approval id is still being returned by delivery. */
export async function detachPurchaseCards(jobId: string, reason: PurchaseCard['status']): Promise<PendingApproval[]> {
  const db = getDb();
  const cards = await db.all<PurchaseCard>(
    "SELECT * FROM gws_ea_browser_purchase_cards WHERE job_id = ? AND (status = 'open' OR (status = 'approved' AND EXISTS (SELECT 1 FROM gws_ea_browser_authorities WHERE card_id = gws_ea_browser_purchase_cards.id AND state = 'live')))",
    jobId,
  );
  const detached: PendingApproval[] = [];
  for (const card of cards) {
    // During adapter.deliver the late approval_id link can still be null. Payload identifies this pre-existing card.
    const approvals = await db.all<PendingApproval>(
      "SELECT * FROM pending_approvals WHERE action = 'browser_purchase' AND session_id = (SELECT browser_session_id FROM gws_ea_browser_jobs WHERE id = ?)",
      jobId,
    );
    let found = false;
    for (const approval of approvals) {
      const payload = JSON.parse(approval.payload) as { cardId?: string };
      if (payload.cardId === card.id) {
        const row = await detachApproval(approval.approval_id);
        if (row) {
          detached.push(row);
          found = true;
        }
      }
    }
    if (!found && card.approval_json) detached.push(JSON.parse(card.approval_json) as PendingApproval);
    await db.run('UPDATE gws_ea_browser_purchase_cards SET status = ? WHERE id = ?', reason, card.id);
  }
  if (await db.hasTable('gws_ea_browser_payment_intents')) {
    await db.run(
      `UPDATE gws_ea_browser_authorities
       SET state = 'revoked'
       WHERE job_id = ? AND state = 'live'
         AND NOT EXISTS (
           SELECT 1 FROM gws_ea_browser_payment_intents
           WHERE authority_id = gws_ea_browser_authorities.id AND state = 'issuing'
         )`,
      jobId,
    );
  } else {
    await db.run("UPDATE gws_ea_browser_authorities SET state = 'revoked' WHERE job_id = ? AND state = 'live'", jobId);
  }
  await db.run(
    "DELETE FROM gws_ea_browser_pending_commits WHERE authority_id IN (SELECT id FROM gws_ea_browser_authorities WHERE job_id = ? AND state = 'revoked')",
    jobId,
  );
  return detached;
}
export async function finishPurchaseCardWithdrawals(cards: readonly PendingApproval[], message: string): Promise<void> {
  for (const card of cards) await finishApprovalWithdrawal(card, message);
}
export async function notifyPurchaseCard(cardId: string, outcome: string, reason?: string): Promise<void> {
  const db = getDb();
  const card = await db.get<PurchaseCard>('SELECT * FROM gws_ea_browser_purchase_cards WHERE id = ?', cardId);
  if (!card || card.notified_at) return;
  const job = await db.get<{ browser_session_id: string }>(
    'SELECT browser_session_id FROM gws_ea_browser_jobs WHERE id = ?',
    card.job_id,
  );
  const session = job ? await getSession(job.browser_session_id) : undefined;
  if (!session) return;
  try {
    await writeBrowserNotice(
      session,
      `browser-card-${card.id}-${outcome}`,
      JSON.stringify({
        type: 'browser_purchase_outcome',
        job: card.job_id,
        card_id: card.id,
        status: outcome,
        ...(outcome === 'rejected'
          ? {
              message: `The principal declined${reason ? `: "${reason}"` : ''}. Remove the cart items you added; do not try another purchase path.`,
            }
          : {}),
      }),
    );
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
  }
  await db.run(
    'UPDATE gws_ea_browser_purchase_cards SET notified_at = ? WHERE id = ?',
    new Date().toISOString(),
    card.id,
  );
  void requestWake(session, 'browser-purchase-card').catch(() => undefined);
}
