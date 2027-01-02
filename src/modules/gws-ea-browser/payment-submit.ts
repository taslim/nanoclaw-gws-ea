import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { CDPSession, ElementHandle, Frame, Page } from 'playwright-core';

import { forbidden } from '../../cli/delivery-action.js';
import { browserDiagnosticsUnsafe, httpsOrigin } from './authentication-signatures.js';
import {
  isPaymentFrameUrl,
  isStripePaymentFrameUrl,
  cardRecipientSites,
  unlistedCardRecipient,
} from './payment-destinations.js';
import { registrableSite } from './navigation-guard.js';
import { extractPanDigits, pageFieldHoldsHostSecret, releasePagePaymentSecrets } from './page-privacy.js';
import {
  bounded,
  frameTreeFrames,
  openTargetSessions,
  PROTOCOL_READ_TIMEOUT_MS,
  type TreeFrame,
  withinTime,
} from './page-targets.js';
import type { IssuedCardCredential } from './payment-provider.js';

const WORLD_NAME = 'gws-ea-native-payment';
const MERCHANT_ACCOUNT_RE = /^acct_[A-Za-z0-9]+$/u;
const DEFAULT_STEERING_TIMEOUT_MS = 8_000;
const STEERING_POLL_MS = 150;
const FIELD_READ_WAIT_MS = 5_000;

export function assertPaymentDiagnosticsSafe(): void {
  if (browserDiagnosticsUnsafe())
    throw forbidden('Browser diagnostics are enabled; disable PWDEBUG/DEBUG=pw:* before filling secrets.');
}

export type PaymentFieldRole =
  | 'card_number'
  | 'cvc'
  | 'exp_combined'
  | 'exp_month'
  | 'exp_year'
  | 'cardholder_name'
  | 'cardholder_first_name'
  | 'cardholder_last_name'
  | 'postal_code'
  | 'billing_line1'
  | 'billing_city'
  | 'billing_state'
  | 'billing_country';

export interface BoundPaymentField {
  readonly role: PaymentFieldRole;
  readonly frameId: string;
  readonly loaderId: string;
  readonly frameUrl: string;
  readonly origin: string;
  readonly backendNodeId: number;
  readonly tag: 'INPUT' | 'SELECT';
  readonly inputType: string;
  readonly autocomplete: string;
  readonly maxLength: number;
  readonly placeholder: string;
  /** In the payment company's own frame, not the merchant's page. */
  readonly processorFrame: boolean;
}

export interface BoundCardFormSurface {
  readonly kind: 'card_form';
  readonly checkoutOrigin: string;
  readonly checkoutSite: string;
  readonly allowedDestinationSites: readonly string[];
  readonly fields: readonly BoundPaymentField[];
}

export interface BoundSteeringTokenSurface {
  readonly kind: 'steering_token';
  readonly protocol: 'link_pay_token';
  readonly merchantAccountId: string;
  readonly checkoutOrigin: string;
  readonly checkoutSite: string;
  readonly frameId: string;
  readonly loaderId: string;
  readonly frameUrl: string;
  readonly origin: string;
  readonly inputBackendNodeId: number;
}

/** Nothing to fill: the site charges the payment method it shows, or nothing. */
export interface OnFileSurface {
  readonly kind: 'on_file';
}

export type BoundPaymentSurface = BoundCardFormSurface | BoundSteeringTokenSurface | OnFileSurface;

export type PaymentFillResult = 'filled' | 'not_inserted' | 'changed' | 'focus_hijacked';

export type SteeringInjectResult =
  { readonly status: 'exchanged' } | { readonly status: 'not_inserted' | 'exchange_timeout' | 'changed' };

export interface InspectPaymentSurfaceOptions {
  readonly checkoutSite: string;
  readonly allowSteeringToken: boolean;
}

interface FrameTargetEntry {
  readonly session: CDPSession;
  readonly frame: TreeFrame;
}

interface RawFieldCandidate {
  readonly role: PaymentFieldRole;
  readonly tag: 'INPUT' | 'SELECT';
  readonly inputType: string;
  readonly autocomplete: string;
  readonly maxLength: number;
  readonly placeholder: string;
}

const MONTH_NAMES = [
  ['january', 'jan'],
  ['february', 'feb'],
  ['march', 'mar'],
  ['april', 'apr'],
  ['may', 'may'],
  ['june', 'jun'],
  ['july', 'jul'],
  ['august', 'aug'],
  ['september', 'sep', 'sept'],
  ['october', 'oct'],
  ['november', 'nov'],
  ['december', 'dec'],
] as const;

async function collectFrameTargets(
  page: Page,
  options: { readonly requireAllLiveFrames?: boolean } = {},
): Promise<
  | {
      readonly sessions: Map<Frame, CDPSession>;
      readonly frames: FrameTargetEntry[];
      readonly everyFrameRead: boolean;
    }
  | undefined
> {
  const requireAllLiveFrames = options.requireAllLiveFrames ?? false;
  let leftOut = false;
  const sessions = await openTargetSessions(page, (frame) => {
    if (frame.isDetached()) return true;
    leftOut = true;
    return !requireAllLiveFrames;
  });
  if (!sessions) return undefined;
  let liveFrameFailed = false;
  const trees = await Promise.all(
    [...sessions.entries()].map(async ([ownerFrame, session]) => {
      try {
        const { frameTree } = await bounded(session.send('Page.getFrameTree'));
        return { session, frames: frameTreeFrames(frameTree) };
        // eslint-disable-next-line no-catch-all/no-catch-all -- a transient detached subframe skips itself; live frames fail closed when required
      } catch {
        if (!ownerFrame.isDetached()) liveFrameFailed = true;
        return { session, frames: [] as TreeFrame[] };
      }
    }),
  );
  if (liveFrameFailed && requireAllLiveFrames) {
    for (const session of sessions.values()) void session.detach().catch(() => undefined);
    return undefined;
  }
  const seen = new Set<string>();
  const frames: FrameTargetEntry[] = [];
  for (const { session, frames: list } of trees) {
    for (const frame of list) {
      if (seen.has(frame.id)) continue;
      seen.add(frame.id);
      frames.push({ session, frame });
    }
  }
  const everyFrameRead = !liveFrameFailed && !leftOut;
  return { sessions, frames, everyFrameRead };
}

/** Waits for neither: a page that has stopped answering must not hold up the clean-up that closes it. */
function releaseAndDetachSessions(sessions: Map<Frame, CDPSession>, objectGroup: string): void {
  for (const session of sessions.values()) {
    void session.send('Runtime.releaseObjectGroup', { objectGroup }).catch(() => undefined);
    void session.detach().catch(() => undefined);
  }
}

const COLLECT_ROOTS_SNIPPET = `const roots = [document];
for (let i = 0; i < roots.length; i++) {
  for (const el of roots[i].querySelectorAll('*')) {
    if (el.shadowRoot) roots.push(el.shadowRoot);
  }
}`;

const IS_VISIBLE_SNIPPET = `const isVisible = (el) => {
  if (!el.isConnected) return false;
  const style = getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
};`;

const EXTRACT_MERCHANT_ACCOUNT_SNIPPET = `const extractMerchantAccount = (block, input) => {
  let account = block.getAttribute('data-stripe-merchant-account')
    || input.getAttribute('data-stripe-merchant-account')
    || '';
  if (!account) {
    const marker = block.querySelector('[data-stripe-merchant-account]');
    if (marker) account = marker.getAttribute('data-stripe-merchant-account') || '';
  }
  if (!account) {
    const ancestor = block.closest('[data-stripe-merchant-account]');
    if (ancestor) account = ancestor.getAttribute('data-stripe-merchant-account') || '';
  }
  return account.trim();
};`;

const INSPECT_STEERING_SCRIPT = `(() => {
  ${COLLECT_ROOTS_SNIPPET}
  ${EXTRACT_MERCHANT_ACCOUNT_SNIPPET}
  const matches = [];
  for (const root of roots) {
    for (const block of root.querySelectorAll('.AiAgentPaymentSteering')) {
      const input = block.querySelector('input[name="link_pay_token"]');
      if (!(input instanceof HTMLInputElement) || !input.isConnected || input.disabled) continue;
      const account = extractMerchantAccount(block, input);
      if (!/^acct_[A-Za-z0-9]+$/.test(account)) continue;
      matches.push({ account, input });
    }
  }
  if (matches.length !== 1) return null;
  return matches[0];
})()`;

const INSPECT_CARD_FIELDS_SCRIPT = `(() => {
  ${COLLECT_ROOTS_SNIPPET}
  ${IS_VISIBLE_SNIPPET}
  const labelFor = (el) => {
    const parts = [];
    const ariaLabel = el.getAttribute('aria-label');
    if (ariaLabel) parts.push(ariaLabel);
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      for (const id of labelledBy.split(/\\s+/)) {
        const ref = el.getRootNode().getElementById ? el.getRootNode().getElementById(id) : document.getElementById(id);
        if (ref && ref.textContent) parts.push(ref.textContent);
      }
    }
    if (el.labels && el.labels.length) {
      for (const lbl of el.labels) if (lbl.textContent) parts.push(lbl.textContent);
    }
    const placeholder = el.getAttribute('placeholder');
    if (placeholder) parts.push(placeholder);
    const name = el.getAttribute('name');
    if (name) parts.push(name);
    const id = el.getAttribute('id');
    if (id) parts.push(id);
    return parts.join(' ').replace(/\\s+/g, ' ').trim().toLowerCase();
  };
  const classify = (el) => {
    const tag = el.tagName;
    if (tag !== 'INPUT' && tag !== 'SELECT') return null;
    if (el.matches(':disabled') || (tag === 'INPUT' && el.readOnly)) return null;
    const inputType = tag === 'INPUT' ? (el.type || 'text').toLowerCase() : 'select';
    if (tag === 'INPUT' && ['hidden', 'checkbox', 'radio', 'submit', 'button', 'image', 'file', 'reset'].includes(inputType)) {
      return null;
    }
    if (!isVisible(el)) return null;
    const rawAc = (el.getAttribute('autocomplete') || '').trim().toLowerCase();
    const acTokens = rawAc.split(/\\s+/).filter(Boolean);
    const ac = acTokens.find((t) =>
      ['cc-number','cc-csc','cc-exp','cc-exp-month','cc-exp-year','cc-name','cc-given-name','cc-family-name','given-name','family-name','postal-code','street-address','address-line1','address-level2','address-level1','country','country-name'].includes(t)
    ) || '';
    const text = labelFor(el);
    let role = null;
    if (ac === 'cc-number') role = 'card_number';
    else if (ac === 'cc-csc') role = 'cvc';
    else if (ac === 'cc-exp') role = 'exp_combined';
    else if (ac === 'cc-exp-month') role = 'exp_month';
    else if (ac === 'cc-exp-year') role = 'exp_year';
    else if (ac === 'cc-name') role = 'cardholder_name';
    else if (ac === 'cc-given-name' || ac === 'given-name') role = 'cardholder_first_name';
    else if (ac === 'cc-family-name' || ac === 'family-name') role = 'cardholder_last_name';
    else if (ac === 'postal-code') role = 'postal_code';
    else if (ac === 'address-line1' || ac === 'street-address') role = 'billing_line1';
    else if (ac === 'address-level2') role = 'billing_city';
    else if (ac === 'address-level1') role = 'billing_state';
    else if (ac === 'country' || ac === 'country-name') role = 'billing_country';
    else if (/\\b(?:card\\s*number|cardnumber|card_number|pan|cc[-_]?num)\\b/.test(text)) role = 'card_number';
    else if (/\\b(?:cvc|cvv2?|csc|cid|security\\s*code|card\\s*code|cardcode)\\b/.test(text)) role = 'cvc';
    else if (tag === 'SELECT' && /\\b(?:exp\\w*\\s*month|month|expmonth|exp_month|mm)\\b/.test(text)) role = 'exp_month';
    else if (tag === 'SELECT' && /\\b(?:exp\\w*\\s*year|year|expyear|exp_year|yyyy?)\\b/.test(text)) role = 'exp_year';
    else if (/\\b(?:exp\\w*\\s*month|expmonth|exp_month)\\b/.test(text)) role = 'exp_month';
    else if (/\\b(?:exp\\w*\\s*year|expyear|exp_year)\\b/.test(text)) role = 'exp_year';
    else if (/\\b(?:expir\\w*|exp[-_ ]?date|mm\\s*\\/\\s*yy(?:yy)?|valid\\s*thru)\\b/.test(text)) role = 'exp_combined';
    else if (/\\b(?:first\\s*name|given\\s*name|fname|first_name)\\b/.test(text)) role = 'cardholder_first_name';
    else if (/\\b(?:last\\s*name|family\\s*name|surname|lname|last_name)\\b/.test(text)) role = 'cardholder_last_name';
    else if (/\\b(?:name\\s+on\\s+card|cardholder|card\\s+holder)\\b/.test(text)) role = 'cardholder_name';
    else if (/\\b(?:zip|postal\\s*code|postcode)\\b/.test(text)) role = 'postal_code';
    if (!role) return null;
    if (role === 'exp_combined' && tag !== 'INPUT') return null;
    return {
      el,
      meta: {
        role,
        tag,
        inputType,
        autocomplete: rawAc,
        maxLength: tag === 'INPUT' && typeof el.maxLength === 'number' ? el.maxLength : -1,
        placeholder: el.getAttribute('placeholder') || '',
      },
    };
  };
  const found = [];
  for (const root of roots) {
    for (const el of root.querySelectorAll('input, select')) {
      const item = classify(el);
      if (item) found.push(item);
    }
  }
  return found;
})()`;

async function describeObjectBackendNodeId(session: CDPSession, objectId: string): Promise<number | undefined> {
  const { node } = await bounded(session.send('DOM.describeNode', { objectId }));
  return typeof node.backendNodeId === 'number' && node.backendNodeId > 0 ? node.backendNodeId : undefined;
}

/**
 * Inspects a live HTTPS checkout page across same-origin and cross-origin frames in isolated worlds to bind either
 * a verified Stripe `.AiAgentPaymentSteering` (`link_pay_token`) surface or a multi-frame card-entry form.
 * Fails closed (`undefined`) if top-level or commit frame is not HTTPS, required fields are missing/ambiguous, or
 * the card number and its security code are not asked for by one and the same site.
 */
export async function inspectPaymentSurface(
  page: Page,
  commitElement: ElementHandle | undefined,
  options: InspectPaymentSurfaceOptions,
): Promise<BoundCardFormSurface | BoundSteeringTokenSurface | undefined> {
  const topOrigin = httpsOrigin(page.url());
  if (!topOrigin) return undefined;
  let checkoutOrigin = topOrigin.origin;
  if (commitElement) {
    const commitFrame = await commitElement.ownerFrame();
    const commitFrameOrigin = commitFrame && httpsOrigin(commitFrame.url());
    if (!commitFrameOrigin) return undefined;
    checkoutOrigin = commitFrameOrigin.origin;
  }

  const collected = await collectFrameTargets(page);
  if (!collected) return undefined;
  const { sessions, frames, everyFrameRead } = collected;
  const objectGroup = `gws-ea-pay-inspect-${randomUUID()}`;

  try {
    if (options.allowSteeringToken) {
      const steeringCandidates: BoundSteeringTokenSurface[] = [];
      for (const { session, frame } of frames) {
        if (!isStripePaymentFrameUrl(frame.url)) continue;
        const parsedOrigin = httpsOrigin(frame.url);
        if (!parsedOrigin) continue;
        try {
          const { executionContextId } = await bounded(
            session.send('Page.createIsolatedWorld', { frameId: frame.id, worldName: WORLD_NAME }),
          );
          const evaluated = await bounded(
            session.send('Runtime.evaluate', {
              contextId: executionContextId,
              expression: INSPECT_STEERING_SCRIPT,
              returnByValue: false,
              objectGroup,
            }),
          );
          const objId = evaluated.result.objectId;
          if (!objId) continue;
          const props = await bounded(session.send('Runtime.getProperties', { objectId: objId, ownProperties: true }));
          const accountProp = props.result.find((p) => p.name === 'account')?.value?.value;
          const inputObjId = props.result.find((p) => p.name === 'input')?.value?.objectId;
          if (typeof accountProp !== 'string' || !MERCHANT_ACCOUNT_RE.test(accountProp) || !inputObjId) continue;
          const backendNodeId = await describeObjectBackendNodeId(session, inputObjId);
          if (!backendNodeId) continue;
          steeringCandidates.push({
            kind: 'steering_token',
            protocol: 'link_pay_token',
            merchantAccountId: accountProp,
            checkoutOrigin,
            checkoutSite: options.checkoutSite,
            frameId: frame.id,
            loaderId: frame.loaderId,
            frameUrl: frame.url,
            origin: parsedOrigin.origin,
            inputBackendNodeId: backendNodeId,
          });
          // eslint-disable-next-line no-catch-all/no-catch-all -- unreadable frame fails closed for that frame
        } catch {
          continue;
        }
      }
      if (steeringCandidates.length === 1) return steeringCandidates[0];
    }

    const checkoutSite = options.checkoutSite.toLowerCase();
    const found: BoundPaymentField[] = [];
    let allRead = everyFrameRead;
    for (const { session, frame } of frames) {
      const parsedOrigin = httpsOrigin(frame.url);
      const site = registrableSite(frame.url);
      if (!parsedOrigin || !site) continue;
      const processorFrame = isPaymentFrameUrl(frame.url) || site !== checkoutSite;
      try {
        const { executionContextId } = await bounded(
          session.send('Page.createIsolatedWorld', { frameId: frame.id, worldName: WORLD_NAME }),
        );
        const evaluated = await bounded(
          session.send('Runtime.evaluate', {
            contextId: executionContextId,
            expression: INSPECT_CARD_FIELDS_SCRIPT,
            returnByValue: false,
            objectGroup,
          }),
        );
        const arrayId = evaluated.result.objectId;
        if (!arrayId) continue;
        const props = await bounded(session.send('Runtime.getProperties', { objectId: arrayId, ownProperties: true }));
        for (const prop of props.result) {
          if (!/^\d+$/u.test(prop.name) || !prop.value?.objectId) continue;
          const itemProps = await bounded(
            session.send('Runtime.getProperties', { objectId: prop.value.objectId, ownProperties: true }),
          );
          const elObjId = itemProps.result.find((p) => p.name === 'el')?.value?.objectId;
          const metaObjId = itemProps.result.find((p) => p.name === 'meta')?.value?.objectId;
          if (!elObjId || !metaObjId) continue;
          const metaResult = await bounded(
            session.send('Runtime.callFunctionOn', {
              objectId: metaObjId,
              functionDeclaration: 'function() { return this; }',
              returnByValue: true,
            }),
          );
          const meta = metaResult.result.value as RawFieldCandidate | undefined;
          if (!meta) continue;
          const backendNodeId = await describeObjectBackendNodeId(session, elObjId);
          if (!backendNodeId) continue;
          const bound: BoundPaymentField = {
            role: meta.role,
            frameId: frame.id,
            loaderId: frame.loaderId,
            frameUrl: frame.url,
            origin: parsedOrigin.origin,
            backendNodeId,
            tag: meta.tag,
            inputType: meta.inputType,
            autocomplete: meta.autocomplete,
            maxLength: meta.maxLength,
            placeholder: meta.placeholder,
            processorFrame,
          };
          found.push(bound);
        }
        // eslint-disable-next-line no-catch-all/no-catch-all -- skip transient detached frame; missing required fields fail closed below
      } catch {
        allRead = false;
      }
    }

    const asking = (role: PaymentFieldRole, sites: readonly string[]): BoundPaymentField[] =>
      found.filter((field) => field.role === role && sites.includes(registrableSite(field.origin) ?? ''));
    const recipients = new Map(
      found
        .filter((field) => field.role === 'card_number')
        .flatMap((field) => {
          const sites = cardRecipientSites(field.origin);
          return sites && asking('cvc', sites).length > 0 ? [[sites[0], sites] as const] : [];
        }),
    );
    if (recipients.size !== 1) return undefined;
    const [recipient] = [...recipients.values()];
    // A form from a company nobody listed is the checkout's only when no other frame could be hiding the real one.
    if (!allRead && unlistedCardRecipient(recipient, checkoutSite)) return undefined;
    const cardNumbers = asking('card_number', recipient);
    const cvcs = asking('cvc', recipient);
    if (cardNumbers.length !== 1 || cvcs.length !== 1) return undefined;
    const approved = [...recipient, checkoutSite, registrableSite(checkoutOrigin) ?? ''];
    const expCombined = asking('exp_combined', approved);
    const expMonths = asking('exp_month', approved);
    const expYears = asking('exp_year', approved);
    const hasCombined = expCombined.length === 1 && expMonths.length === 0 && expYears.length === 0;
    const hasSplit = expMonths.length === 1 && expYears.length === 1 && expCombined.length === 0;
    if (!hasCombined && !hasSplit) return undefined;

    const cardNumber = cardNumbers[0];
    const cvc = cvcs[0];
    const boundFields: BoundPaymentField[] = [
      cardNumber,
      ...(hasCombined ? [expCombined[0]] : [expMonths[0], expYears[0]]),
      cvc,
    ];
    const optionalRoles: readonly PaymentFieldRole[] = [
      'cardholder_name',
      'postal_code',
      'billing_line1',
      'billing_city',
      'billing_state',
      'billing_country',
    ];
    for (const role of optionalRoles) {
      const list = asking(role, approved);
      if (list.length === 1) boundFields.push(list[0]);
    }
    // Name parts are the card's only inside a processor's hosted card form, where the agent cannot type; on the
    // merchant's own page a first or last name field is the agent's to fill.
    if (cardNumber.processorFrame) {
      for (const role of ['cardholder_first_name', 'cardholder_last_name'] as const) {
        const list = asking(role, recipient).filter((field) => field.frameId === cardNumber.frameId);
        if (list.length === 1) boundFields.push(list[0]);
      }
    }

    return {
      kind: 'card_form',
      checkoutOrigin,
      checkoutSite: options.checkoutSite,
      allowedDestinationSites: recipient,
      fields: boundFields,
    };
  } finally {
    releaseAndDetachSessions(sessions, objectGroup);
  }
}

function formatExpiryValue(field: BoundPaymentField, credential: IssuedCardCredential): string {
  const mm = String(credential.expMonth).padStart(2, '0');
  const yyyy = String(credential.expYear);
  const yy = yyyy.slice(-2);
  if (field.role === 'exp_month') return mm;
  if (field.role === 'exp_year') return field.maxLength === 2 ? yy : yyyy;
  if (/yyyy/iu.test(field.placeholder) || field.maxLength === 7) return `${mm}/${yyyy}`;
  return `${mm}/${yy}`;
}

/** The cardholder's name split for a form that asks for it in two: the last word is the family name. */
function nameParts(credential: IssuedCardCredential): { first: string; last?: string } | undefined {
  const words = (credential.billingAddress?.name ?? '').trim().split(/\s+/u).filter(Boolean);
  if (!words.length) return undefined;
  if (words.length === 1) return { first: words[0] };
  return { first: words.slice(0, -1).join(' '), last: words[words.length - 1] };
}

function valueForField(field: BoundPaymentField, credential: IssuedCardCredential): string | undefined {
  switch (field.role) {
    case 'card_number':
      return credential.pan.replace(/\D+/gu, '');
    case 'cvc':
      return credential.cvc.trim();
    case 'exp_combined':
    case 'exp_month':
    case 'exp_year':
      return formatExpiryValue(field, credential);
    case 'cardholder_name':
      return credential.billingAddress?.name;
    case 'cardholder_first_name':
      return nameParts(credential)?.first;
    case 'cardholder_last_name':
      return nameParts(credential)?.last;
    case 'postal_code':
      return credential.billingAddress?.postalCode;
    case 'billing_line1':
      return credential.billingAddress?.line1;
    case 'billing_city':
      return credential.billingAddress?.city;
    case 'billing_state':
      return credential.billingAddress?.state;
    case 'billing_country':
      return credential.billingAddress?.country;
  }
}

function isDigitsComparableRole(role: PaymentFieldRole): boolean {
  return (
    role === 'card_number' || role === 'cvc' || role === 'exp_combined' || role === 'exp_month' || role === 'exp_year'
  );
}

const VALIDATE_BOUND_FIELD_FN = `function(expectedTag, expectedType) {
  if (location.protocol !== 'https:' || !this.isConnected) return false;
  if (this.tagName !== expectedTag) return false;
  if (this.matches(':disabled')) return false;
  if (expectedTag === 'INPUT') {
    if (this.readOnly) return false;
    const type = (this.type || 'text').toLowerCase();
    if (type !== expectedType) return false;
  }
  ${IS_VISIBLE_SNIPPET}
  return isVisible(this);
}`;

const SET_INPUT_VALUE_FN = `function(value, skipIfNonEmpty) {
  const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
  if (!desc || !desc.set || !desc.get) return { ok: false, current: '' };
  if (skipIfNonEmpty && String(desc.get.call(this) || '').trim() !== '') {
    return { ok: true, skipped: true, current: String(desc.get.call(this)) };
  }
  this.focus();
  desc.set.call(this, value);
  this.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertReplacementText', data: value }));
  this.dispatchEvent(new Event('change', { bubbles: true }));
  this.blur();
  return { ok: true, skipped: false, current: String(desc.get.call(this) || '') };
}`;

const SET_SELECT_OPTION_FN = `function(role, monthNum, yearNum, monthNames, rawValue, skipIfNonEmpty) {
  const desc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
  if (!desc || !desc.set || !desc.get) return { ok: false };
  if (skipIfNonEmpty && String(desc.get.call(this) || '').trim() !== '') return { ok: true, skipped: true };
  const options = Array.from(this.options).filter((opt) => !opt.disabled && String(opt.value).trim() !== '');
  let matches = [];
  if (role === 'exp_month') {
    const mm = String(monthNum).padStart(2, '0');
    const m = String(monthNum);
    const names = monthNames[monthNum - 1] || [];
    const monthFromLabel = (label) => {
      const lower = String(label || '').trim().toLowerCase();
      if (!lower) return null;
      const found = [];
      for (let i = 0; i < monthNames.length; i++) {
        if ((monthNames[i] || []).some((n) => new RegExp('\\\\b' + n + '\\\\b').test(lower))) {
          found.push(i + 1);
        }
      }
      return found.length === 1 ? found[0] : null;
    };
    const labelMatches = options.filter((opt) => monthFromLabel(opt.textContent) === monthNum);
    if (labelMatches.length) {
      matches = labelMatches;
    } else {
      matches = options.filter((opt) => {
        const val = String(opt.value).trim();
        if (val !== mm && val !== m) return false;
        const explicitMonth = monthFromLabel(opt.textContent);
        return explicitMonth === null || explicitMonth === monthNum;
      });
      if (!matches.length) {
        matches = options.filter((opt) => {
          const text = String(opt.textContent || '').trim().toLowerCase();
          return text.startsWith(mm) || new RegExp('^' + m + '(?:\\\\b|\\\\s|-)').test(text)
            || names.some((n) => new RegExp('\\\\b' + n + '\\\\b').test(text));
        });
      }
    }
  } else if (role === 'exp_year') {
    const yyyy = String(yearNum);
    const yy = yyyy.slice(-2);
    matches = options.filter((opt) => {
      const val = String(opt.value).trim();
      return val === yyyy || val === yy;
    });
    if (!matches.length) {
      matches = options.filter((opt) => {
        const text = String(opt.textContent || '').trim();
        return text === yyyy || text === yy || text.includes(yyyy);
      });
    }
  } else {
    const needle = String(rawValue || '').trim().toLowerCase();
    matches = options.filter((opt) =>
      String(opt.value).trim().toLowerCase() === needle || String(opt.textContent || '').trim().toLowerCase() === needle
    );
  }
  const uniqueValues = [...new Set(matches.map((opt) => opt.value))];
  if (uniqueValues.length !== 1) return { ok: false };
  const targetValue = uniqueValues[0];
  this.focus();
  desc.set.call(this, targetValue);
  this.dispatchEvent(new Event('input', { bubbles: true }));
  this.dispatchEvent(new Event('change', { bubbles: true }));
  this.blur();
  return { ok: String(desc.get.call(this)) === targetValue };
}`;

const ARM_FOCUS_GUARD_FN = `function() {
  const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
  if (desc && desc.set) desc.set.call(this, '');
  const self = this;
  const state = { hijacked: false };
  const onLeave = (e) => {
    if (e.type === 'focusin' && e.target !== self) state.hijacked = true;
    if (e.type === 'focusout' && e.target === self) state.hijacked = true;
    if (e.type === 'blur' && (e.target === self || e.target === window)) state.hijacked = true;
  };
  const detach = () => {
    document.removeEventListener('focusout', onLeave, true);
    document.removeEventListener('focusin', onLeave, true);
    window.removeEventListener('blur', onLeave, true);
  };
  document.addEventListener('focusout', onLeave, true);
  document.addEventListener('focusin', onLeave, true);
  window.addEventListener('blur', onLeave, true);
  try {
    this.focus();
  } catch (err) {
    detach();
    throw err;
  }
  if (state.hijacked || !document.hasFocus()) {
    detach();
    return 'hijacked';
  }
  if (document.activeElement !== self) {
    detach();
    return 'failed';
  }
  self.__gwsPayGuard = {
    state,
    disarm() {
      detach();
      delete self.__gwsPayGuard;
      const cur = desc && desc.get ? String(desc.get.call(self) || '') : '';
      return {
        hijacked: state.hijacked,
        activeMatches: document.hasFocus() && document.activeElement === self,
        current: cur,
      };
    },
  };
  return 'armed';
}`;

const DISARM_FOCUS_GUARD_FN = `function() {
  const guard = this.__gwsPayGuard;
  if (!guard) return { hijacked: true, activeMatches: false, current: '' };
  const result = guard.disarm();
  this.dispatchEvent(new Event('change', { bubbles: true }));
  this.blur();
  return result;
}`;

function valueMatches(role: PaymentFieldRole, actual: string, expected: string): boolean {
  if (isDigitsComparableRole(role)) {
    const a = actual.replace(/\D+/gu, '');
    const e = expected.replace(/\D+/gu, '');
    return a.length > 0 && a === e;
  }
  return actual.trim() === expected.trim();
}

export interface PreExistingCvcNode {
  readonly frameId: string;
  readonly loaderId: string;
  readonly backendNodeId: number;
}

const FIND_PREEXISTING_CVC_ELS_FN = `function(cvcValue) {
  if (!cvcValue) return null;
  const inputDesc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
  const taDesc = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
  ${COLLECT_ROOTS_SNIPPET}
  const found = [];
  for (const root of roots) {
    for (const el of root.querySelectorAll('input, textarea, [contenteditable]')) {
      let cur = '';
      if (el instanceof HTMLInputElement && inputDesc && inputDesc.get) {
        cur = String(inputDesc.get.call(el) || '');
      } else if (el instanceof HTMLTextAreaElement && taDesc && taDesc.get) {
        cur = String(taDesc.get.call(el) || '');
      } else if (el instanceof HTMLElement && el.isContentEditable) {
        cur = String(el.textContent || '');
      }
      if (cur.trim() === cvcValue) found.push(el);
    }
  }
  return found.length > 0 ? found : null;
}`;

export async function fillNativePaymentGroup(
  page: Page,
  surface: BoundCardFormSurface,
  credential: IssuedCardCredential,
  assertActive?: () => Promise<void>,
  options?: {
    readonly writtenFields?: Set<number>;
    readonly preExistingCvcNodes?: PreExistingCvcNode[];
    readonly checkoutFrameLoaders?: Map<string, string>;
  },
): Promise<PaymentFillResult> {
  assertPaymentDiagnosticsSafe();
  if (!httpsOrigin(page.url())) return 'not_inserted';
  await assertActive?.();

  const collected = await collectFrameTargets(page);
  if (!collected) return 'not_inserted';
  const { sessions, frames } = collected;
  const frameMap = new Map<string, FrameTargetEntry>(frames.map((entry) => [entry.frame.id, entry]));
  const objectGroup = `gws-ea-pay-fill-${randomUUID()}`;

  interface ResolvedField {
    readonly field: BoundPaymentField;
    readonly session: CDPSession;
    readonly objectId: string;
  }

  try {
    const resolved: ResolvedField[] = [];
    const contextByFrame = new Map<string, number>();

    for (const field of surface.fields) {
      const target = frameMap.get(field.frameId);
      if (!target || target.frame.loaderId !== field.loaderId) return 'not_inserted';
      const currentOrigin = httpsOrigin(target.frame.url);
      if (!currentOrigin || currentOrigin.origin !== field.origin) return 'not_inserted';

      let executionContextId = contextByFrame.get(field.frameId);
      if (executionContextId === undefined) {
        try {
          const created = await bounded(
            target.session.send('Page.createIsolatedWorld', { frameId: field.frameId, worldName: WORLD_NAME }),
          );
          executionContextId = created.executionContextId;
          contextByFrame.set(field.frameId, executionContextId);
          // eslint-disable-next-line no-catch-all/no-catch-all -- failed isolated world creation fails closed
        } catch {
          return 'not_inserted';
        }
      }

      let objectId: string | undefined;
      try {
        const res = await bounded(
          target.session.send('DOM.resolveNode', {
            backendNodeId: field.backendNodeId,
            executionContextId,
            objectGroup,
          }),
        );
        objectId = res.object.objectId;
        // eslint-disable-next-line no-catch-all/no-catch-all -- detached node fails closed
      } catch {
        return 'not_inserted';
      }
      if (!objectId) return 'not_inserted';

      const valid = await bounded(
        target.session.send('Runtime.callFunctionOn', {
          objectId,
          functionDeclaration: VALIDATE_BOUND_FIELD_FN,
          arguments: [{ value: field.tag }, { value: field.inputType }],
          returnByValue: true,
        }),
      );
      if (valid.result.value !== true) return 'not_inserted';
      resolved.push({ field, session: target.session, objectId });
    }

    // Record all checkout frame loaders at fill time so an iframe remount cannot drop surviving checkout documents from cleanup.
    if (options?.checkoutFrameLoaders) {
      for (const entry of frames) {
        options.checkoutFrameLoaders.set(entry.frame.id, entry.frame.loaderId);
      }
    }

    // Snapshot any unrelated elements that already hold the CVC digits BEFORE any secret is written to Chrome,
    // excluding all bound payment surface fields so written payment inputs can never be exempted from sweep/verification.
    if (options?.preExistingCvcNodes && /^\d{3,4}$/u.test(credential.cvc)) {
      const boundNodeIds = new Set<number>(surface.fields.map((f) => f.backendNodeId));
      for (const entry of frames) {
        try {
          let ctxId = contextByFrame.get(entry.frame.id);
          if (ctxId === undefined) {
            const created = await bounded(
              entry.session.send('Page.createIsolatedWorld', { frameId: entry.frame.id, worldName: WORLD_NAME }),
            );
            ctxId = created.executionContextId;
            contextByFrame.set(entry.frame.id, ctxId);
          }
          const evalRes = await bounded(
            entry.session.send('Runtime.evaluate', {
              contextId: ctxId,
              expression: `(${FIND_PREEXISTING_CVC_ELS_FN})(${JSON.stringify(credential.cvc)})`,
              returnByValue: false,
              objectGroup,
            }),
          );
          if (evalRes.result.objectId && evalRes.result.subtype === 'array') {
            const props = await bounded(
              entry.session.send('Runtime.getProperties', {
                objectId: evalRes.result.objectId,
                ownProperties: true,
              }),
            );
            for (const prop of props.result) {
              if (!/^\d+$/u.test(prop.name) || !prop.value?.objectId) continue;
              const desc = await bounded(entry.session.send('DOM.describeNode', { objectId: prop.value.objectId }));
              if (boundNodeIds.has(desc.node.backendNodeId)) continue;
              options.preExistingCvcNodes.push({
                frameId: entry.frame.id,
                loaderId: entry.frame.loaderId,
                backendNodeId: desc.node.backendNodeId,
              });
            }
          }
          // eslint-disable-next-line no-catch-all/no-catch-all -- unreadable frame stays unattributed (fail-closed on cleanup)
        } catch {
          // no-op
        }
      }
    }

    const requiredRoles = new Set<PaymentFieldRole>(['card_number', 'cvc', 'exp_combined', 'exp_month', 'exp_year']);
    for (const { field, session, objectId } of resolved) {
      await assertActive?.();
      const val = valueForField(field, credential);
      const isOptional = !requiredRoles.has(field.role);
      if (!val) {
        if (isOptional) continue;
        return 'changed';
      }

      if (field.tag === 'SELECT') {
        options?.writtenFields?.add(field.backendNodeId);
        const res = await bounded(
          session.send('Runtime.callFunctionOn', {
            objectId,
            functionDeclaration: SET_SELECT_OPTION_FN,
            arguments: [
              { value: field.role },
              { value: credential.expMonth },
              { value: credential.expYear },
              { value: MONTH_NAMES },
              { value: val },
              { value: isOptional },
            ],
            returnByValue: true,
          }),
        );
        const outcome = res.result.value as { readonly ok: boolean; readonly skipped?: boolean } | undefined;
        if (outcome?.skipped) options?.writtenFields?.delete(field.backendNodeId);
        if (!outcome?.ok) {
          if (isOptional) continue;
          return 'changed';
        }
        continue;
      }

      options?.writtenFields?.add(field.backendNodeId);
      const setRes = await bounded(
        session.send('Runtime.callFunctionOn', {
          objectId,
          functionDeclaration: SET_INPUT_VALUE_FN,
          arguments: [{ value: val }, { value: isOptional }],
          returnByValue: true,
        }),
      );
      const outcome = setRes.result.value as
        { readonly ok: boolean; readonly skipped?: boolean; readonly current: string } | undefined;
      if (outcome?.skipped) options?.writtenFields?.delete(field.backendNodeId);
      if (outcome?.ok && (outcome.skipped || valueMatches(field.role, outcome.current, val))) {
        continue;
      }

      if (!field.processorFrame) {
        if (isOptional) continue;
        return 'changed';
      }

      options?.writtenFields?.add(field.backendNodeId);

      const armed = await bounded(
        session.send('Runtime.callFunctionOn', {
          objectId,
          functionDeclaration: ARM_FOCUS_GUARD_FN,
          returnByValue: true,
        }),
      );
      if (armed.result.value === 'hijacked') return 'focus_hijacked';
      if (armed.result.value !== 'armed') return 'changed';

      let guardOutcome:
        { readonly hijacked: boolean; readonly activeMatches: boolean; readonly current: string } | undefined;
      let insertSucceeded = false;
      try {
        await bounded(session.send('Input.insertText', { text: val }));
        insertSucceeded = true;
      } finally {
        const disarmPromise = bounded(
          session.send('Runtime.callFunctionOn', {
            objectId,
            functionDeclaration: DISARM_FOCUS_GUARD_FN,
            returnByValue: true,
          }),
        );
        if (insertSucceeded) {
          const guardRes = await disarmPromise;
          guardOutcome = guardRes.result.value as
            { readonly hijacked: boolean; readonly activeMatches: boolean; readonly current: string } | undefined;
        } else {
          await disarmPromise.catch(() => undefined);
        }
      }
      if (!guardOutcome || guardOutcome.hijacked || !guardOutcome.activeMatches) {
        return 'focus_hijacked';
      }
      if (!valueMatches(field.role, guardOutcome.current, val)) {
        if (isOptional) continue;
        return 'changed';
      }
    }

    return 'filled';
  } finally {
    releaseAndDetachSessions(sessions, objectGroup);
  }
}

const VALIDATE_AND_INJECT_STEERING_FN = `function(expectedAccount, token) {
  if (location.protocol !== 'https:' || !this.isConnected || this.disabled) return false;
  if (!(this instanceof HTMLInputElement) || this.name !== 'link_pay_token') return false;
  const block = this.closest('.AiAgentPaymentSteering');
  if (!block) return false;
  ${EXTRACT_MERCHANT_ACCOUNT_SNIPPET}
  if (extractMerchantAccount(block, this) !== expectedAccount) return false;
  const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
  if (!desc || !desc.set) return false;
  desc.set.call(this, token);
  this.dispatchEvent(new Event('input', { bubbles: true }));
  return true;
}`;

const STEERING_VISIBLE_TEXT_SNIPPET = `
  const isElVisible = (el) => {
    if (!el || !(el instanceof Element)) return false;
    let cur = el;
    while (cur) {
      if (cur.hasAttribute && (cur.hasAttribute('hidden') || cur.getAttribute('aria-hidden') === 'true')) return false;
      const st = getComputedStyle(cur);
      if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity) === 0) return false;
      const parent = cur.parentElement;
      if (parent) {
        cur = parent;
      } else {
        const root = cur.getRootNode && cur.getRootNode();
        cur = root && root.host instanceof Element ? root.host : null;
      }
    }
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const visibleStatusMatches = (rootList) => {
    const visibleChunks = [];
    for (const root of rootList) {
      const start = root === document ? document.body : root;
      if (!start) continue;
      const walker = document.createTreeWalker(start, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        const txt = (node.nodeValue || '').trim();
        if (!txt) continue;
        if (isElVisible(node.parentElement)) visibleChunks.push(txt);
      }
    }
    const text = visibleChunks.join('\\n').toLowerCase();
    const matches = text.match(/(?:••••|ending\\s+in|paid\\s+with\\s+link|paying\\s+with\\s+link|link\\s+•)[^\\n]{0,40}/gi) || [];
    return matches.map((m) => m.replace(/\\s+/g, ' ').trim()).join('|');
  };
`;

const READ_STEERING_BASELINE_FN = `function() {
  ${COLLECT_ROOTS_SNIPPET}
  const boundRoot = typeof this.getRootNode === 'function' ? this.getRootNode() : null;
  if (boundRoot && !roots.includes(boundRoot)) roots.push(boundRoot);
  ${STEERING_VISIBLE_TEXT_SNIPPET}
  return visibleStatusMatches(roots);
}`;

const CHECK_STEERING_EXCHANGED_FN = `function(baselineMatches) {
  ${COLLECT_ROOTS_SNIPPET}
  const boundRoot = typeof this.getRootNode === 'function' ? this.getRootNode() : null;
  if (boundRoot && !roots.includes(boundRoot)) roots.push(boundRoot);
  if (this.isConnected) {
    const block = this.closest('.AiAgentPaymentSteering');
    if (block && block.getAttribute('data-exchanged') === 'true') return true;
  }
  ${STEERING_VISIBLE_TEXT_SNIPPET}
  const hasVisibleCardNumber = roots.some((root) =>
    Array.from(root.querySelectorAll('input[autocomplete*="cc-number"]')).some((el) => isElVisible(el))
  );
  if (hasVisibleCardNumber) return false;
  const currentMatches = visibleStatusMatches(roots);
  return currentMatches.length > 0 && currentMatches !== String(baselineMatches || '');
}`;

const CLEAR_STEERING_INPUT_FN = `function() {
  if (!(this instanceof HTMLInputElement) || !this.isConnected) return true;
  const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
  if (desc && desc.set) desc.set.call(this, '');
  return desc && desc.get ? String(desc.get.call(this) || '') === '' : true;
}`;

export async function injectSteeringToken(
  page: Page,
  surface: BoundSteeringTokenSurface,
  token: string,
  assertActive?: () => Promise<void>,
  options: { readonly timeoutMs?: number } = {},
): Promise<SteeringInjectResult> {
  assertPaymentDiagnosticsSafe();
  if (!httpsOrigin(page.url()) || !isStripePaymentFrameUrl(surface.frameUrl)) return { status: 'not_inserted' };
  await assertActive?.();

  const collected = await collectFrameTargets(page);
  if (!collected) return { status: 'not_inserted' };
  const { sessions, frames } = collected;
  const target = frames.find((entry) => entry.frame.id === surface.frameId);
  const objectGroup = `gws-ea-pay-lpt-${randomUUID()}`;
  let resolvedObjectId: string | undefined;

  try {
    if (!target || target.frame.loaderId !== surface.loaderId) return { status: 'not_inserted' };
    const currentOrigin = httpsOrigin(target.frame.url);
    if (!currentOrigin || currentOrigin.origin !== surface.origin || !isStripePaymentFrameUrl(target.frame.url)) {
      return { status: 'not_inserted' };
    }

    const { executionContextId } = await bounded(
      target.session.send('Page.createIsolatedWorld', { frameId: surface.frameId, worldName: WORLD_NAME }),
    );
    const resolved = await bounded(
      target.session.send('DOM.resolveNode', {
        backendNodeId: surface.inputBackendNodeId,
        executionContextId,
        objectGroup,
      }),
    );
    resolvedObjectId = resolved.object.objectId;
    if (!resolvedObjectId) return { status: 'not_inserted' };

    const baselineRes = await bounded(
      target.session.send('Runtime.callFunctionOn', {
        objectId: resolvedObjectId,
        functionDeclaration: READ_STEERING_BASELINE_FN,
        returnByValue: true,
      }),
    );
    const baselineMatches = typeof baselineRes.result.value === 'string' ? baselineRes.result.value : '';

    await assertActive?.();
    const injected = await bounded(
      target.session.send('Runtime.callFunctionOn', {
        objectId: resolvedObjectId,
        functionDeclaration: VALIDATE_AND_INJECT_STEERING_FN,
        arguments: [{ value: surface.merchantAccountId }, { value: token }],
        returnByValue: true,
      }),
    );
    if (injected.result.value !== true) return { status: 'not_inserted' };

    const deadline = Date.now() + (options.timeoutMs ?? DEFAULT_STEERING_TIMEOUT_MS);
    while (Date.now() < deadline) {
      await assertActive?.();
      try {
        const { frameTree } = await bounded(target.session.send('Page.getFrameTree'));
        const live = frameTreeFrames(frameTree).find((f) => f.id === surface.frameId);
        if (!live || live.loaderId !== surface.loaderId) return { status: 'changed' };
        const check = await bounded(
          target.session.send('Runtime.callFunctionOn', {
            objectId: resolvedObjectId,
            functionDeclaration: CHECK_STEERING_EXCHANGED_FN,
            arguments: [{ value: baselineMatches }],
            returnByValue: true,
          }),
        );
        if (check.result.value === true) return { status: 'exchanged' };
        // eslint-disable-next-line no-catch-all/no-catch-all -- transient renderer error retries until deadline
      } catch {
        // no-op
      }
      await sleep(STEERING_POLL_MS);
    }
    return { status: 'exchange_timeout' };
  } finally {
    if (target && resolvedObjectId) {
      await bounded(
        target.session.send('Runtime.callFunctionOn', {
          objectId: resolvedObjectId,
          functionDeclaration: CLEAR_STEERING_INPUT_FN,
          returnByValue: true,
        }),
        PROTOCOL_READ_TIMEOUT_MS,
      ).catch(() => undefined);
    }
    releaseAndDetachSessions(sessions, objectGroup);
  }
}

const SWEEP_AND_CLEAR_SECRETS_FN = `function(secretList, panDigitsList, cvcValue, inCvcReachableDoc, verifyOnly) {
  const inputDesc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
  const taDesc = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
  const preExisting = globalThis.__gwsEaPreCvc;
  ${COLLECT_ROOTS_SNIPPET}
  const matchesSecret = (val) => {
    if (!val) return false;
    if (secretList.some((s) => s && val.includes(s))) return true;
    const digits = val.replace(/\\D+/g, '');
    if (digits.length >= 13 && panDigitsList.some((d) => digits.includes(d))) return true;
    return false;
  };
  const classifyCvcMatch = (el, val) => {
    if (!cvcValue || !val) return 'none';
    if (val.trim() !== cvcValue) return 'none';
    if (preExisting && preExisting.has(el)) return 'none';
    if (!inCvcReachableDoc) return 'none';
    const hint = (
      (el.name || '') + ' ' + (el.id || '') + ' ' +
      (el.autocomplete || '') + ' ' +
      (el.getAttribute && (el.getAttribute('aria-label') || '') || '') + ' ' +
      (el.placeholder || '')
    )
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .toLowerCase();
    if (/(?:cvc|cvv2?|csc|cid|security[_ -]?code|card[_ -]?code|verification[_ -]?code)/i.test(hint)) {
      return 'clear';
    }
    if (/(?:^|[^a-z0-9])(?:order|ref|reference|qty|quantity|count|zip|postal|year|month)(?=$|[^a-z0-9])/.test(hint)) {
      return 'ambiguous';
    }
    return 'clear';
  };
  let allClean = true;
  for (const root of roots) {
    for (const el of root.querySelectorAll('input, textarea, [contenteditable]')) {
      if (el instanceof HTMLInputElement && inputDesc && inputDesc.get && inputDesc.set) {
        const cur = String(inputDesc.get.call(el) || '');
        const directSecret = matchesSecret(cur) || (el.name === 'link_pay_token' && cur !== '');
        const cvcMatch = directSecret ? 'none' : classifyCvcMatch(el, cur);
        if (directSecret || cvcMatch === 'clear') {
          if (verifyOnly) return false;
          inputDesc.set.call(el, '');
          el.dispatchEvent(new Event('input', { bubbles: true }));
          if (String(inputDesc.get.call(el) || '') !== '') allClean = false;
        } else if (cvcMatch === 'ambiguous') {
          if (verifyOnly) return false;
          allClean = false;
        }
      } else if (el instanceof HTMLTextAreaElement && taDesc && taDesc.get && taDesc.set) {
        const cur = String(taDesc.get.call(el) || '');
        const directSecret = matchesSecret(cur);
        const cvcMatch = directSecret ? 'none' : classifyCvcMatch(el, cur);
        if (directSecret || cvcMatch === 'clear') {
          if (verifyOnly) return false;
          taDesc.set.call(el, '');
          el.dispatchEvent(new Event('input', { bubbles: true }));
          if (String(taDesc.get.call(el) || '') !== '') allClean = false;
        } else if (cvcMatch === 'ambiguous') {
          if (verifyOnly) return false;
          allClean = false;
        }
      } else if (el instanceof HTMLElement && el.isContentEditable) {
        const cur = String(el.textContent || '');
        const directSecret = matchesSecret(cur);
        const cvcMatch = directSecret ? 'none' : classifyCvcMatch(el, cur);
        if (directSecret || cvcMatch === 'clear') {
          if (verifyOnly) return false;
          el.textContent = '';
          if (String(el.textContent || '') !== '') allClean = false;
        } else if (cvcMatch === 'ambiguous') {
          if (verifyOnly) return false;
          allClean = false;
        }
      }
    }
  }
  return allClean;
}`;

const CLEAR_BOUND_FIELD_FN = `function() {
  if (!this.isConnected) return true;
  if (this instanceof HTMLInputElement) {
    const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
    if (!desc || !desc.set || !desc.get) return false;
    desc.set.call(this, '');
    this.dispatchEvent(new Event('input', { bubbles: true }));
    return String(desc.get.call(this) || '') === '';
  }
  if (this instanceof HTMLSelectElement) {
    const desc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
    if (desc && desc.set) desc.set.call(this, '');
    return true;
  }
  return true;
}`;

/**
 * Sweeps and clears all filled payment fields and any live inputs/textareas/contenteditable elements across every
 * frame in isolated worlds. Already-navigated or detached frames (`loaderId` changed or frame removed after a
 * post-commit navigation) are treated as cleared so confirmation tabs are preserved; if any live non-navigated field
 * retains a secret (or `pageFieldHoldsHostSecret` stays true), discards the page before releasing active secret
 * tracking, and answers false when the page could not be discarded.
 */
export async function settleFilledPaymentSecrets(
  page: Page,
  surface: BoundPaymentSurface | undefined,
  secretValues: readonly string[],
  discardPage: () => Promise<boolean>,
  options: {
    readonly writtenFields?: ReadonlySet<number>;
    readonly cvcValue?: string;
    readonly preExistingCvcNodes?: readonly PreExistingCvcNode[];
    readonly checkoutFrameLoaders?: ReadonlyMap<string, string>;
  } = {},
): Promise<boolean> {
  let clean = true;
  if (!page.isClosed()) {
    const panDigits = extractPanDigits(secretValues);
    const cvcValue = options.cvcValue && /^\d{3,4}$/u.test(options.cvcValue) ? options.cvcValue : '';
    const boundSurfaceNodeIds = new Set<number>(
      surface?.kind === 'card_form' ? surface.fields.map((f) => f.backendNodeId) : [],
    );
    const preExistingByFrame = new Map<string, PreExistingCvcNode[]>();
    for (const node of options.preExistingCvcNodes ?? []) {
      if (options.writtenFields?.has(node.backendNodeId) || boundSurfaceNodeIds.has(node.backendNodeId)) {
        continue;
      }
      const list = preExistingByFrame.get(node.frameId) ?? [];
      list.push(node);
      preExistingByFrame.set(node.frameId, list);
    }
    const cardSites =
      surface?.kind === 'card_form'
        ? surface.allowedDestinationSites.filter((site) => site !== surface.checkoutSite)
        : [];
    const cvcField = surface?.kind === 'card_form' ? surface.fields.find((f) => f.role === 'cvc') : undefined;

    const computeSurvivingCheckout = (liveFrames: readonly FrameTargetEntry[]): boolean => {
      if (surface === undefined) return true;
      if (options.checkoutFrameLoaders && options.checkoutFrameLoaders.size > 0) {
        return liveFrames.some((entry) => options.checkoutFrameLoaders?.get(entry.frame.id) === entry.frame.loaderId);
      }
      if (!cvcField) return false;
      const target = liveFrames.find((entry) => entry.frame.id === cvcField.frameId);
      return Boolean(target && target.frame.loaderId === cvcField.loaderId);
    };

    const isCvcReachableFrame = (entry: FrameTargetEntry, survivingCheckout: boolean): boolean => {
      if (isPaymentFrameUrl(entry.frame.url) || cardSites.includes(registrableSite(entry.frame.url) ?? '')) return true;
      if (!survivingCheckout) return false;
      const recordedLoader = options.checkoutFrameLoaders?.get(entry.frame.id);
      if (recordedLoader !== undefined) {
        return entry.frame.loaderId === recordedLoader;
      }
      return true;
    };

    const hydratePreExisting = async (
      entry: FrameTargetEntry,
      executionContextId: number,
      objectGroup: string,
    ): Promise<void> => {
      await bounded(
        entry.session.send('Runtime.evaluate', {
          contextId: executionContextId,
          expression: 'globalThis.__gwsEaPreCvc = new WeakSet();',
          returnByValue: true,
        }),
      );
      const preNodes = preExistingByFrame.get(entry.frame.id);
      if (!preNodes) return;
      for (const node of preNodes) {
        if (node.loaderId !== entry.frame.loaderId) continue;
        try {
          const res = await bounded(
            entry.session.send('DOM.resolveNode', {
              backendNodeId: node.backendNodeId,
              executionContextId,
              objectGroup,
            }),
          );
          if (res.object.objectId) {
            await bounded(
              entry.session.send('Runtime.callFunctionOn', {
                objectId: res.object.objectId,
                functionDeclaration: 'function() { globalThis.__gwsEaPreCvc.add(this); }',
                returnByValue: true,
              }),
            );
          }
          // eslint-disable-next-line no-catch-all/no-catch-all -- detached pre-existing node needs no exemption
        } catch {
          // no-op
        }
      }
    };

    const collected = await collectFrameTargets(page, { requireAllLiveFrames: true });
    if (!collected) {
      clean = false;
    } else {
      const { sessions, frames } = collected;
      const frameMap = new Map<string, FrameTargetEntry>(frames.map((entry) => [entry.frame.id, entry]));
      const contextByFrame = new Map<string, number>();
      const worldFor = async (entry: FrameTargetEntry): Promise<number> => {
        const cached = contextByFrame.get(entry.frame.id);
        if (cached !== undefined) return cached;
        const { executionContextId } = await bounded(
          entry.session.send('Page.createIsolatedWorld', { frameId: entry.frame.id, worldName: WORLD_NAME }),
        );
        contextByFrame.set(entry.frame.id, executionContextId);
        return executionContextId;
      };
      const objectGroup = `gws-ea-pay-clear-${randomUUID()}`;
      try {
        if (surface?.kind === 'card_form') {
          for (const field of surface.fields) {
            if (options.writtenFields && !options.writtenFields.has(field.backendNodeId)) continue;
            const target = frameMap.get(field.frameId);
            if (!target || target.frame.loaderId !== field.loaderId) continue;
            try {
              const executionContextId = await worldFor(target);
              const resolved = await bounded(
                target.session.send('DOM.resolveNode', {
                  backendNodeId: field.backendNodeId,
                  executionContextId,
                  objectGroup,
                }),
              );
              if (!resolved.object.objectId) continue;
              const cleared = await bounded(
                target.session.send('Runtime.callFunctionOn', {
                  objectId: resolved.object.objectId,
                  functionDeclaration: CLEAR_BOUND_FIELD_FN,
                  returnByValue: true,
                }),
              );
              if (cleared.result.value !== true) clean = false;
              // eslint-disable-next-line no-catch-all/no-catch-all -- an unreadable live frame that still matches loaderId fails closed
            } catch {
              clean = false;
            }
          }
        }

        const survivingCheckout = computeSurvivingCheckout(frames);
        for (const entry of frames) {
          try {
            const executionContextId = await worldFor(entry);
            await hydratePreExisting(entry, executionContextId, objectGroup);
            const inCvcReachableDoc = isCvcReachableFrame(entry, survivingCheckout);
            const swept = await bounded(
              entry.session.send('Runtime.evaluate', {
                contextId: executionContextId,
                expression: `(${SWEEP_AND_CLEAR_SECRETS_FN})(${JSON.stringify(secretValues)}, ${JSON.stringify(panDigits)}, ${JSON.stringify(cvcValue)}, ${JSON.stringify(inCvcReachableDoc)}, false)`,
                returnByValue: true,
              }),
            );
            if (swept.result.value !== true) clean = false;
            // eslint-disable-next-line no-catch-all/no-catch-all -- failed sweep on live frame fails closed
          } catch {
            clean = false;
          }
        }
      } finally {
        releaseAndDetachSessions(sessions, objectGroup);
      }
    }

    // Post-clear verification pass: re-collect live frames so frames attached during clearing (and any CVC/secret
    // copies restored by later clear handlers) are verified before releasing the hold.
    if (clean && !page.isClosed()) {
      const postCollected = await collectFrameTargets(page, { requireAllLiveFrames: true });
      if (!postCollected) {
        clean = false;
      } else {
        const { sessions: postSessions, frames: postFrames } = postCollected;
        const postObjectGroup = `gws-ea-pay-verify-${randomUUID()}`;
        const postSurvivingCheckout = computeSurvivingCheckout(postFrames);
        try {
          for (const entry of postFrames) {
            try {
              const { executionContextId } = await bounded(
                entry.session.send('Page.createIsolatedWorld', { frameId: entry.frame.id, worldName: WORLD_NAME }),
              );
              await hydratePreExisting(entry, executionContextId, postObjectGroup);
              const inCvcReachableDoc = isCvcReachableFrame(entry, postSurvivingCheckout);
              const verified = await bounded(
                entry.session.send('Runtime.evaluate', {
                  contextId: executionContextId,
                  expression: `(${SWEEP_AND_CLEAR_SECRETS_FN})(${JSON.stringify(secretValues)}, ${JSON.stringify(panDigits)}, ${JSON.stringify(cvcValue)}, ${JSON.stringify(inCvcReachableDoc)}, true)`,
                  returnByValue: true,
                }),
              );
              if (verified.result.value !== true) {
                clean = false;
                break;
              }
              // eslint-disable-next-line no-catch-all/no-catch-all -- failed residual check on live frame fails closed
            } catch {
              clean = false;
              break;
            }
          }
        } finally {
          releaseAndDetachSessions(postSessions, postObjectGroup);
        }
      }
    }

    if (clean && (await withinTime(pageFieldHoldsHostSecret(page), FIELD_READ_WAIT_MS).catch(() => true))) {
      clean = false;
    }
    if (!clean && !(await discardPage())) return false;
  }
  releasePagePaymentSecrets(page, secretValues);
  return true;
}

/**
 * Sweeps any live payment/token fields across all frames before granting manual takeover or after
 * mandate narrowing, closing the page fail-closed if any live frame is unreadable or uncleared.
 */
export async function cleanErrandPaymentDomOnPage(page: Page, discardPage: () => Promise<boolean>): Promise<boolean> {
  return settleFilledPaymentSecrets(page, undefined, [], discardPage);
}
