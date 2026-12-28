import { isDeepStrictEqual } from 'node:util';
import { MCP_SERVERS_CAPABILITY, parseStoredCapabilities } from '../../capabilities.js';
import { register } from '../../cli/registry.js';
import { parseMcpServerConfig, validateMcpServerName, type McpHttpServerConfig } from '../../container-config.js';
import { getDb } from '../../db/connection.js';
import { getContainerConfig, updateContainerConfigJson } from '../../db/container-configs.js';
import { hasControlCharacters, isRecord } from '../../gws-ea/validation.js';
import { log } from '../../log.js';
import { readMainAgentGroupId } from '../gws-ea-profile/db.js';
import { reconcileSealedGateway, sealedGatewayAdmin } from '../gws-ea-sealed-gateway/gateway.js';
import { CHAT_AGENT, retireChatGateway } from './gateway.js';
import { JOB_CHAT_CAPABILITIES } from './shape.js';

const HEADER_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u;

/**
 * Explicit allowlist of non-credential MCP metadata headers that may live in
 * stored job-agent config. Every auth header (Authorization, X-Goog-Api-Key,
 * X-Api-Key, Cookie, etc.) is rejected so credentials live only in the gateway.
 */
const ALLOWED_METADATA_HEADERS: ReadonlySet<string> = new Set([
  'x-mcp-toolsets',
  'x-mcp-readonly',
  'x-mcp-insiders',
  'x-mcp-lockdown',
  'x-mcp-host',
  'accept-language',
]);

export interface JobOperatorMcpGrant {
  readonly agent_group_id: string;
  readonly server_name: string;
  readonly config: McpHttpServerConfig;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface JobOperatorGrants {
  readonly agent_group_id: string;
  readonly mcp_servers: readonly JobOperatorMcpGrant[];
  readonly secret_ids: readonly string[];
}

export interface GrantJobMcpInput {
  readonly name: string;
  readonly url: string;
  readonly headers?: Record<string, string>;
  readonly instructions?: string;
}

interface StoredMcpGrantRow {
  readonly agent_group_id: string;
  readonly server_name: string;
  readonly config_json: string;
  readonly created_at: string;
  readonly updated_at: string;
}

interface StoredSecretRow {
  readonly secret_id: string;
  readonly created_at: string;
}

const gatewayLocks = new Map<string, Promise<void>>();

/**
 * Serializes gateway mutations (grants, revocations, reconciliations, and
 * retirement) per job agent so retirement and in-flight grants cannot interleave.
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

async function hasMcpGrantsTable(): Promise<boolean> {
  return getDb().hasTable('gws_ea_job_operator_mcp_servers');
}

async function hasSecretGrantsTable(): Promise<boolean> {
  return getDb().hasTable('gws_ea_job_operator_secrets');
}

async function hasRepairsTable(): Promise<boolean> {
  return getDb().hasTable('gws_ea_job_gateway_repairs');
}

function validateHttpMcpConfig(input: {
  url: unknown;
  headers?: unknown;
  instructions?: unknown;
}): McpHttpServerConfig {
  const parsed = parseMcpServerConfig({
    type: 'http',
    url: input.url,
    headers: input.headers,
    instructions: input.instructions,
  });
  if (parsed.type !== 'http') throw new Error('Job agent operator MCP grants support only HTTP servers');
  if (parsed.headers) {
    for (const [key, value] of Object.entries(parsed.headers)) {
      if (!HEADER_TOKEN_RE.test(key)) throw new Error(`Invalid HTTP header name "${key}"`);
      if (!ALLOWED_METADATA_HEADERS.has(key.toLowerCase())) {
        throw new Error(
          `Header "${key}" is not an allowed non-credential metadata header; credentials must live in the gateway vault`,
        );
      }
      if (hasControlCharacters(value)) throw new Error(`Header "${key}" value contains control characters`);
    }
  }
  if (parsed.instructions !== undefined && hasControlCharacters(parsed.instructions.replace(/[\n\t\r]/gu, ' '))) {
    throw new Error('MCP instructions contain control characters');
  }
  return parsed;
}

function parseStoredHttpConfig(raw: string, serverName: string): McpHttpServerConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Stored operator MCP grant "${serverName}" has invalid JSON`, { cause: error });
  }
  if (!isRecord(parsed)) throw new Error(`Stored operator MCP grant "${serverName}" must be an object`);
  if (parsed.type !== 'http') throw new Error(`Stored operator MCP grant "${serverName}" must be an HTTP server`);
  return validateHttpMcpConfig({
    url: parsed.url,
    headers: parsed.headers,
    instructions: parsed.instructions,
  });
}

async function jobState(agentGroupId: string): Promise<string | undefined> {
  if (!(await getDb().hasTable('gws_ea_job_agents'))) return undefined;
  return (
    await getDb().get<{ state: string }>('SELECT state FROM gws_ea_job_agents WHERE agent_group_id = ?', agentGroupId)
  )?.state;
}

async function requireLiveJobAgent(agentGroupId: string): Promise<void> {
  if (!agentGroupId || hasControlCharacters(agentGroupId)) {
    throw new Error('--id must name a live job agent group');
  }
  const mainId = await readMainAgentGroupId();
  if (mainId !== null && agentGroupId === mainId) {
    throw new Error('Operator job grants apply only to job agents, never to main');
  }
  const state = await jobState(agentGroupId);
  if (state === undefined) throw new Error(`Agent group "${agentGroupId}" is not a job agent`);
  if (state !== 'active' && state !== 'creating') {
    throw new Error(`Job agent "${agentGroupId}" is ${state} and cannot hold operator grants`);
  }
}

async function assertNotMain(agentGroupId: string): Promise<void> {
  const mainId = await readMainAgentGroupId();
  if (mainId !== null && agentGroupId === mainId) {
    throw new Error('Chat-agent MCP sync may never modify main');
  }
}

export async function markJobGatewayRepairNeeded(agentGroupId: string): Promise<void> {
  if (!(await hasRepairsTable())) return;
  await getDb().run(
    `INSERT INTO gws_ea_job_gateway_repairs (agent_group_id, updated_at)
     VALUES (?, ?)
     ON CONFLICT(agent_group_id) DO UPDATE SET updated_at = excluded.updated_at`,
    agentGroupId,
    new Date().toISOString(),
  );
}

export async function clearJobGatewayRepair(agentGroupId: string): Promise<void> {
  if (!(await hasRepairsTable())) return;
  await getDb().run('DELETE FROM gws_ea_job_gateway_repairs WHERE agent_group_id = ?', agentGroupId);
}

export async function listJobsNeedingGatewayRepair(): Promise<string[]> {
  if (!(await hasRepairsTable())) return [];
  const rows = await getDb().all<{ agent_group_id: string }>(
    'SELECT agent_group_id FROM gws_ea_job_gateway_repairs ORDER BY updated_at, agent_group_id',
  );
  return rows.map((row) => row.agent_group_id);
}

export async function listJobOperatorMcpGrants(agentGroupId: string): Promise<JobOperatorMcpGrant[]> {
  if (!(await hasMcpGrantsTable())) return [];
  const rows = await getDb().all<StoredMcpGrantRow>(
    'SELECT agent_group_id, server_name, config_json, created_at, updated_at FROM gws_ea_job_operator_mcp_servers WHERE agent_group_id = ? ORDER BY server_name',
    agentGroupId,
  );
  return rows.map((row) => ({
    agent_group_id: row.agent_group_id,
    server_name: row.server_name,
    config: parseStoredHttpConfig(row.config_json, row.server_name),
    created_at: row.created_at,
    updated_at: row.updated_at,
  }));
}

export async function listJobOperatorSecretIds(agentGroupId: string): Promise<string[]> {
  if (!(await hasSecretGrantsTable())) return [];
  const rows = await getDb().all<{ secret_id: string }>(
    'SELECT secret_id FROM gws_ea_job_operator_secrets WHERE agent_group_id = ? ORDER BY secret_id',
    agentGroupId,
  );
  return rows.map((row) => row.secret_id);
}

export async function expectedJobMcpServers(agentGroupId: string): Promise<Record<string, McpHttpServerConfig>> {
  const grants = await listJobOperatorMcpGrants(agentGroupId);
  const servers: Record<string, McpHttpServerConfig> = {};
  for (const grant of grants) {
    servers[grant.server_name] = grant.config;
  }
  return servers;
}

export async function getJobOperatorGrants(agentGroupId: string): Promise<JobOperatorGrants> {
  const [mcp_servers, secret_ids] = await Promise.all([
    listJobOperatorMcpGrants(agentGroupId),
    listJobOperatorSecretIds(agentGroupId),
  ]);
  return { agent_group_id: agentGroupId, mcp_servers, secret_ids };
}

/**
 * Reconciles a chat agent's stored `mcp_servers` (and for jobs, its `mcp-servers` capability)
 * strictly from the host-owned grant table. Single MCP-server writer for chat agents.
 */
export async function syncChatMcpServers(
  agentGroupId: string,
  kind: 'external-chat' | 'job',
): Promise<Record<string, McpHttpServerConfig>> {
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

async function syncJobCapabilitiesForMcpGrants(agentGroupId: string, hasMcpGrants: boolean): Promise<void> {
  const config = await getContainerConfig(agentGroupId);
  if (!config) return;
  const selection = parseStoredCapabilities(config.capabilities, agentGroupId);
  const browser = selection !== 'all' && selection.includes('browser-delegate');
  const next = [
    ...JOB_CHAT_CAPABILITIES,
    ...(browser ? ['browser-delegate'] : []),
    ...(hasMcpGrants ? [MCP_SERVERS_CAPABILITY] : []),
  ];
  await updateContainerConfigJson(agentGroupId, 'capabilities', next);
}

export async function grantJobOperatorMcpServer(
  agentGroupId: string,
  input: GrantJobMcpInput,
): Promise<JobOperatorGrants> {
  await requireLiveJobAgent(agentGroupId);
  validateMcpServerName(input.name);
  const config = validateHttpMcpConfig({
    url: input.url,
    headers: input.headers,
    instructions: input.instructions,
  });
  const now = new Date().toISOString();
  await getDb().transaction(async () => {
    await requireLiveJobAgent(agentGroupId);
    await getDb().run(
      `INSERT INTO gws_ea_job_operator_mcp_servers (agent_group_id, server_name, config_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(agent_group_id, server_name) DO UPDATE SET config_json = excluded.config_json, updated_at = excluded.updated_at`,
      agentGroupId,
      input.name,
      JSON.stringify(config),
      now,
      now,
    );
    const expected = await syncChatMcpServers(agentGroupId, 'job');
    await syncJobCapabilitiesForMcpGrants(agentGroupId, Object.keys(expected).length > 0);
  });
  return getJobOperatorGrants(agentGroupId);
}

export async function revokeJobOperatorMcpServer(agentGroupId: string, serverName: string): Promise<JobOperatorGrants> {
  await requireLiveJobAgent(agentGroupId);
  validateMcpServerName(serverName);
  await getDb().transaction(async () => {
    await requireLiveJobAgent(agentGroupId);
    const result = await getDb().run(
      'DELETE FROM gws_ea_job_operator_mcp_servers WHERE agent_group_id = ? AND server_name = ?',
      agentGroupId,
      serverName,
    );
    if (result.changes === 0) {
      throw new Error(`Operator MCP grant "${serverName}" not found for job agent "${agentGroupId}"`);
    }
    const expected = await syncChatMcpServers(agentGroupId, 'job');
    await syncJobCapabilitiesForMcpGrants(agentGroupId, Object.keys(expected).length > 0);
  });
  return getJobOperatorGrants(agentGroupId);
}

function validateSecretId(secretId: string): string {
  if (
    typeof secretId !== 'string' ||
    secretId.length === 0 ||
    secretId !== secretId.trim() ||
    hasControlCharacters(secretId)
  ) {
    throw new Error('--secret-id must be a non-empty trimmed gateway secret ID');
  }
  return secretId;
}

/**
 * Reconciles OneCLI against the subset of stored grants that currently exist in
 * OneCLI. Used during compensation and revocation so one deleted secret does not
 * block revoking another or restoring gateway state; admission still fails closed
 * while any missing grant remains stored.
 */
async function reconcilePresentGrantedSecrets(agentGroupId: string): Promise<void> {
  const client = sealedGatewayAdmin(CHAT_AGENT);
  const allSecrets = await client.listSecrets();
  const knownIds = new Set(allSecrets.flatMap((secret) => (typeof secret.id === 'string' ? [secret.id] : [])));
  const stored = await listJobOperatorSecretIds(agentGroupId);
  const present = stored.filter((id) => knownIds.has(id));
  await reconcileSealedGateway(agentGroupId, CHAT_AGENT, present.length > 0 ? { extraSecretIds: present } : undefined);
}

async function compensateGatewayOrScheduleRepair(agentGroupId: string): Promise<void> {
  try {
    const state = await jobState(agentGroupId);
    if (state === 'retiring' || state === 'retired') {
      await retireChatGateway(agentGroupId);
    } else if (state === 'active' || state === 'creating') {
      await reconcilePresentGrantedSecrets(agentGroupId);
    }
    await clearJobGatewayRepair(agentGroupId);
    // eslint-disable-next-line no-catch-all/no-catch-all -- compensation failure must be persisted for the sweep instead of masking the original error
  } catch (compensationError) {
    await markJobGatewayRepairNeeded(agentGroupId);
    log.warn('Job gateway compensation failed; scheduled durable repair', {
      agentGroupId,
      error: compensationError instanceof Error ? compensationError.message : String(compensationError),
    });
  }
}

/**
 * Reconciles a live job's OneCLI identity against its exact stored grants under
 * the per-job lock, clearing any pending repair marker once synced.
 */
export async function reconcileJobGateway(agentGroupId: string): Promise<void> {
  await withJobGatewayLock(agentGroupId, async () => {
    const state = await jobState(agentGroupId);
    if (state !== 'active' && state !== 'creating') {
      await clearJobGatewayRepair(agentGroupId);
      return;
    }
    const extraSecretIds = await listJobOperatorSecretIds(agentGroupId);
    await reconcileSealedGateway(agentGroupId, CHAT_AGENT, extraSecretIds.length > 0 ? { extraSecretIds } : undefined);
    const postState = await jobState(agentGroupId);
    if (postState === 'retiring' || postState === 'retired') {
      await retireChatGateway(agentGroupId);
    }
    await clearJobGatewayRepair(agentGroupId);
  });
}

export async function grantJobOperatorSecret(agentGroupId: string, secretId: string): Promise<JobOperatorGrants> {
  return withJobGatewayLock(agentGroupId, async () => {
    await requireLiveJobAgent(agentGroupId);
    const validId = validateSecretId(secretId);
    const client = sealedGatewayAdmin(CHAT_AGENT);
    const allSecrets = await client.listSecrets();
    if (!allSecrets.some((secret) => secret.id === validId)) {
      throw new Error(`Gateway secret "${validId}" was not found in OneCLI`);
    }
    const now = new Date().toISOString();
    const inserted = await getDb().transaction(async () => {
      await requireLiveJobAgent(agentGroupId);
      const res = await getDb().run(
        'INSERT OR IGNORE INTO gws_ea_job_operator_secrets (agent_group_id, secret_id, created_at) VALUES (?, ?, ?)',
        agentGroupId,
        validId,
        now,
      );
      return res.changes > 0;
    });
    try {
      const extraSecretIds = await listJobOperatorSecretIds(agentGroupId);
      await reconcileSealedGateway(agentGroupId, CHAT_AGENT, { extraSecretIds });
      const postState = await jobState(agentGroupId);
      if (postState !== 'active' && postState !== 'creating') {
        await clearJobOperatorGrants(agentGroupId);
        await retireChatGateway(agentGroupId);
        throw new Error(`Job agent "${agentGroupId}" became ${postState ?? 'missing'} during secret grant`);
      }
      await clearJobGatewayRepair(agentGroupId);
    } catch (error) {
      if (inserted) {
        await getDb().run(
          'DELETE FROM gws_ea_job_operator_secrets WHERE agent_group_id = ? AND secret_id = ?',
          agentGroupId,
          validId,
        );
      }
      await compensateGatewayOrScheduleRepair(agentGroupId);
      throw error;
    }
    return getJobOperatorGrants(agentGroupId);
  });
}

async function revokeSecretRows(agentGroupId: string, rows: readonly StoredSecretRow[]): Promise<JobOperatorGrants> {
  await getDb().transaction(async () => {
    await requireLiveJobAgent(agentGroupId);
    for (const row of rows) {
      await getDb().run(
        'DELETE FROM gws_ea_job_operator_secrets WHERE agent_group_id = ? AND secret_id = ?',
        agentGroupId,
        row.secret_id,
      );
    }
  });
  try {
    await reconcilePresentGrantedSecrets(agentGroupId);
    const postState = await jobState(agentGroupId);
    if (postState === 'retiring' || postState === 'retired') {
      await retireChatGateway(agentGroupId);
    }
    await clearJobGatewayRepair(agentGroupId);
  } catch (error) {
    await getDb().transaction(async () => {
      const state = await jobState(agentGroupId);
      if (state !== 'active' && state !== 'creating') return;
      for (const row of rows) {
        await getDb().run(
          'INSERT OR IGNORE INTO gws_ea_job_operator_secrets (agent_group_id, secret_id, created_at) VALUES (?, ?, ?)',
          agentGroupId,
          row.secret_id,
          row.created_at,
        );
      }
    });
    await compensateGatewayOrScheduleRepair(agentGroupId);
    throw error;
  }
  return getJobOperatorGrants(agentGroupId);
}

export async function revokeJobOperatorSecret(agentGroupId: string, secretId: string): Promise<JobOperatorGrants> {
  return withJobGatewayLock(agentGroupId, async () => {
    await requireLiveJobAgent(agentGroupId);
    const validId = validateSecretId(secretId);
    const existing = await getDb().get<StoredSecretRow>(
      'SELECT secret_id, created_at FROM gws_ea_job_operator_secrets WHERE agent_group_id = ? AND secret_id = ?',
      agentGroupId,
      validId,
    );
    if (!existing) {
      throw new Error(`Gateway secret grant "${validId}" not found for job agent "${agentGroupId}"`);
    }
    return revokeSecretRows(agentGroupId, [existing]);
  });
}

export async function revokeAllJobOperatorSecrets(agentGroupId: string): Promise<JobOperatorGrants> {
  return withJobGatewayLock(agentGroupId, async () => {
    await requireLiveJobAgent(agentGroupId);
    const rows = await getDb().all<StoredSecretRow>(
      'SELECT secret_id, created_at FROM gws_ea_job_operator_secrets WHERE agent_group_id = ? ORDER BY secret_id',
      agentGroupId,
    );
    if (rows.length === 0) return getJobOperatorGrants(agentGroupId);
    return revokeSecretRows(agentGroupId, rows);
  });
}

/** Idempotently clears all operator MCP & secret grants during job retirement. */
export async function clearJobOperatorGrants(agentGroupId: string): Promise<void> {
  await assertNotMain(agentGroupId);
  await getDb().transaction(async () => {
    if (await hasMcpGrantsTable()) {
      await getDb().run('DELETE FROM gws_ea_job_operator_mcp_servers WHERE agent_group_id = ?', agentGroupId);
    }
    if (await hasSecretGrantsTable()) {
      await getDb().run('DELETE FROM gws_ea_job_operator_secrets WHERE agent_group_id = ?', agentGroupId);
    }
    if (await hasRepairsTable()) {
      await getDb().run('DELETE FROM gws_ea_job_gateway_repairs WHERE agent_group_id = ?', agentGroupId);
    }
    const row = await getContainerConfig(agentGroupId);
    if (!row) return;
    await updateContainerConfigJson(agentGroupId, 'mcp_servers', {});
    const selection = parseStoredCapabilities(row.capabilities, agentGroupId);
    if (selection !== 'all' && selection.includes(MCP_SERVERS_CAPABILITY)) {
      await updateContainerConfigJson(
        agentGroupId,
        'capabilities',
        selection.filter((key) => key !== MCP_SERVERS_CAPABILITY),
      );
    }
  });
}

function assertAllowedFields(raw: Record<string, unknown>, allowed: readonly string[]): void {
  const unknown = Object.keys(raw).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) throw new Error(`Unknown job-grants flag: --${unknown[0]}`);
}

function requireStringFlag(
  raw: Record<string, unknown>,
  key: string,
  flagName = `--${key.replace(/_/g, '-')}`,
): string {
  const value = raw[key];
  if (typeof value !== 'string' || value.length === 0) throw new Error(`${flagName} is required`);
  return value;
}

function parseHeadersFlag(value: unknown): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  let parsed: unknown;
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value);
    } catch (error) {
      throw new Error('--headers must be a valid JSON object of strings', { cause: error });
    }
  } else {
    parsed = value;
  }
  if (!isRecord(parsed)) throw new Error('--headers must be a JSON object of strings');
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (typeof v !== 'string') throw new Error('--headers must be a JSON object of strings');
    out[k] = v;
  }
  return out;
}

register({
  name: 'gws-ea-job-grants-list',
  description: 'List operator-granted MCP servers and gateway secret IDs for a job agent (--id).',
  access: 'hidden',
  hostOnly: true,
  parseArgs(raw) {
    assertAllowedFields(raw, ['id']);
    return { id: requireStringFlag(raw, 'id') };
  },
  async handler({ id }) {
    await requireLiveJobAgent(id);
    return getJobOperatorGrants(id);
  },
});

register({
  name: 'gws-ea-job-grants-add-mcp',
  description:
    'Grant an operator HTTP MCP server to a live job agent (--id, --name, --url, optional --headers JSON and --instructions).',
  access: 'hidden',
  hostOnly: true,
  parseArgs(raw) {
    assertAllowedFields(raw, ['id', 'name', 'url', 'headers', 'instructions']);
    const id = requireStringFlag(raw, 'id');
    const name = requireStringFlag(raw, 'name');
    const url = requireStringFlag(raw, 'url');
    const headers = parseHeadersFlag(raw.headers);
    const instructions = raw.instructions === undefined ? undefined : requireStringFlag(raw, 'instructions');
    return { id, name, url, headers, instructions };
  },
  handler: ({ id, name, url, headers, instructions }) =>
    grantJobOperatorMcpServer(id, {
      name,
      url,
      ...(headers === undefined ? {} : { headers }),
      ...(instructions === undefined ? {} : { instructions }),
    }),
});

register({
  name: 'gws-ea-job-grants-remove-mcp',
  description: 'Revoke an operator HTTP MCP server grant from a live job agent (--id, --name).',
  access: 'hidden',
  hostOnly: true,
  parseArgs(raw) {
    assertAllowedFields(raw, ['id', 'name']);
    return { id: requireStringFlag(raw, 'id'), name: requireStringFlag(raw, 'name') };
  },
  handler: ({ id, name }) => revokeJobOperatorMcpServer(id, name),
});

register({
  name: 'gws-ea-job-grants-add-secret',
  description: 'Grant a OneCLI gateway secret ID to a live job agent (--id, --secret-id).',
  access: 'hidden',
  hostOnly: true,
  parseArgs(raw) {
    assertAllowedFields(raw, ['id', 'secret_id']);
    return { id: requireStringFlag(raw, 'id'), secretId: requireStringFlag(raw, 'secret_id', '--secret-id') };
  },
  handler: ({ id, secretId }) => grantJobOperatorSecret(id, secretId),
});

register({
  name: 'gws-ea-job-grants-remove-secret',
  description: 'Revoke one (--secret-id) or all (--all) OneCLI gateway secret ID grants from a live job agent (--id).',
  access: 'hidden',
  hostOnly: true,
  parseArgs(raw) {
    assertAllowedFields(raw, ['id', 'secret_id', 'all']);
    const id = requireStringFlag(raw, 'id');
    if (raw.all === true && raw.secret_id === undefined) return { id, all: true as const };
    if (raw.all !== undefined) throw new Error('Give --secret-id or --all, not both');
    return { id, all: false as const, secretId: requireStringFlag(raw, 'secret_id', '--secret-id') };
  },
  handler: (args) =>
    args.all ? revokeAllJobOperatorSecrets(args.id) : revokeJobOperatorSecret(args.id, args.secretId),
});
