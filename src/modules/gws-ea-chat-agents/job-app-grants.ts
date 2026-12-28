/**
 * Durable per-job relay app grants, single-writer chat MCP projection,
 * serialized per-job gateway locks, and model-only gateway cleanup queue.
 *
 * Replaces PR #219's operator MCP/secret grants: job agents stay strictly
 * model-only in OneCLI and reach principal-connected apps exclusively through
 * the host app relay (`appRelayServerEntry`).
 */
import { isDeepStrictEqual } from 'node:util';
import { MCP_SERVERS_CAPABILITY, parseStoredCapabilities } from '../../capabilities.js';
import { forbidden } from '../../cli/delivery-action.js';
import {
  getContainerConfigReadAtMs,
  getSpawningConfigReadAtMs,
  isAdoptionPending,
  isContainerRunning,
  killContainer,
} from '../../container-runner.js';
import { getDb } from '../../db/connection.js';
import type { DbDriver } from '../../db/driver.js';
import { getContainerConfig, updateContainerConfigJson } from '../../db/container-configs.js';
import { setStopIntent, shadowWrite } from '../../db/coordination.js';
import { getMessagingGroup } from '../../db/messaging-groups.js';
import { getSession, getSessionsByAgentGroup } from '../../db/sessions.js';
import { isRecord } from '../../gws-ea/validation.js';
import { log } from '../../log.js';
import { requestWake } from '../../request-wake.js';
import { withExistingMailboxSession } from '../../session-manager.js';
import type { Session } from '../../types.js';
import { appRelayServerEntry, type AppRelayServerEntry } from '../gws-ea-connections/apply.js';
import { canonicalCatalogEntryFor } from '../gws-ea-connections/catalog.js';
import { ConnectionsStoreError, type ConnectionsStore } from '../gws-ea-connections/store.js';
import { requireServingChat } from '../gws-ea-chats/bridge.js';
import { getChat } from '../gws-ea-chats/db.js';
import { readMainAgentGroupId } from '../gws-ea-profile/db.js';
import { reconcileSealedGateway } from '../gws-ea-sealed-gateway/gateway.js';
import { CHAT_AGENT, retireChatGateway } from './gateway.js';
import { getJobAgent } from './jobs.js';
import {
  formatJobAppScopeLines,
  JOB_APP_GRANT_POLICY_VERSION,
  parseAndValidateJobAppGrantSpec,
  type JobAppScope,
} from './job-app-grants-scope.js';
import { JOB_CHAT_CAPABILITIES } from './shape.js';

export type JobAppGrantState = 'active' | 'revoked' | 'invalidated';

export interface JobAppGrant {
  readonly agentGroupId: string;
  readonly appId: string;
  readonly serverKey: string;
  readonly catalogId: string;
  readonly messagingGroupId: string;
  readonly state: JobAppGrantState;
  readonly grantRevision: number;
  readonly grantGeneration: number;
  readonly approvalId: string;
  readonly approvedByUserId: string;
  readonly tools: readonly string[];
  readonly scope: JobAppScope;
  readonly toolHashes: Readonly<Record<string, string>>;
  readonly policyVersion: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly revokedAt: string | null;
  readonly revocationReason: string | null;
}

interface StoredJobAppGrantRow {
  readonly agent_group_id: string;
  readonly app_id: string;
  readonly server_key: string;
  readonly catalog_id: string;
  readonly messaging_group_id: string;
  readonly state: JobAppGrantState;
  readonly grant_revision: number;
  readonly grant_generation: number;
  readonly approval_id: string;
  readonly approved_by_user_id: string;
  readonly tools_json: string;
  readonly scope_json: string;
  readonly tool_hashes_json: string;
  readonly policy_version: number;
  readonly created_at: string;
  readonly updated_at: string;
  readonly revoked_at: string | null;
  readonly revocation_reason: string | null;
}

const gatewayLocks = new Map<string, Promise<void>>();

/**
 * Serializes gateway mutations (reconciliation, migration cleanup, and
 * retirement) per job agent so retirement and reconciliation cannot interleave.
 */
export async function withJobGatewayLock<T>(agentGroupId: string, work: () => Promise<T>): Promise<T> {
  const previous = gatewayLocks.get(agentGroupId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  gatewayLocks.set(agentGroupId, tail);
  await previous;
  try {
    return await work();
  } finally {
    release();
    if (gatewayLocks.get(agentGroupId) === tail) {
      gatewayLocks.delete(agentGroupId);
    }
  }
}

function tryGetDb(): DbDriver | undefined {
  try {
    return getDb();
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Database not initialized')) return undefined;
    throw error;
  }
}

async function hasJobAppGrantsTable(): Promise<boolean> {
  const db = tryGetDb();
  return db ? db.hasTable('gws_ea_job_app_grants') : false;
}

async function hasGatewayCleanupTable(): Promise<boolean> {
  const db = tryGetDb();
  return db ? db.hasTable('gws_ea_job_gateway_cleanup') : false;
}

async function assertNotMain(agentGroupId: string): Promise<void> {
  const mainId = await readMainAgentGroupId();
  if (mainId !== null && agentGroupId === mainId) {
    throw new Error('Chat-agent MCP sync may never modify main');
  }
}

function parseToolHashes(raw: string): Record<string, string> {
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed)) throw new Error('Stored job app grant tool_hashes_json is invalid');
  const out: Record<string, string> = {};
  for (const [name, hash] of Object.entries(parsed)) {
    if (typeof hash !== 'string' || !hash) throw new Error(`Invalid stored hash for tool "${name}"`);
    out[name] = hash;
  }
  return out;
}

function hydrateGrant(row: StoredJobAppGrantRow): JobAppGrant {
  const parsedTools: unknown = JSON.parse(row.tools_json);
  const parsedScope: unknown = JSON.parse(row.scope_json);
  const { tools, scope } = parseAndValidateJobAppGrantSpec(row.catalog_id, parsedTools, parsedScope);
  const toolHashes = parseToolHashes(row.tool_hashes_json);
  return {
    agentGroupId: row.agent_group_id,
    appId: row.app_id,
    serverKey: row.server_key,
    catalogId: row.catalog_id,
    messagingGroupId: row.messaging_group_id,
    state: row.state,
    grantRevision: row.grant_revision,
    grantGeneration: row.grant_generation,
    approvalId: row.approval_id,
    approvedByUserId: row.approved_by_user_id,
    tools,
    scope,
    toolHashes,
    policyVersion: row.policy_version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    revokedAt: row.revoked_at,
    revocationReason: row.revocation_reason,
  };
}

export async function listActiveJobAppGrants(agentGroupId?: string): Promise<JobAppGrant[]> {
  if (!(await hasJobAppGrantsTable())) return [];
  const rows =
    agentGroupId === undefined
      ? await getDb().all<StoredJobAppGrantRow>(
          "SELECT * FROM gws_ea_job_app_grants WHERE state = 'active' ORDER BY agent_group_id, server_key",
        )
      : await getDb().all<StoredJobAppGrantRow>(
          "SELECT * FROM gws_ea_job_app_grants WHERE agent_group_id = ? AND state = 'active' ORDER BY server_key",
          agentGroupId,
        );
  return rows.map(hydrateGrant);
}

export async function listActiveJobAppGrantsForApp(appId: string): Promise<JobAppGrant[]> {
  if (!(await hasJobAppGrantsTable())) return [];
  const rows = await getDb().all<StoredJobAppGrantRow>(
    "SELECT * FROM gws_ea_job_app_grants WHERE app_id = ? AND state = 'active' ORDER BY created_at, agent_group_id",
    appId,
  );
  return rows.map(hydrateGrant);
}

export async function getActiveJobAppGrant(agentGroupId: string, serverKey: string): Promise<JobAppGrant | undefined> {
  if (!(await hasJobAppGrantsTable())) return undefined;
  const row = await getDb().get<StoredJobAppGrantRow>(
    "SELECT * FROM gws_ea_job_app_grants WHERE agent_group_id = ? AND server_key = ? AND state = 'active'",
    agentGroupId,
    serverKey,
  );
  return row ? hydrateGrant(row) : undefined;
}

export interface JobAppGrantSummary {
  readonly agentGroupId: string;
  readonly appId: string;
  readonly serverKey: string;
  readonly catalogId: string;
  readonly messagingGroupId: string;
  readonly chatName: string;
  readonly scopeLines: readonly string[];
  readonly tools: readonly string[];
}

export async function listActiveJobAppGrantsByApp(): Promise<Readonly<Record<string, readonly JobAppGrantSummary[]>>> {
  const grants = await listActiveJobAppGrants();
  if (grants.length === 0) return {};
  const byApp: Record<string, JobAppGrantSummary[]> = {};
  for (const grant of grants) {
    const mg = await getMessagingGroup(grant.messagingGroupId);
    const chatName = mg?.name?.trim() || grant.messagingGroupId;
    (byApp[grant.appId] ??= []).push({
      agentGroupId: grant.agentGroupId,
      appId: grant.appId,
      serverKey: grant.serverKey,
      catalogId: grant.catalogId,
      messagingGroupId: grant.messagingGroupId,
      chatName,
      scopeLines: formatJobAppScopeLines(grant.catalogId, grant.scope),
      tools: grant.tools,
    });
  }
  return byApp;
}

/**
 * Verifies that `session` is currently the live serving session of an active job chat
 * (never `moving`, `retiring`, `retired`, `connected`, or `detached`) and holds an active
 * grant for `serverKey` bound to that exact chat.
 */
export async function requireActiveJobGrantForSession(session: Session, serverKey: string): Promise<JobAppGrant> {
  const chat = await requireServingChat(session);
  if (chat.state !== 'job') {
    throw forbidden('Only an active job agent may reach a granted app through the host relay.');
  }
  const job = await getJobAgent(session.agent_group_id);
  if (!job || job.state !== 'active' || job.messaging_group_id !== chat.messaging_group_id) {
    throw forbidden('This job agent is no longer active for its chat.');
  }
  const grant = await getActiveJobAppGrant(session.agent_group_id, serverKey);
  if (!grant || grant.messagingGroupId !== chat.messaging_group_id) {
    throw forbidden('This job agent does not have an active grant for that app.');
  }
  return grant;
}

/**
 * Startup catch-up: invalidates any active job app grant whose principal app was removed,
 * disconnected, or reconnected at a different generation while the host was stopped.
 */
export async function reconcileActiveJobAppGrantsWithStore(store: ConnectionsStore): Promise<number> {
  const grants = await listActiveJobAppGrants();
  let invalidated = 0;
  for (const grant of grants) {
    let valid = false;
    try {
      const [app, liveGrant] = await Promise.all([store.get(grant.appId), store.currentGrant(grant.appId)]);
      const entry = canonicalCatalogEntryFor(app);
      valid =
        app.status === 'connected' &&
        app.serverKey === grant.serverKey &&
        entry?.id === grant.catalogId &&
        liveGrant?.generation === grant.grantGeneration;
    } catch (error) {
      if (!(error instanceof ConnectionsStoreError)) throw error;
      if (error.reason !== 'app_not_found') continue;
      valid = false;
    }
    if (!valid) {
      const changed = await revokeJobAppGrant(grant.agentGroupId, grant.appId, 'app_state_changed', 'invalidated', {
        expectedRevision: grant.grantRevision,
      });
      if (changed) invalidated += 1;
    }
  }
  return invalidated;
}

export async function expectedJobMcpServers(agentGroupId: string): Promise<Record<string, AppRelayServerEntry>> {
  const grants = await listActiveJobAppGrants(agentGroupId);
  const servers: Record<string, AppRelayServerEntry> = {};
  for (const grant of grants) {
    servers[grant.serverKey] = appRelayServerEntry(grant.serverKey);
  }
  return servers;
}

/**
 * Reconciles a chat agent's stored `mcp_servers` strictly from durable central DB
 * `gws_ea_job_app_grants` (never touching Keychain or ConnectionsStore).
 */
export async function syncChatMcpServers(
  agentGroupId: string,
  kind: 'external-chat' | 'job',
): Promise<Record<string, AppRelayServerEntry>> {
  await assertNotMain(agentGroupId);
  const expected = kind === 'job' ? await expectedJobMcpServers(agentGroupId) : {};
  const row = await getContainerConfig(agentGroupId);
  if (!row) return expected;
  let current: unknown;
  try {
    current = JSON.parse(row.mcp_servers);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    current = undefined;
  }
  if (!isDeepStrictEqual(current, expected)) {
    await updateContainerConfigJson(agentGroupId, 'mcp_servers', expected);
  }
  return expected;
}

async function syncJobCapabilitiesForAppGrants(agentGroupId: string, hasAppGrants: boolean): Promise<void> {
  const config = await getContainerConfig(agentGroupId);
  if (!config) return;
  const selection = parseStoredCapabilities(config.capabilities, agentGroupId);
  const browser = selection !== 'all' && selection.includes('browser-delegate');
  const next = [
    ...JOB_CHAT_CAPABILITIES,
    ...(browser ? ['browser-delegate'] : []),
    ...(hasAppGrants ? [MCP_SERVERS_CAPABILITY] : []),
  ];
  await updateContainerConfigJson(agentGroupId, 'capabilities', next);
}

async function hasPendingRestartsTable(): Promise<boolean> {
  return getDb().hasTable('gws_ea_job_pending_restarts');
}

async function markJobPendingRestart(
  agentGroupId: string,
  appliedAt = new Date().toISOString(),
  immediate = false,
): Promise<void> {
  if (!(await hasPendingRestartsTable())) return;
  await getDb().run(
    `INSERT INTO gws_ea_job_pending_restarts (agent_group_id, applied_at, immediate, revision)
     VALUES (?, ?, ?, 1)
     ON CONFLICT(agent_group_id) DO UPDATE SET
       applied_at = excluded.applied_at,
       immediate = MAX(gws_ea_job_pending_restarts.immediate, excluded.immediate),
       revision = gws_ea_job_pending_restarts.revision + 1`,
    agentGroupId,
    appliedAt,
    immediate ? 1 : 0,
  );
}

async function clearJobPendingRestart(agentGroupId: string, revision: number): Promise<void> {
  if (!(await hasPendingRestartsTable())) return;
  await getDb().run(
    'DELETE FROM gws_ea_job_pending_restarts WHERE agent_group_id = ? AND revision = ?',
    agentGroupId,
    revision,
  );
}

/** Sessions whose container this module has stopped and that have not exited yet. */
const stoppingJobSessions = new Set<string>();
let restartRetryTimer: NodeJS.Timeout | undefined;
const RESTART_RETRY_MS = 5_000;

function readBefore(sessionId: string, appliedAtMs: number): boolean {
  const readAt = getContainerConfigReadAtMs(sessionId);
  return readAt === undefined || readAt <= appliedAtMs;
}

function startingBefore(sessionId: string, appliedAtMs: number): boolean {
  const readAt = getSpawningConfigReadAtMs(sessionId);
  return readAt !== undefined && readAt <= appliedAtMs;
}

function schedulePendingJobRestarts(): void {
  if (restartRetryTimer !== undefined) return;
  restartRetryTimer = setTimeout(() => {
    restartRetryTimer = undefined;
    void flushPendingJobRestarts().catch((err: unknown) => {
      log.warn('Pending job session restart sweep failed', { err });
      schedulePendingJobRestarts();
    });
  }, RESTART_RETRY_MS);
  restartRetryTimer.unref();
}

export async function listPendingJobRestarts(): Promise<readonly string[]> {
  if (!(await hasPendingRestartsTable())) return [];
  const rows = await getDb().all<{ agent_group_id: string }>(
    'SELECT agent_group_id FROM gws_ea_job_pending_restarts ORDER BY agent_group_id',
  );
  return rows.map((row) => row.agent_group_id);
}

export async function flushPendingJobRestarts(): Promise<void> {
  const pending = await listPendingJobRestarts();
  for (const agentGroupId of pending) {
    try {
      await restartIdleJobSessions(agentGroupId);
      // eslint-disable-next-line no-catch-all/no-catch-all -- isolate per-job restart failures so peer jobs and gateway cleanup continue; failed entries stay queued.
    } catch (err) {
      log.warn('Pending job session restart sweep failed', { agentGroupId, err });
    }
  }
  if ((await listPendingJobRestarts()).length > 0) schedulePendingJobRestarts();
}

/**
 * Stops idle containers of a job agent whose configuration predates the latest
 * durable grant/migration change (including adopted containers with unknown read
 * times) so the next turn mounts the updated `mcp_servers` without interrupting an
 * active turn. Keeps the durable pending-restart row until no running or starting
 * session remains behind `applied_at`.
 */
export async function restartIdleJobSessions(agentGroupId: string): Promise<void> {
  if (!(await hasPendingRestartsTable())) return;
  const pendingRow = await getDb().get<{ applied_at: string; immediate: number; revision: number }>(
    'SELECT applied_at, immediate, revision FROM gws_ea_job_pending_restarts WHERE agent_group_id = ?',
    agentGroupId,
  );
  if (!pendingRow) return;
  const appliedAt = pendingRow.applied_at;
  const appliedAtMs = Date.parse(appliedAt);
  const immediate = pendingRow.immediate === 1;
  const { revision } = pendingRow;
  schedulePendingJobRestarts();

  const sessions = await getSessionsByAgentGroup(agentGroupId);
  const behind = sessions.filter((session) => isContainerRunning(session.id) && readBefore(session.id, appliedAtMs));
  const hasStartingBehind = sessions.some((session) => startingBefore(session.id, appliedAtMs));
  const hasPendingAdoption = sessions.some((session) => isAdoptionPending(session.id));
  if (behind.length === 0) {
    if (hasStartingBehind || hasPendingAdoption) {
      schedulePendingJobRestarts();
      return;
    }
    await clearJobPendingRestart(agentGroupId, revision);
    return;
  }

  let hasPendingSession = hasStartingBehind || hasPendingAdoption;
  for (const session of behind) {
    if (stoppingJobSessions.has(session.id)) {
      hasPendingSession = true;
      continue;
    }
    const state = (await withExistingMailboxSession(session.agent_group_id, session.id, (mailbox) => ({
      turnRunning: mailbox.getProcessingClaims().length > 0,
      due: mailbox.countDueMessages() > 0,
    }))) ?? { turnRunning: false, due: false };
    // Normal grant changes wait for an active turn to finish; legacy migration teardown (`immediate`)
    // stops stale containers immediately so they cannot serve another turn with legacy MCP servers.
    if (state.turnRunning && !immediate) {
      hasPendingSession = true;
      continue;
    }
    const shouldRespawn = state.due || state.turnRunning;
    const intent = (value: 'respawn_after_stop' | null): Promise<void> =>
      shadowWrite(value ? 'stop-intent' : 'stop-intent-clear', () =>
        setStopIntent(session.id, value, new Date().toISOString()),
      );
    if (shouldRespawn) await intent('respawn_after_stop');
    if (!isContainerRunning(session.id)) {
      if (shouldRespawn) await intent(null);
      continue;
    }
    if (!readBefore(session.id, appliedAtMs)) {
      if (shouldRespawn) await intent(null);
      continue;
    }
    stoppingJobSessions.add(session.id);
    hasPendingSession = true;
    killContainer(session.id, 'job-app-grant-changed', () => {
      stoppingJobSessions.delete(session.id);
      if (shouldRespawn) {
        void (async () => {
          const current = await getSession(session.id);
          if (current) await requestWake(current, 'container-restart');
          await intent(null);
        })().catch((err: unknown) => {
          log.warn('Job container did not come back after an app grant change', { sessionId: session.id, err });
        });
      }
      schedulePendingJobRestarts();
    });
  }

  if (hasPendingSession) {
    schedulePendingJobRestarts();
  } else {
    await clearJobPendingRestart(agentGroupId, revision);
  }
}

export interface UpsertJobAppGrantInput {
  readonly agentGroupId: string;
  readonly appId: string;
  readonly serverKey: string;
  readonly catalogId: string;
  readonly messagingGroupId: string;
  readonly grantGeneration: number;
  readonly approvalId: string;
  readonly approvedByUserId: string;
  readonly tools: readonly string[];
  readonly scope: JobAppScope;
  readonly toolHashes: Readonly<Record<string, string>>;
  readonly expectedBaseRevision?: number;
}

/**
 * Atomically activates (or updates) a principal-approved job app grant, verifying
 * that the job agent and its chat are still active and serving inside the same transaction.
 */
export async function activateJobAppGrant(input: UpsertJobAppGrantInput): Promise<JobAppGrant> {
  const validated = parseAndValidateJobAppGrantSpec(input.catalogId, input.tools, input.scope);
  for (const tool of validated.tools) {
    if (typeof input.toolHashes[tool] !== 'string' || !input.toolHashes[tool]) {
      throw new Error(`Missing pinned definition hash for tool "${tool}".`);
    }
  }
  const now = new Date().toISOString();
  const saved = await getDb().transaction(async () => {
    await assertNotMain(input.agentGroupId);
    const job = await getJobAgent(input.agentGroupId);
    const chat = await getChat(input.messagingGroupId);
    if (
      !job ||
      job.state !== 'active' ||
      job.messaging_group_id !== input.messagingGroupId ||
      !chat ||
      chat.state !== 'job' ||
      chat.serving_agent_group_id !== input.agentGroupId
    ) {
      throw new Error('The job agent is no longer active for this chat.');
    }
    const existing = await getDb().get<{ grant_revision: number }>(
      'SELECT grant_revision FROM gws_ea_job_app_grants WHERE agent_group_id = ? AND app_id = ?',
      input.agentGroupId,
      input.appId,
    );
    const currentRevision = existing?.grant_revision ?? 0;
    if (input.expectedBaseRevision !== undefined && currentRevision !== input.expectedBaseRevision) {
      throw forbidden('This job’s app grant changed while waiting for approval; request again.');
    }
    const nextRevision = currentRevision + 1;
    await getDb().run(
      `INSERT INTO gws_ea_job_app_grants (
         agent_group_id, app_id, server_key, catalog_id, messaging_group_id,
         state, grant_revision, grant_generation, approval_id, approved_by_user_id,
         tools_json, scope_json, tool_hashes_json, policy_version,
         created_at, updated_at, revoked_at, revocation_reason
       ) VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)
       ON CONFLICT(agent_group_id, app_id) DO UPDATE SET
         server_key = excluded.server_key,
         catalog_id = excluded.catalog_id,
         messaging_group_id = excluded.messaging_group_id,
         state = 'active',
         grant_revision = excluded.grant_revision,
         grant_generation = excluded.grant_generation,
         approval_id = excluded.approval_id,
         approved_by_user_id = excluded.approved_by_user_id,
         tools_json = excluded.tools_json,
         scope_json = excluded.scope_json,
         tool_hashes_json = excluded.tool_hashes_json,
         policy_version = excluded.policy_version,
         updated_at = excluded.updated_at,
         revoked_at = NULL,
         revocation_reason = NULL`,
      input.agentGroupId,
      input.appId,
      input.serverKey,
      input.catalogId,
      input.messagingGroupId,
      nextRevision,
      input.grantGeneration,
      input.approvalId,
      input.approvedByUserId,
      JSON.stringify(validated.tools),
      JSON.stringify(validated.scope),
      JSON.stringify(input.toolHashes),
      JOB_APP_GRANT_POLICY_VERSION,
      now,
      now,
    );
    const expected = await syncChatMcpServers(input.agentGroupId, 'job');
    await syncJobCapabilitiesForAppGrants(input.agentGroupId, Object.keys(expected).length > 0);
    // Capture `applied_at` AFTER config updates commit so any session that read the prior config has readAt <= applied_at.
    await markJobPendingRestart(input.agentGroupId, new Date().toISOString());
    const row = await getDb().get<StoredJobAppGrantRow>(
      'SELECT * FROM gws_ea_job_app_grants WHERE agent_group_id = ? AND app_id = ?',
      input.agentGroupId,
      input.appId,
    );
    if (!row) throw new Error('Job app grant did not persist');
    return hydrateGrant(row);
  });
  await restartIdleJobSessions(input.agentGroupId);
  return saved;
}

export async function revokeJobAppGrant(
  agentGroupId: string,
  appId: string,
  reason: string,
  targetState: 'revoked' | 'invalidated' = 'revoked',
  options?: { readonly expectedRevision?: number },
): Promise<boolean> {
  if (!(await hasJobAppGrantsTable())) return false;
  const now = new Date().toISOString();
  const changed = await getDb().transaction(async () => {
    const result =
      options?.expectedRevision === undefined
        ? await getDb().run(
            `UPDATE gws_ea_job_app_grants
             SET state = ?, grant_revision = grant_revision + 1, updated_at = ?, revoked_at = ?, revocation_reason = ?
             WHERE agent_group_id = ? AND app_id = ? AND state = 'active'`,
            targetState,
            now,
            now,
            reason,
            agentGroupId,
            appId,
          )
        : await getDb().run(
            `UPDATE gws_ea_job_app_grants
             SET state = ?, grant_revision = grant_revision + 1, updated_at = ?, revoked_at = ?, revocation_reason = ?
             WHERE agent_group_id = ? AND app_id = ? AND state = 'active' AND grant_revision = ?`,
            targetState,
            now,
            now,
            reason,
            agentGroupId,
            appId,
            options.expectedRevision,
          );
    if (result.changes === 0) return false;
    const expected = await syncChatMcpServers(agentGroupId, 'job');
    await syncJobCapabilitiesForAppGrants(agentGroupId, Object.keys(expected).length > 0);
    await markJobPendingRestart(agentGroupId, new Date().toISOString());
    return true;
  });
  if (changed) await restartIdleJobSessions(agentGroupId);
  return changed;
}

/**
 * Invalidates every active job grant bound to `appId` (optionally preserving grants
 * that already match `keepGeneration`). Called on app disconnect, reconnect, delete,
 * refusal, and startup reconciliation.
 */
export async function invalidateJobAppGrantsForApp(
  appId: string,
  reason: string,
  options?: { readonly keepGeneration?: number },
): Promise<number> {
  if (!(await hasJobAppGrantsTable())) return 0;
  const now = new Date().toISOString();
  const affectedGroups = await getDb().transaction(async () => {
    const rows =
      options?.keepGeneration === undefined
        ? await getDb().all<{ agent_group_id: string }>(
            "SELECT agent_group_id FROM gws_ea_job_app_grants WHERE app_id = ? AND state = 'active'",
            appId,
          )
        : await getDb().all<{ agent_group_id: string }>(
            "SELECT agent_group_id FROM gws_ea_job_app_grants WHERE app_id = ? AND state = 'active' AND grant_generation <> ?",
            appId,
            options.keepGeneration,
          );
    if (rows.length === 0) return [] as string[];
    if (options?.keepGeneration === undefined) {
      await getDb().run(
        `UPDATE gws_ea_job_app_grants
         SET state = 'invalidated', grant_revision = grant_revision + 1, updated_at = ?, revoked_at = ?, revocation_reason = ?
         WHERE app_id = ? AND state = 'active'`,
        now,
        now,
        reason,
        appId,
      );
    } else {
      await getDb().run(
        `UPDATE gws_ea_job_app_grants
         SET state = 'invalidated', grant_revision = grant_revision + 1, updated_at = ?, revoked_at = ?, revocation_reason = ?
         WHERE app_id = ? AND state = 'active' AND grant_generation <> ?`,
        now,
        now,
        reason,
        appId,
        options.keepGeneration,
      );
    }
    const groups = [...new Set(rows.map((r) => r.agent_group_id))];
    for (const agentGroupId of groups) {
      const expected = await syncChatMcpServers(agentGroupId, 'job');
      await syncJobCapabilitiesForAppGrants(agentGroupId, Object.keys(expected).length > 0);
      await markJobPendingRestart(agentGroupId, new Date().toISOString());
    }
    return groups;
  });
  for (const agentGroupId of affectedGroups) {
    try {
      await restartIdleJobSessions(agentGroupId);
      // eslint-disable-next-line no-catch-all/no-catch-all -- isolate per-job restart failures so peer jobs still get a restart attempt; durable pending-restart rows keep retries.
    } catch (err) {
      log.warn('Pending job session restart sweep failed', { agentGroupId, err });
    }
  }
  return affectedGroups.length;
}

/**
 * Atomically invalidates active job grants on `appId` whose approved tool definition hashes no longer
 * match the freshly pinned tool definitions, returning the invalidated grants so the caller
 * can notify main to request re-approval. Re-reads inside the transaction so a replacement grant
 * activated concurrently with matching hashes is never invalidated.
 */
export async function invalidateDriftedJobAppGrantsForApp(
  appId: string,
  pinnedTools: readonly { readonly name: string; readonly definitionHash: string }[],
): Promise<readonly JobAppGrant[]> {
  if (!(await hasJobAppGrantsTable())) return [];
  const byName = new Map(pinnedTools.map((tool) => [tool.name, tool.definitionHash]));
  const now = new Date().toISOString();
  const invalidated = await getDb().transaction(async () => {
    const rows = await getDb().all<StoredJobAppGrantRow>(
      "SELECT * FROM gws_ea_job_app_grants WHERE app_id = ? AND state = 'active' ORDER BY agent_group_id",
      appId,
    );
    const driftedGrants: JobAppGrant[] = [];
    for (const row of rows) {
      const grant = hydrateGrant(row);
      const drifted = grant.tools.some((toolName) => byName.get(toolName) !== grant.toolHashes[toolName]);
      if (!drifted) continue;
      const result = await getDb().run(
        `UPDATE gws_ea_job_app_grants
         SET state = 'invalidated', grant_revision = grant_revision + 1, updated_at = ?, revoked_at = ?, revocation_reason = ?
         WHERE agent_group_id = ? AND app_id = ? AND state = 'active' AND grant_revision = ?`,
        now,
        now,
        'tool_definition_changed',
        grant.agentGroupId,
        grant.appId,
        grant.grantRevision,
      );
      if (result.changes === 0) continue;
      const expected = await syncChatMcpServers(grant.agentGroupId, 'job');
      await syncJobCapabilitiesForAppGrants(grant.agentGroupId, Object.keys(expected).length > 0);
      await markJobPendingRestart(grant.agentGroupId, new Date().toISOString());
      driftedGrants.push(grant);
    }
    return driftedGrants;
  });
  for (const grant of invalidated) {
    try {
      await restartIdleJobSessions(grant.agentGroupId);
      // eslint-disable-next-line no-catch-all/no-catch-all -- isolate per-job restart failures so peer jobs still get a restart attempt; durable pending-restart rows keep retries.
    } catch (err) {
      log.warn('Pending job session restart sweep failed', { agentGroupId: grant.agentGroupId, err });
    }
  }
  return invalidated;
}

/**
 * Atomically invalidates all active app grants for a retiring job agent and clears
 * its projected MCP servers and `mcp-servers` capability inside the caller's or own transaction.
 */
export async function invalidateJobAppGrantsForJob(agentGroupId: string, reason = 'job_retired'): Promise<void> {
  if (await hasJobAppGrantsTable()) {
    const now = new Date().toISOString();
    await getDb().run(
      `UPDATE gws_ea_job_app_grants
       SET state = 'invalidated', grant_revision = grant_revision + 1, updated_at = ?, revoked_at = ?, revocation_reason = ?
       WHERE agent_group_id = ? AND state = 'active'`,
      now,
      now,
      reason,
      agentGroupId,
    );
  }
  if (await hasGatewayCleanupTable()) {
    await getDb().run('DELETE FROM gws_ea_job_gateway_cleanup WHERE agent_group_id = ?', agentGroupId);
  }
  const expected = await syncChatMcpServers(agentGroupId, 'job');
  await syncJobCapabilitiesForAppGrants(agentGroupId, Object.keys(expected).length > 0);
}

export async function markJobGatewayCleanupNeeded(agentGroupId: string): Promise<void> {
  if (!(await hasGatewayCleanupTable())) return;
  await getDb().run(
    `INSERT INTO gws_ea_job_gateway_cleanup (agent_group_id, updated_at)
     VALUES (?, ?)
     ON CONFLICT(agent_group_id) DO UPDATE SET updated_at = excluded.updated_at`,
    agentGroupId,
    new Date().toISOString(),
  );
}

export async function clearJobGatewayCleanup(agentGroupId: string): Promise<void> {
  if (!(await hasGatewayCleanupTable())) return;
  await getDb().run('DELETE FROM gws_ea_job_gateway_cleanup WHERE agent_group_id = ?', agentGroupId);
}

export async function listJobsNeedingGatewayCleanup(): Promise<string[]> {
  if (!(await hasGatewayCleanupTable())) return [];
  const rows = await getDb().all<{ agent_group_id: string }>(
    'SELECT agent_group_id FROM gws_ea_job_gateway_cleanup ORDER BY updated_at, agent_group_id',
  );
  return rows.map((row) => row.agent_group_id);
}

/**
 * Reconciles a job agent's OneCLI identity strictly to model-only (for active/creating
 * jobs) or empty (for retiring/retired jobs), clearing any pending migration cleanup row
 * once OneCLI confirms.
 */
export async function reconcileJobGateway(agentGroupId: string): Promise<void> {
  await withJobGatewayLock(agentGroupId, async () => {
    const job = await getJobAgent(agentGroupId);
    if (!job || job.state === 'retired' || job.state === 'retiring') {
      await retireChatGateway(agentGroupId);
      await clearJobGatewayCleanup(agentGroupId);
      return;
    }
    await reconcileSealedGateway(agentGroupId, CHAT_AGENT);
    const after = await getJobAgent(agentGroupId);
    if (!after || after.state === 'retired' || after.state === 'retiring') {
      await retireChatGateway(agentGroupId);
    }
    await clearJobGatewayCleanup(agentGroupId);
  });
}
