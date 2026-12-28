/**
 * The Drive calls the host makes with its own Drive token. No client library:
 * each request is one `fetch` with the token in its header, so the token never
 * reaches a container or an argument list. A share names one person, never a
 * group, and never asks Google to email them.
 *
 * A leaf: it loads no module's entry point, so any module can reach Drive
 * through it. Tests use a fake with the same interface
 * (`testing/fake-drive.ts`).
 */
import { isRecord } from '../../gws-ea/validation.js';
import { GoogleApiError, googleJson, type GoogleClientOptions } from '../gws-ea-inbox/gmail-api.js';

export const FOLDER_MIME_TYPE = 'application/vnd.google-apps.folder';
export const SHORTCUT_MIME_TYPE = 'application/vnd.google-apps.shortcut';

export interface DriveShortcutDetails {
  readonly targetId?: string;
  readonly targetMimeType?: string;
}

export interface DriveUser {
  readonly emailAddress?: string;
  readonly permissionId?: string;
}

export interface DriveFile {
  readonly id: string;
  readonly name?: string;
  readonly mimeType?: string;
  /** In the trash, from where it can be restored. A file deleted for good is not found at all. */
  readonly trashed?: boolean;
  readonly parents?: readonly string[];
  /** Drive shows the owners to anyone who can see the file. */
  readonly owners?: readonly DriveUser[];
  /** Who shared the file with the assistant, when someone did. */
  readonly sharingUser?: DriveUser;
  readonly sharedWithMeTime?: string;
  /** Whether the assistant can change who has access; only then can it read the full access list. */
  readonly canShare?: boolean;
  readonly modifiedTime?: string;
  readonly lastModifyingUser?: DriveUser;
  /** Monotonically increasing server-side version counter returned by Drive v3. */
  readonly version?: string;
  /** Present on `application/vnd.google-apps.shortcut` entries. */
  readonly shortcutDetails?: DriveShortcutDetails;
}

export interface DriveCommentReply {
  readonly id?: string;
  readonly content?: string;
  readonly htmlContent?: string;
  readonly action?: string;
  readonly modifiedTime?: string;
  readonly assigneeEmailAddress?: string;
  readonly mentionedEmailAddresses?: readonly string[];
}

/** Drive never says who wrote a comment by address, so the host never names them. */
export interface DriveComment {
  readonly id: string;
  /** Someone else's text. */
  readonly content?: string;
  readonly htmlContent?: string;
  /** The original text quoted by the comment, which can differ from the current document. */
  readonly quotedFileContent?: { readonly mimeType?: string; readonly value?: string };
  /** Non-deleted replies, whose contents become readable with a new file share too. */
  readonly replies?: readonly DriveCommentReply[];
  readonly resolved?: boolean;
  readonly createdTime?: string;
  /** When it or any of its replies last changed. */
  readonly modifiedTime?: string;
  /** Who it is assigned to, as an action item. */
  readonly assigneeEmailAddress?: string;
  readonly mentionedEmailAddresses?: readonly string[];
}

/** Where one person's access to a file comes from: the file itself, or a folder above it. */
export interface DrivePermissionDetail {
  readonly permissionType?: string;
  readonly role?: string;
  readonly inherited?: boolean;
  readonly inheritedFrom?: string;
}

export interface DrivePermission {
  /** For a person, the same id on every file: the id `permissionId` gives their address. */
  readonly id: string;
  /** `user`, `group`, `domain` or `anyone`. */
  readonly type: string;
  /** `owner`, `organizer`, `fileOrganizer`, `writer`, `commenter` or `reader`. */
  readonly role: string;
  /** The account's own address, which may differ from the address a share named. */
  readonly emailAddress?: string;
  readonly domain?: string;
  readonly deleted?: boolean;
  readonly expirationTime?: string;
  readonly view?: string;
  readonly permissionDetails?: readonly DrivePermissionDetail[];
}

export type ShareRole = 'reader' | 'commenter' | 'writer';

export type CreatePermissionInput =
  | { readonly type?: 'user'; readonly emailAddress: string; readonly role: ShareRole; readonly view?: 'published' }
  | { readonly type: 'anyone'; readonly role: ShareRole; readonly view?: 'published' };

/** Google Drive's hard `files.export` payload cap (10 MB). */
export const MAX_DRIVE_EXPORT_BYTES = 10 * 1024 * 1024;

/** Someone's request for access to a file, waiting for an approver. */
export interface DriveAccessProposal {
  readonly proposalId: string;
  readonly fileId?: string;
  readonly requesterEmailAddress?: string;
  readonly recipientEmailAddress?: string;
  /** The requester's own words: someone else's text. */
  readonly requestMessage?: string;
  readonly createTime?: string;
  readonly rolesAndViews: readonly { readonly role?: string; readonly view?: string }[];
}

export interface DriveApi {
  /** Undefined when the file no longer exists, or the assistant cannot see it. A trashed file still exists. */
  getFile(fileId: string): Promise<DriveFile | undefined>;
  /** Direct non-trashed children inside `folderId` (including shortcuts). */
  listChildren(folderId: string): Promise<DriveFile[]>;
  createFile(input: {
    /** A pre-generated native Drive ID. Supported for folders, not Google Docs documents. */
    readonly id?: string;
    readonly name: string;
    readonly mimeType: string;
    readonly parents?: readonly string[];
    readonly writersCanShare?: boolean;
    readonly ignoreDefaultVisibility?: boolean;
  }): Promise<DriveFile>;
  /** Create a Google Drive shortcut inside `parents` pointing to `targetId`. */
  createShortcut(input: {
    readonly name: string;
    readonly targetId: string;
    readonly parents: readonly string[];
    readonly ignoreDefaultVisibility?: boolean;
  }): Promise<DriveFile>;
  updateFile(
    fileId: string,
    changes: { readonly name?: string; readonly trashed?: boolean; readonly writersCanShare?: boolean },
  ): Promise<DriveFile>;
  /** Everyone with access to a file, access inherited from a folder above it and published views included. */
  listPermissions(fileId: string): Promise<DrivePermission[]>;
  /** Shares without Google emailing them; a share Google will not make throws a share refusal (`isShareRefusal`). */
  createPermission(fileId: string, input: CreatePermissionInput): Promise<DrivePermission>;
  /** Update an existing permission's role. */
  updatePermission(fileId: string, permissionId: string, input: { readonly role: ShareRole }): Promise<DrivePermission>;
  /** False when the permission was already gone. */
  deletePermission(fileId: string, permissionId: string): Promise<boolean>;
  /** The permission id Drive gives an address's account (Drive v2), so an alias matches its account's grant. */
  permissionId(emailAddress: string): Promise<string | undefined>;
  /** A file's pending requests for access; only someone who can share the file sees them. */
  listAccessProposals(fileId: string): Promise<DriveAccessProposal[]>;
  /** Resolved or not; never deleted ones. */
  listComments(fileId: string): Promise<DriveComment[]>;
  /** Post a reply (and/or resolve/reopen action) on an existing comment thread. */
  createCommentReply(
    fileId: string,
    commentId: string,
    input: { readonly content?: string; readonly action?: 'resolve' | 'reopen' },
  ): Promise<DriveCommentReply>;
  /** Export a Google Workspace file (Docs/Sheets/Slides) into a bounded binary payload. */
  exportFile(fileId: string, mimeType: string, options?: { readonly maxBytes?: number }): Promise<Buffer>;
}

/** Drive's 403 reasons that only ask the caller to slow down. */
const RATE_LIMITS: ReadonlySet<string> = new Set([
  'rateLimitExceeded',
  'userRateLimitExceeded',
  'sharingRateLimitExceeded',
  'dailyLimitExceeded',
]);

export function isDriveRateLimit(error: unknown): boolean {
  return error instanceof GoogleApiError && error.status === 403 && RATE_LIMITS.has(error.reason ?? '');
}

/**
 * Whether a failed share is Google's final answer for that address: a 400,
 * such as `invalidSharingRequest` for an address with no Google account, or
 * a 403 that is not a rate limit, such as the organization's sharing policy.
 * Asking again changes nothing until the address does. A rate limit, a
 * server error, an expired token or no answer at all is worth asking again.
 */
export function isShareRefusal(error: unknown): error is GoogleApiError {
  if (!(error instanceof GoogleApiError)) return false;
  return error.status === 400 || (error.status === 403 && !isDriveRateLimit(error));
}

// ---------------------------------------------------------------------------
// Response shapes: fields read are checked; anything else is ignored.
// ---------------------------------------------------------------------------

function unreadable(what: string): GoogleApiError {
  return new GoogleApiError(502, `Google Drive returned an unreadable ${what}`);
}

function textField<K extends string>(record: Record<string, unknown>, key: K): { readonly [P in K]?: string } {
  const value = record[key];
  return (typeof value === 'string' ? { [key]: value } : {}) as { readonly [P in K]?: string };
}

function booleanField<K extends string>(record: Record<string, unknown>, key: K): { readonly [P in K]?: boolean } {
  const value = record[key];
  return (typeof value === 'boolean' ? { [key]: value } : {}) as { readonly [P in K]?: boolean };
}

function toUser(value: unknown): DriveUser[] {
  return isRecord(value) ? [{ ...textField(value, 'emailAddress'), ...textField(value, 'permissionId') }] : [];
}

function toFile(value: unknown): DriveFile {
  if (!isRecord(value) || typeof value.id !== 'string') throw unreadable('file');
  const parents = Array.isArray(value.parents)
    ? value.parents.filter((parent): parent is string => typeof parent === 'string')
    : undefined;
  const sharingUser = toUser(value.sharingUser)[0];
  const lastModifyingUser = toUser(value.lastModifyingUser)[0];
  const canShare = isRecord(value.capabilities) ? booleanField(value.capabilities, 'canShare') : {};
  const shortcutDetails: DriveShortcutDetails | undefined = isRecord(value.shortcutDetails)
    ? {
        ...textField(value.shortcutDetails, 'targetId'),
        ...textField(value.shortcutDetails, 'targetMimeType'),
      }
    : undefined;
  return {
    id: value.id,
    ...textField(value, 'name'),
    ...textField(value, 'mimeType'),
    ...booleanField(value, 'trashed'),
    ...(parents === undefined ? {} : { parents }),
    ...(Array.isArray(value.owners) ? { owners: value.owners.flatMap(toUser) } : {}),
    ...(sharingUser === undefined ? {} : { sharingUser }),
    ...textField(value, 'sharedWithMeTime'),
    ...canShare,
    ...textField(value, 'modifiedTime'),
    ...(lastModifyingUser === undefined ? {} : { lastModifyingUser }),
    ...textField(value, 'version'),
    ...(shortcutDetails === undefined ? {} : { shortcutDetails }),
  };
}

function toDetail(value: unknown): DrivePermissionDetail[] {
  if (!isRecord(value)) return [];
  return [
    {
      ...textField(value, 'permissionType'),
      ...textField(value, 'role'),
      ...booleanField(value, 'inherited'),
      ...textField(value, 'inheritedFrom'),
    },
  ];
}

function toPermission(value: unknown): DrivePermission {
  if (
    !isRecord(value) ||
    typeof value.id !== 'string' ||
    typeof value.type !== 'string' ||
    typeof value.role !== 'string'
  ) {
    throw unreadable('permission');
  }
  return {
    id: value.id,
    type: value.type,
    role: value.role,
    ...textField(value, 'emailAddress'),
    ...textField(value, 'domain'),
    ...booleanField(value, 'deleted'),
    ...textField(value, 'expirationTime'),
    ...textField(value, 'view'),
    ...(Array.isArray(value.permissionDetails) ? { permissionDetails: value.permissionDetails.flatMap(toDetail) } : {}),
  };
}

function toProposal(value: unknown): DriveAccessProposal[] {
  if (!isRecord(value) || typeof value.proposalId !== 'string') return [];
  const rolesAndViews = Array.isArray(value.rolesAndViews)
    ? value.rolesAndViews.flatMap((entry) =>
        isRecord(entry) ? [{ ...textField(entry, 'role'), ...textField(entry, 'view') }] : [],
      )
    : [];
  return [
    {
      proposalId: value.proposalId,
      ...textField(value, 'fileId'),
      ...textField(value, 'requesterEmailAddress'),
      ...textField(value, 'recipientEmailAddress'),
      ...textField(value, 'requestMessage'),
      ...textField(value, 'createTime'),
      rolesAndViews,
    },
  ];
}

function toCommentReply(value: unknown): DriveCommentReply | undefined {
  if (!isRecord(value) || value.deleted === true) return undefined;
  const mentioned = Array.isArray(value.mentionedEmailAddresses)
    ? value.mentionedEmailAddresses.filter((address): address is string => typeof address === 'string')
    : undefined;
  return {
    ...textField(value, 'id'),
    ...textField(value, 'content'),
    ...textField(value, 'htmlContent'),
    ...textField(value, 'action'),
    ...textField(value, 'modifiedTime'),
    ...textField(value, 'assigneeEmailAddress'),
    ...(mentioned === undefined ? {} : { mentionedEmailAddresses: mentioned }),
  };
}

function toComment(value: unknown): DriveComment[] {
  if (!isRecord(value) || typeof value.id !== 'string') return [];
  const mentioned = Array.isArray(value.mentionedEmailAddresses)
    ? value.mentionedEmailAddresses.filter((address): address is string => typeof address === 'string')
    : undefined;
  return [
    {
      id: value.id,
      ...textField(value, 'content'),
      ...textField(value, 'htmlContent'),
      ...(isRecord(value.quotedFileContent)
        ? {
            quotedFileContent: {
              ...textField(value.quotedFileContent, 'mimeType'),
              ...textField(value.quotedFileContent, 'value'),
            },
          }
        : {}),
      ...(Array.isArray(value.replies)
        ? {
            replies: value.replies.flatMap((reply) => {
              const parsed = toCommentReply(reply);
              return parsed === undefined ? [] : [parsed];
            }),
          }
        : {}),
      ...booleanField(value, 'resolved'),
      ...textField(value, 'createdTime'),
      ...textField(value, 'modifiedTime'),
      ...textField(value, 'assigneeEmailAddress'),
      ...(mentioned === undefined ? {} : { mentionedEmailAddresses: mentioned }),
    },
  ];
}

// ---------------------------------------------------------------------------
// The client
// ---------------------------------------------------------------------------

const DRIVE = 'https://www.googleapis.com/drive/v3';
const DRIVE_V2 = 'https://www.googleapis.com/drive/v2';
const FILE_FIELDS =
  'id,name,mimeType,trashed,parents,owners(emailAddress,permissionId),sharingUser(emailAddress,permissionId),sharedWithMeTime,capabilities(canShare),modifiedTime,lastModifyingUser(emailAddress,permissionId),version,shortcutDetails(targetId,targetMimeType)';
const REPLY_FIELDS = 'id,content,htmlContent,deleted,action,modifiedTime,assigneeEmailAddress,mentionedEmailAddresses';
const COMMENT_FIELDS = `id,content,htmlContent,quotedFileContent(mimeType,value),replies(${REPLY_FIELDS}),resolved,createdTime,modifiedTime,assigneeEmailAddress,mentionedEmailAddresses`;
const PERMISSION_FIELDS =
  'id,type,role,emailAddress,domain,deleted,expirationTime,view,permissionDetails(permissionType,role,inherited,inheritedFrom)';
/** Pages, of up to 100 items each, read before a listing is refused as too long. */
const MAX_PAGES = 20;

function fileUrl(fileId: string, path = '', params: Record<string, string> = {}): string {
  const search = new URLSearchParams({ supportsAllDrives: 'true', ...params });
  return `${DRIVE}/files/${encodeURIComponent(fileId)}${path}?${search.toString()}`;
}

async function listPages<T>(
  options: GoogleClientOptions,
  url: (pageToken: string | undefined) => string,
  key: string,
  read: (value: unknown) => T[],
  what: string,
): Promise<T[]> {
  const items: T[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const payload = await googleJson(options, url(pageToken));
    if (!isRecord(payload)) throw unreadable(what);
    const entries = payload[key];
    if (Array.isArray(entries)) items.push(...entries.flatMap(read));
    pageToken = typeof payload.nextPageToken === 'string' ? payload.nextPageToken : undefined;
    if (pageToken === undefined) return items;
  }
  throw new GoogleApiError(502, `Google Drive returned a ${what} too long to read`);
}

/** Allocate a native ID that can be persisted before a folder's creation. */
export async function generateDriveFileId(options: GoogleClientOptions): Promise<string> {
  const payload = await googleJson(options, `${DRIVE}/files/generateIds?count=1&space=drive`);
  if (
    !isRecord(payload) ||
    !Array.isArray(payload.ids) ||
    payload.ids.length !== 1 ||
    typeof payload.ids[0] !== 'string'
  )
    throw unreadable('generated file ID');
  return payload.ids[0];
}

export function createDriveApi(options: GoogleClientOptions): DriveApi {
  return {
    async getFile(fileId) {
      const payload = await googleJson(options, fileUrl(fileId, '', { fields: FILE_FIELDS }), { allowNotFound: true });
      return payload === undefined ? undefined : toFile(payload);
    },

    async listChildren(folderId) {
      const escaped = folderId.replace(/\\/gu, '\\\\').replace(/'/gu, "\\'");
      return listPages(
        options,
        (pageToken) => {
          const search = new URLSearchParams({
            q: `'${escaped}' in parents and trashed = false`,
            supportsAllDrives: 'true',
            includeItemsFromAllDrives: 'true',
            fields: `nextPageToken,files(${FILE_FIELDS})`,
            pageSize: '100',
            ...(pageToken === undefined ? {} : { pageToken }),
          });
          return `${DRIVE}/files?${search.toString()}`;
        },
        'files',
        (value) => [toFile(value)],
        'folder listing',
      );
    },

    async createFile(input) {
      const search = new URLSearchParams({
        supportsAllDrives: 'true',
        fields: FILE_FIELDS,
        ...(input.ignoreDefaultVisibility ? { ignoreDefaultVisibility: 'true' } : {}),
      });
      const payload = await googleJson(options, `${DRIVE}/files?${search.toString()}`, {
        method: 'POST',
        body: {
          ...(input.id === undefined ? {} : { id: input.id }),
          name: input.name,
          mimeType: input.mimeType,
          ...(input.parents === undefined ? {} : { parents: [...input.parents] }),
          ...(input.writersCanShare === undefined ? {} : { writersCanShare: input.writersCanShare }),
        },
      });
      return toFile(payload);
    },

    async createShortcut(input) {
      const search = new URLSearchParams({
        supportsAllDrives: 'true',
        fields: FILE_FIELDS,
        ...(input.ignoreDefaultVisibility ? { ignoreDefaultVisibility: 'true' } : {}),
      });
      const payload = await googleJson(options, `${DRIVE}/files?${search.toString()}`, {
        method: 'POST',
        body: {
          name: input.name,
          mimeType: SHORTCUT_MIME_TYPE,
          parents: [...input.parents],
          shortcutDetails: { targetId: input.targetId },
        },
      });
      return toFile(payload);
    },

    async updateFile(fileId, changes) {
      const payload = await googleJson(options, fileUrl(fileId, '', { fields: FILE_FIELDS }), {
        method: 'PATCH',
        body: {
          ...(changes.name === undefined ? {} : { name: changes.name }),
          ...(changes.trashed === undefined ? {} : { trashed: changes.trashed }),
          ...(changes.writersCanShare === undefined ? {} : { writersCanShare: changes.writersCanShare }),
        },
      });
      return toFile(payload);
    },

    async listPermissions(fileId) {
      return listPages(
        options,
        (pageToken) =>
          fileUrl(fileId, '/permissions', {
            fields: `nextPageToken,permissions(${PERMISSION_FIELDS})`,
            includePermissionsForView: 'published',
            pageSize: '100',
            ...(pageToken === undefined ? {} : { pageToken }),
          }),
        'permissions',
        (value) => [toPermission(value)],
        'access list',
      );
    },

    async createPermission(fileId, input) {
      if (input.type === 'anyone') {
        if (input.view === 'published' && input.role !== 'reader') {
          throw new Error('Published view permissions require role=reader');
        }
        // Google Drive rejects `sendNotificationEmail` on non-user/group permissions.
        const payload = await googleJson(options, fileUrl(fileId, '/permissions', { fields: PERMISSION_FIELDS }), {
          method: 'POST',
          body: {
            type: 'anyone',
            role: input.role,
            allowFileDiscovery: false,
            ...(input.view === undefined ? {} : { view: input.view }),
          },
        });
        return toPermission(payload);
      }
      if (input.view === 'published' && input.role !== 'reader') {
        throw new Error('Published view permissions require role=reader');
      }
      const payload = await googleJson(
        options,
        fileUrl(fileId, '/permissions', { sendNotificationEmail: 'false', fields: PERMISSION_FIELDS }),
        {
          method: 'POST',
          body: {
            type: 'user',
            role: input.role,
            emailAddress: input.emailAddress,
            ...(input.view === undefined ? {} : { view: input.view }),
          },
        },
      );
      return toPermission(payload);
    },

    async updatePermission(fileId, permissionId, input) {
      const payload = await googleJson(
        options,
        fileUrl(fileId, `/permissions/${encodeURIComponent(permissionId)}`, { fields: PERMISSION_FIELDS }),
        { method: 'PATCH', body: { role: input.role } },
      );
      return toPermission(payload);
    },

    async deletePermission(fileId, permissionId) {
      // Drive answers a deletion with an empty 204, so a 404 is told apart by its status.
      try {
        await googleJson(options, fileUrl(fileId, `/permissions/${encodeURIComponent(permissionId)}`), {
          method: 'DELETE',
        });
        return true;
      } catch (error) {
        if (error instanceof GoogleApiError && error.status === 404) return false;
        throw error;
      }
    },

    async permissionId(emailAddress) {
      const payload = await googleJson(options, `${DRIVE_V2}/permissionIds/${encodeURIComponent(emailAddress)}`, {
        allowNotFound: true,
      });
      if (payload === undefined) return undefined;
      if (!isRecord(payload) || typeof payload.id !== 'string') throw unreadable('permission id');
      return payload.id;
    },

    async listAccessProposals(fileId) {
      return listPages(
        options,
        (pageToken) =>
          fileUrl(fileId, '/accessproposals', {
            pageSize: '100',
            ...(pageToken === undefined ? {} : { pageToken }),
          }),
        'accessProposals',
        toProposal,
        'list of access requests',
      );
    },

    async listComments(fileId) {
      return listPages(
        options,
        (pageToken) =>
          fileUrl(fileId, '/comments', {
            fields: `nextPageToken,comments(${COMMENT_FIELDS})`,
            pageSize: '100',
            ...(pageToken === undefined ? {} : { pageToken }),
          }),
        'comments',
        toComment,
        'list of comments',
      );
    },

    async createCommentReply(fileId, commentId, input) {
      const payload = await googleJson(
        options,
        fileUrl(fileId, `/comments/${encodeURIComponent(commentId)}/replies`, { fields: REPLY_FIELDS }),
        {
          method: 'POST',
          body: {
            ...(input.content === undefined ? {} : { content: input.content }),
            ...(input.action === undefined ? {} : { action: input.action }),
          },
        },
      );
      const parsed = toCommentReply(payload);
      if (parsed === undefined || parsed.id === undefined) throw unreadable('comment reply');
      return parsed;
    },

    async exportFile(fileId, mimeType, exportOptions) {
      const maxBytes = exportOptions?.maxBytes ?? MAX_DRIVE_EXPORT_BYTES;
      const token = await options.token();
      const doFetch = options.fetch ?? fetch;
      const url = `${DRIVE}/files/${encodeURIComponent(fileId)}/export?${new URLSearchParams({ mimeType }).toString()}`;
      let response: Response;
      try {
        response = await doFetch(url, {
          method: 'GET',
          headers: { authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(30_000),
        });
      } catch (error) {
        if (error instanceof TypeError || (error instanceof DOMException && error.name === 'TimeoutError')) {
          throw new GoogleApiError(0, 'Google Drive export could not be reached', { cause: error });
        }
        throw error;
      }
      if (!response.ok) {
        let message = response.statusText || `HTTP ${response.status}`;
        let reason: string | undefined;
        try {
          const parsed: unknown = await response.json();
          if (isRecord(parsed) && isRecord(parsed.error)) {
            if (typeof parsed.error.message === 'string') message = parsed.error.message;
            if (Array.isArray(parsed.error.errors) && isRecord(parsed.error.errors[0])) {
              const firstReason = parsed.error.errors[0].reason;
              if (typeof firstReason === 'string') reason = firstReason;
            }
          }
        } catch (error) {
          if (!(error instanceof SyntaxError) && !(error instanceof TypeError)) throw error;
        }
        throw new GoogleApiError(
          response.status,
          `Google refused /drive/v3/files/${fileId}/export: ${message}`,
          reason === undefined ? undefined : { reason },
        );
      }
      const contentLengthHeader = response.headers.get('content-length');
      if (contentLengthHeader !== null) {
        const declared = Number(contentLengthHeader);
        if (Number.isFinite(declared) && declared > maxBytes) {
          if (response.body) {
            await response.body.cancel().catch(() => undefined);
          }
          throw new GoogleApiError(403, `Exported file exceeds the ${maxBytes}-byte limit.`, {
            reason: 'exportSizeLimitExceeded',
          });
        }
      }
      if (!response.body) {
        let bytes: Buffer;
        try {
          bytes = Buffer.from(await response.arrayBuffer());
        } catch (error) {
          if (error instanceof TypeError || (error instanceof DOMException && error.name === 'TimeoutError')) {
            throw new GoogleApiError(0, 'Google Drive export timed out while reading body', { cause: error });
          }
          throw error;
        }
        if (bytes.length > maxBytes) {
          throw new GoogleApiError(403, `Exported file exceeds the ${maxBytes}-byte limit.`, {
            reason: 'exportSizeLimitExceeded',
          });
        }
        return bytes;
      }
      const reader = response.body.getReader();
      const chunks: Buffer[] = [];
      let total = 0;
      try {
        for (;;) {
          let step: Awaited<ReturnType<typeof reader.read>>;
          try {
            step = await reader.read();
          } catch (error) {
            if (error instanceof TypeError || (error instanceof DOMException && error.name === 'TimeoutError')) {
              throw new GoogleApiError(0, 'Google Drive export timed out while reading body', { cause: error });
            }
            throw error;
          }
          if (step.done) break;
          if (step.value) {
            total += step.value.byteLength;
            if (total > maxBytes) {
              await reader.cancel();
              throw new GoogleApiError(403, `Exported file exceeds the ${maxBytes}-byte limit.`, {
                reason: 'exportSizeLimitExceeded',
              });
            }
            chunks.push(Buffer.from(step.value));
          }
        }
      } finally {
        reader.releaseLock();
      }
      return Buffer.concat(chunks, total);
    },
  };
}
