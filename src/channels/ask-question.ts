/**
 * Shared ask_question payload schema + normalization.
 *
 * Producers (host-side approvals, container-side ask_user_question MCP tool)
 * emit an `ask_question` payload. Options may be bare strings for ergonomics,
 * but are normalized here into a consistent shape before delivery, persistence,
 * and rendering.
 */

/** Chat SDK button styles — Slack maps primary→green, danger→red; platforms
 *  without button colors (Telegram) ignore it. */
export type OptionStyle = 'primary' | 'danger' | 'default';

export interface OptionInput {
  label: string;
  selectedLabel?: string;
  value?: string;
  style?: OptionStyle;
  /** Opt in to cancellation by reaction on a host's reject-only payment card. */
  reaction?: 'thumbs_down';
}

export type RawOption = string | OptionInput;

export interface NormalizedOption extends OptionInput {
  selectedLabel: string;
  value: string;
}

export function normalizeOption(raw: RawOption): NormalizedOption {
  if (typeof raw === 'string') {
    return { label: raw, selectedLabel: raw, value: raw };
  }
  const label = raw.label;
  return {
    label,
    selectedLabel: raw.selectedLabel ?? label,
    value: raw.value ?? label,
    style: raw.style === 'primary' || raw.style === 'danger' || raw.style === 'default' ? raw.style : undefined,
    ...(raw.reaction === 'thumbs_down' && raw.value === REJECT_OPTION ? { reaction: raw.reaction } : {}),
  };
}

export function normalizeOptions(raws: RawOption[]): NormalizedOption[] {
  return raws.map(normalizeOption);
}

/**
 * The option values of an approve/reject request, which a channel whose
 * requests are text asks for as yes or no, 👍 or 👎.
 */
export const APPROVE_OPTION = 'approve';
export const REJECT_OPTION = 'reject';
/** A rejection that takes a reason. In words, the reason follows the no. */
export const REJECT_WITH_REASON_OPTION = 'reject_with_reason';

export function approveRejectRequest(
  options: readonly NormalizedOption[],
): { readonly takesReason: boolean } | undefined {
  const values = new Set(options.map((option) => option.value));
  if (!values.has(APPROVE_OPTION) || !values.has(REJECT_OPTION)) return undefined;
  for (const value of values) {
    if (value !== APPROVE_OPTION && value !== REJECT_OPTION && value !== REJECT_WITH_REASON_OPTION) return undefined;
  }
  return { takesReason: values.has(REJECT_WITH_REASON_OPTION) };
}

const CANCEL_PAYMENT_HINT = 'React 👎 to cancel this payment.';

export function paymentCancellation(options: readonly NormalizedOption[], kind: 'approval' | 'question'): boolean {
  return (
    kind === 'approval' &&
    options.length === 1 &&
    options[0].value === REJECT_OPTION &&
    options[0].reaction === 'thumbs_down'
  );
}

/** Text approvals accept a reaction or a quoted reply. A single option requires an exact text answer. */
export function answerInstructions(options: readonly NormalizedOption[], kind: 'approval' | 'question'): string {
  if (paymentCancellation(options, kind)) return CANCEL_PAYMENT_HINT;
  const approval = approveRejectRequest(options);
  if (approval) {
    const hint = 'React 👍 or 👎, or quote this message with yes or no.';
    return approval.takesReason ? hint + ' You can add a reason after no.' : hint;
  }
  if (!options.length) return '';
  if (options.length === 1 && options[0].value === REJECT_OPTION)
    return `Quote this message with “${options[0].label}”.`;
  const list = options.map((option, i) => `${i + 1}. ${option.label}`).join('\n');
  return `${list}\n\nQuote this message with your choice’s number or name.`;
}

export const BROWSER_REQUEST_ORIGIN = 'From your browser task';
export const PRIVATE_PAYMENT_STEP = 'Finish this step in';

/** Text channels echo the original message on replies and reactions, even after its
 * card was replaced. Inspect the whole snapshot before making any excerpt. */
export function requestExcerpt(text: string): string {
  if (text.includes(PRIVATE_PAYMENT_STEP) && text.includes('\n')) return '';
  if (
    text.includes('https://') &&
    (text.includes(BROWSER_REQUEST_ORIGIN) ||
      text.includes("From a website errand I'm working on for you.") ||
      text.includes('Cancel payment') ||
      text.includes(CANCEL_PAYMENT_HINT) ||
      text.includes('Cancel check') ||
      text.includes('Verification link ('))
  )
    return '';
  return text;
}

/** Retire single-use requests without displaying obsolete instructions or private links.
 * A binding decision still shows exactly what the person agreed to. */
export function approvalHistory({
  action,
  title,
  question,
  payload,
}: {
  action: string;
  title: string;
  question: string;
  payload?: string;
}): {
  title: string;
  question: string;
} {
  switch (action) {
    case 'browser_payment_status': {
      // Keep the original decision available through verification, without replaying a private URL.
      const details: unknown = payload ? JSON.parse(payload) : undefined;
      if (typeof details === 'object' && details && 'summary' in details && typeof details.summary === 'string')
        return { title, question: details.summary };
      return { title: 'Payment', question: '' };
    }
    case 'browser_takeover':
      return { title, question: '' };
    default:
      return { title, question };
  }
}

export interface AskQuestionPayload {
  type: 'ask_question';
  questionId: string;
  title: string;
  question: string;
  options: NormalizedOption[];
  /** Set by host delivery on questions an agent asks; their markup is the agent's own and is not escaped. */
  fromAgent?: boolean;
}

/**
 * Longest title plus question an approval request may carry, so it shows in
 * full even where a platform caps a whole card's text, with room for markup
 * escaping to double it. A channel with a lower cap declares its own.
 */
export const MAX_CARD_QUESTION_LENGTH = 2000;

/** A card refused because the platform can't show it in full; the message says why. */
export class CardTooLongError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'CardTooLongError';
  }
}

/** Why a card with this title and question can't be sent, or undefined when it fits. */
export function cardQuestionTooLong(
  title: string,
  question: string,
  max = MAX_CARD_QUESTION_LENGTH,
): string | undefined {
  const length = title.length + question.length;
  if (length <= max) return undefined;
  return `the request is too long to show in full on a card (${length} characters, limit ${max})`;
}
