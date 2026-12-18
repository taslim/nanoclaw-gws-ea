import { createMessagingGroup } from '../../../db/index.js';
import type { ResponsePayload } from '../../../response-registry.js';
import { bindVerifiedPrincipalUser } from '../../gws-ea-profile/db.js';
import { upsertUserDm } from '../../permissions/db/user-dms.js';
import { upsertUser } from '../../permissions/db/users.js';

export async function bindDecisionPrincipal(): Promise<void> {
  const at = new Date().toISOString();
  await upsertUser({ id: 'gchat:principal', kind: 'human', display_name: 'Morgan', created_at: at });
  await createMessagingGroup({
    id: 'gchat:dm',
    channel_type: 'gchat',
    instance: 'gchat',
    platform_id: 'dm',
    name: 'Morgan DM',
    is_group: 0,
    unknown_sender_policy: 'strict',
    created_at: at,
  });
  await upsertUserDm({
    user_id: 'gchat:principal',
    channel_type: 'gchat',
    messaging_group_id: 'gchat:dm',
    resolved_at: at,
  });
  await bindVerifiedPrincipalUser('gchat:principal', at);
}

export function decisionReply(questionId: string, value: 'approve' | 'reject'): ResponsePayload {
  return { questionId, value, userId: 'principal', channelType: 'gchat', platformId: 'dm', threadId: null };
}
