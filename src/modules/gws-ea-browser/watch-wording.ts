import { formatLocalTimeWithZone } from '../../timezone.js';
import { browserCardBudget, cardEventSpan, commitmentLines, fitQuoted, SELLER_TEXT_LIMIT } from './cards.js';
import { quoted } from '../approvals/request-text.js';
import { untrusted } from '../gws-ea-inbox/untrusted.js';
import { boundsOf, type WatchRow } from './watch-state.js';
import { formatMoney } from './fingerprint.js';
import type { ReservationPolicy } from './merchant-contract.js';
import type { PrincipalClock } from './watch-policy.js';

/** to: browser */
const watchMessages = {
  times: 'Watch times need real ISO dates and times with explicit UTC offsets.',
  release:
    'A release rule needs the venue’s own wording, a time as HH:MM on its clock, and days_ahead, or day_of_month with months_ahead.',
  releaseZone: 'A release time_zone must be an IANA zone, such as Asia/Tokyo.',
  unknownField: 'Unknown watch field.',
  required: 'A watch needs its exact venue, party, windows and financial bounds.',
  parameters: 'parameters are a booking recipe’s named text inputs, for a watch on a site the host reads itself.',
  financial: 'Financial bounds need a currency and an exact nonnegative maximum.',
  https: 'HTTPS required',
  site: 'Watch site must be a public HTTPS URL.',
  window: 'Each watch window needs start and end.',
  windowOrder: 'Watch window end must not precede its start.',
  deadline: 'Watch deadline has already passed.',
  region: 'region needs a ref and generation from the latest observation.',
  mark: 'Marking a watch again needs its watch_id and a region.',
  live: 'Only a live browser watch can request its setup approval.',
  unavailable: 'This watch is no longer available.',
  principalBounds: 'The principal must authorize these exact reservation bounds.',
  cannotArm: 'This job cannot arm another booking watch.',
  belongs: 'This watch does not belong to the job.',
  watchId: 'watch_id is required',
} as const;

export function watchMessage(kind: keyof typeof watchMessages): string {
  return watchMessages[kind];
}

/** Preserve elapsed time exactly, including across changes to the venue’s clock. */
function cancellationCutoff(beforeMs: number): string {
  if (beforeMs === 0) return 'at arrival';
  const minutes = beforeMs / 60_000;
  const hours = minutes / 60;
  return Number.isInteger(hours)
    ? `${hours} ${hours === 1 ? 'hour' : 'hours'} before arrival`
    : `${minutes} ${minutes === 1 ? 'minute' : 'minutes'} before arrival`;
}

interface WatchCardCaps {
  readonly quote: (text: string, limit: number) => string;
  readonly seller: number;
  readonly term: number;
}

const WATCH_CARD_PROFILES: readonly WatchCardCaps[] = [
  { quote: quoted, seller: SELLER_TEXT_LIMIT, term: 1200 },
  { quote: fitQuoted, seller: 200, term: 360 },
  { quote: fitQuoted, seller: 100, term: 160 },
  { quote: fitQuoted, seller: 48, term: 64 },
];
/**
 * Arrival windows read on the venue's clock; conversions and the deadline on the principal's.
 * to: principal
 */
export function renderWatchCard(watch: WatchRow, venueTimeZone: string, clock: PrincipalClock): string {
  const bounds = boundsOf(watch),
    financial = bounds.financial;
  const money = (amount: number): string => formatMoney(amount, financial.currency);
  const budget = browserCardBudget(watchCardTitle());
  let rendered = '';
  // Never omit authorized arrival windows or policy commitments; only compact verbose merchant text.
  for (const caps of WATCH_CARD_PROFILES) {
    const lines = [
      `Venue: ${caps.quote(bounds.venue.name, caps.seller)}`,
      `Site: ${caps.quote(watch.site, caps.seller)}`,
      `Party size: ${bounds.partySize}`,
      ...bounds.windows.map(
        (window) => `Arrival window: ${cardEventSpan(window.start, window.end, venueTimeZone, clock)}`,
      ),
      `Up to ${money(financial.maxTotalMinor)} (${financial.currency}) for the whole group, including fees.`,
    ];
    if (bounds.kind === 'region') {
      lines.push(
        'I’ll book only if checkout confirms these details and the total, amount due now, and fees fit this limit. I’ll ask first about changes, extras, trials, or subscriptions.',
      );
    } else {
      lines.push(`Maximum due now: ${money(financial.maxDueNowMinor)}`);
      for (const term of financial.policy!.commitments) {
        lines.push(...commitmentLines(term, bounds.partySize, money, clock, caps.term, caps.seller, caps.quote));
        if (term.amountMinor === undefined) lines.push('I couldn’t read the amount.');
        if (term.cancellationBeforeMs !== undefined)
          lines.push(`Cancellation deadline: ${cancellationCutoff(term.cancellationBeforeMs)}`);
      }
    }
    lines.push(
      `I’ll check until ${formatLocalTimeWithZone(bounds.until, clock(bounds.until))}.`,
      'I’ll make at most one reservation across all the places I’m watching for this task.',
    );
    rendered = lines.join('\n');
    if (rendered.length <= budget) return rendered;
  }
  return rendered;
}

/** to: browser */
export function termsOverBounds(
  site: string,
  policy: ReservationPolicy,
  exposureMinor: number,
  maxTotalMinor: number,
  partySize: number,
): { status: 'refused'; reason: string; exposure: string; max_total: string; message: string } {
  const exposure = formatMoney(exposureMinor, policy.currency);
  const maximum = formatMoney(maxTotalMinor, policy.currency);
  return {
    status: 'refused',
    reason: 'terms_over_bounds',
    exposure,
    max_total: maximum,
    message:
      `No watch was set: the venue's terms can charge up to ${exposure} for a party of ${partySize}, above the ` +
      `maximum of ${maximum}. Report these terms to the agent that sent this errand, so they can ask the ` +
      `principal for a higher maximum:\n${untrusted(policy.commitments.map((term) => term.terms).join('\n'), 1200, site)}`,
  };
}

/** to: browser */
export function rejectedWatchMessage(delegator: string | undefined, reason: string | undefined): string {
  return `The principal declined this watch${reason ? `: "${reason}"` : ''}. It is cancelled and books nothing; report this to ${delegator ?? 'the agent that sent this errand'}.`;
}

/** to: principal */
export function watchCardTitle(): string {
  return 'Book automatically if a table opens?';
}
/** to: principal */
export function watchCardWithdrawal(): string {
  return 'Reservation watch cancelled.';
}
