import type { ModuleMigration } from '../../db/migrations/index.js';

/** Which conversations the operator asked to read, and what the principal answered. Never what a conversation holds. */
export const conversationSharesMigration: ModuleMigration = {
  version: 1,
  name: 'module:gws-ea-diagnostics:conversation-shares',
  async up(db) {
    await db.exec(`
      CREATE TABLE gws_ea_conversation_shares (
        id              TEXT PRIMARY KEY,
        session_id      TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        window_from     TEXT NOT NULL,
        window_to       TEXT NOT NULL,
        state           TEXT NOT NULL CHECK (state IN ('asked', 'granted', 'declined', 'expired')),
        approval_id     TEXT UNIQUE,
        asked_at        TEXT NOT NULL,
        answer_by       TEXT NOT NULL,
        access_ends_at  TEXT,
        CHECK (window_from < window_to),
        CHECK ((state = 'granted') = (access_ends_at IS NOT NULL))
      );
      CREATE UNIQUE INDEX idx_gws_ea_conversation_shares_open
        ON gws_ea_conversation_shares (session_id, window_from, window_to) WHERE state = 'asked';
    `);
  },
};
