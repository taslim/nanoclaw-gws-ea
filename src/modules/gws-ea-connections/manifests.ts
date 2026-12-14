/**
 * Pre-materialized read-only app manifests for main's container.
 *
 * Each connected, pinned app gets one JSON file under
 * `data/v2-sessions/<mainAgentGroupId>/.app-manifests/<serverKey>.json`
 * carrying only what `tools/list` already sends to the container (never secrets
 * or URLs). Mounted read-only at `/app/.app-manifests`, this lets each
 * `app-relay` stdio child finish initial `initialize` and `tools/list` in zero
 * mailbox round-trips while still fetching live from the host on any
 * mid-session `toolsVersion` change.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

import { DATA_DIR } from '../../config.js';
import { log } from '../../log.js';
import { readMainAgentGroupId } from '../gws-ea-profile/db.js';
import { withAppLock } from './locks.js';
import { formatRelayedToolList, type RelayedTool } from './relay-format.js';
import { ConnectionsStoreError, type ConnectionsStore } from './store.js';

export const APP_MANIFESTS_DIR_NAME = '.app-manifests';
export const CONTAINER_APP_MANIFESTS_DIR = '/app/.app-manifests';

const MANIFEST_SYNC_LOCK = 'app-manifests';
const SERVER_KEY_PATTERN = /^app_[A-Za-z0-9_-]+$/u;
const WRAPPER_ID_PATTERN = /(<<<(?:END_)?EXTERNAL_UNTRUSTED_CONTENT) id="[0-9a-f]+">>>/gu;

export interface AppRelayManifest {
  readonly schemaVersion: 1;
  readonly serverKey: string;
  readonly grantGeneration: number;
  readonly instructions: string | null;
  readonly tools: readonly RelayedTool[];
  readonly toolsVersion: string;
}

export function appManifestsDir(agentGroupId: string): string {
  return path.join(DATA_DIR, 'v2-sessions', agentGroupId, APP_MANIFESTS_DIR_NAME);
}

function normalizeForComparison(serialized: string): string {
  return serialized.replace(WRAPPER_ID_PATTERN, '$1>>>');
}

async function writeFileAtomic(targetPath: string, content: string): Promise<void> {
  const tmpPath = `${targetPath}.tmp-${randomBytes(6).toString('hex')}`;
  try {
    await fsp.writeFile(tmpPath, content, { encoding: 'utf8', mode: 0o644 });
    await fsp.rename(tmpPath, targetPath);
  } catch (error) {
    await fsp.rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Reconciles main's pre-materialized app manifests to the current store state.
 * Best-effort when the host data directory or main profile does not exist yet.
 */
export function syncAppManifests(store: ConnectionsStore): Promise<void> {
  return withAppLock(MANIFEST_SYNC_LOCK, async () => {
    if (!fs.existsSync(DATA_DIR)) return;
    let agentGroupId: string | null;
    try {
      agentGroupId = await readMainAgentGroupId();
    } catch (error) {
      if (error instanceof Error && error.message.includes('Database not initialized')) return;
      throw error;
    }
    if (!agentGroupId) return;

    let apps;
    try {
      apps = await store.apps();
    } catch (error) {
      if (error instanceof ConnectionsStoreError) return;
      throw error;
    }

    const desired = new Map<string, string>();
    for (const app of apps) {
      if (app.status !== 'connected' || !SERVER_KEY_PATTERN.test(app.serverKey)) continue;
      let grant;
      let loaded;
      try {
        [grant, loaded] = await Promise.all([store.currentGrant(app.id), store.readAppTools(app.id)]);
      } catch (error) {
        if (error instanceof ConnectionsStoreError) continue;
        throw error;
      }
      if (!grant || !loaded?.pin) continue;
      const formatted = formatRelayedToolList(app, loaded.pin, loaded.tools);
      const manifest: AppRelayManifest = {
        schemaVersion: 1,
        serverKey: app.serverKey,
        grantGeneration: grant.generation,
        instructions: formatted.instructions,
        tools: formatted.tools,
        toolsVersion: formatted.toolsVersion,
      };
      desired.set(`${app.serverKey}.json`, JSON.stringify(manifest));
    }

    const dir = appManifestsDir(agentGroupId);
    const dirExists = fs.existsSync(dir);
    if (desired.size === 0 && !dirExists) return;
    let existingEntries: string[];
    try {
      if (!dirExists) {
        await fsp.mkdir(dir, { recursive: true, mode: 0o755 });
      }
      existingEntries = await fsp.readdir(dir);
      for (const entry of existingEntries) {
        if (entry.endsWith('.json') && !desired.has(entry)) {
          await fsp.rm(path.join(dir, entry), { force: true });
        }
      }
      /* eslint-disable-next-line no-catch-all/no-catch-all -- manifest pre-materialization is best-effort; never block apply/restart/pin */
    } catch (error) {
      log.warn('Could not prepare app relay manifests directory', {
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    for (const [fileName, serialized] of desired) {
      const targetPath = path.join(dir, fileName);
      let current: string | undefined;
      try {
        current = await fsp.readFile(targetPath, 'utf8');
        /* eslint-disable-next-line no-catch-all/no-catch-all -- missing or unreadable manifest is overwritten below */
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          log.warn('Could not read existing app relay manifest', {
            fileName,
            error: error instanceof Error ? error.message : String(error),
          });
        }
        current = undefined;
      }
      if (current !== undefined && normalizeForComparison(current) === normalizeForComparison(serialized)) {
        continue;
      }
      try {
        await writeFileAtomic(targetPath, serialized);
        /* eslint-disable-next-line no-catch-all/no-catch-all -- manifest pre-materialization is best-effort; invalidate stale file so app-relay falls back to live RPC */
      } catch (error) {
        log.warn('Could not write app relay manifest', {
          fileName,
          error: error instanceof Error ? error.message : String(error),
        });
        try {
          await fsp.rm(targetPath, { force: true });
          /* eslint-disable-next-line no-catch-all/no-catch-all -- best-effort stale manifest invalidation */
        } catch (rmError) {
          log.warn('Could not remove stale app relay manifest after failed write', {
            fileName,
            error: rmError instanceof Error ? rmError.message : String(rmError),
          });
        }
      }
    }
  });
}
