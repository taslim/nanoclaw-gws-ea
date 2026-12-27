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
  generateDriveFileId,
  isShareRefusal,
  type DriveApi,
  type DrivePermission,
} from '../gws-ea-workspace/drive-api.js';

export type JobFileKind = 'doc' | 'sheet' | 'slide' | 'form';
export type JobFolderState = 'legacy' | 'reserved' | 'grant_pending' | 'ready' | 'refused' | 'blocked';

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
