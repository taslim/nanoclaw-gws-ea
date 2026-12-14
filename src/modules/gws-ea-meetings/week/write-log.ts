import { getDb } from '../../../db/connection.js';
import { registerPersonForgetHook } from '../../gws-ea-people/db.js';
import type { DetailedEvent, EventWrite, NewEvent } from '../calendar-api.js';

/** What a "this and following" change saved before its first write, so a replay finishes it. */
export interface CalendarSplitPlan {
  readonly masterId: string;
  readonly master: DetailedEvent;
  readonly trim: readonly string[];
  readonly followingId: string;
  readonly following: NewEvent | null;
}
export interface CalendarWriteInput {
  readonly requestId: string;
  readonly calendarId: string;
  readonly eventId: string;
  readonly action: 'create_event' | 'change_event' | 'cancel_event' | 'change_guests' | 'respond_to_event';
  readonly request: Readonly<Record<string, unknown>>;
  readonly before: DetailedEvent | null;
  readonly plan?: { readonly patch: EventWrite; readonly split: CalendarSplitPlan };
  readonly affectedStart: string;
  readonly affectedEnd: string;
  readonly refreshScope?: 'event' | 'series';
}
export interface CalendarWrite extends CalendarWriteInput {
  readonly refreshScope: 'event' | 'series';
  readonly state: 'pending' | 'applied';
  readonly outcome: string | null;
  readonly findingsChecked: boolean;
}
interface Row {
  request_id: string;
  calendar_id: string;
  event_id: string;
  action: CalendarWriteInput['action'];
  request_json: string;
  plan_json: string | null;
  before_json: string | null;
  affected_start: string;
  affected_end: string;
  state: CalendarWrite['state'];
  outcome: string | null;
  findings_checked: number;
  refresh_scope: CalendarWrite['refreshScope'];
}
function parsed(row: Row): CalendarWrite {
  return {
    requestId: row.request_id,
    calendarId: row.calendar_id,
    eventId: row.event_id,
    action: row.action,
    request: JSON.parse(row.request_json) as Record<string, unknown>,
    ...(row.plan_json ? { plan: JSON.parse(row.plan_json) as NonNullable<CalendarWriteInput['plan']> } : {}),
    before: row.before_json === null ? null : (JSON.parse(row.before_json) as DetailedEvent),
    affectedStart: row.affected_start,
    affectedEnd: row.affected_end,
    refreshScope: row.refresh_scope,
    state: row.state,
    outcome: row.outcome,
    findingsChecked: row.findings_checked === 1,
  };
}
export async function getCalendarWrite(requestId: string): Promise<CalendarWrite | undefined> {
  const row = await getDb().get<Row>('SELECT * FROM gws_ea_calendar_write_log WHERE request_id = ?', requestId);
  return row ? parsed(row) : undefined;
}
/** A request id is the runner's, so a second begin under it is a replay and keeps the first record. */
export async function beginCalendarWrite(input: CalendarWriteInput): Promise<CalendarWrite> {
  await getDb().run(
    `INSERT INTO gws_ea_calendar_write_log
    (request_id,calendar_id,event_id,action,request_json,before_json,plan_json,affected_start,affected_end,refresh_scope,state,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,'pending',?) ON CONFLICT(request_id) DO NOTHING`,
    input.requestId,
    input.calendarId,
    input.eventId,
    input.action,
    JSON.stringify(input.request),
    input.before === null ? null : JSON.stringify(input.before),
    input.plan ? JSON.stringify(input.plan) : null,
    input.affectedStart,
    input.affectedEnd,
    input.refreshScope ?? 'event',
    new Date().toISOString(),
  );
  const write = await getCalendarWrite(input.requestId);
  if (!write) throw new Error('Calendar write receipt was not recorded');
  return write;
}
export async function markCalendarWriteApplied(requestId: string, outcome: string): Promise<void> {
  await getDb().run(
    "UPDATE gws_ea_calendar_write_log SET state='applied',outcome=?,updated_at=? WHERE request_id=?",
    outcome,
    new Date().toISOString(),
    requestId,
  );
}
export async function completeCalendarWriteFindings(requestId: string): Promise<void> {
  await getDb().run(
    'UPDATE gws_ea_calendar_write_log SET findings_checked=1,updated_at=? WHERE request_id=?',
    new Date().toISOString(),
    requestId,
  );
}
registerPersonForgetHook('gws-ea-meetings:calendar-write-log', async ({ id, handles }) => {
  const db = getDb();
  if (!(await db.hasTable('gws_ea_calendar_write_log'))) return;
  const tokens = [id, ...handles, ...handles.filter((h) => h.startsWith('email:')).map((h) => h.slice(6))].map((h) =>
    h.toLowerCase(),
  );
  // The forget hook runs inside the people transaction. Advance even for a same-millisecond edit
  // of an older receipt, or after the system clock moved back.
  const previous = await appliedWriteSummary();
  const updated = new Date(Math.max(Date.now(), previous.latest ? Date.parse(previous.latest) + 1 : 0)).toISOString();
  for (const row of await db.all<Row>('SELECT * FROM gws_ea_calendar_write_log')) {
    const text =
      `${row.request_json}\n${row.before_json ?? ''}\n${row.plan_json ?? ''}\n${row.outcome ?? ''}`.toLowerCase();
    if (tokens.some((token) => text.includes(token)))
      await db.run(
        "UPDATE gws_ea_calendar_write_log SET request_json='{}',before_json=NULL,plan_json=NULL,outcome=?,state='applied',findings_checked=1,updated_at=? WHERE request_id=?",
        'This request involved a forgotten person; its event was not changed again.',
        updated,
        row.request_id,
      );
  }
});

async function appliedWriteSummary() {
  const summary = await getDb().get<{ count: number; latest: string | null }>(
    "SELECT COUNT(*) AS count, MAX(updated_at) AS latest FROM gws_ea_calendar_write_log WHERE state='applied'",
  );
  if (!summary) throw new Error('Calendar write summary is unavailable');
  return summary;
}

export async function calendarWriteVersion(): Promise<string> {
  const { count, latest } = await appliedWriteSummary();
  return `${count}:${latest ?? ''}`;
}

export async function appliedCalendarWrites(): Promise<CalendarWrite[]> {
  return (
    await getDb().all<Row>(
      "SELECT * FROM gws_ea_calendar_write_log WHERE state='applied' ORDER BY updated_at,request_id",
    )
  ).map(parsed);
}
