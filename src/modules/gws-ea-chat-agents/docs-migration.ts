import type { ModuleMigration } from '../../db/migrations/index.js';

export const jobDocumentsMigration: ModuleMigration = {
  version: 1,
  name: 'module:gws-ea-chat-agents:documents',
  async up(db) {
    await db.exec(`
      CREATE TABLE gws_ea_job_document_folders (
        agent_group_id TEXT PRIMARY KEY REFERENCES gws_ea_job_agents(agent_group_id) ON DELETE CASCADE,
        folder_id TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL
      );
      CREATE TABLE gws_ea_job_documents (
        file_id TEXT PRIMARY KEY,
        agent_group_id TEXT NOT NULL REFERENCES gws_ea_job_agents(agent_group_id) ON DELETE CASCADE,
        created_at TEXT NOT NULL
      );
      CREATE INDEX gws_ea_job_documents_owner ON gws_ea_job_documents(agent_group_id);
      CREATE TABLE gws_ea_job_document_requests (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        request_id TEXT NOT NULL,
        action TEXT NOT NULL CHECK(action IN ('create','edit')),
        fingerprint TEXT NOT NULL,
        file_id TEXT,
        revision_id TEXT,
        result_json TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY(session_id,request_id)
      );
    `);
  },
};

export const jobFilesMigration: ModuleMigration = {
  version: 2,
  name: 'module:gws-ea-chat-agents:job-files',
  async up(db) {
    await db.exec(`
      CREATE TABLE gws_ea_job_folders (
        agent_group_id TEXT PRIMARY KEY REFERENCES gws_ea_job_agents(agent_group_id) ON DELETE CASCADE,
        folder_id TEXT NOT NULL UNIQUE,
        parent_folder_id TEXT,
        state TEXT NOT NULL CHECK(state IN ('legacy','reserved','grant_pending','ready','refused','blocked')),
        principal_email TEXT,
        principal_permission_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO gws_ea_job_folders (
        agent_group_id, folder_id, parent_folder_id, state, principal_email, principal_permission_id, created_at, updated_at
      )
      SELECT agent_group_id, folder_id, NULL, 'legacy', NULL, NULL, created_at, created_at
      FROM gws_ea_job_document_folders;
      DROP TABLE gws_ea_job_document_folders;

      CREATE TABLE gws_ea_job_files (
        file_id TEXT PRIMARY KEY,
        agent_group_id TEXT NOT NULL REFERENCES gws_ea_job_agents(agent_group_id) ON DELETE CASCADE,
        kind TEXT NOT NULL DEFAULT 'doc' CHECK(kind IN ('doc','sheet','slide','form')),
        title TEXT,
        had_chat_cleared_content INTEGER NOT NULL DEFAULT 0 CHECK(had_chat_cleared_content IN (0,1)),
        created_at TEXT NOT NULL
      );
      INSERT INTO gws_ea_job_files (
        file_id, agent_group_id, kind, title, had_chat_cleared_content, created_at
      )
      SELECT file_id, agent_group_id, 'doc', NULL, 1, created_at
      FROM gws_ea_job_documents;
      DROP TABLE gws_ea_job_documents;
      CREATE INDEX gws_ea_job_files_owner ON gws_ea_job_files(agent_group_id, created_at, file_id);

      CREATE TABLE gws_ea_job_file_requests (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        request_id TEXT NOT NULL,
        action TEXT NOT NULL CHECK(action IN ('create','edit','share','comment','export_pdf')),
        state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','done','uncertain')),
        fingerprint TEXT NOT NULL,
        file_id TEXT,
        revision_id TEXT,
        result_json TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY(session_id,request_id),
        CHECK (state <> 'done' OR result_json IS NOT NULL)
      );
      INSERT INTO gws_ea_job_file_requests (
        session_id, request_id, action, state, fingerprint, file_id, revision_id, result_json, created_at
      )
      SELECT
        session_id,
        request_id,
        action,
        CASE WHEN result_json IS NOT NULL THEN 'done' ELSE 'pending' END,
        fingerprint,
        file_id,
        revision_id,
        result_json,
        created_at
      FROM gws_ea_job_document_requests;
      DROP TABLE gws_ea_job_document_requests;
    `);
  },
};
