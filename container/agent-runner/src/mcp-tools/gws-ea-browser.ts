/** The sealed browser agent's host requests. */
import { requestTool } from '../action-request.js';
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
const PARAMETERS = {
  type: 'object',
  additionalProperties: { type: 'string' },
  description: 'Values for the recipe’s named inputs; these are ordinary text, never secrets.',
} as const;
const DATE_TIME = {
  type: 'string',
  format: 'date-time',
  description: 'An ISO date and time with a UTC offset.',
} as const;
/** An ISO date, or a date and time with a UTC offset: the shapes the host reads. */
const DATE_OR_DATE_TIME = '^\\d{4}-\\d{2}-\\d{2}(?:T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?(?:Z|[+-]\\d{2}:\\d{2}))?$';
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
    'Run ordered actions in this errand’s host browser on any public site. Stops on first failure or navigation with a generation-stamped observation. ' +
    'Snapshots fit a fixed budget, top of screen first; cut parts list refs (frame origin, unseen refs) for observe within. Non-observe results may send delta only; unchanged refs stay valid across same-doc generations until doc/frame navigation (purchase, fill_secret, credential_form, sign_in_code, watch need latest observation.generation). ' +
    'Screenshots use image_index (late via request_status); downloads land in job’s inbox. No JS, value reads, clipboard, cookies or storage export. Type codes without spaces/dashes (masked: 4–10 digits, or <=10 alphanumerics if marked code). Sign in via fill_secret or sign_in_code; signups/password changes use credential_form. ' +
    'Host refuses commit-class actions (paid purchase/booking/order, account security, speaking as principal) and rejects cookie banners before observing (cookie_banner: rejected needs nothing; else pick least-sharing; observe first if a later banner appears). ' +
    'Outcomes: completed, or stopped with reason (optional cause). cause=script_request_blocked on purchase_control/account_security/speaks_as_principal means a background script was blocked: call request_takeover if takeover.stop_id is present. ' +
    'navigated: inspect observation. challenge/sign_in_wall: describe doc. navigation_failed: transport failed (no HTTP status inferred); report with request id. handler-error: report safe diagnostics/request id, no blind retries. ' +
    'stale_ref (cause): generation_mismatch: retry with observation.generation; document_changed, frame_changed, ref_not_found: fresh full observation; observation_raced: wait, observe once. ' +
    'not_actionable (cause): target_covered: dismiss covered_by or scroll, observe, retry once; target_hidden: scroll/reveal, no blind clicks; target_disabled: satisfy prerequisite (or submit if consent_control left disabled); target_detached: observe, retry new ref; unreadable_control: observe once, report if repeated; actionability_timeout: observe once, no blind retries. ' +
    'purchase_control: paid/unreadable commit or blocked script; continuation.status ready (use continuation.target for purchase; pass delivery_window or needed_by if named), changed: observe again, refused: escalate takeover.stop_id or return to checkout. pressed: free booking pressed; confirm from page/email (notes time/unconfirmed paid attempts). already_pressed: read page. ' +
    'speaks_as_principal (cause: chat_frame, free_text_region, speaking_control; or script_request_blocked): direct causes are terminal — reviews/comments/ratings/tips/contact/chats/messages refused; never route around, report to main (order notes go in form’s field); on script_request_blocked with takeover.stop_id, call request_takeover. account_security: email/phone/password/2FA/payment/deletion refused (on script_request_blocked with takeover.stop_id, call request_takeover; else terminal, report to main). ' +
    'consent_control: host sets consent/marketing/agreement on submit — skip toggling, press submit/continue even if disabled. consent_required: call request_consent with stop_id. secret_field: password, non-code in masked field, or press/screenshot with host fill; observe and report. card_field: never enter cards; report to main. personal_data: nothing ran; lacked disclosure or typed principal email outside fill_secret; report to main. alias_unavailable: web address unset; tell main. unapproved_commit: unapproved charge shown; host stopped errand and told main, report only what showed. site_busy: wait for wake. timeout, window_closed or interrupted: observe first. ' +
    'blocked_address (cause): frames_unready: wait briefly, observe once before reporting; control_address_blocked, navigation_blocked: terminal — stop retrying, report to main. challenge: call request_takeover if challenge.stop_id exists; else report to main. takeover_active: wait for notice. browser_unavailable: report to main. ' +
    NO_REPEAT,
  properties: {
    actions: {
      type: 'array',
      minItems: 1,
      description: 'Actions run in order in this one request; later actions are not executed after a stop.',
      items: {
        oneOf: [
          action(
            'navigate',
            { url: { type: 'string', format: 'uri', description: 'The public HTTP or HTTPS URL to open.' } },
            ['url'],
          ),
          action('observe', {
            within: {
              ...REF,
              description:
                'A ref from the latest observation, often one listed as cut: show only that part of the page. Only as the last action.',
            },
          }),
          action('screenshot'),
          action('click', REF_FIELDS, ['ref', 'generation']),
          action(
            'type',
            { ...REF_FIELDS, text: { type: 'string', description: 'Ordinary text to put in this field.' } },
            ['ref', 'generation', 'text'],
          ),
          action('select', { ...REF_FIELDS, value: { type: 'string', description: 'The option value to choose.' } }, [
            'ref',
            'generation',
            'value',
          ]),
          action(
            'key',
            {
              ...REF_FIELDS,
              key: {
                type: 'string',
                pattern:
                  '^(?:(?:Shift\\+)?(?:Enter|Space|Tab|Escape|Backspace|Delete|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|Home|End|PageUp|PageDown)|(?:Control|Meta)\\+[aA])$',
                description: 'One allowed navigation or editing key; copy, cut and paste shortcuts are refused.',
              },
            },
            ['ref', 'generation', 'key'],
          ),
          action(
            'scroll',
            {
              direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
              amount: { type: 'number', exclusiveMinimum: 0, description: 'Distance in pixels; 600 when omitted.' },
            },
            ['direction'],
          ),
          action('wait_for', {
            text: { type: 'string', description: 'Visible text to wait for; without it, wait for document load.' },
            timeout_ms: { type: 'integer', minimum: 1, description: 'Maximum wait within the remaining host budget.' },
          }),
          action(
            'form_input',
            {
              fields: {
                type: 'array',
                minItems: 1,
                items: {
                  type: 'object',
                  properties: { ...REF_FIELDS, value: { type: 'string' } },
                  required: ['ref', 'generation', 'value'],
                  additionalProperties: false,
                },
              },
              submit: REF,
            },
            ['fields'],
          ),
          action(
            'upload',
            {
              ...REF_FIELDS,
              path: {
                type: 'string',
                description: 'A regular file in this errand’s own session inbox; the host stages its own copy.',
              },
            },
            ['ref', 'generation', 'path'],
          ),
          action('download', REF_FIELDS, ['ref', 'generation']),
        ],
      },
    },
    budget_ms: {
      type: 'integer',
      minimum: 1,
      maximum: 100_000,
      default: 90_000,
      description: 'Host budget from acceptance, including queue wait; shorter than this tool’s 120-second timeout.',
    },
  },
  required: ['actions'],
  additionalProperties: false,
  repeatable: false,
  timeoutMs: BROWSER_REQUEST_TIMEOUT_MS,
});

export const fillSecret = requestTool({
  name: 'fill_secret',
  description:
    'Ask the host to fill the current sign-in step from a saved login. The host fills only on the login’s own site, a sign-in host of the same domain included, and a password only into a masked password field; no secret value reaches you. With both fields editable on this page, supply username, password and submit. For an email-first flow, supply username alone: the host fills it and answers filled, so press the site’s own Next yourself, observe the password page, then supply its password and submit with the same login handle. A password is always filled, submitted and cleared in one call, so it needs submit. Native, JavaScript-controlled and formless pages use the same host fill. Outcomes: filled: press the site’s Next. submitted or cleared_after_submit: observe again; neither proves sign-in succeeded. no_item_for_site: tell main, which sends the principal their logins page. origin_mismatch: the page is not on the login’s site, or the page tried to send the password elsewhere; report its reason to main. vault_unavailable: tell main the principal must ask their operator; never ask for a password. ' +
    NO_REPEAT,
  properties: {
    item_handle: { type: 'string', description: 'The opaque login handle the host listed for this site.' },
    username: { ...REF, description: 'The current editable username or email field, when present.' },
    password: { ...REF, description: 'The current masked password field, when present.' },
    submit: { ...REF, description: 'The control that submits these fields; optional for a username alone.' },
  },
  required: ['item_handle'],
  oneOf: [{ required: ['username'], not: { required: ['password'] } }, { required: ['password', 'submit'] }],
  additionalProperties: false,
  repeatable: false,
  timeoutMs: BROWSER_REQUEST_TIMEOUT_MS,
});

const ACCOUNT_FIELDS = ['username', 'current_password', 'new_password', 'confirmation'] as const;
const has = (fields: Record<string, unknown>, ...names: readonly string[]): boolean =>
  names.some((name) => fields[name] !== undefined);

export const credentialForm = requestTool({
  name: 'credential_form',
  description:
    'Fill and submit a signup or password-change form with a password the host generates and saves first, under the credential authority main recorded for this job. Give fresh refs for the fields the form has (a signup’s username, new_password and confirmation; a change’s current_password, new_password and confirmation) and the control that submits them. A multi-step signup sends username alone first, then the password step. The host makes the form’s checkbox choices itself: it accepts the site’s own terms and opts out of marketing, and stops with consent_required and a stop_id for request_consent when the form needs any other agreement. Every password field must be masked: the host refuses before revealing anything when one shows text, or when the frame, origin, form or control is unexpected, financial or another security change; no value reaches you. ' +
    'Outcomes: continued: observe the next signup step. account_created or password_changed: the site confirmed it. account_exists: the site already has an account for that username. password_rejected: the site rejected the new password. current_password_rejected: it rejected the saved current password. not_owned: this is not the assistant’s account, so its password cannot be changed. vault_unavailable: tell main the principal must ask their operator. The authority covers one disclosure. For refused with consent_required before disclosure, call request_consent and retry from a fresh observation after approval. For outcome_unknown with reason consent_required after disclosure, the site may already have submitted: reconcile before trying anything else. A grant never permits refilling an exposed attempt. ' +
    'verification_requested: the account still needs email confirmation. Use verify: the host waits for its email and opens the link or, given code_field and activate, fills the code. nothing_arrived: no email yet, so verify later. not_watched: the host cannot watch that inbox or its wait ended. ambiguous: it could not identify one suitable email. refused with code_field_needed: name the code field and its control. refused with stale_ref or not_actionable (and optional cause, with no observation): call browser observe first on stale_ref. outcome_unknown: the change may or may not have happened. Use reconcile next, with no intervening action except an observation: it only reads the late response. inconclusive: the host could not establish what happened, so the site stays reserved. Report every outcome but continued in plain words to main, with the host’s facts and what is unknown. Only the principal can release an unresolved attempt; never obtain another authority to try again. ' +
    NO_REPEAT,
  properties: {
    operation: {
      type: 'string',
      enum: ['submit', 'verify', 'reconcile'],
      default: 'submit',
      description:
        'submit fills and activates the form; verify completes the email verification a signup asked for; reconcile only reads the site’s response to an unknown outcome.',
    },
    authority: { type: 'string', description: 'The credential authority id main gave this job.' },
    username: REF,
    current_password: REF,
    new_password: REF,
    confirmation: REF,
    code_field: { ...REF, description: 'For verify: the field for the emailed verification code.' },
    activate: { ...REF, description: 'The control that submits these fields.' },
  },
  required: ['authority'],
  additionalProperties: false,
  oneOf: [
    {
      properties: { operation: { const: 'submit' } },
      required: ['activate'],
      not: { required: ['code_field'] },
      oneOf: [
        {
          required: ['username'],
          not: {
            anyOf: [{ required: ['new_password'] }, { required: ['confirmation'] }, { required: ['current_password'] }],
          },
        },
        { required: ['new_password'] },
      ],
    },
    {
      properties: { operation: { const: 'verify' } },
      required: ['operation'],
      not: { anyOf: ACCOUNT_FIELDS.map((field) => ({ required: [field] })) },
    },
    {
      properties: { operation: { const: 'reconcile' } },
      required: ['operation'],
      not: {
        anyOf: [...ACCOUNT_FIELDS, 'code_field', 'activate'].map((field) => ({ required: [field] })),
      },
    },
  ],
  prepare(fields) {
    if (fields.operation === 'reconcile')
      return has(fields, ...ACCOUNT_FIELDS, 'code_field', 'activate') ? 'reconcile takes only the authority.' : fields;
    if (fields.operation === 'verify') {
      if (has(fields, ...ACCOUNT_FIELDS)) return 'verify takes only the code field and its control.';
      return has(fields, 'code_field') === has(fields, 'activate')
        ? fields
        : 'Name the verification code field together with the control that submits it, or neither.';
    }
    if (has(fields, 'code_field')) return 'code_field is for verify.';
    if (!has(fields, 'activate')) return 'Name the control that submits these fields.';
    if (!has(fields, 'new_password', 'username'))
      return 'Name the username field, or the new password field with any confirmation and current password.';
    if (!has(fields, 'new_password') && has(fields, 'confirmation', 'current_password'))
      return 'A confirmation or current password goes with the new password field.';
    return fields;
  },
  repeatable: false,
  timeoutMs: BROWSER_REQUEST_TIMEOUT_MS,
});

export const signInCode = requestTool({
  name: 'sign_in_code',
  description:
    'Sign in with a code or link the site emails to the assistant’s web address, in two steps. First give email_field: the host fills the web address there and starts watching the assistant’s mail; it answers filled, so press the site’s own Send code or Continue yourself. Then, once the page asks for the code, give code_field and submit: the host waits for the email, fills its code and submits it in one call, or opens its magic link. With no fields, the second step waits the same way: it opens a link or answers code_field_needed, so it suits a site that emails only a link. Isolated external-email reads the email; only the host fills or opens what it carries, never you. Outcomes: filled; code_filled or link_opened: observe again, neither proves sign-in succeeded; code_field_needed: the email held a code, so name its field and control; nothing_arrived: no email yet, so try the second step again shortly; ambiguous: no single code or link was found; not_watched: no wait is open, so start again from the email field; origin_mismatch: the code field is not on the site the email came from; alias_unavailable: no web address is set up yet. Report ambiguity, origin mismatch or alias_unavailable to main. ' +
    NO_REPEAT,
  properties: {
    email_field: { ...REF, description: 'First step: the field for the account’s email.' },
    code_field: { ...REF, description: 'Second step: the field for the emailed code.' },
    submit: { ...REF, description: 'Second step: the control that submits the code.' },
  },
  required: [],
  oneOf: [
    { required: ['email_field'], not: { anyOf: [{ required: ['code_field'] }, { required: ['submit'] }] } },
    { required: ['code_field', 'submit'], not: { required: ['email_field'] } },
    { not: { anyOf: [{ required: ['email_field'] }, { required: ['code_field'] }, { required: ['submit'] }] } },
  ],
  additionalProperties: false,
  repeatable: false,
  timeoutMs: BROWSER_REQUEST_TIMEOUT_MS,
});

export const purchase = requestTool({
  name: 'purchase',
  description:
    'Ask the host to commit a purchase, booking or order on any site: target continuation.target from a purchase_control stop with continuation.status ready, or the commit point run_recipe reached, and include delivery_window or needed_by when the errand names one. On a paid checkout, include charge exactly as the checkout states it: a connected payment app shows that charge to the principal for approval and won’t let its card be charged more than the total. Anywhere else the host reads the checkout’s facts and terms itself, and your words never verify a purchase. A note in the booking’s or order’s own field rides along and shows on the card. ' +
    'The host presses a free booking at once and answers pressed with the page it opened, or already_pressed when this errand pressed the same booking before; it also presses a purchase the principal already approved. Before any press it may answer: awaiting_principal: a card went to the principal (with a screenshot if any detail could not be read automatically); stay on the checkout and wait for the notice. awaiting_external_approval or requires_action: principal is approving in their payment app; wait on checkout for host fill and commit. requires_action_restart: principal must finish a verification step in their payment app before purchase can be retried; report to main. payment_declined: the payment app named in provider declined the payment or could not set it up, and nothing was charged; report it and its reason to main. lpt_exchange_failed: report to main. card_needed: no usable payment method; never enter card details, and report site, account, items and total to main. facts_incomplete: no card went out (preliminary step, unnamed button, broken reviewed markup, or no safe screenshot available; with missing charge, call purchase again with charge); finish any incomplete step or report what is missing to main without pressing the commit control. terms_unavailable: the host could not read the site’s terms; report it to main. not_a_purchase: with reason preparing, the control is an ordinary preparation step so press it with browser; with reason changed, the checkout moved so observe again and return to the commit step; with another policy reason, that refusal still stands. stopped with consent_required: call request_consent with its stop_id, then call purchase again. stopped with stale_ref, not_actionable or blocked_address (and optional cause, with no observation): call browser observe first on stale_ref; report terminal blocks to main. waiting_on_earlier: an earlier paid purchase on this site is unconfirmed; browse on, and the host wakes you once main records its outcome. site_purchase_blocked: another errand holds this site; the host wakes you when it is free. Under a watch, outside_bounds, calendar_conflict or calendar_unavailable means the table does not fit it, and watch_spent that this errand’s one booking is used. ' +
    'A paid press ends, in the answer or a later notice, with placed or booked and the order number; not_placed: the site declined it; unconfirmed: the page proved nothing either way, so report it to main, which settles it from the merchant’s order email or the principal, and never retry it. A free press whose confirmation shows a charge stops with unapproved_commit: the host stopped this errand and told main. A checkout that changed ends with changed: a new card went out, so wait again; checkout_lapsed: observe, rebuild the checkout and call purchase again; or checkout_changing: it changed again after three changed cards, so the host stopped this errand: report what changed. A card ends with rejected: the principal declined, so remove what you added to the cart; or expired or withdrawn: report it to main. For a paid attempt, operation=reconcile with its attempt id and a ref on the merchant’s order record reads that record: confirmed_placed or confirmed_not_placed records the result; inconclusive leaves it to main. ' +
    NO_REPEAT,
  properties: {
    operation: {
      type: 'string',
      enum: ['commit', 'reconcile'],
      default: 'commit',
      description: 'commit asks the host to commit; reconcile only reads a paid attempt’s order record.',
    },
    target: REF,
    attempt_id: { type: 'string', description: 'The unresolved attempt’s id; required only for reconcile.' },
    delivery_window: {
      ...WINDOW,
      description:
        'The principal’s explicitly allowed delivery window, when the errand specifies one. Only each bound’s calendar date counts.',
    },
    needed_by: {
      type: 'string',
      pattern: DATE_OR_DATE_TIME,
      description:
        'The principal’s latest acceptable delivery, when the errand names one: a date (YYYY-MM-DD), meaning the end of that day on the principal’s clock, or a date and time with a UTC offset.',
    },
    charge: {
      type: 'object',
      description: 'What a paid checkout charges now, read from the checkout itself.',
      properties: {
        total: {
          type: 'string',
          pattern: '^\\d+(\\.\\d+)?$',
          description: 'The total charged now, with taxes and fees, in plain digits: "27.72".',
        },
        currency: { type: 'string', pattern: '^[A-Za-z]{3}$', description: 'Its ISO currency code: "USD".' },
        items: {
          type: 'array',
          items: { type: 'string', minLength: 1, maxLength: 120 },
          minItems: 1,
          maxItems: 20,
          description: 'One short line per item as the checkout lists it, with its quantity: "2 x General Admission".',
        },
        recurring: {
          type: 'object',
          description: 'Only when the checkout charges this total again on a schedule, like a subscription.',
          properties: {
            interval: { type: 'string', enum: ['day', 'week', 'month', 'year'] },
            interval_count: { type: 'integer', minimum: 1, maximum: 365, default: 1 },
          },
          required: ['interval'],
          additionalProperties: false,
        },
      },
      required: ['total', 'currency', 'items'],
      additionalProperties: false,
    },
  },
  required: ['target'],
  additionalProperties: false,
  oneOf: [
    { properties: { operation: { const: 'commit' } }, not: { required: ['attempt_id'] } },
    {
      properties: { operation: { const: 'reconcile' } },
      required: ['operation', 'attempt_id'],
      not: { anyOf: [{ required: ['delivery_window'] }, { required: ['needed_by'] }, { required: ['charge'] }] },
    },
  ],
  repeatable: false,
  timeoutMs: BROWSER_REQUEST_TIMEOUT_MS,
});

export const requestConsent = requestTool({
  name: 'request_consent',
  description:
    'Ask the principal to agree to wording the host stopped on: give the stop_id a consent_required stop returned. The principal sees the site and the exact wording, and decides. Outcomes: awaiting_principal: the decision arrives as a note, approved, rejected, expired or withdrawn. approved at once: the principal already agreed to this wording on this site. withdrawn: the principal could not be asked. Asking about the same stop again answers awaiting_principal while its card waits, or rejected once declined. refused with unknown_stop (no such stop on this job) or stop_used (it was approved, expired or withdrawn already: follow its note, and after expired or withdrawn submit again for a new stop). After approval, continue from a fresh observation; the host ticks the box itself. If credentials already reached the page, reconcile that attempt before trying again: approval never permits refilling it. Otherwise the box stays unticked: report it to main. ' +
    NO_REPEAT,
  properties: {
    stop_id: { type: 'string', description: 'The stop_id a consent_required stop returned for this job.' },
  },
  required: ['stop_id'],
  additionalProperties: false,
  repeatable: false,
  timeoutMs: BROWSER_REQUEST_TIMEOUT_MS,
});

export const requestTakeover = requestTool({
  name: 'request_takeover',
  description:
    'Ask the principal to step into this tab for an interactive website security check or a script_request_blocked action: give the stop_id returned by a challenge stop (challenge.stop_id) or a blocked-action stop (takeover.stop_id). The host sends the principal a private live browser link directly and holds this tab until they finish. Outcomes: awaiting_principal: stop acting and wait for the outcome notice (handed_back, expired, cancelled, withdrawn or disconnected). While active, page actions stop with takeover_active; asking again with the same stop_id returns awaiting_principal. After handed_back or expired, observe the page fresh (pre-takeover refs are stale) before continuing or escalating. After cancelled or disconnected, report to main without asking again on the unchanged page. stopped with web_unavailable: the web handoff surface is unavailable; report the returned URL to main so the principal can open it directly. stopped with site_busy: another errand holds this site; wait for wake. stopped with window_closed: the browser tab closed; report to main. withdrawn: the principal could not be asked. refused with purchase_blocked: an open purchase card or commit is pending on this errand; wait for it to settle or report to main. refused with takeover_limit (three handoffs already used in this errand), unknown_stop, stop_used or secret_field: report to main. ' +
    NO_REPEAT,
  properties: {
    stop_id: {
      type: 'string',
      description: 'The stop_id returned by a challenge stop or a script_request_blocked takeover stop for this job.',
    },
  },
  required: ['stop_id'],
  additionalProperties: false,
  repeatable: false,
  timeoutMs: BROWSER_REQUEST_TIMEOUT_MS,
});

export const saveRecipe = requestTool({
  name: 'save_recipe',
  description:
    'Save a range of this errand’s recorded actions as a named recipe. Bind ordinary type/select values, a single-field form_input value, or a click target’s exact accessible name. Indices are global across this job’s requests, zero-based and inclusive. The host records locators and checkpoints; no executable code is accepted. Returns saved with the recipe id, name, parameters and read_only, which is true when every step only reads pages of one site; use that id with run_recipe. ' +
    NO_REPEAT,
  properties: {
    name: { type: 'string', description: 'A short task name for the path.' },
    first_action: { type: 'integer', minimum: 0, description: 'First recorded action’s global job index, inclusive.' },
    last_action: { type: 'integer', minimum: 0, description: 'Last recorded action’s global job index, inclusive.' },
    parameters: {
      type: 'array',
      description: 'Named inputs and the recorded actions whose values they replace.',
      items: {
        type: 'object',
        properties: { name: { type: 'string' }, action_index: { type: 'integer', minimum: 0 } },
        required: ['name', 'action_index'],
        additionalProperties: false,
      },
    },
  },
  required: ['name', 'first_action', 'last_action', 'parameters'],
  additionalProperties: false,
  repeatable: false,
  timeoutMs: BROWSER_REQUEST_TIMEOUT_MS,
});

export const runRecipe = requestTool({
  name: 'run_recipe',
  description:
    'Replay a host-recorded recipe with named ordinary inputs, checking the page between steps and stopping before any free or paid commit. Returns completed when every step finishes without a commit, reached_commit_point with target in the returned observation’s generation before a free or paid commit, or checkpoint_failed with the failed step, expected and found state, and current observation. Call purchase at reached_commit_point; when checkpoint_failed carries challenge with a stop_id, call request_takeover; otherwise repair a failed checkpoint with browser and save_recipe. ' +
    NO_REPEAT,
  properties: {
    recipe_id: { type: 'string', description: 'A saved recipe id listed for this site.' },
    parameters: PARAMETERS,
  },
  required: ['recipe_id', 'parameters'],
  additionalProperties: false,
  repeatable: false,
  timeoutMs: BROWSER_REQUEST_TIMEOUT_MS,
});

export const watch = requestTool({
  name: 'watch',
  description:
    'Set a host watch on a venue’s availability at the page you are on, with exact booking bounds. The watch takes that page’s address: the host loads it signed out and checks it without model polling or clicks, so open the view by an address that carries its choices, such as the date and party. All watches in this job may book only once, within bounds and after a calendar check. A paid booking needs the principal’s approval of the bounds: the host reads the venue’s fees and cancellation terms itself, shows them on the principal’s card, and holds them within max_total. Give release only when the venue states its own schedule, quoting it; never infer one, and without it the watch keeps its ordinary pace. ' +
    'Returns armed or awaiting_principal, then wait; or refused with a reason, such as not_at_address (the address, loaded signed out, does not show what you see: reach the view by an address that carries the date and party, with no sign-in or click, and set the watch again), release_zone_unknown (add the venue’s time_zone), venue_unavailable or terms_unavailable (the host could not read the venue or its terms: report it to main), or terms_over_bounds (the venue’s terms can charge more than max_total: report the amount and terms it gives to main, which can ask the principal for a higher maximum). Wakes report booked; unconfirmed (report it to main and never retry it); available (a table within bounds the host did not book itself: book it through purchase); outside_bounds (the watch carries on); calendar_conflict or calendar_unavailable (report it to main); expired; or blocked (the site kept refusing checks: report it to main). ' +
    'On a site the host has no reader for, also mark region from an observation of this page; region_required or site_has_reader says whether the site needs one. The host never books there itself: it wakes you with changed and the region’s text before and after (untrusted page text). Observe, and if a table fits, book it through purchase: a free table is pressed at once and spends this job’s one booking, which ends the watch; a paid one within the approved maximum goes through; anything else sends a card. A change you leave unbooked slows the watch. region_missing: the host cannot find the region, or the address now leads elsewhere; open the view again and mark it with watch_id, the same bounds and a fresh observation, which answers marked. A mark is refused with not_at_address, region_unmarkable or region_too_large (mark the smaller element that holds the slots). ' +
    NO_REPEAT,
  properties: {
    site: {
      type: 'string',
      format: 'uri',
      description: 'The public site URL of the page you are watching.',
    },
    parameters: {
      ...PARAMETERS,
      description:
        'On a site the host has a reader for, the named inputs of a booking recipe saved on this site, which lets the host book a table itself. Ordinary text, never secrets; never on a region watch.',
    },
    venue: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          description: 'The site’s own id for the venue where it shows one; otherwise its name again.',
        },
        name: {
          type: 'string',
          description: 'The venue’s name exactly as the site shows it: a booking matches the watch by it.',
        },
      },
      required: ['id', 'name'],
      additionalProperties: false,
    },
    party_size: { type: 'integer', minimum: 1, description: 'The exact number of guests.' },
    windows: {
      type: 'array',
      minItems: 1,
      items: WINDOW,
      description: 'Allowed booking windows with explicit UTC offsets.',
    },
    financial: {
      type: 'object',
      properties: {
        currency: { type: 'string', pattern: '^[A-Z]{3}$', description: 'The approved currency.' },
        max_total: {
          type: 'string',
          pattern: '^\\d+(?:\\.\\d{1,3})?$',
          description: 'Maximum total exposure per reservation in major currency units, including all guests and fees.',
        },
      },
      required: ['currency', 'max_total'],
      additionalProperties: false,
    },
    until: { ...DATE_TIME, description: 'The deadline at which checking ends and the job is notified.' },
    release: {
      type: 'object',
      description:
        'The venue’s own release schedule, only when the venue states one; never a guess. The host checks just after each release on the venue’s clock, then often for a few minutes. Recorded once; it cannot change later.',
      properties: {
        wording: { type: 'string', minLength: 1, maxLength: 500, description: 'The venue’s words, quoted.' },
        days_ahead: {
          type: 'integer',
          minimum: 0,
          maximum: 366,
          description: 'Tables for a date open this many days before it.',
        },
        day_of_month: {
          type: 'integer',
          minimum: 1,
          maximum: 31,
          description: 'Tables open on this day of the month, with months_ahead.',
        },
        months_ahead: {
          type: 'integer',
          minimum: 0,
          maximum: 12,
          description: 'How many months before the date’s month that day falls.',
        },
        time: {
          type: 'string',
          pattern: '^(?:[01]\\d|2[0-3]):[0-5]\\d$',
          description: 'The release time, 24-hour HH:MM on the venue’s clock.',
        },
        time_zone: {
          type: 'string',
          description:
            'The venue’s IANA timezone, such as Asia/Tokyo; needed on a site with no host reader, since a reader’s own zone comes first.',
        },
      },
      required: ['wording', 'time'],
      oneOf: [{ required: ['days_ahead'] }, { required: ['day_of_month', 'months_ahead'] }],
      additionalProperties: false,
    },
    region: {
      ...REF,
      description:
        'On a site with no host reader: the element that shows availability, such as the slot list’s container, which stays while tables come and go. The host keeps its text as the baseline.',
    },
    watch_id: {
      type: 'string',
      description:
        'Mark a region watch’s region again after region_missing: its id, with the same bounds and a new region on the page you are on, whose address the watch takes. Its approval stays.',
    },
  },
  required: ['site', 'venue', 'party_size', 'windows', 'financial', 'until'],
  additionalProperties: false,
  repeatable: false,
  timeoutMs: BROWSER_REQUEST_TIMEOUT_MS,
});

export const listWatches = requestTool({
  name: 'list_watches',
  description:
    'Read this job’s watches, their bounds and current states, and for a region watch its marked region: when it was marked, since when it is missing, wakes this hour and its baseline text (untrusted). Returns the watches; inspect these before setting or cancelling a watch. After a timeout use request_status or repeat this read-only call; a repeat changes nothing.',
  properties: {},
  required: [],
  additionalProperties: false,
  repeatable: true,
  timeoutMs: BROWSER_REQUEST_TIMEOUT_MS,
});

export const cancelWatch = requestTool({
  name: 'cancel_watch',
  description:
    'Cancel one of this job’s watches and revoke its unused booking authority. Returns cancelled, also for a watch that had already ended, or in_progress: its booking is being pressed, and finishes and reports before cancellation completes. Wait for that report instead of starting another booking. ' +
    NO_REPEAT,
  properties: { watch_id: { type: 'string', description: 'The watch id returned by watch or list_watches.' } },
  required: ['watch_id'],
  additionalProperties: false,
  repeatable: false,
  timeoutMs: BROWSER_REQUEST_TIMEOUT_MS,
});

registerTools(
  [
    browser,
    fillSecret,
    credentialForm,
    signInCode,
    purchase,
    requestConsent,
    requestTakeover,
    saveRecipe,
    runRecipe,
    watch,
    listWatches,
    cancelWatch,
  ],
  'browser',
);
