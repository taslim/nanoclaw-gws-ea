import { TIMEZONE } from '../../../config.js';
import {
  escapeHtml,
  icon,
  isAppLogoId,
  renderActionBar,
  renderAppIcon,
  renderBackLink,
  renderBadge,
  renderButton,
  renderCopyButton,
  renderDisclosure,
  renderEmptyState,
  renderField,
  renderKeyValues,
  renderMenu,
  renderPageHeader,
  renderPrincipalPage,
  renderRow,
  renderSection,
  renderSegmented,
  renderStack,
  type AppMark,
  type KeyValue,
  type PageHeader,
  type Shell,
} from '../../gws-ea-web/kit/index.js';
import type { JobAppGrantSummary } from '../../gws-ea-chat-agents/job-app-grants.js';
import { hostOf } from '../admit.js';
import type { OperatorServer } from '../apply.js';
import type { ToolDefinition } from '../canonical.js';
import {
  catalogEntry,
  catalogEntryFor,
  isCanonicalCatalogEndpoint,
  isConfirmedByApp,
  type CatalogEntry,
} from '../catalog.js';
import type { DeviceSignInFailure, DeviceSignInView } from '../device-sign-in.js';
import { escapeInvisibleChars, hasAnyInvisible } from '../held-card.js';
import type { HeldAppCallPayload, PendingHeldCallItem } from '../held-calls.js';
import type { ConnectionsListing } from '../operations.js';
import { operatorServerHost } from '../operator.js';
import { shopDisplay } from '../shop-checkout.js';
import { CONNECTIONS_PAGE_SCRIPT } from './client.js';
import {
  APP_ID_PATTERN,
  NAME_MAX,
  toolLabelsHash,
  type AppPin,
  type ConnectionApp,
  type PinnedAppTool,
} from '../store.js';

/** An app's page is named by its id, or by its catalog entry's id while the entry has no app of its own. */
export type ConnectionsView =
  | { readonly kind: 'list' }
  | { readonly kind: 'add' }
  | { readonly kind: 'app' | 'rename'; readonly id: string }
  | { readonly kind: 'held'; readonly approvalId: string };

export type HeldResolution = 'approved' | 'declined' | 'expired' | 'already_resolved';

export interface HeldCallViewData {
  readonly approvalId: string;
  readonly payload: HeldAppCallPayload;
  readonly timezone: string;
  readonly resolution?: HeldResolution;
  /** The app as the store has it, for its icon and its action's words; absent when the store can't be read. */
  readonly app?: ConnectionApp;
  readonly definition?: ToolDefinition;
}

export interface ConnectionsPageState {
  readonly view: ConnectionsView;
  readonly listing: ConnectionsListing;
  readonly outcome: string;
  readonly error: boolean;
  /** The name a refused add is redisplayed with; the address never is, since it may carry a credential. */
  readonly addName?: string;
  readonly redirectUri: (app: ConnectionApp) => string;
  /** The gateway can find and remove an operator server's credentials, so Disconnect is offered. */
  readonly operatorDisconnect: boolean;
  /** The operator server whose disconnect just stopped part way, and the host the principal confirmed for it. */
  readonly retryServer?: { readonly key: string; readonly host: string };
  readonly heldCall?: HeldCallViewData;
  /** When each pending request expires, in the principal's own time, by its view id. */
  readonly heldExpiries?: ReadonlyMap<string, string>;
  readonly deviceSignIn?: DeviceSignInView;
  readonly browserPaymentActive?: boolean;
}

const ACRONYMS: Readonly<Record<string, string>> = {
  api: 'API',
  cd: 'CD',
  ci: 'CI',
  csv: 'CSV',
  eta: 'ETA',
  graphql: 'GraphQL',
  html: 'HTML',
  http: 'HTTP',
  https: 'HTTPS',
  id: 'ID',
  ids: 'IDs',
  json: 'JSON',
  mcp: 'MCP',
  oauth: 'OAuth',
  otp: 'OTP',
  pdf: 'PDF',
  pr: 'PR',
  prs: 'PRs',
  rsvp: 'RSVP',
  sms: 'SMS',
  sql: 'SQL',
  uri: 'URI',
  url: 'URL',
  urls: 'URLs',
  xml: 'XML',
};

const BOILERPLATE_REASONS: ReadonlySet<string> = new Set([
  'Set to ask first',
  'Set to run without asking',
  'Kept as ask first per your earlier choice',
]);

export const OPERATOR_NEEDED = 'Apps can’t be added or connected right now. Ask your operator.';
const DESCRIPTION_MAX = 160;
/** Past this many, the actions that need no answer fold away; the ones that ask stay open. */
const OPEN_GROUP_MAX = 6;

/** Formats a raw MCP identifier like `confirm_checkout` or `getOrderStatus` into sentence-case words. */
export function humanizeToolName(name: string): string {
  const normalized = name.replace(/graphql/giu, 'Graphql');
  const rawSegments = normalized.split(/[^A-Za-z0-9]+/u).filter((segment) => segment.length > 0);
  const words: string[] = [];
  for (const segment of rawSegments) {
    const parts = segment
      .replace(/([a-z0-9])([A-Z])/gu, '$1 $2')
      .replace(/([A-Z]+)([A-Z][a-z])/gu, '$1 $2')
      .split(/\s+/u);
    for (const part of parts) {
      if (part.length > 0) words.push(part);
    }
  }
  if (words.length === 0) return name;
  return words
    .map((word, index) => {
      const lower = word.toLowerCase();
      if (Object.hasOwn(ACRONYMS, lower)) return ACRONYMS[lower];
      if (index === 0) return `${lower.slice(0, 1).toUpperCase()}${lower.slice(1)}`;
      return lower;
    })
    .join(' ');
}

/** The app's own title for the tool, else the catalog's words for it, else its name made readable. */
export function toolTitle(
  entry: Pick<CatalogEntry, 'toolTitles'> | undefined,
  name: string,
  definition?: Pick<ToolDefinition, 'title' | 'annotations'>,
): string {
  const own = definition?.title?.trim() || definition?.annotations?.title?.trim();
  // Tool names are the app's, so one may be named like an Object property; only own keys are words for it.
  const catalog = entry?.toolTitles && Object.hasOwn(entry.toolTitles, name) ? entry.toolTitles[name] : undefined;
  return own || catalog || humanizeToolName(name);
}

function firstSentence(text: string): string {
  const line = text.trim().split(/\n/u)[0]?.trim() ?? '';
  const end = /[.!?](?=\s|$)/u.exec(line);
  const sentence = end ? line.slice(0, end.index + 1) : line;
  return sentence.length > DESCRIPTION_MAX ? `${sentence.slice(0, DESCRIPTION_MAX - 1).trimEnd()}…` : sentence;
}

/** What the tool does in a line: the sorter's summary, else the app's own first sentence; never toggle boilerplate. */
export function toolDescription(tool: PinnedAppTool): string {
  if (tool.label === null || tool.unsettled) return '';
  if (tool.summary && tool.summary.trim().length > 0) return tool.summary.trim();
  const described = tool.definition.description ? firstSentence(tool.definition.description) : '';
  if (described) return described;
  if (tool.reason && !BOILERPLATE_REASONS.has(tool.reason)) return tool.reason;
  return '';
}

export function sortToolsForDisplay(tools: readonly PinnedAppTool[]): readonly PinnedAppTool[] {
  return [...tools].sort((left, right) => {
    const leftAsk = left.label !== 'just_do' ? 0 : 1;
    const rightAsk = right.label !== 'just_do' ? 0 : 1;
    return leftAsk - rightAsk || left.name.localeCompare(right.name);
  });
}

/** Today's requests show only their time; any other day's show the day too. */
export function expiryText(expiresAt: string, timeZone: string, now: number): string {
  const day = (instant: number): string => new Date(instant).toLocaleDateString('en-CA', { timeZone });
  const at = Date.parse(expiresAt);
  const time = new Date(at).toLocaleTimeString('en-US', { timeZone, hour: 'numeric', minute: '2-digit' });
  if (day(at) === day(now)) return time;
  return `${new Date(at).toLocaleDateString('en-US', { timeZone, month: 'short', day: 'numeric' })}, ${time}`;
}

export function appPagePath(id: string): `/connections/app/${string}` {
  return `/connections/app/${encodeURIComponent(id)}`;
}

/** A catalog app shows its own logo; any other its name's first letter. */
export function appMark(name: string, entry: CatalogEntry | undefined): AppMark {
  return { name, ...(entry && isAppLogoId(entry.id) ? { logo: entry.id } : {}) };
}

/** A not-connected catalog app is listed with its entry under Available, and is still the principal's to open. */
export function listedApp(
  listing: ConnectionsListing,
  id: string,
): { readonly app: ConnectionApp; readonly entry?: CatalogEntry } | undefined {
  const app = listing.apps.find((candidate) => candidate.id === id);
  if (app) {
    const entry = catalogEntryFor(app);
    return entry ? { app, entry } : { app };
  }
  const available = listing.available?.find((candidate) => candidate.app?.id === id);
  return available?.app ? { app: available.app, entry: available.entry } : undefined;
}

const EXACT_APP_ID = new RegExp(`^${APP_ID_PATTERN}$`, 'u');

export type AppPageSubject =
  | { readonly app: ConnectionApp; readonly entry?: CatalogEntry }
  | { readonly app?: undefined; readonly entry: CatalogEntry };

/**
 * What an app's page shows: the app with that id, or for a catalog entry's id the entry's app when it has one, else
 * the entry itself while it is offered.
 */
export function appPageSubject(listing: ConnectionsListing, id: string): AppPageSubject | undefined {
  if (EXACT_APP_ID.test(id)) return listedApp(listing, id);
  const entry = catalogEntry(id);
  if (!entry) return undefined;
  const own = listing.apps.find((app) => catalogEntryFor(app) === entry);
  if (own) return { app: own, entry };
  const available = listing.available?.find((candidate) => candidate.entry.id === entry.id);
  if (!available) return undefined;
  return available.app ? { app: available.app, entry } : { entry };
}

/** The canonical page: an app's own id once it has one. */
export function subjectPath(subject: AppPageSubject): `/connections/app/${string}` {
  return appPagePath(subject.app ? subject.app.id : subject.entry.id);
}

function hiddenApp(app: ConnectionApp): string {
  return `<input type="hidden" name="id" value="${escapeHtml(app.id)}"><input type="hidden" name="version" value="${app.version}">`;
}

function notice(text: string): string {
  return `<p class="notice">${escapeHtml(text)}</p>`;
}

const BACK = renderBackLink('/connections', 'Connections');

/* ----- The list ----- */

function needItem(options: {
  readonly href: string;
  readonly mark: AppMark;
  readonly title: string;
  readonly summary?: string;
  readonly detail: string;
  readonly action: string;
  readonly urgent: boolean;
  readonly attribute: string;
}): string {
  const summary = options.summary ? `<span class="need-summary">${escapeHtml(options.summary)}</span>` : '';
  return `<li><a class="need" href="${escapeHtml(options.href)}" data-navigation ${options.attribute}>${renderAppIcon({ ...options.mark, size: 40 })}<span class="need-text"><span class="need-title">${escapeHtml(options.title)}</span>${summary}<span class="need-detail">${escapeHtml(options.detail)}</span></span><span class="button button-row ${options.urgent ? 'button-primary' : 'button-secondary'} need-action">${escapeHtml(options.action)}</span>${icon('arrow', 'need-chevron')}</a></li>`;
}

function heldNeed(item: PendingHeldCallItem, state: ConnectionsPageState): string {
  const { payload, viewId } = item;
  const app = state.listing.apps.find((candidate) => candidate.id === payload.appId);
  const entry = app ? catalogEntryFor(app) : undefined;
  const tool = state.listing.toolsByApp?.[payload.appId]?.find(
    (candidate) => candidate.name === payload.toolName && candidate.definitionHash === payload.definitionHash,
  );
  const expiry = state.heldExpiries?.get(viewId);
  const summary = payload.summary?.trim();
  return needItem({
    href: `/connections/held/${encodeURIComponent(viewId)}`,
    mark: appMark(app?.name ?? payload.appName, entry),
    title: toolTitle(entry, payload.toolName, tool?.definition),
    ...(summary ? { summary } : {}),
    detail: expiry ? `${payload.appName} · Expires ${expiry}` : payload.appName,
    action: 'Review',
    urgent: true,
    attribute: `data-held="${escapeHtml(viewId)}"`,
  });
}

/** Review is offered once every action is checked, on the app's page and on Home alike. */
export function needsReview(
  app: ConnectionApp,
  pin: AppPin | undefined,
  tools: readonly PinnedAppTool[] | undefined,
): boolean {
  const unsorted = !pin || (tools ?? []).some((tool) => tool.label === null || tool.unsettled);
  return app.status === 'connected' && pin?.needsReview === true && !unsorted;
}

function needsYou(state: ConnectionsPageState): string {
  const { listing } = state;
  const held = (listing.pendingApprovals ?? []).map((item) => heldNeed(item, state));
  const apps = listing.apps.flatMap((app) => {
    const mark = appMark(app.name, catalogEntryFor(app));
    const href = appPagePath(app.id);
    if (app.status === 'needs_reconnecting' && listing.canChange)
      return [
        needItem({
          href,
          mark,
          title: app.name,
          detail: 'Needs reconnecting',
          action: 'Reconnect',
          urgent: false,
          attribute: `data-need-app="${escapeHtml(app.id)}"`,
        }),
      ];
    if (needsReview(app, listing.pins?.[app.id], listing.toolsByApp?.[app.id]))
      return [
        needItem({
          href,
          mark,
          title: app.name,
          detail: 'Needs review',
          action: 'Review',
          urgent: false,
          attribute: `data-need-app="${escapeHtml(app.id)}"`,
        }),
      ];
    return [];
  });
  const items = [...held, ...apps];
  if (items.length === 0) return '';
  return renderSection({
    id: 'needs-you-heading',
    title: 'Needs you',
    body: `<ul class="needs">${items.join('')}</ul>`,
  });
}

function appRow(app: ConnectionApp, state: ConnectionsPageState): string {
  const { listing } = state;
  const entry = catalogEntryFor(app);
  const href = appPagePath(app.id);
  const trailing =
    app.status !== 'connected' && listing.canChange
      ? renderButton({
          label: app.status === 'needs_reconnecting' ? 'Reconnect' : 'Connect',
          variant: 'secondary',
          size: 'row',
          href,
          ariaLabel: `${app.status === 'needs_reconnecting' ? 'Reconnect' : 'Connect'} ${app.name}`,
        })
      : app.status === 'needs_reconnecting'
        ? renderBadge('Needs reconnecting', 'warning')
        : app.status === 'not_connected'
          ? renderBadge('Not connected')
          : needsReview(app, listing.pins?.[app.id], listing.toolsByApp?.[app.id])
            ? renderBadge('Needs review', 'accent')
            : undefined;
  return renderRow({
    title: app.name,
    sub: entry ? entry.goodForShort : app.host,
    lead: renderAppIcon({ ...appMark(app.name, entry), size: 40 }),
    href,
    ...(trailing ? { trailing } : {}),
    attributes: { 'data-app-row': app.id },
  });
}

/** A key like `ledgerly_books` is shown as words; a catalog app on its host goes by the app's own name. */
function operatorEntry(server: OperatorServer): CatalogEntry | undefined {
  const host = operatorServerHost(server);
  return host ? catalogEntryFor({ catalogId: null, transport: 'remote', host }) : undefined;
}

export function operatorDisplayName(key: string, host: string | undefined): string {
  const entry = host ? catalogEntryFor({ catalogId: null, transport: 'remote', host }) : undefined;
  return entry?.name ?? humanizeToolName(key);
}

function operatorName(server: OperatorServer): string {
  return operatorDisplayName(server.key, operatorServerHost(server));
}

/** The page names the host it showed, and the host disconnects only if main's entry still points there. */
function hiddenServer(server: OperatorServer): string {
  return `<input type="hidden" name="key" value="${escapeHtml(server.key)}"><input type="hidden" name="host" value="${escapeHtml(operatorServerHost(server) ?? '')}">`;
}

/** Names the server and its host only; which gateway credentials go is never shown. */
function operatorConfirmation(server: OperatorServer, assistant: string): string {
  const host = operatorServerHost(server);
  const access = host ? ` and saved access to ${host} will be removed` : '';
  return `data-confirm-title="${escapeHtml(`Disconnect ${operatorName(server)}?`)}" data-confirm-action="Disconnect" data-confirm-message="${escapeHtml(`${assistant} will stop using it${access}. Your operator can add it back.`)}"`;
}

function operatorAction(server: OperatorServer, index: number, state: ConnectionsPageState, assistant: string): string {
  if (!state.operatorDisconnect) return '<span class="row-note">Can’t disconnect</span>';
  // The principal already confirmed this disconnect, so trying again does not ask a second time, unless the entry
  // now points at a host other than the one they confirmed.
  if (state.retryServer?.key === server.key && state.retryServer.host === (operatorServerHost(server) ?? ''))
    return `<form method="post" action="/connections/disconnect-operator" data-send>${hiddenServer(server)}${renderButton({ label: 'Try again', variant: 'secondary', size: 'row', pendingLabel: 'Disconnecting…' })}</form>`;
  const name = operatorName(server);
  return renderMenu(
    `operator-menu-${index}`,
    `More for ${name}`,
    [
      `<form method="post" action="/connections/disconnect-operator" data-send ${operatorConfirmation(server, assistant)}>${hiddenServer(server)}<button type="submit" role="menuitem" tabindex="-1" data-pending-label="Disconnecting…" data-danger>Disconnect</button></form>`,
    ],
    name,
  );
}

/** Only the host is shown: an operator's address can carry a credential in its query. */
function operatorRow(server: OperatorServer, index: number, state: ConnectionsPageState, assistant: string): string {
  const entry = operatorEntry(server);
  const host = operatorServerHost(server);
  const name = operatorName(server);
  const sub = entry?.goodForShort ?? host;
  return renderRow({
    title: name,
    ...(sub ? { sub } : {}),
    lead: renderAppIcon({ ...appMark(name, entry), size: 40 }),
    trailing: operatorAction(server, index, state, assistant),
    attributes: { 'data-operator-row': server.key },
  });
}

/**
 * The card opens the app's page, where what it needs is said; Connect starts its sign-in at once, so it posts like a
 * sign-in rather than opening a view.
 */
function moreItem(entry: CatalogEntry, app: ConnectionApp | undefined, canChange: boolean): string {
  const connect = canChange
    ? `<form class="more-connect" method="post" action="/connections/catalog-connect" data-sign-in><input type="hidden" name="entry" value="${escapeHtml(entry.id)}">${renderButton({ label: 'Connect', variant: 'secondary', size: 'row', ariaLabel: `Connect ${entry.name}`, pendingLabel: 'Opening…' })}</form>`
    : '';
  return `<li class="more-item" data-entry="${escapeHtml(entry.id)}"><a class="more-link" href="${escapeHtml(appPagePath(app?.id ?? entry.id))}" data-navigation>${renderAppIcon({ ...appMark(entry.name, entry), size: 48 })}<span class="more-text"><span class="more-name">${escapeHtml(entry.name)}</span><span class="more-for">${escapeHtml(entry.goodForShort)}</span></span></a>${connect}</li>`;
}

function addItem(): string {
  return `<li class="more-item more-add"><a class="more-link" href="/connections/new" data-navigation><span class="more-plus" aria-hidden="true">${icon('plus')}</span><span class="more-text"><span class="more-name">Add a custom app</span></span>${icon('arrow', 'more-chevron')}</a></li>`;
}

function appList(state: ConnectionsPageState, assistant: string): string {
  const { apps, operators, canChange } = state.listing;
  const pending = state.listing.pendingApprovals ?? [];
  const available = state.listing.available ?? [];
  const heading = renderPageHeader({ title: 'Connections' });
  const unavailable = canChange ? '' : notice(OPERATOR_NEEDED);
  if (apps.length === 0 && operators.length === 0 && pending.length === 0 && available.length === 0)
    return `${heading}${unavailable}${renderEmptyState('No apps yet', 'apps', canChange ? renderButton({ label: 'Add app', variant: 'primary', icon: 'plus', href: '/connections/new' }) : '')}`;
  const yours = apps.length
    ? renderSection({
        id: 'your-apps-heading',
        title: 'Your apps',
        body: renderStack(apps.map((app) => appRow(app, state))),
      })
    : '';
  const operator = operators.length
    ? renderSection({
        id: 'operator-apps-heading',
        title: 'Set up by your operator',
        body: renderStack(operators.map((server, index) => operatorRow(server, index, state, assistant))),
      })
    : '';
  const more =
    available.length || canChange
      ? renderSection({
          id: 'more-apps-heading',
          title: apps.length || operators.length ? 'More apps' : 'Apps',
          body: `<ul class="more">${available.map(({ entry, app }) => moreItem(entry, app, canChange)).join('')}${canChange ? addItem() : ''}</ul>${canChange && available.length ? shareLine(`${assistant} will share data with the apps you connect.`) : ''}`,
        })
      : '';
  return `${heading}${unavailable}${needsYou(state)}${yours}${operator}${more}`;
}

/* ----- Adding a custom app ----- */

function addForm(state: ConnectionsPageState): string {
  const heading = `${BACK}${renderPageHeader({ title: 'Add a custom app' })}`;
  if (!state.listing.canChange) return `${heading}${notice(OPERATOR_NEEDED)}`;
  const url = renderField({
    id: 'url',
    label: 'Address',
    control:
      '<input id="url" name="url" type="url" inputmode="url" autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="https://example.com/mcp" required aria-describedby="url-error">',
  });
  const name = renderField({
    id: 'name',
    label: 'Name',
    optional: true,
    control: `<input id="name" name="name" type="text" maxlength="${NAME_MAX}" autocomplete="off" value="${escapeHtml(state.addName ?? '')}" aria-describedby="name-error">`,
  });
  const actions = renderActionBar(
    `${renderButton({ label: 'Add app', variant: 'primary', pendingLabel: 'Checking…' })}${renderButton({ label: 'Cancel', variant: 'secondary', href: '/connections', attributes: { class: 'button button-secondary form-cancel' } })}`,
  );
  return `${heading}<form method="post" action="/connections/add" data-send>${url}${name}${actions}</form>`;
}

/* ----- Connecting ----- */

function shareLine(sentence: string): string {
  return `<p class="trust-line">${icon('shield')}<span>${escapeHtml(sentence)}</span></p>`;
}

function primary(label: string, pendingLabel: string): string {
  return renderActionBar(renderButton({ label, variant: 'primary', pendingLabel }));
}

/** A server can reject a client on its own page without ever returning, so the entered details stay changeable. */
function changeClientForm(app: ConnectionApp): string {
  return `<form class="change-client" method="post" action="/connections/change-client" data-send>${hiddenApp(app)}${renderButton({ label: 'Change client details', variant: 'quiet', pendingLabel: 'Removing…' })}</form>`;
}

function inputField(id: string, name: string, label: string, type: 'text' | 'password', required: boolean): string {
  return renderField({
    id,
    label,
    optional: !required,
    control: `<input id="${id}" name="${name}" type="${type}" autocomplete="off" autocapitalize="none" spellcheck="false"${required ? ' required' : ''} aria-describedby="${id}-error">`,
  });
}

function connectForm(
  app: ConnectionApp,
  entry: CatalogEntry | undefined,
  verb: string,
  state: ConnectionsPageState,
  trust: string,
): string {
  const signInHost = (app.issuer === null ? undefined : hostOf(app.issuer)) ?? app.host;
  const signIn = entry ? verb : `Continue to ${signInHost}`;
  const canonicalEntry = entry && isCanonicalCatalogEndpoint(app, entry) ? entry : undefined;
  if (canonicalEntry?.supportsPastedToken) {
    const oauthReady =
      canonicalEntry.operatorOAuthClient !== undefined &&
      (state.listing.operatorOAuthEntries?.includes(canonicalEntry.id) === true || app.clientEntered);
    const oauthBlock = oauthReady
      ? `<form method="post" action="/connections/sign-in" data-sign-in>${hiddenApp(app)}${trust}${primary(`Sign in with ${canonicalEntry.name}`, 'Opening sign-in…')}</form>${app.clientEntered ? changeClientForm(app) : ''}`
      : '';
    const tokenTrust = oauthReady ? '' : trust;
    const tokenVerb = oauthReady ? 'Connect with personal access token' : verb;
    const tokenBlock = `<form method="post" action="/connections/connect" data-send>${hiddenApp(app)}${inputField('token', 'token', 'Personal access token', 'password', true)}${tokenTrust}${primary(tokenVerb, 'Checking…')}</form>`;
    return oauthBlock ? `${oauthBlock}${tokenBlock}` : tokenBlock;
  }
  switch (app.auth) {
    case 'none':
      return `<form method="post" action="/connections/connect" data-send>${hiddenApp(app)}${trust}${primary(verb, 'Connecting…')}</form>`;
    case 'token':
      return `<form method="post" action="/connections/connect" data-send>${hiddenApp(app)}${inputField('token', 'token', 'Access token', 'password', true)}${trust}${primary(verb, 'Checking…')}</form>`;
    case 'oauth':
      if (app.hasClient)
        return `<form method="post" action="/connections/sign-in" data-sign-in>${hiddenApp(app)}${trust}${primary(signIn, 'Opening sign-in…')}</form>${app.clientEntered ? changeClientForm(app) : ''}`;
      return `<form method="post" action="/connections/sign-in" data-sign-in>${hiddenApp(app)}<ol class="steps"><li><h2 class="step-title">Add this redirect address in ${escapeHtml(signInHost)}</h2><div class="copy-field"><code id="redirect-uri">${escapeHtml(state.redirectUri(app))}</code>${renderCopyButton('redirect-uri', 'Copy redirect address')}</div></li><li><h2 class="step-title">Enter the client details it gives you</h2>${inputField('client-id', 'clientId', 'Client ID', 'text', true)}${inputField('client-secret', 'clientSecret', 'Client secret', 'password', false)}</li></ol>${trust}${primary(signIn, 'Opening sign-in…')}</form>`;
  }
}

const DEVICE_ENDED = {
  expired: 'The sign-in expired before it was approved.',
  refused: 'The sign-in was declined.',
  failed: 'The sign-in couldn’t be read.',
  not_offered: 'This app isn’t available right now.',
} satisfies Record<DeviceSignInFailure, string>;

function catalogConnectForm(entry: CatalogEntry, label: string, pendingLabel: string, share: string): string {
  return `<form method="post" action="/connections/catalog-connect" data-sign-in><input type="hidden" name="entry" value="${escapeHtml(entry.id)}">${share}${primary(label, pendingLabel)}</form>`;
}

/**
 * The app's own sign-in: the principal opens it and approves a phrase there while the page polls. It never starts a
 * second sign-in while one waits; Try again starts one only after the last has ended.
 */
function deviceSignInPanel(
  app: ConnectionApp,
  entry: CatalogEntry,
  verb: string,
  view: DeviceSignInView | undefined,
  share: string,
): string {
  switch (view?.status) {
    case 'waiting':
      return `<div class="device" data-device-sign-in="${escapeHtml(app.id)}" data-device-state="waiting"><ol class="steps"><li><h2 class="step-title">Sign in to ${escapeHtml(entry.name)}</h2><a class="button button-primary" id="device-address" href="${escapeHtml(view.verificationUrl)}" target="_blank" rel="noopener noreferrer"><span>Open ${escapeHtml(entry.name)}</span>${icon('external')}</a></li><li><h2 class="step-title">Approve this phrase</h2><div class="copy-field phrase"><code id="device-phrase">${escapeHtml(view.phrase)}</code>${renderCopyButton('device-phrase', 'Copy phrase')}</div></li></ol><p class="device-status" role="status"><span class="spinner" aria-hidden="true"></span><span>Waiting for you to approve in ${escapeHtml(entry.name)}</span></p></div>`;
    case 'ended':
      return `${notice(`${DEVICE_ENDED[view.reason]} Nothing changed.`)}${catalogConnectForm(entry, 'Try again', 'Starting…', share)}`;
    case 'idle':
    case 'connected':
    case undefined:
      return catalogConnectForm(entry, verb, 'Starting…', share);
  }
}

function connectPanel(subject: AppPageSubject, state: ConnectionsPageState, assistant: string): string {
  if (!state.listing.canChange) return notice(OPERATOR_NEEDED);
  const { app, entry } = subject;
  const reconnecting = app?.status === 'needs_reconnecting';
  const verb = reconnecting ? 'Reconnect' : 'Connect';
  const name = subject.app ? subject.app.name : subject.entry.name;
  const share = reconnecting ? '' : shareLine(shareSentence(assistant, name, entry !== undefined));
  if (!app) return catalogConnectForm(entry, verb, 'Opening…', share);
  if (app.transport === 'host_cli' && entry) return deviceSignInPanel(app, entry, verb, state.deviceSignIn, share);
  return connectForm(app, entry, verb, state, share);
}

/**
 * Said beside the button that first connects an app, since connecting is what lets data reach it; reconnecting renews
 * what was already agreed. An app the operator never reviewed is also the principal's to trust.
 */
function shareSentence(assistant: string, name: string, reviewed: boolean): string {
  return reviewed
    ? `${assistant} will share data with ${name}.`
    : `${assistant} will share data with ${name}, so only connect apps you trust.`;
}

/* ----- An app's page ----- */

function removeConfirmation(app: ConnectionApp, assistant: string): string {
  return `data-confirm-title="${escapeHtml(`Remove ${app.name}?`)}" data-confirm-action="Remove" data-confirm-message="${escapeHtml(`${assistant} will lose access, and its saved sign-in and client details will be deleted. You can add it again anytime.`)}"`;
}

function menuForm(action: string, app: ConnectionApp, label: string, pending: string, confirm?: string): string {
  return `<form method="post" action="${action}" data-send${confirm ? ` ${confirm}` : ''}>${hiddenApp(app)}<button type="submit" role="menuitem" tabindex="-1" data-pending-label="${pending}"${confirm ? ' data-danger' : ''}>${label}</button></form>`;
}

/** Remove also forgets client details the principal may have registered elsewhere, so it asks; Connect undoes Disconnect. */
function appMenu(app: ConnectionApp, assistant: string): string {
  return renderMenu(
    'app-menu',
    `More for ${app.name}`,
    [
      `<a role="menuitem" tabindex="-1" href="${escapeHtml(`${appPagePath(app.id)}/rename`)}" data-navigation data-rename>Rename</a>`,
      ...(app.status === 'not_connected'
        ? []
        : [menuForm('/connections/disconnect', app, 'Disconnect', 'Disconnecting…')]),
      menuForm('/connections/delete', app, 'Remove', 'Removing…', removeConfirmation(app, assistant)),
    ],
    app.name,
  );
}

function renameField(app: ConnectionApp): string {
  return renderField({
    id: 'name',
    label: 'Name',
    control: `<input id="name" name="name" type="text" maxlength="${NAME_MAX}" autocomplete="off" required value="${escapeHtml(app.name)}" aria-describedby="name-error">`,
  });
}

/** Opened from the menu; without a script the menu's Rename opens the rename page instead. */
function renameDialog(app: ConnectionApp): string {
  return `<dialog id="rename-dialog" class="rename-dialog" aria-labelledby="rename-heading"><div class="sheet-grab" data-sheet-grab aria-hidden="true"></div><form method="post" action="/connections/rename" data-send><h2 id="rename-heading">Rename ${escapeHtml(app.name)}</h2>${hiddenApp(app)}${renameField(app)}<div class="dialog-actions"><button class="button button-secondary" type="button" data-dialog-close>Cancel</button>${renderButton({ label: 'Save', variant: 'primary', pendingLabel: 'Saving…' })}</div></form></dialog>`;
}

function isCustom(app: ConnectionApp, entry: CatalogEntry | undefined): boolean {
  return !entry && app.transport === 'remote';
}

/** A custom app's address shows under its name, unless its page lists it among its facts. */
function appHeader(subject: AppPageSubject, assistant: string, showAddress: boolean): string {
  const { app, entry } = subject;
  const name = subject.app ? subject.app.name : subject.entry.name;
  const header: PageHeader = {
    title: name,
    app: appMark(name, entry),
    ...(app?.status === 'needs_reconnecting'
      ? { status: { label: 'Needs reconnecting', tone: 'warning' as const } }
      : {}),
    ...(app && showAddress && isCustom(app, entry)
      ? { meta: `<span class="app-address">${escapeHtml(app.host)}</span>` }
      : {}),
    ...(app ? { actions: appMenu(app, assistant) } : {}),
  };
  return `${BACK}${renderPageHeader(header)}`;
}

function toolRow(app: ConnectionApp, entry: CatalogEntry | undefined, tool: PinnedAppTool): string {
  const checking = tool.label === null || tool.unsettled;
  const state = checking ? 'checking' : tool.label === 'just_do' ? 'just_do' : 'ask_first';
  const title = toolTitle(entry, tool.name, tool.definition);
  const description = toolDescription(tool);
  const confirmed = entry !== undefined && isConfirmedByApp(entry, tool.name);
  const desc = checking
    ? '<span class="tool-desc" data-tool-desc>Checking…</span>'
    : `<span class="tool-desc" data-tool-desc${description ? '' : ' hidden'}>${escapeHtml(description)}</span>`;
  const choice = renderSegmented({
    label: title,
    name: 'label',
    value: tool.label ?? undefined,
    options: [
      { value: 'ask_first', label: 'Ask first' },
      { value: 'just_do', label: confirmed && entry ? `In ${entry.name}` : 'Just do it' },
    ],
  });
  return `<li class="row tool-row" data-tool-row="${escapeHtml(tool.name)}" data-tool-hash="${escapeHtml(tool.definitionHash)}" data-tool-state="${state}"><span class="tool-text"><span class="tool-title"><span class="tool-name">${escapeHtml(title)}</span><code class="tool-slug">${escapeHtml(tool.name)}</code></span>${desc}</span><form class="tool-choice" method="post" action="/connections/tool-label" data-tool-switch><input type="hidden" name="id" value="${escapeHtml(app.id)}"><input type="hidden" name="tool" value="${escapeHtml(tool.name)}"><input type="hidden" name="definitionHash" value="${escapeHtml(tool.definitionHash)}">${choice}</form></li>`;
}

function toolGroup(id: string, title: string, rows: readonly string[], fold: boolean): string {
  if (rows.length === 0) return '';
  const stack = renderStack(rows);
  if (fold)
    return `<details class="tool-group tool-group-fold" data-tool-group="${id}"><summary class="tool-group-title"><span>${escapeHtml(title)}</span><span class="tool-group-count">${rows.length}</span>${icon('chevron-down')}</summary>${stack}</details>`;
  return `<section class="tool-group" data-tool-group="${id}" aria-labelledby="tools-${id}"><h3 class="tool-group-title" id="tools-${id}">${escapeHtml(title)}</h3>${stack}</section>`;
}

/**
 * What the app may do, by what each action needs: those that ask the principal first, those the assistant just does,
 * and those the app itself asks the principal about. A row stays where it is when its choice changes, so the list
 * never moves under the principal's hand; the groups settle on the next load.
 */
function toolGroups(app: ConnectionApp, entry: CatalogEntry | undefined, tools: readonly PinnedAppTool[]): string {
  const sorted = sortToolsForDisplay(tools);
  const confirmed = sorted.filter((tool) => entry !== undefined && isConfirmedByApp(entry, tool.name));
  const rest = sorted.filter((tool) => !confirmed.includes(tool));
  const ask = rest.filter((tool) => tool.label !== 'just_do').map((tool) => toolRow(app, entry, tool));
  const just = rest.filter((tool) => tool.label === 'just_do').map((tool) => toolRow(app, entry, tool));
  const appAsks = confirmed.map((tool) => toolRow(app, entry, tool));
  return `${toolGroup('ask', 'Asks you first', ask, false)}${toolGroup('just', 'Just does it', just, just.length > OPEN_GROUP_MAX)}${entry ? toolGroup('app', `${entry.name} asks you`, appAsks, false) : ''}`;
}

function toolsSkeleton(): string {
  const row =
    '<li class="row tool-row skeleton-row" aria-hidden="true"><span class="tool-text"><span class="skeleton-bar skeleton-title"></span><span class="skeleton-bar skeleton-desc"></span></span><span class="skeleton-choice"></span></li>';
  return `<div class="tool-group" aria-busy="true">${renderStack(Array.from({ length: 4 }, () => row))}</div>`;
}

function reviewCard(
  app: ConnectionApp,
  pin: AppPin | undefined,
  labelsHash: string,
  show: boolean,
  assistant: string,
): string {
  return `<form class="card card-lifted review-card" method="post" action="/connections/review-tools" data-send data-review-form${show ? '' : ' hidden'}><input type="hidden" name="id" value="${escapeHtml(app.id)}"><input type="hidden" name="listHash" value="${escapeHtml(pin?.listHash ?? '')}" data-review-list-hash><input type="hidden" name="labelsHash" value="${escapeHtml(labelsHash)}" data-review-labels-hash><p class="card-title">${escapeHtml(`Check what ${assistant} can do in ${app.name}`)}</p>${renderActionBar(renderButton({ label: 'Looks right', variant: 'primary', pendingLabel: 'Saving…' }))}</form>`;
}

function dateText(iso: string): string {
  return new Date(iso).toLocaleDateString('en-US', {
    timeZone: TIMEZONE,
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

function appSide(
  app: ConnectionApp,
  entry: CatalogEntry | undefined,
  assistant: string,
  browserPaymentActive?: boolean,
): string {
  const facts: KeyValue[] = [
    { label: 'Status', value: app.status === 'connected' ? 'Connected' : 'Needs reconnecting' },
    { label: 'Added', value: dateText(app.createdAt) },
    ...(entry?.id === 'link' && app.status === 'connected' && browserPaymentActive === true
      ? [{ label: 'Browser checkouts', value: 'Active — you approve each payment in Link' }]
      : []),
    ...(isCustom(app, entry) ? [{ label: 'Address', value: app.host, mono: true }] : []),
  ];
  const disconnect = `<form method="post" action="/connections/disconnect" data-send>${hiddenApp(app)}${renderButton({ label: 'Disconnect', variant: 'secondary', pendingLabel: 'Disconnecting…' })}</form>`;
  const remove = `<form method="post" action="/connections/delete" data-send ${removeConfirmation(app, assistant)}>${hiddenApp(app)}${renderButton({ label: 'Remove', variant: 'danger', pendingLabel: 'Removing…' })}</form>`;
  return `<aside class="app-side" aria-label="${escapeHtml(`About ${app.name}`)}">${renderKeyValues(facts)}<div class="app-side-actions">${disconnect}${remove}</div></aside>`;
}

function jobGrantRow(app: ConnectionApp, grant: JobAppGrantSummary): string {
  const details = [...grant.scopeLines, `Tools: ${grant.tools.join(', ')}`].join(' · ');
  const revoke = `<form method="post" action="/connections/revoke-job-grant" data-send><input type="hidden" name="id" value="${escapeHtml(app.id)}"><input type="hidden" name="agentGroupId" value="${escapeHtml(grant.agentGroupId)}">${renderButton({ label: 'Revoke', variant: 'danger', size: 'row', ariaLabel: `Revoke ${app.name} access for ${grant.chatName}`, pendingLabel: 'Revoking…' })}</form>`;
  return renderRow({
    title: grant.chatName,
    sub: details,
    trailing: revoke,
    attributes: { 'data-job-grant-row': grant.agentGroupId },
  });
}

function jobGrantsSection(app: ConnectionApp, grants: readonly JobAppGrantSummary[] | undefined): string {
  if (!grants || grants.length === 0) return '';
  return renderSection({
    id: 'job-grants-heading',
    title: 'Job agents',
    body: renderStack(grants.map((grant) => jobGrantRow(app, grant))),
  });
}

function connectedPage(
  subject: { readonly app: ConnectionApp; readonly entry?: CatalogEntry },
  state: ConnectionsPageState,
  assistant: string,
): string {
  const { app, entry } = subject;
  const pin = state.listing.pins?.[app.id];
  const tools = sortToolsForDisplay(state.listing.toolsByApp?.[app.id] ?? []);
  const connected = app.status === 'connected';
  const checking = connected && (!pin || tools.some((tool) => tool.label === null || tool.unsettled));
  const showReview = Boolean(connected && pin && !checking && pin.needsReview);
  const reconnect =
    app.status === 'needs_reconnecting'
      ? `<div class="card card-lifted reconnect-card"><p class="card-title">${escapeHtml(`${assistant} can’t use ${app.name} until you reconnect it`)}</p>${connectPanel(subject, state, assistant)}</div>`
      : '';
  const body = !pin
    ? toolsSkeleton()
    : tools.length > 0
      ? toolGroups(app, entry, tools)
      : `<div class="tools-empty" data-tools-empty>${escapeHtml(`${app.name} lists no actions.`)}</div>`;
  const grants = jobGrantsSection(app, state.listing.jobGrantsByApp?.[app.id]);
  const main = `<section class="app-main" aria-labelledby="tools-heading"><h2 class="section-title" id="tools-heading">${escapeHtml(`What ${assistant} can do`)}</h2><div class="tools-body" data-tools-body>${body}</div>${grants}</section>`;
  return `<div class="app-view" data-tools-app="${escapeHtml(app.id)}" data-tools-status="${app.status}" data-tools-polling="${checking ? 'true' : 'false'}" data-tools-list-hash="${escapeHtml(pin?.listHash ?? '')}">${appHeader(subject, assistant, false)}${reconnect}${reviewCard(app, pin, toolLabelsHash(tools), showReview, assistant)}<div class="app-columns">${main}${appSide(app, entry, assistant, state.browserPaymentActive)}</div>${renameDialog(app)}</div>`;
}

function connectPage(subject: AppPageSubject, state: ConnectionsPageState, assistant: string): string {
  const { entry } = subject;
  const lead = entry ? `<p class="app-lead">${escapeHtml(entry.goodFor)}</p>` : '';
  const fact = entry?.requirements ? `<p class="app-fact">${escapeHtml(entry.requirements)}</p>` : '';
  const dialog = subject.app ? renameDialog(subject.app) : '';
  return `<div class="app-connect">${appHeader(subject, assistant, true)}${lead}${fact}<div class="connect-panel">${connectPanel(subject, state, assistant)}</div>${dialog}</div>`;
}

/** A connected app, or one whose connection lapsed with its actions still known, shows what it can do. */
function showsTools(
  subject: AppPageSubject,
  listing: ConnectionsListing,
): subject is { readonly app: ConnectionApp; readonly entry?: CatalogEntry } {
  const { app } = subject;
  if (!app) return false;
  return app.status === 'connected' || (app.status === 'needs_reconnecting' && listing.pins?.[app.id] !== undefined);
}

function appMissing(): string {
  return `${BACK}${renderEmptyState('App not found', 'apps', renderButton({ label: 'All apps', variant: 'secondary', href: '/connections' }))}`;
}

function renameView(app: ConnectionApp): string {
  const actions = renderActionBar(
    `${renderButton({ label: 'Save', variant: 'primary', pendingLabel: 'Saving…' })}${renderButton({ label: 'Cancel', variant: 'secondary', href: appPagePath(app.id), attributes: { class: 'button button-secondary form-cancel' } })}`,
  );
  return `${renderBackLink(appPagePath(app.id), app.name)}${renderPageHeader({ title: `Rename ${app.name}` })}<form method="post" action="/connections/rename" data-send data-track-changes>${hiddenApp(app)}${renameField(app)}${actions}</form>`;
}

/* ----- A held request ----- */

/**
 * Losslessly indents a valid JSON object/array without parsing numbers through IEEE-754 (preserving 64-bit IDs
 * and exact decimal notation) and returns whether the decoded JSON tree contains any invisible characters.
 */
function formatLosslessJson(raw: string): { readonly text: string; readonly decodedHasInvisible: boolean } {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
    return { text: raw, decodedHasInvisible: false };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return { text: raw, decodedHasInvisible: false };
  }
  if (parsed === null || typeof parsed !== 'object') {
    return { text: raw, decodedHasInvisible: false };
  }
  const decodedHasInvisible = hasAnyInvisible(parsed);
  let out = '';
  let indent = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') continue;
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '{' || ch === '[') {
      let look = i + 1;
      while (look < trimmed.length && /\s/u.test(trimmed[look]!)) look += 1;
      const closing = ch === '{' ? '}' : ']';
      if (trimmed[look] === closing) {
        out += `${ch}${closing}`;
        i = look;
      } else {
        indent += 1;
        out += `${ch}\n${'  '.repeat(indent)}`;
      }
      continue;
    }
    if (ch === '}' || ch === ']') {
      indent = Math.max(0, indent - 1);
      out += `\n${'  '.repeat(indent)}${ch}`;
      continue;
    }
    if (ch === ',') {
      out += `,\n${'  '.repeat(indent)}`;
      continue;
    }
    if (ch === ':') {
      out += ': ';
      continue;
    }
    out += ch;
  }
  return { text: out, decodedHasInvisible };
}

/**
 * The members of a JSON object as written, each value's own text kept, so a 64-bit number or an exact decimal is
 * shown as sent. Undefined for anything but a valid object.
 */
function objectMembers(raw: string): readonly { readonly key: string; readonly value: string }[] | undefined {
  const text = raw.trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return undefined;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const members: { key: string; value: string }[] = [];
  let index = text.indexOf('{') + 1;
  const skipSpace = (): void => {
    while (index < text.length && /\s/u.test(text[index]!)) index += 1;
  };
  const readString = (): string => {
    const start = index;
    index += 1;
    while (index < text.length && text[index] !== '"') index += text[index] === '\\' ? 2 : 1;
    index += 1;
    return text.slice(start, index);
  };
  for (;;) {
    skipSpace();
    if (text[index] !== '"') break;
    const key = JSON.parse(readString()) as string;
    skipSpace();
    index += 1;
    skipSpace();
    const start = index;
    let depth = 0;
    while (index < text.length) {
      const ch = text[index]!;
      if (ch === '"') {
        readString();
        continue;
      }
      if (ch === '{' || ch === '[') depth += 1;
      else if (ch === '}' || ch === ']') {
        if (depth === 0) break;
        depth -= 1;
      } else if (ch === ',' && depth === 0) break;
      index += 1;
    }
    members.push({ key, value: text.slice(start, index).trim() });
    if (text[index] === ',') index += 1;
  }
  return members;
}

interface ShownValues {
  readonly pairs: readonly KeyValue[] | undefined;
  readonly raw: string;
  readonly hidden: boolean;
}

/** Every value is shown with invisible characters spelled out, and the raw form keeps the text exactly as sent. */
function shownValues(text: string): ShownValues {
  const rawOut = escapeInvisibleChars(text);
  const formatted = rawOut.hasInvisible ? undefined : formatLosslessJson(text);
  const rawShown = formatted ? escapeInvisibleChars(formatted.text) : rawOut;
  let hidden = rawOut.hasInvisible || rawShown.hasInvisible || formatted?.decodedHasInvisible === true;
  const members = objectMembers(text);
  // Keys that read the same in words, like account_id and accountId, are shown exactly as sent.
  const worded = new Map<string, number>();
  for (const { key } of members ?? []) {
    const words = humanizeToolName(key);
    worded.set(words, (worded.get(words) ?? 0) + 1);
  }
  const pairs = members?.map(({ key, value }): KeyValue => {
    const keyOut = escapeInvisibleChars(key);
    if (keyOut.hasInvisible) hidden = true;
    const words = humanizeToolName(key);
    const label = keyOut.hasInvisible || (worded.get(words) ?? 0) > 1 ? keyOut.rendered : words;
    if (value.startsWith('"')) {
      const decoded = escapeInvisibleChars(JSON.parse(value) as string);
      if (decoded.hasInvisible) hidden = true;
      return { label, value: decoded.rendered };
    }
    if (value.startsWith('{') || value.startsWith('[')) {
      const nested = escapeInvisibleChars(formatLosslessJson(value).text);
      if (nested.hasInvisible) hidden = true;
      return { label, value: nested.rendered, valueHtml: `<pre class="kv-pre">${escapeHtml(nested.rendered)}</pre>` };
    }
    return { label, value, mono: true };
  });
  return { pairs, raw: rawShown.rendered, hidden };
}

function valuesBlock(values: ShownValues, label: string, rawId?: string): string {
  const pairs = values.pairs
    ? values.pairs.length
      ? renderKeyValues(values.pairs, label)
      : '<p class="held-none">Nothing else</p>'
    : '';
  const copy = rawId ? renderCopyButton(rawId, 'Copy arguments') : '';
  const raw = `<div class="raw">${copy}<pre class="raw-code"${rawId ? ` id="${rawId}"` : ''}>${escapeHtml(values.raw)}</pre></div>`;
  return `${pairs}${values.pairs ? renderDisclosure('Show raw', raw) : raw}`;
}

function decisionForm(viewId: string, decision: 'approve' | 'reject'): string {
  const approve = decision === 'approve';
  return `<form method="post" action="/connections/held-decision" data-send><input type="hidden" name="viewId" value="${escapeHtml(viewId)}"><input type="hidden" name="decision" value="${decision}">${renderButton({ label: approve ? 'Approve' : 'Decline', variant: approve ? 'primary' : 'secondary', pendingLabel: approve ? 'Approving…' : 'Declining…' })}</form>`;
}

export function heldResolutionText(resolution: HeldResolution, assistant: string): string {
  switch (resolution) {
    case 'approved':
      return `Approved. ${assistant} has the result.`;
    case 'declined':
      return 'Declined. Nothing was sent.';
    case 'expired':
      return 'This request expired. Nothing was sent.';
    case 'already_resolved':
      return 'Already answered. Nothing else was sent.';
  }
}

function heldCallView(held: HeldCallViewData, assistant: string): string {
  const { payload, resolution, app } = held;
  const entry = app ? catalogEntryFor(app) : undefined;
  const title = toolTitle(entry, payload.toolName, held.definition);
  const mark = appMark(app?.name ?? payload.appName, entry);
  const expiry = resolution
    ? ''
    : `<span aria-hidden="true">·</span><span>Expires ${escapeHtml(expiryText(payload.expiresAt, held.timezone, Date.now()))}</span>`;
  const meta = `<p class="held-meta">${renderAppIcon({ ...mark, size: 24 })}<span>${escapeHtml(payload.appName)}</span>${expiry}</p>`;
  const summary = payload.summary?.trim()
    ? `<p class="held-summary">${escapeHtml(escapeInvisibleChars(payload.summary.trim()).rendered)}</p>`
    : '';
  const heading = renderPageHeader({ title });
  if (resolution) {
    const mark =
      resolution === 'approved'
        ? `<span class="resolved-mark is-done">${icon('check')}</span>`
        : '<span class="resolved-mark"></span>';
    return `${BACK}<div class="held-main">${heading}${meta}</div><div class="held-resolved">${mark}<p>${escapeHtml(heldResolutionText(resolution, assistant))}</p><a class="resolved-link" href="/connections" data-navigation>Back to Connections</a></div>`;
  }
  const shopOrder =
    payload.toolName === 'complete_checkout' && (payload.shopTermsHash !== undefined || entry?.id === 'shop');
  const reviewValues = (text: string) => shownValues(shopOrder ? shopDisplay(text) : text);
  const args = reviewValues(payload.canonicalArgs);
  const context = payload.appContext ? reviewValues(payload.appContext.text) : undefined;
  const hiddenNotice =
    args.hidden || context?.hidden === true
      ? '<p class="notice"><span><strong>Hidden characters detected.</strong> Shown as [U+...] below.</span></p>'
      : '';
  const fromApp =
    payload.appContext && context
      ? `<h3 class="held-sub">From ${escapeHtml(payload.appName)}</h3>${valuesBlock(context, `From ${payload.appName}`)}<p class="held-source"><code>${escapeHtml(payload.appContext.toolName)}</code></p>`
      : '';
  const custom = !entry;
  const source = `<p class="held-source"><code>${escapeHtml(payload.toolName)}</code>${custom ? `<span aria-hidden="true">·</span><span>${escapeHtml(payload.appHost)}</span>` : ''}</p>`;
  const details = `<aside class="held-details" aria-labelledby="held-details-heading"><h2 class="section-title" id="held-details-heading">Details</h2>${hiddenNotice}${valuesBlock(args, 'Details', shopOrder ? undefined : 'held-args-code')}${source}${fromApp}</aside>`;
  const actions = renderActionBar(
    `${decisionForm(held.approvalId, 'approve')}${decisionForm(held.approvalId, 'reject')}`,
  );
  if (shopOrder) return `${BACK}<div class="held-main">${heading}${summary}${meta}${details}${actions}</div>`;
  return `${BACK}<div class="held"><div class="held-main">${heading}${summary}${meta}${actions}</div>${details}</div>`;
}

function pageContent(state: ConnectionsPageState, assistant: string): string {
  const { view } = state;
  switch (view.kind) {
    case 'list':
      return appList(state, assistant);
    case 'add':
      return addForm(state);
    case 'app': {
      const subject = appPageSubject(state.listing, view.id);
      if (!subject) return appMissing();
      return showsTools(subject, state.listing)
        ? connectedPage(subject, state, assistant)
        : connectPage(subject, state, assistant);
    }
    case 'rename': {
      const listed = listedApp(state.listing, view.id);
      return listed ? renameView(listed.app) : appMissing();
    }
    case 'held':
      return state.heldCall ? heldCallView(state.heldCall, assistant) : appMissing();
  }
}

/** Narrow for a form or a connect step: one column reads best there at every width. */
function isNarrow(state: ConnectionsPageState): boolean {
  const { view } = state;
  if (view.kind === 'add' || view.kind === 'rename') return true;
  if (view.kind !== 'app') return false;
  const subject = appPageSubject(state.listing, view.id);
  return subject !== undefined && !showsTools(subject, state.listing);
}

/*
 * Lists: what needs the principal as lifted cards, their apps as one stack, apps to connect as a grid of cards on a
 * desktop. An app's page puts what it can do beside its facts on a desktop; a held request puts the decision beside
 * its details. A phone gets one column of rows, with each view's main action pinned within reach.
 */
const STYLE = `
.notice + .section, .notice + .empty-state { margin-top: 32px; }

.needs { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; padding: 0; list-style: none; }
.need {
  display: flex;
  align-items: center;
  gap: 16px;
  height: 100%;
  min-height: 88px;
  padding: 20px;
  border-radius: 20px;
  background: var(--surface);
  box-shadow: var(--shadow-float);
  transition: transform .14s var(--ease-out), box-shadow .2s ease;
}
.need:active { transform: scale(.99); }
.need-text { display: flex; flex: 1; flex-direction: column; gap: 3px; min-width: 0; }
.need-title { font: var(--t-card); letter-spacing: -.015em; overflow-wrap: anywhere; }
.need-summary { color: var(--text); font-size: 14px; line-height: 1.45; overflow: hidden; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow-wrap: anywhere; }
.need-detail { color: var(--muted); font: var(--t-secondary); font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.need-summary + .need-detail { margin-top: 2px; }
.need-action { flex-shrink: 0; }
.need-chevron { display: none; width: 16px; height: 16px; color: var(--faint); }

.more { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 16px; padding: 0; list-style: none; }
.more-item {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 20px;
  min-height: 200px;
  padding: 20px;
  border-radius: 20px;
  background: var(--fill);
  transition: background-color .15s ease, transform .14s var(--ease-out);
}
.more-item:has(> .more-link:active) { transform: scale(.99); }
.more-link { display: flex; flex: 1; flex-direction: column; align-items: flex-start; gap: 16px; width: 100%; min-width: 0; border-radius: inherit; }
.more-link::after { content: ""; position: absolute; inset: 0; border-radius: inherit; }
.more-link:focus-visible { outline: none; }
.more-link:focus-visible::after { outline: 2px solid var(--accent); outline-offset: 2px; }
.more-text { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
.more-name { font: var(--t-card); letter-spacing: -.015em; }
.more-for { color: var(--muted); font: var(--t-secondary); }
.more-connect { position: relative; z-index: 1; }
.more-chevron { display: none; width: 16px; height: 16px; color: var(--faint); }
.more-add { justify-content: center; background: transparent; box-shadow: inset 0 0 0 1px var(--line-strong); }
.more-add .more-link { flex: 0; }
.more-plus { display: grid; place-items: center; width: 48px; height: 48px; border-radius: 11px; background: var(--fill); color: var(--icon); }
.more-plus .icon { width: 22px; height: 22px; }
.more-add .more-name { font: var(--t-row); letter-spacing: -.01em; }

.app-address { font-family: var(--mono); font-size: 12.5px; }
.app-view .page-heading, .app-connect .page-heading { margin-bottom: 32px; }
.app-columns { display: grid; grid-template-columns: minmax(0, 680px) minmax(240px, 1fr); gap: 56px; align-items: start; }
.app-main .section-title { margin-bottom: 20px; }
.app-side { position: sticky; top: 32px; display: flex; flex-direction: column; gap: 16px; }
.app-side .kv-row { flex-direction: column; align-items: stretch; gap: 2px; min-height: 0; padding: 12px 16px; }
.app-side .kv-row dt { flex: none; font-size: 13px; }
.app-side-actions { display: flex; flex-direction: column; gap: 8px; }
.app-side-actions .button { width: 100%; }

.review-card, .reconnect-card { display: flex; align-items: center; gap: 16px 24px; margin-bottom: 40px; padding: 20px 20px 20px 24px; }
.review-card .card-title, .reconnect-card .card-title { flex: 1; min-width: 0; }
.review-card .action-bar, .reconnect-card .action-bar { flex-shrink: 0; margin: 0; }
.reconnect-card { flex-wrap: wrap; }
.reconnect-card > form, .reconnect-card > .device, .reconnect-card > .notice { flex: 1 1 100%; }
.reconnect-card > form:has(> .action-bar:only-of-type) { flex: 0 0 auto; }

.tool-group + .tool-group { margin-top: 28px; }
.tool-group-title { display: flex; align-items: center; gap: 8px; margin: 0 0 10px; padding-inline: 4px; color: var(--muted); font-size: 13px; font-weight: 500; letter-spacing: 0; }
.tool-group-fold > summary { min-height: 36px; margin-bottom: 0; list-style: none; cursor: pointer; border-radius: 10px; -webkit-user-select: none; user-select: none; }
.tool-group-fold > summary::-webkit-details-marker { display: none; }
.tool-group-fold > summary .icon { width: 16px; height: 16px; transition: transform .2s var(--ease-out); }
.tool-group-fold[open] > summary { margin-bottom: 10px; }
.tool-group-fold[open] > summary .icon { transform: rotate(180deg); }
.tool-group-count { font-variant-numeric: tabular-nums; color: var(--faint); }
.tool-row { gap: 20px; min-height: 68px; padding: 12px 12px 12px 18px; }
.tool-text { display: flex; flex: 1; flex-direction: column; gap: 2px; min-width: 0; }
.tool-title { display: flex; align-items: baseline; flex-wrap: wrap; gap: 2px 10px; min-width: 0; font: var(--t-row); letter-spacing: -.01em; }
.tool-name { min-width: 0; overflow-wrap: anywhere; }
.tool-slug { color: var(--faint); font: 400 11.5px/1.4 var(--mono); overflow-wrap: anywhere; }
.tool-desc { color: var(--muted); font: var(--t-secondary); overflow-wrap: anywhere; }
.tool-row[data-tool-state="checking"] .tool-desc { display: inline-flex; align-items: center; gap: 8px; color: var(--faint); }
.tool-row[data-tool-state="checking"]:not([data-unconfirmed]) .tool-desc::before { content: ""; width: 10px; height: 10px; border: 1.5px solid currentColor; border-right-color: transparent; border-radius: 50%; animation: spin .8s linear infinite; }
.tool-choice { position: relative; z-index: 1; flex-shrink: 0; }
.tool-choice .segmented { width: 200px; }
.tools-empty { padding: 32px 20px; border-radius: 20px; background: var(--fill); color: var(--muted); font-size: 14px; text-align: center; }
.tools-empty p { margin-bottom: 16px; }
.skeleton-row { pointer-events: none; }
.skeleton-bar { display: block; border-radius: 6px; background: var(--fill-strong); }
.skeleton-title { width: min(180px, 52%); height: 14px; }
.skeleton-desc { width: min(280px, 78%); height: 12px; margin-top: 8px; opacity: .7; }
.skeleton-choice { width: 200px; height: 36px; border-radius: 12px; background: var(--fill-strong); opacity: .6; }
@media (prefers-reduced-motion: no-preference) {
  .skeleton-bar, .skeleton-choice { animation: breathe 1.4s ease-in-out infinite; }
}

.app-lead { max-width: 34em; font-size: 19px; line-height: 1.45; letter-spacing: -.012em; text-wrap: pretty; }
.app-fact { max-width: 40em; margin-top: 12px; color: var(--muted); font-size: 14px; line-height: 1.5; }
.app-lead + .connect-panel, .app-fact + .connect-panel { margin-top: 32px; }
.connect-panel > form > .action-bar:first-child, .connect-panel > form > input + .action-bar { margin-top: 0; }
.trust-line { display: flex; align-items: center; gap: 8px; margin-top: 28px; color: var(--muted); font-size: 14px; }
.trust-line .icon { width: 16px; height: 16px; color: var(--icon); }
.trust-line + .action-bar { margin-top: 12px; }
.more + .trust-line { margin-top: 16px; }
.connect-panel > form > input + .trust-line { margin-top: 0; }
.change-client { margin-top: 12px; }
.change-client .button { margin-left: -14px; }

.steps { display: flex; flex-direction: column; gap: 32px; margin: 0; padding: 0; list-style: none; counter-reset: step; }
.steps > li { position: relative; padding-left: 40px; counter-increment: step; }
.steps > li::before { content: counter(step); position: absolute; left: 0; top: -1px; display: grid; place-items: center; width: 26px; height: 26px; border-radius: 50%; background: var(--fill-strong); color: var(--text); font-size: 13px; font-weight: 600; font-variant-numeric: tabular-nums; }
.step-title { margin-bottom: 14px; font: 500 15px/1.5 var(--font); letter-spacing: -.01em; overflow-wrap: anywhere; }
.steps .field + .field { margin-top: 4px; }
.copy-field { display: flex; align-items: center; gap: 12px; padding: 6px 6px 6px 16px; border-radius: 14px; background: var(--fill); }
.copy-field code { flex: 1; min-width: 0; padding-block: 8px; font: 13.5px/1.5 var(--mono); }
.copy-field.phrase { padding-block: 10px; }
.copy-field.phrase code { font: 600 21px/1.35 var(--mono); letter-spacing: .01em; }
.device-status { display: flex; align-items: center; gap: 10px; margin-top: 32px; color: var(--muted); font-size: 14px; }
.spinner { flex-shrink: 0; width: 14px; height: 14px; border: 1.75px solid var(--fill-strong); border-top-color: var(--icon); border-radius: 50%; animation: spin .9s linear infinite; }

.held { display: grid; grid-template-columns: minmax(0, 5fr) minmax(0, 6fr); gap: 64px; align-items: start; }
.held-main .page-heading { margin-bottom: 16px; }
.held-summary { max-width: 30em; font-size: 19px; line-height: 1.45; letter-spacing: -.012em; overflow-wrap: anywhere; text-wrap: pretty; }
.held-meta { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; margin-top: 16px; color: var(--muted); font-size: 14px; font-variant-numeric: tabular-nums; }
.held-meta .app-icon { margin-right: 2px; }
.held-main .action-bar { margin-top: 32px; }
.held-main .held-details { margin-top: 32px; }
.held-details .section-title { margin-bottom: 16px; }
.held-details .notice { margin: 0 0 16px; }
.held-details .disclosure { margin-top: 12px; }
.held-details .kv-row { align-items: flex-start; min-height: 52px; padding-block: 15px; }
.held-details .kv-row dt { flex-basis: 136px; padding-top: 1px; }
.kv-pre { margin: 0; font: 13px/1.55 var(--mono); white-space: pre-wrap; overflow-wrap: anywhere; }
.held-none { color: var(--muted); font-size: 14px; }
.raw { position: relative; }
.raw .button { position: absolute; top: 8px; right: 8px; background: var(--surface); box-shadow: inset 0 0 0 1px var(--line); }
.raw-code { max-height: 420px; margin: 0; padding: 16px 96px 16px 16px; overflow: auto; border-radius: 16px; background: var(--fill); font: 13px/1.55 var(--mono); white-space: pre-wrap; overflow-wrap: anywhere; }
.held-sub { margin: 36px 0 12px; font: var(--t-h2); letter-spacing: -.01em; }
.held-source { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 16px; padding-inline: 4px; color: var(--faint); font: var(--t-meta); }
.held-source code { font-size: 12px; }
.held-resolved { display: flex; align-items: center; gap: 14px; max-width: 640px; margin-top: 32px; padding: 16px 20px; border-radius: 20px; background: var(--fill); }
.held-resolved p { flex: 1; min-width: 0; font-size: 15px; font-weight: 500; }
.resolved-mark { display: grid; place-items: center; flex-shrink: 0; width: 28px; height: 28px; border-radius: 50%; background: var(--fill-strong); }
.resolved-mark:not(.is-done)::before { content: ""; width: 10px; height: 2px; border-radius: 1px; background: var(--icon); }
.resolved-mark.is-done { background: var(--success-soft); color: var(--success); }
.resolved-mark .icon { width: 16px; height: 16px; stroke-width: 2; }
.resolved-link { flex-shrink: 0; color: var(--accent-text); font-size: 14px; font-weight: 500; }

.rename-dialog h2 { margin-bottom: 20px; }
.rename-dialog .dialog-actions { margin-top: 12px; }

@keyframes spin { to { transform: rotate(360deg); } }
@keyframes breathe { 50% { opacity: .45; } }
@media (prefers-reduced-motion: reduce) {
  .spinner, .tool-row[data-tool-state="checking"] .tool-desc::before { animation: none; border-right-color: currentColor; opacity: .5; }
}

@media (hover: hover) and (pointer: fine) {
  .need:hover { box-shadow: var(--shadow-pop); }
  .more-item:has(> .more-link:hover) { background: var(--fill-hover); }
  .more-add:has(> .more-link:hover) { background: var(--fill); }
  .tool-group-fold > summary:hover { color: var(--text); }
  .resolved-link:hover { text-decoration: underline; text-underline-offset: 3px; }
}

@media (max-width: 1023px) {
  .needs { grid-template-columns: minmax(0, 1fr); gap: 12px; }
  .more { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .app-columns, .held { grid-template-columns: minmax(0, 1fr); gap: 40px; }
  .app-side { position: static; }
  .app-side .kv { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); }
  .app-side .kv-row, .app-side .kv-row:first-child, .app-side .kv-row:last-child { border-radius: 6px; }
  .app-side .kv-row:first-child { border-top-left-radius: 20px; border-bottom-left-radius: 20px; }
  .app-side .kv-row:last-child { border-top-right-radius: 20px; border-bottom-right-radius: 20px; }
  .app-side-actions { flex-direction: row; }
  .app-side-actions > form { flex: 1; }
}

@media (max-width: 719px) {
  .needs, .more { display: flex; flex-direction: column; gap: 2px; }
  .needs > li, .more > li { border-radius: 6px; }
  .needs > li:first-child, .more > li:first-child { border-top-left-radius: 20px; border-top-right-radius: 20px; }
  .needs > li:last-child, .more > li:last-child { border-bottom-left-radius: 20px; border-bottom-right-radius: 20px; }
  .need { min-height: 64px; padding: 12px 16px; gap: 14px; border-radius: inherit; background: var(--fill); box-shadow: none; }
  .need:active { transform: none; background: var(--fill-hover); transition: none; }
  .need-title { font: var(--t-row); letter-spacing: -.01em; }
  .need-summary { font-size: 14px; -webkit-line-clamp: 1; }
  .need-detail { font: var(--t-meta); }
  .need-action { display: none; }
  .need-chevron { display: block; }

  .more-item { flex-direction: row; align-items: center; gap: 14px; min-height: 64px; padding: 12px 16px; }
  .more-item:has(> .more-link:active) { transform: none; background: var(--fill-hover); }
  .more-link { flex-direction: row; align-items: center; gap: 14px; }
  .more-item .app-icon-48 { width: 40px; height: 40px; }
  .more-text { flex: 1; gap: 1px; }
  .more-name, .more-add .more-name { font: var(--t-row); letter-spacing: -.01em; }
  .more-for { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .more-add { background: var(--fill); box-shadow: none; }
  .more-add .more-link { flex: 1; }
  .more-plus { width: 40px; height: 40px; border-radius: 9px; background: var(--tile); box-shadow: inset 0 0 0 1px var(--line); }
  .more-chevron { display: block; }

  .app-view .page-heading, .app-connect .page-heading { margin-bottom: 24px; }
  .review-card .action-bar, .reconnect-card .action-bar { margin: 0; }
  .review-card { margin-bottom: 32px; }
  .reconnect-card { flex-direction: column; align-items: stretch; margin-bottom: 32px; }
  .app-side .kv { display: flex; }
  .app-side .kv-row:first-child { border-radius: 20px 20px 6px 6px; }
  .app-side .kv-row:last-child { border-radius: 6px 6px 20px 20px; }
  .app-side .kv-row:only-child { border-radius: 20px; }
  .app-side-actions { flex-direction: column; }
  .app-side-actions .button { min-height: 50px; }

  .tool-row { flex-direction: column; align-items: stretch; gap: 12px; padding: 14px 16px 16px; }
  .tool-slug { display: none; }
  .tool-choice .segmented { width: 100%; }
  .skeleton-choice { width: 100%; height: 44px; }

  .app-lead { font-size: 18px; }
  .steps > li { padding-left: 38px; }
  .copy-field { flex-wrap: wrap; padding: 12px; }
  .copy-field code { flex-basis: 100%; padding: 2px 4px 0; }
  .copy-field .button { flex: 1; }

  .held-summary { font-size: 18px; }
  .held-main .action-bar { flex-direction: row-reverse; }
  .action-bar > form { display: flex; flex: 1 1 0; }
  .action-bar > form > .button { flex: 1; }
  .held-details .kv-row dt { flex-basis: auto; }
  .raw-code { padding-right: 16px; padding-top: 56px; }
  .held-resolved { flex-wrap: wrap; }
  .resolved-link { flex-basis: 100%; padding-left: 42px; }
}
`;

/** Renders app metadata only; nothing sealed and no address beyond an app's own is ever an input here. */
export function renderConnectionsPage(state: ConnectionsPageState, shell: Shell, nonce: string): string {
  const titles = {
    list: 'Connections',
    add: 'Add a custom app',
    app: 'App',
    rename: 'Rename app',
    held: 'Approval',
  } satisfies Record<ConnectionsView['kind'], string>;
  const { view } = state;
  const subject = view.kind === 'app' ? appPageSubject(state.listing, view.id) : undefined;
  const title = subject ? (subject.app ? subject.app.name : subject.entry.name) : titles[view.kind];
  return renderPrincipalPage(
    {
      shell,
      page: '/connections',
      title,
      view: view.kind,
      narrow: isNarrow(state),
      outcome: state.outcome,
      error: state.error,
      content: pageContent(state, shell.assistantFirstName),
      noscript: 'Turn on JavaScript to add, connect or change an app.',
      style: STYLE,
      script: CONNECTIONS_PAGE_SCRIPT,
    },
    nonce,
  );
}
