/**
 * A start the driver refuses on policy fails the same way on every retry, so
 * it must not read like a transient blip. The live case: a bad mount made the
 * driver deny every start, and the only trace was a once-a-minute warning
 * promising that host-sweep would retry.
 */
import fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { prepare } = vi.hoisted(() => ({ prepare: vi.fn() }));
vi.mock('./config.js', async () => {
  const actual = await vi.importActual<typeof import('./config.js')>('./config.js');
  const root = `/tmp/nanoclaw-test-policy-refusal-${process.pid}`;
  return { ...actual, DATA_DIR: `${root}/data`, GROUPS_DIR: `${root}/groups` };
});
vi.mock('./drivers/index.js', () => {
  const driver = { kind: 'fake', listSessions: async () => [], prepare, capabilities: () => ({}) };
  return { getSessionDriver: () => driver, isSessionEventsDriver: () => false };
});
vi.mock('./log.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

import {
  isContainerRunning,
  killContainer,
  resumeGatewaySessionAdmission,
  stopGatewaySessionsForUnavailability,
  wakeContainer,
} from './container-runner.js';
import { getSessionClaim } from './db/coordination.js';
import { ensureContainerConfig } from './db/container-configs.js';
import { initTestDb, closeDb, runMigrations, createAgentGroup, createSession } from './db/index.js';
import { updateSession } from './db/sessions.js';
import { asFailureError, deniedByPolicy } from './drivers/types.js';
import { resetGatewayProvider } from './gateway-providers/index.js';
import { log } from './log.js';
import { failingWork } from './retried-work.js';
import type { Session } from './types.js';

function session(): Session {
  const now = new Date().toISOString();
  return {
    id: 'sess-1',
    agent_group_id: 'ag-1',
    messaging_group_id: null,
    thread_id: null,
    agent_provider: null,
    status: 'active',
    container_status: 'stopped',
    last_active: now,
    created_at: now,
  };
}

beforeEach(async () => {
  vi.clearAllMocks();
  prepare.mockReset();
  resetGatewayProvider({
    kind: 'fixture',
    agentSkills: [],
    sessions: {
      ensure: async () => ({
        contribution: { networkAccess: { endpoint: 'localhost', target: { kind: 'host' as const } } },
      }),
    },
    approvals: { subscribe: async () => {} },
  });
  await runMigrations(await initTestDb());
  await createAgentGroup({
    id: 'ag-1',
    name: 'Test Agent',
    folder: 'test-agent',
    agent_provider: null,
    created_at: new Date().toISOString(),
  });
  await ensureContainerConfig('ag-1');
  await createSession(session());
});

afterEach(async () => {
  resetGatewayProvider();
  await closeDb();
  fs.rmSync(`/tmp/nanoclaw-test-policy-refusal-${process.pid}`, { recursive: true, force: true });
});

const startFailures = (): unknown => failingWork().find(({ text }) => text === 'Container did not start');

describe('wakeContainer when the driver refuses the start', () => {
  it('names the cause of a policy refusal in an error, and does not call it work it retries', async () => {
    const detail = 'mount /install/container/agent-runner/src must be classed install-surface, not allowlisted-extra';
    prepare.mockRejectedValue(deniedByPolicy(detail));

    expect(await wakeContainer(session())).toBe(false);

    expect(startFailures()).toBeUndefined();
    expect(log.error).toHaveBeenCalledWith(
      expect.stringMatching(/refused/i),
      expect.objectContaining({ sessionId: 'sess-1', kind: 'denied-by-policy', detail }),
    );
  });

  it('reports a start that fails and can be retried until one succeeds', async () => {
    const err = asFailureError({ kind: 'runtime-unavailable', retryable: true });
    prepare.mockRejectedValue(err);

    expect(await wakeContainer(session())).toBe(false);

    // Without these, an unrelated failure before the driver was reached would pass too.
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(startFailures()).toMatchObject({ attempts: 1, session: 'sess-1' });
    expect(await wakeContainer(session())).toBe(false);
    expect(startFailures()).toMatchObject({ attempts: 2 });
    expect(log.error).not.toHaveBeenCalled();

    prepare.mockResolvedValueOnce({
      key: { installSlug: 'test', agentGroupId: 'ag-1', sessionId: 'sess-1' },
      name: 'nanoclaw-sess-1',
      start: async () => {},
      stop: async () => {},
      status: async () => ({ phase: 'running' }),
      onTerminal: () => {},
    });
    expect(await wakeContainer(session())).toBe(true);
    expect(startFailures()).toBeUndefined();
    killContainer('sess-1', 'test');
    await vi.waitFor(() => expect(isContainerRunning('sess-1')).toBe(false));
  });

  it('does not report a start that fails while the gateway is closed', async () => {
    prepare.mockRejectedValue(asFailureError({ kind: 'runtime-unavailable', retryable: true }));
    await wakeContainer(session());
    stopGatewaySessionsForUnavailability('bridge lost');
    try {
      expect(await wakeContainer(session())).toBe(false);
      expect(startFailures()).toBeUndefined();
    } finally {
      resumeGatewaySessionAdmission();
    }
  });

  it('aborts startup and cleans up claim and gateway lease if the session closes while prepare is in flight', async () => {
    const release = vi.fn(async () => {});
    resetGatewayProvider({
      kind: 'fixture',
      agentSkills: [],
      sessions: {
        ensure: async () => ({
          contribution: { networkAccess: { endpoint: 'localhost', target: { kind: 'host' as const } } },
          release,
        }),
      },
      approvals: { subscribe: async () => {} },
    });
    const start = vi.fn(async () => {});
    const stop = vi.fn(async () => {});
    prepare.mockImplementationOnce(async () => {
      await updateSession('sess-1', { status: 'closed' });
      return {
        key: { installSlug: 'test', agentGroupId: 'ag-1', sessionId: 'sess-1' },
        name: 'nanoclaw-sess-1',
        start,
        stop,
        status: async () => ({ phase: 'stopped' }),
        onTerminal: () => {},
      };
    });

    expect(await wakeContainer(session())).toBe(false);
    expect(start).not.toHaveBeenCalled();
    expect(stop).toHaveBeenCalledWith('start-failed');
    expect(isContainerRunning('sess-1')).toBe(false);
    expect(release).toHaveBeenCalledOnce();
    expect(await getSessionClaim('sess-1')).toMatchObject({
      claimed_by: null,
      claimed_at: null,
      container_ref: null,
    });
  });
});
