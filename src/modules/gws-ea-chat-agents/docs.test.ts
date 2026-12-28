import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const { ROOT } = vi.hoisted(() => ({ ROOT: `/tmp/gws-ea-job-docs-${process.pid}` }));
vi.mock('../../config.js', async (original) => ({
  ...(await original<typeof import('../../config.js')>()),
  DATA_DIR: ROOT,
}));
vi.mock('../../log.js', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), fatal: vi.fn() },
}));
vi.mock('../gws-ea-google/index.js', () => ({ hostGoogleAccessToken: vi.fn(async () => 'host-only-token') }));
vi.mock('../gws-ea-workspace/probe.js', async (original) => ({
  ...(await original<typeof import('../gws-ea-workspace/probe.js')>()),
  probeLink: async () => 'sign-in',
}));

import '../permissions/index.js';
import '../gws-ea-profile/index.js';
import '../gws-ea-people/index.js';
import '../gws-ea-privacy/index.js';
import '../gws-ea-workspace/index.js';
import '../gws-ea-matters/index.js';
import '../gws-ea-chats/index.js';
import '../gws-ea-artifacts/index.js';
import './index.js';
import { createAgentGroup } from '../../db/agent-groups.js';
import { closeDb, getDb, initTestDb } from '../../db/connection.js';
import { createMessagingGroup } from '../../db/messaging-groups.js';
import { runMigrations } from '../../db/migrations/index.js';
import { runGuarded } from '../../delivery-guard.js';
import type { ResponseFrame } from '../../cli/frame.js';
import { inboundDbPath } from '../../mailbox/sqlite/paths.js';
import { resolveSession } from '../../session-manager.js';
import type { Session } from '../../types.js';
import {
  initChannelAdapters,
  registerChannelAdapter,
  teardownChannelAdapters,
} from '../../channels/channel-registry.js';
import { setChatPrincipalEmail } from '../gws-ea-chats/db.js';
import { refreshChatRoster, setChatMemberEmail } from '../gws-ea-chats/roster.js';
import { addPrivateValue } from '../gws-ea-privacy/db.js';
import { addPrincipalAddress } from '../gws-ea-profile/db.js';
import { reserveJobsRootFolder } from '../gws-ea-workspace/db.js';
import { hostGoogleAccessToken } from '../gws-ea-google/index.js';
import { FakeDrive } from '../gws-ea-workspace/testing/fake-drive.js';
import { prepareArtifactSource, saveArtifact } from '../gws-ea-artifacts/db.js';
import { generateDriveFileId } from '../gws-ea-workspace/drive-api.js';
import { JOB_DOCUMENT_ACTIONS } from './docs.js';
import { createWhatsAppGroupEvents } from '../gws-ea-whatsapp/events.js';
import { WhatsAppIndex } from '../gws-ea-whatsapp/index-store.js';
import { FakeSocket } from '../gws-ea-whatsapp/testing/fake-socket.js';
let drive: FakeDrive;
let job: Session;
let external: Session;
let sequence = 0;
let nativeGroups: ReturnType<typeof createWhatsAppGroupEvents> | undefined;
let members = [
  { key: 'whatsapp:22', isPrincipal: false },
  { key: 'whatsapp:11', isPrincipal: true },
];
interface FakeTab {
  id: string;
  title: string;
  parentTabId?: string;
  text: string;
  headerText?: string;
  bodyLinks?: string[];
}
interface FakeDoc {
  title: string;
  text: string;
  revision: number;
  tabs?: FakeTab[];
}
const documents = new Map<string, FakeDoc>();
const createdMediaTypes = new Map<string, string>();
const batchUpdates: Array<{
  readonly fileId: string;
  readonly revisionId?: string;
  readonly requests: readonly Record<string, unknown>[];
}> = [];
const markers = new Map<string, string>();
const bodyReads: string[] = [];
const folderCreates: { readonly id: string; readonly name?: string }[] = [];
const folderReservations: (string | undefined)[] = [];
const createdFolderIds = new Set<string>();
let generatedFolderIds = 0;
let hideFolders = false;
let loseFolderResponse = false;
let loseCreateResponse = false;
let loseEditResponse = false;
let omitRevision = false;
registerChannelAdapter('whatsapp', {
  factory: () => ({
    name: 'whatsapp',
    channelType: 'whatsapp',
    supportsThreads: false,
    setup: async () => {},
    teardown: async () => {},
    isConnected: () => true,
    deliver: async () => undefined,
    fetchGroupMembers: async (platformId: string) =>
      nativeGroups ? nativeGroups.fetchGroupMembers(platformId) : { platformId, name: 'Trip', members },
  }),
});

async function request(
  session: Session,
  name: string,
  fields: Record<string, unknown> = {},
  id = `docs-test-${++sequence}`,
): Promise<ResponseFrame> {
  const action = JOB_DOCUMENT_ACTIONS.find(([key]) => key === name);
  if (!action) throw new Error(`Missing action ${name}`);
  await runGuarded(name, action[2], action[1], { action: name, requestId: id, ...fields }, session, null);
  const db = new Database(inboundDbPath(session.agent_group_id, session.id), { readonly: true });
  try {
    const row = db.prepare('SELECT content FROM messages_in WHERE id = ?').get(`action-resp-${id}`) as {
      content: string;
    };
    return (JSON.parse(row.content) as { frame: ResponseFrame }).frame;
  } finally {
    db.close();
  }
}
function loseAnswer(session: Session, id: string): void {
  const db = new Database(inboundDbPath(session.agent_group_id, session.id));
  try {
    db.prepare('DELETE FROM messages_in WHERE id=?').run(`action-resp-${id}`);
  } finally {
    db.close();
  }
}
function accepted(frame: ResponseFrame): Record<string, unknown> {
  if (!frame.ok) throw new Error(frame.error.message);
  return frame.data as Record<string, unknown>;
}
function refused(frame: ResponseFrame): string {
  if (frame.ok) throw new Error('Unexpectedly accepted');
  return frame.error.message;
}
async function made(): Promise<string> {
  return String(accepted(await request(job, 'doc_create', { title: 'Trip plan', text: 'Friday at the lake.' })).file);
}
async function observedRevision(file: string): Promise<string> {
  const revision = accepted(await request(job, 'doc_read', { file })).revision;
  if (typeof revision !== 'string' || revision.length === 0) throw new Error('doc_read did not return a revision');
  return revision;
}
function enableArtifacts(): void {
  const policy = `${ROOT}/artifact-policy.json`;
  fs.writeFileSync(
    policy,
    JSON.stringify({
      schemaVersion: 1,
      enabled: true,
      hostname: 'aya.example.com',
      listenPort: 9123,
      accessIssuer: 'https://team.cloudflareaccess.com',
      accessAud: 'aud',
      cloudflare: { accountId: 'a', applicationId: 'b', operatorConfigFile: '/private/tmp/cf.json' },
    }),
    { mode: 0o600 },
  );
  vi.stubEnv('GWS_EA_WEB_POLICY_FILE', policy);
}
async function privateArtifactLink(): Promise<string> {
  enableArtifacts();
  const saved = await saveArtifact(
    { agentGroupId: job.agent_group_id, sessionId: job.id, isMain: false },
    { requestId: 'fixture-artifact', action: 'save', fingerprint: 'fixture-artifact' },
    { create_key: 'report', title: 'Report' },
    prepareArtifactSource(Buffer.from('<p>Report</p>')),
  );
  return `https://aya.example.com/artifacts/${saved.artifact_id}`;
}
async function outsideFile(): Promise<string> {
  const file = await drive.createFile({ name: 'Outside document', mimeType: 'application/vnd.google-apps.document' });
  documents.set(file.id, { title: 'Outside document', text: 'Everyone may read this.', revision: 1 });
  return file.id;
}
beforeEach(async () => {
  fs.rmSync(ROOT, { recursive: true, force: true });
  documents.clear();
  createdMediaTypes.clear();
  batchUpdates.length = 0;
  markers.clear();
  bodyReads.length = 0;
  folderCreates.length = 0;
  folderReservations.length = 0;
  createdFolderIds.clear();
  generatedFolderIds = 0;
  hideFolders = false;
  loseFolderResponse = false;
  loseCreateResponse = false;
  loseEditResponse = false;
  omitRevision = false;
  nativeGroups = undefined;
  members = [
    { key: 'whatsapp:22', isPrincipal: false },
    { key: 'whatsapp:11', isPrincipal: true },
  ];
  drive = new FakeDrive('assistant@example.com');
  drive.addAccount('principal@example.com');
  drive.addAccount('mira@example.com');
  drive.addAccount('new@example.com');
  await runMigrations(await initTestDb());
  const at = new Date().toISOString();
  await addPrincipalAddress('principal@example.com');
  const jobsRoot = await drive.createFile({
    id: 'jobs-root',
    name: 'Jobs',
    mimeType: 'application/vnd.google-apps.folder',
    writersCanShare: false,
    ignoreDefaultVisibility: true,
  });
  await reserveJobsRootFolder(jobsRoot.id, at);
  for (const id of ['job', 'external'])
    await createAgentGroup({ id, name: id, folder: id, agent_provider: null, created_at: at });
  await getDb().run(
    "UPDATE gws_ea_profile SET external_chat_agent_group_id='external',assistant_workspace_email='assistant@example.com' WHERE singleton=1",
  );
  for (const [chat, agent, state] of [
    ['trip', 'job', 'job'],
    ['other', 'external', 'connected'],
  ]) {
    await createMessagingGroup({
      id: chat,
      channel_type: 'whatsapp',
      platform_id: `${chat}@g.us`,
      name: 'Trip',
      is_group: 1,
      unknown_sender_policy: 'strict',
      created_at: at,
    });
    await getDb().run(
      'INSERT INTO gws_ea_chats(messaging_group_id,state,serving_agent_group_id,principal_present,created_at,updated_at) VALUES(?,?,?,1,?,?)',
      chat,
      state,
      agent,
      at,
      at,
    );
    await refreshChatRoster(chat, members);
  }
  await getDb().run(
    "INSERT INTO gws_ea_job_agents(agent_group_id,messaging_group_id,state,created_at,updated_at) VALUES('job','trip','active',?,?)",
    at,
    at,
  );
  await setChatMemberEmail('trip', 'whatsapp:22', 'mira@example.com', 'main');
  job = (await resolveSession('job', 'trip', null, 'shared')).session;
  external = (await resolveSession('external', 'other', null, 'shared')).session;
  await initChannelAdapters(() => ({
    onInbound: () => {},
    onInboundEvent: () => {},
    onMetadata: () => {},
    onAction: () => {},
  }));
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer host-only-token');
      const url = new URL(String(input));
      const rawBody =
        init?.body instanceof Uint8Array ? Buffer.from(init.body).toString('utf8') : String(init?.body ?? '');
      const boundary = new Headers(init?.headers).get('content-type')?.split('boundary=')[1];
      const parts = boundary ? rawBody.split(`--${boundary}`) : [];
      const body: unknown = boundary
        ? JSON.parse(parts[1].split('\r\n\r\n')[1].trim())
        : rawBody
          ? JSON.parse(rawBody)
          : undefined;
      const fileId = decodeURIComponent(url.pathname.split('/')[4] ?? '');
      if (url.pathname === '/drive/v3/files/generateIds')
        return Response.json({ ids: [`reserved-folder-${++generatedFolderIds}`] });
      if (url.hostname === 'docs.googleapis.com') {
        const id = decodeURIComponent(url.pathname.split('/')[3]?.replace(':batchUpdate', '') ?? '');
        const doc = documents.get(id);
        if (!doc) return Response.json({ error: { message: 'Missing document' } }, { status: 404 });
        if (init?.method !== 'POST') {
          bodyReads.push(id);
          expect(url.searchParams.get('includeTabsContent')).toBe('true');
          const tabList: FakeTab[] = doc.tabs ?? [{ id: 't.0', title: 'Tab 1', text: doc.text }];
          const buildTabNode = (tab: FakeTab, index: number): Record<string, unknown> => {
            const normalized = tab.text.endsWith('\n') ? tab.text : `${tab.text}\n`;
            const children = tabList.filter((candidate) => candidate.parentTabId === tab.id);
            return {
              tabProperties: {
                tabId: tab.id,
                title: tab.title,
                index,
                ...(tab.parentTabId === undefined ? {} : { parentTabId: tab.parentTabId }),
              },
              documentTab: {
                body: {
                  content: [
                    {
                      startIndex: 1,
                      endIndex: 1 + normalized.length,
                      paragraph: {
                        elements: [
                          { textRun: { content: tab.text } },
                          ...(tab.bodyLinks ?? []).map((linkUrl) => ({
                            textRun: { content: '', textStyle: { link: { url: linkUrl } } },
                          })),
                        ],
                      },
                    },
                  ],
                },
                ...(tab.headerText === undefined
                  ? {}
                  : {
                      headers: {
                        h1: {
                          content: [{ paragraph: { elements: [{ textRun: { content: tab.headerText } }] } }],
                        },
                      },
                    }),
              },
              ...(children.length === 0
                ? {}
                : { childTabs: children.map((child, childIndex) => buildTabNode(child, childIndex)) }),
            };
          };
          const roots = tabList.filter((tab) => tab.parentTabId === undefined);
          return Response.json({
            documentId: id,
            title: doc.title,
            ...(omitRevision ? {} : { revisionId: `r${doc.revision}` }),
            tabs: roots.map((tab, index) => buildTabNode(tab, index)),
          });
        }
        const update = body as {
          writeControl?: { requiredRevisionId: string };
          requests: Record<string, unknown>[];
        };
        if (update.writeControl && update.writeControl.requiredRevisionId !== `r${doc.revision}`)
          return Response.json({ error: { message: 'Revision changed' } }, { status: 400 });
        batchUpdates.push({
          fileId: id,
          revisionId: update.writeControl?.requiredRevisionId,
          requests: update.requests,
        });
        const replies: Record<string, unknown>[] = [];
        for (const entry of update.requests) {
          if (entry.insertText && typeof entry.insertText === 'object') {
            const req = entry.insertText as { text: string; location?: { tabId?: string } };
            const target = doc.tabs?.find((t) => t.id === req.location?.tabId);
            if (target) target.text += req.text;
            else doc.text += req.text;
          }
          if (entry.replaceAllText && typeof entry.replaceAllText === 'object') {
            const req = entry.replaceAllText as {
              containsText: { text: string; matchCase: boolean };
              replaceText: string;
              tabsCriteria?: { tabIds?: string[] };
            };
            const tabIds = req.tabsCriteria?.tabIds;
            if (tabIds && doc.tabs) {
              for (const tab of doc.tabs) {
                if (tabIds.includes(tab.id)) {
                  tab.text = tab.text.replaceAll(req.containsText.text, () => req.replaceText);
                }
              }
              doc.text = doc.tabs.map((tab) => tab.text).join('');
            } else {
              doc.text = doc.text.replaceAll(req.containsText.text, () => req.replaceText);
              if (doc.tabs) {
                for (const tab of doc.tabs) {
                  tab.text = tab.text.replaceAll(req.containsText.text, () => req.replaceText);
                }
              }
            }
          }
          if (entry.deleteContentRange && typeof entry.deleteContentRange === 'object') {
            const req = entry.deleteContentRange as { range?: { tabId?: string } };
            const target = doc.tabs?.find((t) => t.id === req.range?.tabId);
            if (target) target.text = '';
            else doc.text = '';
          }
          if (entry.addDocumentTab && typeof entry.addDocumentTab === 'object') {
            const props = (entry.addDocumentTab as { tabProperties?: { title?: string; parentTabId?: string } })
              .tabProperties;
            const list = (doc.tabs ??= [{ id: 't.0', title: 'Tab 1', text: doc.text }]);
            const newId = `t.${list.length}`;
            list.push({
              id: newId,
              title: props?.title ?? '',
              ...(props?.parentTabId === undefined ? {} : { parentTabId: props.parentTabId }),
              text: '',
            });
            replies.push({ addDocumentTab: { tabProperties: { tabId: newId, title: props?.title ?? '' } } });
          }
          if (entry.updateDocumentTabProperties && typeof entry.updateDocumentTabProperties === 'object') {
            const props = (entry.updateDocumentTabProperties as { tabProperties?: { tabId?: string; title?: string } })
              .tabProperties;
            const target = doc.tabs?.find((t) => t.id === props?.tabId);
            if (target && props?.title !== undefined) target.title = props.title;
          }
          if (entry.deleteTab && typeof entry.deleteTab === 'object') {
            const tabId = (entry.deleteTab as { tabId?: string }).tabId;
            if (doc.tabs && tabId) {
              doc.tabs = doc.tabs.filter((t) => t.id !== tabId && t.parentTabId !== tabId);
            }
          }
        }
        doc.revision++;
        if (loseEditResponse) {
          loseEditResponse = false;
          throw new TypeError('Connection lost after applying edit');
        }
        return Response.json({ replies, writeControl: { requiredRevisionId: `r${doc.revision}` } });
      }
      if (
        (url.pathname === '/drive/v3/files' || url.pathname === '/upload/drive/v3/files') &&
        init?.method === 'POST'
      ) {
        const rawInput = body as Record<string, unknown>;
        if (rawInput.mimeType === 'application/vnd.google-apps.shortcut') {
          const scDetails = rawInput.shortcutDetails as { targetId: string };
          const made = await drive.createShortcut({
            name: String(rawInput.name ?? ''),
            targetId: scDetails.targetId,
            parents: (rawInput.parents as string[]) ?? [],
          });
          return Response.json({ ...made, capabilities: { canShare: true } });
        }
        const input = body as Parameters<FakeDrive['createFile']>[0] & { readonly id?: string };
        if (input.id !== undefined && createdFolderIds.has(input.id))
          return Response.json({ error: { message: 'ID already used' } }, { status: 409 });
        if (input.mimeType === 'application/vnd.google-apps.folder') {
          const reservation = await getDb().get<{ folder_id: string }>(
            'SELECT folder_id FROM gws_ea_job_folders WHERE agent_group_id=?',
            'job',
          );
          folderReservations.push(reservation?.folder_id);
        }
        const made = await drive.createFile(input);
        if (made.mimeType === 'application/vnd.google-apps.folder') {
          createdFolderIds.add(made.id);
          folderCreates.push({ ...made, id: made.id });
          if (loseFolderResponse) {
            loseFolderResponse = false;
            throw new TypeError('Connection lost after creating folder');
          }
        }
        if (made.mimeType === 'application/vnd.google-apps.document') {
          const mediaHeader = boundary ? parts[2].slice(0, parts[2].indexOf('\r\n\r\n')) : '';
          const mediaType = /Content-Type:\s*([^;\r\n]+)/iu.exec(mediaHeader)?.[1]?.trim() ?? 'text/plain';
          const text = boundary ? parts[2].slice(parts[2].indexOf('\r\n\r\n') + 4, -2) : '';
          createdMediaTypes.set(made.id, mediaType);
          documents.set(made.id, { title: made.name ?? '', text, revision: 1 });
          const marker = (body as { appProperties?: { nc_job_doc?: string } }).appProperties?.nc_job_doc;
          if (marker) markers.set(marker, made.id);
          if (loseCreateResponse) {
            loseCreateResponse = false;
            throw new TypeError('Connection lost after creating document');
          }
        }
        return Response.json({ ...made, capabilities: { canShare: true } });
      }
      if (url.pathname === '/drive/v3/files') {
        const q = url.searchParams.get('q') ?? '';
        const parentMatch = /^'([^']+)' in parents and trashed = false$/u.exec(q);
        if (parentMatch) {
          const children = await drive.listChildren(parentMatch[1]!);
          return Response.json({
            files: children.map((child) => ({ ...child, capabilities: { canShare: child.canShare } })),
          });
        }
        const marker = /value='([^']+)'/u.exec(q)?.[1];
        const id = marker === undefined ? undefined : markers.get(marker);
        return Response.json({ files: id ? [{ id }] : [] });
      }
      if (url.pathname.includes('/permissions')) {
        if (init?.method === 'POST')
          return Response.json(
            await drive.createPermission(fileId, body as Parameters<FakeDrive['createPermission']>[1]),
          );
        return Response.json({ permissions: await drive.listPermissions(fileId) });
      }
      if (url.pathname.endsWith('/comments')) return Response.json({ comments: await drive.listComments(fileId) });
      if (url.pathname.startsWith('/drive/v2/permissionIds/'))
        return Response.json({
          id: await drive.permissionId(decodeURIComponent(url.pathname.split('/').at(-1) ?? '')),
        });
      const file = hideFolders && createdFolderIds.has(fileId) ? undefined : await drive.getFile(fileId);
      return file
        ? Response.json({ ...file, capabilities: { canShare: file.canShare } })
        : Response.json({}, { status: 404 });
    }),
  );
});
afterEach(async () => {
  await teardownChannelAdapters();
  await closeDb();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

it('creates in the job folder, records ownership, reads and edits through the host, and shares only with main-supplied members', async () => {
  const file = await made();
  const ownership = await getDb().get<{ folder_id: string }>(
    'SELECT f.folder_id FROM gws_ea_job_folders f JOIN gws_ea_job_files d ON d.agent_group_id=f.agent_group_id WHERE d.file_id=?',
    file,
  );
  expect(drive.file(file)?.parents).toEqual([ownership?.folder_id]);
  const observed = accepted(await request(job, 'doc_read', { file }));
  expect(observed).toMatchObject({ text: 'Friday at the lake.', revision: 'r1' });
  accepted(await request(job, 'doc_edit', { file, revision: observed.revision, find: 'Friday', replace: 'Saturday' }));
  expect(documents.get(file)?.text).toBe('Saturday at the lake.');
  accepted(await request(job, 'workspace_share', { file }));
  expect((await drive.listPermissions(file)).map((permission) => permission.emailAddress)).toContain(
    'mira@example.com',
  );
  expect(
    drive.writes.filter((call) => call.op === 'createPermission' && call.fileId === file).map((call) => call.input),
  ).toEqual([{ type: 'user', emailAddress: 'mira@example.com', role: 'reader' }]);
  expect(vi.mocked(hostGoogleAccessToken).mock.calls.every(([service]) => service === 'drive-host')).toBe(true);
});
it('refuses a first edit after a collaborator changes the observed document, then edits only after a new read', async () => {
  const file = await made();
  const observed = accepted(await request(job, 'doc_read', { file }));
  expect(observed).toMatchObject({ text: 'Friday at the lake.', revision: 'r1' });
  const collaboratorText = 'Friday at the lake. Bring a lake map.';
  documents.set(file, { title: 'Trip plan', text: collaboratorText, revision: 2 });
  const stale = await request(job, 'doc_edit', {
    file,
    revision: observed.revision,
    find: 'lake',
    replace: 'beach',
  });
  expect(refused(stale)).toContain('changed');
  expect(documents.get(file)).toEqual({ title: 'Trip plan', text: collaboratorText, revision: 2 });
  const current = accepted(await request(job, 'doc_read', { file }));
  expect(current).toMatchObject({ text: collaboratorText, revision: 'r2' });
  accepted(await request(job, 'doc_edit', { file, revision: current.revision, find: 'lake', replace: 'beach' }));
  expect(documents.get(file)).toEqual({
    title: 'Trip plan',
    text: 'Friday at the beach. Bring a beach map.',
    revision: 3,
  });
});
it.each([undefined, ''])('refuses an edit without a nonempty observed revision (%s)', async (revision) => {
  const file = await made();
  const reads = bodyReads.length;
  const result = await request(job, 'doc_edit', { file, revision, find: 'Friday', replace: 'Saturday' });
  expect(result).toMatchObject({
    ok: false,
    error: { code: 'invalid-args', message: expect.stringContaining('revision') },
  });
  expect(bodyReads).toHaveLength(reads);
  expect(documents.get(file)).toEqual({ title: 'Trip plan', text: 'Friday at the lake.', revision: 1 });
});
it('returns readable content without an editable revision when Google omits its revision', async () => {
  const file = await made();
  omitRevision = true;
  const observed = accepted(await request(job, 'doc_read', { file }));
  expect(observed.text).toBe('Friday at the lake.');
  expect(observed).not.toHaveProperty('revision');
  const result = await request(job, 'doc_edit', { file, revision: 'r1', find: 'Friday', replace: 'Saturday' });
  expect(refused(result)).toContain('Google did not supply the revision');
  expect(documents.get(file)).toEqual({ title: 'Trip plan', text: 'Friday at the lake.', revision: 1 });
});
it('returns the actual created file ID and URL through the runner tool mailbox', async () => {
  const frame = await request(job, 'doc_create', { title: 'Trip plan', text: 'Friday at the lake.' });
  const data = accepted(frame);
  expect(typeof data.file).toBe('string');
  const runner = new URL('../../../container/agent-runner/src/', import.meta.url).href;
  const script = `
    await import(${JSON.stringify(`${runner}modules/index.ts`)});
    const { initTestSessionDb, getInboundDb, closeSessionDb } = await import(${JSON.stringify(`${runner}mailbox/sqlite/connection.ts`)});
    const { getUndeliveredMessages } = await import(${JSON.stringify(`${runner}db/messages-out.ts`)});
    const { docCreate } = await import(${JSON.stringify(`${runner}mcp-tools/gws-ea-chat-docs.ts`)});
    const frame = JSON.parse(await Bun.stdin.text());
    initTestSessionDb();
    try {
      const waiting = docCreate.handler({ title: 'Trip plan', text: 'Friday at the lake.' });
      while (getUndeliveredMessages().length === 0) await Bun.sleep(1);
      const request = getUndeliveredMessages()[0];
      getInboundDb().prepare('INSERT INTO messages_in(id,kind,timestamp,content,trigger) VALUES(?,?,?,?,0)').run(
        'action-resp-' + request.id, 'system', new Date().toISOString(),
        JSON.stringify({ type: 'action_response', requestId: request.id, frame })
      );
      console.log(JSON.stringify(await waiting));
    } finally { closeSessionDb(); }
  `;
  const rendered: unknown = JSON.parse(
    execFileSync('bun', ['--eval', script], { input: JSON.stringify(frame), encoding: 'utf8', timeout: 5000 }),
  );
  expect(rendered).toMatchObject({
    content: [
      {
        type: 'text',
        text: expect.stringContaining(`https://docs.google.com/document/d/${String(data.file)}/edit`),
      },
    ],
  });
  accepted(await request(job, 'workspace_share', { file: data.file }));
  expect((await drive.listPermissions(String(data.file))).map((permission) => permission.emailAddress)).toContain(
    'mira@example.com',
  );
});
it('shares and reads job documents from a native WhatsApp roster with only human member emails', async () => {
  const socket = new FakeSocket();
  socket.mappings.set('999000@lid', '15550000000@s.whatsapp.net');
  socket.groups.set('trip@g.us', {
    id: 'trip@g.us',
    owner: undefined,
    subject: 'Trip',
    participants: [{ id: '22@lid' }, { id: '11@lid' }, { id: socket.user.id }],
  });
  fs.mkdirSync(`${ROOT}/secrets`, { recursive: true, mode: 0o700 });
  const index = new WhatsAppIndex(`${ROOT}/secrets/whatsapp`, () => '15550000000@s.whatsapp.net');
  nativeGroups = createWhatsAppGroupEvents({
    socket: () => socket,
    index,
    link: () => ({
      schema_version: 1,
      state: 'connected',
      account: { lid: '999000', phoneJid: '15550000000@s.whatsapp.net' },
      principal: { lid: '11' },
    }),
  });
  try {
    const file = await made();
    accepted(await request(job, 'workspace_share', { file }));
    expect((await drive.listPermissions(file)).map((permission) => permission.emailAddress)).toEqual([
      'assistant@example.com',
      'mira@example.com',
      'principal@example.com',
    ]);
    const externalDoc = drive.shareWithAssistant({
      name: 'Vendor Doc',
      owner: 'mira@example.com',
      role: 'reader',
      mimeType: 'application/vnd.google-apps.document',
    });
    documents.set(externalDoc, { title: 'Vendor Doc', text: 'Everyone may read this.', revision: 1 });
    accepted(await request(job, 'workspace_link_file', { file: externalDoc }));
    expect(accepted(await request(job, 'doc_read', { file: externalDoc })).text).toContain('Everyone may read this.');
    expect(
      await getDb().all<{ member_key: string }>(
        "SELECT member_key FROM gws_ea_chat_members WHERE messaging_group_id='trip' ORDER BY member_key",
      ),
    ).toEqual([{ member_key: 'whatsapp:11' }, { member_key: 'whatsapp:22' }]);
  } finally {
    nativeGroups = undefined;
    index.close();
  }
});
it('requires files to be in the job folder before reading, even when new chat members lack emails', async () => {
  const file = await outsideFile();
  expect(refused(await request(job, 'doc_read', { file }))).toContain("not in this job's folder");
  expect(bodyReads).not.toContain(file);
  expect(refused(await request(job, 'workspace_link_file', { file }))).toContain('owned by the principal or assistant');

  // Adding a new chat member with no email does NOT block reading a file placed in the job folder.
  await made();
  const folderRow = await getDb().get<{ folder_id: string }>(
    'SELECT folder_id FROM gws_ea_job_folders WHERE agent_group_id=?',
    'job',
  );
  drive.addShortcut({ name: 'Principal Shortcut', targetId: file, folderId: folderRow!.folder_id });
  members.push({ key: 'whatsapp:33', isPrincipal: false });
  expect(accepted(await request(job, 'doc_read', { file })).text).toContain('Everyone may read this.');
});
it('refuses edit/share on an unlinked outside file and every document action from external-chat', async () => {
  const file = await outsideFile();
  for (const action of ['doc_edit', 'workspace_share'])
    expect(
      refused(
        await request(job, action, {
          file,
          ...(action === 'doc_edit' ? { revision: 'r1', find: 'Everyone', replace: 'Nobody' } : {}),
        }),
      ),
    ).toContain("not in this job's folder");
  for (const action of [
    'doc_create',
    'doc_read',
    'doc_edit',
    'doc_write',
    'doc_tab',
    'doc_comments',
    'workspace_list',
    'workspace_link_file',
    'workspace_share',
    'workspace_export_pdf',
  ])
    expect(refused(await request(external, action, {}))).toContain('job');
  expect(JOB_DOCUMENT_ACTIONS.map(([name]) => name)).toEqual([
    'doc_create',
    'doc_read',
    'doc_edit',
    'doc_write',
    'doc_tab',
    'doc_comments',
    'workspace_list',
    'workspace_link_file',
    'workspace_share',
    'workspace_export_pdf',
  ]);
});
it('keeps private values behind the existing matcher on writes and new shares, honoring only this chat’s clearance', async () => {
  const hidden = await addPrivateValue({ kind: 'address', value: '123 Secret Lane', label: 'Home' });
  expect(refused(await request(job, 'doc_create', { title: 'Trip plan', text: '123 Secret Lane' }))).toContain(
    'private address',
  );
  expect(documents.size).toBe(0);
  const file = await made();
  expect(
    refused(
      await request(job, 'doc_edit', {
        file,
        revision: await observedRevision(file),
        find: 'the lake',
        replace: '123 Secret Lane',
      }),
    ),
  ).toContain('private address');
  expect(documents.get(file)?.text).toBe('Friday at the lake.');
  documents.set(file, { title: 'Trip plan', text: '123 Secret Lane', revision: 3 });
  expect(refused(await request(job, 'workspace_share', { file }))).toContain('private address');
  await getDb().run(
    'INSERT INTO gws_ea_chat_clearances(messaging_group_id,private_value_id,principal_message_id,cleared_at) VALUES(?,?,?,?)',
    'other',
    hidden.id,
    'principal-mark',
    new Date().toISOString(),
  );
  expect(refused(await request(job, 'workspace_share', { file }))).toContain('private address');
  await getDb().run(
    'INSERT INTO gws_ea_chat_clearances(messaging_group_id,private_value_id,principal_message_id,cleared_at) VALUES(?,?,?,?)',
    'trip',
    hidden.id,
    'principal-mark',
    new Date().toISOString(),
  );
  accepted(await request(job, 'workspace_share', { file }));
});
it.each(['anyone', 'group', 'domain', 'user'])(
  'does not apply a chat clearance to a job document with outside %s readers',
  async (type) => {
    const hidden = await addPrivateValue({ kind: 'address', value: '123 Secret Lane', label: 'Home' });
    const file = await made();
    await getDb().run(
      'INSERT INTO gws_ea_chat_clearances(messaging_group_id,private_value_id,principal_message_id,cleared_at) VALUES(?,?,?,?)',
      'trip',
      hidden.id,
      'principal-mark',
      new Date().toISOString(),
    );
    drive.share(file, { id: 'outside', type, role: 'reader', emailAddress: 'outside@example.com' });
    expect(
      refused(
        await request(job, 'doc_edit', {
          file,
          revision: await observedRevision(file),
          find: 'the lake',
          replace: '123 Secret Lane',
        }),
      ),
    ).toContain('private address');
    expect(documents.get(file)?.text).toBe('Friday at the lake.');
    documents.set(file, { title: 'Trip plan', text: '123 Secret Lane', revision: 3 });
    expect(refused(await request(job, 'workspace_share', { file }))).toContain('private address');
  },
);
it('does not make ordinary edits depend on a document having a narrow access list', async () => {
  const file = await made();
  drive.share(file, { id: 'public', type: 'anyone', role: 'reader' });
  accepted(
    await request(job, 'doc_edit', { file, revision: await observedRevision(file), find: 'Friday', replace: 'Sunday' }),
  );
  expect(documents.get(file)?.text).toBe('Sunday at the lake.');
  accepted(await request(job, 'workspace_share', { file }));
});
it.each(['reply', 'quote'])(
  'checks private details in a document comment’s %s before granting a member access',
  async (where) => {
    await addPrivateValue({ kind: 'address', value: '123 Secret Lane', label: 'Home' });
    const file = await made();
    drive.comment(file, {
      id: 'comment',
      content: 'Where do we meet?',
      ...(where === 'reply'
        ? { replies: [{ content: '123 Secret Lane' }] }
        : { quotedFileContent: { mimeType: 'text/plain', value: '123 Secret Lane' } }),
    });
    expect(refused(await request(job, 'workspace_share', { file }))).toContain('private address');
    expect((await drive.listPermissions(file)).map((permission) => permission.emailAddress)).not.toContain(
      'mira@example.com',
    );
  },
);
it('refuses a hidden Google link that members cannot open before an edit or a new share exposes it', async () => {
  const privateFile = await outsideFile();
  const file = await made();
  const link = `https://docs.google.com/document/d/${privateFile}/edit`;
  expect(
    refused(
      await request(job, 'doc_edit', { file, revision: await observedRevision(file), find: 'the lake', replace: link }),
    ),
  ).toContain('main');
  expect(documents.get(file)?.text).toBe('Friday at the lake.');
  documents.set(file, { title: 'Trip plan', text: link, revision: 3 });
  expect(refused(await request(job, 'workspace_share', { file }))).toContain('main');
  await drive.createPermission(privateFile, { emailAddress: 'mira@example.com', role: 'reader' });
  accepted(await request(job, 'workspace_share', { file }));
});
it('replays a completed create without creating twice after its mailbox answer is lost', async () => {
  const createFields = { title: 'Trip plan', text: 'lake' };
  const first = accepted(await request(job, 'doc_create', createFields, 'same-create'));
  loseAnswer(job, 'same-create');
  expect(accepted(await request(job, 'doc_create', createFields, 'same-create')).file).toBe(first.file);
  expect(documents.get(String(first.file))?.text).toBe('lake');
  expect(documents.size).toBe(1);
});
it('does not apply an overlapping replacement twice if only the mailbox answer is lost', async () => {
  const file = await made();
  const fields = { file, revision: await observedRevision(file), find: 'lake', replace: 'lake lake' };
  accepted(await request(job, 'doc_edit', fields, 'edit-replayed'));
  loseAnswer(job, 'edit-replayed');
  accepted(await request(job, 'doc_edit', fields, 'edit-replayed'));
  expect(documents.get(file)?.text).toBe('Friday at the lake lake.');
});
it('refuses a replay that swaps the original edit revision for a newer read', async () => {
  const file = await made();
  const fields = { file, revision: await observedRevision(file), find: 'lake', replace: 'lake lake' };
  accepted(await request(job, 'doc_edit', fields, 'changed-edit-revision'));
  loseAnswer(job, 'changed-edit-revision');
  const newerRevision = await observedRevision(file);
  expect(newerRevision).not.toBe(fields.revision);
  const changed = await request(job, 'doc_edit', { ...fields, revision: newerRevision }, 'changed-edit-revision');
  expect(refused(changed)).toContain('different work');
  expect(documents.get(file)?.text).toBe('Friday at the lake lake.');
});
it('recovers an ambiguous create by its scoped native marker without issuing a second create', async () => {
  loseCreateResponse = true;
  const fields = { title: 'Trip plan', text: 'Friday' };
  expect(refused(await request(job, 'doc_create', fields, 'ambiguous-create'))).toContain('unconfirmed');
  const file = [...documents.keys()][0];
  loseAnswer(job, 'ambiguous-create');
  expect(accepted(await request(job, 'doc_create', fields, 'ambiguous-create')).file).toBe(file);
  expect(documents.size).toBe(1);
  expect(await getDb().get('SELECT file_id FROM gws_ea_job_files WHERE file_id=?', file)).toBeDefined();
});
it('keeps a started create unconfirmed when Google cannot find its marker, without creating again', async () => {
  loseCreateResponse = true;
  const fields = { title: 'Trip plan', text: 'Friday' };
  expect(refused(await request(job, 'doc_create', fields, 'missing-create'))).toContain('unconfirmed');
  markers.clear();
  loseAnswer(job, 'missing-create');
  expect(refused(await request(job, 'doc_create', fields, 'missing-create'))).toContain('unconfirmed');
  expect(documents.size).toBe(1);
});
it('reports an ambiguous edit honestly when its recorded revision has changed instead of applying it twice', async () => {
  const file = await made();
  loseEditResponse = true;
  const fields = { file, revision: await observedRevision(file), find: 'lake', replace: 'lake lake' };
  expect(refused(await request(job, 'doc_edit', fields, 'ambiguous-edit'))).toContain('unconfirmed');
  loseAnswer(job, 'ambiguous-edit');
  expect(refused(await request(job, 'doc_edit', fields, 'ambiguous-edit'))).toContain('unconfirmed');
  expect(documents.get(file)?.text).toBe('Friday at the lake lake.');
});
it('shares with freshly joined members only after main supplies their emails, including the principal when supplied', async () => {
  const file = await made();
  members.push({ key: 'whatsapp:33', isPrincipal: false });
  expect(refused(await request(job, 'workspace_share', { file }))).toContain('email');
  expect(drive.writes.filter((call) => call.op === 'createPermission' && call.fileId === file)).toHaveLength(0);
  await setChatMemberEmail('trip', 'whatsapp:33', 'new@example.com', 'member');
  expect(refused(await request(job, 'workspace_share', { file }))).toContain('main');
  await setChatMemberEmail('trip', 'whatsapp:33', 'new@example.com', 'main');
  drive.addAccount('juno@example.com');
  await setChatMemberEmail('trip', 'whatsapp:11', 'juno@example.com', 'main');
  accepted(await request(job, 'workspace_share', { file }));
  // On isolated folders, the pinned principal already inherits writer access from the folder;
  // chat shares add non-principal members without granting a second principal address.
  expect((await drive.listPermissions(file)).map((permission) => permission.emailAddress)).toEqual(
    expect.arrayContaining(['mira@example.com', 'new@example.com', 'principal@example.com']),
  );
  expect((await drive.listPermissions(file)).map((permission) => permission.emailAddress)).not.toContain(
    'juno@example.com',
  );
});
it('lets a cleared private write reach verified principal and assistant accounts without exposing their addresses to the job', async () => {
  const hidden = await addPrivateValue({ kind: 'address', value: '123 Secret Lane', label: 'Home' });
  await addPrincipalAddress('juno@example.com');
  drive.addAccount('juno@example.com');
  await setChatPrincipalEmail('trip', 'juno@example.com');
  const file = await made();
  await drive.createPermission(file, { emailAddress: 'juno@example.com', role: 'writer' });
  await getDb().run(
    'INSERT INTO gws_ea_chat_clearances(messaging_group_id,private_value_id,principal_message_id,cleared_at) VALUES(?,?,?,?)',
    'trip',
    hidden.id,
    'principal-mark',
    new Date().toISOString(),
  );
  const result = await request(job, 'doc_edit', {
    file,
    revision: await observedRevision(file),
    find: 'the lake',
    replace: '123 Secret Lane',
  });
  expect(accepted(result)).toEqual({ file, message: 'The document was edited.' });
  expect(JSON.stringify(result)).not.toContain('juno@example.com');
  expect(JSON.stringify(result)).not.toContain('assistant@example.com');
});
it('reuses one native job folder after its creation acknowledgement is lost', async () => {
  loseFolderResponse = true;
  const fields = { title: 'Trip plan', text: 'Friday' };
  const first = await request(job, 'doc_create', fields, 'lost-folder');
  expect(refused(first)).toContain('unconfirmed');
  expect(documents.size).toBe(0);
  expect(folderCreates).toHaveLength(1);
  expect(folderReservations).toEqual([folderCreates[0].id]);
  loseAnswer(job, 'lost-folder');
  accepted(await request(job, 'doc_create', fields, 'lost-folder'));
  expect(folderCreates).toHaveLength(1);
  const recorded = await getDb().get<{ folder_id: string }>(
    'SELECT folder_id FROM gws_ea_job_folders WHERE agent_group_id=?',
    'job',
  );
  expect(recorded?.folder_id).toBe(folderCreates[0].id);
});
it('resumes a reserved folder ID when the host stopped before sending the create', async () => {
  const id = await generateDriveFileId({ token: async () => 'host-only-token' });
  const now = new Date().toISOString();
  await getDb().run(
    "INSERT INTO gws_ea_job_folders(agent_group_id,folder_id,state,created_at,updated_at) VALUES(?,?,'legacy',?,?)",
    'job',
    id,
    now,
    now,
  );
  await made();
  expect(folderCreates).toEqual([expect.objectContaining({ id, name: 'Documents' })]);
  expect(generatedFolderIds).toBe(1);
});
it('names the visible job folder without exposing an internal agent identifier', async () => {
  await made();
  expect(folderCreates[0].name).toBe('Trip');
  expect(folderCreates[0].name).not.toContain('job');
});
it('keeps an ambiguous folder under the same reserved ID when Drive cannot confirm its existence', async () => {
  loseFolderResponse = true;
  const fields = { title: 'Trip plan', text: 'Friday' };
  expect(refused(await request(job, 'doc_create', fields, 'unconfirmed-folder'))).toContain('unconfirmed');
  hideFolders = true;
  loseAnswer(job, 'unconfirmed-folder');
  expect(refused(await request(job, 'doc_create', fields, 'unconfirmed-folder'))).toContain('unconfirmed');
  expect(folderCreates).toHaveLength(1);
  expect(generatedFolderIds).toBe(1);
  expect(documents.size).toBe(0);
});
it('checks artifact-only links before an edit or a document share exposes them', async () => {
  const file = await made();
  enableArtifacts();
  const link = 'https://aya.example.com/artifacts/share/11111111-1111-4111-8111-111111111111';
  expect(
    refused(
      await request(job, 'doc_edit', { file, revision: await observedRevision(file), find: 'the lake', replace: link }),
    ),
  ).toContain('artifact access');
  expect(documents.get(file)?.text).toBe('Friday at the lake.');
  documents.set(file, { title: 'Trip plan', text: link, revision: 3 });
  expect(refused(await request(job, 'workspace_share', { file }))).toContain('artifact access');
});

it('allows private artifact links beside Google links for a native principal-only document audience', async () => {
  const file = await made();
  const artifact = await privateArtifactLink();
  const google = `https://docs.google.com/document/d/${await outsideFile()}/edit`;
  members = [{ key: 'whatsapp:11', isPrincipal: true }];
  accepted(
    await request(job, 'doc_edit', {
      file,
      revision: await observedRevision(file),
      find: 'the lake',
      replace: `${artifact} ${google}`,
    }),
  );
  expect(documents.get(file)?.text).toBe(`Friday at ${artifact} ${google}.`);
  accepted(await request(job, 'workspace_share', { file }));
});
it.each([false, true])(
  'refuses private artifact links for a non-principal assigned a principal email (Google link: %s)',
  async (mixed) => {
    const file = await made();
    const artifact = await privateArtifactLink();
    await setChatMemberEmail('trip', 'whatsapp:22', 'principal@example.com', 'main');
    const replacement = mixed ? `${artifact} https://docs.google.com/document/d/${await outsideFile()}/edit` : artifact;
    expect(
      refused(
        await request(job, 'doc_edit', {
          file,
          revision: await observedRevision(file),
          find: 'the lake',
          replace: replacement,
        }),
      ),
    ).toContain('artifact access');
    expect(documents.get(file)?.text).toBe('Friday at the lake.');
    documents.set(file, { title: 'Trip plan', text: replacement, revision: 3 });
    expect(refused(await request(job, 'workspace_share', { file }))).toContain('artifact access');
    expect(drive.writes.filter((call) => call.op === 'createPermission' && call.fileId === file)).toEqual([]);
  },
);

it('creates formatted documents from GFM Markdown as sanitized HTML and checks decoded entities and links before upload', async () => {
  await addPrivateValue({ kind: 'address', value: '123 Secret Lane', label: 'Home' });
  const privateFile = await outsideFile();
  expect(
    refused(
      await request(job, 'doc_create', {
        title: 'Trip plan',
        text: 'Meet at &#49;23 Secret Lane',
        format: 'markdown',
      }),
    ),
  ).toContain('private address');
  expect(
    refused(
      await request(job, 'doc_create', {
        title: 'Trip plan',
        text: `[Doc](https://docs.google.com/document/d/${privateFile}/edit)`,
        format: 'markdown',
      }),
    ),
  ).toContain('main');
  expect(documents.size).toBe(1);

  const created = accepted(
    await request(job, 'doc_create', {
      title: 'Trip plan',
      text: '# Itinerary\n\n| Day | Plan |\n| --- | --- |\n| Fri | Lake |\n\n<img src="https://evil.example/x.png">',
      format: 'markdown',
    }),
  );
  const file = String(created.file);
  expect(createdMediaTypes.get(file)).toBe('text/html');
  expect(documents.get(file)?.text).toContain('<h1>Itinerary</h1>');
  expect(documents.get(file)?.text).toContain('<table');
  expect(documents.get(file)?.text).not.toContain('<img');
});

it('treats replacement patterns like $& literally, checks tab headers/footers on edit/write, and allows removing leaked content', async () => {
  const file = await made();
  await addPrivateValue({ kind: 'address', value: '123 Secret Lane', label: 'Home' });
  const privateFile = await outsideFile();
  const privateLink = `https://docs.google.com/document/d/${privateFile}/edit`;

  // 1. Literal `$&` check: with broken replaceAll(find, replacement), `$& Lane` would
  // expand to `123 Secret Lane` and falsely trip the privacy matcher (or hide a real one).
  documents.set(file, {
    title: 'Trip plan',
    text: '123 Secret',
    revision: 2,
    tabs: [
      { id: 't.0', title: 'Main', text: '123 Secret' },
      { id: 't.1', title: 'Notes', text: 'Notes' },
    ],
  });
  accepted(
    await request(job, 'doc_edit', {
      file,
      revision: await observedRevision(file),
      find: '123 Secret',
      replace: '$& Lane',
      tab: 't.0',
    }),
  );
  expect(documents.get(file)?.tabs?.[0]?.text).toBe('$& Lane');

  // 2. H1 regression: header text in the edited tab is checked when replaceAllText hits it.
  documents.set(file, {
    title: 'Trip plan',
    text: 'Body text',
    revision: 4,
    tabs: [{ id: 't.0', title: 'Main', text: 'Body text', headerText: 'Meet at PLACE' }],
  });
  expect(
    refused(
      await request(job, 'doc_edit', {
        file,
        revision: await observedRevision(file),
        find: 'PLACE',
        replace: '123 Secret Lane',
        tab: 't.0',
      }),
    ),
  ).toContain('private address');

  // H1 regression for doc_write: private text in a tab header is still caught.
  documents.set(file, {
    title: 'Trip plan',
    text: 'Body text',
    revision: 5,
    tabs: [{ id: 't.0', title: 'Main', text: 'Body text', headerText: '123 Secret Lane' }],
  });
  expect(
    refused(
      await request(job, 'doc_write', {
        file,
        revision: await observedRevision(file),
        mode: 'replace',
        markdown: 'Clean body',
        tab: 't.0',
      }),
    ),
  ).toContain('private address');

  // 3. M6 regression: replacing a tab body with clean content, renaming a leaky tab title,
  // or deleting a leaky tab succeeds instead of being blocked by the removed content.
  documents.set(file, {
    title: 'Trip plan',
    text: 'Clean',
    revision: 6,
    tabs: [{ id: 't.0', title: 'Overview', text: 'Clean', bodyLinks: [privateLink] }],
  });
  accepted(
    await request(job, 'doc_write', {
      file,
      revision: await observedRevision(file),
      mode: 'replace',
      markdown: 'Clean replacement without private link',
    }),
  );

  documents.set(file, {
    title: 'Trip plan',
    text: 'Clean',
    revision: 8,
    tabs: [{ id: 't.0', title: '123 Secret Lane', text: 'Clean' }],
  });
  accepted(
    await request(job, 'doc_tab', {
      file,
      revision: await observedRevision(file),
      operation: 'rename',
      tab: 't.0',
      title: 'Clean Title',
    }),
  );
  documents.set(file, {
    title: 'Trip plan',
    text: 'Clean',
    revision: 10,
    tabs: [
      { id: 't.0', title: 'Clean Title', text: 'Clean' },
      { id: 't.1', title: 'Leaked', text: '123 Secret Lane' },
    ],
  });
  accepted(
    await request(job, 'doc_tab', {
      file,
      revision: await observedRevision(file),
      operation: 'delete',
      tab: 't.1',
    }),
  );
});

it('writes Markdown with native tables via one revision-bound batch, enforces multi-tab targeting, and checks append boundaries', async () => {
  const file = await made();
  await addPrivateValue({ kind: 'address', value: '123 Secret Lane', label: 'Home' });

  // Boundary-straddling private value on append is refused.
  documents.set(file, {
    title: 'Trip plan',
    text: '123 Secret ',
    revision: 2,
    tabs: [{ id: 't.0', title: 'Tab 1', text: '123 Secret ' }],
  });
  expect(
    refused(
      await request(job, 'doc_write', {
        file,
        revision: await observedRevision(file),
        mode: 'append',
        markdown: 'Lane',
      }),
    ),
  ).toContain('private address');

  // Multi-tab document requires explicit tab ID.
  documents.set(file, {
    title: 'Trip plan',
    text: 'Tab 1\nTab 2',
    revision: 3,
    tabs: [
      { id: 't.0', title: 'Overview', text: 'Tab 1' },
      { id: 't.1', title: 'Budget', text: 'Tab 2' },
    ],
  });
  expect(
    refused(
      await request(job, 'doc_write', {
        file,
        revision: await observedRevision(file),
        mode: 'replace',
        markdown: '# Budget',
      }),
    ),
  ).toContain('multiple tabs');

  // Targeted tab write sends one revision-bound batchUpdate containing insertTable.
  const rev = await observedRevision(file);
  const fields = {
    file,
    revision: rev,
    mode: 'replace',
    tab: 't.1',
    markdown: '# Budget\n\n| Item | Cost |\n| --- | --- |\n| Cabin | $400 |',
  };
  const written = accepted(await request(job, 'doc_write', fields, 'write-budget'));
  expect(written).toMatchObject({ file, tab: 't.1', mode: 'replace' });
  const sent = batchUpdates.at(-1);
  expect(sent?.revisionId).toBe(rev);
  expect(sent?.requests.some((req) => 'insertTable' in req)).toBe(true);
  expect(sent?.requests.some((req) => 'updateTableRowStyle' in req)).toBe(true);

  // Lost response replay returns saved result without a second batchUpdate,
  // even if tabs are later added or removed (M7).
  const batchCount = batchUpdates.length;
  documents.get(file)?.tabs?.push({ id: 't.99', title: 'Added later', text: 'Extra' });
  loseAnswer(job, 'write-budget');
  expect(accepted(await request(job, 'doc_write', fields, 'write-budget'))).toEqual(written);
  expect(batchUpdates).toHaveLength(batchCount);

  // Lost Google response during doc_write reports unconfirmed instead of re-applying.
  loseEditResponse = true;
  const ambigFields = {
    file,
    revision: await observedRevision(file),
    mode: 'append',
    tab: 't.1',
    markdown: '- Added item',
  };
  expect(refused(await request(job, 'doc_write', ambigFields, 'ambiguous-write'))).toContain('unconfirmed');
  loseAnswer(job, 'ambiguous-write');
  expect(refused(await request(job, 'doc_write', ambigFields, 'ambiguous-write'))).toContain('unconfirmed');
});

it('adds, renames, and deletes tabs with last-tab, parent-tab, privacy, and replay guards', async () => {
  const file = await made();
  await addPrivateValue({ kind: 'address', value: '123 Secret Lane', label: 'Home' });

  // Private value in tab title is refused.
  expect(
    refused(
      await request(job, 'doc_tab', {
        file,
        revision: await observedRevision(file),
        operation: 'add',
        title: '123 Secret Lane',
      }),
    ),
  ).toContain('private address');

  // Refuses deleting the only tab.
  expect(
    refused(
      await request(job, 'doc_tab', {
        file,
        revision: await observedRevision(file),
        operation: 'delete',
        tab: 't.0',
      }),
    ),
  ).toContain('only tab');

  // Add parent tab and nested child tab.
  const addParentFields = {
    file,
    revision: await observedRevision(file),
    operation: 'add',
    title: 'Logistics',
  };
  const addedParent = accepted(await request(job, 'doc_tab', addParentFields, 'add-parent'));
  expect(addedParent.tab).toBe('t.1');

  // Replay returns saved tab ID without adding another tab.
  loseAnswer(job, 'add-parent');
  expect(accepted(await request(job, 'doc_tab', addParentFields, 'add-parent'))).toEqual(addedParent);
  expect(documents.get(file)?.tabs).toHaveLength(2);

  const addedChild = accepted(
    await request(job, 'doc_tab', {
      file,
      revision: await observedRevision(file),
      operation: 'add',
      title: 'Flights',
      parent_tab: 't.1',
    }),
  );
  expect(addedChild.tab).toBe('t.2');

  // Rename sends a title-only field mask.
  accepted(
    await request(job, 'doc_tab', {
      file,
      revision: await observedRevision(file),
      operation: 'rename',
      tab: 't.2',
      title: 'Airfare',
    }),
  );
  expect(batchUpdates.at(-1)?.requests).toEqual([
    { updateDocumentTabProperties: { fields: 'title', tabProperties: { tabId: 't.2', title: 'Airfare' } } },
  ]);

  // Refuses deleting a parent tab while it still has children.
  expect(
    refused(
      await request(job, 'doc_tab', {
        file,
        revision: await observedRevision(file),
        operation: 'delete',
        tab: 't.1',
      }),
    ),
  ).toContain('child tabs');

  // Deleting child first succeeds, then deleting parent succeeds.
  accepted(
    await request(job, 'doc_tab', {
      file,
      revision: await observedRevision(file),
      operation: 'delete',
      tab: 't.2',
    }),
  );
  accepted(
    await request(job, 'doc_tab', {
      file,
      revision: await observedRevision(file),
      operation: 'delete',
      tab: 't.1',
    }),
  );
  const readAfter = accepted(await request(job, 'doc_read', { file }));
  expect(readAfter.tabs).toEqual([{ id: 't.0', title: 'Tab 1', index: 0, text: 'Friday at the lake.' }]);

  // Lost Google response during doc_tab reports unconfirmed instead of adding a duplicate tab.
  loseEditResponse = true;
  const ambigTab = {
    file,
    revision: await observedRevision(file),
    operation: 'add',
    title: 'Extra',
  };
  expect(refused(await request(job, 'doc_tab', ambigTab, 'ambiguous-tab'))).toContain('unconfirmed');
  loseAnswer(job, 'ambiguous-tab');
  expect(refused(await request(job, 'doc_tab', ambigTab, 'ambiguous-tab'))).toContain('unconfirmed');
});
