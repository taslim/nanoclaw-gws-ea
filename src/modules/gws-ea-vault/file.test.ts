import { chmod, link, mkdir, mkdtemp, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import type Database from 'better-sqlite3';
import { ManagedPrivateDatabase, openPrivateDatabase, withPrivateDatabase } from './file.js';

const SCHEMA = 'CREATE TABLE IF NOT EXISTS entries (id TEXT PRIMARY KEY) STRICT;';
let directory: string;
let storeRoot: string;
let file: string;

beforeEach(async () => {
  directory = await realpath(await mkdtemp(path.join(os.tmpdir(), 'vault-file-')));
  storeRoot = path.join(directory, 'connections');
  file = path.join(storeRoot, 'apps.db');
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

it('creates an owner-only directory and file with durable, secure-delete pragmas and the schema', async () => {
  const db = await openPrivateDatabase(file, SCHEMA);
  try {
    expect(db.pragma('journal_mode', { simple: true })).toBe('delete');
    expect(db.pragma('secure_delete', { simple: true })).toBe(1);
    expect(db.pragma('synchronous', { simple: true })).toBe(2);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all()).toEqual(['entries']);
  } finally {
    db.close();
  }
  expect((await stat(storeRoot)).mode & 0o777).toBe(0o700);
  expect((await stat(file)).mode & 0o777).toBe(0o600);
});

it('refuses a symlinked file, a hard-linked file and a symlinked directory', async () => {
  const target = path.join(directory, 'target.db');
  await writeFile(target, '');
  await mkdir(storeRoot);
  await symlink(target, file);
  await expect(openPrivateDatabase(file, SCHEMA)).rejects.toThrow();
  await rm(file);
  await link(target, file);
  await expect(openPrivateDatabase(file, SCHEMA)).rejects.toThrow('Private store file is not owner-only');
  await rm(storeRoot, { recursive: true });
  const elsewhere = path.join(directory, 'elsewhere');
  await mkdir(elsewhere);
  await symlink(elsewhere, storeRoot);
  await expect(openPrivateDatabase(file, SCHEMA)).rejects.toThrow('Private store directory is not owner-only');
});

it('never leaves a group- or world-readable store readable', async () => {
  await mkdir(storeRoot, { mode: 0o755 });
  await writeFile(file, '');
  await chmod(storeRoot, 0o755);
  await chmod(file, 0o644);
  (await openPrivateDatabase(file, SCHEMA)).close();
  expect((await stat(storeRoot)).mode & 0o777).toBe(0o700);
  expect((await stat(file)).mode & 0o777).toBe(0o600);
});

it('refuses a path that is not normalized and absolute', async () => {
  await expect(openPrivateDatabase('connections/apps.db', SCHEMA)).rejects.toThrow();
  await expect(openPrivateDatabase(`${storeRoot}/../connections/apps.db`, SCHEMA)).rejects.toThrow();
});

it('runs operations on one file one at a time, in order, each on a connection closed afterwards', async () => {
  const order: string[] = [];
  let release = (): void => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let first: Database.Database | undefined;
  const slow = withPrivateDatabase(file, SCHEMA, async (db) => {
    first = db;
    order.push('first started');
    await held;
    db.prepare('INSERT INTO entries (id) VALUES (?)').run('first');
    order.push('first finished');
  });
  const failing = withPrivateDatabase(file, SCHEMA, () => {
    order.push('second started');
    throw new Error('second failed');
  });
  const reading = withPrivateDatabase(file, SCHEMA, (db) => {
    order.push('third started');
    return db.prepare('SELECT id FROM entries').pluck().all();
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(order).toEqual(['first started']);
  release();

  await slow;
  await expect(failing).rejects.toThrow('second failed');
  expect(await reading).toEqual(['first']);
  expect(order).toEqual(['first started', 'first finished', 'second started', 'third started']);
  expect(first?.open).toBe(false);
});

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function managed(initialize?: (db: Database.Database) => void) {
  const store = new ManagedPrivateDatabase(file, SCHEMA, initialize);
  onTestFinished(() => store.close());
  return store;
}

it('keeps a hardened handle warm, drains claimed work before close and rejects later operations', async () => {
  const setup = vi.fn();
  const store = managed(setup);
  const first = await store.use((db) => db);
  expect(first.pragma('journal_mode', { simple: true })).toBe('delete');
  expect(first.pragma('secure_delete', { simple: true })).toBe(1);
  expect(first.pragma('synchronous', { simple: true })).toBe(2);
  await expect(store.use((db) => db)).resolves.toBe(first);
  expect(setup).toHaveBeenCalledTimes(1);
  const gate = barrier();
  const slow = store.use(async (db) => {
    await gate.promise;
    return db.open;
  });
  const closed = store.close();
  const late = store.use((db) => db);
  gate.resolve();
  await expect(slow).resolves.toBe(true);
  await closed;
  expect(first.open).toBe(false);
  await expect(late).rejects.toThrow('closed');
  await store.close();
});

it('serializes handles and one-shot operations on the same file even after failure', async () => {
  const a = managed();
  const b = managed();
  const gate = barrier();
  const entered = barrier();
  const order: string[] = [];
  const first = a.use(async () => {
    order.push('first');
    entered.resolve();
    await gate.promise;
    throw new Error('failed');
  });
  const second = b.use(() => order.push('second'));
  const third = withPrivateDatabase(file, SCHEMA, () => order.push('third'));
  await entered.promise;
  expect(order).toEqual(['first']);
  gate.resolve();
  await expect(first).rejects.toThrow('failed');
  await Promise.all([second, third]);
  expect(order).toEqual(['first', 'second', 'third']);
});

it.each(['directory mode', 'file mode', 'hardlink', 'symlink', 'directory symlink', 'missing', 'uid'])(
  'closes and refuses repeated use after %s drift',
  async (change) => {
    const store = managed();
    const first = await store.use((db) => db);
    const backup = path.join(directory, 'original');
    if (change === 'directory mode') await chmod(storeRoot, 0o755);
    else if (change === 'file mode') await chmod(file, 0o644);
    else if (change === 'hardlink') await link(file, backup);
    else if (change === 'symlink') {
      await rename(file, backup);
      await symlink(backup, file);
    } else if (change === 'directory symlink') {
      await rename(storeRoot, backup);
      await symlink(backup, storeRoot);
    } else if (change === 'missing') await rename(file, backup);
    else if (process.getuid) vi.spyOn(process, 'getuid').mockReturnValue(process.getuid() + 1);
    const read = vi.fn();
    try {
      await expect(store.use(read)).rejects.toThrow();
      expect(first.open).toBe(false);
      await expect(store.use(read)).rejects.toThrow();
      expect(read).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  },
);

it.each(['directory', 'file'])(
  'opens an owner-only replacement %s, without using the old handle or skipping schema checks',
  async (kind) => {
    const setup = vi.fn();
    const store = managed(setup);
    const first = await store.use((db) => db);
    first.prepare('INSERT INTO entries VALUES (?)').run('old');
    await rename(kind === 'directory' ? storeRoot : file, path.join(directory, 'old'));
    const fresh = await openPrivateDatabase(file, SCHEMA);
    fresh.prepare('INSERT INTO entries VALUES (?)').run('replacement');
    fresh.close();
    expect(await store.use((db) => db.prepare('SELECT id FROM entries').pluck().all())).toEqual(['replacement']);
    expect(first.open).toBe(false);
    expect(setup).toHaveBeenCalledTimes(2);
  },
);

it('does not lend a connection that failed setup or leave its descriptor open', async () => {
  let attempted: Database.Database | undefined;
  const store = managed((db) => {
    attempted = db;
    throw new Error('schema unavailable');
  });
  await expect(store.use(() => 0)).rejects.toThrow('schema unavailable');
  expect(attempted?.open).toBe(false);
});
