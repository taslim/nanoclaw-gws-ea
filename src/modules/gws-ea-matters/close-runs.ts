import { isContainerRunning } from '../../container-runner.js';
import { getDb } from '../../db/connection.js';
import type { ModuleMigration } from '../../db/migrations/index.js';
import { updateSession } from '../../db/sessions.js';

/**
 * One row per evening close, in a session of its own: pending until its
 * verdict opens it, open until main marks it done or it fails. A completed
 * close's ledger coverage is where the next day ledger starts.
 */
export const closeRunsMigration: ModuleMigration = {
  version: 1,
  name: 'module:gws-ea-close:completion-evidence',
  async up(db) {
    await db.exec(`CREATE TABLE gws_ea_close_runs (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, scheduled_at TEXT NOT NULL,
      zone TEXT NOT NULL, timeline_version TEXT NOT NULL, weekly_day TEXT,
      state TEXT NOT NULL CHECK (state IN ('pending','open','completed','failed')),
      started_at TEXT,
      ledger_through_at TEXT, ledger_writes_json TEXT, ledger_inbound_json TEXT,
      CHECK (state <> 'completed' OR ledger_through_at IS NOT NULL)
    )`);
  },
};
export type CloseReportDisposition = 'quiet' | 'for-morning' | 'notify';

export const closeReportDurabilityMigration: ModuleMigration = {
  version: 1,
  name: 'module:gws-ea-close:report-durability',
  async up(db) {
    await db.exec(`
      ALTER TABLE gws_ea_close_runs ADD COLUMN report_text TEXT;
      ALTER TABLE gws_ea_close_runs ADD COLUMN report_disposition TEXT CHECK (report_disposition IS NULL OR report_disposition IN ('quiet','for-morning','notify'));
      ALTER TABLE gws_ea_close_runs ADD COLUMN completed_at TEXT;
      ALTER TABLE gws_ea_close_runs ADD COLUMN morning_surfaced_day TEXT;
    `);
  },
};
export interface CloseRun {
  readonly id: string;
  readonly session_id: string;
  readonly scheduled_at: string;
  readonly zone: string;
  readonly timeline_version: string;
  readonly weekly_day: string | null;
  readonly state: 'pending' | 'open' | 'completed' | 'failed';
  readonly started_at: string | null;
  readonly ledger_through_at: string | null;
  readonly ledger_writes_json: string | null;
  readonly ledger_inbound_json: string | null;
  readonly report_text: string | null;
  readonly report_disposition: CloseReportDisposition | null;
  readonly completed_at: string | null;
  readonly morning_surfaced_day: string | null;
}
export interface ConsumedCalendarWrite {
  readonly requestId: string;
  readonly updatedAt: string;
}
export interface CloseLedgerCoverage {
  readonly through: string;
  readonly writes: readonly ConsumedCalendarWrite[];
  /** Each main session's highest inbound `seq` the ledger read. */
  readonly inbound: Readonly<Record<string, number>>;
}
function instant(value: string): string {
  if (!Number.isFinite(Date.parse(value))) throw new Error('Close evidence needs a valid instant.');
  return new Date(value).toISOString();
}
export async function getCloseRun(id: string, sessionId: string): Promise<CloseRun | undefined> {
  return getDb().get<CloseRun>('SELECT * FROM gws_ea_close_runs WHERE id=? AND session_id=?', id, sessionId);
}
/** A pending close opens once; opening it again leaves its start as it was. */
export async function beginCloseRun(id: string, sessionId: string): Promise<CloseRun> {
  await getDb().run(
    "UPDATE gws_ea_close_runs SET state='open',started_at=? WHERE id=? AND session_id=? AND state='pending'",
    new Date().toISOString(),
    id,
    sessionId,
  );
  const run = await getCloseRun(id, sessionId);
  if (!run) throw new Error('This session has no evening close.');
  return run;
}
export async function getOpenCloseRun(sessionId: string): Promise<CloseRun | undefined> {
  return getDb().get<CloseRun>("SELECT * FROM gws_ea_close_runs WHERE session_id=? AND state='open'", sessionId);
}
export async function lastCompletedClose(): Promise<CloseRun | undefined> {
  return getDb().get<CloseRun>(
    "SELECT * FROM gws_ea_close_runs WHERE state='completed' ORDER BY ledger_through_at DESC,id DESC LIMIT 1",
  );
}
export async function recordCloseLedger(
  runId: string,
  sessionId: string,
  coverage: CloseLedgerCoverage,
): Promise<void> {
  const result = await getDb().run(
    "UPDATE gws_ea_close_runs SET ledger_through_at=?,ledger_writes_json=?,ledger_inbound_json=? WHERE id=? AND session_id=? AND state='open'",
    instant(coverage.through),
    JSON.stringify(coverage.writes),
    JSON.stringify(coverage.inbound),
    runId,
    sessionId,
  );
  if (!result.changes) throw new Error('Only the open close run in this session may capture its ledger.');
}
export interface ClaimedCloseReport {
  readonly reportText: string;
  readonly disposition: CloseReportDisposition;
  /** True when a prior attempt already claimed the report for this open run. */
  readonly alreadyClaimed: boolean;
}

/**
 * Claims the report text and disposition on an open close run before the note
 * crosses into main's mailbox. A retry keeps the first claimed report.
 */
export async function claimCloseReport(
  runId: string,
  sessionId: string,
  reportText: string,
  disposition: CloseReportDisposition,
): Promise<ClaimedCloseReport> {
  return getDb().transaction(async () => {
    const run = await getOpenCloseRun(sessionId);
    if (!run || run.id !== runId) throw new Error('Only the open close run in this session may be marked done.');
    if (run.ledger_through_at === null || run.ledger_writes_json === null)
      throw new Error('Read the day ledger before marking this close done.');
    if (run.report_text !== null && run.report_disposition !== null) {
      return { reportText: run.report_text, disposition: run.report_disposition, alreadyClaimed: true };
    }
    await getDb().run(
      "UPDATE gws_ea_close_runs SET report_text=?,report_disposition=? WHERE id=? AND session_id=? AND state='open'",
      reportText,
      disposition,
      runId,
      sessionId,
    );
    return { reportText, disposition, alreadyClaimed: false };
  });
}

/** Clears a newly claimed report when a pre-existing mailbox note already stood for this run. */
export async function clearUnwrittenCloseReport(runId: string, sessionId: string): Promise<void> {
  await getDb().run(
    "UPDATE gws_ea_close_runs SET report_text=NULL,report_disposition='quiet' WHERE id=? AND session_id=? AND state='open'",
    runId,
    sessionId,
  );
}

export async function completeCloseRun(runId: string, sessionId: string): Promise<CloseRun> {
  return getDb().transaction(async () => {
    const run = await getOpenCloseRun(sessionId);
    if (!run || run.id !== runId) throw new Error('Only the open close run in this session may be marked done.');
    if (run.ledger_through_at === null || run.ledger_writes_json === null)
      throw new Error('Read the day ledger before marking this close done.');
    const writes = JSON.parse(run.ledger_writes_json) as ConsumedCalendarWrite[];
    const completedAt = new Date().toISOString();
    await getDb().run(
      "UPDATE gws_ea_close_runs SET state='completed',completed_at=? WHERE id=? AND state='open'",
      completedAt,
      runId,
    );
    for (const write of writes)
      await getDb().run(
        "DELETE FROM gws_ea_calendar_write_log WHERE request_id=? AND updated_at=? AND state='applied'",
        write.requestId,
        write.updatedAt,
      );
    return { ...run, state: 'completed', completed_at: completedAt };
  });
}

/** Completed close runs marked for morning that have not yet been claimed by a morning decision. */
export async function pendingMorningCloseRuns(): Promise<CloseRun[]> {
  return getDb().all<CloseRun>(
    `SELECT * FROM gws_ea_close_runs
      WHERE state='completed'
        AND report_disposition='for-morning'
        AND report_text IS NOT NULL
        AND morning_surfaced_day IS NULL
      ORDER BY COALESCE(completed_at, ledger_through_at) ASC, id ASC`,
  );
}

/** Close runs claimed for a specific local morning date. */
export async function surfacedMorningCloseRuns(day: string): Promise<CloseRun[]> {
  return getDb().all<CloseRun>(
    `SELECT * FROM gws_ea_close_runs
      WHERE state='completed'
        AND report_disposition='for-morning'
        AND report_text IS NOT NULL
        AND morning_surfaced_day=?
      ORDER BY COALESCE(completed_at, ledger_through_at) ASC, id ASC`,
    day,
  );
}

/** Forget hook: clears stored close-report prose while keeping ledger coverage intact. */
export async function clearCloseReports(): Promise<void> {
  if (!(await getDb().hasTable('gws_ea_close_runs'))) return;
  await getDb().run('UPDATE gws_ea_close_runs SET report_text=NULL WHERE report_text IS NOT NULL');
}
/**
 * `startedAt` is when a close that never opened counts as having run: one
 * claimed and lost still spaces the next close twelve hours on, while one
 * replaced before it ran does not.
 */
export async function failCloseRun(runId: string, startedAt: string | null = null): Promise<void> {
  await getDb().transaction(async () => {
    const run = await getDb().get<CloseRun>(
      "SELECT * FROM gws_ea_close_runs WHERE id=? AND state IN ('pending','open')",
      runId,
    );
    if (!run) return;
    await getDb().run(
      "UPDATE gws_ea_close_runs SET state='failed',started_at=COALESCE(started_at,?) WHERE id=?",
      startedAt,
      runId,
    );
  });
}
/**
 * A finished close's session closes once its container has stopped, so
 * nothing it still holds is delivered. Until then it stays active, where
 * core's idle ceiling still stops a container left running.
 */
export async function closeFinishedCloseSessions(): Promise<void> {
  const sessions = await getDb().all<{ session_id: string }>(
    `SELECT r.session_id FROM gws_ea_close_runs r JOIN sessions s ON s.id=r.session_id
      WHERE r.state IN ('completed','failed') AND s.status='active'`,
  );
  for (const { session_id } of sessions)
    if (!isContainerRunning(session_id)) await updateSession(session_id, { status: 'closed' });
}
