/**
 * `update` on the release layout: an assistant built as create leaves it
 * (`state/` with a closed central database, its release staged and kept, the
 * live link naming it) gets the tool's release staged beside the running
 * one, then is fenced, snapshotted, switched, started, verified, and
 * committed, its state never moved. Git, tar, SQLite, and the files are
 * real; the service manager, Docker and OneCLI, `ps`, `lsof`, the release's
 * install, build, migration, and tripwire scripts, the host's status and
 * its Google Chat health, and `ncl` are faked at their boundaries.
 */
import { readlinkSync } from 'node:fs';
import { mkdir, readdir, readFile, readlink, rm, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

import Database from 'better-sqlite3';
import { SqliteDriver } from '../db/drivers/sqlite.js';
import type { Session } from '../types.js';
import { BrowserStore, browserRequestId } from '../modules/gws-ea-browser/db.js';
import { ErrandControlCoordinator } from '../modules/gws-ea-browser/errands.js';
import {
  browserErrandFkRepointMigration,
  browserErrandsMigration,
  browserQueueMigration,
} from '../modules/gws-ea-browser/migration.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WhatsAppAuthStore } from '../modules/gws-ea-whatsapp/auth-store.js';
import { writeWhatsAppLink } from '../modules/gws-ea-whatsapp/paths.js';

import { LAUNCHER_PINS } from './pins.js';
import {
  ADDED_MIGRATION,
  applying,
  assistant,
  cli,
  converse,
  DEPLOYED_GATEWAY,
  dependencies,
  exists,
  FAILING_MIGRATION,
  git,
  IMAGE_BYTES,
  imageBase,
  killDuringUpdate,
  layoutOf,
  LIVE_MIGRATIONS,
  LOCKFILE,
  machine,
  MAIN_FOLDER,
  MAIN_SKILLS,
  mainTemplate,
  MEMORY,
  messages,
  NEW_IMAGE,
  nextRelease,
  reboot,
  release,
  releaseAgentImageKey,
  RELEASE_GATEWAY,
  releaseTag,
  removeTemporaryRoots,
  repositoryImages,
  SERVICE,
  serviceDefinitionFile,
  snapshot,
  status,
  temporaryRoot,
  world,
  write,
  type Machine,
  type Release,
  type World,
} from './testing/cutover-fixture.js';
import { expectResultContract } from './testing/result-contract.js';
import { openCutoverHost, switchTo } from './cutover.js';
import { acquireInstanceOperation } from './journal.js';
import * as operations from './operation.js';
import { readOperationRecord, readRollbackPoint, type OperationPhase } from './operation.js';
import type { SanitizedCommandRunner } from './process.js';
import * as registry from './registry.js';
import { getInstanceReservation } from './registry.js';
import { fence, releaseName } from './release-layout.js';
import type { RollbackPreview } from './rollback.js';
import { launchInstanceHost, loadInstanceRuntimeConfig, type InstanceRuntimeConfig } from './service.js';
import { GwsEaError, PROVISION_STEPS, releaseOf, type ReleaseCoordinates } from './types.js';
import {
  continueUpdate,
  dryRunReleaseMigrations,
  prepareUpdate,
  resolveUpdateIntent,
  updatePreviewLines,
  type StagedUpdate,
  type UpdateDependencies,
  type UpdatePreview,
} from './update.js';
import { readCentralMigrations } from './verify.js';

/**
 * Kill the process once the operation record is written at `phase`, or once
 * a snapshot's record is written into the copy it is building, as a crash
 * then would; or fail the write of the committed record once, as a full disk
 * fails it, right after the registry's compare-and-swap.
 */
const records = vi.hoisted(() => ({
  killAfter: undefined as string | undefined,
  killAtSnapshot: false,
  reached: undefined as (() => void) | undefined,
  failCommitted: false,
  failClose: false,
  switchFailures: [] as GwsEaError[],
}));
vi.mock('../community-portal/private-file.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../community-portal/private-file.js')>();
  const writePrivate: typeof actual.writePrivate = async (file, value) => {
    const phase = typeof value === 'object' && value !== null && 'phase' in value ? value.phase : undefined;
    const record = file.endsWith('/operation.json');
    if (
      record &&
      records.failClose &&
      typeof value === 'object' &&
      value !== null &&
      'closed' in value &&
      value.closed === 'failed'
    ) {
      throw new GwsEaError('journal_write_failed', 'Cannot close the update.');
    }
    if (record && phase === 'switched' && records.switchFailures.length) throw records.switchFailures.shift();
    if (records.failCommitted && record && phase === 'committed') {
      records.failCommitted = false;
      throw Object.assign(new Error(`ENOSPC: no space left on device, write '${file}'`), { code: 'ENOSPC' });
    }
    await actual.writePrivate(file, value);
    const snapshotting = records.killAtSnapshot && file.endsWith('/snapshot.json');
    if (snapshotting || (record && phase !== undefined && phase === records.killAfter)) {
      records.killAfter = undefined;
      records.killAtSnapshot = false;
      records.reached?.();
      await new Promise(() => undefined);
    }
  };
  return { ...actual, writePrivate };
});

afterEach(removeTemporaryRoots);
afterEach(() => {
  records.killAfter = undefined;
  records.killAtSnapshot = false;
  records.switchFailures.length = 0;
  records.failCommitted = false;
  records.failClose = false;
});

/** Each case clones, fetches, and stages real Git repositories, which a loaded machine slows. */
const GIT_HEAVY = { timeout: 60_000 } as const;

/** Stage an update of `runtime`'s assistant under its instance lock, as the command does. */
async function stage(host: Machine, runtime: InstanceRuntimeConfig, deps: UpdateDependencies): Promise<StagedUpdate> {
  const intent = await resolveUpdateIntent(host.paths, { instanceId: runtime.instance_id }, deps);
  const operation = await acquireInstanceOperation(host.paths, runtime.instance_id, {
    command: 'update',
    target: intent.target,
  });
  if (!operation) throw new Error('The test instance operation was busy');
  try {
    return await prepareUpdate(operation, intent, deps);
  } finally {
    operation.release();
  }
}

/** Run an update, killing it once its record is written at `phase`. */
async function killAfter(
  phase: OperationPhase,
  host: Machine,
  runtime: InstanceRuntimeConfig,
  state: World,
  next: Release,
): Promise<void> {
  records.killAfter = phase;
  records.reached = () => state.reached?.();
  await killDuringUpdate(host, runtime, state, next);
}

/**
 * The assistant once an update from the machine's first release to `to` is
 * committed and finished: the registry and the live link name `to`, whose
 * tripwire its own script stamped; the release it left is the rollback
 * point, with the snapshot the update took; its host runs `to`'s image tag;
 * and nothing of the update is left open.
 */
async function expectUpdated(host: Machine, runtime: InstanceRuntimeConfig, to: Release, state: World) {
  const id = runtime.instance_id;
  const layout = layoutOf(host, runtime);
  expect(releaseOf(await getInstanceReservation(host.paths, id))).toEqual(release(host, to.commit));
  expect(await readlink(layout.current)).toBe(releaseName(to.commit));
  expect(git(runtime.checkout_root, 'rev-parse', 'HEAD')).toBe(to.commit);
  expect(git(runtime.checkout_root, 'status', '--porcelain', '--untracked-files=all')).toBe('');
  expect(JSON.parse(await readFile(path.join(runtime.state_root, 'data', 'upgrade-state.json'), 'utf8'))).toEqual({
    commit: to.commit,
    via: 'gws-ea',
  });
  const point = await readRollbackPoint(host.paths, id);
  expect(point?.release).toEqual(release(host, host.first));
  expect(await exists(layout.snapshot(point!.snapshot))).toBe(true);
  expect(await exists(layout.release(releaseName(host.first)))).toBe(true);
  expect(await readOperationRecord(host.paths, id)).toBeUndefined();
  expect(state.tags.has(releaseTag(runtime, to.commit))).toBe(true);
  expect(state.tags.has(releaseTag(runtime, host.first))).toBe(true);
  expect(repositoryImages(state, imageBase(runtime)).untagged).toEqual([]);
  expect(state.running).toBe(true);
}

describe('staging an update while the assistant serves', GIT_HEAVY, () => {
  it('returns the staged no-input preview and retains preparation while the serving release stays unchanged', async () => {
    const host = await machine();
    const runtime = await assistant(host);
    const next = await nextRelease(host);
    const state = world(runtime, applying(ADDED_MIGRATION));
    const layout = layoutOf(host, runtime);
    const before = await snapshot(layout.state);
    const confirmUpdate = vi.fn(async () => true);
    const { run, out, err } = cli(host, state, next, runtime, { confirmUpdate });
    expect(await run(['update', '--id', runtime.instance_id, '--no-input', '--json'])).toBe(10);
    const result: unknown = JSON.parse(out.join('\n'));
    expectResultContract('update', result);
    expect(result).toMatchObject({
      outcome: 'paused',
      changed: true,
      data: {
        instance_id: runtime.instance_id,
        staging: { retained: true, release: release(host, next.commit) },
        preview: {
          instanceId: runtime.instance_id,
          from: release(host, host.first),
          to: release(host, next.commit),
          migrations: [ADDED_MIGRATION],
          gateway: { currentVersion: LAUNCHER_PINS.onecliGateway, releaseVersion: LAUNCHER_PINS.onecliGateway },
        },
      },
      error: { code: 'confirmation_required' },
      next_actions: [{ kind: 'command', argv: ['gws-ea', 'update', '--id', runtime.instance_id, '--yes'] }],
    });
    expect(confirmUpdate).not.toHaveBeenCalled();
    expect(err.join('\n')).toContain('Preparing the new release');
    expect(await snapshot(layout.state)).toEqual(before);
    expect(await readlink(layout.current)).toBe(releaseName(host.first));
    expect(await exists(layout.receipt(releaseName(next.commit)))).toBe(true);
    expect(await readOperationRecord(host.paths, runtime.instance_id)).toBeUndefined();
  });

  it('includes the gateway versions in the published JSON result of a successful update', async () => {
    const host = await machine();
    const runtime = await assistant(host, { onecliGatewayVersion: '1.42.0' });
    const next = await nextRelease(host);
    const { run, out } = cli(host, world(runtime), next, runtime);

    expect(await run(['update', '--id', runtime.instance_id, '--yes', '--json'])).toBe(0);
    const result: unknown = JSON.parse(out.join('\n'));
    expectResultContract('update', result);
    expect(result).toMatchObject({
      outcome: 'succeeded',
      data: {
        preview: { gateway: { currentVersion: '1.42.0', releaseVersion: LAUNCHER_PINS.onecliGateway } },
        update: { kind: 'updated' },
      },
    });
  });

  it("stages the tool's release in its own folder, writing nothing into the assistant's state, and previews it", async () => {
    const host = await machine();
    const runtime = await assistant(host, { gateway: DEPLOYED_GATEWAY });
    const next = await nextRelease(host);
    const state = world(runtime, applying(ADDED_MIGRATION));
    const layout = layoutOf(host, runtime);
    const before = await snapshot(layout.state);

    const staged = await stage(host, runtime, dependencies(state, next, runtime));

    const id = runtime.instance_id;
    expect(staged.preview).toEqual({
      instanceId: id,
      from: release(host, host.first),
      to: release(host, next.commit),
      migrations: [ADDED_MIGRATION],
      gateway: {
        current: DEPLOYED_GATEWAY,
        release: RELEASE_GATEWAY,
        currentVersion: LAUNCHER_PINS.onecliGateway,
        releaseVersion: LAUNCHER_PINS.onecliGateway,
      },
      groupImages: [{ id: 'ag-research', name: 'research' }],
      agentRunnerLockChanged: false,
      sessionSchemaChanged: false,
    });
    // It served throughout, and staging wrote nothing into its state: the dry run ran on a copy in the release.
    expect(state.running).toBe(true);
    expect(state.events).toEqual(['setup install', 'setup build']);
    expect(await snapshot(layout.state)).toEqual(before);
    expect(await readlink(layout.current)).toBe(releaseName(host.first));
    // The release is complete in its own folder, linked to the state, its receipt kept last.
    const staging = layout.release(releaseName(next.commit));
    expect(git(staging, 'rev-parse', 'HEAD')).toBe(next.commit);
    expect(await readlink(path.join(staging, 'data'))).toBe(path.join('..', 'state', 'data'));
    expect(JSON.parse(await readFile(layout.receipt(releaseName(next.commit)), 'utf8'))).toMatchObject({
      instance_id: id,
      deployed_commit: next.commit,
    });
    // Its image was built hermetically and labeled with its key, under the release's own tag.
    const key = releaseAgentImageKey(next);
    expect(state.labels.get(state.tags.get(releaseTag(runtime, next.commit))!)).toBe(key);
    expect(repositoryImages(state, imageBase(runtime)).untagged).toEqual([]);
    // Nothing is recorded until the operator confirms.
    expect(await readOperationRecord(host.paths, id)).toBeUndefined();
    expect(staged.manifest).toEqual({ central_migrations: [...LIVE_MIGRATIONS], session_tables: {} });

    const preview = updatePreviewLines(staged.preview).join('\n');
    expect(preview).toContain(`dogfood ${host.first.slice(0, 12)}`);
    expect(preview).toContain(`dogfood ${next.commit.slice(0, 12)}`);
    expect(preview).toContain(ADDED_MIGRATION);
    expect(preview).toContain(`${DEPLOYED_GATEWAY} → ${RELEASE_GATEWAY}`);
    expect(preview).toContain('research (ag-research)');
    expect(preview).toMatch(/failure after it starts may restore the pre-update snapshot/u);
  });

  it.each([
    [
      'only the session-schema sources',
      { 'src/mailbox/sqlite/session-db.ts': '// session columns 2\n' },
      { sessionSchemaChanged: true, agentRunnerLockChanged: false },
    ],
    [
      'only the agent-runner lockfile',
      { [LOCKFILE]: 'lock 2\n' },
      { sessionSchemaChanged: false, agentRunnerLockChanged: true },
    ],
  ] as const)('previews a release that changes %s for what it is', async (_label, files, expected) => {
    const host = await machine();
    const runtime = await assistant(host);
    const next = await nextRelease(host, files);

    const staged = await stage(host, runtime, dependencies(world(runtime), next, runtime));

    expect(staged.preview).toMatchObject({ ...expected, migrations: [] });
  });

  it('reuses a release an earlier staging completed, with the dry run it kept, staging nothing again', async () => {
    const host = await machine();
    const runtime = await assistant(host);
    const next = await nextRelease(host);
    const state = world(runtime, applying(ADDED_MIGRATION));
    await stage(host, runtime, dependencies(state, next, runtime));
    expect(state.setups).toHaveLength(2);

    const again = await stage(host, runtime, dependencies(state, next, runtime));

    expect(again.preview.migrations).toEqual([ADDED_MIGRATION]);
    expect(state.setups).toHaveLength(2);
  });

  it('keeps nothing live changed and records nothing when the agent image build fails', async () => {
    const host = await machine();
    const runtime = await assistant(host);
    const next = await nextRelease(host, NEW_IMAGE);
    const state = world(runtime);
    state.buildFails = true;
    const layout = layoutOf(host, runtime);
    const before = await snapshot(layout.state);

    await expect(stage(host, runtime, dependencies(state, next, runtime))).rejects.toMatchObject({
      code: 'command_failed',
    });

    expect(await snapshot(layout.state)).toEqual(before);
    expect(state.running).toBe(true);
    expect(await readOperationRecord(host.paths, runtime.instance_id)).toBeUndefined();
    // Left incomplete, without its receipt, for the next update to stage again.
    expect(await exists(layout.receipt(releaseName(next.commit)))).toBe(false);
  });

  it('refuses a release whose migrations fail on a copy of the database, naming them, with nothing live changed', async () => {
    const host = await machine();
    const runtime = await assistant(host);
    const next = await nextRelease(host);
    const state = world(runtime, (file) => {
      applying(ADDED_MIGRATION)(file);
      throw new GwsEaError('command_failed', 'pnpm exited with code 1', {
        details: { exitCode: 1, stderrTail: `Error: migration ${FAILING_MIGRATION} left FK violations` },
      });
    });

    await expect(stage(host, runtime, dependencies(state, next, runtime))).rejects.toMatchObject({
      code: 'migration_dry_run_failed',
      message: expect.stringContaining(ADDED_MIGRATION),
      details: { stderrTail: expect.stringContaining(FAILING_MIGRATION), applied: [ADDED_MIGRATION] },
    });
    expect(readCentralMigrations(runtime.state_root)).toEqual([...LIVE_MIGRATIONS]);
  });

  it('refuses a live release with tracked edits, naming them, and stages nothing', async () => {
    const host = await machine();
    const runtime = await assistant(host);
    const next = await nextRelease(host);
    await write(runtime.checkout_root, 'release.txt', 'patched in place\n');
    const state = world(runtime);

    await expect(stage(host, runtime, dependencies(state, next, runtime))).rejects.toMatchObject({
      code: 'deployment_checkout_modified',
      message: expect.stringContaining('release.txt'),
    });

    expect(await exists(layoutOf(host, runtime).release(releaseName(next.commit)))).toBe(false);
  });

  it('refuses before staging when the disk cannot hold the staged release, a snapshot of its state, and a new image', async () => {
    const host = await machine();
    const runtime = await assistant(host);
    const next = await nextRelease(host, NEW_IMAGE);
    const state = world(runtime);
    const measured: string[] = [];
    const deps: UpdateDependencies = {
      ...dependencies(state, next, runtime),
      freeBytes: async (directory) => {
        measured.push(directory);
        return IMAGE_BYTES;
      },
    };

    const refusal = stage(host, runtime, deps);

    await expect(refusal).rejects.toMatchObject({ code: 'insufficient_disk' });
    await expect(refusal).rejects.toSatisfy(
      (error: GwsEaError) => typeof error.details?.needed === 'number' && error.details.needed > IMAGE_BYTES,
    );
    expect(await exists(layoutOf(host, runtime).release(releaseName(next.commit)))).toBe(false);
    // Measured where the snapshot goes: the filesystem holding the physical state.
    expect(measured).toEqual([runtime.state_root]);
  });

  it('refuses an assistant whose create has not finished, naming resume', async () => {
    const host = await machine();
    const runtime = await assistant(host);
    const next = await nextRelease(host);
    const journal = JSON.parse(await readFile(host.paths.journalFile(runtime.instance_id), 'utf8')) as {
      steps: Record<string, unknown>;
    };
    delete journal.steps[PROVISION_STEPS.at(-1)!];
    await writeFile(host.paths.journalFile(runtime.instance_id), JSON.stringify(journal), { mode: 0o600 });

    await expect(stage(host, runtime, dependencies(world(runtime), next, runtime))).rejects.toMatchObject({
      code: 'instance_not_created',
      message: expect.stringContaining(`gws-ea resume --id ${runtime.instance_id}`),
    });
  });
});

/** The inode of the central database, which a switch never moves or copies. */
async function centralInode(runtime: InstanceRuntimeConfig): Promise<number> {
  return (await stat(path.join(runtime.state_root, 'data', 'v2.db'))).ino;
}

/** Main's shared skills, as the assistant's central database records them. */
function mainSkills(runtime: InstanceRuntimeConfig): unknown {
  const database = new Database(path.join(runtime.state_root, 'data', 'v2.db'), { readonly: true });
  try {
    const row = database.prepare("SELECT skills FROM container_configs WHERE agent_group_id = 'ag-main'").get() as {
      skills: string | null;
    };
    return row.skills === null ? null : (JSON.parse(row.skills) as unknown);
  } finally {
    database.close();
  }
}

describe('gws-ea update', GIT_HEAVY, () => {
  it("switches the assistant to the tool's release without moving its state, keeping the release it left to roll back to", async () => {
    const host = await machine();
    const runtime = await assistant(host);
    const voicePolicy = path.join(host.paths.configRoot, 'voice.json');
    const modelFile = path.join(host.paths.stateRoot, 'voice', 'shared-model.bin');
    const voiceRecord = JSON.stringify({ schemaVersion: 1, enabled: true, installationDir: path.dirname(modelFile) });
    await mkdir(path.dirname(modelFile), { recursive: true, mode: 0o700 });
    await writeFile(modelFile, 'shared immutable model');
    await writeFile(voicePolicy, voiceRecord, { mode: 0o600 });
    await converse(runtime, 'm1', 'm2');
    const next = await nextRelease(host, NEW_IMAGE);
    const state = world(runtime);
    const inode = await centralInode(runtime);
    const displaced = state.tags.get(`${imageBase(runtime)}:ag-research`)!;
    const { run, transcript: out } = cli(host, state, next, runtime);

    expect(await run(['update', '--id', runtime.instance_id, '--yes'])).toBe(0);

    await expectUpdated(host, runtime, next, state);
    expect(await readFile(voicePolicy, 'utf8')).toBe(voiceRecord);
    expect(await readFile(modelFile, 'utf8')).toBe('shared immutable model');
    expect(await readFile(path.join(runtime.state_root, '.env'), 'utf8')).toContain(
      `GWS_EA_VOICE_POLICY_FILE=${voicePolicy}`,
    );
    // The state stayed where it was, whole: the release reaches it through its links.
    expect(await centralInode(runtime)).toBe(inode);
    expect(messages(runtime.state_root)).toEqual(['m1', 'm2']);
    expect(await readFile(path.join(runtime.checkout_root, MEMORY), 'utf8')).toContain('mornings');
    // Offline only for the switch: staged while serving, then stopped once, started once.
    expect(state.events).toEqual(['setup install', 'setup build', 'build', 'stop running', 'start']);
    // The snapshot is a copy of the state as the release it left last wrote it.
    const point = await readRollbackPoint(host.paths, runtime.instance_id);
    const snapshotted = layoutOf(host, runtime).snapshot(point!.snapshot);
    expect(messages(snapshotted)).toEqual(['m1', 'm2']);
    expect((await stat(path.join(snapshotted, 'data', 'v2.db'))).ino).not.toBe(inode);
    expect(point?.manifest.central_migrations).toEqual([...LIVE_MIGRATIONS]);
    // Main's skills were reconciled through its own host, and the group image rebuilt on the release's image.
    expect(state.skills).toEqual([['agent-browser']]);
    expect(state.rebuilds.map((rebuild) => rebuild.args)).toEqual([
      ['groups', 'restart', '--id', 'ag-research', '--rebuild'],
    ]);
    expect(state.ids.has(displaced)).toBe(false);
    expect(out).toContain(`Assistant ${runtime.instance_id} was updated to dogfood ${next.commit.slice(0, 12)}.`);
  });

  it("reaches main with a release's changed list of shared skills, its template never stamped again", async () => {
    const host = await machine();
    const runtime = await assistant(host);
    const main = await snapshot(path.join(runtime.state_root, MAIN_FOLDER));
    const next = await nextRelease(host, {
      [MAIN_SKILLS]: `${JSON.stringify(['agent-browser', 'gmail'])}\n`,
      ...mainTemplate('2'),
    });
    const state = world(runtime);

    expect(await cli(host, state, next, runtime).run(['update', '--id', runtime.instance_id, '--yes'])).toBe(0);

    expect(mainSkills(runtime)).toEqual(['agent-browser', 'gmail']);
    expect(await snapshot(path.join(runtime.state_root, MAIN_FOLDER))).toEqual(main);
  });

  it('prunes the release before the rollback point, its kept files, image tag, and snapshot, and a saved file still resolves', async () => {
    const host = await machine();
    const runtime = await assistant(host);
    const layout = layoutOf(host, runtime);
    // A file saved under the first release, recorded by its place in the data directory.
    const saved = path.join('gws-ea', 'inbox', 'thread-1', 'notes.txt');
    await write(path.join(runtime.checkout_root, 'data'), saved, 'saved under the first release\n');
    const second = await nextRelease(host, NEW_IMAGE);
    const state = world(runtime);
    expect(await cli(host, state, second, runtime).run(['update', '--id', runtime.instance_id, '--yes'])).toBe(0);
    const firstSnapshot = (await readRollbackPoint(host.paths, runtime.instance_id))!.snapshot;
    const third = await nextRelease(host, { 'container/Dockerfile': 'FROM scratch\nRUN false\n' });

    expect(await cli(host, state, third, runtime).run(['update', '--id', runtime.instance_id, '--yes'])).toBe(0);

    const first = releaseName(host.first);
    expect(await exists(layout.release(first))).toBe(false);
    expect(await exists(layout.kept(first))).toBe(false);
    expect(state.tags.has(releaseTag(runtime, host.first))).toBe(false);
    expect(await exists(layout.snapshot(firstSnapshot))).toBe(false);
    const point = await readRollbackPoint(host.paths, runtime.instance_id);
    expect(point?.release).toEqual(release(host, second.commit));
    expect(await readdir(path.join(layout.root, 'snapshots'))).toEqual([point!.snapshot]);
    expect(await readFile(path.join(runtime.checkout_root, 'data', saved), 'utf8')).toBe(
      'saved under the first release\n',
    );
    expect(repositoryImages(state, imageBase(runtime)).untagged).toEqual([]);
  });

  it('gives a second assistant updated to the same release the image the first built: no build, no new image', async () => {
    const host = await machine();
    const a = await assistant(host);
    const b = await assistant(host, { port: 38_001 });
    const next = await nextRelease(host, NEW_IMAGE);
    const state = world(a);
    for (const tag of [releaseTag(b, host.first), `${imageBase(b)}:ag-research`]) {
      state.tags.set(tag, state.tags.get(tag.startsWith(imageBase(b)) ? releaseTag(a, host.first) : tag) ?? tag);
    }
    state.tags.set(`${imageBase(b)}:ag-research`, state.tags.get(`${imageBase(a)}:ag-research`)!);
    expect(await cli(host, state, next, a).run(['update', '--id', a.instance_id, '--yes'])).toBe(0);
    const built = state.tags.get(releaseTag(a, next.commit))!;
    const builds = state.commands.filter((command) => command.command === 'bash').length;

    expect(await cli(host, state, next, b).run(['update', '--id', b.instance_id, '--yes'])).toBe(0);

    expect(state.commands.filter((command) => command.command === 'bash')).toHaveLength(builds);
    expect(state.tags.get(releaseTag(b, next.commit))).toBe(built);
  });

  it('stands by a release the registry committed when the record write after it fails, and update settles it', async () => {
    const host = await machine();
    const runtime = await assistant(host);
    const next = await nextRelease(host);
    const state = world(runtime);
    const id = runtime.instance_id;
    const { run, err, out } = cli(host, state, next, runtime);
    records.failCommitted = true;

    expect(await run(['update', '--id', id, '--yes'])).toBe(1);

    expect(records.failCommitted).toBe(false);
    const summary = err.join('\n');
    expect(summary).toContain(
      `Assistant ${id} runs dogfood ${next.commit.slice(0, 12)}: its update was committed before that failed, so it stands, and gws-ea update --id ${id} finishes recording it.`,
    );
    expect(summary).not.toContain('rolled back');
    expect(releaseOf(await getInstanceReservation(host.paths, id))).toEqual(release(host, next.commit));
    expect((await readOperationRecord(host.paths, id))?.phase).toBe('verified');
    const checks = state.healthWaits.length;

    expect(await run(['update', '--id', id, '--yes'])).toBe(0);

    // The gate settled it, rollback point included, and ran its follow-ups, without verifying again.
    expect(state.healthWaits).toHaveLength(checks);
    await expectUpdated(host, runtime, next, state);
    expect(out).toContain(`Assistant ${id} runs dogfood ${next.commit.slice(0, 12)}; its update is finished.`);
  });

  it("allows a killed host's claim lease when the stop was not graceful", async () => {
    const host = await machine();
    const runtime = await assistant(host);
    const next = await nextRelease(host);
    const state = world(runtime);
    // The host leaves its lease live: killed, it never marked itself stopped.
    const database = new Database(path.join(runtime.state_root, 'data', 'v2.db'));
    try {
      database.exec(
        'CREATE TABLE host_instances (instance_id TEXT PRIMARY KEY, lease_expires_at TEXT NOT NULL, stopped_at TEXT)',
      );
      database.prepare('INSERT INTO host_instances VALUES (?, ?, NULL)').run('host-1', '2999-01-01T00:00:00.000Z');
    } finally {
      database.close();
    }

    expect(await cli(host, state, next, runtime).run(['update', '--id', runtime.instance_id, '--yes'])).toBe(0);

    expect(state.healthWaits.at(-1)).toBe(150_000);
  });

  it('keeps a failed image rebuild as a follow-up that leaves the release in place, and retries it next time', async () => {
    const host = await machine();
    const runtime = await assistant(host);
    const next = await nextRelease(host);
    const state = world(runtime);
    state.rebuildFails = true;
    const displaced = state.tags.get(`${imageBase(runtime)}:ag-research`)!;
    const { run, err, out } = cli(host, state, next, runtime);

    expect(await run(['update', '--id', runtime.instance_id, '--yes'])).toBe(1);

    expect(err.join('\n')).toContain("rebuilding agent group ag-research's image");
    expect(releaseOf(await getInstanceReservation(host.paths, runtime.instance_id))).toEqual(
      release(host, next.commit),
    );
    // The image the rebuild displaces was recorded before it ran, and is reclaimed only once the rebuild succeeds.
    expect((await readOperationRecord(host.paths, runtime.instance_id))?.follow_ups).toEqual([
      { kind: 'rebuild_group_image', agent_group_id: 'ag-research' },
      { kind: 'prune' },
      { kind: 'reclaim_image', image_id: displaced },
    ]);
    expect(state.ids.has(displaced)).toBe(true);
    const observed = await status(host, state, next, runtime);
    expect(observed.operation).toMatchObject({ state: 'committed', follow_ups: expect.any(Array) });
    delete state.rebuildFails;

    expect(await run(['update', '--id', runtime.instance_id, '--yes'])).toBe(0);

    await expectUpdated(host, runtime, next, state);
    expect(out).toContain(
      `Assistant ${runtime.instance_id} runs dogfood ${next.commit.slice(0, 12)}; its update is finished.`,
    );
  });

  it("updates one assistant without touching another's release, state, or service", async () => {
    const host = await machine();
    const a = await assistant(host);
    const b = await assistant(host, { port: 38_001 });
    for (const runtime of [a, b]) {
      const directory = path.join(host.paths.instanceRoot(runtime.instance_id), 'secrets/whatsapp');
      await writeWhatsAppLink(directory, {
        schema_version: 1,
        state: 'connected',
        number: runtime === a ? '+15550000000' : '+15550000001',
      });
      const auth = new WhatsAppAuthStore(directory);
      auth.saveCreds({ registered: true });
      auth.close();
    }
    const privateFile = path.join(host.paths.instanceRoot(a.instance_id), 'secrets/whatsapp/auth.sqlite');
    const privateBefore = await readFile(privateFile);
    const next = await nextRelease(host);
    const bRoot = host.paths.instanceRoot(b.instance_id);
    const before = await snapshot(bRoot);
    const state = world(a);

    expect(await cli(host, state, next, a).run(['update', '--id', a.instance_id, '--yes'])).toBe(0);

    expect(await snapshot(bRoot)).toEqual(before);
    expect(await readFile(privateFile)).toEqual(privateBefore);
    expect(releaseOf(await getInstanceReservation(host.paths, b.instance_id))).toEqual(release(host, host.first));
    expect(state.commands.some((command) => JSON.stringify(command).includes(b.install_id))).toBe(false);
  });

  it('refuses a stopped assistant naming gws-ea start, staging nothing', async () => {
    const host = await machine();
    const runtime = await assistant(host);
    const next = await nextRelease(host);
    const state = world(runtime);
    state.loaded = false;
    state.running = false;
    const { run, err } = cli(host, state, next, runtime);

    expect(await run(['update', '--id', runtime.instance_id, '--yes'])).toBe(1);

    expect(err.join('\n')).toContain(`start it with gws-ea start --id ${runtime.instance_id}`);
    expect(await exists(layoutOf(host, runtime).release(releaseName(next.commit)))).toBe(false);
  });

  it('refuses an assistant that is turned off, naming gws-ea start and staging nothing', async () => {
    const host = await machine();
    const runtime = await assistant(host);
    const next = await nextRelease(host);
    const state = world(runtime);
    Object.assign(state, { disabled: true, loaded: false, running: false });
    const { run, err } = cli(host, state, next, runtime);

    expect(await run(['update', '--id', runtime.instance_id, '--yes'])).toBe(1);

    expect(err.join('\n')).toContain(`It is turned off; start it with gws-ea start --id ${runtime.instance_id}`);
    expect(await exists(layoutOf(host, runtime).release(releaseName(next.commit)))).toBe(false);
    expect(state.running).toBe(false);
  });

  it('refuses an assistant turned off with follow-ups left, running none of them', async () => {
    const host = await machine();
    const runtime = await assistant(host);
    const next = await nextRelease(host, NEW_IMAGE);
    const state = world(runtime);
    state.rebuildFails = true;
    expect(await cli(host, state, next, runtime).run(['update', '--id', runtime.instance_id, '--yes'])).toBe(1);
    const pending = (await readOperationRecord(host.paths, runtime.instance_id))?.follow_ups;
    expect(pending).toContainEqual({ kind: 'rebuild_group_image', agent_group_id: 'ag-research' });
    delete state.rebuildFails;
    Object.assign(state, { disabled: true, loaded: false, running: false });
    const { run, err } = cli(host, state, next, runtime);

    expect(await run(['update', '--id', runtime.instance_id, '--yes'])).toBe(1);

    expect(err.join('\n')).toContain(`start it with gws-ea start --id ${runtime.instance_id}`);
    expect((await readOperationRecord(host.paths, runtime.instance_id))?.follow_ups).toEqual(pending);
    expect(state.running).toBe(false);
  });

  it('lets a stopped assistant that is not off retry its follow-ups, refusing only one that is off', async () => {
    const host = await machine();
    const runtime = await assistant(host);
    const next = await nextRelease(host, NEW_IMAGE);
    const state = world(runtime);
    state.rebuildFails = true;
    expect(await cli(host, state, next, runtime).run(['update', '--id', runtime.instance_id, '--yes'])).toBe(1);
    Object.assign(state, { loaded: false, running: false });
    const { run, err } = cli(host, state, next, runtime);

    expect(await run(['update', '--id', runtime.instance_id, '--yes'])).toBe(1);

    // The rebuild still needs the host, so it fails, but the follow-ups were attempted rather than refused.
    expect(err.join('\n')).not.toContain('is turned off');
    expect(err.join('\n')).not.toContain('cannot be updated');
  });

  it('asks on a terminal with the preview, and a decline records nothing and leaves the staging for the next update', async () => {
    const host = await machine();
    const runtime = await assistant(host);
    const next = await nextRelease(host);
    const state = world(runtime);
    const asked: UpdatePreview[] = [];
    const { run, out } = cli(host, state, next, runtime, {
      confirmUpdate: async (preview) => {
        asked.push(preview);
        return false;
      },
    });

    expect(await run(['update', '--id', runtime.instance_id])).toBe(0);

    expect(asked).toHaveLength(1);
    expect(out).toContain('Update cancelled. The serving release is unchanged; staged assets are retained.');
    expect(out).toContain(`Assistant: ${runtime.instance_id}`);
    expect(out).toContain(`Next: gws-ea status --id ${runtime.instance_id}`);
    expect(await readOperationRecord(host.paths, runtime.instance_id)).toBeUndefined();
    expect(await readlink(runtime.checkout_root)).toBe(releaseName(host.first));
    expect(state.running).toBe(true);
    expect(await exists(layoutOf(host, runtime).receipt(releaseName(next.commit)))).toBe(true);
  });
});

/** Phases an update is killed right after recording, and whether the live link then names a release. */
const PHASES: ReadonlyArray<readonly [OperationPhase, 'first' | 'none' | 'next']> = [
  ['staged', 'first'],
  ['fenced', 'none'],
  ['snapshotted', 'none'],
  ['switched', 'next'],
  ['started', 'next'],
  ['verified', 'next'],
];

describe('an update killed at each phase', GIT_HEAVY, () => {
  it.each(PHASES)(
    'killed once %s is recorded, is reported, refuses conflicting commands, and update finishes it the same',
    async (phase, live) => {
      const host = await machine();
      const runtime = await assistant(host);
      await converse(runtime, 'm1');
      const next = await nextRelease(host, NEW_IMAGE);
      const state = world(runtime);
      const id = runtime.instance_id;

      await killAfter(phase, host, runtime, state, next);

      expect((await readOperationRecord(host.paths, id))?.phase).toBe(phase);
      const pointer = live === 'none' ? undefined : releaseName(live === 'first' ? host.first : next.commit);
      expect(await readlink(runtime.checkout_root).catch(() => undefined)).toBe(pointer);
      expect((await status(host, state, next, runtime)).operation).toMatchObject({
        state: 'open',
        phase,
        continue_with: `gws-ea update --id ${id}`,
        revert_with: `gws-ea rollback --id ${id}`,
      });
      const { run, err } = cli(host, state, next, runtime);
      expect(await run(['start', '--id', id])).toBe(1);
      expect(err.join('\n')).toContain(`Continue it with gws-ea update --id ${id}`);

      expect(await run(['update', '--id', id, '--yes'])).toBe(0);

      await expectUpdated(host, runtime, next, state);
      expect(messages(runtime.state_root)).toEqual(['m1']);
      // It went on from its record: the release was staged once.
      expect(state.setups).toHaveLength(2);
    },
  );

  it('killed once committed with follow-ups left, finishes them on the next update', async () => {
    const host = await machine();
    const runtime = await assistant(host);
    const next = await nextRelease(host);
    const state = world(runtime);
    state.hangAt = 'rebuild';

    await killDuringUpdate(host, runtime, state, next);

    expect((await readOperationRecord(host.paths, runtime.instance_id))?.phase).toBe('committed');
    delete state.hangAt;
    const { run, out } = cli(host, state, next, runtime);
    expect(await run(['start', '--id', runtime.instance_id])).toBe(0);

    expect(await run(['update', '--id', runtime.instance_id, '--yes'])).toBe(0);

    await expectUpdated(host, runtime, next, state);
    expect(out).toContain(
      `Assistant ${runtime.instance_id} runs dogfood ${next.commit.slice(0, 12)}; its update is finished.`,
    );
  });

  it.each(['stop', 'stamp', 'verify'] as const)(
    'killed mid-step at its %s, finishes the same on the next update',
    async (point) => {
      const host = await machine();
      const runtime = await assistant(host);
      const next = await nextRelease(host);
      const state = world(runtime);
      state.hangAt = point;

      await killDuringUpdate(host, runtime, state, next);

      delete state.hangAt;
      expect(await cli(host, state, next, runtime).run(['update', '--id', runtime.instance_id, '--yes'])).toBe(0);
      await expectUpdated(host, runtime, next, state);
    },
  );

  it.each(['fenced', 'snapshotted'] as const)(
    'cannot start a host after a reboot while fenced (%s): no release is live for the service to run',
    async (phase) => {
      const host = await machine();
      const runtime = await assistant(host);
      const next = await nextRelease(host);
      const state = world(runtime);
      await killAfter(phase, host, runtime, state, next);

      reboot(state, runtime);

      expect(state.loaded).toBe(true);
      expect(state.running).toBe(false);
      // The definition names the launcher through the live link, which is absent while fenced.
      const definition = await readFile(serviceDefinitionFile(runtime), 'utf8');
      expect(definition).toContain(path.join(runtime.checkout_root, 'dist', 'gws-ea', 'process.js'));
      expect(await exists(runtime.checkout_root)).toBe(false);
      // Even run from a release's own folder, the launcher starts nothing that is not the live release.
      const execve = vi.fn<NonNullable<NodeJS.Process['execve']>>();
      await expect(
        launchInstanceHost(
          host.paths.runtimeFile(runtime.instance_id),
          {},
          execve,
          layoutOf(host, runtime).release(releaseName(host.first)),
        ),
      ).rejects.toMatchObject({ code: 'not_live_release' });
      expect(execve).not.toHaveBeenCalled();

      expect(await cli(host, state, next, runtime).run(['update', '--id', runtime.instance_id, '--yes'])).toBe(0);
      await expectUpdated(host, runtime, next, state);
    },
  );

  it('starts a switch resumed after it installed a changed definition from that definition, not the one launchd loaded', async () => {
    const host = await machine();
    const older = '<plist>the definition an older release rendered</plist>\n';
    const runtime = await assistant(host, { serviceDefinition: older });
    const next = await nextRelease(host);
    const state = world(runtime);
    // A login while fenced loads the job from the definition installed then, before the switch replaces it.
    state.onStamp = () => reboot(state, runtime);
    await killAfter('switched', host, runtime, state, next);
    delete state.onStamp;
    expect(state.loadedDefinition).toBe(older);
    const installed = await readFile(serviceDefinitionFile(runtime), 'utf8');
    expect(installed).not.toBe(older);
    state.events.length = 0;

    expect(await cli(host, state, next, runtime).run(['update', '--id', runtime.instance_id, '--yes'])).toBe(0);

    // The fence's stop booted the job out, so the start bootstrapped it from the definition the switch installed.
    expect(state.events).toEqual(['stop', 'start']);
    expect(state.loadedDefinition).toBe(installed);
    await expectUpdated(host, runtime, next, state);
  });
});

describe('an update refused before its release starts', GIT_HEAVY, () => {
  it('serves the release it left again, keeping the staging, when something still holds the state open', async () => {
    const host = await machine();
    const runtime = await assistant(host);
    const next = await nextRelease(host);
    const state = world(runtime);
    const database = path.join(runtime.state_root, 'data', 'v2.db');
    state.openFiles = `p777\ncsqlite3\nf3\nn${database}\n`;
    const { run, err } = cli(host, state, next, runtime);

    expect(await run(['update', '--id', runtime.instance_id, '--yes'])).toBe(1);

    expect(err.join('\n')).toContain(`sqlite3 (PID 777) holds ${database}`);
    expect(err.join('\n')).toContain(`runs dogfood ${host.first.slice(0, 12)} again`);
    expect(await readlink(runtime.checkout_root)).toBe(releaseName(host.first));
    expect(state.running).toBe(true);
    expect(await readOperationRecord(host.paths, runtime.instance_id)).toBeUndefined();
    expect(await exists(layoutOf(host, runtime).receipt(releaseName(next.commit)))).toBe(true);
    state.openFiles = '';

    expect(await run(['update', '--id', runtime.instance_id, '--yes'])).toBe(0);

    await expectUpdated(host, runtime, next, state);
    expect(state.setups).toHaveLength(2);
  });

  it('refuses while a container someone started by hand mounts the state, serving the release it left', async () => {
    const host = await machine();
    const runtime = await assistant(host);
    const next = await nextRelease(host);
    const state = world(runtime);
    state.strayMount = { name: 'debug-shell', source: path.join(runtime.state_root, 'data') };
    const { run, err } = cli(host, state, next, runtime);

    expect(await run(['update', '--id', runtime.instance_id, '--yes'])).toBe(1);

    expect(err.join('\n')).toContain('running containers debug-shell mount its state');
    expect(err.join('\n')).toContain(`runs dogfood ${host.first.slice(0, 12)} again`);
    expect(await readlink(runtime.checkout_root)).toBe(releaseName(host.first));
    expect(state.running).toBe(true);
  });

  it("updates past the files Docker Desktop's VM kept from the assistant's exited containers", async () => {
    const host = await machine();
    const runtime = await assistant(host);
    const next = await nextRelease(host);
    const state = world(runtime);
    const database = path.join(runtime.state_root, 'data', 'v2.db');
    state.vmRetained = `p5677\nccom.apple.Virtualization.Virtua\nf9\nn${database}\nn${runtime.state_root}\n`;
    const { run } = cli(host, state, next, runtime);

    expect(await run(['update', '--id', runtime.instance_id, '--yes'])).toBe(0);

    await expectUpdated(host, runtime, next, state);
  });

  it('probes a gateway the switch recreated before the start, and a failed probe serves the release it left again', async () => {
    const host = await machine();
    const runtime = await assistant(host, { gateway: DEPLOYED_GATEWAY });
    await converse(runtime, 'm1');
    const next = await nextRelease(host);
    const state = world(runtime);
    state.failingGateway = RELEASE_GATEWAY;
    const { run, err } = cli(host, state, next, runtime);

    expect(await run(['update', '--id', runtime.instance_id, '--yes'])).toBe(1);

    // The new gateway was probed before any start, failed, and the old one came back and was probed in turn.
    expect(state.probes).toEqual([RELEASE_GATEWAY, DEPLOYED_GATEWAY]);
    expect(state.events).toEqual(['setup install', 'setup build', 'stop running', 'start']);
    expect(err.join('\n')).toContain(`runs dogfood ${host.first.slice(0, 12)} again`);
    expect(await readlink(runtime.checkout_root)).toBe(releaseName(host.first));
    expect(
      await readFile(layoutOf(host, runtime).kept(releaseName(host.first)) + '/onecli-compose.yaml', 'utf8'),
    ).toContain(DEPLOYED_GATEWAY);
    expect(state.running).toBe(true);
    expect(messages(runtime.state_root)).toEqual(['m1']);
    expect(await readOperationRecord(host.paths, runtime.instance_id)).toBeUndefined();
  });

  it('probes on resume the gateway a switch killed before its probe finished recreated, and never starts it unproven', async () => {
    const host = await machine();
    const runtime = await assistant(host, { gateway: DEPLOYED_GATEWAY });
    await converse(runtime, 'm1');
    const next = await nextRelease(host);
    const state = world(runtime);
    state.hangAt = 'probe';
    await killDuringUpdate(host, runtime, state, next);
    expect(state.probes).toEqual([RELEASE_GATEWAY]);
    delete state.hangAt;
    // The gateway the killed switch recreated would fail its probe.
    state.failingGateway = RELEASE_GATEWAY;
    state.events.length = 0;

    expect(await cli(host, state, next, runtime).run(['update', '--id', runtime.instance_id, '--yes'])).toBe(1);

    // Compose recreated nothing on resume, and the gateway was still proven, failed, and never served the release.
    expect(state.probes).toEqual([RELEASE_GATEWAY, RELEASE_GATEWAY, DEPLOYED_GATEWAY]);
    expect(state.events).toEqual(['start']);
    expect(await readlink(runtime.checkout_root)).toBe(releaseName(host.first));
    expect(state.running).toBe(true);
    expect(messages(runtime.state_root)).toEqual(['m1']);
    expect(await readOperationRecord(host.paths, runtime.instance_id)).toBeUndefined();
  });

  /**
   * An update refused before its release started (its new gateway fails the probe), whose return to the release it
   * left failed too: that release is pointed at again, but its start failed, so the update stays open at
   * `snapshotted`.
   */
  async function returnCutShort() {
    const host = await machine();
    const runtime = await assistant(host, { gateway: DEPLOYED_GATEWAY });
    await converse(runtime, 'm1');
    const next = await nextRelease(host);
    const state = world(runtime);
    state.failingGateway = RELEASE_GATEWAY;
    let stamps = 0;
    state.onStamp = () => {
      stamps += 1;
      if (stamps === 2) state.startFails = true;
    };
    const { run } = cli(host, state, next, runtime);
    expect(await run(['update', '--id', runtime.instance_id, '--yes'])).toBe(1);
    expect((await readOperationRecord(host.paths, runtime.instance_id))?.phase).toBe('snapshotted');
    expect(await readlink(runtime.checkout_root)).toBe(releaseName(host.first));
    expect(state.running).toBe(false);
    delete state.onStamp;
    delete state.startFails;
    delete state.failingGateway;
    return { host, runtime, next, state, run };
  }

  /**
   * After `returnCutShort`, a login ran the release the update left, which recorded `m-after` after the update's
   * snapshot. Continuing the update, the new release migrates the database as it starts and its Google Chat
   * never receives.
   */
  async function leftReleaseRanAgain() {
    const cut = await returnCutShort();
    const { runtime, next, state } = cut;
    reboot(state, runtime);
    expect(state.running).toBe(true);
    await converse(runtime, 'm-after');
    state.onStart = (root) => {
      state.chatDown = readlinkSync(root) === releaseName(next.commit);
      if (state.chatDown) applying(ADDED_MIGRATION)(path.join(runtime.state_root, 'data', 'v2.db'));
    };
    return cut;
  }

  /** Rolled back to a snapshot taken after the release it left ran again: nothing that release recorded is lost. */
  async function expectRevertedKeepingWhatItRecorded(host: Machine, runtime: InstanceRuntimeConfig, state: World) {
    expect(readCentralMigrations(runtime.state_root)).toEqual([...LIVE_MIGRATIONS]);
    expect(messages(runtime.state_root)).toEqual(['m-after', 'm1']);
    expect(await readlink(runtime.checkout_root)).toBe(releaseName(host.first));
    expect(state.running).toBe(true);
  }

  it('takes its snapshot again when resumed after the release it left ran since, so a revert keeps what that recorded', async () => {
    const { host, runtime, state, run } = await leftReleaseRanAgain();

    expect(await run(['update', '--id', runtime.instance_id, '--yes'])).toBe(1);

    await expectRevertedKeepingWhatItRecorded(host, runtime, state);
  });

  it('takes its snapshot again when killed while doing so, the link to the release it left already gone', async () => {
    const { host, runtime, next, state, run } = await leftReleaseRanAgain();
    const operation = await acquireInstanceOperation(host.paths, runtime.instance_id, {
      command: 'update',
      target: release(host, next.commit),
    });
    if (!operation) throw new Error('The test instance operation was busy');
    records.killAtSnapshot = true;
    const reached = new Promise<'killed'>((resolve) => (records.reached = () => resolve('killed')));
    const continued = continueUpdate(operation, dependencies(state, next, runtime)).then(() => 'finished' as const);
    expect(await Promise.race([reached, continued])).toBe('killed');
    operation.release();
    expect(await exists(runtime.checkout_root)).toBe(false);

    expect(await run(['update', '--id', runtime.instance_id, '--yes'])).toBe(1);

    await expectRevertedKeepingWhatItRecorded(host, runtime, state);
  });

  it('re-verifies the serving gateway before the fence, and a failure there leaves the assistant serving', async () => {
    const host = await machine();
    const runtime = await assistant(host);
    const next = await nextRelease(host);
    const state = world(runtime);
    state.reverifyFails = true;

    expect(await cli(host, state, next, runtime).run(['update', '--id', runtime.instance_id, '--yes'])).toBe(1);

    expect(state.reverified).toHaveLength(1);
    expect(state.events).toEqual(['setup install', 'setup build']);
    expect(state.running).toBe(true);
    expect(await readOperationRecord(host.paths, runtime.instance_id)).toBeUndefined();
  });
});

describe('an update that fails once its release started', GIT_HEAVY, () => {
  it('rolls back code only when neither schema moved, keeping what the new release recorded', async () => {
    const host = await machine();
    const runtime = await assistant(host);
    await converse(runtime, 'm1');
    const file = path.join(runtime.state_root, 'data', 'v2.db');
    const db = new SqliteDriver(new Database(file));
    await browserQueueMigration.up(db);
    await browserErrandsMigration.up(db);
    await browserErrandFkRepointMigration.up(db);
    const at = new Date().toISOString();
    const browserSession: Session = {
      id: 'browser-session',
      agent_group_id: 'ag-main',
      messaging_group_id: null,
      thread_id: 'system:a2a:ag-main:rollback-errand',
      agent_provider: null,
      status: 'active',
      container_status: 'idle',
      last_active: null,
      created_at: at,
    };
    const jobId = browserSession.thread_id!;
    await db.run('INSERT INTO sessions VALUES (?,?,?,?,?,?)', browserSession.id, 'ag-main', null, jobId, 'active', at);
    await new ErrandControlCoordinator(db).createErrand({
      id: jobId,
      threadId: jobId,
      browserSessionId: browserSession.id,
      sourceAgentGroupId: 'ag-main',
      isMainDelegator: true,
      title: 'Rollback errand',
      goal: 'Check rollback state',
      identityContext: 'assistant',
      mandate: { spend: { mode: 'none' }, effects: ['navigate', 'fill', 'choose'] },
    });
    const store = new BrowserStore(db);
    const job = (await store.getJob(jobId))!;
    for (const requestId of ['completed-action', 'uncertain-press'])
      await store.accept(
        job,
        browserSession,
        requestId,
        'browser',
        { actions: [{ kind: 'click', ref: 'e1', generation: 1 }] },
        90_000,
      );
    await db.close();
    const next = await nextRelease(host);
    const state = world(runtime);
    // The new release's Google Chat never receives, and its host serves one message before it is rolled back.
    state.onStart = (root) => {
      state.chatDown = readlinkSync(root) === releaseName(next.commit);
      if (!state.chatDown) return;
      void converse(runtime, 'm2');
      const live = new Database(file);
      try {
        // The release is serving before health runs. These rows must survive code-only recovery.
        live.prepare('UPDATE gws_ea_browser_requests SET started_at=? WHERE job_id=?').run(at, jobId);
        live
          .prepare('UPDATE gws_ea_browser_requests SET commit_started_at=? WHERE request_id=?')
          .run(at, 'uncertain-press');
        live.prepare('UPDATE gws_ea_browser_requests SET answered_at=?,answer_json=? WHERE request_id=?').run(
          at,
          JSON.stringify({
            id: 'completed-action',
            ok: true,
            data: { status: 'completed' },
          }),
          'completed-action',
        );
      } finally {
        live.close();
      }
    };
    const inode = await centralInode(runtime);
    const { run, err } = cli(host, state, next, runtime);

    expect(await run(['update', '--id', runtime.instance_id, '--yes'])).toBe(1);

    expect(err.join('\n')).toContain('Google Chat is not receiving: its consumer is not connected');
    expect(err.join('\n')).toContain('so it was rolled back');
    expect(releaseOf(await getInstanceReservation(host.paths, runtime.instance_id))).toEqual(release(host, host.first));
    expect(await readlink(runtime.checkout_root)).toBe(releaseName(host.first));
    expect(await centralInode(runtime)).toBe(inode);
    expect(messages(runtime.state_root)).toEqual(['m1', 'm2']);
    expect(await readOperationRecord(host.paths, runtime.instance_id)).toBeUndefined();
    expect(await readRollbackPoint(host.paths, runtime.instance_id)).toBeUndefined();
    const resumedDb = new SqliteDriver(new Database(file));
    try {
      const resumed = new BrowserStore(resumedDb);
      const completed = await resumed.request(browserRequestId(browserSession.id, 'completed-action'));
      expect(JSON.parse(completed?.answer_json ?? 'null')).toMatchObject({
        ok: true,
        data: { status: 'completed' },
      });
      const uncertain = await resumed.request(browserRequestId(browserSession.id, 'uncertain-press'));
      expect(uncertain).toMatchObject({ started_at: at, commit_started_at: at, answered_at: null });
      for (const requestId of ['completed-action', 'uncertain-press']) {
        expect(await resumed.accept(job, browserSession, requestId, 'browser', {}, 90_000)).toBe(false);
        expect(await resumed.start(browserRequestId(browserSession.id, requestId))).toBeUndefined();
      }
    } finally {
      await resumedDb.close();
    }
  });

  it('restores the snapshot it took when the new release migrated the database, keeping what it replaced', async () => {
    const host = await machine();
    const runtime = await assistant(host);
    await converse(runtime, 'm1');
    const state = world(runtime, applying(ADDED_MIGRATION));
    // An earlier update left the first release to roll back to, with the older snapshot it took.
    const second = await nextRelease(host, NEW_IMAGE);
    expect(await cli(host, state, second, runtime).run(['update', '--id', runtime.instance_id, '--yes'])).toBe(0);
    const point = await readRollbackPoint(host.paths, runtime.instance_id);
    await converse(runtime, 'm2');
    const next = await nextRelease(host);
    // The new release migrates the live database as its host starts, serves one message, and never receives Chat.
    state.onStart = (root) => {
      state.chatDown = readlinkSync(root) === releaseName(next.commit);
      if (!state.chatDown) return;
      applying(ADDED_MIGRATION)(path.join(runtime.state_root, 'data', 'v2.db'));
      void converse(runtime, 'm3');
    };
    const { run, err } = cli(host, state, next, runtime);

    expect(await run(['update', '--id', runtime.instance_id, '--yes'])).toBe(1);

    expect(err.join('\n')).toContain('so it was rolled back');
    expect(readCentralMigrations(runtime.state_root)).toEqual([...LIVE_MIGRATIONS]);
    // The state as the release it left wrote it, not the earlier update's older snapshot.
    expect(messages(runtime.state_root)).toEqual(['m1', 'm2']);
    const quarantine = path.join(layoutOf(host, runtime).root, 'quarantine');
    const [kept] = await readdir(quarantine);
    expect(readCentralMigrations(path.join(quarantine, kept!))).toEqual([...LIVE_MIGRATIONS, ADDED_MIGRATION]);
    expect(messages(path.join(quarantine, kept!))).toEqual(['m1', 'm2', 'm3']);
    expect(await readlink(runtime.checkout_root)).toBe(releaseName(second.commit));
    expect(state.running).toBe(true);
    // The update never committed, so the earlier rollback point stands.
    expect(await readRollbackPoint(host.paths, runtime.instance_id)).toEqual(point);
  });

  it('takes the rollback rules when its start failed after the release ran: the snapshot comes back once it migrated', async () => {
    const host = await machine();
    const runtime = await assistant(host);
    await converse(runtime, 'm1');
    const next = await nextRelease(host);
    const state = world(runtime);
    // The service manager reports a failed start after the new release's host came up, migrated, and served m2.
    state.onStart = (root) => {
      if (readlinkSync(root) !== releaseName(next.commit)) return;
      applying(ADDED_MIGRATION)(path.join(runtime.state_root, 'data', 'v2.db'));
      void converse(runtime, 'm2');
      throw new Error('Bootstrap failed: 5: Input/output error');
    };
    const { run, err } = cli(host, state, next, runtime);

    expect(await run(['update', '--id', runtime.instance_id, '--yes'])).toBe(1);

    expect(err.join('\n')).toContain('stopped at switched, so it was rolled back');
    expect(readCentralMigrations(runtime.state_root)).toEqual([...LIVE_MIGRATIONS]);
    expect(messages(runtime.state_root)).toEqual(['m1']);
    expect(await readlink(runtime.checkout_root)).toBe(releaseName(host.first));
    expect(state.running).toBe(true);
    expect(await readOperationRecord(host.paths, runtime.instance_id)).toBeUndefined();
  });

  it('requires status if an update without a rollback target cannot close its failed operation', async () => {
    const host = await machine();
    const runtime = await assistant(host);
    const next = await nextRelease(host);
    const state = world(runtime);
    state.chatDown = true;
    const id = runtime.instance_id;
    const { run, out } = cli(host, state, next, runtime);
    expect(await run(['update', '--id', id, '--yes'])).toBe(1);
    expect(await readOperationRecord(host.paths, id)).toMatchObject({ kind: 'rollback', closed: 'failed' });
    records.failClose = true;
    out.length = 0;
    expect(await run(['update', '--id', id, '--yes', '--json'])).toBe(1);
    const message = out.join('\n');
    expect(JSON.parse(message)).toMatchObject({
      error: { code: 'operation_recovery_unknown' },
      next_actions: [{ kind: 'command', argv: ['gws-ea', 'status', '--id', id, '--details'] }],
    });
    expect(message).toContain('Google Chat is not receiving');
    expect(message).toContain('Cannot close the update.');
    expect(message).not.toContain('Fix it forward');
    expect(await readOperationRecord(host.paths, id)).toMatchObject({ kind: 'update', no_rollback_target: true });
  });

  it('closes for fix-forward when rolling back fails too, and a newer release supersedes it', async () => {
    const host = await machine();
    const runtime = await assistant(host);
    const next = await nextRelease(host);
    const state = world(runtime);
    // Nothing serves: neither the new release nor the one it left.
    state.chatDown = true;
    const id = runtime.instance_id;
    const { run, err } = cli(host, state, next, runtime);

    expect(await run(['update', '--id', id, '--yes'])).toBe(1);

    expect(err.join('\n')).toContain('rolling it back failed too');
    // The revert committed by its own record, so what is closed is the rollback, which went to the first release.
    expect(await readOperationRecord(host.paths, id)).toMatchObject({ kind: 'rollback', closed: 'failed' });
    expect((await status(host, state, next, runtime)).operation).toMatchObject({ state: 'failed' });
    err.length = 0;
    // An update to the release that failed supersedes it with no release to return to: once its release started
    // and failed again, it is closed for fix-forward rather than rolled back.
    expect(await run(['update', '--id', id, '--yes'])).toBe(1);
    expect(err.join('\n')).toContain(
      `and it has no release to return to. Fix it forward: update it to a newer release with gws-ea update --id ${id}.`,
    );
    expect(await readOperationRecord(host.paths, id)).toMatchObject({
      kind: 'update',
      to: release(host, next.commit),
      closed: 'failed',
      no_rollback_target: true,
    });
    expect(await run(['rollback', '--id', id, '--yes'])).toBe(1);
    err.length = 0;
    expect(await run(['update', '--id', id, '--yes'])).toBe(1);
    expect(err.join('\n')).toContain('failed and left no release to return to (started)');
    expect(err.join('\n')).toContain(`Fix it forward: update it to a newer release with gws-ea update --id ${id}`);
    const newer = await nextRelease(host);
    delete state.chatDown;

    expect(await cli(host, state, newer, runtime).run(['update', '--id', id, '--yes'])).toBe(0);

    expect(releaseOf(await getInstanceReservation(host.paths, id))).toEqual(release(host, newer.commit));
    expect(await readlink(runtime.checkout_root)).toBe(releaseName(newer.commit));
    expect(await readOperationRecord(host.paths, id)).toBeUndefined();
    // A superseding update has no release to return to, so it leaves no rollback point.
    expect(await readRollbackPoint(host.paths, id)).toBeUndefined();
  });
});

describe('an update killed once switched, its release then run by a login', GIT_HEAVY, () => {
  /** Kill an update once switched; then a login runs the release the live link names, which serves m2, migrating first. */
  async function switchedAndRun(migrate: boolean) {
    const host = await machine();
    const runtime = await assistant(host);
    await converse(runtime, 'm1');
    const next = await nextRelease(host);
    const state = world(runtime);
    await killAfter('switched', host, runtime, state, next);
    reboot(state, runtime);
    expect(state.running).toBe(true);
    if (migrate) applying(ADDED_MIGRATION)(path.join(runtime.state_root, 'data', 'v2.db'));
    await converse(runtime, 'm2');
    const asked: RollbackPreview[] = [];
    const { run } = cli(host, state, next, runtime, {
      confirmRollback: async (preview) => {
        asked.push(preview);
        return true;
      },
    });
    return { host, runtime, next, state, run, asked };
  }

  it('is reverted by restoring the snapshot it took, once confirmed, when the release migrated the database', async () => {
    const { host, runtime, state, run, asked } = await switchedAndRun(true);

    expect(await run(['rollback', '--id', runtime.instance_id])).toBe(0);

    expect(asked.map((preview) => preview.reason)).toEqual(['central_schema']);
    expect(readCentralMigrations(runtime.state_root)).toEqual([...LIVE_MIGRATIONS]);
    expect(messages(runtime.state_root)).toEqual(['m1']);
    const quarantine = path.join(layoutOf(host, runtime).root, 'quarantine');
    const [kept] = await readdir(quarantine);
    expect(readCentralMigrations(path.join(quarantine, kept!))).toEqual([...LIVE_MIGRATIONS, ADDED_MIGRATION]);
    expect(messages(path.join(quarantine, kept!))).toEqual(['m1', 'm2']);
    expect(releaseOf(await getInstanceReservation(host.paths, runtime.instance_id))).toEqual(release(host, host.first));
    expect(await readlink(runtime.checkout_root)).toBe(releaseName(host.first));
    expect(state.running).toBe(true);
    expect(await readOperationRecord(host.paths, runtime.instance_id)).toBeUndefined();
  });

  it('continued and failing its checks, restores the snapshot taken before its release ran, never one taken since', async () => {
    const { host, runtime, next, state, run } = await switchedAndRun(true);
    // The new release's Google Chat never receives.
    state.onStart = (root) => {
      state.chatDown = readlinkSync(root) === releaseName(next.commit);
    };

    expect(await run(['update', '--id', runtime.instance_id, '--yes'])).toBe(1);

    expect(readCentralMigrations(runtime.state_root)).toEqual([...LIVE_MIGRATIONS]);
    expect(messages(runtime.state_root)).toEqual(['m1']);
    expect(await readlink(runtime.checkout_root)).toBe(releaseName(host.first));
    expect(state.running).toBe(true);
  });

  it('goes back code only, keeping what the release recorded, when no schema moved', async () => {
    const { host, runtime, state, run, asked } = await switchedAndRun(false);
    const inode = await centralInode(runtime);

    expect(await run(['rollback', '--id', runtime.instance_id])).toBe(0);

    expect(asked).toEqual([]);
    expect(await centralInode(runtime)).toBe(inode);
    expect(messages(runtime.state_root)).toEqual(['m1', 'm2']);
    expect(await readlink(runtime.checkout_root)).toBe(releaseName(host.first));
    expect(state.running).toBe(true);
    expect(await readOperationRecord(host.paths, runtime.instance_id)).toBeUndefined();
  });
});

describe('the update preview', () => {
  it('shows the group names an agent chose with their control characters escaped', () => {
    // A group named with an OSC 52 clipboard write.
    const group = 'research\u001b]52;c;cHduZWQ=\u0007';
    const coordinates = (commit: string): ReleaseCoordinates => ({
      source_remote: 'https://example.test/nanoclaw.git',
      release_track: 'dogfood',
      deployed_commit: commit.repeat(40),
    });
    const preview: UpdatePreview = {
      instanceId: '00000000-0000-4000-8000-000000000000',
      from: coordinates('a'),
      to: coordinates('b'),
      migrations: [],
      gateway: {
        current: DEPLOYED_GATEWAY,
        release: DEPLOYED_GATEWAY,
        currentVersion: LAUNCHER_PINS.onecliGateway,
        releaseVersion: LAUNCHER_PINS.onecliGateway,
      },
      groupImages: [{ id: 'ag-research', name: group }],
      agentRunnerLockChanged: true,
      sessionSchemaChanged: false,
    };

    const lines = updatePreviewLines(preview);

    for (const line of lines) expect(line).not.toMatch(/[\p{Cc}\p{Cf}]/u);
    const shown = 'research\\u001b]52;c;cHduZWQ=\\u0007 (ag-research)';
    expect(lines).toContain(`Agent group images rebuilt after the update: ${shown}`);
    expect(lines).toContain(
      `Until rebuilt, ${shown} run the previous agent-runner dependencies, so their first turns may fail and retry.`,
    );
  });
});

describe("the dry run of a release's migrations", () => {
  /** The assistant's state with the host's closed database, and a staged release beside it, before its links. */
  async function instance() {
    const root = await temporaryRoot('gws-ea-dry-run-');
    const state = path.join(root, 'state');
    const staged = path.join(root, '0123abcd');
    await mkdir(path.join(state, 'data'), { recursive: true });
    await mkdir(staged, { recursive: true, mode: 0o700 });
    const database = new Database(path.join(state, 'data', 'v2.db'));
    try {
      database.pragma('journal_mode = WAL');
      database.exec(
        'CREATE TABLE schema_version (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied TEXT NOT NULL)',
      );
      LIVE_MIGRATIONS.forEach((name, index) =>
        database
          .prepare('INSERT INTO schema_version VALUES (?, ?, ?)')
          .run(index + 1, name, '2026-09-01T00:00:00.000Z'),
      );
    } finally {
      database.close();
    }
    return { root, state, staged };
  }

  /** The release's migration script, standing in: it records where it ran and what the database held, then migrates it. */
  function migrationScript(seen: Array<{ cwd: string; migrations: readonly string[] }>): SanitizedCommandRunner {
    return async (spec) => {
      if (spec.command !== 'pnpm' || spec.args.join(' ') !== 'run migrate') throw new Error('unexpected command');
      seen.push({ cwd: spec.cwd, migrations: readCentralMigrations(spec.cwd) });
      applying(ADDED_MIGRATION)(path.join(spec.cwd, 'data', 'v2.db'));
      return { stdout: '', stderr: '' };
    };
  }

  it('runs on a copy in a scratch data/ of the release, removed after, leaving the live state as it was', async () => {
    const { root, state, staged } = await instance();
    const before = await snapshot(root);
    const seen: Array<{ cwd: string; migrations: readonly string[] }> = [];

    await expect(
      dryRunReleaseMigrations(
        { liveState: state, liveMigrations: LIVE_MIGRATIONS, stagedRelease: staged },
        migrationScript(seen),
        {},
      ),
    ).resolves.toEqual([ADDED_MIGRATION]);

    // The script ran from the release, on a copy holding everything the live database records.
    expect(seen).toEqual([{ cwd: staged, migrations: [...LIVE_MIGRATIONS] }]);
    expect(readCentralMigrations(state)).toEqual([...LIVE_MIGRATIONS]);
    // Nothing is left where the release's links go, and nothing else changed.
    expect(await snapshot(root)).toEqual(before);
  });

  it.each([
    ["the release's data is a link to the live data", 'data'],
    ['the release is a link to a directory elsewhere', 'elsewhere'],
  ] as const)('refuses before running or writing anything when %s', async (_label, linked) => {
    const { root, state, staged } = await instance();
    const elsewhere = path.join(root, 'elsewhere');
    await mkdir(elsewhere);
    if (linked === 'data') await symlink(path.join(state, 'data'), path.join(staged, 'data'));
    else {
      await rm(staged, { recursive: true });
      await symlink(elsewhere, staged);
    }
    const resolved = path.join(linked === 'elsewhere' ? elsewhere : state, 'data', 'v2.db');
    const before = await snapshot(root);
    const seen: Array<{ cwd: string; migrations: readonly string[] }> = [];

    await expect(
      dryRunReleaseMigrations(
        { liveState: state, liveMigrations: LIVE_MIGRATIONS, stagedRelease: staged },
        migrationScript(seen),
        {},
      ),
    ).rejects.toMatchObject({
      code: 'unsafe_dry_run',
      message: expect.stringContaining(`would run against ${resolved}`),
    });

    expect(seen).toEqual([]);
    expect(await snapshot(root)).toEqual(before);
  });

  it('refuses before running when the release already holds a database where the copy goes', async () => {
    const { state, staged } = await instance();
    await mkdir(path.join(staged, 'data'));
    await writeFile(path.join(staged, 'data', 'v2.db'), 'a database the release shipped\n');
    const seen: Array<{ cwd: string; migrations: readonly string[] }> = [];

    await expect(
      dryRunReleaseMigrations(
        { liveState: state, liveMigrations: LIVE_MIGRATIONS, stagedRelease: staged },
        migrationScript(seen),
        {},
      ),
    ).rejects.toMatchObject({ code: 'unsafe_dry_run', message: expect.stringContaining('already holds a database') });

    expect(seen).toEqual([]);
    expect(await readFile(path.join(staged, 'data', 'v2.db'), 'utf8')).toBe('a database the release shipped\n');
  });

  it('refuses when the live migrations changed while the dry run ran', async () => {
    const { state, staged } = await instance();
    const runLive: SanitizedCommandRunner = async () => {
      applying(ADDED_MIGRATION)(path.join(state, 'data', 'v2.db'));
      return { stdout: '', stderr: '' };
    };

    await expect(
      dryRunReleaseMigrations(
        { liveState: state, liveMigrations: LIVE_MIGRATIONS, stagedRelease: staged },
        runLive,
        {},
      ),
    ).rejects.toMatchObject({ code: 'live_schema_changed' });
    expect(await exists(path.join(staged, 'data'))).toBe(false);
  });
});

describe('the update gate', GIT_HEAVY, () => {
  it('refuses another update while one to a different release is unfinished, naming what continues it', async () => {
    const host = await machine();
    const runtime = await assistant(host);
    const next = await nextRelease(host);
    const state = world(runtime);
    await killAfter('fenced', host, runtime, state, next);
    const newer = await nextRelease(host);
    const { run, err } = cli(host, state, newer, runtime);

    expect(await run(['update', '--id', runtime.instance_id, '--yes'])).toBe(1);

    expect(err.join('\n')).toContain(`Continue it with gws-ea update --id ${runtime.instance_id} from the gws-ea at`);
    expect((await readOperationRecord(host.paths, runtime.instance_id))?.to).toEqual(release(host, next.commit));
  });

  it('discards an update whose release had not started when rollback --id reverts it, serving the release it left', async () => {
    const host = await machine();
    const runtime = await assistant(host);
    const next = await nextRelease(host);
    const state = world(runtime);
    await killAfter('snapshotted', host, runtime, state, next);
    const { run, out } = cli(host, state, next, runtime);

    expect(await run(['rollback', '--id', runtime.instance_id])).toBe(0);

    expect(out.join('\n')).toContain(`dogfood ${host.first.slice(0, 12)}`);
    expect(await readlink(runtime.checkout_root)).toBe(releaseName(host.first));
    expect(state.running).toBe(true);
    expect(await readOperationRecord(host.paths, runtime.instance_id)).toBeUndefined();
    expect(await exists(layoutOf(host, runtime).receipt(releaseName(next.commit)))).toBe(true);
  });
});

describe('the switch', GIT_HEAVY, () => {
  it('has systemd read the service definition before every start, a resumed switch that finds it installed included', async () => {
    const host = await machine();
    const runtime = await assistant(host);
    const next = await nextRelease(host);
    const state = world(runtime);
    const deps: UpdateDependencies = {
      ...dependencies(state, next, runtime),
      service: { ...SERVICE, platform: 'linux' },
    };
    await stage(host, runtime, deps);
    const operation = await acquireInstanceOperation(host.paths, runtime.instance_id);
    if (!operation) throw new Error('The test instance operation was busy');
    try {
      const switching = await openCutoverHost(operation, deps);
      expect(await switchTo(switching, release(host, next.commit), release(host, host.first), 'Switching…')).toBe(true);
      const resumed = state.commands.length;

      // Resumed after it installed the definition: unchanged now, and systemd is still told to read it.
      expect(await switchTo(switching, release(host, next.commit), release(host, host.first), 'Switching…')).toBe(
        false,
      );

      const reloads = state.commands.slice(resumed).filter((command) => command.command === 'systemctl');
      expect(reloads.map((command) => command.args)).toEqual([['--user', 'daemon-reload']]);
      expect(await readlink(runtime.checkout_root)).toBe(releaseName(next.commit));
    } finally {
      operation.release();
    }
  });

  it('refreshes node_path in runtime.json and the service definition on update, without mutating live state on decline', async () => {
    const oldNode = '/opt/homebrew/Cellar/node@22/22.21.0/bin/node';
    const newNode = '/opt/homebrew/Cellar/node/24.10.0/bin/node';
    const newerNode = '/opt/homebrew/Cellar/node/24.11.0/bin/node';
    const host = await machine();
    const runtime = await assistant(host, { nodePath: oldNode });
    const next = await nextRelease(host);
    const state = world(runtime);
    state.nodePath = newNode;

    // Preview reports the Node transition and leaves live runtime.json & plist untouched when declined.
    const declined = cli(host, state, next, runtime, {
      confirmUpdate: async () => false,
    });
    expect(await declined.run(['update', '--id', runtime.instance_id])).toBe(0);
    expect(declined.out.join('\n')).toContain(`Node.js: ${oldNode} → ${newNode}`);
    expect((await loadInstanceRuntimeConfig(host.paths.runtimeFile(runtime.instance_id))).node_path).toBe(oldNode);
    expect(await readFile(serviceDefinitionFile(runtime), 'utf8')).toContain(oldNode);

    // If Node moves again before confirming the already-staged release, its kept service-definition refreshes.
    state.nodePath = newerNode;
    const confirmed = cli(host, state, next, runtime);
    expect(await confirmed.run(['update', '--id', runtime.instance_id, '--yes'])).toBe(0);
    expect(confirmed.out.join('\n')).toContain(`Node.js: ${oldNode} → ${newerNode}`);
    expect((await loadInstanceRuntimeConfig(host.paths.runtimeFile(runtime.instance_id))).node_path).toBe(newerNode);
    const installed = await readFile(serviceDefinitionFile(runtime), 'utf8');
    expect(installed).toContain(newerNode);
    expect(installed).not.toContain(oldNode);
    expect(state.loadedDefinition).toBe(installed);
    const layout = layoutOf(host, runtime);
    expect(await readFile(path.join(layout.kept(releaseName(next.commit)), 'service-definition'), 'utf8')).toContain(
      newerNode,
    );
    expect(await readFile(path.join(layout.kept(releaseName(host.first)), 'service-definition'), 'utf8')).toContain(
      oldNode,
    );
  });

  it('restores the previous node_path and service definition when an update fails after switching', async () => {
    const oldNode = '/opt/homebrew/Cellar/node@22/22.21.0/bin/node';
    const newNode = '/opt/homebrew/Cellar/node/24.10.0/bin/node';
    const host = await machine();
    const runtime = await assistant(host, { nodePath: oldNode });
    const next = await nextRelease(host);
    const state = world(runtime);
    state.nodePath = newNode;
    state.onStart = (checkout) => {
      state.chatDown = readlinkSync(checkout) === releaseName(next.commit);
    };

    expect(await cli(host, state, next, runtime).run(['update', '--id', runtime.instance_id, '--yes'])).toBe(1);

    expect((await loadInstanceRuntimeConfig(host.paths.runtimeFile(runtime.instance_id))).node_path).toBe(oldNode);
    const installed = await readFile(serviceDefinitionFile(runtime), 'utf8');
    expect(installed).toContain(oldNode);
    expect(installed).not.toContain(newNode);
    expect(state.loadedDefinition).toBe(installed);
  });
});

describe('OneCLI 1.42.0 -> 1.45.0 gateway upgrade', GIT_HEAVY, () => {
  it('returns to the old database when the upgraded vault has no model ID to record', async () => {
    const host = await machine();
    const runtime = await assistant(host, { onecliGatewayVersion: '1.42.0' });
    const next = await nextRelease(host);
    const state = world(runtime);
    state.missingModelCredential = true;
    const { run, err } = cli(host, state, next, runtime);
    expect(await run(['update', '--id', runtime.instance_id, '--yes'])).toBe(1);
    expect(err.join('\n')).toContain('no model credential for provider claude');
    expect(state.onecliDbState).toBe('1.42-initial');
    expect(await readlink(runtime.checkout_root)).toBe(releaseName(host.first));
    expect(state.running).toBe(true);
  });

  it('keeps the first dump when resuming after migration inside the same fence, then rolls back to it', async () => {
    const host = await machine();
    const runtime = await assistant(host, { onecliGatewayVersion: '1.42.0' });
    const next = await nextRelease(host);
    const state = world(runtime);
    state.hangAt = 'probe';
    await killDuringUpdate(host, runtime, state, next);
    delete state.hangAt;
    expect((await readOperationRecord(host.paths, runtime.instance_id))?.phase).toBe('snapshotted');
    expect(await exists(runtime.checkout_root)).toBe(false);
    expect(state.onecliDbState).toBe('migrated-1.45');
    const { run } = cli(host, state, next, runtime);
    expect(await run(['update', '--id', runtime.instance_id, '--yes'])).toBe(0);
    expect(state.onecliBackups).toHaveLength(1);
    expect(await run(['rollback', '--id', runtime.instance_id, '--yes'])).toBe(0);
    expect(state.onecliDbState).toBe('1.42-initial');
    expect(await readlink(runtime.checkout_root)).toBe(releaseName(host.first));
  });

  it('never replaces a missing snapshot with the migrated database on the same fence', async () => {
    const host = await machine();
    const runtime = await assistant(host, { onecliGatewayVersion: '1.42.0' });
    const next = await nextRelease(host);
    const state = world(runtime);
    state.hangAt = 'probe';
    await killDuringUpdate(host, runtime, state, next);
    delete state.hangAt;
    expect(state.onecliDbState).toBe('migrated-1.45');
    const snapshotDir = path.dirname(state.onecliBackups[0]!).replace(/\.building$/u, '');
    await rm(snapshotDir, { recursive: true });
    const { run, err } = cli(host, state, next, runtime);
    expect(await run(['update', '--id', runtime.instance_id, '--yes'])).toBe(1);
    expect(err.join('\n')).toContain('pre-upgrade OneCLI database backup');
    expect(state.onecliBackups).toHaveLength(1);
    expect(state.onecliRestores).toEqual([]);
    expect(await exists(runtime.checkout_root)).toBe(false);
    expect(state.running).toBe(false);
  });

  it('finishes an interrupted pre-switch import before retrying the upgrade', async () => {
    const host = await machine();
    const runtime = await assistant(host, { onecliGatewayVersion: '1.42.0' });
    const next = await nextRelease(host);
    const state = world(runtime);
    state.failGrantConversion = true;
    state.hangAt = 'restore-onecli';
    await killDuringUpdate(host, runtime, state, next);
    delete state.hangAt;
    delete state.failGrantConversion;
    expect(state.onecliDbState).toBe('incomplete-import');
    const atStart: string[] = [];
    state.onStart = () => atStart.push(state.onecliDbState);
    const { run } = cli(host, state, next, runtime);
    expect(await run(['update', '--id', runtime.instance_id, '--yes'])).toBe(0);
    expect(atStart).toEqual(['migrated-1.45']);
    expect(state.onecliBackups).toHaveLength(1);
    expect(state.onecliRestores).toEqual([state.onecliBackups[0]!.replace('.building/', '/')]);
  });

  it('keeps the original switch failure when the recovery write also fails and never reverts a published link blindly', async () => {
    const host = await machine();
    const runtime = await assistant(host, { onecliGatewayVersion: '1.42.0' });
    const next = await nextRelease(host);
    const state = world(runtime);
    const id = runtime.instance_id;
    await killAfter('snapshotted', host, runtime, state, next);
    const operation = await acquireInstanceOperation(host.paths, id, {
      command: 'update',
      target: release(host, next.commit),
    });
    if (!operation) throw new Error('The test instance operation was busy');
    const cause = new GwsEaError('disk_full', 'No space to record the switch.');
    records.switchFailures.push(cause, new GwsEaError('write_failed', 'Cannot advance the operation.'));
    try {
      const failure: unknown = await continueUpdate(operation, dependencies(state, next, runtime)).catch(
        (error: unknown) => error,
      );
      expect(failure).toMatchObject({ cause, code: 'operation_recovery_unknown' });
      if (!(failure instanceof GwsEaError)) throw new Error('Expected a recovery failure');
      expect(failure.message).toContain(cause.message);
      expect(failure.message).toContain('Cannot advance the operation.');
      expect(failure.message).toContain(`gws-ea status --id ${id} --details`);
      expect(failure.details?.continueWith).toBeUndefined();
    } finally {
      operation.release();
    }
    expect(await readlink(runtime.checkout_root)).toBe(releaseName(next.commit));
    expect((await readOperationRecord(host.paths, id))?.phase).toBe('snapshotted');
    expect(state.onecliRestores).toEqual([]);
    expect(await cli(host, state, next, runtime).run(['update', '--id', id, '--yes'])).toBe(0);
    expect(state.onecliBackups).toHaveLength(1);
  });

  it.each([false, true])(
    'keeps the status command from automatic recovery when only the journal is readable (json=%s)',
    async (json) => {
      const host = await machine();
      const runtime = await assistant(host, { onecliGatewayVersion: '1.42.0' });
      const next = await nextRelease(host);
      const state = world(runtime);
      state.missingModelCredential = true;
      state.failOnecliImport = true;
      const id = runtime.instance_id;
      const read = registry.getInstanceReservation;
      const inspect = vi.spyOn(registry, 'getInstanceReservation').mockImplementation(async (...args) => {
        if (state.onecliDbState === 'incomplete-import')
          throw new GwsEaError('registry_unavailable', 'Registry unavailable.');
        return read(...args);
      });
      const { run, err, out } = cli(host, state, next, runtime);
      try {
        expect(await run(['update', '--id', id, '--yes', ...(json ? ['--json'] : [])])).toBe(1);
      } finally {
        inspect.mockRestore();
      }
      if (json)
        expect(JSON.parse(out.join('\n'))).toMatchObject({
          next_actions: [{ kind: 'command', argv: ['gws-ea', 'status', '--id', id, '--details'] }],
        });
      const message = (json ? out : err).join('\n');
      expect(message).toContain('no model credential for provider claude');
      expect(message).toContain('psql import interrupted');
      expect(message).toContain('Registry unavailable.');
      expect(message).toContain(`gws-ea status --id ${id} --details`);
      expect(message).not.toMatch(/gws-ea (update|rollback) --id/);
      expect(await readOperationRecord(host.paths, id)).toMatchObject({ kind: 'rollback', phase: 'snapshotted' });
    },
  );

  it.each([false, true])(
    'reports the update and rollback errors when the pending continuation cannot be read (json=%s)',
    async (json) => {
      const host = await machine();
      const runtime = await assistant(host, { onecliGatewayVersion: '1.42.0' });
      const next = await nextRelease(host);
      const state = world(runtime);
      state.missingModelCredential = true;
      state.failOnecliImport = true;
      const read = operations.readOperationRecord;
      const inspect = vi.spyOn(operations, 'readOperationRecord').mockImplementation(async (...args) => {
        if (state.onecliDbState === 'incomplete-import')
          throw new GwsEaError('invalid_operation', 'Cannot read the operation.');
        return read(...args);
      });
      const { run, err, out } = cli(host, state, next, runtime);
      try {
        expect(await run(['update', '--id', runtime.instance_id, '--yes', ...(json ? ['--json'] : [])])).toBe(1);
      } finally {
        inspect.mockRestore();
      }
      if (json)
        expect(JSON.parse(out.join('\n'))).toMatchObject({
          error: { code: 'operation_recovery_unknown' },
          next_actions: [{ kind: 'command', argv: ['gws-ea', 'status', '--id', runtime.instance_id, '--details'] }],
        });
      const message = (json ? out : err).join('\n');
      expect(message).toContain('no model credential for provider claude');
      expect(message).toContain('psql import interrupted');
      expect(message).toContain('Cannot read the operation.');
      expect(message).not.toContain('Retry with:');
      expect(message).not.toContain('Resume it with');
      expect(message).toContain(`gws-ea status --id ${runtime.instance_id} --details`);
      expect(state.running).toBe(false);
      expect(await readOperationRecord(host.paths, runtime.instance_id)).toMatchObject({
        kind: 'rollback',
        phase: 'snapshotted',
      });
    },
  );

  it.each([false, true])(
    'keeps an automatic rollback resumable if importing the old database fails (json=%s)',
    async (json) => {
      const host = await machine();
      const runtime = await assistant(host, { onecliGatewayVersion: '1.42.0' });
      const next = await nextRelease(host);
      const state = world(runtime);
      state.missingModelCredential = true;
      state.failOnecliImport = true;
      const { run, err, out } = cli(host, state, next, runtime);
      expect(await run(['update', '--id', runtime.instance_id, '--yes', ...(json ? ['--json'] : [])])).toBe(1);
      expect(state.onecliDbState).toBe('incomplete-import');
      expect(state.running).toBe(false);
      if (json)
        expect(JSON.parse(out.join('\n'))).toMatchObject({
          error: { code: 'update_recovery_failed' },
          next_actions: [{ kind: 'command', argv: ['gws-ea', 'rollback', '--id', runtime.instance_id] }],
        });
      expect((json ? out : err).join('\n')).toContain(`gws-ea rollback --id ${runtime.instance_id}`);
      expect(err.join('\n')).not.toContain('Retry with: gws-ea update');
      const pending = await readOperationRecord(host.paths, runtime.instance_id);
      expect(pending).toMatchObject({ kind: 'rollback', phase: 'snapshotted', commit_point: 'record' });
      expect(pending?.closed).toBeUndefined();
      delete state.failOnecliImport;
      expect(await run(['rollback', '--id', runtime.instance_id, '--yes'])).toBe(0);
      expect(state.onecliDbState).toBe('1.42-initial');
      expect(state.onecliBackups).toHaveLength(2);
      expect(await readlink(runtime.checkout_root)).toBe(releaseName(host.first));
      expect(state.running).toBe(true);
      expect(await readOperationRecord(host.paths, runtime.instance_id)).toBeUndefined();
    },
  );

  it('never restores an old dump after re-fencing a release that served and wrote again', async () => {
    const host = await machine();
    const runtime = await assistant(host, { onecliGatewayVersion: '1.42.0' });
    const next = await nextRelease(host);
    const state = world(runtime);
    state.failGrantConversion = true;
    state.startFails = true;
    const { run } = cli(host, state, next, runtime);
    expect(await run(['update', '--id', runtime.instance_id, '--yes'])).toBe(1);
    expect(await readlink(runtime.checkout_root)).toBe(releaseName(host.first));
    delete state.startFails;
    delete state.failGrantConversion;
    reboot(state, runtime);
    state.onecliDbState = '1.42-later-writes';
    // A second update removes the old link, then dies before refreshing the snapshot.
    await fence(layoutOf(host, runtime));
    reboot(state, runtime);
    expect(await run(['rollback', '--id', runtime.instance_id, '--yes'])).toBe(0);
    expect(state.onecliDbState).toBe('1.42-later-writes');
    expect(state.onecliRestores).toHaveLength(1);
    expect(state.running).toBe(true);
  });

  it('takes a fresh dump after the left release serves and writes under a new fence', async () => {
    const host = await machine();
    const runtime = await assistant(host, { onecliGatewayVersion: '1.42.0' });
    const next = await nextRelease(host);
    const state = world(runtime);
    state.failGrantConversion = true;
    state.startFails = true;
    const { run } = cli(host, state, next, runtime);
    expect(await run(['update', '--id', runtime.instance_id, '--yes'])).toBe(1);
    expect(await readlink(runtime.checkout_root)).toBe(releaseName(host.first));
    delete state.startFails;
    delete state.failGrantConversion;
    reboot(state, runtime);
    state.onecliDbState = '1.42-later-writes';
    expect(await run(['update', '--id', runtime.instance_id, '--yes'])).toBe(0);
    expect(state.onecliBackups).toHaveLength(2);
    expect(state.onecliDbState).toBe('migrated-1.45-later-writes');
    expect(await run(['rollback', '--id', runtime.instance_id, '--yes'])).toBe(0);
    expect(state.onecliDbState).toBe('1.42-later-writes');
    expect(state.onecliRestores).toHaveLength(2);
  });

  it('returns to the legacy gateway without booting a conversion until the operator replaces an incompatible policy', async () => {
    const host = await machine();
    const runtime = await assistant(host, { onecliGatewayVersion: '1.42.0' });
    const next = await nextRelease(host);
    const state = world(runtime);
    const { run, err } = cli(host, state, next, runtime);
    const args = ['update', '--id', runtime.instance_id, '--yes'];
    state.incompatiblePolicy = 'deny-drive';
    expect(await run(args)).toBe(1);
    expect(err.join(' ')).toContain('Replace rule deny-drive');
    expect(state.running).toBe(true);
    expect(await readlink(runtime.checkout_root)).toBe(releaseName(host.first));
    expect(state.onecliDbState).toBe('1.42-initial');
    expect(state.onecliBackups).toHaveLength(0);
    expect(state.onecliRestores).toHaveLength(0);
    expect(await readOperationRecord(host.paths, runtime.instance_id)).toBeUndefined();
    delete state.incompatiblePolicy;
    expect(await run(args)).toBe(0);
    await expectUpdated(host, runtime, next, state);
    expect(state.onecliDbState).toBe('migrated-1.45');
  });

  it('previews the version bump, snapshots Postgres under the fence, converts grants, and backfills provider-credentials.json', async () => {
    const host = await machine();
    const runtime = await assistant(host, { onecliGatewayVersion: '1.42.0' });
    const next = await nextRelease(host);
    const state = world(runtime);

    const staged = await stage(host, runtime, dependencies(state, next, runtime));
    expect(staged.preview.gateway).toMatchObject({
      currentVersion: '1.42.0',
      releaseVersion: LAUNCHER_PINS.onecliGateway,
    });
    const preview = updatePreviewLines(staged.preview).join('\n');
    expect(preview).toContain(`Gateway version: 1.42.0 → ${LAUNCHER_PINS.onecliGateway}`);
    expect(preview).toContain('converting agents to explicit grants');
    expect(preview).toContain('publish pending policy changes or remove rate limits');

    const { run } = cli(host, state, next, runtime);
    expect(await run(['update', '--id', runtime.instance_id, '--yes'])).toBe(0);

    await expectUpdated(host, runtime, next, state);
    const point = await readRollbackPoint(host.paths, runtime.instance_id);
    const backupFile = layoutOf(host, runtime).onecliSnapshotBackup(point!.snapshot);
    expect(state.onecliBackups).toEqual([
      path.join(`${layoutOf(host, runtime).snapshot(point!.snapshot)}.building`, 'onecli-db.sql'),
    ]);
    expect(await exists(state.onecliBackups[0]!)).toBe(false);
    expect(await readFile(backupFile, 'utf8')).toContain('1.42-initial');
    expect(state.onecliDbState).toBe('migrated-1.45');
    const recorded = JSON.parse(
      await readFile(path.join(runtime.state_root, 'data', 'onecli', 'provider-credentials.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(recorded).toMatchObject({ providers: { claude: ['sec-anthropic'] } });
  });

  it('restores the 1.42.0 Postgres backup before serving 1.42.0 again when 1.45.0 grant conversion fails', async () => {
    const host = await machine();
    const runtime = await assistant(host, { onecliGatewayVersion: '1.42.0' });
    const next = await nextRelease(host);
    const state = world(runtime);
    state.failGrantConversion = true;

    const { run, err } = cli(host, state, next, runtime);
    expect(await run(['update', '--id', runtime.instance_id, '--yes'])).toBe(1);

    expect(err.join('\n')).toContain('grant conversion did not succeed cleanly');
    expect(state.onecliBackups).toHaveLength(1);
    expect(state.onecliRestores).toEqual([state.onecliBackups[0]!.replace('.building/', '/')]);
    expect(state.onecliDbState).toBe('1.42-initial');
    expect(await readlink(runtime.checkout_root)).toBe(releaseName(host.first));
    expect(state.running).toBe(true);
    expect(await readOperationRecord(host.paths, runtime.instance_id)).toBeUndefined();
  });
});
