import { ALLOW, DENY, defineGuardedAction } from '../../../guard/index.js';
import { getMainAgentGroupId } from '../../gws-ea-profile/db.js';
import { isAppLogoId, type AppMark } from '../../gws-ea-web/kit/app-logos.js';
import type {
  AppPageLink,
  AttentionItem,
  PageSummary,
  PrincipalPageMount,
  PrincipalSubpathLinkContext,
  PublicMount,
} from '../../gws-ea-web/mounts.js';
import { hostOf } from '../admit.js';
import type { OperatorServer } from '../apply.js';
import { catalogEntryFor, isConfirmedByApp, type AvailableCatalogEntry } from '../catalog.js';
import { createClientDocumentHandler } from './client-document.js';
import { isLiveHeldCallView, resolvePrincipalZoneAt } from '../held-calls.js';
import { CLIENT_DOCUMENT_PATH } from '../oauth.js';
import { readListing, type ConnectionsListing } from '../operations.js';
import { createConnectionsPageHandler } from './page.js';
import { appPagePath, appPageSubject, expiryText, needsReview, toolTitle } from './view.js';
import {
  APP_ID_PATTERN,
  ConnectionsStoreError,
  getConnectionsStore,
  type AppStatus,
  type ConnectionApp,
  type ToolLabel,
} from '../store.js';

const HELD_LINK_PATH = /^\/connections\/held\/([A-Za-z0-9_-]{4,128})$/u;
const APP_LINK_PATH = new RegExp(`^/connections/app/(${APP_ID_PATTERN}|[a-z][a-z0-9-]{0,63})$`, 'u');

export const connectionsPageGuard = defineGuardedAction({
  action: 'gws_ea_connections.connections_page',
  async decide({ actor }) {
    return actor.kind === 'agent' && actor.agentGroupId === (await getMainAgentGroupId())
      ? ALLOW("Main asks for the principal's Connections page.")
      : DENY("Only main may obtain the principal's Connections page.");
  },
});

async function currentListing(includeAvailability = true): Promise<ConnectionsListing> {
  try {
    return await readListing(await getConnectionsStore(), undefined, { includeAvailability });
  } catch (error) {
    if (!(error instanceof ConnectionsStoreError)) throw error;
    return readListing(undefined);
  }
}

function appMark(app: Pick<ConnectionApp, 'name' | 'catalogId' | 'transport' | 'host'>): AppMark {
  const id = catalogEntryFor(app)?.id;
  return { name: app.name, ...(id && isAppLogoId(id) ? { logo: id } : {}) };
}

function operatorMark(server: OperatorServer): AppMark {
  const entry = catalogEntryFor({ catalogId: null, transport: 'remote', host: hostOf(server.url) ?? '' });
  return entry && isAppLogoId(entry.id) ? { name: entry.name, logo: entry.id } : { name: server.key };
}

/** The principal's own apps, then the operator's; what needs the principal is on Home's Needs you instead. */
export async function connectionsSummary(
  read: () => Promise<ConnectionsListing> = currentListing,
): Promise<PageSummary> {
  const listing = await read();
  const apps = [
    ...listing.apps.filter((app) => app.status !== 'not_connected').map(appMark),
    ...listing.operators.map(operatorMark),
  ];
  if (!listing.canChange) return { line: 'Unavailable', apps };
  return { line: apps.length === 0 ? 'No apps yet' : apps.length === 1 ? '1 app' : `${apps.length} apps`, apps };
}

/**
 * Held requests first, since each expires; then apps to reconnect, then apps whose actions changed and need
 * review. Read without the Keychain, because every page's navigation asks for this.
 */
export async function connectionsAttention(
  read: () => Promise<ConnectionsListing> = () => currentListing(false),
  zoneAt: (instant: string) => Promise<string> = resolvePrincipalZoneAt,
  now: () => number = Date.now,
): Promise<readonly AttentionItem[]> {
  const listing = await read();
  const apps = new Map(listing.apps.map((app) => [app.id, app]));
  const held = await Promise.all(
    (listing.pendingApprovals ?? []).map(async ({ viewId, payload }): Promise<AttentionItem> => {
      const app = apps.get(payload.appId);
      const definition = listing.toolsByApp?.[payload.appId]?.find(
        (tool) => tool.name === payload.toolName && tool.definitionHash === payload.definitionHash,
      )?.definition;
      return {
        title: toolTitle(app ? catalogEntryFor(app) : undefined, payload.toolName, definition),
        detail: `${payload.appName} · Expires ${expiryText(payload.expiresAt, await zoneAt(payload.expiresAt), now())}`,
        href: `/connections/held/${encodeURIComponent(viewId)}`,
        action: 'Review',
        app: app ? appMark(app) : { name: payload.appName },
        urgent: true,
      };
    }),
  );
  const reconnect = listing.apps
    .filter((app) => app.status === 'needs_reconnecting')
    .map((app): AttentionItem => ({
      title: app.name,
      detail: 'Needs reconnecting',
      href: appPagePath(app.id),
      action: 'Reconnect',
      app: appMark(app),
    }));
  const review = listing.apps
    .filter((app) => needsReview(app, listing.pins?.[app.id], listing.toolsByApp?.[app.id]))
    .map((app): AttentionItem => ({
      title: app.name,
      detail: 'Needs review',
      href: appPagePath(app.id),
      action: 'Review',
      app: appMark(app),
    }));
  return [...held, ...reconnect, ...review];
}

export interface ConnectionToolFact {
  readonly name: string;
  readonly label: ToolLabel | 'unsorted';
  readonly summary?: string;
  readonly reason: string | null;
  readonly confirmedByApp?: true;
}

export interface ConnectionLinkFact {
  readonly name: string;
  readonly key: string;
  /** Absent for an app the host runs itself, whose stored host is a placeholder that names nothing. */
  readonly host?: string;
  readonly origin: 'principal' | 'operator';
  readonly status: AppStatus;
  /** Present for pinned principal apps: true until the principal confirms review or after definitions change. */
  readonly needsReview?: boolean;
  /** Present for pinned principal apps: current approval label and reason for each pinned tool. */
  readonly tools?: readonly ConnectionToolFact[];
}

export interface AvailableAppFact {
  readonly id: string;
  readonly name: string;
  readonly goodFor: string;
  readonly requirements?: string;
  readonly signIn: 'phrase_approval' | 'sign_in_page';
  readonly app?: { readonly name: string; readonly key: string };
}

function availableFact({ entry, app }: AvailableCatalogEntry): AvailableAppFact {
  return {
    id: entry.id,
    name: entry.name,
    goodFor: entry.goodFor,
    ...(entry.requirements ? { requirements: entry.requirements } : {}),
    signIn: entry.transport.kind === 'host_cli' ? 'phrase_approval' : 'sign_in_page',
    ...(app ? { app: { name: app.name, key: app.serverKey } } : {}),
  };
}

/** The host knows nothing of an operator server beyond its entry, so a present entry is connected. */
export function operatorAsApp(server: OperatorServer): (ConnectionLinkFact & { readonly host: string }) | undefined {
  const host = hostOf(server.url);
  // An entry without a host reaches no server, so there is nothing of it to show.
  return host ? { name: server.key, key: server.key, host, origin: 'operator', status: 'connected' } : undefined;
}

/** Never an address that carries a secret. */
export async function connectionsLinkFacts(
  read: () => Promise<ConnectionsListing> = () => currentListing(false),
): Promise<{ readonly apps: readonly ConnectionLinkFact[]; readonly available?: readonly AvailableAppFact[] }> {
  const { apps, operators, pins, toolsByApp, available } = await read();
  return {
    apps: [
      ...apps.map((app): ConnectionLinkFact => {
        const { id, name, serverKey, host, status } = app;
        const pin = pins?.[id];
        const pinnedTools = toolsByApp?.[id];
        const entry = catalogEntryFor(app);
        const tools =
          pin && pinnedTools
            ? pinnedTools.map((tool): ConnectionToolFact => ({
                name: tool.name,
                label: tool.label ?? 'unsorted',
                ...(tool.summary ? { summary: tool.summary } : {}),
                reason: tool.reason,
                ...(entry && isConfirmedByApp(entry, tool.name) ? { confirmedByApp: true as const } : {}),
              }))
            : undefined;
        return {
          name,
          key: serverKey,
          ...(app.transport === 'remote' ? { host } : {}),
          origin: 'principal',
          status,
          ...(pin ? { needsReview: pin.needsReview } : {}),
          ...(tools ? { tools } : {}),
        };
      }),
      ...operators.flatMap((server) => operatorAsApp(server) ?? []),
    ],
    ...(available ? { available: available.map(availableFact) } : {}),
  };
}

/** A held request's page while it waits, and the page of an app the principal has or is offered. */
async function allowConnectionsSubpathLink(pathname: string, context?: PrincipalSubpathLinkContext): Promise<boolean> {
  const app = APP_LINK_PATH.exec(pathname);
  if (app) return appPageSubject(await currentListing(), app[1]!) !== undefined;
  const match = HELD_LINK_PATH.exec(pathname);
  if (!match) return false;
  if (context?.terminalCardEdit === true) return true;
  return isLiveHeldCallView(match[1]!);
}

/** The principal's own apps first, then those offered to connect; the operator's have no page. */
export async function connectionsAppPage(
  name: string,
  read: () => Promise<ConnectionsListing> = currentListing,
): Promise<AppPageLink> {
  const listing = await read();
  if (!listing.listed) return { unavailable: true };
  const candidates = [
    ...listing.apps.map((app) => ({ name: app.name, path: appPagePath(app.id) })),
    ...(listing.available ?? []).map(({ entry, app }) =>
      app ? { name: app.name, path: appPagePath(app.id) } : { name: entry.name, path: appPagePath(entry.id) },
    ),
  ];
  const wanted = name.toLocaleLowerCase('en-US');
  const found = candidates.find((candidate) => candidate.name.toLocaleLowerCase('en-US') === wanted);
  return found ? { path: found.path } : { names: candidates.map((candidate) => candidate.name) };
}

export const connectionsWebMount: PrincipalPageMount = {
  name: 'connections',
  audience: 'principal',
  path: '/connections',
  methods: ['GET', 'HEAD', 'POST'],
  title: 'Connections',
  icon: 'puzzle',
  summary: () => connectionsSummary(),
  attention: () => connectionsAttention(),
  linkGuard: connectionsPageGuard,
  linkFacts: () => connectionsLinkFacts(),
  allowSubpathLink: allowConnectionsSubpathLink,
  appPage: (name) => connectionsAppPage(name),
  handler: (config, identity) => createConnectionsPageHandler({ hostname: config.hostname, identity }),
};

export const clientDocumentsWebMount: PublicMount = {
  name: 'client-documents',
  audience: 'public',
  path: CLIENT_DOCUMENT_PATH,
  methods: ['GET', 'HEAD'],
  handler: (config) => createClientDocumentHandler({ hostname: config.hostname }),
};
