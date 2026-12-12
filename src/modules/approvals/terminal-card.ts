import { approvalHistory } from '../../channels/ask-question.js';
import type { ChannelDeliveryAdapter } from '../../delivery.js';
import { log } from '../../log.js';
import type { PendingApproval } from '../../types.js';
import { recordRequestOutcome } from './request-context.js';

/** Return whether the channel accepted the edit, so callers can deliver essential instructions separately. */
export async function editApprovalCard(
  adapter: ChannelDeliveryAdapter | null,
  row: PendingApproval,
  resolution: string,
  options: { threadId?: string | null; recordOutcome?: boolean; privateDetails?: string } = {},
): Promise<boolean> {
  if (!adapter || !row.platform_message_id || !row.channel_type || !row.platform_id) return false;
  const threadId = options.threadId ?? null;
  if (options.recordOutcome !== false) {
    await recordRequestOutcome(
      { channelType: row.channel_type, platformId: row.platform_id, instance: row.instance, threadId },
      { id: row.approval_id, about: row.action, title: row.title, outcome: resolution },
    );
  }
  try {
    const history = approvalHistory(row);
    const { title } = history;
    const question = options.privateDetails ?? history.question;
    await adapter.deliver(
      row.channel_type,
      row.platform_id,
      threadId,
      'chat-sdk',
      JSON.stringify({
        questionId: row.approval_id,
        operation: 'edit',
        messageId: row.platform_message_id,
        text: [title, question, resolution].filter(Boolean).join('\n\n'),
        terminalCard: { title, question, resolution },
      }),
      undefined,
      row.instance ?? row.channel_type,
    );
    return true;
    // eslint-disable-next-line no-catch-all/no-catch-all -- the durable resolution stands even if its card cannot be edited
  } catch (err) {
    log.error('Failed to edit terminal approval card', { approvalId: row.approval_id, err });
    return false;
  }
}
