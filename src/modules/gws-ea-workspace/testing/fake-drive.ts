/**
 * An in-memory Google Drive, as the assistant's host token sees it, for the
 * workspace tests. It keeps what Drive keeps:
 *
 * - a file's id is never issued twice; a trashed file keeps its id and its
 *   access until it is restored, and one deleted for good is not found;
 * - a person has one permission id on every file, whichever of their
 *   addresses a share named, and the access list shows their account's own
 *   address; an address with no Google account has a permission id but
 *   cannot be shared with unless Drive may email them, which the host never
 *   asks it to;
 * - a file lists the access it inherits from the folders above it, merged
 *   with its own, and inherited access cannot be removed from the file.
 *
 * - a file someone else owns and shares with the assistant shows its owner
 *   and who shared it; only when the assistant can share it may it read
 *   its full access list, as Drive allows owners and writers only.
 * - a file shows when it last changed and who changed it once someone has,
 *   and lists its comments, never who wrote one.
 *
 * Every call is recorded, reads included. A test makes the changes people
 * make in Drive itself (`trash`, `deleteForever`, `share`, `removeAccess`,
 * `shareWithAssistant`, `edit`, `comment`) and makes a call fail once
 * (`failNext`).
 */
import { GoogleApiError } from '../../gws-ea-inbox/gmail-api.js';
import {
  MAX_DRIVE_EXPORT_BYTES,
  SHORTCUT_MIME_TYPE,
  type CreatePermissionInput,
  type DriveAccessProposal,
  type DriveApi,
  type DriveComment,
  type DriveCommentReply,
  type DriveFile,
  type DrivePermission,
  type DrivePermissionDetail,
  type DriveShortcutDetails,
  type DriveUser,
  type ShareRole,
} from '../drive-api.js';

export type DriveOp = keyof DriveApi;

export interface DriveCall {
  readonly op: DriveOp;
  readonly fileId?: string;
  readonly input?: unknown;
}

const WRITES: ReadonlySet<DriveOp> = new Set([
  'createFile',
  'createShortcut',
  'updateFile',
  'createPermission',
  'updatePermission',
  'deletePermission',
  'createCommentReply',
]);

/** Roles from least to most access, as Drive ranks them. */
const ROLE_RANK = ['reader', 'commenter', 'writer', 'fileOrganizer', 'organizer', 'owner'];

interface StoredFile {
  readonly id: string;
  name: string;
  readonly mimeType: string;
  readonly parents: readonly string[];
  trashed: boolean;
  deleted: boolean;
  /** The access granted on the file itself. */
  readonly permissions: DrivePermission[];
  readonly proposals: DriveAccessProposal[];
  readonly owner: DriveUser;
  /** Set for a file someone else shared with the assistant. */
  readonly sharingUser?: DriveUser;
  readonly sharedWithMeTime?: string;
  /** Set once someone changes it. */
  lastChange?: { readonly at: string; readonly by: DriveUser };
  readonly comments: DriveComment[];
  writersCanShare: boolean;
  version: number;
  exportBytes?: Buffer;
  readonly shortcutDetails?: DriveShortcutDetails;
}

interface Account {
  readonly permissionId: string;
  /** The account's own address, which the access list shows. */
  readonly email: string;
}

function higher(a: string, b: string): string {
  return ROLE_RANK.indexOf(a) >= ROLE_RANK.indexOf(b) ? a : b;
}

export class FakeDrive implements DriveApi {
  readonly calls: DriveCall[] = [];
  private readonly files = new Map<string, StoredFile>();
  private readonly accounts = new Map<string, Account>();
  private readonly failures: { readonly op: DriveOp; readonly error: Error }[] = [];
  private nextFile = 1;
  private nextAccount = 1;

  /** `owner` is the assistant: the account every file it creates belongs to. */
  constructor(readonly owner: string) {
    this.addAccount(owner);
  }

  /** A Google account, reached at its own address and at each alias; returns its permission id. */
  addAccount(email: string, ...aliases: readonly string[]): string {
    const account = { permissionId: `0${String(800 + this.nextAccount++)}`, email: email.toLowerCase() };
    for (const address of [email, ...aliases]) this.accounts.set(address.toLowerCase(), account);
    return account.permissionId;
  }

  /** The calls that change something in Drive. */
  get writes(): DriveCall[] {
    return this.calls.filter((call) => WRITES.has(call.op));
  }

  /** The next call of `op` fails with `error`, before Drive applies anything. */
  failNext(op: DriveOp, error: Error): void {
    this.failures.push({ op, error });
  }

  /** The file as Drive holds it, deleted or not. */
  file(fileId: string): Readonly<StoredFile> | undefined {
    return this.files.get(fileId);
  }

  /** Someone moves the file to the trash. */
  trash(fileId: string): void {
    this.live(fileId).trashed = true;
  }

  /** Someone empties the trash: the file is gone for good. */
  deleteForever(fileId: string): void {
    this.live(fileId).deleted = true;
  }

  /** Someone shares the file by hand: a person, a group, a domain or anyone with the link. */
  share(fileId: string, permission: DrivePermission): void {
    this.live(fileId).permissions.push(permission);
  }

  /** Someone takes a person's access away by hand. */
  removeAccess(fileId: string, permissionId: string): void {
    const permissions = this.live(fileId).permissions;
    const index = permissions.findIndex((permission) => permission.id === permissionId);
    if (index < 0) throw new Error(`${permissionId} has no access to ${fileId} of its own`);
    permissions.splice(index, 1);
  }

  /** `by`, an account, changes the file at `at`. */
  edit(fileId: string, by: string, at: string): void {
    const account = this.account(by);
    const file = this.live(fileId);
    file.lastChange = { at, by: { emailAddress: account.email, permissionId: account.permissionId } };
    file.version += 1;
  }

  /** Advance the file's Drive version counter (simulates an out-of-band server edit). */
  bumpVersion(fileId: string): string {
    const file = this.live(fileId);
    file.version += 1;
    return String(file.version);
  }

  /** Someone comments on the file. */
  comment(fileId: string, comment: DriveComment): void {
    this.live(fileId).comments.push(comment);
  }

  /** Set the bytes returned by `exportFile` for this file. */
  setExportBytes(fileId: string, bytes: Buffer): void {
    this.live(fileId).exportBytes = bytes;
  }

  /** Someone asks for access to the file. */
  addProposal(fileId: string, proposal: DriveAccessProposal): void {
    this.live(fileId).proposals.push(proposal);
  }

  /**
   * Someone else's file, shared with the assistant at `role` by `sharedBy`
   * (the owner, unless named). `access` is the rest of its access list.
   * Both owner and sharer must be accounts. Returns the file's id.
   */
  shareWithAssistant(input: {
    readonly id?: string;
    readonly name: string;
    readonly owner: string;
    readonly role: ShareRole;
    readonly sharedBy?: string;
    readonly sharedAt?: string;
    readonly mimeType?: string;
    readonly parents?: readonly string[];
    readonly access?: readonly DrivePermission[];
  }): string {
    const owner = this.account(input.owner);
    const sharer = this.account(input.sharedBy ?? input.owner);
    const assistant = this.account(this.owner);
    const id = input.id ?? `file-${String(this.nextFile++)}`;
    const file: StoredFile = {
      id,
      name: input.name,
      mimeType: input.mimeType ?? 'application/vnd.google-apps.document',
      parents: [...(input.parents ?? [])],
      trashed: false,
      deleted: false,
      permissions: [
        { id: owner.permissionId, type: 'user', role: 'owner', emailAddress: owner.email },
        { id: assistant.permissionId, type: 'user', role: input.role, emailAddress: assistant.email },
        ...(input.access ?? []),
      ],
      proposals: [],
      comments: [],
      writersCanShare: true,
      version: 1,
      owner: { emailAddress: owner.email, permissionId: owner.permissionId },
      sharingUser: { emailAddress: sharer.email, permissionId: sharer.permissionId },
      ...(input.sharedAt === undefined ? {} : { sharedWithMeTime: input.sharedAt }),
    };
    this.files.set(file.id, file);
    return file.id;
  }

  /** Someone places a shortcut inside `folderId` pointing to `targetId`. */
  addShortcut(input: {
    readonly name: string;
    readonly targetId: string;
    readonly folderId: string;
    readonly owner?: string;
  }): string {
    this.live(input.folderId);
    const target = this.live(input.targetId);
    const owner = this.account(input.owner ?? this.owner);
    const id = `shortcut-${String(this.nextFile++)}`;
    const file: StoredFile = {
      id,
      name: input.name,
      mimeType: SHORTCUT_MIME_TYPE,
      parents: [input.folderId],
      trashed: false,
      deleted: false,
      permissions: [{ id: owner.permissionId, type: 'user', role: 'owner', emailAddress: owner.email }],
      proposals: [],
      comments: [],
      writersCanShare: true,
      version: 1,
      owner: { emailAddress: owner.email, permissionId: owner.permissionId },
      shortcutDetails: { targetId: target.id, targetMimeType: target.mimeType },
    };
    this.files.set(file.id, file);
    return file.id;
  }

  // -------------------------------------------------------------------------
  // DriveApi
  // -------------------------------------------------------------------------

  async getFile(fileId: string): Promise<DriveFile | undefined> {
    this.begin('getFile', fileId);
    const file = this.files.get(fileId);
    return file === undefined || file.deleted ? undefined : this.view(file);
  }

  async listChildren(folderId: string): Promise<DriveFile[]> {
    this.begin('listChildren', folderId);
    this.live(folderId);
    const results: DriveFile[] = [];
    for (const file of this.files.values()) {
      if (file.deleted || file.trashed) continue;
      if (file.parents.includes(folderId)) results.push(this.view(file));
    }
    return results;
  }

  async createFile(input: {
    readonly id?: string;
    readonly name: string;
    readonly mimeType: string;
    readonly parents?: readonly string[];
    readonly writersCanShare?: boolean;
    readonly ignoreDefaultVisibility?: boolean;
  }): Promise<DriveFile> {
    this.begin('createFile', input.id, input);
    for (const parent of input.parents ?? []) this.live(parent);
    const id = input.id ?? `file-${String(this.nextFile++)}`;
    if (this.files.has(id)) {
      throw new GoogleApiError(409, `File ID ${id} already exists.`, { reason: 'duplicate' });
    }
    const owner = this.account(this.owner);
    const file: StoredFile = {
      id,
      name: input.name,
      mimeType: input.mimeType,
      parents: [...(input.parents ?? [])],
      trashed: false,
      deleted: false,
      permissions: [{ id: owner.permissionId, type: 'user', role: 'owner', emailAddress: owner.email }],
      proposals: [],
      comments: [],
      writersCanShare: input.writersCanShare ?? true,
      version: 1,
      owner: { emailAddress: owner.email, permissionId: owner.permissionId },
    };
    this.files.set(file.id, file);
    return this.view(file);
  }

  async createShortcut(input: {
    readonly name: string;
    readonly targetId: string;
    readonly parents: readonly string[];
    readonly ignoreDefaultVisibility?: boolean;
  }): Promise<DriveFile> {
    this.begin('createShortcut', input.targetId, input);
    for (const parent of input.parents) this.live(parent);
    const target = this.live(input.targetId);
    const id = `shortcut-${String(this.nextFile++)}`;
    const owner = this.account(this.owner);
    const file: StoredFile = {
      id,
      name: input.name,
      mimeType: SHORTCUT_MIME_TYPE,
      parents: [...input.parents],
      trashed: false,
      deleted: false,
      permissions: [{ id: owner.permissionId, type: 'user', role: 'owner', emailAddress: owner.email }],
      proposals: [],
      comments: [],
      writersCanShare: true,
      version: 1,
      owner: { emailAddress: owner.email, permissionId: owner.permissionId },
      shortcutDetails: { targetId: target.id, targetMimeType: target.mimeType },
    };
    this.files.set(file.id, file);
    return this.view(file);
  }

  async updateFile(
    fileId: string,
    changes: { readonly name?: string; readonly trashed?: boolean; readonly writersCanShare?: boolean },
  ): Promise<DriveFile> {
    this.begin('updateFile', fileId, changes);
    const file = this.live(fileId);
    if (changes.name !== undefined) file.name = changes.name;
    if (changes.trashed !== undefined) file.trashed = changes.trashed;
    if (changes.writersCanShare !== undefined) file.writersCanShare = changes.writersCanShare;
    file.version += 1;
    return this.view(file);
  }

  async listPermissions(fileId: string): Promise<DrivePermission[]> {
    this.begin('listPermissions', fileId);
    if (!this.canShare(this.live(fileId))) {
      throw new GoogleApiError(403, `Google refused /drive/v3/files/${fileId}/permissions: Insufficient permissions.`, {
        reason: 'insufficientFilePermissions',
      });
    }
    const merged = new Map<string, DrivePermission>();
    const add = (permission: DrivePermission, detail: DrivePermissionDetail) => {
      const held = merged.get(permission.id);
      merged.set(permission.id, {
        ...(held ?? permission),
        role: held === undefined ? permission.role : higher(held.role, permission.role),
        permissionDetails: [...(held?.permissionDetails ?? []), detail],
      });
    };
    const file = this.live(fileId);
    for (const permission of file.permissions) {
      add(permission, { permissionType: 'file', role: permission.role, inherited: false });
    }
    for (const ancestor of this.ancestors(file)) {
      for (const permission of ancestor.permissions) {
        add(permission, { permissionType: 'file', role: permission.role, inherited: true, inheritedFrom: ancestor.id });
      }
    }
    return [...merged.values()];
  }

  async createPermission(fileId: string, input: CreatePermissionInput): Promise<DrivePermission> {
    this.begin('createPermission', fileId, input);
    const file = this.live(fileId);
    if (input.type === 'anyone') {
      const id = input.view === 'published' ? 'anyoneWithLink:published' : 'anyoneWithLink';
      const index = file.permissions.findIndex((permission) => permission.id === id);
      const held = file.permissions[index];
      const permission: DrivePermission = {
        id,
        type: 'anyone',
        role: held === undefined ? input.role : (higher(held.role, input.role) as ShareRole),
        ...(input.view === undefined ? {} : { view: input.view }),
      };
      if (index >= 0) file.permissions[index] = permission;
      else file.permissions.push(permission);
      return permission;
    }
    const account = this.accounts.get(input.emailAddress.toLowerCase());
    if (account === undefined) {
      throw new GoogleApiError(
        400,
        `Google refused /drive/v3/files/${fileId}/permissions: Bad Request. User message: "You are trying to invite ${input.emailAddress}. Since there is no Google account associated with this email address, you must check the 'Notify people' box to invite this recipient."`,
        { reason: 'invalidSharingRequest' },
      );
    }
    const index = file.permissions.findIndex(
      (permission) => permission.id === account.permissionId && permission.view === input.view,
    );
    const held = file.permissions[index];
    if (held !== undefined) {
      // Sharing again with someone who has access raises their role, never lowers it.
      const raised = { ...held, role: higher(held.role, input.role) };
      file.permissions[index] = raised;
      return raised;
    }
    const permission: DrivePermission = {
      id: account.permissionId,
      type: 'user',
      role: input.role,
      emailAddress: account.email,
      ...(input.view === undefined ? {} : { view: input.view }),
    };
    file.permissions.push(permission);
    return permission;
  }

  async updatePermission(
    fileId: string,
    permissionId: string,
    input: { readonly role: ShareRole },
  ): Promise<DrivePermission> {
    this.begin('updatePermission', fileId, { permissionId, ...input });
    const file = this.live(fileId);
    const index = file.permissions.findIndex((permission) => permission.id === permissionId);
    if (index < 0) {
      throw new GoogleApiError(404, `Permission ${permissionId} not found on ${fileId}`, { reason: 'notFound' });
    }
    const updated: DrivePermission = { ...file.permissions[index]!, role: input.role };
    file.permissions[index] = updated;
    return updated;
  }

  async deletePermission(fileId: string, permissionId: string): Promise<boolean> {
    this.begin('deletePermission', fileId, { permissionId });
    const file = this.live(fileId);
    const index = file.permissions.findIndex((permission) => permission.id === permissionId);
    if (index >= 0) {
      file.permissions.splice(index, 1);
      return true;
    }
    if (this.ancestors(file).some((ancestor) => ancestor.permissions.some((p) => p.id === permissionId))) {
      throw new GoogleApiError(403, 'Google refused the deletion: the permission is inherited', {
        reason: 'cannotDeletePermission',
      });
    }
    return false;
  }

  async permissionId(emailAddress: string): Promise<string | undefined> {
    this.begin('permissionId', undefined, { emailAddress });
    // Drive gives an address with no Google account an id of its own, ending in `k`.
    return this.accounts.get(emailAddress.toLowerCase())?.permissionId ?? `${emailAddress.toLowerCase()}k`;
  }

  async listAccessProposals(fileId: string): Promise<DriveAccessProposal[]> {
    this.begin('listAccessProposals', fileId);
    return [...this.live(fileId).proposals];
  }

  async listComments(fileId: string): Promise<DriveComment[]> {
    this.begin('listComments', fileId);
    return [...this.live(fileId).comments];
  }

  async createCommentReply(
    fileId: string,
    commentId: string,
    input: { readonly content?: string; readonly action?: 'resolve' | 'reopen' },
  ): Promise<DriveCommentReply> {
    this.begin('createCommentReply', fileId, { commentId, ...input });
    const file = this.live(fileId);
    const index = file.comments.findIndex((comment) => comment.id === commentId);
    if (index < 0) {
      throw new GoogleApiError(404, `Comment ${commentId} not found on ${fileId}`, { reason: 'notFound' });
    }
    const existing = file.comments[index]!;
    const reply: DriveCommentReply = {
      id: `reply-${(existing.replies?.length ?? 0) + 1}`,
      ...(input.content === undefined ? {} : { content: input.content }),
      ...(input.action === undefined ? {} : { action: input.action }),
      modifiedTime: new Date().toISOString(),
    };
    file.comments[index] = {
      ...existing,
      ...(input.action === 'resolve' ? { resolved: true } : input.action === 'reopen' ? { resolved: false } : {}),
      replies: [...(existing.replies ?? []), reply],
      modifiedTime: reply.modifiedTime,
    };
    return reply;
  }

  async exportFile(fileId: string, mimeType: string, options?: { readonly maxBytes?: number }): Promise<Buffer> {
    this.begin('exportFile', fileId, { mimeType });
    const file = this.live(fileId);
    const bytes = file.exportBytes ?? Buffer.from('%PDF-1.4\n% fake export\n%%EOF\n');
    const maxBytes = options?.maxBytes ?? MAX_DRIVE_EXPORT_BYTES;
    if (bytes.length > maxBytes) {
      throw new GoogleApiError(403, `Exported file exceeds the ${maxBytes}-byte limit.`, {
        reason: 'exportSizeLimitExceeded',
      });
    }
    return bytes;
  }

  // -------------------------------------------------------------------------

  private begin(op: DriveOp, fileId?: string, input?: unknown): void {
    this.calls.push({ op, ...(fileId === undefined ? {} : { fileId }), ...(input === undefined ? {} : { input }) });
    const index = this.failures.findIndex((failure) => failure.op === op);
    if (index < 0) return;
    const [failure] = this.failures.splice(index, 1);
    throw failure.error;
  }

  private live(fileId: string): StoredFile {
    const file = this.files.get(fileId);
    if (file === undefined || file.deleted) {
      throw new GoogleApiError(404, `Google refused /drive/v3/files/${fileId}: File not found: ${fileId}.`, {
        reason: 'notFound',
      });
    }
    return file;
  }

  private account(email: string): Account {
    const account = this.accounts.get(email.toLowerCase());
    if (account === undefined) throw new Error(`${email} has no Google account`);
    return account;
  }

  private ancestors(file: StoredFile): StoredFile[] {
    const found: StoredFile[] = [];
    const pending = [...file.parents];
    while (pending.length > 0) {
      const parent = this.files.get(pending.shift() ?? '');
      if (parent === undefined || parent.deleted || found.includes(parent)) continue;
      found.push(parent);
      pending.push(...parent.parents);
    }
    return found;
  }

  /** Whether the assistant may share the file: it owns it, or holds writer access to it or a folder above it. */
  private canShare(file: StoredFile): boolean {
    const assistant = this.account(this.owner).permissionId;
    return [file, ...this.ancestors(file)].some((held) =>
      held.permissions.some(
        (permission) =>
          permission.id === assistant && ROLE_RANK.indexOf(permission.role) >= ROLE_RANK.indexOf('writer'),
      ),
    );
  }

  private view(file: StoredFile): DriveFile {
    return {
      id: file.id,
      name: file.name,
      mimeType: file.mimeType,
      trashed: file.trashed,
      parents: [...file.parents],
      owners: [file.owner],
      ...(file.sharingUser === undefined ? {} : { sharingUser: file.sharingUser }),
      ...(file.sharedWithMeTime === undefined ? {} : { sharedWithMeTime: file.sharedWithMeTime }),
      canShare: this.canShare(file),
      ...(file.lastChange === undefined
        ? {}
        : { modifiedTime: file.lastChange.at, lastModifyingUser: file.lastChange.by }),
      version: String(file.version),
      ...(file.shortcutDetails === undefined ? {} : { shortcutDetails: file.shortcutDetails }),
    };
  }
}

/**
 * A Drive client that hands every call to whichever Drive `current` names
 * when it is made, so a test can mock the host's client factory once and
 * give each test its own fake.
 */
export function delegatingDriveApi(current: () => DriveApi): DriveApi {
  return {
    getFile: (fileId) => current().getFile(fileId),
    listChildren: (folderId) => current().listChildren(folderId),
    createFile: (input) => current().createFile(input),
    createShortcut: (input) => current().createShortcut(input),
    updateFile: (fileId, changes) => current().updateFile(fileId, changes),
    listPermissions: (fileId) => current().listPermissions(fileId),
    createPermission: (fileId, input) => current().createPermission(fileId, input),
    updatePermission: (fileId, permissionId, input) => current().updatePermission(fileId, permissionId, input),
    deletePermission: (fileId, permissionId) => current().deletePermission(fileId, permissionId),
    permissionId: (emailAddress) => current().permissionId(emailAddress),
    listAccessProposals: (fileId) => current().listAccessProposals(fileId),
    listComments: (fileId) => current().listComments(fileId),
    createCommentReply: (fileId, commentId, input) => current().createCommentReply(fileId, commentId, input),
    exportFile: (fileId, mimeType, options) => current().exportFile(fileId, mimeType, options),
  };
}
