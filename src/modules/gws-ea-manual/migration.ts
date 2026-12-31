import type { ModuleMigration } from '../../db/migrations/index.js';

export const gwsEaManualMigration: ModuleMigration = {
  version: 1,
  name: 'module:gws-ea-manual:create-manual',
  async up(db) {
    await db.exec(`
      CREATE TABLE gws_ea_manual_sections (
        key TEXT PRIMARY KEY CHECK (key IN ('priorities','principles','preferences','authority','narrative')),
        text TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        previous_text TEXT,
        previous_updated_at TEXT,
        CHECK ((previous_text IS NULL) = (previous_updated_at IS NULL))
      );
    `);
  },
};

export const gwsEaManualStyleMigration: ModuleMigration = {
  version: 2,
  name: 'module:gws-ea-manual:house-style',
  async up(db) {
    await db.exec(`
      CREATE TABLE gws_ea_manual_sections_with_style (
        key TEXT PRIMARY KEY CHECK (key IN ('priorities','principles','style','preferences','authority','narrative')),
        text TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        previous_text TEXT,
        previous_updated_at TEXT,
        CHECK ((previous_text IS NULL) = (previous_updated_at IS NULL))
      );
      INSERT INTO gws_ea_manual_sections_with_style
        SELECT key, text, updated_at, previous_text, previous_updated_at FROM gws_ea_manual_sections;
      DROP TABLE gws_ea_manual_sections;
      ALTER TABLE gws_ea_manual_sections_with_style RENAME TO gws_ea_manual_sections;
    `);
  },
};
