import { createHash } from 'node:crypto';
import { getDomain } from 'tldts';

import type { DbDriver } from '../../db/driver.js';
import type { ModuleMigration } from '../../db/migrations/index.js';
import { isRecord } from '../../gws-ea/validation.js';
import { dkimAlignedToSite } from './authentication.js';
import { domainOf, type ParsedMail } from './mime.js';

export const SIGN_IN_CLAIM_LIFETIME_MS = 180_000;
// A second code can arrive after the browser has used the first. Allow
// another claim lifetime for delivery, measured by Gmail's receipt time.
const WINDOW_MS = 2 * SIGN_IN_CLAIM_LIFETIME_MS;

export function signInAccount(binding: unknown): string | undefined {
  return isRecord(binding) && typeof binding.username === 'string' ? binding.username.toLowerCase() : undefined;
}

function fingerprint(domain: string, account?: string): string {
  return createHash('sha256')
    .update(JSON.stringify([domain, account]))
    .digest('hex');
}

/** Keep the match after browser cleanup without retaining a binding, address, code or link. */
export async function rememberSignInWindow(
  db: DbDriver,
  since: string,
  domain: string,
  binding: unknown,
): Promise<void> {
  await db.run(
    `INSERT INTO gws_ea_inbox_sign_in_windows (since_at, fingerprint) VALUES (?, ?)
     ON CONFLICT (since_at, fingerprint) DO NOTHING`,
    since,
    fingerprint(domain, signInAccount(binding)),
  );
}

export async function matchesSignInWindow(db: DbDriver, mail: ParsedMail): Promise<boolean> {
  if (!mail.receivedAt || !mail.from) return false;
  const domain = getDomain(domainOf(mail.from.address), { allowPrivateDomains: true });
  if (!domain || !dkimAlignedToSite(mail.headers, domain)) return false;
  const windows = await db.all<{ fingerprint: string }>(
    'SELECT fingerprint FROM gws_ea_inbox_sign_in_windows WHERE since_at >= ? AND since_at <= ?',
    new Date(mail.receivedAt.getTime() - WINDOW_MS).toISOString(),
    mail.receivedAt.toISOString(),
  );
  if (!windows.length) return false;
  const matches = new Set(windows.map((row) => row.fingerprint));
  return (
    matches.has(fingerprint(domain)) ||
    [...mail.to, ...mail.cc].some(({ address }) => matches.has(fingerprint(domain, address.toLowerCase())))
  );
}

export const signInWindowsMigration = {
  version: 10,
  name: 'module:gws-ea-inbox:sign-in-windows',
  async up(db) {
    await db.exec(`CREATE TABLE gws_ea_inbox_sign_in_windows (
      since_at TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      PRIMARY KEY (since_at, fingerprint)
    )`);
    // An existing install can still have claims when it first gains forwarding.
    if (!(await db.hasTable('gws_ea_browser_sign_in_claims'))) return;
    const claims = await db.all<{ since_at: string; domain: string; binding_json: string }>(
      'SELECT since_at, domain, binding_json FROM gws_ea_browser_sign_in_claims',
    );
    for (const claim of claims) {
      await rememberSignInWindow(db, claim.since_at, claim.domain, JSON.parse(claim.binding_json));
    }
  },
} satisfies ModuleMigration;
