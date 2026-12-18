import { getDb } from '../../db/index.js';
import {
  createPendingApproval,
  deletePendingApproval,
  getPendingApproval,
  getSession,
  transitionPendingApprovalStatus,
} from '../../db/sessions.js';
import { getDeliveryAdapter } from '../../delivery.js';
import type { PendingApproval } from '../../types.js';
import { getLinkedApprovalHandler, getRegisteredApprovalActions, notifyApprovalResolved } from './primitive.js';
import { editApprovalCard } from './terminal-card.js';

/**
 * Remove a pending request without any channel or mailbox work. A caller can include
 * this in its own transaction and finish the withdrawal after committing.
 */
export async function detachApproval(approvalId: string): Promise<PendingApproval | null> {
  return getDb().transaction(async () => {
    const approval = await getPendingApproval(approvalId);
    if (!approval || approval.status !== 'pending') return null;
    // Linked cards may outlive the decision they present. Revoke them now
    // but retain the channel receipt until the terminal edit is acknowledged.
    if (approval.platform_message_id && getLinkedApprovalHandler(approval.action)) {
      if (!(await transitionPendingApprovalStatus(approvalId, 'pending', 'retiring'))) return null;
      return { ...approval, status: 'retiring' as const };
    }
    await deletePendingApproval(approvalId);
    return approval;
  });
}

/** A linked card reached the channel, but binding its message id lost a
 * race or failed. Revoke it and retain its receipt even if a web answer
 * already removed the request. Never touch the underlying decision. */
export async function retireUnboundCard(approval: PendingApproval, messageId: string): Promise<void> {
  const receipt: PendingApproval = { ...approval, platform_message_id: messageId, status: 'retiring' };
  const db = getDb();
  const saved = await db.transaction(async () => {
    const updated = await db.run(
      `UPDATE pending_approvals SET status = 'retiring', platform_message_id = ?
       WHERE approval_id = ? AND action = ? AND status = 'pending'
         AND (platform_message_id IS NULL OR platform_message_id = ?)`,
      messageId,
      approval.approval_id,
      approval.action,
      messageId,
    );
    return updated.changes === 1 || createPendingApproval(receipt);
  });
  if (saved) await retireApprovalCard(receipt, 'This request is closed.');
}

// The host has one writer. Concurrent recovery and interactive withdrawals
// can share an edit. A crash drops this map, leaving the durable receipt.
const editing = new Map<string, Promise<boolean>>();

/** Retry just the channel edit, never a notification or an approval. */
export function retireApprovalCard(approval: PendingApproval, resolution: string): Promise<boolean> {
  const id = approval.approval_id;
  const existing = editing.get(id);
  if (existing) return existing;
  const attempt = (async () => {
    const row = await getPendingApproval(id);
    if (row?.status !== 'retiring') return false;
    const edited = await editApprovalCard(getDeliveryAdapter(), row, resolution, { recordOutcome: false });
    if (edited) await getDb().run("DELETE FROM pending_approvals WHERE approval_id = ? AND status = 'retiring'", id);
    return edited;
  })().finally(() => editing.delete(id));
  editing.set(id, attempt);
  return attempt;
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
  const edited =
    approval.status === 'retiring'
      ? await retireApprovalCard(approval, resolution)
      : await editApprovalCard(getDeliveryAdapter(), approval, resolution, {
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
    return detachApproval(approvalId);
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
