import fs from 'node:fs';
import path from 'node:path';

import { isErrno } from '../../community-portal/errors.js';
import { readEnvFile } from '../../env.js';
import { readOwnerOnlyJson, writePrivateTextFile } from '../../gws-ea/secrets.js';
import { isRecord } from '../../gws-ea/validation.js';

export const WHATSAPP_DIRECTORY_ENV = 'GWS_EA_WHATSAPP_DIR';

/** LID is the bare WhatsApp person id; the phone JID is an alias, never a second identity. */
export interface WhatsAppPerson {
  readonly lid: string;
  readonly phoneJid?: string;
}

export interface WhatsAppOutage {
  readonly id: string;
  readonly at?: string;
  /** Legacy flag written by the old host-direct Google Chat notice path. */
  readonly notified?: boolean;
}

export interface WhatsAppPrincipalNumberChange {
  readonly at: string;
  readonly verifiedAt: string;
  readonly phoneJid?: string;
}

export interface WhatsAppLink {
  readonly schema_version: 1;
  readonly state: 'linking' | 'connected' | 'needs-relink';
  readonly number?: string;
  readonly principalNumber?: string;
  readonly pairing?: { readonly expiresAt: number; readonly previousState: 'needs-relink' | null };
  readonly binding?: { readonly code: string; readonly expiresAt: number; readonly notified?: boolean };
  readonly profilePending?: boolean;
  readonly outage?: WhatsAppOutage;
  /** Outage id whose recovery note to main is still owed after a re-link opens. */
  readonly reconnectedNoticeId?: string;
  /** Durable record (outside snapshots) that the bound principal's WhatsApp number changed. */
  readonly principalNumberChanged?: WhatsAppPrincipalNumberChange;
  readonly account?: WhatsAppPerson;
  readonly principal?: WhatsAppPerson;
  readonly principalVerifiedAt?: string;
  readonly error?: { readonly message: string; readonly at: string };
}

/** When the active logout happened, falling back to legacy `error.at` for pre-existing link files. */
export function outageAt(link: WhatsAppLink | undefined): string | undefined {
  return link?.outage?.at ?? link?.error?.at;
}

/** True when the bound principal's phone number changed for the current proof epoch. */
export function isWhatsAppPrincipalUnavailable(link: WhatsAppLink | undefined): boolean {
  return (
    link?.principalNumberChanged !== undefined &&
    link.principalVerifiedAt !== undefined &&
    link.principalNumberChanged.verifiedAt === link.principalVerifiedAt
  );
}

export function whatsappDirectory(): string | undefined {
  const configured =
    process.env[WHATSAPP_DIRECTORY_ENV] || readEnvFile([WHATSAPP_DIRECTORY_ENV])[WHATSAPP_DIRECTORY_ENV];
  return configured ? assertWhatsAppDirectory(configured) : undefined;
}

export function assertWhatsAppDirectory(directory: string): string {
  if (
    !path.isAbsolute(directory) ||
    path.basename(directory) !== 'whatsapp' ||
    path.basename(path.dirname(directory)) !== 'secrets'
  ) {
    throw new Error('WhatsApp account state must be an absolute instance secrets/whatsapp directory');
  }
  return directory;
}

/** No symlink or shared directory may contain the account's private SQLite files. */
export function ensureWhatsAppDirectory(directory: string): void {
  assertWhatsAppDirectory(directory);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  for (const entry of [path.dirname(directory), directory]) {
    const info = fs.lstatSync(entry);
    if (
      !info.isDirectory() ||
      info.isSymbolicLink() ||
      (typeof process.getuid === 'function' && info.uid !== process.getuid()) ||
      (info.mode & 0o077) !== 0
    ) {
      throw new Error(`WhatsApp secrets directory must be owner-only and not a symlink: ${entry}`);
    }
  }
}

export function privateDatabaseFile(
  directory: string,
  name: 'auth.sqlite' | 'messages.sqlite' | 'contacts.sqlite',
): string {
  ensureWhatsAppDirectory(directory);
  const file = path.join(directory, name);
  const fd = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW, 0o600);
  try {
    const info = fs.fstatSync(fd);
    if (
      !info.isFile() ||
      (info.mode & 0o077) !== 0 ||
      (typeof process.getuid === 'function' && info.uid !== process.getuid())
    ) {
      throw new Error(`WhatsApp database must be an owner-only regular file: ${file}`);
    }
  } finally {
    fs.closeSync(fd);
  }
  return file;
}

function person(value: unknown): value is WhatsAppPerson {
  return (
    isRecord(value) &&
    typeof value.lid === 'string' &&
    /^\d+$/u.test(value.lid) &&
    (value.phoneJid === undefined ||
      (typeof value.phoneJid === 'string' && /^\d+@s\.whatsapp\.net$/u.test(value.phoneJid)))
  );
}

function isIsoTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

export async function readWhatsAppLink(directory: string): Promise<WhatsAppLink | undefined> {
  assertWhatsAppDirectory(directory);
  let value: unknown;
  try {
    value = await readOwnerOnlyJson(path.join(directory, 'link.json'), 'WhatsApp link', 'invalid_whatsapp_link');
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return undefined;
    throw error;
  }
  if (
    !isRecord(value) ||
    value.schema_version !== 1 ||
    !['linking', 'connected', 'needs-relink'].includes(String(value.state)) ||
    (value.number !== undefined && (typeof value.number !== 'string' || !/^\+[1-9]\d{6,14}$/u.test(value.number))) ||
    (value.principalNumber !== undefined &&
      (typeof value.principalNumber !== 'string' || !/^\+[1-9]\d{6,14}$/u.test(value.principalNumber))) ||
    (value.pairing !== undefined &&
      (!isRecord(value.pairing) ||
        typeof value.pairing.expiresAt !== 'number' ||
        !Number.isFinite(value.pairing.expiresAt) ||
        ![null, 'needs-relink'].includes(value.pairing.previousState as null | 'needs-relink'))) ||
    (value.binding !== undefined &&
      (!isRecord(value.binding) ||
        typeof value.binding.code !== 'string' ||
        !/^[A-Z0-9-]{8,32}$/u.test(value.binding.code) ||
        typeof value.binding.expiresAt !== 'number' ||
        !Number.isFinite(value.binding.expiresAt) ||
        (value.binding.notified !== undefined && typeof value.binding.notified !== 'boolean'))) ||
    (value.profilePending !== undefined && typeof value.profilePending !== 'boolean') ||
    (value.outage !== undefined &&
      (!isRecord(value.outage) ||
        typeof value.outage.id !== 'string' ||
        (value.outage.at !== undefined && !isIsoTimestamp(value.outage.at)) ||
        (value.outage.notified !== undefined && typeof value.outage.notified !== 'boolean'))) ||
    (value.reconnectedNoticeId !== undefined &&
      (typeof value.reconnectedNoticeId !== 'string' || value.reconnectedNoticeId.length === 0)) ||
    (value.principalNumberChanged !== undefined &&
      (!isRecord(value.principalNumberChanged) ||
        !isIsoTimestamp(value.principalNumberChanged.at) ||
        !isIsoTimestamp(value.principalNumberChanged.verifiedAt) ||
        (value.principalNumberChanged.phoneJid !== undefined &&
          (typeof value.principalNumberChanged.phoneJid !== 'string' ||
            !/^\d+@s\.whatsapp\.net$/u.test(value.principalNumberChanged.phoneJid))))) ||
    (value.account !== undefined && !person(value.account)) ||
    (value.principal !== undefined && !person(value.principal)) ||
    (value.principalVerifiedAt !== undefined && !isIsoTimestamp(value.principalVerifiedAt)) ||
    (value.error !== undefined &&
      (!isRecord(value.error) || typeof value.error.message !== 'string' || typeof value.error.at !== 'string'))
  ) {
    throw new Error('Invalid WhatsApp link record');
  }
  return value as unknown as WhatsAppLink;
}

const linkWriteTails = new Map<string, Promise<void>>();

function serializeLinkMutation<T>(directory: string, work: () => Promise<T>): Promise<T> {
  const key = path.resolve(assertWhatsAppDirectory(directory));
  const previous = linkWriteTails.get(key) ?? Promise.resolve();
  const run = previous.then(work);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  linkWriteTails.set(key, tail);
  void tail.finally(() => {
    if (linkWriteTails.get(key) === tail) linkWriteTails.delete(key);
  });
  return run;
}

export async function writeWhatsAppLink(directory: string, link: WhatsAppLink): Promise<void> {
  await serializeLinkMutation(directory, async () => {
    ensureWhatsAppDirectory(directory);
    await writePrivateTextFile(path.join(directory, 'link.json'), JSON.stringify(link));
  });
}

/** Atomically serializes a read-modify-write of link.json within this process. Returning current or undefined is a no-op. */
export async function updateWhatsAppLink(
  directory: string,
  update: (current: WhatsAppLink | undefined) => WhatsAppLink | undefined,
): Promise<WhatsAppLink | undefined> {
  return await serializeLinkMutation(directory, async () => {
    const current = await readWhatsAppLink(directory);
    const next = update(current);
    if (next === undefined || next === current) return current;
    ensureWhatsAppDirectory(directory);
    await writePrivateTextFile(path.join(directory, 'link.json'), JSON.stringify(next));
    return next;
  });
}

export async function removeWhatsAppLink(directory: string): Promise<void> {
  await serializeLinkMutation(directory, async () => {
    await fs.promises.rm(path.join(directory, 'link.json'), { force: true });
  });
}
