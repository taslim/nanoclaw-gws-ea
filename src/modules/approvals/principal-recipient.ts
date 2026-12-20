import { getMessagingGroup } from '../../db/messaging-groups.js';
import type { PendingApproval } from '../../types.js';
import { isVerifiedPrincipalUser } from '../gws-ea-profile/db.js';
import { getUserDm } from '../permissions/db/user-dms.js';

/** Whether the card still sits in a direct message of someone who is the principal now. */
export async function reachesPrincipal(approval: PendingApproval): Promise<boolean> {
  const { approver_user_id: userId, channel_type: channel } = approval;
  if (!userId || !channel || !(await isVerifiedPrincipalUser(userId))) return false;
  const dm = await getUserDm(userId, channel);
  const group = dm && (await getMessagingGroup(dm.messaging_group_id));
  return (
    !!group &&
    !group.is_group &&
    !group.detached_at &&
    group.channel_type === channel &&
    group.platform_id === approval.platform_id &&
    group.instance === approval.instance
  );
}
