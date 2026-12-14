import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, rename, rm, unlink } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import type { PersistentIdentityContext } from './errands.js';

export interface BrowserPaths {
  root: string;
  profileDir: string;
  stagingDir: string;
  artifactsDir: string;
}

/** Browser state lives under one assistant-owned root; personal profiles are never adopted. */
export function browserPaths(root: string): BrowserPaths {
  if (!path.isAbsolute(root) || path.resolve(root) !== root)
    throw new Error('Browser root must be a normalized absolute path');
  const stagingDir = path.join(root, 'staging');
  return {
    root,
    profileDir: path.join(root, 'profile'),
    stagingDir,
    artifactsDir: path.join(stagingDir, 'artifacts'),
  };
}

/** Legacy single-profile layout used before per-context dual-Chrome isolation. */
export function legacyBrowserPaths(root: string): BrowserPaths {
  return browserPaths(root);
}

/** Dedicated root per persistent browser context (`assistant` or `principal`) so Chrome processes never share locks. */
export function profileBrowserPaths(root: string, profile: PersistentIdentityContext): BrowserPaths {
  if (!path.isAbsolute(root) || path.resolve(root) !== root)
    throw new Error('Browser root must be a normalized absolute path');
  const profileRoot = path.join(root, 'profiles', profile);
  const stagingDir = path.join(profileRoot, 'staging');
  return {
    root: profileRoot,
    profileDir: path.join(profileRoot, 'profile'),
    stagingDir,
    artifactsDir: path.join(stagingDir, 'artifacts'),
  };
}

/** Private host-only root for captured confirmation receipts and raw MIME blobs. */
export function browserReceiptsDir(root: string): string {
  if (!path.isAbsolute(root) || path.resolve(root) !== root)
    throw new Error('Browser root must be a normalized absolute path');
  return path.join(root, 'receipts');
}

function assertOwner(stat: { uid: number }): void {
  if (process.getuid !== undefined && stat.uid !== process.getuid())
    throw new Error('Browser path has a different owner');
}

export async function ensurePrivateDirectory(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await lstat(directory);
  assertOwner(stat);
  if (!stat.isDirectory() || stat.isSymbolicLink())
    throw new Error('Browser directory is a symlink or not a directory');
  if ((stat.mode & 0o7777) !== 0o700) await chmod(directory, 0o700);
}

async function makeTreePrivate(directory: string, chromeRootLinks = false): Promise<void> {
  await ensurePrivateDirectory(directory);
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    const stat = await lstat(file);
    assertOwner(stat);
    if (stat.isSymbolicLink()) {
      // Chrome owns process-singleton links and a version sentinel in its profile root (Chrome 155:
      // RunningChromeVersion -> 155.0.8059.85:1). None is traversed, copied, or exposed to agents.
      if (
        chromeRootLinks &&
        ['SingletonLock', 'SingletonCookie', 'SingletonSocket', 'RunningChromeVersion'].includes(entry.name)
      )
        continue;
      throw new Error('Browser private tree contains a symlink');
    }
    if (stat.isDirectory()) await makeTreePrivate(file);
    else if (stat.isFile() && stat.nlink === 1) {
      if ((stat.mode & 0o7777) !== 0o600) await chmod(file, 0o600);
    } else throw new Error('Browser private tree contains an unsafe file');
  }
}

export async function ensureBrowserPaths(paths: BrowserPaths): Promise<void> {
  await ensurePrivateDirectory(paths.root);
  await makeTreePrivate(paths.profileDir, true);
  await makeTreePrivate(paths.stagingDir);
  await ensurePrivateDirectory(paths.artifactsDir);
}

/** Called only after private-tree validation and while the owning Chrome is stopped. */
export async function clearBrowserUploadStaging(paths: BrowserPaths): Promise<void> {
  const directory = path.join(paths.stagingDir, 'uploads');
  let entries: string[];
  try {
    entries = await readdir(directory);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return;
    throw error;
  }
  for (const entry of entries) await rm(path.join(directory, entry), { recursive: true, force: true });
}

/** Atomic and owner-only; refuses, never follows, an existing symlink or hard-linked file. */
export async function writePrivateFile(file: string, data: string | Uint8Array): Promise<void> {
  await ensurePrivateDirectory(path.dirname(file));
  try {
    const existing = await lstat(file);
    assertOwner(existing);
    if (!existing.isFile() || existing.nlink !== 1) throw new Error('Browser file is not a private regular file');
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);
  const handle = await open(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(temporary, file);
    const parent = await open(path.dirname(file), constants.O_RDONLY);
    try {
      await parent.sync();
    } finally {
      await parent.close();
    }
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

export async function readPrivateFile(file: string, maxBytes = 64 * 1024): Promise<string> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    assertOwner(stat);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes)
      throw new Error('Browser file is not a private regular file');
    if ((stat.mode & 0o077) !== 0) throw new Error('Browser file is not owner-only');
    return await handle.readFile('utf8');
  } finally {
    await handle.close();
  }
}

/** Reads an owner-only regular file strictly inside `rootDir` using O_NOFOLLOW + fstat without pre-lstat TOCTOU. */
export async function readConfinedPrivateFile(filePath: string, rootDir: string): Promise<Buffer | undefined> {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedFile = path.resolve(filePath);
  const rel = path.relative(resolvedRoot, resolvedFile);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return undefined;
  /* eslint-disable no-catch-all/no-catch-all -- missing or unreadable confined private file returns undefined */
  try {
    const handle = await open(resolvedFile, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1) return undefined;
      return await handle.readFile();
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
  /* eslint-enable no-catch-all/no-catch-all */
}
