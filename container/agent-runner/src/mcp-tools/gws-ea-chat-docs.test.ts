import { afterEach, beforeEach, expect, it } from 'bun:test';
import Ajv from 'ajv';
import { getUndeliveredMessages } from '../db/messages-out.js';
import { closeSessionDb, getInboundDb, initTestSessionDb } from '../mailbox/sqlite/connection.js';
import {
  docCreate,
  docRead,
  docEdit,
  docWrite,
  docTab,
  docComments,
  workspaceList,
  workspaceLinkFile,
  workspaceShare,
  workspaceExportPdf,
} from './gws-ea-chat-docs.js';
import type { McpToolDefinition } from './types.js';

beforeEach(() => initTestSessionDb());
afterEach(() => closeSessionDb());
it.each<[McpToolDefinition, Record<string, unknown>, string]>([
  [docCreate, { title: 'Trip itinerary', text: '# Day one', format: 'markdown' }, 'doc_create'],
  [docRead, { file: 'document-1' }, 'doc_read'],
  [docEdit, { file: 'document-1', revision: 'r1', find: 'Day one', replace: 'Day two', tab: 't.0' }, 'doc_edit'],
  [
    docWrite,
    {
      file: 'document-1',
      revision: 'r1',
      mode: 'replace',
      markdown: '# Plan\n\n| A | B |\n| - | - |\n| 1 | 2 |',
      tab: 't.0',
    },
    'doc_write',
  ],
  [docTab, { file: 'document-1', revision: 'r1', operation: 'add', title: 'Budget' }, 'doc_tab'],
  [docComments, { file: 'document-1', operation: 'list' }, 'doc_comments'],
  [workspaceList, { limit: 20 }, 'workspace_list'],
  [workspaceLinkFile, { file: 'document-1' }, 'workspace_link_file'],
  [workspaceShare, { file: 'document-1', audience: 'chat', role: 'reader' }, 'workspace_share'],
  [workspaceExportPdf, { file: 'document-1' }, 'workspace_export_pdf'],
])('sends %s to its host action without credentials or unexpected fields', async (tool, fields, action) => {
  const validate = new Ajv().compile(tool.tool.inputSchema);
  expect(validate(fields)).toBe(true);
  expect(validate({ ...fields, token: 'forged' })).toBe(false);
  expect(validate({ ...fields, chat: 'foreign' })).toBe(false);
  expect((await tool.handler({ ...fields, chat: 'foreign', token: 'forged' })).isError).toBe(true);
  expect(getUndeliveredMessages()).toHaveLength(0);
  const waiting = tool.handler(fields);
  while (getUndeliveredMessages().length === 0) await Bun.sleep(1);
  const row = getUndeliveredMessages()[0];
  expect(JSON.parse(row.content)).toEqual({ ...fields, action, requestId: row.id });
  getInboundDb()
    .prepare('INSERT INTO messages_in(id,kind,timestamp,content,trigger) VALUES(?,?,?,?,0)')
    .run(
      `action-resp-${row.id}`,
      'system',
      new Date().toISOString(),
      JSON.stringify({
        type: 'action_response',
        requestId: row.id,
        frame: { id: row.id, ok: true, data: { message: 'Done.' } },
      }),
    );
  expect(await waiting).toMatchObject({ content: [{ type: 'text', text: 'Done.' }] });
});
it('requires the revision observed by doc_read for edit, write, and tab operations', () => {
  const edit = new Ajv().compile(docEdit.tool.inputSchema);
  expect(edit({ file: 'document-1', find: 'Day one', replace: 'Day two' })).toBe(false);
  expect(edit({ file: 'document-1', revision: '', find: 'Day one', replace: 'Day two' })).toBe(false);
  expect(edit({ file: 'document-1', revision: 'r1', find: 'Day one', replace: 'Day two' })).toBe(true);

  const write = new Ajv().compile(docWrite.tool.inputSchema);
  expect(write({ file: 'document-1', mode: 'replace', markdown: '# Hi' })).toBe(false);
  expect(write({ file: 'document-1', revision: 'r1', markdown: '# Hi' })).toBe(false);
  expect(write({ file: 'document-1', revision: 'r1', mode: 'replace', markdown: '# Hi' })).toBe(true);
  expect(write({ file: 'document-1', revision: 'r1', mode: 'append', markdown: '- item', tab: 't.0' })).toBe(true);

  const tab = new Ajv().compile(docTab.tool.inputSchema);
  expect(tab({ file: 'document-1', revision: 'r1', operation: 'add', title: 'Notes' })).toBe(true);
  expect(tab({ file: 'document-1', revision: 'r1', operation: 'add', title: 'Notes', tab: 't.0' })).toBe(false);
  expect(tab({ file: 'document-1', revision: 'r1', operation: 'rename', tab: 't.0', title: 'Plan' })).toBe(true);
  expect(tab({ file: 'document-1', revision: 'r1', operation: 'rename', tab: 't.0' })).toBe(false);
  expect(tab({ file: 'document-1', revision: 'r1', operation: 'delete', tab: 't.1' })).toBe(true);
  expect(tab({ file: 'document-1', revision: 'r1', operation: 'delete', tab: 't.1', title: 'Nope' })).toBe(false);
});
it('validates doc_comments and workspace_share schemas strictly without offering raw html format or owner role', () => {
  const create = new Ajv().compile(docCreate.tool.inputSchema);
  expect(create({ title: 'Plan', text: '# Plan', format: 'markdown' })).toBe(true);
  expect(create({ title: 'Plan', text: '<h1>Plan</h1>', format: 'html' })).toBe(false);

  const comments = new Ajv().compile(docComments.tool.inputSchema);
  expect(comments({ file: 'document-1', operation: 'list', include_resolved: true, limit: 10 })).toBe(true);
  expect(comments({ file: 'document-1', operation: 'list', comment: 'c1' })).toBe(false);
  expect(comments({ file: 'document-1', operation: 'reply', comment: 'c1', text: 'Done!' })).toBe(true);
  expect(comments({ file: 'document-1', operation: 'reply', comment: 'c1' })).toBe(false);
  expect(comments({ file: 'document-1', operation: 'resolve', comment: 'c1' })).toBe(true);
  expect(comments({ file: 'document-1', operation: 'reopen', comment: 'c1', text: 'Reopening' })).toBe(true);

  const share = new Ajv().compile(workspaceShare.tool.inputSchema);
  expect(share({ file: 'document-1' })).toBe(true);
  expect(share({ file: 'document-1', audience: 'chat', role: 'commenter' })).toBe(true);
  expect(share({ file: 'document-1', audience: 'emails', emails: ['vendor@example.com'], role: 'writer' })).toBe(true);
  expect(share({ file: 'document-1', audience: 'emails' })).toBe(false);
  expect(share({ file: 'document-1', audience: 'anyone', role: 'writer' })).toBe(true);
  expect(share({ file: 'document-1', audience: 'anyone', emails: ['a@b.com'] })).toBe(false);
  expect(share({ file: 'document-1', role: 'owner' })).toBe(false);
});
