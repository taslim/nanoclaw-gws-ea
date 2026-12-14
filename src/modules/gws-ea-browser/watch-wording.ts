import { formatLocalTimeWithZone } from '../../timezone.js';
import { quoted } from '../approvals/request-text.js';
import { formatMoney } from './payment-types.js';
import type { PrincipalClock } from './watch-policy.js';
import { boundsOf, type WatchRow } from './watch-state.js';

const WATCH_LABEL_LIMIT = 160;
const WATCH_PAGE_LIMIT = 240;

/** to: browser */
const watchMessages = {
  times: 'Watch times need real ISO dates and times with explicit UTC offsets.',
  release:
    'A release rule needs the site’s wording, a time as HH:MM on its clock, and days_ahead or day_of_month with months_ahead.',
  releaseZone: 'A release time_zone must be an IANA zone, such as Asia/Tokyo.',
  unknownField: 'Unknown watch_page field.',
  operation: 'watch_page operation must be create, list, cancel, or rearm.',
  onMatch: 'on_match must be wake_to_confirm or wake_to_book.',
  required: 'watch_page create requires a public HTTPS site URL and until deadline.',
  bookBoundsRequired: 'wake_to_book requires financial bounds (currency and max_total).',
  financial: 'Financial bounds need a 3-letter ISO currency and an exact nonnegative maximum.',
  https: 'HTTPS required.',
  site: 'Watch site must be a public HTTPS URL.',
  siteBlocked: 'This URL cannot be monitored as a public availability watch.',
  sitePersonalData: 'Watch URL cannot contain undisclosed personal data or assistant conversational email.',
  window: 'Each watch window needs start and end.',
  windowOrder: 'Watch window end must not precede its start.',
  deadline: 'Watch deadline has already passed.',
  region: 'region needs a ref and generation from the latest observation.',
  filters: 'ignore_text and subtractive_selectors must be arrays of up to 20 short non-empty strings.',
  rearm: 'rearm requires watch_id.',
  live: 'Only a live browser errand can create or arm a watch.',
  unavailable: 'This watch is no longer available.',
  principalBounds: 'Every auto-booking watch requires upfront principal approval, including $0 reservations.',
  spendForbidden: 'Errand spend mandate forbids wake_to_book watches.',
  cannotArm: 'This errand cannot arm another booking watch.',
  belongs: 'This watch does not belong to this errand.',
  watchId: 'watch_id is required.',
  addressChanged: 'An automatic booking watch cannot change pages on rearm; create a new watch for principal approval.',
} as const;

export function watchMessage(kind: keyof typeof watchMessages): string {
  return watchMessages[kind];
}

function formatWindowSpan(
  startIso: string,
  endIso: string,
  venueTimeZone: string | undefined,
  clock: PrincipalClock,
): string {
  const tz = venueTimeZone ?? clock(startIso);
  return `${formatLocalTimeWithZone(startIso, tz)} – ${formatLocalTimeWithZone(endIso, tz)}`;
}

/**
 * Renders the principal approval card for a `wake_to_book` availability watch (both `$0` and paid).
 * to: principal
 */
export function renderWatchCard(watch: WatchRow, venueTimeZone: string | undefined, clock: PrincipalClock): string {
  const bounds = boundsOf(watch);
  const financial = bounds.financial;
  const lines: string[] = [];
  if (bounds.venue) lines.push(`Item / Venue: ${quoted(bounds.venue.name, WATCH_LABEL_LIMIT)}`);
  lines.push(`Site: ${quoted(watch.site, WATCH_LABEL_LIMIT)}`);
  if (watch.address) lines.push(`Page: ${quoted(watch.address, WATCH_PAGE_LIMIT)}`);
  if (bounds.partySize !== undefined) lines.push(`Party size: ${bounds.partySize}`);
  for (const window of bounds.windows) {
    lines.push(`Window: ${formatWindowSpan(window.start, window.end, venueTimeZone, clock)}`);
  }
  if (financial) {
    const cap = formatMoney(financial.maxTotalMinor, financial.currency);
    if (financial.freeOnly || financial.maxTotalMinor === 0) {
      lines.push(
        `Maximum charge: ${cap} (${financial.currency}) — free booking / reservation only (upfront approval still covers cancellation policies and identity commitments).`,
      );
    } else {
      lines.push(`Maximum total: up to ${cap} (${financial.currency}), including fees.`);
      lines.push(
        'If no card is already on file with this site, unattended payment completion requires an active Link Balance autonomous approval policy; otherwise I will pre-stage checkout and send you an urgent Link approval card.',
      );
    }
  }
  lines.push(
    'I will verify the page site, check your calendar for conflicts, and confirm terms fit these limits before booking. I will ask first if terms, fees, or items exceed bounds.',
    `I will monitor until ${formatLocalTimeWithZone(bounds.until, clock(bounds.until))}.`,
    'At most one booking will be completed for this watch.',
  );
  return lines.join('\n');
}

/** to: browser */
export function watchTermsOverMandate(
  maxTotal: string,
  currency: string,
  mandateCap: string,
  mandateCurrency: string,
): { readonly status: 'refused'; readonly reason: 'terms_over_bounds'; readonly message: string } {
  return {
    status: 'refused',
    reason: 'terms_over_bounds',
    message: `No watch was set: requested maximum ${maxTotal} ${currency} exceeds the errand spend ceiling (${mandateCap} ${mandateCurrency}). Report this to the delegating agent so they can ask the principal.`,
  };
}

/** to: browser */
export function rejectedWatchMessage(delegator: string | undefined, reason: string | undefined): string {
  return `The principal declined this watch${reason ? `: "${reason}"` : ''}. It is cancelled and will not book; report this to ${delegator ?? 'the delegating agent'}.`;
}

/** to: principal */
export function watchCardTitle(freeOnly: boolean): string {
  return freeOnly ? 'Book automatically ($0) if availability opens?' : 'Book automatically if availability opens?';
}

/** to: principal */
export function watchCardWithdrawal(): string {
  return 'Availability watch cancelled.';
}

/** to: principal */
export function watchAvailabilityAlertText(site: string, summary: string): string {
  return `Availability watch update on ${site}: ${summary}. Your live browser control was kept untouched — review it on your browser page when ready.`;
}

/** to: principal */
export function legacyWatchRetiredNoticeText(site: string): string {
  return `An older availability watch on ${site} was cancelled during the browser upgrade. Ask your assistant to recreate it if you still want that page monitored.`;
}
