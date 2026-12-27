/**
 * Effective-audience privacy & link policy, comment text extraction, and
 * file-kind privacy-snapshot registry for `chat-job` Workspace operations.
 */
import { forbidden } from '../../cli/delivery-action.js';
import { getDb } from '../../db/connection.js';
import { isRecord } from '../../gws-ea/validation.js';
import type { Session } from '../../types.js';
import { artifactAudienceForMembers, hasArtifactLinks } from '../gws-ea-artifacts/links.js';
import { getChat } from '../gws-ea-chats/db.js';
import { listChatMembers, type ChatMember } from '../gws-ea-chats/roster.js';
import { checkOutbound } from '../gws-ea-privacy/outbound.js';
import { assistantOwnAddresses, getGwsEaProfile, loadPrincipalRecognizer } from '../gws-ea-profile/db.js';
import type { DriveApi, DriveComment } from '../gws-ea-workspace/drive-api.js';
import { checkLinksOpenable, LinkCheckUnavailableError, LINKS_UNCHECKED } from '../gws-ea-workspace/link-access.js';
import { googleLinksIn } from '../gws-ea-workspace/links.js';
import { probeLink, ProbeUnavailableError } from '../gws-ea-workspace/probe.js';
import {
  canonicalFileUrl,
  getJobFolderRow,
  isActivePermission,
  type JobFileKind,
  type JobFolderRow,
} from './workspace-folders.js';

export type EffectiveAudience =
  | { readonly kind: 'chat' }
  | { readonly kind: 'emails'; readonly recipients: readonly string[] }
  | { readonly kind: 'anyone' };

export interface FilePrivacySnapshot {
  readonly texts: readonly string[];
  readonly revision?: string;
  /** Published responder URL for Google Forms (returned instead of `/edit` on responder shares). */
  readonly responderUrl?: string;
  /** Whether a Google Form is currently published (used to warn on responder shares). */
  readonly isPublished?: boolean;
}

export type FilePrivacyReader = (fileId: string) => Promise<FilePrivacySnapshot>;

const privacyReaders = new Map<JobFileKind, FilePrivacyReader>();

/** Register the host content reader for a Workspace file kind (used by `workspace_share` and `workspace_export_pdf`). */
export function registerFilePrivacyReader(kind: JobFileKind, reader: FilePrivacyReader): void {
  privacyReaders.set(kind, reader);
}

/** Collects every privacy-relevant string from a Drive comment and its replies (including assignees & mentions). */
export function commentTexts(comment: DriveComment): string[] {
  return [
    comment.content ?? '',
    comment.htmlContent ?? '',
    comment.quotedFileContent?.value ?? '',
    comment.assigneeEmailAddress ?? '',
    ...(comment.mentionedEmailAddresses ?? []),
    ...(comment.replies ?? []).flatMap((reply) => [
      reply.content ?? '',
      reply.htmlContent ?? '',
      reply.assigneeEmailAddress ?? '',
      ...(reply.mentionedEmailAddresses ?? []),
    ]),
  ];
}

export async function readFilePrivacySnapshot(
  fileId: string,
  kind: JobFileKind,
  drive: DriveApi,
): Promise<FilePrivacySnapshot> {
  const reader = privacyReaders.get(kind);
  if (!reader) {
    throw forbidden(`Privacy inspection for ${kind} files is not available yet.`);
  }
  const [content, comments] = await Promise.all([reader(fileId), drive.listComments(fileId)]);
  return {
    texts: [...content.texts, ...comments.flatMap(commentTexts)],
    ...(content.revision === undefined ? {} : { revision: content.revision }),
    ...(content.responderUrl === undefined ? {} : { responderUrl: content.responderUrl }),
    ...(content.isPublished === undefined ? {} : { isPublished: content.isPublished }),
  };
}

/**
 * Verifies a job agent may read (or copy as a template) an outside Google Workspace file
 * that was not created by this job.
 *
 * - Always rejects files belonging to another job (cross-job isolation).
 * - When non-principal chat members are present, requires main-supplied emails and checks
 *   that every non-principal member can open the file.
 * - In principal-only chats, affirmatively verifies that the chat's allowed principal email(s)
 *   or public access can open the file in Drive — never treating an empty non-principal list
 *   as blanket access to the assistant's Drive.
 */
export async function assertOutsideFileReadable(input: {
  readonly drive: DriveApi;
  readonly fileId: string;
  readonly kind: JobFileKind;
  readonly chatId: string;
  readonly agentGroupId: string;
}): Promise<void> {
  const ownerRow = await getDb().get<{ agent_group_id: string }>(
    'SELECT agent_group_id FROM gws_ea_job_files WHERE file_id=?',
    input.fileId,
  );
  if (ownerRow && ownerRow.agent_group_id !== input.agentGroupId) {
    throw forbidden('That file belongs to another job and cannot be opened from this chat.');
  }

  const members = await listChatMembers(input.chatId);
  const nonPrincipals = members.filter((member) => member.is_principal !== 1);
  if (nonPrincipals.length > 0) {
    const recipients = memberEmails(members);
    await checkLinksForRecipients([canonicalFileUrl(input.fileId, input.kind)], recipients);
    return;
  }

  // Principal-only chat: affirmatively prove the file is readable by the chat's principal or publicly.
  const folder = await getJobFolderRow(input.agentGroupId);
  const chat = await getChat(input.chatId);
  const principal = await loadPrincipalRecognizer();
  const allowedPrincipalEmails = new Set(
    (folder && folder.state !== 'legacy' && folder.principal_email !== null
      ? [folder.principal_email]
      : chat?.principal_email
        ? [chat.principal_email]
        : principal.listed
    ).map((email) => email.toLowerCase()),
  );
  if (allowedPrincipalEmails.size === 0) {
    throw forbidden('Cannot verify principal access to this outside file; ask main to check Drive permissions.');
  }

  const file = await input.drive.getFile(input.fileId);
  if (!file || file.trashed === true) {
    throw forbidden('That file could not be opened in Google Drive. Ask main if it needs to be shared.');
  }

  const allowedPermIds = new Set(
    (await Promise.all([...allowedPrincipalEmails].map((email) => input.drive.permissionId(email)))).filter(
      (id): id is string => id !== undefined,
    ),
  );
  const matchesPrincipalUser = (user: { readonly emailAddress?: string; readonly permissionId?: string }): boolean =>
    (user.permissionId !== undefined && allowedPermIds.has(user.permissionId)) ||
    (user.emailAddress !== undefined && allowedPrincipalEmails.has(user.emailAddress.toLowerCase()));

  if (file.canShare === true) {
    const permissions = (await input.drive.listPermissions(input.fileId)).filter((permission) =>
      isActivePermission(permission),
    );
    const allowed = permissions.some((permission) => {
      if (permission.view === 'published') return false;
      if (permission.type === 'anyone') return true;
      if (permission.type !== 'user') return false;
      return (
        allowedPermIds.has(permission.id) ||
        (permission.emailAddress !== undefined && allowedPrincipalEmails.has(permission.emailAddress.toLowerCase()))
      );
    });
    if (!allowed) {
      throw forbidden(
        'Cannot verify that the principal has access to this outside file in Google Drive. Ask main to share it first.',
      );
    }
    return;
  }

  if (
    (file.owners !== undefined && file.owners.some(matchesPrincipalUser)) ||
    (file.sharingUser !== undefined && matchesPrincipalUser(file.sharingUser))
  ) {
    return;
  }

  try {
    const probed = await probeLink({
      url: canonicalFileUrl(input.fileId, input.kind),
      form: input.kind === 'form',
    });
    if (probed === 'opens') return;
  } catch (error) {
    if (error instanceof ProbeUnavailableError) throw forbidden(LINKS_UNCHECKED);
    throw error;
  }

  throw forbidden(
    'Cannot verify that the principal has access to this outside file in Google Drive. Ask main to share it first.',
  );
}

export const MAX_SESSION_WORKSPACE_EXPORTS = 25;
export const MAX_SESSION_WORKSPACE_EXPORT_BYTES = 50 * 1024 * 1024;

/**
 * Shared per-session quota check across staged PDFs and Slide thumbnails.
 * Call both before downloading (count + existing bytes) and after downloading with `incomingBytes`
 * so a session can never overshoot the cumulative byte limit by a full export.
 */
export async function checkWorkspaceExportQuota(
  session: Session,
  options: {
    readonly kind?: 'pdf' | 'thumbnail';
    readonly incomingBytes?: number;
    readonly maxCount?: number;
    readonly maxTotalBytes?: number;
    readonly label?: string;
  } = {},
): Promise<void> {
  const maxCount = options.maxCount ?? MAX_SESSION_WORKSPACE_EXPORTS;
  const maxTotalBytes = options.maxTotalBytes ?? MAX_SESSION_WORKSPACE_EXPORT_BYTES;
  const label = options.label ?? 'Workspace exports';
  const rows = await getDb().all<{ result_json: string }>(
    "SELECT result_json FROM gws_ea_job_file_requests WHERE session_id=? AND action='export_pdf' AND state='done' AND result_json IS NOT NULL",
    session.id,
  );
  let matchingCount = 0;
  let totalBytes = 0;
  for (const row of rows) {
    const parsed: unknown = JSON.parse(row.result_json);
    if (!isRecord(parsed)) continue;
    const isThumbnail = typeof parsed.slide_id === 'string';
    if (
      options.kind === undefined ||
      (options.kind === 'thumbnail' && isThumbnail) ||
      (options.kind === 'pdf' && !isThumbnail)
    ) {
      matchingCount += 1;
    }
    if (typeof parsed.bytes === 'number' && Number.isFinite(parsed.bytes)) {
      totalBytes += parsed.bytes;
    }
  }
  if (matchingCount >= maxCount) {
    throw forbidden(`This session has reached its limit of ${maxCount} ${label}.`);
  }
  const incoming = options.incomingBytes ?? 0;
  if (incoming === 0 ? totalBytes >= maxTotalBytes : totalBytes + incoming > maxTotalBytes) {
    throw forbidden(`This session has reached its cumulative ${label} size limit.`);
  }
}

export function memberEmails(members: readonly ChatMember[], includePrincipal = false): string[] {
  const others = members.filter((member) => member.is_principal !== 1);
  if (others.some((member) => !member.email || member.email_source !== 'main')) {
    throw forbidden(
      'Every member other than the principal needs an email supplied by main. Ask main to supply the missing emails.',
    );
  }
  return [
    ...new Set(
      members.flatMap((member) =>
        member.email !== null && member.email_source === 'main' && (includePrincipal || member.is_principal !== 1)
          ? [member.email]
          : [],
      ),
    ),
  ];
}

/**
 * Resolves the effective audience of a file from its live Google Drive ACL.
 * Fails closed on empty or malformed ACLs, treats `anyone`/`domain`/`group` or
 * email-less external users as `'anyone'`, and keeps isolated folders pinned to
 * their single principal email rather than all principal addresses.
 */
export async function resolveEffectiveAudience(
  drive: DriveApi,
  fileId: string,
  chatId: string,
  agentGroupId: string,
  folderRow?: JobFolderRow,
): Promise<EffectiveAudience> {
  const permissions = (await drive.listPermissions(fileId)).filter((permission) => isActivePermission(permission));
  if (permissions.length === 0) {
    throw forbidden('Google returned an empty access list for this file; refusing to write or share.');
  }

  const folder = folderRow ?? (await getJobFolderRow(agentGroupId));
  const principal = await loadPrincipalRecognizer();
  const profile = await getGwsEaProfile();
  const assistantAddresses = new Set(assistantOwnAddresses(profile).map((email) => email.toLowerCase()));

  const allowedPrincipalAddresses = new Set(
    (folder && folder.state !== 'legacy' && folder.principal_email !== null
      ? [folder.principal_email]
      : principal.listed
    ).map((email) => email.toLowerCase()),
  );

  const members = await listChatMembers(chatId);
  const verifiedMemberAddresses = new Set(
    members
      .filter((member) => member.is_principal !== 1 && member.email_source === 'main' && member.email !== null)
      .map((member) => member.email!.toLowerCase())
      .filter((email) => !principal.has(email)),
  );

  const internalAddresses = new Set([...assistantAddresses, ...allowedPrincipalAddresses]);
  const narrowAddresses = new Set([...internalAddresses, ...verifiedMemberAddresses]);

  const resolvedIds = new Map<string, string>();
  await Promise.all(
    [...narrowAddresses].map(async (email) => {
      const id = await drive.permissionId(email);
      if (id !== undefined) resolvedIds.set(email, id);
    }),
  );
  const internalIdSet = new Set(
    [...internalAddresses].map((email) => resolvedIds.get(email)).filter((id): id is string => id !== undefined),
  );
  const narrowIdSet = new Set(resolvedIds.values());

  const externalRecipients = new Set<string>();
  let hasExternal = false;

  for (const permission of permissions) {
    if (permission.type !== 'user') {
      // `anyone`, `domain`, or `group` cannot be bounded to chat members -> treat as public.
      return { kind: 'anyone' };
    }
    const permEmail = permission.emailAddress?.toLowerCase();
    if (internalIdSet.has(permission.id) || (permEmail !== undefined && internalAddresses.has(permEmail))) {
      continue;
    }
    if (narrowIdSet.has(permission.id) || (permEmail !== undefined && narrowAddresses.has(permEmail))) {
      if (permEmail !== undefined) externalRecipients.add(permEmail);
      continue;
    }
    // User outside {assistant, pinned principal, verified chat members}.
    if (permEmail === undefined) {
      return { kind: 'anyone' };
    }
    hasExternal = true;
    externalRecipients.add(permEmail);
  }

  if (!hasExternal) {
    return { kind: 'chat' };
  }
  for (const email of verifiedMemberAddresses) externalRecipients.add(email);
  return { kind: 'emails', recipients: [...externalRecipients] };
}

export function combineAudiences(
  effective: EffectiveAudience,
  added: EffectiveAudience | undefined,
  chatMemberEmails: readonly string[],
): EffectiveAudience {
  if (added === undefined) return effective;
  if (effective.kind === 'anyone' || added.kind === 'anyone') return { kind: 'anyone' };
  if (effective.kind === 'chat' && added.kind === 'chat') return { kind: 'chat' };
  const combined = new Set<string>();
  if (effective.kind === 'emails') {
    for (const email of effective.recipients) combined.add(email.toLowerCase());
  } else {
    for (const email of chatMemberEmails) combined.add(email.toLowerCase());
  }
  if (added.kind === 'emails') {
    for (const email of added.recipients) combined.add(email.toLowerCase());
  } else {
    for (const email of chatMemberEmails) combined.add(email.toLowerCase());
  }
  return { kind: 'emails', recipients: [...combined] };
}

export async function checkLinksForRecipients(
  texts: readonly string[],
  recipients: readonly string[],
  options: {
    readonly publicAudience?: boolean;
    readonly artifactAudience?: Awaited<ReturnType<typeof artifactAudienceForMembers>>;
    readonly artifactRecipients?: readonly string[];
    readonly nonPrincipalChatMembers?: boolean;
  } = {},
): Promise<void> {
  try {
    const check = await checkLinksOpenable({
      texts,
      recipients,
      ...(options.publicAudience ? { publicAudience: true } : {}),
      ...(options.artifactAudience
        ? {
            artifactRecipients: options.artifactAudience.recipients,
            unknownRecipients: options.artifactAudience.unknownRecipients,
            nonPrincipalChatMembers: options.artifactAudience.nonPrincipalChatMembers,
          }
        : options.artifactRecipients !== undefined
          ? {
              artifactRecipients: options.artifactRecipients,
              nonPrincipalChatMembers: options.nonPrincipalChatMembers ?? true,
            }
          : {}),
      writer: 'job',
    });
    if (!check.allowed) throw forbidden(check.reason);
  } catch (error) {
    if (error instanceof LinkCheckUnavailableError) throw forbidden(LINKS_UNCHECKED);
    throw error;
  }
}

export interface SafeCheckResult {
  readonly usedChatClearance: boolean;
  readonly effectiveAudience: EffectiveAudience;
}

/**
 * Enforces privacy (`checkOutbound`) and link access (`checkLinksOpenable`) against
 * the file's real effective audience (merged with any newly added share audience).
 * Chat clearances apply ONLY when the combined audience is strictly `'chat'`.
 */
export async function enforceFileSafety(input: {
  readonly drive: DriveApi;
  readonly texts: readonly string[];
  readonly chatId: string;
  readonly agentGroupId: string;
  readonly fileId: string;
  readonly addedAudience?: EffectiveAudience;
  readonly folderRow?: JobFolderRow;
}): Promise<SafeCheckResult> {
  const effective = await resolveEffectiveAudience(
    input.drive,
    input.fileId,
    input.chatId,
    input.agentGroupId,
    input.folderRow,
  );
  const members = await listChatMembers(input.chatId);
  const verifiedChatEmails = members
    .filter((member) => member.is_principal !== 1 && member.email_source === 'main' && member.email !== null)
    .map((member) => member.email!);
  const combined = combineAudiences(effective, input.addedAudience, verifiedChatEmails);

  const strict = await checkOutbound(input.texts, 'others');
  let usedChatClearance = false;
  if (!strict.allowed) {
    if (combined.kind !== 'chat' || !(await checkOutbound(input.texts, 'others', input.chatId)).allowed) {
      throw forbidden(
        `The file was not written or shared: ${strict.reason} Tell main if the principal wants to share it.`,
      );
    }
    usedChatClearance = true;
  }

  const hasGoogle = googleLinksIn(input.texts).length > 0;
  const hasArtifacts = await hasArtifactLinks(input.texts);
  if (hasGoogle || hasArtifacts) {
    if (combined.kind === 'anyone') {
      await checkLinksForRecipients(input.texts, [], { publicAudience: true });
    } else if (combined.kind === 'emails') {
      await checkLinksForRecipients(input.texts, combined.recipients, {
        artifactRecipients: combined.recipients,
        nonPrincipalChatMembers: true,
      });
    } else {
      const artifactAudience = hasArtifacts ? await artifactAudienceForMembers(members) : undefined;
      await checkLinksForRecipients(input.texts, hasGoogle ? memberEmails(members) : [], { artifactAudience });
    }
  }

  return { usedChatClearance, effectiveAudience: combined };
}
