import { getDb } from '../../db/connection.js';
import type { DbDriver } from '../../db/driver.js';
import { getSessionsByAgentGroup } from '../../db/sessions.js';
import { writeDestinations } from '../agent-to-agent/write-destinations.js';
import { deleteDestination } from '../agent-to-agent/db/agent-destinations.js';
import { getBrowserAgentGroupId, getBrowserJudgeAgentGroupId } from '../gws-ea-profile/db.js';
import { reconcileSealedGateway } from '../gws-ea-sealed-gateway/gateway.js';
import { browserDelegators } from './access.js';
import { browserConfigured } from './availability.js';
import { cancelBrowserJob } from './cancel.js';
import { BrowserStore } from './db.js';
import {
  BROWSER_JUDGE_NAME,
  BROWSER_NAME,
  ensureBrowserGroup,
  ensureBrowserJudgeGroup,
  setBrowserAdmissionReady,
} from './group.js';

import './destination-policy.js';

/**
 * The startup and sweep pass: routes & errands first, then browser & browser-judge gateway identities.
 * Raw unmandated A2A routes touching `browser` or `browser-judge` are always stripped because all
 * errands flow through typed `start_browser_errand` / `manage_browser_errand` / `errand_report`.
 */
export async function reconcileBrowserGroup(root?: string): Promise<void> {
  await closingAdmissionOnFailure(async () => {
    const browser = await reconcileDestinations(root);
    if (browser !== null) {
      await reconcileSealedGateway(browser, BROWSER_NAME);
      const judge = await ensureBrowserJudgeGroup();
      await stripGroupDestinations(judge);
      await reconcileSealedGateway(judge, BROWSER_JUDGE_NAME);
    } else if (await getDb().hasTable('gws_ea_profile')) {
      const existingJudge = await getBrowserJudgeAgentGroupId();
      if (existingJudge !== null) await stripGroupDestinations(existingJudge);
    }
  });
}

/**
 * Owners whose central raw A2A browser edges were deleted but whose active session
 * mailboxes still need destination projection repaired after an interrupted sweep.
 */
const pendingProjectionRepairs = new WeakMap<DbDriver, Set<string>>();

function repairsForDb(): Set<string> {
  const db = getDb();
  let repairs = pendingProjectionRepairs.get(db);
  if (!repairs) {
    repairs = new Set();
    pendingProjectionRepairs.set(db, repairs);
  }
  return repairs;
}

async function stripGroupDestinations(groupId: string, extraOwners: ReadonlySet<string> = new Set()): Promise<void> {
  const rows = await getDb().all<{ agent_group_id: string; local_name: string }>(
    "SELECT agent_group_id, local_name FROM agent_destinations WHERE agent_group_id = ? OR (target_type = 'agent' AND target_id = ?)",
    groupId,
    groupId,
  );
  const repairs = repairsForDb();
  if (rows.length === 0 && repairs.size === 0) return;
  const owners = new Set<string>(repairs);
  if (rows.length > 0) {
    owners.add(groupId);
    for (const extra of extraOwners) owners.add(extra);
    for (const row of rows) owners.add(row.agent_group_id);
    for (const owner of owners) repairs.add(owner);
    for (const row of rows) await deleteDestination(row.agent_group_id, row.local_name);
  }
  for (const owner of owners) {
    await project(owner);
    repairs.delete(owner);
  }
}

/**
 * The pass before each browser request: strips unauthorized errands/routes without waiting on gateway admin.
 */
export async function reconcileBrowserRoutes(): Promise<void> {
  await closingAdmissionOnFailure(async () => {
    await reconcileDestinations();
  });
}

async function closingAdmissionOnFailure(work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (error) {
    setBrowserAdmissionReady(false);
    throw error;
  }
}

async function cancelErrandsOutside(delegators: ReadonlySet<string>): Promise<Set<string>> {
  const sources = new Set<string>();
  const db = getDb();

  if (await db.hasTable('gws_ea_browser_errands')) {
    const store = new BrowserStore(db);
    const activeErrands = await db.all<{ id: string; thread_id: string; source_agent_group_id: string }>(
      "SELECT id, thread_id, source_agent_group_id FROM gws_ea_browser_errands WHERE controller NOT IN ('completed', 'cancelled')",
    );
    for (const errand of activeErrands) {
      sources.add(errand.source_agent_group_id);
      if (!delegators.has(errand.source_agent_group_id)) {
        await cancelBrowserJob(errand.thread_id, store, errand.source_agent_group_id);
      }
    }
  }
  return sources;
}

/** Returns browser's group while any group may delegate to it, else null. Strips all raw A2A edges. */
async function reconcileDestinations(root?: string): Promise<string | null> {
  if (!(await getDb().hasTable('gws_ea_profile'))) return null;
  const granted = await browserDelegators();
  const delegators = browserConfigured(root) ? granted : [];
  const existing = await getBrowserAgentGroupId();
  const sources =
    existing === null
      ? new Set<string>()
      : await cancelErrandsOutside(new Set(delegators.map((delegator) => delegator.agentGroupId)));

  if (delegators.length === 0) {
    if (existing === null) return null;
    await stripGroupDestinations(
      existing,
      new Set([...granted.map((delegator) => delegator.agentGroupId), ...sources]),
    );
    return null;
  }

  const browser = existing ?? (await ensureBrowserGroup());
  // Ensure no legacy raw A2A `browser` edges linger on any delegator or on `browser` itself.
  await stripGroupDestinations(
    browser,
    new Set([...delegators.map((delegator) => delegator.agentGroupId), ...sources]),
  );
  return browser;
}

async function project(agentGroupId: string): Promise<void> {
  for (const session of await getSessionsByAgentGroup(agentGroupId))
    if (session.status === 'active') await writeDestinations(agentGroupId, session.id);
}
