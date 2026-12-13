import { afterEach, beforeEach, expect, it } from 'vitest';
import { closeDb, getDb, initTestDb, runMigrations } from '../../db/index.js';
import { calendarWriteLogMigration } from '../gws-ea-meetings/week/write-log-migration.js';
import { beginCalendarWrite, markCalendarWriteApplied } from '../gws-ea-meetings/week/write-log.js';
import {
  claimCloseReport,
  clearCloseReports,
  clearUnwrittenCloseReport,
  closeReportDurabilityMigration,
  closeRunsMigration,
  recordCloseLedger,
  completeCloseRun,
  failCloseRun,
  getCloseRun,
  getOpenCloseRun,
  lastCompletedClose,
  pendingMorningCloseRuns,
  surfacedMorningCloseRuns,
} from './close-runs.js';
import { openClose } from './testing/main-conversation.js';
beforeEach(async () => {
  await runMigrations(await initTestDb());
  await runMigrations(getDb(), [calendarWriteLogMigration, closeRunsMigration, closeReportDurabilityMigration]);
});
afterEach(closeDb);
async function write(id: string) {
  await beginCalendarWrite({
    requestId: id,
    calendarId: 'morgan@example.test',
    eventId: id,
    action: 'change_event',
    request: {},
    before: null,
    affectedStart: '2026-10-27T12:00:00Z',
    affectedEnd: '2026-10-27T13:00:00Z',
  });
  await markCalendarWriteApplied(id, 'Changed.');
  return (await getDb().get<{ updated_at: string }>(
    'SELECT updated_at FROM gws_ea_calendar_write_log WHERE request_id=?',
    id,
  ))!.updated_at;
}
it('advances only on the exact open run marker and only to its captured coverage', async () => {
  const version = await write('used');
  await openClose('close-one', 'close-session');
  expect(await getOpenCloseRun('close-session')).toMatchObject({ id: 'close-one', state: 'open' });
  await expect(completeCloseRun('close-one', 'close-session')).rejects.toThrow(/ledger/u);
  await recordCloseLedger('close-one', 'close-session', {
    through: '2026-10-27T21:00:00.000Z',
    writes: [{ requestId: 'used', updatedAt: version }],
    inbound: {},
  });
  await expect(completeCloseRun('close-one', 'other')).rejects.toThrow(/open/u);
  expect(await lastCompletedClose()).toBeUndefined();
  await completeCloseRun('close-one', 'close-session');
  expect(await lastCompletedClose()).toMatchObject({
    state: 'completed',
    ledger_through_at: '2026-10-27T21:00:00.000Z',
  });
  expect(await getDb().all('SELECT * FROM gws_ea_calendar_write_log')).toEqual([]);
  await expect(completeCloseRun('close-one', 'close-session')).rejects.toThrow(/open/u);
});
it('retains failed, unread and subsequently changed write evidence', async () => {
  const version = await write('changed');
  await write('unread');
  await openClose('failed', 'session');
  await recordCloseLedger('failed', 'session', {
    through: '2026-10-27T21:00:00.000Z',
    writes: [{ requestId: 'changed', updatedAt: version }],
    inbound: {},
  });
  await failCloseRun('failed');
  expect(await lastCompletedClose()).toBeUndefined();
  expect(await getDb().all('SELECT request_id FROM gws_ea_calendar_write_log')).toHaveLength(2);
  await openClose('next', 'next-session');
  await recordCloseLedger('next', 'next-session', {
    through: '2026-10-28T21:00:00.000Z',
    writes: [{ requestId: 'changed', updatedAt: version }],
    inbound: {},
  });
  await getDb().run(
    "UPDATE gws_ea_calendar_write_log SET updated_at='2026-10-28T21:01:00Z' WHERE request_id='changed'",
  );
  await completeCloseRun('next', 'next-session');
  expect(await getDb().all('SELECT request_id FROM gws_ea_calendar_write_log')).toHaveLength(2);
});

it('claims close report once per run, surfaces only for-morning runs, and clears prose on forget without losing ledger coverage', async () => {
  await openClose('close-morning', 'session-morning');
  await recordCloseLedger('close-morning', 'session-morning', {
    through: '2026-10-27T21:00:00.000Z',
    writes: [],
    inbound: {},
  });
  const first = await claimCloseReport(
    'close-morning',
    'session-morning',
    'Juno still needs confirmation.',
    'for-morning',
  );
  expect(first).toEqual({
    reportText: 'Juno still needs confirmation.',
    disposition: 'for-morning',
    alreadyClaimed: false,
  });
  const retry = await claimCloseReport('close-morning', 'session-morning', 'Different text.', 'notify');
  expect(retry).toEqual({
    reportText: 'Juno still needs confirmation.',
    disposition: 'for-morning',
    alreadyClaimed: true,
  });
  const completed = await completeCloseRun('close-morning', 'session-morning');
  expect(completed.completed_at).not.toBeNull();
  expect((await pendingMorningCloseRuns()).map((row) => row.id)).toEqual(['close-morning']);

  await getDb().run('UPDATE gws_ea_close_runs SET morning_surfaced_day=? WHERE id=?', '2026-10-28', 'close-morning');
  expect(await pendingMorningCloseRuns()).toEqual([]);
  expect((await surfacedMorningCloseRuns('2026-10-28')).map((row) => row.report_text)).toEqual([
    'Juno still needs confirmation.',
  ]);

  await clearCloseReports();
  expect(await surfacedMorningCloseRuns('2026-10-28')).toEqual([]);
  expect(await lastCompletedClose()).toMatchObject({
    id: 'close-morning',
    state: 'completed',
    ledger_through_at: '2026-10-27T21:00:00.000Z',
    report_text: null,
  });

  await openClose('close-legacy', 'session-legacy');
  await recordCloseLedger('close-legacy', 'session-legacy', {
    through: '2026-10-28T21:00:00.000Z',
    writes: [],
    inbound: {},
  });
  await claimCloseReport('close-legacy', 'session-legacy', 'Unwritten retry text.', 'for-morning');
  await clearUnwrittenCloseReport('close-legacy', 'session-legacy');
  expect(await getCloseRun('close-legacy', 'session-legacy')).toMatchObject({
    report_text: null,
    report_disposition: 'quiet',
  });
});
