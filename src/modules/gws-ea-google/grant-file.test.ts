import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readGoogleGrantFile } from './grant-file.js';

const ROOT = '/tmp/nanoclaw-gws-ea-google-test';
const FILE = path.join(ROOT, 'secrets', 'google-grant.json');
const GRANT = {
  schema_version: 3,
  account: 'juno@example.test',
  sub: '104857395723948572901',
  client_id: 'client.apps.googleusercontent.com',
  client_secret: 'GOCSPX-client-secret',
  consents: [{ refresh_token: '1//refresh-token', scopes: ['openid'] }],
  granted_at: '2026-09-30T10:00:00.000Z',
};

beforeEach(() => {
  fs.rmSync(ROOT, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(FILE), { recursive: true, mode: 0o700 });
});

afterEach(() => fs.rmSync(ROOT, { recursive: true, force: true }));

describe("the host's reading of the grant file", () => {
  it('reads an owner-only grant', async () => {
    fs.writeFileSync(FILE, JSON.stringify(GRANT), { mode: 0o600 });
    await expect(readGoogleGrantFile(FILE)).resolves.toEqual(GRANT);
  });

  it('reuses a read-only snapshot for exactly one unchanged file', async () => {
    fs.writeFileSync(FILE, JSON.stringify(GRANT), { mode: 0o600 });
    const first = await readGoogleGrantFile(FILE);
    expect(await readGoogleGrantFile(FILE)).toBe(first);
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first?.consents)).toBe(true);
    expect(Object.isFrozen(first?.consents[0])).toBe(true);
    expect(Object.isFrozen(first?.consents[0].scopes)).toBe(true);
    const next = { ...GRANT, account: 'nova@example.test' };
    fs.writeFileSync(FILE, JSON.stringify(next));
    await expect(readGoogleGrantFile(FILE)).resolves.toEqual(next);
    fs.writeFileSync(FILE + '.next', JSON.stringify(GRANT), { mode: 0o600 });
    fs.renameSync(FILE + '.next', FILE);
    await expect(readGoogleGrantFile(FILE)).resolves.toEqual(GRANT);
    fs.unlinkSync(FILE);
    await expect(readGoogleGrantFile(FILE)).resolves.toBeUndefined();
  });

  it.each(['group read', 'read only', 'symlink', 'hardlink', 'directory', 'owner'])(
    'invalidates a warm grant on %s drift and refuses it repeatedly',
    async (change) => {
      fs.writeFileSync(FILE, JSON.stringify(GRANT), { mode: 0o600 });
      await readGoogleGrantFile(FILE);
      if (change === 'group read') fs.chmodSync(FILE, 0o644);
      if (change === 'read only') fs.chmodSync(FILE, 0o400);
      if (change === 'hardlink') fs.linkSync(FILE, FILE + '.old');
      if (change === 'symlink' || change === 'directory') {
        fs.renameSync(FILE, FILE + '.old');
        if (change === 'symlink') fs.symlinkSync(FILE + '.old', FILE);
        else fs.mkdirSync(FILE);
      }
      if (change === 'owner' && process.getuid) vi.spyOn(process, 'getuid').mockReturnValue(process.getuid() + 1);
      try {
        for (let attempt = 0; attempt < 2; attempt++)
          await expect(readGoogleGrantFile(FILE)).rejects.toMatchObject({
            code:
              change === 'owner'
                ? 'unsafe_owner'
                : ['read only', 'group read'].includes(change)
                  ? 'unsafe_mode'
                  : 'unsafe_secret',
          });
      } finally {
        vi.restoreAllMocks();
      }
    },
  );

  it('refuses an in-flight grant replaced by another valid grant and reads the replacement next time', async () => {
    const replacement = { ...GRANT, account: 'nova@example.test' };
    fs.writeFileSync(FILE, JSON.stringify(GRANT), { mode: 0o600 });
    fs.writeFileSync(FILE + '.next', JSON.stringify(replacement), { mode: 0o600 });
    const pending = readGoogleGrantFile(FILE);
    fs.renameSync(FILE + '.next', FILE);
    await expect(pending).rejects.toMatchObject({ code: 'unsafe_secret' });
    await expect(readGoogleGrantFile(FILE)).resolves.toEqual(replacement);
  });

  it('does not publish an in-flight read after replacement or reuse a malformed grant', async () => {
    fs.writeFileSync(FILE, JSON.stringify(GRANT), { mode: 0o600 });
    const old = readGoogleGrantFile(FILE);
    fs.writeFileSync(FILE + '.next', '{', { mode: 0o600 });
    fs.renameSync(FILE + '.next', FILE);
    await expect(old).rejects.toBeInstanceOf(Error);
    await expect(readGoogleGrantFile(FILE)).rejects.toMatchObject({ code: 'invalid_google_grant' });
    fs.writeFileSync(FILE, JSON.stringify(GRANT));
    await expect(readGoogleGrantFile(FILE)).resolves.toEqual(GRANT);
  });

  it('has nothing before the assistant signs in', async () => {
    await expect(readGoogleGrantFile(FILE)).resolves.toBeUndefined();
  });

  it('reads the grant only as an owner-only secret: refuses one another user could read', async () => {
    fs.writeFileSync(FILE, JSON.stringify(GRANT), { mode: 0o644 });
    fs.chmodSync(FILE, 0o644);
    await expect(readGoogleGrantFile(FILE)).rejects.toMatchObject({ code: 'unsafe_mode' });
  });
});
