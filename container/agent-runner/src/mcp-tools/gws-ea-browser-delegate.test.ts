import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import Ajv from 'ajv';

import { getUndeliveredMessages } from '../db/messages-out.js';
import { closeSessionDb, getInboundDb, initTestSessionDb } from '../mailbox/sqlite/connection.js';
import { manageBrowserErrand, settleBrowserHold, startBrowserErrand } from './gws-ea-browser-delegate.js';
import type { McpToolDefinition } from './types.js';

beforeEach(initTestSessionDb);
afterEach(closeSessionDb);

async function call(tool: McpToolDefinition, args: Record<string, unknown>, data: Record<string, unknown>) {
  const waiting = tool.handler(args);
  while (getUndeliveredMessages().length === 0) await Bun.sleep(1);
  const [row] = getUndeliveredMessages();
  getInboundDb()
    .prepare('INSERT INTO messages_in (id, kind, timestamp, content, trigger) VALUES (?, ?, ?, ?, 0)')
    .run(
      `action-resp-${row.id}`,
      'system',
      new Date().toISOString(),
      JSON.stringify({ type: 'action_response', requestId: row.id, frame: { id: row.id, ok: true, data } }),
    );
  expect(await waiting).toEqual({ content: [{ type: 'text', text: JSON.stringify(data) }] });
  expect(getUndeliveredMessages()).toHaveLength(1);
  return { kind: row.kind, request: JSON.parse(row.content) as unknown, id: row.id };
}

describe('the 3 lean browser delegate tools', () => {
  it('validates start_browser_errand schema strictly and sends atomic host request', async () => {
    const validate = new Ajv({ validateFormats: false }).compile(startBrowserErrand.tool.inputSchema);
    const valid = {
      title: 'Tix checkout',
      goal: 'Get bank transfer instructions only; principal will pay.',
      identity_context: 'assistant',
      mandate: { spend: { mode: 'none' }, effects: ['navigate', 'fill', 'accept_terms'] },
      url: 'https://tix.africa/example',
      disclosures: [{ site: 'tix.africa', value_id: 'pv-phone123' }],
      matter_id: 'matter-1',
    };
    expect(validate(valid)).toBe(true);
    expect(validate({ ...valid, identity_context: 'root' })).toBe(false);
    expect(
      validate({
        ...valid,
        mandate: { spend: { mode: 'up_to', currency: 'usd', max_minor: 500 }, effects: ['navigate'] },
      }),
    ).toBe(false);
    expect(validate({ ...valid, password: 'secret' })).toBe(false);

    expect((await startBrowserErrand.handler({ ...valid, extra: true })).isError).toBe(true);
    expect(getUndeliveredMessages()).toHaveLength(0);

    const { kind, request, id } = await call(startBrowserErrand, valid, {
      status: 'started',
      errand_id: 'errand-1',
      takeover_available: true,
    });
    expect(kind).toBe('system');
    expect(request).toEqual({ action: 'start_browser_errand', requestId: id, ...valid });
  });

  it('validates manage_browser_errand and forbids identity_context mutation in schema', async () => {
    const validate = new Ajv({ validateFormats: false }).compile(manageBrowserErrand.tool.inputSchema);
    expect(validate({ errand_id: 'errand-1', operation: 'read' })).toBe(true);
    expect(validate({ errand_id: 'errand-1', operation: 'message', message: 'Use bank transfer.' })).toBe(true);
    expect(
      validate({
        errand_id: 'errand-1',
        operation: 'amend',
        mandate: { spend: { mode: 'none' }, effects: ['navigate', 'fill'] },
      }),
    ).toBe(true);
    expect(validate({ errand_id: 'errand-1', operation: 'cancel' })).toBe(true);
    expect(validate({ errand_id: 'errand-1', operation: 'amend', identity_context: 'principal' })).toBe(false);

    const { request, id } = await call(
      manageBrowserErrand,
      { errand_id: 'errand-1', operation: 'cancel' },
      { status: 'cancelled', errand_id: 'errand-1' },
    );
    expect(request).toEqual({
      action: 'manage_browser_errand',
      requestId: id,
      errand_id: 'errand-1',
      operation: 'cancel',
    });
  });

  it('validates settle_browser_hold for unknown outcomes and open decisions', async () => {
    const validate = new Ajv({ validateFormats: false }).compile(settleBrowserHold.tool.inputSchema);
    expect(
      validate({
        errand_id: 'errand-1',
        disposition: 'confirm_placed',
        note: 'Principal confirmed order ORD-1.',
      }),
    ).toBe(true);
    expect(
      validate({
        errand_id: 'errand-1',
        disposition: 'confirm_placed',
        source: 'email',
      }),
    ).toBe(false);
    expect(
      validate({
        errand_id: 'errand-1',
        disposition: 'answer_decision',
        decision_id: 'dec-1',
        choice: 'Accept terms',
      }),
    ).toBe(true);
    expect(validate({ errand_id: 'errand-1', disposition: 'retry' })).toBe(false);

    const { request, id } = await call(
      settleBrowserHold,
      { errand_id: 'errand-1', disposition: 'confirm_not_placed', note: 'Principal confirmed not placed.' },
      { status: 'settled', errand_id: 'errand-1' },
    );
    expect(request).toEqual({
      action: 'settle_browser_hold',
      requestId: id,
      errand_id: 'errand-1',
      disposition: 'confirm_not_placed',
      note: 'Principal confirmed not placed.',
    });
  });
});
