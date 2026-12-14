import { createHash } from 'node:crypto';

import type { ResponseFrame } from '../../cli/frame.js';
import { getDb } from '../../db/connection.js';
import type { DbDriver } from '../../db/driver.js';
import type { Session } from '../../types.js';
import { getBrowserAgentGroupId } from '../gws-ea-profile/db.js';
import { errandSource, hasBrowserAccess } from './access.js';
import type { PurchaseBounds } from './fingerprint.js';
import { ACTIVE_PAYMENT_INTENT_STATES_SQL } from './payment-intent-store.js';

export interface BrowserJob {
  id: string;
  thread_id: string;
  browser_session_id: string;
  source_agent_group_id: string;
  cancelled: number;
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

export function browserRequestId(sessionId: string, requestId: string): string {
  return `browser-${createHash('sha256').update(`${sessionId}\0${requestId}`).digest('hex')}`;
}

/** May join the purchase authority transaction. The caller commits before pressing. */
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

  getJob(id: string): Promise<BrowserJob | undefined> {
    return this.db.get<BrowserJob>('SELECT * FROM gws_ea_browser_jobs WHERE id = ?', id);
  }

  async hasCheckoutPageHold(jobId: string): Promise<boolean> {
    if (
      await this.db.get<{ present: number }>(
        `SELECT 1 AS present FROM gws_ea_browser_purchase_cards WHERE job_id = ? AND status = 'open'
       UNION ALL SELECT 1 AS present FROM gws_ea_browser_authorities
       WHERE job_id = ? AND kind = 'checkout' AND state IN ('live','committing') LIMIT 1`,
        jobId,
        jobId,
      )
    )
      return true;
    if (await this.db.hasTable('gws_ea_browser_payment_intents')) {
      return Boolean(
        await this.db.get<{ present: number }>(
          `SELECT 1 AS present FROM gws_ea_browser_payment_intents
           WHERE job_id = ? AND state IN (${ACTIVE_PAYMENT_INTENT_STATES_SQL})
           LIMIT 1`,
          jobId,
        ),
      );
    }
    return false;
  }

  /** Keeps a job's page alive during an active takeover and its post-handback or post-expiry wake grace. */
  async hasTakeoverPageHold(jobId: string, now = new Date()): Promise<boolean> {
    if (!(await this.db.hasTable('gws_ea_browser_challenge_stops'))) return false;
    return Boolean(
      await this.db.get<{ present: number }>(
        `SELECT 1 AS present
         FROM gws_ea_browser_challenge_stops s
         JOIN gws_ea_browser_jobs j ON j.id = s.job_id
         WHERE s.job_id = ?
           AND j.cancelled = 0
           AND (
             s.status = 'active'
             OR (s.status IN ('handed_back', 'expired') AND s.grace_until IS NOT NULL AND s.grace_until > ?)
           )
         LIMIT 1`,
        jobId,
        now.toISOString(),
      ),
    );
  }

  /** The delegator's recorded reservation scope; it grants no financial authority. */
  async reservationBounds(jobId: string): Promise<PurchaseBounds['reservation']> {
    const row = await this.db.get<{ bounds_json: string }>(
      'SELECT bounds_json FROM gws_ea_browser_reservation_bounds WHERE job_id = ?',
      jobId,
    );
    return row ? (JSON.parse(row.bounds_json) as NonNullable<PurchaseBounds['reservation']>) : undefined;
  }

  /** The live job of an errand from a group that may use the browser; its row is created on first use. */
  async jobForSession(session: Session, create = true): Promise<BrowserJob | undefined> {
    if (session.thread_id && (await this.db.hasTable('gws_ea_browser_errands'))) {
      const errand = await this.db.get<{
        id: string;
        thread_id: string;
        browser_session_id: string | null;
        source_agent_group_id: string;
        controller: string;
        created_at: string;
        updated_at: string;
      }>('SELECT * FROM gws_ea_browser_errands WHERE thread_id = ?', session.thread_id);
      if (errand) {
        if (!(await hasBrowserAccess(errand.source_agent_group_id))) return undefined;
        if (errand.controller === 'cancelled' || errand.controller === 'completed') return undefined;
        if (errand.browser_session_id !== null && errand.browser_session_id !== session.id) return undefined;
        return {
          id: errand.id,
          thread_id: errand.thread_id,
          browser_session_id: session.id,
          source_agent_group_id: errand.source_agent_group_id,
          cancelled: 0,
          created_at: errand.created_at,
          updated_at: errand.updated_at,
        };
      }
    }
    return (await hasBrowserAccess(errandSource(session.thread_id))) ? this.errandJob(session, create) : undefined;
  }

  /**
   * The live job of a browser errand, whichever group opened it: the host
   * cancels the errands of a group whose access ended through this.
   */
  async errandJob(session: Session, create = true): Promise<BrowserJob | undefined> {
    const thread = session.thread_id;
    const source = errandSource(thread);
    if (
      thread === null ||
      source === undefined ||
      session.agent_group_id !== (await getBrowserAgentGroupId()) ||
      session.status !== 'active' ||
      session.messaging_group_id !== null
    )
      return undefined;
    const current = await this.db.get<Session>('SELECT * FROM sessions WHERE id = ?', session.id);
    if (
      !current ||
      current.status !== 'active' ||
      current.agent_group_id !== session.agent_group_id ||
      current.thread_id !== thread ||
      current.messaging_group_id !== null
    )
      return undefined;
    if (create) {
      const now = new Date().toISOString();
      if (await this.db.hasTable('gws_ea_browser_errands')) {
        await this.db.run(
          `INSERT INTO gws_ea_browser_errands (
             id, thread_id, browser_session_id, source_agent_group_id, matter_id,
             title, goal, identity_context, mandate_json, mandate_revision,
             controller, control_epoch, created_at, updated_at
           ) VALUES (?, ?, ?, ?, NULL, ?, ?, 'principal', ?, 1, 'agent', 1, ?, ?)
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
      await this.db.run(
        `INSERT INTO gws_ea_browser_jobs(id,thread_id,browser_session_id,source_agent_group_id,created_at,updated_at)
         VALUES(?,?,?,?,?,?) ON CONFLICT(thread_id) DO NOTHING`,
        thread,
        thread,
        session.id,
        source,
        now,
        now,
      );
    }
    const job = await this.getJob(thread);
    return job?.browser_session_id === session.id && job.cancelled === 0 ? job : undefined;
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
      if (!current || current.cancelled) throw new Error('Browser job is cancelled');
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
      if (result.changes) await this.db.run('UPDATE gws_ea_browser_jobs SET updated_at = ? WHERE id = ?', at, job.id);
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
