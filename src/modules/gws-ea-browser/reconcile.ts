import { getDb } from '../../db/connection.js';
import { getSessionsByAgentGroup } from '../../db/sessions.js';
import { writeDestinations } from '../agent-to-agent/write-destinations.js';
import { deleteDestination } from '../agent-to-agent/db/agent-destinations.js';
import { getBrowserAgentGroupId, getBrowserJudgeAgentGroupId } from '../gws-ea-profile/db.js';
import { reconcileSealedGateway } from '../gws-ea-sealed-gateway/gateway.js';
import { browserDelegators, errandSource } from './access.js';
import { browserConfigured } from './availability.js';
import { cancelBrowserJob } from './cancel.js';
import { ErrandControlCoordinator } from './errands.js';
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

/** Removes any raw A2A destinations touching a sealed group and re-projects affected sessions. */
async function stripGroupDestinations(groupId: string, extraOwners: ReadonlySet<string> = new Set()): Promise<void> {
  const rows = await getDb().all<{ agent_group_id: string; local_name: string }>(
    "SELECT agent_group_id, local_name FROM agent_destinations WHERE agent_group_id = ? OR (target_type = 'agent' AND target_id = ?)",
    groupId,
    groupId,
  );
  const owners = new Set([groupId, ...extraOwners, ...rows.map((row) => row.agent_group_id)]);
  for (const row of rows) await deleteDestination(row.agent_group_id, row.local_name);
  for (const owner of owners) await project(owner);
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

/**
 * Cancel every errand whose group may not delegate now (covering both `gws_ea_browser_errands`
 * and transitional `gws_ea_browser_jobs` rows): an unconfigured root cancels them all, and
 * revoking a group's grant cancels its own.
 */
async function cancelErrandsOutside(browser: string, delegators: ReadonlySet<string>): Promise<Set<string>> {
  const sources = new Set<string>();
  const db = getDb();

  if (await db.hasTable('gws_ea_browser_errands')) {
    const coordinator = new ErrandControlCoordinator(db);
    const activeErrands = await db.all<{ id: string; source_agent_group_id: string }>(
      "SELECT id, source_agent_group_id FROM gws_ea_browser_errands WHERE controller NOT IN ('completed', 'cancelled')",
    );
    for (const errand of activeErrands) {
      sources.add(errand.source_agent_group_id);
      if (!delegators.has(errand.source_agent_group_id)) {
        await coordinator.cancelErrand({
          errandId: errand.id,
          callerAgentGroupId: errand.source_agent_group_id,
          isPrincipal: true,
        });
      }
    }
  }

  if (await db.hasTable('gws_ea_browser_jobs')) {
    for (const session of await getSessionsByAgentGroup(browser)) {
      const thread = session.thread_id;
      const source = errandSource(thread);
      if (thread === null || source === undefined || session.status !== 'active' || session.messaging_group_id !== null)
        continue;
      sources.add(source);
      if (!delegators.has(source) && !(await db.get('SELECT 1 FROM gws_ea_browser_jobs WHERE id = ?', thread)))
        await cancelBrowserJob(thread);
    }
    const jobs = await db.all<{ thread_id: string; source_agent_group_id: string }>(
      'SELECT thread_id, source_agent_group_id FROM gws_ea_browser_jobs WHERE cancelled = 0',
    );
    for (const job of jobs) {
      sources.add(job.source_agent_group_id);
      if (!delegators.has(job.source_agent_group_id)) await cancelBrowserJob(job.thread_id);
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
      : await cancelErrandsOutside(existing, new Set(delegators.map((delegator) => delegator.agentGroupId)));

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
