import { createHash } from 'node:crypto';
import path from 'node:path';

import { preparePrivateDirectory } from './paths.js';
import { readOwnerOnlyFile, writePrivateTextFile } from './secrets.js';
import { GwsEaError } from './types.js';

export const POSTGRES_DUMP_MAX_BYTES = 128 * 1024 * 1024;
const MAX_HEADER_BYTES = 256;

/** pg_dump ends its plain SQL with this comment and, on Postgres 18, an unrestrict command. */
function complete(sql: string): boolean {
  return (
    Buffer.byteLength(sql) <= POSTGRES_DUMP_MAX_BYTES &&
    /\n-- PostgreSQL database dump complete(?:\r?\n--)?(?:\s+\\unrestrict [A-Za-z0-9]+)?$/u.test(sql.trimEnd())
  );
}

/** A SQL comment keeps the receipt and the exact dump together across atomic writes and quarantine renames. */
function header(instanceId: string, sql: string): string {
  const sha256 = createHash('sha256').update(sql).digest('hex');
  return `-- gws-ea OneCLI ${instanceId} bytes=${Buffer.byteLength(sql)} sha256=${sha256}`;
}

export async function writeOnecliBackup(file: string, instanceId: string, sql: string): Promise<void> {
  if (!complete(sql)) {
    throw new GwsEaError('onecli_backup_failed', 'OneCLI PostgreSQL backup did not finish cleanly.');
  }
  await preparePrivateDirectory(path.dirname(file));
  await writePrivateTextFile(file, `${header(instanceId, sql)}\n${sql}`);
}

/** Restore only the bytes that passed verification. No second read after dropdb. */
export async function readOnecliBackup(file: string, instanceId: string): Promise<string> {
  const stored = await readOwnerOnlyFile(file, undefined, POSTGRES_DUMP_MAX_BYTES + MAX_HEADER_BYTES);
  const end = stored.indexOf('\n');
  const sql = stored.slice(end + 1);
  if (end < 0 || end > MAX_HEADER_BYTES || !complete(sql) || stored.slice(0, end) !== header(instanceId, sql)) {
    throw new GwsEaError(
      'onecli_restore_failed',
      `OneCLI PostgreSQL backup ${file} is incomplete, damaged or belongs to a different assistant. The database was not touched.`,
    );
  }
  return sql;
}
