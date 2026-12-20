import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { CATALOG_FILE } from '../../diagnostics/catalog.js';
import { DIAGNOSTICS_DIRECTORY, dayFile } from '../../diagnostics/writer.js';
import type { InstanceLayout } from '../release-layout.js';

export const LISTED_TEXT = 'The inbox poll could not finish';
const LISTED_CODES = [
  'claimed_email_not_sent',
  'handoff_unsettled',
  'invalid_grant',
  'not_actionable',
  'unconfirmed',
] as const;

/** A release that keeps a record, as its build leaves it. */
export async function writeReleaseCatalog(layout: InstanceLayout, release: string): Promise<void> {
  const file = path.join(layout.release(release), CATALOG_FILE);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(
    file,
    JSON.stringify({
      texts: [LISTED_TEXT],
      codes: LISTED_CODES,
      errorClasses: ['GoogleTokenError'],
      tools: ['email_send', 'tell_main'],
    }),
  );
}

/** Appends lines to the days their times name. */
export async function writeRecords(
  layout: InstanceLayout,
  records: readonly (Readonly<Record<string, unknown>> & { readonly time: string })[],
): Promise<void> {
  const directory = path.join(layout.logs, DIAGNOSTICS_DIRECTORY);
  await mkdir(directory, { recursive: true });
  for (const record of records) {
    await appendFile(path.join(directory, dayFile(record.time.slice(0, 10))), `${JSON.stringify(record)}\n`);
  }
}
