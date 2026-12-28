import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const { ROOT } = vi.hoisted(() => ({ ROOT: `/tmp/gws-ea-job-workspace-${process.pid}` }));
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
import { resolveSession, sessionDir } from '../../session-manager.js';
import type { Session } from '../../types.js';
import {
  initChannelAdapters,
  registerChannelAdapter,
  teardownChannelAdapters,
} from '../../channels/channel-registry.js';
import { CHAT_BRIDGE_ACTIONS } from '../gws-ea-chats/bridge.js';
import { setChatPrincipalEmail } from '../gws-ea-chats/db.js';
import { refreshChatRoster, setChatMemberEmail } from '../gws-ea-chats/roster.js';
import { addPrivateValue } from '../gws-ea-privacy/db.js';
import { addPrincipalAddress } from '../gws-ea-profile/db.js';
import { getJobsRootFolder } from '../gws-ea-workspace/db.js';
import { FOLDER_MIME_TYPE, MAX_DRIVE_EXPORT_BYTES, SHORTCUT_MIME_TYPE } from '../gws-ea-workspace/drive-api.js';
import { FakeDrive } from '../gws-ea-workspace/testing/fake-drive.js';
import { GoogleApiError } from '../gws-ea-inbox/gmail-api.js';
import { JOB_DOCUMENT_ACTIONS } from './docs.js';
import { jobDocumentsMigration, jobFilesMigration } from './docs-migration.js';
import { ensureJobsRootFolder, getJobFolderRow } from './workspace-folders.js';
import { checkWorkspaceExportQuota, registerFilePrivacyReader } from './workspace-policy.js';

let drive: FakeDrive;
let job: Session;
let main: Session;
let sequence = 0;
let generatedIds = 0;
let loseCommentReplyResponse = false;
let mutateDocOnExport = false;
let omitDocRevision = false;
const members = [
  { key: 'whatsapp:22', isPrincipal: false },
  { key: 'whatsapp:11', isPrincipal: true },
];
const documents = new Map<string, { title: string; text: string; revision: number }>();

registerChannelAdapter('whatsapp', {
  factory: () => ({
    name: 'whatsapp',
    channelType: 'whatsapp',
    supportsThreads: false,
    setup: async () => {},
    teardown: async () => {},
    isConnected: () => true,
    deliver: async () => undefined,
    fetchGroupMembers: async (platformId: string) => ({ platformId, name: 'Product Launch', members }),
  }),
});

async function request(
  session: Session,
  name: string,
  fields: Record<string, unknown> = {},
  id = `ws-test-${++sequence}`,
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

async function bridgeRequest(
  session: Session,
  name: string,
  fields: Record<string, unknown> = {},
  id = `bridge-test-${++sequence}`,
): Promise<ResponseFrame> {
  const action = CHAT_BRIDGE_ACTIONS.find(([key]) => key === name);
  if (!action) throw new Error(`Missing bridge action ${name}`);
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

beforeEach(async () => {
  fs.rmSync(ROOT, { recursive: true, force: true });
  await runMigrations(await initTestDb());
  await initChannelAdapters(() => ({
    onInbound: () => {},
    onInboundEvent: () => {},
    onMetadata: () => {},
    onAction: () => {},
  }));
  documents.clear();
  generatedIds = 0;
  loseCommentReplyResponse = false;
  mutateDocOnExport = false;
  omitDocRevision = false;
  drive = new FakeDrive('assistant@example.com');
  drive.addAccount('principal@example.com');
  drive.addAccount('mira@example.com');
  drive.addAccount('investor@external.example');
  drive.addAccount('partner@external.example');

  const now = new Date().toISOString();
  await createAgentGroup({ id: 'main', name: 'Main', folder: 'main', agent_provider: null, created_at: now });
  await createAgentGroup({ id: 'job', name: 'Job', folder: 'job', agent_provider: null, created_at: now });
  await getDb().run(
    "UPDATE gws_ea_profile SET assistant_first_name='Soji', principal_first_name='Principal', assistant_workspace_email='assistant@example.com', main_agent_group_id='main' WHERE singleton=1",
  );
  await addPrincipalAddress('principal@example.com');
  await createMessagingGroup({
    id: 'launch',
    channel_type: 'whatsapp',
    instance: 'whatsapp',
    platform_id: 'launch@g.us',
    name: 'Product Launch',
    is_group: 1,
    unknown_sender_policy: 'public',
    created_at: now,
  });
  await createMessagingGroup({
    id: 'main-dm',
    channel_type: 'whatsapp',
    instance: 'whatsapp',
    platform_id: 'main@s.whatsapp.net',
    name: 'Main DM',
    is_group: 0,
    unknown_sender_policy: 'strict',
    created_at: now,
  });
  await getDb().run(
    "INSERT INTO gws_ea_chats(messaging_group_id,state,serving_agent_group_id,principal_present,placed_nowhere,created_at,updated_at) VALUES('launch','job','job',1,1,?,?)",
    now,
    now,
  );
  await getDb().run(
    "INSERT INTO gws_ea_job_agents(agent_group_id,messaging_group_id,state,created_at,updated_at) VALUES('job','launch','active',?,?)",
    now,
    now,
  );
  await refreshChatRoster('launch', members);
  await setChatMemberEmail('launch', 'whatsapp:22', 'mira@example.com', 'main');
  job = (await resolveSession('job', 'launch', null, 'shared')).session;
  main = (await resolveSession('main', 'main-dm', null, 'shared')).session;

  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const raw = typeof init?.body === 'string' ? init.body : Buffer.from((init?.body as Uint8Array) ?? '').toString();
      const boundary = /boundary=([^\s;]+)/u.exec(new Headers(init?.headers).get('content-type') ?? '')?.[1];
      const parts = boundary ? raw.split(`--${boundary}`) : [];
      const body = boundary
        ? (JSON.parse(parts[1].slice(parts[1].indexOf('\r\n\r\n') + 4)) as Record<string, unknown>)
        : raw
          ? (JSON.parse(raw) as Record<string, unknown>)
          : undefined;

      if (url.origin === 'https://docs.googleapis.com') {
        const docId = decodeURIComponent(url.pathname.split('/')[3] ?? '').replace(/:batchUpdate$/u, '');
        const doc = documents.get(docId);
        if (!doc) return Response.json({ error: { message: 'Not found' } }, { status: 404 });
        if (url.pathname.endsWith(':batchUpdate')) {
          const requests = (body?.requests as Array<Record<string, unknown>>) ?? [];
          for (const req of requests) {
            if ('replaceAllText' in req) {
              const r = req.replaceAllText as { containsText: { text: string }; replaceText: string };
              doc.text = doc.text.replaceAll(r.containsText.text, () => r.replaceText);
            }
          }
          doc.revision += 1;
          return Response.json({ writeControl: { requiredRevisionId: `r${doc.revision}` }, replies: [] });
        }
        return Response.json({
          documentId: docId,
          title: doc.title,
          ...(omitDocRevision ? {} : { revisionId: `r${doc.revision}` }),
          tabs: [
            {
              tabProperties: { tabId: 't.0', title: 'Main', index: 0 },
              documentTab: {
                body: {
                  content: [
                    {
                      startIndex: 1,
                      endIndex: doc.text.length + 2,
                      paragraph: { elements: [{ textRun: { content: `${doc.text}\n` } }] },
                    },
                  ],
                },
              },
            },
          ],
        });
      }

      if (url.pathname === '/drive/v3/files/generateIds') {
        return Response.json({ ids: [`native-${++generatedIds}`] });
      }
      if (url.pathname === '/drive/v3/files' && (init?.method ?? 'GET') === 'GET') {
        const q = url.searchParams.get('q') ?? '';
        const parentMatch = /^'([^']+)' in parents and trashed = false$/u.exec(q);
        if (parentMatch) {
          const children = await drive.listChildren(parentMatch[1]!);
          return Response.json({
            files: children.map((child) => ({ ...child, capabilities: { canShare: child.canShare } })),
          });
        }
        return Response.json({ files: [] });
      }
      if (
        (url.pathname === '/drive/v3/files' || url.pathname === '/upload/drive/v3/files') &&
        init?.method === 'POST'
      ) {
        const rawPayload = body as Record<string, unknown>;
        try {
          if (rawPayload.mimeType === SHORTCUT_MIME_TYPE) {
            const scDetails = rawPayload.shortcutDetails as { targetId: string };
            const made = await drive.createShortcut({
              name: String(rawPayload.name ?? ''),
              targetId: scDetails.targetId,
              parents: (rawPayload.parents as string[]) ?? [],
            });
            return Response.json({ ...made, capabilities: { canShare: true } });
          }
          const payload = body as Parameters<FakeDrive['createFile']>[0];
          const made = await drive.createFile(payload);
          if (made.mimeType === 'application/vnd.google-apps.document') {
            const text = boundary ? parts[2].slice(parts[2].indexOf('\r\n\r\n') + 4, -2) : '';
            documents.set(made.id, { title: made.name ?? '', text, revision: 1 });
          }
          return Response.json({ ...made, capabilities: { canShare: true } });
        } catch (error) {
          if (error instanceof GoogleApiError) {
            return Response.json({ error: { message: error.message } }, { status: error.status });
          }
          throw error;
        }
      }
      const match = /^\/drive\/v3\/files\/([^/]+)(?:\/(.*))?$/u.exec(url.pathname);
      if (match) {
        const fileId = decodeURIComponent(match[1]!);
        const tail = match[2] ?? '';
        if (tail === 'export') {
          try {
            if (mutateDocOnExport) {
              mutateDocOnExport = false;
              const doc = documents.get(fileId);
              if (doc) doc.revision += 1;
            }
            const bytes = await drive.exportFile(fileId, url.searchParams.get('mimeType') ?? 'application/pdf');
            return new Response(bytes, { status: 200, headers: { 'content-type': 'application/pdf' } });
          } catch (error) {
            if (error instanceof GoogleApiError) {
              return Response.json(
                { error: { message: error.message, errors: [{ reason: error.reason }] } },
                { status: error.status },
              );
            }
            throw error;
          }
        }
        if (tail === 'permissions') {
          if (init?.method === 'POST') {
            try {
              const perm = await drive.createPermission(fileId, body as Parameters<FakeDrive['createPermission']>[1]);
              return Response.json(perm);
            } catch (error) {
              if (error instanceof GoogleApiError) {
                return Response.json(
                  { error: { message: error.message, errors: [{ reason: error.reason }] } },
                  { status: error.status },
                );
              }
              throw error;
            }
          }
          return Response.json({ permissions: await drive.listPermissions(fileId) });
        }
        if (tail.startsWith('permissions/') && init?.method === 'PATCH') {
          const permId = decodeURIComponent(tail.slice('permissions/'.length));
          const updated = await drive.updatePermission(
            fileId,
            permId,
            body as { role: 'reader' | 'commenter' | 'writer' },
          );
          return Response.json(updated);
        }
        if (tail === 'comments') {
          return Response.json({ comments: await drive.listComments(fileId) });
        }
        if (tail.startsWith('comments/') && tail.endsWith('/replies') && init?.method === 'POST') {
          const commentId = decodeURIComponent(tail.slice('comments/'.length, -'/replies'.length));
          try {
            const posted = await drive.createCommentReply(
              fileId,
              commentId,
              body as { content?: string; action?: 'resolve' | 'reopen' },
            );
            if (loseCommentReplyResponse) {
              loseCommentReplyResponse = false;
              throw new TypeError('Connection lost after posting reply');
            }
            return Response.json(posted);
          } catch (error) {
            if (error instanceof GoogleApiError) {
              return Response.json(
                { error: { message: error.message, errors: [{ reason: error.reason }] } },
                { status: error.status },
              );
            }
            throw error;
          }
        }
        if (tail === '' && init?.method === 'PATCH') {
          return Response.json(await drive.updateFile(fileId, body as { name?: string; trashed?: boolean }));
        }
        if (tail === '') {
          const file = await drive.getFile(fileId);
          return file
            ? Response.json({ ...file, capabilities: { canShare: file.canShare } })
            : Response.json({}, { status: 404 });
        }
      }
      if (url.pathname.startsWith('/drive/v2/permissionIds/')) {
        return Response.json({
          id: await drive.permissionId(decodeURIComponent(url.pathname.split('/').at(-1) ?? '')),
        });
      }
      return Response.json({}, { status: 404 });
    }),
  );
});

afterEach(async () => {
  await teardownChannelAdapters();
  await closeDb();
  vi.unstubAllGlobals();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

it('creates an unshared Jobs root outside home folder, isolates new job folders to one principal email, and coalesces concurrent root creation', async () => {
  // Concurrent root creation coalesces to one Drive folder via CAS.
  const [rootA, rootB] = await Promise.all([
    ensureJobsRootFolder(drive, { token: async () => 'host-only-token' }),
    ensureJobsRootFolder(drive, { token: async () => 'host-only-token' }),
  ]);
  expect(rootA).toBe(rootB);
  expect(await getJobsRootFolder()).toBe(rootA);
  expect(drive.file(rootA)?.parents).toEqual([]);
  expect((await drive.listPermissions(rootA)).map((p) => p.emailAddress)).toEqual(['assistant@example.com']);

  // Single-address principal auto-selects principal@example.com and creates an isolated folder.
  const created = accepted(await request(job, 'doc_create', { title: 'Launch Plan', text: 'Milestones' }));
  const file = String(created.file);
  const folderRow = await getDb().get<{ folder_id: string; state: string; principal_email: string }>(
    "SELECT folder_id, state, principal_email FROM gws_ea_job_folders WHERE agent_group_id='job'",
  );
  expect(folderRow).toMatchObject({ state: 'ready', principal_email: 'principal@example.com' });
  expect(drive.file(folderRow!.folder_id)?.parents).toEqual([rootA]);
  expect((await drive.listPermissions(folderRow!.folder_id)).map((p) => p.emailAddress)).toEqual([
    'assistant@example.com',
    'principal@example.com',
  ]);
  expect(drive.file(file)?.parents).toEqual([folderRow!.folder_id]);
});

it('requires main to supply principal_email for multi-address principals and recovers a crashed grant_pending folder without creating a duplicate', async () => {
  await addPrincipalAddress('work@company.example');
  drive.addAccount('work@company.example');

  // Refused until main sets principal_email on the chat.
  expect(refused(await request(job, 'doc_create', { title: 'Deck Brief', text: 'Q4' }))).toContain('principal_email');

  await setChatPrincipalEmail('launch', 'work@company.example');

  // Simulate a failure on the initial principal folder grant -> folder stays in grant_pending, retry reconciles grant.
  drive.failNext('createPermission', new GoogleApiError(503, 'Temporary outage'));
  const firstAttempt = await request(job, 'doc_create', { title: 'Deck Brief', text: 'Q4' }, 'req-grant-crash');
  expect(firstAttempt.ok).toBe(false);
  const pendingRow = await getDb().get<{ folder_id: string; state: string }>(
    "SELECT folder_id, state FROM gws_ea_job_folders WHERE agent_group_id='job'",
  );
  expect(pendingRow?.state).toBe('grant_pending');

  loseAnswer(job, 'req-grant-crash');
  const recovered = accepted(await request(job, 'doc_create', { title: 'Deck Brief', text: 'Q4' }, 'req-grant-crash'));
  const readyRow = await getDb().get<{ folder_id: string; state: string; principal_email: string }>(
    "SELECT folder_id, state, principal_email FROM gws_ea_job_folders WHERE agent_group_id='job'",
  );
  expect(readyRow).toEqual({
    folder_id: pendingRow!.folder_id,
    state: 'ready',
    principal_email: 'work@company.example',
  });
  // Only work@company.example (not principal@example.com) received folder access!
  expect((await drive.listPermissions(readyRow!.folder_id)).map((p) => p.emailAddress)).toEqual([
    'assistant@example.com',
    'work@company.example',
  ]);
  expect(drive.file(String(recovered.file))?.parents).toEqual([readyRow!.folder_id]);

  // Refuses sharing an isolated file with the principal's other address.
  expect(
    refused(
      await request(job, 'workspace_share', {
        file: recovered.file,
        audience: 'emails',
        emails: ['principal@example.com'],
      }),
    ),
  ).toContain('pinned to work@company.example');
});

it('lists owned job files via workspace_list, shares to emails and anyone (including writer), and enforces effective-ACL on future writes', async () => {
  const file = String(accepted(await request(job, 'doc_create', { title: 'Public Roadmap', text: 'Q4 goals' })).file);
  const listed = accepted(await request(job, 'workspace_list', {}));
  expect(listed.message).toContain(file);
  expect(listed.message).toContain('Public Roadmap');

  // Share to external named emails with partial failure recovery.
  const partial = await request(
    job,
    'workspace_share',
    {
      file,
      audience: 'emails',
      emails: ['investor@external.example', 'noaccount@nowhere.example'],
      role: 'commenter',
    },
    'share-partial',
  );
  expect(refused(partial)).toContain('Shared with: investor@external.example');
  expect(refused(partial)).toContain('noaccount@nowhere.example');

  // Share publicly with writer access (allowed for clean docs with no chat-cleared history!).
  const pub = accepted(await request(job, 'workspace_share', { file, audience: 'anyone', role: 'writer' }));
  expect(pub.message).toContain('anyone with the link (writer)');
  expect((await drive.listPermissions(file)).some((p) => p.type === 'anyone' && p.role === 'writer')).toBe(true);

  // Effective-ACL enforcement (Codex P0): after public share, appending a private link accessible ONLY to chat members is REFUSED!
  const privateDoc = await drive.createFile({ name: 'Private Doc', mimeType: 'application/vnd.google-apps.document' });
  await drive.createPermission(privateDoc.id, { type: 'user', emailAddress: 'mira@example.com', role: 'reader' });
  const privateLink = `https://docs.google.com/document/d/${privateDoc.id}/edit`;
  const rev = String(accepted(await request(job, 'doc_read', { file })).revision);
  expect(
    refused(
      await request(job, 'doc_edit', {
        file,
        revision: rev,
        find: 'Q4 goals',
        replace: `See ${privateLink}`,
      }),
    ),
  ).toContain('anyone with the link');
});

it('blocks external/public writer sharing on files with prior chat-cleared private history even after the secret is removed', async () => {
  const hidden = await addPrivateValue({ kind: 'address', value: '123 Secret Lane', label: 'Home' });
  await getDb().run(
    'INSERT INTO gws_ea_chat_clearances(messaging_group_id,private_value_id,principal_message_id,cleared_at) VALUES(?,?,?,?)',
    'launch',
    hidden.id,
    'principal-mark',
    new Date().toISOString(),
  );

  // Create doc with chat-cleared secret -> had_chat_cleared_content is durably marked 1.
  const file = String(
    accepted(await request(job, 'doc_create', { title: 'Logistics', text: 'Meet at 123 Secret Lane' })).file,
  );
  // Remove the secret so the current text is completely clean.
  const rev = String(accepted(await request(job, 'doc_read', { file })).revision);
  accepted(
    await request(job, 'doc_edit', {
      file,
      revision: rev,
      find: '123 Secret Lane',
      replace: 'Downtown Cafe',
    }),
  );

  // External writer is refused because version history still contains the removed secret!
  expect(
    refused(
      await request(job, 'workspace_share', {
        file,
        audience: 'emails',
        emails: ['investor@external.example'],
        role: 'writer',
      }),
    ),
  ).toContain('version history');
  expect(
    refused(
      await request(job, 'workspace_share', {
        file,
        audience: 'anyone',
        role: 'writer',
      }),
    ),
  ).toContain('version history');

  // External reader on the cleaned snapshot still works.
  accepted(
    await request(job, 'workspace_share', {
      file,
      audience: 'emails',
      emails: ['investor@external.example'],
      role: 'reader',
    }),
  );
});

it('exports owned docs to bounded PDFs in /workspace/inbox/ after privacy checking, and rejects non-PDF or oversized exports', async () => {
  await addPrivateValue({ kind: 'address', value: '123 Secret Lane', label: 'Home' });
  const file = String(accepted(await request(job, 'doc_create', { title: 'Brief', text: 'Clean overview' })).file);

  const exported = accepted(await request(job, 'workspace_export_pdf', { file }, 'pdf-1'));
  expect(String(exported.path)).toMatch(/^\/workspace\/inbox\/workspace-[0-9a-f]{24}\/preview\.pdf$/u);
  const hostPath = path.join(
    sessionDir(job.agent_group_id, job.id),
    String(exported.path).replace(/^\/workspace\//u, ''),
  );
  expect(fs.readFileSync(hostPath).subarray(0, 5).toString('utf8')).toBe('%PDF-');

  // Replay returns saved result without re-exporting.
  loseAnswer(job, 'pdf-1');
  expect(accepted(await request(job, 'workspace_export_pdf', { file }, 'pdf-1'))).toEqual(exported);

  // Un-cleared private content blocks PDF staging.
  documents.set(file, { title: 'Brief', text: '123 Secret Lane', revision: 2 });
  expect(refused(await request(job, 'workspace_export_pdf', { file }, 'pdf-private'))).toContain('private address');

  // Invalid non-PDF bytes are rejected.
  documents.set(file, { title: 'Brief', text: 'Clean overview', revision: 3 });
  drive.setExportBytes(file, Buffer.from('not-a-pdf'));
  expect(refused(await request(job, 'workspace_export_pdf', { file }, 'pdf-bad'))).toContain('valid PDF');
});

it('lists, replies to, resolves, and reopens doc_comments safely with privacy checks and no duplicate replies after lost responses', async () => {
  await addPrivateValue({ kind: 'address', value: '123 Secret Lane', label: 'Home' });
  const file = String(accepted(await request(job, 'doc_create', { title: 'Spec', text: 'Draft v1' })).file);
  drive.comment(file, {
    id: 'c-1',
    content: 'Can we tighten section 2?',
    quotedFileContent: { mimeType: 'text/plain', value: 'Draft v1' },
    assigneeEmailAddress: 'hidden-assignee@example.com',
    mentionedEmailAddresses: ['hidden-mention@example.com'],
    resolved: false,
  });

  // List returns bounded safe projection without assignee/mention metadata.
  const listed = accepted(await request(job, 'doc_comments', { file, operation: 'list' }));
  expect(listed.message).toContain('[c-1]');
  expect(listed.message).toContain('Can we tighten section 2?');
  expect(JSON.stringify(listed)).not.toContain('hidden-assignee@example.com');
  expect(JSON.stringify(listed)).not.toContain('hidden-mention@example.com');

  // Private reply text is blocked.
  expect(
    refused(
      await request(job, 'doc_comments', {
        file,
        operation: 'reply',
        comment: 'c-1',
        text: 'Check 123 Secret Lane',
      }),
    ),
  ).toContain('private address');

  // Reply and resolve succeed; lost response transitions request to uncertain and never resends a duplicate reply.
  loseCommentReplyResponse = true;
  expect(
    refused(
      await request(
        job,
        'doc_comments',
        { file, operation: 'reply', comment: 'c-1', text: 'Tightened section 2.' },
        'comment-lost',
      ),
    ),
  ).toContain('unconfirmed');
  loseAnswer(job, 'comment-lost');
  expect(
    refused(
      await request(
        job,
        'doc_comments',
        { file, operation: 'reply', comment: 'c-1', text: 'Tightened section 2.' },
        'comment-lost',
      ),
    ),
  ).toContain('unconfirmed');
  expect((await drive.listComments(file))[0]?.replies).toHaveLength(1);

  accepted(await request(job, 'doc_comments', { file, operation: 'resolve', comment: 'c-1', text: 'Done!' }));
  expect((await drive.listComments(file))[0]?.resolved).toBe(true);

  // Thread with >20 replies keeps the newest 20 so lost-response recovery can still inspect reply #21.
  drive.comment(file, {
    id: 'c-many',
    content: 'Long thread',
    resolved: false,
    replies: Array.from({ length: 21 }, (_, index) => ({ id: `r-${index + 1}`, content: `Reply ${index + 1}` })),
  });
  const many = accepted(await request(job, 'doc_comments', { file, operation: 'list' }));
  expect(many.truncated).toBe(true);
  expect(many.message).toContain('1 earlier reply omitted');
  expect(many.message).toContain('Reply 21');
  expect(many.message).not.toContain('Reply 1\n');
});

it('detects direct principal private edits before mutation or PDF export and blocks external writer history leaks (H2)', async () => {
  const hidden = await addPrivateValue({ kind: 'address', value: '123 Secret Lane', label: 'Home' });
  await getDb().run(
    'INSERT INTO gws_ea_chat_clearances(messaging_group_id,private_value_id,principal_message_id,cleared_at) VALUES(?,?,?,?)',
    'launch',
    hidden.id,
    'principal-mark',
    new Date().toISOString(),
  );

  // Start with a clean doc (had_chat_cleared_content = 0).
  const file = String(accepted(await request(job, 'doc_create', { title: 'Clean Notes', text: 'Initial' })).file);
  expect(
    (
      await getDb().get<{ had_chat_cleared_content: number }>(
        'SELECT had_chat_cleared_content FROM gws_ea_job_files WHERE file_id=?',
        file,
      )
    )?.had_chat_cleared_content,
  ).toBe(0);

  // Principal types a private address straight into the doc, and the agent edits it out.
  documents.set(file, { title: 'Clean Notes', text: 'Meet at 123 Secret Lane', revision: 2 });
  const rev = String(accepted(await request(job, 'doc_read', { file })).revision);
  accepted(
    await request(job, 'doc_edit', {
      file,
      revision: rev,
      find: '123 Secret Lane',
      replace: 'Downtown Park',
    }),
  );

  // Pre-mutation check marked had_chat_cleared_content = 1, so external/public writer is refused!
  expect(
    (
      await getDb().get<{ had_chat_cleared_content: number }>(
        'SELECT had_chat_cleared_content FROM gws_ea_job_files WHERE file_id=?',
        file,
      )
    )?.had_chat_cleared_content,
  ).toBe(1);
  expect(refused(await request(job, 'workspace_share', { file, audience: 'anyone', role: 'writer' }))).toContain(
    'version history',
  );

  // Same for PDF export observing chat-cleared content typed directly by the principal.
  const file2 = String(accepted(await request(job, 'doc_create', { title: 'Spec', text: 'Initial' })).file);
  documents.set(file2, { title: 'Spec', text: '123 Secret Lane', revision: 2 });
  accepted(await request(job, 'workspace_export_pdf', { file: file2 }));
  expect(
    (
      await getDb().get<{ had_chat_cleared_content: number }>(
        'SELECT had_chat_cleared_content FROM gws_ea_job_files WHERE file_id=?',
        file2,
      )
    )?.had_chat_cleared_content,
  ).toBe(1);

  // Even when a share refuses uncleared private text typed by the principal and the user later deletes it manually,
  // recording private history on share/read still blocks subsequent external/public writer access.
  const file3 = String(accepted(await request(job, 'doc_create', { title: 'Draft', text: 'Clean' })).file);
  documents.set(file3, { title: 'Draft', text: '123 Secret Lane', revision: 2 });
  expect(refused(await request(job, 'workspace_share', { file: file3, audience: 'anyone', role: 'writer' }))).toContain(
    'private address',
  );
  documents.set(file3, { title: 'Draft', text: 'Clean again', revision: 3 });
  expect(refused(await request(job, 'workspace_share', { file: file3, audience: 'anyone', role: 'writer' }))).toContain(
    'version history',
  );

  // Same when doc_read observed the private text before manual deletion.
  const file4 = String(accepted(await request(job, 'doc_create', { title: 'Memo', text: 'Clean' })).file);
  documents.set(file4, { title: 'Memo', text: '123 Secret Lane', revision: 2 });
  accepted(await request(job, 'doc_read', { file: file4 }));
  documents.set(file4, { title: 'Memo', text: 'Clean again', revision: 3 });
  expect(refused(await request(job, 'workspace_share', { file: file4, audience: 'anyone', role: 'writer' }))).toContain(
    'version history',
  );
});

it('recovers a folder that was blocked before its initial principal grant succeeded (H3 pre-grant blocked)', async () => {
  // First create hits a 503 during initial principal grant -> folder is in grant_pending with no permission ID.
  drive.failNext('createPermission', new GoogleApiError(503, 'Temporary outage'));
  expect((await request(job, 'doc_create', { title: 'Plan', text: 'Draft' }, 'pre-grant-1')).ok).toBe(false);
  const pendingRow = await getDb().get<{ folder_id: string; state: string; principal_permission_id: string | null }>(
    "SELECT folder_id, state, principal_permission_id FROM gws_ea_job_folders WHERE agent_group_id='job'",
  );
  expect(pendingRow).toMatchObject({ state: 'grant_pending', principal_permission_id: null });

  // Stray share added before the grant succeeds -> next attempt transitions folder to blocked.
  drive.share(pendingRow!.folder_id, {
    id: 'stray-before-grant',
    type: 'user',
    role: 'reader',
    emailAddress: 'investor@external.example',
  });
  expect(refused(await request(job, 'doc_create', { title: 'Plan', text: 'Draft' }, 'pre-grant-2'))).toContain(
    'outside isolation',
  );
  expect(
    await getDb().get<{ state: string; principal_permission_id: string | null }>(
      "SELECT state, principal_permission_id FROM gws_ea_job_folders WHERE agent_group_id='job'",
    ),
  ).toEqual({ state: 'blocked', principal_permission_id: null });

  // Removing the stray share lets the folder recover cleanly and establish the principal grant!
  drive.removeAccess(pendingRow!.folder_id, 'stray-before-grant');
  accepted(await request(job, 'doc_create', { title: 'Plan', text: 'Draft' }, 'pre-grant-3'));
  const recoveredRow = await getDb().get<{ state: string; principal_permission_id: string | null }>(
    "SELECT state, principal_permission_id FROM gws_ea_job_folders WHERE agent_group_id='job'",
  );
  expect(recoveredRow?.state).toBe('ready');
  expect(recoveredRow?.principal_permission_id).toBeTruthy();
});

it('keeps an uncreated reserved folder resumable when its pinned principal email is removed and main supplies another', async () => {
  const jobsRoot = await ensureJobsRootFolder(drive, { token: async () => 'host-only-token' });
  const now = new Date().toISOString();
  await getDb().run(
    `INSERT INTO gws_ea_job_folders(agent_group_id, folder_id, parent_folder_id, state, principal_email, principal_permission_id, created_at, updated_at)
     VALUES('job', 'reserved-uncreated-1', ?, 'reserved', 'removed@example.com', NULL, ?, ?)`,
    jobsRoot,
    now,
    now,
  );

  // Removed principal email fails validation without clobbering `reserved` to `blocked`.
  expect(refused(await request(job, 'doc_create', { title: 'Plan', text: 'Draft' }))).toContain(
    'no longer in the principal profile',
  );
  expect(
    (await getDb().get<{ state: string }>("SELECT state FROM gws_ea_job_folders WHERE agent_group_id='job'"))?.state,
  ).toBe('reserved');

  // Once main supplies a valid principal_email, folder creation resumes with the saved Drive ID!
  await setChatPrincipalEmail('launch', 'principal@example.com');
  const created = accepted(await request(job, 'doc_create', { title: 'Plan', text: 'Draft' }));
  const row = await getDb().get<{ folder_id: string; state: string; principal_email: string }>(
    "SELECT folder_id, state, principal_email FROM gws_ea_job_folders WHERE agent_group_id='job'",
  );
  expect(row).toEqual({
    folder_id: 'reserved-uncreated-1',
    state: 'ready',
    principal_email: 'principal@example.com',
  });
  expect(drive.file(String(created.file))?.parents).toEqual(['reserved-uncreated-1']);
});

it('recovers refused and blocked folders live and refuses switching principal_email on chat_handoff once granted (H3)', async () => {
  await addPrincipalAddress('noaccount@example.com');
  await setChatPrincipalEmail('launch', 'noaccount@example.com');

  // Google refuses grant because account does not exist yet -> state = 'refused'.
  expect(refused(await request(job, 'doc_create', { title: 'Plan', text: 'Draft' }))).toContain(
    'Google refused sharing',
  );
  const refusedRow = await getDb().get<{ folder_id: string; state: string; principal_permission_id: string | null }>(
    "SELECT folder_id, state, principal_permission_id FROM gws_ea_job_folders WHERE agent_group_id='job'",
  );
  expect(refusedRow).toMatchObject({ state: 'refused', principal_permission_id: null });

  // Main can re-pin principal_email via chat_handoff while no grant has been established yet.
  accepted(
    await bridgeRequest(main, 'chat_handoff', {
      chat: 'launch',
      message: 'Use the verified principal email.',
      principal_email: 'principal@example.com',
    }),
  );
  accepted(await request(job, 'doc_create', { title: 'Plan', text: 'Draft' }));
  const readyRow = await getDb().get<{
    folder_id: string;
    state: string;
    principal_email: string;
    principal_permission_id: string | null;
  }>(
    "SELECT folder_id, state, principal_email, principal_permission_id FROM gws_ea_job_folders WHERE agent_group_id='job'",
  );
  expect(readyRow?.folder_id).toBe(refusedRow!.folder_id);
  expect(readyRow?.state).toBe('ready');
  expect(readyRow?.principal_email).toBe('principal@example.com');
  expect(readyRow?.principal_permission_id).toBeTruthy();

  // Once granted, chat_handoff refuses switching principal_email.
  expect(
    refused(
      await bridgeRequest(main, 'chat_handoff', {
        chat: 'launch',
        message: 'Switch email',
        principal_email: 'noaccount@example.com',
      }),
    ),
  ).toContain('cannot be switched');

  // External permission on the folder blocks the job -> removing it in Drive recovers back to ready!
  drive.share(readyRow!.folder_id, {
    id: 'stray-perm',
    type: 'user',
    role: 'reader',
    emailAddress: 'investor@external.example',
  });
  expect(refused(await request(job, 'doc_create', { title: 'Second', text: 'Draft' }))).toContain('outside isolation');
  expect(
    (await getDb().get<{ state: string }>("SELECT state FROM gws_ea_job_folders WHERE agent_group_id='job'"))?.state,
  ).toBe('blocked');

  drive.removeAccess(readyRow!.folder_id, 'stray-perm');
  accepted(await request(job, 'doc_create', { title: 'Second', text: 'Draft' }));
  expect(
    (await getDb().get<{ state: string }>("SELECT state FROM gws_ea_job_folders WHERE agent_group_id='job'"))?.state,
  ).toBe('ready');
});

it('rejects PDF export on concurrent revision change (M2) and friendly-rejects 403 exportSizeLimitExceeded (M3)', async () => {
  const file = String(accepted(await request(job, 'doc_create', { title: 'Report', text: 'Stable' })).file);

  // M2: concurrent edit between privacy check and export discards PDF without staging anything.
  mutateDocOnExport = true;
  expect(refused(await request(job, 'workspace_export_pdf', { file }, 'pdf-race'))).toContain(
    'changed while exporting to PDF',
  );
  const inboxDir = path.join(sessionDir(job.agent_group_id, job.id), 'inbox');
  expect(fs.existsSync(inboxDir) ? fs.readdirSync(inboxDir) : []).toEqual([]);

  // M2: missing revision is refused rather than exporting an unverified PDF.
  omitDocRevision = true;
  expect(refused(await request(job, 'workspace_export_pdf', { file }, 'pdf-no-rev'))).toContain('revision');
  omitDocRevision = false;

  // M3: oversized file triggers 403 exportSizeLimitExceeded -> friendly 10 MB refusal.
  drive.setExportBytes(file, Buffer.alloc(MAX_DRIVE_EXPORT_BYTES + 1, 0x25));
  expect(refused(await request(job, 'workspace_export_pdf', { file }, 'pdf-huge'))).toContain('10 MB');
});

it('releases pending comment reply row on 429 so a retry succeeds cleanly', async () => {
  const file = String(accepted(await request(job, 'doc_create', { title: 'Spec', text: 'Draft' })).file);
  drive.comment(file, { id: 'c-429', content: 'Please check', resolved: false });
  drive.failNext('createCommentReply', new GoogleApiError(429, 'Rate limit exceeded', { reason: 'rateLimitExceeded' }));

  const first = await request(
    job,
    'doc_comments',
    { file, operation: 'reply', comment: 'c-429', text: 'Checked.' },
    'comment-429',
  );
  expect(first.ok).toBe(false);
  expect(
    await getDb().get("SELECT state FROM gws_ea_job_file_requests WHERE request_id='comment-429'"),
  ).toBeUndefined();

  loseAnswer(job, 'comment-429');
  accepted(
    await request(job, 'doc_comments', { file, operation: 'reply', comment: 'c-429', text: 'Checked.' }, 'comment-429'),
  );
  expect((await drive.listComments(file))[0]?.replies).toHaveLength(1);
});

it('upgrades legacy dogfood job document tables cleanly, preserves old-fingerprint replay, and marks migrated docs as having unknown private history (H1 + M7)', async () => {
  const db = getDb();
  const now = new Date().toISOString();
  // Simulate pre-Phase-2 dogfood schema for gws-ea-chat-agents.
  await db.exec(`
    DROP TABLE gws_ea_job_file_requests;
    DROP TABLE gws_ea_job_files;
    DROP TABLE gws_ea_job_folders;
  `);
  const runMigrationUp = (migration: typeof jobDocumentsMigration): Promise<void> =>
    (migration.up as (driver: typeof db) => Promise<void>)(db);
  await runMigrationUp(jobDocumentsMigration);

  const legacyFolder = await drive.createFile({
    name: 'Documents',
    mimeType: 'application/vnd.google-apps.folder',
  });
  const legacyDoc = await drive.createFile({
    name: 'Legacy Plan',
    mimeType: 'application/vnd.google-apps.document',
    parents: [legacyFolder.id],
  });
  documents.set(legacyDoc.id, { title: 'Legacy Plan', text: 'Clean migrated doc', revision: 1 });

  // Seed legacy folder, doc, a completed create request with the old fingerprint format, and a pending edit request.
  const oldCreateFingerprint = createHash('sha256')
    .update(JSON.stringify(['Legacy Plan', 'Clean migrated doc']))
    .digest('hex');
  await db.run(
    'INSERT INTO gws_ea_job_document_folders(agent_group_id, folder_id, created_at) VALUES(?,?,?)',
    'job',
    legacyFolder.id,
    now,
  );
  await db.run(
    'INSERT INTO gws_ea_job_documents(file_id, agent_group_id, created_at) VALUES(?,?,?)',
    legacyDoc.id,
    'job',
    now,
  );
  await db.run(
    'INSERT INTO gws_ea_job_document_requests(session_id, request_id, action, fingerprint, file_id, revision_id, result_json, created_at) VALUES(?,?,?,?,?,?,?,?)',
    job.id,
    'legacy-create-1',
    'create',
    oldCreateFingerprint,
    legacyDoc.id,
    null,
    JSON.stringify({
      file: legacyDoc.id,
      url: `https://docs.google.com/document/d/${legacyDoc.id}/edit`,
      message: 'Created.',
    }),
    now,
  );
  await db.run(
    'INSERT INTO gws_ea_job_document_requests(session_id, request_id, action, fingerprint, file_id, revision_id, result_json, created_at) VALUES(?,?,?,?,?,?,?,?)',
    job.id,
    'legacy-pending-1',
    'edit',
    'pending-fp',
    legacyDoc.id,
    'r1',
    null,
    now,
  );

  // Run Phase 2 migration.
  await runMigrationUp(jobFilesMigration);

  expect(
    await db.get<{ state: string; folder_id: string }>(
      "SELECT state, folder_id FROM gws_ea_job_folders WHERE agent_group_id='job'",
    ),
  ).toEqual({ state: 'legacy', folder_id: legacyFolder.id });
  expect(
    await db.get<{ kind: string; had_chat_cleared_content: number }>(
      'SELECT kind, had_chat_cleared_content FROM gws_ea_job_files WHERE file_id=?',
      legacyDoc.id,
    ),
  ).toEqual({ kind: 'doc', had_chat_cleared_content: 1 });
  expect(
    await db.get<{ state: string }>("SELECT state FROM gws_ea_job_file_requests WHERE request_id='legacy-pending-1'"),
  ).toEqual({ state: 'pending' });

  // Replay of old plain create succeeds by matching the preserved fingerprint without making a duplicate.
  const replayed = accepted(
    await request(job, 'doc_create', { title: 'Legacy Plan', text: 'Clean migrated doc' }, 'legacy-create-1'),
  );
  expect(replayed.file).toBe(legacyDoc.id);
  expect(documents.size).toBe(1);

  // H1: migrated doc with unknown history cannot be shared publicly as writer.
  expect(
    refused(await request(job, 'workspace_share', { file: legacyDoc.id, audience: 'anyone', role: 'writer' })),
  ).toContain('version history');

  // Direct file placed inside a legacy job folder is readable even when some chat members lack emails!
  await refreshChatRoster('launch', [...members, { key: 'whatsapp:44', isPrincipal: false }]);
  const legacyDroppedId = drive.shareWithAssistant({
    name: 'Dropped In Legacy Folder',
    owner: 'principal@example.com',
    role: 'writer',
    mimeType: 'application/vnd.google-apps.document',
    parents: [legacyFolder.id],
  });
  documents.set(legacyDroppedId, { title: 'Dropped In Legacy Folder', text: 'Legacy folder doc', revision: 1 });
  expect(accepted(await request(job, 'doc_read', { file: legacyDroppedId })).text).toBe('Legacy folder doc\n');
});

it('grants folder-scoped access to direct folder files and Drive shortcuts, supports workspace_link_file for external files, revokes on shortcut removal, and preserves cross-job and principal isolation', async () => {
  // Add a chat member with NO email on file (the exact real-world group chat case) — must NOT block job-folder reads!
  await refreshChatRoster('launch', [...members, { key: 'whatsapp:33', isPrincipal: false }]);

  // Create one owned doc so the isolated job folder exists.
  const ownedDoc = accepted(await request(job, 'doc_create', { title: 'Owned Doc', text: 'Owned text' }));
  const folderRow = await getJobFolderRow('job');
  expect(folderRow?.state).toBe('ready');

  // 1. Direct file placed in the job folder by the principal (NOT in gws_ea_job_files)
  const principalFolderDocId = drive.shareWithAssistant({
    name: 'Principal Brief',
    owner: 'principal@example.com',
    role: 'writer',
    mimeType: 'application/vnd.google-apps.document',
    parents: [folderRow!.folder_id],
  });
  documents.set(principalFolderDocId, { title: 'Principal Brief', text: 'Folder handoff notes', revision: 1 });

  // Readable and editable WITHOUT requiring the missing member's email!
  const readFolderDoc = accepted(await request(job, 'doc_read', { file: principalFolderDocId }));
  expect(readFolderDoc.text).toBe('Folder handoff notes\n');
  accepted(
    await request(job, 'doc_edit', {
      file: principalFolderDocId,
      revision: String(readFolderDoc.revision),
      find: 'handoff',
      replace: 'updated',
    }),
  );
  expect(documents.get(principalFolderDocId)?.text).toBe('Folder updated notes');
  // Pre-existing revision history is unknown on folder-placed files -> external writer share stays refused!
  expect(
    refused(await request(job, 'workspace_share', { file: principalFolderDocId, audience: 'anyone', role: 'writer' })),
  ).toContain('version history');

  // 2. External third-party file shared with the assistant (NOT owned by principal or assistant)
  drive.addAccount('vendor@external.example');
  const vendorDocId = drive.shareWithAssistant({
    name: 'Vendor Proposal',
    owner: 'vendor@external.example',
    role: 'writer',
    mimeType: 'application/vnd.google-apps.document',
  });
  documents.set(vendorDocId, { title: 'Vendor Proposal', text: 'Initial vendor draft', revision: 1 });

  // Cannot read before linking into the job folder
  expect(refused(await request(job, 'doc_read', { file: vendorDocId }))).toContain('workspace_link_file');

  // Job agent links external file into its folder via workspace_link_file (idempotent on replay)
  const linked = accepted(await request(job, 'workspace_link_file', { file: vendorDocId }));
  expect(linked).toMatchObject({ file: vendorDocId, kind: 'doc', source: 'shortcut', already_linked: false });
  const shortcutId = String(linked.shortcut_id);
  const linkedAgain = accepted(await request(job, 'workspace_link_file', { file: vendorDocId }));
  expect(linkedAgain).toMatchObject({ file: vendorDocId, shortcut_id: shortcutId, already_linked: true });

  // Appears in workspace_list alongside owned and direct folder files
  const listed = accepted(await request(job, 'workspace_list', {}));
  expect(listed.files).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ file: ownedDoc.file, source: 'owned' }),
      expect.objectContaining({ file: principalFolderDocId, source: 'folder' }),
      expect.objectContaining({ file: vendorDocId, source: 'shortcut', shortcut_id: shortcutId }),
    ]),
  );

  // Readable and editable via either target ID or shortcut ID
  const readByTarget = accepted(await request(job, 'doc_read', { file: vendorDocId }));
  expect(readByTarget.text).toBe('Initial vendor draft\n');
  const readByShortcut = accepted(await request(job, 'doc_read', { file: shortcutId }));
  expect(readByShortcut.file).toBe(vendorDocId);
  expect(readByShortcut.text).toBe('Initial vendor draft\n');

  // Deleting/trashing the shortcut in Drive revokes access immediately!
  drive.trash(shortcutId);
  expect(refused(await request(job, 'doc_read', { file: vendorDocId }))).toContain("not in this job's folder");
  expect(refused(await request(job, 'doc_read', { file: shortcutId }))).toContain("not in this job's folder");

  // 3. Principal-owned and assistant-owned outside files CANNOT be read or linked by the job agent
  const assistantPrivate = await drive.createFile({
    name: 'Assistant Internal',
    mimeType: 'application/vnd.google-apps.document',
  });
  documents.set(assistantPrivate.id, { title: 'Assistant Internal', text: 'Internal', revision: 1 });
  expect(refused(await request(job, 'doc_read', { file: assistantPrivate.id }))).toContain("not in this job's folder");
  expect(refused(await request(job, 'workspace_link_file', { file: assistantPrivate.id }))).toContain(
    'owned by the principal or assistant',
  );

  const principalOutsideId = drive.shareWithAssistant({
    name: 'Personal Taxes',
    owner: 'principal@example.com',
    role: 'reader',
    mimeType: 'application/vnd.google-apps.document',
  });
  documents.set(principalOutsideId, { title: 'Personal Taxes', text: 'Private return', revision: 1 });
  expect(refused(await request(job, 'doc_read', { file: principalOutsideId }))).toContain("not in this job's folder");
  expect(refused(await request(job, 'workspace_link_file', { file: principalOutsideId }))).toContain(
    'owned by the principal or assistant',
  );

  // Once the principal or main adds a shortcut to that file in the job folder, it becomes readable immediately!
  drive.addShortcut({
    name: 'Shared Brief Shortcut',
    targetId: principalOutsideId,
    folderId: folderRow!.folder_id,
    owner: 'principal@example.com',
  });
  expect(accepted(await request(job, 'doc_read', { file: principalOutsideId })).text).toBe('Private return\n');

  // 4. Non-Workspace files (folders) cannot be linked
  const outsideFolder = await drive.createFile({ name: 'Random Folder', mimeType: FOLDER_MIME_TYPE });
  expect(refused(await request(job, 'workspace_link_file', { file: outsideFolder.id }))).toContain(
    'Only Google Docs, Sheets, Slides, and Forms',
  );

  // 5. Another job's file is ALWAYS blocked — even if a shortcut to it sits in this job's folder!
  const now = new Date().toISOString();
  await createAgentGroup({
    id: 'other-job',
    name: 'Other Job',
    folder: 'other-job',
    agent_provider: null,
    created_at: now,
  });
  await createMessagingGroup({
    id: 'other-chat',
    channel_type: 'whatsapp',
    instance: 'whatsapp',
    platform_id: 'other@g.us',
    name: 'Other',
    is_group: 1,
    unknown_sender_policy: 'public',
    created_at: now,
  });
  await getDb().run(
    "INSERT INTO gws_ea_chats(messaging_group_id,state,serving_agent_group_id,principal_present,created_at,updated_at) VALUES('other-chat','job','other-job',1,?,?)",
    now,
    now,
  );
  await getDb().run(
    "INSERT INTO gws_ea_job_agents(agent_group_id,messaging_group_id,state,created_at,updated_at) VALUES('other-job','other-chat','active',?,?)",
    now,
    now,
  );
  const otherJobDocId = drive.shareWithAssistant({
    name: 'Other Job Secret',
    owner: 'vendor@external.example',
    role: 'writer',
    mimeType: 'application/vnd.google-apps.document',
  });
  await getDb().run(
    "INSERT INTO gws_ea_job_files(file_id,agent_group_id,kind,title,had_chat_cleared_content,created_at) VALUES(?,'other-job','doc','Other Job Secret',0,?)",
    otherJobDocId,
    now,
  );
  const crossJobShortcut = drive.addShortcut({
    name: 'Sneaky Shortcut',
    targetId: otherJobDocId,
    folderId: folderRow!.folder_id,
  });
  expect(refused(await request(job, 'doc_read', { file: otherJobDocId }))).toContain('belongs to another job');
  expect(refused(await request(job, 'doc_read', { file: crossJobShortcut }))).toContain('belongs to another job');
  expect(refused(await request(job, 'workspace_link_file', { file: otherJobDocId }))).toContain(
    'belongs to another job',
  );
  const listAfter = accepted(await request(job, 'workspace_list', {}));
  expect((listAfter.files as Array<{ file: string }>).some((f) => f.file === otherJobDocId)).toBe(false);
});

it('grants named Form responders view=published reader access with responderUrl and blocks Form collaborator roles (Codex P0 #5)', async () => {
  const formFile = await drive.createFile({
    name: 'RSVP Form',
    mimeType: 'application/vnd.google-apps.form',
  });
  const now = new Date().toISOString();
  await getDb().run(
    "INSERT INTO gws_ea_job_files(file_id,agent_group_id,kind,title,had_chat_cleared_content,created_at) VALUES(?,'job','form','RSVP Form',0,?)",
    formFile.id,
    now,
  );
  registerFilePrivacyReader('form', async () => ({
    texts: ['RSVP Form', 'Will you attend?'],
    revision: 'f1',
    responderUrl: `https://docs.google.com/forms/d/e/${formFile.id}/viewform`,
  }));

  // Collaborator roles (writer/commenter) are refused on Forms so respondent submissions stay protected.
  expect(
    refused(
      await request(job, 'workspace_share', {
        file: formFile.id,
        audience: 'emails',
        emails: ['investor@external.example'],
        role: 'writer',
      }),
    ),
  ).toContain('responder access (reader only)');

  // Named email responder share uses view='published' and returns responderUrl.
  const shared = accepted(
    await request(job, 'workspace_share', {
      file: formFile.id,
      audience: 'emails',
      emails: ['investor@external.example'],
      role: 'reader',
    }),
  );
  expect(shared.url).toBe(`https://docs.google.com/forms/d/e/${formFile.id}/viewform`);
  expect(
    (await drive.listPermissions(formFile.id)).some(
      (p) =>
        p.type === 'user' &&
        p.emailAddress === 'investor@external.example' &&
        p.role === 'reader' &&
        p.view === 'published',
    ),
  ).toBe(true);
});

it('tracks PDF and thumbnail counts independently while enforcing one shared cumulative byte quota', async () => {
  const now = new Date().toISOString();
  for (let i = 0; i < 10; i += 1) {
    await getDb().run(
      `INSERT INTO gws_ea_job_file_requests(session_id,request_id,action,state,fingerprint,file_id,result_json,created_at)
       VALUES(?,?,'export_pdf','done',?,?,?,?)`,
      job.id,
      `thumb-${i}`,
      `fp-thumb-${i}`,
      'deck-1',
      JSON.stringify({ file: 'deck-1', slide_id: `s-${i}`, bytes: 1024 }),
      now,
    );
  }
  // 10 thumbnails do NOT exhaust the 10-PDF count limit.
  await expect(
    checkWorkspaceExportQuota(job, { kind: 'pdf', maxCount: 10, maxTotalBytes: 50_000, label: 'PDF exports' }),
  ).resolves.toBeUndefined();
  // But shared cumulative bytes across thumbnails + incoming PDF still enforce the byte cap!
  await expect(
    checkWorkspaceExportQuota(job, {
      kind: 'pdf',
      incomingBytes: 45_000,
      maxCount: 10,
      maxTotalBytes: 50_000,
      label: 'PDF exports',
    }),
  ).rejects.toThrow(/cumulative PDF exports size limit/u);
});
