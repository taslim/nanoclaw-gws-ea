import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { adaptivePollDelayMs, answerResult, requestAction, requestTool } from './action-request.js';
import { getUndeliveredMessages } from './db/messages-out.js';
import { closeSessionDb, getInboundDb, initTestSessionDb } from './mailbox/sqlite/connection.js';

const IMAGE = { mime_type: 'image/png', data: 'c2NyZWVuc2hvdA==' };

describe('a host answer as a tool returns it', () => {
  it('returns images as MCP image content and keeps their bytes out of the text', () => {
    const result = answerResult({ id: 'r-1', ok: true, data: { status: 'done', images: [IMAGE] } });
    expect(result.isError).toBeUndefined();
    expect(result.content).toEqual([
      { type: 'text', text: JSON.stringify({ status: 'done' }) },
      { type: 'image', mimeType: 'image/png', data: IMAGE.data },
    ]);
  });

  it('keeps a message answer as its text alongside its images', () => {
    const result = answerResult({ id: 'r-2', ok: true, data: { message: 'Here it is.', images: [IMAGE] } });
    expect(result.content[0]).toEqual({ type: 'text', text: 'Here it is.' });
    expect(result.content).toHaveLength(2);
  });

  it('refuses an unreadable image answer instead of passing any of it on', () => {
    for (const images of [
      IMAGE,
      [{ ...IMAGE, mime_type: 'text/html' }],
      [{ ...IMAGE, data: 'not base64!' }],
      [{ ...IMAGE, data: '' }],
      [{ ...IMAGE, url: 'https://example.com/a.png' }],
    ]) {
      const result = answerResult({ id: 'r-3', ok: true, data: { status: 'done', images } });
      expect(result.isError).toBe(true);
      expect(result.content).toEqual([{ type: 'text', text: "Error: The host's image answer was unreadable." }]);
    }
  });

  it('leaves an answer without images as it was', () => {
    expect(answerResult({ id: 'r-4', ok: true, data: { status: 'done' } }).content).toEqual([
      { type: 'text', text: JSON.stringify({ status: 'done' }) },
    ]);
  });
});

describe('a request tool schema', () => {
  const base = {
    name: 'fixture',
    description: 'A fixture request.',
    properties: { kind: { type: 'string' } },
    required: ['kind'],
    repeatable: false,
    timeoutMs: 1_000,
  } as const;

  it('closes its fields by default, with no alternatives unless declared', () => {
    expect(requestTool(base).tool.inputSchema).toEqual({
      type: 'object',
      properties: { kind: { type: 'string' } },
      required: ['kind'],
      additionalProperties: false,
    });
  });

  it('closes its fields and lists its request shapes when the spec declares them', () => {
    const oneOf = [
      { properties: { kind: { const: 'a' } }, additionalProperties: false },
      { properties: { kind: { const: 'b' } }, additionalProperties: false },
    ];
    expect(requestTool({ ...base, additionalProperties: false, oneOf }).tool.inputSchema).toEqual({
      type: 'object',
      properties: { kind: { type: 'string' } },
      required: ['kind'],
      additionalProperties: false,
      oneOf,
    });
  });
});

describe('a request tool argument guard', () => {
  beforeEach(() => initTestSessionDb());
  afterEach(() => closeSessionDb());

  function text(result: { readonly content: readonly unknown[] }): string {
    return (result.content[0] as { readonly text: string }).text;
  }

  async function answerNext(): Promise<Record<string, unknown>> {
    while (getUndeliveredMessages().length === 0) await Bun.sleep(1);
    const [row] = getUndeliveredMessages();
    const request = JSON.parse(row.content) as Record<string, unknown>;
    const requestId = String(request.requestId);
    getInboundDb()
      .prepare('INSERT INTO messages_in (id, kind, timestamp, content, trigger) VALUES (?, ?, ?, ?, 0)')
      .run(
        `action-resp-${requestId}`,
        'system',
        new Date().toISOString(),
        JSON.stringify({
          type: 'action_response',
          requestId,
          frame: { id: requestId, ok: true, data: { message: 'ok' } },
        }),
      );
    return request;
  }

  it('rejects unknown argument keys before prepare or sending anything', async () => {
    let prepareCalled = false;
    const tool = requestTool({
      name: 'fixture',
      description: 'A fixture request.',
      properties: { start: { type: 'string' }, end: { type: 'string' } },
      required: [],
      repeatable: true,
      timeoutMs: 1_000,
      prepare(fields) {
        prepareCalled = true;
        return fields;
      },
    });

    const result = await tool.handler(
      { from: '2026-12-14', to: null, toString: 'bad', ignored: undefined },
      { signal: AbortSignal.timeout(100) },
    );
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('from');
    expect(text(result)).toContain('to');
    expect(text(result)).toContain('toString');
    expect(text(result)).not.toContain('ignored');
    expect(text(result)).toContain('start, end');
    expect(prepareCalled).toBe(false);
    expect(getUndeliveredMessages()).toHaveLength(0);
  });

  it('explains when a no-argument tool receives unexpected keys', async () => {
    const tool = requestTool({
      name: 'list_fixture',
      description: 'Takes no arguments.',
      properties: {},
      required: [],
      repeatable: true,
      timeoutMs: 1_000,
    });

    const result = await tool.handler({ filter: 'all' }, { signal: AbortSignal.timeout(100) });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('filter');
    expect(text(result)).toContain('no parameters');
    expect(getUndeliveredMessages()).toHaveLength(0);
  });

  it('accepts declared fields including optional fields set to undefined', async () => {
    const tool = requestTool({
      name: 'fixture',
      description: 'A fixture request.',
      properties: { start: { type: 'string' }, end: { type: 'string' } },
      required: ['start'],
      repeatable: true,
      timeoutMs: 1_000,
    });

    const [result, request] = await Promise.all([tool.handler({ start: '2026-12-14', end: undefined }), answerNext()]);
    expect(result.isError).toBeUndefined();
    expect(text(result)).toBe('ok');
    expect(request).toMatchObject({ action: 'fixture', start: '2026-12-14' });
    expect(Object.prototype.hasOwnProperty.call(request, 'end')).toBe(false);
  });

  it('uses adaptive PK polling (10 -> 20 -> 40 -> 50 ms, 250 ms after 10 s) and picks up fast answers quickly', async () => {
    expect(adaptivePollDelayMs(0)).toBe(10);
    expect(adaptivePollDelayMs(19)).toBe(10);
    expect(adaptivePollDelayMs(20)).toBe(20);
    expect(adaptivePollDelayMs(59)).toBe(20);
    expect(adaptivePollDelayMs(60)).toBe(40);
    expect(adaptivePollDelayMs(139)).toBe(40);
    expect(adaptivePollDelayMs(140)).toBe(50);
    expect(adaptivePollDelayMs(9_999)).toBe(50);
    expect(adaptivePollDelayMs(10_000)).toBe(250);

    const started = performance.now();
    const pending = requestAction('fast_ping', {}, { timeoutMs: 1_000 });
    await Bun.sleep(15);
    const request = await answerNext();
    const requestId = String(request.requestId);

    const result = await pending;
    const elapsed = performance.now() - started;
    expect(result).toEqual({
      status: 'answered',
      frame: { id: requestId, ok: true, data: { message: 'ok' } },
    });
    expect(elapsed).toBeLessThan(120);
  });
});
