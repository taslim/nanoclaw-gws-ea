import { getDb } from '../../db/index.js';
import { deletePendingApproval, getPendingApproval, getSession } from '../../db/sessions.js';
import { getDeliveryAdapter } from '../../delivery.js';
import type { PendingApproval } from '../../types.js';
import { getRegisteredApprovalActions, notifyApprovalResolved } from './primitive.js';
import { editApprovalCard } from './terminal-card.js';

/**
 * Remove a pending request without any channel or mailbox work. A caller can include
 * this in its own transaction and finish the withdrawal after committing.
 */
export async function detachApproval(approvalId: string): Promise<PendingApproval | null> {
  return getDb().transaction(async () => {
    const approval = await getPendingApproval(approvalId);
    if (!approval || approval.status !== 'pending') return null;
    await deletePendingApproval(approvalId);
    return approval;
  });
}

/** Finish a detached approval once, returning whether its original card was edited. */
export async function finishApprovalWithdrawal(
  approval: PendingApproval,
  resolution: string,
  outcome: 'withdrawn' | 'expired' = 'withdrawn',
  // Principal-only instructions never enter the resolution or the requesting agent’s context.
  privateDetails?: string,
): Promise<boolean> {
  const session = approval.session_id ? await getSession(approval.session_id) : undefined;
  const edited = await editApprovalCard(getDeliveryAdapter(), approval, resolution, {
    recordOutcome: !session,
    privateDetails,
  });
  if (session) await notifyApprovalResolved({ approval, session, outcome, userId: '', reason: resolution });
  return edited;
}

/** Withdraw an open request when no surrounding transaction is needed. */
export async function withdrawApproval(approvalId: string, resolution: string): Promise<boolean> {
  const approval = await detachApproval(approvalId);
  if (!approval) return false;
  await finishApprovalWithdrawal(approval, resolution);
  return true;
}

/** Claim expiry with a DB-only transition, before performing channel work. */
export async function expireApproval(approvalId: string, now = new Date().toISOString()): Promise<boolean> {
  const approval = await getDb().transaction(async () => {
    const row = await getPendingApproval(approvalId);
    if (!row || row.status !== 'pending' || !row.expires_at || row.expires_at > now) return null;
    await deletePendingApproval(approvalId);
    return row;
  });
  if (!approval) return false;
  await finishApprovalWithdrawal(approval, 'This request expired.', 'expired');
  return true;
}

/** Module handlers own these rows; other approval systems keep their own sweeps. */
export async function sweepExpiredApprovals(): Promise<void> {
  const now = new Date().toISOString();
  for (const action of getRegisteredApprovalActions()) {
    const expired = await getDb().all<PendingApproval>(
      "SELECT * FROM pending_approvals WHERE action = ? AND status = 'pending' AND expires_at IS NOT NULL AND expires_at <= ?",
      action,
      now,
    );
    for (const row of expired) await expireApproval(row.approval_id, now);
  }
}
