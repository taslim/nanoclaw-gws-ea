import { existsSync } from 'node:fs';

import type { InstanceRuntimeConfig } from './service.js';
import { isRecord } from './validation.js';
import { centralDatabaseFile, openWithoutSideFiles } from './verify.js';

/** The assistant's first name in its own profile; undefined until that holds one. */
export function assistantFirstName(runtime: InstanceRuntimeConfig): string | undefined {
  const file = centralDatabaseFile(runtime.state_root);
  if (!existsSync(file)) return undefined;
  const database = openWithoutSideFiles(file);
  try {
    if (!database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'gws_ea_profile'").get())
      return undefined;
    const profile: unknown = database
      .prepare('SELECT assistant_first_name FROM gws_ea_profile WHERE singleton = 1')
      .get();
    return isRecord(profile) && typeof profile.assistant_first_name === 'string'
      ? profile.assistant_first_name
      : undefined;
  } finally {
    database.close();
  }
}
