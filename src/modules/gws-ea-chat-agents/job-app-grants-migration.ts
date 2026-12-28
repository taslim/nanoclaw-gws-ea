import { MCP_SERVERS_CAPABILITY } from '../../capabilities.js';
import type { ModuleMigration } from '../../db/migrations/index.js';

/**
 * Forward migration from temporary PR #219 operator grants to principal-approved
 * per-job relay app grants. Never touches OneCLI inside the DB migration: instead
 * it clears legacy job `mcp_servers` + `mcp-servers` capability transactionally,
 * seeds a durable model-only gateway cleanup queue for every job that previously
 * held operator secrets or pending repairs (across all lifecycle states), and
 * drops the legacy operator-grant tables.
 */
export const jobAppGrantsMigration: ModuleMigration = {
  version: 2,
  name: 'module:gws-ea-chat-agents:job-app-grants',
  async up(db) {
    await db.exec(`
      CREATE TABLE gws_ea_job_app_grants (
        agent_group_id TEXT NOT NULL REFERENCES gws_ea_job_agents(agent_group_id) ON DELETE CASCADE,
        app_id TEXT NOT NULL,
        server_key TEXT NOT NULL,
        catalog_id TEXT NOT NULL,
        messaging_group_id TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('active', 'revoked', 'invalidated')),
        grant_revision INTEGER NOT NULL CHECK(grant_revision > 0),
        grant_generation INTEGER NOT NULL CHECK(grant_generation > 0),
        approval_id TEXT NOT NULL,
        approved_by_user_id TEXT NOT NULL,
        tools_json TEXT NOT NULL,
        scope_json TEXT NOT NULL,
        tool_hashes_json TEXT NOT NULL,
        policy_version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        revoked_at TEXT,
        revocation_reason TEXT,
        PRIMARY KEY (agent_group_id, app_id)
      );
      CREATE INDEX idx_job_app_grants_app ON gws_ea_job_app_grants(app_id, state);
      CREATE INDEX idx_job_app_grants_server_key ON gws_ea_job_app_grants(agent_group_id, server_key, state);
      CREATE TABLE gws_ea_job_gateway_cleanup (
        agent_group_id TEXT PRIMARY KEY REFERENCES gws_ea_job_agents(agent_group_id) ON DELETE CASCADE,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE gws_ea_job_pending_restarts (
        agent_group_id TEXT PRIMARY KEY REFERENCES gws_ea_job_agents(agent_group_id) ON DELETE CASCADE,
        applied_at TEXT NOT NULL,
        immediate INTEGER NOT NULL DEFAULT 0 CHECK(immediate IN (0, 1)),
        revision INTEGER NOT NULL DEFAULT 1
      );
    `);

    const now = new Date().toISOString();
    const cleanupIds = new Set<string>();
    if (await db.hasTable('gws_ea_job_operator_secrets')) {
      const secretRows = await db.all<{ agent_group_id: string }>(
        'SELECT DISTINCT agent_group_id FROM gws_ea_job_operator_secrets',
      );
      for (const row of secretRows) cleanupIds.add(row.agent_group_id);
    }
    if (await db.hasTable('gws_ea_job_gateway_repairs')) {
      const repairRows = await db.all<{ agent_group_id: string }>(
        'SELECT agent_group_id FROM gws_ea_job_gateway_repairs',
      );
      for (const row of repairRows) cleanupIds.add(row.agent_group_id);
    }
    for (const agentGroupId of cleanupIds) {
      await db.run(
        `INSERT INTO gws_ea_job_gateway_cleanup (agent_group_id, updated_at)
         VALUES (?, ?)
         ON CONFLICT(agent_group_id) DO UPDATE SET updated_at = excluded.updated_at`,
        agentGroupId,
        now,
      );
    }

    // Clear legacy operator MCP servers and `mcp-servers` capability from every job
    // agent while preserving all other capabilities (including `browser-delegate`),
    // and queue a durable restart for any job whose legacy config was cleared so
    // adopted running containers cannot keep spawn-time legacy MCP servers.
    if ((await db.hasTable('gws_ea_job_agents')) && (await db.hasTable('container_configs'))) {
      const jobs = await db.all<{ agent_group_id: string }>('SELECT agent_group_id FROM gws_ea_job_agents');
      for (const { agent_group_id } of jobs) {
        const config = await db.get<{ capabilities: string; mcp_servers: string }>(
          'SELECT capabilities, mcp_servers FROM container_configs WHERE agent_group_id = ?',
          agent_group_id,
        );
        if (!config) continue;
        let hadLegacyConfig = false;
        try {
          const parsedMcp: unknown = JSON.parse(config.mcp_servers);
          if (parsedMcp && typeof parsedMcp === 'object' && Object.keys(parsedMcp).length > 0) {
            hadLegacyConfig = true;
          }
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
          hadLegacyConfig = config.mcp_servers.trim() !== '{}' && config.mcp_servers.trim() !== '';
        }
        await db.run(
          "UPDATE container_configs SET mcp_servers = '{}', updated_at = ? WHERE agent_group_id = ?",
          now,
          agent_group_id,
        );
        try {
          const parsed: unknown = JSON.parse(config.capabilities);
          if (Array.isArray(parsed) && parsed.includes(MCP_SERVERS_CAPABILITY)) {
            hadLegacyConfig = true;
            const filtered = parsed.filter((cap) => cap !== MCP_SERVERS_CAPABILITY);
            await db.run(
              'UPDATE container_configs SET capabilities = ?, updated_at = ? WHERE agent_group_id = ?',
              JSON.stringify(filtered),
              now,
              agent_group_id,
            );
          }
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
        }
        if (hadLegacyConfig || cleanupIds.has(agent_group_id)) {
          await db.run(
            `INSERT INTO gws_ea_job_pending_restarts (agent_group_id, applied_at, immediate)
             VALUES (?, ?, 1)
             ON CONFLICT(agent_group_id) DO UPDATE SET applied_at = excluded.applied_at, immediate = 1`,
            agent_group_id,
            new Date().toISOString(),
          );
        }
      }
    }

    await db.exec(`
      DROP TABLE IF EXISTS gws_ea_job_operator_mcp_servers;
      DROP TABLE IF EXISTS gws_ea_job_operator_secrets;
      DROP TABLE IF EXISTS gws_ea_job_gateway_repairs;
    `);
  },
};
