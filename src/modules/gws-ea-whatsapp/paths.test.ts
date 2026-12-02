import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { readWhatsAppLink, removeWhatsAppLink, updateWhatsAppLink, writeWhatsAppLink } from './paths.js';

let root: string;
let directory: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wa-paths-')));
  const secrets = path.join(root, 'secrets');
  fs.mkdirSync(secrets, { mode: 0o700 });
  directory = path.join(secrets, 'whatsapp');
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('serialized WhatsApp link mutations', () => {
  it('serializes concurrent read-modify-write updates without losing fields', async () => {
    await writeWhatsAppLink(directory, {
      schema_version: 1,
      state: 'connected',
      number: '+15550000000',
      principalNumber: '+15551112222',
      principal: { lid: '12000', phoneJid: '15551112222@s.whatsapp.net' },
      principalVerifiedAt: '2026-11-20T00:00:00.000Z',
      reconnectedNoticeId: 'old-outage',
    });

    await Promise.all([
      updateWhatsAppLink(directory, (current) => {
        if (!current) return current;
        const { reconnectedNoticeId: _cleared, ...rest } = current;
        return rest;
      }),
      updateWhatsAppLink(directory, (current) =>
        current
          ? {
              ...current,
              state: 'needs-relink',
              outage: { id: 'outage-1', at: '2026-11-26T10:00:00.000Z' },
              error: { message: 'WhatsApp was logged out', at: '2026-11-26T10:00:00.000Z' },
            }
          : current,
      ),
      updateWhatsAppLink(directory, (current) =>
        current
          ? {
              ...current,
              principalNumberChanged: {
                at: '2026-11-26T10:00:01.000Z',
                verifiedAt: '2026-11-20T00:00:00.000Z',
                phoneJid: '15559998888@s.whatsapp.net',
              },
            }
          : current,
      ),
    ]);

    const final = await readWhatsAppLink(directory);
    expect(final?.reconnectedNoticeId).toBeUndefined();
    expect(final?.state).toBe('needs-relink');
    expect(final?.outage).toEqual({ id: 'outage-1', at: '2026-11-26T10:00:00.000Z' });
    expect(final?.principalNumberChanged).toEqual({
      at: '2026-11-26T10:00:01.000Z',
      verifiedAt: '2026-11-20T00:00:00.000Z',
      phoneJid: '15559998888@s.whatsapp.net',
    });
  });

  it('skips disk writes on no-op returns and never deletes link.json when undefined is returned', async () => {
    await writeWhatsAppLink(directory, { schema_version: 1, state: 'connected', number: '+15550000000' });
    const file = path.join(directory, 'link.json');
    const beforeInode = fs.statSync(file).ino;

    const same = await updateWhatsAppLink(directory, (current) => current);
    const noop = await updateWhatsAppLink(directory, () => undefined);

    expect(same?.state).toBe('connected');
    expect(noop?.state).toBe('connected');
    expect(fs.statSync(file).ino).toBe(beforeInode);
    expect((await readWhatsAppLink(directory))?.state).toBe('connected');
  });

  it('does not poison the per-directory queue when an updater throws', async () => {
    await writeWhatsAppLink(directory, { schema_version: 1, state: 'connected', number: '+15550000000' });

    const failing = updateWhatsAppLink(directory, () => {
      throw new Error('simulated validation error');
    });
    const next = updateWhatsAppLink(directory, (current) => (current ? { ...current, profilePending: true } : current));

    await expect(failing).rejects.toThrow('simulated validation error');
    expect((await next)?.profilePending).toBe(true);
    expect((await readWhatsAppLink(directory))?.profilePending).toBe(true);
  });

  it('serializes removeWhatsAppLink behind queued updates', async () => {
    await writeWhatsAppLink(directory, { schema_version: 1, state: 'connected', number: '+15550000000' });

    const [updated] = await Promise.all([
      updateWhatsAppLink(directory, (current) => (current ? { ...current, profilePending: true } : current)),
      removeWhatsAppLink(directory),
    ]);

    expect(updated?.profilePending).toBe(true);
    expect(await readWhatsAppLink(directory)).toBeUndefined();
    expect(fs.existsSync(path.join(directory, 'link.json'))).toBe(false);
  });
});
