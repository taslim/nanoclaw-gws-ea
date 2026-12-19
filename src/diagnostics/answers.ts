import type { ResponseFrame } from '../cli/frame.js';
import { getDb } from '../db/connection.js';
import { withExistingMailboxSession } from '../session-manager.js';
import type { Session } from '../types.js';
import type { AgentRole } from './record.js';
import { diagnosticsInstalled, recordAnswer } from './recorder.js';

interface RoleGroups {
  main_agent_group_id: string | null;
  external_email_agent_group_id: string | null;
  external_chat_agent_group_id: string | null;
  browser_agent_group_id: string | null;
}

async function roleOf(agentGroupId: string): Promise<AgentRole> {
  const db = getDb();
  if (!(await db.hasTable('gws_ea_profile'))) return 'other';
  const groups = await db.get<RoleGroups>(
    `SELECT main_agent_group_id, external_email_agent_group_id, external_chat_agent_group_id, browser_agent_group_id
     FROM gws_ea_profile WHERE singleton = 1`,
  );
  switch (agentGroupId) {
    case groups?.main_agent_group_id:
      return 'main';
    case groups?.external_email_agent_group_id:
      return 'external-email';
    case groups?.external_chat_agent_group_id:
      return 'external-chat';
    case groups?.browser_agent_group_id:
      return 'browser';
  }
  const job = await db.get('SELECT 1 FROM gws_ea_job_agents WHERE agent_group_id = ?', agentGroupId);
  return job ? 'job' : 'other';
}

function outcomeOf(frame: ResponseFrame): { code?: unknown; status?: unknown } {
  if (!frame.ok) return { code: frame.error.code };
  if (typeof frame.data !== 'object' || frame.data === null) return {};
  const { reason, status } = frame.data as Record<string, unknown>;
  return { ...(typeof reason === 'string' && { code: reason }), ...(typeof status === 'string' && { status }) };
}

/** Records how the host answered an agent's tool call, timed from when the agent asked. */
export async function recordActionAnswer(
  session: Session,
  requestId: string,
  action: string,
  frame: ResponseFrame,
): Promise<void> {
  if (!diagnosticsInstalled()) return;
  const answeredAt = Date.now();
  /* eslint-disable no-catch-all/no-catch-all -- the answer is already written, and recording it must not undo that */
  try {
    const askedAt = await withExistingMailboxSession(
      session.agent_group_id,
      session.id,
      (mailbox) => mailbox.getOutboundMessage(requestId)?.timestamp,
    );
    recordAnswer({
      role: await roleOf(session.agent_group_id),
      session: session.id,
      action,
      ok: frame.ok,
      ...outcomeOf(frame),
      ...(askedAt && { durationMs: answeredAt - Date.parse(askedAt) }),
    });
  } catch {
    recordAnswer({ role: 'other', session: session.id, action, ok: frame.ok, ...outcomeOf(frame) });
  }
  /* eslint-enable no-catch-all/no-catch-all */
}
