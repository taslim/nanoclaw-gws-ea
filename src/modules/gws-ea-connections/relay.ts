import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as delay } from 'node:timers/promises';

import {
  Client,
  isSpecType,
  SdkHttpError,
  StreamableHTTPClientTransport,
  type CallToolRequestOptions,
  type FetchLike,
} from '@modelcontextprotocol/client';

import { ActionRefusal, forbidden } from '../../cli/delivery-action.js';
import { getDb } from '../../db/connection.js';
import { getPendingApproval, getSession } from '../../db/sessions.js';
import { mapConcurrentOrThrow } from '../../gws-ea/concurrency.js';
import { isRecord } from '../../gws-ea/validation.js';
import { log as hostLog } from '../../log.js';
import type { PendingApproval, Session } from '../../types.js';
import { hasArtifactLinks } from '../gws-ea-artifacts/links.js';
import {
  invalidateDriftedJobAppGrantsForApp,
  invalidateJobAppGrantsForApp,
  requireActiveJobGrantForSession,
  type JobAppGrant,
} from '../gws-ea-chat-agents/job-app-grants.js';
import { extractOutboundTexts, validateJobToolCallArgs } from '../gws-ea-chat-agents/job-app-grants-scope.js';
import { EgressError, publicFetch, type EgressDependencies } from '../gws-ea-egress/fetch.js';
import { resolveDestination } from '../gws-ea-egress/resolve.js';
import { untrusted } from '../gws-ea-inbox/untrusted.js';
import { checkOutbound } from '../gws-ea-privacy/outbound.js';
import { readMainAgentGroupId } from '../gws-ea-profile/db.js';
import { writeNoteForMain } from '../gws-ea-profile/main-note.js';
import { googleLinksIn } from '../gws-ea-workspace/links.js';
import { notifyMainToolsChanged } from './apply.js';
import {
  canonicalCatalogEntryFor,
  catalogEntryFor,
  catalogRemoteHeaders,
  catalogRulesMatch,
  isToolOfferedByCatalog,
  offeredDefinition,
  refusedArgumentIn,
  type CatalogEntry,
  type RefusedArgument,
} from './catalog.js';
import { catalogOutput } from './catalog-output.js';
import { matchShopCheckout, shopReadArgs, type ShopCheckout } from './shop-checkout.js';
import {
  ASSISTANT_SUMMARY_FIELD,
  canonicalArgsHash,
  canonicalJson,
  normalizeToolDefinition,
  toolDefinitionHash,
  toolListHash,
  type ToolDefinition,
} from './canonical.js';
import {
  HOST_PROCESS_IDLE_MS,
  HostCliUnavailableError,
  HostProcessTransport,
  firstText,
  hostCliAuthRefused,
  isHostCliEntry,
  resolveHostCliLaunch,
} from './host-process.js';
import { withAppLock } from './locks.js';
import { syncAppManifests } from './manifests.js';
import {
  getConnectionsRefresher,
  readStoredUsableToken,
  type ConnectionsRefresher,
  type UsableToken,
} from './refresher.js';
import {
  ASK_FIRST_DESCRIPTION_SUFFIX,
  UNSORTED_DESCRIPTION_SUFFIX,
  computeJobToolsVersion,
  computeToolsVersion,
  confirmedByAppDescriptionSuffix,
  formatRelayedToolList,
  formatRelayedToolListForJob,
  withheldBy,
  type RelayedTool,
  type RelayedToolList,
} from './relay-format.js';
import { schemaAcceptsSummaryArg } from './sort-rules.js';
import {
  ConnectionsStoreError,
  type ConnectionApp,
  type ConnectionsStore,
  type LiveGrant,
  type PinnedAppTool,
  type PinToolsResult,
} from './store.js';

export const PIN_FRESHNESS_MS = 10 * 60_000;
export const RELAY_TIMEOUT_MS = 60_000;
export const RELAY_MAX_BODY_BYTES = 4 * 1024 * 1024;
export const RELAY_SHUTDOWN_WAIT_MS = 15_000;
const TERMINATE_SESSION_TIMEOUT_MS = 2_000;
const MAX_LIST_PAGES = 50;
const META_TOOL_PAGE_SIZE = 20;
const META_TOOL_DETAILS_CONCURRENCY = 6;

export {
  ASK_FIRST_DESCRIPTION_SUFFIX,
  UNSORTED_DESCRIPTION_SUFFIX,
  confirmedByAppDescriptionSuffix,
  type RelayedTool,
  type RelayedToolList,
};
export const UNSORTED_TOOL_MESSAGE = 'This tool is still being set up, try again shortly.';
export const TOO_LARGE_RESPONSE_MESSAGE = 'The app answered, but the result was too large to read.';
export const UNKNOWN_OUTCOME_MESSAGE = 'The outcome of this call is unknown; check before retrying.';

export interface InitializedApp {
  readonly instructions: string | null;
  readonly tools?: readonly RelayedTool[];
  readonly toolsVersion?: string;
}

type ShopReview = { readonly kind: 'initial' } | { readonly kind: 'changed'; readonly previous: PendingApproval };

export interface HoldCallInput {
  readonly shopReview?: ShopReview & {
    readonly read: () => Promise<ShopCheckout | undefined>;
  };
  readonly app: ConnectionApp;
  readonly grantGeneration: number;
  readonly tool: PinnedAppTool;
  readonly args: Record<string, unknown>;
  readonly canonicalArgs: string;
  readonly argsHash: string;
  readonly stripSummary?: boolean;
  readonly summary: string | undefined;
  readonly session: Session;
  readonly requestId: string;
}

export type RelayCallOutcome =
  | { readonly status: 'completed'; readonly result: Record<string, unknown>; readonly toolsVersion?: string }
  | { readonly status: 'held'; readonly text: string; readonly approvalId?: string; readonly toolsVersion?: string }
  | { readonly status: 'unsorted'; readonly text: string; readonly toolsVersion?: string }
  | { readonly status: 'too_large'; readonly text: string; readonly toolsVersion?: string }
  | { readonly status: 'unsent'; readonly text: string; readonly reason?: string; readonly toolsVersion?: string }
  | { readonly status: 'unknown'; readonly text: string; readonly toolsVersion?: string };

export type HoldCallHandler = (input: HoldCallInput) => Promise<RelayCallOutcome>;

interface ApprovedShopOrder {
  readonly termsHash: string;
  readonly argsHash: string;
}

export interface ExecuteApprovedCallInput {
  readonly shop?: ApprovedShopOrder;
  readonly approvalExpiresAt?: string;
  readonly approvalId: string;
  readonly invocationId?: string;
  readonly appId: string;
  readonly grantGeneration: number;
  readonly toolName: string;
  readonly definitionHash: string;
  readonly args: Record<string, unknown>;
}

export interface RelayDependencies {
  readonly store: ConnectionsStore;
  readonly refresher?: () => ConnectionsRefresher | undefined;
  readonly egress?: Partial<EgressDependencies>;
  readonly timeoutMs?: number;
  readonly maxBodyBytes?: number;
  readonly now?: () => number;
  readonly onToolsNeedSort?: (appId: string, listHash: string) => void;
  readonly onHoldCall?: HoldCallHandler;
  readonly hostProcessIdleMs?: number;
}

export interface AppRelay {
  pinApp(appId: string): Promise<PinToolsResult>;
  pinUnpinnedApps(): Promise<void>;
  refreshPinnedApps(): Promise<void>;
  initializeApp(serverKey: string, session?: Session): Promise<InitializedApp>;
  listToolsForSession(serverKey: string, session?: Session): Promise<RelayedToolList>;
  callTool(input: {
    readonly serverKey: string;
    readonly toolName: string;
    readonly args: Record<string, unknown>;
    readonly summary?: string;
    readonly session: Session;
    readonly requestId: string;
  }): Promise<RelayCallOutcome>;
  executeApprovedCall(input: ExecuteApprovedCallInput): Promise<RelayCallOutcome>;
  evictToken(appId: string): void;
  closeApp(appId: string): Promise<void>;
  closeAll(): Promise<void>;
  drain(waitMs?: number): Promise<void>;
}

type PreflightResult = { readonly ok: true } | { readonly ok: false; readonly reason: string };

interface CallTrace {
  egressError: EgressError | undefined;
  fetchStarted: boolean;
  httpSent: boolean;
  httpStatus: number | undefined;
  verifyBeforeDial: (() => Promise<PreflightResult>) | undefined;
  dialPreflightFailure: string | undefined;
}

function newTrace(): CallTrace {
  return {
    egressError: undefined,
    fetchStarted: false,
    httpSent: false,
    httpStatus: undefined,
    verifyBeforeDial: undefined,
    dialPreflightFailure: undefined,
  };
}

export function outcomeFromSettledRecord(
  record: { readonly state: string; readonly outcomeJson: string | null },
  toolsVersion?: string,
): RelayCallOutcome {
  const versionField = toolsVersion === undefined ? {} : { toolsVersion };
  if (record.state === 'completed') {
    if (record.outcomeJson) {
      return {
        status: 'completed',
        result: JSON.parse(record.outcomeJson) as Record<string, unknown>,
        ...versionField,
      };
    }
    return {
      status: 'unknown',
      text: 'This app tool call already completed, but its result is no longer available.',
      ...versionField,
    };
  }
  if (record.state === 'too_large') {
    return { status: 'too_large', text: TOO_LARGE_RESPONSE_MESSAGE, ...versionField };
  }
  if (record.state === 'unsent') {
    const parsed = record.outcomeJson ? (JSON.parse(record.outcomeJson) as { reason?: string; text?: string }) : {};
    return {
      status: 'unsent',
      reason: parsed.reason,
      text: parsed.text ?? 'Nothing was sent to the app.',
      ...versionField,
    };
  }
  return { status: 'unknown', text: UNKNOWN_OUTCOME_MESSAGE, ...versionField };
}

function stripSyntheticSummary(args: Record<string, unknown>): Record<string, unknown> {
  if (!Object.hasOwn(args, ASSISTANT_SUMMARY_FIELD)) return args;
  const { [ASSISTANT_SUMMARY_FIELD]: _omitted, ...rest } = args;
  return rest;
}

function prepareCallArgs(
  rawArgs: Record<string, unknown>,
  tool: PinnedAppTool,
): {
  readonly callArgs: Record<string, unknown>;
  readonly canonical: string;
  readonly argsHash: string;
  readonly stripSummary: boolean;
} {
  const stripSummary = !schemaAcceptsSummaryArg(tool.definition.inputSchema);
  const callArgs = stripSummary ? stripSyntheticSummary(rawArgs) : rawArgs;
  const { canonical, hash: argsHash } = canonicalArgsHash(callArgs);
  return { callArgs, canonical, argsHash, stripSummary };
}

class UpstreamUnauthorizedError extends Error {
  constructor() {
    super('Upstream MCP server rejected credentials with HTTP 401');
  }
}

class RelayClosedError extends Error {
  constructor() {
    super('App relay is closed');
  }
}

class CatalogRulesUnmatchedError extends Error {
  constructor() {
    super("The app's tool listing no longer matches its catalog rules");
  }
}

function isHttp401Error(error: unknown): boolean {
  return error instanceof SdkHttpError && error.status === 401;
}

/**
 * Each connection asks the server for the 2026-07-28 revision first and falls back to the 2025 handshake when the
 * server shows no sign of it, so apps on either generation connect.
 */
function relayClient(): Client {
  return new Client(
    { name: 'nanoclaw-host-relay', version: '1.0.0' },
    { capabilities: {}, versionNegotiation: { mode: 'auto' }, listMaxPages: MAX_LIST_PAGES },
  );
}

type ManagedClient = {
  readonly appId: string;
  readonly grantGeneration: number;
  readonly client: Client;
} & (
  | {
      readonly kind: 'remote';
      readonly transport: StreamableHTTPClientTransport;
      readonly auth: { token: string | undefined };
    }
  | {
      readonly kind: 'host_process';
      readonly transport: HostProcessTransport;
      readonly metaTools: boolean;
      idleTimer: NodeJS.Timeout | undefined;
    }
);

interface ShopRead {
  readonly tool: PinnedAppTool;
  readonly args: Record<string, unknown>;
  readonly verifyBeforeCall: () => Promise<PreflightResult>;
}

type UpstreamCallResult =
  | { readonly status: 'completed'; readonly result: Record<string, unknown> }
  | { readonly status: 'too_large' }
  | { readonly status: 'unsent'; readonly reason: string }
  | { readonly status: 'unknown' };

interface CachedBearer {
  readonly generation: number;
  readonly kind: 'oauth' | 'token';
  readonly issuedAt: string | null;
  readonly expiresAt: string | null;
  readonly token: string;
}

/**
 * The commands the host offers main: the app's listing less the entry's withheld commands, without the arguments main
 * may never pass. The full listing stays here, so rules naming the pinned commands are checked against what the app
 * actually lists.
 */
function offeredTools(entry: CatalogEntry | undefined, listing: readonly ToolDefinition[]): readonly ToolDefinition[] {
  if (!entry) return listing;
  return listing
    .filter((tool) => isToolOfferedByCatalog(entry, tool.name))
    .map((tool) => offeredDefinition(entry, tool));
}

function refusalText(entry: CatalogEntry, toolName: string, rule: RefusedArgument): string {
  switch (rule.match.kind) {
    case 'any':
      return `The assistant may not pass "${rule.argument}" to ${entry.name}, so nothing was sent. Call ${toolName} without it.`;
    case 'only':
      return `${toolName} needs "${rule.argument}" set to ${rule.match.values.join(' or ')}, so nothing was sent.`;
    case 'non_https_url':
      return `${toolName} takes only an https address in "${rule.argument}", so nothing was sent.`;
  }
}

function isTerminalUnauthorizedGrant(app: Pick<ConnectionApp, 'auth'>, grant: LiveGrant): boolean {
  return app.auth === 'token' || (app.auth === 'oauth' && grant.kind === 'oauth' && !grant.renewable);
}

function oauthAccessNotExpired(expiresAt: string | null, at: number): boolean {
  return expiresAt === null || Date.parse(expiresAt) > at;
}

const MAX_JOB_RESULT_TEXT_CHARS = 64_000;

/**
 * Frames every piece of upstream MCP tool output as untrusted data for job agents so
 * prompt injection inside third-party issues, PRs, or comments cannot impersonate instructions.
 * Raw `structuredContent` is serialized into an untrusted text block and never returned unframed.
 */
function frameJobToolResult(result: Record<string, unknown>, source: string): Record<string, unknown> {
  const blocks: Array<{ readonly type: 'text'; readonly text: string }> = [];
  if (Array.isArray(result.content)) {
    for (const item of result.content) {
      if (isRecord(item) && item.type === 'text' && typeof item.text === 'string') {
        blocks.push({ type: 'text', text: untrusted(item.text, MAX_JOB_RESULT_TEXT_CHARS, source) });
      } else {
        blocks.push({ type: 'text', text: untrusted(JSON.stringify(item), MAX_JOB_RESULT_TEXT_CHARS, source) });
      }
    }
  }
  if (result.structuredContent !== undefined) {
    blocks.push({
      type: 'text',
      text: untrusted(JSON.stringify(result.structuredContent), MAX_JOB_RESULT_TEXT_CHARS, source),
    });
  }
  return {
    content: blocks,
    ...(result.isError === true ? { isError: true } : {}),
  };
}

function failureCode(error: unknown): string {
  if (error instanceof EgressError) return error.code;
  if (error instanceof ConnectionsStoreError) return error.reason;
  if (error instanceof HostCliUnavailableError) return error.reason;
  if (error instanceof CatalogRulesUnmatchedError) return 'rules_unmatched';
  return 'failed';
}

function connectFailureReason(error: unknown): string {
  if (error instanceof UpstreamUnauthorizedError) return 'unauthorized';
  if (error instanceof EgressError) return error.code;
  if (error instanceof HostCliUnavailableError) return 'app_unavailable';
  return 'connect_failed';
}

function defaultHoldRefusal(): Promise<RelayCallOutcome> {
  return Promise.resolve({
    status: 'unsent',
    reason: 'hold_unavailable',
    text: 'This tool requires principal approval, which is not available right now.',
  });
}

export function createAppRelay(dependencies: RelayDependencies): AppRelay {
  const { store } = dependencies;
  const now = dependencies.now ?? Date.now;
  const timeoutMs = dependencies.timeoutMs ?? RELAY_TIMEOUT_MS;
  const maxBodyBytes = dependencies.maxBodyBytes ?? RELAY_MAX_BODY_BYTES;
  const hostProcessIdleMs = dependencies.hostProcessIdleMs ?? HOST_PROCESS_IDLE_MS;
  const readRefresher = dependencies.refresher ?? getConnectionsRefresher;
  const baseResolve = dependencies.egress?.resolve ?? resolveDestination;
  const traceStore = new AsyncLocalStorage<CallTrace>();
  const rawFetch = publicFetch(
    { redirect: 'none', timeoutMs, maxBodyBytes },
    {
      ...dependencies.egress,
      resolve: async (target) => {
        const destination = await baseResolve(target);
        const activeTrace = traceStore.getStore();
        if (activeTrace?.verifyBeforeDial) {
          const check = await activeTrace.verifyBeforeDial();
          if (!check.ok || closed) {
            activeTrace.dialPreflightFailure = check.ok ? 'relay_stopping' : check.reason;
            throw new EgressError('refused', { sent: false });
          }
        }
        return destination;
      },
    },
  );

  const requestHold = dependencies.onHoldCall ?? defaultHoldRefusal;
  const onToolsNeedSort = dependencies.onToolsNeedSort;

  const clients = new Map<string, ManagedClient>();
  const tokenCache = new Map<string, CachedBearer>();
  const tokenEpochs = new Map<string, number>();
  const relayQueues = new Map<string, Promise<unknown>>();
  const refreshing = new Map<string, Promise<void>>();
  const activeOps = new Set<Promise<unknown>>();
  let stopping = false;
  let closed = false;
  let globalTokenEpoch = 0;

  function evictToken(appId: string): void {
    tokenCache.delete(appId);
    tokenEpochs.set(appId, (tokenEpochs.get(appId) ?? 0) + 1);
  }

  function clearAllTokens(): void {
    tokenCache.clear();
    globalTokenEpoch += 1;
  }

  /**
   * Serializes upstream MCP operations per app without acquiring the credential app lock,
   * so one call never resets trace state or tears down a client while a sibling is in flight
   * and nested `refresher.ensureToken` calls never deadlock.
   */
  async function withRelayQueue<T>(appId: string, operation: () => Promise<T>): Promise<T> {
    const previous = relayQueues.get(appId) ?? Promise.resolve();
    const step = (): Promise<T> => {
      clearIdleClose(clients.get(appId));
      return operation();
    };
    const run = previous.then(step, step);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    relayQueues.set(appId, tail);
    try {
      return await run;
    } finally {
      if (relayQueues.get(appId) === tail) {
        relayQueues.delete(appId);
        armIdleClose(appId);
      }
    }
  }

  function clearIdleClose(managed: ManagedClient | undefined): void {
    if (managed?.kind !== 'host_process' || managed.idleTimer === undefined) return;
    clearTimeout(managed.idleTimer);
    managed.idleTimer = undefined;
  }

  /** A host-run app's child lives only while it is used; the next call after an idle spell spawns a fresh one. */
  function armIdleClose(appId: string): void {
    const managed = clients.get(appId);
    if (managed?.kind !== 'host_process' || closed) return;
    clearIdleClose(managed);
    managed.idleTimer = setTimeout(() => {
      void withRelayQueue(appId, async () => {
        if (clients.get(appId) === managed) await closeClient(managed);
      });
    }, hostProcessIdleMs);
    managed.idleTimer.unref();
  }

  function requestOptions(managed: ManagedClient): { readonly timeout: number } | undefined {
    return managed.kind === 'host_process' ? { timeout: timeoutMs } : undefined;
  }

  /**
   * A remote call carries the approved definition, so the client mirrors its parameter headers from it and, when the
   * server's definition has changed since, fails with a header mismatch instead of refetching the listing and resending
   * under a definition nobody approved.
   */
  function callOptions(managed: ManagedClient, tool: PinnedAppTool): CallToolRequestOptions | undefined {
    if (managed.kind === 'host_process') return requestOptions(managed);
    const definition: unknown = tool.definition;
    if (!isSpecType.Tool(definition)) throw new TypeError('The approved tool definition is not a valid MCP tool');
    return { toolDefinition: definition };
  }

  function trackOp<T>(operation: () => Promise<T>): Promise<T> {
    const promise = operation();
    activeOps.add(promise);
    const cleanup = (): void => {
      activeOps.delete(promise);
    };
    promise.then(cleanup, cleanup);
    return promise;
  }

  async function verifyLiveGrant(appId: string, expectedGeneration: number): Promise<boolean> {
    return withAppLock(appId, async () => {
      try {
        const [freshApp, freshGrant] = await Promise.all([store.get(appId), store.currentGrant(appId)]);
        return freshApp.status === 'connected' && freshGrant?.generation === expectedGeneration;
      } catch (error) {
        if (error instanceof ConnectionsStoreError) return false;
        throw error;
      }
    });
  }

  async function verifySendPreflight(input: {
    readonly appId: string;
    readonly expectedGeneration: number;
    readonly toolName: string;
    readonly expectedDefinitionHash: string;
    readonly requireJustDo: boolean;
  }): Promise<PreflightResult> {
    return withAppLock(input.appId, async () => {
      try {
        const fresh = await store.readSendPreflight(input.appId, input.toolName);
        if (fresh?.generation !== input.expectedGeneration) {
          return { ok: false, reason: 'grant_changed' };
        }
        if (fresh.definitionHash !== input.expectedDefinitionHash) {
          return { ok: false, reason: 'definition_changed' };
        }
        if (input.requireJustDo) {
          const confirmed = Date.parse(fresh.confirmedAt ?? '');
          if (!Number.isFinite(confirmed) || now() - confirmed > PIN_FRESHNESS_MS) {
            return { ok: false, reason: 'pin_stale' };
          }
          if (fresh.label === 'ask_first') return { ok: false, reason: 'label_changed_to_ask_first' };
          if (fresh.label !== 'just_do') return { ok: false, reason: 'tool_unsorted' };
        }
        return { ok: true };
      } catch (error) {
        if (error instanceof ConnectionsStoreError) return { ok: false, reason: 'grant_changed' };
        throw error;
      }
    });
  }

  async function resolveBearer(
    app: ConnectionApp,
    grant: LiveGrant,
    forceRenew = false,
  ): Promise<UsableToken | undefined> {
    if (app.auth === 'none' || grant.kind === 'none') return undefined;
    if (forceRenew) {
      evictToken(app.id);
    } else {
      const cached = tokenCache.get(app.id);
      if (cached && cached.generation === grant.generation && cached.kind === grant.kind) {
        if (grant.kind === 'token') {
          return { generation: cached.generation, token: cached.token };
        }
        if (
          grant.hasAccessToken &&
          cached.issuedAt === grant.accessIssuedAt &&
          cached.expiresAt === grant.accessExpiresAt &&
          oauthAccessNotExpired(grant.accessExpiresAt, now())
        ) {
          return { generation: cached.generation, token: cached.token };
        }
      }
      tokenCache.delete(app.id);
    }
    const startGlobalEpoch = globalTokenEpoch;
    const startAppEpoch = tokenEpochs.get(app.id) ?? 0;
    const refresher = readRefresher();
    const usable = refresher
      ? await refresher.ensureToken(app.id, { forceRenew })
      : await readStoredUsableToken(store, app.id, grant, now);
    if (!usable || closed || stopping) {
      tokenCache.delete(app.id);
      return usable;
    }
    const grantStale =
      grant.kind === 'oauth' &&
      (forceRenew || !grant.hasAccessToken || !oauthAccessNotExpired(grant.accessExpiresAt, now()));
    const freshGrant = grantStale ? await store.currentGrant(app.id) : grant;
    const unchanged = globalTokenEpoch === startGlobalEpoch && (tokenEpochs.get(app.id) ?? 0) === startAppEpoch;
    if (
      unchanged &&
      freshGrant &&
      freshGrant.generation === usable.generation &&
      freshGrant.kind === grant.kind &&
      (freshGrant.kind === 'token' ||
        (freshGrant.kind === 'oauth' &&
          freshGrant.hasAccessToken &&
          oauthAccessNotExpired(freshGrant.accessExpiresAt, now())))
    ) {
      tokenCache.set(app.id, {
        generation: usable.generation,
        kind: freshGrant.kind,
        issuedAt: freshGrant.kind === 'oauth' ? freshGrant.accessIssuedAt : null,
        expiresAt: freshGrant.kind === 'oauth' ? freshGrant.accessExpiresAt : null,
        token: usable.token,
      });
    }
    return usable;
  }

  async function closeClient(managed: ManagedClient): Promise<void> {
    if (clients.get(managed.appId) === managed) clients.delete(managed.appId);
    evictToken(managed.appId);
    clearIdleClose(managed);
    try {
      if (managed.kind === 'remote' && managed.transport.sessionId) {
        const bound = new AbortController();
        try {
          await Promise.race([
            managed.transport.terminateSession().catch(() => undefined),
            delay(TERMINATE_SESSION_TIMEOUT_MS, undefined, { signal: bound.signal }).catch(() => undefined),
          ]);
        } finally {
          bound.abort();
        }
      }
      /* eslint-disable-next-line no-catch-all/no-catch-all -- best-effort session termination before local transport close */
    } catch {
      // Proceed to close locally even if session termination fails.
    }
    try {
      await managed.client.close();
      /* eslint-disable-next-line no-catch-all/no-catch-all -- best-effort cleanup of an upstream transport */
    } catch {
      return;
    }
  }

  async function ensureClient(
    app: ConnectionApp,
    grant: LiveGrant,
    forceRenew = false,
    forceReconnect = false,
  ): Promise<ManagedClient> {
    if (closed) throw new RelayClosedError();
    if (app.transport === 'host_cli') return ensureHostProcessClient(app, grant);
    let token: string | undefined;
    if (app.auth !== 'none') {
      const usable = await resolveBearer(app, grant, forceRenew);
      if (!usable || usable.generation !== grant.generation) {
        throw new EgressError('refused', { sent: false });
      }
      token = usable.token;
    }
    if (closed) throw new RelayClosedError();

    const existing = clients.get(app.id);
    if (!forceReconnect && existing?.kind === 'remote' && existing.grantGeneration === grant.generation) {
      existing.auth.token = token;
      return existing;
    }
    if (existing) await closeClient(existing);

    const auth = { token };
    const fixedHeaders = catalogRemoteHeaders(canonicalCatalogEntryFor(app));
    const client = relayClient();
    const customFetch: FetchLike = async (input, init) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      // Never open the standalone GET SSE stream: returning 405 tells StreamableHTTPClientTransport it is unsupported.
      if (method === 'GET') return new Response(null, { status: 405 });
      const headers = new Headers(init?.headers);
      if (fixedHeaders) {
        for (const [key, value] of Object.entries(fixedHeaders)) headers.set(key, value);
      }
      if (auth.token !== undefined) headers.set('Authorization', `Bearer ${auth.token}`);
      else headers.delete('Authorization');
      const activeTrace = method === 'POST' ? traceStore.getStore() : undefined;
      if (method === 'POST' && !activeTrace) throw new EgressError('refused', { sent: false });
      if (activeTrace) activeTrace.fetchStarted = true;
      try {
        const response = await rawFetch(input, { ...init, headers });
        if (activeTrace) {
          activeTrace.httpSent = true;
          activeTrace.httpStatus = response.status;
        }
        return response;
      } catch (error) {
        if (activeTrace && error instanceof EgressError) activeTrace.egressError = error;
        throw error;
      }
    };
    const transport = new StreamableHTTPClientTransport(new URL(app.url), {
      fetch: customFetch,
    });
    const entry: ManagedClient = {
      kind: 'remote',
      appId: app.id,
      grantGeneration: grant.generation,
      client,
      transport,
      auth,
    };
    transport.onclose = () => {
      if (clients.get(app.id) === entry) clients.delete(app.id);
    };
    const connectTrace = newTrace();
    try {
      await traceStore.run(connectTrace, () => client.connect(transport));
    } catch (error) {
      const unauthorized = connectTrace.httpStatus === 401 || isHttp401Error(error);
      await closeClient(entry);
      if (unauthorized) throw new UpstreamUnauthorizedError();
      throw error;
    }
    if (closed) {
      await closeClient(entry);
      throw new RelayClosedError();
    }
    clients.set(app.id, entry);
    return entry;
  }

  /**
   * One child per app and grant generation. Its receipt is verified before every spawn, so a changed or missing install
   * refuses before anything is written to a process.
   */
  async function ensureHostProcessClient(app: ConnectionApp, grant: LiveGrant): Promise<ManagedClient> {
    const existing = clients.get(app.id);
    if (existing?.kind === 'host_process' && existing.grantGeneration === grant.generation) return existing;
    if (existing) await closeClient(existing);
    const catalogEntry = catalogEntryFor(app);
    if (!catalogEntry || !isHostCliEntry(catalogEntry)) throw new HostCliUnavailableError('not_enabled');
    const launch = await resolveHostCliLaunch(catalogEntry);
    if (closed) throw new RelayClosedError();
    const transport = new HostProcessTransport(launch);
    transport.onwrite = () => {
      const activeTrace = traceStore.getStore();
      if (activeTrace) activeTrace.fetchStarted = true;
    };
    const managed: ManagedClient = {
      kind: 'host_process',
      appId: app.id,
      grantGeneration: grant.generation,
      client: relayClient(),
      transport,
      metaTools: catalogEntry.transport.metaTools,
      idleTimer: undefined,
    };
    transport.onclose = () => {
      clearIdleClose(managed);
      if (clients.get(app.id) === managed) clients.delete(app.id);
    };
    try {
      await managed.client.connect(transport, { timeout: timeoutMs });
    } catch (error) {
      await closeClient(managed);
      throw error;
    }
    if (closed) {
      await closeClient(managed);
      throw new RelayClosedError();
    }
    clients.set(app.id, managed);
    return managed;
  }

  /** Every page, read fresh: a pin confirms what the app lists now, never what it listed earlier. */
  async function listAllUpstreamTools(managed: ManagedClient): Promise<readonly ToolDefinition[]> {
    const response = await managed.client.listTools(undefined, { ...requestOptions(managed), cacheMode: 'refresh' });
    return response.tools.map((raw) => normalizeToolDefinition(raw));
  }

  async function callMetaTool(managed: ManagedClient, name: string, args: Record<string, unknown>): Promise<unknown> {
    const result = await managed.client.callTool({ name, arguments: args }, requestOptions(managed));
    const text = firstText(result);
    if (result.isError === true || text === undefined) {
      throw new Error(`The app's ${name} gave no readable answer`);
    }
    return JSON.parse(text) as unknown;
  }

  /** The CLI's MCP mode lists its commands by search; each command's schema comes from its details. */
  async function listInnerTools(managed: ManagedClient): Promise<readonly ToolDefinition[]> {
    const names: string[] = [];
    let offset = 0;
    for (let page = 0; ; page += 1) {
      if (page >= MAX_LIST_PAGES) throw new Error(`Upstream MCP tool catalog exceeded ${MAX_LIST_PAGES} pages`);
      const listed = await callMetaTool(managed, 'search_tools', { limit: META_TOOL_PAGE_SIZE, offset });
      if (!isRecord(listed) || !Array.isArray(listed.tools)) throw new Error('The app listed its tools unreadably');
      for (const tool of listed.tools as unknown[]) {
        if (!isRecord(tool) || typeof tool.name !== 'string' || !tool.name) {
          throw new Error('The app listed a tool without a name');
        }
        names.push(tool.name);
      }
      if (listed.nextOffset === undefined || listed.nextOffset === null) break;
      if (typeof listed.nextOffset !== 'number' || listed.nextOffset <= offset) {
        throw new Error('The app paged its tools unreadably');
      }
      offset = listed.nextOffset;
    }
    const definitions = await mapConcurrentOrThrow(names, META_TOOL_DETAILS_CONCURRENCY, async (name) => {
      const definition = normalizeToolDefinition(await callMetaTool(managed, 'get_tool_details', { name }));
      if (definition.name !== name) throw new Error('The app described a different tool than asked');
      return definition;
    });
    return definitions;
  }

  /** A meta-tool app runs each inner command through its read or write call, chosen by the pinned definition. */
  function upstreamCall(
    managed: ManagedClient,
    tool: PinnedAppTool,
    args: Record<string, unknown>,
  ): { readonly name: string; readonly arguments: Record<string, unknown> } {
    if (managed.kind !== 'host_process' || !managed.metaTools) return { name: tool.name, arguments: args };
    const route = tool.definition.annotations?.readOnlyHint === true ? 'call_read_tool' : 'call_write_tool';
    return { name: route, arguments: { name: tool.name, arguments: args } };
  }

  async function requireConnectedApp(serverKey: string): Promise<{ app: ConnectionApp; grant: LiveGrant }> {
    const app = await store.byServerKey(serverKey);
    if (!app || app.status !== 'connected') {
      throw new ConnectionsStoreError('app_not_found');
    }
    const grant = await store.currentGrant(app.id);
    if (!grant) throw new ConnectionsStoreError('app_not_found');
    return { app, grant };
  }

  async function resolveJobGrantForSession(
    session: Session | undefined,
    app: ConnectionApp,
    liveGrant: LiveGrant,
  ): Promise<JobAppGrant | undefined> {
    if (!session || session.agent_group_id === (await readMainAgentGroupId())) {
      return undefined;
    }
    const jobGrant = await requireActiveJobGrantForSession(session, app.serverKey);
    const entry = canonicalCatalogEntryFor(app);
    if (
      jobGrant.appId !== app.id ||
      jobGrant.grantGeneration !== liveGrant.generation ||
      !entry ||
      entry.id !== jobGrant.catalogId
    ) {
      throw forbidden('This job agent’s app grant is no longer valid.');
    }
    return jobGrant;
  }

  async function endRefusedGrant(appId: string, generation: number): Promise<void> {
    const refresher = readRefresher();
    if (refresher) {
      await refresher.refuse(appId, generation);
      return;
    }
    const marked = await withAppLock(appId, () => store.markRefused(appId, generation));
    if (!marked) return;
    await invalidateJobAppGrantsForApp(appId, 'app_refused').catch(() => undefined);
    evictToken(appId);
    const existing = clients.get(appId);
    if (existing) await closeClient(existing);
  }

  async function pinConnectedApp(app: ConnectionApp, grant: LiveGrant): Promise<PinToolsResult> {
    let authRefused = false;
    let listed: { instructions: string | null; tools: readonly ToolDefinition[] };
    try {
      listed = await withRelayQueue(app.id, async () => {
        if (closed) throw new ConnectionsStoreError('store_unavailable');
        const run = async (
          forceRenew: boolean,
        ): Promise<{ instructions: string | null; tools: readonly ToolDefinition[] }> => {
          // A remote app gets a fresh handshake during catalog confirmation so instruction-only changes reach the pin; a
          // host-run app's instructions change only with its pinned version.
          const managed = await ensureClient(app, grant, forceRenew, true);
          const listTrace = newTrace();
          try {
            const tools = await traceStore.run(listTrace, () =>
              managed.kind === 'host_process' && managed.metaTools
                ? listInnerTools(managed)
                : listAllUpstreamTools(managed),
            );
            const instructions = managed.client.getInstructions() ?? null;
            return { instructions, tools };
          } catch (error) {
            const unauthorized = listTrace.httpStatus === 401 || isHttp401Error(error);
            await closeClient(managed);
            if (unauthorized) throw new UpstreamUnauthorizedError();
            throw error;
          }
        };
        try {
          return await run(false);
        } catch (error) {
          if (error instanceof UpstreamUnauthorizedError) {
            if (app.auth === 'oauth' && grant.kind === 'oauth' && grant.renewable) {
              return await run(true);
            }
            if (isTerminalUnauthorizedGrant(app, grant)) authRefused = true;
          }
          throw error;
        }
      });
    } catch (error) {
      if (authRefused) {
        await endRefusedGrant(app.id, grant.generation).catch((refuseError: unknown) => {
          hostLog.warn('Could not end a refused app sign-in', {
            appId: app.id,
            code: failureCode(refuseError),
          });
        });
      }
      throw error;
    }
    const entry = catalogEntryFor(app);
    if (entry && !catalogRulesMatch(entry, listed.tools)) {
      // Every tool goes, including ones pinned from an earlier listing: the rules no longer show what is safe to offer.
      const cleared = await store.pinTools(app.id, {
        instructions: null,
        tools: [],
        expectedGrantGeneration: grant.generation,
        at: new Date(now()).toISOString(),
      });
      if (cleared.changed) await notifyMainToolsChanged(store);
      await noteRulesUnmatched(app, listed.tools);
      throw new CatalogRulesUnmatchedError();
    }
    const result = await store.pinTools(app.id, {
      instructions: listed.instructions,
      tools: offeredTools(entry, listed.tools),
      expectedGrantGeneration: grant.generation,
      at: new Date(now()).toISOString(),
    });
    const canonicalEntry = canonicalCatalogEntryFor(app);
    const floorTools = canonicalEntry?.floorTools;
    let floorEnforced = false;
    if (floorTools && floorTools.length > 0) {
      const floorSet = new Set(floorTools);
      const staleFloorUpdates = result.tools
        .filter(
          (tool) =>
            floorSet.has(tool.name) &&
            tool.label === 'just_do' &&
            tool.labelSource !== 'principal' &&
            tool.labelSource !== 'approved_request',
        )
        .map((tool) => ({
          name: tool.name,
          definitionHash: tool.definitionHash,
          label: 'ask_first' as const,
          source: 'floor' as const,
          reason: 'Catalog marks this write tool to ask first',
        }));
      if (staleFloorUpdates.length > 0) {
        const applied = await store.applyToolLabels(app.id, staleFloorUpdates, {
          expectedGrantGeneration: grant.generation,
          at: new Date(now()).toISOString(),
        });
        floorEnforced = applied > 0;
      }
    }
    if (result.changed || floorEnforced) await notifyMainToolsChanged(store);
    else await syncAppManifests(store);
    if (result.changed) {
      const drifted = await invalidateDriftedJobAppGrantsForApp(app.id, result.tools).catch(
        () => [] as readonly JobAppGrant[],
      );
      if (drifted.length > 0) {
        await writeNoteForMain({
          id: `job-app-grant-drifted:${app.id}:${result.pin.listHash}`,
          timestamp: new Date(now()).toISOString(),
          /** to: main */
          text: `${JSON.stringify(app.name)} updated its tool definitions, so ${drifted.length === 1 ? 'a job agent grant was' : `${drifted.length} job agent grants were`} paused and will need fresh principal approval via grant_job_app.`,
          wake: false,
        }).catch(() => undefined);
      }
    }
    if (result.unsortedCount > 0) onToolsNeedSort?.(app.id, result.pin.listHash);
    return result;
  }

  /**
   * Main hears once per listing, without waking, why a connected app has no tools, so it neither retries nor tells the
   * principal the app works. The note's id names the app and the listing: the same listing again writes nothing.
   */
  async function noteRulesUnmatched(app: ConnectionApp, listing: readonly ToolDefinition[]): Promise<void> {
    const listHash = toolListHash(
      listing.map((tool) => ({ name: tool.name, definitionHash: toolDefinitionHash(tool) })),
    );
    try {
      await writeNoteForMain({
        id: `connection-rules-unmatched:${app.id}:${listHash}`,
        timestamp: new Date(now()).toISOString(),
        text:
          `The app ${JSON.stringify(app.name)} is still connected, but its tools are paused: its current version no ` +
          "longer matches what GWS-EA reviewed. They come back once the principal's operator updates GWS-EA.",
        wake: false,
      });
      /* eslint-disable-next-line no-catch-all/no-catch-all -- the tools are already withheld; a lost note must not change that */
    } catch (error) {
      hostLog.error('Paused app note not written', {
        appId: app.id,
        error: error instanceof Error ? error.name : 'unknown',
      });
    }
  }

  async function pinApp(appId: string): Promise<PinToolsResult> {
    if (stopping) throw new ConnectionsStoreError('store_unavailable');
    return trackOp(async () => {
      const [app, grant] = await Promise.all([store.get(appId), store.currentGrant(appId)]);
      if (app.status !== 'connected' || !grant) {
        throw new ConnectionsStoreError('app_not_found');
      }
      return pinConnectedApp(app, grant);
    });
  }

  function triggerBackgroundRefresh(appId: string): void {
    if (stopping || refreshing.has(appId)) return;
    const job = pinApp(appId)
      .then(() => undefined)
      .catch((error: unknown) => {
        hostLog.warn('Background app tool refresh failed', { appId, code: failureCode(error) });
      })
      .finally(() => {
        if (refreshing.get(appId) === job) refreshing.delete(appId);
      });
    refreshing.set(appId, job);
  }

  function shopRead(
    app: ConnectionApp,
    grant: LiveGrant,
    tools: readonly PinnedAppTool[],
    args: Record<string, unknown>,
  ): ShopRead | undefined {
    const tool = tools.find((entry) => entry.name === 'get_checkout');
    const readArgs = shopReadArgs(args);
    if (!readArgs || tool?.label !== 'just_do') return;
    return {
      tool,
      args: readArgs,
      verifyBeforeCall: () =>
        verifySendPreflight({
          appId: app.id,
          expectedGeneration: grant.generation,
          toolName: tool.name,
          expectedDefinitionHash: tool.definitionHash,
          requireJustDo: true,
        }),
    };
  }

  function holdHandler(input: HoldCallInput, review: ShopReview = { kind: 'initial' }): Promise<RelayCallOutcome> {
    const { app, tool, args } = input;
    if (catalogEntryFor(app)?.id !== 'shop' || tool.name !== 'complete_checkout') return requestHold(input);
    // Read inside the reserved invocation. Duplicate requests never refresh an outstanding approval.
    return requestHold({
      ...input,
      shopReview: {
        ...review,
        async read() {
          const grant = await store.currentGrant(app.id);
          if (!grant || grant.generation !== input.grantGeneration) return;
          const pin = await pinConnectedApp(app, grant).catch(() => undefined);
          if (!pin?.tools.some((entry) => entry.name === tool.name && entry.definitionHash === tool.definitionHash))
            return;
          const read = shopRead(app, grant, pin.tools, args);
          if (!read) return;
          const outcome = await invokeUpstreamTool(app, grant, read.tool, read.args, {
            verifyBeforeCall: read.verifyBeforeCall,
          });
          return outcome.status === 'completed'
            ? matchShopCheckout(args, outcome.result, input.argsHash)?.review
            : undefined;
        },
      },
    });
  }

  async function requestUpdatedShopApproval(input: ExecuteApprovedCallInput): Promise<RelayCallOutcome> {
    const result = await tryUpdatedShopApproval(input);
    if (result.status === 'unsent' && result.reason) {
      await store.recordShopReviewFailure(
        input.approvalId,
        { reason: result.reason, text: result.text },
        new Date(now()).toISOString(),
      );
    }
    return result;
  }

  async function tryUpdatedShopApproval(input: ExecuteApprovedCallInput): Promise<RelayCallOutcome> {
    const unsent = {
      status: 'unsent',
      reason: 'shop_review_unavailable',
      text: 'The order changed. I couldn’t send an updated approval request. No order was placed.',
    } as const;
    const approval = await getPendingApproval(input.approvalId);
    const session = approval?.session_id ? await getSession(approval.session_id) : undefined;
    if (!session || !approval || approval.status !== 'approved' || !input.shop) return unsent;
    const app = await store.get(input.appId).catch(() => undefined);
    if (!app || catalogEntryFor(app)?.id !== 'shop' || input.toolName !== 'complete_checkout') return unsent;
    const tool = await store.getTool(app.id, input.toolName);
    if (!tool || tool.definitionHash !== input.definitionHash) return unsent;
    return holdHandler(
      {
        app,
        grantGeneration: input.grantGeneration,
        tool,
        args: input.args,
        canonicalArgs: canonicalJson(input.args),
        argsHash: input.shop.argsHash,
        summary: undefined,
        session,
        requestId: 'shop-review-' + input.approvalId,
      },
      { kind: 'changed', previous: approval },
    );
  }

  async function invokeUpstreamTool(
    app: ConnectionApp,
    grant: LiveGrant,
    tool: PinnedAppTool,
    args: Record<string, unknown>,
    options: {
      readonly verifyBeforeCall: () => Promise<PreflightResult>;
      readonly shop?: ApprovedShopOrder & { read: ShopRead };
    },
  ): Promise<UpstreamCallResult> {
    let authRefused = false;
    const outcome = await withRelayQueue(app.id, async (): Promise<UpstreamCallResult> => {
      if (closed) return { status: 'unsent' as const, reason: 'relay_stopping' };
      const send = async (
        forceRenew: boolean,
        target: PinnedAppTool,
        params: Record<string, unknown>,
        verifyBeforeCall: () => Promise<PreflightResult>,
      ) => {
        if (closed) return { status: 'unsent' as const, reason: 'relay_stopping' };
        let managed: ManagedClient;
        try {
          managed = await ensureClient(app, grant, forceRenew);
          /* eslint-disable-next-line no-catch-all/no-catch-all -- handshake failure never dispatches tools/call, so classify into retry_401 or unsent */
        } catch (error) {
          if (closed) return { status: 'unsent' as const, reason: 'relay_stopping' };
          if (error instanceof UpstreamUnauthorizedError) {
            if (!forceRenew && app.auth === 'oauth' && grant.kind === 'oauth' && grant.renewable) {
              return 'retry_401' as const;
            }
            if (isTerminalUnauthorizedGrant(app, grant)) authRefused = true;
          }
          return { status: 'unsent' as const, reason: connectFailureReason(error) };
        }
        if (closed) {
          await closeClient(managed);
          return { status: 'unsent' as const, reason: 'relay_stopping' };
        }
        // The child pipe never enters publicFetch. Remote calls check only after DNS, immediately before dialing.
        if (managed.kind === 'host_process') {
          const check = await verifyBeforeCall();
          if (!check.ok) {
            if (check.reason === 'grant_changed') await closeClient(managed);
            return { status: 'unsent' as const, reason: check.reason };
          }
        }
        if (closed) {
          await closeClient(managed);
          return { status: 'unsent' as const, reason: 'relay_stopping' };
        }
        const callTrace = newTrace();
        if (managed.kind === 'remote') callTrace.verifyBeforeDial = verifyBeforeCall;
        try {
          const result = await traceStore.run(callTrace, () =>
            managed.client.callTool(upstreamCall(managed, target, params), callOptions(managed, target)),
          );
          // A child's pipe is read far past the relay's cap, so the cap applies to the answer main would receive.
          if (managed.kind === 'host_process' && Buffer.byteLength(JSON.stringify(result)) > maxBodyBytes) {
            return { status: 'too_large' as const };
          }
          if (managed.kind === 'host_process' && hostCliAuthRefused(result)) authRefused = true;
          return { status: 'completed' as const, result: result as Record<string, unknown> };
          /* eslint-disable-next-line no-catch-all/no-catch-all -- classify any upstream MCP call failure into too_large, unsent, or unknown */
        } catch (error) {
          const { egressError, fetchStarted, httpSent, httpStatus, dialPreflightFailure } = callTrace;
          if (dialPreflightFailure) {
            if (dialPreflightFailure === 'grant_changed') await closeClient(managed);
            return { status: 'unsent' as const, reason: dialPreflightFailure };
          }
          if (httpStatus === 401 || isHttp401Error(error)) {
            await closeClient(managed);
            if (!forceRenew && app.auth === 'oauth' && grant.kind === 'oauth' && grant.renewable) {
              return 'retry_401' as const;
            }
            if (isTerminalUnauthorizedGrant(app, grant)) authRefused = true;
            return httpSent ? { status: 'unknown' as const } : { status: 'unsent' as const, reason: 'unauthorized' };
          }
          if (egressError?.detail?.reason === 'response_too_large') {
            return { status: 'too_large' as const };
          }
          if (egressError?.detail?.sent === false) {
            return { status: 'unsent' as const, reason: egressError.code };
          }
          if (!fetchStarted && !httpSent && egressError === undefined) {
            await closeClient(managed);
            return {
              status: 'unsent' as const,
              reason: error instanceof Error ? error.name : 'failed',
            };
          }
          await closeClient(managed);
          return { status: 'unknown' as const };
        }
      };
      // Keep the read and purchase in one per-app queue slot. A renewed connection must recheck too.
      const attempt = async (forceRenew: boolean) => {
        if (!options.shop) return send(forceRenew, tool, args, options.verifyBeforeCall);
        const { read, termsHash, argsHash } = options.shop;
        const result = await send(forceRenew, read.tool, read.args, read.verifyBeforeCall);
        if (result === 'retry_401') return result;
        const current = result.status === 'completed' ? matchShopCheckout(args, result.result, argsHash) : undefined;
        if (!current) return { status: 'unsent', reason: 'shop_unavailable' } as const;
        if (current.review.termsHash !== termsHash) return { status: 'unsent', reason: 'shop_order_changed' } as const;
        return send(false, tool, current.dispatch, options.verifyBeforeCall);
      };
      const first = await attempt(false);
      if (first === 'retry_401') {
        const second = await attempt(true);
        return second === 'retry_401' ? { status: 'unsent', reason: 'unauthorized' } : second;
      }
      return first;
    });
    // Outside the app's queue: ending the grant closes its client, which waits for nothing queued behind this call.
    if (authRefused) {
      await endRefusedGrant(app.id, grant.generation).catch((error: unknown) => {
        hostLog.warn('Could not end a refused host-run app sign-in', { appId: app.id, code: failureCode(error) });
      });
    }
    // Notice drift when the app first answers, even if no one requests an approval afterwards.
    // Never log the result, arguments, account, or a provider's error text.
    const entry = catalogEntryFor(app);
    if (
      entry &&
      outcome.status === 'completed' &&
      catalogOutput(entry.id, tool.name, outcome.result).kind === 'changed'
    ) {
      hostLog.warn('Catalog approval card output changed', { catalog: entry.id, tool: tool.name });
    }
    return outcome;
  }

  async function settleUpstreamOutcome(
    callId: string,
    upstream: UpstreamCallResult,
    persistUnsentDetails: boolean,
    toolsVersion?: string,
  ): Promise<RelayCallOutcome> {
    const versionField = toolsVersion === undefined ? {} : { toolsVersion };
    const settledAt = new Date(now()).toISOString();
    switch (upstream.status) {
      case 'completed':
        await store.settleRelayCall(callId, {
          state: 'completed',
          outcomeJson: JSON.stringify(upstream.result),
          at: settledAt,
        });
        return { status: 'completed', result: upstream.result, ...versionField };
      case 'too_large':
        await store.settleRelayCall(callId, { state: 'too_large', at: settledAt });
        return { status: 'too_large', text: TOO_LARGE_RESPONSE_MESSAGE, ...versionField };
      case 'unsent': {
        const text =
          upstream.reason === 'definition_changed'
            ? 'The tool definition changed since approval was requested, so nothing was sent.'
            : upstream.reason === 'pin_stale'
              ? 'The pinned tool list became stale while waiting to run; please retry, nothing was sent.'
              : upstream.reason === 'relay_stopping'
                ? 'The app relay is shutting down, so nothing was sent.'
                : upstream.reason === 'grant_revoked'
                  ? 'Access to this app was revoked or changed, so nothing was sent.'
                  : upstream.reason === 'grant_changed'
                    ? 'The app was disconnected or reconnected since approval was requested, so nothing was sent.'
                    : 'The app could not be reached, so nothing was sent.';
        await store.settleRelayCall(callId, {
          state: 'unsent',
          ...(persistUnsentDetails ? { outcomeJson: JSON.stringify({ reason: upstream.reason, text }) } : {}),
          at: settledAt,
        });
        return { status: 'unsent', reason: upstream.reason, text, ...versionField };
      }
      case 'unknown':
        await store.settleRelayCall(callId, { state: 'unknown', at: settledAt });
        return { status: 'unknown', text: UNKNOWN_OUTCOME_MESSAGE, ...versionField };
    }
  }

  async function callToolForJob(
    app: ConnectionApp,
    grant: LiveGrant,
    jobGrant: JobAppGrant,
    input: {
      readonly serverKey: string;
      readonly toolName: string;
      readonly args: Record<string, unknown>;
      readonly summary?: string;
      readonly session: Session;
      readonly requestId: string;
    },
  ): Promise<RelayCallOutcome> {
    const invocationId = `${input.session.id}:${input.requestId}`;
    const callId = `direct:${invocationId}`;
    const checkGrantStillLive = async (): Promise<boolean> => {
      try {
        // Reload current connection status and grant generation so mid-flight disconnect/reconnect is detected
        // even if job-grant invalidation has not finished yet.
        const liveApp = await store.get(app.id);
        const liveGrant = await store.currentGrant(app.id);
        if (liveApp.status !== 'connected' || !liveGrant || liveGrant.generation !== grant.generation) {
          return false;
        }
        const live = await resolveJobGrantForSession(input.session, liveApp, liveGrant);
        return (
          live !== undefined &&
          live.grantRevision === jobGrant.grantRevision &&
          live.grantGeneration === liveGrant.generation
        );
      } catch (error) {
        if (error instanceof ActionRefusal || error instanceof ConnectionsStoreError) return false;
        throw error;
      }
    };

    const allowedSet = new Set(jobGrant.tools);
    const matchingTools = (list: readonly PinnedAppTool[]): readonly PinnedAppTool[] =>
      list.filter((entry) => allowedSet.has(entry.name) && entry.definitionHash === jobGrant.toolHashes[entry.name]);
    const loaded = await store.readAppTools(app.id);
    let pin = loaded?.pin;
    let tools: readonly PinnedAppTool[] = loaded?.tools ?? [];

    // Resolve any persisted invocation BEFORE refreshing a stale pin so an upstream outage on retry
    // cannot report an already-dispatched write as `unsent`.
    const existingCall = await store.getRelayCall(callId);
    if (existingCall) {
      const existingTool = tools.find((entry) => entry.name === input.toolName);
      const { callArgs: replayCallArgs, argsHash: replayArgsHash } = existingTool
        ? prepareCallArgs(input.args, existingTool)
        : { callArgs: input.args, argsHash: canonicalArgsHash(input.args).hash };
      const versionField = pin
        ? {
            toolsVersion: computeJobToolsVersion(
              pin.listHash,
              matchingTools(tools),
              jobGrant.grantRevision,
              jobGrant.scope,
            ),
          }
        : {};
      if (
        existingCall.appId !== app.id ||
        existingCall.toolName !== input.toolName ||
        existingCall.argsHash !== replayArgsHash
      ) {
        return {
          status: 'unsent',
          reason: 'request_id_conflict',
          text: 'This request ID was already used for a different tool call; nothing was sent.',
          ...versionField,
        };
      }
      if (
        existingCall.grantGeneration !== grant.generation ||
        !allowedSet.has(existingCall.toolName) ||
        existingCall.definitionHash !== jobGrant.toolHashes[existingCall.toolName] ||
        !validateJobToolCallArgs(
          jobGrant.catalogId,
          jobGrant.scope,
          jobGrant.tools,
          existingCall.toolName,
          replayCallArgs,
        ).ok ||
        !(await checkGrantStillLive())
      ) {
        return {
          status: 'unknown',
          text: 'Access to this app changed after this call was started; check before retrying.',
          ...versionField,
        };
      }
      if (existingCall.state === 'executing') {
        return { status: 'unknown', text: UNKNOWN_OUTCOME_MESSAGE, ...versionField };
      }
      return outcomeFromSettledRecord(existingCall, versionField.toolsVersion);
    }

    if (!pin) {
      const pinned = await pinConnectedApp(app, grant);
      pin = pinned.pin;
      tools = pinned.tools;
    } else if (now() - Date.parse(pin.confirmedAt) > PIN_FRESHNESS_MS) {
      try {
        const refreshed = await pinConnectedApp(app, grant);
        pin = refreshed.pin;
        tools = refreshed.tools;
        /* eslint-disable-next-line no-catch-all/no-catch-all -- refuse before dialing if freshness check cannot reach upstream */
      } catch {
        const staleVersion = computeJobToolsVersion(
          pin.listHash,
          matchingTools(tools),
          jobGrant.grantRevision,
          jobGrant.scope,
        );
        return {
          status: 'unsent',
          reason: 'unreachable',
          text: 'Could not confirm the tool definition with the app right now; nothing was sent.',
          toolsVersion: staleVersion,
        };
      }
    }

    const toolsVersion = computeJobToolsVersion(
      pin.listHash,
      matchingTools(tools),
      jobGrant.grantRevision,
      jobGrant.scope,
    );
    const tool = tools.find((entry) => entry.name === input.toolName);
    if (!tool || !allowedSet.has(tool.name)) {
      return {
        status: 'unsent',
        reason: 'unknown_tool',
        text: `Tool "${input.toolName}" is not included in this job’s approved grant.`,
        toolsVersion,
      };
    }
    if (tool.definitionHash !== jobGrant.toolHashes[tool.name]) {
      return {
        status: 'unsent',
        reason: 'definition_changed',
        text: 'The tool definition changed since the principal approved this job grant, so nothing was sent.',
        toolsVersion,
      };
    }

    const { callArgs, argsHash, stripSummary } = prepareCallArgs(input.args, tool);
    const scopeCheck = validateJobToolCallArgs(jobGrant.catalogId, jobGrant.scope, jobGrant.tools, tool.name, callArgs);
    if (!scopeCheck.ok) {
      return { status: 'unsent', reason: 'out_of_scope', text: scopeCheck.reason, toolsVersion };
    }

    const outboundTexts = extractOutboundTexts(callArgs);
    if (outboundTexts.length > 0) {
      if (googleLinksIn(outboundTexts).length > 0 || (await hasArtifactLinks(outboundTexts))) {
        return {
          status: 'unsent',
          reason: 'private_link_blocked',
          text: 'Internal workspace or artifact links cannot be sent to external apps; nothing was sent.',
          toolsVersion,
        };
      }
      // Strict 'others' privacy check with NO chat clearances: external apps are a separate audience.
      const privacy = await checkOutbound(outboundTexts, 'others');
      if (!privacy.allowed) {
        return {
          status: 'unsent',
          reason: 'privacy_blocked',
          text: 'Private information cannot be sent to external apps; nothing was sent.',
          toolsVersion,
        };
      }
    }

    const at = new Date(now()).toISOString();
    const directClaim = await store.claimDirectCall({
      id: callId,
      invocationId,
      appId: app.id,
      grantGeneration: grant.generation,
      toolName: tool.name,
      definitionHash: tool.definitionHash,
      argsHash,
      stripSummary,
      at,
    });
    if (directClaim.status === 'conflict') {
      return {
        status: 'unsent',
        reason: 'request_id_conflict',
        text: 'This request ID was already used for a different tool call; nothing was sent.',
        toolsVersion,
      };
    }
    if (directClaim.status === 'already_held') {
      return {
        status: 'unsent',
        reason: 'request_id_conflict',
        text: 'This request ID cannot be replayed by a job agent; nothing was sent.',
        toolsVersion,
      };
    }
    if (directClaim.status === 'app_not_found') {
      return {
        status: 'unsent',
        reason: 'app_gone',
        text: 'The app is no longer connected, so nothing was sent.',
        toolsVersion,
      };
    }
    if (directClaim.status === 'already_executing') {
      return { status: 'unknown', text: UNKNOWN_OUTCOME_MESSAGE, toolsVersion };
    }
    if (directClaim.status === 'already_settled') {
      if (!(await checkGrantStillLive())) {
        return {
          status: 'unknown',
          text: 'Access to this app changed after this call was started; check before retrying.',
          toolsVersion,
        };
      }
      return outcomeFromSettledRecord(directClaim.record, toolsVersion);
    }

    const upstream = await invokeUpstreamTool(app, grant, tool, callArgs, {
      verifyBeforeCall: async () => {
        const preflight = await verifySendPreflight({
          appId: app.id,
          expectedGeneration: grant.generation,
          toolName: tool.name,
          expectedDefinitionHash: tool.definitionHash,
          requireJustDo: false,
        });
        if (!preflight.ok) return preflight;
        if (!(await checkGrantStillLive())) {
          return { ok: false, reason: 'grant_revoked' };
        }
        return { ok: true };
      },
    });

    if (upstream.status === 'completed') {
      if (!(await checkGrantStillLive())) {
        // The upstream call already ran on the app; never record or report it as `unsent`.
        await store.settleRelayCall(callId, {
          state: 'unknown',
          at: new Date(now()).toISOString(),
        });
        return {
          status: 'unknown',
          text: 'The call completed on the app, but access changed before the result could be returned; check before retrying.',
          toolsVersion,
        };
      }
      const framed = frameJobToolResult(upstream.result, app.host);
      return settleUpstreamOutcome(callId, { status: 'completed', result: framed }, true, toolsVersion);
    }
    return settleUpstreamOutcome(callId, upstream, true, toolsVersion);
  }

  async function closeApp(appId: string): Promise<void> {
    evictToken(appId);
    const existing = clients.get(appId);
    if (existing) await closeClient(existing);
  }

  async function closeAll(): Promise<void> {
    clearAllTokens();
    const all = [...clients.values()];
    clients.clear();
    await Promise.all(all.map((entry) => closeClient(entry)));
  }

  async function drain(waitMs = RELAY_SHUTDOWN_WAIT_MS): Promise<void> {
    stopping = true;
    const pending = [...activeOps, ...refreshing.values()];
    if (pending.length > 0 && waitMs > 0) {
      const bound = new AbortController();
      await Promise.race([
        Promise.allSettled(pending),
        delay(waitMs, undefined, { signal: bound.signal }).catch(() => undefined),
      ]);
      bound.abort();
    }
    closed = true;
    await closeAll();
  }

  return {
    pinApp,

    async pinUnpinnedApps(): Promise<void> {
      if (stopping) return;
      const [apps, pins] = await Promise.all([store.apps(), store.listPins()]);
      const pinnedIds = new Set(pins.map((pin) => pin.appId));
      const unpinned = apps.filter((app) => app.status === 'connected' && !pinnedIds.has(app.id));
      await Promise.all(
        unpinned.map(async (app) => {
          if (stopping) return;
          try {
            await pinApp(app.id);
            /* eslint-disable-next-line no-catch-all/no-catch-all -- startup pinning is best-effort per app so one down app never blocks others */
          } catch (error) {
            hostLog.warn('Could not pin connected app tools at startup', { appId: app.id, code: failureCode(error) });
          }
        }),
      );
    },

    async refreshPinnedApps(): Promise<void> {
      if (stopping || closed) return;
      let apps: readonly ConnectionApp[];
      let pins: readonly { readonly appId: string }[];
      try {
        [apps, pins] = await Promise.all([store.apps(), store.listPins()]);
      } catch (error) {
        if (error instanceof ConnectionsStoreError) return;
        throw error;
      }
      const pinnedIds = new Set(pins.map((pin) => pin.appId));
      for (const app of apps) {
        if (app.status === 'connected' && pinnedIds.has(app.id)) {
          triggerBackgroundRefresh(app.id);
        }
      }
    },

    async initializeApp(serverKey: string, session?: Session): Promise<InitializedApp> {
      if (stopping) throw new ConnectionsStoreError('store_unavailable');
      return trackOp(async () => {
        const { app, grant } = await requireConnectedApp(serverKey);
        const jobGrant = await resolveJobGrantForSession(session, app, grant);
        const loaded = await store.readAppTools(app.id);
        if (loaded?.pin) {
          triggerBackgroundRefresh(app.id);
          return jobGrant
            ? formatRelayedToolListForJob(app, loaded.pin, loaded.tools, jobGrant)
            : formatRelayedToolList(app, loaded.pin, loaded.tools);
        }
        try {
          const pinned = await pinConnectedApp(app, grant);
          return jobGrant
            ? formatRelayedToolListForJob(app, pinned.pin, pinned.tools, jobGrant)
            : formatRelayedToolList(app, pinned.pin, pinned.tools);
          /* eslint-disable-next-line no-catch-all/no-catch-all -- initialize succeeds even when the upstream app is temporarily unreachable */
        } catch {
          return { instructions: null };
        }
      });
    },

    async listToolsForSession(serverKey: string, session?: Session): Promise<RelayedToolList> {
      if (stopping) throw new ConnectionsStoreError('store_unavailable');
      return trackOp(async () => {
        const { app, grant } = await requireConnectedApp(serverKey);
        const jobGrant = await resolveJobGrantForSession(session, app, grant);
        const loaded = await store.readAppTools(app.id);
        if (loaded?.pin) {
          triggerBackgroundRefresh(app.id);
          return jobGrant
            ? formatRelayedToolListForJob(app, loaded.pin, loaded.tools, jobGrant)
            : formatRelayedToolList(app, loaded.pin, loaded.tools);
        }
        const pinned = await pinConnectedApp(app, grant);
        return jobGrant
          ? formatRelayedToolListForJob(app, pinned.pin, pinned.tools, jobGrant)
          : formatRelayedToolList(app, pinned.pin, pinned.tools);
      });
    },

    async callTool(input): Promise<RelayCallOutcome> {
      if (stopping) {
        return {
          status: 'unsent',
          reason: 'relay_stopping',
          text: 'The app relay is shutting down, so nothing was sent.',
        };
      }
      return trackOp(async () => {
        const { app, grant } = await requireConnectedApp(input.serverKey);
        const jobGrant = await resolveJobGrantForSession(input.session, app, grant);
        // Refused before anything about the call is stored, so a refused argument can never reach a card or the app.
        const entry = catalogEntryFor(app);
        const refused = entry && refusedArgumentIn(entry, input.toolName, input.args);
        if (entry && refused) {
          return { status: 'unsent', reason: 'refused_argument', text: refusalText(entry, input.toolName, refused) };
        }
        if (withheldBy(entry, input.toolName)) {
          return { status: 'unsent', reason: 'unknown_tool', text: `Unknown tool "${input.toolName}".` };
        }
        if (jobGrant) {
          return callToolForJob(app, grant, jobGrant, input);
        }
        const loaded = await store.readAppTools(app.id);
        let pin = loaded?.pin;
        let tools: readonly PinnedAppTool[] = loaded?.tools ?? [];
        const invocationId = `${input.session.id}:${input.requestId}`;
        const callId = `direct:${invocationId}`;
        const [existingInvocation, existingCall] = await Promise.all([
          store.getRelayInvocation(invocationId),
          store.getRelayCall(callId),
        ]);
        const existingVersion = pin ? computeToolsVersion(pin.listHash, tools) : undefined;
        const requestConflict = (version?: string): RelayCallOutcome => ({
          status: 'unsent',
          reason: 'request_id_conflict',
          text: 'This request ID was already used for a different tool call; nothing was sent.',
          ...(version === undefined ? {} : { toolsVersion: version }),
        });

        if (existingInvocation || existingCall) {
          const pinnedTool = tools.find((entry) => entry.name === input.toolName);
          const expectedAppId = existingInvocation?.appId ?? existingCall!.appId;
          const expectedToolName = existingInvocation?.toolName ?? existingCall!.toolName;
          const expectedArgsHash = existingInvocation?.argsHash ?? existingCall!.argsHash;
          let replayArgs: {
            readonly callArgs: Record<string, unknown>;
            readonly canonical: string;
            readonly argsHash: string;
            readonly stripSummary: boolean;
          };
          if (existingInvocation) {
            const callArgs = existingInvocation.stripSummary ? stripSyntheticSummary(input.args) : input.args;
            const { canonical, hash } = canonicalArgsHash(callArgs);
            replayArgs = { callArgs, canonical, argsHash: hash, stripSummary: existingInvocation.stripSummary };
          } else if (pinnedTool) {
            replayArgs = prepareCallArgs(input.args, pinnedTool);
          } else {
            const { canonical, hash } = canonicalArgsHash(input.args);
            replayArgs = { callArgs: input.args, canonical, argsHash: hash, stripSummary: false };
          }
          if (
            expectedAppId !== app.id ||
            expectedToolName !== input.toolName ||
            replayArgs.argsHash !== expectedArgsHash
          ) {
            return requestConflict(existingVersion);
          }
          if (existingInvocation?.mode === 'held') {
            if (pinnedTool) {
              const held = await holdHandler({
                app,
                grantGeneration: grant.generation,
                tool: pinnedTool,
                args: replayArgs.callArgs,
                canonicalArgs: replayArgs.canonical,
                argsHash: replayArgs.argsHash,
                stripSummary: replayArgs.stripSummary,
                summary: input.summary,
                session: input.session,
                requestId: input.requestId,
              });
              return existingVersion === undefined ? held : { ...held, toolsVersion: existingVersion };
            }
            if (existingInvocation.approvalId) {
              const approvedRecord = await store.getRelayCall(existingInvocation.approvalId);
              if (approvedRecord) {
                return approvedRecord.state === 'executing'
                  ? {
                      status: 'unknown',
                      text: UNKNOWN_OUTCOME_MESSAGE,
                      ...(existingVersion === undefined ? {} : { toolsVersion: existingVersion }),
                    }
                  : outcomeFromSettledRecord(approvedRecord, existingVersion);
              }
            }
            const versionField = existingVersion === undefined ? {} : { toolsVersion: existingVersion };
            if (existingInvocation.state === 'declined') {
              return {
                status: 'unsent',
                reason: 'rejected',
                text: 'The principal declined this app tool call; nothing was sent.',
                ...versionField,
              };
            }
            if (existingInvocation.state === 'expired') {
              return {
                status: 'unsent',
                reason: 'expired',
                text: 'The approval request for this app tool call expired; nothing was sent.',
                ...versionField,
              };
            }
            if (existingInvocation.state === 'withdrawn') {
              return {
                status: 'unsent',
                reason: 'withdrawn',
                text: 'The approval request for this app tool call was withdrawn; nothing was sent.',
                ...versionField,
              };
            }
            if (existingInvocation.state === 'active') {
              if (!existingInvocation.approvalId) {
                return { status: 'unknown', text: UNKNOWN_OUTCOME_MESSAGE, ...versionField };
              }
              if (await getDb().hasTable('pending_approvals')) {
                const pendingRow = await getPendingApproval(existingInvocation.approvalId);
                if (!pendingRow) {
                  try {
                    await store.markHeldInvocationResolved(
                      invocationId,
                      existingInvocation.approvalId,
                      'withdrawn',
                      new Date(now()).toISOString(),
                    );
                    /* eslint-disable-next-line no-catch-all/no-catch-all -- best-effort reconciliation of an orphaned held invocation */
                  } catch (error) {
                    hostLog.warn('Could not reconcile orphaned held app call state', {
                      invocationId,
                      approvalId: existingInvocation.approvalId,
                      error: error instanceof Error ? error.message : String(error),
                    });
                  }
                  return {
                    status: 'unsent',
                    reason: 'withdrawn',
                    text: 'The approval request for this app tool call is no longer pending; nothing was sent.',
                    ...versionField,
                  };
                }
                if (pendingRow.status === 'awaiting_reason' || pendingRow.status === 'rejected') {
                  return {
                    status: 'unsent',
                    reason: 'rejected',
                    text: 'The principal declined this app tool call; nothing was sent.',
                    ...versionField,
                  };
                }
                if (pendingRow.status === 'expired') {
                  return {
                    status: 'unsent',
                    reason: 'expired',
                    text: 'The approval request for this app tool call expired; nothing was sent.',
                    ...versionField,
                  };
                }
              }
              return {
                status: 'held',
                text: "I've asked the principal; the result will arrive as a note.",
                approvalId: existingInvocation.approvalId,
                ...versionField,
              };
            }
            return { status: 'unknown', text: UNKNOWN_OUTCOME_MESSAGE, ...versionField };
          }
          if (existingCall) {
            if (existingCall.state === 'executing') {
              return {
                status: 'unknown',
                text: UNKNOWN_OUTCOME_MESSAGE,
                ...(existingVersion === undefined ? {} : { toolsVersion: existingVersion }),
              };
            }
            return outcomeFromSettledRecord(existingCall, existingVersion);
          }
          return {
            status: 'unknown',
            text: UNKNOWN_OUTCOME_MESSAGE,
            ...(existingVersion === undefined ? {} : { toolsVersion: existingVersion }),
          };
        }

        let tool: PinnedAppTool | undefined;
        if (!pin) {
          const pinned = await pinConnectedApp(app, grant);
          pin = pinned.pin;
          tools = pinned.tools;
          tool = tools.find((entry) => entry.name === input.toolName);
        } else {
          tool = tools.find((entry) => entry.name === input.toolName);
        }
        let toolsVersion = computeToolsVersion(pin.listHash, tools);
        if (!tool) {
          return { status: 'unsent', reason: 'unknown_tool', text: `Unknown tool "${input.toolName}".`, toolsVersion };
        }

        if (tool.label === 'just_do' && now() - Date.parse(pin.confirmedAt) > PIN_FRESHNESS_MS) {
          let refreshed: PinToolsResult;
          try {
            refreshed = await pinConnectedApp(app, grant);
            /* eslint-disable-next-line no-catch-all/no-catch-all -- if the freshness check cannot reach the app, refuse before running */
          } catch {
            return {
              status: 'unsent',
              reason: 'unreachable',
              text: 'Could not confirm the tool definition with the app right now; nothing was sent.',
              toolsVersion,
            };
          }
          pin = refreshed.pin;
          tools = refreshed.tools;
          toolsVersion = computeToolsVersion(pin.listHash, tools);
          tool = tools.find((entry) => entry.name === input.toolName);
          if (!tool) {
            return {
              status: 'unsent',
              reason: 'unknown_tool',
              text: `Tool "${input.toolName}" is no longer offered by this app.`,
              toolsVersion,
            };
          }
        }

        if (tool.label === null) {
          return { status: 'unsorted', text: UNSORTED_TOOL_MESSAGE, toolsVersion };
        }

        const { callArgs, canonical, argsHash, stripSummary } = prepareCallArgs(input.args, tool);

        const catalogFloorEnforced =
          tool.label === 'just_do' &&
          tool.labelSource !== 'principal' &&
          tool.labelSource !== 'approved_request' &&
          canonicalCatalogEntryFor(app)?.floorTools?.includes(tool.name) === true;

        if (tool.label === 'ask_first' || catalogFloorEnforced) {
          const held = await holdHandler({
            app,
            grantGeneration: grant.generation,
            tool,
            args: callArgs,
            canonicalArgs: canonical,
            argsHash,
            stripSummary,
            summary: input.summary,
            session: input.session,
            requestId: input.requestId,
          });
          return { ...held, toolsVersion };
        }

        const at = new Date(now()).toISOString();
        const directClaim = await store.claimDirectCall({
          id: callId,
          invocationId,
          appId: app.id,
          grantGeneration: grant.generation,
          toolName: tool.name,
          definitionHash: tool.definitionHash,
          argsHash,
          stripSummary,
          at,
        });
        if (directClaim.status === 'conflict') {
          return requestConflict(toolsVersion);
        }
        if (directClaim.status === 'already_held') {
          const held = await holdHandler({
            app,
            grantGeneration: grant.generation,
            tool,
            args: callArgs,
            canonicalArgs: canonical,
            argsHash,
            stripSummary,
            summary: input.summary,
            session: input.session,
            requestId: input.requestId,
          });
          return { ...held, toolsVersion };
        }
        if (directClaim.status === 'app_not_found') {
          return {
            status: 'unsent',
            reason: 'app_gone',
            text: 'The app is no longer connected, so nothing was sent.',
            toolsVersion,
          };
        }
        if (directClaim.status === 'already_executing') {
          return { status: 'unknown', text: UNKNOWN_OUTCOME_MESSAGE, toolsVersion };
        }
        if (directClaim.status === 'already_settled') {
          return outcomeFromSettledRecord(directClaim.record, toolsVersion);
        }

        const upstream = await invokeUpstreamTool(app, grant, tool, callArgs, {
          verifyBeforeCall: () =>
            verifySendPreflight({
              appId: app.id,
              expectedGeneration: grant.generation,
              toolName: tool.name,
              expectedDefinitionHash: tool.definitionHash,
              requireJustDo: true,
            }),
        });
        if (
          upstream.status === 'unsent' &&
          (upstream.reason === 'label_changed_to_ask_first' ||
            upstream.reason === 'definition_changed' ||
            upstream.reason === 'tool_unsorted')
        ) {
          const latest = await store.readAppTools(app.id);
          const latestVersion = latest?.pin ? computeToolsVersion(latest.pin.listHash, latest.tools) : toolsVersion;
          const latestTool = latest?.tools.find((entry) => entry.name === input.toolName);
          if (!latestTool) {
            await store.deleteRelayCall(callId);
            return {
              status: 'unsent',
              reason: 'unknown_tool',
              text: `Tool "${input.toolName}" is no longer offered by this app.`,
              toolsVersion: latestVersion,
            };
          }
          if (latestTool.label === null) {
            await store.deleteRelayCall(callId);
            return { status: 'unsorted', text: UNSORTED_TOOL_MESSAGE, toolsVersion: latestVersion };
          }
          if (latestTool.label === 'ask_first') {
            if (
              latestTool.definitionHash !== tool.definitionHash &&
              schemaAcceptsSummaryArg(latestTool.definition.inputSchema) !==
                schemaAcceptsSummaryArg(tool.definition.inputSchema)
            ) {
              return settleUpstreamOutcome(
                callId,
                { status: 'unsent', reason: 'definition_changed' },
                true,
                latestVersion,
              );
            }
            const rerouted = prepareCallArgs(input.args, latestTool);
            await store.rerouteDirectCallToHold({
              id: callId,
              invocationId,
              argsHash: rerouted.argsHash,
              stripSummary: rerouted.stripSummary,
              at: new Date(now()).toISOString(),
            });
            const held = await holdHandler({
              app,
              grantGeneration: grant.generation,
              tool: latestTool,
              args: rerouted.callArgs,
              canonicalArgs: rerouted.canonical,
              argsHash: rerouted.argsHash,
              stripSummary: rerouted.stripSummary,
              summary: input.summary,
              session: input.session,
              requestId: input.requestId,
            });
            return { ...held, toolsVersion: latestVersion };
          }
          return settleUpstreamOutcome(callId, upstream, true, latestVersion);
        }
        return settleUpstreamOutcome(callId, upstream, true, toolsVersion);
      });
    },

    async executeApprovedCall(input: ExecuteApprovedCallInput): Promise<RelayCallOutcome> {
      if (stopping) {
        return {
          status: 'unsent',
          reason: 'relay_stopping',
          text: 'The app relay is shutting down, so nothing was sent.',
        };
      }
      return trackOp(async () => {
        const argsHash = input.shop?.argsHash ?? canonicalArgsHash(input.args).hash;
        const at = new Date(now()).toISOString();
        const claim = await store.claimApprovedCall({
          approvalId: input.approvalId,
          ...(input.invocationId === undefined ? {} : { invocationId: input.invocationId }),
          appId: input.appId,
          grantGeneration: input.grantGeneration,
          toolName: input.toolName,
          definitionHash: input.definitionHash,
          argsHash,
          at,
        });

        if (claim.status === 'already_dispatched') {
          return {
            status: 'unsent',
            reason: 'already_dispatched',
            text: 'This app tool call already ran, so nothing was sent again.',
          };
        }

        if (claim.status === 'app_not_found') {
          return {
            status: 'unsent',
            reason: 'app_gone',
            text: 'The app is no longer connected, so nothing was sent.',
          };
        }
        if (claim.status === 'already_executing') {
          return { status: 'unknown', text: UNKNOWN_OUTCOME_MESSAGE };
        }
        if (claim.status === 'already_settled') {
          const previous = outcomeFromSettledRecord(claim.record);
          return previous.status === 'unsent' && previous.reason === 'shop_order_changed'
            ? requestUpdatedShopApproval(input)
            : previous;
        }

        const failUnsent = async (reason: string, text: string): Promise<RelayCallOutcome> => {
          await store.settleRelayCall(input.approvalId, {
            state: 'unsent',
            outcomeJson: JSON.stringify({ reason, text }),
            at: new Date(now()).toISOString(),
          });
          return { status: 'unsent', reason, text };
        };

        let app: ConnectionApp;
        let grant: LiveGrant | undefined;
        try {
          [app, grant] = await Promise.all([store.get(input.appId), store.currentGrant(input.appId)]);
        } catch (error) {
          if (error instanceof ConnectionsStoreError) {
            return failUnsent('app_gone', 'The app is no longer connected, so nothing was sent.');
          }
          throw error;
        }
        if (app.status !== 'connected' || !grant || grant.generation !== input.grantGeneration) {
          return failUnsent(
            'grant_changed',
            'The app was disconnected or reconnected since approval was requested, so nothing was sent.',
          );
        }

        const approvedEntry = catalogEntryFor(app);
        if (withheldBy(approvedEntry, input.toolName)) {
          return failUnsent('unknown_tool', `Tool "${input.toolName}" is no longer offered by this app.`);
        }

        let refreshed: PinToolsResult;
        try {
          refreshed = await pinConnectedApp(app, grant);
          /* eslint-disable-next-line no-catch-all/no-catch-all -- pre-send re-read failure leaves nothing sent */
        } catch (error) {
          if (
            (error instanceof ConnectionsStoreError && error.reason === 'app_changed') ||
            !(await verifyLiveGrant(input.appId, input.grantGeneration))
          ) {
            return failUnsent(
              'grant_changed',
              'The app was disconnected or reconnected since approval was requested, so nothing was sent.',
            );
          }
          return failUnsent(
            'unreachable',
            'The app did not answer when confirming the tool definition, so nothing was sent.',
          );
        }

        const freshTool = refreshed.tools.find((entry) => entry.name === input.toolName);
        if (!freshTool || freshTool.definitionHash !== input.definitionHash) {
          return failUnsent(
            'definition_changed',
            'The tool definition changed since approval was requested, so nothing was sent.',
          );
        }

        if (!(await verifyLiveGrant(input.appId, input.grantGeneration))) {
          return failUnsent(
            'grant_changed',
            'The app was disconnected or reconnected since approval was requested, so nothing was sent.',
          );
        }

        let shop: (ApprovedShopOrder & { read: ShopRead }) | undefined;
        const isShopOrder = catalogEntryFor(app)?.id === 'shop' && freshTool.name === 'complete_checkout';
        if (isShopOrder || input.shop) {
          const read = shopRead(app, grant, refreshed.tools, input.args);
          if (!isShopOrder || !read || !input.shop) {
            return failUnsent('shop_unavailable', 'I couldn’t verify the approved Shop order. No order was placed.');
          }
          shop = { read, ...input.shop };
        }
        const upstream = await invokeUpstreamTool(app, grant, freshTool, input.args, {
          ...(shop ? { shop } : {}),
          verifyBeforeCall: async () => {
            const checked = await verifySendPreflight({
              appId: input.appId,
              expectedGeneration: input.grantGeneration,
              toolName: input.toolName,
              expectedDefinitionHash: input.definitionHash,
              requireJustDo: false,
            });
            // The quote may have expired in the app queue or during recovery of an approved call.
            if (
              checked.ok &&
              input.approvalExpiresAt &&
              input.toolName === 'confirm_checkout' &&
              catalogEntryFor(app)?.id === 'chowdeck' &&
              !(now() < Date.parse(input.approvalExpiresAt))
            )
              return { ok: false, reason: 'expired' };
            return checked;
          },
        });
        if (upstream.status === 'unsent' && upstream.reason === 'expired') {
          return failUnsent('expired', 'The Chowdeck approval expired. Get a new quote before placing the order.');
        }
        if (shop && upstream.status === 'unsent') {
          if (upstream.reason === 'shop_order_changed') {
            // Settle the original before asking again. On restart the same replacement invocation is reused.
            await failUnsent(
              'shop_order_changed',
              'The Shop order changed and needs fresh approval. No order was placed.',
            );
            return requestUpdatedShopApproval(input);
          }
          if (upstream.reason === 'shop_unavailable')
            return failUnsent(
              'shop_unavailable',
              'I couldn’t recheck this Shop order. Check its status in Shop before trying again.',
            );
        }
        return settleUpstreamOutcome(input.approvalId, upstream, true);
      });
    },

    evictToken,
    closeApp,
    closeAll,
    drain,
  };
}

let activeRelay: AppRelay | undefined;

export function getAppRelay(): AppRelay | undefined {
  return activeRelay;
}

export function startAppRelay(dependencies: RelayDependencies): AppRelay {
  const relay = createAppRelay(dependencies);
  activeRelay = relay;
  return relay;
}

export async function stopAppRelay(waitMs = RELAY_SHUTDOWN_WAIT_MS): Promise<void> {
  const current = activeRelay;
  activeRelay = undefined;
  if (current) await current.drain(waitMs);
}
