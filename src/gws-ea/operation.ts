/**
 * The operation record: `<instance>/operation.json`, the durable state of one
 * assistant's update or rollback. It lives beside the provision journal, is
 * written atomically and owner-only under the instance lock, and readers
 * ignore unknown fields.
 *
 * Its phases run `staged → fenced → snapshotted → switched → started →
 * verified → committed` and only move forward. From `staged` through
 * `verified` the record is open, and `acquireInstanceOperation` admits only
 * the command that continues or reverts it. `committed` releases that gate:
 * the record then only lists the follow-ups still to run, and is deleted once
 * none remain. A record closed `failed` (an update with no release to return
 * to, or a rollback whose return failed too) admits only an update to another
 * release, which supersedes it (fix-forward).
 *
 * The commit point is the registry compare-and-swap, so recovery reads the
 * registry first: an open record whose target the registry already names was
 * committed, and counts as committed whatever phase it last reached. Settling
 * a committed release also settles the rollback point (`rollback-point.json`).
 */
import { writePrivate } from '../community-portal/private-file.js';
import { isErrno } from '../community-portal/errors.js';
import type { InstanceOperation } from './journal.js';
import type { ControlPlanePaths } from './paths.js';
import { safeErrorMessage } from './redact.js';
import {
  assertInstanceId,
  getInstanceReservation,
  swapInstanceRelease,
  validateReleaseCoordinates,
} from './registry.js';
import { operationName, readCurrent, releaseName } from './release-layout.js';
import { readOwnerOnlyJson, removePrivateFile } from './secrets.js';
import {
  GwsEaError,
  releaseOf,
  sameRelease,
  shortCommit,
  type GwsEaErrorDetails,
  type GwsEaErrorOptions,
  type InstanceReservation,
  type ReleaseCoordinates,
} from './types.js';
import { isRecord, requireCanonicalTimestamp, requirePath, requireString } from './validation.js';

/** Older launchers ignore unknown fields. They must refuse the whole record before
 * a OneCLI import, including when a committed update leaves only its rollback point. */
export type OnecliDatabase = 'current' | 'snapshot';
const OPERATION_SCHEMA = { current: 2, snapshot: 3 } as const;
const ROLLBACK_POINT_SCHEMA = { current: 1, snapshot: 2 } as const;

export const OPERATION_PHASES = [
  'staged',
  'fenced',
  'snapshotted',
  'switched',
  'started',
  'verified',
  'committed',
] as const;
export type OperationPhase = (typeof OPERATION_PHASES)[number];

const OPERATION_KINDS = ['update', 'rollback'] as const;
export type OperationKind = (typeof OPERATION_KINDS)[number];

/**
 * Where an operation's release is committed. `registry`: the registry
 * compare-and-swap from `from` to `to`. `record`: the registry already names
 * `to` (a rollback reverting an update that was never committed), so writing
 * `committed` is the commit.
 */
const COMMIT_POINTS = ['registry', 'record'] as const;
export type OperationCommitPoint = (typeof COMMIT_POINTS)[number];

/**
 * How a rollback treats what the assistant recorded since the snapshot it
 * returns to: `code_only` keeps it; `snapshot` restores the snapshot, keeping
 * the state it replaces in `quarantine/<op>/`.
 */
const ROLLBACK_MODES = ['code_only', 'snapshot'] as const;
const ONECLI_UPGRADE_STATES = ['captured', 'restoring', 'restored'] as const;
export type RollbackMode = (typeof ROLLBACK_MODES)[number];

export interface OperationStop {
  readonly at: string;
  /** False when the host had to be killed: its claim lease then delays the next host's claims. */
  readonly graceful: boolean;
}

/** What "the schema moved" is decided from, as it stood when the host stopped. */
export interface SnapshotManifest {
  /** The central database's `schema_version` migration names. */
  readonly central_migrations: readonly string[];
  /** Every table, and its columns, across the session databases. */
  readonly session_tables: Readonly<Record<string, readonly string[]>>;
}

/** Work that runs once the release is committed; its failure never rolls back. */
export type OperationFollowUp =
  /** Rebuild an agent group's own image on the live release's image. */
  | { readonly kind: 'rebuild_group_image'; readonly agent_group_id: string }
  /** Remove an image a rebuild displaced, by ID, once no tag names it. */
  | { readonly kind: 'reclaim_image'; readonly image_id: string }
  /** Delete the releases, snapshots, and quarantines nothing keeps any more. */
  | { readonly kind: 'prune' };

/** A Node.js binary transition recorded across an update or rollback. */
export interface OperationNodePathChange {
  readonly from: string;
  readonly to: string;
}

export interface OperationRecord {
  readonly schema_version: (typeof OPERATION_SCHEMA)[OnecliDatabase];
  readonly instance_id: string;
  readonly kind: OperationKind;
  readonly commit_point: OperationCommitPoint;
  readonly from: ReleaseCoordinates;
  readonly to: ReleaseCoordinates;
  readonly phase: OperationPhase;
  /** When it began, which names its snapshot and quarantine (`operationName`). */
  readonly started_at: string;
  readonly updated_at: string;
  /** The fence's stop; required from `fenced` until committed. */
  readonly stop?: OperationStop;
  /** The live schema: as staging read it, until the fence records it again. */
  readonly manifest?: SnapshotManifest;
  /** Present when the operation also moves `runtime.json`'s `node_path`. */
  readonly node_path?: OperationNodePathChange;
  /** A rollback's mode, decided while fenced; required from `snapshotted` on. */
  readonly mode?: RollbackMode;
  /** The update's PostgreSQL snapshot is protected until an import completes before the old release can serve. */
  readonly onecli_upgrade?: (typeof ONECLI_UPGRADE_STATES)[number];
  /** Planned by `verified`; what is left of it once committed. */
  readonly follow_ups: readonly OperationFollowUp[];
  /** An update with no release to return to: once its target started, a failure closes it. */
  readonly no_rollback_target?: true;
  /** A rollback that failed, going back to the release it left: continuing it finishes that return. */
  readonly returning?: true;
  /** Closed for fix-forward: only an update to another release goes on from here. */
  readonly closed?: 'failed';
}

/** Each fact given replaces what the record held. */
export type OperationFacts = Partial<
  Pick<OperationRecord, 'stop' | 'manifest' | 'mode' | 'onecli_upgrade' | 'follow_ups'>
>;

export type OperationStart = Pick<OperationRecord, 'kind' | 'from' | 'to'> &
  Partial<Pick<OperationRecord, 'manifest' | 'node_path' | 'no_rollback_target'>> & {
    /** What rolling back across this pair of releases does to OneCLI. */
    readonly onecliDatabase?: OnecliDatabase;
  };

/**
 * A command the operation gate admits, and for `update` the release it would
 * deploy. A command outside this union is never stopped by an open record.
 */
export type OperationIntent =
  | {
      readonly command: 'create' | 'resume' | 'start' | 'stop' | 'restart' | 'ncl' | 'rollback' | 'connect-google';
    }
  | { readonly command: 'update'; readonly target: ReleaseCoordinates };

export interface OperationNextSteps {
  readonly continueWith: string;
  readonly revertWith?: string;
}

export type OperationInspection =
  | { readonly state: 'none' }
  | { readonly state: 'open' | 'failed'; readonly record: OperationRecord; readonly next: OperationNextSteps }
  | { readonly state: 'committed'; readonly record: OperationRecord }
  | { readonly state: 'unreadable'; readonly code: string; readonly message: string };

/** The release a rollback returns to, and the snapshot of the state it left. */
export interface RollbackPoint {
  readonly release: ReleaseCoordinates;
  /** The name of the snapshot in `snapshots/`. */
  readonly snapshot: string;
  readonly manifest: SnapshotManifest;
  readonly taken_at: string;
}

const INVALID = 'invalid_operation';
const IMAGE_ID_PATTERN = /^sha256:[0-9a-f]{64}$/u;
/** Docker's tag grammar: a per-group image is tagged with its agent group's ID. */
const AGENT_GROUP_ID_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/u;

function invalid(message: string): GwsEaError {
  return new GwsEaError(INVALID, message);
}

function rank(phase: OperationPhase): number {
  return OPERATION_PHASES.indexOf(phase);
}

function oneOf<T extends string>(values: readonly T[], value: unknown, label: string): T {
  const found = values.find((candidate) => candidate === value);
  if (found === undefined) throw invalid(`Operation record ${label} is invalid`);
  return found;
}

function timestamp(value: unknown, label: string): string {
  return requireCanonicalTimestamp(value, INVALID, `Operation record ${label} is invalid`);
}

function name(value: unknown, label: string): string {
  return requireString(value, `Operation record ${label}`, INVALID, 256);
}

function matching(value: unknown, pattern: RegExp, label: string): string {
  const text = name(value, label);
  if (!pattern.test(text)) throw invalid(`Operation record ${label} is invalid`);
  return text;
}

function list<T>(value: unknown, label: string, parse: (entry: unknown) => T): readonly T[] {
  if (!Array.isArray(value)) throw invalid(`Operation record ${label} is invalid`);
  return value.map((entry: unknown) => parse(entry));
}

function flag(value: unknown, label: string): boolean {
  if (value !== undefined && value !== true) throw invalid(`Operation record ${label} is invalid`);
  return value === true;
}

function parseRelease(value: unknown, label: string): ReleaseCoordinates {
  try {
    return validateReleaseCoordinates(value);
  } catch (error) {
    if (!(error instanceof GwsEaError)) throw error;
    throw invalid(`Operation record ${label} release is invalid`);
  }
}

function parseStop(value: unknown): OperationStop {
  if (!isRecord(value) || typeof value.graceful !== 'boolean') throw invalid('Operation record stop is invalid');
  return { at: timestamp(value.at, 'stop time'), graceful: value.graceful };
}

function parseNodePathChange(value: unknown): OperationNodePathChange {
  if (!isRecord(value)) throw invalid('Operation record node_path is invalid');
  const from = requirePath(value.from, 'Operation record node_path.from', INVALID);
  const to = requirePath(value.to, 'Operation record node_path.to', INVALID);
  if (from === to) throw invalid('Operation record node_path must change the path');
  return { from, to };
}

function parseManifest(value: unknown): SnapshotManifest {
  if (!isRecord(value) || !isRecord(value.session_tables)) throw invalid('Operation record manifest is invalid');
  return {
    central_migrations: list(value.central_migrations, 'central migrations', (entry) => name(entry, 'migration')),
    // fromEntries defines each table as an own field, so a table named `__proto__` stays data.
    session_tables: Object.fromEntries(
      Object.entries(value.session_tables).map(([table, columns]) => [
        name(table, 'session table'),
        list(columns, 'session columns', (entry) => name(entry, 'session column')),
      ]),
    ),
  };
}

function parseFollowUp(value: unknown): OperationFollowUp {
  if (!isRecord(value)) throw invalid('Operation record follow-up is invalid');
  switch (value.kind) {
    case 'rebuild_group_image':
      return {
        kind: 'rebuild_group_image',
        agent_group_id: matching(value.agent_group_id, AGENT_GROUP_ID_PATTERN, 'agent group ID'),
      };
    case 'reclaim_image':
      return { kind: 'reclaim_image', image_id: matching(value.image_id, IMAGE_ID_PATTERN, 'image ID') };
    case 'prune':
      return { kind: 'prune' };
    default:
      throw invalid('Operation record follow-up is invalid');
  }
}

function followUpKey(followUp: OperationFollowUp): string {
  switch (followUp.kind) {
    case 'rebuild_group_image':
      return `${followUp.kind}:${followUp.agent_group_id}`;
    case 'reclaim_image':
      return `${followUp.kind}:${followUp.image_id}`;
    case 'prune':
      return followUp.kind;
  }
}

/** Add follow-ups to those planned, each at most once. */
export function planFollowUps(
  planned: readonly OperationFollowUp[],
  added: readonly OperationFollowUp[],
): OperationFollowUp[] {
  const known = new Set(planned.map(followUpKey));
  return [...planned, ...added.filter((followUp) => !known.has(followUpKey(followUp)))];
}

function recreate(instanceId: string): string {
  return `remove it with gws-ea remove --id ${instanceId}, then create it again`;
}

/** For a record read from disk or about to be written; unknown fields are dropped. */
function parseOperationRecord(value: unknown, instanceId: string): OperationRecord {
  if (!isRecord(value)) throw invalid('Operation record is invalid');
  const schema = value.schema_version;
  if (schema !== OPERATION_SCHEMA.current && schema !== OPERATION_SCHEMA.snapshot) {
    const version = typeof value.schema_version === 'number' ? value.schema_version : 'unknown';
    throw new GwsEaError(
      'unsupported_operation',
      `This assistant's unfinished update or rollback was recorded by a different gws-ea ` +
        `(operation record schema ${version}; this one reads ${OPERATION_SCHEMA.current} and ${OPERATION_SCHEMA.snapshot}). ` +
        `Continue it with that gws-ea, or ${recreate(instanceId)}.`,
    );
  }
  if (value.instance_id !== instanceId) throw invalid('Operation record belongs to another instance');
  const from = parseRelease(value.from, 'from');
  const to = parseRelease(value.to, 'to');
  if (from.deployed_commit === to.deployed_commit) {
    throw invalid('An update or rollback must change the deployed commit');
  }
  const phase = oneOf(OPERATION_PHASES, value.phase, 'phase');
  const kind = oneOf(OPERATION_KINDS, value.kind, 'kind');
  const commitPoint = oneOf(COMMIT_POINTS, value.commit_point, 'commit point');
  const stop = value.stop === undefined ? undefined : parseStop(value.stop);
  if (!stop && rank(phase) >= rank('fenced') && phase !== 'committed') {
    throw invalid(`Operation record at ${phase} must record its stop`);
  }
  const mode = value.mode === undefined ? undefined : oneOf(ROLLBACK_MODES, value.mode, 'rollback mode');
  const upgrade =
    value.onecli_upgrade === undefined
      ? undefined
      : oneOf(ONECLI_UPGRADE_STATES, value.onecli_upgrade, 'OneCLI upgrade state');
  const hasImport = upgrade === 'restoring' || upgrade === 'restored';
  if (upgrade && (kind !== 'update' || rank(phase) < rank('snapshotted') || (hasImport && phase !== 'snapshotted'))) {
    throw invalid('OneCLI upgrade state is inconsistent with this operation');
  }
  const noRollbackTarget = flag(value.no_rollback_target, 'rollback target');
  const returning = flag(value.returning, 'return');
  if (value.closed !== undefined && value.closed !== 'failed') throw invalid('Operation record closing is invalid');
  if (kind === 'update' && (mode || returning || commitPoint === 'record')) {
    throw invalid('An update records no rollback mode, return, or commit by record');
  }
  if (kind === 'rollback' && noRollbackTarget) throw invalid('A rollback always has a release to return to');
  if (kind === 'rollback' && !mode && rank(phase) >= rank('snapshotted')) {
    throw invalid(`A rollback at ${phase} must record its mode`);
  }
  if (returning && commitPoint === 'record') throw invalid('A rollback reverting an update never goes back to it');
  return {
    // Earlier builds recorded imports in schema 2. Keep their claim and protect
    // the next write even if it replaces 'restored' with a new capture.
    schema_version: hasImport ? OPERATION_SCHEMA.snapshot : schema,
    instance_id: instanceId,
    kind,
    commit_point: commitPoint,
    from,
    to,
    phase,
    started_at: timestamp(value.started_at, 'start time'),
    updated_at: timestamp(value.updated_at, 'update time'),
    ...(stop ? { stop } : {}),
    ...(value.manifest === undefined ? {} : { manifest: parseManifest(value.manifest) }),
    ...(value.node_path === undefined ? {} : { node_path: parseNodePathChange(value.node_path) }),
    ...(mode ? { mode } : {}),
    ...(upgrade ? { onecli_upgrade: upgrade } : {}),
    follow_ups: list(value.follow_ups, 'follow-ups', parseFollowUp),
    ...(noRollbackTarget ? { no_rollback_target: true as const } : {}),
    ...(returning ? { returning: true as const } : {}),
    ...(value.closed === 'failed' ? { closed: 'failed' as const } : {}),
  };
}

/** Undefined when no update or rollback is under way. */
export async function readOperationRecord(
  paths: ControlPlanePaths,
  instanceId: string,
): Promise<OperationRecord | undefined> {
  assertInstanceId(instanceId);
  let raw: unknown;
  try {
    raw = await readOwnerOnlyJson(paths.operationFile(instanceId), 'Operation record', INVALID);
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return undefined;
    if (error instanceof GwsEaError) throw error;
    throw invalid('Operation record cannot be read safely');
  }
  return parseOperationRecord(raw, instanceId);
}

async function writeRecord(
  paths: ControlPlanePaths,
  record: OperationRecord,
  recordEffect?: InstanceOperation['recordEffect'],
): Promise<OperationRecord> {
  const validated = parseOperationRecord(record, record.instance_id);
  recordEffect?.(null);
  await writePrivate(paths.operationFile(record.instance_id), validated);
  recordEffect?.(true);
  return validated;
}

function parseRollbackPoint(value: unknown, instanceId: string): RollbackPoint {
  if (
    !isRecord(value) ||
    value.instance_id !== instanceId ||
    (value.schema_version !== ROLLBACK_POINT_SCHEMA.current && value.schema_version !== ROLLBACK_POINT_SCHEMA.snapshot)
  ) {
    throw new GwsEaError('invalid_rollback_point', `Assistant ${instanceId}'s rollback point is not its own.`);
  }
  return {
    release: parseRelease(value.release, 'rollback point'),
    snapshot: name(value.snapshot, 'rollback point snapshot'),
    manifest: parseManifest(value.manifest),
    taken_at: timestamp(value.taken_at, 'snapshot time'),
  };
}

/** Undefined when the assistant has no release to roll back to. */
export async function readRollbackPoint(
  paths: ControlPlanePaths,
  instanceId: string,
): Promise<RollbackPoint | undefined> {
  assertInstanceId(instanceId);
  let raw: unknown;
  try {
    raw = await readOwnerOnlyJson(paths.rollbackPointFile(instanceId), 'Rollback point', 'invalid_rollback_point');
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return undefined;
    throw error;
  }
  return parseRollbackPoint(raw, instanceId);
}

/**
 * What a committed release leaves to roll back to: an update, the release it
 * left and the snapshot it took as it left it (none for one with no rollback
 * target); a rollback, nothing. A rollback reverting an update that was never
 * committed leaves the rollback point as it was. Rewritten whole each time,
 * so a settle cut short is settled again.
 */
async function settleRollbackPoint(paths: ControlPlanePaths, record: OperationRecord): Promise<void> {
  const file = paths.rollbackPointFile(record.instance_id);
  if (record.kind === 'rollback' && record.commit_point === 'record') return;
  if (record.kind === 'rollback' || record.no_rollback_target) {
    await removePrivateFile(file);
    return;
  }
  if (!record.manifest || !record.stop) throw invalid('A committed update must record its fence');
  await writePrivate(file, {
    schema_version:
      record.schema_version === OPERATION_SCHEMA.snapshot
        ? ROLLBACK_POINT_SCHEMA.snapshot
        : ROLLBACK_POINT_SCHEMA.current,
    instance_id: record.instance_id,
    release: record.from,
    snapshot: operationName(record.started_at),
    manifest: record.manifest,
    taken_at: record.stop.at,
  });
}

async function settleCommitted(
  paths: ControlPlanePaths,
  record: OperationRecord,
  recordEffect?: InstanceOperation['recordEffect'],
): Promise<OperationRecord | undefined> {
  recordEffect?.(null);
  await settleRollbackPoint(paths, record);
  recordEffect?.(true);
  return settleFollowUps(paths, record, recordEffect);
}

async function settleFollowUps(
  paths: ControlPlanePaths,
  record: OperationRecord,
  recordEffect?: InstanceOperation['recordEffect'],
): Promise<OperationRecord | undefined> {
  if (record.follow_ups.length === 0) {
    recordEffect?.(null);
    await removePrivateFile(paths.operationFile(record.instance_id));
    recordEffect?.(true);
    return undefined;
  }
  const { returning: _returning, closed: _closed, ...rest } = record;
  return writeRecord(paths, { ...rest, phase: 'committed', updated_at: new Date().toISOString() }, recordEffect);
}

function committedByRegistry(record: OperationRecord, reservation: InstanceReservation): boolean {
  return (
    record.phase !== 'committed' &&
    record.closed === undefined &&
    !record.returning &&
    record.commit_point === 'registry' &&
    sameRelease(releaseOf(reservation), record.to)
  );
}

/** Continue an open operation at its recorded target, before the registry has adopted those coordinates. */
export function operationContinuationArgv(
  instanceId: string,
  operation: Pick<OperationRecord, 'kind' | 'from' | 'to'>,
): readonly string[] {
  const argv = ['gws-ea', operation.kind, '--id', instanceId];
  if (
    operation.kind === 'update' &&
    (operation.from.release_track !== operation.to.release_track ||
      operation.from.source_remote !== operation.to.source_remote)
  )
    argv.push('--track', operation.to.release_track, '--source-remote', operation.to.source_remote);
  return argv;
}

export function recoveryCommandLine(argv: readonly string[]): string {
  return argv
    .map((argument) => (/^[a-zA-Z0-9_./:@=+-]+$/u.test(argument) ? argument : `'${argument.replaceAll("'", `'\\''`)}'`))
    .join(' ');
}

export function operationNextSteps(record: OperationRecord): OperationNextSteps {
  const id = record.instance_id;
  if (record.closed === 'failed') return { continueWith: `gws-ea update --id ${id}` };
  const continueWith = recoveryCommandLine(operationContinuationArgv(id, record));
  return record.kind === 'update' && !record.no_rollback_target
    ? { continueWith, revertWith: `gws-ea rollback --id ${id}` }
    : { continueWith };
}

export function revertClause(next: OperationNextSteps): string {
  return next.revertWith ? `, or revert it with ${next.revertWith}` : '';
}

function describeRecord(record: OperationRecord): string {
  const subject = `${record.kind === 'update' ? 'An update' : 'A rollback'} of this assistant`;
  return `${subject} to ${record.to.release_track} ${shortCommit(record.to.deployed_commit)}`;
}

/**
 * `deploying` is the release a conflicting `update` would have deployed: the
 * tool moved since staging, so only the gws-ea at the staged release can
 * continue it.
 */
function inProgress(record: OperationRecord, deploying?: ReleaseCoordinates): GwsEaError {
  const next = operationNextSteps(record);
  const staged = shortCommit(record.to.deployed_commit);
  const moved = deploying ? `, and this gws-ea deploys ${shortCommit(deploying.deployed_commit)}` : '';
  const continued = deploying ? `${next.continueWith} from the gws-ea at ${staged}` : next.continueWith;
  return new GwsEaError(
    'operation_in_progress',
    `${describeRecord(record)} is unfinished (${record.phase})${moved}. ` +
      `Continue it with ${continued}${revertClause(next)}.`,
    { details: { phase: record.phase, continueWith: next.continueWith, revertWith: next.revertWith ?? null } },
  );
}

/**
 * The clause after "failed". Only a rollback of a committed release tried to
 * return to the release it left; any other failed record had none to return to.
 */
export function failedOutcome(record: OperationRecord): string {
  return record.kind === 'rollback' && record.commit_point === 'registry'
    ? ', and so did returning to the release it left'
    : ' and left no release to return to';
}

function closedFailed(record: OperationRecord): GwsEaError {
  const id = record.instance_id;
  return new GwsEaError(
    'operation_failed',
    `${describeRecord(record)} failed${failedOutcome(record)} (${record.phase}). ` +
      `Fix it forward: update it to a newer release with gws-ea update --id ${id}, or remove it with gws-ea remove --id ${id}.`,
    { details: { phase: record.phase, continueWith: `gws-ea update --id ${id}` } },
  );
}

/** Only an unfinished record with no release to return to may be replaced by an update to another release. */
export function supersedable(record: OperationRecord, target: ReleaseCoordinates): boolean {
  return (
    record.phase !== 'committed' &&
    (record.closed === 'failed' || (record.kind === 'update' && record.no_rollback_target === true)) &&
    !sameRelease(record.to, target)
  );
}

function refusal(record: OperationRecord, intent: OperationIntent): GwsEaError | undefined {
  if (intent.command === 'update' && supersedable(record, intent.target)) return undefined;
  if (record.closed === 'failed') return closedFailed(record);
  switch (intent.command) {
    case 'rollback':
      return undefined;
    case 'update':
      if (record.kind === 'update' && sameRelease(record.to, intent.target)) return undefined;
      return inProgress(record, record.kind === 'update' ? intent.target : undefined);
    case 'create':
    case 'resume':
    case 'start':
    case 'stop':
    case 'restart':
    case 'ncl':
    case 'connect-google':
      return inProgress(record);
  }
}

/**
 * Applied by `acquireInstanceOperation` under the instance lock. An open
 * record is resolved against the registry first, and one it shows committed is
 * settled here; only then may it refuse `intent`. A record that cannot be read
 * refuses every command, since nothing can tell what it left half-done.
 */
export async function admitInstanceCommand(
  paths: ControlPlanePaths,
  reservation: InstanceReservation,
  intent: OperationIntent,
  recordEffect?: InstanceOperation['recordEffect'],
): Promise<void> {
  const record = await readOperationRecord(paths, reservation.instance_id);
  if (!record) return;
  const resolved = committedByRegistry(record, reservation)
    ? await settleCommitted(paths, record, recordEffect)
    : record;
  if (!resolved || resolved.phase === 'committed') return;
  const refused = refusal(resolved, intent);
  if (refused) throw refused;
}

/** Recovery owns the next safe command. Retrying the initiating command can contradict the durable phase. */
export class OperationRecoveryError extends GwsEaError {
  constructor(
    code: 'operation_recovery_unknown' | 'update_recovery_failed' | 'rollback_return_unfinished',
    message: string,
    readonly nextCommand: readonly string[],
    options: GwsEaErrorOptions,
  ) {
    super(code, message, options);
  }
}

export function recoveryUnavailable(instanceId: string, cause: unknown, failure: string, error: unknown): GwsEaError {
  return new OperationRecoveryError(
    'operation_recovery_unknown',
    `${failure} Recovery could not confirm the operation record. ${safeErrorMessage(error)} ` +
      `Inspect it with gws-ea status --id ${instanceId} --details before continuing.`,
    ['gws-ea', 'status', '--id', instanceId, '--details'],
    { cause },
  );
}

/**
 * Recovery's first read, the resolution the gate makes: an operation that
 * failed before it was committed may have passed its commit point anyway.
 * When the registry already names its target, the compare-and-swap ran and
 * only the writes after it failed, so the release stands and nothing may
 * revert it: this throws `cause` reported that way, naming the command whose
 * gate settles the record and runs its follow-ups. Otherwise use the durable
 * phase, including a live switch whose first journal write failed. Never
 * attempt recovery using a stale record when that evidence is unreadable.
 */
export async function operationForRecovery(operation: InstanceOperation, cause: unknown): Promise<OperationRecord> {
  operation.assertActive();
  const { paths, instanceId } = operation;
  let record: OperationRecord;
  try {
    record = await currentRecord(operation);
    if (record.phase !== 'committed' && !committedByRegistry(record, await getInstanceReservation(paths, instanceId))) {
      return await recordPublishedSwitch(operation, record);
    }
  } catch (error) {
    throw recoveryUnavailable(instanceId, cause, safeErrorMessage(cause), error);
  }
  const continueWith = `gws-ea ${record.kind} --id ${instanceId}`;
  throw new GwsEaError(
    'operation_unsettled',
    `${safeErrorMessage(cause)} Assistant ${instanceId} runs ${record.to.release_track} ${shortCommit(record.to.deployed_commit)}: ` +
      `its ${record.kind} was committed before that failed, so it stands, and ${continueWith} finishes recording it.`,
    { cause, details: { phase: record.phase, continueWith } },
  );
}

/**
 * The operation as `list` and `status` show it: read-only, lock-free, and
 * resolved against the registry the same way the gate resolves it.
 */
export async function inspectOperation(
  paths: ControlPlanePaths,
  reservation: InstanceReservation,
): Promise<OperationInspection> {
  let record: OperationRecord | undefined;
  try {
    record = await readOperationRecord(paths, reservation.instance_id);
  } catch (error) {
    if (!(error instanceof GwsEaError)) throw error;
    return { state: 'unreadable', code: error.code, message: error.message };
  }
  if (!record) return { state: 'none' };
  if (committedByRegistry(record, reservation)) record = { ...record, phase: 'committed' };
  if (record.phase === 'committed') return { state: 'committed', record };
  return { state: record.closed === 'failed' ? 'failed' : 'open', record, next: operationNextSteps(record) };
}

async function currentRecord(operation: InstanceOperation): Promise<OperationRecord> {
  operation.assertActive();
  const record = await readOperationRecord(operation.paths, operation.instanceId);
  if (!record) throw new GwsEaError('operation_missing', 'This assistant has no update or rollback under way');
  return record;
}

/**
 * pointCurrent publishes the link before the journal advances. After a crash the
 * target may already have served, so record the switch before removing that
 * evidence, replaying a restore, or deciding an update can simply be discarded.
 */
export async function readContinuingOperation(operation: InstanceOperation): Promise<OperationRecord | undefined> {
  operation.assertActive();
  const { paths, instanceId } = operation;
  const record = await readOperationRecord(paths, instanceId);
  return record && recordPublishedSwitch(operation, record);
}

async function recordPublishedSwitch(operation: InstanceOperation, record: OperationRecord): Promise<OperationRecord> {
  if (record.phase !== 'snapshotted' || record.returning || record.closed) return record;
  const { paths, instanceId } = operation;
  if ((await readCurrent(paths.instanceLayout(instanceId))) !== releaseName(record.to.deployed_commit)) return record;
  return advanceOperation(operation, 'switched');
}

/**
 * Whether an unfinished operation's target may have run: from `switched` the
 * live link may name it, so a reboot, a login, or a start that failed after
 * the service manager began it can have run it, and leaving it takes the
 * rollback rules. Before that, nothing could start it.
 */
export function targetMayHaveStarted(record: OperationRecord): boolean {
  return rank(record.phase) >= rank('switched') && record.phase !== 'committed';
}

function reverts(record: OperationRecord, start: OperationStart): boolean {
  return (
    record.kind === 'update' &&
    record.closed === undefined &&
    record.no_rollback_target === undefined &&
    targetMayHaveStarted(record) &&
    start.kind === 'rollback' &&
    sameRelease(start.from, record.to) &&
    sameRelease(start.to, record.from)
  );
}

/**
 * Record an update or rollback at `staged`, once it is decided and before
 * anything changes: staging and the preview write no record. It starts from
 * the release the registry names (a rollback reverting an uncommitted update
 * returns to it instead), and replaces in one write, so the gate never lifts:
 *
 * - a committed update's record with follow-ups left, when it is a rollback,
 *   carrying those follow-ups, so a failed rebuild never blocks going back
 *   and nothing it planned is dropped;
 * - an update whose release may have started and was never committed, when it
 *   is the rollback reverting it, which commits by its own record and keeps the
 *   update's start time, so it finds the snapshot the update took;
 * - a record with no release to return to, when it is an update to another
 *   release, which supersedes it with no release to return to either,
 *   carrying the follow-ups it left, so none is dropped.
 */
export async function beginOperation(operation: InstanceOperation, start: OperationStart): Promise<OperationRecord> {
  operation.assertActive();
  const { paths, instanceId } = operation;
  const from = parseRelease(start.from, 'from');
  const to = parseRelease(start.to, 'to');
  if (from.deployed_commit === to.deployed_commit) {
    throw invalid('An update or rollback must change the deployed commit');
  }
  const existing = await readOperationRecord(paths, instanceId);
  const now = new Date().toISOString();
  let commitPoint: OperationCommitPoint = 'registry';
  let startedAt = now;
  let followUps: readonly OperationFollowUp[] = [];
  let noRollbackTarget = start.no_rollback_target === true;
  if (existing?.phase === 'committed') {
    if (start.kind !== 'rollback') {
      throw new GwsEaError(
        'operation_follow_ups_pending',
        "This assistant's last update or rollback still has follow-ups to finish before another can start",
      );
    }
    followUps = existing.follow_ups;
  } else if (existing && reverts(existing, start)) {
    commitPoint = 'record';
    startedAt = existing.started_at;
  } else if (existing && start.kind === 'update' && supersedable(existing, to)) {
    noRollbackTarget = true;
    followUps = existing.follow_ups;
  } else if (existing) {
    throw existing.closed === 'failed' ? closedFailed(existing) : inProgress(existing);
  }
  const registered = releaseOf(await getInstanceReservation(paths, instanceId));
  if (!sameRelease(registered, commitPoint === 'record' ? to : from)) {
    throw new GwsEaError(
      'reservation_mismatch',
      "The assistant's recorded release is not the one this operation moves",
    );
  }
  return writeRecord(
    paths,
    {
      schema_version: OPERATION_SCHEMA[start.onecliDatabase ?? 'current'],
      instance_id: instanceId,
      kind: start.kind,
      commit_point: commitPoint,
      from,
      to,
      phase: 'staged',
      started_at: startedAt,
      updated_at: now,
      ...(start.manifest ? { manifest: start.manifest } : {}),
      ...(start.node_path ? { node_path: start.node_path } : {}),
      follow_ups: followUps,
      ...(noRollbackTarget ? { no_rollback_target: true as const } : {}),
    },
    operation.recordEffect,
  );
}

function assertMoving(record: OperationRecord): void {
  if (record.phase === 'committed' || record.closed || record.returning) {
    throw new GwsEaError(
      'operation_phase',
      `This ${record.kind} is ${record.closed ? 'closed' : record.returning ? 'going back' : 'committed'}; it does not move on`,
    );
  }
}

/**
 * Move an open operation to `phase`, adding `facts`. Re-entering the current
 * phase records fresh facts (a fence re-established on resume records its
 * stop again); a phase is never left backward. `committed` is reached only
 * through `commitOperationRelease`.
 */
export async function advanceOperation(
  operation: InstanceOperation,
  phase: Exclude<OperationPhase, 'committed'>,
  facts: OperationFacts = {},
): Promise<OperationRecord> {
  const record = await currentRecord(operation);
  assertMoving(record);
  if (rank(phase) < rank(record.phase)) {
    throw new GwsEaError(
      'operation_phase_regression',
      `An update or rollback cannot move back from ${record.phase} to ${phase}`,
    );
  }
  return writeRecord(
    operation.paths,
    { ...record, ...facts, phase, updated_at: new Date().toISOString() },
    operation.recordEffect,
  );
}

export async function recordOperationFacts(
  operation: InstanceOperation,
  facts: OperationFacts,
): Promise<OperationRecord> {
  const record = await currentRecord(operation);
  assertMoving(record);
  return writeRecord(
    operation.paths,
    { ...record, ...facts, updated_at: new Date().toISOString() },
    operation.recordEffect,
  );
}

/** Mark a rollback that failed as going back to the release it left; continuing it finishes the return. */
export async function beginOperationReturn(operation: InstanceOperation): Promise<OperationRecord> {
  const record = await currentRecord(operation);
  if (record.returning) return record;
  if (record.kind !== 'rollback' || record.commit_point !== 'registry' || record.phase === 'committed') {
    throw new GwsEaError('operation_phase', `Only a rollback of a committed release goes back to it`);
  }
  return writeRecord(
    operation.paths,
    { ...record, returning: true, updated_at: new Date().toISOString() },
    operation.recordEffect,
  );
}

/** Close an operation that cannot go back for fix-forward: only an update to another release replaces it. */
export async function closeOperationFailed(operation: InstanceOperation): Promise<OperationRecord> {
  const record = await currentRecord(operation);
  if (record.phase === 'committed') throw new GwsEaError('operation_phase', 'A committed operation is not closed');
  const { returning: _returning, ...rest } = record;
  return writeRecord(
    operation.paths,
    { ...rest, closed: 'failed', updated_at: new Date().toISOString() },
    operation.recordEffect,
  );
}

/** A failed close may have reached either side of rename. Recommend a new release only after a confirmed close. */
export async function closeForFixForward(
  operation: InstanceOperation,
  cause: unknown,
  failure: string,
  details?: GwsEaErrorDetails,
): Promise<never> {
  const id = operation.instanceId;
  const record = await closeOperationFailed(operation).catch((error: unknown) => {
    throw recoveryUnavailable(id, cause, `${failure} Closing the operation also failed.`, error);
  });
  const continueWith = `gws-ea update --id ${id}`;
  throw new GwsEaError(
    record.kind === 'update' ? 'update_failed' : 'rollback_return_failed',
    `${failure} Fix it forward: update it to a newer release with ${continueWith}.`,
    { cause, details: { ...details, continueWith } },
  );
}

/**
 * End an operation that will not commit: an update refused before its
 * release started, or a rollback declined or gone back. Its record is
 * deleted, unless it is a rollback that replaced a committed update with
 * follow-ups left: that update is committed again, with them, so nothing it
 * planned is dropped.
 */
export async function discardOperation(operation: InstanceOperation): Promise<void> {
  const record = await currentRecord(operation);
  if (record.phase === 'committed') throw new GwsEaError('operation_phase', 'A committed operation is not discarded');
  if (record.kind === 'rollback' && record.commit_point === 'registry' && record.follow_ups.length > 0) {
    await settleFollowUps(operation.paths, {
      schema_version: record.schema_version,
      instance_id: record.instance_id,
      kind: 'update',
      commit_point: 'registry',
      from: record.to,
      to: record.from,
      phase: 'committed',
      started_at: record.started_at,
      updated_at: record.updated_at,
      follow_ups: record.follow_ups,
    });
    return;
  }
  operation.recordEffect?.(null);
  await removePrivateFile(operation.paths.operationFile(operation.instanceId));
  operation.recordEffect?.(true);
}

/**
 * The commit point: once verified, the registry compare-and-swap moves the
 * reservation to the target (unless the registry already names it, after a
 * crash right after the swap), then the rollback point is settled and the
 * record becomes `committed`, releasing the gate. Returns what is left to
 * follow up, or undefined once the record is deleted because nothing is.
 */
export async function commitOperationRelease(operation: InstanceOperation): Promise<OperationRecord | undefined> {
  const record = await currentRecord(operation);
  if (record.phase === 'committed') return record;
  if (record.phase !== 'verified' || record.returning || record.closed) {
    throw new GwsEaError(
      'operation_phase',
      `An update or rollback is committed only once verified; this one is at ${record.phase}`,
    );
  }
  const { paths, instanceId } = operation;
  const registered = releaseOf(await getInstanceReservation(paths, instanceId));
  if (!sameRelease(registered, record.to)) {
    if (record.commit_point === 'record') {
      throw new GwsEaError(
        'reservation_mismatch',
        "The assistant's recorded release is not the one this rollback restores",
      );
    }
    operation.recordEffect?.(null);
    await swapInstanceRelease(paths, instanceId, record.from, record.to);
    operation.recordEffect?.(true);
  }
  return settleCommitted(paths, record, operation.recordEffect);
}

/** Add follow-ups to a committed operation's, each at most once: a rebuild records the image it displaces first. */
export async function addFollowUps(
  operation: InstanceOperation,
  followUps: readonly OperationFollowUp[],
): Promise<OperationRecord> {
  const record = await currentRecord(operation);
  if (record.phase !== 'committed') throw new GwsEaError('operation_phase', 'Follow-ups run once committed');
  return writeRecord(
    operation.paths,
    {
      ...record,
      follow_ups: planFollowUps(record.follow_ups, followUps),
      updated_at: new Date().toISOString(),
    },
    operation.recordEffect,
  );
}

/** The record is deleted with the last follow-up; returns what is left. */
export async function completeFollowUp(
  operation: InstanceOperation,
  followUp: OperationFollowUp,
): Promise<OperationRecord | undefined> {
  const record = await currentRecord(operation);
  if (record.phase !== 'committed') throw new GwsEaError('operation_phase', 'Follow-ups run once committed');
  const done = followUpKey(followUp);
  return settleFollowUps(
    operation.paths,
    {
      ...record,
      follow_ups: record.follow_ups.filter((pending) => followUpKey(pending) !== done),
    },
    operation.recordEffect,
  );
}

/**
 * The commits the live link may name: the registry's, and while an update or
 * rollback is open or closed failed, either release it moves between.
 */
export function liveCheckoutCommits(
  reservation: InstanceReservation,
  record: OperationRecord | undefined,
): readonly string[] {
  const commits = new Set([reservation.deployed_commit]);
  if (record && record.phase !== 'committed') {
    commits.add(record.from.deployed_commit);
    commits.add(record.to.deployed_commit);
  }
  return [...commits];
}

/** The view an update stages from, before it writes its record. */
export function reservationAt(reservation: InstanceReservation, release: ReleaseCoordinates): InstanceReservation {
  return { ...reservation, ...releaseOf(release) };
}
