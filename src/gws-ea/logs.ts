/**
 * The `logs` command. Its default view holds nothing anyone wrote. The raw host logs and conversations can, so they
 * open only for the operator's own assistant and for one that has no principal yet. Any other assistant's principal can
 * agree to show one conversation.
 */
import { existsSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { isErrno } from '../community-portal/errors.js';
import { SESSION_REFERENCE } from '../diagnostics/record.js';
import { formatLocalStamp, parseZonedToUtc } from '../timezone.js';
import { chosenAssistantId } from './alerts/config.js';
import type { CommandOptions } from './command-parser.js';
import { readProvisionJournal } from './journal.js';
import {
  catalogOf,
  entryLine,
  followRecord,
  localTimezone,
  readLog,
  type LogEntry,
  type LogQuery,
} from './log-entries.js';
import type { ControlPlanePaths } from './paths.js';
import { buildToolEnvironment, type SanitizedCommand } from './process.js';
import { readCurrent } from './release-layout.js';
import { managedResult, resultJson } from './result.js';
import { hostLogFiles } from './service.js';
import type { ShareWindow } from './share-contract.js';
import { conversationLines, shareAnswer, type ShareAnswer } from './shared-conversation.js';
import { GwsEaError } from './types.js';
import { centralDatabaseFile, hasTable, openWithoutSideFiles } from './verify.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const UNIT_MS = { m: 60_000, h: 60 * 60_000, d: DAY_MS } as const;
const FOLLOW_MS = 1_000;

export function invalidArgument(message: string): GwsEaError {
  return new GwsEaError('invalid_arguments', message);
}

/** A date and time as an option gives it, local unless it names its offset. */
export function writtenTime(value: string, timezone: string): Date | undefined {
  const written = /^(\d{4}-\d{2}-\d{2})(T\d{2}:\d{2}(?::\d{2}(?:\.\d{3})?)?(?:Z|[+-]\d{2}:\d{2})?)?$/u.exec(value);
  const at = written ? parseZonedToUtc(`${written[1]}${written[2] ?? 'T00:00'}`, timezone) : undefined;
  return at === undefined || Number.isNaN(at.getTime()) ? undefined : at;
}

/** A span back from now (`30m`, `6h`, `2d`), or a date and time, local unless it names its offset. */
export function parseTime(option: string, value: string, now: Date, timezone: string): Date {
  const span = /^(\d{1,4})([mhd])$/u.exec(value);
  if (span) return new Date(now.getTime() - Number(span[1]) * UNIT_MS[span[2] as keyof typeof UNIT_MS]);
  const at = writtenTime(value, timezone);
  if (!at) throw invalidArgument(`--${option} takes a span such as 6h or 2d, or a time such as 2026-12-18T09:30.`);
  return at;
}

export function sessionReference(value: string): string {
  if (!SESSION_REFERENCE.test(value)) {
    throw invalidArgument(
      '--session takes a session reference as an alert or log entry gives it, such as sess-1766000000000-ab12cd.',
    );
  }
  return value;
}

function entryJson(entry: LogEntry): Record<string, unknown> {
  const { time, kind, ...facts } = entry;
  return {
    time,
    kind,
    ...Object.fromEntries(
      Object.entries(facts).map(([name, value]) => [
        name.replace(/[A-Z]/gu, (letter) => `_${letter.toLowerCase()}`),
        value,
      ]),
    ),
  };
}

/** Fails closed: an assistant whose principal cannot be looked up is treated as having one. */
async function hasPrincipal(paths: ControlPlanePaths, instanceId: string): Promise<boolean> {
  const file = centralDatabaseFile(paths.instanceLayout(instanceId).state);
  /* eslint-disable no-catch-all/no-catch-all -- any failure to look must keep the raw logs closed */
  try {
    // A rollback sets the state aside before it restores the snapshot, and the raw logs stay where they are.
    if (!existsSync(file)) return (await readProvisionJournal(paths, instanceId)).steps.bind_principal !== undefined;
    const db = openWithoutSideFiles(file);
    try {
      return (
        hasTable(db, 'gws_ea_principal_users') &&
        db.prepare('SELECT 1 FROM gws_ea_principal_users LIMIT 1').get() !== undefined
      );
    } finally {
      db.close();
    }
  } catch {
    return true;
  }
  /* eslint-enable no-catch-all/no-catch-all */
}

export async function rawContentIsOperators(paths: ControlPlanePaths, instanceId: string): Promise<boolean> {
  return (await chosenAssistantId(paths)) === instanceId || !(await hasPrincipal(paths, instanceId));
}

async function assertLogFile(file: string, name: string): Promise<void> {
  let isFile: boolean;
  try {
    isFile = (await lstat(file)).isFile();
  } catch (error) {
    if (!isErrno(error, 'ENOENT') && !isErrno(error, 'ENOTDIR')) throw error;
    throw new GwsEaError('log_missing', `The ${name} ${file} does not exist yet.`);
  }
  if (!isFile) throw new GwsEaError('unsafe_log', `The ${name} ${file} is not a regular file.`);
}

function shareCommand(instanceId: string, session = '<reference>'): string {
  return `gws-ea logs share --id ${instanceId} --session ${session} --from <time> --to <time>`;
}

/** Hands the process to `cat` or `tail -f`, so the log streams exactly as the file holds it. */
async function rawHostLog(
  context: LogsContext,
  instanceId: string,
  options: CommandOptions,
): Promise<SanitizedCommand> {
  for (const option of ['since', 'json'] as const) {
    if (options[option]) throw invalidArgument(`--raw streams the host's own log file and does not take --${option}.`);
  }
  if (!(await rawContentIsOperators(context.paths, instanceId))) {
    throw new GwsEaError(
      'principal_agreement_required',
      `The raw logs can hold what this assistant's principal and their contacts wrote. Ask the principal to share one conversation with ${shareCommand(instanceId)}.`,
    );
  }
  const logs = hostLogFiles(context.paths.instanceRoot(instanceId));
  const file = options.errors ? logs.errors : logs.output;
  await assertLogFile(file, options.errors ? 'host error log' : 'host log');
  return {
    command: options.follow ? 'tail' : 'cat',
    args: options.follow ? ['-f', file] : [file],
    cwd: path.dirname(file),
    env: buildToolEnvironment(context.environment),
  };
}

function notShared(
  instanceId: string,
  session: string,
  answer: Exclude<ShareAnswer, { state: 'granted' }>,
): GwsEaError {
  const ask = `Ask with ${shareCommand(instanceId, session)}.`;
  switch (answer.state) {
    case 'none':
      return new GwsEaError(
        'principal_agreement_required',
        `This assistant's principal has not agreed to share this conversation. ${ask}`,
      );
    case 'asked':
      return new GwsEaError('principal_agreement_required', 'The principal has not answered the request yet.');
    case 'declined':
      return new GwsEaError('principal_declined', 'The principal declined to share this conversation.');
    case 'expired':
      return new GwsEaError(
        'principal_agreement_required',
        `The principal did not answer the last request in time. ${ask}`,
      );
    case 'ended':
      return new GwsEaError(
        'principal_agreement_required',
        `The principal's agreement to share this conversation has ended. ${ask}`,
      );
  }
}

/** Printed and never saved, with the principal's agreement checked each time. */
async function rawConversation(
  context: LogsContext,
  instanceId: string,
  session: string,
  options: CommandOptions,
): Promise<void> {
  for (const option of ['errors', 'follow', 'json'] as const) {
    if (options[option])
      throw invalidArgument(`--raw --session prints one conversation and does not take --${option}.`);
  }
  const layout = context.paths.instanceLayout(instanceId);
  const timezone = localTimezone();
  const now = new Date();
  const since =
    options.since === undefined ? undefined : parseTime('since', options.since, now, timezone).toISOString();
  let windows: readonly ShareWindow[];
  if (await rawContentIsOperators(context.paths, instanceId)) {
    windows = [{ from: since ?? new Date(now.getTime() - DAY_MS).toISOString(), to: now.toISOString() }];
  } else {
    const answer = shareAnswer(layout, session, now);
    if (answer.state !== 'granted') throw notShared(instanceId, session, answer);
    windows = answer.windows
      .map(({ from, to }) => ({ from: since !== undefined && since > from ? since : from, to }))
      .filter(({ from, to }) => from <= to);
  }
  const lines = await conversationLines(layout, session, windows, timezone);
  for (const { from, to } of windows) {
    const [start, end] = [from, to].map((time) => formatLocalStamp(new Date(time), timezone));
    context.errorOutput(`${session} from ${start} to ${end} (${timezone}):`);
  }
  if (lines.length === 0) context.errorOutput('Nothing was said or done then.');
  for (const line of lines) context.output(line);
}

export interface LogsContext {
  readonly paths: ControlPlanePaths;
  readonly output: (line: string) => void;
  readonly errorOutput: (line: string) => void;
  readonly environment: NodeJS.ProcessEnv;
}

export async function runLogsCommand(
  context: LogsContext,
  instanceId: string,
  options: CommandOptions,
): Promise<{ readonly exitCode: number } | { readonly replaceWith: SanitizedCommand }> {
  if (options.raw && options.session !== undefined) {
    await rawConversation(context, instanceId, sessionReference(options.session), options);
    return { exitCode: 0 };
  }
  if (options.raw) return { replaceWith: await rawHostLog(context, instanceId, options) };
  const json = options.json === 'true';
  const follow = options.follow === 'true';
  if (follow && json) throw invalidArgument('--follow prints entries as they come and does not take --json.');
  if (follow && options.session)
    throw invalidArgument('--follow shows the whole assistant and does not take --session.');
  const layout = context.paths.instanceLayout(instanceId);
  const catalog = await catalogOf(layout);
  if (catalog === undefined) {
    const deployed = (await readCurrent(layout)) !== undefined;
    throw new GwsEaError(
      'log_unavailable',
      deployed
        ? `This assistant's release keeps no content-free log yet. Update it with gws-ea update --id ${instanceId}.`
        : 'This assistant has no release that keeps a content-free log.',
    );
  }
  const timezone = localTimezone();
  const now = new Date();
  const session = options.session === undefined ? undefined : sessionReference(options.session);
  const query: LogQuery = {
    // One session is a short story; a whole assistant's month is not.
    since: options.since
      ? parseTime('since', options.since, now, timezone)
      : new Date(session === undefined ? now.getTime() - DAY_MS : 0),
    ...(session !== undefined && { session }),
    problemsOnly: options.errors === 'true',
  };
  const read = await readLog(layout, catalog, query);
  if (json) {
    const data = {
      instance_id: instanceId,
      since: query.since.toISOString(),
      unreadable_calls: read.toolLog.state === 'read' ? read.toolLog.unreadable : 0,
      ...(session !== undefined && { tool_log: read.toolLog.state === 'read' }),
      entries: read.entries.map(entryJson),
    };
    context.output(resultJson(managedResult('logs', { outcome: 'succeeded', changed: false, data })));
    return { exitCode: 0 };
  }
  const from = session !== undefined && !options.since ? '' : ` since ${formatLocalStamp(query.since, timezone)}`;
  context.errorOutput(
    read.entries.length === 0 ? `Nothing recorded${from} (${timezone}).` : `Recorded${from}, times in ${timezone}:`,
  );
  for (const entry of read.entries) context.output(entryLine(entry, timezone));
  if (read.toolLog.state === 'none') {
    context.errorOutput(
      'This session has no tool log: its agent made no calls, or runs on a provider that keeps none.',
    );
  } else if (read.toolLog.state === 'read' && read.toolLog.unreadable > 0) {
    context.errorOutput(`${read.toolLog.unreadable} lines of the session's tool log are not tool calls.`);
  }
  if (follow) {
    await followRecord(
      layout,
      read.next,
      query,
      (record) => context.output(entryLine(record, timezone)),
      async () => {
        await delay(FOLLOW_MS);
        return true;
      },
    );
  }
  return { exitCode: 0 };
}
