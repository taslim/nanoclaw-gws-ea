/**
 * Host-sealed isolated-world CDP payment surface inspection, multi-iframe card fill (including `<select>` expiry
 * controls), Stripe `.AiAgentPaymentSteering` (`link_pay_token`) injection, and fail-closed DOM clearing.
 *
 * No PAN, CVC, or Link Pay Token value ever passes through Playwright locator strings, page-world JS, or logs.
 */
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { CDPSession, ElementHandle, Frame, Page } from 'playwright-core';
import { getDomain } from 'tldts';

import { forbidden } from '../../cli/delivery-action.js';
import { browserDiagnosticsUnsafe, httpsOrigin } from './authentication-signatures.js';
import {
  isPaymentFrameUrl,
  isStripePaymentFrameUrl,
  paymentDestinationSitesForCardFrames,
  paymentProcessorHost,
} from './control-facts.js';
import { pageFieldHoldsHostSecret, releasePagePaymentSecrets } from './page-privacy.js';
import {
  bounded,
  frameTreeFrames,
  openTargetSessions,
  PROTOCOL_READ_TIMEOUT_MS,
  type TreeFrame,
} from './page-targets.js';
import type { IssuedCardCredential } from './payment-provider.js';

const WORLD_NAME = 'gws-ea-native-payment';
const MERCHANT_ACCOUNT_RE = /^acct_[A-Za-z0-9]+$/u;
const DEFAULT_STEERING_TIMEOUT_MS = 8_000;
const STEERING_POLL_MS = 150;

function assertPaymentDiagnosticsSafe(): void {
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
  readonly verifiedPaymentFrame: boolean;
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

export type BoundPaymentSurface = BoundCardFormSurface | BoundSteeringTokenSurface;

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
): Promise<{ readonly sessions: Map<Frame, CDPSession>; readonly frames: FrameTargetEntry[] } | undefined> {
  const sessions = await openTargetSessions(page, () => true);
  if (!sessions) return undefined;
  const seen = new Set<string>();
  const frames: FrameTargetEntry[] = [];
  for (const session of sessions.values()) {
    try {
      const { frameTree } = await bounded(session.send('Page.getFrameTree'));
      for (const frame of frameTreeFrames(frameTree)) {
        if (seen.has(frame.id)) continue;
        seen.add(frame.id);
        frames.push({ session, frame });
      }
      // eslint-disable-next-line no-catch-all/no-catch-all -- a transient detached subframe skips itself; required frames fail closed downstream
    } catch {
      continue;
    }
  }
  return { sessions, frames };
}

async function detachSessions(sessions: Map<Frame, CDPSession>): Promise<void> {
  await Promise.all([...sessions.values()].map((session) => session.detach().catch(() => undefined)));
}

function isEligibleCardFrame(frameUrl: string, checkoutSite: string): boolean {
  const parsed = httpsOrigin(frameUrl);
  if (!parsed) return false;
  if (isPaymentFrameUrl(frameUrl) || paymentProcessorHost(parsed.hostname)) return true;
  const site = getDomain(parsed.hostname, { allowPrivateDomains: true })?.toLowerCase();
  return site === checkoutSite.toLowerCase();
}

const INSPECT_STEERING_SCRIPT = `(() => {
  const roots = [document];
  for (let i = 0; i < roots.length; i++) {
    for (const el of roots[i].querySelectorAll('*')) {
      if (el.shadowRoot) roots.push(el.shadowRoot);
    }
  }
  const matches = [];
  for (const root of roots) {
    for (const block of root.querySelectorAll('.AiAgentPaymentSteering')) {
      const input = block.querySelector('input[name="link_pay_token"]');
      if (!(input instanceof HTMLInputElement) || !input.isConnected || input.disabled) continue;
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
      account = account.trim();
      if (!/^acct_[A-Za-z0-9]+$/.test(account)) continue;
      matches.push({ account, input });
    }
  }
  if (matches.length !== 1) return null;
  return matches[0];
})()`;

const INSPECT_CARD_FIELDS_SCRIPT = `(() => {
  const roots = [document];
  for (let i = 0; i < roots.length; i++) {
    for (const el of roots[i].querySelectorAll('*')) {
      if (el.shadowRoot) roots.push(el.shadowRoot);
    }
  }
  const isVisible = (el) => {
    if (!el.isConnected) return false;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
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
      ['cc-number','cc-csc','cc-exp','cc-exp-month','cc-exp-year','cc-name','postal-code','street-address','address-line1','address-level2','address-level1','country','country-name'].includes(t)
    ) || '';
    const text = labelFor(el);
    let role = null;
    if (ac === 'cc-number') role = 'card_number';
    else if (ac === 'cc-csc') role = 'cvc';
    else if (ac === 'cc-exp') role = 'exp_combined';
    else if (ac === 'cc-exp-month') role = 'exp_month';
    else if (ac === 'cc-exp-year') role = 'exp_year';
    else if (ac === 'cc-name') role = 'cardholder_name';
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
 * card_number/cvc origins do not map to a trusted payment destination family.
 */
export async function inspectPaymentSurface(
  page: Page,
  commitElement: ElementHandle | undefined,
  options: InspectPaymentSurfaceOptions,
): Promise<BoundPaymentSurface | undefined> {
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
  const { sessions, frames } = collected;
  const objectGroup = `gws-ea-pay-inspect-${randomUUID()}`;

  try {
    // 1. Prefer Stripe .AiAgentPaymentSteering strictly inside verified Stripe PAYMENT_FRAME origins.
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

    // 2. Otherwise inspect eligible HTTPS frames for a bindable card form.
    const foundByRole = new Map<PaymentFieldRole, BoundPaymentField[]>();
    for (const { session, frame } of frames) {
      if (!isEligibleCardFrame(frame.url, options.checkoutSite)) continue;
      const parsedOrigin = httpsOrigin(frame.url);
      if (!parsedOrigin) continue;
      const verifiedPaymentFrame = isPaymentFrameUrl(frame.url);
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
            verifiedPaymentFrame,
          };
          const list = foundByRole.get(bound.role) ?? [];
          list.push(bound);
          foundByRole.set(bound.role, list);
        }
        // eslint-disable-next-line no-catch-all/no-catch-all -- skip transient detached frame; missing required fields fail closed below
      } catch {
        continue;
      }
    }

    const cardNumbers = foundByRole.get('card_number') ?? [];
    const cvcs = foundByRole.get('cvc') ?? [];
    const expCombined = foundByRole.get('exp_combined') ?? [];
    const expMonths = foundByRole.get('exp_month') ?? [];
    const expYears = foundByRole.get('exp_year') ?? [];

    if (cardNumbers.length !== 1 || cvcs.length !== 1) return undefined;
    const hasCombined = expCombined.length === 1 && expMonths.length === 0 && expYears.length === 0;
    const hasSplit = expMonths.length === 1 && expYears.length === 1 && expCombined.length === 0;
    if (!hasCombined && !hasSplit) return undefined;

    const cardNumber = cardNumbers[0];
    const cvc = cvcs[0];
    const allowedSites = paymentDestinationSitesForCardFrames(cardNumber.origin, cvc.origin, options.checkoutSite);
    if (!allowedSites || allowedSites.size === 0) return undefined;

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
      const list = foundByRole.get(role) ?? [];
      if (list.length === 1) boundFields.push(list[0]);
    }

    return {
      kind: 'card_form',
      checkoutOrigin,
      checkoutSite: options.checkoutSite,
      allowedDestinationSites: [...allowedSites],
      fields: boundFields,
    };
  } finally {
    await Promise.all(
      [...sessions.values()].map((session) =>
        session.send('Runtime.releaseObjectGroup', { objectGroup }).catch(() => undefined),
      ),
    );
    await detachSessions(sessions);
  }
}

function formatExpiryValue(field: BoundPaymentField, credential: IssuedCardCredential): string {
  const mm = String(credential.expMonth).padStart(2, '0');
  const yyyy = String(credential.expYear);
  const yy = yyyy.slice(-2);
  if (field.role === 'exp_month') return mm;
  if (field.role === 'exp_year') return field.maxLength === 2 ? yy : yyyy;
  // exp_combined
  if (/yyyy/iu.test(field.placeholder) || field.maxLength === 7) return `${mm}/${yyyy}`;
  return `${mm}/${yy}`;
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
      return credential.cardholderName ?? credential.billingAddress?.name;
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
  const style = getComputedStyle(this);
  if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
  const rect = this.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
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
    matches = options.filter((opt) => {
      const val = String(opt.value).trim();
      return val === mm || val === m;
    });
    if (!matches.length) {
      matches = options.filter((opt) => {
        const text = String(opt.textContent || '').trim().toLowerCase();
        return text.startsWith(mm) || new RegExp('^' + m + '(?:\\\\b|\\\\s|-)').test(text)
          || names.some((n) => new RegExp('\\\\b' + n + '\\\\b').test(text));
      });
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
  this.focus();
  if (document.activeElement !== this) return false;
  const self = this;
  const state = { hijacked: false };
  const onLeave = (e) => {
    if (e.type === 'focusin' && e.target !== self) state.hijacked = true;
    if ((e.type === 'focusout' || e.type === 'blur') && e.target === self) state.hijacked = true;
  };
  document.addEventListener('focusout', onLeave, true);
  document.addEventListener('focusin', onLeave, true);
  window.addEventListener('blur', onLeave, true);
  self.__gwsPayGuard = {
    state,
    disarm() {
      document.removeEventListener('focusout', onLeave, true);
      document.removeEventListener('focusin', onLeave, true);
      window.removeEventListener('blur', onLeave, true);
      delete self.__gwsPayGuard;
      const cur = desc && desc.get ? String(desc.get.call(self) || '') : '';
      return { hijacked: state.hijacked, activeMatches: document.activeElement === self, current: cur };
    },
  };
  return true;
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

/**
 * Revalidates every bound payment field across all involved frames before writing a single byte, then fills all
 * required (and available empty optional) card fields inside isolated CDP worlds.
 */
export async function fillNativePaymentGroup(
  page: Page,
  surface: BoundCardFormSurface,
  credential: IssuedCardCredential,
  assertActive?: () => Promise<void>,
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
    // Phase 1: Revalidate every single bound field BEFORE writing a single character.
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

    // Phase 2: Write values field by field.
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
        const outcome = res.result.value as { readonly ok: boolean } | undefined;
        if (!outcome?.ok) {
          if (isOptional) continue;
          return 'changed';
        }
        continue;
      }

      // <INPUT>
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
      if (outcome?.ok && (outcome.skipped || valueMatches(field.role, outcome.current, val))) {
        continue;
      }

      // Scoped CDP Input.insertText fallback ONLY for verified cross-origin PAYMENT_FRAME processor iframes.
      if (!field.verifiedPaymentFrame) {
        if (isOptional) continue;
        return 'changed';
      }

      const armed = await bounded(
        session.send('Runtime.callFunctionOn', {
          objectId,
          functionDeclaration: ARM_FOCUS_GUARD_FN,
          returnByValue: true,
        }),
      );
      if (armed.result.value !== true) return 'changed';

      await bounded(session.send('Input.insertText', { text: val }));

      const guardRes = await bounded(
        session.send('Runtime.callFunctionOn', {
          objectId,
          functionDeclaration: DISARM_FOCUS_GUARD_FN,
          returnByValue: true,
        }),
      );
      const guardOutcome = guardRes.result.value as
        { readonly hijacked: boolean; readonly activeMatches: boolean; readonly current: string } | undefined;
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
    await Promise.all(
      [...sessions.values()].map((session) =>
        session.send('Runtime.releaseObjectGroup', { objectGroup }).catch(() => undefined),
      ),
    );
    await detachSessions(sessions);
  }
}

const VALIDATE_AND_INJECT_STEERING_FN = `function(expectedAccount, token) {
  if (location.protocol !== 'https:' || !this.isConnected || this.disabled) return false;
  if (!(this instanceof HTMLInputElement) || this.name !== 'link_pay_token') return false;
  const block = this.closest('.AiAgentPaymentSteering');
  if (!block) return false;
  let account = block.getAttribute('data-stripe-merchant-account')
    || this.getAttribute('data-stripe-merchant-account')
    || '';
  if (!account) {
    const marker = block.querySelector('[data-stripe-merchant-account]');
    if (marker) account = marker.getAttribute('data-stripe-merchant-account') || '';
  }
  if (!account) {
    const ancestor = block.closest('[data-stripe-merchant-account]');
    if (ancestor) account = ancestor.getAttribute('data-stripe-merchant-account') || '';
  }
  if (account.trim() !== expectedAccount) return false;
  const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
  if (!desc || !desc.set) return false;
  desc.set.call(this, token);
  this.dispatchEvent(new Event('input', { bubbles: true }));
  return true;
}`;

const CHECK_STEERING_EXCHANGED_SCRIPT = `(() => {
  const block = document.querySelector('.AiAgentPaymentSteering');
  if (!block) return true;
  if (block.getAttribute('data-exchanged') === 'true') return true;
  const input = block.querySelector('input[name="link_pay_token"]');
  if (!input || !input.isConnected) return true;
  const text = (document.body?.innerText || '').toLowerCase();
  const hasSavedCard = /(?:••••|ending\\s+in|paid\\s+with\\s+link|link\\s+•)/i.test(text);
  const hasVisibleCardNumber = Array.from(document.querySelectorAll('input[autocomplete*="cc-number"]')).some((el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  });
  return hasSavedCard && !hasVisibleCardNumber;
})()`;

const CLEAR_STEERING_INPUT_FN = `function() {
  if (!(this instanceof HTMLInputElement) || !this.isConnected) return true;
  const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
  if (desc && desc.set) desc.set.call(this, '');
  return desc && desc.get ? String(desc.get.call(this) || '') === '' : true;
}`;

/**
 * Injects a Link Pay Token into a verified Stripe `.AiAgentPaymentSteering` `input[name="link_pay_token"]` using
 * the native `HTMLInputElement.prototype.value` setter + `input` event, waits up to `timeoutMs` for Stripe's
 * saved-card transition, and always clears `input[name="link_pay_token"]` in `finally`.
 */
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
          target.session.send('Runtime.evaluate', {
            contextId: executionContextId,
            expression: CHECK_STEERING_EXCHANGED_SCRIPT,
            returnByValue: true,
          }),
        );
        if (check.result.value === true) return { status: 'exchanged' };
        // eslint-disable-next-line no-catch-all/no-catch-all -- transient renderer error retries until deadline
      } catch {
        // retry until deadline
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
    await Promise.all(
      [...sessions.values()].map((session) =>
        session.send('Runtime.releaseObjectGroup', { objectGroup }).catch(() => undefined),
      ),
    );
    await detachSessions(sessions);
  }
}

const SWEEP_AND_CLEAR_SECRETS_FN = `function(secretList, panDigitsList) {
  const inputDesc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
  const taDesc = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
  const roots = [document];
  for (let i = 0; i < roots.length; i++) {
    for (const el of roots[i].querySelectorAll('*')) {
      if (el.shadowRoot) roots.push(el.shadowRoot);
    }
  }
  const matchesSecret = (val) => {
    if (!val) return false;
    if (secretList.some((s) => s && val.includes(s))) return true;
    const digits = val.replace(/\\D+/g, '');
    if (digits.length >= 13 && panDigitsList.some((d) => digits.includes(d))) return true;
    return false;
  };
  let allClean = true;
  for (const root of roots) {
    for (const el of root.querySelectorAll('input, textarea, [contenteditable]')) {
      if (el instanceof HTMLInputElement && inputDesc && inputDesc.get && inputDesc.set) {
        const cur = String(inputDesc.get.call(el) || '');
        if (matchesSecret(cur) || el.name === 'link_pay_token') {
          inputDesc.set.call(el, '');
          el.dispatchEvent(new Event('input', { bubbles: true }));
          if (String(inputDesc.get.call(el) || '') !== '') allClean = false;
        }
      } else if (el instanceof HTMLTextAreaElement && taDesc && taDesc.get && taDesc.set) {
        const cur = String(taDesc.get.call(el) || '');
        if (matchesSecret(cur)) {
          taDesc.set.call(el, '');
          el.dispatchEvent(new Event('input', { bubbles: true }));
          if (String(taDesc.get.call(el) || '') !== '') allClean = false;
        }
      } else if (el instanceof HTMLElement && el.isContentEditable) {
        const cur = String(el.textContent || '');
        if (matchesSecret(cur)) {
          el.textContent = '';
          if (String(el.textContent || '') !== '') allClean = false;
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
 * retains a secret (or `pageFieldHoldsHostSecret` stays true), closes the job's page fail-closed before releasing
 * active secret tracking.
 */
export async function settleFilledPaymentSecrets(
  page: Page,
  surface: BoundPaymentSurface | undefined,
  secretValues: readonly string[],
  closeJobPage: () => Promise<void>,
): Promise<void> {
  let clean = true;
  if (!page.isClosed()) {
    const panDigits = [
      ...new Set(secretValues.map((v) => v.replace(/\D+/gu, '')).filter((digits) => digits.length >= 13)),
    ];
    const collected = await collectFrameTargets(page);
    if (!collected) {
      clean = false;
    } else {
      const { sessions, frames } = collected;
      const frameMap = new Map<string, FrameTargetEntry>(frames.map((entry) => [entry.frame.id, entry]));
      const objectGroup = `gws-ea-pay-clear-${randomUUID()}`;
      try {
        // 1. Clear bound fields whose frame+loaderId are still loaded (navigated/detached frames count as cleared).
        if (surface?.kind === 'card_form') {
          for (const field of surface.fields) {
            const target = frameMap.get(field.frameId);
            if (!target || target.frame.loaderId !== field.loaderId) continue;
            try {
              const { executionContextId } = await bounded(
                target.session.send('Page.createIsolatedWorld', { frameId: field.frameId, worldName: WORLD_NAME }),
              );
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

        // 2. Sweep all live frames for any residual PAN / LPT in inputs, textareas, or contenteditable nodes.
        for (const { session, frame } of frames) {
          if (!httpsOrigin(frame.url)) continue;
          try {
            const { executionContextId } = await bounded(
              session.send('Page.createIsolatedWorld', { frameId: frame.id, worldName: WORLD_NAME }),
            );
            const swept = await bounded(
              session.send('Runtime.evaluate', {
                contextId: executionContextId,
                expression: `(${SWEEP_AND_CLEAR_SECRETS_FN})(${JSON.stringify(secretValues)}, ${JSON.stringify(panDigits)})`,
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
        await Promise.all(
          [...sessions.values()].map((session) =>
            session.send('Runtime.releaseObjectGroup', { objectGroup }).catch(() => undefined),
          ),
        );
        await detachSessions(sessions);
      }
    }

    if (clean && (await pageFieldHoldsHostSecret(page))) {
      clean = false;
    }
    if (!clean) {
      await closeJobPage();
    }
  }
  releasePagePaymentSecrets(page, secretValues);
}
