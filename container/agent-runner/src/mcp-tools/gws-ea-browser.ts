/** The sealed browser agent's 6 host tools. */
import { requestTool } from '../action-request.js';
import { stageFiles } from './gws-ea-email.js';
import { registerTools } from './server.js';

export const BROWSER_REQUEST_TIMEOUT_MS = 120_000;

const REF_FIELDS = {
  ref: { type: 'string', pattern: '^(?:f\\d+)?e\\d+$', description: 'The element ref from the latest observation.' },
  generation: { type: 'integer', minimum: 1, description: 'The generation of that observation.' },
} as const;

const REF = {
  type: 'object',
  properties: REF_FIELDS,
  required: ['ref', 'generation'],
  additionalProperties: false,
} as const;

const DECLARED_EFFECT = {
  type: 'string',
  enum: [
    'navigate',
    'fill',
    'choose',
    'accept_terms',
    'book',
    'submit_unpaid',
    'guarantee',
    'send',
    'pay_via_pay_tool',
  ],
  description:
    'Honest declared consequence of this action. The host checks this against the errand mandate and verifies risky actions visually before clicking.',
} as const;

const DATE_TIME = {
  type: 'string',
  format: 'date-time',
  description: 'An ISO date and time with a UTC offset.',
} as const;

const WINDOW = {
  type: 'object',
  properties: { start: DATE_TIME, end: DATE_TIME },
  required: ['start', 'end'],
  additionalProperties: false,
} as const;

const NO_REPEAT =
  'After a timeout, check request_status before doing anything else; do not repeat this call because the first may still act.';

function action(kind: string, properties: Record<string, object> = {}, required: readonly string[] = []) {
  return {
    type: 'object',
    properties: { kind: { const: kind }, ...properties },
    required: ['kind', ...required],
    additionalProperties: false,
  };
}

export const browser = requestTool({
  name: 'browser',
  description:
    'Run ordered actions in this errand’s host browser on any public site. Stops on first failure or main-frame navigation with a generation-stamped ARIA observation wrapped in per-response untrusted delimiters. ' +
    'Active modals are scoped under [MODAL ACTIVE], newly appeared interactive elements carry *, and unnamed icon controls carry hint annotations. ' +
    'Viewport JPEG screenshots attach automatically on navigation, tab changes, not_actionable stops, and post-takeover reconciliation (suppressed while secret fields taint the document); pass annotate=true on observe for host-composited [eN] Set-of-Marks labels. ' +
    'The host answers native pop-ups and lists them in dialogs: it closes notices and declines a question, asking the principal first when an action needs a yes. ' +
    'Popup tabs never steal your active tab: inspect opened_by_last_action and switch explicitly with tabs. ' +
    'Mutating actions require a declared effect from the closed enum. ' +
    'Outcomes (8): completed; navigated (inspect observation); stale_ref (generation_mismatch, document_changed, frame_changed, ref_not_found, observation_raced, toctou_target_drifted — observe fresh); ' +
    'not_actionable (target_covered, target_hidden, target_disabled, target_detached, actionability_timeout — inspect screenshot/observation and resolve prerequisite); ' +
    'needs_principal (judge_confirm — the host has asked the principal and performs the action itself once they approve; not_agent_controlled, effect_outcome_unknown, modal_dialog, modal_filechooser); ' +
    'With decision_id, the request is already open. While chat_approval is sending or sent, wait for the host to tell you the result. Otherwise report the block once. Stop on decline or expiry. ' +
    'blocked_policy (use_pay — nothing was pressed, call pay with the same control as target; judge_veto, halted_repeated_veto — read the detail and take another way or report; undisclosed_private_value — the detail names the value and site to report; spend_forbidden, effect_forbidden, reconciliation_required, errand_terminal); ' +
    'waiting_for_profile (another errand holds the shared profile — wait for wake); transient_error (judge_unavailable, stale_epoch or transport error — observe before retrying). ' +
    'After principal takeover handback, only observe is allowed until you call exit_reconciliation with what you found. ' +
    NO_REPEAT,
  properties: {
    actions: {
      type: 'array',
      minItems: 1,
      description: 'Ordered actions executed in this request; later actions do not run after a stop or navigation.',
      items: {
        oneOf: [
          action(
            'navigate',
            {
              url: { type: 'string', format: 'uri', description: 'The public HTTP or HTTPS URL to open.' },
              effect: DECLARED_EFFECT,
            },
            ['url'],
          ),
          action('observe', {
            within: {
              ...REF,
              description: 'Optional ref from the latest observation to focus on one subtree; must be the last action.',
            },
            annotate: {
              type: 'boolean',
              description: 'When true, attach a host-composited Set-of-Marks [eN] JPEG overlay.',
            },
          }),
          action(
            'tabs',
            {
              operation: { type: 'string', enum: ['list', 'select', 'close'] },
              tab_id: { type: 'string', description: 'Target tab id for select or close.' },
            },
            ['operation'],
          ),
          action('click', { ...REF_FIELDS, effect: DECLARED_EFFECT }, ['ref', 'generation', 'effect']),
          action(
            'click',
            {
              x: { type: 'number', minimum: 0, description: 'X coordinate in pixels, as in the latest screenshot.' },
              y: { type: 'number', minimum: 0, description: 'Y coordinate in pixels, as in the latest screenshot.' },
              effect: DECLARED_EFFECT,
            },
            ['x', 'y', 'effect'],
          ),
          action('hover', REF_FIELDS, ['ref', 'generation']),
          action(
            'type',
            {
              ...REF_FIELDS,
              text: { type: 'string', description: 'Ordinary text to enter; never passwords or card numbers.' },
              effect: DECLARED_EFFECT,
            },
            ['ref', 'generation', 'text', 'effect'],
          ),
          action(
            'select',
            {
              ...REF_FIELDS,
              value: { type: 'string', description: 'Option value or label to select.' },
              effect: DECLARED_EFFECT,
            },
            ['ref', 'generation', 'value', 'effect'],
          ),
          action(
            'key',
            {
              ...REF_FIELDS,
              key: {
                type: 'string',
                pattern:
                  '^(?:(?:Shift\\+)?(?:Enter|Space|Tab|Escape|Backspace|Delete|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|Home|End|PageUp|PageDown)|(?:Control|Meta)\\+[aA])$',
                description: 'One allowed navigation, activation, or editing key; clipboard shortcuts are refused.',
              },
              effect: DECLARED_EFFECT,
            },
            ['key', 'effect'],
          ),
          action(
            'scroll',
            {
              direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
              amount: { type: 'number', exclusiveMinimum: 0, description: 'Pixels to scroll; defaults to 600.' },
            },
            ['direction'],
          ),
          action('wait', {
            text: { type: 'string', description: 'Visible text to wait for.' },
            ms: { type: 'integer', minimum: 1, maximum: 30_000, description: 'Fixed delay in milliseconds.' },
            timeout_ms: { type: 'integer', minimum: 1, description: 'Maximum wait within remaining host budget.' },
          }),
          action(
            'upload',
            {
              ...REF_FIELDS,
              path: { type: 'string', description: 'A regular file in this errand’s session inbox.' },
              effect: DECLARED_EFFECT,
            },
            ['ref', 'generation', 'path', 'effect'],
          ),
          action('download', { ...REF_FIELDS, effect: DECLARED_EFFECT }, ['ref', 'generation', 'effect']),
          action(
            'exit_reconciliation',
            {
              summary: {
                type: 'string',
                minLength: 1,
                description: 'Plain summary of what you observed after handback.',
              },
              confirmation_found: {
                type: 'boolean',
                description: 'True only when the live page visibly confirms the completed order or booking.',
              },
              proof: {
                type: 'object',
                description:
                  'Structured confirmation facts (reference, total, merchant) when confirmation_found is true.',
              },
            },
            ['summary'],
          ),
        ],
      },
    },
    budget_ms: {
      type: 'integer',
      minimum: 1,
      maximum: 100_000,
      default: 90_000,
      description: 'Host budget from acceptance, shorter than this tool’s 120-second timeout.',
    },
  },
  required: ['actions'],
  additionalProperties: false,
  repeatable: false,
  timeoutMs: BROWSER_REQUEST_TIMEOUT_MS,
});

export const fillCredentials = requestTool({
  name: 'fill_credentials',
  description:
    'Ask the host to fill sign-in credentials, emailed verification codes/links, or authorized assistant account signups/rotations without exposing secret bytes to you. ' +
    'Strictly scoped to this errand’s identity_context: guest errands return wrong_identity; assistant errands fill only assistant logins/aliases; principal errands fill only saved principal logins (never create_or_rotate). ' +
    'Modes: saved_login (item_handle + username and/or password + submit); email_code_or_link (step 1: email_field to fill assistant web alias and watch inbox; step 2: code_field + submit or empty for magic link); create_or_rotate (authority + operation submit/verify/reconcile). ' +
    'Outcomes: filled, submitted, cleared_after_submit, code_filled, link_opened, continued, account_created, password_changed, wrong_identity, origin_mismatch, no_item_for_site, vault_unavailable, alias_unavailable, nothing_arrived, not_watched, ambiguous, code_field_needed, account_exists, password_rejected, current_password_rejected, verification_requested, not_owned, outcome_unknown, inconclusive, site_busy. ' +
    NO_REPEAT,
  properties: {
    mode: { type: 'string', enum: ['saved_login', 'email_code_or_link', 'create_or_rotate'] },
    item_handle: { type: 'string', description: 'For saved_login: opaque login handle listed for this site.' },
    username: REF,
    password: REF,
    submit: REF,
    email_field: REF,
    code_field: REF,
    authority: { type: 'string', description: 'For create_or_rotate: credential authority id.' },
    operation: { type: 'string', enum: ['submit', 'verify', 'reconcile'] },
    current_password: REF,
    new_password: REF,
    confirmation: REF,
    activate: REF,
  },
  required: ['mode'],
  additionalProperties: false,
  repeatable: false,
  timeoutMs: BROWSER_REQUEST_TIMEOUT_MS,
});

export const pay = requestTool({
  name: 'pay',
  description:
    'Complete any checkout or booking that costs money, or reconcile an attempt whose outcome is unknown. Point target at the button that places the order and give the charge as the page shows it. ' +
    'The host checks that against the page, shows the principal an approval card, then presses the button itself and tells you the result. ' +
    'Set summary.payment_method when the site already holds how it will be paid: a saved card, a balance, or paying at the venue. Leave it out when the page has an empty card form, which the host fills with a one-time card. ' +
    'Outcomes: placed, not_placed, awaiting_principal, awaiting_external_approval, requires_action, requires_action_restart, payment_declined, lpt_exchange_failed, card_needed, unconfirmed, merchant_reported_paid, facts_incomplete, stopped (not_a_checkout — the control only leads to the next step, so click it with browser; total_unreadable, judge_unavailable, or another detail to act on), confirmed_placed, confirmed_not_placed, inconclusive, checkout_changed, checkout_lapsed, checkout_changing, expired, withdrawn, waiting_on_earlier, site_purchase_blocked. ' +
    NO_REPEAT,
  properties: {
    operation: { type: 'string', enum: ['commit', 'reconcile'], default: 'commit' },
    target: REF,
    attempt_id: { type: 'string', description: 'Unresolved attempt id; required only for reconcile.' },
    confirmation_found: {
      type: 'boolean',
      description: 'For reconcile: true only when the live page or the site’s order history shows this order.',
    },
    proof: {
      type: 'object',
      description: 'For reconcile with confirmation_found: what shows it, such as the reference, date and total.',
    },
    watch_id: { type: 'string', description: 'Optional armed watch id when committing a watch-triggered booking.' },
    summary: {
      type: 'object',
      description: 'Declared checkout facts read from the page, verified visually by the host.',
      properties: {
        merchant: { type: 'string', minLength: 1, maxLength: 160 },
        total: { type: 'string', pattern: '^\\d+(\\.\\d+)?$' },
        currency: { type: 'string', pattern: '^[A-Za-z]{3}$' },
        items: {
          type: 'array',
          items: { type: 'string', minLength: 1, maxLength: 120 },
          minItems: 1,
          maxItems: 20,
        },
        recurring: {
          type: 'object',
          properties: {
            interval: { type: 'string', enum: ['day', 'week', 'month', 'year'] },
            interval_count: { type: 'integer', minimum: 1, maximum: 365, default: 1 },
          },
          required: ['interval'],
          additionalProperties: false,
        },
        cancellation_terms: { type: 'string', maxLength: 500 },
        payment_method: {
          type: 'string',
          minLength: 1,
          maxLength: 160,
          description:
            'How the site will take payment without a card entry, as it shows it, such as “Visa ending 4242”.',
        },
      },
      required: ['merchant', 'total', 'currency', 'items'],
      additionalProperties: false,
    },
  },
  required: [],
  additionalProperties: false,
  repeatable: false,
  timeoutMs: BROWSER_REQUEST_TIMEOUT_MS,
});

export const requestPrincipal = requestTool({
  name: 'request_principal',
  description:
    'Use only when you need the principal to answer a question (decide), act on the page (takeover), or settle an unknown post-takeover outcome (unknown_disposition). ' +
    'Do not use this when browser already returned a decision_id. Opens a decision on the browser page without sending a chat message. On awaiting_principal, use errand_report once with status blocked to tell the delegating agent what the principal needs to do, then wait for the host’s reply or handback notice. ' +
    'Outcomes: awaiting_principal (with decision_id and browser_url when web is ready, or web_unavailable=true), unavailable. ' +
    NO_REPEAT,
  properties: {
    kind: { type: 'string', enum: ['decide', 'takeover', 'unknown_disposition'] },
    title: { type: 'string', minLength: 1, maxLength: 160 },
    summary: { type: 'string', minLength: 1, maxLength: 2000 },
    options: {
      type: 'array',
      items: { type: 'string', minLength: 1, maxLength: 160 },
      maxItems: 6,
      description: 'Optional concise choices for decide prompts.',
    },
    reason: { type: 'string', maxLength: 240 },
    url: { type: 'string', format: 'uri' },
  },
  required: ['kind', 'title', 'summary'],
  additionalProperties: false,
  repeatable: false,
  timeoutMs: BROWSER_REQUEST_TIMEOUT_MS,
});

export const watchPage = requestTool({
  name: 'watch_page',
  description:
    'Create, list, cancel, or rearm a host-scheduled public-page availability watch for this errand. ' +
    'The host monitors the public URL signed out without model polling (checking Schema.org JSON-LD / OpenGraph availability first, then the targeted ARIA region with optional ignore_text / subtractive_selectors) and wakes this errand when availability changes (wake_to_confirm or upfront-approved wake_to_book within approved bounds and calendar availability). ' +
    'Outcomes: armed, awaiting_principal, triggered, cancelled, in_progress, refused (not_at_address, region_required, region_unmarkable, region_too_large, release_zone_unknown, terms_over_bounds, spend_forbidden, off_site_redirect, blocked_address, personal_data). ' +
    NO_REPEAT,
  properties: {
    operation: { type: 'string', enum: ['create', 'list', 'cancel', 'rearm'] },
    watch_id: { type: 'string', description: 'Watch id for cancel or rearm.' },
    site: { type: 'string', format: 'uri', description: 'Public URL to monitor.' },
    on_match: { type: 'string', enum: ['wake_to_confirm', 'wake_to_book'], default: 'wake_to_confirm' },
    venue: {
      type: 'object',
      properties: { id: { type: 'string' }, name: { type: 'string' } },
      required: ['id', 'name'],
      additionalProperties: false,
    },
    party_size: { type: 'integer', minimum: 1 },
    windows: { type: 'array', minItems: 1, items: WINDOW },
    financial: {
      type: 'object',
      properties: {
        currency: { type: 'string', pattern: '^[A-Z]{3}$' },
        max_total: { type: 'string', pattern: '^\\d+(?:\\.\\d{1,3})?$' },
      },
      required: ['currency', 'max_total'],
      additionalProperties: false,
    },
    until: DATE_TIME,
    region: REF,
    ignore_text: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 120 }, maxItems: 20 },
    subtractive_selectors: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 120 }, maxItems: 20 },
    release: {
      type: 'object',
      properties: {
        wording: { type: 'string', minLength: 1, maxLength: 500 },
        days_ahead: { type: 'integer', minimum: 0, maximum: 366 },
        day_of_month: { type: 'integer', minimum: 1, maximum: 31 },
        months_ahead: { type: 'integer', minimum: 0, maximum: 12 },
        time: { type: 'string', pattern: '^(?:[01]\\d|2[0-3]):[0-5]\\d$' },
        time_zone: { type: 'string' },
      },
      required: ['wording', 'time'],
      additionalProperties: false,
    },
  },
  required: ['operation'],
  additionalProperties: false,
  repeatable: false,
  timeoutMs: BROWSER_REQUEST_TIMEOUT_MS,
});

export const errandReport = requestTool({
  name: 'errand_report',
  description:
    'Send a structured status report (completed, blocked, or update) back to the delegating agent that started this errand. ' +
    'Include verified facts from the live page or host answers. ' +
    'Outcomes: recorded.',
  properties: {
    status: { type: 'string', enum: ['completed', 'blocked', 'update'] },
    summary: { type: 'string', minLength: 1, maxLength: 4000 },
    facts: {
      type: 'object',
      description: 'Structured verified facts (order number, confirmation, dates, transfer details).',
    },
    files: { type: 'array', items: { type: 'string' }, maxItems: 20 },
  },
  required: ['status', 'summary'],
  additionalProperties: false,
  prepare: stageFiles,
  repeatable: true,
  timeoutMs: BROWSER_REQUEST_TIMEOUT_MS,
});

registerTools([browser, fillCredentials, pay, requestPrincipal, watchPage, errandReport], 'browser');
