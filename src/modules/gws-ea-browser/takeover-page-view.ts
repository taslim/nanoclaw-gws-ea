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

main[data-view="takeover"] {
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
.takeover-guard-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.takeover-guard-chip .icon { width: 15px; height: 15px; flex-shrink: 0; }
#takeover-guard-toggle[aria-pressed="true"] {
  background: var(--warning-soft);
  color: var(--warning);
  border-color: color-mix(in srgb, var(--warning) 28%, transparent);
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

.takeover-guard-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 12px;
  padding: 8px 14px;
  background: var(--warning-soft);
  color: var(--warning);
  border-bottom: 1px solid color-mix(in srgb, var(--warning) 24%, transparent);
  font-size: 13px;
  line-height: 1.35;
}
.takeover-guard-banner-lead {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1 1 220px;
}
.takeover-guard-banner .icon { width: 16px; height: 16px; flex-shrink: 0; }

.takeover-blocked-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 12px;
  padding: 10px 14px;
  background: color-mix(in srgb, var(--surface) 88%, var(--danger-soft));
  color: var(--text);
  border-bottom: 1px solid color-mix(in srgb, var(--danger) 24%, transparent);
  font-size: 13px;
  line-height: 1.35;
}
.takeover-blocked-lead {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  min-width: 0;
  flex: 1 1 240px;
}
.takeover-blocked-lead .icon {
  width: 16px;
  height: 16px;
  margin-top: 2px;
  color: var(--danger);
  flex-shrink: 0;
}
.takeover-blocked-text {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}
.takeover-blocked-message {
  font-weight: 500;
  color: var(--danger);
}
.takeover-blocked-target {
  font: 500 12px/1.3 var(--mono);
  color: var(--muted);
  overflow-wrap: anywhere;
}
.takeover-blocked-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  flex-shrink: 0;
}
.takeover-banner-btn {
  min-height: 32px;
  padding: 0 11px;
  border-radius: 9px;
  font-size: 12.5px;
  font-weight: 500;
  white-space: nowrap;
}
.takeover-blocked-dismiss {
  width: 32px;
  min-height: 32px;
  border-radius: 9px;
}
.takeover-confirm-actions {
  display: flex;
  gap: 8px;
  width: 100%;
  margin-top: 6px;
}
.takeover-confirm-actions .button {
  flex: 1;
  margin-top: 0;
}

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
.takeover-toast[data-tone="info"] {
  background: var(--glass);
  color: var(--text);
  border-color: var(--glass-edge);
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

  body:has(main[data-view="takeover"]) {
    overflow: hidden;
    overscroll-behavior: none;
  }
  body:has(main[data-view="takeover"]) .shell,
  body:has(main[data-view="takeover"]) .shell-nav { display: none; }
  main[data-view="takeover"] {
    display: flex;
    flex-direction: column;
    max-width: none;
    width: 100%;
    height: var(--vv-height, 100dvh);
    padding: 0;
  }
  main[data-view="takeover"] > #outcome {
    margin: 8px 12px 0;
    flex-shrink: 0;
  }
  #takeover-root {
    flex: 1;
    min-height: 0;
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
  .takeover-head-actions .takeover-desktop-cancel { display: none; }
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

function renderList(active: readonly ActiveTakeoverRow[], assistant: AssistantCopy): string {
  const heading = renderPageHeader({ title: 'Browser' });
  if (active.length === 0) {
    return `${heading}${renderEmptyState('No checks right now', 'globe')}`;
  }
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
  return `${heading}<div class="takeover-list">${renderStack(rows, 'Active security checks')}</div>`;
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
    `<button type="button" role="menuitem" tabindex="-1" data-mobile-guard disabled>Full control…</button>`,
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

  return `<section id="takeover-root" data-takeover-id="${escapeHtml(item.takeoverId)}" data-initial-site="${escapeHtml(item.site)}" data-initial-display-site="${escapeHtml(prettySite)}" data-initial-host="${escapeHtml(item.host)}" data-initial-path="${escapeHtml(item.path)}" data-expires-at="${escapeHtml(item.expiresAt)}" data-expires-label="${escapeHtml(item.expiresLabel)}" data-ws-path="${escapeHtml(wsPath)}" data-status-path="${escapeHtml(statusPath)}"><div id="takeover-frame" class="takeover-frame" data-connection="connecting" data-fullscreen="false" data-guard-mode="guarded"><div class="takeover-head"><div class="takeover-head-lead">${renderBackLink('/browser', 'Browser')}<div class="takeover-title-row">${renderAppIcon({ name: prettySite, size: 32 })}<h1 class="takeover-title">${escapeHtml(prettySite)}</h1><span id="takeover-countdown" class="badge badge-accent badge-plain takeover-timer" data-countdown>${escapeHtml(initialCountdown)}</span></div></div><div class="takeover-mobile-dock-tools"><button class="button icon-button" type="button" data-keys-toggle aria-label="Keyboard" aria-expanded="false" aria-controls="takeover-input-dock">${icon('keyboard')}</button><button class="button icon-button" type="button" data-fullscreen-toggle aria-label="Full screen" aria-pressed="false">${fullscreenIcons}</button></div><div class="takeover-head-actions">${desktopCancelForm}${handBackForm}</div></div><div class="takeover-window"><div class="takeover-bar"><a class="button icon-button takeover-mobile-back" href="/browser" data-navigation aria-label="Back to Browser">${icon('chevron-back')}</a><div class="takeover-nav"><button id="takeover-back" class="button icon-button" type="button" disabled aria-label="Page back" title="Back">${icon('back')}</button><button id="takeover-reload" class="button icon-button" type="button" aria-label="Reload page" title="Reload">${icon('reload')}</button></div><div id="takeover-omnibox" class="takeover-omnibox" aria-label="Current page address" data-site-changed="${item.siteChanged ? 'true' : 'false'}"><span class="takeover-live-dot" aria-hidden="true"></span><span id="takeover-host" class="takeover-host">${escapeHtml(item.host)}</span><span id="takeover-path" class="takeover-path">${escapeHtml(item.path)}</span></div><div class="takeover-bar-tools"><button id="takeover-guard-toggle" class="button button-secondary takeover-chip takeover-guard-chip" type="button" disabled aria-pressed="false" title="Toggle site protection">${icon('shield')}<span id="takeover-guard-label">Guarded</span></button><div class="takeover-zoom" role="group" aria-label="Zoom"><button class="takeover-zoom-opt" type="button" data-zoom="fit" aria-pressed="true">Fit</button><button class="takeover-zoom-opt" type="button" data-zoom="1" aria-pressed="false">100%</button><button class="takeover-zoom-opt" type="button" data-zoom="2" aria-pressed="false">200%</button></div><button id="takeover-pan-toggle" class="button button-secondary takeover-chip" type="button" aria-pressed="false" hidden>Pan</button><button id="takeover-keys-toggle" class="button icon-button" type="button" data-keys-toggle aria-label="Text and keys" aria-expanded="false" aria-controls="takeover-input-dock" title="Text and keys">${icon('keyboard')}</button><button id="takeover-fullscreen" class="button icon-button" type="button" data-fullscreen-toggle aria-label="Full screen" aria-pressed="false" title="Full screen">${fullscreenIcons}</button></div><div class="takeover-mobile-meta"><span id="takeover-countdown-mobile" class="badge badge-accent badge-plain takeover-timer" data-countdown>${escapeHtml(initialCountdown)}</span>${mobileMenu}</div></div><div id="takeover-site-banner" class="takeover-site-banner" role="status"${item.siteChanged ? '' : ' hidden'}>${icon('warning')}<span>Now on <strong id="takeover-site-banner-host">${escapeHtml(item.host)}</strong> · started on ${escapeHtml(prettySite)}</span></div><div id="takeover-guard-banner" class="takeover-guard-banner" role="status" hidden><div class="takeover-guard-banner-lead">${icon('warning')}<span><strong>Full control active</strong> · protections return automatically on disconnect or Hand back.</span></div><button id="takeover-lock-guard" class="button button-secondary takeover-banner-btn" type="button">Re-enable protection</button></div><div id="takeover-blocked-banner" class="takeover-blocked-banner" role="alert" hidden><div class="takeover-blocked-lead">${icon('shield')}<div class="takeover-blocked-text"><span id="takeover-blocked-message" class="takeover-blocked-message"></span><code id="takeover-blocked-target" class="takeover-blocked-target" hidden></code></div></div><div class="takeover-blocked-actions"><button id="takeover-allow-blocked" class="button button-primary takeover-banner-btn" type="button" hidden>Allow endpoint</button><button id="takeover-unlock-from-blocked" class="button button-secondary takeover-banner-btn" type="button">Full control…</button><button id="takeover-dismiss-blocked" class="button icon-button takeover-blocked-dismiss" type="button" aria-label="Dismiss blocked notice">${icon('close')}</button></div></div><div id="takeover-stage" class="takeover-stage" data-connection="connecting" data-zoom="fit" data-zoomed="false"><canvas id="takeover-canvas" class="takeover-canvas" width="1280" height="800" tabindex="0" role="application" aria-label="${escapeHtml(`Live browser tab on ${prettySite}. Press Shift+Escape to jump to Hand back.`)}"></canvas><button id="takeover-zoom-pill" class="takeover-zoom-pill" type="button" hidden>Reset zoom</button><div class="takeover-stage-pills"><div id="takeover-status-banner" class="takeover-status-banner" role="status" hidden><span id="takeover-status-banner-text"></span></div><div id="takeover-toast" class="takeover-toast" role="status" hidden></div></div><div id="takeover-connecting-label" class="takeover-connecting-label"><span class="takeover-pulse" aria-hidden="true"></span><span>Opening ${escapeHtml(prettySite)}…</span></div><div id="takeover-guard-confirm" class="takeover-overlay" role="dialog" aria-modal="true" aria-labelledby="takeover-guard-confirm-title" hidden><div class="takeover-overlay-card"><h2 id="takeover-guard-confirm-title">Switch to full control?</h2><p>Allows payment, account, and posting requests on this tab while you’re actively connected. Protections turn back on automatically if you disconnect or hand back.</p><div class="takeover-confirm-actions"><button id="takeover-guard-confirm-cancel" class="button button-secondary" type="button">Stay guarded</button><button id="takeover-guard-confirm-accept" class="button button-primary" type="button">Enable full control</button></div></div></div><div id="takeover-overlay" class="takeover-overlay" role="alert" hidden><div class="takeover-overlay-card"><h2 id="takeover-overlay-title"></h2><p id="takeover-overlay-message"></p><button id="takeover-overlay-action" class="button button-primary" type="button"></button></div></div></div><div id="takeover-input-dock" class="takeover-input-dock" hidden><form id="takeover-text-form" class="takeover-text-bar"><label class="sr-only" for="takeover-text-input">Type text into the browser page</label><input id="takeover-text-input" type="text" maxlength="512" placeholder="Type text to send…" autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false" enterkeyhint="send"><button id="takeover-text-send" class="button button-primary" type="submit">Send</button><button id="takeover-keys-close" class="button icon-button" type="button" aria-label="Close keyboard">${icon('close')}</button></form><div class="takeover-keys" role="group" aria-label="Special keys"><button class="button button-secondary" type="button" data-special-key="Enter">Enter</button><button class="button button-secondary" type="button" data-special-key="Backspace">Backspace</button><button class="button button-secondary" type="button" data-special-key="Tab">Tab</button><button class="button button-secondary" type="button" data-special-key="Escape">Esc</button><button class="button button-secondary" type="button" data-special-key="ArrowUp">Up</button><button class="button button-secondary" type="button" data-special-key="ArrowDown">Down</button></div></div></div></div></section>`;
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
      content = renderList(state.view.active, assistant);
      noscript = 'Turn on JavaScript to open or cancel a security check.';
      break;
    case 'takeover':
      title = displaySite(state.view.item.site);
      content = renderLiveTakeover(state.view.item, assistant);
      script = TAKEOVER_PAGE_SCRIPT;
      noscript = 'Turn on JavaScript to view and interact with this tab.';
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
