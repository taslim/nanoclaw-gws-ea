import {
  escapeHtml,
  icon,
  renderActionBar,
  renderAppIcon,
  renderBackLink,
  renderBadge,
  renderButton,
  renderCopyButton,
  renderEmptyState,
  renderField,
  renderIconTile,
  renderKeyValues,
  renderPageHeader,
  renderPrincipalPage,
  type KeyValue,
  type Shell,
} from '../gws-ea-web/kit/index.js';
import { LOGINS_PAGE_SCRIPT } from './logins-page-client.js';

export interface LoginRow {
  readonly handle: string;
  readonly site: string;
  /** The registrable domain the site belongs to. */
  readonly domain: string;
  readonly title: string;
  readonly username: string;
  readonly account: 'assistant' | 'principal';
  readonly version: number;
}

export type LoginsView =
  { readonly kind: 'list' } | { readonly kind: 'add' } | { readonly kind: 'detail' | 'edit'; readonly handle: string };

export interface LoginsPageState {
  readonly view: LoginsView;
  readonly rows: readonly LoginRow[];
  readonly outcome: string;
  readonly error: boolean;
  readonly available: boolean;
  /** The assistant's name, or null while it has none. */
  readonly assistant: string | null;
}

/** How the page names the assistant: by name once it has one, and in words that still read well before then. */
export interface AssistantWords {
  /** Starts a sentence. */
  readonly subject: string;
  /** Inside a sentence. */
  readonly object: string;
  /** Marks a login as the assistant's own account. */
  readonly owner: string;
}

export function assistantWords(name: string | null): AssistantWords {
  return name
    ? { subject: name, object: name, owner: `${name}’s` }
    : { subject: 'Your assistant', object: 'your assistant', owner: 'Assistant’s' };
}

function itemUrl(row: LoginRow): string {
  return `/logins/item/${encodeURIComponent(row.handle)}`;
}

/** Sites are shown as people type them, without the "www." most addresses carry. */
function displaySite(site: string): string {
  return site.replace(/^www\./u, '');
}

/** A login saved without a label is stored under its site's name, which is not a label the principal chose. */
function labelOf(row: LoginRow): string {
  return row.title === row.site || row.title === row.domain ? '' : row.title;
}

function hiddenItem(row: LoginRow): string {
  return `<input type="hidden" name="handle" value="${escapeHtml(row.handle)}"><input type="hidden" name="version" value="${row.version}">`;
}

function ownerPill(row: LoginRow, words: AssistantWords): string {
  // The principal's own account is the usual case, so only the assistant's is marked.
  return row.account === 'assistant' ? renderBadge(words.owner, 'neutral', false) : '';
}

function addButton(): string {
  return renderButton({ label: 'Add login', variant: 'primary', icon: 'plus', href: '/logins/new' });
}

function loginRow(row: LoginRow, current: boolean, words: AssistantWords): string {
  const site = displaySite(row.site);
  const search = `${site} ${row.site} ${row.title} ${row.username}`.toLocaleLowerCase();
  const label = labelOf(row);
  const sub = [row.username || 'No username', ...(label ? [label] : [])].join(' · ');
  // The owner shares the site's line, so the username keeps the full width of its own.
  return `<li data-login-row data-search="${escapeHtml(search)}"><a class="row" href="${escapeHtml(itemUrl(row))}" data-navigation${current ? ' aria-current="page"' : ''}><span class="row-lead">${renderAppIcon({ name: site, size: 40 })}</span><span class="row-main"><span class="login-line"><span class="row-title">${escapeHtml(site)}</span>${ownerPill(row, words)}</span><span class="row-sub">${escapeHtml(sub)}</span></span>${icon('arrow', 'row-chevron')}</a></li>`;
}

function sorted(rows: readonly LoginRow[]): LoginRow[] {
  return [...rows].sort(
    (left, right) =>
      displaySite(left.site).localeCompare(displaySite(right.site)) ||
      left.title.localeCompare(right.title) ||
      left.username.localeCompare(right.username),
  );
}

/** The list beside whatever is open; `selected` is the login open beside it. */
function loginList(rows: readonly LoginRow[], selected: string | undefined, words: AssistantWords): string {
  const search = `<div class="logins-search">${icon('search')}<label class="sr-only" for="login-search">Search logins</label><input id="login-search" type="search" placeholder="Search" autocomplete="off" autocapitalize="none" spellcheck="false" enterkeyhint="search"></div><p class="sr-only" id="search-count" role="status" aria-live="polite"></p>`;
  const stack = `<ul class="stack logins-stack" aria-label="Saved logins">${sorted(rows)
    .map((row) => loginRow(row, row.handle === selected, words))
    .join('')}</ul>`;
  const empty = renderEmptyState('No matching logins', 'search', '', 'search-empty', 'search-empty');
  return `<div class="logins-list">${search}<div class="logins-scroll">${stack}${empty}</div></div>`;
}

/** The page's title row. Only the view's own title is the page's heading and carries its outcome. */
function listHeading(heading: boolean): string {
  if (heading) return renderPageHeader({ title: 'Logins', actions: addButton() });
  return `<div class="page-heading"><div class="page-title"><div class="page-title-text"><p class="logins-title">Logins</p></div></div>${addButton()}</div>`;
}

function loginDetail(row: LoginRow, words: AssistantWords): string {
  const site = displaySite(row.site);
  const editUrl = `${itemUrl(row)}/edit`;
  const password = `<span id="password-concealed" class="concealed"><span aria-hidden="true">••••••••••••</span><span class="sr-only">Hidden</span></span><code id="password-value" hidden></code><span class="password-countdown" id="password-reveal-hint" hidden></span>`;
  const reveal = `<button class="button button-secondary button-row" id="show-password" type="button" data-handle="${escapeHtml(row.handle)}" data-version="${row.version}" aria-controls="password-value" aria-expanded="false" aria-label="Show password">Show</button>`;
  // The kit's copy button, offered only while the password is shown.
  const copyPassword =
    '<button class="button button-secondary button-row" type="button" data-copy-from="password-value" aria-label="Copy password" hidden><span data-copy-label>Copy</span></button>';
  const pairs: KeyValue[] = [
    { label: 'Website', value: site },
    row.username
      ? {
          label: 'Username',
          value: row.username,
          id: 'login-username',
          action: renderCopyButton('login-username', 'Copy username'),
        }
      : { label: 'Username', value: 'No username' },
    { label: 'Password', value: '', valueHtml: password, action: `${copyPassword}${reveal}` },
    ...(labelOf(row) ? [{ label: 'Label', value: labelOf(row) }] : []),
  ];
  const account = row.username ? ` as ${row.username}` : '';
  const kept = row.account === 'principal' ? 'Your account there stays as it is.' : 'The account there stays as it is.';
  const remove = `<form class="remove-form" method="post" action="/logins/remove" data-send data-confirm-title="${escapeHtml(`Remove the ${site} login?`)}" data-confirm-action="Remove" data-confirm-message="${escapeHtml(`${words.subject} will stop signing in to ${site}${account}. ${kept}`)}">${hiddenItem(row)}${renderButton({ label: 'Remove', variant: 'danger', pendingLabel: 'Removing…' })}</form>`;
  return `${renderBackLink('/logins', 'Logins')}${renderPageHeader({ title: site, meta: ownerPill(row, words) })}${renderKeyValues(pairs, 'Login details')}${renderActionBar(`${renderButton({ label: 'Edit', variant: 'secondary', href: editUrl })}${remove}`)}`;
}

const EYE =
  '<svg class="icon eye-open" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z"/><circle cx="12" cy="12" r="3"/></svg><svg class="icon eye-closed" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m4 4 16 16"/><path d="M10.6 5.6c.5-.1.9-.1 1.4-.1 6 0 9.5 6.5 9.5 6.5a16 16 0 0 1-2.9 3.7M6.7 6.7C4 8.4 2.5 12 2.5 12S6 18.5 12 18.5c2 0 3.8-.7 5.3-1.7"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/></svg>';

function loginForm(row?: LoginRow): string {
  const editing = row !== undefined;
  const destination = row ? itemUrl(row) : '/logins';
  // An edit sends only the details that changed, so it never rewrites a field it did not touch.
  const unchanged = editing ? ' data-omit-unchanged' : '';
  const required = editing ? '' : ' required';
  const label = row ? labelOf(row) : '';
  // Without a label of its own, the login's stored name follows its site, so an empty label is always sent.
  const labelUnchanged = label ? unchanged : '';
  const site = row ? displaySite(row.site) : '';
  const back = row ? renderBackLink(destination, site) : renderBackLink('/logins', 'Logins');
  const passwordHint = row
    ? `<p class="field-hint" id="password-hint">Doesn’t change the password on ${escapeHtml(site)}</p>`
    : '';
  const fields = [
    renderField({
      id: 'site',
      label: 'Website',
      control: `<input id="site" name="site" type="text" inputmode="url" autocomplete="url" autocapitalize="none" spellcheck="false" enterkeyhint="next" aria-describedby="site-error"${unchanged} value="${escapeHtml(row?.site ?? '')}" placeholder="example.com"${required}>`,
    }),
    renderField({
      id: 'username',
      label: 'Username',
      control: `<input id="username" name="username" type="text" maxlength="320" autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false" enterkeyhint="next" aria-describedby="username-error"${unchanged} value="${escapeHtml(row?.username ?? '')}"${required}>`,
    }),
    renderField({
      id: 'password',
      label: editing ? 'New password' : 'Password',
      control: `<div class="password-input"><input id="password" name="password" type="password" autocomplete="new-password" autocapitalize="none" autocorrect="off" spellcheck="false" enterkeyhint="next" aria-describedby="${editing ? 'password-hint ' : ''}password-error"${editing ? ' placeholder="Unchanged"' : required}><button class="password-toggle" type="button" data-password-toggle aria-controls="password" aria-pressed="false" aria-label="Show password">${EYE}</button></div>${passwordHint}`,
    }),
    renderField({
      id: 'title',
      label: 'Label',
      optional: true,
      control: `<input id="title" name="title" type="text" maxlength="200" autocomplete="off" enterkeyhint="done" aria-describedby="title-error"${labelUnchanged} value="${escapeHtml(label)}" placeholder="Personal">`,
    }),
  ];
  const actions = renderActionBar(
    `${renderButton({ label: editing ? 'Save changes' : 'Add login', variant: 'primary', pendingLabel: 'Saving…' })}${renderButton({ label: 'Cancel', variant: 'secondary', href: destination })}`,
  );
  return `${back}${renderPageHeader({ title: editing ? 'Edit login' : 'Add login' })}<form class="login-form" method="post" action="/logins/${editing ? 'update' : 'add'}" data-send data-track-changes>${row ? hiddenItem(row) : ''}${fields.join('')}${actions}</form>`;
}

function placeholder(): string {
  return `<div class="logins-placeholder">${renderIconTile('key')}<p>Select a login</p></div>`;
}

function selectedHandle(view: LoginsView): string | undefined {
  return view.kind === 'detail' || view.kind === 'edit' ? view.handle : undefined;
}

/** What opens beside the list: the open login, its edit form, the add form or nothing yet. */
function paneContent(state: LoginsPageState, words: AssistantWords): string {
  switch (state.view.kind) {
    case 'list':
      return placeholder();
    case 'add':
      return loginForm();
    case 'detail':
    case 'edit': {
      const handle = state.view.handle;
      const row = state.rows.find((entry) => entry.handle === handle);
      if (!row)
        return `${renderBackLink('/logins', 'Logins')}${renderEmptyState('This login is no longer saved', 'key')}`;
      return state.view.kind === 'edit' ? loginForm(row) : loginDetail(row, words);
    }
  }
}

function pageContent(state: LoginsPageState): string {
  const words = assistantWords(state.assistant);
  if (!state.available)
    return `${renderPageHeader({ title: 'Logins' })}${renderEmptyState('Saved logins can’t be opened right now', 'lock', `<p class="empty-note">Ask your operator.</p>${renderButton({ label: 'Try again', variant: 'secondary', href: '/logins' })}`, 'logins-unavailable')}`;
  const listing = state.view.kind === 'list';
  if (state.rows.length === 0) {
    // With nothing saved there is no list to show beside anything.
    if (listing)
      return `${renderPageHeader({ title: 'Logins' })}${renderEmptyState('No logins yet', 'key', addButton())}`;
    return `<div class="logins-pane">${paneContent(state, words)}</div>`;
  }
  return `<div class="logins-head">${listHeading(listing)}</div><div class="logins" data-split data-active="${listing ? 'list' : 'detail'}">${loginList(state.rows, selectedHandle(state.view), words)}<div class="logins-pane">${paneContent(state, words)}</div></div>`;
}

const STYLE = `
.logins-search { position: relative; margin-bottom: 12px; }
.logins-search > .icon { position: absolute; top: 50%; left: 14px; width: 18px; height: 18px; color: var(--faint); transform: translateY(-50%); pointer-events: none; }
#login-search { padding-left: 42px; }
#login-search::-webkit-search-cancel-button { cursor: pointer; }
.logins-stack .row-title { font-weight: 500; }
.login-line { display: flex; align-items: center; gap: 8px; min-width: 0; }
.login-line > .badge { flex-shrink: 0; height: 20px; padding-inline: 8px; font-size: 12px; }
/* Searching hides rows, so the stack rounds whichever rows remain at its ends. */
.logins-stack > li:nth-child(1 of :not([hidden])) { border-top-left-radius: 20px; border-top-right-radius: 20px; }
.logins-stack > li:nth-last-child(1 of :not([hidden])) { border-bottom-left-radius: 20px; border-bottom-right-radius: 20px; }
.logins-stack:not(:has(> li:not([hidden]))) { display: none; }
.logins-stack a.row[aria-current="page"] { background: var(--fill-strong); }
.logins-stack a.row[aria-current="page"] .row-chevron { color: var(--muted); }
#search-empty { gap: 12px; padding: 40px 20px; }
#search-empty h2 { font: var(--t-row); color: var(--muted); }
#search-empty .empty-icon { width: 40px; height: 40px; }
.logins-title { font: var(--t-h1); letter-spacing: var(--t-h1-tracking); }
.empty-note { margin-top: -12px; color: var(--muted); }

.kv .concealed { color: var(--muted); letter-spacing: .14em; }
#password-value { display: block; font: 500 15px/1.5 var(--mono); white-space: pre-wrap; overflow-wrap: anywhere; -webkit-user-select: text; user-select: text; }
.password-countdown { display: block; margin-top: 2px; color: var(--muted); font: var(--t-meta); font-variant-numeric: tabular-nums; }
.kv-row:has(#password-value) .kv-action .button, .kv-row:has(#login-username) .kv-action .button { min-width: 72px; }
.action-bar > form { display: flex; }

.login-form { max-width: 560px; }
.password-input { position: relative; }
.password-input input { padding-right: 52px; }
.password-toggle { position: absolute; top: 0; right: 0; display: grid; place-items: center; width: 48px; height: 100%; padding: 0; border: 0; border-radius: 0 12px 12px 0; background: transparent; color: var(--icon); }
.password-toggle .icon { width: 20px; height: 20px; }
.password-toggle .eye-closed, .password-toggle[aria-pressed="true"] .eye-open { display: none; }
.password-toggle[aria-pressed="true"] .eye-closed { display: block; }
.password-toggle:focus-visible { outline-offset: -4px; border-radius: 12px; }
.field-hint + .field-error:empty { min-height: 12px; }
.field .field-hint { margin-top: -2px; }

.logins-placeholder { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 14px; min-height: 360px; border-radius: 20px; box-shadow: inset 0 0 0 1px var(--line); color: var(--muted); font: var(--t-secondary); font-size: 14px; }

@media (hover: hover) and (pointer: fine) {
  .password-toggle:hover { color: var(--text); }
  .logins-stack a.row[aria-current="page"]:hover { background: var(--fill-strong); }
}

/* A desktop shows the list beside what is open; the list keeps its place while the page beside it changes. */
@media (min-width: 1024px) {
  .logins { display: grid; grid-template-columns: 360px minmax(0, 1fr); gap: 48px; align-items: start; }
  /* Tall enough to end at the bottom of the first screen, below the shell and the title row above it. */
  .logins-list { position: sticky; top: 24px; display: flex; flex-direction: column; max-height: max(320px, calc(100dvh - 228px)); }
  .logins-scroll { min-height: 0; margin: -4px; padding: 4px; overflow-y: auto; overscroll-behavior: contain; scrollbar-width: thin; }
  .logins-head .page-heading { margin-bottom: 32px; }
  .logins > .logins-pane > .back-link { display: none; }
  .logins > .logins-pane .page-heading { margin-bottom: 24px; }
  .logins > .logins-pane h1 { font-size: 30px; letter-spacing: -.03em; line-height: 1.15; }
  .logins > .logins-pane .page-metadata { margin-top: 8px; }
  .logins > .logins-pane #outcome { margin: -8px 0 24px; }
  .logins > .logins-pane > .empty-state { min-height: 360px; justify-content: center; }
  .logins > .logins-pane .action-bar { margin-top: 24px; }
  .logins > .logins-pane .login-form .action-bar { margin-top: 28px; }
}
/* Anything narrower shows one pane: the list, or what is open with a way back to it. */
@media (max-width: 1023px) {
  .logins[data-active="list"] > .logins-pane, .logins[data-active="detail"] > .logins-list { display: none; }
  main:not([data-view="list"]) > .logins-head { display: none; }
}
@media (max-width: 719px) {
  .logins-head a.button { width: 44px; min-height: 44px; padding: 0; border-radius: 14px; background: var(--fill-strong); color: var(--text); }
  .logins-head a.button .icon { width: 22px; height: 22px; margin: 0; }
  .logins-head a.button > span { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; }
  .logins-head .page-heading { margin-bottom: 20px; }
  .logins-search { margin-bottom: 16px; }
  .logins-title { font-size: 34px; }
  #password-value { font-size: 16px; }
  /* A shown password takes the row's full width, its actions moving up beside the label. */
  .kv-row:has(#password-value:not([hidden])) dd { grid-column: 1 / -1; }
  .kv-row:has(#password-value:not([hidden])) .kv-action { grid-row: 1; }
  .action-bar > form { flex: 1 1 0; }
  .password-toggle { border-radius: 0 14px 14px 0; }
  .empty-note { margin-top: -14px; }
}
`;

const TITLES = { add: 'Add login', edit: 'Edit login', detail: 'Login', list: 'Logins' } satisfies Record<
  LoginsView['kind'],
  string
>;

function documentTitle(state: LoginsPageState): string {
  const handle = selectedHandle(state.view);
  const row = handle && state.view.kind === 'detail' ? state.rows.find((entry) => entry.handle === handle) : undefined;
  return row ? displaySite(row.site) : TITLES[state.view.kind];
}

/** Render only host-approved display metadata; this module has no credential-value input. */
export function renderLoginsPage(state: LoginsPageState, shell: Shell, nonce: string): string {
  return renderPrincipalPage(
    {
      shell,
      page: '/logins',
      title: documentTitle(state),
      view: state.view.kind,
      // Beside the list, a form needs the full width; alone, it reads better narrow.
      narrow: state.available && state.rows.length === 0 && state.view.kind !== 'list',
      outcome: state.outcome,
      error: state.error,
      content: pageContent(state),
      noscript: 'Turn on JavaScript to show a password or to save or remove a login.',
      style: STYLE,
      script: LOGINS_PAGE_SCRIPT,
    },
    nonce,
  );
}
