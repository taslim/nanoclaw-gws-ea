/**
 * `rollback`, and the revert of an update that failed once its release
 * started. A rollback returns an assistant to its rollback point: the release
 * its last update left, and the snapshot that update took of the state as the
 * release left it. Its mode is decided while the assistant is fenced, from the
 * schema as it is then: when neither the central migrations nor the session
 * tables moved and no snapshot was requested, the assistant keeps its state.
 * The gateway version can independently require a OneCLI database restore.
 * The operator confirms one preview covering both decisions before either restore.
 *
 * Each phase is recorded as it completes, so a rollback cut short anywhere is
 * continued by the next `rollback --id`. One that fails goes back to the
 * release it left. The return stays resumable through restart. A release
 * that starts and fails verification closes the record for fix-forward.
 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, readlink, rename, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';

import { isErrno } from '../community-portal/errors.js';
import { writePrivate } from '../community-portal/private-file.js';
import { peopleForgetHandoffFile, writePeopleForgetHandoff } from '../modules/gws-ea-people/forget-handoff.js';
import { formatLocalTime } from '../timezone.js';
import { provideReleaseImage, readInstallCjkFonts } from './agent-image-release.js';
import { committedTree } from './checkout.js';
import {
  assistantImageDocker,
  cutoverOnecli,
  databaseGateway,
  fenceInstance,
  finishFollowUps,
  openCutoverHost,
  reconcileMainSkills,
  releaseFollowUps,
  releasePins,
  serveLeftRelease,
  startRelease,
  switchTo,
  verifyServingRelease,
  type CutoverDependencies,
  type CutoverHost,
} from './cutover.js';
import { runStep } from './events.js';
import { refuseTurnedOff } from './assistant-power.js';
import { createServiceControl, runtimeServiceTarget } from './service-control.js';
import { assertInstanceCreated, loadCreatedRuntime, type InstanceOperation } from './journal.js';
import { readOnecliBackup } from './onecli-backup.js';
import {
  advanceOperation,
  beginOperation,
  beginOperationReturn,
  closeOperationFailed,
  commitOperationRelease,
  discardOperation,
  inspectOperation,
  operationContinuationArgv,
  operationForRecovery,
  OperationRecoveryError,
  planFollowUps,
  readContinuingOperation,
  readRollbackPoint,
  recordOperationFacts,
  recoveryUnavailable,
  reservationAt,
  targetMayHaveStarted,
  type OperationNodePathChange,
  type OperationRecord,
  type OnecliDatabase,
  type RollbackMode,
  type SnapshotManifest,
} from './operation.js';
import { instanceRuntimeFile } from './paths.js';
import { onecliRollbackRestoresDatabase } from './pins.js';
import { safeErrorMessage } from './redact.js';
import {
  exists,
  isReleaseComplete,
  operationName,
  readCurrent,
  releaseName,
  restoreSnapshot,
  returnQuarantinedState,
  snapshotTakenAt,
  syncDirectory,
} from './release-layout.js';
import { activeStep } from './run-log.js';
import { readOwnerOnlyJson } from './secrets.js';
import { bindInstanceHostPolicies, validateRuntimeConfig } from './service.js';
import { GwsEaError, releaseLine, releaseOf, type ReleaseCoordinates } from './types.js';
import { backupCentralDatabase, printableName, readForgottenFingerprints, readSchemaManifest } from './verify.js';

/** How many IDs and paths a discard summary lists; the counts are always whole. */
const LISTED = 20;

export interface DiscardSummary {
  /** Inbound messages the snapshot never received: they are lost. */
  readonly inbound: DiscardedRows;
  /** Inbound messages handled since, still waiting in the snapshot: they run again. */
  readonly rerun: DiscardedRows;
  /** Of those, scheduled task firings: the task acts again. */
  readonly taskFirings: DiscardedRows;
  /** Replies delivered since that the snapshot had not delivered yet: they are delivered again. */
  readonly redelivered: DiscardedRows;
  /** Rows the central database gained since, by table. */
  readonly centralRows: readonly { readonly table: string; readonly count: number }[];
  /** Memory and group files added, changed, or deleted since. */
  readonly files: { readonly count: number; readonly paths: readonly string[] };
  /** Agent groups created since: their OneCLI agents and grants stay in the vault, orphaned. */
  readonly orphanedAgents: readonly string[];
  /** Job registry entries absent from the snapshot. */
  readonly jobAgents: readonly {
    readonly agent_group_id: string;
    readonly messaging_group_id: string;
    readonly state: string;
  }[];
}

export interface DiscardedRows {
  readonly count: number;
  /** The first `LISTED` of them. */
  readonly ids: readonly string[];
}

export type SnapshotReason = 'central_schema' | 'session_schema' | 'requested';

interface RestoreSource {
  readonly instanceId: string;
  readonly from: ReleaseCoordinates;
  readonly to: ReleaseCoordinates;
  /** When the update being undone fenced the assistant, which is when the snapshot was taken. */
  readonly snapshotAt: string;
}

export type RollbackPreview = RestoreSource &
  (
    | {
        readonly reason: SnapshotReason;
        readonly onecliDatabase: OnecliDatabase;
        readonly discarded: DiscardSummary;
        readonly keptAt: string;
      }
    | {
        readonly reason: 'onecli_database';
        readonly onecliDatabase: 'snapshot';
        /** A partial migration before the release went live has no serving database to keep. */
        readonly keptAt: string | null;
      }
  );

export interface RollbackRequest {
  /** `--snapshot`: restore the snapshot even when neither schema moved. */
  readonly snapshot?: boolean;
  /** Shows the effects of both restores before either begins. */
  readonly present: (preview: RollbackPreview) => void;
  /** Absent when nobody can confirm the restore. */
  readonly confirm?: (preview: RollbackPreview) => Promise<boolean>;
}

export type RollbackOutcome =
  | ({
      readonly kind: 'rolled_back';
      readonly from: ReleaseCoordinates;
      readonly to: ReleaseCoordinates;
      /** OneCLI can require its own restore even when the assistant's schema did not change. */
      readonly onecliDatabase: OnecliDatabase;
      readonly snapshotAt: string;
      /** Why its Google Chat waits on a new sign-in, which still counts as serving; null otherwise. */
      readonly signInNeeded: string | null;
    } & (
      | { readonly mode: 'code_only' }
      | {
          readonly mode: 'snapshot';
          /** Where the state it replaced is kept. */
          readonly keptAt: string;
        }
    ))
  /** An update whose release had not started was discarded; `release` runs again. */
  | { readonly kind: 'update_discarded'; readonly release: ReleaseCoordinates; readonly discarded: ReleaseCoordinates }
  /** The follow-ups an earlier rollback left were run. */
  | { readonly kind: 'follow_ups_finished'; readonly release: ReleaseCoordinates }
  /** The restore was declined. The assistant runs `release` as before. */
  | { readonly kind: 'declined'; readonly release: ReleaseCoordinates };

export function sameSchema(left: SnapshotManifest, right: SnapshotManifest): 'same' | SnapshotReason {
  const sorted = (names: readonly string[]): string => JSON.stringify([...names].sort());
  if (sorted(left.central_migrations) !== sorted(right.central_migrations)) return 'central_schema';
  const tables = (manifest: SnapshotManifest): string =>
    JSON.stringify(
      Object.entries(manifest.session_tables)
        .map(([table, columns]) => [table, [...columns].sort()] as const)
        .sort(([a], [b]) => a.localeCompare(b)),
    );
  return tables(left) === tables(right) ? 'same' : 'session_schema';
}

/**
 * Session databases keep a rollback journal (`journal_mode=DELETE`), so a
 * read-only open leaves nothing beside them.
 */
function withDatabase<T>(file: string, empty: T, read: (database: Database.Database) => T): T {
  if (!existsSync(file)) return empty;
  const database = new Database(file, { readonly: true, fileMustExist: true });
  try {
    return read(database);
  } finally {
    database.close();
  }
}

function hasTable(database: Database.Database, table: string): boolean {
  return database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined;
}

/** Keyed `<agent group>/<session>`. */
async function sessions(root: string): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const base = path.join(root, 'data', 'v2-sessions');
  const directories = async (directory: string): Promise<string[]> => {
    try {
      return (await readdir(directory, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return [];
      throw error;
    }
  };
  for (const group of await directories(base)) {
    for (const session of await directories(path.join(base, group))) {
      found.set(`${group}/${session}`, path.join(base, group, session));
    }
  }
  return found;
}

interface InboundRow {
  readonly id: string;
  readonly kind: string;
  readonly status: string | null;
}

// A held message waits for a module to release it, and runs once released.
const WAITING = new Set(['pending', 'processing', 'held']);
const UNFINISHED = new Set(['pending', 'processing', 'paused', 'held']);

function columnsOf(database: Database.Database, table: string): Set<string> {
  return new Set(
    (database.prepare('SELECT name FROM pragma_table_info(?)').all(table) as Array<{ name: string }>).map(
      (column) => column.name,
    ),
  );
}

/** A column an older session lacks reads as unknown. */
function inboundRows(file: string): Map<string, InboundRow> {
  return withDatabase(file, new Map<string, InboundRow>(), (database) => {
    if (!hasTable(database, 'messages_in')) return new Map();
    const columns = columnsOf(database, 'messages_in');
    const optional = (column: string): string => (columns.has(column) ? column : `NULL AS ${column}`);
    const rows = database
      .prepare(
        `SELECT id, ${optional('kind')}, ${optional('status')} FROM messages_in ORDER BY ${columns.has('seq') ? 'seq, ' : ''}rowid`,
      )
      .all() as Array<{ id: string; kind: string | null; status: string | null }>;
    return new Map(rows.map((row) => [row.id, { id: row.id, kind: row.kind ?? 'unknown', status: row.status }]));
  });
}

function deliveredIds(file: string): Set<string> {
  return withDatabase(file, new Set<string>(), (database) => {
    if (!hasTable(database, 'delivered')) return new Set();
    const rows = database.prepare("SELECT message_out_id FROM delivered WHERE status = 'delivered'").all() as Array<{
      message_out_id: string;
    }>;
    return new Set(rows.map((row) => row.message_out_id));
  });
}

function outboundIds(file: string): string[] {
  return withDatabase(file, [] as string[], (database) => {
    if (!hasTable(database, 'messages_out')) return [];
    return (database.prepare('SELECT id FROM messages_out ORDER BY seq, id').all() as Array<{ id: string }>).map(
      (row) => row.id,
    );
  });
}

class RowTally {
  count = 0;
  readonly ids: string[] = [];

  add(id: string): void {
    this.count += 1;
    if (this.ids.length < LISTED) this.ids.push(id);
  }

  get rows(): DiscardedRows {
    return { count: this.count, ids: [...this.ids] };
  }
}

/** Each row's primary key, or the whole row when the table has none. */
function rowKeys(database: Database.Database, table: string): Set<string> {
  const quoted = `"${table.replaceAll('"', '""')}"`;
  const columns = database.prepare('SELECT name, pk FROM pragma_table_info(?)').all(table) as Array<{
    name: string;
    pk: number;
  }>;
  const key = columns.filter((column) => column.pk > 0).sort((a, b) => a.pk - b.pk);
  const selected = (key.length > 0 ? key : columns).map((column) => `"${column.name.replaceAll('"', '""')}"`);
  if (selected.length === 0) return new Set();
  const rows = database
    .prepare(`SELECT ${selected.join(', ')} FROM ${quoted}`)
    .raw()
    .all() as unknown[][];
  return new Set(rows.map((row) => JSON.stringify(row)));
}

function userTables(database: Database.Database): string[] {
  return (
    database
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all() as Array<{ name: string }>
  ).map((row) => row.name);
}

/**
 * Read a checkout's central database from a consistent copy in a private
 * temporary directory: SQLite would leave side files beside a WAL database it
 * opens in place, even read-only, and the copy never changes what it copies.
 */
async function withCentralCopy<T>(checkoutRoot: string, read: (database: Database.Database) => T): Promise<T> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'gws-ea-rollback-'));
  try {
    const copy = path.join(directory, 'v2.db');
    await backupCentralDatabase(checkoutRoot, copy);
    const database = new Database(copy, { readonly: true, fileMustExist: true });
    try {
      return read(database);
    } finally {
      database.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function agentGroups(database: Database.Database): string[] {
  if (!hasTable(database, 'agent_groups')) return [];
  return (database.prepare('SELECT id FROM agent_groups ORDER BY id').all() as Array<{ id: string }>).map(
    (row) => row.id,
  );
}
function jobAgents(database: Database.Database): DiscardSummary['jobAgents'] {
  if (!hasTable(database, 'gws_ea_job_agents')) return [];
  return database
    .prepare('SELECT agent_group_id, messaging_group_id, state FROM gws_ea_job_agents ORDER BY agent_group_id')
    .all() as DiscardSummary['jobAgents'];
}

async function centralGains(
  current: string,
  snapshot: string,
  onecliDatabase: OnecliDatabase,
): Promise<Pick<DiscardSummary, 'centralRows' | 'orphanedAgents' | 'jobAgents'>> {
  const before = await withCentralCopy(snapshot, (database) => ({
    keys: new Map(userTables(database).map((table) => [table, rowKeys(database, table)])),
    groups: new Set(agentGroups(database)),
    jobs: new Set(jobAgents(database).map((job) => job.agent_group_id)),
  }));
  return withCentralCopy(current, (database) => {
    const centralRows: Array<{ table: string; count: number }> = [];
    for (const table of userTables(database)) {
      const known = before.keys.get(table) ?? new Set<string>();
      let count = 0;
      for (const key of rowKeys(database, table)) if (!known.has(key)) count += 1;
      if (count > 0) centralRows.push({ table, count });
    }
    return {
      centralRows,
      orphanedAgents: onecliDatabase === 'snapshot' ? [] : agentGroups(database).filter((id) => !before.groups.has(id)),
      jobAgents: jobAgents(database).filter((job) => !before.jobs.has(job.agent_group_id)),
    };
  });
}

async function groupFiles(root: string): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const base = path.join(root, 'groups');
  const walk = async (directory: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return;
      throw error;
    }
    for (const entry of entries) {
      const target = path.join(directory, entry.name);
      const relative = path.relative(base, target);
      if (entry.isDirectory()) await walk(target);
      else if (entry.isSymbolicLink()) found.set(relative, `link ${await readlink(target)}`);
      else if (entry.isFile()) {
        found.set(
          relative,
          createHash('sha256')
            .update(await readFile(target))
            .digest('hex'),
        );
      }
    }
  };
  await walk(base);
  return found;
}

/** What restoring `snapshot` over `current` discards; both are only read. */
export async function summarizeDiscard(
  current: string,
  snapshot: string,
  onecliDatabase: OnecliDatabase = 'current',
): Promise<DiscardSummary> {
  const inbound = new RowTally();
  const rerun = new RowTally();
  const taskFirings = new RowTally();
  const redelivered = new RowTally();
  const [currentSessions, snapshotSessions] = await Promise.all([sessions(current), sessions(snapshot)]);
  for (const [key, directory] of currentSessions) {
    const kept = snapshotSessions.get(key);
    const now = inboundRows(path.join(directory, 'inbound.db'));
    const then = kept ? inboundRows(path.join(kept, 'inbound.db')) : new Map<string, InboundRow>();
    for (const row of now.values()) {
      const before = then.get(row.id);
      if (!before) inbound.add(row.id);
      else if (WAITING.has(before.status ?? 'pending') && !UNFINISHED.has(row.status ?? 'pending')) {
        rerun.add(row.id);
        if (row.kind === 'task') taskFirings.add(row.id);
      }
    }
    if (!kept) continue;
    const deliveredNow = deliveredIds(path.join(directory, 'inbound.db'));
    const deliveredThen = deliveredIds(path.join(kept, 'inbound.db'));
    for (const id of outboundIds(path.join(kept, 'outbound.db'))) {
      if (!deliveredThen.has(id) && deliveredNow.has(id)) redelivered.add(id);
    }
  }
  const [filesNow, filesThen] = await Promise.all([groupFiles(current), groupFiles(snapshot)]);
  const changed = [...new Set([...filesNow.keys(), ...filesThen.keys()])]
    .filter((file) => filesNow.get(file) !== filesThen.get(file))
    .sort();
  return {
    inbound: inbound.rows,
    rerun: rerun.rows,
    taskFirings: taskFirings.rows,
    redelivered: redelivered.rows,
    ...(await centralGains(current, snapshot, onecliDatabase)),
    files: { count: changed.length, paths: changed.slice(0, LISTED) },
  };
}

function isLossless(summary: DiscardSummary): boolean {
  return (
    summary.inbound.count === 0 &&
    summary.rerun.count === 0 &&
    summary.redelivered.count === 0 &&
    summary.centralRows.length === 0 &&
    summary.files.count === 0 &&
    summary.orphanedAgents.length === 0 &&
    summary.jobAgents.length === 0
  );
}

function listed(rows: DiscardedRows): string {
  const more = rows.count > rows.ids.length ? `, and ${rows.count - rows.ids.length} more` : '';
  return rows.count === 0 ? 'none' : `${rows.count} (${rows.ids.map(printableName).join(', ')}${more})`;
}

const REASONS: Readonly<Record<SnapshotReason, string>> = {
  central_schema: 'the update migrated the central database',
  session_schema: "the update changed its session databases' schema",
  requested: 'it was asked for',
};

const ONECLI_RESTORE_WARNING =
  'Restoring OneCLI undoes later credential and grant changes. Previously revoked access may return.';

export function rollbackPreviewLines(preview: RollbackPreview, timezone: string): string[] {
  const at = formatLocalTime(preview.snapshotAt, timezone);
  const lines = [
    `Assistant: ${preview.instanceId}`,
    `From: ${releaseLine(preview.from)}`,
    `To: ${releaseLine(preview.to)}`,
    preview.reason === 'onecli_database'
      ? `The assistant keeps its conversations and memory. OneCLI returns to its database from ${at}.`
      : `Restores the snapshot taken ${at}, because ${REASONS[preview.reason]}.`,
  ];
  if (preview.onecliDatabase === 'snapshot') {
    lines.push(
      ONECLI_RESTORE_WARNING,
      preview.keptAt === null
        ? 'The interrupted upgrade never went live. Its partial database will not be kept.'
        : `An owner-only copy of the newer OneCLI database stays in ${preview.keptAt} until a later quarantine replaces it or the assistant is removed.`,
    );
  }
  if (preview.reason === 'onecli_database') return lines;
  const { discarded } = preview;
  if (isLossless(discarded)) return [...lines, 'All assistant messages, memory and group files are retained.'];
  const tables = discarded.centralRows.map(({ table, count }) => `${printableName(table)} ${count}`).join(', ');
  const more = discarded.files.count > discarded.files.paths.length ? ', …' : '';
  return [
    ...lines,
    'It discards what the assistant recorded since:',
    `  Inbound messages lost: ${listed(discarded.inbound)}`,
    `  Messages that run again: ${listed(discarded.rerun)}`,
    `  Scheduled task firings that repeat: ${listed(discarded.taskFirings)}`,
    `  Replies delivered again: ${listed(discarded.redelivered)}`,
    `  Central rows added since: ${tables || 'none'}`,
    `  Memory and group files changed since: ${discarded.files.count === 0 ? 'none' : `${discarded.files.count} (${discarded.files.paths.map(printableName).join(', ')}${more})`}`,
    ...(preview.onecliDatabase === 'current'
      ? [
          `  OneCLI agents left orphaned with their grants: ${discarded.orphanedAgents.map(printableName).join(', ') || 'none'}`,
        ]
      : []),
    `  Job agents created since: ${discarded.jobAgents.map((job) => `${printableName(job.agent_group_id)} (chat ${printableName(job.messaging_group_id)}, ${printableName(job.state)})`).join(', ') || 'none'}`,
    `The discarded state is kept in ${preview.keptAt} until a later quarantine replaces it or the assistant is removed.`,
  ];
}

export function restoredOnecliDetails(outcome: Extract<RollbackOutcome, { kind: 'rolled_back' }>): string[] {
  if (outcome.onecliDatabase !== 'snapshot') return [];
  const details = ['OneCLI credentials and grants were restored to their pre-upgrade state.'];
  if (outcome.mode === 'code_only')
    details.push('Check access for groups created since the upgrade before sending them new work.');
  return details;
}

/** A sentence's tail, for the caller to begin. */
export function describeRollback(outcome: RollbackOutcome, timezone: string): string {
  switch (outcome.kind) {
    case 'rolled_back': {
      const runs =
        outcome.mode === 'code_only'
          ? `the assistant runs ${releaseLine(outcome.to)} again with its current conversations and memory.`
          : `the assistant runs ${releaseLine(outcome.to)} again on its snapshot from ${formatLocalTime(outcome.snapshotAt, timezone)}; what it recorded since is kept in ${outcome.keptAt}.`;
      return [
        runs,
        ...restoredOnecliDetails(outcome),
        ...(outcome.signInNeeded ? [`${outcome.signInNeeded}.`] : []),
      ].join(' ');
    }
    case 'update_discarded':
      return `the update to ${releaseLine(outcome.discarded)} was discarded, and the assistant runs ${releaseLine(outcome.release)} again.`;
    case 'follow_ups_finished':
      return `the assistant runs ${releaseLine(outcome.release)}, and its rollback is finished.`;
    case 'declined':
      return `the restore was declined, and the assistant runs ${releaseLine(outcome.release)} as before.`;
  }
}

function confirmationRequired(preview: RollbackPreview): GwsEaError {
  const effect =
    preview.onecliDatabase === 'snapshot' ? ONECLI_RESTORE_WARNING : 'This restores the pre-update snapshot.';
  return new GwsEaError(
    'input_required',
    `Rolling back assistant ${preview.instanceId} requires confirmation. ${effect} Pass --yes or run gws-ea rollback in a terminal to be asked.`,
  );
}

interface RollbackPlan {
  readonly from: ReleaseCoordinates;
  readonly to: ReleaseCoordinates;
  /** The snapshot it restores in snapshot mode: the rollback point's, or the one the update it reverts took. */
  readonly snapshot: string;
  readonly node_path?: OperationNodePathChange;
  readonly request: RollbackRequest;
}

interface Rollback extends CutoverHost, RollbackPlan {
  /** The operation's name: `quarantine/<op>/` keeps the state a restore replaces. */
  readonly op: string;
  /** It reverts an update that never committed, and so commits by its own record. */
  readonly reverting: boolean;
}

const STOP_LABEL = 'Stopping the assistant for the rollback…';

async function readSnapshotNodePath(snapshotRoot: string): Promise<string | undefined> {
  try {
    const raw = await readOwnerOnlyJson(
      instanceRuntimeFile(snapshotRoot),
      'Snapshot runtime config',
      'invalid_runtime_config',
    );
    return validateRuntimeConfig(raw).node_path;
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return undefined;
    throw error;
  }
}

/**
 * A revert restores the snapshot its update took, which the rollback's own
 * name finds because the rollback keeps the update's start; any other
 * restores the rollback point's.
 */
async function rollbackOf(host: CutoverHost, record: OperationRecord, request: RollbackRequest): Promise<Rollback> {
  const op = operationName(record.started_at);
  const reverting = record.commit_point === 'record';
  const point = reverting ? undefined : await readRollbackPoint(host.operation.paths, host.operation.instanceId);
  if (!reverting && !point) {
    throw new GwsEaError('rollback_unavailable', `Assistant ${record.instance_id} has lost its rollback point.`);
  }
  return {
    ...host,
    from: record.from,
    to: record.to,
    op,
    snapshot: point?.snapshot ?? op,
    ...(record.node_path ? { node_path: record.node_path } : {}),
    reverting,
    request,
  };
}

async function restoreSource(
  host: CutoverHost,
  plan: Pick<RollbackPlan, 'from' | 'to' | 'snapshot'>,
): Promise<RestoreSource> {
  return {
    instanceId: host.operation.instanceId,
    from: plan.from,
    to: plan.to,
    snapshotAt: await snapshotTakenAt(host.layout, plan.snapshot),
  };
}

/** A code-only rollback needs no decision unless it replaces OneCLI's database. */
async function restorePreview(
  host: CutoverHost,
  plan: RollbackPlan,
  current: SnapshotManifest,
): Promise<RollbackPreview | undefined> {
  const { layout } = host;
  const snapshot = layout.snapshot(plan.snapshot);
  const moved = sameSchema(current, readSchemaManifest(snapshot));
  const reason = moved !== 'same' ? moved : plan.request.snapshot ? 'requested' : undefined;
  const onecliDatabase = (await rollbackRestoresOnecliDb(host, plan.from, plan.to)) ? 'snapshot' : 'current';
  if (!reason && onecliDatabase === 'current') return undefined;
  const source = await restoreSource(host, plan);
  const keptAt = path.join(layout.root, 'quarantine');
  if (!reason) return { ...source, reason: 'onecli_database', onecliDatabase: 'snapshot', keptAt };
  return {
    ...source,
    onecliDatabase,
    reason,
    discarded: await summarizeDiscard(layout.state, snapshot, onecliDatabase),
    keptAt,
  };
}

type Refusal = { readonly kind: 'declined' | 'unconfirmable'; readonly preview: RollbackPreview };

async function confirmRestore(request: RollbackRequest, preview: RollbackPreview): Promise<Refusal | undefined> {
  request.present(preview);
  if (!request.confirm) return { kind: 'unconfirmable', preview };
  if ((await request.confirm(preview)) !== true) return { kind: 'declined', preview };
  return undefined;
}

/** Refuse an unattended restore before stopping the assistant. Recheck the actual schema once fenced. */
async function assertConfirmable(host: CutoverHost, plan: RollbackPlan): Promise<void> {
  if (plan.request.confirm) return;
  const preview = await restorePreview(host, plan, readSchemaManifest(host.layout.state));
  if (!preview) return;
  plan.request.present(preview);
  throw confirmationRequired(preview);
}

/**
 * Write the forget handoff from the state a restore replaced: every identity
 * forgotten there that the restored database does not record, for the host to
 * forget again before it routes anything. Read-only on both databases;
 * recomputed whole whenever the restore step runs.
 */
async function handOffForgets(rollback: Rollback): Promise<void> {
  const { layout } = rollback;
  const restored = new Set(readForgottenFingerprints(layout.state).map((row) => row.fingerprint));
  const missing = readForgottenFingerprints(layout.quarantine(rollback.op)).filter(
    (row) => !restored.has(row.fingerprint),
  );
  if (missing.length === 0) return;
  await writePeopleForgetHandoff(peopleForgetHandoffFile(path.join(layout.state, 'data')), { fingerprints: missing });
}

type Decision = { readonly kind: 'accepted'; readonly mode: RollbackMode } | Refusal;

/**
 * `fenced` → `snapshotted`, deciding from the schema the fence read. A restore
 * that began is finished without deciding again, since the state is no longer
 * the one decided on.
 */
async function decideAndRestore(rollback: Rollback, record: OperationRecord): Promise<Decision> {
  const { layout, reporter } = rollback;
  if (!(await exists(layout.quarantine(rollback.op)))) {
    const preview = await restorePreview(rollback, rollback, record.manifest ?? readSchemaManifest(layout.state));
    if (!preview) return { kind: 'accepted', mode: 'code_only' };
    const refusal = await confirmRestore(rollback.request, preview);
    if (refusal) return refusal;
    if (preview.reason === 'onecli_database') return { kind: 'accepted', mode: 'code_only' };
  }
  await runStep(reporter, { id: 'restore_snapshot', label: 'Restoring the pre-update snapshot…' }, async () => {
    await restoreSnapshot(layout, rollback.snapshot, rollback.op);
    await handOffForgets(rollback);
  });
  return { kind: 'accepted', mode: 'snapshot' };
}

async function writeRollbackReceipt(rollback: Rollback, record: OperationRecord): Promise<void> {
  const { layout, operation } = rollback;
  const snapshot = layout.snapshot(rollback.snapshot);
  const onecliDatabase = await restoredGatewayDatabase(rollback);
  await writePrivate(path.join(layout.kept(releaseName(rollback.to.deployed_commit)), 'rollback.json'), {
    schema_version: 1,
    instance_id: operation.instanceId,
    from: rollback.from,
    to: rollback.to,
    mode: record.mode,
    stopped_at: record.stop?.at ?? null,
    snapshot_at: await snapshotTakenAt(layout, rollback.snapshot),
    schema: { left: record.manifest ?? null, restored: readSchemaManifest(snapshot) },
    onecli_database: onecliDatabase,
    discarded:
      record.mode === 'snapshot'
        ? await summarizeDiscard(layout.quarantine(rollback.op), snapshot, onecliDatabase)
        : null,
  });
}

/** Rolling back from a 1.44+ grants gateway to a pre-1.44 gateway requires restoring the pre-upgrade Postgres dump. */
async function rollbackRestoresOnecliDb(
  host: CutoverHost,
  from: ReleaseCoordinates,
  to: ReleaseCoordinates,
): Promise<boolean> {
  const [fromPins, toPins] = await Promise.all([releasePins(host, from), releasePins(host, to)]);
  return onecliRollbackRestoresDatabase(fromPins.gateway, toPins.gateway);
}

/** Validate before taking a working assistant down. The restore itself verifies the bytes again. */
async function requireGatewayBackup(
  host: CutoverHost,
  from: ReleaseCoordinates,
  to: ReleaseCoordinates,
  snapshot: string,
): Promise<OnecliDatabase> {
  if (!(await rollbackRestoresOnecliDb(host, from, to))) return 'current';
  await verifyGatewayBackup(host, snapshot);
  return 'snapshot';
}

export async function verifyGatewayBackup(host: CutoverHost, snapshot: string): Promise<void> {
  const file = host.layout.onecliSnapshotBackup(snapshot);
  try {
    await readOnecliBackup(file, host.onecli.instanceId);
  } catch (error) {
    if (!isErrno(error, 'ENOENT')) throw error;
    throw new GwsEaError(
      'rollback_unavailable',
      `Assistant ${host.operation.instanceId} has no pre-upgrade OneCLI database backup, so there is nothing to roll back to.`,
    );
  }
}

/** Claim the import under the operation lock before dropdb. Neither direction may boot a partial database. */
export async function restoreUpdateGateway(host: CutoverHost, update: OperationRecord): Promise<OperationRecord> {
  const snapshot = operationName(update.started_at);
  await verifyGatewayBackup(host, snapshot);
  const gateway = await databaseGateway(host, update.from);
  await recordOperationFacts(host.operation, { onecli_upgrade: 'restoring' });
  await cutoverOnecli(host).restoreDatabase(gateway, host.layout.onecliSnapshotBackup(snapshot));
  return recordOperationFacts(host.operation, { onecli_upgrade: 'restored' });
}

/** A completed import can precede a start and another fence. Never replace the old release's subsequent writes. */
export async function serveBeforeUpdate(
  host: CutoverHost,
  update: OperationRecord,
  request: RollbackRequest | 'update_recovery',
): Promise<void> {
  const restore =
    update.phase === 'snapshotted' &&
    update.onecli_upgrade !== 'restored' &&
    (update.onecli_upgrade === 'restoring' ||
      (await readCurrent(host.layout)) !== releaseName(update.from.deployed_commit)) &&
    (await rollbackRestoresOnecliDb(host, update.to, update.from));
  // The app can migrate before the release link changes. An explicit rollback
  // needs permission here too, unless a confirmed import is already underway.
  if (restore && request !== 'update_recovery' && update.onecli_upgrade !== 'restoring') {
    const snapshot = operationName(update.started_at);
    await verifyGatewayBackup(host, snapshot);
    const source = await restoreSource(host, { from: update.to, to: update.from, snapshot });
    const refusal = await confirmRestore(request, {
      ...source,
      reason: 'onecli_database',
      onecliDatabase: 'snapshot',
      keptAt: null,
    });
    if (refusal) throw unconfirmedRevert(refusal);
  }
  await serveLeftRelease(
    host,
    update,
    restore
      ? async () => {
          await restoreUpdateGateway(host, update);
        }
      : undefined,
  );
}

async function restoreOnecliForRollback(rollback: Rollback): Promise<void> {
  if (!(await rollbackRestoresOnecliDb(rollback, rollback.from, rollback.to))) return;
  const { layout, reporter } = rollback;
  const quarantineBackup = layout.onecliQuarantineBackup(rollback.op);
  const snapshotBackup = layout.onecliSnapshotBackup(rollback.snapshot);
  await runStep(
    reporter,
    { id: 'restore_gateway_database', label: "Restoring OneCLI's pre-upgrade database…" },
    async () => {
      const gateway = await databaseGateway(rollback, rollback.from);
      if (!(await exists(quarantineBackup))) {
        await cutoverOnecli(rollback).backupDatabase(gateway, quarantineBackup, 'archive');
      }
      await readOnecliBackup(quarantineBackup, rollback.onecli.instanceId);
      await cutoverOnecli(rollback).restoreDatabase(gateway, snapshotBackup);
    },
  );
}

/**
 * Go back to the release a rollback left, recorded first so a return cut short
 * is finished by the next `rollback --id`. The state the rollback's target
 * produced is kept in `quarantine/<op>-returned/`, and any quarantined OneCLI
 * Postgres dump is restored back before bringing the left release up. A record
 * that carried a committed update's follow-ups gives them back.
 */
async function restoreAndStartLeftRelease(rollback: Rollback): Promise<void> {
  const { operation, layout } = rollback;
  await beginOperationReturn(operation);
  const quarantineBackup = layout.onecliQuarantineBackup(rollback.op);
  const returnedBackup = layout.onecliReturnedBackup(rollback.op);
  const restore = async () => {
    await returnQuarantinedState(layout, rollback.op);
    if (await exists(quarantineBackup)) {
      await cutoverOnecli(rollback).restoreDatabase(await databaseGateway(rollback, rollback.from), quarantineBackup);
      await rename(quarantineBackup, returnedBackup);
      await syncDirectory(path.dirname(quarantineBackup));
    }
  };
  // A crash after the rename can leave its directory sync unfinished. Never replay that import.
  if (await exists(returnedBackup)) await syncDirectory(path.dirname(returnedBackup));
  const pending = (await exists(quarantineBackup)) || (await exists(layout.quarantine(rollback.op)));
  await serveLeftRelease(rollback, rollback, pending ? restore : undefined);
}

/** Only a release that started and then failed verification needs a fix-forward.
 * A failed restore, switch, start or journal cleanup is still a resumable return. */
async function goBack(rollback: Rollback, why: string): Promise<void> {
  let step: 'restore' | 'verify' | 'finish' = 'restore';
  try {
    await restoreAndStartLeftRelease(rollback);
    step = 'verify';
    await runStep(
      rollback.reporter,
      { id: 'verify_release', label: 'Checking the release it left serves…' },
      async () =>
        verifyServingRelease(rollback, {
          view: reservationAt(rollback.reservation, rollback.from),
          pins: await releasePins(rollback, rollback.from),
          // The return's fence may have killed the host the rollback started, whose lease then delays this one's.
          leaseHeld: true,
          subject: 'The release the rollback left',
        }),
    );
    step = 'finish';
    await discardOperation(rollback.operation);
  } catch (cause) {
    if (step === 'verify') throw await closedForFixForward(rollback, cause, why);
    const { paths, instanceId } = rollback.operation;
    // The return claim may have failed, or unlink or replacement may have
    // succeeded before directory sync failed. Only a recorded return can resume.
    const current = await inspectOperation(paths, rollback.reservation);
    const failure = step === 'finish' ? `${releaseLine(rollback.from)} is serving again, but cleanup failed.` : why;
    if (current.state !== 'open' || !current.record.returning) {
      throw recoveryUnavailable(instanceId, cause, failure, cause);
    }
    const { continueWith } = current.next;
    throw new OperationRecoveryError(
      'rollback_return_unfinished',
      `${safeErrorMessage(cause)} ${failure} Continue going back with ${continueWith}.`,
      operationContinuationArgv(instanceId, current.record),
      { cause, details: { continueWith } },
    );
  }
}

function returned(rollback: Rollback, mode: RollbackMode | undefined, cause: unknown): GwsEaError {
  const id = rollback.operation.instanceId;
  const next =
    mode === 'code_only'
      ? ` To restore the pre-update snapshot instead, run gws-ea rollback --id ${id} --snapshot.`
      : '';
  return new GwsEaError(
    'rollback_failed',
    `${cause === undefined ? 'An earlier attempt failed.' : safeErrorMessage(cause)} The rollback to ${releaseLine(rollback.to)} went back: the assistant runs ${releaseLine(rollback.from)} again.${next}`,
    { ...(cause === undefined ? {} : { cause }), details: { continueWith: `gws-ea rollback --id ${id}` } },
  );
}

async function closedForFixForward(rollback: Rollback, cause: unknown, why: string): Promise<GwsEaError> {
  await closeOperationFailed(rollback.operation);
  const id = rollback.operation.instanceId;
  return new GwsEaError(
    'rollback_return_failed',
    `${safeErrorMessage(cause)} ${why} Fix it forward: update it to a newer release with gws-ea update --id ${id}.`,
    { cause, details: { continueWith: `gws-ea update --id ${id}` } },
  );
}

/** Neither a refusal nor a failure handling one should start another return. */
function handlingRefusal(error: unknown): boolean {
  if (error instanceof OperationRecoveryError) return true;
  return (
    error instanceof GwsEaError &&
    (error.code === 'input_required' || error.code === 'rollback_declined' || error.code === 'rollback_return_failed')
  );
}

function unconfirmedRevert(refusal: Refusal): GwsEaError {
  if (refusal.kind === 'unconfirmable') return confirmationRequired(refusal.preview);
  const id = refusal.preview.instanceId;
  return new GwsEaError(
    'rollback_declined',
    `The restore was declined. Assistant ${id} remains stopped. Continue with gws-ea rollback --id ${id} to confirm the restore or pass --yes.`,
  );
}

/**
 * A rollback resumed while fenced may find something started since: it is
 * stopped and the instance proven quiet again before anything goes on.
 */
async function refence(rollback: Rollback, record: OperationRecord): Promise<OperationRecord> {
  const { layout } = rollback;
  // A restore cut short holds the state aside; it is finished first, still fenced, so the state is whole again.
  if (record.phase === 'fenced' && (await exists(layout.quarantine(rollback.op)))) {
    await restoreSnapshot(layout, rollback.snapshot, rollback.op);
  }
  const stop = await fenceInstance(rollback, 'Making sure the assistant is still stopped…');
  return recordOperationFacts(rollback.operation, { stop });
}

async function fenceForRollback(rollback: Rollback): Promise<OperationRecord> {
  let manifest: SnapshotManifest | undefined;
  const stop = await fenceInstance(rollback, STOP_LABEL, () => {
    manifest = readSchemaManifest(rollback.layout.state);
  });
  return advanceOperation(rollback.operation, 'fenced', { stop, ...(manifest ? { manifest } : {}) });
}

/**
 * Carry a rollback from the phase its record reached until it is committed. A
 * resume between the fence and the start fences again first.
 */
async function runRollback(rollback: Rollback, start: OperationRecord): Promise<RollbackOutcome> {
  const { operation, layout, reporter } = rollback;
  if (start.returning) {
    await goBack(
      rollback,
      `Going back from the rollback to ${releaseLine(rollback.to)} to ${releaseLine(rollback.from)} failed.`,
    );
    throw returned(rollback, start.mode, undefined);
  }
  let record = start;
  let definitionChanged = false;
  let signInNeeded: string | null = null;
  try {
    if (record.phase === 'fenced' || record.phase === 'snapshotted' || record.phase === 'switched') {
      record = await refence(rollback, record);
    }
    for (;;) {
      switch (record.phase) {
        case 'staged':
          record = await fenceForRollback(rollback);
          break;
        case 'fenced': {
          const decision = await decideAndRestore(rollback, record);
          if (decision.kind !== 'accepted') {
            if (rollback.reverting) throw unconfirmedRevert(decision);
            await goBack(rollback, `The restore was not confirmed. Restarting ${releaseLine(rollback.from)} failed.`);
            if (decision.kind === 'unconfirmable') throw confirmationRequired(decision.preview);
            return { kind: 'declined', release: rollback.from };
          }
          record = await advanceOperation(operation, 'snapshotted', { mode: decision.mode });
          break;
        }
        case 'snapshotted':
          await restoreOnecliForRollback(rollback);
          definitionChanged = await switchTo(
            rollback,
            record.to,
            record.from,
            'Switching to the previous release…',
            record.node_path?.to,
          );
          record = await advanceOperation(operation, 'switched');
          break;
        case 'switched':
          if ((await readCurrent(layout)) !== releaseName(record.to.deployed_commit)) {
            definitionChanged = await switchTo(
              rollback,
              record.to,
              record.from,
              'Switching to the previous release…',
              record.node_path?.to,
            );
          }
          await bindInstanceHostPolicies(
            rollback.runtime,
            rollback.operation.paths.configRoot,
            rollback.dependencies.upsertEnvVars,
          );
          await startRelease(rollback, definitionChanged, 'Starting the previous release…');
          record = await advanceOperation(operation, 'started');
          break;
        case 'started': {
          const started = record;
          await reconcileMainSkills(rollback, started.stop?.graceful === false);
          ({ signInNeeded } = await runStep(
            reporter,
            { id: 'verify_release', label: 'Checking the previous release serves…' },
            async () =>
              verifyServingRelease(rollback, {
                view: reservationAt(rollback.reservation, started.to),
                pins: await releasePins(rollback, started.to),
                leaseHeld: started.stop?.graceful === false,
                subject: 'The restored release',
              }),
          ));
          record = await advanceOperation(operation, 'verified', {
            follow_ups: planFollowUps(record.follow_ups, releaseFollowUps(rollback.runtime)),
          });
          break;
        }
        case 'verified': {
          const verified = record;
          await runStep(reporter, { id: 'record_release', label: 'Recording the rollback…' }, async () => {
            await writeRollbackReceipt(rollback, verified);
            await commitOperationRelease(operation);
          });
          return rolledBack(rollback, verified, signInNeeded);
        }
        case 'committed':
          return rolledBack(rollback, record, signInNeeded);
      }
    }
  } catch (error) {
    if (handlingRefusal(error)) throw error;
    const failed = await operationForRecovery(operation, error);
    if (rollback.reverting) {
      // After quarantine, the database may be empty or partially imported. A fix-forward must never use it.
      if (failed.phase === 'snapshotted' && (await exists(layout.onecliQuarantineBackup(rollback.op)))) {
        const continueWith = `gws-ea rollback --id ${operation.instanceId}`;
        throw new GwsEaError(
          'rollback_restore_unfinished',
          `${safeErrorMessage(error)} The OneCLI restore is unfinished. Resume it with ${continueWith}.`,
          { cause: error, details: { continueWith } },
        );
      }
      throw await closedForFixForward(
        rollback,
        error,
        `The rollback to ${releaseLine(rollback.to)} failed, and the update it reverts has no release to go back to.`,
      );
    }
    await goBack(
      rollback,
      `The rollback to ${releaseLine(rollback.to)} failed (${safeErrorMessage(error)}), and going back to ${releaseLine(rollback.from)} failed too.`,
    );
    throw returned(rollback, failed.mode, error);
  }
}

async function restoredGatewayDatabase(rollback: Rollback): Promise<OnecliDatabase> {
  return (await exists(rollback.layout.onecliQuarantineBackup(rollback.op))) ? 'snapshot' : 'current';
}

async function rolledBack(
  rollback: Rollback,
  record: OperationRecord,
  signInNeeded: string | null,
): Promise<RollbackOutcome> {
  const mode = record.mode ?? 'code_only';
  const { from, to } = rollback;
  const snapshotAt = await snapshotTakenAt(rollback.layout, rollback.snapshot);
  const onecliDatabase = await restoredGatewayDatabase(rollback);
  return mode === 'snapshot'
    ? {
        kind: 'rolled_back',
        from,
        to,
        mode,
        snapshotAt,
        signInNeeded,
        onecliDatabase,
        keptAt: rollback.layout.quarantine(rollback.op),
      }
    : { kind: 'rolled_back', from, to, mode, snapshotAt, signInNeeded, onecliDatabase };
}

/**
 * An unfinished update whose release cannot have started is discarded and the
 * release it left served again. One whose release may have started
 * (`targetMayHaveStarted`) is rolled back by the rollback rules, from the
 * snapshot it took, the rollback replacing its record in one write so the
 * gate never lifts. One with no release to return to is refused: it is fixed
 * forward, as is one whose release cannot read the browser policy.
 */
async function revertOpenUpdate(
  operation: InstanceOperation,
  update: OperationRecord,
  dependencies: CutoverDependencies,
  request: RollbackRequest,
): Promise<RollbackOutcome> {
  const id = operation.instanceId;
  if (update.no_rollback_target) {
    throw new GwsEaError(
      'rollback_unavailable',
      `Assistant ${id}'s update to ${releaseLine(update.to)} has no release to roll back to. Continue it with gws-ea update --id ${id}, or fix it forward to a newer release.`,
    );
  }
  const host = await openCutoverHost(operation, dependencies);
  if (!targetMayHaveStarted(update)) {
    await serveBeforeUpdate(host, update, request);
    await discardOperation(operation);
    return { kind: 'update_discarded', release: update.from, discarded: update.to };
  }
  const plan = { from: update.to, to: update.from, snapshot: operationName(update.started_at), request };
  const onecliDatabase = await requireGatewayBackup(host, plan.from, plan.to, plan.snapshot);
  await assertConfirmable(host, plan);
  const record = await beginOperation(operation, {
    kind: 'rollback',
    from: plan.from,
    to: plan.to,
    onecliDatabase,
    ...(update.node_path ? { node_path: { from: update.node_path.to, to: update.node_path.from } } : {}),
  });
  const rollback = await rollbackOf(host, record, request);
  return runRollback(rollback, record);
}

/**
 * Every refusal comes before the assistant changes. The release's agent image
 * is provided first, rebuilt hermetically when it is gone.
 */
async function rollBackCommitted(
  operation: InstanceOperation,
  dependencies: CutoverDependencies,
  request: RollbackRequest,
): Promise<RollbackOutcome> {
  const host = await openCutoverHost(operation, dependencies);
  const { paths, instanceId } = operation;
  const { layout, runtime } = host;
  const point = await readRollbackPoint(paths, instanceId);
  const from = releaseOf(host.reservation);
  const unavailable = (why: string): GwsEaError =>
    new GwsEaError('rollback_unavailable', `Assistant ${instanceId} ${why}, so there is nothing to roll back to.`);
  if (!point) throw unavailable('keeps no rollback point');
  const to = point.release;
  const live = await readCurrent(layout);
  if (live !== releaseName(from.deployed_commit)) {
    throw unavailable(`runs ${live ?? 'no release'}, not ${releaseLine(from)} as its record says`);
  }
  const name = releaseName(to.deployed_commit);
  if (!(await isReleaseComplete(layout, name))) throw unavailable(`no longer keeps ${releaseLine(to)} whole`);
  const onecliDatabase = await requireGatewayBackup(host, from, to, point.snapshot);
  await assertConfirmable(host, { from, to, snapshot: point.snapshot, request });
  await runStep(
    host.reporter,
    { id: 'prepare_agent_image', label: "Preparing the previous release's agent image…" },
    async () =>
      provideReleaseImage(assistantImageDocker(runtime, dependencies), {
        layout,
        release: name,
        installId: runtime.install_id,
        inputs: {
          contextTree: await committedTree(layout.release(name), to.deployed_commit, 'container', {
            runCommand: host.run,
          }),
          installCjkFonts: readInstallCjkFonts(layout.state),
        },
      }),
  );
  const snapshotNodePath = await readSnapshotNodePath(layout.snapshot(point.snapshot));
  const record = await beginOperation(operation, {
    kind: 'rollback',
    from,
    to,
    onecliDatabase,
    ...(snapshotNodePath !== undefined && snapshotNodePath !== runtime.node_path
      ? { node_path: { from: runtime.node_path, to: snapshotNodePath } }
      : {}),
  });
  return runRollback(await rollbackOf(host, record, request), record);
}

/** `rollback --id`. A committed rollback's follow-ups are left for the caller to run (`finishFollowUps`). */
export async function rollBack(
  operation: InstanceOperation,
  dependencies: CutoverDependencies,
  request: RollbackRequest,
): Promise<RollbackOutcome> {
  operation.assertActive();
  const { paths, instanceId } = operation;
  await assertInstanceCreated(paths, instanceId);
  const record = await readContinuingOperation(operation);
  // An open record blocks stop, so only a committed one can meet an assistant the operator turned off.
  if (!record || record.phase === 'committed') {
    const runtime = await loadCreatedRuntime(paths, instanceId);
    const service = createServiceControl(
      dependencies.serviceHelpers,
      runtimeServiceTarget(runtime),
      dependencies.service,
    );
    refuseTurnedOff(service, instanceId, 'roll it back');
  }
  if (record?.phase === 'committed' && record.kind === 'rollback') {
    return { kind: 'follow_ups_finished', release: record.to };
  }
  if (record && record.phase !== 'committed') {
    if (record.kind === 'update') return revertOpenUpdate(operation, record, dependencies, request);
    return runRollback(await rollbackOf(await openCutoverHost(operation, dependencies), record, request), record);
  }
  return rollBackCommitted(operation, dependencies, request);
}

/** The update's confirmation covers automatic recovery. Log the effects of either restore. */
const AUTOMATIC: RollbackRequest = {
  present: (preview) => activeStep()?.write(`${rollbackPreviewLines(preview, localTimezone()).join('\n')}\n`),
  confirm: async () => true,
};

export function localTimezone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/**
 * For an update that failed once its release started; its own confirmation
 * covers a snapshot restore. A follow-up failure only leaves them for
 * `rollback --id` to retry.
 */
export async function revertUpdate(
  operation: InstanceOperation,
  dependencies: CutoverDependencies,
): Promise<RollbackOutcome> {
  const reverted = await rollBack(operation, dependencies, AUTOMATIC);
  try {
    await finishFollowUps(operation, dependencies);
  } catch (error) {
    if (!(error instanceof GwsEaError)) throw error;
    activeStep()?.write(`${safeErrorMessage(error)}\n`);
  }
  return reverted;
}
