import { GEIST_FONT_FACE } from './font.generated.js';

/**
 * One look for every principal page. A desktop gets a top bar and layouts that use its width; a phone, where
 * most links from chat open, gets its own layout: a large title, a bottom tab bar, actions within thumb reach
 * and sheets for menus and confirmations. Greys and a near-black ink carry the page; the one blue accent is
 * spent on focus, links, selection and the count of what needs the principal. Status is always said in words,
 * and colour only repeats it.
 */
export const KIT_STYLE = `
${GEIST_FONT_FACE}
:root {
  color-scheme: light dark;
  --font: "Geist", ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  --mono: ui-monospace, "SF Mono", Menlo, Consolas, monospace;

  --page: #fff;
  --surface: #fff;
  --fill: #f4f4f5;
  --fill-hover: #ececed;
  --fill-strong: #e7e7e9;
  --fill-strong-hover: #dcdcdf;
  --tile: #fff;
  --line: rgb(0 0 0 / .08);
  --line-strong: rgb(0 0 0 / .14);
  --text: #161616;
  --muted: #6b6b70;
  --faint: #a1a1a6;
  --icon: #707074;
  --ink: #161616;
  --ink-hover: #333336;
  --ink-text: #fff;
  --accent: #2563eb;
  --accent-text: #1d4fd7;
  --accent-soft: rgb(37 99 235 / .1);
  --success: #15803d;
  --success-soft: rgb(34 197 94 / .13);
  --warning: #b45309;
  --warning-soft: rgb(245 158 11 / .15);
  --danger: #c4231b;
  --danger-soft: rgb(239 68 68 / .1);
  --danger-solid: #dc2626;
  --danger-solid-hover: #b91c1c;
  --scrim: rgb(0 0 0 / .32);
  --shadow-float: 0 0 0 1px rgb(0 0 0 / .06), 0 2px 6px rgb(0 0 0 / .04), 0 12px 32px rgb(0 0 0 / .07);
  --shadow-pop: 0 0 0 1px rgb(0 0 0 / .07), 0 8px 24px rgb(0 0 0 / .1), 0 24px 48px rgb(0 0 0 / .08);
  --glass: color-mix(in srgb, var(--surface) 72%, transparent);
  --glass-edge: rgb(255 255 255 / .6);
  --glass-highlight: rgb(255 255 255 / .7);
  --shadow-thumb: 0 1px 2px rgb(0 0 0 / .1), 0 0 0 .5px rgb(0 0 0 / .06);

  --ease-out: cubic-bezier(.23, 1, .32, 1);
  --ease-drawer: cubic-bezier(.32, .72, 0, 1);

  --t-display: 650 52px/1.05 var(--font);
  --t-display-tracking: -.04em;
  --t-h1: 650 40px/1.1 var(--font);
  --t-h1-tracking: -.035em;
  --t-h2: 600 15px/1.4 var(--font);
  --t-row: 500 15px/1.4 var(--font);
  --t-card: 600 17px/1.3 var(--font);
  --t-body: 400 15px/1.55 var(--font);
  --t-secondary: 400 13px/1.45 var(--font);
  --t-meta: 400 12px/1.4 var(--font);

  --measure: 1120px;
  --gutter: 48px;
  --top: 56px;
}
@media (prefers-color-scheme: dark) {
  :root {
    --page: #0a0a0a;
    --surface: #18181a;
    --fill: #161617;
    --fill-hover: #1f1f21;
    --fill-strong: #262628;
    --fill-strong-hover: #303033;
    --tile: #262628;
    --line: rgb(255 255 255 / .08);
    --line-strong: rgb(255 255 255 / .14);
    --text: #f2f2f2;
    --muted: #9d9da3;
    --faint: #66666c;
    --icon: #9a9aa0;
    --ink: #f2f2f2;
    --ink-hover: #fff;
    --ink-text: #0a0a0a;
    --accent: #60a5fa;
    --accent-text: #8ec0fc;
    --accent-soft: rgb(96 165 250 / .16);
    --success: #4ade80;
    --success-soft: rgb(34 197 94 / .16);
    --warning: #fbbf24;
    --warning-soft: rgb(245 158 11 / .17);
    --danger: #f87171;
    --danger-soft: rgb(239 68 68 / .16);
    --danger-solid: #dc2626;
    --danger-solid-hover: #ef4444;
    --scrim: rgb(0 0 0 / .6);
    --shadow-float: 0 0 0 1px rgb(255 255 255 / .08), 0 8px 24px rgb(0 0 0 / .4);
    --shadow-pop: 0 0 0 1px rgb(255 255 255 / .1), 0 12px 32px rgb(0 0 0 / .5);
    --glass: color-mix(in srgb, var(--surface) 70%, transparent);
    --glass-edge: rgb(255 255 255 / .08);
    --glass-highlight: rgb(255 255 255 / .08);
    --shadow-thumb: 0 1px 2px rgb(0 0 0 / .4), 0 0 0 .5px rgb(255 255 255 / .1);
  }
}

*, *::before, *::after { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; text-size-adjust: 100%; -webkit-tap-highlight-color: transparent; }
body {
  margin: 0;
  min-height: 100dvh;
  background: var(--page);
  color: var(--text);
  font: var(--t-body);
  -webkit-font-smoothing: antialiased;
  -moz-osx-font-smoothing: grayscale;
  text-rendering: optimizeLegibility;
}
a { color: inherit; text-decoration: none; }
button, input, textarea, select { font: inherit; letter-spacing: inherit; color: inherit; }
button, a, [role="button"] { touch-action: manipulation; }
button { cursor: pointer; }
button:disabled { cursor: default; }
a[aria-disabled="true"] { pointer-events: none; }
[hidden] { display: none !important; }
h1, h2, h3, p, ol, ul, dl, dd, figure { margin: 0; }
code, pre, .mono { font-family: var(--mono); font-size: .92em; }
code { overflow-wrap: anywhere; }
.icon { width: 18px; height: 18px; flex-shrink: 0; vertical-align: middle; }
.tab-icon, .sheet-grab, .menu [role="menuitem"].sheet-cancel { display: none; }
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }

/* Shell: the assistant on the left, the pages on the right */
.shell {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 24px;
  max-width: calc(var(--measure) + 2 * var(--gutter));
  height: 64px;
  margin-inline: auto;
  padding-inline: var(--gutter);
}
.shell-nav { margin-left: auto; }
.shell-name { display: flex; align-items: center; gap: 10px; min-width: 0; font-size: 15px; font-weight: 600; letter-spacing: -.015em; }
a.shell-name { border-radius: 8px; }
.shell-name > span:last-child { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.shell-mark {
  display: grid;
  place-items: center;
  flex-shrink: 0;
  width: 26px;
  height: 26px;
  border-radius: 8px;
  background: var(--ink);
  color: var(--ink-text);
  font-size: 13px;
  font-weight: 600;
  letter-spacing: 0;
}
.shell-nav ul { display: flex; gap: 2px; padding: 0; list-style: none; }
.shell-nav a {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  height: 36px;
  padding-inline: 12px;
  border-radius: 10px;
  color: var(--muted);
  font-size: 14px;
  font-weight: 500;
  letter-spacing: -.005em;
  transition: color .15s ease, background-color .15s ease;
}
.shell-nav li:last-child a { margin-right: -12px; }
.shell-nav a[aria-current="page"] { color: var(--text); background: var(--fill); }
.shell-nav li:last-child a[aria-current="page"] { margin-right: 0; }
.nav-count {
  display: inline-grid;
  place-items: center;
  min-width: 18px;
  height: 18px;
  padding-inline: 5px;
  border-radius: 9px;
  background: var(--accent);
  color: #fff;
  font-size: 11.5px;
  font-weight: 600;
  line-height: 1;
  font-variant-numeric: tabular-nums;
}

main {
  display: block;
  max-width: calc(var(--measure) + 2 * var(--gutter));
  margin-inline: auto;
  padding: var(--top) var(--gutter) 96px;
  outline: none;
}
main[data-width="narrow"] { --measure: 560px; }

/* Page header: title, an app's icon or a status when the page has one, and the page's own actions */
h1 { font: var(--t-h1); letter-spacing: var(--t-h1-tracking); overflow-wrap: break-word; }
h1.display { font: var(--t-display); letter-spacing: var(--t-display-tracking); }
h2 { font: var(--t-h2); letter-spacing: -.01em; }
.page-heading { display: flex; flex-wrap: wrap; align-items: center; gap: 16px; margin-bottom: 40px; }
/* Actions that leave the title too little room move under it rather than squeezing it. */
.page-title { display: flex; align-items: center; gap: 20px; flex: 1; min-width: min(100%, 240px); }
.page-title-text { min-width: 0; }
.page-heading > .button, .page-heading > .menu, .page-heading > form, .page-heading > .page-actions { flex-shrink: 0; }
.page-actions { display: flex; align-items: center; gap: 8px; }
.page-metadata { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 12px; margin-top: 10px; color: var(--muted); font: var(--t-secondary); overflow-wrap: anywhere; }
.back-link {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 100%;
  min-height: 44px;
  margin: -16px 0 8px -6px;
  padding-inline: 2px 8px;
  border-radius: 10px;
  color: var(--muted);
  font-size: 14px;
  font-weight: 500;
  transition: color .15s ease;
}
.back-link > span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.back-link .icon { width: 18px; height: 18px; }

/* What the last change did: a short line under the title */
#outcome {
  display: flex;
  align-items: baseline;
  gap: 10px;
  width: fit-content;
  max-width: 100%;
  margin: -16px 0 32px;
  padding: 10px 14px;
  border-radius: 12px;
  background: var(--success-soft);
  color: var(--success);
  font-size: 14px;
  font-weight: 500;
  line-height: 1.45;
  overflow-wrap: anywhere;
}
#outcome::before { content: ""; flex-shrink: 0; width: 7px; height: 7px; border-radius: 50%; background: currentColor; transform: translateY(-1px); }
#outcome[data-error="true"] { background: var(--danger-soft); color: var(--danger); }
#outcome:empty { display: none; }
#outcome a { color: inherit; text-decoration: underline; text-underline-offset: 3px; }
main > #outcome:first-child { margin-top: 0; }

/* Sections */
.section-title { margin-bottom: 12px; color: var(--text); font: var(--t-h2); letter-spacing: -.01em; }
.section-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 12px; }
.section-head .section-title { margin: 0; }
* + .section { margin-top: 48px; }

/* The fused stack: rows on one soft surface, parted by hairline gaps, rounded only at the outer corners */
.stack { display: flex; flex-direction: column; gap: 2px; margin: 0; padding: 0; list-style: none; }
.stack > * { border-radius: 6px; background: var(--fill); }
.stack > :first-child { border-top-left-radius: 20px; border-top-right-radius: 20px; }
.stack > :last-child { border-bottom-left-radius: 20px; border-bottom-right-radius: 20px; }
.row {
  position: relative;
  display: flex;
  align-items: center;
  gap: 14px;
  min-height: 60px;
  padding: 10px 16px;
  color: inherit;
}
.stack > * > .row { border-radius: inherit; }
a.row, .row-link { transition: background-color .15s ease, transform .14s var(--ease-out); }
a.row:active { transform: scale(.99); }
.row-link { display: flex; flex: 1; align-items: center; gap: 14px; min-width: 0; align-self: stretch; color: inherit; }
.row-link::after { content: ""; position: absolute; inset: 0; border-radius: inherit; }
.row-lead { display: flex; flex-shrink: 0; }
.row-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 1px; }
.row-title { font: var(--t-row); letter-spacing: -.01em; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.row-sub { color: var(--muted); font: var(--t-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.row-chevron { width: 16px; height: 16px; margin-right: -2px; color: var(--faint); }
.row > .badge, .row > form, .row > .menu, .row > .button, .row > .segmented, .row-trailing, .row-note { position: relative; z-index: 1; flex-shrink: 0; }
.row-trailing { display: flex; align-items: center; gap: 8px; }
.row-note { color: var(--muted); font: var(--t-secondary); }
.row:focus-visible, .row-link:focus-visible { outline-offset: -2px; }
.row-link:focus-visible { outline: none; }
.row-link:focus-visible::after { outline: 2px solid var(--accent); outline-offset: -2px; }

/* A tile for a page or a thing without an app icon of its own */
.icon-tile {
  display: grid;
  place-items: center;
  flex-shrink: 0;
  width: 40px;
  height: 40px;
  border-radius: 10px;
  background: var(--tile);
  color: var(--icon);
  box-shadow: inset 0 0 0 1px var(--line);
}
.icon-tile .icon { width: 20px; height: 20px; }

/* App icons: the app's own mark on its tile, or a neutral tile with its first letter */
.app-icon { position: relative; display: inline-grid; place-items: center; flex-shrink: 0; overflow: hidden; border-radius: 22.5%; }
.app-icon > svg { display: block; width: 100%; height: 100%; }
.app-icon[data-light]::after, .app-icon-initial::after { content: ""; position: absolute; inset: 0; border-radius: inherit; box-shadow: inset 0 0 0 1px var(--line); pointer-events: none; }
.app-icon-initial { background: var(--tile); color: var(--muted); font-weight: 600; letter-spacing: -.01em; line-height: 1; }
.app-icon-24 { width: 24px; height: 24px; font-size: 11px; }
.app-icon-32 { width: 32px; height: 32px; font-size: 14px; }
.app-icon-40 { width: 40px; height: 40px; font-size: 16px; }
.app-icon-48 { width: 48px; height: 48px; font-size: 19px; }
.app-icon-64 { width: 64px; height: 64px; font-size: 25px; }

/* Cards */
.card { border-radius: 20px; padding: 24px; background: var(--fill); }
.card-lifted { background: var(--surface); box-shadow: var(--shadow-float); }
.card-title { font: var(--t-card); letter-spacing: -.015em; }

/* Buttons: ink for the one main action, a soft fill for the rest */
.button {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  min-height: 44px;
  padding: 0 18px;
  border: 0;
  border-radius: 14px;
  background: var(--fill-strong);
  color: var(--text);
  font-size: 15px;
  font-weight: 500;
  line-height: 1.2;
  letter-spacing: -.01em;
  white-space: nowrap;
  -webkit-user-select: none;
  user-select: none;
  transition: transform .14s var(--ease-out), background-color .15s ease, color .15s ease, opacity .15s ease;
}
.button:active:not(:disabled) { transform: scale(.97); }
.button .icon { width: 18px; height: 18px; margin-left: -3px; }
.button-primary { background: var(--ink); color: var(--ink-text); }
.button-secondary { background: var(--fill-strong); color: var(--text); }
.button-quiet { background: transparent; color: var(--muted); }
.button-danger { background: var(--danger-soft); color: var(--danger); }
.dialog-actions .button-danger { background: var(--danger-solid); color: #fff; }
.button-row { min-height: 36px; padding: 0 14px; border-radius: 12px; font-size: 14px; }
.button-large { min-height: 52px; padding: 0 22px; border-radius: 16px; font-size: 16px; }
.icon-button { width: 40px; min-height: 40px; padding: 0; border-radius: 12px; background: transparent; color: var(--icon); }
.icon-button .icon { width: 20px; height: 20px; margin: 0; }
.icon-button.button-secondary { background: var(--fill); color: var(--text); }
.icon-button[aria-expanded="true"] { background: var(--fill-strong); color: var(--text); }
button.button:disabled, .segmented-option:disabled { opacity: .5; }
.button[data-pending] { opacity: 1 !important; }
/* A label and its in-progress label share one cell, so the button never changes width between them. */
.button-text { display: inline-grid; }
.button-text > * { grid-area: 1 / 1; text-align: center; }
.button-text > [data-button-pending], .button[data-pending] .button-text > [data-button-label] { visibility: hidden; }
.button[data-pending] .button-text > [data-button-pending] { visibility: visible; }
.button-row[data-copy-from] { min-width: 76px; }
.copy-icon .copy-done, .copy-icon[data-copied] .copy-idle { display: none; }
.copy-icon[data-copied] .copy-done { display: block; }

/* Segmented choice: two options, the chosen one on a sliding thumb */
.segmented {
  position: relative;
  isolation: isolate;
  display: inline-grid;
  grid-template-columns: 1fr 1fr;
  height: 36px;
  border-radius: 12px;
  background: var(--fill-strong);
}
.segmented::before {
  content: "";
  position: absolute;
  z-index: -1;
  top: 3px;
  bottom: 3px;
  left: 3px;
  width: calc(50% - 3px);
  border-radius: 9px;
  background: var(--surface);
  box-shadow: var(--shadow-thumb);
  transition: transform .26s var(--ease-out);
}
.segmented:has(> .segmented-option:nth-child(2)[aria-checked="true"])::before { transform: translateX(100%); }
.segmented:has(> .segmented-option:nth-child(1)[data-pending])::before { transform: none; }
.segmented:has(> .segmented-option:nth-child(2)[data-pending])::before { transform: translateX(100%); }
.segmented:not(:has([aria-checked="true"], [data-pending]))::before { opacity: 0; }
.segmented-option {
  min-width: 0;
  padding: 0 14px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--muted);
  font-size: 13px;
  font-weight: 500;
  letter-spacing: -.005em;
  white-space: nowrap;
  transition: color .2s ease;
}
.segmented-option[aria-checked="true"], .segmented-option[data-pending] { color: var(--text); }
.segmented:has([data-pending]) .segmented-option[aria-checked="true"]:not([data-pending]) { color: var(--muted); }
.segmented-option:focus-visible { outline-offset: -1px; }
.segmented-option:disabled { opacity: 1; }
.segmented:has(.segmented-option:disabled):not(:has([data-pending])) { opacity: .5; }

/* Status pill: the word carries the status, the tint repeats it */
.badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 24px;
  padding: 0 10px 0 9px;
  border-radius: 999px;
  background: var(--fill-strong);
  color: var(--text);
  font-size: 12.5px;
  font-weight: 500;
  line-height: 1;
  white-space: nowrap;
}
.badge::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
.badge-success { background: var(--success-soft); color: var(--success); }
.badge-warning { background: var(--warning-soft); color: var(--warning); }
.badge-accent { background: var(--accent-soft); color: var(--accent-text); }
.badge-plain { padding-inline: 10px; }
.badge-plain::before { display: none; }

/* Key and value pairs, as one fused stack */
.kv { display: flex; flex-direction: column; gap: 2px; }
.kv-row { display: flex; align-items: center; gap: 16px; min-height: 56px; padding: 10px 12px 10px 20px; border-radius: 6px; background: var(--fill); }
.kv-row:first-child { border-top-left-radius: 20px; border-top-right-radius: 20px; }
.kv-row:last-child { border-bottom-left-radius: 20px; border-bottom-right-radius: 20px; }
.kv-row dt { flex: 0 0 140px; color: var(--muted); font: var(--t-secondary); font-size: 14px; }
.kv-row dd { flex: 1; min-width: 0; font: var(--t-body); overflow-wrap: anywhere; }
.kv-row dd.mono { font-family: var(--mono); font-size: 14px; }
.kv-action { display: flex; flex-shrink: 0; align-items: center; gap: 4px; }
/* A row sits on the fill already, so its icon buttons rest bare; the icon itself carries any state. */
.kv-action .icon-button { width: 36px; min-height: 36px; border-radius: 10px; color: var(--icon); }
.kv-action .icon-button[aria-expanded="true"] { background: transparent; color: var(--text); }

/* Disclosure */
.disclosure > summary {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 36px;
  padding-inline: 2px 8px;
  margin-left: -2px;
  border-radius: 10px;
  color: var(--muted);
  font-size: 14px;
  font-weight: 500;
  list-style: none;
  cursor: pointer;
  -webkit-user-select: none;
  user-select: none;
  transition: color .15s ease;
}
.disclosure > summary::-webkit-details-marker { display: none; }
.disclosure > summary .icon { width: 16px; height: 16px; transition: transform .2s var(--ease-out); }
.disclosure[open] > summary .icon { transform: rotate(180deg); }
.disclosure-body { margin-top: 8px; }

/* Fields: label above, a line kept for the field's message so nothing moves when one appears */
.field { display: flex; flex-direction: column; gap: 8px; }
.field + .field { margin-top: 8px; }
.field label { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; font-size: 14px; font-weight: 500; }
.optional { color: var(--muted); font-size: 13px; font-weight: 400; }
.field-error { min-height: 20px; color: var(--danger); font-size: 13px; line-height: 20px; }
.field-hint { display: block; color: var(--muted); font-size: 13px; line-height: 1.5; overflow-wrap: anywhere; }
input:not([type="checkbox"], [type="radio"], [type="hidden"]), textarea, select {
  width: 100%;
  min-width: 0;
  min-height: 44px;
  padding: 10px 14px;
  border: 0;
  border-radius: 12px;
  background: var(--fill);
  box-shadow: inset 0 0 0 1px transparent;
  font-size: 15px;
  line-height: 1.4;
  transition: box-shadow .15s ease, background-color .15s ease;
}
input::placeholder, textarea::placeholder { color: var(--faint); }
input:focus, textarea:focus, select:focus { outline: none; background: var(--surface); box-shadow: inset 0 0 0 1px var(--accent), 0 0 0 3px var(--accent-soft); }
input[aria-invalid="true"], textarea[aria-invalid="true"] { box-shadow: inset 0 0 0 1px var(--danger), 0 0 0 3px var(--danger-soft); }

/* The view's own actions: after the content on a desktop, pinned within thumb reach on a phone */
.action-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 32px; }

/* A quiet line of fact */
.notice { display: flex; gap: 10px; padding: 14px 16px; border-radius: 14px; background: var(--fill); color: var(--muted); font-size: 14px; line-height: 1.5; }
.notice .icon { width: 16px; height: 16px; margin-top: 2px; color: var(--icon); }
.notice strong { color: var(--text); font-weight: 500; }
* + .notice, .notice + * { margin-top: 20px; }

/* Empty states: what goes here and the one action that starts it */
.empty-state { display: flex; flex-direction: column; align-items: center; gap: 20px; padding: 64px 24px; border-radius: 20px; background: var(--fill); text-align: center; }
.empty-state h2 { font: var(--t-card); letter-spacing: -.015em; }
.empty-icon { display: grid; place-items: center; width: 48px; height: 48px; border-radius: 12px; background: var(--tile); color: var(--icon); box-shadow: inset 0 0 0 1px var(--line); }
.empty-icon .icon { width: 22px; height: 22px; }
.empty-state h2 + * { margin-top: -4px; }


/* Menus: a dropdown on a desktop, a sheet on a phone */
.menu { position: relative; display: inline-block; }
.menu [role="menu"] {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  z-index: 30;
  min-width: 196px;
  padding: 5px;
  border-radius: 14px;
  background: var(--surface);
  box-shadow: var(--shadow-pop);
  transform-origin: top right;
  transition: opacity .15s var(--ease-out), transform .18s var(--ease-out);
}
.menu [role="menuitem"] {
  display: flex;
  align-items: center;
  width: 100%;
  min-height: 40px;
  padding: 0 12px;
  border: 0;
  border-radius: 9px;
  background: transparent;
  color: var(--text);
  font-size: 14px;
  font-weight: 450;
  text-align: left;
}
.menu [role="menuitem"]:focus-visible { outline: none; background: var(--fill); }
.menu [role="menuitem"][data-danger] { color: var(--danger); }
.menu form + form:has([data-danger]), .menu a + form:has([data-danger]) { margin-top: 5px; padding-top: 5px; box-shadow: inset 0 1px 0 var(--line); }

/* Dialogs: centred on a desktop, a sheet on a phone */
dialog {
  width: min(420px, calc(100% - 32px));
  max-height: calc(100dvh - 48px);
  overflow: auto;
  overscroll-behavior: contain;
  padding: 24px;
  border: 0;
  border-radius: 20px;
  background: var(--surface);
  color: var(--text);
  box-shadow: var(--shadow-pop);
  transition: opacity .25s var(--ease-out), transform .25s var(--ease-out);
}
dialog::backdrop { background: var(--scrim); transition: opacity .25s var(--ease-out); }
dialog h2 { font: var(--t-card); letter-spacing: -.015em; overflow-wrap: anywhere; }
dialog p { margin-top: 8px; color: var(--muted); font-size: 15px; line-height: 1.5; overflow-wrap: anywhere; }
.dialog-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 24px; }

@starting-style {
  .menu [role="menu"]:not([hidden]) { opacity: 0; transform: translateY(-4px) scale(.97); }
  dialog[open] { opacity: 0; transform: scale(.96); }
  dialog[open]::backdrop { opacity: 0; }
}

@media (hover: hover) and (pointer: fine) {
  .shell-nav a:hover, .back-link:hover, .disclosure > summary:hover { color: var(--text); }
  .button:hover { background: var(--fill-strong-hover); }
  .button-primary:hover { background: var(--ink-hover); }
  .button-quiet:hover, .icon-button:hover { background: var(--fill); color: var(--text); }
  .icon-button.button-secondary:hover, .kv-action .icon-button:hover { background: var(--fill-strong); }
  .button-danger:hover { background: color-mix(in srgb, var(--danger-soft), var(--danger) 8%); }
  .dialog-actions .button-danger:hover { background: var(--danger-solid-hover); }
  a.row:hover, .row:has(> .row-link:hover) { background: var(--fill-hover); }
  .segmented-option:not([aria-checked="true"]):hover { color: var(--text); }
  .menu [role="menuitem"]:hover { background: var(--fill); }
  input:hover:not(:focus), textarea:hover:not(:focus) { background: var(--fill-hover); }
}

/* Tablet: the same top bar over one column */
@media (max-width: 1023px) {
  :root { --measure: 720px; --gutter: 32px; --top: 40px; }
}

/*
 * Phone: no top bar. A large title starts the page, the pages float in a frosted capsule at the bottom, the
 * view's actions are pinned above it, and menus and confirmations rise as sheets.
 */
@media (max-width: 719px) {
  :root {
    --gutter: 16px;
    --top: calc(env(safe-area-inset-top) + 20px);
    /* A 44px tab inside the capsule's 6px padding and hairline edge. */
    --tabbar: 58px;
    --tabbar-offset: max(16px, env(safe-area-inset-bottom));
    --tabbar-clearance: calc(var(--tabbar) + var(--tabbar-offset));
    --t-display: 650 40px/1.08 var(--font);
    --t-display-tracking: -.035em;
    --t-h1: 650 34px/1.1 var(--font);
    --t-h1-tracking: -.03em;
    --t-row: 500 16px/1.35 var(--font);
    --t-body: 400 16px/1.5 var(--font);
    --t-secondary: 400 14px/1.4 var(--font);
    --t-meta: 400 13px/1.4 var(--font);
  }
  main { padding-bottom: calc(var(--tabbar-clearance) + 32px); }

  .shell { display: block; height: 0; padding: 0; }
  .shell-name { display: none; }
  /* The bar spans the width only to centre the capsule; taps beside the capsule reach the page beneath. */
  .shell-nav {
    position: fixed;
    z-index: 20;
    left: 0;
    right: 0;
    bottom: var(--tabbar-offset);
    display: flex;
    justify-content: center;
    pointer-events: none;
  }
  .shell-nav ul {
    gap: 4px;
    padding: 6px;
    border: 1px solid var(--glass-edge);
    border-radius: 999px;
    background: var(--glass);
    -webkit-backdrop-filter: blur(24px) saturate(180%);
    backdrop-filter: blur(24px) saturate(180%);
    box-shadow: inset 0 1px 0 var(--glass-highlight), var(--shadow-float);
    pointer-events: auto;
  }
  .shell-nav li:last-child a, .shell-nav li:last-child a[aria-current="page"] { margin-right: 0; }
  .shell-nav a {
    justify-content: center;
    width: 56px;
    height: 44px;
    padding: 0;
    border-radius: 999px;
    -webkit-user-select: none;
    user-select: none;
  }
  .shell-nav a[aria-current="page"] { background: color-mix(in srgb, var(--text) 8%, transparent); color: var(--text); }
  .tab-label { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  .tab-icon { display: block; width: 24px; height: 24px; transition: transform .14s var(--ease-out); }
  .shell-nav a:active .tab-icon { transform: scale(.88); }
  .nav-count { position: absolute; top: 0; left: calc(50% + 4px); box-shadow: 0 0 0 2px var(--surface); }

  .page-heading { margin-bottom: 28px; }
  .page-title { gap: 16px; }
  .page-metadata { margin-top: 8px; }
  .back-link { margin: -14px 0 4px -8px; font-size: 16px; }
  .back-link .icon { width: 22px; height: 22px; }
  #outcome { margin: -12px 0 24px; font-size: 15px; }
  * + .section { margin-top: 36px; }
  .section-title { padding-inline: 4px; }

  .row { min-height: 64px; padding: 12px 16px; }
  a.row:active, .row:has(> .row-link:active) { background: var(--fill-hover); transition: none; }
  .button { min-height: 48px; font-size: 16px; }
  .button-row { min-height: 44px; padding: 0 16px; border-radius: 14px; font-size: 15px; }
  .icon-button, .kv-action .icon-button { width: 44px; min-height: 44px; border-radius: 14px; }
  .segmented { height: 44px; border-radius: 13px; }
  .segmented-option { padding: 0 14px; font-size: 14px; }
  .segmented::before { border-radius: 10px; }

  .kv-row { flex-direction: column; align-items: stretch; gap: 2px; padding: 12px 16px; }
  .kv-row:has(.kv-action) { display: grid; grid-template-columns: minmax(0, 1fr) auto; column-gap: 12px; align-items: center; }
  .kv-row:has(.kv-action) dt { grid-column: 1; }
  .kv-row:has(.kv-action) dd { grid-column: 1; }
  .kv-row:has(.kv-action) .kv-action { grid-column: 2; grid-row: 1 / span 2; margin-right: -6px; }
  .kv-row dt { flex: none; font-size: 13px; }

  .field label { font-size: 15px; }
  input:not([type="checkbox"], [type="radio"], [type="hidden"]), textarea, select { min-height: 50px; border-radius: 14px; font-size: 16px; }

  .action-bar {
    position: fixed;
    z-index: 18;
    left: 0;
    right: 0;
    bottom: 0;
    flex-wrap: nowrap;
    margin: 0;
    padding: 20px 16px calc(var(--tabbar-clearance) + 12px);
    background: linear-gradient(to bottom, transparent, var(--page) 20px);
  }
  .action-bar .button { flex: 1 1 0; min-height: 52px; padding-inline: 12px; border-radius: 16px; white-space: normal; text-align: center; }
  main:has(.action-bar) { padding-bottom: calc(var(--tabbar-clearance) + 112px); }
  /* After the phone's button sizes, which it overrides. */
  .button-floating {
    position: fixed;
    z-index: 20;
    right: var(--gutter);
    bottom: var(--tabbar-offset);
    width: var(--tabbar);
    min-height: var(--tabbar);
    padding: 0;
    border-radius: 999px;
    box-shadow: var(--shadow-float);
  }
  .button-floating > span { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  .button-floating .icon { width: 24px; height: 24px; margin: 0; stroke-width: 2; }
  /* Too narrow for the three-tab capsule with the floating button beside it: the button rises above the bar. */
  @media (max-width: 369px) {
    .button-floating { bottom: calc(var(--tabbar-clearance) + 12px); }
    main:has(.button-floating) { padding-bottom: calc(var(--tabbar-clearance) + var(--tabbar) + 44px); }
  }
  /* A form's back link already leaves it, so its Cancel would only take half of the bar from Save. */
  .form-cancel { display: none; }

  .empty-state { padding: 48px 20px; }

  /* An open sheet must paint above the scrim, so a row's menu raises only its button, not a stacking context. */
  .row > .menu { z-index: auto; }
  .row > .menu > [data-menu-button] { position: relative; z-index: 1; }
  body[data-sheet] { overflow: hidden; }
  body[data-sheet]::before { content: ""; position: fixed; inset: 0; z-index: 25; background: var(--scrim); transition: opacity .3s var(--ease-out); }
  body[data-sheet="closing"]::before { opacity: 0; }
  .menu [role="menu"] {
    position: fixed;
    top: auto;
    left: 0;
    right: 0;
    bottom: 0;
    min-width: 0;
    max-height: calc(100dvh - 48px);
    overflow: auto;
    overscroll-behavior: contain;
    padding: 0 12px calc(12px + env(safe-area-inset-bottom));
    border-radius: 24px 24px 0 0;
    box-shadow: 0 -8px 40px rgb(0 0 0 / .16);
    transition: transform .5s var(--ease-drawer);
  }
  .menu [role="menuitem"] { min-height: 54px; padding: 0 16px; border-radius: 14px; font-size: 17px; }
  .menu [role="menuitem"]:active { background: var(--fill); }
  .menu form + form:has([data-danger]), .menu a + form:has([data-danger]) { margin-top: 0; padding-top: 0; box-shadow: none; }
  .sheet-grab { display: block; padding: 8px 0 4px; touch-action: none; cursor: grab; }
  .sheet-grab::before { content: ""; display: block; width: 36px; height: 5px; margin: 0 auto; border-radius: 3px; background: var(--line-strong); }
  .sheet-title { margin: 12px 16px 8px; color: var(--muted); font-size: 13px; font-weight: 500; text-align: center; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .menu [role="menuitem"].sheet-cancel { display: flex; justify-content: center; margin-top: 8px; background: var(--fill); font-weight: 600; }

  dialog {
    width: 100%;
    max-width: none;
    max-height: calc(100dvh - 48px);
    margin: auto 0 0;
    padding: 0 20px calc(16px + env(safe-area-inset-bottom));
    border-radius: 24px 24px 0 0;
    transition: transform .5s var(--ease-drawer);
  }
  dialog .sheet-grab { margin-inline: -20px; }
  dialog h2 { margin-top: 16px; font-size: 20px; }
  dialog p { font-size: 16px; }
  dialog[data-closing]::backdrop { opacity: 0; }
  .dialog-actions { flex-direction: column-reverse; margin-top: 24px; }
  .dialog-actions .button { width: 100%; min-height: 52px; border-radius: 16px; font-size: 16px; }

  @starting-style {
    .menu [role="menu"]:not([hidden]) { opacity: 1; transform: translateY(100%); }
    body[data-sheet]::before { opacity: 0; }
    dialog[open] { opacity: 1; transform: translateY(100%); }
  }
}
@media (max-width: 719px) and (prefers-reduced-transparency: reduce) {
  .shell-nav ul { background: var(--surface); -webkit-backdrop-filter: none; backdrop-filter: none; }
}
@supports not ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px))) {
  @media (max-width: 719px) {
    .shell-nav ul { background: var(--surface); }
  }
}

/* A change made in place swaps the content with a short fade; moving between pages is instant. */
::view-transition-old(root), ::view-transition-new(root) { animation-duration: .15s; }
@media (prefers-reduced-motion: no-preference) {
  #outcome:not(:empty) { animation: .24s var(--ease-out) both outcome-in; }
}
@keyframes outcome-in { from { opacity: 0; transform: translateY(-4px); } }
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { transition-property: opacity, color, background-color, box-shadow !important; scroll-behavior: auto !important; }
  .button:active:not(:disabled), a.row:active { transform: none; }
  @starting-style {
    .menu [role="menu"]:not([hidden]) { opacity: 0; transform: none; }
    dialog[open] { opacity: 0; transform: none; }
  }
}
@media (prefers-contrast: more) {
  :root { --muted: var(--text); --line: var(--line-strong); }
  .stack > *, .kv-row, .card, .notice, .empty-state, input, textarea { box-shadow: inset 0 0 0 1px var(--line-strong); }
}
`;
