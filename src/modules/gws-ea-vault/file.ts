import { constants, lstatSync, type BigIntStats } from 'node:fs';
import { mkdir, open } from 'node:fs/promises';
import path from 'node:path';
import Database from 'better-sqlite3';

type Identity = Pick<BigIntStats, 'dev' | 'ino'>;
interface StoreIdentity {
  readonly directory: Identity;
  readonly file: Identity;
}

function sameFile(a: Identity, b: Identity): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}
function sameStore(a: StoreIdentity, b: StoreIdentity): boolean {
  return sameFile(a.directory, b.directory) && sameFile(a.file, b.file);
}
function assertOwner(stat: BigIntStats, directory: boolean): void {
  const valid = directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1n;
  if (!valid || (process.getuid !== undefined && stat.uid !== BigInt(process.getuid()))) {
    throw new Error(directory ? 'Private store directory is not owner-only' : 'Private store file is not owner-only');
  }
}

function inspect(file: string): StoreIdentity {
  const directory = lstatSync(path.dirname(file), { bigint: true });
  assertOwner(directory, true);
  if ((directory.mode & 0o7777n) !== 0o700n) throw new Error('Private store directory is not owner-only');
  const stat = lstatSync(file, { bigint: true });
  assertOwner(stat, false);
  if ((stat.mode & 0o7777n) !== 0o600n) throw new Error('Private store file is not owner-only');
  return { directory, file: stat };
}

interface OpenStore {
  readonly db: Database.Database;
  readonly identity: StoreIdentity;
}

/** Only a first open creates files or tightens modes. A replacement must already be safe. */
async function openStore(file: string, schema: string, replacement?: StoreIdentity): Promise<OpenStore> {
  if (!path.isAbsolute(file) || path.resolve(file) !== file) throw new Error('Private store path is not normalized');
  const directory = path.dirname(file);
  if (!replacement) await mkdir(directory, { recursive: true, mode: 0o700 });
  const directoryStat = lstatSync(directory, { bigint: true });
  assertOwner(directoryStat, true);
  if (!replacement && (directoryStat.mode & 0o7777n) !== 0o700n) {
    const parent = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const held = await parent.stat({ bigint: true });
      if (!sameFile(directoryStat, held)) throw new Error('Private store directory changed');
      await parent.chmod(0o700);
    } finally {
      await parent.close();
    }
  }
  const flags = constants.O_RDWR | constants.O_NOFOLLOW | (replacement ? 0 : constants.O_CREAT);
  const handle = await open(file, flags, 0o600);
  let identity: StoreIdentity;
  try {
    const stat = await handle.stat({ bigint: true });
    assertOwner(stat, false);
    if (!replacement && (stat.mode & 0o7777n) !== 0o600n) await handle.chmod(0o600);
    identity = { directory: directoryStat, file: stat };
    if (replacement && !sameStore(replacement, identity)) throw new Error('Private store replacement changed');
  } finally {
    await handle.close();
  }
  if (!sameStore(identity, inspect(file))) throw new Error('Private store path changed');
  const db = new Database(file, { fileMustExist: true });
  try {
    if (!sameStore(identity, inspect(file))) throw new Error('Private store path changed');
    db.pragma('journal_mode = DELETE');
    db.pragma('secure_delete = ON');
    db.pragma('synchronous = FULL');
    db.exec(schema);
    return { db, identity };
  } catch (error) {
    db.close();
    throw error;
  }
}

export async function openPrivateDatabase(file: string, schema: string): Promise<Database.Database> {
  return (await openStore(file, schema)).db;
}

const operationGates = new Map<string, Promise<void>>();

async function serialize<T>(file: string, operation: () => T | Promise<T>): Promise<T> {
  const previous = operationGates.get(file);
  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  operationGates.set(file, gate);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (operationGates.get(file) === gate) operationGates.delete(file);
  }
}

/** A one-shot connection, serialized with other users of the same file. */
export function withPrivateDatabase<T>(
  file: string,
  schema: string,
  operation: (db: Database.Database) => T | Promise<T>,
): Promise<T> {
  return serialize(file, async () => {
    const db = await openPrivateDatabase(file, schema);
    try {
      return await operation(db);
    } finally {
      db.close();
    }
  });
}

type PrivateHandle = { readonly state: 'new' | 'detached' | 'closed' } | ({ readonly state: 'open' } & OpenStore);

/** A serialized, host-only SQLite handle. Close drains already queued work and is terminal. */
export class ManagedPrivateDatabase {
  private handle: PrivateHandle = { state: 'new' };
  constructor(
    private readonly file: string,
    private readonly schema: string,
    private readonly initialize?: (db: Database.Database) => void,
  ) {}

  private release(state: 'detached' | 'closed'): void {
    const previous = this.handle;
    this.handle = { state };
    if (previous.state === 'open') previous.db.close();
  }

  /** A callback returning from Keychain must still use the exact file that started the operation. */
  assertCurrent(db: Database.Database): void {
    try {
      if (this.handle.state !== 'open' || this.handle.db !== db || !sameStore(this.handle.identity, inspect(this.file)))
        throw new Error('Private store path changed');
    } catch (error) {
      if (this.handle.state === 'open') this.release('detached');
      throw error;
    }
  }

  use<T>(operation: (db: Database.Database) => T | Promise<T>): Promise<T> {
    return serialize(this.file, async () => {
      const current = this.handle;
      if (current.state === 'closed') throw new Error('Private store is closed');
      let replacement: StoreIdentity | undefined;
      if (current.state !== 'new') {
        try {
          replacement = inspect(this.file);
        } catch (error) {
          this.release('detached');
          throw error;
        }
        if (current.state === 'open' && sameStore(current.identity, replacement)) return operation(current.db);
        this.release('detached');
      }
      const opened = await openStore(this.file, this.schema, replacement);
      this.handle = { state: 'open', ...opened };
      try {
        this.assertCurrent(opened.db);
        this.initialize?.(opened.db);
      } catch (error) {
        this.release('detached');
        throw error;
      }
      return operation(opened.db);
    });
  }

  close(): Promise<void> {
    return serialize(this.file, () => this.release('closed'));
  }
}
