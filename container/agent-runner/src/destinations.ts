/**
 * Destination map — lives in inbound.db's `destinations` table.
 *
 * The host writes this table before every container wake AND on demand
 * (e.g. when a new child agent is created mid-session). The container
 * queries the table live on every lookup, so admin changes take effect
 * immediately — no restart required.
 *
 * This table is BOTH the routing map and the container-visible ACL.
 * The host re-validates on the delivery side against the central DB,
 * so even if this table is stale the host's enforcement is authoritative.
 */
import { getAgentMailbox } from './mailbox/index.js';
import type { Destination } from './mailbox/types.js';

export interface DestinationEntry {
  name: string;
  displayName: string;
  type: 'channel' | 'agent';
  channelType?: string;
  platformId?: string;
  agentGroupId?: string;
  sessionMode?: 'agent-shared' | 'per-thread';
}

export type SessionMode = { kind: 'chat' } | { kind: 'task'; taskId: string };

/** The capability that holds `send_message` (mcp-tools/core.ts). */
export const REPLY_CAPABILITY = 'reply';

/** The capability that holds `email_send`, its agent's only way to send: the host refuses a `<message>` block from it. */
export const EMAIL_SEND_CAPABILITY = 'gws-ea-email-external';

/** Every chat agent is told it, whatever its capabilities: bare text is treated as a reply that missed its block. */
const QUIET_ENDING =
  'When a turn has nothing to send, end it with only `<internal>…</internal>`: text outside every block reads as a reply that was never sent.';

function destinationEntry(destination: Destination): DestinationEntry {
  return {
    name: destination.name,
    displayName: destination.displayName ?? destination.name,
    type: destination.type,
    channelType: destination.channelType ?? undefined,
    platformId: destination.platformId ?? undefined,
    agentGroupId: destination.agentGroupId ?? undefined,
    sessionMode: destination.sessionMode ?? 'agent-shared',
  };
}

export function getAllDestinations(): DestinationEntry[] {
  return getAgentMailbox().operations.getDestinations().map(destinationEntry);
}

export function findByName(name: string): DestinationEntry | undefined {
  const destination = getAgentMailbox().operations.findDestinationByName(name);
  return destination && destinationEntry(destination);
}

export function findByRouting(
  channelType: string | null | undefined,
  platformId: string | null | undefined,
): DestinationEntry | undefined {
  if (!channelType || !platformId) return undefined;
  const destination = getAgentMailbox().operations.findDestinationByRouting(channelType, platformId);
  return destination && destinationEntry(destination);
}

/**
 * Generate the system-prompt addendum: agent identity + destination map.
 *
 * Identity is injected here (not in the shared CLAUDE.md) because it's
 * per-agent-group and changes when the operator renames an agent, while
 * the shared base is identical across all agents. The delivery wording
 * follows `capabilities`: only an agent holding `reply` has `send_message`,
 * so only it is taught the tool and the pacing that rests on it, and an agent
 * that sends with `email_send` is never asked for a `<message>` block.
 */
export function buildSystemPromptAddendum(
  assistantName: string | undefined,
  mode: SessionMode,
  capabilities: ReadonlySet<string>,
): string {
  const sections: string[] = [];

  if (assistantName) {
    sections.push(
      [
        '# You are ' + assistantName,
        '',
        `Your name is **${assistantName}**. Use it when the channel asks who you are and when introducing yourself. Sign only where your guidance asks for it.`,
      ].join('\n'),
    );
  }

  sections.push(buildDestinationsSection(mode, capabilities));
  if (mode.kind === 'chat') sections.push(buildReadingSection(capabilities));

  return sections.join('\n\n');
}

/**
 * What the inbound blocks are. Chat only: task runs have no messaging group, so they
 * never receive echo or history rows. The tags are the ones formatter.ts emits
 * for a chat turn; keep the two in step.
 */
function buildReadingSection(capabilities: ReadonlySet<string>): string {
  const answering = capabilities.has(EMAIL_SEND_CAPABILITY)
    ? 'Answer it as a turn here, through your tools.'
    : 'Answer it as a turn here: address a `<message>` block to whoever should hear, and when there is nothing to say, end the turn without a block.';
  return [
    '## Reading messages',
    '',
    'Chat turns can include:',
    '',
    "- `<message>` — the message you are answering. `<dm-history>` and `<channel-history>` are this thread's own earlier timeline.",
    '- Any other tagged block carries an `about` attribute that says what it holds.',
    '- `<cross-session-context>` — a copy of something from elsewhere in this conversation: another thread, or a message you or a scheduled task posted here. Its `from` says where; `sender="you"` marks your own. If you can\'t tell whether the current message refers to it or to this thread, ask.',
    '- `<task>` — a scheduled task you set to come back to this conversation, carrying the instructions you wrote then. ' +
      answering,
  ].join('\n');
}

function buildDestinationsSection(mode: SessionMode, capabilities: ReadonlySet<string>): string {
  const canReply = capabilities.has(REPLY_CAPABILITY);
  const all = getAllDestinations();
  const lines = ['## Sending messages', ''];

  if (all.length === 0) {
    lines.push('You currently have no configured destinations. You cannot send messages until an admin wires one up.');
    if (mode.kind === 'chat') {
      lines.push('', QUIET_ENDING);
      return lines.join('\n');
    }
  } else if (all.length === 1) {
    const d = all[0];
    lines.push(`Your destination is \`${d.name}\`${destinationLabel(d)}.`);
  } else {
    lines.push('You can send messages to the following destinations:', '');
    for (const d of all) {
      lines.push(`- \`${d.name}\`${destinationLabel(d)}`);
    }
  }

  lines.push('');
  if (all.some((destination) => destination.sessionMode === 'per-thread')) {
    lines.push(
      canReply
        ? 'For a destination marked per-thread, start a separate errand with `send_message({ to: "name", thread: "new", text: "outcome, bounds, account" })`. The tool returns its thread. Every follow-up and file needs `thread` explicitly. A `<message to>` block may reply only when this batch has exactly one thread from that destination; otherwise use the tool with the thread. A closed thread cannot be reopened.'
        : 'A destination marked per-thread takes a `<message to>` block only as a reply, when this batch has exactly one thread from that destination. A closed thread cannot be reopened.',
    );
    lines.push('');
  }

  if (mode.kind === 'task') {
    if (canReply) {
      lines.push(
        'This is an isolated task run with no attached chat. Only notify someone when the task asks you to. For a user-visible message, call `send_message({ to: "name", text: "..." })`; for a file, call `send_file` with `to`. Always pass the explicit named destination.',
      );
      const channelDestinations = all.filter((destination) => destination.type === 'channel');
      if (channelDestinations.length > 0) {
        const channelNames = channelDestinations.map((destination) => `\`${destination.name}\``).join(', ');
        lines.push(
          '',
          `For user-visible escalation output, default to your own channel destination(s): ${channelNames} — that's the operator's actual conversation with you. Use an agent-type destination like \`parent\` only when the task explicitly calls for routing through another agent, not as your default escalation path.`,
        );
      }
    } else {
      lines.push(
        'This is an isolated task run with no attached chat, and a `<message>` block in it is not delivered. Only notify someone when the task asks you to, with a tool your instructions give you for it.',
      );
    }
    lines.push(
      '',
      `Your final output is not sent to the user. End with a concise work-log summary. It is recorded automatically in \`tasks/${mode.taskId}.md\`. Read that file when you need context from earlier runs. Use \`ncl tasks append-log --msg "…"\` only for optional mid-run notes.`,
    );
    return lines.join('\n');
  }

  if (capabilities.has(EMAIL_SEND_CAPABILITY)) {
    lines.push(
      'Email goes out only with `email_send`. Your own text reaches no one, and a `<message>` block is refused: work through your tools, and once the last of them has answered, close the turn with only `<internal>…</internal>`.',
    );
    return lines.join('\n');
  }

  lines.push(
    'Wrap every reply in a `<message to="name">…</message>` block: text outside a block is not delivered, and `<internal>…</internal>` marks it as scratchpad explicitly. Never leave loose prose outside `<message>` or `<internal>` tags. Include several blocks in one response to address several destinations; each block lands as its own message.',
  );
  lines.push('');
  lines.push(QUIET_ENDING);
  lines.push('');
  lines.push(
    'When replying to an incoming message, default to addressing the destination it came `from` (every inbound `<message>` tag carries a `from="name"` attribute). Pick a different destination when the request asks for it (e.g., "tell Laura that…").',
  );
  lines.push('');
  if (!canReply) {
    lines.push('Do not narrate your work: make each message the outcome, not a play-by-play.');
    return lines.join('\n');
  }
  lines.push(
    'The `send_message` MCP tool is the same delivery, available mid-turn. Always pass its explicit `to` destination. It is handy for a quick acknowledgment ("on it") before a slow tool call, but your answer still has to be sent after it. Anything that has to reach someone before your final response goes through `send_message`: a `<message>` block written between tool calls may never be delivered, and nothing tells you so. Each `send_message` call and each `<message>` block lands as its own message in the conversation, so they read as a sequence rather than as one combined reply.',
  );
  lines.push('');
  lines.push(
    'When `send_message` has already delivered your reply, end the turn without another block to that destination: every block arrives as one more message, so a closing note such as "Sent." would reach them too.',
  );
  lines.push('');
  lines.push(
    'For a short turn, do not narrate. For longer work, send one acknowledgment and then updates only at meaningful milestones, especially before slow operations. Never narrate micro-steps; make your reply the outcome, not a play-by-play.',
  );
  return lines.join('\n');
}

function destinationLabel(d: DestinationEntry): string {
  const parts: string[] = [];
  if (d.channelType) parts.push(d.channelType);
  if (d.sessionMode === 'per-thread') parts.push('each errand needs an explicit thread');
  if (d.displayName && d.displayName !== d.name) parts.push(d.displayName);
  return parts.length > 0 ? ` (${parts.join(' · ')})` : '';
}
