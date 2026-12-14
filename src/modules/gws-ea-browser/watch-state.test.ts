import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { finishApprovalWithdrawalMock } = vi.hoisted(() => ({
  finishApprovalWithdrawalMock: vi.fn(),
}));

vi.mock('../approvals/index.js', async (original) => ({
  ...(await original<typeof import('../approvals/index.js')>()),
  finishApprovalWithdrawal: finishApprovalWithdrawalMock,
}));

import { closeDb, createAgentGroup, createPendingApproval, getDb, initTestDb, runMigrations } from '../../db/index.js';
import type { PendingApproval } from '../../types.js';
import '../gws-ea-profile/index.js';
import './index.js';
import { ErrandControlCoordinator } from './errands.js';
import { finishDetachedWatchCardWithdrawals } from './watch-state.js';

describe('finishDetachedWatchCardWithdrawals', () => {
  const now = '2026-12-14T12:00:00.000Z';

  beforeEach(async () => {
    finishApprovalWithdrawalMock.mockReset();
    await runMigrations(await initTestDb());
    for (const id of ['main', 'browser']) {
      await createAgentGroup({ id, name: id, folder: id, agent_provider: null, created_at: now });
    }
    const created = await new ErrandControlCoordinator(getDb()).createErrand({
      id: 'errand-watch-withdraw',
      threadId: 'system:browser:errand-watch-withdraw',
      sourceAgentGroupId: 'main',
      isMainDelegator: true,
      title: 'Watch withdrawal test',
      goal: 'Verify approval_finished_at stamping',
      identityContext: 'assistant',
      mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
    });
    if (!created.ok) throw new Error(created.message);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await closeDb();
  });

  async function seedWatchAndApproval(watchId: string, approvalId: string): Promise<PendingApproval> {
    await createPendingApproval({
      approval_id: approvalId,
      request_id: `req-${approvalId}`,
      action: 'browser_watch_setup',
      payload: JSON.stringify({ watchId }),
      created_at: now,
      title: 'Watch for availability?',
      options_json: '[]',
    });
    const approval = (await getDb().get<PendingApproval>(
      'SELECT * FROM pending_approvals WHERE approval_id = ?',
      approvalId,
    ))!;
    await getDb().run(
      `INSERT INTO gws_ea_browser_watches (
         id, job_id, site, address, bounds_json, approval_id, approval_json, status, created_at, updated_at, next_check_at
       ) VALUES (?, 'errand-watch-withdraw', 'resy.com', 'https://resy.com/venue', '{}', ?, ?, 'cancelled', ?, ?, ?)`,
      watchId,
      approval.approval_id,
      JSON.stringify(approval),
      now,
      now,
      now,
    );
    return approval;
  }

  it('stamps approval_finished_at only for approvals whose withdrawal succeeded when ignoreWithdrawalErrors is true', async () => {
    const failedApproval = await seedWatchAndApproval('watch-fail', 'appr-watch-fail');
    const okApproval = await seedWatchAndApproval('watch-ok', 'appr-watch-ok');

    finishApprovalWithdrawalMock.mockImplementation(async (approval: PendingApproval) => {
      if (approval.approval_id === 'appr-watch-fail') {
        throw new Error('transient Slack withdrawal failure');
      }
    });

    await finishDetachedWatchCardWithdrawals(
      getDb(),
      [failedApproval, okApproval],
      'Withdrawn: this browser errand was cancelled.',
      'withdrawn',
      { ignoreWithdrawalErrors: true, checkTable: true },
    );

    const rows = await getDb().all<{ id: string; approval_finished_at: string | null }>(
      'SELECT id, approval_finished_at FROM gws_ea_browser_watches ORDER BY id',
    );
    expect(rows).toEqual([
      { id: 'watch-fail', approval_finished_at: null },
      { id: 'watch-ok', approval_finished_at: expect.any(String) },
    ]);
  });

  it('propagates withdrawal errors when ignoreWithdrawalErrors is false or omitted', async () => {
    const failedApproval = await seedWatchAndApproval('watch-prop', 'appr-watch-prop');

    finishApprovalWithdrawalMock.mockRejectedValueOnce(new Error('network error'));

    await expect(
      finishDetachedWatchCardWithdrawals(getDb(), [failedApproval], 'Watch expired.', 'expired'),
    ).rejects.toThrow('network error');

    const row = await getDb().get<{ approval_finished_at: string | null }>(
      'SELECT approval_finished_at FROM gws_ea_browser_watches WHERE id = ?',
      'watch-prop',
    );
    expect(row).toEqual({ approval_finished_at: null });
  });
});
