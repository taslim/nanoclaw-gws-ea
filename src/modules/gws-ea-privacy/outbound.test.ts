import { afterEach, expect, it, vi } from 'vitest';

import { closeDb, createMessagingGroup, getDb, initTestDb, runMigrations } from '../../db/index.js';
import '../gws-ea-profile/index.js';
import { bindVerifiedPrincipalUser } from '../gws-ea-profile/db.js';
import { upsertUserDm } from '../permissions/db/user-dms.js';
import { upsertUser } from '../permissions/db/users.js';
import { addPrivateValue } from './db.js';
import './index.js';
import { judgeSend } from './outbound.js';

afterEach(closeDb);

it('skips the clearance lookup and private values only for the verified principal DM', async () => {
  await runMigrations(await initTestDb());
  const now = new Date().toISOString();
  const user = 'gchat:principal';
  await upsertUser({ id: user, kind: 'human', display_name: 'Principal', created_at: now });
  await bindVerifiedPrincipalUser(user, now);
  await createMessagingGroup({
    id: 'dm',
    channel_type: 'gchat',
    platform_id: 'principal',
    name: 'DM',
    is_group: 0,
    unknown_sender_policy: 'strict',
    created_at: now,
  });
  await upsertUserDm({ user_id: user, channel_type: 'gchat', messaging_group_id: 'dm', resolved_at: now });
  const phone = '+1 415 555 0134';
  await addPrivateValue({ kind: 'phone', label: 'Mobile', value: phone });
  const send = {
    channelType: 'gchat',
    platformId: 'principal',
    threadId: null,
    instance: undefined,
    kind: 'chat',
    content: JSON.stringify({ text: phone }),
    files: undefined,
  };
  const targets = vi.spyOn(getDb(), 'get');
  const values = vi.spyOn(getDb(), 'all');
  expect(await judgeSend(send)).toEqual({ effect: 'allow' });
  expect(targets.mock.calls.some(([sql]) => /SELECT id FROM messaging_groups/u.test(sql))).toBe(false);
  expect(values).not.toHaveBeenCalled();

  expect(await judgeSend({ ...send, instance: 'other' })).toMatchObject({ effect: 'refuse' });
  expect(values.mock.calls.some(([sql]) => sql.includes('gws_ea_private_values'))).toBe(true);
});
