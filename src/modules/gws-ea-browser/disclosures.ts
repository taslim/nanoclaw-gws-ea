/**
 * Personal-data disclosure checks before a browser batch runs.
 * Stored private values (phone, DOB, home address) and principal email addresses never go onto a website
 * unless explicitly disclosed when creating the errand via `start_browser_errand`.
 */
import path from 'node:path';

import type { DbDriver } from '../../db/driver.js';
import { loadPersonalData } from '../gws-ea-privacy/index.js';
import { registrableSite } from './navigation-guard.js';
import type { BrowserAction } from './actions.js';
import type { BrowserRef, PinnedBrowserRef } from './observe.js';

/** What opening `url` gives its site: the address, and each parameter's value as the site reads it. */
export function addressFields(url: string): string[] {
  return URL.canParse(url) ? [url, ...new URL(url).searchParams.values()] : [url];
}

/** The pinned refs of a batch, by ref: the frame each field is in. */
export type FieldFrames = ReadonlyMap<string, Pick<PinnedBrowserRef, 'frame'>>;

/** What a batch gives each website, in order, keyed by the site's registrable domain. */
function siteShares(actions: readonly BrowserAction[], frames: FieldFrames): Map<string | undefined, string[]> {
  const shares = new Map<string | undefined, string[]>();
  // The site of the last address the batch opened, once it opened one.
  let opened: { readonly site: string | undefined } | undefined;
  const give = (to: string | undefined, fields: readonly string[]): void => {
    shares.set(to, [...(shares.get(to) ?? []), ...fields]);
  };
  const fill = (ref: BrowserRef, fields: readonly string[]): void => {
    const frame = frames.get(ref.ref)?.frame;
    const site = frame ? registrableSite(frame.url()) : undefined;
    give(site, fields);
    if (opened && opened.site !== site) give(opened.site, fields);
  };
  for (const action of actions) {
    switch (action.kind) {
      case 'navigate':
        opened = { site: registrableSite(action.url) };
        give(opened.site, addressFields(action.url));
        break;
      case 'type':
        fill(action, [action.text]);
        break;
      case 'select':
        fill(action, [action.value]);
        break;
      case 'upload':
        fill(action, [path.basename(action.path)]);
        break;
      case 'observe':
      case 'tabs':
      case 'click':
      case 'hover':
      case 'download':
      case 'key':
      case 'scroll':
      case 'wait':
      case 'exit_reconciliation':
        break;
      default: {
        const unreachable: never = action;
        throw new Error(`Unknown browser action: ${JSON.stringify(unreachable)}`);
      }
    }
  }
  return shares;
}

/**
 * `personal_data` when a batch whose refs `frames` pinned would give a website one of the principal's
 * addresses, or a stored value job `jobId` has no disclosure for on that site. Read through `db`, the job's
 * store; a batch that types, selects, uploads and opens nothing reads nothing.
 */
export async function personalDataStop(
  db: DbDriver,
  jobId: string,
  actions: readonly BrowserAction[],
  frames: FieldFrames,
): Promise<'personal_data' | undefined> {
  const shares = siteShares(actions, frames);
  if (shares.size === 0) return undefined;
  const data = await loadPersonalData(db);
  if (data.empty) return undefined;
  const readings = [...shares].map(([site, fields]) => ({ site, ...data.read(fields) }));
  if (readings.some((reading) => reading.principalAddress)) return 'personal_data';
  const given = readings.filter((reading) => reading.values.length > 0);
  if (given.length === 0) return undefined;
  const disclosed = new Set(
    (
      await db.all<{ site: string; value_id: string }>(
        'SELECT site, value_id FROM gws_ea_browser_disclosures WHERE job_id = ?',
        jobId,
      )
    ).map((row) => `${row.site} ${row.value_id}`),
  );
  return given.some(({ site, values }) =>
    values.some(({ id }) => site === undefined || !disclosed.has(`${site} ${id}`)),
  )
    ? 'personal_data'
    : undefined;
}
