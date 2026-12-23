import { createHash } from 'node:crypto';
import { resolveGroupTimezone } from '../../container-config.js';
import { getDb } from '../../db/connection.js';
import { getMessagingGroup } from '../../db/messaging-groups.js';
import { withExistingMailboxSession, writeSessionMessage } from '../../session-manager.js';
import { formatLocalStamp } from '../../timezone.js';
import type { MessagingGroup, Session } from '../../types.js';
import { untrustedLine } from '../gws-ea-inbox/untrusted.js';
import { previouslyContactedAddresses } from '../gws-ea-inbox/thread-map.js';
import { isDuplicateNote } from '../gws-ea-profile/main-note.js';
import { getChat } from './db.js';
import { chatMatterIds, getChatCalendar } from './handoffs.js';
import { listChatMembers, type ChatMember } from './roster.js';

/** Non-principal members whose verified email or linked person email already exchanged mail with the assistant. */
async function membersMetByEmail(members: readonly ChatMember[]): Promise<Set<string>> {
  const db = getDb();
  if (!(await db.hasTable('gws_ea_thread_addresses')) || !(await db.hasTable('gws_ea_thread_messages'))) {
    return new Set();
  }
  const byMember = new Map<string, string[]>();
  const personIds: string[] = [];
  for (const member of members) {
    if (member.is_principal === 1) continue;
    const emails: string[] = [];
    if (member.email !== null) emails.push(member.email.toLowerCase());
    if (member.person_id !== null) personIds.push(member.person_id);
    byMember.set(member.member_key, emails);
  }
  if (personIds.length > 0 && (await db.hasTable('gws_ea_people_identities'))) {
    const uniqueIds = [...new Set(personIds)];
    const rows = await db.all<{ person_id: string; handle: string }>(
      `SELECT person_id, handle FROM gws_ea_people_identities
        WHERE person_id IN (${uniqueIds.map(() => '?').join(',')}) AND handle LIKE 'email:%'`,
      ...uniqueIds,
    );
    const emailsByPerson = new Map<string, string[]>();
    for (const row of rows) {
      const address = row.handle.slice('email:'.length).toLowerCase();
      const list = emailsByPerson.get(row.person_id) ?? [];
      list.push(address);
      emailsByPerson.set(row.person_id, list);
    }
    for (const member of members) {
      if (member.is_principal === 1 || member.person_id === null) continue;
      const extra = emailsByPerson.get(member.person_id);
      if (extra) byMember.get(member.member_key)?.push(...extra);
    }
  }
  const allEmails = [...new Set([...byMember.values()].flat())];
  if (allEmails.length === 0) return new Set();
  const contacted = new Set(await previouslyContactedAddresses(allEmails));
  const met = new Set<string>();
  for (const [key, emails] of byMember) {
    if (emails.some((address) => contacted.has(address))) met.add(key);
  }
  return met;
}

/**
 * When the assistant's first message reached this chat. The mailboxes outlive the agent's transcript, and the
 * first date never changes, so a chat is told once.
 */
async function firstWroteAt(group: MessagingGroup): Promise<string | undefined> {
  const sessions = await getDb().all<Session>('SELECT * FROM sessions WHERE messaging_group_id = ?', group.id);
  let first: string | undefined;
  for (const session of sessions) {
    const written = await withExistingMailboxSession(session.agent_group_id, session.id, (mailbox) => {
      const delivered = mailbox.getDeliveredIds('delivered');
      return mailbox
        .getOutboundRecords('1970-01-01T00:00:00.000Z')
        .find(
          (row) =>
            delivered.has(row.id) &&
            (row.kind === 'chat' || row.kind === 'chat-sdk') &&
            row.channelType === group.channel_type &&
            row.platformId === group.platform_id &&
            (JSON.parse(row.content) as { operation?: unknown }).operation !== 'reaction',
        )?.timestamp;
    });
    if (written !== undefined && (first === undefined || written < first)) first = written;
  }
  return first;
}

/**
 * Current chat facts, with exactly one field from a resolved person: their level. Main's handoffs stay out:
 * each arrives once as its own dated message, and one repeated here would read as a new instruction.
 */
export async function renderChatContext(chatId: string): Promise<string> {
  const chat = await getChat(chatId);
  const group = await getMessagingGroup(chatId);
  if (!chat || !group) throw new Error('The chat does not exist.');
  const members = await listChatMembers(chatId);
  const metByEmail = await membersMetByEmail(members);
  const calendar = await getChatCalendar(chatId);
  const wroteAt = await firstWroteAt(group);
  const personIds = [...new Set(members.flatMap((member) => (member.person_id === null ? [] : [member.person_id])))];
  const levels = new Map(
    personIds.length === 0
      ? []
      : (
          await getDb().all<{ id: string; level: string }>(
            `SELECT id,level FROM gws_ea_people WHERE id IN (${personIds.map(() => '?').join(',')})`,
            ...personIds,
          )
        ).map((person) => [person.id, person.level]),
  );
  const lines = [
    `You are working in chat ${chatId}. Principal present: ${chat.principal_present === 1}.`,
    untrustedLine(group.name ?? 'Unnamed chat', 500, 'chat name'),
    `Booking calendar: ${calendar === null ? 'not set' : 'set'}.`,
  ];
  if (wroteAt !== undefined) {
    const timezone = await resolveGroupTimezone(chat.serving_agent_group_id);
    lines.push(
      `You have written in this chat before, first on ${formatLocalStamp(new Date(wroteAt), timezone).slice(0, 10)}.`,
    );
  }
  for (const member of members) {
    const level = member.person_id === null ? undefined : levels.get(member.person_id);
    const metNote = metByEmail.has(member.member_key) ? '; met before by email: true' : '';
    lines.push(
      `Member ${member.member_key}; verified principal: ${member.is_principal === 1}; level: ${level ?? 'unknown'}${metNote}.`,
      untrustedLine(member.name ?? 'Unnamed member', 500, 'chat member name'),
    );
  }
  lines.push("A message's sender_id and mentions name these member keys; `you` is you.");
  const matters = await chatMatterIds(chatId);
  lines.push(
    `Open matter keys: ${matters.length === 0 ? 'none' : matters.join(', ')}. Use a key with tell_main when more than one is open.`,
  );
  return lines.join('\n');
}
function withoutUntrustedWrapperNonces(text: string): string {
  return text.replace(/^(<<<(?:END_)?EXTERNAL_UNTRUSTED_CONTENT) id="[0-9a-f]+"(>>>)$/gmu, '$1$2');
}

const contextTails = new Map<string, Promise<void>>();

/**
 * Written without a wake, and only when the facts differ from the last ones
 * this session was told; facts that change back get a new version, so the
 * newest context row is always current. Writes for one session run in order,
 * and one repeated after a stop between the row and its record lands once.
 */
export async function writeChatContext(session: Session): Promise<void> {
  await inContextOrder(session, () => writeCurrentChatContext(session));
}

/**
 * For a session whose agent lost what it was told: the current facts again, changed or not. The version stays,
 * since a repeated one would be taken for a row already written.
 */
export async function rewriteChatContext(session: Session): Promise<void> {
  await inContextOrder(session, async () => {
    await getDb().run("UPDATE gws_ea_chat_contexts SET fingerprint='' WHERE session_id=?", session.id);
    await writeCurrentChatContext(session);
  });
}

async function inContextOrder(session: Session, work: () => Promise<void>): Promise<void> {
  const previous = contextTails.get(session.id) ?? Promise.resolve();
  const result = previous.then(work);
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  contextTails.set(session.id, tail);
  try {
    await result;
  } finally {
    if (contextTails.get(session.id) === tail) contextTails.delete(session.id);
  }
}

async function writeCurrentChatContext(session: Session): Promise<void> {
  const id = session.messaging_group_id;
  if (id === null) return;
  const chat = await getChat(id);
  if (!chat || chat.serving_agent_group_id !== session.agent_group_id) return;
  const text = await renderChatContext(id);
  const fingerprint = createHash('sha256').update(withoutUntrustedWrapperNonces(text)).digest('hex');
  const told = await getDb().get<{ fingerprint: string; version: number }>(
    'SELECT fingerprint,version FROM gws_ea_chat_contexts WHERE session_id = ?',
    session.id,
  );
  if (told?.fingerprint === fingerprint) return;
  const version = (told?.version ?? 0) + 1;
  const writtenAt = new Date().toISOString();
  try {
    await writeSessionMessage(session.agent_group_id, session.id, {
      id: `chat-context-${version}-${fingerprint}`,
      kind: 'chat',
      timestamp: writtenAt,
      content: JSON.stringify({ sender: 'system', text }),
      trigger: false,
    });
  } catch (error) {
    if (!isDuplicateNote(error)) throw error;
  }
  await getDb().run(
    `INSERT INTO gws_ea_chat_contexts (session_id,fingerprint,version,written_at) VALUES (?,?,?,?)
     ON CONFLICT(session_id) DO UPDATE SET fingerprint=excluded.fingerprint,version=excluded.version,written_at=excluded.written_at`,
    session.id,
    fingerprint,
    version,
    writtenAt,
  );
}
