import { getDb } from '../../db/connection.js';
import { getPendingApproval, getSession } from '../../db/sessions.js';
import { getMessagingGroup } from '../../db/messaging-groups.js';
import { isRecord } from '../../gws-ea/validation.js';
import { log } from '../../log.js';
import type { PendingApproval } from '../../types.js';
import {
  detachApproval,
  finishApprovalWithdrawal,
  registerApprovalHandler,
  requestApproval,
} from '../approvals/index.js';
import { queueApprovalCardRetirement } from '../approvals/lifecycle.js';
import { quoted } from '../approvals/request-text.js';
import { isVerifiedPrincipalUser, principalApproverUserId } from '../gws-ea-profile/db.js';
import { getUserDm } from '../permissions/db/user-dms.js';
import type { BrowserChatApproval } from './actions.js';
import {
  ErrandControlCoordinator,
  type BrowserActionEffect,
  type BrowserDecisionRow,
  type BrowserErrandRow,
} from './errands.js';
import type { BrowserJudgeVerdict, ObservedActionKind } from './judge.js';
import { ERRAND_PAYMENT_ORIGIN_LINE, amountToMinor, formatMoney } from './payment-types.js';
import { formatPrincipalTime, safePrincipalClock } from './takeover-clock.js';

export const BROWSER_CONFIRMATION = 'browser_confirm_action';

export interface BrowserConfirmation {
  readonly site: string;
  readonly control: string;
  readonly consequence: string;
  readonly total?: string;
}

const declaredConsequences: Partial<Record<BrowserActionEffect, string>> = {
  accept_terms: 'This may accept terms or give consent.',
  book: 'This may confirm a booking.',
  guarantee: 'This may guarantee a reservation.',
  submit_unpaid: 'This may submit the form.',
  send: 'This may send a message.',
};
const consequences: Partial<Record<ObservedActionKind, string>> = {
  submit_order_or_booking: 'This may place an order or confirm a booking.',
  accept_terms_or_consent: 'This may accept terms or give consent.',
  send_message_or_post: 'This may send a message or publish a post.',
  delete_or_cancel: 'This may delete or cancel something.',
  form_fill_or_select: 'This may change the form.',
  browse_or_filter: 'This will change what the page shows.',
};

const containsLink = /(?:https?:|www\.|[?#]\S+=|\S+\.\w+\/\S*)/iu;

/** Unknown or rounded amounts cannot authorize a booking on either surface. */
export function confirmationAmount(
  verdict: BrowserJudgeVerdict,
): { readonly currency: string; readonly minor: number } | 'ambiguous' | undefined {
  const total = verdict.visible_total;
  const currency = verdict.visible_currency?.toUpperCase();
  if (total == null && !currency) return undefined;
  if (total == null || !currency || !/^[A-Z]{3}$/u.test(currency)) return 'ambiguous';
  const minor = amountToMinor(total, currency);
  return minor === undefined ? 'ambiguous' : { currency, minor };
}

export function describeConfirmation(
  origin: string,
  control: string,
  effect: BrowserActionEffect,
  verdict: BrowserJudgeVerdict,
): BrowserConfirmation | undefined {
  if (!control.trim() || control.length > 100 || containsLink.test(control)) return undefined;
  const url = URL.parse(origin);
  if (!url || !/^https?:$/u.test(url.protocol)) return undefined;
  if (effect === 'pay_via_pay_tool' || verdict.recurring_terms_visible) return undefined;
  const observed = consequences[verdict.observed_action];
  if (!observed) return undefined;
  const lowRisk = verdict.observed_action === 'browse_or_filter' || verdict.observed_action === 'form_fill_or_select';
  const consequence = (lowRisk && declaredConsequences[effect]) || observed;
  const site = url.hostname;
  const amount = confirmationAmount(verdict);
  if (amount === 'ambiguous') return undefined;
  if (!amount) return { site, control, consequence };
  return { site, control, consequence, total: `${formatMoney(amount.minor, amount.currency)} ${amount.currency}` };
}

async function currentRecipient(approval: PendingApproval): Promise<boolean> {
  const { approver_user_id: userId, channel_type: channel } = approval;
  if (!userId || !channel || !(await isVerifiedPrincipalUser(userId))) return false;
  const dm = await getUserDm(userId, channel);
  const group = dm && (await getMessagingGroup(dm.messaging_group_id));
  return (
    !!group &&
    !group.is_group &&
    !group.detached_at &&
    group.channel_type === channel &&
    group.platform_id === approval.platform_id &&
    group.instance === approval.instance
  );
}

registerApprovalHandler(
  BROWSER_CONFIRMATION,
  {
    async bind(approval) {
      if (!(await currentRecipient(approval))) return false;
      const payload: unknown = JSON.parse(approval.payload);
      if (!isRecord(payload) || typeof payload.decisionId !== 'string') return false;
      const result = await getDb().run(
        `UPDATE gws_ea_browser_decisions SET approval_id = ?
       WHERE id = ? AND kind = 'judge_confirm' AND status = 'open' AND (approval_id IS NULL OR approval_id = ?)
         AND binding_json IS NOT NULL AND expires_at = ? AND expires_at > ?
         AND EXISTS (SELECT 1 FROM gws_ea_browser_errands e JOIN sessions s ON s.id = e.browser_session_id
                     WHERE e.id = gws_ea_browser_decisions.errand_id AND e.controller = 'awaiting_decision'
                       AND e.control_epoch = gws_ea_browser_decisions.control_epoch
                       AND e.mandate_revision = gws_ea_browser_decisions.mandate_revision
                       AND s.id = ? AND s.status = 'active')`,
        approval.approval_id,
        payload.decisionId,
        approval.approval_id,
        approval.expires_at,
        new Date().toISOString(),
        approval.session_id,
      );
      return result.changes === 1;
    },
    async decide(approval, userId, choice) {
      if (userId !== approval.approver_user_id || !(await currentRecipient(approval))) return 'refused';
      const decision = await getDb().get<BrowserDecisionRow>(
        `SELECT d.* FROM gws_ea_browser_decisions d JOIN gws_ea_browser_errands e ON e.id = d.errand_id
       JOIN sessions s ON s.id = e.browser_session_id
       WHERE d.approval_id = ? AND d.kind = 'judge_confirm' AND d.status = 'open'
         AND e.controller = 'awaiting_decision' AND e.control_epoch = d.control_epoch
         AND e.mandate_revision = d.mandate_revision AND s.id = ? AND s.status = 'active'`,
        approval.approval_id,
        approval.session_id,
      );
      if (!decision) return 'ignored';
      const answered = await new ErrandControlCoordinator(getDb()).answerDecision({
        errandId: decision.errand_id,
        decisionId: decision.id,
        expectedEpoch: decision.control_epoch,
        answer: { choice: choice === 'approve' ? 'Approve' : 'Deny' },
      });
      return answered.ok ? 'accepted' : 'ignored';
    },
  },
  { rejectionNote: () => null },
);

// Rotate global sweeps past the last admitted receipt. Otherwise the same
// failing cards could take every free transport slot on every pass.
let retirementCursor = '';

/** A control transfer, cancellation or restart can invalidate a decision
 * without anyone answering its card. A closed decision never reopens. */
export async function retireClosedDecisionCards(errandId?: string): Promise<void> {
  const db = getDb();
  if (!(await db.hasTable('pending_approvals')) || !(await db.hasTable('gws_ea_browser_decisions'))) return;
  // An unbound post can have a cleanup receipt after the decision has
  // switched to web-only. The global sweep must still find that card.
  const cards = await db.all<PendingApproval & { decision_status: BrowserDecisionRow['status'] | null }>(
    `SELECT p.*, d.status AS decision_status FROM pending_approvals p
     LEFT JOIN gws_ea_browser_decisions d ON d.approval_id = p.approval_id
     WHERE ((p.action = ? AND p.status = 'retiring') OR (p.status = 'pending' AND d.status <> 'open'))
     ${errandId ? ' AND d.errand_id = ?' : 'ORDER BY CASE WHEN p.approval_id > ? THEN 0 ELSE 1 END, p.approval_id'}`,
    BROWSER_CONFIRMATION,
    errandId || retirementCursor,
  );
  for (const card of cards) {
    const expired = card.decision_status === 'expired';
    const label = expired
      ? 'Decision expired.'
      : card.decision_status === 'answered'
        ? 'Decision recorded.'
        : 'This request is closed.';
    try {
      if (card.status === 'retiring') {
        if (queueApprovalCardRetirement(card, label) && !errandId) retirementCursor = card.approval_id;
        continue;
      }
      const detached = await detachApproval(card.approval_id);
      if (detached) await finishApprovalWithdrawal(detached, label, expired ? 'expired' : 'withdrawn');
      // eslint-disable-next-line no-catch-all/no-catch-all -- Retry the receipt on a later sweep without blocking other cards.
    } catch {
      log.warn('Browser decision card cleanup deferred', { approvalId: card.approval_id });
    }
  }
}

// Only this process can still be waiting on its channel adapter. After a
// restart an unacknowledged post has no usable receipt and must fall back to web.
const posting = new Set<string>();

// The host may have exited between inserting the linked row and recording
// the channel receipt. Never resend an uncertain delivery or leave a live
// approval in the inbox for which the host cannot identify the message.
export async function recoverInterruptedConfirmationPosts(): Promise<void> {
  const db = getDb();
  if (!(await db.hasTable('pending_approvals'))) return;
  await db.transaction(async () => {
    const interrupted = await db.all<{ id: string; approval_id: string }>(
      `SELECT d.id, p.approval_id FROM pending_approvals p
       JOIN gws_ea_browser_decisions d ON d.approval_id = p.approval_id
       WHERE p.action = ? AND p.status = 'pending' AND p.platform_message_id IS NULL AND d.status = 'open'`,
      BROWSER_CONFIRMATION,
    );
    for (const row of interrupted) {
      if (posting.has(row.id)) continue;
      // The missing receipt on a still-linked open decision is durable work
      // for the post-startup sweep. Clear the link only once the worker knows.
      await detachApproval(row.approval_id);
    }
  });
}

export async function interruptedConfirmations(): Promise<BrowserDecisionRow[]> {
  const db = getDb();
  if (!(await db.hasTable('pending_approvals'))) return [];
  const rows = await db.all<BrowserDecisionRow>(
    `SELECT d.* FROM gws_ea_browser_decisions d
     WHERE d.kind = 'judge_confirm' AND d.status = 'open' AND d.approval_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM pending_approvals p WHERE p.approval_id = d.approval_id AND p.status = 'pending')`,
  );
  return rows.filter((row) => !posting.has(row.id));
}

export async function publishConfirmation<T>(
  decisionId: string,
  signal: AbortSignal,
  publish: () => Promise<T>,
): Promise<T | undefined> {
  if (signal.aborted) return undefined;
  posting.add(decisionId);
  // A takeover waits for Playwright to drain, never for a slow channel. The
  // post owns its cleanup through the receipt, even if the caller has left.
  const work = publish().finally(() => posting.delete(decisionId));
  let abort!: () => void;
  const interrupted = new Promise<undefined>((resolve) => {
    abort = () => resolve(undefined);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
  try {
    return await Promise.race([work, interrupted]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

export async function decisionChatApproval(decision: BrowserDecisionRow): Promise<BrowserChatApproval | undefined> {
  if (decision.kind !== 'judge_confirm') return undefined;
  if (posting.has(decision.id)) return 'sending';
  const card = decision.approval_id ? await getPendingApproval(decision.approval_id) : undefined;
  return card?.status === 'pending' &&
    card.action === BROWSER_CONFIRMATION &&
    card.platform_message_id &&
    card.expires_at &&
    Date.parse(card.expires_at) > Date.now() &&
    (await currentRecipient(card))
    ? 'sent'
    : 'unavailable';
}

/** One presentation of the existing browser decision. No navigation URL, page
 * text other than the quoted control, or model rationale enters the DM. */
export async function postBrowserConfirmation(
  errand: BrowserErrandRow,
  decision: BrowserDecisionRow,
  confirmation: BrowserConfirmation,
): Promise<BrowserChatApproval> {
  const id = await sendConfirmation(errand, decision, confirmation).catch((error: unknown) => {
    log.warn('Unable to post browser confirmation', { decisionId: decision.id, error });
    return null;
  });
  if (id) return 'sent';
  await getDb().run(
    `UPDATE gws_ea_browser_decisions SET approval_id = NULL
     WHERE id = ? AND status = 'open' AND NOT EXISTS (
       SELECT 1 FROM pending_approvals p WHERE p.approval_id = gws_ea_browser_decisions.approval_id AND p.status = 'pending')`,
    decision.id,
  );
  return 'unavailable';
}

async function sendConfirmation(
  errand: BrowserErrandRow,
  decision: BrowserDecisionRow,
  confirmation: BrowserConfirmation,
): Promise<string | null> {
  if (!errand.browser_session_id || !decision.expires_at) return null;
  const session = await getSession(errand.browser_session_id);
  const approverUserId = await principalApproverUserId();
  if (!approverUserId || session?.status !== 'active') return null;
  const deadline = formatPrincipalTime(await safePrincipalClock(), decision.expires_at);
  const { site, control, consequence, total } = confirmation;
  const lead = containsLink.test(errand.title) ? 'May' : `For ${quoted(errand.title, 120)}, may`;
  const question = [
    `${lead} I select ${quoted(control, 100)} on ${site}?`,
    consequence,
    ...(total ? [`The page shows ${total}.`] : []),
    `This allows one action until ${deadline}. Any payment needs separate authorization.`,
  ].join('\n');
  return requestApproval({
    session,
    linkedApprovalId: decision.approval_id ?? undefined,
    approverUserId,
    agentName: 'Browser',
    action: BROWSER_CONFIRMATION,
    payload: { decisionId: decision.id },
    title: 'Confirm a browser action',
    question,
    expiresAt: decision.expires_at,
    originLine: ERRAND_PAYMENT_ORIGIN_LINE,
  });
}
