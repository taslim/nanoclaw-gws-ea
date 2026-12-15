import fs from 'node:fs';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const TEST_DIR = '/tmp/nanoclaw-test-detached-wake';

vi.mock('./config.js', async () => {
  const actual = await vi.importActual<typeof import('./config.js')>('./config.js');
  return {
    ...actual,
    DATA_DIR: '/tmp/nanoclaw-test-detached-wake',
    GROUPS_DIR: '/tmp/nanoclaw-test-detached-wake/groups',
  };
});

vi.mock('./request-wake.js', () => ({
  requestWake: vi.fn(),
}));

import {
  closeDb,
  createAgentGroup,
  createMessagingGroup,
  createMessagingGroupAgent,
  initTestDb,
  runMigrations,
} from './db/index.js';
import { findSessionForAgent } from './db/sessions.js';
import { requestWake } from './request-wake.js';
import { flushPendingWakes, routeInbound } from './router.js';
import { withExistingMailboxSession } from './session-manager.js';
import { setTypingAdapter, stopTypingRefresh } from './modules/typing/index.js';
import {
  cancelAndWaitForWake,
  currentWakeAbortVersion,
  isWakeVetoed,
  registerWakeVeto,
  trackInflightWake,
} from './wake-guard.js';
import type { InboundEvent } from './channels/adapter.js';

function inboundEvent(id: string, text: string): InboundEvent {
  return {
    channelType: 'whatsapp',
    platformId: 'chat-detached-1',
    threadId: null,
    message: {
      id,
      kind: 'chat',
      content: JSON.stringify({ text }),
      timestamp: new Date().toISOString(),
      isMention: true,
      isGroup: false,
    },
  };
}

describe('detached out-of-tail routeInbound wakes and typing generations', () => {
  beforeEach(async () => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });
    const db = await initTestDb();
    await runMigrations(db);
    const now = new Date().toISOString();
    await createAgentGroup({ id: 'ag-1', name: 'Main', folder: 'main', agent_provider: null, created_at: now });
    await createMessagingGroup({
      id: 'mg-1',
      channel_type: 'whatsapp',
      platform_id: 'chat-detached-1',
      name: 'Chat',
      is_group: 0,
      unknown_sender_policy: 'public',
      created_at: now,
    });
    await createMessagingGroupAgent({
      id: 'mga-1',
      messaging_group_id: 'mg-1',
      agent_group_id: 'ag-1',
      session_mode: 'shared',
      engage_mode: 'pattern',
      engage_pattern: '.',
      sender_scope: 'all',
      ignored_message_policy: 'accumulate',
      priority: 0,
      created_at: now,
    });
    vi.mocked(requestWake).mockReset();
  });

  afterEach(async () => {
    await flushPendingWakes();
    await closeDb();
  });

  it('releases the conversation tail before cold-spawn wake finishes and preserves newer typing when an older wake fails', async () => {
    let resolveWake1!: (woke: boolean) => void;
    let resolveWake2!: (woke: boolean) => void;
    const wakeCalls: string[] = [];
    vi.mocked(requestWake)
      .mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            wakeCalls.push('wake-1');
            resolveWake1 = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            wakeCalls.push('wake-2');
            resolveWake2 = resolve;
          }),
      );

    const endedAnchors: string[] = [];
    setTypingAdapter({
      setTyping: async () => undefined,
      endTyping: async (_ct, _pid, _tid, anchor) => {
        endedAnchors.push(anchor);
      },
    });

    // routeInbound(m1) returns without waiting for wake-1 to finish.
    await routeInbound(inboundEvent('m1', 'first message'));
    expect(wakeCalls).toEqual(['wake-1']);

    // While wake-1 is still stalled on cold spawn, m2 routes immediately through the same conversation tail.
    await routeInbound(inboundEvent('m2', 'second message'));
    expect(wakeCalls).toEqual(['wake-1', 'wake-2']);

    const session = await findSessionForAgent('ag-1', 'mg-1', null);
    expect(session).toBeDefined();
    const pendingIds = await withExistingMailboxSession('ag-1', session!.id, (mailbox) =>
      mailbox.getInboundRecords({ status: 'pending' }).map((row) => row.id),
    );
    expect(pendingIds).toEqual(['m1:ag-1', 'm2:ag-1']);

    // m2 replaced m1's anchor; now wake-1 fails late -> must NOT end m2's live typing anchor!
    expect(endedAnchors).toEqual(['m1']);
    resolveWake1(false);
    await Promise.resolve();
    await Promise.resolve();
    expect(endedAnchors).toEqual(['m1']);

    resolveWake2(true);
    await flushPendingWakes();
    expect(endedAnchors).toEqual(['m1']);
    stopTypingRefresh(session!.id);
    expect(endedAnchors).toEqual(['m1', 'm2']);
  });

  it('supports wake vetoes and cancelAndWaitForWake fencing', async () => {
    const session = {
      id: 'sess-veto-1',
      agent_group_id: 'ag-1',
      messaging_group_id: 'mg-1',
      thread_id: null,
      agent_provider: null,
      status: 'active' as const,
      container_status: 'stopped' as const,
      created_at: new Date().toISOString(),
      last_active: new Date().toISOString(),
    };
    const detach = registerWakeVeto('test:veto', (candidate) => candidate.id === 'sess-veto-1');
    try {
      expect(await isWakeVetoed(session)).toBe(true);
    } finally {
      detach();
    }
    expect(await isWakeVetoed(session)).toBe(false);

    const beforeVersion = currentWakeAbortVersion('sess-veto-1');
    let settled = false;
    let releaseWake!: (value: boolean) => void;
    trackInflightWake(
      'sess-veto-1',
      new Promise<boolean>((resolve) => {
        releaseWake = resolve;
      }).then((value) => {
        settled = true;
        return value;
      }),
    );
    const cancelling = cancelAndWaitForWake('sess-veto-1');
    expect(currentWakeAbortVersion('sess-veto-1')).toBeGreaterThan(beforeVersion);
    expect(settled).toBe(false);
    releaseWake(false);
    await cancelling;
    expect(settled).toBe(true);
  });
});
