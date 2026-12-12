/**
 * The inbox's plain sentences to the principal. Each goes once, through
 * gws-ea-notices, to the principal's direct message only.
 */
import { formatLocalTimeWithZone } from '../../timezone.js';
import { quoted } from '../approvals/request-text.js';
import { sendPrincipalNotice } from '../gws-ea-notices/index.js';
import type { PrincipalRefusal } from './authentication.js';
import { domainOf, oneLine, type ParsedMail } from './mime.js';

const UNHEALTHY_NOTICE = 'I can’t reach my inbox. I’ll check new email when I’m back online.';

/** Enough of a sender's name, or a subject, to recognize the email by. */
const SENDER_LIMIT = 60;
const SUBJECT_LIMIT = 80;

function setAsideNotice(emails: readonly (Pick<ParsedMail, 'from' | 'subject'> | undefined)[]): string {
  const [email] = emails;
  if (emails.length > 1) return `I set aside ${emails.length} emails I couldn’t process and kept going with the rest.`;
  if (!email?.from || !oneLine(email.subject))
    return 'I set aside an email I couldn’t process and kept going with the rest.';
  const sender = oneLine(email.from.displayName ?? '') || email.from.address;
  return `I couldn’t process ${quoted(email.subject, SUBJECT_LIMIT)} from ${quoted(sender, SENDER_LIMIT)}. I set it aside and kept going with the rest.`;
}

/** One notice for however many messages one pass set aside, each as it was read, or undefined when it never was. */
export async function noticeSetAside(
  emails: readonly (Pick<ParsedMail, 'from' | 'subject'> | undefined)[],
): Promise<void> {
  await sendPrincipalNotice(setAsideNotice(emails), 'inbox-set-aside');
}

/** Once per unhealthy spell. */
export async function noticeUnhealthy(): Promise<void> {
  await sendPrincipalNotice(UNHEALTHY_NOTICE, 'inbox-unhealthy');
}

function unsignedFix(reason: PrincipalRefusal, domain: string): string {
  switch (reason) {
    case 'no-own-dkim':
      return `ask your email provider to check DKIM signing for ${domain}.`;
    case 'no-dmarc':
      return `ask your email provider to check the DMARC policy for ${domain}.`;
    case 'sender-differs':
    case 'mailing-list':
    case 'no-gmail-results':
      return 'email me directly from that account.';
    default: {
      const unreachable: never = reason;
      throw new Error(`Unknown refusal: ${String(unreachable)}`);
    }
  }
}

/**
 * Never anything its sender wrote. Once per address and reason, as the inbox
 * records it; returns whether it was delivered.
 */
export async function noticeUnsignedMail(input: {
  readonly address: string;
  readonly reason: PrincipalRefusal;
  readonly receivedAt: Date;
  readonly timezone: string;
}): Promise<boolean> {
  const time = formatLocalTimeWithZone(input.receivedAt.toISOString(), input.timezone);
  return sendPrincipalNotice(
    `Gmail couldn’t verify that you sent the email from ${input.address} on ${time}. ` +
      'I won’t treat it as instructions from you. ' +
      `If you sent it, ${unsignedFix(input.reason, domainOf(input.address))}`,
    'inbox-unsigned-mail',
  );
}
