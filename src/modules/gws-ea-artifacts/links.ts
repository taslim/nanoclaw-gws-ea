import { isUtf8 } from 'node:buffer';

import { getDb } from '../../db/connection.js';
import { getSession } from '../../db/sessions.js';
import type { OutboundGuardDecision, OutboundSend } from '../../delivery.js';
import { isRecord, normalizePrincipalEmail } from '../../gws-ea/validation.js';
import type { ChatMember } from '../gws-ea-chats/roster.js';
import { EMAIL_CHANNEL_TYPE, INBOX_PLATFORM_ID } from '../gws-ea-inbox/runtime.js';
import { resolveAudience } from '../gws-ea-privacy/audience.js';
import { linkTargets, messageStrings } from '../gws-ea-privacy/outbound.js';
import { listPrincipalAddresses, readMainAgentGroupId } from '../gws-ea-profile/db.js';
import { mountCovers, normalizeWebPathname, principalPages } from '../gws-ea-web/mounts.js';
import { principalPageUrl } from '../gws-ea-web/page-link.js';
import { readWebPolicy, type WebPolicyFile } from '../gws-ea-web/policy.js';

interface ArtifactLinkCheckRequest {
  readonly texts: readonly string[];
  readonly recipients: readonly string[];
  readonly unknownRecipients?: boolean;
  readonly nonPrincipalChatMembers?: boolean;
  /** True only when `judgeArtifactSend` checks a host-authored `chat-sdk` terminal approval card edit. */
  readonly terminalCardEdit?: boolean;
  /** True only when the outbound message originated on the host (`send.sourceSessionId === undefined`). */
  readonly hostAuthored?: boolean;
  /** True when the outbound message originated from the assistant's main agent group. */
  readonly sourceIsMain?: boolean;
}
type ArtifactLinkCheck = { readonly allowed: true } | { readonly allowed: false; readonly reason: string };
const URLS = /https?:\/\/[^\s<>"'`\\]+/giu;
const TRAILING = /[.,;:!?)\]}*'"]+$/u;
const UUID = '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}';

// A bad byte elsewhere in an attachment must not hide a link. Check for a
// scheme (including escaped punctuation and character references) or GFM's
// www. prefix before decoding the whole buffer. A numeric reference occupies
// at most ten bytes. An angle-bracket email autolink beginning with // must
// still contain at least the shortest valid hostname (four printable bytes).
const LINK_PREFIX = /(?:https?|ircs?|mailto|xmpp)\\?:$|www\.$|&(?:colon|#(?:\d{1,7}|x[\da-f]{1,6}));$/iu;
function mayContainLinkBytes(data: Buffer): boolean {
  for (let i = data.indexOf('<//'); i >= 0; i = data.indexOf('<//', i + 3)) {
    if (/[!-~]{4}/u.test(data.toString('latin1', i + 3, i + 7))) return true;
  }
  if (!data.includes(0x3a) && !data.includes(0x2e) && !data.includes(0x3b)) return false;
  for (let i = 3; i < data.length; i++) {
    const marker = data[i];
    if (marker !== 0x3a && marker !== 0x2e && marker !== 0x3b) continue; // : . ;
    // Avoid allocating a string for every punctuation byte in binary data.
    const previous = data[i - 1];
    const letter = previous | 0x20;
    if (previous !== 0x5c && !(previous >= 0x30 && previous <= 0x39) && !(letter >= 0x61 && letter <= 0x7a)) continue;
    if (LINK_PREFIX.test(data.toString('latin1', Math.max(0, i - 9), i + 1))) return true;
  }
  return false;
}

function artifactUrls(texts: readonly string[], config: WebPolicyFile): readonly string[] {
  return [
    ...new Set(
      texts.flatMap((text) => {
        // Markdown may reconstruct a host from escapes or references.
        // URL parsing also decodes percent escapes and maps Unicode via IDNA.
        const possible =
          text.toLowerCase().includes(config.hostname) ||
          (/(?:\[|<|https?:\/\/|www\.)/iu.test(text) && /[&\\%\P{ASCII}]/u.test(text));
        return possible
          ? [...(text.match(URLS) ?? []).map((url) => url.replace(TRAILING, '')), ...linkTargets(text)]
          : [];
      }),
    ),
  ].filter((written) => {
    const url = URL.parse(written);
    return url !== null && url.hostname.replace(/\.$/u, '') === config.hostname;
  });
}
export async function hasArtifactLinks(texts: readonly string[]): Promise<boolean> {
  const policy = await readWebPolicy();
  return 'config' in policy && policy.config !== undefined && artifactUrls(texts, policy.config).length > 0;
}

/** Counts the principal and emails main supplied; any other member leaves the audience unknown. */
export async function artifactAudienceForMembers(
  members: readonly Pick<ChatMember, 'is_principal' | 'email' | 'email_source'>[],
): Promise<{
  readonly recipients: readonly string[];
  readonly unknownRecipients: boolean;
  readonly nonPrincipalChatMembers: boolean;
}> {
  const principals = (await listPrincipalAddresses()).map(({ email }) => email);
  const recipients: string[] = [];
  let unknownRecipients = members.length === 0;
  for (const member of members) {
    if (member.is_principal === 1) {
      recipients.push(...principals);
      unknownRecipients ||= principals.length === 0;
    } else if (member.email && member.email_source === 'main') recipients.push(member.email);
    else unknownRecipients = true;
  }
  return {
    recipients: [...new Set(recipients)],
    unknownRecipients,
    nonPrincipalChatMembers: members.some((member) => member.is_principal !== 1),
  };
}
/** Checks URLs on the configured assistant host locally, without network or identity-token reads. */
export async function checkArtifactLinksOpenable(request: ArtifactLinkCheckRequest): Promise<ArtifactLinkCheck> {
  const policy = await readWebPolicy();
  if (!('config' in policy) || !policy.config) return { allowed: true };
  const { config } = policy;
  const urls = artifactUrls(request.texts, config);
  if (urls.length === 0) return { allowed: true };
  const principals = new Set(
    (await getDb().hasTable('gws_ea_principal_addresses'))
      ? (await listPrincipalAddresses()).map(({ email }) => email)
      : [],
  );
  const recipients = request.recipients.map((address) => normalizePrincipalEmail(address));
  const principalOnly =
    request.nonPrincipalChatMembers !== true &&
    request.unknownRecipients !== true &&
    recipients.length > 0 &&
    recipients.every((email) => email !== undefined && principals.has(email));
  const refuse = (url: string): ArtifactLinkCheck => ({
    allowed: false,
    reason: `The current artifact access does not let every recipient open ${url}. Use its applied private, named or public link for these exact recipients, or send without it.`,
  });
  for (const written of urls) {
    const url = URL.parse(written);
    if (!url || url.hostname.replace(/\.$/u, '') !== config.hostname) continue;
    if (policy.status !== 'enabled') return refuse(written);
    if (url.origin !== `https://${config.hostname}` || url.username || url.password || url.search || url.hash)
      return refuse(written);
    const page = principalPages().find(({ path }) => mountCovers(path, url.pathname));
    if (page) {
      // Only a page's own address — or a canonical subpath the page explicitly allows (e.g. a live held-call view) —
      // leaves the host, and only toward the principal alone.
      const exact = principalPageUrl(config.hostname, page);
      const canonicalSubpathAllowed =
        principalOnly &&
        written !== exact &&
        written === `https://${config.hostname}${url.pathname}` &&
        normalizeWebPathname(url.pathname) === url.pathname &&
        page.allowSubpathLink !== undefined &&
        (await page.allowSubpathLink(url.pathname, {
          ...(request.terminalCardEdit === true ? { terminalCardEdit: true } : {}),
          ...(request.hostAuthored === true ? { hostAuthored: true } : {}),
          ...(request.sourceIsMain === true ? { sourceIsMain: true } : {}),
        }));
      if (!principalOnly || (written !== exact && !canonicalSubpathAllowed))
        return {
          allowed: false,
          reason: `Only the principal's own ${page.title} page address, ${exact}, can be sent, and only to the principal. Send it directly to the principal or send without it.`,
        };
      continue;
    }
    if (!url.pathname.startsWith('/artifacts/') || !(await getDb().hasTable('gws_ea_artifacts')))
      return refuse(written);
    const suffix = url.pathname.slice('/artifacts'.length);
    const match = new RegExp(`^/(?:((?:share|public))/)?(${UUID})$`, 'u').exec(suffix);
    if (!match || written !== `https://${config.hostname}${url.pathname}`) return refuse(written);
    const now = new Date().toISOString();
    if (!match[1]) {
      const live = await getDb().get<{ artifact_id: string }>(
        `SELECT a.artifact_id FROM gws_ea_artifacts a JOIN gws_ea_artifact_revisions r ON r.artifact_id=a.artifact_id AND r.revision=a.head_revision WHERE a.artifact_id=? AND a.deleted_at IS NULL AND (a.expires_at IS NULL OR a.expires_at>?)`,
        match[2],
        now,
      );
      if (!live || !principalOnly) return refuse(written);
    } else {
      const share = await getDb().get<{ share_id: string }>(
        `SELECT s.share_id FROM gws_ea_artifact_shares s JOIN gws_ea_artifacts a ON a.artifact_id=s.artifact_id JOIN gws_ea_artifact_revisions r ON r.artifact_id=s.artifact_id AND r.revision=s.revision AND r.source_hash=s.source_hash WHERE s.share_id=? AND s.kind=? AND s.state='active' AND a.deleted_at IS NULL AND (a.expires_at IS NULL OR a.expires_at>?) AND (s.expires_at IS NULL OR s.expires_at>?)`,
        match[2],
        match[1] === 'share' ? 'named' : 'public',
        now,
        now,
      );
      if (!share) return refuse(written);
      if (match[1] === 'share') {
        const granted = new Set(
          (
            await getDb().all<{ email: string }>(
              'SELECT email FROM gws_ea_artifact_share_recipients WHERE share_id=?',
              share.share_id,
            )
          ).map(({ email }) => email),
        );
        if (
          request.unknownRecipients === true ||
          recipients.length === 0 ||
          recipients.some((email) => email === undefined || (!principals.has(email) && !granted.has(email)))
        )
          return refuse(written);
      }
    }
  }
  return { allowed: true };
}

function isTerminalApprovalCardEdit(send: OutboundSend): boolean {
  if (send.sourceSessionId !== undefined) return false;
  if (send.kind !== 'chat-sdk' || (send.files && send.files.length > 0)) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(send.content);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return false;
  }
  return (
    isRecord(parsed) &&
    parsed.operation === 'edit' &&
    typeof parsed.questionId === 'string' &&
    parsed.questionId.length > 0 &&
    typeof parsed.messageId === 'string' &&
    parsed.messageId.length > 0 &&
    isRecord(parsed.terminalCard) &&
    typeof parsed.terminalCard.title === 'string' &&
    typeof parsed.terminalCard.question === 'string' &&
    typeof parsed.terminalCard.resolution === 'string'
  );
}

/** Last local check at the adapter boundary, after handoff and any later revoke or membership change. */
export async function judgeArtifactSend(send: OutboundSend): Promise<OutboundGuardDecision> {
  // The inbox builds its final outside recipients and checks them in sendToOutside.
  if (send.channelType === EMAIL_CHANNEL_TYPE && send.platformId === INBOX_PLATFORM_ID) return { effect: 'allow' };
  const policy = await readWebPolicy();
  if (!('config' in policy) || !policy.config) return { effect: 'allow' };
  const texts = messageStrings(send.content);
  for (const file of send.files ?? []) {
    texts.push(file.filename);
    if (isUtf8(file.data) || mayContainLinkBytes(file.data)) texts.push(file.data.toString('utf8'));
  }
  if (artifactUrls(texts, policy.config).length === 0) return { effect: 'allow' };
  let audience: {
    readonly recipients: readonly string[];
    readonly unknownRecipients: boolean;
    readonly nonPrincipalChatMembers: boolean;
  };
  if ((await resolveAudience(send)) === 'principal') {
    const recipients = (await listPrincipalAddresses()).map(({ email }) => email);
    audience = { recipients, unknownRecipients: recipients.length === 0, nonPrincipalChatMembers: false };
  } else {
    const target = await getDb().get<{ id: string }>(
      'SELECT id FROM messaging_groups WHERE channel_type=? AND platform_id=? AND instance=?',
      send.channelType,
      send.platformId,
      send.instance ?? send.channelType,
    );
    const members =
      target && (await getDb().hasTable('gws_ea_chat_members'))
        ? await getDb().all<Pick<ChatMember, 'is_principal' | 'email' | 'email_source'>>(
            "SELECT m.is_principal,m.email,m.email_source FROM gws_ea_chat_members m JOIN gws_ea_chats c ON c.messaging_group_id=m.messaging_group_id WHERE m.messaging_group_id=? AND c.state IN ('connected','moving','job')",
            target.id,
          )
        : [];
    audience = await artifactAudienceForMembers(members);
  }
  let sourceIsMain = false;
  if (send.sourceSessionId !== undefined && (await getDb().hasTable('gws_ea_profile'))) {
    const [sourceSession, mainGroupId] = await Promise.all([getSession(send.sourceSessionId), readMainAgentGroupId()]);
    sourceIsMain = Boolean(sourceSession && mainGroupId && sourceSession.agent_group_id === mainGroupId);
  }
  const checked = await checkArtifactLinksOpenable({
    texts,
    ...audience,
    ...(isTerminalApprovalCardEdit(send) ? { terminalCardEdit: true } : {}),
    ...(send.sourceSessionId === undefined ? { hostAuthored: true } : {}),
    ...(sourceIsMain ? { sourceIsMain: true } : {}),
  });
  return checked.allowed ? { effect: 'allow' } : { effect: 'refuse', reason: checked.reason };
}
