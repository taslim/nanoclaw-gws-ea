import { createHash } from 'node:crypto';

import type { ResponseFrame } from '../../cli/frame.js';
import { getDb } from '../../db/connection.js';
import type { DbDriver } from '../../db/driver.js';
import type { Session } from '../../types.js';
import { getBrowserAgentGroupId } from '../gws-ea-profile/db.js';
import { errandSource, hasBrowserAccess } from './access.js';
import { hasCancelRequested } from './errands.js';
import { ACTIVE_PAYMENT_INTENT_STATES_SQL } from './payment-intent-store.js';

export interface BrowserJob {
  id: string;
  thread_id: string;
  browser_session_id: string;
  source_agent_group_id: string;
  cancelled: number;
  cancel_requested?: number;
  created_at: string;
  updated_at: string;
}

export interface BrowserRequest {
  id: string;
  job_id: string;
  session_id: string;
  request_id: string;
  action: string;
  payload_json: string;
  budget_ms: number;
  control_epoch?: number | null;
  accepted_at: string;
  started_at: string | null;
  commit_started_at: string | null;
  answered_at: string | null;
  answer_json: string | null;
  delivered_at: string | null;
}

interface ErrandSummaryRow {
  id: string;
  thread_id: string;
  browser_session_id: string | null;
  source_agent_group_id: string;
  controller: string;
  latest_facts_json: string | null;
  created_at: string;
  updated_at: string;
}

function toBrowserJob(row: ErrandSummaryRow): BrowserJob {
  return {
    id: row.id,
    thread_id: row.thread_id,
    browser_session_id: row.browser_session_id ?? '',
    source_agent_group_id: row.source_agent_group_id,
    cancelled: row.controller === 'cancelled' ? 1 : 0,
    cancel_requested: hasCancelRequested(row.latest_facts_json) ? 1 : 0,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function browserRequestId(sessionId: string, requestId: string): string {
  return `browser-${createHash('sha256').update(`${sessionId}\0${requestId}`).digest('hex')}`;
}

export async function markBrowserRequestCommitStarted(
  db: DbDriver,
  id: string,
  at = new Date().toISOString(),
): Promise<void> {
  const changed = await db.run(
    'UPDATE gws_ea_browser_requests SET commit_started_at = ? WHERE id = ? AND answered_at IS NULL AND commit_started_at IS NULL',
    at,
    id,
  );
  if (!changed.changes) throw new Error('Browser request cannot begin another commit');
}

export class BrowserStore {
  constructor(readonly db: DbDriver = getDb()) {}

  async getJob(id: string): Promise<BrowserJob | undefined> {
    if (!(await this.db.hasTable('gws_ea_browser_errands'))) return undefined;
    const row = await this.db.get<ErrandSummaryRow>(
      'SELECT id, thread_id, browser_session_id, source_agent_group_id, controller, latest_facts_json, created_at, updated_at FROM gws_ea_browser_errands WHERE id = ?',
      id,
    );
    return row ? toBrowserJob(row) : undefined;
  }

  async hasCheckoutPageHold(jobId: string): Promise<boolean> {
    if (!(await this.db.hasTable('gws_ea_browser_payment_intents'))) return false;
    return Boolean(
      await this.db.get<{ present: number }>(
        `SELECT 1 AS present FROM gws_ea_browser_payment_intents
         WHERE job_id = ? AND state IN (${ACTIVE_PAYMENT_INTENT_STATES_SQL})
         LIMIT 1`,
        jobId,
      ),
    );
  }

  private async isEligibleBrowserSession(session: Session): Promise<boolean> {
    if (
      session.thread_id === null ||
      session.agent_group_id !== (await getBrowserAgentGroupId()) ||
      session.status !== 'active' ||
      session.messaging_group_id !== null
    ) {
      return false;
    }
    const current = await this.db.get<Session>('SELECT * FROM sessions WHERE id = ?', session.id);
    return Boolean(
      current &&
      current.status === 'active' &&
      current.agent_group_id === session.agent_group_id &&
      current.thread_id === session.thread_id &&
      current.messaging_group_id === null,
    );
  }

  /** The live job of an errand from a group that may use the browser. */
  async jobForSession(session: Session, create = true): Promise<BrowserJob | undefined> {
    if (!(await this.isEligibleBrowserSession(session))) return undefined;
    if (session.thread_id && (await this.db.hasTable('gws_ea_browser_errands'))) {
      const errand = await this.db.get<ErrandSummaryRow>(
        'SELECT id, thread_id, browser_session_id, source_agent_group_id, controller, latest_facts_json, created_at, updated_at FROM gws_ea_browser_errands WHERE thread_id = ?',
        session.thread_id,
      );
      if (errand) {
        if (!(await hasBrowserAccess(errand.source_agent_group_id))) return undefined;
        if (errand.controller === 'cancelled' || errand.controller === 'completed') return undefined;
        if (errand.browser_session_id !== null && errand.browser_session_id !== session.id) return undefined;
        return { ...toBrowserJob(errand), browser_session_id: session.id };
      }
    }
    return (await hasBrowserAccess(errandSource(session.thread_id)))
      ? this.errandJobForEligibleSession(session, create)
      : undefined;
  }

  async errandJob(session: Session, create = true): Promise<BrowserJob | undefined> {
    if (!(await this.isEligibleBrowserSession(session))) return undefined;
    return this.errandJobForEligibleSession(session, create);
  }

  private async errandJobForEligibleSession(session: Session, create: boolean): Promise<BrowserJob | undefined> {
    const thread = session.thread_id;
    const source = errandSource(thread);
    if (thread === null || source === undefined) return undefined;
    if (create && (await this.db.hasTable('gws_ea_browser_errands'))) {
      const now = new Date().toISOString();
      await this.db.run(
        `INSERT INTO gws_ea_browser_errands (
           id, thread_id, browser_session_id, source_agent_group_id, matter_id,
           title, goal, identity_context, mandate_json, mandate_revision,
           controller, control_epoch, created_at, updated_at
         ) VALUES (?, ?, ?, ?, NULL, ?, ?, 'assistant', ?, 1, 'agent', 1, ?, ?)
         ON CONFLICT(thread_id) DO NOTHING`,
        thread,
        thread,
        session.id,
        source,
        'Browser errand',
        'Complete browser errand',
        JSON.stringify({ spend: { mode: 'confirm_all' }, effects: ['navigate', 'fill', 'choose'] }),
        now,
        now,
      );
    }
    const row = (await this.db.hasTable('gws_ea_browser_errands'))
      ? await this.db.get<ErrandSummaryRow>(
          'SELECT id, thread_id, browser_session_id, source_agent_group_id, controller, latest_facts_json, created_at, updated_at FROM gws_ea_browser_errands WHERE thread_id = ?',
          thread,
        )
      : undefined;
    if (!row || row.controller === 'cancelled' || row.controller === 'completed') return undefined;
    if (row.browser_session_id !== null && row.browser_session_id !== session.id) return undefined;
    return { ...toBrowserJob(row), browser_session_id: session.id };
  }

  async accept(
    job: BrowserJob,
    session: Session,
    requestId: string,
    action: string,
    payload: Record<string, unknown>,
    budgetMs: number,
    controlEpoch?: number,
  ): Promise<boolean> {
    return this.db.transaction(async () => {
      const current = await this.getJob(job.id);
      if (!current || current.cancelled || current.cancel_requested) throw new Error('Browser job is cancelled');
      const at = new Date().toISOString();
      const result =
        controlEpoch === undefined
          ? await this.db.run(
              `INSERT INTO gws_ea_browser_requests(id,job_id,session_id,request_id,action,payload_json,budget_ms,accepted_at)
               VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(session_id,request_id) DO NOTHING`,
              browserRequestId(session.id, requestId),
              job.id,
              session.id,
              requestId,
              action,
              JSON.stringify(payload),
              budgetMs,
              at,
            )
          : await this.db.run(
              `INSERT INTO gws_ea_browser_requests(id,job_id,session_id,request_id,action,payload_json,budget_ms,control_epoch,accepted_at)
               VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(session_id,request_id) DO NOTHING`,
              browserRequestId(session.id, requestId),
              job.id,
              session.id,
              requestId,
              action,
              JSON.stringify(payload),
              budgetMs,
              controlEpoch,
              at,
            );
      if (result.changes) {
        await this.db.run('UPDATE gws_ea_browser_errands SET updated_at = ? WHERE id = ?', at, job.id);
      }
      return result.changes > 0;
    });
  }

  request(id: string): Promise<BrowserRequest | undefined> {
    return this.db.get<BrowserRequest>('SELECT * FROM gws_ea_browser_requests WHERE id = ?', id);
  }

  pending(jobId?: string): Promise<BrowserRequest[]> {
    return jobId === undefined
      ? this.db.all<BrowserRequest>(
          'SELECT * FROM gws_ea_browser_requests WHERE answered_at IS NULL ORDER BY accepted_at,id',
        )
      : this.db.all<BrowserRequest>(
          'SELECT * FROM gws_ea_browser_requests WHERE job_id = ? AND answered_at IS NULL ORDER BY accepted_at,id',
          jobId,
        );
  }

  nextPending(jobId: string): Promise<BrowserRequest | undefined> {
    return this.db.get<BrowserRequest>(
      'SELECT * FROM gws_ea_browser_requests WHERE job_id = ? AND answered_at IS NULL ORDER BY accepted_at,id LIMIT 1',
      jobId,
    );
  }

  async hasPending(jobId: string): Promise<boolean> {
    return Boolean(
      await this.db.get<{ present: number }>(
        'SELECT 1 AS present FROM gws_ea_browser_requests WHERE job_id = ? AND answered_at IS NULL LIMIT 1',
        jobId,
      ),
    );
  }

  async start(id: string): Promise<BrowserRequest | undefined> {
    const changed = await this.db.run(
      'UPDATE gws_ea_browser_requests SET started_at = ? WHERE id = ? AND started_at IS NULL AND answered_at IS NULL',
      new Date().toISOString(),
      id,
    );
    return changed.changes ? this.request(id) : undefined;
  }

  async answer(id: string, frame: ResponseFrame, answeredAt: string): Promise<void> {
    await this.db.run(
      'UPDATE gws_ea_browser_requests SET answered_at = ?, answer_json = ? WHERE id = ? AND answered_at IS NULL',
      answeredAt,
      JSON.stringify(frame),
      id,
    );
  }

  undelivered(jobId?: string): Promise<BrowserRequest[]> {
    return jobId === undefined
      ? this.db.all<BrowserRequest>(
          'SELECT * FROM gws_ea_browser_requests WHERE answer_json IS NOT NULL AND delivered_at IS NULL ORDER BY answered_at,id',
        )
      : this.db.all<BrowserRequest>(
          'SELECT * FROM gws_ea_browser_requests WHERE job_id = ? AND answer_json IS NOT NULL AND delivered_at IS NULL ORDER BY answered_at,id',
          jobId,
        );
  }

  async delivered(id: string): Promise<void> {
    await this.db.run(
      'UPDATE gws_ea_browser_requests SET delivered_at = ? WHERE id = ? AND delivered_at IS NULL',
      new Date().toISOString(),
      id,
    );
  }
}
