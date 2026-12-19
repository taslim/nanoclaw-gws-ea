/**
 * A delegating group's 3 host tools for browser errands (`start_browser_errand`, `manage_browser_errand`,
 * `settle_browser_hold`). `src/modules/gws-ea-browser/guidance.ts` decides which groups hold them.
 */
import { requestTool } from '../action-request.js';
import { stageFiles } from './gws-ea-email.js';
import { registerTools } from './server.js';

const SPEND_MANDATE = {
  type: 'object',
  description: 'Enforceable financial authority for this errand.',
  oneOf: [
    {
      properties: { mode: { const: 'none' } },
      required: ['mode'],
      additionalProperties: false,
    },
    {
      properties: { mode: { const: 'confirm_all' } },
      required: ['mode'],
      additionalProperties: false,
    },
    {
      properties: {
        mode: { const: 'up_to' },
        currency: { type: 'string', pattern: '^[A-Z]{3}$' },
        max_minor: { type: 'integer', minimum: 0 },
      },
      required: ['mode', 'currency', 'max_minor'],
      additionalProperties: false,
    },
  ],
} as const;

const ACTION_EFFECT = {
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
} as const;

const MANDATE = {
  type: 'object',
  description: 'Host-enforced errand mandate (spend authority, allowed action effects, optional time bounds).',
  properties: {
    spend: SPEND_MANDATE,
    effects: { type: 'array', minItems: 1, items: ACTION_EFFECT },
    time_bounds: {
      type: 'object',
      properties: {
        start_iso: { type: 'string' },
        end_iso: { type: 'string' },
        timezone: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  required: ['spend', 'effects'],
  additionalProperties: false,
} as const;

const DISCLOSURES = {
  type: 'array',
  description:
    'Stored private values this errand may give to the named sites. The browser agent receives the value itself.',
  items: {
    type: 'object',
    properties: {
      site: { type: 'string', minLength: 1 },
      value_id: { type: 'string', pattern: '^pv-' },
    },
    required: ['site', 'value_id'],
    additionalProperties: false,
  },
} as const;

export const startBrowserErrand = requestTool({
  name: 'start_browser_errand',
  description:
    'Atomically start a browser errand with an explicit immutable identity_context (guest, assistant, or principal), host-enforced mandate, optional starting URL, private-value disclosures, staged files, and matter_id link. ' +
    'Only main may start errands in principal context or with spend mode up_to; other browser-delegate groups are restricted to guest or assistant with spend none or confirm_all. ' +
    'Returns started with errand_id, thread_id, mandate_revision, controller, takeover_available, and browser_url when the principal web surface is ready. ' +
    'Never ask for passwords or payment details in chat; disclose stored private values (read via ncl private-values list in main) only for sites the principal’s request names. ' +
    'After a timeout check request_status before retrying.',
  properties: {
    title: { type: 'string', minLength: 1, maxLength: 160, description: 'Short human-readable errand title.' },
    goal: {
      type: 'string',
      minLength: 1,
      maxLength: 4000,
      description: 'Exact goal, bounds, preferences, and done condition.',
    },
    identity_context: {
      type: 'string',
      enum: ['guest', 'assistant', 'principal'],
      description: 'Immutable browser profile isolation tier for this errand.',
    },
    mandate: MANDATE,
    url: { type: 'string', format: 'uri', description: 'Optional public HTTP or HTTPS starting URL.' },
    disclosures: DISCLOSURES,
    files: { type: 'array', items: { type: 'string', minLength: 1 }, maxItems: 20 },
    matter_id: { type: 'string', minLength: 1, description: 'Optional ncl matters id to auto-link.' },
  },
  required: ['title', 'goal', 'identity_context', 'mandate'],
  additionalProperties: false,
  prepare: stageFiles,
  repeatable: false,
  timeoutMs: 120_000,
});

export const manageBrowserErrand = requestTool({
  name: 'manage_browser_errand',
  description:
    'Read host-derived state (read), send a follow-up instruction (message), narrow or update the mandate/goal (amend), authorize an assistant signup or password change (authorize_credential), or cancel an errand (cancel). ' +
    'Read open_decision.chat_approval before asking the principal. If sending or sent, wait for the answer. Skip any reminder if the request is closed. If unavailable, the principal may need the browser link before expires_at. ' +
    'Caller must own the errand (main may read or cancel errands from groups that lost browser access). ' +
    'identity_context is immutable: changing profiles requires starting a new errand. Narrowing spend mode atomically revokes pending pre-press payment authorizations and cancels over-bound watches. ' +
    'Outcomes: ok (read), sent (message), amended (amend), recorded (authorize_credential), cancelled / in_progress (cancel).',
  properties: {
    errand_id: { type: 'string', minLength: 1 },
    operation: { type: 'string', enum: ['read', 'message', 'amend', 'cancel', 'authorize_credential'] },
    message: { type: 'string', minLength: 1, maxLength: 4000, description: 'Required for message.' },
    mandate: MANDATE,
    goal: { type: 'string', minLength: 1, maxLength: 4000 },
    title: { type: 'string', minLength: 1, maxLength: 160 },
    disclosures: {
      ...DISCLOSURES,
      description: 'With message or amend: more stored values this errand may give to the named sites.',
    },
    credential_operation: {
      type: 'string',
      enum: ['signup', 'change_password'],
      description: 'Required for authorize_credential.',
    },
    site: { type: 'string', minLength: 1, description: 'Public site URL for authorize_credential.' },
    username: { type: 'string', minLength: 1, description: 'Assistant account username for authorize_credential.' },
  },
  required: ['errand_id', 'operation'],
  additionalProperties: false,
  repeatable: false,
  timeoutMs: 120_000,
});

export const settleBrowserHold = requestTool({
  name: 'settle_browser_hold',
  description:
    'Settle an unresolved unknown browser outcome (confirm_placed or confirm_not_placed via principal confirmation), answer an ordinary open decide prompt (answer_decision — judge_confirm and unknown_disposition require direct principal action), or request principal release of an orphaned credential hold (release_credential_hold). ' +
    'Only the errand owner or main may settle a hold. Outcomes: settled, awaiting_principal.',
  properties: {
    errand_id: { type: 'string', minLength: 1 },
    disposition: {
      type: 'string',
      enum: ['confirm_placed', 'confirm_not_placed', 'answer_decision', 'release_credential_hold'],
    },
    decision_id: { type: 'string', description: 'Optional open decision id for answer_decision.' },
    choice: { type: 'string', minLength: 1, maxLength: 500, description: 'Principal choice for answer_decision.' },
    note: { type: 'string', maxLength: 1000, description: 'Optional principal note.' },
    hold_id: { type: 'string', description: 'Credential attempt hold id for release_credential_hold.' },
  },
  required: ['errand_id', 'disposition'],
  additionalProperties: false,
  repeatable: true,
  timeoutMs: 120_000,
});

registerTools([startBrowserErrand, manageBrowserErrand], 'browser-delegate');
registerTools([settleBrowserHold], 'browser-purchase-outcome');
