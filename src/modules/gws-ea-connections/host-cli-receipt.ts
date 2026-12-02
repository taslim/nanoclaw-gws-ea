/**
 * What an operator install of a host-run app records, and the check each host makes before it spawns that app. The
 * receipt pins every file the child can load: the CLI's dependencies and undici run in it too, beside its credentials,
 * so anything changed anywhere in the installation since install refuses the spawn.
 */
import { createHash, randomBytes } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, open, readdir, readFile, readlink, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';

import { isRecord } from '../../gws-ea/validation.js';
import type { CatalogTransport } from './catalog.js';

export type HostCliTransport = Extract<CatalogTransport, { readonly kind: 'host_cli' }>;

export const HOST_CLI_RECEIPT_FILE = 'receipt.json';
const RECEIPT_SCHEMA_VERSION = 2;
const RECEIPT_MAX_BYTES = 16 * 1024;
const SHA256 = /^[a-f0-9]{64}$/u;
/** Every spawn verifies the whole installation, so its files are read in parallel to keep that well under a second. */
const DIGEST_CONCURRENCY = 16;

export interface HostCliReceipt {
  readonly schemaVersion: typeof RECEIPT_SCHEMA_VERSION;
  readonly package: string;
  readonly version: string;
  readonly entryFile: string;
  /** One digest over every path in the installation but the receipt: each file's bytes and each link's target. */
  readonly tree: string;
  /** Where `undici` resolves from the entry file: `LINK_HTTP_PROXY` loads it and the CLI does not declare it. */
  readonly undici: string;
}

export class HostCliInstallError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HostCliInstallError';
  }
}

function invalid(message: string): never {
  throw new HostCliInstallError(message);
}

function ownedByUs(uid: number): boolean {
  return typeof process.getuid !== 'function' || uid === process.getuid();
}

function onlyOwnerWrites(info: Stats): boolean {
  return ownedByUs(info.uid) && (info.mode & 0o022) === 0;
}

function inside(root: string, file: string): boolean {
  return file.startsWith(`${root}${path.sep}`);
}

async function physicalInstallation(installationDir: string): Promise<void> {
  if (!path.isAbsolute(installationDir)) invalid('The installation location must be absolute');
  const info = await lstat(installationDir);
  if (!info.isDirectory() || !onlyOwnerWrites(info) || (await realpath(installationDir)) !== installationDir) {
    invalid('The installation must be a physical canonical directory only its owner can change');
  }
}

/** Hashes through a no-follow descriptor, so the bytes checked are the file named, never a link's target. */
async function ownedFileDigest(file: string): Promise<string> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || !onlyOwnerWrites(info)) {
      invalid('An installed file is not a regular file only its owner can change');
    }
    return createHash('sha256')
      .update(await handle.readFile())
      .digest('hex');
  } finally {
    await handle.close();
  }
}

type TreeEntry = [kind: 'directory' | 'file' | 'link', relative: string, detail: string];

/**
 * Walks without following links: a link must land inside the installation, where its target is walked in its own
 * right, so nothing outside can feed the child. Paths are sorted before hashing, so the digest is the tree's alone.
 */
async function installationDigest(installationDir: string): Promise<string> {
  const entries: TreeEntry[] = [];
  const files: { readonly entry: TreeEntry; readonly file: string }[] = [];
  const visit = async (directory: string, relative: string): Promise<void> => {
    const names = await readdir(directory);
    await Promise.all(
      names.map(async (name) => {
        if (relative === '' && name === HOST_CLI_RECEIPT_FILE) return;
        const file = path.join(directory, name);
        const rel = relative === '' ? name : `${relative}/${name}`;
        const info = await lstat(file);
        if (info.isSymbolicLink()) {
          if (!inside(installationDir, await realpath(file)))
            invalid('An installed link points outside the installation');
          entries.push(['link', rel, await readlink(file)]);
        } else if (info.isDirectory()) {
          if (!onlyOwnerWrites(info)) invalid('An installed directory is not one only its owner can change');
          entries.push(['directory', rel, '']);
          await visit(file, rel);
        } else {
          const entry: TreeEntry = ['file', rel, ''];
          entries.push(entry);
          files.push({ entry, file });
        }
      }),
    );
  };
  await visit(installationDir, '');
  await Promise.all(
    Array.from({ length: DIGEST_CONCURRENCY }, async () => {
      for (let job = files.pop(); job; job = files.pop()) job.entry[2] = await ownedFileDigest(job.file);
    }),
  );
  entries.sort(([, left], [, right]) => (left < right ? -1 : left > right ? 1 : 0));
  const hash = createHash('sha256');
  for (const entry of entries) hash.update(`${JSON.stringify(entry)}\n`);
  return hash.digest('hex');
}

async function resolveUndici(installationDir: string, entryFile: string): Promise<string> {
  let resolved: string;
  try {
    resolved = await realpath(createRequire(entryFile).resolve('undici'));
    /* eslint-disable-next-line no-catch-all/no-catch-all -- any failure to resolve is the missing dependency being checked */
  } catch {
    return invalid('undici does not resolve from the installed entry file');
  }
  if (!inside(installationDir, resolved)) invalid('undici resolves outside the installation');
  return resolved;
}

async function binEntry(installationDir: string, transport: HostCliTransport): Promise<string> {
  const packageDir = await realpath(path.join(installationDir, 'node_modules', transport.package));
  if (!inside(installationDir, packageDir)) invalid('The installed package lies outside the installation');
  const manifest: unknown = JSON.parse(await readFile(path.join(packageDir, 'package.json'), 'utf8'));
  if (!isRecord(manifest) || manifest.name !== transport.package || manifest.version !== transport.version) {
    invalid('The installed package is not the pinned version');
  }
  const bin =
    typeof manifest.bin === 'string' ? manifest.bin : isRecord(manifest.bin) ? manifest.bin[transport.bin] : null;
  if (typeof bin !== 'string' || path.isAbsolute(bin)) invalid('The installed package names no such command');
  const entryFile = await realpath(path.resolve(packageDir, bin));
  if (!inside(installationDir, entryFile)) invalid('The command lies outside the installation');
  return entryFile;
}

/** Run after a frozen-lockfile install: records the installation each host will spawn this pinned version from. */
export async function recordHostCliReceipt(
  installationDir: string,
  transport: HostCliTransport,
): Promise<HostCliReceipt> {
  await physicalInstallation(installationDir);
  const entryFile = await binEntry(installationDir, transport);
  const receipt: HostCliReceipt = {
    schemaVersion: RECEIPT_SCHEMA_VERSION,
    package: transport.package,
    version: transport.version,
    entryFile,
    undici: await resolveUndici(installationDir, entryFile),
    tree: await installationDigest(installationDir),
  };
  const target = path.join(installationDir, HOST_CLI_RECEIPT_FILE);
  // Staged beside the installation, not in it, so a spawn verifying meanwhile never walks a half-written receipt.
  const staged = path.join(
    path.dirname(installationDir),
    `.${path.basename(installationDir)}.${HOST_CLI_RECEIPT_FILE}.${randomBytes(6).toString('hex')}.tmp`,
  );
  try {
    await writeFile(staged, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    await rename(staged, target);
  } finally {
    await rm(staged, { force: true });
  }
  return receipt;
}

function parseReceipt(value: unknown, installationDir: string): HostCliReceipt {
  // A receipt from another release may cover less than this one checks, so only a reinstall replaces it.
  if (isRecord(value) && value.schemaVersion !== RECEIPT_SCHEMA_VERSION) {
    invalid('The install receipt was recorded by another release');
  }
  if (
    !isRecord(value) ||
    typeof value.package !== 'string' ||
    typeof value.version !== 'string' ||
    typeof value.entryFile !== 'string' ||
    typeof value.tree !== 'string' ||
    typeof value.undici !== 'string' ||
    !SHA256.test(value.tree) ||
    !inside(installationDir, value.entryFile) ||
    !inside(installationDir, value.undici)
  ) {
    invalid('The install receipt is malformed');
  }
  return {
    schemaVersion: RECEIPT_SCHEMA_VERSION,
    package: value.package,
    version: value.version,
    entryFile: value.entryFile,
    tree: value.tree,
    undici: value.undici,
  };
}

async function readReceipt(installationDir: string): Promise<HostCliReceipt> {
  const handle = await open(
    path.join(installationDir, HOST_CLI_RECEIPT_FILE),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > RECEIPT_MAX_BYTES || !onlyOwnerWrites(info)) {
      invalid('The install receipt is not a bounded file only its owner can change');
    }
    return parseReceipt(JSON.parse(await handle.readFile('utf8')), installationDir);
  } finally {
    await handle.close();
  }
}

/**
 * Before every spawn, read afresh rather than cached: the pinned version's receipt, every file and link in its
 * installation, and where its undici resolves all still hold.
 */
export async function verifyHostCliReceipt(
  installationDir: string,
  transport: HostCliTransport,
): Promise<{ readonly entryFile: string }> {
  try {
    await physicalInstallation(installationDir);
    const receipt = await readReceipt(installationDir);
    if (receipt.package !== transport.package || receipt.version !== transport.version) {
      invalid('The install receipt is for another version');
    }
    if ((await realpath(receipt.entryFile)) !== receipt.entryFile) invalid('The entry file path is not canonical');
    if ((await installationDigest(installationDir)) !== receipt.tree) {
      invalid('The installation changed since install');
    }
    if ((await resolveUndici(installationDir, receipt.entryFile)) !== receipt.undici) {
      invalid('undici resolves elsewhere than at install');
    }
    return { entryFile: receipt.entryFile };
  } catch (error) {
    if (error instanceof HostCliInstallError) throw error;
    throw new HostCliInstallError(error instanceof Error ? error.message : 'The installation is unreadable');
  }
}
