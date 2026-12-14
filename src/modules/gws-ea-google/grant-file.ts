/**
 * Reading the grant file, for the host and the control plane alike. It must
 * be a regular, owner-only file owned by the current user, reached without a
 * link.
 */
import { lstatSync, type BigIntStats } from 'node:fs';
import path from 'node:path';
import { isErrno } from '../../community-portal/errors.js';
import { readEnvFile } from '../../env.js';
import { readOwnerOnlyFile } from '../../gws-ea/secrets.js';
import { GwsEaError } from '../../gws-ea/types.js';
import { parseJson } from '../../gws-ea/validation.js';
import { GOOGLE_GRANT_FILE_ENV, parseGoogleGrant, type GoogleGrant } from './grant.js';

/** Undefined without a sign-in setup. */
export function googleGrantFilePath(): string | undefined {
  return process.env[GOOGLE_GRANT_FILE_ENV] || readEnvFile([GOOGLE_GRANT_FILE_ENV])[GOOGLE_GRANT_FILE_ENV] || undefined;
}

// Each host has one grant. Keep at most one in memory, and never a failed lookup.
let cached: { readonly file: string; readonly key: string; readonly grant: GoogleGrant } | undefined;

function grantIdentity(info: BigIntStats): string {
  if (!info.isFile() || info.nlink !== 1n)
    throw new GwsEaError('unsafe_secret', 'Google grant must be a single-linked regular file');
  if (process.getuid === undefined || info.uid !== BigInt(process.getuid()))
    throw new GwsEaError('unsafe_owner', 'Google grant must belong to the current user');
  if ((info.mode & 0o7777n) !== 0o600n) throw new GwsEaError('unsafe_mode', 'Google grant must have mode 0600');
  // Nanoseconds distinguish rapid, same-size writes on filesystems that support them.
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs, info.mode, info.uid, info.nlink].join('/');
}

/** The grant, or undefined before the assistant has signed in. */
export async function readGoogleGrantFile(file: string): Promise<GoogleGrant | undefined> {
  const resolved = path.resolve(file);
  try {
    const key = grantIdentity(lstatSync(file, { bigint: true }));
    if (cached?.file === resolved && cached.key === key) return cached.grant;
    cached = undefined;
    const verify = (info: BigIntStats): void => {
      if (grantIdentity(info) !== key) throw new GwsEaError('unsafe_secret', 'Google grant changed during read');
    };
    // Check the opened descriptor as well as the path before and after the asynchronous read.
    const text = await readOwnerOnlyFile(file, verify);
    verify(lstatSync(file, { bigint: true }));
    const grant = parseGoogleGrant(parseJson(text, 'Google grant', 'invalid_google_grant'));
    for (const consent of grant.consents) {
      Object.freeze(consent.scopes);
      Object.freeze(consent);
    }
    Object.freeze(grant.consents);
    cached = { file: resolved, key, grant: Object.freeze(grant) };
    return cached.grant;
  } catch (error) {
    cached = undefined;
    if (isErrno(error, 'ENOENT')) return undefined;
    throw error;
  }
}
