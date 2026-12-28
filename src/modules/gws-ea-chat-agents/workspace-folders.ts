/**
 * Host-managed job folders and owned Workspace file registry for `chat-job` agents.
 *
 * Isolation model:
 * - Legacy folders (`state = 'legacy'`) keep their existing folder under the home
 *   folder so live jobs are undisturbed.
 * - Newly created job folders live under an unshared singleton `Jobs` root outside
 *   `GWS_EA_HOME_FOLDER_ID` (reserved via atomic DB CAS) and grant `writer` to only
 *   the single context-appropriate principal email for that chat.
 * - Every transition (`reserved` -> `grant_pending` -> `ready` | `refused` | `blocked`)
 *   is persisted and re-checked live against Drive on subsequent attempts so
 *   remediated Drive issues or updated `principal_email` values recover cleanly.
 */
import { ActionRefusal, forbidden, invalidArgs } from '../../cli/delivery-action.js';
import { getDb } from '../../db/connection.js';
import { getMessagingGroup } from '../../db/messaging-groups.js';
import type { Chat } from '../gws-ea-chats/db.js';
import { GoogleApiError, type GoogleClientOptions } from '../gws-ea-inbox/gmail-api.js';
import { assistantOwnAddresses, getGwsEaProfile, loadPrincipalRecognizer } from '../gws-ea-profile/db.js';
import {
  getHomeFolder,
  getJobsRootFolder,
  replaceJobsRootFolder,
  reserveJobsRootFolder,
} from '../gws-ea-workspace/db.js';
import {
  FOLDER_MIME_TYPE,
  SHORTCUT_MIME_TYPE,
  generateDriveFileId,
  isShareRefusal,
  type DriveApi,
  type DriveFile,
  type DrivePermission,
} from '../gws-ea-workspace/drive-api.js';

export type JobFileKind = 'doc' | 'sheet' | 'slide' | 'form';
export type JobFolderState = 'legacy' | 'reserved' | 'grant_pending' | 'ready' | 'refused' | 'blocked';
export type JobFileSource = 'owned' | 'folder' | 'shortcut';

export interface JobWorkspaceFile {
  /** Canonical target Drive file ID (resolved through a Drive shortcut if a shortcut ID was supplied). */
  readonly fileId: string;
  readonly kind: JobFileKind;
  readonly source: JobFileSource;
  readonly title: string | null;
  /** True when the file has recorded chat-cleared private history OR unknown pre-existing history (folder/shortcut files). */
  readonly hadPrivateHistory: boolean;
  readonly shortcutId?: string;
}

export interface ListedJobWorkspaceFile {
  readonly file: string;
  readonly kind: JobFileKind;
  readonly title: string | null;
  readonly url: string;
  readonly source: JobFileSource;
  readonly shortcut_id?: string;
  readonly created_at: string | null;
}

export interface LinkedJobFileResult {
  readonly fileId: string;
  readonly kind: JobFileKind;
  readonly source: JobFileSource;
  readonly title: string | null;
  readonly alreadyLinked: boolean;
  readonly shortcutId?: string;
}

const MIME_TYPE_TO_KIND: Readonly<Record<string, JobFileKind>> = {
  'application/vnd.google-apps.document': 'doc',
  'application/vnd.google-apps.spreadsheet': 'sheet',
  'application/vnd.google-apps.presentation': 'slide',
  'application/vnd.google-apps.form': 'form',
};

export function mimeTypeToJobFileKind(mimeType: string | undefined): JobFileKind | undefined {
  return mimeType === undefined ? undefined : MIME_TYPE_TO_KIND[mimeType];
}

export interface JobFolderRow {
  readonly agent_group_id: string;
  readonly folder_id: string;
  readonly parent_folder_id: string | null;
  readonly state: JobFolderState;
  readonly principal_email: string | null;
  readonly principal_permission_id: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface JobFileRow {
  readonly file_id: string;
  readonly agent_group_id: string;
  readonly kind: JobFileKind;
  readonly title: string | null;
  readonly had_chat_cleared_content: number;
  readonly created_at: string;
}

export const DRIVE_ROLE_RANK: Readonly<Record<string, number>> = {
  publishedReader: 1,
  reader: 1,
  commenter: 2,
  writer: 3,
  fileOrganizer: 4,
  organizer: 5,
  owner: 6,
};

export function isActivePermission(permission: DrivePermission, nowMs = Date.now()): boolean {
  if (permission.deleted === true) return false;
  if (permission.expirationTime !== undefined && Date.parse(permission.expirationTime) <= nowMs) return false;
  return true;
}

export function canonicalFileUrl(fileId: string, kind: JobFileKind): string {
  switch (kind) {
    case 'doc':
      return `https://docs.google.com/document/d/${fileId}/edit`;
    case 'sheet':
      return `https://docs.google.com/spreadsheets/d/${fileId}/edit`;
    case 'slide':
      return `https://docs.google.com/presentation/d/${fileId}/edit`;
    case 'form':
      return `https://docs.google.com/forms/d/${fileId}/edit`;
  }
}

export async function getJobFolderRow(agentGroupId: string): Promise<JobFolderRow | undefined> {
  return getDb().get<JobFolderRow>('SELECT * FROM gws_ea_job_folders WHERE agent_group_id=?', agentGroupId);
}

export async function getOwnedJobFile(fileId: string, agentGroupId: string): Promise<JobFileRow | undefined> {
  return getDb().get<JobFileRow>(
    'SELECT * FROM gws_ea_job_files WHERE file_id=? AND agent_group_id=?',
    fileId,
    agentGroupId,
  );
}

export async function assertNotOtherJobFile(fileId: string, agentGroupId: string): Promise<void> {
  const ownerRow = await getDb().get<{ agent_group_id: string }>(
    'SELECT agent_group_id FROM gws_ea_job_files WHERE file_id=?',
    fileId,
  );
  if (ownerRow && ownerRow.agent_group_id !== agentGroupId) {
    throw forbidden('That file belongs to another job and cannot be opened from this chat.');
  }
}

export async function requireOwnedJobFile(
  fileId: string,
  agentGroupId: string,
  expectedKind?: JobFileKind,
): Promise<JobFileRow> {
  const row = await getOwnedJobFile(fileId, agentGroupId);
  if (!row) throw forbidden('Only files made for this job may be edited, commented on, exported or shared.');
  if (expectedKind !== undefined && row.kind !== expectedKind) {
    throw invalidArgs(`File ${fileId} is a ${row.kind}, not a ${expectedKind}.`);
  }
  return row;
}

function isEstablishedFolder(folder: JobFolderRow | undefined): folder is JobFolderRow {
  return folder !== undefined && (folder.state === 'ready' || folder.state === 'legacy');
}

function checkExpectedKind(fileId: string, actual: JobFileKind, expectedKind: JobFileKind | undefined): void {
  if (expectedKind !== undefined && actual !== expectedKind) {
    throw invalidArgs(`File ${fileId} is a ${actual}, not a ${expectedKind}.`);
  }
}

/**
 * Resolves a Drive file ID against this job's Workspace boundary:
 * 1. Always refuses files registered to another job (`gws_ea_job_files`).
 * 2. Matches files created by this job (`source: 'owned'`).
 * 3. Matches direct Workspace files and Drive shortcuts currently living inside
 *    this job's Drive folder (`state: 'ready' | 'legacy'`, non-trashed folder).
 * Returns `undefined` when the file is outside this job's folder.
 */
export async function resolveJobWorkspaceFile(
  drive: DriveApi,
  requestedFileId: string,
  agentGroupId: string,
  expectedKind?: JobFileKind,
): Promise<JobWorkspaceFile | undefined> {
  await assertNotOtherJobFile(requestedFileId, agentGroupId);
  const owned = await getOwnedJobFile(requestedFileId, agentGroupId);
  if (owned) {
    checkExpectedKind(requestedFileId, owned.kind, expectedKind);
    return {
      fileId: owned.file_id,
      kind: owned.kind,
      source: 'owned',
      title: owned.title,
      hadPrivateHistory: owned.had_chat_cleared_content === 1,
    };
  }

  const folder = await getJobFolderRow(agentGroupId);
  if (!isEstablishedFolder(folder)) return undefined;

  const folderFile = await drive.getFile(folder.folder_id);
  if (!folderFile || folderFile.trashed === true || folderFile.mimeType !== FOLDER_MIME_TYPE) {
    return undefined;
  }

  const live = await drive.getFile(requestedFileId);
  if (!live || live.trashed === true) return undefined;

  // Caller passed the Drive ID of a shortcut sitting directly inside this job's folder.
  if (live.mimeType === SHORTCUT_MIME_TYPE) {
    if (!live.parents?.includes(folder.folder_id)) return undefined;
    const targetId = live.shortcutDetails?.targetId;
    if (!targetId) return undefined;
    await assertNotOtherJobFile(targetId, agentGroupId);
    const ownedTarget = await getOwnedJobFile(targetId, agentGroupId);
    if (ownedTarget) {
      checkExpectedKind(targetId, ownedTarget.kind, expectedKind);
      return {
        fileId: ownedTarget.file_id,
        kind: ownedTarget.kind,
        source: 'owned',
        title: ownedTarget.title,
        hadPrivateHistory: ownedTarget.had_chat_cleared_content === 1,
      };
    }
    const target = await drive.getFile(targetId);
    if (!target || target.trashed === true || target.mimeType === SHORTCUT_MIME_TYPE) return undefined;
    const targetKind = mimeTypeToJobFileKind(target.mimeType);
    if (!targetKind) return undefined;
    checkExpectedKind(targetId, targetKind, expectedKind);
    return {
      fileId: target.id,
      kind: targetKind,
      source: 'shortcut',
      title: target.name ?? live.name ?? null,
      hadPrivateHistory: true,
      shortcutId: live.id,
    };
  }

  const kind = mimeTypeToJobFileKind(live.mimeType);
  if (!kind) return undefined;

  // Direct file placed inside this job's folder (e.g. by the principal or main).
  if (live.parents?.includes(folder.folder_id)) {
    checkExpectedKind(live.id, kind, expectedKind);
    return {
      fileId: live.id,
      kind,
      source: 'folder',
      title: live.name ?? null,
      hadPrivateHistory: true,
    };
  }

  // Target file linked via a Drive shortcut inside this job's folder.
  const children = await drive.listChildren(folder.folder_id);
  const shortcut = children.find(
    (child) =>
      child.mimeType === SHORTCUT_MIME_TYPE && child.trashed !== true && child.shortcutDetails?.targetId === live.id,
  );
  if (!shortcut) return undefined;
  checkExpectedKind(live.id, kind, expectedKind);
  return {
    fileId: live.id,
    kind,
    source: 'shortcut',
    title: live.name ?? shortcut.name ?? null,
    hadPrivateHistory: true,
    shortcutId: shortcut.id,
  };
}

/**
 * Requires `fileId` to be accessible in this job's Workspace folder (created by this job,
 * placed directly in its job folder, or linked via a Drive shortcut inside its job folder).
 */
export async function requireJobWorkspaceFile(
  drive: DriveApi,
  fileId: string,
  agentGroupId: string,
  expectedKind?: JobFileKind,
): Promise<JobWorkspaceFile> {
  const resolved = await resolveJobWorkspaceFile(drive, fileId, agentGroupId, expectedKind);
  if (!resolved) {
    throw forbidden(
      "That file is not in this job's folder. For an external file shared with the assistant, use workspace_link_file to add a shortcut to the job folder first; for a file owned by the principal or assistant, ask main or the principal to add it or a shortcut to this job's folder in Google Drive.",
    );
  }
  return resolved;
}

/**
 * True when `file` is owned by the assistant or any principal address (or when Drive did not
 * supply an owner list, failing closed so principal/assistant files can never be auto-linked).
 */
export async function isOwnedByPrincipalOrAssistant(drive: DriveApi, file: DriveFile): Promise<boolean> {
  if (!file.owners || file.owners.length === 0) return true;
  const [profile, principal] = await Promise.all([getGwsEaProfile(), loadPrincipalRecognizer()]);
  const protectedAddresses = new Set(
    [...assistantOwnAddresses(profile), ...principal.listed].map((address) => address.toLowerCase()),
  );
  const protectedPermIds = new Set(
    (await Promise.all([...protectedAddresses].map((email) => drive.permissionId(email)))).filter(
      (id): id is string => id !== undefined,
    ),
  );
  return file.owners.some(
    (owner) =>
      (owner.permissionId !== undefined && protectedPermIds.has(owner.permissionId)) ||
      (owner.emailAddress !== undefined && protectedAddresses.has(owner.emailAddress.toLowerCase())),
  );
}

/**
 * Lists every Workspace file accessible in this job's folder: job-created files (`gws_ea_job_files`)
 * merged with live direct files and Drive shortcuts inside the job folder, excluding trashed
 * entries and files owned by other jobs.
 */
export async function listJobWorkspaceFiles(
  drive: DriveApi,
  agentGroupId: string,
  limit: number,
): Promise<ListedJobWorkspaceFile[]> {
  const ownedRows = await listOwnedJobFiles(agentGroupId, limit);
  const results: ListedJobWorkspaceFile[] = [];
  const seen = new Set<string>();
  for (const row of ownedRows) {
    seen.add(row.file_id);
    results.push({
      file: row.file_id,
      kind: row.kind,
      title: row.title,
      url: canonicalFileUrl(row.file_id, row.kind),
      source: 'owned',
      created_at: row.created_at,
    });
  }
  if (results.length >= limit) return results.slice(0, limit);

  const folder = await getJobFolderRow(agentGroupId);
  if (!isEstablishedFolder(folder)) return results;

  const folderFile = await drive.getFile(folder.folder_id);
  if (!folderFile || folderFile.trashed === true || folderFile.mimeType !== FOLDER_MIME_TYPE) {
    return results;
  }

  const [children, otherJobRows] = await Promise.all([
    drive.listChildren(folder.folder_id),
    getDb().all<{ file_id: string }>('SELECT file_id FROM gws_ea_job_files WHERE agent_group_id != ?', agentGroupId),
  ]);
  const otherJobIds = new Set(otherJobRows.map((row) => row.file_id));

  for (const child of children) {
    if (results.length >= limit) break;
    if (child.trashed === true) continue;
    if (child.mimeType === SHORTCUT_MIME_TYPE) {
      const targetId = child.shortcutDetails?.targetId;
      if (!targetId || otherJobIds.has(targetId) || seen.has(targetId)) continue;
      const target = await drive.getFile(targetId);
      if (!target || target.trashed === true || target.mimeType === SHORTCUT_MIME_TYPE) continue;
      const targetKind = mimeTypeToJobFileKind(target.mimeType);
      if (!targetKind) continue;
      seen.add(target.id);
      results.push({
        file: target.id,
        kind: targetKind,
        title: target.name ?? child.name ?? null,
        url: canonicalFileUrl(target.id, targetKind),
        source: 'shortcut',
        shortcut_id: child.id,
        created_at: target.modifiedTime ?? null,
      });
      continue;
    }
    if (otherJobIds.has(child.id) || seen.has(child.id)) continue;
    const childKind = mimeTypeToJobFileKind(child.mimeType);
    if (!childKind) continue;
    seen.add(child.id);
    results.push({
      file: child.id,
      kind: childKind,
      title: child.name ?? null,
      url: canonicalFileUrl(child.id, childKind),
      source: 'folder',
      created_at: child.modifiedTime ?? null,
    });
  }
  return results;
}

/**
 * Adds a Drive shortcut inside this job's folder pointing to an external Workspace file
 * (Doc, Sheet, Slide, or Form) that is NOT owned by the principal, the assistant, or another job.
 * Idempotent if the file is already owned or already present/linked in the job folder.
 */
export async function linkExternalFileToJobFolder(
  drive: DriveApi,
  options: GoogleClientOptions,
  agentGroupId: string,
  chat: Chat,
  requestedFileId: string,
): Promise<LinkedJobFileResult> {
  const existing = await resolveJobWorkspaceFile(drive, requestedFileId, agentGroupId);
  if (existing) {
    return {
      fileId: existing.fileId,
      kind: existing.kind,
      source: existing.source,
      title: existing.title,
      alreadyLinked: true,
      ...(existing.shortcutId === undefined ? {} : { shortcutId: existing.shortcutId }),
    };
  }

  const live = await drive.getFile(requestedFileId);
  if (!live || live.trashed === true) {
    throw forbidden(
      'That file could not be opened in Google Drive. Ask the owner to share it with the assistant first.',
    );
  }
  if (live.mimeType === SHORTCUT_MIME_TYPE) {
    throw invalidArgs('Pass the target Google Workspace file ID, not a Drive shortcut.');
  }
  const kind = mimeTypeToJobFileKind(live.mimeType);
  if (!kind) {
    throw invalidArgs('Only Google Docs, Sheets, Slides, and Forms can be linked to this job folder.');
  }

  if (await isOwnedByPrincipalOrAssistant(drive, live)) {
    throw forbidden(
      'Files owned by the principal or assistant cannot be linked by a job agent. Ask main or the principal to add the file or a shortcut to this job folder in Google Drive.',
    );
  }

  const folder = await ensureJobFolder(drive, options, agentGroupId, chat);
  // Re-check idempotently after ensureJobFolder in case a parallel call or user added it.
  if (live.parents?.includes(folder.folder_id)) {
    return {
      fileId: live.id,
      kind,
      source: 'folder',
      title: live.name ?? null,
      alreadyLinked: true,
    };
  }
  const children = await drive.listChildren(folder.folder_id);
  const existingShortcut = children.find(
    (child) =>
      child.mimeType === SHORTCUT_MIME_TYPE && child.trashed !== true && child.shortcutDetails?.targetId === live.id,
  );
  if (existingShortcut) {
    return {
      fileId: live.id,
      kind,
      source: 'shortcut',
      title: live.name ?? existingShortcut.name ?? null,
      alreadyLinked: true,
      shortcutId: existingShortcut.id,
    };
  }

  const shortcutName = (live.name?.replace(/[\r\n\t]+/gu, ' ').trim() || `Linked ${kind}`).slice(0, 120);
  const created = await drive.createShortcut({
    name: shortcutName,
    targetId: live.id,
    parents: [folder.folder_id],
    ignoreDefaultVisibility: true,
  });
  return {
    fileId: live.id,
    kind,
    source: 'shortcut',
    title: live.name ?? null,
    alreadyLinked: false,
    shortcutId: created.id,
  };
}

export async function listOwnedJobFiles(agentGroupId: string, limit: number): Promise<JobFileRow[]> {
  return getDb().all<JobFileRow>(
    'SELECT * FROM gws_ea_job_files WHERE agent_group_id=? ORDER BY created_at DESC, file_id DESC LIMIT ?',
    agentGroupId,
    limit,
  );
}

export async function recordOwnedJobFile(input: {
  readonly fileId: string;
  readonly agentGroupId: string;
  readonly kind: JobFileKind;
  readonly title: string | null;
  readonly hadChatClearedContent: boolean;
  readonly createdAt?: string;
}): Promise<void> {
  await getDb().run(
    `INSERT INTO gws_ea_job_files (file_id, agent_group_id, kind, title, had_chat_cleared_content, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(file_id) DO UPDATE SET
       title = COALESCE(excluded.title, gws_ea_job_files.title),
       had_chat_cleared_content = CASE
         WHEN gws_ea_job_files.had_chat_cleared_content = 1 OR excluded.had_chat_cleared_content = 1 THEN 1
         ELSE 0
       END`,
    input.fileId,
    input.agentGroupId,
    input.kind,
    input.title,
    input.hadChatClearedContent ? 1 : 0,
    input.createdAt ?? new Date().toISOString(),
  );
}

export async function markFileChatClearedHistory(fileId: string): Promise<void> {
  await getDb().run('UPDATE gws_ea_job_files SET had_chat_cleared_content = 1 WHERE file_id = ?', fileId);
}

async function assistantIdentity(drive: DriveApi): Promise<{
  readonly addresses: ReadonlySet<string>;
  readonly permissionIds: ReadonlySet<string>;
}> {
  const addresses = new Set(assistantOwnAddresses(await getGwsEaProfile()).map((address) => address.toLowerCase()));
  const permissionIds = new Set(
    (await Promise.all([...addresses].map((email) => drive.permissionId(email)))).filter(
      (id): id is string => id !== undefined,
    ),
  );
  return { addresses, permissionIds };
}

function matchesAccount(
  permission: DrivePermission,
  addresses: ReadonlySet<string>,
  permissionIds: ReadonlySet<string>,
): boolean {
  if (permission.type !== 'user') return false;
  if (permissionIds.has(permission.id)) return true;
  return permission.emailAddress !== undefined && addresses.has(permission.emailAddress.toLowerCase());
}

function jobsRootName(assistantName: string | null): string {
  const clean = assistantName?.trim();
  return clean ? `Jobs · ${clean}` : 'Jobs';
}

function jobFolderName(chatName: string | null | undefined): string {
  const clean = chatName?.replace(/[\r\n\t]+/gu, ' ').trim();
  if (clean) return clean.slice(0, 80);
  return 'Documents';
}

async function verifyUnsharedRootFolder(
  drive: DriveApi,
  id: string,
  assistant: { readonly addresses: ReadonlySet<string>; readonly permissionIds: ReadonlySet<string> },
): Promise<boolean> {
  const existing = await drive.getFile(id);
  if (!existing) return false;
  if (existing.mimeType !== FOLDER_MIME_TYPE) {
    throw forbidden('The Jobs root folder in Google Drive is no longer a folder. Ask main to check Drive.');
  }
  if (existing.trashed === true) {
    await drive.updateFile(id, { trashed: false });
  }
  const permissions = (await drive.listPermissions(id)).filter((permission) => isActivePermission(permission));
  if (permissions.length === 0) {
    throw forbidden('Google returned an empty access list for the Jobs root folder. Ask main to check Drive.');
  }
  for (const permission of permissions) {
    if (!matchesAccount(permission, assistant.addresses, assistant.permissionIds)) {
      throw forbidden(
        'The Jobs root folder in Google Drive is shared with another account, which breaks job isolation. Ask main to check Drive.',
      );
    }
  }
  return true;
}

let inFlightJobsRoot: Promise<string> | undefined;

async function ensureJobsRootFolderOnce(drive: DriveApi, options: GoogleClientOptions): Promise<string> {
  const now = new Date().toISOString();
  let rootId = await getJobsRootFolder();
  if (rootId === null) {
    const candidateId = await generateDriveFileId(options);
    rootId = await reserveJobsRootFolder(candidateId, now);
  }

  const profile = await getGwsEaProfile();
  const assistant = await assistantIdentity(drive);

  if (await verifyUnsharedRootFolder(drive, rootId, assistant)) return rootId;

  const attemptCreate = async (id: string, allowReplace: boolean): Promise<string> => {
    try {
      await drive.createFile({
        id,
        name: jobsRootName(profile.assistant_display_name),
        mimeType: FOLDER_MIME_TYPE,
        writersCanShare: false,
        ignoreDefaultVisibility: true,
      });
    } catch (error) {
      if (error instanceof GoogleApiError && error.status === 409) {
        if (await verifyUnsharedRootFolder(drive, id, assistant)) return id;
        if (allowReplace) {
          const replacement = await generateDriveFileId(options);
          const winning = await replaceJobsRootFolder(id, replacement, new Date().toISOString());
          if (winning !== id) {
            if (await verifyUnsharedRootFolder(drive, winning, assistant)) return winning;
            return attemptCreate(winning, false);
          }
        }
        throw forbidden(
          'The Jobs root folder is unconfirmed in Google Drive. Ask main to check Drive before creating files.',
        );
      }
      if (error instanceof GoogleApiError && error.retryable) {
        throw new Error('The Jobs root folder is unconfirmed. Ask main to check Drive before repeating.', {
          cause: error,
        });
      }
      throw error;
    }
    if (!(await verifyUnsharedRootFolder(drive, id, assistant))) {
      throw forbidden('The newly created Jobs root folder could not be verified. Ask main to check Drive.');
    }
    return id;
  };

  return attemptCreate(rootId, true);
}

/**
 * Ensures the singleton unshared `Jobs` root folder exists outside `GWS_EA_HOME_FOLDER_ID`.
 * Coalesces concurrent local callers and uses DB CAS so two jobs never create duplicate roots.
 */
export async function ensureJobsRootFolder(drive: DriveApi, options: GoogleClientOptions): Promise<string> {
  if (inFlightJobsRoot !== undefined) return inFlightJobsRoot;
  const run = ensureJobsRootFolderOnce(drive, options).finally(() => {
    if (inFlightJobsRoot === run) inFlightJobsRoot = undefined;
  });
  inFlightJobsRoot = run;
  return run;
}

async function updateFolderRow(
  agentGroupId: string,
  changes: {
    readonly state: JobFolderState;
    readonly parentFolderId?: string | null;
    readonly principalEmail?: string | null;
    readonly principalPermissionId?: string | null;
  },
): Promise<JobFolderRow> {
  const now = new Date().toISOString();
  const existing = await getJobFolderRow(agentGroupId);
  if (!existing) throw new Error('The job folder record disappeared.');
  await getDb().run(
    `UPDATE gws_ea_job_folders
     SET state = ?, parent_folder_id = ?, principal_email = ?, principal_permission_id = ?, updated_at = ?
     WHERE agent_group_id = ?`,
    changes.state,
    changes.parentFolderId !== undefined ? changes.parentFolderId : existing.parent_folder_id,
    changes.principalEmail !== undefined ? changes.principalEmail : existing.principal_email,
    changes.principalPermissionId !== undefined ? changes.principalPermissionId : existing.principal_permission_id,
    now,
    agentGroupId,
  );
  const updated = await getJobFolderRow(agentGroupId);
  if (!updated) throw new Error('The job folder record disappeared.');
  return updated;
}

async function resolvePrincipalEmailForNewJob(chat: Chat): Promise<string> {
  const principal = await loadPrincipalRecognizer();
  if (principal.listed.length === 0) {
    throw forbidden('The principal has no configured email address yet. Ask main before creating files.');
  }
  const requested = chat.principal_email ?? null;
  if (requested !== null) {
    const matched = principal.listed.find((address) => address.toLowerCase() === requested.toLowerCase());
    if (!matched) {
      throw forbidden(
        'The principal email set on this chat is no longer in the principal profile. Ask main to supply the current principal_email.',
      );
    }
    return matched;
  }
  if (principal.listed.length === 1) {
    return principal.listed[0]!;
  }
  throw forbidden(
    'The principal has multiple email addresses; ask main via tell_main to set principal_email for this chat before creating files.',
  );
}

/**
 * Ensures the job has a ready folder in Google Drive and returns its record.
 * - Legacy jobs keep their existing folder under the home folder.
 * - New jobs get an isolated subfolder under the unshared `Jobs` root with `writer`
 *   granted exclusively to the single selected `principal_email`.
 * - `refused` and `blocked` folders re-check live Drive state on subsequent attempts
 *   so remediated permissions, restored folders, or corrected `principal_email` recover cleanly.
 */
export async function ensureJobFolder(
  drive: DriveApi,
  options: GoogleClientOptions,
  agentGroupId: string,
  chat: Chat,
): Promise<JobFolderRow> {
  let row = await getJobFolderRow(agentGroupId);

  // Legacy job folders created before Phase 2 preserve their existing behavior.
  if (row?.state === 'legacy') {
    const existing = await drive.getFile(row.folder_id);
    if (existing) {
      if (existing.trashed === true) await drive.updateFile(row.folder_id, { trashed: false });
      return row;
    }
    const home = (await getDb().hasTable('gws_ea_workspace_folder')) ? (await getHomeFolder()).folderId : null;
    try {
      await drive.createFile({
        id: row.folder_id,
        name: 'Documents',
        mimeType: FOLDER_MIME_TYPE,
        ...(home === null ? {} : { parents: [home] }),
      });
    } catch (error) {
      if (error instanceof GoogleApiError && error.status === 409) {
        if (await drive.getFile(row.folder_id)) return row;
        throw forbidden(
          'The documents folder is unconfirmed. Its saved ID is kept; no different folder was made. Ask main to check Drive.',
        );
      }
      if (error instanceof GoogleApiError && error.retryable) {
        throw new Error(
          'The documents folder creation is unconfirmed. Its saved ID will be reused; check request_status before asking again.',
          { cause: error },
        );
      }
      throw error;
    }
    return row;
  }

  const principal = await loadPrincipalRecognizer();

  if (!row) {
    const principalEmail = await resolvePrincipalEmailForNewJob(chat);
    const jobsRootId = await ensureJobsRootFolder(drive, options);
    const folderId = await generateDriveFileId(options);
    const now = new Date().toISOString();
    await getDb().run(
      `INSERT INTO gws_ea_job_folders (
         agent_group_id, folder_id, parent_folder_id, state, principal_email, principal_permission_id, created_at, updated_at
       )
       VALUES (?, ?, ?, 'reserved', ?, NULL, ?, ?)
       ON CONFLICT(agent_group_id) DO NOTHING`,
      agentGroupId,
      folderId,
      jobsRootId,
      principalEmail,
      now,
      now,
    );
    row = await getJobFolderRow(agentGroupId);
    if (!row) throw new Error('Failed to reserve job folder record.');
  }

  // If no principal grant was ever established yet and main updated chat.principal_email
  // to a valid listed address, allow re-pinning cleanly so a refused folder can recover.
  if (row.principal_permission_id === null && chat.principal_email) {
    const updatedChoice = principal.listed.find(
      (address) => address.toLowerCase() === chat.principal_email!.toLowerCase(),
    );
    if (
      updatedChoice !== undefined &&
      (row.principal_email === null || row.principal_email.toLowerCase() !== updatedChoice.toLowerCase())
    ) {
      row = await updateFolderRow(agentGroupId, {
        state: row.state === 'reserved' ? 'reserved' : 'grant_pending',
        principalEmail: updatedChoice,
      });
    }
  }

  // Validate pinned principal identity is in the current principal profile.
  // Keep `reserved` untouched when the Drive folder has not been created yet so correcting
  // `principal_email` can still resume folder creation using the saved Drive ID.
  if (
    row.principal_email === null ||
    !principal.listed.some((address) => address.toLowerCase() === row!.principal_email!.toLowerCase())
  ) {
    if (row.state !== 'blocked' && row.state !== 'reserved') {
      await updateFolderRow(agentGroupId, { state: 'blocked' });
    }
    throw forbidden(
      'The principal email pinned to this job folder is no longer in the principal profile. Ask main to review Drive access.',
    );
  }

  const assistant = await assistantIdentity(drive);
  const pinnedEmail = row.principal_email;
  const pinnedAddresses = new Set([pinnedEmail.toLowerCase()]);
  const pinnedPermId = await drive.permissionId(pinnedEmail);
  const pinnedPermIds = new Set(pinnedPermId ? [pinnedPermId] : []);

  // Use this folder's recorded parent root if it still exists and is isolated; otherwise ensure the current Jobs root.
  let expectedParentId: string;
  if (row.parent_folder_id !== null && (await verifyUnsharedRootFolder(drive, row.parent_folder_id, assistant))) {
    expectedParentId = row.parent_folder_id;
  } else {
    expectedParentId = await ensureJobsRootFolder(drive, options);
  }

  const verifyIsolatedAcl = (permissions: readonly DrivePermission[]): DrivePermission | undefined => {
    const active = permissions.filter((permission) => isActivePermission(permission));
    if (active.length === 0) {
      throw forbidden('Google returned an empty access list for this job folder. Ask main to check Drive.');
    }
    let principalGrant: DrivePermission | undefined;
    for (const permission of active) {
      if (matchesAccount(permission, assistant.addresses, assistant.permissionIds)) continue;
      if (matchesAccount(permission, pinnedAddresses, pinnedPermIds)) {
        principalGrant = permission;
        continue;
      }
      throw forbidden(
        'This job folder is shared with another account outside isolation. Ask main to review Drive access.',
      );
    }
    return principalGrant;
  };

  const verifyFolderFile = async (file: Awaited<ReturnType<DriveApi['getFile']>>, parentId: string): Promise<void> => {
    if (!file || file.mimeType !== FOLDER_MIME_TYPE) {
      throw forbidden('The job folder is missing or no longer a folder in Google Drive. Ask main to check Drive.');
    }
    if (file.trashed === true) {
      await drive.updateFile(row!.folder_id, { trashed: false });
    }
    if (!file.parents?.includes(parentId)) {
      throw forbidden('The job folder is no longer inside the isolated Jobs root. Ask main to check Drive.');
    }
  };

  if (row.state === 'reserved') {
    const existing = await drive.getFile(row.folder_id);
    if (!existing) {
      const group = await getMessagingGroup(chat.messaging_group_id);
      try {
        await drive.createFile({
          id: row.folder_id,
          name: jobFolderName(group?.name),
          mimeType: FOLDER_MIME_TYPE,
          parents: [expectedParentId],
          writersCanShare: false,
          ignoreDefaultVisibility: true,
        });
      } catch (error) {
        if (error instanceof GoogleApiError && error.status === 409) {
          const recovered = await drive.getFile(row.folder_id);
          if (!recovered) {
            throw forbidden(
              'The job folder is unconfirmed. Its saved ID is kept; no different folder was made. Ask main to check Drive.',
            );
          }
          try {
            await verifyFolderFile(recovered, expectedParentId);
          } catch (verifyError) {
            if (verifyError instanceof ActionRefusal) await updateFolderRow(agentGroupId, { state: 'blocked' });
            throw verifyError;
          }
        } else if (error instanceof GoogleApiError && error.retryable) {
          throw new Error(
            'The job folder creation is unconfirmed. Its saved ID will be reused; check request_status before asking again.',
            { cause: error },
          );
        } else {
          throw error;
        }
      }
    } else {
      try {
        await verifyFolderFile(existing, expectedParentId);
      } catch (error) {
        if (error instanceof ActionRefusal) await updateFolderRow(agentGroupId, { state: 'blocked' });
        throw error;
      }
    }
    row = await updateFolderRow(agentGroupId, { state: 'grant_pending', parentFolderId: expectedParentId });
  }

  // `grant_pending`, `refused`, and `blocked` (when no principal grant was ever recorded yet)
  // re-check Drive and try establishing the writer grant so creating the Google account,
  // relaxing org sharing policy, removing a stray share, or updating `principal_email` recovers cleanly.
  if (
    row.state === 'grant_pending' ||
    row.state === 'refused' ||
    (row.state === 'blocked' && row.principal_permission_id === null)
  ) {
    const existing = await drive.getFile(row.folder_id);
    try {
      await verifyFolderFile(existing, expectedParentId);
    } catch (error) {
      if (error instanceof ActionRefusal) await updateFolderRow(agentGroupId, { state: 'blocked' });
      throw error;
    }
    const permissions = await drive.listPermissions(row.folder_id);
    let principalGrant: DrivePermission | undefined;
    try {
      principalGrant = verifyIsolatedAcl(permissions);
    } catch (error) {
      if (error instanceof ActionRefusal) await updateFolderRow(agentGroupId, { state: 'blocked' });
      throw error;
    }
    if (!principalGrant || (DRIVE_ROLE_RANK[principalGrant.role] ?? 0) < DRIVE_ROLE_RANK.writer!) {
      try {
        principalGrant = await drive.createPermission(row.folder_id, {
          type: 'user',
          emailAddress: pinnedEmail,
          role: 'writer',
        });
      } catch (error) {
        if (isShareRefusal(error)) {
          await updateFolderRow(agentGroupId, { state: 'refused' });
          throw forbidden(
            `Google refused sharing this job folder with ${pinnedEmail}. Ask main to check the principal email and Drive sharing policy.`,
          );
        }
        throw error;
      }
    }
    row = await updateFolderRow(agentGroupId, {
      state: 'ready',
      parentFolderId: expectedParentId,
      principalPermissionId: principalGrant.id,
    });
    return row;
  }

  // `ready` and `blocked`: live-verify Drive state; if a previously blocked folder has been remediated
  // (restored, extra share removed, principal restored), recover cleanly back to `ready`!
  const existing = await drive.getFile(row.folder_id);
  try {
    await verifyFolderFile(existing, expectedParentId);
  } catch (error) {
    if (error instanceof ActionRefusal && row.state !== 'blocked') {
      await updateFolderRow(agentGroupId, { state: 'blocked' });
    }
    throw error;
  }
  const permissions = await drive.listPermissions(row.folder_id);
  let principalGrant: DrivePermission | undefined;
  try {
    principalGrant = verifyIsolatedAcl(permissions);
  } catch (error) {
    if (error instanceof ActionRefusal && row.state !== 'blocked') {
      await updateFolderRow(agentGroupId, { state: 'blocked' });
    }
    throw error;
  }
  if (!principalGrant || (DRIVE_ROLE_RANK[principalGrant.role] ?? 0) < DRIVE_ROLE_RANK.writer!) {
    if (row.state !== 'blocked') {
      await updateFolderRow(agentGroupId, { state: 'blocked' });
    }
    throw forbidden(
      `The principal grant for ${pinnedEmail} on this job folder was removed. Ask main to review Drive access.`,
    );
  }
  if (row.state === 'blocked') {
    row = await updateFolderRow(agentGroupId, {
      state: 'ready',
      parentFolderId: expectedParentId,
      principalPermissionId: principalGrant.id,
    });
  }
  return row;
}
