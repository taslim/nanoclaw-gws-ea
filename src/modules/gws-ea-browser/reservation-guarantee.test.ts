import { useAvailableBrowser } from './testing/browser-runtime.js';
import fs from 'node:fs';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const ROOT = await vi.hoisted(async () => {
  const { tmpdir } = await import('node:os');
  return `${tmpdir()}/browser-guarantee-tests`;
});
vi.mock('../../config.js', async (original) => ({
  ...(await original<typeof import('../../config.js')>()),
  DATA_DIR: ROOT,
}));
vi.mock('../../request-wake.js', () => ({ requestWake: vi.fn(async () => true) }));
import { closeDb, createAgentGroup, createMessagingGroup, getDb, initTestDb, runMigrations } from '../../db/index.js';
import { getDeliveryAction, setDeliveryAdapter } from '../../delivery.js';
import { inboundDbPath } from '../../mailbox/sqlite/paths.js';
import { requestWake } from '../../request-wake.js';
import { resolveSession } from '../../session-manager.js';
import type { PendingApproval, Session } from '../../types.js';
import { finalizeReject } from '../approvals/finalize.js';
import { handleApprovalsResponse, resumeApprovedApprovals } from '../approvals/response-handler.js';
import { bindVerifiedPrincipalUser } from '../gws-ea-profile/db.js';
import '../gws-ea-profile/index.js';
import { upsertUserDm } from '../permissions/db/user-dms.js';
import { upsertUser } from '../permissions/db/users.js';
import './index.js';
import { guaranteeCoversReservation } from './fingerprint.js';
import { reservationGuaranteeRequest } from './reservation-guarantee.js';
import { browserAvailability } from './availability.js';
import { deliverAction as send, refusal } from './testing/delivery-answer.js';
import type { PurchaseBounds, PurchaseFacts } from './fingerprint.js';
const bounds: PurchaseBounds = {
  reservation: {
    venueId: 'bistro-123',
    partySize: 4,
    windowStart: '2026-10-20T18:00:00.000Z',
    windowEnd: '2026-10-20T21:00:00.000Z',
  },
};
const facts: PurchaseFacts = {
  flowId: 'reviewed-reservation',
  site: 'restaurant.example',
  origin: 'https://restaurant.example',
  control: { selector: '#confirm', label: 'Confirm reservation', formAction: 'https://restaurant.example/confirm' },
  account: 'Morgan',
  items: [{ id: 'bistro-123', title: 'Dinner for four', quantity: 1 }],
  currency: 'USD',
  totalMinor: 7500,
  dueNowMinor: 0,
  cardEnding: '4242',
  address: 'Morgan',
  reservation: {
    venueId: 'bistro-123',
    venueName: 'Bistro',
    partySize: 4,
    at: '2026-10-20T19:30:00.000Z',
    endAt: '2026-10-20T21:00:00.000Z',
    timeZone: 'UTC',
  },
  commitments: [
    {
      kind: 'conditional_fee',
      amountMinor: 7500,
      trigger: 'No-show',
      conditionalTrigger: 'no_show',
      cancellationDeadline: '2026-10-19T19:30:00.000Z',
      cancellationTerms: 'Cancel before the deadline for no fee',
      terms: '$75 total if you do not attend',
    },
  ],
};
describe('standing reservation guarantee coverage', () => {
  it('covers only an explicit total ceiling and delegated reservation bounds', () => {
    expect(
      guaranteeCoversReservation({ currency: 'USD', max_total_minor: 10000, revoked_at: null }, facts, bounds),
    ).toBe(true);
    expect(guaranteeCoversReservation(undefined, facts, bounds)).toBe(false);
    expect(guaranteeCoversReservation({ currency: 'USD', max_total_minor: 10000, revoked_at: null }, facts, {})).toBe(
      false,
    );
  });
  it.each(['hold', 'deposit', 'prepayment', 'trial', 'subscription'] as const)(
    'requires separate approval for %s',
    (kind) => {
      expect(
        guaranteeCoversReservation(
          { currency: 'USD', max_total_minor: 10000, revoked_at: null },
          { ...facts, commitments: [{ ...facts.commitments[0], kind }] },
          bounds,
        ),
      ).toBe(false);
    },
  );
  it('does not cover another conditional trigger merely because seller prose mentions no-shows', () => {
    expect(
      guaranteeCoversReservation(
        { currency: 'USD', max_total_minor: 10000, revoked_at: null },
        {
          ...facts,
          commitments: [
            { ...facts.commitments[0], trigger: 'Damage, cancellation or no-show', conditionalTrigger: undefined },
          ],
        },
        bounds,
      ),
    ).toBe(false);
  });
  it('multiplies a per-person fee and rejects currency, unreadable terms, immediate payment and revoked permission', () => {
    const grant = { currency: 'USD', max_total_minor: 10000, revoked_at: null };
    expect(
      guaranteeCoversReservation(
        grant,
        { ...facts, commitments: [{ ...facts.commitments[0], amountMinor: 5000, perPerson: true }] },
        bounds,
      ),
    ).toBe(false);
    expect(guaranteeCoversReservation(grant, { ...facts, currency: 'EUR' }, bounds)).toBe(false);
    expect(guaranteeCoversReservation(grant, { ...facts, dueNowMinor: 1 }, bounds)).toBe(false);
    expect(
      guaranteeCoversReservation(
        grant,
        { ...facts, commitments: [{ ...facts.commitments[0], cancellationDeadline: undefined }] },
        bounds,
      ),
    ).toBe(false);
    expect(guaranteeCoversReservation({ ...grant, revoked_at: '2026-10-19T00:00:00.000Z' }, facts, bounds)).toBe(false);
  });
});

describe('standing reservation guarantees through native host delivery', () => {
  const PRINCIPAL = 'gchat:users/morgan';
  const OPERATOR = 'gchat:users/operator';
  let main: Session;

  beforeEach(async () => {
    useAvailableBrowser();
    fs.rmSync(ROOT, { recursive: true, force: true });
    fs.mkdirSync(`${ROOT}/browser`, { recursive: true, mode: 0o700 });

    process.env.GWS_EA_BROWSER_ROOT = `${ROOT}/browser`;
    await runMigrations(await initTestDb());
    const at = new Date().toISOString();
    for (const id of ['rg-main', 'rg-browser'])
      await createAgentGroup({ id, name: id, folder: id, agent_provider: null, created_at: at });
    await getDb().run(
      `UPDATE gws_ea_profile SET assistant_first_name=COALESCE(assistant_first_name,'Juno'),principal_first_name=COALESCE(principal_first_name,'Morgan'),main_agent_group_id = ?, browser_agent_group_id = ? WHERE singleton = 1`,
      'rg-main',
      'rg-browser',
    );
    await createMessagingGroup({
      id: 'rg-dm',
      channel_type: 'gchat',
      platform_id: 'spaces/morgan',
      name: 'Morgan',
      is_group: 0,
      unknown_sender_policy: 'strict',
      created_at: at,
    });
    await upsertUser({ id: PRINCIPAL, kind: 'gchat', display_name: 'Morgan', created_at: at });
    await upsertUser({ id: OPERATOR, kind: 'gchat', display_name: 'Operator', created_at: at });
    await upsertUserDm({ user_id: PRINCIPAL, channel_type: 'gchat', messaging_group_id: 'rg-dm', resolved_at: at });
    await bindVerifiedPrincipalUser(PRINCIPAL, at);
    setDeliveryAdapter({ deliver: async () => 'guarantee-card' });
    main = (await resolveSession('rg-main', 'rg-dm', null, 'agent-shared')).session;
  });
  afterEach(async () => {
    delete process.env.GWS_EA_BROWSER_ROOT;
    await closeDb();
    fs.rmSync(ROOT, { recursive: true, force: true });
  });

  /** Main proposes a standing guarantee, and the principal's card waits. */
  async function propose(requestId: string, maxTotal: string): Promise<PendingApproval> {
    const proposed = await reservationGuaranteeRequest(
      { action: 'reservation_guarantee', requestId, operation: 'propose', currency: 'USD', max_total: maxTotal },
      main,
      requestId,
    );
    expect(proposed).toEqual({ status: 'awaiting_principal' });
    const [approval] = await getDb().all<PendingApproval>('SELECT * FROM pending_approvals');
    return approval;
  }
  async function answer(approval: PendingApproval, value: 'approve' | 'reject', userId = PRINCIPAL): Promise<void> {
    await handleApprovalsResponse({
      questionId: approval.approval_id,
      value,
      userId,
      channelType: 'gchat',
      platformId: 'spaces/morgan',
      threadId: null,
    });
  }
  /** What the host told main as a system note. */
  function notes(): string[] {
    const db = new Database(inboundDbPath(main.agent_group_id, main.id), { readonly: true });
    try {
      return (db.prepare('SELECT content FROM messages_in ORDER BY seq').all() as Array<{ content: string }>)
        .map((row) => JSON.parse(row.content) as { sender?: string; text?: string })
        .filter((content) => content.sender === 'system')
        .map((content) => content.text ?? '');
    } finally {
      db.close();
    }
  }

  it('requires explicit main proposals and principal approval for any standing guarantee', async () => {
    const handler = getDeliveryAction('reservation_guarantee')!;
    await handler({ action: 'reservation_guarantee', requestId: 'grant-read', operation: 'read' }, main);
    expect(await getDb().all('SELECT * FROM gws_ea_browser_reservation_guarantees')).toEqual([]);
    await handler(
      {
        action: 'reservation_guarantee',
        requestId: 'grant-propose',
        operation: 'propose',
        currency: 'USD',
        max_total: '100.00',
      },
      main,
    );
    const [row] = await getDb().all<PendingApproval>('SELECT * FROM pending_approvals');
    expect(row.approver_user_id).toBe(PRINCIPAL);
    expect(row.title).toBe('Allow cancellation and no-show fees on future reservations?');
    expect(row.question).toContain('Up to $100.00 (USD) per reservation for the whole group. Nothing due at booking.');
    expect(row.question).toContain('Holds, deposits, prepayments, trials, and subscriptions need separate approval.');
    expect(row.question).toContain('This replaces any previous limit. You can withdraw permission at any time.');
    await answer(row, 'approve', OPERATOR);
    expect(await getDb().all('SELECT * FROM gws_ea_browser_reservation_guarantees')).toEqual([]);
    await answer(row, 'approve');
    expect(await getDb().all('SELECT * FROM gws_ea_browser_reservation_guarantees')).toMatchObject([
      { currency: 'USD', max_total_minor: 10000, revoked_at: null },
    ]);
    await handler({ action: 'reservation_guarantee', requestId: 'grant-revoke', operation: 'revoke' }, main);
    expect(
      (await getDb().get<{ revoked_at: string }>('SELECT revoked_at FROM gws_ea_browser_reservation_guarantees'))
        ?.revoked_at,
    ).toBeTruthy();
  });

  it('reads and revokes through delivery without Chrome while refusing new proposals', async () => {
    await answer(await propose('active-before-offline', '100.00'), 'approve');
    await propose('pending-before-offline', '200.00');
    vi.mocked(browserAvailability).mockResolvedValue({ available: false, reason: 'chrome-missing' });

    expect(await send(main, 'reservation_guarantee', { operation: 'read' })).toMatchObject({
      ok: true,
      data: { status: 'active', currency: 'USD', max_total: '100.00' },
    });
    expect(
      refusal(
        await send(main, 'reservation_guarantee', { operation: 'propose', currency: 'USD', max_total: '300.00' }),
      ),
    ).toContain('Browser is unavailable');
    expect(await send(main, 'reservation_guarantee', { operation: 'revoke' })).toMatchObject({
      ok: true,
      data: { status: 'revoked' },
    });
    expect(await getDb().all('SELECT * FROM pending_approvals')).toEqual([]);
    expect(
      await getDb().get(
        'SELECT status FROM gws_ea_browser_guarantee_proposals WHERE request_id=?',
        `${main.id}:pending-before-offline`,
      ),
    ).toEqual({ status: 'withdrawn' });
    expect(await send(main, 'reservation_guarantee', { operation: 'read' })).toMatchObject({
      ok: true,
      data: { status: 'not_configured' },
    });
  });

  it.each([
    ['JPY', '100', 100],
    ['KWD', '1.234', 1234],
  ] as const)(
    'preserves a principal-confirmed %s guarantee in its currency units',
    async (currency, maximum, minor) => {
      const handler = getDeliveryAction('reservation_guarantee')!;
      await handler(
        {
          action: 'reservation_guarantee',
          requestId: 'currency-proposal',
          operation: 'propose',
          currency,
          max_total: maximum,
        },
        main,
      );
      const [row] = await getDb().all<PendingApproval>('SELECT * FROM pending_approvals');
      expect(row).toBeDefined();
      expect(row.question).toContain(`(${currency}) per reservation for the whole group`);
      expect(row.question).toContain(maximum);
      await answer(row, 'approve');
      expect(await getDb().get('SELECT currency,max_total_minor FROM gws_ea_browser_reservation_guarantees')).toEqual({
        currency,
        max_total_minor: minor,
      });
      expect(await reservationGuaranteeRequest({ operation: 'read' }, main, 'currency-read')).toMatchObject({
        status: 'active',
        currency,
        max_total: maximum,
      });
    },
  );

  it('tells main the principal declined, and that a reservation with a fee still comes to them on its own card', async () => {
    await answer(await propose('first', '100.00'), 'reject');
    const note = notes().at(-1) ?? '';
    expect(note).toBe(
      'The principal declined to allow reservation guarantees of up to $100.00 (USD). A reservation with a cancellation or no-show fee still goes to them on its own card.',
    );
    expect(note).not.toMatch(/admin|browser_reservation_guarantee|guarantee-[0-9a-f]|appr-/u);
    expect(await getDb().all('SELECT * FROM gws_ea_browser_reservation_guarantees')).toEqual([]);
  });

  it('carries the reason the principal gave, and keeps the guarantee they already allow', async () => {
    await answer(await propose('first', '50.00'), 'approve');
    await finalizeReject(await propose('raise', '200.00'), PRINCIPAL, { reason: 'keep it at fifty' });
    expect(notes().at(-1)).toBe(
      'The principal declined to allow reservation guarantees of up to $200.00 (USD): "keep it at fifty". The guarantee they already allow, up to $50.00 (USD), stays as it is.',
    );
    expect(await getDb().all('SELECT max_total_minor FROM gws_ea_browser_reservation_guarantees')).toEqual([
      { max_total_minor: 5000 },
    ]);
  });

  it('wakes main with a triggering system note once when the principal approves a standing guarantee', async () => {
    const wake = vi.mocked(requestWake);
    wake.mockClear();
    const approval = await propose('wake-on-approve', '86.13');
    await answer(approval, 'approve');
    const db = new Database(inboundDbPath(main.agent_group_id, main.id), { readonly: true });
    let rows: Array<{ id: string; trigger: number; content: string }>;
    try {
      rows = db.prepare('SELECT id, trigger, content FROM messages_in ORDER BY seq').all() as Array<{
        id: string;
        trigger: number;
        content: string;
      }>;
    } finally {
      db.close();
    }
    const approvalRows = rows.filter((row) => row.id === `appr-approve-${approval.approval_id}`);
    expect(approvalRows).toHaveLength(1);
    expect(approvalRows[0].trigger).toBe(1);
    const note = (JSON.parse(approvalRows[0].content) as { text?: string }).text ?? '';
    expect(note).toBe('The principal approved standing reservation guarantees of up to $86.13 (USD).');
    expect(note).not.toMatch(/admin|browser_reservation_guarantee|guarantee-[0-9a-f]|appr-/u);
    expect(wake).toHaveBeenCalledWith(expect.objectContaining({ id: main.id }), 'approval-response');

    // Replaying an approved row after restart does not duplicate the approval note.
    await getDb().run(
      `INSERT INTO pending_approvals(approval_id,session_id,request_id,action,payload,created_at,channel_type,platform_id,title,question,options_json,status,approver_user_id)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,'approved',?)`,
      approval.approval_id,
      approval.session_id,
      approval.request_id,
      approval.action,
      approval.payload,
      approval.created_at,
      approval.channel_type,
      approval.platform_id,
      approval.title,
      approval.question,
      approval.options_json,
      approval.approver_user_id,
    );
    await resumeApprovedApprovals();
    const replayDb = new Database(inboundDbPath(main.agent_group_id, main.id), { readonly: true });
    try {
      const count = replayDb
        .prepare('SELECT COUNT(*) AS count FROM messages_in WHERE id = ?')
        .get(`appr-approve-${approval.approval_id}`) as { count: number };
      expect(count.count).toBe(1);
    } finally {
      replayDb.close();
    }

    // Even if restart replay runs after the proposal's expires_at, an already-committed grant still completes its wake note.
    const expiredNoteDb = new Database(inboundDbPath(main.agent_group_id, main.id));
    try {
      expiredNoteDb.prepare('DELETE FROM messages_in WHERE id = ?').run(`appr-approve-${approval.approval_id}`);
    } finally {
      expiredNoteDb.close();
    }
    await getDb().run(
      'UPDATE gws_ea_browser_guarantee_proposals SET expires_at = ? WHERE approval_id = ?',
      new Date(Date.now() - 60_000).toISOString(),
      approval.approval_id,
    );
    await getDb().run(
      `INSERT INTO pending_approvals(approval_id,session_id,request_id,action,payload,created_at,channel_type,platform_id,title,question,options_json,status,approver_user_id)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,'approved',?)`,
      approval.approval_id,
      approval.session_id,
      approval.request_id,
      approval.action,
      approval.payload,
      approval.created_at,
      approval.channel_type,
      approval.platform_id,
      approval.title,
      approval.question,
      approval.options_json,
      approval.approver_user_id,
    );
    await resumeApprovedApprovals();
    const recoveredDb = new Database(inboundDbPath(main.agent_group_id, main.id), { readonly: true });
    try {
      const recovered = recoveredDb
        .prepare('SELECT trigger FROM messages_in WHERE id = ?')
        .get(`appr-approve-${approval.approval_id}`) as { trigger: number } | undefined;
      expect(recovered).toEqual({ trigger: 1 });
    } finally {
      recoveredDb.close();
    }
  });
});
