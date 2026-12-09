import {
  escapeHtml,
  icon,
  renderBackLink,
  renderBadge,
  renderEmptyState,
  renderPageHeading,
  renderPrincipalPage,
  type BadgeTone,
  type Shell,
} from '../gws-ea-web/kit/index.js';
import { TAKEOVER_PAGE_SCRIPT } from './takeover-page-client.js';
import type { ChallengeStopStatus } from './takeover-store.js';

export interface ActiveTakeoverRow {
  readonly takeoverId: string;
  readonly site: string;
  readonly expiresLabel: string;
  readonly remainingLabel: string;
  readonly live: boolean;
}

export interface LiveTakeoverViewData {
  readonly takeoverId: string;
  readonly site: string;
  readonly host: string;
  readonly path: string;
  readonly siteChanged: boolean;
  readonly expiresAt: string;
  readonly expiresLabel: string;
  readonly remainingLabel: string;
}

export interface EndedTakeoverViewData {
  readonly takeoverId: string;
  readonly site: string;
  readonly status: ChallengeStopStatus;
  readonly endedLabel: string;
}

export type TakeoverPageView =
  | { readonly kind: 'list'; readonly active: readonly ActiveTakeoverRow[] }
  | { readonly kind: 'takeover'; readonly item: LiveTakeoverViewData }
  | { readonly kind: 'ended'; readonly item: EndedTakeoverViewData }
  | { readonly kind: 'not-found' };

export interface TakeoverPageState {
  readonly view: TakeoverPageView;
  readonly outcome: string;
  readonly error: boolean;
}

const STYLE = `
main[data-view="takeover"] { width: min(1040px, calc(100% - 48px)); padding-block: 20px 40px; }
.takeover-row { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; padding: 14px; border-radius: 12px; }
.takeover-row + .takeover-row { border-top: 1px solid var(--line); }
.takeover-row-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-left: auto; }
.takeover-header { display: flex; flex-direction: column; gap: 10px; margin-bottom: 12px; }
.takeover-cue { margin: 0; }
.takeover-site-banner { display: flex; align-items: center; gap: 10px; padding: 10px 14px; border-radius: 12px; background: var(--warning-soft); color: var(--warning); font-size: 13px; font-weight: 500; overflow-wrap: anywhere; }
.takeover-status-banner { display: flex; align-items: center; gap: 10px; padding: 10px 14px; border-radius: 12px; background: var(--fill); color: var(--text); font-size: 13px; font-weight: 500; }
.takeover-toast { padding: 10px 14px; border-radius: 12px; background: var(--danger-soft); color: var(--danger); font-size: 13px; font-weight: 500; }
.takeover-address { display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px 10px; padding: 10px 14px; border-radius: 12px; background: var(--surface); border: 1px solid var(--line); min-width: 0; }
.takeover-host { font: 600 13px/1.4 ui-monospace, "SF Mono", monospace; color: var(--text); overflow-wrap: anywhere; }
.takeover-path { font: 400 13px/1.4 ui-monospace, "SF Mono", monospace; color: var(--muted); overflow-wrap: anywhere; min-width: 0; }
.takeover-toolbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
.takeover-nav-controls, .takeover-zoom-controls, .takeover-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.takeover-zoom-controls .button[aria-pressed="true"], #takeover-pan-toggle[aria-pressed="true"] { background: var(--accent-soft); color: var(--accent-text); }
.takeover-stage { position: relative; width: 100%; border-radius: 14px; overflow: hidden; background: var(--fill); border: 1px solid var(--line); }
.takeover-stage[data-connection="connecting"] { min-height: 220px; }
.takeover-canvas { display: block; width: 100%; height: auto; touch-action: none; -webkit-touch-callout: none; -webkit-user-select: none; user-select: none; background: #111; }
.takeover-canvas[data-pan-mode="true"] { cursor: grab; }
.takeover-canvas:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
.takeover-connecting-label { position: absolute; inset: 0; display: grid; place-items: center; padding: 16px; text-align: center; background: color-mix(in srgb, var(--surface) 88%, transparent); color: var(--muted); font-size: 14px; font-weight: 500; pointer-events: none; }
.takeover-overlay { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 12px; padding: 24px; text-align: center; background: color-mix(in srgb, var(--surface) 92%, transparent); }
.takeover-overlay h2 { font-size: 17px; font-weight: 600; }
.takeover-overlay p { max-width: 380px; color: var(--muted); font-size: 14px; }
.takeover-input-dock { display: flex; flex-direction: column; gap: 10px; margin-top: 12px; }
.takeover-text-bar { display: flex; align-items: center; gap: 8px; }
.takeover-text-bar input { flex: 1; min-width: 0; font-size: 16px; min-height: 44px; }
.takeover-text-bar button { flex-shrink: 0; min-height: 44px; }
.takeover-keys { display: flex; flex-wrap: wrap; gap: 6px; }
.takeover-keys .button { min-height: 44px; min-width: 44px; padding: 8px 12px; font-size: 13px; }
.takeover-ended-card { padding: 24px; border-radius: 16px; background: var(--surface); border: 1px solid var(--line); display: flex; flex-direction: column; gap: 12px; }
.takeover-ended-card p { color: var(--muted); font-size: 14px; overflow-wrap: anywhere; }
.takeover-ended-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 8px; }
@media (max-width: 719px) {
  body:has(main[data-view="takeover"]) { padding-bottom: env(safe-area-inset-bottom); }
  body:has(main[data-view="takeover"]) .shell-nav { display: none; }
  main[data-view="takeover"] { width: calc(100% - 16px); padding-block: 4px 16px; }
  .takeover-toolbar { gap: 6px; }
  .takeover-actions { width: 100%; }
  .takeover-actions form { flex: 1; display: flex; }
  .takeover-actions .button { width: 100%; }
}
`;

function endedCopy(status: ChallengeStopStatus): {
  readonly title: string;
  readonly detail: string;
  readonly badge: string;
  readonly tone: BadgeTone;
} {
  switch (status) {
    case 'handed_back':
      return {
        title: 'Tab handed back',
        detail: 'You handed control back to your assistant so it can continue the errand.',
        badge: 'Handed back',
        tone: 'success',
      };
    case 'expired':
      return {
        title: 'Handoff timed out',
        detail: 'The 10-minute security check window ended. Your assistant checked the tab to see if the gate cleared.',
        badge: 'Timed out',
        tone: 'warning',
      };
    case 'cancelled':
      return {
        title: 'Handoff cancelled',
        detail: 'You cancelled this security check handoff and your assistant was notified.',
        badge: 'Cancelled',
        tone: 'neutral',
      };
    case 'withdrawn':
      return {
        title: 'Errand cancelled',
        detail: 'This browser errand was cancelled before the security check finished.',
        badge: 'Withdrawn',
        tone: 'neutral',
      };
    case 'disconnected':
      return {
        title: 'Browser session closed',
        detail: 'The browser tab or Chrome closed before this security check finished.',
        badge: 'Disconnected',
        tone: 'warning',
      };
    default:
      return {
        title: 'Handoff closed',
        detail: 'This security check handoff is no longer open.',
        badge: 'Closed',
        tone: 'neutral',
      };
  }
}

function renderList(active: readonly ActiveTakeoverRow[]): string {
  const heading = renderPageHeading('Browser');
  if (active.length === 0) {
    return `${heading}${renderEmptyState('No security checks waiting', 'globe', '<p class="field-hint">When a website asks for a human security check, it will appear here and in your chat.</p>')}`;
  }
  const rows = active
    .map((row) => {
      const href = `/browser/${encodeURIComponent(row.takeoverId)}`;
      const actionLabel = row.live ? 'Open browser view' : 'View status';
      const timing =
        row.remainingLabel && row.expiresLabel
          ? `${row.remainingLabel} · until ${row.expiresLabel}`
          : row.expiresLabel
            ? `Waiting until ${row.expiresLabel}`
            : 'Waiting';
      return `<div class="takeover-row"><div class="row-main"><span class="row-title">${escapeHtml(row.site)}</span><span class="row-sub">${escapeHtml(timing)}</span></div><div class="takeover-row-actions"><a class="button button-primary" href="${escapeHtml(href)}" data-navigation>${escapeHtml(actionLabel)}</a><form method="post" action="${escapeHtml(href)}/cancel" data-send><input type="hidden" name="from" value="list"><button class="button button-danger" type="submit" data-pending-label="Cancelling…">Cancel handoff</button></form></div></div>`;
    })
    .join('');
  return `${heading}<div class="list">${rows}</div>`;
}

function renderLiveTakeover(item: LiveTakeoverViewData): string {
  const safeId = encodeURIComponent(item.takeoverId);
  const handBackAction = `/browser/${safeId}/hand-back`;
  const cancelAction = `/browser/${safeId}/cancel`;
  const wsPath = `/browser/${safeId}/ws`;
  const statusPath = `/browser/${safeId}/status`;
  const initialCountdown =
    item.remainingLabel && item.expiresLabel
      ? `${item.remainingLabel} · until ${item.expiresLabel}`
      : item.remainingLabel || (item.expiresLabel ? `Until ${item.expiresLabel}` : '');
  const countdownBadge = `<span id="takeover-countdown" class="badge badge-accent badge-plain">${escapeHtml(initialCountdown)}</span>`;

  return `${renderBackLink('/browser', 'Browser')}${renderPageHeading(`Security check on ${item.site}`, countdownBadge)}<section id="takeover-root" data-takeover-id="${escapeHtml(item.takeoverId)}" data-initial-site="${escapeHtml(item.site)}" data-initial-host="${escapeHtml(item.host)}" data-initial-path="${escapeHtml(item.path)}" data-expires-at="${escapeHtml(item.expiresAt)}" data-expires-label="${escapeHtml(item.expiresLabel)}" data-ws-path="${escapeHtml(wsPath)}" data-status-path="${escapeHtml(statusPath)}"><div class="takeover-header"><p id="takeover-cue" class="notice takeover-cue">${icon('shield')}<span><strong>Security checks only.</strong> Complete the check here, then tap Hand back. Don’t enter passwords or payment cards here.</span></p><div id="takeover-site-banner" class="takeover-site-banner" role="status"${item.siteChanged ? '' : ' hidden'}>This tab left ${escapeHtml(item.site)} and is now on <strong id="takeover-site-banner-host">${escapeHtml(item.host)}</strong>.</div><div id="takeover-status-banner" class="takeover-status-banner" role="status" hidden><span id="takeover-status-banner-text"></span></div><div id="takeover-toast" class="takeover-toast" role="status" hidden></div><div class="takeover-address" aria-label="Current page address"><span id="takeover-host" class="takeover-host">${escapeHtml(item.host)}</span><span id="takeover-path" class="takeover-path">${escapeHtml(item.path)}</span></div><div class="takeover-toolbar"><div class="takeover-nav-controls"><button id="takeover-back" class="button button-secondary" type="button" disabled>${icon('back')}<span>Back</span></button><button id="takeover-reload" class="button button-secondary" type="button">${icon('reload')}<span>Reload</span></button></div><div class="takeover-zoom-controls" role="group" aria-label="Zoom"><button class="button button-secondary" type="button" data-zoom="fit" aria-pressed="true">Fit</button><button class="button button-secondary" type="button" data-zoom="1" aria-pressed="false">100%</button><button class="button button-secondary" type="button" data-zoom="2" aria-pressed="false">200%</button><button id="takeover-pan-toggle" class="button button-secondary" type="button" aria-pressed="false" hidden>Pan</button></div><div class="takeover-actions"><form method="post" action="${escapeHtml(handBackAction)}" data-send><button id="takeover-hand-back" class="button button-primary" type="submit" data-pending-label="Handing back…">Hand back</button></form><form method="post" action="${escapeHtml(cancelAction)}" data-send><button id="takeover-cancel" class="button button-danger" type="submit" data-pending-label="Cancelling…">Cancel handoff</button></form></div></div></div><div id="takeover-stage" class="takeover-stage" data-connection="connecting" data-zoom="fit"><canvas id="takeover-canvas" class="takeover-canvas" width="1280" height="720" tabindex="0" role="application" aria-label="${escapeHtml(`Live browser tab on ${item.site}. Press Shift+Escape to jump to Hand back.`)}"></canvas><div id="takeover-connecting-label" class="takeover-connecting-label">Connecting to browser tab…</div><div id="takeover-overlay" class="takeover-overlay" role="alert" hidden><h2 id="takeover-overlay-title"></h2><p id="takeover-overlay-message"></p><button id="takeover-overlay-action" class="button button-primary" type="button"></button></div></div><div class="takeover-input-dock"><form id="takeover-text-form" class="takeover-text-bar"><label class="sr-only" for="takeover-text-input">Type text into the browser page</label><input id="takeover-text-input" type="text" maxlength="512" placeholder="Type text to send…" autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false"><button id="takeover-text-send" class="button button-secondary" type="submit">Send</button></form><div class="takeover-keys" role="group" aria-label="Special keys"><button class="button button-secondary" type="button" data-special-key="Tab">Tab</button><button class="button button-secondary" type="button" data-special-key="Enter">Enter</button><button class="button button-secondary" type="button" data-special-key="Backspace">Backspace</button><button class="button button-secondary" type="button" data-special-key="Escape">Esc</button><button class="button button-secondary" type="button" data-special-key="ArrowUp">Up</button><button class="button button-secondary" type="button" data-special-key="ArrowDown">Down</button></div></div></section>`;
}

function renderEnded(item: EndedTakeoverViewData): string {
  const copy = endedCopy(item.status);
  return `${renderBackLink('/browser', 'Browser')}${renderPageHeading(copy.title, renderBadge(copy.badge, copy.tone))}<section class="takeover-ended-card"><h2>${escapeHtml(item.site)}</h2><p>${escapeHtml(copy.detail)}</p>${item.endedLabel ? `<p>Ended ${escapeHtml(item.endedLabel)}.</p>` : ''}<div class="takeover-ended-actions"><a class="button button-secondary" href="/browser" data-navigation>Back to Browser</a></div></section>`;
}

function renderNotFound(): string {
  return `${renderBackLink('/browser', 'Browser')}${renderPageHeading('Handoff not found')}${renderEmptyState('This browser handoff wasn’t found', 'globe', '<a class="button button-secondary" href="/browser" data-navigation>See active handoffs</a>')}`;
}

export function renderTakeoverPage(state: TakeoverPageState, shell: Shell, nonce: string): string {
  let title: string;
  let content: string;
  let script: string | undefined;
  let noscript: string | undefined;

  switch (state.view.kind) {
    case 'list':
      title = 'Browser';
      content = renderList(state.view.active);
      noscript = 'Turn on JavaScript to cancel a handoff or open the live browser view.';
      break;
    case 'takeover':
      title = `Security check on ${state.view.item.site}`;
      content = renderLiveTakeover(state.view.item);
      script = TAKEOVER_PAGE_SCRIPT;
      noscript = 'Turn on JavaScript to view and interact with this browser tab.';
      break;
    case 'ended':
      title = endedCopy(state.view.item.status).title;
      content = renderEnded(state.view.item);
      break;
    case 'not-found':
      title = 'Handoff not found';
      content = renderNotFound();
      break;
  }

  return renderPrincipalPage(
    {
      shell,
      page: '/browser',
      title,
      view: state.view.kind,
      outcome: state.outcome,
      error: state.error,
      content,
      ...(noscript ? { noscript } : {}),
      style: STYLE,
      ...(script ? { script } : {}),
    },
    nonce,
  );
}
