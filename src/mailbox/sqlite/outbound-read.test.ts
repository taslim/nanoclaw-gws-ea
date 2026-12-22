import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { MailboxSession } from '../types.js';
import { SqliteAgentMailbox } from './index.js';
import { sessionMailboxDir, sessionMailboxPath } from './paths.js';

const SQLITE = createRequire(import.meta.url).resolve('better-sqlite3');
const INSERT =
  'INSERT INTO messages_out (id, seq, timestamp, kind, channel_type, content) ' +
  "VALUES (?, ?, '2026-01-01T00:00:00.000Z', 'chat', 'gchat', ?)";
const key = { agentGroupId: 'outbound-read-test', sessionId: 'mid-write' };

/** A writer that dies mid-commit leaves what a host reader sees while a container's write is still under way. */
function leaveHotJournal(file: string): void {
  spawnSync(process.execPath, [
    '-e',
    `const db = new (require(${JSON.stringify(SQLITE)}))(${JSON.stringify(file)});
     db.pragma('cache_size = 1');
     db.exec('BEGIN');
     const insert = db.prepare(${JSON.stringify(INSERT)});
     for (let i = 0; i < 2000; i++) insert.run('lost-' + i, 1001 + 2 * i, 'x'.repeat(200));
     process.kill(process.pid, 'SIGKILL');`,
  ]);
}

/** The container's next access settles the write. */
function settle(file: string): void {
  const db = new Database(file);
  db.prepare('SELECT count(*) FROM messages_out').get();
  db.close();
}

/**
 * Settles it and commits one more message shortly after this resolves, from another process: a read waits without
 * yielding. Exclusive locking leaves no moment between the two for a read to land in.
 */
async function settleSoon(file: string): Promise<void> {
  const container = spawn(process.execPath, [
    '-e',
    `const Database = require(${JSON.stringify(SQLITE)});
     process.stdout.write('ready');
     setTimeout(() => {
       const db = new Database(${JSON.stringify(file)});
       db.pragma('locking_mode = EXCLUSIVE');
       db.prepare(${JSON.stringify(INSERT)}).run('second', 3, '{}');
       db.close();
     }, 100);`,
  ]);
  await once(container.stdout, 'data');
}

describe('reading the container-owned outbound file', () => {
  const outbound = sessionMailboxPath(key, 'outbound');
  let mailbox: SqliteAgentMailbox;
  const pendingIds = (session: MailboxSession): string[] =>
    session.getPendingDeliveries().pending.map((message) => message.id);
  const timed = async (read: Promise<unknown>): Promise<{ readonly error: unknown; readonly ms: number }> => {
    const started = Date.now();
    const error: unknown = await read.then(
      () => undefined,
      (reason: unknown) => reason,
    );
    return { error, ms: Date.now() - started };
  };

  beforeEach(() => {
    mailbox = new SqliteAgentMailbox();
    mailbox.prepare(key);
    const db = new Database(outbound);
    db.prepare(INSERT).run('first', 1, '{}');
    db.close();
  });
  afterEach(() => fs.rmSync(sessionMailboxDir(key), { recursive: true, force: true }));

  it('waits out a write in progress and returns what it committed', async () => {
    leaveHotJournal(outbound);
    await settleSoon(outbound);

    await expect(mailbox.session(key, pendingIds)).resolves.toEqual(['first', 'second']);
  });

  it('gives up on a write that never settles, then does not wait for that mailbox until it reads again', async () => {
    leaveHotJournal(outbound);

    const first = await timed(mailbox.session(key, pendingIds));
    expect(first.error).toMatchObject({ code: 'SQLITE_READONLY_ROLLBACK' });
    expect(first.ms).toBeGreaterThanOrEqual(1000);
    // With nothing to acknowledge this reads no outbound file, so it says nothing of whether the write settled.
    await mailbox.session(key, (session) => session.syncProcessingAcks());
    const again = await timed(mailbox.session(key, pendingIds));
    expect(again.error).toMatchObject({ code: 'SQLITE_READONLY_ROLLBACK' });
    expect(again.ms).toBeLessThan(500);

    settle(outbound);
    await expect(mailbox.session(key, pendingIds)).resolves.toEqual(['first']);
    leaveHotJournal(outbound);
    await settleSoon(outbound);
    await expect(mailbox.session(key, pendingIds)).resolves.toEqual(['first', 'second']);
  });

  it('throws any other error at once', async () => {
    const db = new Database(outbound);
    db.exec('DROP TABLE messages_out');
    db.close();

    const { error, ms } = await timed(mailbox.session(key, pendingIds));
    expect(error).toMatchObject({ code: 'SQLITE_ERROR' });
    expect(ms).toBeLessThan(500);
  });
});
