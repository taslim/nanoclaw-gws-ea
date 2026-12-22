import { getDb } from '../../db/connection.js';
import { getMessagingGroup } from '../../db/messaging-groups.js';
import { onHostShutdown, onHostStart } from '../../host-lifecycle.js';
import { retriedWork } from '../../retried-work.js';
import { runInConversationTail } from '../../router.js';
import { getChat, listChats } from './db.js';
import { expireAskingChats, releaseChatMessages, settleChatMessages } from './hold.js';
import { notifyAskingChat } from './join.js';

import { lifecycleTasks } from './lifecycle-tasks.js';

const upkeep = retriedWork('Chat upkeep failed');
const sweep = retriedWork('Chat lifecycle sweep failed');

async function recover(id: string, work: () => Promise<void>): Promise<void> {
  try {
    await work();
    upkeep.over(id);
    // eslint-disable-next-line no-catch-all/no-catch-all -- retry this durable item next sweep without starving its peers.
  } catch (error) {
    upkeep.failed({ id, error }, id);
  }
}
/** Expiry, each chat's upkeep and every registered lifecycle task run in one ordered loop. */
export async function sweepChatLifecycle(): Promise<void> {
  if (!(await getDb().hasTable('gws_ea_chats'))) return;
  await recover('expiry', expireAskingChats);
  for (const chat of await listChats())
    await recover(chat.messaging_group_id, async () => {
      const group = await getMessagingGroup(chat.messaging_group_id);
      if (!group) return;
      await runInConversationTail(
        {
          channelType: group.channel_type,
          instance: group.instance ?? group.channel_type,
          platformId: group.platform_id,
        },
        async () => {
          const current = await getChat(chat.messaging_group_id);
          if (!current) return;
          if (current.state === 'asking') await notifyAskingChat(current);
          const owed = await getDb().get<{ move_source_session_id: string | null; settled_at: string | null }>(
            'SELECT move_source_session_id,settled_at FROM gws_ea_chats WHERE messaging_group_id=?',
            current.messaging_group_id,
          );
          if ((current.state === 'connected' || current.state === 'job') && !owed?.move_source_session_id)
            await releaseChatMessages(current.messaging_group_id);
          if ((current.state === 'declined' || current.state === 'detached') && !owed?.settled_at)
            await settleChatMessages(current.messaging_group_id);
        },
      );
    });
  for (const [id, task] of lifecycleTasks) await recover(id, task);
}
let timer: NodeJS.Timeout | undefined;
let stopped = true;
let running: Promise<void> = Promise.resolve();
function schedule(): void {
  if (stopped) return;
  timer = setTimeout(() => {
    running = sweepChatLifecycle()
      .then(
        () => sweep.over(),
        (error: unknown) => sweep.failed({ error }),
      )
      .finally(schedule);
  }, 60_000);
  timer.unref();
}
onHostStart(async () => {
  stopped = false;
  await sweepChatLifecycle();
  schedule();
});
onHostShutdown(async () => {
  stopped = true;
  clearTimeout(timer);
  await running;
});
