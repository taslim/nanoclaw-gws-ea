/**
 * A forward is a new conversation chosen by main. The source, attachments
 * and outgoing envelope are assembled here, outside ordinary reply payloads
 * which external-email can also write.
 */
import { createHash } from 'node:crypto';

import {
  answeredGuard,
  answeringAction,
  forbidden,
  invalidArgs,
  type ActionAnswer,
} from '../../cli/delivery-action.js';
import { TIMEZONE } from '../../config.js';
import { getDb } from '../../db/connection.js';
import { getSession } from '../../db/sessions.js';
import { assertOutboundAllowed, OutboundRefusedError } from '../../delivery.js';
import { ALLOW, DENY, defineGuardedAction } from '../../guard/index.js';
import { identityMatchKey } from '../../gws-ea/validation.js';
import { checkOutbound, privateValuesGivenAwayInHtml } from '../gws-ea-privacy/index.js';
import { getMainAgentGroupId, loadPrincipalRecognizer } from '../gws-ea-profile/db.js';
import { checkLinksOpenable, LinkCheckUnavailableError, LINKS_UNCHECKED } from '../gws-ea-workspace/link-access.js';
import { forwardSource, checkForwardSource } from './forward-source.js';
import { buildMime, encodeRaw, htmlLinks, htmlToText } from './mime.js';
import { addressesOf, filesText } from './outbound.js';
import { renderEmail, renderForwardOriginal, type RenderedEmail } from './render.js';
import { activeInbox, assistantAddresses, EMAIL_CHANNEL_TYPE, INBOX_PLATFORM_ID } from './runtime.js';
import { assistantMailbox, sendForwardOnce } from './send.js';
import { createThread, getThread, insertPendingSend, recordThreadAddresses } from './thread-map.js';

export const EMAIL_FORWARD_ACTION = 'email_forward';
export const EMAIL_FORWARD_GUARD = answeredGuard(
  defineGuardedAction({
    action: 'gws_ea_inbox.email_forward',
    decide: async ({ actor }) =>
      actor.kind === 'agent' && actor.agentGroupId === (await getMainAgentGroupId())
        ? ALLOW('Main may forward a selected message from the assistant mailbox.')
        : DENY('Only main can forward an email.'),
  }),
);

const FIELDS = new Set(['action', 'requestId', 'message_id', 'to', 'cc', 'note']);

function renderedTexts(body: RenderedEmail): string[] {
  return [body.text, htmlToText(body.html), ...htmlLinks(body.html).map(({ href }) => href)];
}

function forwardFields(content: Record<string, unknown>) {
  if (Object.keys(content).some((field) => !FIELDS.has(field)))
    throw invalidArgs('A forward takes only message_id, to, cc and note.');
  const id = content.message_id;
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/u.test(id)) throw invalidArgs('Select one Gmail message id.');
  const to = [...new Set(addressesOf(content.to, 'to'))];
  const cc = [...new Set(addressesOf(content.cc, 'cc'))].filter((address) => !to.includes(address));
  if (!to.length || to.length + cc.length > 20)
    throw invalidArgs('Name at least one To address and at most 20 recipients in total.');
  if (content.note !== undefined && (typeof content.note !== 'string' || content.note.length > 10000))
    throw invalidArgs('The note must be text of at most 10,000 characters.');
  return { id, to, cc, note: content.note?.trim() ?? '' };
}

const emailForward: ActionAnswer = async (content, session, requestId) => {
  const runtime = activeInbox();
  if (!runtime) throw new Error('The inbox is not running.');
  try {
    const fields = forwardFields(content);
    const { id, to, cc, note } = fields;
    const recipients = [...to, ...cc];
    const principal = await loadPrincipalRecognizer();
    const audience = recipients.every((address) => principal.has(address)) ? 'principal' : 'others';
    const side = audience === 'principal' ? 'principal' : 'outside';
    const threadKey =
      'mail-' +
      createHash('sha256')
        .update(JSON.stringify([EMAIL_FORWARD_ACTION, session.id, requestId]))
        .digest('hex');
    const contentHash = createHash('sha256').update(JSON.stringify(fields)).digest('hex');
    await sendForwardOnce(runtime, { threadKey, side }, contentHash, async (messageId) => {
      const from = await assistantMailbox(runtime);
      const self = new Set(
        [...(await assistantAddresses()), from.address].map((address) => identityMatchKey(`email:${address}`)),
      );
      if (recipients.some((address) => self.has(identityMatchKey(`email:${address}`)))) {
        throw forbidden('The assistant cannot forward mail to itself.');
      }
      const source = await forwardSource(runtime, id);
      const { mail, files } = source;
      const subject = /^fwd?:/iu.test(mail.subject) ? mail.subject : `Fwd: ${mail.subject}`.trimEnd();
      const intro = note ? renderEmail({ markdown: note }) : undefined;
      const original = renderForwardOriginal(source, TIMEZONE);
      const body = intro
        ? { text: `${intro.text}\n\n${original.text}`, html: `${intro.html}<br>${original.html}` }
        : original;
      const referenced = new Set(Array.from(body.html.matchAll(/src="cid:([^"]+)"/gu), (match) => match[1]));
      const attachments = files.map((file) => {
        if (!file.inlineId || referenced.has(file.inlineId)) return file;
        return { filename: file.filename, mimeType: file.mimeType, data: file.data };
      });
      // This is a host-built message. Check the requesting session inside
      // the final claim below, after guards, downloads and authentication.
      await assertOutboundAllowed({
        channelType: EMAIL_CHANNEL_TYPE,
        platformId: INBOX_PLATFORM_ID,
        instance: undefined,
        threadId: threadKey,
        kind: 'chat',
        files: attachments,
        content: JSON.stringify({ text: note, to, cc }),
      });
      const texts = [subject, ...renderedTexts(original), ...filesText(attachments)];
      const written = intro ? [note, ...renderedTexts(intro)] : [];
      const privacy = await checkOutbound([...written, ...texts, ...recipients], audience);
      if (
        !privacy.allowed ||
        (audience === 'others' && (await privateValuesGivenAwayInHtml(body.html, subject)).length)
      ) {
        throw forbidden(
          'This forward would disclose private information. Remove any private detail from the note. If it is in the original, the principal can forward it themselves.',
        );
      }
      // A link repeated in the new note always needs confirmed access.
      if (written.length) {
        const links = await checkLinksOpenable({ texts: written, recipients, writer: 'main' });
        if (!links.allowed) throw forbidden(links.reason);
      }
      const links = await checkLinksOpenable({ texts, recipients, writer: 'main', forwardedOriginal: true });
      if (!links.allowed) {
        throw forbidden(
          'A recipient may not have access to a link in the original message. Check sharing with the owner before forwarding. The original cannot be edited.',
        );
      }
      const raw = encodeRaw(
        buildMime({
          from,
          to,
          cc,
          bcc: [],
          subject,
          messageId,
          references: [],
          ...body,
          attachments,
          date: runtime.now(),
        }),
      );
      return {
        raw,
        claim: (send, at) =>
          getDb().transaction(async () => {
            if (await getThread(threadKey)) return false;
            const caller = await getSession(session.id);
            if (caller?.status !== 'active' || caller.agent_group_id !== session.agent_group_id) {
              throw forbidden('The conversation that requested this forward ended. Nothing was sent.');
            }
            await checkForwardSource(mail);
            const current = await loadPrincipalRecognizer();
            if (recipients.some((address) => current.has(address) !== principal.has(address))) {
              throw forbidden('A recipient’s principal status changed. Check the recipients again.');
            }
            await createThread(null, at, threadKey);
            await recordThreadAddresses(threadKey, recipients, side === 'principal' ? 'message' : 'main', at);
            await insertPendingSend(send, at);
            return true;
          }),
      };
    });
    return { thread_key: threadKey, message: `Email forwarded in new thread ${threadKey}.` };
  } catch (error) {
    if (error instanceof OutboundRefusedError) throw forbidden(error.reason);
    if (error instanceof LinkCheckUnavailableError) throw forbidden(LINKS_UNCHECKED);
    throw error;
  }
};

// While Gmail is answering, a duplicate delivery must await that answer.
// Looking up Sent now could permanently record uncertainty ahead of success.
const running = new Map<string, ReturnType<ActionAnswer>>();
export const emailForwardHandler = answeringAction(EMAIL_FORWARD_ACTION, (content, session, requestId) => {
  const key = JSON.stringify([session.id, requestId]);
  const pending = running.get(key);
  if (pending) return pending;
  const answer = emailForward(content, session, requestId).finally(() => running.delete(key));
  running.set(key, answer);
  return answer;
});
