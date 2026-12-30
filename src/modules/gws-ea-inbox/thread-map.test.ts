/**
 * The thread map: stable `mail-…` keys that exist before Gmail has a
 * thread, each side's messages, the addresses a thread may be written to,
 * the account the agent working it left, and the ledger that sends each
 * email once.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, initTestDb } from '../../db/connection.js';
import { runMigrations } from '../../db/migrations/index.js';
import './index.js';
import {
  attachGmailThread,
  createThread,
  deleteSends,
  findOutboundThreadForBounce,
  findSend,
  findThreadFor,
  getThread,
  insertPendingSend,
  lastSentWith,
  placeThread,
  recordRefusal,
  recordSent,
  recordThreadAddresses,
  recordAuthenticatedThreadSender,
  releaseThread,
  threadSchedulingPeople,
  recordThreadMessage,
  setThreadAccount,
  threadAccount,
  threadAddresses,
  threadMessages,
  unansweredOutboundAt,
  visibleMessageIds,
  type SendScope,
} from './thread-map.js';

const AT = '2026-10-04T12:00:00.000Z';
const LATER = '2026-10-04T12:05:00.000Z';

beforeEach(async () => {
  await runMigrations(await initTestDb());
});

afterEach(async () => {
  await closeDb();
});

describe('resolving a message to its thread', () => {
  it('does not attach replies, bounces or late receipts to a refused send', async () => {
    const { threadKey } = await createThread(null, AT);
    const scope: SendScope = { threadKey, side: 'outside' };
    const rfcMessageId = '<refused@juno.test>';
    const send = { id: 'refused', scope, contentHash: 'hash', rfcMessageId };
    await insertPendingSend(send, AT);
    await recordRefusal(send.id, AT);
    const mail = { gmailThreadId: 'g-unknown', inReplyTo: [rfcMessageId], references: [] };
    expect(await findThreadFor(mail)).toBeUndefined();
    expect(await findOutboundThreadForBounce({ ...mail, originalMessageIds: [rfcMessageId] })).toBeUndefined();
    await expect(
      recordSent(send, { gmailMessageId: 'gm-1', gmailThreadId: 'g-1', rfcMessageId }, LATER),
    ).rejects.toThrow();
    expect(await findSend(scope, send.contentHash)).toMatchObject({ state: 'refused' });
    expect(await threadMessages(threadKey, 'outside')).toEqual([]);
  });

  it('finds the thread by its Gmail thread, and by a Message-ID it answers once a changed subject split the Gmail thread', async () => {
    const thread = await createThread('g-acme', AT);
    await recordThreadMessage(
      { threadKey: thread.threadKey, side: 'outside', gmailMessageId: 'm-1', rfcMessageId: '<m1@acme.test>' },
      AT,
    );

    expect(await findThreadFor({ gmailThreadId: 'g-acme', inReplyTo: [], references: [] })).toEqual(thread);
    expect(
      await findThreadFor({
        gmailThreadId: 'g-renamed',
        inReplyTo: ['<m1@acme.test>'],
        references: ['<m1@acme.test>'],
      }),
    ).toEqual(thread);
    expect(
      await findThreadFor({
        gmailThreadId: 'g-renamed',
        inReplyTo: [],
        references: ['<m1@acme.test>', '<x@else.test>'],
      }),
    ).toEqual(thread);
    expect(
      await findThreadFor({ gmailThreadId: 'g-unknown', inReplyTo: ['<x@else.test>'], references: [] }),
    ).toBeUndefined();
  });

  it('prefers the message answered over older References', async () => {
    const older = await createThread('g-older', AT);
    const newer = await createThread('g-newer', AT);
    await recordThreadMessage(
      { threadKey: older.threadKey, side: 'outside', gmailMessageId: 'm-old', rfcMessageId: '<old@acme.test>' },
      AT,
    );
    await recordThreadMessage(
      { threadKey: newer.threadKey, side: 'outside', gmailMessageId: 'm-new', rfcMessageId: '<new@acme.test>' },
      AT,
    );

    const found = await findThreadFor({
      gmailThreadId: 'g-split',
      inReplyTo: ['<new@acme.test>'],
      references: ['<old@acme.test>', '<new@acme.test>'],
    });
    expect(found?.threadKey).toBe(newer.threadKey);
    // With no In-Reply-To, References count from the newest back.
    const byReferences = await findThreadFor({
      gmailThreadId: 'g-split',
      inReplyTo: [],
      references: ['<old@acme.test>', '<new@acme.test>'],
    });
    expect(byReferences?.threadKey).toBe(newer.threadKey);
  });

  it('records a message once, however often it is recorded', async () => {
    const thread = await createThread('g-acme', AT);
    const message = {
      threadKey: thread.threadKey,
      side: 'outside',
      gmailMessageId: 'm-1',
      rfcMessageId: '<m1@acme.test>',
    } as const;
    await recordThreadMessage(message, AT);
    await recordThreadMessage(message, LATER);

    expect(await visibleMessageIds(thread.threadKey, 'outside')).toEqual(['<m1@acme.test>']);
  });
});

describe('a thread main hands over', () => {
  it('has a key before Gmail has a thread, and gains its Gmail thread on the first send', async () => {
    const thread = await createThread(null, AT);
    expect(thread.threadKey).toMatch(/^mail-[A-Za-z0-9-]{1,80}$/u);
    expect(thread.gmailThreadId).toBeNull();
    const scope: SendScope = { threadKey: thread.threadKey, side: 'outside' };

    await insertPendingSend({ id: 'send-1', scope, contentHash: 'hash-1', rfcMessageId: '<a1@juno.test>' }, AT);
    // A reply can arrive before the send is recorded: it already resolves.
    expect(
      (await findThreadFor({ gmailThreadId: 'g-first', inReplyTo: ['<a1@juno.test>'], references: [] }))?.threadKey,
    ).toBe(thread.threadKey);

    await recordSent(
      { id: 'send-1', scope },
      { gmailMessageId: 'gm-a1', gmailThreadId: 'g-first', rfcMessageId: '<a1@juno.test>' },
      LATER,
    );

    expect((await getThread(thread.threadKey))?.gmailThreadId).toBe('g-first');
    expect((await findThreadFor({ gmailThreadId: 'g-first', inReplyTo: [], references: [] }))?.threadKey).toBe(
      thread.threadKey,
    );
    expect(await threadMessages(thread.threadKey, 'outside')).toEqual([
      { threadKey: thread.threadKey, side: 'outside', gmailMessageId: 'gm-a1', rfcMessageId: '<a1@juno.test>' },
    ]);
  });

  it('keeps the Gmail thread it has, and never takes one another thread holds', async () => {
    const first = await createThread(null, AT);
    const other = await createThread('g-other', AT);

    expect(await attachGmailThread(first.threadKey, 'g-other')).toBe(false);
    expect(await attachGmailThread(first.threadKey, 'g-first')).toBe(true);
    expect(await attachGmailThread(first.threadKey, 'g-later')).toBe(false);

    expect((await getThread(first.threadKey))?.gmailThreadId).toBe('g-first');
    expect((await getThread(other.threadKey))?.gmailThreadId).toBe('g-other');
  });

  it('started from Chat, replied to with a changed subject, and answered, stays one thread throughout', async () => {
    const thread = await createThread(null, AT);
    const scope: SendScope = { threadKey: thread.threadKey, side: 'outside' };
    const resolve = async (gmailThreadId: string, inReplyTo: string, references: readonly string[]) =>
      (await findThreadFor({ gmailThreadId, inReplyTo: [inReplyTo], references }))?.threadKey;

    // The first email.
    await insertPendingSend({ id: 'send-1', scope, contentHash: 'hash-1', rfcMessageId: '<a1@juno.test>' }, AT);
    await recordSent(
      { id: 'send-1', scope },
      { gmailMessageId: 'gm-a1', gmailThreadId: 'g-1', rfcMessageId: '<a1@juno.test>' },
      AT,
    );
    await deleteSends(scope, 'hash-1', 'sent');

    // Remy answers under a new subject: Gmail starts another thread.
    expect(await resolve('g-2', '<a1@juno.test>', ['<a1@juno.test>'])).toBe(thread.threadKey);
    await recordThreadMessage(
      { threadKey: thread.threadKey, side: 'outside', gmailMessageId: 'gm-t1', rfcMessageId: '<t1@friend.test>' },
      AT,
    );
    expect((await threadMessages(thread.threadKey, 'outside')).map((message) => message.gmailMessageId)).toEqual([
      'gm-a1',
      'gm-t1',
    ]);

    // The assistant answers in Remy's Gmail thread.
    await insertPendingSend({ id: 'send-2', scope, contentHash: 'hash-2', rfcMessageId: '<a2@juno.test>' }, LATER);
    await recordSent(
      { id: 'send-2', scope },
      { gmailMessageId: 'gm-a2', gmailThreadId: 'g-2', rfcMessageId: '<a2@juno.test>' },
      LATER,
    );
    await deleteSends(scope, 'hash-2', 'sent');

    expect(await resolve('g-2', '<a2@juno.test>', ['<a1@juno.test>', '<t1@friend.test>', '<a2@juno.test>'])).toBe(
      thread.threadKey,
    );
    expect(await resolve('g-1', '<a1@juno.test>', [])).toBe(thread.threadKey);
    expect((await getThread(thread.threadKey))?.gmailThreadId).toBe('g-1');
    expect(await visibleMessageIds(thread.threadKey, 'outside')).toEqual([
      '<a1@juno.test>',
      '<t1@friend.test>',
      '<a2@juno.test>',
    ]);
  });
});

describe("each side's messages", () => {
  it("leave out messages the other side's readers cannot see", async () => {
    const { threadKey } = await createThread('g-acme', AT);
    const record = (side: 'principal' | 'outside', id: string) =>
      recordThreadMessage({ threadKey, side, gmailMessageId: id, rfcMessageId: `<${id}@mail.test>` }, AT);
    const ids = async (side: 'principal' | 'outside') =>
      (await threadMessages(threadKey, side)).map((message) => message.gmailMessageId);

    expect(await ids('outside')).toEqual([]);
    await record('outside', 'acme-1');
    // The principal writes to the assistant alone, in Acme's Gmail thread.
    await record('principal', 'note-1');

    expect(await ids('outside')).toEqual(['acme-1']);
    expect(await ids('principal')).toEqual(['note-1']);

    await record('outside', 'acme-2');
    expect(await ids('outside')).toEqual(['acme-1', 'acme-2']);
    expect(await ids('principal')).toEqual(['note-1']);

    expect(await visibleMessageIds(threadKey, 'outside')).toEqual(['<acme-1@mail.test>', '<acme-2@mail.test>']);
    expect(await visibleMessageIds(threadKey, 'principal')).toEqual(['<note-1@mail.test>']);
  });
});

describe("a thread's addresses", () => {
  it('offers scheduling facts only for Gmail-authenticated senders and people main named', async () => {
    const { threadKey } = await createThread('g-remy', AT);
    await recordThreadAddresses(
      threadKey,
      ['juno@outside.example', 'copied@outside.example', 'forged@outside.example'],
      'message',
      AT,
    );
    await recordThreadAddresses(threadKey, ['body@outside.example'], 'written', AT);
    await recordThreadAddresses(threadKey, ['remy@outside.example'], 'main', AT);
    expect(await threadSchedulingPeople(threadKey)).toEqual(['remy@outside.example']);
    await recordAuthenticatedThreadSender(threadKey, 'Juno@outside.example', LATER);
    await recordThreadAddresses(threadKey, ['juno@outside.example'], 'message', LATER);
    expect(await threadSchedulingPeople(threadKey)).toEqual(['juno@outside.example', 'remy@outside.example']);
    expect((await threadAddresses(threadKey)).filter((entry) => entry.address === 'juno@outside.example')).toEqual([
      { address: 'juno@outside.example', source: 'message' },
    ]);
  });

  it('include every address its messages carried, plus those main named, each with how it came', async () => {
    const { threadKey } = await createThread('g-acme', AT);

    await recordThreadAddresses(threadKey, ['Pat@Acme.test', 'jane@acme.test'], 'message', AT);
    await recordThreadAddresses(threadKey, ['pat@acme.test'], 'message', LATER);
    await recordThreadAddresses(threadKey, ['remy@friend.test', 'jane@acme.test'], 'main', LATER);

    expect(await threadAddresses(threadKey)).toEqual([
      { address: 'jane@acme.test', source: 'message' },
      { address: 'pat@acme.test', source: 'message' },
      { address: 'jane@acme.test', source: 'main' },
      { address: 'remy@friend.test', source: 'main' },
    ]);
    await expect(recordThreadAddresses(threadKey, ['not an address'], 'main', AT)).rejects.toThrow(
      'Not an email address',
    );
  });
});

describe("a thread's account", () => {
  it('is none until the agent working the thread leaves one, then only its newest, with when it was left', async () => {
    const { threadKey } = await createThread('g-acme', AT);
    expect(await threadAccount(threadKey)).toBeUndefined();

    await setThreadAccount(threadKey, 'Asked Remy for the redlines.', AT);
    await setThreadAccount(threadKey, "Remy sent the redlines. Acme's budget is frozen until Q1.", LATER);

    expect(await threadAccount(threadKey)).toEqual({
      text: "Remy sent the redlines. Acme's budget is frozen until Q1.",
      at: LATER,
    });
  });

  it('is kept for each thread apart, and refused for a thread that does not exist', async () => {
    const remy = await createThread('g-remy', AT);
    const juno = await createThread('g-juno', AT);

    await setThreadAccount(remy.threadKey, 'Waiting on Remy.', AT);

    expect(await threadAccount(juno.threadKey)).toBeUndefined();
    await expect(setThreadAccount('mail-missing', 'Waiting on Noel.', AT)).rejects.toThrow(
      'No email thread mail-missing',
    );
    expect(await threadAccount('mail-missing')).toBeUndefined();
  });
});

describe('the send ledger', () => {
  it('finds an in-flight send of the same words until delivery records it, then forgets it', async () => {
    const { threadKey } = await createThread('g-acme', AT);
    const scope: SendScope = { threadKey, side: 'outside' };
    expect(await findSend(scope, 'hash-1')).toBeUndefined();

    await insertPendingSend({ id: 'send-1', scope, contentHash: 'hash-1', rfcMessageId: '<a1@juno.test>' }, AT);
    expect(await findSend(scope, 'hash-1')).toEqual({
      id: 'send-1',
      scope,
      contentHash: 'hash-1',
      rfcMessageId: '<a1@juno.test>',
      state: 'pending',
      gmailMessageId: null,
    });

    await recordSent(
      { id: 'send-1', scope },
      { gmailMessageId: 'gm-a1', gmailThreadId: 'g-acme', rfcMessageId: '<a1@juno.test>' },
      LATER,
    );
    expect(await findSend(scope, 'hash-1')).toMatchObject({ state: 'sent', gmailMessageId: 'gm-a1' });

    await deleteSends(scope, 'hash-1', 'pending');
    expect(await findSend(scope, 'hash-1')).toMatchObject({ state: 'sent' });
    await deleteSends(scope, 'hash-1', 'sent');
    expect(await findSend(scope, 'hash-1')).toBeUndefined();
  });

  it("keeps each side's sends apart: the same words to the principal are not the outside reply", async () => {
    const { threadKey } = await createThread('g-acme', AT);
    await insertPendingSend(
      {
        id: 'send-principal',
        scope: { threadKey, side: 'principal' },
        contentHash: 'hash-thanks',
        rfcMessageId: '<p1@juno.test>',
      },
      AT,
    );

    expect(await findSend({ threadKey, side: 'outside' }, 'hash-thanks')).toBeUndefined();
    await recordSent(
      { id: 'send-principal', scope: { threadKey, side: 'principal' } },
      { gmailMessageId: 'gm-p1', gmailThreadId: 'g-acme', rfcMessageId: '<p1@juno.test>' },
      LATER,
    );
    expect(await visibleMessageIds(threadKey, 'principal')).toEqual(['<p1@juno.test>']);
    expect(await visibleMessageIds(threadKey, 'outside')).toEqual([]);
  });

  it('dates the last email sent on a thread with each address, whatever became of its thread, and nobody only mentioned, heard from or added since', async () => {
    const exchanged = await createThread('g-old', AT, 'mail-old');
    await placeThread(exchanged.threadKey, 'nowhere');
    await releaseThread(exchanged.threadKey);
    await recordThreadAddresses(exchanged.threadKey, ['remy@example.test'], 'message', AT);
    await recordThreadAddresses(exchanged.threadKey, ['mentioned@example.test'], 'written', AT);
    await recordThreadMessage(
      { threadKey: exchanged.threadKey, side: 'outside', gmailMessageId: 'gm-old-1', origin: 'sent' },
      AT,
    );
    // Added by main after the earlier sent email: has not been emailed yet.
    await recordThreadAddresses(exchanged.threadKey, ['added-later@example.test'], 'main', LATER);

    // Released thread with only an incoming email (no outbound email sent by the assistant).
    const inboundOnly = await createThread('g-inbound', AT, 'mail-inbound-only');
    await placeThread(inboundOnly.threadKey, 'nowhere');
    await releaseThread(inboundOnly.threadKey);
    await recordThreadAddresses(inboundOnly.threadKey, ['inbound@example.test'], 'message', AT);
    await recordThreadMessage(
      { threadKey: inboundOnly.threadKey, side: 'outside', gmailMessageId: 'gm-in-1', origin: 'received' },
      AT,
    );

    const unplaced = await createThread('g-unplaced', AT, 'mail-unplaced');
    await recordThreadAddresses(unplaced.threadKey, ['unplaced@example.test'], 'message', AT);
    await recordThreadMessage(
      { threadKey: unplaced.threadKey, side: 'outside', gmailMessageId: 'gm-u1', origin: 'sent' },
      AT,
    );

    const unsent = await createThread(null, AT, 'mail-unsent');
    await placeThread(unsent.threadKey, 'nowhere');
    await releaseThread(unsent.threadKey);
    await recordThreadAddresses(unsent.threadKey, ['unsent@example.test'], 'main', AT);

    expect(
      await lastSentWith(
        [
          'Remy@Example.test',
          'mentioned@example.test',
          'added-later@example.test',
          'inbound@example.test',
          'unplaced@example.test',
          'unsent@example.test',
        ],
        'mail-current',
      ),
    ).toEqual(
      new Map([
        ['remy@example.test', AT],
        ['unplaced@example.test', AT],
      ]),
    );
    expect(await lastSentWith(['remy@example.test'], exchanged.threadKey)).toEqual(new Map());
  });

  it('tracks when the latest outside message on a thread is an unanswered outbound send, even if a reply arrives before recordSent finishes', async () => {
    const { threadKey } = await createThread(null, AT, 'mail-out');
    expect(await unansweredOutboundAt(threadKey)).toBeUndefined();

    const scope: SendScope = { threadKey, side: 'outside' };
    await insertPendingSend({ id: 's-1', scope, contentHash: 'h-1', rfcMessageId: '<s1@juno.test>' }, AT);
    await recordSent(
      { id: 's-1', scope },
      { gmailMessageId: 'gm-s1', gmailThreadId: 'g-out', rfcMessageId: '<s1@juno.test>' },
      AT,
    );
    expect(await unansweredOutboundAt(threadKey)).toBe(AT);

    await recordThreadMessage(
      { threadKey, side: 'outside', gmailMessageId: 'gm-r1', rfcMessageId: '<r1@acme.test>' },
      LATER,
    );
    expect(await unansweredOutboundAt(threadKey)).toBeUndefined();

    // Fast reply recorded while a second send is still pending, before recordSent completes later.
    const tSend = '2026-10-04T12:10:00.000Z';
    const tReply = '2026-10-04T12:11:00.000Z';
    const tRecordSent = '2026-10-04T12:12:00.000Z';
    await insertPendingSend({ id: 's-2', scope, contentHash: 'h-2', rfcMessageId: '<s2@juno.test>' }, tSend);
    await recordThreadMessage(
      { threadKey, side: 'outside', gmailMessageId: 'gm-r2', rfcMessageId: '<r2@acme.test>', origin: 'received' },
      tReply,
    );
    await recordSent(
      { id: 's-2', scope },
      { gmailMessageId: 'gm-s2', gmailThreadId: 'g-out', rfcMessageId: '<s2@juno.test>' },
      tRecordSent,
    );
    await deleteSends(scope, 'h-2', 'sent');
    expect(await unansweredOutboundAt(threadKey)).toBeUndefined();
  });

  it('matches bounces against tracked outbound threads using a strict 3-tier anchor hierarchy', async () => {
    const sentThread = await createThread('g-sent', AT, 'mail-sent');
    await recordThreadMessage(
      {
        threadKey: sentThread.threadKey,
        side: 'outside',
        gmailMessageId: 'gm-out-1',
        rfcMessageId: '<out-1@mail.gmail.com>',
        origin: 'sent',
      },
      AT,
    );

    const pendingThread = await createThread('g-pending', AT, 'mail-pending');
    await insertPendingSend(
      {
        id: 'send-pending',
        scope: { threadKey: pendingThread.threadKey, side: 'principal' },
        contentHash: 'h-pending',
        rfcMessageId: '<gws-ea.prealloc@assistant.test>',
      },
      AT,
    );

    const inboundOnly = await createThread('g-inbound-only', AT, 'mail-inbound-only');
    await recordThreadMessage(
      {
        threadKey: inboundOnly.threadKey,
        side: 'outside',
        gmailMessageId: 'gm-in-1',
        rfcMessageId: '<in-1@outside.test>',
        origin: 'received',
      },
      AT,
    );

    // Tier 1: originalMessageIds matches origin='sent' and gws_ea_thread_sends, and beats Tier 2/3.
    expect(
      await findOutboundThreadForBounce({
        originalMessageIds: ['<out-1@mail.gmail.com>'],
        inReplyTo: ['<gws-ea.prealloc@assistant.test>'],
        references: [],
        gmailThreadId: 'g-pending',
      }),
    ).toEqual({ threadKey: sentThread.threadKey, side: 'outside' });

    expect(
      await findOutboundThreadForBounce({
        originalMessageIds: ['gws-ea.prealloc@assistant.test'],
        inReplyTo: [],
        references: [],
        gmailThreadId: 'g-new',
      }),
    ).toEqual({ threadKey: pendingThread.threadKey, side: 'principal' });

    // Tier 2: outer In-Reply-To / References matches outbound records and beats Tier 3.
    expect(
      await findOutboundThreadForBounce({
        originalMessageIds: ['<unknown@other.test>'],
        inReplyTo: ['<out-1@mail.gmail.com>'],
        references: ['<gws-ea.prealloc@assistant.test>'],
        gmailThreadId: 'g-pending',
      }),
    ).toEqual({ threadKey: sentThread.threadKey, side: 'outside' });

    // Tier 3: gmailThreadId matches ONLY when an outbound message or send row exists.
    expect(
      await findOutboundThreadForBounce({
        originalMessageIds: [],
        inReplyTo: [],
        references: [],
        gmailThreadId: 'g-sent',
      }),
    ).toEqual({ threadKey: sentThread.threadKey, side: 'outside' });

    expect(
      await findOutboundThreadForBounce({
        originalMessageIds: [],
        inReplyTo: [],
        references: [],
        gmailThreadId: 'g-pending',
      }),
    ).toEqual({ threadKey: pendingThread.threadKey, side: 'principal' });

    // Inbound-only threads never match by Message-ID or gmailThreadId.
    expect(
      await findOutboundThreadForBounce({
        originalMessageIds: ['<in-1@outside.test>'],
        inReplyTo: ['<in-1@outside.test>'],
        references: ['<in-1@outside.test>'],
        gmailThreadId: 'g-inbound-only',
      }),
    ).toBeUndefined();

    // Header order governs across both tables: In-Reply-To in gws_ea_thread_sends beats References in gws_ea_thread_messages.
    expect(
      await findOutboundThreadForBounce({
        originalMessageIds: [],
        inReplyTo: ['<gws-ea.prealloc@assistant.test>'],
        references: ['<out-1@mail.gmail.com>'],
        gmailThreadId: 'g-unrelated',
      }),
    ).toEqual({ threadKey: pendingThread.threadKey, side: 'principal' });
  });
});
