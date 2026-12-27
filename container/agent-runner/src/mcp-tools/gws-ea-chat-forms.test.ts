import { afterEach, beforeEach, expect, it } from 'bun:test';
import Ajv from 'ajv';
import { getUndeliveredMessages } from '../db/messages-out.js';
import { closeSessionDb, getInboundDb, initTestSessionDb } from '../mailbox/sqlite/connection.js';
import { formCreate, formEdit, formPublish, formRead, formResponses } from './gws-ea-chat-forms.js';
import type { McpToolDefinition } from './types.js';

beforeEach(() => initTestSessionDb());
afterEach(() => closeSessionDb());

it.each<[McpToolDefinition, Record<string, unknown>, string]>([
  [
    formCreate,
    { title: 'Offsite RSVP', description: 'Confirm attendance', document_title: 'RSVP 2026' },
    'form_create',
  ],
  [formRead, { file: 'form-1' }, 'form_read'],
  [
    formEdit,
    {
      file: 'form-1',
      revision: 'rev-1',
      operations: [
        {
          op: 'add_question',
          index: 0,
          title: 'Dietary preference',
          kind: 'radio',
          options: ['Veg', 'Fish'],
          include_other: true,
        },
        { op: 'add_section', index: 1, title: 'Travel' },
      ],
    },
    'form_edit',
  ],
  [
    formPublish,
    { file: 'form-1', is_published: true, is_accepting_responses: true, public_responders: true },
    'form_publish',
  ],
  [formResponses, { file: 'form-1', max_responses: 25, page_token: 'tok-2' }, 'form_responses'],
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

it('strictly validates form_edit revision, bounded operations, all 8 question kinds, and rejects media URLs', async () => {
  const edit = new Ajv().compile(formEdit.tool.inputSchema);

  expect(edit({ file: 'form-1', operations: [{ op: 'delete_item', index: 0 }] })).toBe(false);
  expect(edit({ file: 'form-1', revision: '', operations: [{ op: 'delete_item', index: 0 }] })).toBe(false);
  expect(edit({ file: 'form-1', revision: 'r1', operations: [] })).toBe(false);
  expect(
    edit({
      file: 'form-1',
      revision: 'r1',
      operations: Array.from({ length: 31 }, (_, i) => ({ op: 'delete_item', index: i })),
    }),
  ).toBe(false);

  // All 6 operation types + all 8 question kinds pass
  expect(
    edit({
      file: 'form-1',
      revision: 'r1',
      operations: [
        { op: 'update_info', title: 'New Title', description: 'Updated desc' },
        { op: 'add_question', index: 0, title: 'Name', kind: 'text', required: true },
        { op: 'add_question', index: 1, title: 'Bio', kind: 'paragraph' },
        {
          op: 'add_question',
          index: 2,
          title: 'Meal',
          kind: 'radio',
          options: ['Veg', 'Fish'],
          include_other: true,
          shuffle: true,
        },
        { op: 'add_question', index: 3, title: 'Days', kind: 'checkbox', options: ['Mon', 'Tue'] },
        { op: 'add_question', index: 4, title: 'Size', kind: 'dropdown', options: ['S', 'M', 'L'] },
        {
          op: 'add_question',
          index: 5,
          title: 'Rating',
          kind: 'scale',
          low: 1,
          high: 5,
          low_label: 'Low',
          high_label: 'High',
        },
        { op: 'add_question', index: 6, title: 'Arrival', kind: 'date', include_time: true, include_year: true },
        { op: 'add_question', index: 7, title: 'Duration', kind: 'time', include_duration: true },
        { op: 'add_section', index: 8, title: 'Part 2', description: 'More details' },
        { op: 'update_item', index: 0, item_id: 'item-0', title: 'Full Name', required: false },
        { op: 'move_item', from_index: 1, to_index: 0 },
        { op: 'delete_item', index: 2 },
      ],
    }),
  ).toBe(true);

  // Rejects media / image / video URL fields and unknown ops
  expect(
    edit({
      file: 'form-1',
      revision: 'r1',
      operations: [
        { op: 'add_question', index: 0, title: 'Q', kind: 'text', image: { sourceUri: 'https://evil.example/a.png' } },
      ],
    }),
  ).toBe(false);
  expect(
    edit({
      file: 'form-1',
      revision: 'r1',
      operations: [{ op: 'add_image', index: 0, url: 'https://evil.example/a.png' }],
    }),
  ).toBe(false);
  expect(edit({ file: 'form-1', revision: 'r1', operations: [{ op: 'update_info' }] })).toBe(false);
  expect(edit({ file: 'form-1', revision: 'r1', operations: [{ op: 'update_item', index: 0, title: 'No ID' }] })).toBe(
    false,
  );

  // Handler rejects invalid operations before sending to outbox
  expect((await formEdit.handler({ file: 'form-1', revision: 'r1', operations: [] })).isError).toBe(true);
  expect(getUndeliveredMessages()).toHaveLength(0);
});

it('rejects impossible form_publish states and out-of-range form_responses limits', async () => {
  const publish = new Ajv().compile(formPublish.tool.inputSchema);
  expect(publish({ file: 'form-1', is_published: true, is_accepting_responses: true })).toBe(true);
  expect(publish({ file: 'form-1', is_published: true, is_accepting_responses: false })).toBe(true);
  expect(publish({ file: 'form-1', is_published: false, is_accepting_responses: false })).toBe(true);
  expect(publish({ file: 'form-1', is_published: false, is_accepting_responses: true })).toBe(false);
  expect(publish({ file: 'form-1', is_published: false, is_accepting_responses: false, public_responders: true })).toBe(
    false,
  );

  expect(
    (await formPublish.handler({ file: 'form-1', is_published: false, is_accepting_responses: true })).isError,
  ).toBe(true);
  expect(
    (
      await formPublish.handler({
        file: 'form-1',
        is_published: false,
        is_accepting_responses: false,
        public_responders: true,
      })
    ).isError,
  ).toBe(true);
  expect(getUndeliveredMessages()).toHaveLength(0);

  const responses = new Ajv().compile(formResponses.tool.inputSchema);
  expect(responses({ file: 'form-1' })).toBe(true);
  expect(responses({ file: 'form-1', max_responses: 200 })).toBe(true);
  expect(responses({ file: 'form-1', max_responses: 0 })).toBe(false);
  expect(responses({ file: 'form-1', max_responses: 201 })).toBe(false);
  expect(responses({ file: 'form-1', page_token: '' })).toBe(false);
});
