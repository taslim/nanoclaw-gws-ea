/**
 * Email to the people on a thread, and `email_send` for both agents.
 *
 * Drives the real router, delivery path, delivery actions, privacy guard,
 * thread map, and session DBs against an in-memory Gmail. Only the
 * container wake is mocked, and external-email's group pointer.
 */
import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../gws-ea-whereabouts/index.js';
import { addStay } from '../gws-ea-whereabouts/db.js';

const TEST_DIR = '/tmp/nanoclaw-test-gws-ea-outbound';
/** Beside the data directory, never in it. */
const OUTSIDE_DIR = '/tmp/nanoclaw-test-gws-ea-outbound-outside';

vi.mock('../../config.js', async () => {
  const actual = await vi.importActual<typeof import('../../config.js')>('../../config.js');
  return {
    ...actual,
    DATA_DIR: '/tmp/nanoclaw-test-gws-ea-outbound',
    GROUPS_DIR: '/tmp/nanoclaw-test-gws-ea-outbound/groups',
  };
});

vi.mock('../../container-runner.js', () => ({
  getContainerStartedAtMs: vi.fn(() => Date.now()),
  isContainerRunning: vi.fn(() => false),
  killContainer: vi.fn(),
  registerSessionAdmissionPolicy: vi.fn(),
  setAutoGroupImageRefresh: vi.fn(),
  wakeContainer: vi.fn().mockResolvedValue(true),
}));

vi.mock('../../request-wake.js', () => ({ requestWake: vi.fn().mockResolvedValue(true) }));

vi.mock('../gws-ea-external-email/index.js', () => ({
  getExternalEmailAgentGroupId: vi.fn(async () => 'ag-external'),
}));

/** The assistant's Drive and what a signed-out visit sees, for the link check. */
const workspace = vi.hoisted(() => ({
  drive: undefined as unknown,
  visits: [] as string[],
}));
vi.mock('../gws-ea-workspace/drive-api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../gws-ea-workspace/drive-api.js')>();
  const { delegatingDriveApi } = await import('../gws-ea-workspace/testing/fake-drive.js');
  return {
    ...actual,
    createDriveApi: () =>
      delegatingDriveApi(() => workspace.drive as import('../gws-ea-workspace/drive-api.js').DriveApi),
  };
});
vi.mock('../gws-ea-workspace/probe.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../gws-ea-workspace/probe.js')>()),
  // Nothing in these tests is public: a signed-out visit always meets a sign-in.
  probeLink: async ({ url }: { readonly url: string }) => {
    workspace.visits.push(url);
    return 'sign-in';
  },
}));

import type { ChannelSetup } from '../../channels/adapter.js';
import {
  createChannelDeliveryAdapter,
  initChannelAdapters,
  registerChannelAdapter,
  teardownChannelAdapters,
} from '../../channels/channel-registry.js';
import type { ResponseFrame } from '../../cli/frame.js';
import { TIMEZONE } from '../../config.js';
import { getDb } from '../../db/connection.js';
import { closeDb, createAgentGroup, createMessagingGroup, initTestDb, runMigrations } from '../../db/index.js';
import { findSessionForAgent, updateSession } from '../../db/sessions.js';
import { deliverSessionMessages, getDeliveryAction, setDeliveryAdapter } from '../../delivery.js';
import { inboundDbPath, outboundDbPath } from '../../mailbox/sqlite/paths.js';
import { requestWake } from '../../request-wake.js';
import { routeInbound } from '../../router.js';
import { formatLocalTime } from '../../timezone.js';
import { resolveSession, sessionDir } from '../../session-manager.js';
import type { Session } from '../../types.js';
import '../permissions/index.js';
import { upsertUserDm } from '../permissions/db/user-dms.js';
import { upsertUser } from '../permissions/db/users.js';
import '../gws-ea-profile/index.js';
import { addPrincipalAddress, bindVerifiedPrincipalUser, removePrincipalAddress } from '../gws-ea-profile/db.js';
import { addPrivateValue } from '../gws-ea-privacy/db.js';
import {
  createInbox,
  EMAIL_CHANNEL_DEFAULTS,
  EMAIL_FORWARD_ACTION,
  EMAIL_SEND_ACTION,
  ensureInbox,
  ensurePrincipalConversation,
  GoogleApiError,
  INBOX_PLATFORM_ID,
  PRINCIPAL_PLATFORM_ID,
  type GmailApi,
  type GmailHistoryRecord,
  type GmailMessage,
  type GmailMessageRef,
  type Inbox,
} from './index.js';
import { browserSignInMigration, browserSignInAssistantOnlyMigration } from '../gws-ea-browser/sign-in-migration.js';
import {
  claimSignInMail,
  cleanupSignInClaims,
  createSignInClaim,
  finishSignInClaim,
  getSignInClaim,
  SIGN_IN_CLAIM_LIFETIME_MS,
} from './claims.js';
import { parseGmailMessage } from './mime.js';
import { emailMessagingGroupIds, reserveSignInMessage } from './db.js';
import { outsideSends } from './thread-handoffs.js';
import { createThread, findThreadFor, getThread, recordThreadAddresses, threadMessages } from './thread-map.js';
import { LINKS_UNCHECKED } from '../gws-ea-workspace/link-access.js';
import { FakeDrive } from '../gws-ea-workspace/testing/fake-drive.js';

const JUNO = 'juno@assistant.example';
const PRINCIPAL = 'pat@principal.example';
const PRINCIPAL_USER = 'gchat:users/pat';
const SAM = 'sam@acme.example';
const SALES = 'sales@acme.example';
const JANE = 'jane@partner.example';
const REMY = 'remy@friends.example';
const STRANGER = 'someone@else.example';
const HOME = '12 Elm Road, Springfield';

// ---------------------------------------------------------------------------
// An in-memory Gmail
// ---------------------------------------------------------------------------

interface Header {
  readonly name: string;
  readonly value: string;
}

interface IncomingMail {
  readonly from: string;
  readonly to?: readonly string[];
  readonly cc?: readonly string[];
  readonly subject?: string;
  readonly body?: string;
  readonly html?: string;
  readonly threadId?: string;
  readonly messageId?: string;
  readonly inReplyTo?: string;
  readonly references?: readonly string[];
  /** Gmail verified the principal's own domain sent it. */
  readonly principal?: boolean;
}

/** What Gmail received from `users.messages.send`, read the way a mail client reads it. */
interface SentMail {
  readonly id: string;
  readonly threadId: string;
  readonly headers: Header[];
  readonly to: string[];
  readonly cc: string[];
  readonly text: string;
  readonly html: string;
  readonly files: { readonly name: string; readonly data: Buffer }[];
}

function b64(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64url');
}

function header(headers: readonly Header[], name: string): string | undefined {
  return headers.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value;
}

interface Entity {
  readonly headers: Header[];
  readonly body: string;
}

function entity(source: string): Entity {
  const split = source.indexOf('\r\n\r\n');
  const head = source.slice(0, split).replace(/\r\n[ \t]+/g, ' ');
  const headers = head.split('\r\n').map((line) => {
    const colon = line.indexOf(':');
    return { name: line.slice(0, colon), value: line.slice(colon + 1).trim() };
  });
  return { headers, body: source.slice(split + 4) };
}

function leaves(part: Entity): Entity[] {
  const boundary = /boundary="([^"]+)"/.exec(header(part.headers, 'Content-Type') ?? '')?.[1];
  if (boundary === undefined) return [part];
  return part.body
    .split(`--${boundary}`)
    .slice(1, -1)
    .flatMap((piece) => leaves(entity(piece.replace(/^\r\n/, '').replace(/\r\n$/, ''))));
}

function bytesOf(part: Entity): Buffer {
  const encoding = header(part.headers, 'Content-Transfer-Encoding')?.toLowerCase();
  if (encoding === 'base64') return Buffer.from(part.body.replace(/\r\n/g, ''), 'base64');
  const joined = part.body.replace(/=\r\n/g, '');
  const bytes: number[] = [];
  for (let index = 0; index < joined.length; index += 1) {
    if (joined[index] === '=') {
      bytes.push(parseInt(joined.slice(index + 1, index + 3), 16));
      index += 2;
    } else bytes.push(joined.charCodeAt(index));
  }
  return Buffer.from(bytes);
}

function addresses(value: string | undefined): string[] {
  return value === undefined ? [] : value.split(',').map((address) => address.trim());
}

function readSent(raw: string): Omit<SentMail, 'id' | 'threadId'> {
  const message = entity(Buffer.from(raw, 'base64url').toString('utf8'));
  const parts = leaves(message);
  const textOf = (type: string) =>
    bytesOf(parts.find((part) => (header(part.headers, 'Content-Type') ?? '').startsWith(type)) ?? message)
      .toString('utf8')
      .replace(/\r\n/g, '\n');
  return {
    headers: message.headers,
    to: addresses(header(message.headers, 'To')),
    cc: addresses(header(message.headers, 'Cc')),
    text: textOf('text/plain'),
    html: textOf('text/html'),
    files: parts
      .filter((part) => (header(part.headers, 'Content-Disposition') ?? '').startsWith('attachment'))
      .map((part) => ({
        name: /filename="([^"]+)"/.exec(header(part.headers, 'Content-Disposition') ?? '')?.[1] ?? '',
        data: bytesOf(part),
      })),
  };
}

class FakeGmail implements GmailApi {
  historyId = 1000;
  readonly messages = new Map<string, GmailMessage>();
  readonly history: GmailHistoryRecord[] = [];
  readonly sent: SentMail[] = [];
  /**
   * Each entry fails one send with Gmail's `status`, or with the host stopping when there is none;
   * `accepted` means Gmail kept the message before the call failed, and `thenDown` that it stopped
   * answering searches from then on.
   */
  readonly sendFailures: Array<{ readonly accepted: boolean; readonly status?: number; readonly thenDown?: boolean }> =
    [];
  down = false;
  /** Gmail's searches and threads do not show what it has just sent. */
  sentLags = false;
  private next = 1;

  receive(mail: IncomingMail): string {
    const id = `m${this.next++}`;
    const threadId = mail.threadId ?? `t${this.next++}`;
    const domain = mail.from.slice(mail.from.lastIndexOf('@') + 1).replace('>', '');
    const auth = mail.principal
      ? `mx.google.com;\r\n dkim=pass header.i=@${domain} header.s=google header.b=a;\r\n dmarc=pass (p=REJECT) header.from=${domain}`
      : `mx.google.com;\r\n dkim=pass header.i=@${domain} header.s=s1 header.b=a;\r\n dmarc=pass (p=NONE) header.from=${domain}`;
    const headers: Header[] = [
      { name: 'Delivered-To', value: JUNO },
      { name: 'Authentication-Results', value: auth },
      { name: 'From', value: mail.from },
      { name: 'To', value: (mail.to ?? [JUNO]).join(', ') },
      ...(mail.cc ? [{ name: 'Cc', value: mail.cc.join(', ') }] : []),
      { name: 'Subject', value: mail.subject ?? 'Coffee?' },
      { name: 'Message-ID', value: mail.messageId ?? `<${id}@mail.example>` },
      ...(mail.inReplyTo ? [{ name: 'In-Reply-To', value: mail.inReplyTo }] : []),
      ...(mail.references ? [{ name: 'References', value: mail.references.join(' ') }] : []),
    ];
    this.messages.set(id, {
      id,
      threadId,
      labelIds: ['INBOX', 'UNREAD'],
      internalDate: String(Date.now()),
      payload:
        mail.html === undefined
          ? { mimeType: 'text/plain', headers, body: { data: b64(mail.body ?? 'Hi') } }
          : {
              mimeType: 'multipart/alternative',
              headers,
              parts: [
                { mimeType: 'text/plain', body: { data: b64(mail.body ?? 'Hi') } },
                { mimeType: 'text/html', body: { data: b64(mail.html) } },
              ],
            },
    });
    this.historyId += 1;
    this.history.push({
      id: String(this.historyId),
      messagesAdded: [{ message: { id, threadId, labelIds: ['INBOX', 'UNREAD'] } }],
    });
    return id;
  }

  async getProfile() {
    return { emailAddress: JUNO, historyId: String(this.historyId) };
  }

  async listHistory(input: { startHistoryId: string }) {
    const start = Number(input.startHistoryId);
    return { history: this.history.filter((r) => Number(r.id) > start), historyId: String(this.historyId) };
  }

  async getMessage(id: string) {
    return this.messages.get(id);
  }

  private shown() {
    const hidden = new Set(this.sentLags ? this.sent.map(({ id }) => id) : []);
    return [...this.messages.values()].filter(({ id }) => !hidden.has(id));
  }

  async listMessages(input: { q?: string; labelIds?: readonly string[]; maxResults: number }) {
    if (this.down) throw new GoogleApiError(503, 'unavailable');
    const byId = /^rfc822msgid:(.+)$/.exec(input.q ?? '');
    return this.shown()
      .reverse()
      .filter((m) => !input.labelIds || input.labelIds.every((label) => m.labelIds?.includes(label)))
      .filter((m) => !byId || header(m.payload?.headers ?? [], 'Message-ID') === `<${byId[1]}>`)
      .slice(0, input.maxResults)
      .map((m): GmailMessageRef => ({ id: m.id, threadId: m.threadId }));
  }

  async getThread(id: string) {
    if (this.down) throw new GoogleApiError(503, 'unavailable');
    const messages = this.shown().filter((m) => m.threadId === id);
    return messages.length > 0 ? messages : undefined;
  }

  async getAttachment(): Promise<string | undefined> {
    return undefined;
  }

  async prepareSend() {
    return this.send.bind(this);
  }

  async send(input: { raw: string; threadId?: string }) {
    const failure = this.sendFailures.shift();
    if (failure?.thenDown) this.down = true;
    if (failure && !failure.accepted) throw new GoogleApiError(failure.status ?? 400, 'unavailable');
    const id = `s${this.next++}`;
    const threadId = input.threadId ?? `t${this.next++}`;
    const mail = readSent(input.raw);
    this.messages.set(id, {
      id,
      threadId,
      labelIds: ['SENT'],
      internalDate: String(Date.now()),
      payload: {
        mimeType: 'multipart/alternative',
        headers: mail.headers,
        parts: [{ mimeType: 'text/plain', body: { data: b64(mail.text) } }],
      },
    });
    this.sent.push({ id, threadId, ...mail });
    if (failure?.status !== undefined) throw new GoogleApiError(failure.status, 'unavailable');
    if (failure) throw new Error('the host stopped after Gmail took the email');
    return { id, threadId };
  }
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

let gmail: FakeGmail;
let inbox: Inbox;
let main: Session;
let drive: FakeDrive;

function revokeDuringAuthentication(address: string) {
  vi.spyOn(gmail, 'prepareSend').mockImplementationOnce(async () => {
    await removePrincipalAddress(address);
    return gmail.send.bind(gmail);
  });
  return vi.spyOn(gmail, 'send');
}

function now(): string {
  return new Date().toISOString();
}

const hostSetup: ChannelSetup = {
  async onInbound(platformId, threadId, message) {
    await routeInbound({
      channelType: 'email',
      instance: 'email',
      platformId,
      threadId,
      message: {
        id: message.id,
        kind: message.kind,
        content: JSON.stringify(message.content),
        timestamp: message.timestamp,
        isMention: message.isMention,
        isGroup: message.isGroup,
        authenticatedSender: message.authenticatedSender,
      },
    });
  },
  onInboundEvent: () => undefined,
  onMetadata: () => undefined,
  onAction: () => undefined,
};

async function startInbox(): Promise<void> {
  await teardownChannelAdapters();
  inbox = createInbox({
    gmail,
    calendar: {
      list: async () => [],
      patchNotifications: async () => undefined,
      subscribe: async () => undefined,
      unsubscribe: async () => undefined,
    },
    drive,
    sleep: async () => undefined,
  });
  registerChannelAdapter('email', { factory: () => inbox.adapter, defaults: EMAIL_CHANNEL_DEFAULTS });
  await initChannelAdapters(() => hostSetup);
  setDeliveryAdapter(createChannelDeliveryAdapter());
}

interface Row {
  readonly id: string;
  readonly platform_id: string | null;
  /** Absent from the host's answers to a request. */
  readonly text?: string;
  readonly signal?: { readonly type: string; readonly thread_id: string | null };
}

function rows(session: Session): Row[] {
  const file = inboundDbPath(session.agent_group_id, session.id);
  if (!fs.existsSync(file)) return [];
  const db = new Database(file, { readonly: true });
  const found = db.prepare('SELECT id, platform_id, content FROM messages_in ORDER BY seq').all() as Array<{
    id: string;
    platform_id: string | null;
    content: string;
  }>;
  db.close();
  return found.map(({ content, ...row }) => ({ ...row, ...(JSON.parse(content) as Omit<Row, 'id' | 'platform_id'>) }));
}

/** What the host told a session its message was not sent for. */
function refusals(session: Session): string[] {
  return rows(session)
    .map((row) => row.text ?? '')
    .filter((text) => text.startsWith('Your message was not sent:'));
}

function deliveryStatus(session: Session, id: string): string | undefined {
  const db = new Database(inboundDbPath(session.agent_group_id, session.id), { readonly: true });
  const row = db.prepare('SELECT status FROM delivered WHERE message_out_id = ?').get(id) as
    { status: string } | undefined;
  db.close();
  return row?.status;
}

/** The thread a Gmail thread maps to. */
async function threadOf(gmailThreadId: string): Promise<string> {
  const thread = await findThreadFor({ gmailThreadId, inReplyTo: [], references: [] });
  if (!thread) throw new Error(`No thread holds Gmail thread ${gmailThreadId}`);
  return thread.threadKey;
}

async function threadSession(threadKey: string): Promise<Session> {
  const { inbox: inboxId } = await emailMessagingGroupIds();
  const session = await findSessionForAgent('ag-external', inboxId ?? '', threadKey);
  if (!session) throw new Error(`No external-email session for ${threadKey}`);
  return session;
}

/** Mail arrives in a Gmail thread and is routed; returns its thread and external-email's session for it. */
async function arrives(mail: IncomingMail & { readonly threadId: string }): Promise<{ key: string; session: Session }> {
  gmail.receive(mail);
  await inbox.tick();
  const key = await threadOf(mail.threadId);
  return { key, session: await threadSession(key) };
}

/** A thread main handed over to these people before Gmail has it, and external-email's session for it. */
async function handedOver(people: readonly string[]): Promise<{ key: string; session: Session }> {
  const { threadKey } = await createThread(null, now());
  await recordThreadAddresses(threadKey, people, 'main', now());
  const { inbox: inboxId } = await emailMessagingGroupIds();
  const { session } = await resolveSession('ag-external', inboxId ?? '', threadKey, 'per-thread');
  return { key: threadKey, session };
}

let outgoing = 0;

/** A row the agent wrote itself, delivered at once. */
async function queue(
  session: Session,
  row: { platformId: string; threadKey: string; content: Record<string, unknown>; files?: Record<string, Buffer> },
): Promise<string> {
  const id = `out-${++outgoing}`;
  for (const [name, data] of Object.entries(row.files ?? {})) {
    const dir = path.join(sessionDir(session.agent_group_id, session.id), 'outbox', id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, name), data);
  }
  const db = new Database(outboundDbPath(session.agent_group_id, session.id));
  db.prepare(
    `INSERT INTO messages_out (id, timestamp, kind, platform_id, channel_type, thread_id, content)
     VALUES (?, ?, 'chat', ?, 'email', ?, ?)`,
  ).run(id, now(), row.platformId, row.threadKey, JSON.stringify(row.content));
  db.close();
  await deliverSessionMessages(session);
  return id;
}

/** An `email_send` request as the runner's tool writes it, with its files staged in the request's outbox. */
async function emailSend(
  session: Session,
  fields: Record<string, unknown>,
  files: Record<string, Buffer> = {},
  requestId = `act-send-${++outgoing}`,
): Promise<ResponseFrame> {
  for (const [name, data] of Object.entries(files)) {
    const dir = path.join(sessionDir(session.agent_group_id, session.id), 'outbox', requestId);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, name), data);
  }
  const db = new Database(outboundDbPath(session.agent_group_id, session.id));
  db.prepare(
    `INSERT INTO messages_out (id, timestamp, kind, platform_id, channel_type, thread_id, content)
     VALUES (?, ?, 'system', NULL, NULL, NULL, ?)`,
  ).run(
    requestId,
    now(),
    JSON.stringify({
      ...fields,
      ...(Object.keys(files).length === 0 ? {} : { files: Object.keys(files) }),
      action: EMAIL_SEND_ACTION,
      requestId,
    }),
  );
  db.close();
  await deliverSessionMessages(session);
  return answerTo(session, requestId);
}

function answerTo(session: Session, requestId: string): ResponseFrame {
  const answer = rows(session).find((row) => row.id === `action-resp-${requestId}`) as
    (Row & { frame?: ResponseFrame }) | undefined;
  if (answer?.frame === undefined) throw new Error(`${requestId} was not answered`);
  return answer.frame;
}

function refusalOf(frame: ResponseFrame): string {
  if (frame.ok) throw new Error(`accepted: ${JSON.stringify(frame.data)}`);
  return frame.error.message;
}

/**
 * Hand a file over for a thread, as main's handoff records it: the host's
 * copy, by its SHA-256 and its place in the data directory (or wherever
 * `recorded` says); returns the copy's path.
 */
async function handFile(
  threadKey: string,
  name: string,
  data: Buffer,
  recorded = path.join('handed', threadKey, name),
): Promise<string> {
  const hostPath = path.resolve(TEST_DIR, recorded);
  fs.mkdirSync(path.dirname(hostPath), { recursive: true });
  fs.writeFileSync(hostPath, data);
  await getDb().run(
    'INSERT INTO gws_ea_thread_files (thread_key, sha256, file_name, host_path, handed_at) VALUES (?, ?, ?, ?, ?)',
    threadKey,
    createHash('sha256').update(data).digest('hex'),
    name,
    recorded,
    now(),
  );
  return hostPath;
}

beforeEach(async () => {
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  await runMigrations(await initTestDb());

  for (const [id, name] of [
    ['ag-main', 'main'],
    ['ag-external', 'external-email'],
  ] as const) {
    await createAgentGroup({ id, name, folder: name, agent_provider: null, created_at: now() });
  }
  await createMessagingGroup({
    id: 'mg-dm',
    channel_type: 'gchat',
    platform_id: 'spaces/dm',
    name: 'dm',
    is_group: 0,
    unknown_sender_policy: 'strict',
    created_at: now(),
  });
  await upsertUser({ id: PRINCIPAL_USER, kind: 'gchat', display_name: 'Pat', created_at: now() });
  await bindVerifiedPrincipalUser(PRINCIPAL_USER, now());
  await upsertUserDm({
    user_id: PRINCIPAL_USER,
    channel_type: 'gchat',
    messaging_group_id: 'mg-dm',
    resolved_at: now(),
  });
  await getDb().run(
    `UPDATE gws_ea_profile
        SET assistant_first_name=COALESCE(assistant_first_name,'Juno'),principal_first_name=COALESCE(principal_first_name,'Morgan'),main_agent_group_id = ?, assistant_first_name = 'Juno', assistant_last_name = NULL, assistant_workspace_email = ?,
            principal_first_name = 'Pat', principal_last_name = NULL, principal_timezone = 'America/New_York'
      WHERE singleton = 1`,
    'ag-main',
    JUNO,
  );
  await addPrincipalAddress(PRINCIPAL);
  await addPrivateValue({ label: 'Home', kind: 'address', value: HOME });

  // Everyone gets the same Drive permission id in every test, so an id the link check cached stays true.
  drive = new FakeDrive(JUNO);
  for (const person of [PRINCIPAL, SAM, SALES, JANE, REMY, STRANGER]) drive.addAccount(person);
  workspace.drive = drive;
  workspace.visits.length = 0;

  gmail = new FakeGmail();
  await ensureInbox('ag-external');
  await ensurePrincipalConversation('ag-main');
  await startInbox();
  main = (await resolveSession('ag-main', 'mg-dm', null, 'agent-shared')).session;
  await inbox.tick(); // the first poll takes Gmail's current history id
});

afterEach(async () => {
  await teardownChannelAdapters();
  await closeDb();
  fs.rmSync(OUTSIDE_DIR, { recursive: true, force: true });
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
});

// ---------------------------------------------------------------------------
// Replies
// ---------------------------------------------------------------------------

describe("external-email's plain reply", () => {
  it('is refused before Gmail and sends it back to email_send, which sends the same words', async () => {
    const { key, session } = await arrives({ threadId: 'g-1', from: SAM, body: 'Next week?' });
    vi.mocked(requestWake).mockClear();
    const id = await queue(session, {
      platformId: INBOX_PLATFORM_ID,
      threadKey: key,
      content: { text: 'Tuesday works.' },
    });
    expect(deliveryStatus(session, id)).toBe('failed');
    expect(gmail.sent).toEqual([]);
    expect(refusals(session)).toEqual([
      'Your message was not sent: email in this thread goes out only with email_send, which answers once it is sent. If this was an email for them, send it with email_send, then correct your account with tell_main; a note to yourself needs nothing more.',
    ]);
    expect(vi.mocked(requestWake).mock.calls.map(([woken]) => woken.id)).toEqual([session.id]);

    expect(await emailSend(session, { text: 'Tuesday works.' })).toMatchObject({
      ok: true,
      data: { message: 'Your email is sent. Now give main your account of it with tell_main.' },
    });
    expect(gmail.sent.map((sent) => sent.to)).toEqual([[SAM]]);
  });

  it("leaves main's plain reply to the principal alone", async () => {
    gmail.receive({ threadId: 'g-pat', from: `Pat <${PRINCIPAL}>`, principal: true, body: 'Any news?' });
    await inbox.tick();
    const id = await queue(main, {
      platformId: PRINCIPAL_PLATFORM_ID,
      threadKey: await threadOf('g-pat'),
      content: { text: 'Sam picked Tuesday.' },
    });
    expect(deliveryStatus(main, id)).toBe('delivered');
    expect(gmail.sent.map((sent) => sent.to)).toEqual([[PRINCIPAL]]);
  });
});

describe("external-email's reply by email_send", () => {
  it('dates the quoted message on the install clock, whatever stay the principal is on', async () => {
    const trip = TIMEZONE === 'Asia/Tokyo' ? 'Pacific/Auckland' : 'Asia/Tokyo';
    await addStay({
      locality: 'Away',
      zone: trip,
      start: '2026-01-01',
      end: '2036-01-01',
      source: 'said',
      certainty: 'certain',
    });
    const id = gmail.receive({
      threadId: 'g-trip',
      from: `Sam <${SAM}>`,
      messageId: '<s-trip@acme.example>',
      body: 'Can Pat meet next week?',
    });
    await inbox.tick();
    const key = await threadOf('g-trip');
    await emailSend(await threadSession(key), { text: 'Thursday at 10 works for Pat.' });
    const sentAt = new Date(Number(gmail.messages.get(id)?.internalDate)).toISOString();
    expect(formatLocalTime(sentAt, trip)).not.toBe(formatLocalTime(sentAt, TIMEZONE));
    expect(gmail.sent[0]?.text).toContain(
      `On ${new Date(sentAt).toLocaleDateString('en-US', { timeZone: TIMEZONE, weekday: 'short' })}, ${formatLocalTime(sentAt, TIMEZONE).replace(/, (\d+:)/u, ' at $1')}, Sam <${SAM}> wrote:`,
    );
  });

  it('goes to everyone the latest message placed, quoting it, and never touches a principal-only note', async () => {
    const { key, session } = await arrives({
      threadId: 'g-coffee',
      from: `Sam <${SAM}>`,
      cc: [JANE],
      messageId: '<s1@acme.example>',
      body: 'Can Pat meet next week?',
    });
    gmail.receive({
      threadId: 'g-coffee',
      from: `Jane <${JANE}>`,
      to: [JUNO, SAM],
      cc: [SALES],
      subject: 'Re: Coffee?',
      messageId: '<j1@partner.example>',
      inReplyTo: '<s1@acme.example>',
      references: ['<s1@acme.example>'],
      body: 'Adding our sales lead.',
    });
    gmail.receive({
      threadId: 'g-coffee',
      from: `Pat <${PRINCIPAL}>`,
      principal: true,
      subject: 'Re: Coffee?',
      messageId: '<p1@principal.example>',
      inReplyTo: '<j1@partner.example>',
      body: 'Between us: keep it short.',
    });
    await inbox.tick();
    expect(await threadMessages(key, 'principal')).toHaveLength(1);

    expect(
      await emailSend(session, { text: 'Thursday at **10** works for Pat.\n\nBest,\nJuno | EA to Pat' }),
    ).toMatchObject({ ok: true });
    const [sent] = gmail.sent;
    expect(sent.to).toEqual([JANE, SAM]);
    expect(sent.cc).toEqual([SALES]);
    expect(header(sent.headers, 'Bcc')).toBeUndefined();
    expect(sent.threadId).toBe('g-coffee');
    expect(header(sent.headers, 'From')).toBe(`Juno <${JUNO}>`);
    expect(header(sent.headers, 'Subject')).toBe('Re: Coffee?');
    expect(header(sent.headers, 'In-Reply-To')).toBe('<j1@partner.example>');
    expect(header(sent.headers, 'References')).toBe('<s1@acme.example> <j1@partner.example>');
    expect(sent.text).toMatch(/Jane <jane@partner\.example> wrote:\n\n> Adding our sales lead\./u);
    // The plain part reads as typed; only the HTML part is formatted.
    expect(sent.text.slice(0, sent.text.indexOf('\n\nOn '))).toBe(
      'Thursday at 10 works for Pat.\n\nBest,\nJuno | EA to Pat',
    );
    expect(sent.html).toContain('<strong>10</strong>');
    expect(sent.text.match(/Juno \| EA to Pat/gu)).toHaveLength(1);
    for (const part of [sent.text, sent.html, ...sent.headers.map((h) => h.value)]) {
      expect(part).not.toMatch(/keep it short|p1@principal/u);
    }
    expect((await threadMessages(key, 'outside')).at(-1)?.gmailMessageId).toBe(sent.id);

    // The next reply answers the assistant's own email: to the people it went to.
    await emailSend(session, { text: 'The invitation is on its way.' });
    expect(gmail.sent[1]).toMatchObject({ to: [JANE, SAM], cc: [SALES], threadId: 'g-coffee' });
    expect(header(gmail.sent[1].headers, 'In-Reply-To')).toBe(header(sent.headers, 'Message-ID'));
  });

  it('quotes the message it answers whole, a private value its writer put there included', async () => {
    const { session } = await arrives({ threadId: 'g-1', from: SAM, body: `Is Pat still at ${HOME}?` });
    // The check reads what the assistant wrote; the quote shows its readers only what they already received.
    expect(await emailSend(session, { text: 'Pat will be in touch about that.' })).toMatchObject({ ok: true });
    expect(gmail.sent[0].text).toContain(`> Is Pat still at ${HOME}?`);
  });

  it('is answered as sent on a replay when Gmail took it before a stop, even when a check would now refuse it (G10)', async () => {
    const { key, session } = await arrives({ threadId: 'g-1', from: SAM, body: 'Next week?' });
    const message = {
      kind: 'chat',
      content: { text: 'Tuesday at the Bluebird office works.', request: 'act-stopped' },
    };
    // Gmail keeps the email, then answers nothing: the send stays pending.
    gmail.sendFailures.push({ accepted: true, status: 503, thenDown: true });
    await expect(inbox.adapter.deliver(INBOX_PLATFORM_ID, key, message)).rejects.toThrow(
      'Whether the email went could not be confirmed',
    );
    expect(gmail.sent).toHaveLength(1);

    // While Gmail is still down, the replay cannot tell either.
    expect(refusalOf(await emailSend(session, { text: message.content.text }, {}, message.content.request))).toMatch(
      /may have gone out\. Do not send it again/u,
    );
    expect(gmail.sent).toHaveLength(1);
    gmail.down = false;

    // The principal names a private detail that email holds, after Gmail took it.
    await addPrivateValue({ label: 'Office', kind: 'other', value: 'Bluebird office' });
    expect(await inbox.adapter.deliver(INBOX_PLATFORM_ID, key, message)).toBe(gmail.sent[0].id);
    expect(gmail.sent).toHaveLength(1);
    expect((await threadMessages(key, 'outside')).at(-1)?.gmailMessageId).toBe(gmail.sent[0].id);
  });

  it("finds a thread's first email Gmail took before failing, though the thread has no Gmail thread yet", async () => {
    const { key, session } = await handedOver([REMY]);
    gmail.sendFailures.push({ accepted: true, status: 503 });
    const answer = await emailSend(session, { subject: 'Lunch', text: 'Lunch on Tuesday?' });
    expect(answer).toMatchObject({ ok: true, data: { thread_key: key } });
    expect(gmail.sent).toHaveLength(1);
    expect((await getThread(key))?.gmailThreadId).toBe(gmail.sent[0].threadId);
  });

  it('is answered from its record when Gmail took it but delivery never recorded it', async () => {
    const { key } = await arrives({ threadId: 'g-1', from: SAM, body: 'Next week?' });
    const message = { kind: 'chat', content: { text: 'Tuesday works.', request: 'act-unrecorded' } };
    const first = await inbox.adapter.deliver(INBOX_PLATFORM_ID, key, message);
    expect(await inbox.adapter.deliver(INBOX_PLATFORM_ID, key, message)).toBe(first);
    expect(gmail.sent).toHaveLength(1);
  });

  it('says the email may have gone, and not to send it again, when Gmail stops answering before confirming it', async () => {
    const { key, session } = await arrives({ threadId: 'g-1', from: SAM, body: 'Next week?' });
    gmail.sendFailures.push({ accepted: true, status: 503, thenDown: true });
    expect(refusalOf(await emailSend(session, { text: 'Tuesday works.' }))).toBe(
      'Your email could not be confirmed as sent, so it may have gone out. Do not send it again; report it as unconfirmed.',
    );
    expect(gmail.sent).toHaveLength(1);
    expect(await outsideSends(key)).toMatchObject({ last: { confirmed: false }, sentSinceHandoff: true });
  });

  it('keeps the send to be found again when Gmail took it and saving that failed', async () => {
    const { key, session } = await arrives({ threadId: 'g-1', from: SAM, body: 'Next week?' });
    await getDb().exec(
      "CREATE TRIGGER full_disk BEFORE UPDATE ON gws_ea_thread_sends BEGIN SELECT RAISE(ABORT, 'disk full'); END",
    );
    const request = 'act-unsaved';
    expect(refusalOf(await emailSend(session, { text: 'Tuesday works.' }, {}, request))).toMatch(
      /may have gone out\. Do not send it again/u,
    );
    await getDb().exec('DROP TRIGGER full_disk');
    const message = { kind: 'chat', content: { text: 'Tuesday works.', request } };
    expect(await inbox.adapter.deliver(INBOX_PLATFORM_ID, key, message)).toBe(gmail.sent[0].id);
    expect(gmail.sent).toHaveLength(1);
  });

  it.each([
    [
      'its last try',
      [
        { status: 503, accepted: false },
        { status: 503, accepted: false },
        { status: 503, accepted: true },
      ],
    ],
    [
      'a try before the one it refuses',
      [
        { status: 503, accepted: true },
        { status: 400, accepted: false },
      ],
    ],
    ['a try it timed out on', [{ status: 408, accepted: true }]],
  ])('never says an email was not sent when Gmail took %s and Sent does not show it yet', async (_which, failures) => {
    const { key, session } = await arrives({ threadId: 'g-1', from: SAM, body: 'Next week?' });
    gmail.sentLags = true;
    gmail.sendFailures.push(...failures);
    expect(refusalOf(await emailSend(session, { text: 'Tuesday works.' }))).toMatch(
      /may have gone out\. Do not send it again/u,
    );
    expect(gmail.sent).toHaveLength(1);
    expect(await outsideSends(key)).toMatchObject({ last: { confirmed: false }, sentSinceHandoff: true });
  });

  it('keeps a send that may have gone when a check refuses its replay before Sent shows it', async () => {
    const { key, session } = await arrives({ threadId: 'g-1', from: SAM, body: 'Next week?' });
    const text = 'Tuesday at the Bluebird office works.';
    const request = 'act-lagging';
    gmail.sentLags = true;
    gmail.sendFailures.push({ accepted: true, status: 408 });
    await emailSend(session, { text }, {}, request);
    await addPrivateValue({ label: 'Office', kind: 'other', value: 'Bluebird office' });

    const message = { kind: 'chat', content: { text, request } };
    await expect(inbox.adapter.deliver(INBOX_PLATFORM_ID, key, message)).rejects.toThrow(
      'Whether the email went could not be confirmed',
    );
    expect(await outsideSends(key)).toMatchObject({ last: { confirmed: false } });

    gmail.sentLags = false;
    expect(await inbox.adapter.deliver(INBOX_PLATFORM_ID, key, message)).toBe(gmail.sent[0].id);
    expect(gmail.sent).toHaveLength(1);
  });

  it('says the email was not sent, and to report it, when Gmail turned every try away', async () => {
    const { key, session } = await arrives({ threadId: 'g-1', from: SAM, body: 'Next week?' });
    gmail.sendFailures.push(...Array.from({ length: 3 }, () => ({ accepted: false, status: 429 })));
    expect(refusalOf(await emailSend(session, { text: 'Tuesday works.' }))).toBe(
      'Your email was not sent: Gmail could not be reached. Try again shortly, and report it if it still does not go.',
    );
    expect(gmail.sent).toEqual([]);
    expect(await outsideSends(key)).toEqual({ sentSinceHandoff: false, handedOver: false });
  });

  it.each([
    ['after Gmail kept it', [{ status: 503, accepted: true }]],
    ['before Gmail kept it', [{ status: 503, accepted: false }]],
    [
      'every try, Gmail keeping the last',
      [
        { status: 503, accepted: false },
        { status: 503, accepted: false },
        { status: 503, accepted: true },
      ],
    ],
  ])('backs off when Gmail fails %s, and goes exactly once', async (_when, failures) => {
    const { session } = await arrives({ threadId: 'g-1', from: SAM, body: 'Next week?' });
    gmail.sendFailures.push(...failures);
    expect(await emailSend(session, { text: 'Tuesday works.' })).toMatchObject({ ok: true });
    expect(gmail.sent).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// email_send
// ---------------------------------------------------------------------------

describe('email_send from external-email', () => {
  it('starts a thread main handed over, with its subject, to the people main named, and the answer comes back to it', async () => {
    const { key, session } = await handedOver([REMY]);
    const answer = await emailSend(session, {
      subject: 'Thirty minutes with Pat',
      text: 'Hi Remy,\n\nPat asked me to find thirty minutes with you.\n\nBest,\nJuno',
    });
    expect(answer).toMatchObject({ ok: true, data: { thread_key: key } });
    const [sent] = gmail.sent;
    expect(sent.to).toEqual([REMY]);
    expect(sent.cc).toEqual([]);
    expect(header(sent.headers, 'Subject')).toBe('Thirty minutes with Pat');
    expect(header(sent.headers, 'In-Reply-To')).toBeUndefined();
    expect(header(sent.headers, 'References')).toBeUndefined();
    expect(sent.text).not.toContain('wrote:');
    expect((await getThread(key))?.gmailThreadId).toBe(sent.threadId);

    gmail.receive({
      threadId: sent.threadId,
      from: REMY,
      subject: 'Re: Thirty minutes with Pat',
      inReplyTo: header(sent.headers, 'Message-ID'),
      body: 'Tuesday?',
    });
    await inbox.tick();
    expect(await threadOf(sent.threadId)).toBe(key);
    expect(rows(session).some((row) => row.text?.includes('Tuesday?'))).toBe(true);

    expect(refusalOf(await emailSend(session, { subject: 'Another subject', text: 'Tuesday it is.' }))).toMatch(
      /subject/u,
    );
    const other = await handedOver([REMY]);
    expect(refusalOf(await emailSend(other.session, { text: 'Hi again' }))).toMatch(/subject/u);
    expect(gmail.sent).toHaveLength(1);
  });

  it('sends to anyone a message put on the thread or main named, and refuses anyone else', async () => {
    const { key, session } = await arrives({ threadId: 'g-1', from: SAM, cc: [JANE], body: 'Looping in Jane.' });
    gmail.receive({ threadId: 'g-1', from: SAM, body: 'Jane dropped off this one; please keep her posted.' });
    await inbox.tick();

    expect(
      await emailSend(session, { to: [SAM], cc: [JANE], text: 'Of course. Jane, Pat is free Tuesday.' }),
    ).toMatchObject({ ok: true });
    expect(gmail.sent[0]).toMatchObject({ to: [SAM], cc: [JANE], threadId: 'g-1' });
    expect(gmail.sent[0].text).toContain('please keep her posted');

    await recordThreadAddresses(key, [SALES], 'main', now());
    expect(await emailSend(session, { to: [SAM], cc: [SALES], text: 'Copying our sales lead.' })).toMatchObject({
      ok: true,
    });

    const stranger = refusalOf(await emailSend(session, { to: [SAM], cc: [STRANGER], text: 'Copying a colleague.' }));
    expect(stranger).toContain(STRANGER);
    expect(stranger).toMatch(/main/u);
    expect(refusalOf(await emailSend(session, { to: [JUNO], text: 'A note to myself.' }))).toMatch(/assistant/u);
    expect(refusalOf(await emailSend(session, { to: [], cc: [JANE], text: 'Jane, Pat is free Tuesday.' }))).toMatch(
      /someone on To/u,
    );
    expect(refusalOf(await emailSend(session, { thread_key: key, text: 'Hello.' }))).toMatch(/own thread/u);
    expect(gmail.sent).toHaveLength(2);
  });

  it.each([
    ['its words', { text: `Come by ${HOME} at noon.` }],
    ['its subject', { subject: 'Lunch at 12 Elm Road', text: 'See you there.' }],
    ['a link target', { text: 'Here are [directions](https://maps.example/?q=12&#32;Elm&#32;Road).' }],
  ])('refuses a private value in %s', async (_where, fields) => {
    const { session } = await handedOver([REMY]);
    const reason = refusalOf(await emailSend(session, { subject: 'Lunch', ...fields }));
    expect(reason).toMatch(/private address/u);
    expect(reason).not.toMatch(/elm|springfield|home/iu);
    expect(gmail.sent).toEqual([]);
  });

  it('refuses a private value in the text of a file it sends, or among the people it names', async () => {
    const { key, session } = await handedOver([REMY]);
    const directions = Buffer.from(`Parking is behind ${HOME}.`);
    await handFile(key, 'Directions.txt', directions);
    const filed = refusalOf(
      await emailSend(session, { subject: 'Lunch', text: 'Directions attached.' }, { 'directions.txt': directions }),
    );
    expect(filed).toMatch(/private address/u);

    const personal = 'lena.ford@family.example';
    await addPrivateValue({ label: 'Lena at home', kind: 'email', value: personal });
    await recordThreadAddresses(key, [personal], 'main', now());
    const named = refusalOf(
      await emailSend(session, { subject: 'Lunch', to: [REMY], cc: [personal], text: 'Lunch on Tuesday?' }),
    );
    expect(named).toMatch(/private email address/u);

    for (const reason of [filed, named]) expect(reason).not.toMatch(/elm|springfield|lena\.ford/iu);
    expect(gmail.sent).toEqual([]);
  });

  it.each([
    '<div>12 Elm <b>Road</b>, Springfield</div>',
    '<div>12 Elm <span hidden>noise</span>Road, Springfield</div>',
    '<div>12 Elm <img alt="Road">, Springfield</div>',
  ])('omits a quote that would reveal a private value to a new reader after rendering %s', async (html) => {
    const { key, session } = await arrives({
      threadId: 'g-html',
      from: SAM,
      body: 'Innocent',
      html,
    });
    await recordThreadAddresses(key, [JANE], 'main', now());
    expect(await emailSend(session, { to: [SAM, JANE], text: 'Here you go.' })).toMatchObject({ ok: true });
    expect(gmail.sent[0].html).not.toMatch(/gmail_quote|Elm/u);
    expect(gmail.sent[0].text).not.toContain('Innocent');
  });

  it('refuses a private HTML quote if a new Cc loses principal status during Gmail authentication', async () => {
    await addPrincipalAddress(JANE);
    const { key, session } = await arrives({
      threadId: 'g-change',
      from: SAM,
      body: 'Innocent',
      html: '<div>12 Elm <b>Road</b>, Springfield</div>',
    });
    await recordThreadAddresses(key, [JANE], 'main', now());
    const post = revokeDuringAuthentication(JANE);
    const reason = refusalOf(await emailSend(session, { to: [SAM], cc: [JANE], text: 'Here you go.' }));
    expect(reason).toMatch(/private/iu);
    expect(reason).not.toMatch(/elm|springfield/iu);
    expect(post).not.toHaveBeenCalled();
    expect(gmail.sent).toEqual([]);
  });

  it.each([false, true])(
    'stops a retry after a principal address is revoked with Sent empty (accepted = %s)',
    async (accepted) => {
      await addPrincipalAddress(JANE);
      const { key, session } = await arrives({
        threadId: 'g-retry',
        from: SAM,
        body: 'Innocent',
        html: `<b>${HOME}</b>`,
      });
      await recordThreadAddresses(key, [JANE], 'main', now());
      const post = vi.spyOn(gmail, 'send');
      gmail.sendFailures.push({ status: 503, accepted });
      vi.spyOn(gmail, 'listMessages').mockResolvedValue([]);
      vi.spyOn(gmail, 'getThread').mockImplementationOnce(async () => {
        await removePrincipalAddress(JANE);
        return [];
      });
      const reason = refusalOf(await emailSend(session, { to: [JANE], cc: [SAM], text: 'Here you go.' }));
      expect(reason).toMatch(/may have gone out/iu);
      expect(post).toHaveBeenCalledOnce();
      expect(readSent(post.mock.calls[0][0].raw).html).toContain(HOME);
      expect(gmail.sent).toHaveLength(accepted ? 1 : 0);
    },
  );

  it('sends nested HTML quotes on both sides of the inbox, including older text-only history', async () => {
    const html =
      '<b>One</b><div class="gmail_quote"><blockquote class="gmail_quote">Two<br>\n&gt; Three</blockquote></div>';
    const original = { body: 'One\n> Two\n> > Three', html };
    const { session } = await arrives({ threadId: 'g-html-outside', from: SAM, ...original });
    expect(await emailSend(session, { text: 'Thanks.' })).toMatchObject({ ok: true });
    gmail.receive({ threadId: 'g-html-main', from: PRINCIPAL, principal: true, ...original });
    await inbox.tick();
    expect(await emailSend(main, { thread_key: await threadOf('g-html-main'), text: 'Understood.' })).toMatchObject({
      ok: true,
    });
    expect(gmail.sent).toHaveLength(2);
    for (const sent of gmail.sent) {
      expect(sent.html).toContain('<b>One</b>');
      expect(sent.html.match(/<blockquote class="gmail_quote"/gu)).toHaveLength(3);
      expect(sent.html).not.toContain('&gt; Three');
      expect(sent.text).toContain('> > > Three');
    }
  });

  it('leaves out the quote for someone the quoted message never reached when it holds a private value for them', async () => {
    await arrives({ threadId: 'g-1', from: SAM, cc: [JANE], body: 'Looping in Jane.' });
    // Sam writes on to the assistant alone.
    const { session } = await arrives({ threadId: 'g-1', from: SAM, body: `Is Pat still at ${HOME}?` });

    expect(await emailSend(session, { to: [SAM], cc: [JANE], text: 'Jane, Pat is free Tuesday.' })).toMatchObject({
      ok: true,
    });
    expect(gmail.sent[0]).toMatchObject({ to: [SAM], cc: [JANE], threadId: 'g-1' });
    expect(gmail.sent[0].text).toContain('Jane, Pat is free Tuesday.');
    expect(gmail.sent[0].text).not.toMatch(/Elm Road/u);
  });

  it('leaves out the quote for someone new when only its attribution holds a private value for them', async () => {
    await addPrivateValue({ label: 'Codename', kind: 'other', value: 'Project Bluebird' });
    const { key, session } = await arrives({ threadId: 'g-1', from: `Project Bluebird <${SAM}>`, body: 'Next week?' });
    await recordThreadAddresses(key, [JANE], 'main', now());
    expect(await emailSend(session, { to: [SAM], cc: [JANE], text: 'Jane, Pat is free Tuesday.' })).toMatchObject({
      ok: true,
    });
    expect(gmail.sent[0]).toMatchObject({ to: [SAM], cc: [JANE] });
    for (const part of [gmail.sent[0].text, gmail.sent[0].html]) expect(part).not.toMatch(/bluebird|wrote:/iu);

    // Sam received such a message, so a reply to Sam alone quotes it under its attribution.
    const other = await arrives({ threadId: 'g-2', from: `Project Bluebird <${SAM}>`, body: 'And lunch?' });
    await emailSend(other.session, { text: 'Lunch works too.' });
    expect(gmail.sent[1].text).toMatch(/Project Bluebird <sam@acme\.example> wrote:/u);
  });

  it("never shows someone new a thread's subject that holds a private value, naming only that it would", async () => {
    const { key, session } = await arrives({ threadId: 'g-1', from: SAM, subject: `Lunch at ${HOME}`, body: 'Noon?' });
    await recordThreadAddresses(key, [JANE], 'main', now());

    const reason = refusalOf(await emailSend(session, { to: [SAM], cc: [JANE], text: 'Jane, noon works for Pat.' }));
    expect(reason).toMatch(/subject or the people/u);
    expect(reason).not.toMatch(/elm|springfield|home/iu);
    expect(gmail.sent).toEqual([]);

    // Sam wrote that subject, so a reply to Sam carries it.
    await emailSend(session, { text: 'Noon works for Pat.' });
    expect(header(gmail.sent[0].headers, 'Subject')).toBe(`Re: Lunch at ${HOME}`);
  });

  it('attaches only a file main handed over for this thread, as the host holds it', async () => {
    const { key, session } = await handedOver([REMY]);
    const quote = Buffer.from('%PDF-1.4 the quote');
    const hostCopy = await handFile(key, 'Acme quote.pdf', quote);
    const elsewhere = await handedOver([REMY]);
    await handFile(elsewhere.key, 'Other.pdf', Buffer.from('another thread'));

    expect(
      await emailSend(session, { subject: 'Your quote', text: 'Attached.' }, { 'quote.pdf': quote }),
    ).toMatchObject({ ok: true });
    expect(gmail.sent[0].files).toEqual([{ name: 'Acme quote.pdf', data: quote }]);

    for (const data of [Buffer.from('a file nobody handed over'), Buffer.from('another thread')]) {
      expect(refusalOf(await emailSend(session, { text: 'And this.' }, { 'extra.pdf': data }))).toMatch(
        /not a file main handed over/u,
      );
    }

    // The checks read the bytes main handed over, so a host copy changed since then never goes.
    fs.writeFileSync(hostCopy, 'a different file');
    expect(refusalOf(await emailSend(session, { text: 'Attached again.' }, { 'quote.pdf': quote }))).toMatch(
      /changed after main handed it over/u,
    );
    expect(gmail.sent).toHaveLength(1);
  });

  it.each([
    ['a path that climbs out of it', path.relative(TEST_DIR, path.join(OUTSIDE_DIR, 'Acme quote.pdf'))],
    ['an absolute path elsewhere', path.join(OUTSIDE_DIR, 'Acme quote.pdf')],
  ])('never sends a host copy recorded outside the data directory: %s', async (_how, recorded) => {
    const { key, session } = await handedOver([REMY]);
    const quote = Buffer.from('%PDF-1.4 the quote');
    await handFile(key, 'Acme quote.pdf', quote, recorded);

    expect(
      refusalOf(await emailSend(session, { subject: 'Your quote', text: 'Attached.' }, { 'quote.pdf': quote })),
    ).toMatch(/The host's copy of Acme quote\.pdf is recorded outside the data directory/u);
    expect(gmail.sent).toEqual([]);
  });

  it('refuses a file it names but never staged, rather than sending without it', async () => {
    const { session } = await handedOver([REMY]);
    expect(
      refusalOf(await emailSend(session, { subject: 'Your quote', text: 'Attached.', files: ['quote.pdf'] })),
    ).toMatch(/staged with this request/u);
    expect(gmail.sent).toEqual([]);
  });

  it('sends nothing twice when a request is replayed after Gmail took it', async () => {
    const { key, session } = await handedOver([REMY]);
    const fields = { subject: 'Hello', text: 'Hi Remy', action: EMAIL_SEND_ACTION, requestId: 'act-replayed' };
    gmail.sendFailures.push({ accepted: true });
    const handle = getDeliveryAction(EMAIL_SEND_ACTION);
    if (!handle) throw new Error('email_send is not registered');
    await handle(fields, session);
    expect(gmail.sent).toHaveLength(1);
    await handle(fields, session); // the host replays the request after a restart
    expect(gmail.sent).toHaveLength(1);
    expect((await threadMessages(key, 'outside')).map((message) => message.gmailMessageId)).toEqual([gmail.sent[0].id]);

    // The same words in a new request are a new email.
    expect(await emailSend(session, { text: 'Hi Remy' })).toMatchObject({ ok: true });
    expect(gmail.sent).toHaveLength(2);
  });
});

describe('email_forward', () => {
  async function forward(fields: Record<string, unknown>, caller = main, requestId = `act-forward-${++outgoing}`) {
    const action = getDeliveryAction(EMAIL_FORWARD_ACTION);
    if (!action) throw new Error('email_forward is not registered');
    await action({ action: EMAIL_FORWARD_ACTION, requestId, ...fields }, caller);
    return answerTo(caller, requestId);
  }

  function loseAnswer(requestId: string) {
    const db = new Database(inboundDbPath(main.agent_group_id, main.id));
    db.prepare('DELETE FROM messages_in WHERE id = ?').run(`action-resp-${requestId}`);
    db.close();
  }

  function source(html: string, file = 'full') {
    const id = gmail.receive({ from: `Sam <${SAM}>`, cc: [SALES], threadId: 'source', subject: 'Trip' });
    const message = gmail.messages.get(id)!;
    gmail.messages.set(id, {
      ...message,
      payload: {
        mimeType: 'multipart/mixed',
        headers: [...(message.payload?.headers ?? []), { name: 'Bcc', value: STRANGER }],
        parts: [
          {
            mimeType: 'multipart/alternative',
            parts: [
              { mimeType: 'text/plain', body: { data: b64('Original text') } },
              { mimeType: 'text/html', body: { data: b64(html) } },
            ],
          },
          { filename: 'ticket.pdf', mimeType: 'application/pdf', body: { attachmentId: 'ticket', size: 4 } },
          { filename: 'info.txt', mimeType: 'text/plain', body: { data: b64(file) } },
        ],
      },
    });
    vi.spyOn(gmail, 'getAttachment').mockResolvedValue(b64('file'));
    return id;
  }

  it('sends the selected message alone as a fresh conversation with both files, safe formatting and exact recipients', async () => {
    const id = source('<p>Original <strong>text</strong></p><script>bad()</script><img src="https://tracker.test/i">');
    gmail.receive({ from: PRINCIPAL, principal: true, threadId: 'source', body: 'Keep this between us.' });
    await inbox.tick();
    const response = await forward({ message_id: id, to: [REMY, REMY], cc: [REMY, JANE], note: 'See **attached**.' });
    expect(response).toMatchObject({ ok: true });
    const [sent] = gmail.sent;
    expect(sent.threadId).not.toBe('source');
    expect(sent.to).toEqual([REMY]);
    expect(sent.cc).toEqual([JANE]);
    expect(header(sent.headers, 'From')).toBe(`Juno <${JUNO}>`);
    expect(header(sent.headers, 'Subject')).toBe('Fwd: Trip');
    for (const name of ['In-Reply-To', 'References', 'Bcc']) expect(header(sent.headers, name)).toBeUndefined();
    expect(sent.text).toContain('See attached.\n\n---------- Forwarded message');
    expect(sent.text).toContain(`From: Sam <${SAM}>`);
    expect(sent.text).toContain(`Cc: ${SALES}`);
    expect(sent.text).toContain('Original text');
    expect(sent.html).toContain('<strong>attached</strong>');
    expect(sent.html).toContain('Original <strong>text</strong>');
    expect(sent.text + sent.html).not.toMatch(/Keep this|tracker|bad\(\)|someone@else/u);
    expect(sent.files).toEqual([
      { name: 'ticket.pdf', data: Buffer.from('file') },
      { name: 'info.txt', data: Buffer.from('full') },
    ]);
    const key = await threadOf(sent.threadId);
    expect(response).toMatchObject({ data: { thread_key: key, message: expect.stringContaining(key) } });
    expect(await threadMessages(key, 'outside')).toMatchObject([{ gmailMessageId: sent.id }]);
    const followUp = await arrives({ from: REMY, threadId: sent.threadId, body: 'Thanks!' });
    expect(followUp.key).toBe(key);
  });

  it('can forward to the principal alone without a note and keeps the send on their side', async () => {
    const id = gmail.receive({ from: SAM, body: HOME, subject: 'Fwd: Address' });
    const response = await forward({ message_id: id, to: [PRINCIPAL] });
    expect(response).toMatchObject({ ok: true });
    const [sent] = gmail.sent;
    expect(sent.text).toMatch(/^---------- Forwarded message/u);
    expect(sent.text).toContain(HOME);
    expect(header(sent.headers, 'Subject')).toBe('Fwd: Address');
    expect(await threadMessages(await threadOf(sent.threadId), 'principal')).toHaveLength(1);
  });

  it('checks the recipient again if an address is revoked during the attachment download', async () => {
    await addPrincipalAddress(JANE);
    const id = source(HOME);
    vi.mocked(gmail.getAttachment).mockImplementationOnce(async () => {
      await removePrincipalAddress(JANE);
      return b64('file');
    });
    expect(refusalOf(await forward({ message_id: id, to: [JANE] }))).toMatch(/recipient/iu);
    expect(gmail.sent).toEqual([]);
  });

  it('checks the recipient after Gmail authentication before claiming a forward', async () => {
    await addPrincipalAddress(JANE);
    const id = gmail.receive({ from: SAM, body: HOME });
    const post = revokeDuringAuthentication(JANE);
    expect(refusalOf(await forward({ message_id: id, to: [JANE] }))).toMatch(/recipient/iu);
    expect(post).not.toHaveBeenCalled();
  });

  it('refuses to claim a forward if the requesting session closed during preparation', async () => {
    const id = source('Original');
    const post = vi.spyOn(gmail, 'send');
    vi.mocked(gmail.getAttachment).mockImplementationOnce(async () => {
      await updateSession(main.id, { status: 'closed' });
      return b64('file');
    });
    expect(refusalOf(await forward({ message_id: id, to: [REMY] }))).toMatch(/conversation.*ended/iu);
    expect(post).not.toHaveBeenCalled();
  });

  it('keeps each mixed alternative intact across files without duplicating the other representation', async () => {
    const id = gmail.receive({ from: SAM });
    const message = gmail.messages.get(id)!;
    gmail.messages.set(id, {
      ...message,
      payload: {
        mimeType: 'multipart/alternative',
        headers: message.payload?.headers,
        parts: ['plain', 'html'].map((format) => ({
          mimeType: 'multipart/mixed',
          parts: [
            { mimeType: `text/${format}`, body: { data: b64(`First ${format}`) } },
            { mimeType: 'application/pdf', filename: `${format}.pdf`, body: { data: b64(format) } },
            { mimeType: `text/${format}`, body: { data: b64(format === 'html' ? '<b>Last HTML</b>' : 'Last plain') } },
          ],
        })),
      },
    });
    expect(await forward({ message_id: id, to: [REMY] })).toMatchObject({ ok: true });
    const [sent] = gmail.sent;
    expect(sent.text).toContain('First plain\n\nLast plain');
    expect(sent.text).not.toMatch(/First html|Last HTML/u);
    expect(sent.html).toContain('First html<br><br><b>Last HTML</b>');
    expect(sent.html).not.toContain('plain');
    expect(sent.files.map((file) => file.name)).toEqual(['plain.pdf', 'html.pdf']);
  });

  it('keeps text after an attachment together with the earlier plain and HTML alternatives', async () => {
    const id = source('<b>Original</b>');
    const message = gmail.messages.get(id)!;
    const parts = [...message.payload!.parts!, { mimeType: 'text/plain', body: { data: b64('Last <line>') } }];
    gmail.messages.set(id, { ...message, payload: { ...message.payload, parts } });
    expect(await forward({ message_id: id, to: [JANE] })).toMatchObject({ ok: true });
    const [sent] = gmail.sent;
    expect(sent.text).toContain('Original text\n\nLast <line>');
    expect(sent.html).toContain('<b>Original</b>');
    expect(sent.html).toContain('Last &lt;line&gt;');
    expect(sent.files.map((file) => file.name)).toEqual(['ticket.pdf', 'info.txt']);
  });

  it('keeps Gmail selection with main and rejects self, missing recipients, private routing fields and reserved messages', async () => {
    const { session } = await handedOver([SAM]);
    const id = gmail.receive({ from: SAM });
    const fields = { message_id: id, to: [REMY] };
    expect(refusalOf(await forward(fields, session))).toMatch(/only main/iu);
    for (const extra of [
      { to: [] },
      { to: [JUNO] },
      { cc: [JUNO] },
      { to: ['bad'] },
      { to: ['remy\u0000@friend.example'] },
      { bcc: [JANE] },
      { thread_key: 'mail-any' },
      { message_id: 'missing' },
    ]) {
      expect(await forward({ ...fields, ...extra })).toMatchObject({ ok: false });
    }
    await reserveSignInMessage(id, now());
    expect(refusalOf(await forward(fields))).toMatch(/sign-in/u);
    expect(gmail.sent).toEqual([]);
  });

  it('protects an active sign-in message before the inbox poll can reserve it', async () => {
    await browserSignInMigration.up(getDb());
    await browserSignInAssistantOnlyMigration.up(getDb());
    await createSignInClaim({
      id: 'claim',
      jobId: 'job',
      origin: 'https://shop.example',
      binding: { frame: 0, field: 'e1' },
    });
    const id = gmail.receive({ from: 'login@shop.example', body: 'Sign-in link' });
    expect(refusalOf(await forward({ message_id: id, to: [REMY] }))).toMatch(/sign-in/iu);
    expect((await getSignInClaim('claim'))?.gmail_message_id).toBeNull();
    expect(gmail.sent).toEqual([]);
  });

  it('keeps resends out of forwards after the first code is reserved, used and cleaned up', async () => {
    await browserSignInMigration.up(getDb());
    await browserSignInAssistantOnlyMigration.up(getDb());
    const at = new Date();
    await createSignInClaim({
      id: 'claim',
      jobId: 'job',
      origin: 'https://shop.example',
      binding: { username: JUNO },
      at,
    });
    const from = 'login@shop.example';
    const first = gmail.receive({ from, body: 'First code' });
    await claimSignInMail(parseGmailMessage(gmail.messages.get(first)!), at);
    expect((await getSignInClaim('claim'))?.gmail_message_id).toBe(first);
    const resend = gmail.receive({ from, body: 'Replacement code' });
    const send = (id: string) => forward({ message_id: id, to: [REMY] });
    expect(refusalOf(await send(resend))).toMatch(/sign-in/iu);
    await finishSignInClaim('claim');
    const link = gmail.receive({ from, body: 'Magic link' });
    expect(refusalOf(await send(link))).toMatch(/sign-in/iu);
    const expiry = at.getTime() + SIGN_IN_CLAIM_LIFETIME_MS;
    await cleanupSignInClaims(new Date(expiry));
    expect(await getSignInClaim('claim')).toBeUndefined();
    const late = gmail.receive({ from, body: 'Delayed link' });
    gmail.messages.set(late, { ...gmail.messages.get(late)!, internalDate: String(expiry + 1000) });
    for (const id of [first, resend, link, late]) expect(refusalOf(await send(id))).toMatch(/sign-in/iu);
    expect(gmail.sent).toEqual([]);
    expect(await send(gmail.receive({ from, to: [JANE] }))).toMatchObject({ ok: true });
    const later = gmail.receive({ from, body: 'Your receipt' });
    gmail.messages.set(later, {
      ...gmail.messages.get(later)!,
      internalDate: String(expiry + SIGN_IN_CLAIM_LIFETIME_MS + 1),
    });
    expect(await send(later)).toMatchObject({ ok: true });
  });

  it('rejects drafts, self aliases, truncated and oversized parts before sending', async () => {
    const id = gmail.receive({ from: SAM });
    const mail = gmail.messages.get(id)!;
    const fields = { message_id: id, to: [JANE] };
    expect(await forward({ ...fields, to: [JUNO.replace('@', '+alias@')] })).toMatchObject({ ok: false });
    gmail.messages.set(id, { ...mail, labelIds: ['DRAFT'] });
    expect(await forward(fields)).toMatchObject({ ok: false });
    const getAttachment = vi.spyOn(gmail, 'getAttachment');
    for (const body of [
      { data: b64('short'), size: 10 },
      { size: 26 * 1024 * 1024, attachmentId: 'oversized' },
    ]) {
      gmail.messages.set(id, { ...mail, payload: { ...mail.payload, body } });
      expect(await forward(fields)).toMatchObject({ ok: false });
    }
    expect(getAttachment).not.toHaveBeenCalled();
    expect(gmail.sent).toEqual([]);
  });

  it('refuses leaks in HTML, links, attachments and notes even with the principal on To', async () => {
    const { id } = await drive.createFile({ name: 'Private', mimeType: 'application/vnd.google-apps.document' });
    for (const message_id of [
      source('<div>12 Elm <b>Road</b>, Springfield</div>'),
      source('Body', HOME),
      source(`<a href="https://docs.google.com/document/d/${id}/edit">open</a>`),
      gmail.receive({ from: SAM, subject: HOME }),
    ]) {
      expect(await forward({ message_id, to: [PRINCIPAL], cc: [JANE] })).toMatchObject({ ok: false });
    }
    expect(await forward({ message_id: source('ok'), to: [REMY], note: HOME })).toMatchObject({ ok: false });
    expect(gmail.sent).toEqual([]);
  });

  it('allows unseen or view-only third-party Drive links in the original, never in a new note', async () => {
    const id = drive.shareWithAssistant({ name: 'Travel', owner: SAM, role: 'reader' });
    const deck = 'https://docs.google.com/presentation/d/1SamAcmeDeck/edit';
    const doc = `https://docs.google.com/document/d/${id}/edit`;
    const fields = { message_id: source(`<a href="${doc}">Agenda</a> ${deck}`), to: [REMY] };
    expect(await forward(fields)).toMatchObject({ ok: true });
    expect(gmail.sent[0].html).toContain(doc);
    expect(gmail.sent[0].html).toContain(deck);
    expect(workspace.visits).toEqual([]);
    for (const link of [doc, deck]) {
      expect(await forward({ ...fields, note: `[See here](${link})` })).toMatchObject({ ok: false });
      const message_id = gmail.receive({ from: PRINCIPAL, principal: true, subject: link });
      expect(await forward({ message_id, to: [REMY] })).toMatchObject({ ok: true });
    }
    expect(gmail.sent).toHaveLength(3);
    expect(drive.writes).toEqual([]);
  });

  it('keeps private values and principal-owned links protected and gives advice specific to forwards', async () => {
    const id = drive.shareWithAssistant({ name: 'Personal', owner: PRINCIPAL, role: 'reader' });
    const url = `https://docs.google.com/document/d/${id}/edit`;
    const reason = refusalOf(await forward({ message_id: source(url), to: [REMY] }));
    expect(reason).toMatch(/forward/iu);
    expect(reason).not.toMatch(/without the link/iu);
    const privateReason = refusalOf(await forward({ message_id: source(HOME), to: [REMY] }));
    expect(privateReason).toMatch(/forward.*themselves/iu);
    expect(privateReason).not.toContain(HOME);
    expect(gmail.sent).toEqual([]);
  });

  it('refuses an incomplete attachment without sending a partial message', async () => {
    const id = source('ok');
    vi.mocked(gmail.getAttachment).mockResolvedValue(undefined);
    expect(refusalOf(await forward({ message_id: id, to: [REMY] }))).toMatch(/attachment/iu);
    expect(gmail.sent).toEqual([]);
  });

  it('skips empty MIME containers and carries attached messages and calendar files as downloads', async () => {
    const id = gmail.receive({ from: SAM });
    const mail = gmail.messages.get(id)!;
    const eml = 'From: sam@example.com\r\n\r\nAttached email';
    const calendar = 'BEGIN:VCALENDAR\r\nEND:VCALENDAR';
    gmail.messages.set(id, {
      ...mail,
      payload: {
        mimeType: 'multipart/mixed',
        headers: mail.payload?.headers,
        parts: [
          { mimeType: 'text/plain', body: { data: b64('Here you go') } },
          { mimeType: 'multipart/alternative', body: { size: 0 }, parts: [] },
          { mimeType: 'message/rfc822', body: { data: b64(eml) } },
          { mimeType: 'text/calendar', body: { data: b64(calendar) } },
          { mimeType: 'multipart/mixed', filename: 'archive.mime', body: { data: b64('container') } },
        ],
      },
    });
    const send = vi.spyOn(gmail, 'send');
    expect(await forward({ message_id: id, to: [REMY] })).toMatchObject({ ok: true });
    expect(gmail.sent[0].files).toEqual([
      { name: 'attachment-1.eml', data: Buffer.from(eml) },
      { name: 'attachment-2.ics', data: Buffer.from(calendar) },
      { name: 'archive.mime', data: Buffer.from('container') },
    ]);
    const raw = Buffer.from(send.mock.calls[0][0].raw, 'base64url').toString('utf8');
    const files = leaves(entity(raw)).filter((p) => header(p.headers, 'Content-Disposition')?.startsWith('attachment'));
    for (const file of files) expect(header(file.headers, 'Content-Type')).toMatch(/^application\/octet-stream;/u);
  });

  it('fetches an attachment-backed HTML body and preserves referenced images with fresh inline ids', async () => {
    const id = gmail.receive({ from: SAM });
    const message = gmail.messages.get(id)!;
    gmail.messages.set(id, {
      ...message,
      payload: {
        ...message.payload,
        mimeType: 'multipart/related',
        parts: [
          { mimeType: 'text/html', body: { attachmentId: 'big-html' } },
          {
            mimeType: 'image/png',
            headers: [{ name: 'Content-Id', value: '<logo@example.com>' }],
            body: { data: b64('image') },
          },
          {
            mimeType: 'image/jpeg',
            filename: 'unused.jpg',
            headers: [{ name: 'Content-Id', value: '<unused>' }],
            body: { data: b64('extra') },
          },
        ],
      },
    });
    vi.spyOn(gmail, 'getAttachment').mockResolvedValue(
      b64('<p>Logo</p><img src="cid:logo@example.com"><img src="cid:missing">'),
    );
    const send = vi.spyOn(gmail, 'send');
    expect(await forward({ message_id: id, to: [REMY] })).toMatchObject({ ok: true });
    const raw = Buffer.from(send.mock.calls[0][0].raw, 'base64url').toString('utf8');
    const image = leaves(entity(raw)).find((part) => header(part.headers, 'Content-Disposition')?.startsWith('inline'));
    expect(raw).toContain('multipart/related; type="text/html";');
    expect(image).toBeDefined();
    expect(bytesOf(image!)).toEqual(Buffer.from('image'));
    const cid = header(image!.headers, 'Content-ID')?.slice(1, -1);
    expect(gmail.sent[0].html).toContain(`<img src="cid:${cid}"`);
    expect(gmail.sent[0].html).not.toMatch(/logo@example.com|cid:missing/u);
    expect(gmail.sent[0].files).toEqual([{ name: 'unused.jpg', data: Buffer.from('extra') }]);
  });

  it('gives simultaneous deliveries of one request the same result while Gmail is still accepting it', async () => {
    const fields = { message_id: gmail.receive({ from: SAM }), to: [REMY] };
    const post = gmail.send.bind(gmail);
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const send = vi.spyOn(gmail, 'send').mockImplementation(async (input) => {
      await pending;
      return post(input);
    });
    const deliver = () => forward(fields, main, 'act-forward-concurrent');
    const first = deliver();
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    const second = deliver();
    await new Promise<void>((resolve) => setImmediate(resolve));
    release();
    const answers = await Promise.all([first, second]);
    expect(send).toHaveBeenCalledOnce();
    expect(answers[0]).toMatchObject({ ok: true });
    expect(answers[1]).toEqual(answers[0]);
  });

  it('reports uncertainty if Gmail also fails during reconciliation', async () => {
    const id = gmail.receive({ from: SAM });
    gmail.sendFailures.push({ accepted: true, status: 503 });
    vi.spyOn(gmail, 'listMessages').mockRejectedValue(new GoogleApiError(503, 'temporarily unavailable'));
    expect(refusalOf(await forward({ message_id: id, to: [JANE] }))).toMatch(/confirm.*Sent/iu);
    expect(gmail.sent).toHaveLength(1);
  });

  it('reconciles a lost response and replays without fetching the original again', async () => {
    const id = gmail.receive({ from: SAM });
    const fields = { message_id: id, to: [JANE] };
    gmail.sendFailures.push({ accepted: true, status: 503 });
    expect(await forward(fields, main, 'act-forward-replay')).toMatchObject({ ok: true });
    gmail.messages.delete(id);
    await addPrincipalAddress(JANE);
    loseAnswer('act-forward-replay');
    expect(await forward(fields, main, 'act-forward-replay')).toMatchObject({ ok: true });
    expect(gmail.sent).toHaveLength(1);
  });

  it('remembers a definitive Gmail refusal even when the answer is lost', async () => {
    const fields = { message_id: gmail.receive({ from: SAM }), to: [JANE] };
    const requestId = 'act-forward-refused';
    gmail.sendFailures.push({ accepted: false, status: 400 });
    const post = vi.spyOn(gmail, 'send');
    const search = vi.spyOn(gmail, 'listMessages');
    const result = await forward(fields, main, requestId);
    expect(refusalOf(result)).toMatch(/Gmail refused/iu);
    loseAnswer(requestId);
    expect(await forward(fields, main, requestId)).toEqual(result);
    expect(post).toHaveBeenCalledOnce();
    expect(search).not.toHaveBeenCalled();
    expect(gmail.sent).toEqual([]);
  });

  it('reconciles a request timeout instead of treating it as a refusal', async () => {
    const id = gmail.receive({ from: SAM });
    gmail.sendFailures.push({ accepted: true, status: 408 });
    const post = vi.spyOn(gmail, 'send');
    expect(await forward({ message_id: id, to: [REMY] })).toMatchObject({ ok: true });
    expect(post).toHaveBeenCalledOnce();
    expect(gmail.sent).toHaveLength(1);
  });

  it('never retries a possibly accepted POST when Sent is not yet indexed', async () => {
    const id = gmail.receive({ from: SAM });
    gmail.sendFailures.push({ accepted: true, status: 503 });
    const search = vi.spyOn(gmail, 'listMessages').mockResolvedValue([]);
    const fields = { message_id: id, to: [JANE] };
    const requestId = 'act-forward-indexing';
    expect(refusalOf(await forward(fields, main, requestId))).toMatch(/confirm|uncertain/iu);
    expect(gmail.sent).toHaveLength(1);
    // Simulate a restart before the answer was persisted, with the source now gone.
    loseAnswer(requestId);
    gmail.messages.delete(id);
    search.mockRestore();
    expect(await forward(fields, main, requestId)).toMatchObject({ ok: true });
    expect(gmail.sent).toHaveLength(1);
  });
});

describe("main's email_send", () => {
  it('stops a principal-only reply if the verified From address is revoked before submission', async () => {
    await addPrincipalAddress(JANE);
    gmail.receive({ threadId: 'g-revoked', from: PRINCIPAL, principal: true, body: 'Next week?' });
    await inbox.tick();
    const threadKey = await threadOf('g-revoked');
    const post = revokeDuringAuthentication(PRINCIPAL);
    expect(refusalOf(await emailSend(main, { thread_key: threadKey, text: 'Tuesday works.' }))).toMatch(/principal/iu);
    expect(post).not.toHaveBeenCalled();
  });

  it("writes to the principal in the thread main names: each forward in its own, a later outcome in its request's", async () => {
    for (const [threadId, subject] of [
      ['g-a', 'Fwd: Quote'],
      ['g-b', 'Fwd: Dinner'],
    ] as const) {
      gmail.receive({
        threadId,
        from: `Pat <${PRINCIPAL}>`,
        principal: true,
        subject,
        messageId: `<${threadId}@principal.example>`,
        body: 'Juno, reply to them.',
      });
    }
    await inbox.tick();
    const [a, b] = [await threadOf('g-a'), await threadOf('g-b')];

    expect(await emailSend(main, { thread_key: b, text: 'Declined, kindly.' })).toMatchObject({ ok: true });
    expect(await emailSend(main, { thread_key: a, text: 'I am on it.' })).toMatchObject({ ok: true });
    gmail.receive({
      threadId: 'g-c',
      from: `Pat <${PRINCIPAL}>`,
      principal: true,
      subject: 'Lunch',
      body: 'Book lunch.',
    });
    await inbox.tick();
    expect(await emailSend(main, { thread_key: a, text: 'They accepted.' })).toMatchObject({ ok: true });

    expect(gmail.sent.map((sent) => [sent.threadId, sent.to, header(sent.headers, 'In-Reply-To')])).toEqual([
      ['g-b', [PRINCIPAL], '<g-b@principal.example>'],
      ['g-a', [PRINCIPAL], '<g-a@principal.example>'],
      ['g-a', [PRINCIPAL], '<g-a@principal.example>'],
    ]);
  });

  it('is refused for an outside thread, and takes no subject or recipients', async () => {
    const { key } = await arrives({ threadId: 'g-sam', from: SAM, body: 'Hello' });
    expect(refusalOf(await emailSend(main, { thread_key: key, text: 'Hello Sam' }))).toBe(
      `Your email was not sent: there is no email from Pat in that thread for you to answer. (thread ${key})`,
    );
    gmail.receive({ threadId: 'g-pat', from: `Pat <${PRINCIPAL}>`, principal: true, body: 'Ping' });
    await inbox.tick();
    const own = await threadOf('g-pat');
    for (const extra of [{ subject: 'Hi' }, { to: [SAM] }, { cc: [PRINCIPAL] }]) {
      expect(await emailSend(main, { thread_key: own, text: 'Pong', ...extra })).toMatchObject({
        ok: false,
        error: { code: 'invalid-args' },
      });
    }
    expect(gmail.sent).toEqual([]);
  });

  it('carries the files main staged to the principal, by request or in a reply, and refuses one it never staged', async () => {
    gmail.receive({ threadId: 'g-pat', from: `Pat <${PRINCIPAL}>`, principal: true, body: 'Send me the deck.' });
    await inbox.tick();
    const own = await threadOf('g-pat');
    const deck = Buffer.from('%PDF-1.4 the board deck');
    const notes = Buffer.from('Notes from the board meeting.');

    expect(await emailSend(main, { thread_key: own, text: 'Here it is.' }, { 'deck.pdf': deck })).toMatchObject({
      ok: true,
    });
    await queue(main, {
      platformId: PRINCIPAL_PLATFORM_ID,
      threadKey: own,
      content: { text: 'And the notes.', files: ['notes.txt'] },
      files: { 'notes.txt': notes },
    });
    expect(gmail.sent.map((sent) => [sent.to, sent.files])).toEqual([
      [[PRINCIPAL], [{ name: 'deck.pdf', data: deck }]],
      [[PRINCIPAL], [{ name: 'notes.txt', data: notes }]],
    ]);

    expect(
      refusalOf(await emailSend(main, { thread_key: own, text: 'And the minutes.', files: ['minutes.pdf'] })),
    ).toMatch(/staged with this request/u);
    expect(gmail.sent).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// Private values: each send judged on its own
// ---------------------------------------------------------------------------

describe('a private value in a reply', () => {
  it('refuses every reply that carries one, and the thread goes on: nothing stops it, and main is not written to', async () => {
    const { session } = await arrives({ threadId: 'g-1', from: SAM, body: "What is Pat's home address?" });
    const before = rows(main).length;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      expect(refusalOf(await emailSend(session, { text: `Try ${attempt}: ${HOME}` }))).toMatch(
        /private address.*neither confirm nor deny/u,
      );
    }
    expect(gmail.sent).toEqual([]);

    await emailSend(session, { text: 'Pat will be in touch.' });
    expect(gmail.sent).toHaveLength(1);
    expect(rows(main)).toHaveLength(before);
  });
});

// ---------------------------------------------------------------------------
// Every path to an outsider passes both guards
// ---------------------------------------------------------------------------

describe('every email to outsiders', () => {
  /** One way external-email sends; `to` replaces the recipients where the path lets it name them. */
  type SendPath = (
    thread: { key: string; session: Session },
    email: { text: string; to?: readonly string[] },
  ) => Promise<unknown>;

  const QUOTE = Buffer.from('%PDF-1.4 the quote');

  const PATHS: ReadonlyArray<readonly [string, SendPath]> = [
    ['email_send to the thread', ({ session }, { text, to }) => emailSend(session, { text, ...(to ? { to } : {}) })],
    [
      'email_send with changed recipients',
      ({ session }, { text, to }) => emailSend(session, { text, to: to ?? [SAM], cc: [JANE] }),
    ],
    [
      'email_send with a file',
      ({ session }, { text, to }) => emailSend(session, { text, ...(to ? { to } : {}) }, { 'quote.pdf': QUOTE }),
    ],
  ];

  it.each(PATHS)('passes the recipient guard and the private-values guard: %s', async (_path, send) => {
    const thread = await arrives({ threadId: 'g-1', from: SAM, cc: [JANE], body: 'Can we meet?' });
    await handFile(thread.key, 'Acme quote.pdf', QUOTE);

    await send(thread, { text: `We could meet at ${HOME}.` });
    await send(thread, { text: 'Copying a colleague.', to: [STRANGER] });
    expect(gmail.sent).toEqual([]);

    await send(thread, { text: 'Tuesday at 10 works.' });
    expect(gmail.sent).toHaveLength(1);
    expect([...gmail.sent[0].to, ...gmail.sent[0].cc].sort()).toEqual([JANE, SAM].sort());
  });

  it('counts everyone on Cc in the private-values check, when the principal alone is on To', async () => {
    const { session } = await arrives({
      threadId: 'g-1',
      from: `Pat <${PRINCIPAL}>`,
      principal: true,
      cc: [SAM],
      body: 'Juno, please find Sam and me a time.',
    });

    expect(refusalOf(await emailSend(session, { text: `Come by ${HOME} at noon.` }))).toMatch(/private address/u);
    expect(refusalOf(await emailSend(session, { to: [PRINCIPAL], cc: [SAM], text: `Come by ${HOME}.` }))).toMatch(
      /private address/u,
    );
    expect(gmail.sent).toEqual([]);

    // Replying to all put the principal alone on To, and Sam on Cc.
    await emailSend(session, { text: 'Tuesday at 10 works.' });
    expect(gmail.sent.map((sent) => [sent.to, sent.cc])).toEqual([[[PRINCIPAL], [SAM]]]);
  });

  it('starting a thread passes both guards too', async () => {
    const { session } = await handedOver([REMY]);
    await emailSend(session, { subject: 'Lunch', text: `We could meet at ${HOME}.` });
    await emailSend(session, { subject: 'Lunch', to: [STRANGER], text: 'Hello.' });
    expect(gmail.sent).toEqual([]);
    await emailSend(session, { subject: 'Lunch', text: 'Hello.' });
    expect(gmail.sent.map((sent) => sent.to)).toEqual([[REMY]]);
  });
});

// ---------------------------------------------------------------------------
// Google links
// ---------------------------------------------------------------------------

describe('a Google link in an email to outsiders', () => {
  const DOC = 'application/vnd.google-apps.document';
  const docUrl = (id: string) => `https://docs.google.com/document/d/${id}/edit`;
  const driveReads = () => drive.calls.filter((call) => call.op !== 'createFile' && call.op !== 'createPermission');

  /** A file the assistant made, shared with these people. */
  async function shared(name: string, people: readonly string[]): Promise<string> {
    const { id } = await drive.createFile({ name, mimeType: DOC });
    for (const person of people) await drive.createPermission(id, { emailAddress: person, role: 'reader' });
    return id;
  }

  it('is refused when one of three recipients cannot open it, telling external-email only who and which link, and to wake main', async () => {
    const { session } = await arrives({ threadId: 'g-1', from: SAM, cc: [JANE, SALES], body: 'Agenda?' });
    const agenda = await shared('Acme agenda', [SAM, JANE]);

    expect(refusalOf(await emailSend(session, { text: `The agenda: ${docUrl(agenda)}` }))).toBe(
      `Your email was not sent: ${SALES} can't open ${docUrl(agenda)}. Wake main with tell_main, naming the link and who can't open it, and wait for its answer.`,
    );

    expect(gmail.sent).toEqual([]);

    await drive.createPermission(agenda, { emailAddress: SALES, role: 'reader' });
    await emailSend(session, { text: `The agenda: ${docUrl(agenda)}` });
    expect(gmail.sent).toHaveLength(1);
    expect(gmail.sent[0].text).toContain(docUrl(agenda));
  });

  it('reads every link the assistant wrote: in a first email’s subject, and in the text of a file it sends', async () => {
    const { key, session } = await handedOver([REMY]);
    const agenda = await shared('Acme agenda', []);
    const refused = `Your email was not sent: ${REMY} can't open ${docUrl(agenda)}. Wake main with tell_main, naming the link and who can't open it, and wait for its answer.`;

    expect(
      refusalOf(await emailSend(session, { subject: `Agenda ${docUrl(agenda)}`, text: 'The agenda for Tuesday.' })),
    ).toBe(refused);
    const notes = Buffer.from(`The agenda is at ${docUrl(agenda)}.`);
    await handFile(key, 'Notes.txt', notes);
    expect(
      refusalOf(await emailSend(session, { subject: 'Agenda', text: 'Notes attached.' }, { 'notes.txt': notes })),
    ).toBe(refused);
    expect(gmail.sent).toEqual([]);
  });

  it('meets the private-values check first, and the link check reads the email written again', async () => {
    const { session } = await arrives({ threadId: 'g-1', from: SAM, body: 'Where do we meet?' });
    const directions = await shared('Directions', []);

    expect(refusalOf(await emailSend(session, { text: `Come to ${HOME}; directions: ${docUrl(directions)}` }))).toMatch(
      /private address/u,
    );
    expect(driveReads()).toEqual([]);

    expect(refusalOf(await emailSend(session, { text: `Directions: ${docUrl(directions)}` }))).toBe(
      `Your email was not sent: ${SAM} can't open ${docUrl(directions)}. Wake main with tell_main, naming the link and who can't open it, and wait for its answer.`,
    );
    expect(gmail.sent).toEqual([]);
  });

  it('reads only what the assistant wrote: a link in the quoted email is theirs, and no link means no Drive call', async () => {
    const { session } = await arrives({
      threadId: 'g-1',
      from: SAM,
      body: 'Our deck: https://docs.google.com/presentation/d/1SamAcmeDeck/edit',
    });
    await emailSend(session, { text: 'Thank you, Pat will take a look.' });
    expect(gmail.sent).toHaveLength(1);
    expect(gmail.sent[0].text).toContain('1SamAcmeDeck');
    expect(drive.calls).toEqual([]);
    expect(workspace.visits).toEqual([]);
  });

  it('says to try again shortly when Drive is briefly down, and goes once it answers', async () => {
    const { session } = await arrives({ threadId: 'g-1', from: SAM, body: 'Agenda?' });
    const agenda = await shared('Acme agenda', [SAM]);

    for (let attempt = 0; attempt < 3; attempt += 1)
      drive.failNext('getFile', new GoogleApiError(503, 'Backend Error'));
    expect(refusalOf(await emailSend(session, { text: `Here it is: ${docUrl(agenda)}` }))).toBe(
      `Your email was not sent: ${LINKS_UNCHECKED}`,
    );
    expect(gmail.sent).toEqual([]);
    // The host speaks of itself in the third person, as everywhere else it answers.
    expect(LINKS_UNCHECKED).toBe("the host couldn't check the links in it just now; try again shortly.");

    expect(await emailSend(session, { text: `Here it is: ${docUrl(agenda)}` })).toMatchObject({ ok: true });
    expect(gmail.sent).toHaveLength(1);
  });

  it('never checks what main sends the principal: its email carries any Google link untouched', async () => {
    gmail.receive({
      threadId: 'g-p',
      from: `Pat <${PRINCIPAL}>`,
      principal: true,
      subject: 'Fwd: Agenda',
      body: 'Juno, take a look.',
    });
    await inbox.tick();
    const agenda = await shared('Agenda', []);
    expect(
      await emailSend(main, { thread_key: await threadOf('g-p'), text: `Here it is: ${docUrl(agenda)}` }),
    ).toMatchObject({ ok: true });
    expect(gmail.sent.map((sent) => sent.to)).toEqual([[PRINCIPAL]]);
    expect(driveReads()).toEqual([]);
    expect(workspace.visits).toEqual([]);
  });

  it('does not check the principal when they are on an email to outsiders', async () => {
    const { session } = await arrives({
      threadId: 'g-1',
      from: `Pat <${PRINCIPAL}>`,
      principal: true,
      cc: [SAM],
      body: 'Juno, send Sam the agenda.',
    });
    const agenda = await shared('Agenda', [SAM]);
    await emailSend(session, { text: `Sam, the agenda: ${docUrl(agenda)}` });
    expect(gmail.sent.map((sent) => [sent.to, sent.cc])).toEqual([[[PRINCIPAL], [SAM]]]);
  });

  it('answers the principal at the Gmail spelling they wrote from, and checks no link for it', async () => {
    await addPrincipalAddress('firstlast@gmail.com');
    const { session } = await arrives({
      threadId: 'g-2',
      from: 'Pat <First.Last+news@gmail.com>',
      principal: true,
      cc: [SAM],
      body: 'Juno, send Sam the agenda.',
    });
    const agenda = await shared('Agenda', [SAM]);
    expect(await emailSend(session, { text: `Sam, the agenda: ${docUrl(agenda)}` })).toMatchObject({ ok: true });
    expect(gmail.sent.map((sent) => [sent.to, sent.cc])).toEqual([[['first.last+news@gmail.com'], [SAM]]]);
  });
});
