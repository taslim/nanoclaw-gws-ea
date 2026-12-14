import { getDomain } from 'tldts';
import { getDb } from '../../db/connection.js';
import { isRecord } from '../../gws-ea/validation.js';
import { RECEIPT_CUE_PATTERN } from '../gws-ea-browser/receipts.js';
import { activeInbox } from './runtime.js';
import { dkimAlignedToSite } from './authentication.js';
import { reserveSignInMessage } from './db.js';
import type { ParsedMail } from './mime.js';

/** The host binding and withheld email expire together. */
export const SIGN_IN_CLAIM_LIFETIME_MS = 180_000;
export interface SignInClaim {
  readonly id: string;
  readonly job_id: string;
  readonly origin: string;
  readonly domain: string;
  readonly binding_json: string;
  readonly since_at: string;
  readonly expires_at: string;
  readonly state: 'waiting' | 'finished';
  readonly gmail_message_id: string | null;
}
export async function getSignInClaim(id: string): Promise<SignInClaim | undefined> {
  return getDb().get<SignInClaim>('SELECT * FROM gws_ea_browser_sign_in_claims WHERE id = ?', id);
}
/** A signup's verification claim is bound to its attempt, which alone ends it (`finishSignupVerification`). */
function signupAttemptClaim(claim: SignInClaim): boolean {
  const binding: unknown = JSON.parse(claim.binding_json);
  return isRecord(binding) && typeof binding.attempt === 'string';
}

/** A new claim supersedes the job's waiting sign-in claims; every signup's verification claim stays waiting. */
export async function createSignInClaim(input: {
  id: string;
  jobId: string;
  origin: string;
  binding: Readonly<Record<string, unknown>>;
  at?: Date;
}): Promise<SignInClaim> {
  const origin = new URL(input.origin);
  const domain = getDomain(origin.hostname, { allowPrivateDomains: true });
  if (origin.protocol !== 'https:' || origin.username || origin.password || !domain) throw new Error('origin_mismatch');
  const at = input.at ?? new Date();
  await getDb().transaction(async () => {
    const waiting = await getDb().all<SignInClaim>(
      'SELECT * FROM gws_ea_browser_sign_in_claims WHERE job_id = ? AND state = ?',
      input.jobId,
      'waiting',
    );
    for (const claim of waiting) {
      if (signupAttemptClaim(claim)) continue;
      await getDb().run('UPDATE gws_ea_browser_sign_in_claims SET state = ? WHERE id = ?', 'finished', claim.id);
    }
    await getDb().run(
      `INSERT INTO gws_ea_browser_sign_in_claims(id,job_id,origin,domain,binding_json,since_at,expires_at,state)
       VALUES(?,?,?,?,?,?,?,?)`,
      input.id,
      input.jobId,
      origin.origin,
      domain,
      JSON.stringify(input.binding),
      at.toISOString(),
      new Date(at.getTime() + SIGN_IN_CLAIM_LIFETIME_MS).toISOString(),
      'waiting',
    );
  });
  activeInbox()?.wakeSignIn();
  return (await getSignInClaim(input.id))!;
}

/** A signup's verification claim names the account it created: it takes only mail addressed to that account. */
function addressedTo(claim: SignInClaim, mail: ParsedMail): boolean {
  const binding: unknown = JSON.parse(claim.binding_json);
  if (!isRecord(binding) || typeof binding.username !== 'string') return true;
  const account = binding.username.toLowerCase();
  return [...mail.to, ...mail.cc].some((mailbox) => mailbox.address.toLowerCase() === account);
}

const RECEIPT_PDF_FILENAME_CUE = /(?:receipt|invoice|e-?ticket|ticket|itinerary|booking|order|boarding[-_ ]?pass)/iu;

const SIGN_IN_CREDENTIAL_CUE =
  /\b(?:otp|one[- ]time|verification\s+(?:code|link)|verify\s+your\s+(?:email|account)|confirm\s+your\s+(?:email|account|registration)|activate\s+your\s+account|complete\s+your\s+(?:registration|sign[- ]?up)|(?:sign[- ]?in|log[- ]?in)\s+(?:code|link|pin|token)|(?:code|link)\s+to\s+(?:sign[- ]?in|log[- ]?in)|authentication\s+code|passcode|security\s+code|magic\s+link)\b/iu;

const SIGN_IN_SUBJECT_CUE = /\b(?:sign(?:ing)?[- ]?in|log(?:ging)?[- ]?in)\b/iu;

const SIGN_IN_ACTION_CUE =
  /\b(?:(?:click|tap|press|select|follow|open|use)\s+(?:the\s+|this\s+)?(?:button|link|here|below|continue|sign[- ]?in|log[- ]?in)[^.!?\n]{0,40}\bto\s+(?:(?:finish|complete)\s+)?(?:sign(?:ing)?[- ]?in|log(?:ging)?[- ]?in)\b(?!\s+to\s+(?:view|manage|download|access|see|check|track|print|get)\b)|(?:finish|complete|confirm|approve|authorize)\s+(?:your\s+)?(?:sign(?:ing)?[- ]?in|log(?:ging)?[- ]?in)\b|continue\s+(?:to\s+)?(?:sign(?:ing)?[- ]?in|log(?:ging)?[- ]?in)\b(?!\s+to\s+(?:view|manage|download|access|see|check|track|print|get)\b))/iu;

const PASSWORDLESS_CONTINUE_CUE =
  /\b(?:(?:click|tap|press|select|hit)\s+(?:["'“”]?(?:continue|sign[- ]?in|log[- ]?in)\b|(?:the\s+|this\s+)?(?:button|link)(?:\s+below)?\b|below\b|here\b)|use\s+(?:the\s+|this\s+)?(?:button|link)\b[^.!?\n]{0,30}\bcontinue\b|continue\s+(?:below|to\s+your\s+account)\b)/iu;

function hasPasswordlessSignInAction(mail: ParsedMail, combined: string): boolean {
  if (RECEIPT_CUE_PATTERN.test(mail.subject)) return false;
  if (SIGN_IN_ACTION_CUE.test(combined)) return true;
  return SIGN_IN_SUBJECT_CUE.test(mail.subject) && PASSWORDLESS_CONTINUE_CUE.test(mail.text);
}

/** Prevents an active sign-in claim from swallowing a simultaneously arriving order/ticket receipt email. */
function looksLikeReceiptWithoutSignIn(mail: ParsedMail): boolean {
  const combined = `${mail.subject}\n${mail.text}`;
  if (SIGN_IN_CREDENTIAL_CUE.test(combined)) return false;
  const hasReceiptTextCue = RECEIPT_CUE_PATTERN.test(combined);
  const hasReceiptAttachment = mail.attachments.some((att) => {
    if (/\.(?:pkpass|ics)$/iu.test(att.filename)) return true;
    if (/\.pdf$/iu.test(att.filename)) {
      return hasReceiptTextCue || RECEIPT_PDF_FILENAME_CUE.test(att.filename);
    }
    return false;
  });
  if (hasReceiptAttachment) return true;
  if (!hasReceiptTextCue) return false;
  return !hasPasswordlessSignInAction(mail, combined);
}

/** The inbox reserves the first verified fresh message, atomically. Replays return the same claim. */
export async function claimSignInMail(mail: ParsedMail, at = new Date()): Promise<SignInClaim | undefined> {
  const db = getDb();
  if (!(await db.hasTable('gws_ea_browser_sign_in_claims')) || !mail.receivedAt) return undefined;
  if (looksLikeReceiptWithoutSignIn(mail)) return undefined;
  return db.transaction(async () => {
    const claims = await db.all<SignInClaim>(
      'SELECT * FROM gws_ea_browser_sign_in_claims WHERE expires_at > ? ORDER BY since_at,id',
      at.toISOString(),
    );
    for (const claim of claims) {
      if (
        mail.receivedAt!.getTime() < Date.parse(claim.since_at) ||
        !dkimAlignedToSite(mail.headers, claim.domain) ||
        !addressedTo(claim, mail)
      )
        continue;
      if (claim.gmail_message_id !== null) {
        if (claim.gmail_message_id === mail.id) return claim;
        continue;
      }
      if (claim.state !== 'waiting') continue;
      const reserved = await db.run(
        'UPDATE gws_ea_browser_sign_in_claims SET gmail_message_id = ? WHERE id = ? AND state = ? AND gmail_message_id IS NULL',
        mail.id,
        claim.id,
        'waiting',
      );
      if (reserved.changes) {
        await reserveSignInMessage(mail.id, at.toISOString());
        activeInbox()?.wakeSignIn();
        return { ...claim, gmail_message_id: mail.id };
      }
    }
    return undefined;
  });
}
export async function finishSignInClaim(id: string): Promise<void> {
  await getDb().run('UPDATE gws_ea_browser_sign_in_claims SET state = ? WHERE id = ?', 'finished', id);
  activeInbox()?.wakeSignIn();
}

/** Chrome handles cannot survive a restart. Keep the one reserved message hidden through its original expiry. */
export async function recoverSignInClaims(at = new Date()): Promise<void> {
  if (!(await getDb().hasTable('gws_ea_browser_sign_in_claims'))) return;
  await getDb().run('UPDATE gws_ea_browser_sign_in_claims SET state = ?', 'finished');
  await cleanupSignInClaims(at);
}
export async function cleanupSignInClaims(at = new Date()): Promise<void> {
  if (!(await getDb().hasTable('gws_ea_browser_sign_in_claims'))) return;
  await getDb().run('DELETE FROM gws_ea_browser_sign_in_claims WHERE expires_at <= ?', at.toISOString());
}

/** Only unmatched claims need accelerated Gmail checks; interpreting delivered mail is model work. */
export async function unmatchedSignInClaims(at = new Date()): Promise<SignInClaim[]> {
  if (!(await getDb().hasTable('gws_ea_browser_sign_in_claims'))) return [];
  return getDb().all<SignInClaim>(
    'SELECT * FROM gws_ea_browser_sign_in_claims WHERE state = ? AND gmail_message_id IS NULL AND expires_at > ? ORDER BY since_at,id',
    'waiting',
    at.toISOString(),
  );
}

/** Keep dispatch retries fast, then return to normal polling while the interpreter works. */
export async function hasPendingSignInMail(at = new Date()): Promise<boolean> {
  if (!(await getDb().hasTable('gws_ea_browser_sign_in_claims'))) return false;
  const row = await getDb().get<{ present: number }>(
    `SELECT 1 AS present FROM gws_ea_browser_sign_in_claims c
       LEFT JOIN gws_ea_inbox_messages m ON m.gmail_message_id = c.gmail_message_id
       WHERE c.state = ? AND c.expires_at > ?
         AND (c.gmail_message_id IS NULL OR m.settled_at IS NULL) LIMIT 1`,
    'waiting',
    at.toISOString(),
  );
  return row !== undefined;
}
