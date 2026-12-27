import { afterEach, beforeEach, expect, it } from 'bun:test';
import Ajv from 'ajv';
import { getUndeliveredMessages } from '../db/messages-out.js';
import { closeSessionDb, getInboundDb, initTestSessionDb } from '../mailbox/sqlite/connection.js';
import { slidesCreate, slidesEdit, slidesRead, slidesThumbnail } from './gws-ea-chat-slides.js';
import type { McpToolDefinition } from './types.js';

beforeEach(() => initTestSessionDb());
afterEach(() => closeSessionDb());

it.each<[McpToolDefinition, Record<string, unknown>, string]>([
  [
    slidesCreate,
    { title: 'Board Update', template_file: 'tmpl-1', replacements: { '{{quarter}}': 'Q4' } },
    'slides_create',
  ],
  [slidesRead, { file: 'pres-1' }, 'slides_read'],
  [
    slidesEdit,
    {
      file: 'pres-1',
      revision: 'rev-1',
      operations: [
        { op: 'replace_all_text', find: '{{client}}', replace: 'Acme', match_case: true, slide_ids: ['s1'] },
        { op: 'duplicate_slide', slide_id: 's1', insertion_index: 1 },
        { op: 'create_slide', insertion_index: 2, layout: 'TITLE_AND_BODY' },
        { op: 'delete_slide', slide_id: 's2' },
        { op: 'reorder_slides', slide_ids: ['s1'], insertion_index: 0 },
        { op: 'replace_element_text', object_id: 'shape-1', text: 'Updated title' },
        { op: 'replace_table_cell_text', table_id: 'table-1', row: 0, column: 1, text: '$12M' },
        { op: 'replace_notes_text', slide_id: 's1', text: 'Mention timeline.' },
      ],
    },
    'slides_edit',
  ],
  [slidesThumbnail, { file: 'pres-1', slide_id: 's1', size: 'LARGE' }, 'slides_thumbnail'],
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

it('validates slides_create and slides_thumbnail inputs strictly', async () => {
  const createSchema = new Ajv().compile(slidesCreate.tool.inputSchema);
  expect(createSchema({ title: 'Blank Deck' })).toBe(true);
  expect(createSchema({ title: '' })).toBe(false);
  expect(createSchema({ title: 'Deck', template_file: 'tmpl-1', replacements: { '{{a}}': '1' } })).toBe(true);
  expect(createSchema({ title: 'Deck', template_file: 'tmpl-1', replacements: { '{{a}}': 123 } })).toBe(false);

  // replacements without template_file is rejected before sending.
  const withoutTemplate = await slidesCreate.handler({ title: 'Blank', replacements: { '{{a}}': 'b' } });
  expect(withoutTemplate.isError).toBe(true);
  expect(getUndeliveredMessages()).toHaveLength(0);

  const thumbSchema = new Ajv().compile(slidesThumbnail.tool.inputSchema);
  expect(thumbSchema({ file: 'pres-1', slide_id: 's1' })).toBe(true);
  expect(thumbSchema({ file: 'pres-1', slide_id: 's1', size: 'SMALL' })).toBe(true);
  expect(thumbSchema({ file: 'pres-1', slide_id: 's1', size: 'HUGE' })).toBe(false);
  expect((await slidesThumbnail.handler({ file: 'pres-1', slide_id: 's1', size: 'HUGE' })).isError).toBe(true);
  expect(getUndeliveredMessages()).toHaveLength(0);
});

it('requires revision and bounded valid operations on slides_edit and never allows image ops', async () => {
  const editSchema = new Ajv().compile(slidesEdit.tool.inputSchema);
  expect(editSchema({ file: 'pres-1', operations: [{ op: 'create_slide' }] })).toBe(false);
  expect(editSchema({ file: 'pres-1', revision: '', operations: [{ op: 'create_slide' }] })).toBe(false);
  expect(editSchema({ file: 'pres-1', revision: 'r1', operations: [] })).toBe(false);
  expect(
    editSchema({
      file: 'pres-1',
      revision: 'r1',
      operations: Array.from({ length: 31 }, () => ({ op: 'create_slide' })),
    }),
  ).toBe(false);
  expect(
    editSchema({
      file: 'pres-1',
      revision: 'r1',
      operations: [{ op: 'create_image', url: 'https://evil.example/a.png' }],
    }),
  ).toBe(false);
  expect(
    editSchema({
      file: 'pres-1',
      revision: 'r1',
      operations: [{ op: 'delete_slide', slide_id: 's1', extra: true }],
    }),
  ).toBe(false);
  expect(
    editSchema({
      file: 'pres-1',
      revision: 'r1',
      operations: [{ op: 'replace_table_cell_text', table_id: 't1', row: -1, column: 0, text: 'x' }],
    }),
  ).toBe(false);

  const badOp = await slidesEdit.handler({
    file: 'pres-1',
    revision: 'r1',
    operations: [{ op: 'create_image', url: 'https://evil.example/a.png' }],
  });
  expect(badOp.isError).toBe(true);
  expect(getUndeliveredMessages()).toHaveLength(0);

  // Schema documents current-order & pre-move insertion_index semantics for reorder_slides.
  const opsItems = (
    slidesEdit.tool.inputSchema.properties as {
      operations: { items: { oneOf: Array<{ properties: Record<string, { const?: string; description?: string }> }> } };
    }
  ).operations.items.oneOf;
  const reorderSchema = opsItems.find((variant) => variant.properties.op?.const === 'reorder_slides');
  expect(reorderSchema?.properties.slide_ids?.description).toContain('current presentation order');
  expect(reorderSchema?.properties.insertion_index?.description).toContain('before the move');
});
