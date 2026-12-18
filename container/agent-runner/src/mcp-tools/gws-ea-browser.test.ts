import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import Ajv from 'ajv';

import { BROWSER_STOP_CAUSE_SET, OPERATIONAL_CODES } from '../../../../src/modules/gws-ea-browser/operational-codes.js';
import { getUndeliveredMessages } from '../db/messages-out.js';
import { closeSessionDb, getInboundDb, initTestSessionDb } from '../mailbox/sqlite/connection.js';
import './index.js';
import {
  browser,
  BROWSER_REQUEST_TIMEOUT_MS,
  errandReport,
  fillCredentials,
  pay,
  requestPrincipal,
  watchPage,
} from './gws-ea-browser.js';
import { requestStatus } from './request-status.js';
import { createMcpServer } from './server.js';
import type { McpToolDefinition } from './types.js';

beforeEach(() => initTestSessionDb());
afterEach(() => closeSessionDb());

function answer(requestId: string, data: unknown): void {
  getInboundDb()
    .prepare('INSERT INTO messages_in (id, kind, timestamp, content, trigger) VALUES (?, ?, ?, ?, 0)')
    .run(
      `action-resp-${requestId}`,
      'system',
      new Date().toISOString(),
      JSON.stringify({
        type: 'action_response',
        requestId,
        frame: { id: requestId, ok: true, data },
      }),
    );
}

async function call(tool: McpToolDefinition, args: Record<string, unknown>, data: unknown) {
  const waiting = tool.handler(args);
  while (getUndeliveredMessages().length === 0) await Bun.sleep(1);
  const [row] = getUndeliveredMessages();
  answer(row.id, data);
  return { result: await waiting, request: JSON.parse(row.content) as Record<string, unknown>, id: row.id };
}

const target = { ref: 'e1', generation: 1 };

const cases: ReadonlyArray<readonly [McpToolDefinition, Record<string, unknown>]> = [
  [browser, { actions: [{ kind: 'observe', annotate: true }], budget_ms: 90_000 }],
  [
    fillCredentials,
    { mode: 'saved_login', item_handle: 'vault_1', password: target, submit: { ref: 'e2', generation: 1 } },
  ],
  [
    pay,
    {
      target,
      summary: { merchant: 'Example Tickets', total: '50860', currency: 'NGN', items: ['1 x General Admission'] },
    },
  ],
  [
    requestPrincipal,
    {
      kind: 'decide',
      title: 'Confirm bank transfer',
      summary: 'Checkout requires accepting event terms before showing transfer details.',
      options: ['Accept terms', 'Cancel'],
    },
  ],
  [watchPage, { operation: 'list' }],
  [errandReport, { status: 'completed', summary: 'Found transfer details.', facts: { reference: 'TRF-1' } }],
];

describe('the 6 lean browser tools', () => {
  it('exposes exactly 6 tools through createMcpServer for the browser capability with closed schemas and expected timeout', async () => {
    const server = createMcpServer(async (action) => action(), new Set(['browser']));
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'browser-tools-test', version: '1' });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const listed = (await client.listTools()).tools;
      expect(listed.map((t) => t.name).sort()).toEqual([
        'browser',
        'errand_report',
        'fill_credentials',
        'pay',
        'request_principal',
        'watch_page',
      ]);
      for (const tool of listed) {
        expect(tool.inputSchema.additionalProperties).toBe(false);
      }
      const action = listed.find((tool) => tool.name === 'browser');
      expect(action?.description).toContain('While chat_approval is sending or sent, wait for the host');
      const request = listed.find((tool) => tool.name === 'request_principal');
      expect(request?.description).toContain('without sending a chat message');
      expect(request?.description).toContain('use errand_report once with status blocked');
    } finally {
      await client.close();
      await server.close();
    }
    expect(BROWSER_REQUEST_TIMEOUT_MS).toBe(120_000);
  });

  it('keeps native error provenance readable through request_status after the original request ends', async () => {
    const metadata = {
      diagnostics: { events: [{ source: 'runtime_error', category: 'execution' }], request_id: 'host-request' },
    };
    getInboundDb()
      .prepare('INSERT INTO messages_in (id, kind, timestamp, content, trigger) VALUES (?, ?, ?, ?, 0)')
      .run(
        'action-resp-act-failed-browser',
        'system',
        new Date().toISOString(),
        JSON.stringify({
          type: 'action_response',
          requestId: 'act-failed-browser',
          frame: {
            id: 'act-failed-browser',
            ok: false,
            error: { code: 'handler-error', message: 'The browser action failed unexpectedly.', metadata },
          },
        }),
      );
    const result = await requestStatus.handler({ request_id: 'act-failed-browser' });
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      {
        type: 'text',
        text: `Error: The browser action failed unexpectedly.\n${JSON.stringify({ code: 'handler-error', metadata })}`,
      },
    ]);
  });

  it('sends exactly one native host request with its own action name and rejects forged fields', async () => {
    for (const [tool, fields] of cases) {
      expect((await tool.handler({ ...fields, action: 'forged', requestId: 'forged', secret: 'nope' })).isError).toBe(
        true,
      );
      expect(getUndeliveredMessages()).toHaveLength(0);
      const data = { status: 'completed', detail: `${tool.tool.name} answered` };
      const { request, result, id } = await call(tool, fields, data);
      expect(getUndeliveredMessages()).toHaveLength(1);
      expect(request).toEqual({ ...fields, action: tool.tool.name, requestId: id });
      expect(result).toEqual({ content: [{ type: 'text', text: JSON.stringify(data) }] });
      closeSessionDb();
      initTestSessionDb();
    }
  });

  it('enforces required declared effect on mutating browser actions and documents all 8 lean stop outcomes', () => {
    const validate = new Ajv({ validateFormats: false }).compile(browser.tool.inputSchema);
    expect(validate({ actions: [{ kind: 'click', ref: 'e1', generation: 1, effect: 'navigate' }] })).toBe(true);
    expect(validate({ actions: [{ kind: 'click', x: 320, y: 240, effect: 'fill' }] })).toBe(true);
    expect(validate({ actions: [{ kind: 'click', ref: 'e1', generation: 1 }] })).toBe(false);
    expect(validate({ actions: [{ kind: 'type', ref: 'e1', generation: 1, text: 'hello' }] })).toBe(false);
    expect(validate({ actions: [{ kind: 'type', ref: 'e1', generation: 1, text: 'hello', effect: 'fill' }] })).toBe(
      true,
    );
    expect(validate({ actions: [{ kind: 'tabs', operation: 'select', tab_id: 'tab-2' }] })).toBe(true);
    expect(validate({ actions: [{ kind: 'exit_reconciliation', summary: 'Checked confirmation.' }] })).toBe(true);
    expect(validate({ actions: [{ kind: 'screenshot' }] })).toBe(false);
    expect(validate({ actions: [{ kind: 'form_input', fields: [] }] })).toBe(false);

    for (const outcome of [
      'completed',
      'navigated',
      'stale_ref',
      'not_actionable',
      'needs_principal',
      'blocked_policy',
      'waiting_for_profile',
      'transient_error',
    ]) {
      expect(OPERATIONAL_CODES.has(outcome)).toBe(true);
      expect(browser.tool.description).toContain(outcome);
    }
    expect(BROWSER_STOP_CAUSE_SET.has('undisclosed_private_value')).toBe(true);
    expect(BROWSER_STOP_CAUSE_SET.has('reconciliation_required')).toBe(true);
    expect(BROWSER_STOP_CAUSE_SET.has('effect_outcome_unknown')).toBe(true);
  });
});
