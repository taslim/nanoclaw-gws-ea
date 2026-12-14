import {
  escapeHtml,
  icon,
  renderActionBar,
  renderAppIcon,
  renderBackLink,
  renderButton,
  renderEmptyState,
  renderKeyValues,
  renderMenu,
  renderPageHeader,
  renderPrincipalPage,
  renderRow,
  renderStack,
  type BadgeTone,
  type KeyValue,
  type Shell,
} from '../gws-ea-web/kit/index.js';
import { ERRAND_COCKPIT_SCRIPT } from './errand-cockpit-client.js';
import type { BrowserErrandController, BrowserIdentityContext } from './errands.js';
import { TAKEOVER_PAGE_SCRIPT } from './takeover-page-client.js';
import type { ChallengeStopStatus } from './takeover-store.js';
import type { WatchStatus } from './watch-state.js';

export interface ActiveTakeoverRow {
  readonly takeoverId: string;
  readonly site: string;
  readonly expiresLabel: string;
  readonly remainingLabel: string;
  readonly live: boolean;
}

export interface ErrandIndexRow {
  readonly id: string;
  readonly title: string;
  readonly site: string;
  readonly statusLabel: string;
  readonly detail: string;
  readonly identityContext: BrowserIdentityContext;
  readonly href: string;
  readonly receiptCount: number;
  readonly urgent: boolean;
}

export interface WatchIndexRow {
  readonly id: string;
  readonly title: string;
  readonly site: string;
  readonly status: WatchStatus;
  readonly statusLabel?: string;
  readonly nextCheckLabel: string;
  readonly boundsLabel: string;
  readonly href: string;
}

export interface UnmatchedReceiptIndexRow {
  readonly id: string;
  readonly subject: string;
  readonly senderAddress: string;
  readonly senderDomain: string;
  readonly receivedLabel: string;
  readonly forwardHref: string;
  readonly forwarded: boolean;
}

export interface ErrandIndexSections {
  readonly needsYou: readonly ErrandIndexRow[];
  readonly active: readonly ErrandIndexRow[];
  readonly watches: readonly WatchIndexRow[];
  readonly recentCompleted: readonly ErrandIndexRow[];
  readonly unmatchedReceipts?: readonly UnmatchedReceiptIndexRow[];
  readonly principalEmails?: readonly string[];
}

export interface OpenDecisionViewData {
  readonly id: string;
  readonly kind: string;
  readonly title: string;
  readonly question: string;
  readonly options: readonly { readonly label: string; readonly value: string }[];
  readonly expiresLabel: string;
}

export interface ReceiptSummaryViewData {
  readonly id: string;
  readonly subject: string;
  readonly senderDomain: string;
  readonly receivedLabel: string;
  readonly previewHref?: string;
  readonly forwardHref?: string;
  readonly links: readonly { readonly label: string; readonly href: string; readonly domain: string }[];
  readonly attachments: readonly { readonly id: string; readonly name: string; readonly href: string }[];
}

export interface ErrandCockpitViewData {
  readonly errandId: string;
  readonly title: string;
  readonly goal: string;
  readonly site: string;
  readonly host: string;
  readonly path: string;
  readonly currentUrl: string;
  readonly identityContext: BrowserIdentityContext;
  readonly controller: BrowserErrandController;
  readonly controlEpoch: number;
  readonly privateMode: boolean;
  readonly effectState: string;
  readonly holdExpiresAt: string;
  readonly holdRemainingLabel: string;
  readonly pendingPaymentAmount?: string;
  readonly openDecision?: OpenDecisionViewData;
  readonly receipts: readonly ReceiptSummaryViewData[];
  readonly principalEmails?: readonly string[];
}

export interface ErrandStaticViewData {
  readonly errandId: string;
  readonly title: string;
  readonly goal: string;
  readonly site: string;
  readonly currentUrl: string;
  readonly identityContext: BrowserIdentityContext;
  readonly controller: BrowserErrandController;
  readonly controlEpoch: number;
  readonly effectState: string;
  readonly holdRemainingLabel: string;
  readonly holdExpiresLabel: string;
  readonly updatedLabel: string;
  readonly outcomeSummary: string;
  readonly receipts: readonly ReceiptSummaryViewData[];
  readonly principalEmails?: readonly string[];
  readonly watch?: {
    readonly watchId: string;
    readonly status: WatchStatus;
    readonly pausedByPrincipal?: boolean;
    readonly boundsLabel: string;
    readonly nextCheckLabel: string;
    readonly alertMessage?: string;
  };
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
  | {
      readonly kind: 'list';
      readonly active: readonly ActiveTakeoverRow[];
      readonly sections?: ErrandIndexSections;
    }
  | { readonly kind: 'takeover'; readonly item: LiveTakeoverViewData }
  | { readonly kind: 'errand-cockpit'; readonly item: ErrandCockpitViewData }
  | { readonly kind: 'errand-static'; readonly item: ErrandStaticViewData }
  | { readonly kind: 'ended'; readonly item: EndedTakeoverViewData }
  | { readonly kind: 'not-found' };

export interface TakeoverPageState {
  readonly view: TakeoverPageView;
  readonly outcome: string;
  readonly error: boolean;
}

interface AssistantCopy {
  readonly subject: string;
  readonly named: boolean;
}

function assistantCopy(shell: Shell): AssistantCopy {
  const trimmed = shell.assistantFirstName.trim();
  const named = trimmed.length > 0 && trimmed !== 'Your assistant';
  return { subject: named ? trimmed : 'Your assistant', named };
}

function displaySite(site: string): string {
  return site.replace(/^www\./u, '');
}

const STYLE = `
.takeover-timer { font-variant-numeric: tabular-nums; }
.takeover-list .row-sub { font-variant-numeric: tabular-nums; }

main[data-view="takeover"],
main[data-view="errand-cockpit"] {
  max-width: calc(var(--measure) + 2 * var(--gutter));
  padding: 20px var(--gutter) 48px;
}

.takeover-frame {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.takeover-head {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 16px;
}
.takeover-head-lead {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}
.takeover-head-lead .back-link {
  min-height: 32px;
  margin: -6px 0 0 -6px;
  width: fit-content;
}
.takeover-title-row {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
}
.takeover-title {
  font: 600 22px/1.2 var(--font);
  letter-spacing: -.025em;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.takeover-head-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}
.takeover-mobile-dock-tools { display: none; }

/* Unified desktop browser window frame */
.takeover-window {
  display: flex;
  flex-direction: column;
  border-radius: 18px;
  background: var(--surface);
  box-shadow: var(--shadow-float);
  overflow: hidden;
}

.takeover-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 52px;
  padding: 8px 12px;
  background: var(--surface);
  border-bottom: 1px solid var(--line);
}
.takeover-mobile-back,
.takeover-mobile-meta { display: none; }
.takeover-nav {
  display: flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}
.takeover-bar .icon-button {
  width: 36px;
  min-height: 36px;
  border-radius: 10px;
}
.takeover-bar .icon-button .icon { width: 18px; height: 18px; }

.takeover-omnibox {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  height: 34px;
  padding: 0 12px;
  border-radius: 10px;
  background: var(--fill);
  transition: background-color .18s ease, box-shadow .18s ease;
}
.takeover-omnibox[data-site-changed="true"] {
  background: var(--warning-soft);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--warning) 28%, transparent);
}
.takeover-live-dot {
  flex-shrink: 0;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--faint);
  transition: background-color .2s ease;
}
.takeover-frame[data-connection="live"] .takeover-live-dot { background: var(--success); }
.takeover-frame[data-connection="reconnecting"] .takeover-live-dot { background: var(--warning); }
.takeover-frame[data-connection="ended"] .takeover-live-dot,
.takeover-frame[data-connection="replaced"] .takeover-live-dot { background: var(--muted); }
.takeover-host {
  font: 500 13px/1 var(--mono);
  color: var(--text);
  white-space: nowrap;
  flex-shrink: 0;
  max-width: 60%;
  overflow: hidden;
  text-overflow: ellipsis;
}
.takeover-path {
  font: 400 13px/1 var(--mono);
  color: var(--muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
}

.takeover-bar-tools {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

/* Sliding-thumb 3-option zoom segmented control */
.takeover-zoom {
  position: relative;
  isolation: isolate;
  display: inline-grid;
  grid-template-columns: repeat(3, 1fr);
  height: 34px;
  padding: 3px;
  border-radius: 10px;
  background: var(--fill);
}
.takeover-zoom::before {
  content: "";
  position: absolute;
  z-index: -1;
  top: 3px;
  bottom: 3px;
  left: 3px;
  width: calc((100% - 6px) / 3);
  border-radius: 7px;
  background: var(--surface);
  box-shadow: var(--shadow-thumb);
  transition: transform .24s var(--ease-out);
}
.takeover-zoom:has([data-zoom="1"][aria-pressed="true"])::before { transform: translateX(100%); }
.takeover-zoom:has([data-zoom="2"][aria-pressed="true"])::before { transform: translateX(200%); }
.takeover-zoom:not(:has([aria-pressed="true"]))::before { opacity: 0; }
.takeover-zoom-opt {
  min-width: 48px;
  height: 28px;
  padding: 0 8px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--muted);
  font-size: 12.5px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  transition: color .18s ease;
}
.takeover-zoom-opt[aria-pressed="true"] { color: var(--text); }
.takeover-zoom-opt:focus-visible { outline: 2px solid var(--accent); outline-offset: -1px; }

.takeover-chip {
  min-height: 34px;
  padding: 0 11px;
  border-radius: 10px;
  font-size: 12.5px;
  font-weight: 500;
}
#takeover-pan-toggle[aria-pressed="true"],
[data-keys-toggle][aria-expanded="true"] {
  background: var(--accent-soft);
  color: var(--accent-text);
}
.takeover-fs-exit { display: none; }
.takeover-frame[data-fullscreen="true"] .takeover-fs-enter,
.takeover-frame:fullscreen .takeover-fs-enter { display: none; }
.takeover-frame[data-fullscreen="true"] .takeover-fs-exit,
.takeover-frame:fullscreen .takeover-fs-exit { display: block; }

.takeover-site-banner {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 14px;
  background: var(--warning-soft);
  color: var(--warning);
  border-bottom: 1px solid color-mix(in srgb, var(--warning) 20%, transparent);
  font-size: 13px;
  font-weight: 500;
  line-height: 1.35;
  overflow-wrap: anywhere;
}
.takeover-site-banner .icon { width: 16px; height: 16px; flex-shrink: 0; }

/* Stage & canvas */
.takeover-stage {
  position: relative;
  width: 100%;
  background: var(--fill);
  overflow: hidden;
  display: grid;
  place-items: center;
}
.takeover-stage[data-connection="connecting"] { min-height: 320px; }
.takeover-canvas {
  display: block;
  width: 100%;
  height: auto;
  touch-action: none;
  -webkit-touch-callout: none;
  -webkit-user-select: none;
  user-select: none;
  background: #141416;
}
.takeover-canvas[data-pan-mode="true"] { cursor: grab; }
.takeover-canvas[data-pan-mode="true"]:active { cursor: grabbing; }
.takeover-canvas:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }

/* Floating zero-layout-shift stage pills */
.takeover-zoom-pill {
  position: absolute;
  top: 12px;
  right: 12px;
  z-index: 4;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 32px;
  padding: 0 12px;
  border: 1px solid var(--glass-edge);
  border-radius: 999px;
  background: var(--glass);
  -webkit-backdrop-filter: blur(20px) saturate(180%);
  backdrop-filter: blur(20px) saturate(180%);
  box-shadow: inset 0 1px 0 var(--glass-highlight), var(--shadow-float);
  color: var(--text);
  font-size: 12.5px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  transition: transform .14s var(--ease-out), opacity .18s var(--ease-out);
}
.takeover-zoom-pill:active { transform: scale(.96); }

.takeover-stage-pills {
  position: absolute;
  left: 12px;
  right: 12px;
  bottom: 12px;
  z-index: 5;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  pointer-events: none;
}
.takeover-status-banner,
.takeover-toast {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  max-width: min(460px, 100%);
  padding: 8px 14px;
  border: 1px solid var(--glass-edge);
  border-radius: 999px;
  background: var(--glass);
  -webkit-backdrop-filter: blur(20px) saturate(180%);
  backdrop-filter: blur(20px) saturate(180%);
  box-shadow: inset 0 1px 0 var(--glass-highlight), var(--shadow-float);
  color: var(--text);
  font-size: 13px;
  font-weight: 500;
  line-height: 1.35;
  text-align: center;
  animation: takeover-pill-in .2s var(--ease-out) both;
}
.takeover-toast {
  background: color-mix(in srgb, var(--surface) 86%, var(--danger-soft));
  color: var(--danger);
  border-color: color-mix(in srgb, var(--danger) 24%, transparent);
}
@keyframes takeover-pill-in {
  from { opacity: 0; transform: translateY(6px) scale(.97); }
}

.takeover-connecting-label {
  position: absolute;
  inset: 0;
  z-index: 6;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 20px;
  background: var(--glass);
  -webkit-backdrop-filter: blur(18px) saturate(160%);
  backdrop-filter: blur(18px) saturate(160%);
  color: var(--text);
  font-size: 14px;
  font-weight: 500;
  pointer-events: none;
}
.takeover-pulse {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--accent);
  animation: takeover-pulse 1.4s ease-in-out infinite;
}
@keyframes takeover-pulse {
  0%, 100% { opacity: .35; transform: scale(.85); }
  50% { opacity: 1; transform: scale(1); }
}

.takeover-overlay {
  position: absolute;
  inset: 0;
  z-index: 7;
  display: grid;
  place-items: center;
  padding: 24px;
  background: var(--glass);
  -webkit-backdrop-filter: blur(16px) saturate(150%);
  backdrop-filter: blur(16px) saturate(150%);
}
.takeover-overlay-card {
  width: min(360px, 100%);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  padding: 24px;
  border-radius: 20px;
  background: var(--surface);
  box-shadow: var(--shadow-pop);
  text-align: center;
  animation: takeover-pill-in .22s var(--ease-out) both;
}
.takeover-overlay-card h2 {
  font: var(--t-card);
  letter-spacing: -.015em;
  text-wrap: balance;
}
.takeover-overlay-card p {
  color: var(--muted);
  font-size: 14px;
  line-height: 1.45;
  text-wrap: pretty;
}
.takeover-overlay-card .button { margin-top: 6px; width: 100%; }

/* On-demand text & keys drawer */
.takeover-input-dock {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  background: var(--surface);
  border-top: 1px solid var(--line);
  animation: takeover-pill-in .18s var(--ease-out) both;
}
.takeover-text-bar {
  display: flex;
  align-items: center;
  gap: 8px;
}
.takeover-text-bar input {
  flex: 1;
  min-width: 0;
  min-height: 40px;
  font-size: 15px;
  border-radius: 10px;
}
.takeover-text-bar .button { min-height: 40px; border-radius: 10px; }
.takeover-text-bar .icon-button { width: 38px; min-height: 38px; border-radius: 10px; }
.takeover-keys {
  display: flex;
  align-items: center;
  gap: 6px;
  overflow-x: auto;
  overscroll-behavior-x: contain;
  scroll-snap-type: x proximity;
  scrollbar-width: none;
  padding: 0 18px 2px 0;
  -webkit-mask-image: linear-gradient(to right, #000 0%, #000 calc(100% - 20px), transparent 100%);
  mask-image: linear-gradient(to right, #000 0%, #000 calc(100% - 20px), transparent 100%);
}
.takeover-keys::-webkit-scrollbar { display: none; }
.takeover-keys .button {
  flex: 0 0 auto;
  scroll-snap-align: start;
  min-height: 34px;
  min-width: 44px;
  padding: 0 12px;
  border-radius: 9px;
  font-size: 13px;
}

/* Native Fullscreen & Viewport Fullscreen fallback (desktop + iOS Safari) */
.takeover-frame:fullscreen,
.takeover-frame[data-fullscreen="true"] {
  position: fixed;
  inset: 0;
  z-index: 40;
  width: 100%;
  height: var(--vv-height, 100dvh);
  gap: 0;
  padding: env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left);
  background: var(--page);
}
.takeover-frame:fullscreen .takeover-head,
.takeover-frame[data-fullscreen="true"] .takeover-head {
  align-items: center;
  padding: 8px 16px;
  border-bottom: 1px solid var(--line);
  background: var(--surface);
}
.takeover-frame:fullscreen .takeover-head-lead .back-link,
.takeover-frame[data-fullscreen="true"] .takeover-head-lead .back-link { display: none; }
.takeover-frame:fullscreen .takeover-title,
.takeover-frame[data-fullscreen="true"] .takeover-title { font-size: 16px; }
.takeover-frame:fullscreen .takeover-window,
.takeover-frame[data-fullscreen="true"] .takeover-window {
  flex: 1;
  min-height: 0;
  border-radius: 0;
  box-shadow: none;
}
.takeover-frame:fullscreen .takeover-stage,
.takeover-frame[data-fullscreen="true"] .takeover-stage {
  flex: 1;
  min-height: 0;
  container-type: size;
  background: #0e0e10;
}
.takeover-frame:fullscreen .takeover-canvas,
.takeover-frame[data-fullscreen="true"] .takeover-canvas {
  width: min(100cqi, calc(100cqb * 1.6));
  max-width: 100%;
  max-height: 100%;
  height: auto;
}

@media (hover: hover) and (pointer: fine) {
  .takeover-zoom-opt:not([aria-pressed="true"]):hover { color: var(--text); }
  .takeover-zoom-pill:hover { background: var(--surface); }
}

@media (pointer: coarse) {
  .takeover-keys .button { min-height: 44px; min-width: 48px; border-radius: 12px; font-size: 14px; }
  .takeover-text-bar input { min-height: 46px; font-size: 16px; border-radius: 12px; }
  .takeover-text-bar .button { min-height: 46px; border-radius: 12px; }
}

/*
 * Mobile-first dedicated 100dvh app shell:
 * Slim top bar (back, domain pill, tabular timer, overflow sheet), maximized center canvas with pinch-to-zoom
 * & portrait zoom expansion, on-demand keyboard sheet, and a frosted thumb-zone bottom bar.
 */
@media (max-width: 719px) {
  .takeover-list .row-trailing .button-row { display: none; }

  body:has(main[data-view="takeover"]),
  body:has(main[data-view="errand-cockpit"]) {
    overflow: hidden;
    overscroll-behavior: none;
  }
  body:has(main[data-view="takeover"]) .shell,
  body:has(main[data-view="takeover"]) .shell-nav,
  body:has(main[data-view="errand-cockpit"]) .shell,
  body:has(main[data-view="errand-cockpit"]) .shell-nav { display: none; }
  main[data-view="takeover"],
  main[data-view="errand-cockpit"] {
    display: flex;
    flex-direction: column;
    max-width: none;
    width: 100%;
    height: var(--vv-height, 100dvh);
    padding: 0;
  }
  main[data-view="takeover"] > #outcome,
  main[data-view="errand-cockpit"] > #outcome {
    margin: 8px 12px 0;
    flex-shrink: 0;
  }
  #takeover-root,
  #cockpit-root {
    flex: 1;
    min-height: 0;
  }
  #cockpit-decision-banner,
  #cockpit-receipt-drawer {
    flex-shrink: 0;
    max-height: 35dvh;
    overflow-y: auto;
  }
  .takeover-frame {
    height: 100%;
    gap: 0;
    background: var(--page);
  }
  .takeover-window {
    order: 1;
    flex: 1;
    min-height: 0;
    border-radius: 0;
    box-shadow: none;
    background: var(--page);
  }
  .takeover-bar {
    padding: calc(env(safe-area-inset-top) + 6px) 8px 6px;
    min-height: calc(env(safe-area-inset-top) + 52px);
    gap: 6px;
  }
  .takeover-mobile-back { display: inline-flex; width: 40px; min-height: 40px; border-radius: 12px; }
  .takeover-mobile-meta { display: flex; align-items: center; gap: 4px; flex-shrink: 0; }
  .takeover-mobile-meta .badge { height: 26px; padding-inline: 9px; font-size: 12px; }
  .takeover-mobile-meta .icon-button { width: 40px; min-height: 40px; border-radius: 12px; }
  .takeover-nav,
  .takeover-bar-tools { display: none; }
  .takeover-omnibox {
    height: 36px;
    padding: 0 10px;
    border-radius: 12px;
  }
  .takeover-host { max-width: 100%; font-size: 13px; }
  .takeover-path { display: none; }

  .takeover-stage {
    flex: 1;
    min-height: 0;
    container-type: size;
    background: var(--fill);
  }
  .takeover-stage[data-connection="connecting"] { min-height: 0; }
  .takeover-canvas {
    width: min(100cqi, calc(100cqb * 1.6));
    max-width: 100%;
    max-height: 100%;
    height: auto;
    box-shadow: 0 2px 14px rgba(0, 0, 0, .08);
  }
  .takeover-stage[data-zoomed="true"] .takeover-canvas {
    width: 100%;
    height: 100%;
    box-shadow: none;
  }

  /* Bottom thumb dock: frosted glass matching the phone shell capsule */
  .takeover-head {
    order: 2;
    align-items: center;
    padding: 10px 12px max(12px, env(safe-area-inset-bottom));
    gap: 8px;
    border-top: 1px solid var(--glass-edge);
    background: var(--glass);
    -webkit-backdrop-filter: blur(24px) saturate(180%);
    backdrop-filter: blur(24px) saturate(180%);
    box-shadow: inset 0 1px 0 var(--glass-highlight);
  }
  .takeover-head-lead,
  .takeover-head-actions .takeover-desktop-cancel,
  .takeover-head-actions .takeover-desktop-actions { display: none; }
  .takeover-mobile-dock-tools {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
  }
  .takeover-mobile-dock-tools .icon-button {
    width: 48px;
    min-height: 48px;
    border-radius: 14px;
    background: var(--fill-strong);
    color: var(--text);
  }
  .takeover-head-actions {
    flex: 1;
    min-width: 0;
  }
  .takeover-head-actions form {
    flex: 1;
    display: flex;
  }
  .takeover-head-actions .button {
    width: 100%;
    min-height: 48px;
    border-radius: 14px;
    font-size: 16px;
  }
  .takeover-input-dock {
    padding: 10px 12px;
    background: var(--glass);
    -webkit-backdrop-filter: blur(24px) saturate(180%);
    backdrop-filter: blur(24px) saturate(180%);
  }

  /* In mobile expanded fullscreen, collapse the top bar into a minimal floating corner pill */
  .takeover-frame[data-fullscreen="true"] {
    padding: 0;
  }
  .takeover-frame[data-fullscreen="true"] .takeover-bar { display: none; }
  .takeover-frame[data-fullscreen="true"] .takeover-head {
    border-top: 1px solid var(--glass-edge);
  }
}

@media (prefers-reduced-transparency: reduce) {
  .takeover-zoom-pill,
  .takeover-status-banner,
  .takeover-toast,
  .takeover-connecting-label,
  .takeover-overlay,
  .takeover-head,
  .takeover-input-dock {
    background: var(--surface);
    -webkit-backdrop-filter: none;
    backdrop-filter: none;
  }
}
@supports not ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px))) {
  .takeover-zoom-pill,
  .takeover-status-banner,
  .takeover-toast,
  .takeover-connecting-label,
  .takeover-overlay,
  .takeover-head,
  .takeover-input-dock {
    background: var(--surface);
  }
}
@media (prefers-reduced-motion: reduce) {
  .takeover-pulse,
  .takeover-status-banner,
  .takeover-toast,
  .takeover-overlay-card,
  .takeover-input-dock { animation: none; }
  .takeover-zoom::before { transition: none; }
}

.cockpit-section-title {
  margin: 22px 0 10px;
  font: 600 13px/1.2 var(--font);
  letter-spacing: .04em;
  text-transform: uppercase;
  color: var(--muted);
}
.cockpit-tabs {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  overflow-x: auto;
  background: var(--fill);
  border-bottom: 1px solid var(--line);
}
.cockpit-tab {
  min-height: 30px;
  padding: 0 12px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--surface);
  color: var(--muted);
  font-size: 12.5px;
  font-weight: 500;
  white-space: nowrap;
}
.cockpit-tab[aria-selected="true"] {
  border-color: var(--accent);
  color: var(--text);
  background: var(--accent-soft);
}
.cockpit-decision {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px 14px;
  border-bottom: 1px solid var(--line);
  background: var(--accent-soft);
}
.cockpit-decision-options {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.cockpit-decision-custom {
  display: flex;
  gap: 8px;
}
.cockpit-decision-custom input,
.cockpit-textarea {
  flex: 1;
  min-width: 0;
  font-size: 16px;
  line-height: 1.35;
  padding: 8px 12px;
  border-radius: 10px;
  border: 1px solid var(--line);
  background: var(--surface);
  color: var(--text);
}
.cockpit-textarea {
  min-height: 44px;
  max-height: 96px;
  resize: none;
}
.cockpit-modal {
  position: fixed;
  inset: 0;
  z-index: 40;
  display: grid;
  place-items: center;
  padding: 16px;
  background: rgba(0, 0, 0, .48);
}
.cockpit-modal[hidden] { display: none; }
.cockpit-modal-card {
  width: min(440px, 100%);
  max-height: 85dvh;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 18px;
  border-radius: 16px;
  background: var(--surface);
  box-shadow: var(--shadow-float);
}
.cockpit-modal-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 8px;
}
.cockpit-select-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 45dvh;
  overflow-y: auto;
}
.cockpit-select-option {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 12px;
  border-radius: 10px;
  background: var(--fill);
  font-size: 15px;
}
.cockpit-note {
  padding: 8px 12px;
  font-size: 12.5px;
  color: var(--muted);
  border-top: 1px solid var(--line);
}
.cockpit-receipt-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px;
  border: 1px solid var(--line);
  border-radius: 14px;
  background: var(--surface);
}
.cockpit-receipt-frame {
  width: 100%;
  min-height: 280px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: #ffffff;
}
`;

function endedCopy(
  status: ChallengeStopStatus,
  site: string,
  assistant: AssistantCopy,
): {
  readonly title: string;
  readonly detail: string;
  readonly badge: string;
  readonly tone: BadgeTone;
} {
  const prettySite = displaySite(site);
  switch (status) {
    case 'handed_back':
      return {
        title: assistant.named ? `Back with ${assistant.subject}` : 'Handed back',
        detail: `${assistant.subject} picked up where you left off on ${prettySite}.`,
        badge: 'Handed back',
        tone: 'success',
      };
    case 'expired':
      return {
        title: 'Time’s up',
        detail: `The 10-minute window ended. ${assistant.subject} checked whether ${prettySite} moved on.`,
        badge: 'Timed out',
        tone: 'warning',
      };
    case 'cancelled':
      return {
        title: 'Check cancelled',
        detail: `${assistant.subject} stopped waiting on ${prettySite}.`,
        badge: 'Cancelled',
        tone: 'neutral',
      };
    case 'withdrawn':
      return {
        title: 'Task cancelled',
        detail: 'This task ended before the check finished.',
        badge: 'Cancelled',
        tone: 'neutral',
      };
    case 'disconnected':
      return {
        title: 'Tab closed',
        detail: 'The browser tab closed before the check finished.',
        badge: 'Closed',
        tone: 'warning',
      };
    default:
      return {
        title: 'Check closed',
        detail: 'This security check is no longer open.',
        badge: 'Closed',
        tone: 'neutral',
      };
  }
}

function renderCancelConfirmAttributes(site: string, assistant: AssistantCopy): string {
  const prettySite = displaySite(site);
  return `data-confirm-title="${escapeHtml(`Cancel check on ${prettySite}?`)}" data-confirm-action="Cancel check" data-confirm-message="${escapeHtml(`${assistant.subject} will stop waiting on ${prettySite}.`)}"`;
}

function contextBadgeLabel(context: BrowserIdentityContext): string {
  switch (context) {
    case 'principal':
      return 'Principal';
    case 'assistant':
      return 'Assistant';
    case 'guest':
      return 'Guest';
  }
}

function renderReceiptForwardForm(
  href: string,
  selectId: string,
  principalEmails: readonly string[],
  multiEmailButtonLabel: string,
): string {
  const statusSpan = '<span class="row-sub" data-forward-status role="status" aria-live="polite"></span>';
  if (principalEmails.length > 1) {
    const opts = principalEmails
      .map((email) => `<option value="${escapeHtml(email)}">${escapeHtml(email)}</option>`)
      .join('');
    return `<form method="post" action="${escapeHtml(href)}" data-json-form="forward" class="cockpit-decision-custom"><label class="sr-only" for="${escapeHtml(selectId)}">Forward to email</label><select id="${escapeHtml(selectId)}" name="to">${opts}</select><button class="button button-secondary" type="submit">${escapeHtml(multiEmailButtonLabel)}</button>${statusSpan}</form>`;
  }
  return `<form method="post" action="${escapeHtml(href)}" data-json-form="forward"><button class="button button-secondary" type="submit">Forward to my email</button>${statusSpan}</form>`;
}

function renderReceiptList(
  receipts: readonly ReceiptSummaryViewData[],
  principalEmails: readonly string[] = [],
): string {
  if (receipts.length === 0) return '';
  const cards = receipts.map((receipt) => {
    const linkButtons = receipt.links
      .map(
        (link) =>
          `<a class="button button-primary" href="${escapeHtml(link.href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(link.label)} (${escapeHtml(link.domain)})</a>`,
      )
      .join('');
    const fileButtons = receipt.attachments
      .map(
        (att) =>
          `<a class="button button-secondary" href="${escapeHtml(att.href)}" download>${escapeHtml(att.name)}</a>`,
      )
      .join('');
    const forwardControl = receipt.forwardHref
      ? renderReceiptForwardForm(receipt.forwardHref, `fwd-${receipt.id}`, principalEmails, 'Forward to my email')
      : '';
    const previewIframe = receipt.previewHref
      ? `<iframe class="cockpit-receipt-frame" sandbox="" src="${escapeHtml(receipt.previewHref)}" title="${escapeHtml(`Email preview: ${receipt.subject}`)}"></iframe>`
      : '';
    return `<article class="cockpit-receipt-card"><div><strong>${escapeHtml(receipt.subject)}</strong> <span class="badge badge-plain">${escapeHtml(receipt.senderDomain)}</span></div>${receipt.receivedLabel ? `<div class="row-sub">${escapeHtml(receipt.receivedLabel)}</div>` : ''}${linkButtons || fileButtons ? `<div class="cockpit-decision-options">${linkButtons}${fileButtons}</div>` : ''}${previewIframe}${forwardControl}</article>`;
  });
  return `<details id="cockpit-receipt-drawer" open><summary class="cockpit-section-title">Receipts &amp; tickets (${receipts.length})</summary><div class="takeover-frame">${cards.join('')}</div></details>`;
}

function renderErrandRows(rows: readonly ErrandIndexRow[], label: string): string {
  if (rows.length === 0) return '';
  const items = rows.map((row) => {
    const subParts = [contextBadgeLabel(row.identityContext), row.statusLabel, row.detail].filter(Boolean);
    if (row.receiptCount > 0) {
      subParts.push(row.receiptCount === 1 ? '1 receipt' : `${row.receiptCount} receipts`);
    }
    const openBtn = renderButton({
      label: row.urgent ? 'Review' : 'Open',
      variant: row.urgent ? 'primary' : 'secondary',
      size: 'row',
      href: row.href,
      ariaLabel: `Open ${row.title}`,
    });
    return renderRow({
      title: row.title,
      sub: subParts.join(' · '),
      lead: renderAppIcon({ name: displaySite(row.site) || row.title, size: 40 }),
      href: row.href,
      trailing: `<span class="row-trailing">${openBtn}</span>`,
    });
  });
  return `<h2 class="cockpit-section-title">${escapeHtml(label)}</h2><div class="takeover-list">${renderStack(items, label)}</div>`;
}

function renderWatchRows(rows: readonly WatchIndexRow[]): string {
  if (rows.length === 0) return '';
  const items = rows.map((row) => {
    const sub = [row.statusLabel ?? row.status, row.boundsLabel, row.nextCheckLabel].filter(Boolean).join(' · ');
    return renderRow({
      title: row.title,
      sub,
      lead: renderAppIcon({ name: displaySite(row.site) || row.title, size: 40 }),
      href: row.href,
      trailing: `<span class="row-trailing">${renderButton({ label: 'View', variant: 'secondary', size: 'row', href: row.href })}</span>`,
    });
  });
  return `<h2 class="cockpit-section-title">Watches</h2><div class="takeover-list">${renderStack(items, 'Availability watches')}</div>`;
}

function renderUnmatchedReceiptRows(
  rows: readonly UnmatchedReceiptIndexRow[],
  principalEmails: readonly string[] = [],
): string {
  if (rows.length === 0) return '';
  const items = rows.map((row) => {
    const subParts = [displaySite(row.senderDomain), row.receivedLabel, row.forwarded ? 'Forwarded' : ''].filter(
      Boolean,
    );
    const forwardForm = renderReceiptForwardForm(
      row.forwardHref,
      `unmatched-fwd-${row.id}`,
      principalEmails,
      'Forward',
    );
    return renderRow({
      title: row.subject,
      sub: subParts.join(' · '),
      lead: renderAppIcon({ name: displaySite(row.senderDomain) || row.subject, size: 40 }),
      trailing: `<span class="row-trailing">${forwardForm}</span>`,
    });
  });
  return `<h2 class="cockpit-section-title">Recovered automated mail (30 days)</h2><div class="takeover-list">${renderStack(items, 'Unmatched automated mail recovery')}</div>`;
}

function renderList(
  active: readonly ActiveTakeoverRow[],
  assistant: AssistantCopy,
  sections?: ErrandIndexSections,
): string {
  const heading = renderPageHeader({ title: 'Browser' });
  const hasErrands =
    sections !== undefined &&
    (sections.needsYou.length > 0 ||
      sections.active.length > 0 ||
      sections.watches.length > 0 ||
      sections.recentCompleted.length > 0 ||
      (sections.unmatchedReceipts?.length ?? 0) > 0);

  if (active.length === 0 && !hasErrands) {
    return `${heading}${renderEmptyState('No checks right now', 'globe')}`;
  }

  let body = heading;
  if (sections) {
    body += renderErrandRows(sections.needsYou, 'Needs you');
    body += renderErrandRows(sections.active, 'Active');
    body += renderWatchRows(sections.watches);
  }
  if (active.length > 0) {
    const rows = active.map((row, index) => {
      const prettySite = displaySite(row.site);
      const href = `/browser/${encodeURIComponent(row.takeoverId)}`;
      const timing =
        row.remainingLabel && row.expiresLabel
          ? `${row.remainingLabel} · until ${row.expiresLabel}`
          : row.remainingLabel || (row.expiresLabel ? `Until ${row.expiresLabel}` : 'Waiting');
      const openButton = renderButton({
        label: row.live ? 'Open' : 'Status',
        variant: row.live ? 'primary' : 'secondary',
        size: 'row',
        href,
        ariaLabel: `${row.live ? 'Open' : 'View status for'} ${prettySite}`,
      });
      const cancelMenuItem = `<form method="post" action="${escapeHtml(href)}/cancel" data-send ${renderCancelConfirmAttributes(row.site, assistant)}><input type="hidden" name="from" value="list"><button type="submit" role="menuitem" tabindex="-1" data-danger>Cancel check</button></form>`;
      const menu = renderMenu(`takeover-row-menu-${index}`, `Options for ${prettySite}`, [cancelMenuItem], prettySite);
      return renderRow({
        title: prettySite,
        sub: timing,
        lead: renderAppIcon({ name: prettySite, size: 40 }),
        href,
        trailing: `<span class="row-trailing">${openButton}${menu}</span>`,
      });
    });
    body += `<div class="takeover-list">${renderStack(rows, 'Active security checks')}</div>`;
  }
  if (sections) {
    body += renderErrandRows(sections.recentCompleted, 'Recent completed');
    body += renderUnmatchedReceiptRows(sections.unmatchedReceipts ?? [], sections.principalEmails ?? []);
  }
  return body;
}

function renderErrandCockpit(item: ErrandCockpitViewData): string {
  const safeId = encodeURIComponent(item.errandId);
  const wsPath = `/browser/${safeId}/ws`;
  const initialRole = item.controller === 'principal' ? 'control' : 'watch';
  const prettySite = displaySite(item.site) || item.title;
  const fullscreenIcons = `${icon('expand', 'takeover-fs-enter')}${icon('compress', 'takeover-fs-exit')}`;
  const decision = item.openDecision;
  const decisionOptionButtons = (decision?.options ?? [])
    .map(
      (opt) =>
        `<button class="button button-secondary" type="button" data-decision-value="${escapeHtml(opt.value)}">${escapeHtml(opt.label)}</button>`,
    )
    .join('');

  const openPrincipalAction =
    item.identityContext !== 'principal'
      ? `<button id="cockpit-open-principal-btn" class="button button-secondary takeover-chip" type="button">Open in a new Principal errand</button>`
      : '';

  return `<section id="cockpit-root" data-errand-id="${escapeHtml(item.errandId)}" data-controller="${escapeHtml(item.controller)}" data-control-epoch="${String(item.controlEpoch)}" data-initial-role="${initialRole}" data-private-mode="${item.privateMode ? 'true' : 'false'}" data-ws-path="${escapeHtml(wsPath)}" data-current-url="${escapeHtml(item.currentUrl)}" data-open-decision-id="${escapeHtml(decision?.id ?? '')}" data-pending-payment-amount="${escapeHtml(item.pendingPaymentAmount ?? '')}">
    <div id="takeover-frame" class="takeover-frame" data-connection="connecting" data-fullscreen="false" data-role="${initialRole}">
      <div class="takeover-head">
        <div class="takeover-head-lead">
          ${renderBackLink('/browser', 'Browser')}
          <div class="takeover-title-row">
            ${renderAppIcon({ name: prettySite, size: 32 })}
            <h1 class="takeover-title">${escapeHtml(item.title)}</h1>
            <span class="badge badge-plain">${escapeHtml(contextBadgeLabel(item.identityContext))}</span>
            <span id="cockpit-mode-badge" class="badge badge-accent badge-plain">${initialRole === 'control' ? 'In your control' : 'Watching live'}</span>
          </div>
        </div>
        <div class="takeover-mobile-dock-tools">
          <button class="button icon-button" type="button" data-keys-toggle aria-label="Keyboard" aria-expanded="false" aria-controls="takeover-input-dock">${icon('keyboard')}</button>
          <button id="cockpit-actions-toggle" class="button icon-button" type="button" data-actions-toggle aria-label="Session actions">${icon('more')}</button>
        </div>
        <div class="takeover-head-actions">
          ${openPrincipalAction}
          <button id="cockpit-actions-toggle-desktop" class="button button-secondary takeover-chip takeover-desktop-actions" type="button" data-actions-toggle>Session actions</button>
          <button id="cockpit-primary-action" class="button button-primary" type="button" data-action="${initialRole === 'control' ? 'continue' : 'claim'}">${initialRole === 'control' ? 'Continue from here' : 'Take control'}</button>
        </div>
      </div>

      <div class="takeover-window">
        <div class="takeover-bar">
          <a class="button icon-button takeover-mobile-back" href="/browser" data-navigation aria-label="Back to Browser">${icon('chevron-back')}</a>
          <div class="takeover-nav">
            <button id="takeover-back" class="button icon-button" type="button" disabled aria-label="Page back" title="Back">${icon('back')}</button>
            <button id="takeover-reload" class="button icon-button" type="button" aria-label="Reload page" title="Reload">${icon('reload')}</button>
          </div>
          <div id="takeover-omnibox" class="takeover-omnibox" aria-label="Current page address">
            <span class="takeover-live-dot" aria-hidden="true"></span>
            <span id="takeover-host" class="takeover-host">${escapeHtml(item.host || prettySite)}</span>
            <span id="takeover-path" class="takeover-path">${escapeHtml(item.path)}</span>
          </div>
          <div class="takeover-bar-tools">
            <div class="takeover-zoom" role="group" aria-label="Zoom">
              <button class="takeover-zoom-opt" type="button" data-zoom="fit" aria-pressed="true">Fit</button>
              <button class="takeover-zoom-opt" type="button" data-zoom="1" aria-pressed="false">100%</button>
              <button class="takeover-zoom-opt" type="button" data-zoom="2" aria-pressed="false">200%</button>
            </div>
            <button id="takeover-pan-toggle" class="button button-secondary takeover-chip" type="button" aria-pressed="false" hidden>Pan</button>
            <button id="takeover-keys-toggle" class="button icon-button" type="button" data-keys-toggle aria-label="Text and keys" aria-expanded="false" aria-controls="takeover-input-dock">${icon('keyboard')}</button>
            <button id="takeover-fullscreen" class="button icon-button" type="button" data-fullscreen-toggle aria-label="Full screen" aria-pressed="false">${fullscreenIcons}</button>
          </div>
        </div>

        <div id="cockpit-tab-strip" class="cockpit-tabs" role="tablist" aria-label="Open tabs" hidden></div>

        <div id="cockpit-decision-banner" class="cockpit-decision" role="region" aria-label="Decision needed"${decision ? '' : ' hidden'}>
          <div><strong id="cockpit-decision-title">${escapeHtml(decision?.title ?? 'Decision needed')}</strong></div>
          <div id="cockpit-decision-summary">${escapeHtml(decision?.question ?? '')}</div>
          <div id="cockpit-decision-options" class="cockpit-decision-options">${decisionOptionButtons}</div>
          <form id="cockpit-decision-form" class="cockpit-decision-custom">
            <label class="sr-only" for="cockpit-decision-custom">Custom answer</label>
            <input id="cockpit-decision-custom" type="text" maxlength="500" placeholder="Or type another instruction…">
            <button class="button button-primary" type="submit">Send</button>
          </form>
        </div>

        <div id="takeover-stage" class="takeover-stage" data-connection="connecting" data-zoom="fit" data-zoomed="false">
          <canvas id="takeover-canvas" class="takeover-canvas" width="1280" height="800" tabindex="0" role="${initialRole === 'control' ? 'application' : 'img'}" aria-label="${initialRole === 'control' ? 'Interactive browser session in your control. Press Shift+Escape to leave the browser canvas.' : 'Live read-only view of the browser session. Select Take control to interact. Press Shift+Escape to leave the browser canvas.'}"></canvas>
          <button id="takeover-zoom-pill" class="takeover-zoom-pill" type="button" hidden>Reset zoom</button>
          <div class="takeover-stage-pills">
            <div id="takeover-status-banner" class="takeover-status-banner" role="status" hidden><span id="takeover-status-banner-text"></span></div>
            <div id="takeover-toast" class="takeover-toast" role="status" hidden></div>
          </div>
          <div id="takeover-connecting-label" class="takeover-connecting-label"><span class="takeover-pulse" aria-hidden="true"></span><span>Connecting to ${escapeHtml(prettySite)}…</span></div>
          <div id="takeover-overlay" class="takeover-overlay" role="alert" hidden>
            <div class="takeover-overlay-card">
              <h2 id="takeover-overlay-title"></h2>
              <p id="takeover-overlay-message"></p>
              <button id="takeover-overlay-action" class="button button-primary" type="button"></button>
            </div>
          </div>
        </div>

        <div id="takeover-input-dock" class="takeover-input-dock" hidden>
          <form id="takeover-text-form" class="takeover-text-bar">
            <label class="sr-only" for="takeover-text-input">Type or paste text into the browser page</label>
            <textarea id="takeover-text-input" class="cockpit-textarea" rows="1" maxlength="512" placeholder="Type or paste text to send…" autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false"></textarea>
            <button id="takeover-text-send" class="button button-primary" type="submit">Send</button>
            <button id="takeover-keys-close" class="button icon-button" type="button" aria-label="Close keyboard">${icon('close')}</button>
          </form>
          <div class="takeover-keys" role="group" aria-label="Keys and editing commands">
            <button class="button button-secondary" type="button" data-special-key="Enter">Enter</button>
            <button class="button button-secondary" type="button" data-special-key="Backspace">Backspace</button>
            <button class="button button-secondary" type="button" data-special-key="Tab">Tab</button>
            <button class="button button-secondary" type="button" data-special-key="Escape">Esc</button>
            <button class="button button-secondary" type="button" data-edit-command="selectAll">Select all</button>
            <button class="button button-secondary" type="button" data-edit-command="deleteWordBackward">Delete word</button>
            <button class="button button-secondary" type="button" data-edit-command="undo">Undo</button>
            <button class="button button-secondary" type="button" data-edit-command="redo">Redo</button>
          </div>
        </div>

        <p class="cockpit-note">Passkeys (WebAuthn) and Apple Pay are unavailable in remote Chrome — use card, password, bank transfer, or email sign-in instead.</p>
      </div>

      ${renderReceiptList(item.receipts, item.principalEmails)}
    </div>

    <div id="cockpit-actions-sheet" class="cockpit-modal" role="dialog" aria-modal="true" aria-label="Handback and session actions" hidden>
      <div class="cockpit-modal-card">
        <h2>Session actions</h2>
        <button id="cockpit-mobile-back" class="button button-secondary" type="button" data-mobile-back disabled>Page back</button>
        <button id="cockpit-mobile-reload" class="button button-secondary" type="button" data-mobile-reload>Reload page</button>
        <button id="cockpit-finished-btn" class="button button-primary" type="button">I finished</button>
        <button id="cockpit-keep-paused-btn" class="button button-secondary" type="button">Keep paused (2h)</button>
        <button id="cockpit-cancel-btn" class="button button-quiet" type="button">Cancel errand</button>
        <div class="cockpit-modal-actions">
          <button id="cockpit-actions-close" class="button button-secondary" type="button">Close</button>
        </div>
      </div>
    </div>

    <div id="cockpit-finish-modal" class="cockpit-modal" role="dialog" aria-modal="true" aria-label="Confirm errand finished" hidden>
      <div class="cockpit-modal-card">
        <h2>Finish and close this browser errand?</h2>
        <p>This closes the open browser tabs and marks the errand complete.</p>
        <div class="cockpit-modal-actions">
          <button id="cockpit-finish-back" class="button button-secondary" type="button">Back</button>
          <button id="cockpit-finish-confirm" class="button button-primary" type="button">Yes, I finished</button>
        </div>
      </div>
    </div>

    <div id="cockpit-payment-modal" class="cockpit-modal" role="dialog" aria-modal="true" aria-label="Pending Link payment" hidden>
      <div class="cockpit-modal-card">
        <h2>Pending Link payment</h2>
        <p id="cockpit-payment-message"></p>
        <div class="cockpit-modal-actions">
          <button id="cockpit-payment-keep" class="button button-secondary" type="button">Keep Link payment</button>
          <button id="cockpit-payment-cancel-confirm" class="button button-primary" type="button">Cancel Link payment &amp; take control</button>
        </div>
      </div>
    </div>

    <div id="cockpit-dialog-modal" class="cockpit-modal" role="dialog" aria-modal="true" aria-label="Website dialog" hidden>
      <div class="cockpit-modal-card">
        <h2 id="cockpit-dialog-title">Website dialog</h2>
        <p id="cockpit-dialog-message"></p>
        <div id="cockpit-dialog-prompt-wrap" hidden>
          <input id="cockpit-dialog-prompt-input" class="cockpit-textarea" type="text" maxlength="512">
        </div>
        <div class="cockpit-modal-actions">
          <button id="cockpit-dialog-dismiss" class="button button-secondary" type="button">Cancel</button>
          <button id="cockpit-dialog-accept" class="button button-primary" type="button">OK</button>
        </div>
      </div>
    </div>

    <div id="cockpit-file-modal" class="cockpit-modal" role="dialog" aria-modal="true" aria-label="Choose file to upload" hidden>
      <form id="cockpit-file-form" class="cockpit-modal-card" enctype="multipart/form-data">
        <h2>Choose file to upload</h2>
        <p>Selected files are uploaded directly to this page (up to 25 MB).</p>
        <input id="cockpit-file-input" type="file" required>
        <div class="cockpit-modal-actions">
          <button id="cockpit-file-cancel" class="button button-secondary" type="button">Cancel</button>
          <button class="button button-primary" type="submit">Upload</button>
        </div>
      </form>
    </div>

    <div id="cockpit-select-modal" class="cockpit-modal" role="dialog" aria-modal="true" aria-label="Choose option" hidden>
      <div class="cockpit-modal-card">
        <h2>Choose option</h2>
        <div id="cockpit-select-list" class="cockpit-select-list"></div>
        <div class="cockpit-modal-actions">
          <button id="cockpit-select-cancel" class="button button-secondary" type="button">Cancel</button>
          <button id="cockpit-select-confirm" class="button button-primary" type="button" hidden>Done</button>
        </div>
      </div>
    </div>
  </section>`;
}

function renderErrandStatic(item: ErrandStaticViewData): string {
  const safeId = encodeURIComponent(item.errandId);
  const baseHref = `/browser/${safeId}`;
  let badgeLabel = 'Completed';
  let tone: BadgeTone = 'success';
  if (item.controller === 'cancelled') {
    badgeLabel = 'Cancelled';
    tone = 'neutral';
  } else if (item.controller === 'principal_paused') {
    badgeLabel = 'Paused';
    tone = 'warning';
  } else if (item.controller === 'principal_frozen') {
    badgeLabel = 'Control paused';
    tone = 'warning';
  } else if (item.controller === 'principal_interrupted') {
    badgeLabel = 'Interrupted';
    tone = 'warning';
  } else if (item.watch) {
    badgeLabel =
      item.watch.status === 'armed'
        ? 'Watching'
        : item.watch.status === 'blocked' && item.watch.pausedByPrincipal
          ? 'Paused'
          : item.watch.status === 'blocked'
            ? 'Blocked'
            : item.watch.status;
    tone = item.watch.status === 'armed' ? 'accent' : 'neutral';
  }

  const pairs: KeyValue[] = [
    { label: 'Context', value: contextBadgeLabel(item.identityContext) },
    ...(item.site ? [{ label: 'Site', value: displaySite(item.site) }] : []),
    ...(item.currentUrl ? [{ label: 'Last page', value: item.currentUrl }] : []),
    ...(item.outcomeSummary ? [{ label: 'Summary', value: item.outcomeSummary }] : []),
    ...(item.holdRemainingLabel
      ? [
          {
            label: 'Hold window',
            value: `${item.holdRemainingLabel}${item.holdExpiresLabel ? ` (until ${item.holdExpiresLabel})` : ''}`,
          },
        ]
      : []),
    ...(item.watch
      ? [
          ...(item.watch.boundsLabel ? [{ label: 'Watch bounds', value: item.watch.boundsLabel }] : []),
          ...(item.watch.nextCheckLabel ? [{ label: 'Next check', value: item.watch.nextCheckLabel }] : []),
          ...(item.watch.alertMessage ? [{ label: 'Alert', value: item.watch.alertMessage }] : []),
        ]
      : []),
    ...(item.updatedLabel ? [{ label: 'Updated', value: item.updatedLabel }] : []),
  ];

  const actions: string[] = [];
  if (item.controller === 'principal_frozen' || item.controller === 'principal_paused') {
    actions.push(
      `<form method="post" action="${escapeHtml(baseHref)}/resume" data-json-form="reload"><input type="hidden" name="epoch" value="${String(item.controlEpoch)}"><button class="button button-primary" type="submit">${item.controller === 'principal_frozen' ? 'Resume control' : 'Take control'}</button></form>`,
    );
    actions.push(
      `<form method="post" action="${escapeHtml(baseHref)}/handback" data-json-form="reload"><input type="hidden" name="epoch" value="${String(item.controlEpoch)}"><input type="hidden" name="mode" value="finished"><button class="button button-secondary" type="submit">I finished</button></form>`,
    );
    actions.push(
      `<form method="post" action="${escapeHtml(baseHref)}/handback" data-json-form="reload"><input type="hidden" name="epoch" value="${String(item.controlEpoch)}"><input type="hidden" name="mode" value="cancel"><button class="button button-quiet" type="submit">Cancel</button></form>`,
    );
  } else if (item.controller === 'principal_interrupted') {
    actions.push(
      `<form method="post" action="${escapeHtml(baseHref)}/handback" data-json-form="reload"><input type="hidden" name="epoch" value="${String(item.controlEpoch)}"><input type="hidden" name="mode" value="finished"><button class="button button-primary" type="submit">I finished</button></form>`,
    );
    actions.push(
      `<form method="post" action="${escapeHtml(baseHref)}/handback" data-json-form="reload"><input type="hidden" name="epoch" value="${String(item.controlEpoch)}"><input type="hidden" name="mode" value="cancel"><button class="button button-quiet" type="submit">Cancel</button></form>`,
    );
    if (item.currentUrl) {
      actions.push(
        `<form method="post" action="${escapeHtml(baseHref)}/open-principal" data-json-form="navigate"><input type="hidden" name="url" value="${escapeHtml(item.currentUrl)}"><button class="button button-secondary" type="submit">Open in a new Principal errand</button></form>`,
      );
    }
  } else if (item.watch) {
    const watchId = escapeHtml(item.watch.watchId);
    if (item.watch.status === 'armed') {
      actions.push(
        `<form method="post" action="${escapeHtml(baseHref)}/watch-action" data-json-form="reload"><input type="hidden" name="watchId" value="${watchId}"><input type="hidden" name="op" value="pause"><button class="button button-secondary" type="submit">Pause watch</button></form>`,
      );
    } else if (item.watch.status === 'blocked' && item.watch.pausedByPrincipal) {
      actions.push(
        `<form method="post" action="${escapeHtml(baseHref)}/watch-action" data-json-form="reload"><input type="hidden" name="watchId" value="${watchId}"><input type="hidden" name="op" value="rearm"><button class="button button-primary" type="submit">Rearm watch</button></form>`,
      );
    }
    actions.push(
      `<form method="post" action="${escapeHtml(baseHref)}/watch-action" data-json-form="reload"><input type="hidden" name="watchId" value="${watchId}"><input type="hidden" name="op" value="cancel"><button class="button button-quiet" type="submit">Cancel watch</button></form>`,
    );
  }
  actions.push(renderButton({ label: 'Back to Browser', variant: 'secondary', href: '/browser' }));

  const notice =
    item.controller === 'principal_interrupted'
      ? '<p class="cockpit-note">The host restarted while you were driving this checkout. Your assistant has not resumed automatically so nothing is submitted twice.</p>'
      : '';

  return `${renderBackLink('/browser', 'Browser')}${renderPageHeader({
    title: item.title,
    status: { label: badgeLabel, tone },
  })}${notice}${renderKeyValues(pairs, 'Errand details')}${renderReceiptList(item.receipts, item.principalEmails)}${renderActionBar(actions.join(''))}`;
}

function renderLiveTakeover(item: LiveTakeoverViewData, assistant: AssistantCopy): string {
  const prettySite = displaySite(item.site);
  const safeId = encodeURIComponent(item.takeoverId);
  const handBackAction = `/browser/${safeId}/hand-back`;
  const cancelAction = `/browser/${safeId}/cancel`;
  const wsPath = `/browser/${safeId}/ws`;
  const statusPath = `/browser/${safeId}/status`;
  const initialCountdown = item.remainingLabel || (item.expiresLabel ? `Until ${item.expiresLabel}` : '');
  const confirmAttrs = renderCancelConfirmAttributes(item.site, assistant);

  const mobileMenuItems = [
    `<button type="button" role="menuitem" tabindex="-1" data-mobile-back disabled>Page back</button>`,
    `<button type="button" role="menuitem" tabindex="-1" data-mobile-reload>Reload page</button>`,
    `<button type="button" role="menuitem" tabindex="-1" data-mobile-fullscreen>Full screen</button>`,
    `<form method="post" action="${escapeHtml(cancelAction)}" data-send ${confirmAttrs}><input type="hidden" name="from" value="detail"><button type="submit" role="menuitem" tabindex="-1" data-danger data-takeover-cancel>Cancel check</button></form>`,
  ];
  const mobileMenu = renderMenu('takeover-mobile-menu', 'Browser options', mobileMenuItems, prettySite);

  const handBackForm = `<form method="post" action="${escapeHtml(handBackAction)}" data-send>${renderButton({
    label: 'Hand back',
    variant: 'primary',
    pendingLabel: 'Handing back…',
    attributes: { id: 'takeover-hand-back' },
  })}</form>`;

  const desktopCancelForm = `<form class="takeover-desktop-cancel" method="post" action="${escapeHtml(cancelAction)}" data-send ${confirmAttrs}><input type="hidden" name="from" value="detail">${renderButton(
    {
      label: 'Cancel',
      variant: 'quiet',
      pendingLabel: 'Cancelling…',
      attributes: { id: 'takeover-cancel', 'data-takeover-cancel': true },
    },
  )}</form>`;

  const fullscreenIcons = `${icon('expand', 'takeover-fs-enter')}${icon('compress', 'takeover-fs-exit')}`;

  return `<section id="takeover-root" data-takeover-id="${escapeHtml(item.takeoverId)}" data-initial-site="${escapeHtml(item.site)}" data-initial-display-site="${escapeHtml(prettySite)}" data-initial-host="${escapeHtml(item.host)}" data-initial-path="${escapeHtml(item.path)}" data-expires-at="${escapeHtml(item.expiresAt)}" data-expires-label="${escapeHtml(item.expiresLabel)}" data-ws-path="${escapeHtml(wsPath)}" data-status-path="${escapeHtml(statusPath)}"><div id="takeover-frame" class="takeover-frame" data-connection="connecting" data-fullscreen="false"><div class="takeover-head"><div class="takeover-head-lead">${renderBackLink('/browser', 'Browser')}<div class="takeover-title-row">${renderAppIcon({ name: prettySite, size: 32 })}<h1 class="takeover-title">${escapeHtml(prettySite)}</h1><span id="takeover-countdown" class="badge badge-accent badge-plain takeover-timer" data-countdown>${escapeHtml(initialCountdown)}</span></div></div><div class="takeover-mobile-dock-tools"><button class="button icon-button" type="button" data-keys-toggle aria-label="Keyboard" aria-expanded="false" aria-controls="takeover-input-dock">${icon('keyboard')}</button><button class="button icon-button" type="button" data-fullscreen-toggle aria-label="Full screen" aria-pressed="false">${fullscreenIcons}</button></div><div class="takeover-head-actions">${desktopCancelForm}${handBackForm}</div></div><div class="takeover-window"><div class="takeover-bar"><a class="button icon-button takeover-mobile-back" href="/browser" data-navigation aria-label="Back to Browser">${icon('chevron-back')}</a><div class="takeover-nav"><button id="takeover-back" class="button icon-button" type="button" disabled aria-label="Page back" title="Back">${icon('back')}</button><button id="takeover-reload" class="button icon-button" type="button" aria-label="Reload page" title="Reload">${icon('reload')}</button></div><div id="takeover-omnibox" class="takeover-omnibox" aria-label="Current page address" data-site-changed="${item.siteChanged ? 'true' : 'false'}"><span class="takeover-live-dot" aria-hidden="true"></span><span id="takeover-host" class="takeover-host">${escapeHtml(item.host)}</span><span id="takeover-path" class="takeover-path">${escapeHtml(item.path)}</span></div><div class="takeover-bar-tools"><div class="takeover-zoom" role="group" aria-label="Zoom"><button class="takeover-zoom-opt" type="button" data-zoom="fit" aria-pressed="true">Fit</button><button class="takeover-zoom-opt" type="button" data-zoom="1" aria-pressed="false">100%</button><button class="takeover-zoom-opt" type="button" data-zoom="2" aria-pressed="false">200%</button></div><button id="takeover-pan-toggle" class="button button-secondary takeover-chip" type="button" aria-pressed="false" hidden>Pan</button><button id="takeover-keys-toggle" class="button icon-button" type="button" data-keys-toggle aria-label="Text and keys" aria-expanded="false" aria-controls="takeover-input-dock" title="Text and keys">${icon('keyboard')}</button><button id="takeover-fullscreen" class="button icon-button" type="button" data-fullscreen-toggle aria-label="Full screen" aria-pressed="false" title="Full screen">${fullscreenIcons}</button></div><div class="takeover-mobile-meta"><span id="takeover-countdown-mobile" class="badge badge-accent badge-plain takeover-timer" data-countdown>${escapeHtml(initialCountdown)}</span>${mobileMenu}</div></div><div id="takeover-site-banner" class="takeover-site-banner" role="status"${item.siteChanged ? '' : ' hidden'}>${icon('warning')}<span>Now on <strong id="takeover-site-banner-host">${escapeHtml(item.host)}</strong> · started on ${escapeHtml(prettySite)}</span></div><div id="takeover-stage" class="takeover-stage" data-connection="connecting" data-zoom="fit" data-zoomed="false"><canvas id="takeover-canvas" class="takeover-canvas" width="1280" height="800" tabindex="0" role="application" aria-label="${escapeHtml(`Live browser tab on ${prettySite}. Press Shift+Escape to jump to Hand back.`)}"></canvas><button id="takeover-zoom-pill" class="takeover-zoom-pill" type="button" hidden>Reset zoom</button><div class="takeover-stage-pills"><div id="takeover-status-banner" class="takeover-status-banner" role="status" hidden><span id="takeover-status-banner-text"></span></div><div id="takeover-toast" class="takeover-toast" role="status" hidden></div></div><div id="takeover-connecting-label" class="takeover-connecting-label"><span class="takeover-pulse" aria-hidden="true"></span><span>Opening ${escapeHtml(prettySite)}…</span></div><div id="takeover-overlay" class="takeover-overlay" role="alert" hidden><div class="takeover-overlay-card"><h2 id="takeover-overlay-title"></h2><p id="takeover-overlay-message"></p><button id="takeover-overlay-action" class="button button-primary" type="button"></button></div></div></div><div id="takeover-input-dock" class="takeover-input-dock" hidden><form id="takeover-text-form" class="takeover-text-bar"><label class="sr-only" for="takeover-text-input">Type text into the browser page</label><input id="takeover-text-input" type="text" maxlength="512" placeholder="Type text to send…" autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false" enterkeyhint="send"><button id="takeover-text-send" class="button button-primary" type="submit">Send</button><button id="takeover-keys-close" class="button icon-button" type="button" aria-label="Close keyboard">${icon('close')}</button></form><div class="takeover-keys" role="group" aria-label="Special keys"><button class="button button-secondary" type="button" data-special-key="Enter">Enter</button><button class="button button-secondary" type="button" data-special-key="Backspace">Backspace</button><button class="button button-secondary" type="button" data-special-key="Tab">Tab</button><button class="button button-secondary" type="button" data-special-key="Escape">Esc</button><button class="button button-secondary" type="button" data-special-key="ArrowUp">Up</button><button class="button button-secondary" type="button" data-special-key="ArrowDown">Down</button></div></div></div></div></section>`;
}

function renderEnded(item: EndedTakeoverViewData, assistant: AssistantCopy, outcome: string): string {
  const prettySite = displaySite(item.site);
  const copy = endedCopy(item.status, item.site, assistant);
  const pairs: KeyValue[] = [
    { label: 'Site', value: prettySite },
    ...(outcome !== copy.detail ? [{ label: 'Status', value: copy.detail }] : []),
    ...(item.endedLabel ? [{ label: 'Ended', value: item.endedLabel }] : []),
  ];
  return `${renderBackLink('/browser', 'Browser')}${renderPageHeader({
    title: copy.title,
    status: { label: copy.badge, tone: copy.tone },
  })}${renderKeyValues(pairs, 'Security check details')}${renderActionBar(
    renderButton({ label: 'Back to Browser', variant: 'secondary', href: '/browser' }),
  )}`;
}

function renderNotFound(): string {
  return `${renderBackLink('/browser', 'Browser')}${renderPageHeader({ title: 'Check not found' })}${renderEmptyState(
    'This check isn’t here anymore',
    'globe',
    renderButton({ label: 'Back to Browser', variant: 'secondary', href: '/browser' }),
  )}`;
}

export const BROWSER_JSON_FORMS_SCRIPT = String.raw`
  document.addEventListener('submit', async (event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement)) return;
    const mode = form.getAttribute('data-json-form');
    if (mode !== 'forward' && mode !== 'reload' && mode !== 'navigate') return;
    event.preventDefault();
    if (form.dataset.submitting === 'true') return;
    form.dataset.submitting = 'true';
    const submitter =
      event.submitter instanceof HTMLButtonElement
        ? event.submitter
        : form.querySelector('button[type="submit"]');
    const statusEl = form.querySelector('[data-forward-status]');
    const prevDisabled = submitter ? submitter.disabled : false;
    if (submitter) submitter.disabled = true;
    if (statusEl) statusEl.textContent = mode === 'forward' ? 'Forwarding…' : '';
    const payload = Object.fromEntries(new FormData(form));
    try {
      const res = await fetch(form.action, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        cache: 'no-store',
        body: JSON.stringify(payload),
      });
      const text = await res.text();
      let data = {};
      try {
        data = text ? JSON.parse(text) : {};
      } catch {
        data = {};
      }
      if (!res.ok || data.ok === false) {
        const errMsg =
          data && typeof data.error === 'string' && data.error
            ? data.error
            : 'That action could not be completed. Reload and try again.';
        if (statusEl) {
          statusEl.textContent = errMsg;
        } else if (typeof kit !== 'undefined' && typeof kit.message === 'function') {
          kit.message(errMsg, res.status >= 500 || res.status === 409);
        }
        if (typeof kit !== 'undefined' && typeof kit.announce === 'function') kit.announce(errMsg);
        return;
      }
      if (mode === 'forward') {
        const target = typeof data.to === 'string' && data.to ? data.to : 'your email';
        const omitted = Array.isArray(data.omittedAttachments) ? data.omittedAttachments.length : 0;
        const baseMsg = data.alreadyForwarded
          ? 'Already forwarded to ' + target + '.'
          : 'Forwarded to ' + target + '.';
        const msg =
          omitted > 0
            ? baseMsg + ' (' + String(omitted) + ' attachment' + (omitted === 1 ? '' : 's') + ' omitted.)'
            : baseMsg;
        if (statusEl) statusEl.textContent = msg;
        if (typeof kit !== 'undefined' && typeof kit.announce === 'function') kit.announce(msg);
      } else if (mode === 'navigate') {
        if (typeof data.href === 'string' && data.href.startsWith('/browser/')) {
          location.assign(data.href);
        } else {
          location.reload();
        }
      } else {
        location.reload();
      }
    } catch {
      const errMsg = 'Connection lost — reload the page to check whether the change went through.';
      if (statusEl) {
        statusEl.textContent = errMsg;
      } else if (typeof kit !== 'undefined' && typeof kit.message === 'function') {
        kit.message(errMsg, true);
      }
      if (typeof kit !== 'undefined' && typeof kit.announce === 'function') kit.announce(errMsg);
    } finally {
      delete form.dataset.submitting;
      if (submitter) submitter.disabled = prevDisabled;
    }
  });
`;

export function renderTakeoverPage(state: TakeoverPageState, shell: Shell, nonce: string): string {
  const assistant = assistantCopy(shell);
  let title: string;
  let content: string;
  let script: string | undefined;
  let noscript: string | undefined;
  let narrow = false;

  switch (state.view.kind) {
    case 'list':
      title = 'Browser';
      content = renderList(state.view.active, assistant, state.view.sections);
      script = BROWSER_JSON_FORMS_SCRIPT;
      noscript = 'Turn on JavaScript to open or cancel a browser errand.';
      break;
    case 'takeover':
      title = displaySite(state.view.item.site);
      content = renderLiveTakeover(state.view.item, assistant);
      script = TAKEOVER_PAGE_SCRIPT;
      noscript = 'Turn on JavaScript to view and interact with this tab.';
      break;
    case 'errand-cockpit':
      title = state.view.item.title || displaySite(state.view.item.site);
      content = renderErrandCockpit(state.view.item);
      script = `${ERRAND_COCKPIT_SCRIPT}\n${BROWSER_JSON_FORMS_SCRIPT}`;
      noscript = 'Turn on JavaScript to watch or control this browser errand.';
      break;
    case 'errand-static':
      title = state.view.item.title || displaySite(state.view.item.site);
      content = renderErrandStatic(state.view.item);
      script = BROWSER_JSON_FORMS_SCRIPT;
      narrow = true;
      break;
    case 'ended':
      title = endedCopy(state.view.item.status, state.view.item.site, assistant).title;
      content = renderEnded(state.view.item, assistant, state.outcome);
      narrow = true;
      break;
    case 'not-found':
      title = 'Check not found';
      content = renderNotFound();
      narrow = true;
      break;
  }

  return renderPrincipalPage(
    {
      shell,
      page: '/browser',
      title,
      view: state.view.kind,
      narrow,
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
