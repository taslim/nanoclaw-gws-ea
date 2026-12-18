/**
 * `rollback` returns an assistant, built and updated as the fixture's world
 * leaves it, to its rollback point: code only when no schema moved, the
 * snapshot its update took once a shown discard is confirmed when one did.
 * The switch moves no state; a snapshot restore quarantines the state it
 * replaces and hands the host every person forgotten since the snapshot. Git,
 * tar, SQLite, and the files are real; the service manager, Docker and
 * OneCLI, `ps`, `lsof`, the release's scripts, the host's status and its
 * Google Chat health, and `ncl` are faked at their boundaries (see
 * `testing/cutover-fixture.ts`).
 */
import { mkdirSync, readlinkSync, writeFileSync } from 'node:fs';
import { mkdir, readdir, readFile, readlink, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { testLoginStore } from '../modules/gws-ea-browser/testing/login-store.js';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WhatsAppAuthStore } from '../modules/gws-ea-whatsapp/auth-store.js';
import { writeWhatsAppLink } from '../modules/gws-ea-whatsapp/paths.js';

import { peopleForgetHandoffFile, readPeopleForgetHandoff } from '../modules/gws-ea-people/forget-handoff.js';
import {
  ADDED_MIGRATION,
  applying,
  assistant,
  cli,
  converse,
  dependencies,
  exists,
  imageBase,
  killDuringUpdate,
  layoutOf,
  LIVE_MIGRATIONS,
  machine,
  MAIN_SKILLS,
  MEMORY,
  messages,
  NEW_IMAGE,
  nextRelease,
  reboot,
  release,
  releaseTag,
  removeTemporaryRoots,
  repositoryImages,
  serviceDefinitionFile,
  SESSION,
  status,
  temporaryRoot,
  world,
  type Machine,
  type Release,
  type World,
} from './testing/cutover-fixture.js';
import { acquireInstanceOperation } from './journal.js';
import { readOperationRecord, readRollbackPoint, type OperationPhase, type RollbackMode } from './operation.js';
import { getInstanceReservation } from './registry.js';
import { pointCurrent, releaseName } from './release-layout.js';
import { rollBack, rollbackPreviewLines, summarizeDiscard, type RollbackPreview } from './rollback.js';
import * as secrets from './secrets.js';
import { loadInstanceRuntimeConfig, type InstanceRuntimeConfig } from './service.js';
import { GwsEaError, releaseOf } from './types.js';
import { readCentralMigrations } from './verify.js';

/**
 * Kill the process once the operation record is written at `phase`, or just
 * before it is written at `before`, as a crash then would.
 */
const records = vi.hoisted(() => ({
  killAfter: undefined as string | undefined,
  killBefore: undefined as string | undefined,
  returnFault: undefined as 'kill' | 'refuse' | 'close-before' | 'close-after' | undefined,
  reached: undefined as (() => void) | undefined,
}));
vi.mock('../community-portal/private-file.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../community-portal/private-file.js')>();
  const writePrivate: typeof actual.writePrivate = async (file, value) => {
    const phase = typeof value === 'object' && value !== null && 'phase' in value ? value.phase : undefined;
    const record = file.endsWith('/operation.json') && phase !== undefined;
    if (record && phase === records.killBefore) {
      records.killBefore = undefined;
      records.reached?.();
      await new Promise(() => undefined);
    }
    const returning =
      record && typeof value === 'object' && value !== null && 'returning' in value && value.returning === true;
    if (returning && records.returnFault === 'refuse') throw new Error('return claim failed');
    const closing =
      record && typeof value === 'object' && value !== null && 'closed' in value && value.closed === 'failed';
    if (closing && records.returnFault === 'close-before')
      throw new GwsEaError('journal_write_failed', 'Journal close write failed.');
    await actual.writePrivate(file, value);
    if (closing && records.returnFault === 'close-after') throw new Error('journal close sync failed');
    if ((record && phase === records.killAfter) || (returning && records.returnFault === 'kill')) {
      records.killAfter = undefined;
      records.returnFault = undefined;
      records.reached?.();
      await new Promise(() => undefined);
    }
  };
  return { ...actual, writePrivate };
});

afterEach(removeTemporaryRoots);
afterEach(() => {
  records.killAfter = undefined;
  records.killBefore = undefined;
  records.returnFault = undefined;
});

/** Each case stages and switches real Git releases twice, which a loaded machine slows. */
const GIT_HEAVY = { timeout: 90_000 } as const;

/** An assistant created at the machine's first release, holding message `m1`, then updated to the next release. */
async function updatedAssistant(
  files: Readonly<Record<string, string>> = {},
  migrate = applying(),
): Promise<{ host: Machine; runtime: InstanceRuntimeConfig; next: Release; state: World }> {
  const host = await machine();
  const runtime = await assistant(host);
  await converse(runtime, 'm1');
  const next = await nextRelease(host, { ...NEW_IMAGE, ...files });
  const state = world(runtime, migrate);
  expect(await cli(host, state, next, runtime).run(['update', '--id', runtime.instance_id, '--yes'])).toBe(0);
  return { host, runtime, next, state };
}

/** Have the release the update deployed migrate the live database and serve messages, as its host does. */
async function migratedByNext(runtime: InstanceRuntimeConfig, ...served: readonly string[]): Promise<void> {
  applying(ADDED_MIGRATION)(path.join(runtime.state_root, 'data', 'v2.db'));
  if (served.length > 0) await converse(runtime, ...served);
}

/** A person forgotten: the fingerprint the people module keeps of each identity it forgot. */
const FORGOTTEN = { fingerprint: 'f'.repeat(64), forgotten_at: '2026-10-08T09:00:00.000Z' };

/** Record the fingerprints of identities forgotten in the central database under `stateRoot`. */
function forget(stateRoot: string, ...rows: ReadonlyArray<typeof FORGOTTEN>): void {
  const database = new Database(path.join(stateRoot, 'data', 'v2.db'));
  try {
    database.exec(
      'CREATE TABLE IF NOT EXISTS gws_ea_people_fingerprints (fingerprint TEXT PRIMARY KEY, forgotten_at TEXT NOT NULL)',
    );
    for (const row of rows) {
      database.prepare('INSERT INTO gws_ea_people_fingerprints VALUES (?, ?)').run(row.fingerprint, row.forgotten_at);
    }
  } finally {
    database.close();
  }
}

/** The people forgotten since the snapshot that a restore handed the host to forget again, if any. */
function forgetHandoff(runtime: InstanceRuntimeConfig) {
  return readPeopleForgetHandoff(peopleForgetHandoffFile(path.join(runtime.state_root, 'data')));
}

/** The inode of the central database, which a code-only rollback never moves. */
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

/**
 * The assistant once a rollback from `next` to the machine's first release is
 * committed and finished: the registry and the live link name the first
 * release again, there is nothing left to roll back to, and everything only
 * `next` used is pruned.
 */
async function expectRolledBack(host: Machine, runtime: InstanceRuntimeConfig, next: Release, state: World) {
  const id = runtime.instance_id;
  const layout = layoutOf(host, runtime);
  expect(releaseOf(await getInstanceReservation(host.paths, id))).toEqual(release(host, host.first));
  expect(await readlink(runtime.checkout_root)).toBe(releaseName(host.first));
  expect(JSON.parse(await readFile(path.join(runtime.state_root, 'data', 'upgrade-state.json'), 'utf8'))).toEqual({
    commit: host.first,
    via: 'gws-ea',
  });
  expect(await readRollbackPoint(host.paths, id)).toBeUndefined();
  expect(await readOperationRecord(host.paths, id)).toBeUndefined();
  expect(await exists(layout.release(releaseName(next.commit)))).toBe(false);
  expect(await exists(layout.kept(releaseName(next.commit)))).toBe(false);
  expect(state.tags.has(releaseTag(runtime, next.commit))).toBe(false);
  expect(await readdir(path.join(layout.root, 'snapshots')).catch(() => [])).toEqual([]);
  expect(repositoryImages(state, imageBase(runtime)).untagged).toEqual([]);
  expect(state.running).toBe(true);
}

describe('gws-ea rollback when no schema moved', GIT_HEAVY, () => {
  it('moves only the live link: every message since the update is kept, and main gets its own skills back', async () => {
    const { host, runtime, next, state } = await updatedAssistant({
      [MAIN_SKILLS]: `${JSON.stringify(['agent-browser', 'gmail'])}\n`,
    });
    const voicePolicy = path.join(host.paths.configRoot, 'voice.json');
    const modelFile = path.join(host.paths.stateRoot, 'voice', 'shared-model.bin');
    const voiceRecord = JSON.stringify({ schemaVersion: 1, enabled: true, installationDir: path.dirname(modelFile) });
    await mkdir(path.dirname(modelFile), { recursive: true, mode: 0o700 });
    await writeFile(modelFile, 'shared immutable model');
    await writeFile(voicePolicy, voiceRecord, { mode: 0o600 });
    await converse(runtime, 'm2');
    expect(mainSkills(runtime)).toEqual(['agent-browser', 'gmail']);
    const inode = await centralInode(runtime);
    const confirmRollback = vi.fn(async () => false);
    const { run, transcript: out } = cli(host, state, next, runtime, { confirmRollback });

    expect(await run(['rollback', '--id', runtime.instance_id])).toBe(0);
    expect(confirmRollback).not.toHaveBeenCalled();

    await expectRolledBack(host, runtime, next, state);
    expect(await readFile(voicePolicy, 'utf8')).toBe(voiceRecord);
    expect(await readFile(modelFile, 'utf8')).toBe('shared immutable model');
    expect(await readFile(path.join(runtime.state_root, '.env'), 'utf8')).toContain(
      `GWS_EA_VOICE_POLICY_FILE=${voicePolicy}`,
    );
    expect(await centralInode(runtime)).toBe(inode);
    expect(messages(runtime.state_root)).toEqual(['m1', 'm2']);
    expect(await readFile(path.join(runtime.checkout_root, MEMORY), 'utf8')).toContain('mornings');
    expect(mainSkills(runtime)).toEqual(['agent-browser']);
    expect(await exists(path.join(layoutOf(host, runtime).root, 'quarantine'))).toBe(false);
    expect(out).toContain(`Assistant ${runtime.instance_id} was rolled back to dogfood ${host.first.slice(0, 12)}.`);
    expect(out).toContain(
      'Only its code went back: every conversation, memory, and setting since the update was kept.',
    );
  });

  it('refuses an assistant that keeps no rollback point, changing nothing', async () => {
    const host = await machine();
    const runtime = await assistant(host);
    const next = await nextRelease(host);
    const state = world(runtime);
    const { run, err } = cli(host, state, next, runtime);

    expect(await run(['rollback', '--id', runtime.instance_id])).toBe(1);

    expect(err.join('\n')).toContain('keeps no rollback point, so there is nothing to roll back to');
    expect(state.events).toEqual([]);
  });

  it('uses the kept pins and repairs damaged live Compose during rollback', async () => {
    const { host, runtime, next, state } = await updatedAssistant();
    const compose = path.join(runtime.instance_root, 'onecli', 'compose.yaml');
    const known = await readFile(compose, 'utf8');
    await writeFile(compose, 'damaged live compose');
    const { run, err } = cli(host, state, next, runtime);
    expect(await run(['rollback', '--id', runtime.instance_id, '--yes']), err.join(' ')).toBe(0);
    expect(await readFile(compose, 'utf8')).toBe(known);
    expect(state.onecliRestores).toHaveLength(0);
  });

  it('refuses an assistant that is turned off, naming gws-ea start and changing nothing', async () => {
    const { host, runtime, next, state } = await updatedAssistant();
    Object.assign(state, { disabled: true, loaded: false, running: false });
    state.events.length = 0;
    const { run, err } = cli(host, state, next, runtime);

    expect(await run(['rollback', '--id', runtime.instance_id, '--yes'])).toBe(1);

    expect(err.join('\n')).toContain(
      `is turned off; start it with gws-ea start --id ${runtime.instance_id} to roll it back`,
    );
    expect(await readlink(runtime.checkout_root)).toBe(releaseName(next.commit));
    expect(state.events).toEqual([]);
    expect(state.running).toBe(false);
  });

  it('leaves the old browser policy untouched when rolling back to its earlier reader', async () => {
    const { host, runtime, next, state } = await updatedAssistant();
    const policy = path.join(runtime.instance_root, 'browser', 'policy.json');
    await mkdir(path.dirname(policy), { recursive: true, mode: 0o700 });
    await writeFile(policy, JSON.stringify({ schemaVersion: 2, enabled: false, agentGroupIds: ['ag-main'] }), {
      mode: 0o600,
    });
    const original = await readFile(policy, 'utf8');
    const { run } = cli(host, state, next, runtime);

    expect(await run(['rollback', '--id', runtime.instance_id])).toBe(0);

    expect(await readFile(policy, 'utf8')).toBe(original);
    expect(await readlink(runtime.checkout_root)).toBe(releaseName(host.first));
    expect(await readOperationRecord(host.paths, runtime.instance_id)).toBeUndefined();
  });

  it('goes back to the release it left, serving, when something holds its state open at the fence', async () => {
    const { host, runtime, next, state } = await updatedAssistant();
    const database = path.join(runtime.state_root, 'data', 'v2.db');
    state.openFiles = `p777\ncsqlite3\nf3\nn${database}\n`;
    const { run, err } = cli(host, state, next, runtime);

    expect(await run(['rollback', '--id', runtime.instance_id])).toBe(1);

    expect(err.join('\n')).toContain(`sqlite3 (PID 777) holds ${database}`);
    expect(err.join('\n')).toContain(`went back: the assistant runs dogfood ${next.commit.slice(0, 12)} again`);
    expect(await readlink(runtime.checkout_root)).toBe(releaseName(next.commit));
    expect(state.running).toBe(true);
    expect(await readOperationRecord(host.paths, runtime.instance_id)).toBeUndefined();
    expect((await readRollbackPoint(host.paths, runtime.instance_id))?.release).toEqual(release(host, host.first));
  });

  it("goes back past the files Docker Desktop's VM kept from the assistant's exited containers", async () => {
    const { host, runtime, next, state } = await updatedAssistant();
    state.vmRetained = `p5677\nccom.apple.Virtualization.Virtua\nf9\nn${path.join(runtime.state_root, 'data', 'v2.db')}\n`;
    const { run } = cli(host, state, next, runtime);

    expect(await run(['rollback', '--id', runtime.instance_id])).toBe(0);

    await expectRolledBack(host, runtime, next, state);
  });

  it("rebuilds the release's agent image when it is gone, before it stops anything", async () => {
    const { host, runtime, next, state } = await updatedAssistant();
    const gone = state.tags.get(releaseTag(runtime, host.first))!;
    state.tags.delete(releaseTag(runtime, host.first));
    state.ids.delete(gone);
    const events = state.events.length;

    expect(await cli(host, state, next, runtime).run(['rollback', '--id', runtime.instance_id])).toBe(0);

    expect(state.events.slice(events)).toEqual(['build', 'stop running', 'start']);
    expect(state.tags.has(releaseTag(runtime, host.first))).toBe(true);
    await expectRolledBack(host, runtime, next, state);
  });
});

describe('gws-ea rollback when a schema moved', GIT_HEAVY, () => {
  /** An assistant whose update migrated the database and served `m2` on the new release. */
  async function migrated() {
    const updated = await updatedAssistant();
    await migratedByNext(updated.runtime, 'm2');
    return updated;
  }

  it('shows the snapshot time and what it discards, and refuses without --yes when nobody can be asked', async () => {
    const { host, runtime, next, state } = await migrated();
    const events = state.events.length;
    const confirmRollback = vi.fn(async () => true);
    const { run, out } = cli(host, state, next, runtime, { confirmRollback });

    expect(await run(['rollback', '--id', runtime.instance_id, '--json', '--no-input'])).toBe(10);

    expect(JSON.parse(out.join('\n'))).toMatchObject({
      outcome: 'paused',
      changed: false,
      data: {
        instance_id: runtime.instance_id,
        preview: {
          instanceId: runtime.instance_id,
          reason: 'central_schema',
          discarded: { inbound: { count: 1, ids: ['m2'] }, centralRows: [{ table: 'schema_version', count: 1 }] },
          keptAt: expect.stringContaining(path.join(layoutOf(host, runtime).root, 'quarantine')),
        },
      },
      error: { code: 'input_required' },
      next_actions: expect.arrayContaining([
        { kind: 'command', argv: ['gws-ea', 'rollback', '--id', runtime.instance_id, '--yes'] },
      ]),
    });
    expect(confirmRollback).not.toHaveBeenCalled();
    // Nothing changed: the assistant was never stopped, and no record was written.
    expect(state.events.slice(events)).toEqual([]);
    expect(state.running).toBe(true);
    expect(await readOperationRecord(host.paths, runtime.instance_id)).toBeUndefined();
    expect(await readlink(runtime.checkout_root)).toBe(releaseName(next.commit));
  });

  it('serves the release it would leave again when the restore is declined', async () => {
    const { host, runtime, next, state } = await migrated();
    const shown: RollbackPreview[] = [];
    const { run, transcript: out } = cli(host, state, next, runtime, {
      confirmRollback: async (preview) => {
        shown.push(preview);
        return false;
      },
    });

    expect(await run(['rollback', '--id', runtime.instance_id])).toBe(0);

    expect(shown).toHaveLength(1);
    expect(out).toContain(
      `Rollback cancelled. Assistant ${runtime.instance_id} stays on dogfood ${next.commit.slice(0, 12)} as before.`,
    );
    expect(await readlink(runtime.checkout_root)).toBe(releaseName(next.commit));
    expect(messages(runtime.state_root)).toEqual(['m1', 'm2']);
    expect(readCentralMigrations(runtime.state_root)).toEqual([...LIVE_MIGRATIONS, ADDED_MIGRATION]);
    expect(state.running).toBe(true);
    expect(await readOperationRecord(host.paths, runtime.instance_id)).toBeUndefined();
    expect((await readRollbackPoint(host.paths, runtime.instance_id))?.release).toEqual(release(host, host.first));
  });

  it('restores the snapshot once confirmed, keeping the state it replaced in quarantine', async () => {
    const { host, runtime, next, state } = await migrated();
    const { run, transcript: out } = cli(host, state, next, runtime);

    expect(await run(['rollback', '--id', runtime.instance_id, '--yes'])).toBe(0);

    await expectRolledBack(host, runtime, next, state);
    expect(readCentralMigrations(runtime.state_root)).toEqual([...LIVE_MIGRATIONS]);
    expect(messages(runtime.state_root)).toEqual(['m1']);
    const quarantine = path.join(layoutOf(host, runtime).root, 'quarantine');
    const [kept] = await readdir(quarantine);
    expect(messages(path.join(quarantine, kept!))).toEqual(['m1', 'm2']);
    expect(out.join('\n')).toContain(`is kept in ${path.join(quarantine, kept!)}`);
    // Its receipt records what it discarded, kept with the release it returned to.
    const receipt = JSON.parse(
      await readFile(path.join(layoutOf(host, runtime).kept(releaseName(host.first)), 'rollback.json'), 'utf8'),
    ) as { mode: string; discarded: { inbound: { ids: string[] } } };
    expect(receipt.mode).toBe('snapshot');
    expect(receipt.discarded.inbound.ids).toEqual(['m2']);
  });

  it("restores the snapshot when only the session databases' schema moved, saying why", async () => {
    const { host, runtime, next, state } = await updatedAssistant();
    // The new release served m2, and added a column to the session's inbound database as its host opened it.
    await converse(runtime, 'm2');
    const inbound = new Database(path.join(runtime.state_root, SESSION, 'inbound.db'));
    try {
      inbound.exec('ALTER TABLE messages_in ADD COLUMN on_wake INTEGER');
    } finally {
      inbound.close();
    }
    const { run, transcript: out } = cli(host, state, next, runtime);

    expect(await run(['rollback', '--id', runtime.instance_id, '--yes'])).toBe(0);

    expect(out.join('\n')).toContain("because the update changed its session databases' schema");
    await expectRolledBack(host, runtime, next, state);
    expect(messages(runtime.state_root)).toEqual(['m1']);
    expect(readCentralMigrations(runtime.state_root)).toEqual([...LIVE_MIGRATIONS]);
  });

  it('goes back to the release it left with the state it had when the restored release fails its checks', async () => {
    const { host, runtime, next, state } = await migrated();
    // The release it returns to never receives Google Chat.
    state.onStart = (root) => {
      state.chatDown = readlinkSync(root) === releaseName(host.first);
      if (state.chatDown) void converse(runtime, 'written-by-the-restored-release');
    };
    const { run, err } = cli(host, state, next, runtime);

    expect(await run(['rollback', '--id', runtime.instance_id, '--yes'])).toBe(1);

    expect(err.join('\n')).toContain(`went back: the assistant runs dogfood ${next.commit.slice(0, 12)} again`);
    expect(await readlink(runtime.checkout_root)).toBe(releaseName(next.commit));
    expect(readCentralMigrations(runtime.state_root)).toEqual([...LIVE_MIGRATIONS, ADDED_MIGRATION]);
    expect(messages(runtime.state_root)).toEqual(['m1', 'm2']);
    const quarantine = path.join(layoutOf(host, runtime).root, 'quarantine');
    const [returned] = await readdir(quarantine);
    expect(returned).toMatch(/-returned$/u);
    expect(messages(path.join(quarantine, returned!))).toEqual(['m1', 'written-by-the-restored-release']);
    expect(state.running).toBe(true);
    expect(await readOperationRecord(host.paths, runtime.instance_id)).toBeUndefined();
    expect((await readRollbackPoint(host.paths, runtime.instance_id))?.release).toEqual(release(host, host.first));
  });

  it('stays open going back when its return fails before the state it replaced is back, and rollback --id finishes it', async () => {
    const { host, runtime, next, state } = await migrated();
    const database = path.join(runtime.state_root, 'data', 'v2.db');
    // The release it returns to never receives Google Chat, and once it ran, something holds its state open.
    state.onStart = (root) => {
      state.chatDown = readlinkSync(root) === releaseName(host.first);
      if (state.chatDown) state.openFiles = `p777\ncsqlite3\nf3\nn${database}\n`;
    };
    const id = runtime.instance_id;
    const { run, err } = cli(host, state, next, runtime);

    expect(await run(['rollback', '--id', id, '--yes'])).toBe(1);

    expect(err.join('\n')).toContain(`sqlite3 (PID 777) holds ${database}`);
    expect(err.join('\n')).toContain(`Continue going back with gws-ea rollback --id ${id}`);
    const record = await readOperationRecord(host.paths, id);
    expect(record).toMatchObject({ kind: 'rollback', returning: true });
    expect(record).not.toHaveProperty('closed');
    expect((await status(host, state, next, runtime)).operation).toMatchObject({
      state: 'open',
      continue_with: `gws-ea rollback --id ${id}`,
    });
    // What the new release recorded is still held aside, whole.
    const quarantine = path.join(layoutOf(host, runtime).root, 'quarantine');
    const [held] = await readdir(quarantine);
    expect(messages(path.join(quarantine, held!))).toEqual(['m1', 'm2']);
    state.openFiles = '';
    delete state.onStart;
    delete state.chatDown;
    err.length = 0;

    expect(await run(['rollback', '--id', id, '--yes'])).toBe(1);

    expect(err.join('\n')).toContain(`went back: the assistant runs dogfood ${next.commit.slice(0, 12)} again`);
    expect(await readlink(runtime.checkout_root)).toBe(releaseName(next.commit));
    expect(readCentralMigrations(runtime.state_root)).toEqual([...LIVE_MIGRATIONS, ADDED_MIGRATION]);
    expect(messages(runtime.state_root)).toEqual(['m1', 'm2']);
    expect(await readOperationRecord(host.paths, id)).toBeUndefined();
    expect(state.running).toBe(true);
  });

  it('closes for fix-forward when going back fails too, and a newer update supersedes it', async () => {
    const { host, runtime, next, state } = await migrated();
    // Neither release receives Google Chat.
    state.chatDown = true;
    const id = runtime.instance_id;
    const { run, err } = cli(host, state, next, runtime);

    expect(await run(['rollback', '--id', id, '--yes'])).toBe(1);

    expect(err.join('\n')).toContain(`Fix it forward: update it to a newer release with gws-ea update --id ${id}`);
    expect(await readOperationRecord(host.paths, id)).toMatchObject({ closed: 'failed', kind: 'rollback' });
    expect((await status(host, state, next, runtime)).operation).toMatchObject({ state: 'failed' });
    expect(await run(['rollback', '--id', id, '--yes'])).toBe(1);
    expect(await run(['start', '--id', id])).toBe(1);
    const newer = await nextRelease(host);
    delete state.chatDown;

    expect(await cli(host, state, newer, runtime).run(['update', '--id', id, '--yes'])).toBe(0);

    expect(releaseOf(await getInstanceReservation(host.paths, id))).toEqual(release(host, newer.commit));
    expect(await readlink(runtime.checkout_root)).toBe(releaseName(newer.commit));
    expect(await readOperationRecord(host.paths, id)).toBeUndefined();
  });
});

describe('a rollback of an assistant turned off with follow-ups left', GIT_HEAVY, () => {
  it('refuses before running any follow-up', async () => {
    const host = await machine();
    const runtime = await assistant(host);
    const next = await nextRelease(host, NEW_IMAGE);
    const state = world(runtime);
    state.rebuildFails = true;
    expect(await cli(host, state, next, runtime).run(['update', '--id', runtime.instance_id, '--yes'])).toBe(1);
    const pending = (await readOperationRecord(host.paths, runtime.instance_id))?.follow_ups;
    delete state.rebuildFails;
    Object.assign(state, { disabled: true, loaded: false, running: false });

    expect(await cli(host, state, next, runtime).run(['rollback', '--id', runtime.instance_id, '--yes'])).toBe(1);

    expect(await readOperationRecord(host.paths, runtime.instance_id)).toMatchObject({
      kind: 'update',
      phase: 'committed',
      follow_ups: pending,
    });
    expect(await readlink(runtime.checkout_root)).toBe(releaseName(next.commit));
  });
});

describe('a rollback closed for fix-forward with follow-ups left', GIT_HEAVY, () => {
  it('hands them to the update that supersedes it, which reclaims the image a rebuild displaced', async () => {
    const host = await machine();
    const runtime = await assistant(host);
    const next = await nextRelease(host, NEW_IMAGE);
    const state = world(runtime);
    const id = runtime.instance_id;
    // The update rebuilds a group's image, but a container still runs the image it displaced, so it is not reclaimed.
    const displaced = state.tags.get(`${imageBase(runtime)}:ag-research`)!;
    state.imageInUse = displaced;
    expect(await cli(host, state, next, runtime).run(['update', '--id', id, '--yes'])).toBe(1);
    expect((await readOperationRecord(host.paths, id))?.follow_ups).toEqual([
      { kind: 'reclaim_image', image_id: displaced },
    ]);
    // The rollback takes that follow-up over, then fails, and so does going back: it is closed for fix-forward.
    state.chatDown = true;
    expect(await cli(host, state, next, runtime).run(['rollback', '--id', id, '--yes'])).toBe(1);
    expect(await readOperationRecord(host.paths, id)).toMatchObject({
      kind: 'rollback',
      closed: 'failed',
      follow_ups: [{ kind: 'reclaim_image', image_id: displaced }],
    });
    delete state.chatDown;
    delete state.imageInUse;
    const newer = await nextRelease(host);

    expect(await cli(host, state, newer, runtime).run(['update', '--id', id, '--yes'])).toBe(0);

    expect(await readlink(runtime.checkout_root)).toBe(releaseName(newer.commit));
    expect(state.ids.has(displaced)).toBe(false);
    expect(repositoryImages(state, imageBase(runtime)).untagged).toEqual([]);
    expect(await readOperationRecord(host.paths, id)).toBeUndefined();
  });
});

describe('a person forgotten after the snapshot', GIT_HEAVY, () => {
  it('is handed to the host to forget again when a rollback restores a snapshot from before the forget', async () => {
    const { host, runtime, next, state } = await updatedAssistant();
    // Forgotten after the snapshot, on the new release.
    await migratedByNext(runtime);
    forget(runtime.state_root, FORGOTTEN);

    expect(await cli(host, state, next, runtime).run(['rollback', '--id', runtime.instance_id, '--yes'])).toBe(0);

    expect(await forgetHandoff(runtime)).toEqual({ fingerprints: [FORGOTTEN] });
    const file = await stat(peopleForgetHandoffFile(path.join(runtime.state_root, 'data')));
    expect(file.mode & 0o777).toBe(0o600);
  });

  it('hands nothing over for an identity the restored state already forgot', async () => {
    const host = await machine();
    const runtime = await assistant(host);
    forget(runtime.state_root, FORGOTTEN);
    const next = await nextRelease(host, NEW_IMAGE);
    const state = world(runtime);
    expect(await cli(host, state, next, runtime).run(['update', '--id', runtime.instance_id, '--yes'])).toBe(0);
    await migratedByNext(runtime);

    expect(await cli(host, state, next, runtime).run(['rollback', '--id', runtime.instance_id, '--yes'])).toBe(0);

    expect(await forgetHandoff(runtime)).toBeUndefined();
  });

  it('hands nothing over for an identity forgotten after the snapshot and added back by the principal since', async () => {
    const { host, runtime, next, state } = await updatedAssistant();
    await migratedByNext(runtime);
    forget(runtime.state_root, FORGOTTEN);
    // Adding the identity back clears its fingerprint, so the state the restore replaces holds none.
    const database = new Database(path.join(runtime.state_root, 'data', 'v2.db'));
    try {
      database.prepare('DELETE FROM gws_ea_people_fingerprints WHERE fingerprint = ?').run(FORGOTTEN.fingerprint);
    } finally {
      database.close();
    }

    expect(await cli(host, state, next, runtime).run(['rollback', '--id', runtime.instance_id, '--yes'])).toBe(0);

    expect(await forgetHandoff(runtime)).toBeUndefined();
  });

  it('is handed over again by a rollback resumed after its restore, before the record moved on', async () => {
    const { host, runtime, next, state } = await updatedAssistant();
    await migratedByNext(runtime);
    forget(runtime.state_root, FORGOTTEN);
    const handoff = peopleForgetHandoffFile(path.join(runtime.state_root, 'data'));
    await killRollback(host, runtime, state, next, { before: 'snapshotted' });
    // Killed between the restore and the handoff's write: the restored state holds no handoff yet.
    await rm(handoff, { force: true });

    expect(await cli(host, state, next, runtime).run(['rollback', '--id', runtime.instance_id, '--yes'])).toBe(0);

    expect(await readPeopleForgetHandoff(handoff)).toEqual({ fingerprints: [FORGOTTEN] });
    expect(readCentralMigrations(runtime.state_root)).toEqual([...LIVE_MIGRATIONS]);
  });
});

/**
 * Run a rollback with `--yes` and kill it once its record is written at
 * `after`, or just before it is written at `before`, or at `state.hangAt`.
 */
async function killRollback(
  host: Machine,
  runtime: InstanceRuntimeConfig,
  state: World,
  next: Release,
  at: { readonly after?: OperationPhase; readonly before?: OperationPhase },
): Promise<void> {
  records.killAfter = at.after;
  records.killBefore = at.before;
  const reached = new Promise<'killed'>((resolve) => (records.reached = () => resolve('killed')));
  state.reached = () => records.reached?.();
  const operation = await acquireInstanceOperation(host.paths, runtime.instance_id, { command: 'rollback' });
  if (!operation) throw new Error('The test instance operation was busy');
  const run = rollBack(operation, dependencies(state, next, runtime), {
    present: () => undefined,
    confirm: async () => true,
  }).then(() => 'finished' as const);
  expect(await Promise.race([reached, run])).toBe('killed');
  operation.release();
}

/** Phases a rollback is killed right after recording, and the mode it takes: both at the fence, where it decides. */
const PHASES: ReadonlyArray<readonly [OperationPhase, RollbackMode]> = [
  ['staged', 'code_only'],
  ['fenced', 'code_only'],
  ['fenced', 'snapshot'],
  ['snapshotted', 'snapshot'],
  ['switched', 'code_only'],
  ['started', 'snapshot'],
  ['verified', 'code_only'],
];

describe('a rollback killed at each phase', GIT_HEAVY, () => {
  it.each(PHASES)('killed once %s is recorded (%s), is finished the same by rollback --id', async (phase, mode) => {
    const { host, runtime, next, state } = await updatedAssistant();
    // The new release served m2 and forgot a person; to need the snapshot back, it also migrated the database.
    if (mode === 'snapshot') await migratedByNext(runtime);
    await converse(runtime, 'm2');
    forget(runtime.state_root, FORGOTTEN);
    const inode = await centralInode(runtime);
    await killRollback(host, runtime, state, next, { after: phase });
    expect((await readOperationRecord(host.paths, runtime.instance_id))?.phase).toBe(phase);
    const { run, err } = cli(host, state, next, runtime);
    expect(await run(['start', '--id', runtime.instance_id])).toBe(1);
    expect(err.join('\n')).toContain(`Continue it with gws-ea rollback --id ${runtime.instance_id}`);

    expect(await run(['rollback', '--id', runtime.instance_id, '--yes'])).toBe(0);

    await expectRolledBack(host, runtime, next, state);
    expect(readCentralMigrations(runtime.state_root)).toEqual([...LIVE_MIGRATIONS]);
    if (mode === 'code_only') {
      // Only the code went back: everything since stayed where it was, and nobody needs forgetting again.
      expect(await centralInode(runtime)).toBe(inode);
      expect(messages(runtime.state_root)).toEqual(['m1', 'm2']);
      expect(await forgetHandoff(runtime)).toBeUndefined();
    } else {
      // The snapshot came back, and the person forgotten since it is handed to the host to forget again.
      expect(messages(runtime.state_root)).toEqual(['m1']);
      expect(await forgetHandoff(runtime)).toEqual({ fingerprints: [FORGOTTEN] });
    }
  });

  it('killed once switched after a login loaded the job, starts it from the definition its switch installed', async () => {
    const host = await machine();
    const older = '<plist>the definition the release it returns to rendered</plist>\n';
    const runtime = await assistant(host, { serviceDefinition: older });
    const next = await nextRelease(host, NEW_IMAGE);
    const state = world(runtime);
    expect(await cli(host, state, next, runtime).run(['update', '--id', runtime.instance_id, '--yes'])).toBe(0);
    const updated = await readFile(serviceDefinitionFile(runtime), 'utf8');
    // A login while fenced loads the job from the definition installed then, before the switch replaces it.
    state.onStamp = () => reboot(state, runtime);
    await killRollback(host, runtime, state, next, { after: 'switched' });
    delete state.onStamp;
    expect(state.loadedDefinition).toBe(updated);
    expect(await readFile(serviceDefinitionFile(runtime), 'utf8')).toBe(older);
    state.events.length = 0;

    expect(await cli(host, state, next, runtime).run(['rollback', '--id', runtime.instance_id, '--yes'])).toBe(0);

    // The resumed rollback fenced again first: its stop booted the job out, so the start read the installed definition.
    expect(state.events).toEqual(['stop', 'start']);
    expect(state.loadedDefinition).toBe(older);
    await expectRolledBack(host, runtime, next, state);
  });

  it('killed while going back, finishes going back on the next rollback --id', async () => {
    const { host, runtime, next, state } = await updatedAssistant();
    await migratedByNext(runtime, 'm2');
    // The release it returns to never receives Google Chat, so the rollback goes back.
    state.onStart = (root) => {
      state.chatDown = readlinkSync(root) === releaseName(host.first);
    };
    records.returnFault = 'kill';
    await killRollback(host, runtime, state, next, {});
    expect(await readOperationRecord(host.paths, runtime.instance_id)).toMatchObject({ returning: true });
    const { run, err } = cli(host, state, next, runtime);

    expect(await run(['rollback', '--id', runtime.instance_id, '--yes'])).toBe(1);

    expect(err.join('\n')).toContain(
      `An earlier attempt failed. The rollback to dogfood ${host.first.slice(0, 12)} went back: the assistant runs dogfood ${next.commit.slice(0, 12)} again.`,
    );
    expect(await readlink(runtime.checkout_root)).toBe(releaseName(next.commit));
    expect(readCentralMigrations(runtime.state_root)).toEqual([...LIVE_MIGRATIONS, ADDED_MIGRATION]);
    expect(messages(runtime.state_root)).toEqual(['m1', 'm2']);
    expect(await readOperationRecord(host.paths, runtime.instance_id)).toBeUndefined();
    expect(state.running).toBe(true);
  });
});

describe('gws-ea rollback of an update that is unfinished', GIT_HEAVY, () => {
  it('reverts an update whose release started, from the snapshot it took, committing by its own record', async () => {
    const host = await machine();
    const runtime = await assistant(host);
    await converse(runtime, 'm1');
    const next = await nextRelease(host, NEW_IMAGE);
    const state = world(runtime);
    // The new release migrates the live database as its host starts and serves m2, then the update is killed.
    state.onStart = (root) => {
      if (readlinkSync(root) !== releaseName(next.commit)) return;
      applying(ADDED_MIGRATION)(path.join(runtime.state_root, 'data', 'v2.db'));
      void converse(runtime, 'm2');
    };
    records.killAfter = 'started';
    records.reached = () => state.reached?.();
    await killDuringUpdate(host, runtime, state, next);
    expect((await readOperationRecord(host.paths, runtime.instance_id))?.phase).toBe('started');
    const { run } = cli(host, state, next, runtime);

    expect(await run(['rollback', '--id', runtime.instance_id, '--yes'])).toBe(0);

    expect(releaseOf(await getInstanceReservation(host.paths, runtime.instance_id))).toEqual(release(host, host.first));
    expect(await readlink(runtime.checkout_root)).toBe(releaseName(host.first));
    expect(messages(runtime.state_root)).toEqual(['m1']);
    expect(readCentralMigrations(runtime.state_root)).toEqual([...LIVE_MIGRATIONS]);
    expect(await readOperationRecord(host.paths, runtime.instance_id)).toBeUndefined();
    expect(state.running).toBe(true);
  });

  it('takes over a committed update whose follow-ups failed, and gives them back when the rollback is declined', async () => {
    const host = await machine();
    const runtime = await assistant(host);
    const next = await nextRelease(host, NEW_IMAGE);
    const state = world(runtime);
    state.rebuildFails = true;
    expect(await cli(host, state, next, runtime).run(['update', '--id', runtime.instance_id, '--yes'])).toBe(1);
    const pending = (await readOperationRecord(host.paths, runtime.instance_id))?.follow_ups;
    expect(pending).toContainEqual({ kind: 'rebuild_group_image', agent_group_id: 'ag-research' });
    await migratedByNext(runtime);
    const { run } = cli(host, state, next, runtime, { confirmRollback: async () => false });

    expect(await run(['rollback', '--id', runtime.instance_id])).toBe(0);

    expect(await readOperationRecord(host.paths, runtime.instance_id)).toMatchObject({
      kind: 'update',
      phase: 'committed',
      to: release(host, next.commit),
      follow_ups: pending,
    });
    delete state.rebuildFails;

    expect(await cli(host, state, next, runtime).run(['rollback', '--id', runtime.instance_id, '--yes'])).toBe(0);

    await expectRolledBack(host, runtime, next, state);
  });
});

describe('rollback isolation', GIT_HEAVY, () => {
  it("rolls one assistant back without touching another's files, registry entry, or the image they share", async () => {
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
    const privateFiles = [a, b].map((runtime) =>
      path.join(host.paths.instanceRoot(runtime.instance_id), 'secrets/whatsapp/auth.sqlite'),
    );
    const privateBefore = await Promise.all(privateFiles.map((file) => readFile(file)));
    const next = await nextRelease(host, NEW_IMAGE);
    const state = world(a);
    state.tags.set(releaseTag(b, host.first), state.tags.get(releaseTag(a, host.first))!);
    state.tags.set(`${imageBase(b)}:ag-research`, state.tags.get(`${imageBase(a)}:ag-research`)!);
    for (const runtime of [a, b]) {
      expect(await cli(host, state, next, runtime).run(['update', '--id', runtime.instance_id, '--yes'])).toBe(0);
    }
    const shared = state.tags.get(releaseTag(a, next.commit))!;
    expect(state.tags.get(releaseTag(b, next.commit))).toBe(shared);
    const bRoot = host.paths.instanceRoot(b.instance_id);
    const before = await readdir(bRoot, { recursive: true });

    expect(await cli(host, state, next, a).run(['rollback', '--id', a.instance_id])).toBe(0);

    expect(await readlink(a.checkout_root)).toBe(releaseName(host.first));
    expect(await readlink(b.checkout_root)).toBe(releaseName(next.commit));
    expect(await readdir(bRoot, { recursive: true })).toEqual(before);
    expect(await Promise.all(privateFiles.map((file) => readFile(file)))).toEqual(privateBefore);
    expect(releaseOf(await getInstanceReservation(host.paths, b.instance_id))).toEqual(release(host, next.commit));
    // A's prune removed only its own tag: the image stays while B's tag names it.
    expect(state.tags.has(releaseTag(a, next.commit))).toBe(false);
    expect(state.tags.get(releaseTag(b, next.commit))).toBe(shared);
    expect(state.ids.has(shared)).toBe(true);
  });
});

describe('what a snapshot restore discards', () => {
  it('counts lost messages, reruns, task firings, redeliveries, central rows, changed files, and orphaned agents', async () => {
    const root = await temporaryRoot('gws-ea-discard-');
    const snapshotRoot = path.join(root, 'snapshot');
    const currentRoot = path.join(root, 'current');
    const session = (state: string) => path.join(state, SESSION);
    for (const state of [snapshotRoot, currentRoot]) {
      mkdirSync(session(state), { recursive: true });
      mkdirSync(path.join(state, 'groups', 'main'), { recursive: true });
      const central = new Database(path.join(state, 'data', 'v2.db'));
      central.exec('CREATE TABLE agent_groups (id TEXT PRIMARY KEY, name TEXT NOT NULL)');
      central.exec(
        'CREATE TABLE gws_ea_job_agents (agent_group_id TEXT PRIMARY KEY, messaging_group_id TEXT, state TEXT)',
      );
      central.prepare('INSERT INTO agent_groups VALUES (?, ?)').run('ag-main', 'main');
      central.close();
      const inbound = new Database(path.join(session(state), 'inbound.db'));
      inbound.exec(`CREATE TABLE messages_in (id TEXT PRIMARY KEY, seq INTEGER, kind TEXT NOT NULL, status TEXT);
        CREATE TABLE delivered (message_out_id TEXT PRIMARY KEY, status TEXT NOT NULL, delivered_at TEXT NOT NULL);`);
      inbound
        .prepare('INSERT INTO messages_in VALUES (?, ?, ?, ?)')
        .run('m1', 2, 'chat', state === snapshotRoot ? 'pending' : 'completed');
      inbound
        .prepare('INSERT INTO messages_in VALUES (?, ?, ?, ?)')
        .run('task-1', 4, 'task', state === snapshotRoot ? 'pending' : 'completed');
      if (state === currentRoot) {
        inbound.prepare('INSERT INTO messages_in VALUES (?, ?, ?, ?)').run('m2', 6, 'chat', 'pending');
        inbound.prepare('INSERT INTO delivered VALUES (?, ?, ?)').run('out-1', 'delivered', '2026-09-28T12:00:00.000Z');
      }
      inbound.close();
      const outbound = new Database(path.join(session(state), 'outbound.db'));
      outbound.exec('CREATE TABLE messages_out (id TEXT PRIMARY KEY, seq INTEGER)');
      outbound.prepare('INSERT INTO messages_out VALUES (?, ?)').run('out-1', 3);
      outbound.close();
      writeFileSync(path.join(state, 'groups', 'main', 'CLAUDE.local.md'), state === snapshotRoot ? 'old\n' : 'new\n');
    }
    const central = new Database(path.join(currentRoot, 'data', 'v2.db'));
    central.prepare('INSERT INTO agent_groups VALUES (?, ?)').run('ag-new', 'new');
    central.prepare('INSERT INTO gws_ea_job_agents VALUES (?, ?, ?)').run('ag-new', 'trip-chat', 'active');
    central.close();

    const summary = await summarizeDiscard(currentRoot, snapshotRoot);

    expect(summary).toEqual({
      inbound: { count: 1, ids: ['m2'] },
      rerun: { count: 2, ids: ['m1', 'task-1'] },
      taskFirings: { count: 1, ids: ['task-1'] },
      redelivered: { count: 1, ids: ['out-1'] },
      centralRows: [
        { table: 'agent_groups', count: 1 },
        { table: 'gws_ea_job_agents', count: 1 },
      ],
      files: { count: 1, paths: [path.join('main', 'CLAUDE.local.md')] },
      orphanedAgents: ['ag-new'],
      jobAgents: [{ agent_group_id: 'ag-new', messaging_group_id: 'trip-chat', state: 'active' }],
    });
    expect(await summarizeDiscard(snapshotRoot, snapshotRoot)).toEqual({
      inbound: { count: 0, ids: [] },
      rerun: { count: 0, ids: [] },
      taskFirings: { count: 0, ids: [] },
      redelivered: { count: 0, ids: [] },
      centralRows: [],
      files: { count: 0, paths: [] },
      orphanedAgents: [],
      jobAgents: [],
    });
  });

  it('counts a message held in the snapshot and handled since as one that runs again', async () => {
    const root = await temporaryRoot('gws-ea-discard-');
    const [snapshotRoot, currentRoot] = [path.join(root, 'snapshot'), path.join(root, 'current')];
    for (const state of [snapshotRoot, currentRoot]) {
      mkdirSync(path.join(state, SESSION), { recursive: true });
      mkdirSync(path.join(state, 'groups', 'main'), { recursive: true });
      const central = new Database(path.join(state, 'data', 'v2.db'));
      central.exec('CREATE TABLE agent_groups (id TEXT PRIMARY KEY, name TEXT NOT NULL)');
      central.close();
      const inbound = new Database(path.join(state, SESSION, 'inbound.db'));
      inbound.exec('CREATE TABLE messages_in (id TEXT PRIMARY KEY, seq INTEGER, kind TEXT NOT NULL, status TEXT)');
      const insert = inbound.prepare('INSERT INTO messages_in VALUES (?, ?, ?, ?)');
      insert.run('handled', 2, 'chat', state === snapshotRoot ? 'held' : 'completed');
      insert.run('released', 4, 'chat', state === snapshotRoot ? 'held' : 'pending');
      insert.run('still-held', 6, 'chat', 'held');
      inbound.close();
    }

    expect((await summarizeDiscard(currentRoot, snapshotRoot)).rerun).toEqual({ count: 1, ids: ['handled'] });
  });

  it('shows the files an agent named with their control characters escaped, the summary keeping each name exactly', async () => {
    const root = await temporaryRoot('gws-ea-discard-');
    const [snapshotRoot, currentRoot] = [path.join(root, 'snapshot'), path.join(root, 'current')];
    for (const state of [snapshotRoot, currentRoot]) {
      mkdirSync(path.join(state, 'data'), { recursive: true });
      mkdirSync(path.join(state, 'groups', 'main'), { recursive: true });
      const central = new Database(path.join(state, 'data', 'v2.db'));
      central.exec('CREATE TABLE agent_groups (id TEXT PRIMARY KEY, name TEXT NOT NULL)');
      central.close();
    }
    // A name the agent chose in its own folder: an escape that erases the line it is on, then a line break.
    const planted = 'notes\u001b[2K\rNothing is lost.\n.md';
    writeFileSync(path.join(currentRoot, 'groups', 'main', planted), 'planted\n');

    const discarded = await summarizeDiscard(currentRoot, snapshotRoot);
    const lines = rollbackPreviewLines(
      {
        instanceId: '00000000-0000-4000-8000-000000000000',
        from: {
          source_remote: 'https://example.test/nanoclaw.git',
          release_track: 'dogfood',
          deployed_commit: 'b'.repeat(40),
        },
        to: {
          source_remote: 'https://example.test/nanoclaw.git',
          release_track: 'dogfood',
          deployed_commit: 'a'.repeat(40),
        },
        snapshotAt: '2026-09-28T12:00:00.000Z',
        reason: 'requested',
        onecliDatabase: 'current',
        discarded,
        keptAt: path.join(root, 'quarantine'),
      },
      'UTC',
    );

    // What the rollback receipt records keeps the name as it is; what the operator reads shows it inert.
    expect(discarded.files).toEqual({ count: 1, paths: [path.join('main', planted)] });
    for (const line of lines) expect(line).not.toMatch(/[\p{Cc}\p{Cf}]/u);
    expect(lines).toContain(
      `  Memory and group files changed since: 1 (${path.join('main', 'notes\\u001b[2K\\rNothing is lost.\\n.md')})`,
    );
  });
});

it('keeps the current saved password through update and a snapshot rollback', GIT_HEAVY, async () => {
  const host = await machine();
  const runtime = await assistant(host);
  const { store } = testLoginStore(path.join(runtime.instance_root, 'browser'));
  const saved = await store.create({
    site: 'cedar.example',
    username: 'mira',
    title: 'Cedar',
    password: 'Birch!before',
  });
  const next = await nextRelease(host, NEW_IMAGE);
  const state = world(runtime);
  const { run } = cli(host, state, next, runtime);
  expect(await run(['update', '--id', runtime.instance_id, '--yes'])).toBe(0);
  expect(await store.secret(saved.id, 'password', 'https://cedar.example')).toBe('Birch!before');
  await store.update(saved.id, saved.version, { password: 'Cedar!after-snapshot' });
  await migratedByNext(runtime);
  expect(await run(['rollback', '--id', runtime.instance_id, '--snapshot', '--yes'])).toBe(0);
  expect(await store.secret(saved.id, 'password', 'https://cedar.example')).toBe('Cedar!after-snapshot');
});

it(
  'restores prior node_path and service definition on code-only rollback and puts new ones back if rollback goes back',
  GIT_HEAVY,
  async () => {
    const oldNode = '/opt/homebrew/Cellar/node@22/22.21.0/bin/node';
    const newNode = '/opt/homebrew/Cellar/node/24.10.0/bin/node';
    const host = await machine();
    const runtime = await assistant(host, { nodePath: oldNode });
    const next = await nextRelease(host);
    const state = world(runtime);
    state.nodePath = newNode;

    expect(await cli(host, state, next, runtime).run(['update', '--id', runtime.instance_id, '--yes'])).toBe(0);
    expect((await loadInstanceRuntimeConfig(host.paths.runtimeFile(runtime.instance_id))).node_path).toBe(newNode);
    expect(await readFile(serviceDefinitionFile(runtime), 'utf8')).toContain(newNode);

    // First try a rollback that fails to serve on the previous release: going back restores newNode.
    state.onStart = (checkout) => {
      state.chatDown = readlinkSync(checkout) === releaseName(host.first);
    };
    expect(await cli(host, state, next, runtime).run(['rollback', '--id', runtime.instance_id, '--yes'])).toBe(1);
    expect((await loadInstanceRuntimeConfig(host.paths.runtimeFile(runtime.instance_id))).node_path).toBe(newNode);
    expect(await readFile(serviceDefinitionFile(runtime), 'utf8')).toContain(newNode);
    expect(state.loadedDefinition).toContain(newNode);

    // Now let the previous release serve: code-only rollback restores oldNode in runtime.json and the plist.
    delete state.onStart;
    state.chatDown = false;
    expect(await cli(host, state, next, runtime).run(['rollback', '--id', runtime.instance_id, '--yes'])).toBe(0);
    expect((await loadInstanceRuntimeConfig(host.paths.runtimeFile(runtime.instance_id))).node_path).toBe(oldNode);
    const restored = await readFile(serviceDefinitionFile(runtime), 'utf8');
    expect(restored).toContain(oldNode);
    expect(restored).not.toContain(newNode);
    expect(state.loadedDefinition).toBe(restored);
  },
);

describe('OneCLI 1.45.0 -> 1.42.0 gateway rollback', GIT_HEAVY, () => {
  async function upgradedAssistant() {
    const host = await machine();
    const runtime = await assistant(host, { onecliGatewayVersion: '1.42.0' });
    await converse(runtime, 'm1');
    const next = await nextRelease(host);
    const state = world(runtime);
    expect(await cli(host, state, next, runtime).run(['update', '--id', runtime.instance_id, '--yes'])).toBe(0);
    expect(state.onecliDbState).toBe('migrated-1.45');
    return { host, runtime, next, state };
  }

  it('can back up and restore Postgres with the saved release when the live Compose file is damaged', async () => {
    const { host, runtime, next, state } = await upgradedAssistant();
    const compose = path.join(runtime.instance_root, 'onecli', 'compose.yaml');
    await writeFile(compose, 'unreadable live compose');
    const { run, err } = cli(host, state, next, runtime);
    expect(await run(['rollback', '--id', runtime.instance_id, '--yes']), err.join(' ')).toBe(0);
    expect(state.onecliDbState).toBe('1.42-initial');
    expect(await readFile(compose, 'utf8')).toContain('ghcr.io/onecli/onecli:1.42.0');
  });

  it('pauses a OneCLI-only restore before stopping the assistant or moving its databases without input', async () => {
    const { host, runtime, next, state } = await upgradedAssistant();
    const id = runtime.instance_id;
    const events = state.events.length;
    const confirmRollback = vi.fn(async () => true);
    const { run, out } = cli(host, state, next, runtime, { confirmRollback });
    expect(await run(['rollback', '--id', id, '--no-input', '--json'])).toBe(10);
    const report: unknown = JSON.parse(out.join('\n'));
    expect(report).toMatchObject({
      outcome: 'paused',
      changed: false,
      data: {
        preview: {
          instanceId: id,
          reason: 'onecli_database',
          onecliDatabase: 'snapshot',
          snapshotAt: expect.any(String),
          keptAt: path.join(runtime.instance_root, 'quarantine'),
        },
      },
      error: { code: 'input_required', message: expect.stringContaining('OneCLI') },
      next_actions: expect.arrayContaining([{ kind: 'command', argv: ['gws-ea', 'rollback', '--id', id, '--yes'] }]),
    });
    expect(report).not.toHaveProperty('data.preview.discarded');
    expect(confirmRollback).not.toHaveBeenCalled();
    expect(state.events.slice(events)).toEqual([]);
    expect(state.running).toBe(true);
    expect(state.onecliRestores).toEqual([]);
    expect(state.onecliBackups).toHaveLength(1);
    expect(await readOperationRecord(host.paths, id)).toBeUndefined();
    expect(await readlink(runtime.checkout_root)).toBe(releaseName(next.commit));
  });

  it('can decline a OneCLI-only restore after seeing what would change, keeping grants and the rollback point', async () => {
    const { host, runtime, next, state } = await upgradedAssistant();
    const id = runtime.instance_id;
    const point = await readRollbackPoint(host.paths, id);
    state.onecliDbState = '1.45-with-revocations';
    const confirmRollback = vi.fn(async (preview: RollbackPreview) => {
      expect(preview.reason).toBe('onecli_database');
      expect(transcript.join('\n')).toContain('revoked access');
      expect(transcript.join('\n')).toContain('quarantine');
      expect(transcript.join('\n')).not.toContain('Inbound messages lost');
      expect(state.onecliRestores).toEqual([]);
      return false;
    });
    const { run, transcript } = cli(host, state, next, runtime, { confirmRollback });
    expect(await run(['rollback', '--id', id])).toBe(0);
    expect(confirmRollback).toHaveBeenCalledTimes(1);
    expect(transcript.join('\n')).toContain('Rollback cancelled');
    expect(state.onecliDbState).toBe('1.45-with-revocations');
    expect(state.onecliBackups).toHaveLength(1);
    expect(state.onecliRestores).toEqual([]);
    expect(state.running).toBe(true);
    expect(await readlink(runtime.checkout_root)).toBe(releaseName(next.commit));
    expect(await readRollbackPoint(host.paths, id)).toEqual(point);
    expect(await readOperationRecord(host.paths, id)).toBeUndefined();
  });

  it('only restarts the current release when a declined restore is retried after a failed restart', async () => {
    const { host, runtime, next, state } = await upgradedAssistant();
    const id = runtime.instance_id;
    const point = await readRollbackPoint(host.paths, id);
    state.onecliDbState = '1.45-with-revocations';
    state.startFails = true;
    const confirmRollback = vi.fn(async () => false);
    const first = cli(host, state, next, runtime, { confirmRollback });
    expect(await first.run(['rollback', '--id', id])).toBe(1);
    expect(confirmRollback).toHaveBeenCalledTimes(1);
    expect(first.err.join('\n')).toContain('The restore was not confirmed.');
    expect(first.err.join('\n')).toContain(`Continue going back with gws-ea rollback --id ${id}`);
    expect(await readOperationRecord(host.paths, id)).toMatchObject({ kind: 'rollback', returning: true });

    delete state.startFails;
    const retry = cli(host, state, next, runtime);
    expect(await retry.run(['rollback', '--id', id, '--no-input'])).toBe(1);
    expect(retry.err.join('\n')).toContain('went back');
    expect(state.onecliRestores).toEqual([]);
    expect(state.onecliDbState).toBe('1.45-with-revocations');
    expect(state.running).toBe(true);
    expect(await readlink(runtime.checkout_root)).toBe(releaseName(next.commit));
    expect(await readRollbackPoint(host.paths, id)).toEqual(point);
    expect(await readOperationRecord(host.paths, id)).toBeUndefined();
  });

  it.each(['close-before', 'close-after'] as const)(
    'preserves verification and close errors without returning a second time (%s)',
    async (fault) => {
      const { host, runtime, next, state } = await upgradedAssistant();
      const id = runtime.instance_id;
      state.events.length = 0;
      state.chatDown = true;
      records.returnFault = fault;
      const { run, err } = cli(host, state, next, runtime, { confirmRollback: async () => false });
      expect(await run(['rollback', '--id', id])).toBe(1);
      const message = err.join('\n');
      expect(message).toContain('Google Chat is not receiving: its consumer is not connected');
      expect(message).toContain('Closing the operation also failed.');
      if (fault === 'close-before') expect(message).toContain('Journal close write failed.');
      else expect(message).not.toContain('journal close sync failed'); // Raw filesystem errors stay private.
      expect(message).toContain(`gws-ea status --id ${id} --details`);
      expect(message).not.toMatch(/Fix it forward|gws-ea (update|rollback) --id/);
      expect(state.events.filter((event) => event === 'start')).toHaveLength(1);
      expect(state.onecliRestores).toEqual([]);
      expect(await readOperationRecord(host.paths, id)).toMatchObject(
        fault === 'close-before' ? { returning: true } : { closed: 'failed' },
      );
    },
  );

  it('does not suggest a retry after a declined restore if it could not record the return', async () => {
    const { host, runtime, next, state } = await upgradedAssistant();
    const id = runtime.instance_id;
    records.returnFault = 'refuse';
    const { run, err } = cli(host, state, next, runtime, { confirmRollback: async () => false });
    expect(await run(['rollback', '--id', id])).toBe(1);
    expect(err.join('\n')).toContain(`gws-ea status --id ${id} --details`);
    expect(err.join('\n')).not.toContain(`gws-ea rollback --id ${id}`);
    expect((await readOperationRecord(host.paths, id))?.returning).toBeUndefined();
    expect(state.onecliRestores).toEqual([]);
  });

  it.each(['before', 'after'])(
    'only advises resuming a return if the journal remains when cleanup fails %s unlink',
    async (failure) => {
      const { host, runtime, next, state } = await upgradedAssistant();
      const id = runtime.instance_id;
      const journal = host.paths.operationFile(id);
      state.onecliDbState = '1.45-with-revocations';
      state.onStart = (root) => {
        state.chatDown = readlinkSync(root) === releaseName(host.first);
      };
      const remove = secrets.removePrivateFile;
      const fault = vi.spyOn(secrets, 'removePrivateFile').mockImplementation(async (file) => {
        if (file !== journal) return remove(file);
        if (failure === 'after') await remove(file);
        throw new Error('return journal cleanup failed');
      });
      const { run, out } = cli(host, state, next, runtime);
      try {
        expect(await run(['rollback', '--id', id, '--yes', '--json'])).toBe(1);
      } finally {
        fault.mockRestore();
      }
      const response: unknown = JSON.parse(out.join('\n'));
      const record = await readOperationRecord(host.paths, id);
      if (failure === 'after') {
        expect(record).toBeUndefined();
        expect(response).toMatchObject({
          error: { code: 'operation_recovery_unknown', message: expect.stringContaining('is serving again') },
          next_actions: [{ kind: 'command', argv: ['gws-ea', 'status', '--id', id, '--details'] }],
        });
      } else {
        expect(record).toMatchObject({ kind: 'rollback', returning: true });
        expect(response).toMatchObject({
          error: { code: 'rollback_return_unfinished' },
          next_actions: [{ kind: 'command', argv: ['gws-ea', 'rollback', '--id', id] }],
        });
      }
      expect(state.onecliRestores).toHaveLength(2);
      expect(state.onecliDbState).toBe('1.45-with-revocations');
      expect(state.running).toBe(true);
      expect(await readlink(runtime.checkout_root)).toBe(releaseName(next.commit));
    },
  );

  it('resumes a confirmed OneCLI-only restore without a second prompt after the decision was recorded', async () => {
    const { host, runtime, next, state } = await upgradedAssistant();
    const point: unknown = JSON.parse(await readFile(host.paths.rollbackPointFile(runtime.instance_id), 'utf8'));
    expect(point).toMatchObject({ schema_version: 2 });
    await killRollback(host, runtime, state, next, { after: 'snapshotted' });
    expect(await readOperationRecord(host.paths, runtime.instance_id)).toMatchObject({
      schema_version: 3,
      kind: 'rollback',
    });
    expect(state.onecliRestores).toEqual([]);
    reboot(state, runtime);
    const confirmRollback = vi.fn(async () => false);
    const { run } = cli(host, state, next, runtime, { confirmRollback });
    expect(await run(['rollback', '--id', runtime.instance_id])).toBe(0);
    expect(confirmRollback).not.toHaveBeenCalled();
    expect(state.onecliRestores).toHaveLength(1);
    expect(state.onecliDbState).toBe('1.42-initial');
  });

  it('restores the 1.42.0 OneCLI Postgres backup during a code-only rollback while keeping post-update conversations', async () => {
    const { host, runtime, next, state } = await upgradedAssistant();
    await converse(runtime, 'm2');
    const inode = await centralInode(runtime);
    const point = await readRollbackPoint(host.paths, runtime.instance_id);
    const snapshotBackup = layoutOf(host, runtime).onecliSnapshotBackup(point!.snapshot);

    const confirmRollback = vi.fn(async () => true);
    const { run, transcript } = cli(host, state, next, runtime, { confirmRollback });
    expect(await run(['rollback', '--id', runtime.instance_id])).toBe(0);
    expect(confirmRollback).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ reason: 'onecli_database', onecliDatabase: 'snapshot' }),
    );
    expect(transcript.join('\n')).toContain('keeps its conversations and memory');
    expect(transcript.join('\n')).toContain('OneCLI credentials and grants were restored');
    expect(transcript.join('\n')).toContain('Check access for groups created since the upgrade');
    expect(transcript.join('\n')).not.toContain('Only its code went back');

    await expectRolledBack(host, runtime, next, state);
    expect(await centralInode(runtime)).toBe(inode);
    expect(messages(runtime.state_root)).toEqual(['m1', 'm2']);
    expect(state.onecliDbState).toBe('1.42-initial');
    expect(state.onecliRestores).toEqual([snapshotBackup]);
    // Quarantined 1.45.0 dump was captured before overwriting Postgres.
    expect(state.onecliBackups).toHaveLength(2);
    expect(state.onecliBackups[1]).toContain('quarantine');
    expect(await readFile(state.onecliBackups[1]!, 'utf8')).toContain('migrated-1.45');
    expect((await stat(state.onecliBackups[1]!)).mode & 0o777).toBe(0o600);
    expect((await stat(path.dirname(state.onecliBackups[1]!))).mode & 0o777).toBe(0o700);
  });

  it('counts lost groups without reporting orphaned grants when both databases go back', async () => {
    const { host, runtime, next, state } = await upgradedAssistant();
    const database = new Database(path.join(runtime.state_root, 'data', 'v2.db'));
    try {
      database
        .prepare('INSERT INTO agent_groups VALUES (?, ?, ?, NULL, ?)')
        .run('ag-added', 'added', 'added', '2026-10-01T00:00:00.000Z');
    } finally {
      database.close();
    }
    const previews: RollbackPreview[] = [];
    const { run } = cli(host, state, next, runtime, {
      confirmRollback: async (preview) => {
        previews.push(preview);
        return true;
      },
    });
    expect(await run(['rollback', '--id', runtime.instance_id, '--snapshot'])).toBe(0);
    const discarded = { centralRows: [{ table: 'agent_groups', count: 1 }], orphanedAgents: [] };
    expect(previews).toMatchObject([{ reason: 'requested', onecliDatabase: 'snapshot', discarded }]);
    expect(rollbackPreviewLines(previews[0]!, 'UTC').join('\n')).toContain('revoked access');
    const receipt = path.join(layoutOf(host, runtime).kept(releaseName(host.first)), 'rollback.json');
    expect(JSON.parse(await readFile(receipt, 'utf8'))).toMatchObject({ mode: 'snapshot', discarded });
  });

  it('refuses to roll back across 1.45.0 -> 1.42.0 before fencing when the pre-upgrade OneCLI backup is missing', async () => {
    const { host, runtime, next, state } = await upgradedAssistant();
    const point = await readRollbackPoint(host.paths, runtime.instance_id);
    await rm(layoutOf(host, runtime).onecliSnapshotBackup(point!.snapshot));
    state.events.length = 0;

    const { run, err } = cli(host, state, next, runtime);
    expect(await run(['rollback', '--id', runtime.instance_id])).toBe(1);

    expect(err.join('\n')).toContain('has no pre-upgrade OneCLI database backup');
    expect(state.events).toEqual([]);
    expect(await readlink(runtime.checkout_root)).toBe(releaseName(next.commit));
  });

  it('symmetrically restores the quarantined 1.45.0 OneCLI backup when returning to 1.45.0 after a failed rollback', async () => {
    const { host, runtime, next, state } = await upgradedAssistant();
    state.onecliDbState = 'migrated-1.45-with-new-grants';
    state.onStart = (root) => {
      // Fail verification only when 1.42.0 starts, forcing rollback to goBack() to 1.45.0.
      state.chatDown = readlinkSync(root) === releaseName(host.first);
    };

    const { run, err } = cli(host, state, next, runtime);
    expect(await run(['rollback', '--id', runtime.instance_id, '--yes'])).toBe(1);

    expect(err.join('\n')).toContain(`went back: the assistant runs dogfood ${next.commit.slice(0, 12)} again`);
    expect(await readlink(runtime.checkout_root)).toBe(releaseName(next.commit));
    expect(state.running).toBe(true);
    expect(state.onecliDbState).toBe('migrated-1.45-with-new-grants');
    // Quarantined 1.45.0 dump was restored and renamed to *-returned.sql.
    const quarantine = await readdir(path.join(layoutOf(host, runtime).root, 'quarantine'));
    expect(quarantine.some((name) => name.endsWith('-onecli-db-returned.sql'))).toBe(true);
    expect(quarantine.some((name) => name.endsWith('-onecli-db.sql'))).toBe(false);
  });

  it.each(['switch', 'start'])(
    'resumes a failed return at %s without importing the newer database twice',
    async (failure) => {
      const { host, runtime, next, state } = await upgradedAssistant();
      const id = runtime.instance_id;
      state.onecliDbState = '1.45-with-revocations';
      state.onStart = (root) => {
        if (readlinkSync(root) !== releaseName(host.first)) return;
        state.chatDown = true;
        if (failure === 'start') state.startFails = true;
        else
          state.onStamp = () => {
            throw new Error('interrupted switch');
          };
      };
      const first = cli(host, state, next, runtime);
      expect(await first.run(['rollback', '--id', id, '--yes'])).toBe(1);
      expect(state.onecliDbState).toBe('1.45-with-revocations');
      expect(state.onecliRestores).toHaveLength(2);
      expect(await readOperationRecord(host.paths, id)).toMatchObject({ kind: 'rollback', returning: true });
      expect(first.err.join('\n')).toContain(`Continue going back with gws-ea rollback --id ${id}`);
      delete state.onStamp;
      delete state.chatDown;
      delete state.startFails;
      const retry = cli(host, state, next, runtime);
      expect(await retry.run(['rollback', '--id', id, '--no-input'])).toBe(1);
      expect(retry.err.join('\n')).toContain('went back');
      expect(state.onecliRestores).toHaveLength(2);
      expect(await readlink(runtime.checkout_root)).toBe(releaseName(next.commit));
      expect(state.running).toBe(true);
      expect(await readOperationRecord(host.paths, id)).toBeUndefined();
    },
  );

  it('refuses a corrupt pre-upgrade dump with a valid completion marker before stopping the assistant', async () => {
    const { host, runtime, next, state } = await upgradedAssistant();
    const point = await readRollbackPoint(host.paths, runtime.instance_id);
    const backup = layoutOf(host, runtime).onecliSnapshotBackup(point!.snapshot);
    await writeFile(backup, (await readFile(backup, 'utf8')).replace('1.42-initial', '1.42-damaged'));
    state.events.length = 0;
    const { run, err } = cli(host, state, next, runtime);
    expect(await run(['rollback', '--id', runtime.instance_id])).toBe(1);
    expect(err.join('\n')).toContain('OneCLI PostgreSQL backup');
    expect(state.events).toEqual([]);
    expect(state.onecliRestores).toEqual([]);
    expect(state.onecliDbState).toBe('migrated-1.45');
  });

  it('rejects a broken live link before stopping the host to return quarantined grants', async () => {
    const { host, runtime, next, state } = await upgradedAssistant();
    state.onStart = (root) => {
      state.chatDown = readlinkSync(root) === releaseName(host.first);
    };
    records.returnFault = 'kill';
    await killRollback(host, runtime, state, next, {});
    await rm(runtime.checkout_root);
    await writeFile(runtime.checkout_root, 'unexpected file');
    state.events.length = 0;
    const retry = cli(host, state, next, runtime);
    expect(await retry.run(['rollback', '--id', runtime.instance_id, '--no-input'])).toBe(1);
    expect(retry.err.join('\n')).toContain("is not the live release's link");
    expect(state.events).toEqual([]);
    expect(state.onecliRestores).toHaveLength(1);
    expect(await exists(state.onecliBackups[1]!)).toBe(true);
    expect(await readFile(runtime.checkout_root, 'utf8')).toBe('unexpected file');
  });

  it('restores quarantined grants before restarting even if the live link already points back', async () => {
    const { host, runtime, next, state } = await upgradedAssistant();
    state.onecliDbState = '1.45-with-later-grants';
    state.onStart = (root) => {
      state.chatDown = readlinkSync(root) === releaseName(host.first);
    };
    records.returnFault = 'kill';
    await killRollback(host, runtime, state, next, {});
    expect(state.onecliDbState).toBe('1.42-initial');
    const layout = layoutOf(host, runtime);
    await pointCurrent(layout, releaseName(next.commit));
    // Interrupt the return after the dump moved to its returned path but before the gateway comes up.
    state.hangAt = 'stamp';
    await killRollback(host, runtime, state, next, {});
    delete state.hangAt;
    expect(await exists(state.onecliBackups[1]!)).toBe(false);
    await expect(readlink(runtime.checkout_root)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(state.onecliDbState).toBe('1.45-with-later-grants');
    reboot(state, runtime);
    expect(state.running).toBe(false);
    const resumedAt = state.commands.length;
    const atStart: string[] = [];
    state.onStart = () => {
      atStart.push(state.onecliDbState);
      state.chatDown = false;
    };
    const { run, err } = cli(host, state, next, runtime);
    expect(await run(['rollback', '--id', runtime.instance_id, '--yes'])).toBe(1);
    expect(err.join('\n')).toContain('went back');
    expect(atStart).toEqual(['1.45-with-later-grants']);
    expect(
      state.commands
        .slice(resumedAt)
        .filter(({ command, args }) => command === 'docker' && args[0] === 'compose' && args.includes('up')),
    ).toHaveLength(1);
    expect(state.onecliRestores).toEqual([state.onecliBackups[0]!.replace('.building/', '/'), state.onecliBackups[1]]);
    expect(await exists(state.onecliBackups[1]!)).toBe(false);
    expect(await readOperationRecord(host.paths, runtime.instance_id)).toBeUndefined();
  });

  it('keeps writes made after the 1.42 link went live but before rollback recorded the switch', async () => {
    const { host, runtime, next, state } = await upgradedAssistant();
    await killRollback(host, runtime, state, next, { before: 'switched' });
    expect(await readlink(runtime.checkout_root)).toBe(releaseName(host.first));
    expect((await readOperationRecord(host.paths, runtime.instance_id))?.phase).toBe('snapshotted');
    reboot(state, runtime);
    state.onecliDbState = '1.42-new-writes';
    expect(await cli(host, state, next, runtime).run(['rollback', '--id', runtime.instance_id, '--yes'])).toBe(0);
    expect(state.onecliDbState).toBe('1.42-new-writes');
    expect(state.onecliRestores).toHaveLength(1);
  });

  it('uses rollback rules when 1.45 served before the update recorded the link switch', async () => {
    const host = await machine();
    const runtime = await assistant(host, { onecliGatewayVersion: '1.42.0' });
    const next = await nextRelease(host);
    const state = world(runtime);
    records.killBefore = 'switched';
    records.reached = () => state.reached?.();
    await killDuringUpdate(host, runtime, state, next);
    expect((await readOperationRecord(host.paths, runtime.instance_id))?.phase).toBe('snapshotted');
    expect(await readlink(runtime.checkout_root)).toBe(releaseName(next.commit));
    reboot(state, runtime);
    await migratedByNext(runtime, 'm-upgraded');
    state.onecliDbState = '1.45-with-new-grants';
    const confirmRollback = vi.fn(async () => true);
    const { run } = cli(host, state, next, runtime, { confirmRollback });
    expect(await run(['rollback', '--id', runtime.instance_id])).toBe(0);
    expect(confirmRollback).toHaveBeenCalledTimes(1);
    expect(readCentralMigrations(runtime.state_root)).toEqual([...LIVE_MIGRATIONS]);
    expect(state.onecliDbState).toBe('1.42-initial');
    expect(state.onecliBackups).toHaveLength(2);
    expect(await readFile(state.onecliBackups[1]!, 'utf8')).toContain('1.45-with-new-grants');
  });

  it('restores the 1.42.0 Postgres backup when reverting a snapshotted update killed after OneCLI migrated', async () => {
    const host = await machine();
    const runtime = await assistant(host, { onecliGatewayVersion: '1.42.0' });
    const next = await nextRelease(host);
    const state = world(runtime);
    records.killAfter = 'snapshotted';
    records.reached = () => state.reached?.();
    await killDuringUpdate(host, runtime, state, next);
    // Simulate crash mid-switch after 1.45.0 migrated Postgres before advancing to `switched`.
    state.onecliDbState = 'migrated-1.45';

    const paused = cli(host, state, next, runtime);
    expect(await paused.run(['rollback', '--id', runtime.instance_id, '--json'])).toBe(10);
    expect(JSON.parse(paused.out.join('\n'))).toMatchObject({
      data: { preview: { reason: 'onecli_database', onecliDatabase: 'snapshot', keptAt: null } },
      error: { code: 'input_required' },
    });
    expect(state.onecliRestores).toEqual([]);
    expect((await readOperationRecord(host.paths, runtime.instance_id))?.kind).toBe('update');
    const confirmRollback = vi.fn(async () => false);
    const declined = cli(host, state, next, runtime, { confirmRollback });
    expect(await declined.run(['rollback', '--id', runtime.instance_id])).toBe(1);
    expect(declined.err.join('\n')).toContain('remains stopped');
    expect(state.onecliDbState).toBe('migrated-1.45');
    expect(confirmRollback).toHaveBeenCalledTimes(1);
    confirmRollback.mockClear();
    const confirmed = cli(host, state, next, runtime, { confirmRollback });
    expect(await confirmed.run(['rollback', '--id', runtime.instance_id, '--yes', '--no-input'])).toBe(0);
    expect(confirmRollback).not.toHaveBeenCalled();

    expect(state.onecliDbState).toBe('1.42-initial');
    expect(state.onecliRestores).toEqual([state.onecliBackups[0]!.replace('.building/', '/')]);
    expect(await readlink(runtime.checkout_root)).toBe(releaseName(host.first));
    expect(state.running).toBe(true);
    expect(await readOperationRecord(host.paths, runtime.instance_id)).toBeUndefined();
  });

  it('finishes a previously authorized import when an interrupted upgrade is rolled back again', async () => {
    const host = await machine();
    const runtime = await assistant(host, { onecliGatewayVersion: '1.42.0' });
    const next = await nextRelease(host);
    const state = world(runtime);
    records.killAfter = 'snapshotted';
    records.reached = () => state.reached?.();
    await killDuringUpdate(host, runtime, state, next);
    state.onecliDbState = 'migrated-1.45';
    state.hangAt = 'restore-onecli';
    await killRollback(host, runtime, state, next, {});
    delete state.hangAt;
    expect(state.onecliDbState).toBe('incomplete-import');
    expect(await readOperationRecord(host.paths, runtime.instance_id)).toMatchObject({
      schema_version: 3,
      kind: 'update',
      onecli_upgrade: 'restoring',
    });
    reboot(state, runtime);
    const { run } = cli(host, state, next, runtime);
    expect(await run(['rollback', '--id', runtime.instance_id, '--no-input'])).toBe(0);
    expect(state.onecliDbState).toBe('1.42-initial');
    expect(state.onecliRestores).toHaveLength(1);
    expect(state.running).toBe(true);
  });
});
