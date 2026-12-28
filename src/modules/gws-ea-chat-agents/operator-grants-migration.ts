import type { ModuleMigration } from '../../db/migrations/index.js';

export const jobOperatorGrantsMigration: ModuleMigration = {
  version: 1,
  name: 'module:gws-ea-chat-agents:operator-grants',
  async up(db) {
    await db.exec(`
      CREATE TABLE gws_ea_job_operator_mcp_servers (
        agent_group_id TEXT NOT NULL REFERENCES gws_ea_job_agents(agent_group_id) ON DELETE CASCADE,
        server_name TEXT NOT NULL,
        config_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (agent_group_id, server_name)
      );
      CREATE TABLE gws_ea_job_operator_secrets (
        agent_group_id TEXT NOT NULL REFERENCES gws_ea_job_agents(agent_group_id) ON DELETE CASCADE,
        secret_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (agent_group_id, secret_id)
      );
      CREATE TABLE gws_ea_job_gateway_repairs (
        agent_group_id TEXT PRIMARY KEY REFERENCES gws_ea_job_agents(agent_group_id) ON DELETE CASCADE,
        updated_at TEXT NOT NULL
      );
    `);
  },
};
