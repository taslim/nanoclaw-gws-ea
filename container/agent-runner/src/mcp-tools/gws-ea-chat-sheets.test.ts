import { afterEach, beforeEach, expect, it } from 'bun:test';
import Ajv from 'ajv';
import { getUndeliveredMessages } from '../db/messages-out.js';
import { closeSessionDb, getInboundDb, initTestSessionDb } from '../mailbox/sqlite/connection.js';
import { sheetCreate, sheetFormat, sheetRead, sheetTab, sheetWrite } from './gws-ea-chat-sheets.js';
import type { McpToolDefinition } from './types.js';

beforeEach(() => initTestSessionDb());
afterEach(() => closeSessionDb());

it.each<[McpToolDefinition, Record<string, unknown>, string]>([
  [
    sheetCreate,
    {
      title: 'Q4 Budget',
      sheets: ['Summary', 'Line Items'],
      headers: ['Item', 'Amount'],
      rows: [['Venue', 1200]],
      polish: true,
    },
    'sheet_create',
  ],
  [sheetRead, { file: 'sheet-1', range: 'Summary!A1:D20', include_formulas: true, max_rows: 50 }, 'sheet_read'],
  [
    sheetWrite,
    {
      file: 'sheet-1',
      range: 'Summary!A2:B3',
      rows: [
        ['Catering', 800],
        ['Total', '=SUM(B2:B2)'],
      ],
      mode: 'append',
      input: 'USER_ENTERED',
    },
    'sheet_write',
  ],
  [
    sheetFormat,
    {
      file: 'sheet-1',
      sheet: 'Summary',
      operations: [
        { op: 'freeze', rows: 1 },
        { op: 'auto_resize', start_col: 0, end_col: 4 },
        {
          op: 'header_style',
          row: 0,
          start_col: 0,
          end_col: 4,
          bold: true,
          background_hex: '#111827',
          foreground_hex: '#FFFFFF',
        },
        { op: 'number_format', range: 'B2:B20', type: 'CURRENCY', pattern: '$#,##0.00' },
        { op: 'banding', range: 'A1:D20', header_hex: '#F3F4F6', first_hex: '#FFFFFF', second_hex: '#F9FAFB' },
        { op: 'dropdown', range: 'C2:C20', values: ['Open', 'Done'], strict: true },
        {
          op: 'conditional_format',
          range: 'B2:B20',
          rule: { type: 'NUMBER_GREATER', value: 1000 },
          background_hex: '#FEE2E2',
          bold: true,
        },
      ],
    },
    'sheet_format',
  ],
  [sheetTab, { file: 'sheet-1', operation: 'add', title: 'Archive', index: 2 }, 'sheet_tab'],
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

it('validates sheet_create, sheet_read, and sheet_write schemas and rejects malformed inputs', async () => {
  const ajv = new Ajv();
  const create = ajv.compile(sheetCreate.tool.inputSchema);
  expect(create({ title: 'Budget' })).toBe(true);
  expect(create({ title: '' })).toBe(false);
  expect(create({ title: 'Budget', headers: [] })).toBe(false);
  expect(create({ title: 'Budget', sheets: [] })).toBe(false);
  expect((await sheetCreate.handler({ title: 'Budget', polish: true })).isError).toBe(true);

  const read = ajv.compile(sheetRead.tool.inputSchema);
  expect(read({ file: 'sheet-1' })).toBe(true);
  expect(read({ file: 'sheet-1', max_rows: 500 })).toBe(true);
  expect(read({ file: 'sheet-1', max_rows: 501 })).toBe(false);
  expect(read({ file: 'sheet-1', max_rows: 0 })).toBe(false);

  const write = ajv.compile(sheetWrite.tool.inputSchema);
  expect(write({ file: 'sheet-1', range: 'A1:B1', rows: [['a', 1]], mode: 'update', input: 'RAW' })).toBe(true);
  expect(write({ file: 'sheet-1', range: 'A1:B1', rows: [] })).toBe(false);
  expect(write({ file: 'sheet-1', range: 'A1:B1', rows: [[{ nested: true }]] })).toBe(false);
  expect(write({ file: 'sheet-1', range: 'A1:B1', rows: [['a']], mode: 'replace' })).toBe(false);
  expect((await sheetWrite.handler({ file: 'sheet-1', range: 'A1:B1', rows: [] })).isError).toBe(true);
});

it('validates sheet_format operations and sheet_tab discriminated union strictly', async () => {
  const ajv = new Ajv();
  const format = ajv.compile(sheetFormat.tool.inputSchema);
  expect(format({ file: 'sheet-1', sheet: 0, operations: [{ op: 'freeze', rows: 1, columns: 1 }] })).toBe(true);
  expect(format({ file: 'sheet-1', sheet: 'Summary', operations: [] })).toBe(false);
  expect(
    format({
      file: 'sheet-1',
      sheet: 'Summary',
      operations: [{ op: 'header_style', background_hex: 'not-a-hex' }],
    }),
  ).toBe(false);
  expect(
    format({
      file: 'sheet-1',
      sheet: 'Summary',
      operations: [{ op: 'conditional_format', range: 'A2:A10', rule: { type: 'CUSTOM_FORMULA', formula: '=$A2>0' } }],
    }),
  ).toBe(true);
  expect(
    format({
      file: 'sheet-1',
      sheet: 'Summary',
      operations: [{ op: 'conditional_format', range: 'A2:A10', rule: { type: 'UNKNOWN' } }],
    }),
  ).toBe(false);
  expect(
    (await sheetFormat.handler({ file: 'sheet-1', sheet: 'Summary', operations: [{ op: 'freeze' }] })).isError,
  ).toBe(true);
  expect(
    (
      await sheetFormat.handler({
        file: 'sheet-1',
        sheet: 'Summary',
        operations: [{ op: 'auto_resize', start_col: 3, end_col: 2 }],
      })
    ).isError,
  ).toBe(true);

  const tab = ajv.compile(sheetTab.tool.inputSchema);
  expect(tab({ file: 'sheet-1', operation: 'add', title: 'Notes' })).toBe(true);
  expect(tab({ file: 'sheet-1', operation: 'add', title: 'Notes', sheet: 'Sheet1' })).toBe(false);
  expect(tab({ file: 'sheet-1', operation: 'rename', sheet: 'Sheet1', new_title: 'Plan' })).toBe(true);
  expect(tab({ file: 'sheet-1', operation: 'rename', sheet: 0, new_title: 'Plan' })).toBe(true);
  expect(tab({ file: 'sheet-1', operation: 'rename', sheet: 'Sheet1' })).toBe(false);
  expect(tab({ file: 'sheet-1', operation: 'delete', sheet: 'Archive' })).toBe(true);
  expect(tab({ file: 'sheet-1', operation: 'delete', sheet: 'Archive', new_title: 'No' })).toBe(false);
  expect(tab({ file: 'sheet-1', operation: 'duplicate', sheet: 'Plan', new_title: 'Plan Copy', index: 1 })).toBe(true);
  expect(tab({ file: 'sheet-1', operation: 'duplicate', sheet: 'Plan', title: 'Bad' })).toBe(false);
  expect((await sheetTab.handler({ file: 'sheet-1', operation: 'rename', sheet: 'Sheet1' })).isError).toBe(true);
});
