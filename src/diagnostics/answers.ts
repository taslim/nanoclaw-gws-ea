import type { ResponseFrame } from '../cli/frame.js';
import { projectDocAudience } from '../modules/gws-ea-profile/db.js';
import { withExistingMailboxSession } from '../session-manager.js';
import type { Session } from '../types.js';
import type { AgentRole } from './record.js';
import { diagnosticsInstalled, recordAnswer } from './recorder.js';

async function roleOf(agentGroupId: string): Promise<AgentRole> {
  const audience = await projectDocAudience(agentGroupId);
  return audience === 'browser-judge' ? 'other' : audience;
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
