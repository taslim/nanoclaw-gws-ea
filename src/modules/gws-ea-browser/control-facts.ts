/**
 * What the host reads before it classifies an action: the control's facts and the page's transaction signal,
 * read in an isolated world in every frame, so page script cannot answer for the reader.
 */
import { randomUUID } from 'node:crypto';
import type { CDPSession, ElementHandle, Frame, Page } from 'playwright-core';
import { getDomain } from 'tldts';
import {
  PAYMENT_FRAME,
  isPaymentFrameUrl,
  isStripePaymentFrameUrl,
  hasProcessorHint,
  hostedCheckoutHost,
  paymentDestinationSitesForCardFrames,
} from './payment-destinations.js';
export {
  isPaymentFrameUrl,
  isStripePaymentFrameUrl,
  hasProcessorHint,
  hostedCheckoutHost,
  paymentDestinationSitesForCardFrames,
};

import {
  CODE_MAX_LENGTH,
  CODE_SHAPED,
  CREDENTIAL_AUTOCOMPLETE,
  DIGIT_CODE,
  NUMERIC_INPUT_MODE,
  ONE_TIME_CODE_AUTOCOMPLETE,
} from './authentication-signatures.js';
import { EXACT_NODE_HANDOFF_SOURCE, isolationSelector } from './authentication-submit.js';
import {
  bounded,
  installReaders,
  openTargetSessions,
  PROTOCOL_READ_TIMEOUT_MS,
  withHandedElement,
  type HandedElement,
  type HostedFrame,
  type IsolatedReader,
} from './page-targets.js';

/** What the control's own form or dialog holds, read with the control. */
export interface ControlRegion {
  readonly dialog: boolean;
  /**
   * The control's form, or the open dialog around it, or for a control in neither its document outside every
   * form and dialog, shows a total or a charge together with a payment method.
   */
  readonly transaction: boolean;
  /** An open modal dialog around the control speaks of an order, a payment or an amount. */
  readonly modalOrder: boolean;
  /**
   * Free text rides with the control's press: a nonempty textarea or contenteditable in its form, or for a
   * formless control a nonempty textarea, contenteditable or non-search text input beside it.
   */
  readonly freeText: boolean;
  /** The region books or orders: it is a transaction, holds booking fields, or one of its controls names a commit. */
  readonly commits: boolean;
  /** The region holds email, phone, password or payment fields. */
  readonly accountFields: boolean;
}

/**
 * The choice a click would toggle: a label's control, the choice inside a clicked label or styled wrapper, or the
 * nearest checkbox, switch or radio around the target; a select for a selection.
 */
export interface ToggledChoice {
  readonly kind: 'checkbox' | 'switch' | 'radio' | 'select';
  /** The choice's own wording as the page shows it: a box's label, a radio option's, a select's. */
  readonly label: string;
  /** A radio option's question: its group's legend or label. */
  readonly group?: string;
  /** Sibling radio option labels or select option labels. */
  readonly options?: readonly string[];
  /** Labels of enabled, non-placeholder options on a `<select>`. */
  readonly selectableOptions?: readonly string[];
  /** Current checked state for checkboxes, switches and radios. */
  readonly checked?: boolean;
  /** True only when the choice sits inside a visible, non-transactional cookie-preference dialog. */
  readonly cookiePreference?: boolean;
}

export interface ControlFacts {
  name: string;
  visibleLabel?: string;
  /** True whenever the control belongs to an enclosing `<form>` (even if its action is an inert `javascript:` stub). */
  inForm?: boolean;
  formMethod?: string;
  formAction?: string;
  inputName?: string;
  formFieldNames?: readonly string[];
  /** The control is a field marked `new-password` or `current-password`, which only the host fills. */
  credentialEntry?: boolean;
  /** The control is a masked input: `type=password` when read. */
  masked?: boolean;
  /** The control is marked `one-time-code`. */
  oneTimeCode?: boolean;
  /** The control's `inputmode`, as the element reflects it. */
  inputMode?: string;
  /** The control's `maxlength`; negative where it sets none. */
  maxLength?: number;
  role: string;
  tag: string;
  type: string;
  href: string | null;
  /** The control runs page script in place of navigating: a fragment link or an inline click handler. */
  scripted?: boolean;
  /** A form, open dialog or formless document in some frame shows a total or a charge together with a payment method. */
  transaction: boolean;
  /** Prices, recurring charges, trials or billing anywhere on the page, read by the host. */
  moneyTerms?: boolean;
  /** A fee, deposit, hold or penalty with an amount anywhere on the page. */
  feeTerms?: boolean;
  /** The control's document is a signed-in account page. */
  accountPage?: boolean;
  /** The control sits in a chat widget's frame. */
  chatFrame?: boolean;
  region?: ControlRegion;
  toggles?: ToggledChoice;
  /** The control is a field for payment details (a card number, security code or expiry, by its own name, label or
   * autocomplete), or any field inside a processor's payment frame. Nothing is ever typed or chosen there.
   */
  cardEntry?: boolean;
  /** Isolated-world `aria-expanded === 'true'`. */
  ariaExpanded?: boolean;
  /** Isolated-world nonempty `aria-activedescendant`. */
  ariaActiveDescendant?: boolean;
}

/**
 * A field whose value the host withholds from the agent, so no recipe keeps or reads it back: a credential, a
 * masked field or payment details.
 */
export function withheldField(facts: ControlFacts): boolean {
  return facts.credentialEntry === true || facts.masked === true || facts.cardEntry === true;
}

/** Prices, recurring charges, trials and billing, in a label or anywhere on a page. */
export const moneyTerms =
  /(?:[$€£¥]\s?\d|\b\d+(?:[.,]\d{1,2})?\s?(?:usd|eur|gbp|dollars?|euros?|pounds?)\b|\bper\s+(?:month|year|week|day)\b|\/\s?(?:mo|month|yr|year)\b|\b(?:subscriptions?|free\s+trial|trial\s+period|billing|billed|recurring|auto-?renew\w*|membership\s+fees?)\b)/iu;

/** Input types that take no typed or chosen text. */
const NO_TEXT_ENTRY = /^(?:hidden|submit|button|reset|image|checkbox|radio|file|range|color)$/u;

/**
 * What the host recognizes in a page's text, fields and controls. Vocabulary is data: widen or narrow it
 * here, never by changing the order the classifier decides in.
 */
export const PAGE_VOCABULARY = {
  moneyTerms,
  /** A total or an amount due now; a subtotal is not one. */
  total:
    /(?<!\bsub[\s-]?)\btotal\b|\bamount\s+(?:due|to\s+pay|payable)\b|\b(?:due|payable)\s+(?:now|today|at\s+(?:booking|checkout))\b|\bbalance\s+due\b|\byou(?:'ll|\s+will)?\s+pay\b/iu,
  /** A fee, deposit, hold or charge a press can commit to. */
  charge: /\b(?:fees?|charges?|deposits?|holds?|penalty|penalties|surcharges?|non-?refundable)\b/iu,
  amount:
    /(?:[$€£¥₹₩]|\b(?:usd|eur|gbp|cad|aud|nzd|jpy|chf|inr|mxn|sgd|hkd)\b)\s?\d|\d(?:[\d,.]*\d)?\s?(?:[€£¥]|\b(?:usd|eur|gbp|cad|aud|nzd|jpy|chf|inr|mxn|sgd|hkd)\b)/iu,
  /** A saved payment method as a page shows it: a card with its last four digits. */
  savedCard:
    /\b(?:visa|master\s?card|amex|american\s+express|discover|diners(?:\s+club)?|jcb|unionpay|maestro|card)\b.{0,24}?(?:ending(?:\s+in)?|ends\s+in|[•*·x]{2,}|\.{3,})\s*\d{4}\b|\bending\s+in\s+\d{4}\b|[•*·]{3,}\s?\d{4}\b/iu,
  /** A card-entry field, by its name, id or autocomplete token. */
  cardField:
    /(?:^|[^a-z])(?:cc-(?:number|csc|exp(?:-month|-year)?)|card.?(?:number|num|cvc|cvv)|cardnumber|cvc|cvv)(?:[^a-z]|$)/iu,
  /**
   * A field for payment details, by its name, id, autocomplete, label or placeholder: a card's number, holder,
   * security code or expiry. Wider than `cardField`, which proves a payment method is on the page.
   */
  cardEntry:
    /(?:^|[^a-z])(?:cc-[a-z-]+|card.?(?:number|num|no|holder|cvc|cvv|csc|code|security|expir\w*|exp)|cardnumber|(?:credit|debit).?card|cvc|cvv2?|csc|exp-?date|mm\s*\/\s*yy)(?:[^a-z]|$)/iu,
  /** A gift card's or voucher's code, which a checkout applies like a coupon: no card details. */
  giftCard: /gift|voucher/iu,
  noTextEntry: NO_TEXT_ENTRY,
  /** A credential field's marking and a code's field and shape (authentication-signatures owns these). */
  credentialAutocomplete: CREDENTIAL_AUTOCOMPLETE,
  code: CODE_SHAPED,
  digitCode: DIGIT_CODE,
  oneTimeCode: ONE_TIME_CODE_AUTOCOMPLETE,
  numericMode: NUMERIC_INPUT_MODE,
  /** An express-pay button. Pay Later messaging is text, never a button, so it is no payment method. */
  expressPay:
    /\b(?:apple|google|shop|amazon|samsung)\s?pay\b|\bg\s?pay\b|\bpaypal\b|\bvenmo\b|\bklarna\b|\bafterpay\b|^\s*affirm\s*$|\b(?:pay|finance|financing|split|checkout|monthly\s+payments?)\s+(?:over\s+time\s+)?with\s+affirm\b|\baffirm\s+(?:pay|financing|checkout|monthly\s+payments?)\b|\bpay\s+with\s+link\b/iu,
  orderWords: /\b(?:orders?|purchase|payment|pay|charged?|booking|reservation|subscription|checkout)\b/iu,
  /** A control that commits a booking or an order, in whose form free text is a booking or order note. */
  commitName:
    /\b(?:buy|pay|purchase|order|checkout|check\s*out|reserve|reservation|book(?:ing)?|(?:confirm|complete|book|reserve|schedule)\s+appointment|subscribe|donate|bid|register|rsvp|wait\s*list|waitlist|notify\s+me)\b/iu,
  bookingField:
    /(?:^|[^a-z])(?:party|guests?|covers|adults|children|kids|tickets?|quantity|qty|check.?in|check.?out|arrival|departure|nights|seats?)(?:[^a-z]|$)/iu,
  /** A lookup field: a formless one holds a query, never free text. */
  search:
    /search|query|(?:^|[^a-z])q(?:[^a-z]|$)|find|look.?up|keyword|zip|postal|post.?code|location|city|address|destination|where/iu,
  /** Inert no-op javascript: URL stubs treated as scripted buttons rather than blocked addresses. */
  inertJavascript: /^javascript:\s*(?:void\s*\(\s*0?\s*\)\s*;?|;|\s*)$/iu,
  /** Prose/speaking field deny-list checked before structured single-line field exclusions. */
  proseField:
    /(?:^|[^a-z])(?:message|msg|comment|reply|note|notes|subject|review|feedback|inquir\w*|enquir\w*|question|post|bio|description|chat|compose|body)(?:[^a-z]|$)/iu,
  /** Standard single-line identity, address, date, and contact autocomplete tokens. */
  structuredAutocomplete:
    /^(?:(?:section-\S+\s+)?(?:shipping|billing)\s+)?(?:name|honorific-(?:prefix|suffix)|given-name|additional-name|family-name|nickname|username|organization(?:-title)?|street-address|address-line[1-3]|address-level[1-4]|country(?:-name)?|postal-code|bday(?:-(?:day|month|year))?|sex|tel(?:-(?:country-code|national|area-code|local|extension))?|email)$/iu,
  /** Structured single-line identity, travel, address, date, and loyalty field names. */
  structuredField:
    /(?:^|[^a-z])(?:first.?name|last.?name|middle.?name|given.?name|family.?name|full.?name|surname|fname|lname|passenger|traveler|traveller|guest.?name|dob|birth.?date|date.?of.?birth|gender|sex|title|salutation|prefix|suffix|nationality|citizenship|passport|known.?traveler|ktn|redress|frequent.?flyer|loyalty|member(?:ship)?.?(?:id|number|no)|phone|mobile|e-?mail|street|apt|suite|unit|city|town|state|province|region|country|zip|post(?:al)?.?code|depart(?:ure)?|return|check.?in|check.?out|origin|destination|airport|flight|date|time|promo|coupon|voucher|discount|referral)(?:[^a-z]|$)/iu,
  accountField:
    /(?:^|[^a-z])(?:e-?mail|phone|mobile|tel|password|passwd|card.?number|cardnumber|cvc|cvv)(?:[^a-z]|$)/iu,
  /** Token-bounded sensitive field hints for post-takeover scrubbing (avoids substring matches like shipping -> pin). */
  takeoverSecretHint:
    /(?:^|[^a-z])(?:pass(?:word|code|phrase)|otp|one.?time|2fa|mfa|pin|ssn|routing|account.?num(?:ber)?|security.?code)(?:[^a-z]|$)/iu,
  signOut: /^(?:sign|log)[\s-]?(?:out|off)\b|^logout$/iu,
  signOutRoute: /(?:log|sign)-?(?:out|off)(?:[/?#.]|$)/iu,
  accountHeading:
    /\b(?:account|profile|settings|preferences|security|personal\s+(?:info|information|details)|(?:login|sign.?in)\s*(?:&|and)\s*security)\b/iu,
  chatOwner: /\b(?:chat|messenger|messaging|live\s*chat|conversations?|support\s+widget)\b/iu,
} as const satisfies Record<string, RegExp>;

/** Shared with the generic checkout reader, so it reads a payment method as the classifier does. */
export const PAYMENT_VOCABULARY = {
  savedCard: PAGE_VOCABULARY.savedCard,
  expressPay: PAGE_VOCABULARY.expressPay,
} as const;

/** Chat-widget providers, recognized for a child frame only. */
const CHAT_PROVIDERS: ReadonlySet<string> = new Set([
  'intercom.io',
  'intercomcdn.com',
  'zdassets.com',
  'zopim.com',
  'drift.com',
  'driftt.com',
  'livechatinc.com',
  'tawk.to',
  'crisp.chat',
  'olark.com',
  'freshchat.com',
  'gorgias.chat',
  'tidio.co',
  'tidiochat.com',
]);
/** A site's own account area. */
const ACCOUNT_PATH =
  /(?:^|\/)(?:account|accounts|my-?account|profile|settings|preferences|security|user|me|wallet|payment-?methods?)(?:[/.]|$)/iu;

/**
 * How an isolated world reads a choice, shared by the classifier's reader and the consent engine's (consent.ts),
 * so both read the same wording for the same box. Visible text only; a box with none is named by its accessible
 * name, then its field name.
 */
export const CHOICE_SOURCE = String.raw`
  const choiceParent = (node) => (node.parentNode instanceof ShadowRoot ? node.parentNode.host : node.parentElement);
  const choiceFlatParent = (node) => (node && node.assignedSlot) || choiceParent(node);
  const choiceSquash = (value) => (value || '').replace(/\s+/gu, ' ').trim();
  const choiceRole = (element) => (element.getAttribute('role') || '').trim().toLowerCase();
  const choiceChildren = (node) => [...(node.shadowRoot ? node.shadowRoot.children : []), ...node.children];
  const choiceDescendants = (root) => {
    const list = [];
    const visit = (node) => {
      for (const child of choiceChildren(node)) {
        list.push(child);
        visit(child);
      }
    };
    visit(root);
    return list;
  };
  const choiceWithin = (root, element) => {
    for (let current = element; current; current = choiceFlatParent(current)) if (current === root) return true;
    return false;
  };
  // The node's path from documentElement down across shadow and light children.
  const choicePathOf = (target) => {
    const steps = [];
    let node = target;
    if (!node || !node.isConnected) return null;
    for (; node !== document.documentElement; node = choiceParent(node)) {
      const parent = choiceParent(node);
      if (!parent) return null;
      const step = choiceChildren(parent).indexOf(node);
      if (step < 0) return null;
      steps.unshift(step);
    }
    return steps;
  };
  // A checkbox, a switch, a radio option or a select; null for anything else.
  const choiceKind = (element) => {
    if (!(element instanceof Element)) return null;
    if (element instanceof HTMLInputElement) {
      if (element.type === 'checkbox') return choiceRole(element) === 'switch' || element.hasAttribute('switch') ? 'switch' : 'checkbox';
      return element.type === 'radio' ? 'radio' : null;
    }
    if (element instanceof HTMLSelectElement) return element.multiple ? null : 'select';
    const role = choiceRole(element);
    if (role === 'switch') return 'switch';
    if (role === 'radio' || role === 'menuitemradio') return 'radio';
    return role === 'checkbox' || role === 'menuitemcheckbox' ? 'checkbox' : null;
  };
  // An element whose click is its own: a link, a button or another field.
  const choicePresses = (element) => (element instanceof HTMLAnchorElement && element.hasAttribute('href')) ||
    element instanceof HTMLButtonElement || element instanceof HTMLInputElement || element instanceof HTMLSelectElement ||
    element instanceof HTMLTextAreaElement ||
    /^(?:button|link|textbox|searchbox|combobox|menuitem|tab|option)$/u.test(choiceRole(element));
  // The one choice a styled wrapper holds with nothing else to press; null for none yet, undefined for a block
  // that holds several choices or other controls, which wraps no single box.
  const wrapped = (element) => {
    if (element instanceof HTMLFormElement || element instanceof HTMLFieldSetElement || element === document.body ||
      element === document.documentElement) return undefined;
    const inner = choiceDescendants(element);
    const held = inner.filter((candidate) => choiceKind(candidate));
    if (held.length > 1 || inner.some((candidate) => candidate !== held[0] && choicePresses(candidate))) return undefined;
    return held.length === 1 ? held[0] : null;
  };
  // The choice a click on node toggles: the node itself, a label's control, the nearest checkbox, switch or radio
  // around it, or the one choice a styled wrapper around it holds. A link or button owns its own click.
  const toggledBy = (node) => {
    if (!(node instanceof Element)) return null;
    if (choiceKind(node)) return node;
    if (choicePresses(node)) return null;
    for (let current = node; current; current = choiceParent(current)) {
      if (current !== node && choiceKind(current) && !(current instanceof HTMLSelectElement)) return current;
      if (current instanceof HTMLLabelElement) return current.control && choiceKind(current.control) ? current.control : null;
      if (current !== node && choicePresses(current)) return null;
      const box = wrapped(current);
      if (box !== null) return box || null;
    }
    return null;
  };
  const choiceShown = (element) => element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  // The visible words under root, with blocks kept apart; fields' own text and skipped subtrees are left out.
  const choiceText = (root, skip) => {
    let text = '';
    const visit = (node) => {
      for (const child of [...(node.shadowRoot ? node.shadowRoot.childNodes : []), ...node.childNodes]) {
        if (child instanceof Text) {
          const holder = choiceParent(child);
          if (holder && choiceShown(holder)) text += child.data;
        } else if (child instanceof Element && !(child instanceof HTMLScriptElement) && !(child instanceof HTMLStyleElement) &&
          !(child instanceof HTMLSelectElement) && !(child instanceof HTMLTextAreaElement) && !(skip && skip(child))) {
          const block = !/^inline/u.test(getComputedStyle(child).display);
          if (block) text += ' ';
          visit(child);
          if (block) text += ' ';
        }
      }
    };
    visit(root);
    return choiceSquash(text);
  };
  // The elements an attribute such as aria-labelledby names by id.
  const choiceNamed = (element, attribute) => {
    const root = element.getRootNode();
    return (element.getAttribute(attribute) || '').split(/\s+/u).filter(Boolean)
      .map((id) => (root.getElementById ? root.getElementById(id) : null)).filter(Boolean);
  };
  const choiceReferenced = (element) =>
    choiceSquash(choiceNamed(element, 'aria-labelledby').map((target) => choiceText(target)).join(' '));
  const otherField = (choice, element) => element !== choice && (choiceKind(element) !== null ||
    element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLButtonElement);
  // A choice's wording and the elements it is read from: what labels it, its own words for a role, or the block
  // beside it that holds no other field. Wording from its attributes alone is read from no element.
  const choiceWording = (choice) => {
    const skip = (element) => element !== choice && choiceKind(element) !== null;
    let from = choiceNamed(choice, 'aria-labelledby');
    let text = choiceReferenced(choice);
    if (!text && choice.labels) {
      from = Array.from(choice.labels);
      text = choiceSquash(from.map((label) => choiceText(label, skip)).join(' '));
    }
    if (!text && !(choice instanceof HTMLInputElement) && !(choice instanceof HTMLSelectElement)) {
      from = [choice];
      text = choiceText(choice, skip);
    }
    for (let current = choiceParent(choice), depth = 0; !text && current && depth < 4; current = choiceParent(current), depth++) {
      if (current instanceof HTMLFormElement || current === document.body || choiceDescendants(current).some((element) => otherField(choice, element)))
        break;
      from = [current];
      text = choiceText(current, skip);
    }
    if (text) return { text, from };
    return { text: choiceSquash(choice.getAttribute('aria-label') || choice.getAttribute('title') || '') ||
      choiceSquash((choice.getAttribute('name') || choice.id || '').replace(/[_-]+/gu, ' ')), from: [] };
  };
  const choiceLabel = (choice) => choiceWording(choice).text;
  // The options answering one question: same-named radios of one form or formless root, or one radiogroup's radios.
  const choiceMembers = (choice) => {
    if (choice instanceof HTMLInputElement) {
      if (!choice.name) return [choice];
      const form = choice.form;
      const scope = form ? Array.from(Object.getOwnPropertyDescriptor(HTMLFormElement.prototype, 'elements').get.call(form))
        : Array.from(choice.getRootNode().querySelectorAll('input'));
      return scope.filter((element) => element instanceof HTMLInputElement && element.type === 'radio' &&
        element.name === choice.name && element.form === form);
    }
    for (let current = choiceParent(choice); current; current = choiceParent(current))
      if (choiceRole(current) === 'radiogroup')
        return choiceDescendants(current).filter((element) => choiceKind(element) === 'radio' && !(element instanceof HTMLInputElement));
    return [choice];
  };
  // A radio option's question and the elements it is read from: a fieldset's legend, a radiogroup's label, or the
  // words of the block holding every option and no other field, else of the block just before the options.
  const choiceQuestion = (choice) => {
    const members = choiceMembers(choice);
    const own = (element) => members.includes(element) || (element instanceof HTMLLabelElement && members.includes(element.control));
    for (let current = choiceParent(choice); current; current = choiceParent(current)) {
      if (current instanceof HTMLFieldSetElement) {
        const legend = Array.from(current.children).find((element) => element instanceof HTMLLegendElement);
        if (legend) return { text: choiceText(legend), from: [legend] };
      }
      if (choiceRole(current) === 'radiogroup' || choiceRole(current) === 'group') {
        const referenced = choiceReferenced(current);
        if (referenced) return { text: referenced, from: choiceNamed(current, 'aria-labelledby') };
        const named = choiceSquash(current.getAttribute('aria-label') || '');
        if (named) return { text: named, from: [] };
      }
      if (!members.every((member) => choiceWithin(current, member))) continue;
      const fields = choiceDescendants(current).some((element) => !members.includes(element) && otherField(null, element));
      if (!fields && !(current instanceof HTMLFormElement) && current !== document.body) {
        const text = choiceText(current, own);
        if (text) return { text, from: [current] };
        continue;
      }
      let block = members[0];
      while (block && choiceParent(block) !== current) block = choiceParent(block);
      for (let previous = block && block.previousElementSibling; previous; previous = previous.previousElementSibling) {
        if (choiceKind(previous) || choiceDescendants(previous).some((element) => otherField(null, element))) break;
        const text = choiceText(previous);
        if (text) return { text, from: [previous] };
      }
      return { text: '', from: [] };
    }
    return { text: '', from: [] };
  };
  const choiceGroup = (choice) => choiceQuestion(choice).text;
  const extractLinks = (from) => {
    const links = new Set();
    for (const element of from.flatMap((source) => [source, ...choiceDescendants(source)]))
      if ((element instanceof HTMLAnchorElement || element instanceof HTMLAreaElement) && element.hasAttribute('href'))
        links.add(element.href);
    return [...links];
  };
  const choiceOwnLinks = (choice) => extractLinks([...choiceWording(choice).from, ...choiceNamed(choice, 'aria-describedby')]);
  // Where a choice's wording, its question and its description link to, as absolute addresses: whose terms a box
  // accepts (consent.ts).
  const choiceLinks = (choice) =>
    extractLinks([
      ...choiceWording(choice).from,
      ...choiceNamed(choice, 'aria-describedby'),
      ...(choiceKind(choice) === 'radio' ? choiceQuestion(choice).from : []),
    ]);
  // What a click on node would toggle, as the classifier reads it.
  const toggledChoice = (node, cookiePreference) => {
    const choice = toggledBy(node);
    const kind = choice && choiceKind(choice);
    if (!kind) return null;
    const radioMembers = kind === 'radio' ? choiceMembers(choice) : null;
    const checked =
      kind === 'select'
        ? undefined
        : choice instanceof HTMLInputElement
          ? choice.checked
          : choice.getAttribute('aria-checked') === 'true';
    return {
      kind,
      label: choiceLabel(choice),
      ...(kind === 'radio' ? { group: choiceGroup(choice), options: radioMembers.map(choiceLabel) } : {}),
      ...(kind === 'select'
        ? {
            options: Array.from(choice.options, (option) => choiceSquash(option.label || option.text)),
            selectableOptions: Array.from(choice.options)
              .filter((option) => !option.matches(':disabled') && option.value.trim() !== '')
              .map((option) => choiceSquash(option.label || option.text)),
          }
        : {}),
      ...(checked !== undefined ? { checked } : {}),
      ...(cookiePreference && cookiePreference(choice) ? { cookiePreference: true } : {}),
    };
  };
`;

/**
 * Isolated-world predicate for a visible, non-transactional cookie-preference dialog. Shared by control-facts.ts
 * and consent.ts so both classify cookie-preference toggles against the exact same safety boundary.
 */
export const COOKIE_PREFERENCE_DIALOG_SOURCE = String.raw`
  const COOKIE_PREFERENCE_SELECTOR =
    '#onetrust-banner-sdk, #onetrust-pc-sdk, #CybotCookiebotDialog, #didomi-notice, #didomi-popup, #usercentrics-root, #usercentrics-cmp-ui, #truste-consent-track, #qc-cmp2-ui';
  const COOKIE_PREFERENCE_WORDS = /\bcookies?\b|\btrackers\b|\btracking\s+technolog(?:y|ies)\b/iu;
  const COOKIE_PREFERENCE_TITLE =
    /\b(?:cookie|privacy|consent)\s+(?:preferences?|settings?|choices?|options?|center|centre|notice|banner|policy)\b|\bmanage\s+(?:your\s+)?cookies?\b|\bstrictly\s+necessary\b/iu;
  const COOKIE_PREFERENCE_NAME = /cookie|consent|gdpr|ccpa|privacy|\bcmp\b/iu;
  const cookiePreferenceDialog = (node, safety) => {
    for (let current = choiceParent(node); current; current = choiceParent(current)) {
      if (!(current instanceof HTMLElement)) continue;
      const isDocumentBody = current === document.body || current === document.documentElement;
      const sourcepointBody = isDocumentBody && window.parent !== window && current.matches('body:has([class*="sp_choice_type_"])');
      if (isDocumentBody && !sourcepointBody) continue;
      const platform = sourcepointBody || current.matches(COOKIE_PREFERENCE_SELECTOR);
      const isDialog =
        current instanceof HTMLDialogElement
          ? current.open
          : /^(?:alert)?dialog$/u.test(choiceRole(current)) || current.getAttribute('aria-modal') === 'true';
      if (!platform && !isDialog) continue;
      if (!choiceShown(current)) continue;
      if (!platform) {
        const text = choiceText(current);
        const named = COOKIE_PREFERENCE_NAME.test(
          [current.id, current.getAttribute('class') || '', current.getAttribute('aria-label') || ''].join(' '),
        );
        if (!COOKIE_PREFERENCE_WORDS.test(text) || (!COOKIE_PREFERENCE_TITLE.test(text) && !named)) continue;
      }
      return safety(current);
    }
    return false;
  };
`;

/**
 * Shared isolated-world safety predicates for cookie-preference dialogs and transaction containers. Both
 * control-facts.ts and consent.ts interpolate this after CHOICE_SOURCE and `re`, keeping their boundaries identical.
 */
export const COOKIE_PREFERENCE_SAFETY_SOURCE = String.raw`
  const cookieDialogGuards = (() => {
    const BUTTON = 'button,input[type="submit" i],input[type="button" i],input[type="image" i],[role="button" i]';
    const isField = (element) =>
      element instanceof HTMLInputElement || element instanceof HTMLSelectElement || element instanceof HTMLTextAreaElement;
    const describe = (element) =>
      [element.name, element.id, element.getAttribute('autocomplete'), element.getAttribute('aria-label'), element.getAttribute('placeholder')]
        .filter(Boolean)
        .join(' ');
    const labelsOf = (element) => (element.labels ? Array.from(element.labels, (label) => label.textContent).join(' ') : '');
    const textEntry = (element) =>
      (element instanceof HTMLInputElement && !re.noTextEntry.test(element.type)) ||
      element instanceof HTMLSelectElement ||
      element instanceof HTMLTextAreaElement;
    const cardField = (element) =>
      element instanceof HTMLInputElement &&
      element.type !== 'hidden' &&
      choiceShown(element) &&
      re.cardField.test([element.name, element.id, element.getAttribute('autocomplete')].join(' '));
    const cardEntryField = (element) => {
      const said = [describe(element), labelsOf(element)].join(' ');
      return textEntry(element) && re.cardEntry.test(said) && !re.giftCard.test(said);
    };
    const credentialField = (element) =>
      element instanceof HTMLInputElement && re.credentialAutocomplete.test(element.getAttribute('autocomplete') || '');
    const maskedField = (element) => element instanceof HTMLInputElement && element.type === 'password';
    const accountField = (element) =>
      element instanceof HTMLInputElement &&
      !re.noTextEntry.test(element.type) &&
      !element.disabled &&
      !element.readOnly &&
      choiceShown(element) &&
      (/^(?:email|tel|password)$/u.test(element.type) || re.accountField.test(describe(element)));
    const bookingField = (element) =>
      isField(element) && element.type !== 'hidden' && re.bookingField.test([describe(element), labelsOf(element)].join(' '));
    const buttonName = (element) => {
      const value = element instanceof HTMLInputElement && /^(?:submit|button|reset)$/u.test(element.type) ? element.value : '';
      return choiceSquash(
        element.getAttribute('aria-label') ||
          choiceReferenced(element) ||
          element.getAttribute('title') ||
          choiceText(element) ||
          value ||
          element.getAttribute('alt') ||
          '',
      );
    };
    const isTransaction = (rootEl) => {
      const all = choiceDescendants(rootEl);
      const words = choiceText(rootEl);
      const due = (re.total.test(words) || re.charge.test(words)) && re.amount.test(words);
      const payment =
        re.savedCard.test(words) ||
        all.some(cardField) ||
        all.some((el) => el.matches(BUTTON) && choiceShown(el) && re.expressPay.test(buttonName(el)));
      return due && payment;
    };
    const isSafeCookieDialog = (dialogEl) => {
      const all = choiceDescendants(dialogEl);
      if (all.some((el) => el instanceof HTMLIFrameElement && choiceShown(el))) return false;
      if (isTransaction(dialogEl)) return false;
      if (all.some(bookingField)) return false;
      if (all.some((el) => el.matches(BUTTON) && choiceShown(el) && re.commitName.test(buttonName(el)))) return false;
      if (all.some(accountField)) return false;
      if (all.some((el) => cardEntryField(el) || credentialField(el) || maskedField(el))) return false;
      return true;
    };
    return { isTransaction, isSafeCookieDialog };
  })();
`;

/** Finds the DOM node at a shadow/light child-index path read in an isolated world; the world confirms identity. */
export const WALK_NODE_SOURCE = `(steps) => {
  let node = document.documentElement;
  for (const step of steps) node = node && [...(node.shadowRoot ? node.shadowRoot.children : []), ...node.children][step];
  return node || null;
}`;

const WORLD = 'gws-ea-control-facts';
const LIBRARY = '__gwsEaControlFacts';
/** Reading a whole document can take longer than one protocol answer. */
const READ_TIMEOUT_MS = 5_000;

/**
 * The isolated-world half of every read: plain JavaScript, installed once into each frame's isolated world.
 * Every prototype it calls is the isolated world's own, so page script cannot answer for it.
 */
const librarySource = String.raw`(sources) => {
  ${CHOICE_SOURCE}
  ${COOKIE_PREFERENCE_DIALOG_SOURCE}
  ${EXACT_NODE_HANDOFF_SOURCE}
  const re = {};
  for (const key of Object.keys(sources)) re[key] = new RegExp(sources[key], 'iu');
  ${COOKIE_PREFERENCE_SAFETY_SOURCE}
  const getter = (type, name) => Object.getOwnPropertyDescriptor(type.prototype, name).get;
  // Native getters avoid HTMLFormElement's named-control property clobbering.
  const formProperty = (form, name) => getter(HTMLFormElement, name).call(form);
  const associated = [HTMLButtonElement, HTMLInputElement, HTMLSelectElement, HTMLTextAreaElement, HTMLFieldSetElement,
    HTMLOutputElement, HTMLObjectElement];
  const parentOf = (node) => (node.parentNode instanceof ShadowRoot ? node.parentNode.host : node.parentElement);
  const ancestry = (node) => {
    const list = [];
    for (let current = node; current; current = parentOf(current)) list.push(current);
    return list;
  };
  const formOf = (node) => {
    const type = associated.find((candidate) => node instanceof candidate);
    if (type) return getter(type, 'form').call(node);
    return ancestry(node).find((element) => element instanceof HTMLFormElement) || null;
  };
  const shown = new Map();
  const visible = (element) => {
    if (!shown.has(element)) shown.set(element, element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }));
    return shown.get(element);
  };
  const children = (node) => [...(node.shadowRoot ? node.shadowRoot.childNodes : []), ...node.childNodes];
  // Every element under root, open shadow roots included, in document order; skip prunes a subtree.
  const elements = (root, skip) => {
    const list = [];
    const visit = (node) => {
      for (const child of children(node))
        if (child instanceof Element && !(skip && skip(child))) {
          list.push(child);
          visit(child);
        }
    };
    visit(root);
    return list;
  };
  const squash = (value) => (value || '').replace(/\s+/gu, ' ').trim();
  // The visible text under root, one entry per text node, with each visible select's chosen option.
  const chunks = (root, skip) => {
    const list = [];
    const visit = (node) => {
      for (const child of children(node)) {
        if (child instanceof Text) {
          const holder = parentOf(child);
          const text = squash(child.data);
          if (text && holder && visible(holder)) list.push(text);
        } else if (!(child instanceof Element) || (skip && skip(child))) continue;
        else if (child instanceof HTMLSelectElement) {
          if (visible(child)) for (const option of child.selectedOptions) list.push(squash(option.text));
        } else if (!(child instanceof HTMLScriptElement) && !(child instanceof HTMLStyleElement)) visit(child);
      }
    };
    visit(root);
    return list.filter(Boolean);
  };
  const textOf = (element) => squash(element.textContent);
  const labelledByOf = (element) => {
    const root = element.getRootNode();
    if (!root || typeof root.getElementById !== 'function') return '';
    return squash(
      (element.getAttribute('aria-labelledby') || '')
        .split(/\s+/u)
        .filter(Boolean)
        .map((id) => root.getElementById(id))
        .filter(Boolean)
        .map(textOf)
        .join(' '),
    );
  };
  const nameOf = (element) => {
    const labelled = labelledByOf(element);
    const labels = element.labels ? squash(Array.from(element.labels, textOf).join(' ')) : '';
    const value = element instanceof HTMLInputElement && /^(?:submit|button|reset)$/u.test(element.type) ? element.value : '';
    return squash(element.getAttribute('aria-label')) || labelled || squash(element.getAttribute('title')) || labels ||
      textOf(element) || squash(value) || squash(element.getAttribute('alt'));
  };
  const BUTTON = 'button,input[type="submit" i],input[type="button" i],input[type="image" i],[role="button" i]';
  const isField = (element) => element instanceof HTMLInputElement || element instanceof HTMLSelectElement ||
    element instanceof HTMLTextAreaElement;
  const describe = (element) => [element.name, element.id, element.getAttribute('autocomplete'),
    element.getAttribute('aria-label'), element.getAttribute('placeholder')].filter(Boolean).join(' ');
  const cardField = (element) => element instanceof HTMLInputElement && element.type !== 'hidden' && visible(element) &&
    re.cardField.test([element.name, element.id, element.getAttribute('autocomplete')].join(' '));
  // A field that takes typed or chosen text: no button, box or file input.
  const textEntry = (element) => (element instanceof HTMLInputElement && !re.noTextEntry.test(element.type)) ||
    element instanceof HTMLSelectElement || element instanceof HTMLTextAreaElement;
  const labelsOf = (element) => (element.labels ? Array.from(element.labels, (label) => label.textContent).join(' ') : '');
  const cardEntryField = (element) => {
    const said = [describe(element), labelsOf(element)].join(' ');
    return textEntry(element) && re.cardEntry.test(said) && !re.giftCard.test(said);
  };
  // The fields entryRefusal reads on the host: a credential field by its marking, which survives a show-password
  // toggle, a masked input by its type now, and the marks of a code's field.
  const credentialField = (element) => element instanceof HTMLInputElement &&
    re.credentialAutocomplete.test(element.getAttribute('autocomplete') || '');
  const maskedField = (element) => element instanceof HTMLInputElement && element.type === 'password';
  const oneTimeCodeField = (element) => re.oneTimeCode.test(element.getAttribute('autocomplete') || '');
  // A masked value the agent may have typed, as entryRefusal decides it on the host: digits alone, or a letter
  // code in a field that reads as a code's.
  const maskedCode = (element) => re.digitCode.test(element.value) || (re.code.test(element.value) &&
    (oneTimeCodeField(element) || re.numericMode.test(element.inputMode) ||
      (element.maxLength > 0 && element.maxLength <= ${CODE_MAX_LENGTH})));
  const nativeValueDescriptor = (element) => {
    if (element instanceof HTMLInputElement) return Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
    if (element instanceof HTMLTextAreaElement)
      return Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
    if (element instanceof HTMLSelectElement)
      return Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
    return undefined;
  };
  const readNativeFieldValue = (element) => {
    const desc = nativeValueDescriptor(element);
    if (!desc || typeof desc.get !== 'function') return '';
    const value = desc.get.call(element);
    return typeof value === 'string' ? value : '';
  };
  const readNativeFieldValues = (element) => {
    if (element instanceof HTMLSelectElement) {
      const optionsDesc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'options');
      const selectedDesc = Object.getOwnPropertyDescriptor(HTMLOptionElement.prototype, 'selected');
      const optionValueDesc = Object.getOwnPropertyDescriptor(HTMLOptionElement.prototype, 'value');
      if (
        !optionsDesc ||
        typeof optionsDesc.get !== 'function' ||
        !selectedDesc ||
        typeof selectedDesc.get !== 'function' ||
        !optionValueDesc ||
        typeof optionValueDesc.get !== 'function'
      ) {
        return [];
      }
      const collected = [];
      for (const option of Array.from(optionsDesc.get.call(element))) {
        if (!selectedDesc.get.call(option)) continue;
        const value = optionValueDesc.get.call(option);
        if (typeof value === 'string' && value !== '') collected.push(value);
      }
      return collected;
    }
    const value = readNativeFieldValue(element);
    return value ? [value] : [];
  };
  // A value the agent could not have typed: payment details, a credential, or a masked value that is no code. A
  // code the agent typed is ordinary text. During takeover teardown, masked numeric codes and any text/select
  // field inside a payment processor frame are also treated as secrets.
  const isSecretField = (element, takeover = false, inPaymentFrame = false) =>
    cardEntryField(element) ||
    credentialField(element) ||
    (maskedField(element) && (takeover || !maskedCode(element))) ||
    (takeover && inPaymentFrame && textEntry(element));
  const secretValue = (element, takeover = false, inPaymentFrame = false) =>
    readNativeFieldValues(element).length > 0 && isSecretField(element, takeover, inPaymentFrame);
  const clearNativeFieldValue = (element) => {
    if (element instanceof HTMLSelectElement) {
      const optionsDesc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'options');
      const selectedDesc = Object.getOwnPropertyDescriptor(HTMLOptionElement.prototype, 'selected');
      const selectedIndexDesc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'selectedIndex');
      if (
        !optionsDesc ||
        typeof optionsDesc.get !== 'function' ||
        !selectedDesc ||
        typeof selectedDesc.get !== 'function' ||
        typeof selectedDesc.set !== 'function' ||
        !selectedIndexDesc ||
        typeof selectedIndexDesc.get !== 'function' ||
        typeof selectedIndexDesc.set !== 'function'
      ) {
        return false;
      }
      const options = Array.from(optionsDesc.get.call(element));
      for (const option of options) {
        selectedDesc.set.call(option, false);
      }
      selectedIndexDesc.set.call(element, -1);
      const remainingSelected = Array.from(optionsDesc.get.call(element)).some((option) =>
        Boolean(selectedDesc.get.call(option)),
      );
      return !remainingSelected && selectedIndexDesc.get.call(element) === -1 && readNativeFieldValue(element) === '';
    }
    const desc = nativeValueDescriptor(element);
    if (!desc || typeof desc.set !== 'function') return false;
    desc.set.call(element, '');
    return readNativeFieldValue(element) === '';
  };
  const isTakeoverSecretField = (element, inPaymentFrame) => {
    if (isSecretField(element, true, inPaymentFrame)) return true;
    if (!textEntry(element)) return false;
    if (oneTimeCodeField(element)) return true;
    const said = [describe(element), labelsOf(element), labelledByOf(element)].filter(Boolean).join(' ');
    return re.takeoverSecretHint.test(said) || (re.cardEntry.test(said) && !re.giftCard.test(said));
  };
  const scrubTakeoverFields = (inPaymentFrame, fields) => {
    const values = [];
    let clearedCount = 0;
    let allCleared = true;
    for (const field of fields) {
      if (!isField(field)) continue;
      const fieldValues = readNativeFieldValues(field);
      if (fieldValues.length === 0) continue;
      if (!isTakeoverSecretField(field, inPaymentFrame)) continue;
      for (const value of fieldValues) values.push(value);
      if (clearNativeFieldValue(field)) {
        clearedCount += 1;
      } else {
        allCleared = false;
      }
    }
    return { values, clearedCount, allCleared };
  };
  const isDialog = (element) => element instanceof HTMLDialogElement || /^(?:alert)?dialog$/iu.test(element.getAttribute('role') || '');
  const openDialog = (element) => isDialog(element) && (!(element instanceof HTMLDialogElement) || element.open) && visible(element);
  const modal = (dialog) => (dialog instanceof HTMLDialogElement && dialog.matches(':modal')) || dialog.getAttribute('aria-modal') === 'true';
  const boundary = (element) => element instanceof HTMLFormElement || isDialog(element);
  // The frames this document hosts, and whether each takes payment, as the host read them.
  let owners = [];
  let payments = [];
  const within = (root, element, skip) => {
    for (let current = parentOf(element); current; current = parentOf(current)) {
      if (current === root) return true;
      if (skip && skip(current)) return false;
    }
    return root === document;
  };
  const frameShown = (owner) => {
    if (!visible(owner)) return false;
    const box = owner.getBoundingClientRect();
    return box.width >= 8 && box.height >= 8 && box.right + scrollX > 0 && box.bottom + scrollY > 0;
  };
  const nearAmount = (text, index) => [text[index], text[index + 1], text[index + 2]]
    .some((value) => value !== undefined && re.amount.test(value));
  // One form, open dialog or formless document: whether it shows a total or a charge with a payment method.
  const container = (root, skip, associatedFields) => {
    const text = chunks(root, skip);
    const all = elements(root, skip);
    const due = text.some((value, index) => (re.total.test(value) || re.charge.test(value)) && nearAmount(text, index));
    const payment = text.some((value) => re.savedCard.test(value)) ||
      [...all, ...(associatedFields || [])].some(cardField) ||
      all.some((element) => element.matches(BUTTON) && visible(element) && re.expressPay.test(nameOf(element))) ||
      owners.some((owner, index) => payments[index] && within(root, owner, skip) && frameShown(owner));
    return {
      transaction: due && payment,
      spoken: text.some((value) => re.amount.test(value) || re.orderWords.test(value)),
    };
  };
  const formFields = (form) => Array.from(formProperty(form, 'elements'));
  const box = (element) => {
    const rect = element.getBoundingClientRect();
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  };
  // The visible lines under root, block by block, each with the block it sits in. A control's own words name
  // the control, not a fact, so buttons are left out; a visible select contributes its chosen option.
  const lines = (root, limit) => {
    const list = [];
    let current = null;
    const flush = () => {
      if (current && current.text) list.push(current);
      current = null;
    };
    const add = (text, block) => {
      if (!text) return;
      if (current) current.text += ' ' + text;
      else current = { text, block };
    };
    const visit = (node, block) => {
      for (const child of children(node)) {
        if (list.length >= limit) return;
        if (child instanceof Text) {
          const holder = parentOf(child);
          if (holder && visible(holder)) add(squash(child.data), block);
        } else if (!(child instanceof Element) || child instanceof HTMLScriptElement || child instanceof HTMLStyleElement ||
          child instanceof HTMLTemplateElement || child.matches(BUTTON)) continue;
        else if (child instanceof HTMLSelectElement) {
          if (visible(child)) for (const option of child.selectedOptions) add(squash(option.text), block);
        } else {
          const inline = /^inline/u.test(getComputedStyle(child).display);
          if (!inline) flush();
          visit(child, inline ? block : child);
          if (!inline) flush();
        }
      }
    };
    visit(root, root);
    flush();
    return list.slice(0, limit);
  };
  const structuredData = () => elements(document)
    .filter((element) => element instanceof HTMLScriptElement && /^application\/ld\+json$/iu.test(element.type))
    .map((element) => (element.textContent || '').slice(0, 20000));
  const scan = (frameOwners, framePayments, detailed) => {
    owners = frameOwners;
    payments = framePayments;
    const all = elements(document);
    const containers = [
      ...all.filter((element) => element instanceof HTMLFormElement).map((form) => container(form, undefined, formFields(form))),
      ...all.filter(openDialog).map((dialog) => container(dialog)),
      container(document, boundary),
    ];
    const text = chunks(document);
    const named = (element) => element instanceof HTMLAnchorElement || element.matches(BUTTON) ||
      /^(?:link|menuitem)$/iu.test(element.getAttribute('role') || '');
    const heading = all.find((element) => element.tagName === 'H1' && visible(element));
    return {
      transaction: containers.some((facts) => facts.transaction),
      moneyTerms: re.moneyTerms.test(text.join('\n')),
      feeTerms: text.some((value, index) => re.charge.test(value) && nearAmount(text, index)),
      paymentFields: all.some(cardField),
      signedIn: all.some((element) => named(element) && (re.signOut.test(nameOf(element)) ||
        (element instanceof HTMLAnchorElement && re.signOutRoute.test(element.href)))),
      accountHeading: re.accountHeading.test(document.title) ||
        all.some((element) => /^H[12]$/u.test(element.tagName) && visible(element) && re.accountHeading.test(textOf(element))),
      chatOwners: frameOwners.map((owner) => re.chatOwner.test([owner.getAttribute('title'), owner.getAttribute('name'),
        owner.id, owner.getAttribute('aria-label')].filter(Boolean).join(' '))),
      // What a checkout read needs of the whole document: its words, wallets and payment entry, and its name.
      ...(detailed ? {
        lines: lines(document, 600).map((line) => line.text.slice(0, 500)),
        expressPay: all.filter((element) => element.matches(BUTTON) && visible(element) && re.expressPay.test(nameOf(element)))
          .map(nameOf),
        paymentEntry: all.some(cardField) || owners.some((owner, index) => payments[index] && frameShown(owner)),
        heading: heading ? squash(heading.textContent) : null,
        structured: structuredData(),
      } : {}),
    };
  };
  const searchLike = (element) => element.type === 'search' ||
    /^(?:searchbox|combobox)$/iu.test(element.getAttribute('role') || '') ||
    ancestry(element).some((node) => (node.getAttribute('role') || '').toLowerCase() === 'search') ||
    re.search.test(describe(element));
  const editableRoot = (element) => element instanceof HTMLElement && element.isContentEditable &&
    !(parentOf(element) instanceof HTMLElement && parentOf(element).isContentEditable);
  // A verification code the site sent is no message: a field marked for one, or a numeric field holding digits.
  const codeField = (element) => element.autocomplete === 'one-time-code' ||
    (element.inputMode === 'numeric' && /^\d{1,10}$/u.test(element.value.trim()));
  // A structured single-line identity, travel, address, date, or loyalty input; prose/speaking names fail closed first.
  const structuredTextField = (element) => {
    const desc = [describe(element), labelsOf(element)].filter(Boolean).join(' ');
    if (re.proseField.test(desc)) return false;
    const autocomplete = (element.getAttribute('autocomplete') || '').trim();
    return (autocomplete !== '' && re.structuredAutocomplete.test(autocomplete)) || re.structuredField.test(desc);
  };
  // Free text: a textarea, a contenteditable element, or a formless unstructured non-search text input.
  const freeTextField = (element) => element instanceof HTMLTextAreaElement || editableRoot(element) ||
    (element instanceof HTMLInputElement && element.type === 'text' && !formOf(element) && !searchLike(element) &&
      !codeField(element) && !structuredTextField(element));
  const holdsText = (element) => visible(element) && !element.disabled && !element.readOnly &&
    squash(element instanceof HTMLElement && element.isContentEditable ? element.innerText : element.value) !== '';
  const accountField = (element) => element instanceof HTMLInputElement &&
    !/^(?:hidden|submit|button|reset|image|checkbox|radio|file|range|color)$/u.test(element.type) &&
    !element.disabled && !element.readOnly && visible(element) &&
    (/^(?:email|tel|password)$/u.test(element.type) || re.accountField.test(describe(element)));
  const bookingField = (element) => isField(element) && element.type !== 'hidden' &&
    re.bookingField.test([describe(element), element.labels ? Array.from(element.labels, textOf).join(' ') : ''].join(' '));
  const pressable = (element) => element.matches(BUTTON) ||
    (element instanceof HTMLAnchorElement && (element.getAttribute('href') || '').trim().startsWith('#'));
  const control = (node) => {
    if (!(node instanceof Element) || !node.isConnected) return null;
    const form = formOf(node);
    const submitter = node instanceof HTMLButtonElement || node instanceof HTMLInputElement;
    const own = (name) => submitter && node.hasAttribute(name);
    const fields = form ? formFields(form) : [];
    const dialog = ancestry(node).find(openDialog) || null;
    const around = [];
    if (form) around.push(container(form, undefined, fields));
    if (dialog) around.push(container(dialog));
    if (!around.length) around.push(container(document, boundary));
    // A formless control's region is the nearest element around it that groups it with what it presses: a
    // field for a button, a control to press for a field. A search box and its button group on their own.
    const limit = dialog || document.body || document.documentElement;
    const entry = isField(node) || editableRoot(node);
    let region = limit;
    if (!form)
      for (const candidate of ancestry(node).slice(1)) {
        const inner = elements(candidate);
        if (inner.some((element) => element !== node && (entry ? pressable(element) : isField(element) || editableRoot(element)))) {
          region = candidate;
          break;
        }
        if (candidate === limit) break;
      }
    const members = form ? [...new Set([...elements(form), ...fields])]
      : [region, ...elements(region, (element) => element instanceof HTMLFormElement)];
    const transaction = around.some((facts) => facts.transaction);
    const rawHref = node instanceof HTMLAnchorElement || node instanceof HTMLAreaElement ? node.getAttribute('href') : null;
    const trimmedHref = rawHref === null ? null : rawHref.trim();
    const inertHref = trimmedHref !== null && (trimmedHref.startsWith('#') || re.inertJavascript.test(trimmedHref));
    const rawFormAction = form ? (own('formaction') ? node.formAction : formProperty(form, 'action')) : undefined;
    const formAction =
      rawFormAction !== undefined && !re.inertJavascript.test(rawFormAction.trim()) ? rawFormAction : undefined;
    return {
      name: nameOf(node),
      visibleLabel: textOf(node),
      inputName: node.getAttribute('name') || '',
      formFieldNames: form ? fields.map((field) => field.getAttribute('name') || '').filter(Boolean) : [],
      credentialEntry: credentialField(node),
      masked: maskedField(node),
      oneTimeCode: oneTimeCodeField(node),
      inputMode: node instanceof HTMLInputElement ? node.inputMode : '',
      maxLength: node instanceof HTMLInputElement ? node.maxLength : -1,
      inForm: Boolean(form),
      formMethod: form ? (own('formmethod') ? node.formMethod : formProperty(form, 'method')) : undefined,
      formAction,
      role: node.getAttribute('role') || '',
      tag: node.tagName.toLowerCase(),
      type: submitter || node instanceof HTMLSelectElement || node instanceof HTMLTextAreaElement ? node.type : node.getAttribute('type') || '',
      href: rawHref === null || inertHref ? null : node.href,
      scripted: inertHref || node.hasAttribute('onclick'),
      ariaExpanded: node.getAttribute('aria-expanded') === 'true',
      ariaActiveDescendant: Boolean((node.getAttribute('aria-activedescendant') || '').trim()),
      toggles: toggledChoice(node, (choice) => cookiePreferenceDialog(choice, cookieDialogGuards.isSafeCookieDialog)),
      cardEntry: cardEntryField(node),
      region: {
        dialog: Boolean(dialog),
        transaction,
        modalOrder: Boolean(dialog && modal(dialog) && container(dialog).spoken),
        freeText: members.some((element) => freeTextField(element) && holdsText(element)),
        commits: transaction || members.some(bookingField) || re.commitName.test(nameOf(node)) ||
          members.some((element) => element.matches(BUTTON) && visible(element) && re.commitName.test(nameOf(element))),
        accountFields: members.some(accountField),
      },
    };
  };
  // The exact-node handoff: the host's selector dispatches one unguessable event on the chosen node.
  const slots = new Map();
  const verifiedLabels = new Map();
  const arm = (eventName) => {
    const accept = exactNodeFilter();
    const slot = { count: 0, node: null, roots: exactNodeRoots() };
    slot.listener = (event) => {
      if (!accept(event)) return;
      slot.count++;
      slot.node = slot.count === 1 ? event.target : null;
    };
    for (const root of slot.roots) root.addEventListener(eventName, slot.listener, true);
    slots.set(eventName, slot);
    return true;
  };
  const disarm = (eventName) => {
    const slot = slots.get(eventName);
    if (slot) for (const root of slot.roots) root.removeEventListener(eventName, slot.listener, true);
    verifiedLabels.delete(eventName);
    return slots.delete(eventName);
  };
  // A follow-up may use only the actual dialog the booking opened. Keep the code
  // in this isolated world and return the dialog node, never any field contents.
  const verificationDialog = (mode, eventName) => {
    const dialogs = elements(document).filter(openDialog);
    if (dialogs.length > 1) throw new Error('Ambiguous dialog');
    const dialog = dialogs[0];
    if (!dialog || mode === 'any') return dialog || null;
    const members = elements(dialog);
    if (members.some(cardEntryField) || container(dialog).transaction) return null;
    const code = members.find((field) => field instanceof HTMLInputElement &&
      oneTimeCodeField(field) && visible(field) && !field.matches(':disabled') && !field.readOnly &&
      !credentialField(field) && !cardEntryField(field) && (mode === 'opening' || holdsText(field)));
    if (!code) return null;
    if (mode === 'opening') return dialog;
    const slot = slots.get(eventName);
    const node = slot && slot.count === 1 && slot.node;
    if (!node || !node.isConnected || !visible(node) || !ancestry(node).includes(dialog) ||
        formOf(code) !== formOf(node)) return null;
    if (node === code) return dialog;
    return pressable(node) && /^(?:verify|confirm|submit|check)(?: (?:my |your )?(?:code|otp|phone|phone number|mobile|sms|verification code))?$/iu.test(nameOf(node))
      ? dialog : null;
  };
  const received = (eventName) => (slots.has(eventName) ? slots.get(eventName).count : 0);
  const read = (eventName) => {
    const slot = slots.get(eventName);
    return slot && slot.count === 1 && slot.node ? control(slot.node) : null;
  };
  // Verified associated <label> paths for an enabled checkbox/radio <input>, read solely with isolated-world prototypes.
  const associatedLabelPaths = (eventName) => {
    const slot = slots.get(eventName);
    const el = slot && slot.count === 1 ? slot.node : null;
    if (!(el instanceof HTMLInputElement) || !el.isConnected) return [];
    if (el.type !== 'checkbox' && el.type !== 'radio') return [];
    if (el.matches(':disabled') || el.getAttribute('aria-disabled') === 'true') return [];
    const labelsGetter = getter(HTMLInputElement, 'labels');
    const controlGetter = getter(HTMLLabelElement, 'control');
    const rawLabels = labelsGetter ? Array.from(labelsGetter.call(el) || []) : [];
    const valid = [];
    for (const label of rawLabels) {
      if (!(label instanceof HTMLLabelElement) || !label.isConnected) continue;
      if (!controlGetter || controlGetter.call(label) !== el) continue;
      if (!choiceShown(label)) continue;
      if (choicePresses(label) || label.hasAttribute('onclick')) continue;
      const rect = label.getBoundingClientRect();
      if (!(rect.width >= 1 && rect.height >= 1)) continue;
      let unsafeAncestor = false;
      for (let current = choiceFlatParent(label); current; current = choiceFlatParent(current)) {
        if (choicePresses(current) || current.hasAttribute('onclick') || choiceKind(current)) {
          unsafeAncestor = true;
          break;
        }
      }
      if (unsafeAncestor) continue;
      let unsafeDescendant = false;
      for (const desc of choiceDescendants(label)) {
        if (desc !== el && (choicePresses(desc) || choiceKind(desc) || desc.hasAttribute('onclick'))) {
          unsafeDescendant = true;
          break;
        }
      }
      if (unsafeDescendant) continue;
      const steps = choicePathOf(label);
      if (steps) valid.push({ label, steps });
    }
    verifiedLabels.set(eventName, valid.map((entry) => entry.label));
    return valid.map((entry) => entry.steps);
  };
  const confirmLabel = (labelEventName, inputEventName, index) => {
    const slot = slots.get(labelEventName);
    const list = verifiedLabels.get(inputEventName);
    return Boolean(slot && slot.count === 1 && list && list[index] && slot.node === list[index]);
  };
  const hitElement = (x, y) => {
    let element = document.elementFromPoint(x, y);
    while (element && element.shadowRoot) {
      const inner = element.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === element) break;
      element = inner;
    }
    return element;
  };
  const labelPoint = (labelEventName, inputEventName, index) => {
    const inputSlot = slots.get(inputEventName);
    const labelSlot = slots.get(labelEventName);
    const list = verifiedLabels.get(inputEventName);
    const el = inputSlot && inputSlot.count === 1 ? inputSlot.node : null;
    const label = labelSlot && labelSlot.count === 1 && list && list[index] && labelSlot.node === list[index] ? labelSlot.node : null;
    if (!(el instanceof HTMLInputElement) || !(label instanceof HTMLLabelElement) || !label.isConnected) return null;
    const rect = label.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return null;
    const style = getComputedStyle(label);
    const pwBorderLeft = parseInt(style.borderLeftWidth || '', 10) || 0;
    const pwBorderTop = parseInt(style.borderTopWidth || '', 10) || 0;
    const borderLeft = parseFloat(style.borderLeftWidth || '') || 0;
    const borderTop = parseFloat(style.borderTopWidth || '') || 0;
    const borderRight = parseFloat(style.borderRightWidth || '') || 0;
    const borderBottom = parseFloat(style.borderBottomWidth || '') || 0;
    const padLeft = rect.left + borderLeft;
    const padTop = rect.top + borderTop;
    const padWidth = rect.width - borderLeft - borderRight;
    const padHeight = rect.height - borderTop - borderBottom;
    if (padWidth < 1 || padHeight < 1) return null;
    for (const [fx, fy] of [[0.5, 0.5], [0.1, 0.5], [0.9, 0.5], [0.5, 0.2], [0.5, 0.8], [0.03, 0.5]]) {
      const vx = padLeft + padWidth * fx;
      const vy = padTop + padHeight * fy;
      const landed = hitElement(vx, vy);
      if (!landed || !choiceWithin(label, landed) || toggledBy(landed) !== el) continue;
      let acts = false;
      for (let current = landed; current && current !== label; current = choiceFlatParent(current)) {
        if (current !== el && (choicePresses(current) || choiceKind(current) || current.hasAttribute('onclick'))) {
          acts = true;
          break;
        }
      }
      const x = vx - rect.left - pwBorderLeft;
      const y = vy - rect.top - pwBorderTop;
      if (!acts && x > 0 && x < padWidth && y > 0 && y < padHeight) return { x, y };
    }
    return null;
  };
  // What a field holds as the page shows it: a select's chosen options, a typed field's value, an editable's words.
  const shownValue = (element) => {
    if (element instanceof HTMLSelectElement) return squash(Array.from(element.selectedOptions, (option) => option.text).join(' '));
    if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) return element.value;
    return squash(element.innerText);
  };
  // A field as a checkout read reports it. A credential's, a masked field's or a card field's value is never read.
  const checkoutField = (element) => {
    const secret = credentialField(element) || maskedField(element);
    const withheld = secret || cardEntryField(element);
    const choice = element instanceof HTMLInputElement && /^(?:checkbox|radio)$/u.test(element.type);
    const typed = element instanceof HTMLInputElement || element instanceof HTMLSelectElement || element instanceof HTMLTextAreaElement;
    return {
      tag: element.tagName.toLowerCase(),
      type: typed ? element.type : '',
      name: element.getAttribute('name') || '',
      autocomplete: element.getAttribute('autocomplete') || '',
      label: squash(labelsOf(element)) || squash(element.getAttribute('aria-label')) || squash(element.getAttribute('placeholder')),
      value: withheld ? null : shownValue(element),
      card: cardEntryField(element),
      secret,
      checked: choice ? element.checked : null,
    };
  };
  // Snapshot successful controls without constructing FormData, which would run the page's formdata handlers.
  // Keep field values here. Only the digest and how the destination was chosen leave this world.
  const checkoutSubmission = async (node, form) => {
    // Image inputs are missing from form.elements and their x/y values are chosen at dispatch.
    if (node instanceof HTMLInputElement && node.type === 'image') return;
    if (!globalThis.crypto?.subtle) return;
    let method = 'GET';
    let body = '';
    let target;
    let destination = 'declared';
    if (node instanceof HTMLAnchorElement && node.hasAttribute('href')) {
      target = new URL(node.href);
    } else if (form) {
      const own = (name) => (node instanceof HTMLInputElement || node instanceof HTMLButtonElement) && node.hasAttribute(name);
      // The reflected action defaults to this document even when no destination was declared.
      // An empty submitter override takes precedence over the form's own action.
      const override = own('formaction');
      const action = override ? node.getAttribute('formaction') : Element.prototype.getAttribute.call(form, 'action');
      if (!action?.trim() || action.trimStart().startsWith('#')) destination = 'implicit';
      target = new URL(override ? node.formAction : formProperty(form, 'action'));
      method = (own('formmethod') ? node.formMethod : formProperty(form, 'method')).toUpperCase();
      const encoding = own('formenctype') ? node.formEnctype : formProperty(form, 'enctype');
      if (method !== 'GET' && (method !== 'POST' || encoding !== 'application/x-www-form-urlencoded')) return;
      const entries = new URLSearchParams();
      const crlf = (value) => value.replace(/\r\n?|\n/gu, '\r\n');
      for (const field of formFields(form)) {
        const name = field.getAttribute('name');
        if (!name || field.matches(':disabled') || field.closest('datalist')) continue;
        if (field instanceof HTMLSelectElement) {
          for (const option of field.selectedOptions)
            if (!option.matches(':disabled')) entries.append(crlf(name), crlf(option.value));
          continue;
        }
        if (field instanceof HTMLFieldSetElement || field instanceof HTMLOutputElement) continue;
        if (!(field instanceof HTMLInputElement || field instanceof HTMLButtonElement || field instanceof HTMLTextAreaElement)) return;
        if (field.type === 'reset' || field.type === 'button' || (field.type === 'submit' && field !== node)) continue;
        if ((field.type === 'checkbox' || field.type === 'radio') && !field.checked) continue;
        if (field.type === 'file' || field.type === 'password' || cardEntryField(field) || oneTimeCodeField(field)) return;
        entries.append(crlf(name), crlf(field.value));
      }
      if (method === 'GET') target.search = entries.toString();
      else body = entries.toString();
    } else return;
    target.hash = '';
    const bytes = new TextEncoder().encode(JSON.stringify([method, target.href, body]));
    const hash = await crypto.subtle.digest('SHA-256', bytes);
    const digest = Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
    return { destination, digest };
  };
  // The checkout around the handed control: its form, else the open dialog around it, else its document. Its
  // lines carry the box of the block each sits in, on this document's viewport.
  const checkout = async (eventName) => {
    const slot = slots.get(eventName);
    const node = slot && slot.count === 1 ? slot.node : null;
    if (!(node instanceof Element) || !node.isConnected) return null;
    const form = formOf(node);
    const dialog = ancestry(node).find(openDialog) || null;
    const root = form || dialog || document.body || document.documentElement;
    const members = form ? [...new Set([...elements(form), ...formFields(form)])] : elements(root);
    return {
      kind: form ? 'form' : dialog ? 'dialog' : 'document',
      label: nameOf(node),
      controlBox: box(node),
      lines: lines(root, 400).map((line) => ({ text: line.text.slice(0, 2000), box: box(line.block) })),
      fields: members.filter((element) => (isField(element) || editableRoot(element)) && visible(element) &&
        !(element instanceof HTMLInputElement && /^(?:hidden|submit|button|reset|image|file|range|color)$/u.test(element.type)))
        .map(checkoutField),
      times: elements(root).filter((element) => element.tagName === 'TIME' && visible(element))
        .map((element) => ({ datetime: element.getAttribute('datetime') || '', text: squash(element.textContent) })),
      submission: await checkoutSubmission(node, form).catch(() => undefined),
    };
  };
  const submitGuards = (globalThis.__gwsEaSubmitGuards ||= new Map());
  const suppressSubmit = (eventName) => {
    const slot = slots.get(eventName);
    if (!slot || slot.count !== 1 || !slot.node) return false;
    const form = formOf(slot.node);
    if (!form) return true;
    const root = form.getRootNode();
    const target = root instanceof ShadowRoot ? root : window;
    const handler = (event) => {
      if (event.target === form) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    };
    target.addEventListener('submit', handler, true);
    submitGuards.set(eventName, { target, handler });
    return true;
  };
  const unsuppressSubmit = (eventName) => {
    const entry = submitGuards.get(eventName);
    if (entry) entry.target.removeEventListener('submit', entry.handler, true);
    return submitGuards.delete(eventName);
  };
  const labelClickGuards = (globalThis.__gwsEaLabelClickGuards ||= new Map());
  const armLabelClickGuard = (labelEventName, inputEventName, index) => {
    const inputSlot = slots.get(inputEventName);
    const labelSlot = slots.get(labelEventName);
    const list = verifiedLabels.get(inputEventName);
    const el = inputSlot && inputSlot.count === 1 ? inputSlot.node : null;
    const label =
      labelSlot && labelSlot.count === 1 && list && list[index] && labelSlot.node === list[index]
        ? labelSlot.node
        : null;
    if (!(el instanceof HTMLInputElement) || !(label instanceof HTMLLabelElement) || !label.isConnected || !el.isConnected)
      return false;
    const controlGetter = getter(HTMLLabelElement, 'control');
    if (!controlGetter || controlGetter.call(label) !== el) return false;
    const root = label.getRootNode();
    const target = root instanceof ShadowRoot ? root : window;
    const entry = { target, blocked: false, handler: null };
    const isLabelSafeNow = () => {
      if (!label.isConnected || !el.isConnected) return false;
      if (el.type !== 'checkbox' && el.type !== 'radio') return false;
      if (el.matches(':disabled') || el.getAttribute('aria-disabled') === 'true') return false;
      if (controlGetter.call(label) !== el) return false;
      if (choicePresses(label) || label.hasAttribute('onclick')) return false;
      for (let current = choiceFlatParent(label); current; current = choiceFlatParent(current)) {
        if (choicePresses(current) || current.hasAttribute('onclick') || choiceKind(current)) return false;
      }
      for (const desc of choiceDescendants(label)) {
        if (desc !== el && (choicePresses(desc) || choiceKind(desc) || desc.hasAttribute('onclick'))) return false;
      }
      return true;
    };
    const handler = (event) => {
      const eventTarget = event.target instanceof Node ? event.target : null;
      if (eventTarget === el) {
        if (
          !el.isConnected ||
          (el.type !== 'checkbox' && el.type !== 'radio') ||
          el.matches(':disabled') ||
          el.getAttribute('aria-disabled') === 'true'
        ) {
          entry.blocked = true;
          event.preventDefault();
          event.stopImmediatePropagation();
        }
        return;
      }
      if (eventTarget && choiceWithin(label, eventTarget)) {
        const hit = eventTarget instanceof Element ? eventTarget : eventTarget.parentElement;
        if (!isLabelSafeNow() || !hit || toggledBy(hit) !== el) {
          entry.blocked = true;
          event.preventDefault();
          event.stopImmediatePropagation();
        }
        return;
      }
      entry.blocked = true;
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    entry.handler = handler;
    target.addEventListener('click', handler, true);
    labelClickGuards.set(labelEventName, entry);
    return true;
  };
  const disarmLabelClickGuard = (labelEventName) => {
    const entry = labelClickGuards.get(labelEventName);
    if (!entry) return { blocked: true };
    entry.target.removeEventListener('click', entry.handler, true);
    labelClickGuards.delete(labelEventName);
    return { blocked: entry.blocked };
  };
  return {
    scan,
    arm,
    disarm,
    received,
    read,
    verificationDialog,
    checkout,
    secretValue,
    readNativeFieldValues,
    scrubTakeoverFields,
    suppressSubmit,
    unsuppressSubmit,
    associatedLabelPaths,
    confirmLabel,
    labelPoint,
    armLabelClickGuard,
    disarmLabelClickGuard,
  };
}`;

const vocabularySources: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(PAGE_VOCABULARY).map(([key, pattern]) => [key, pattern.source]),
);

const READER: IsolatedReader = {
  world: WORLD,
  global: LIBRARY,
  source: `(${librarySource})(${JSON.stringify(vocabularySources)})`,
};

/** A box on its document's viewport, in CSS pixels. */
export interface CheckoutBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}
/** One visible line of a checkout, with the box of the block it sits in. */
export interface CheckoutLine {
  readonly text: string;
  readonly box: CheckoutBox;
}
/** A field in a checkout. A secret's or a card field's value is never read (null). */
export interface CheckoutField {
  readonly tag: string;
  readonly type: string;
  readonly name: string;
  readonly autocomplete: string;
  readonly label: string;
  readonly value: string | null;
  readonly card: boolean;
  readonly secret: boolean;
  /** A box's or a radio option's state; null for any other field. */
  readonly checked: boolean | null;
}
export interface CheckoutSubmission {
  /** Only native document submissions may use the browser's implicit destination. */
  readonly destination: 'declared' | 'implicit';
  /** Host-only binding of the effective method, destination and encoded form, including hidden cart IDs. */
  readonly digest: string;
}
/** The checkout around a control: its form, else the open dialog around it, else its document. */
export interface CheckoutRegion {
  readonly submission?: CheckoutSubmission;
  readonly kind: 'form' | 'dialog' | 'document';
  /** The control's own accessible name. */
  readonly label: string;
  readonly controlBox: CheckoutBox;
  readonly lines: readonly CheckoutLine[];
  readonly fields: readonly CheckoutField[];
  /** Each visible `time` element: its machine-readable datetime and its words. */
  readonly times: ReadonlyArray<{ readonly datetime: string; readonly text: string }>;
}
/** What one frame's document shows, for a checkout read. */
export interface CheckoutFrame {
  readonly url: string;
  /** The page's own top-level document. */
  readonly top: boolean;
  readonly lines: readonly string[];
  /** The names of its visible express-pay buttons. */
  readonly expressPay: readonly string[];
  /** It holds a visible card field or a visible processor payment frame. */
  readonly paymentEntry: boolean;
  /** It shows a sign-out control. */
  readonly signedIn: boolean;
  /** Its first visible top-level heading. */
  readonly heading: string | null;
  /** Its schema.org JSON-LD, as text. */
  readonly structured: readonly string[];
}
/** A checkout as the host reads it around a control, every part in an isolated world. */
export interface CheckoutRead {
  readonly facts: ControlFacts;
  readonly region: CheckoutRegion;
  readonly frameUrl: string;
  readonly frames: readonly CheckoutFrame[];
}

/** What one frame's document shows, read in its isolated world. */
interface FrameScan {
  readonly transaction: boolean;
  readonly moneyTerms: boolean;
  readonly feeTerms: boolean;
  readonly paymentFields: boolean;
  readonly signedIn: boolean;
  readonly accountHeading: boolean;
  readonly chatOwners: readonly boolean[];
  /** The whole document's facts a checkout read needs; read only for one. */
  readonly page?: Omit<CheckoutFrame, 'url' | 'top' | 'signedIn'>;
}
/** A hosted frame, with what its scan found and whether its owner element names a chat widget. */
interface ScannedFrame extends HostedFrame {
  scan?: FrameScan;
  chatOwner?: boolean;
}
/** A node of a target's pierced DOM tree: its own children, its shadow roots of every mode, a frame's document. */
interface PiercedNode {
  backendNodeId: number;
  localName: string;
  /** The frame a frame owner holds. */
  frameId?: string;
  children?: PiercedNode[];
  shadowRoots?: PiercedNode[];
  contentDocument?: PiercedNode;
}

/** The page could not be read in an isolated world, so nothing about the control is known. */
export class ControlFactsUnavailableError extends Error {
  readonly cause = 'unreadable_control' as const;
  constructor() {
    super('The control could not be read in an isolated world');
  }
}

export const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
const flag = (value: unknown): boolean => value === true;
const text = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);

/** A frame that went away mid-read: it has nothing left to read. */
export function frameGone(error: unknown): boolean {
  return (
    error instanceof Error &&
    /(?:No frame (?:for given id )?found|Frame with the given id was not found|Cannot find context|No node with given id)/iu.test(
      error.message,
    )
  );
}

function hostAndPath(raw: string): string | undefined {
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' ? `${url.hostname}${url.pathname}` : undefined;
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return undefined;
  }
}

function chatProvider(raw: string): boolean {
  try {
    const domain = getDomain(new URL(raw).hostname, { allowPrivateDomains: true });
    return domain !== null && CHAT_PROVIDERS.has(domain);
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return false;
  }
}

function accountPath(raw: string): boolean {
  try {
    return ACCOUNT_PATH.test(new URL(raw).pathname);
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return false;
  }
}

const texts = (value: unknown): string[] | undefined =>
  Array.isArray(value) && value.every((item) => typeof item === 'string') ? (value as string[]) : undefined;

function parseScan(value: unknown, detailed: boolean): FrameScan | undefined {
  const scan = record(value);
  if (!scan || !Array.isArray(scan.chatOwners)) return undefined;
  const lines = texts(scan.lines);
  const expressPay = texts(scan.expressPay);
  const structured = texts(scan.structured);
  if (detailed && (!lines || !expressPay || !structured)) return undefined;
  return {
    transaction: flag(scan.transaction),
    moneyTerms: flag(scan.moneyTerms),
    feeTerms: flag(scan.feeTerms),
    paymentFields: flag(scan.paymentFields),
    signedIn: flag(scan.signedIn),
    accountHeading: flag(scan.accountHeading),
    chatOwners: scan.chatOwners.map(flag),
    ...(detailed && lines && expressPay && structured
      ? {
          page: {
            lines,
            expressPay,
            paymentEntry: flag(scan.paymentEntry),
            heading: text(scan.heading) ?? null,
            structured,
          },
        }
      : {}),
  };
}

function parseBox(value: unknown): CheckoutBox | undefined {
  const raw = record(value);
  const numbers = [raw?.x, raw?.y, raw?.width, raw?.height];
  if (!numbers.every((number): number is number => typeof number === 'number' && Number.isFinite(number)))
    return undefined;
  const [x, y, width, height] = numbers;
  return { x, y, width, height };
}

function parseField(value: unknown): CheckoutField | undefined {
  const field = record(value);
  const strings = [field?.tag, field?.type, field?.name, field?.autocomplete, field?.label].map(text);
  if (!field || strings.some((item) => item === undefined)) return undefined;
  const [tag, type, name, autocomplete, label] = strings as string[];
  const fieldValue = field.value === null ? null : text(field.value);
  const checked = field.checked === null ? null : typeof field.checked === 'boolean' ? field.checked : undefined;
  if (fieldValue === undefined || checked === undefined) return undefined;
  return {
    tag,
    type,
    name,
    autocomplete,
    label,
    value: fieldValue,
    card: flag(field.card),
    secret: flag(field.secret),
    checked,
  };
}

/** The checkout region as read, or undefined; anything malformed fails the whole read. */
function parseRegion(value: unknown): CheckoutRegion | undefined {
  const region = record(value);
  const kind = region?.kind;
  const label = text(region?.label);
  const controlBox = parseBox(region?.controlBox);
  if (
    !region ||
    (kind !== 'form' && kind !== 'dialog' && kind !== 'document') ||
    label === undefined ||
    !controlBox ||
    !Array.isArray(region.lines) ||
    !Array.isArray(region.fields) ||
    !Array.isArray(region.times)
  )
    return undefined;
  const lines = region.lines.map((raw) => {
    const line = record(raw);
    const words = text(line?.text);
    const lineBox = parseBox(line?.box);
    return words !== undefined && lineBox ? { text: words, box: lineBox } : undefined;
  });
  const fields = region.fields.map(parseField);
  const times = region.times.map((raw) => {
    const time = record(raw);
    const datetime = text(time?.datetime);
    const words = text(time?.text);
    return datetime !== undefined && words !== undefined ? { datetime, text: words } : undefined;
  });
  if (lines.some((line) => !line) || fields.some((field) => !field) || times.some((time) => !time)) return undefined;
  let submission: CheckoutSubmission | undefined;
  if (region.submission !== undefined) {
    const binding = record(region.submission);
    const destination = binding?.destination;
    const digest = text(binding?.digest);
    if ((destination !== 'declared' && destination !== 'implicit') || !digest || !/^[a-f0-9]{64}$/u.test(digest))
      return undefined;
    submission = { destination, digest };
  }
  return {
    kind,
    label,
    controlBox,
    ...(submission ? { submission } : {}),
    lines: lines.filter((line) => line !== undefined),
    fields: fields.filter((field) => field !== undefined),
    times: times.filter((time) => time !== undefined),
  };
}

const TOGGLED_KINDS: ReadonlySet<unknown> = new Set(['checkbox', 'switch', 'radio', 'select']);

/** Null when the action toggles no choice; undefined when the read is malformed, which fails the whole read. */
function parseToggled(value: unknown): ToggledChoice | null | undefined {
  if (value === null) return null;
  const choice = record(value);
  const label = text(choice?.label);
  if (!choice || !TOGGLED_KINDS.has(choice.kind) || label === undefined) return undefined;
  const group = text(choice.group);
  const options = Array.isArray(choice.options) ? choice.options.map(text) : undefined;
  if (options?.some((option) => option === undefined)) return undefined;
  const selectableOptions = Array.isArray(choice.selectableOptions) ? choice.selectableOptions.map(text) : undefined;
  if (selectableOptions?.some((option) => option === undefined)) return undefined;
  const checked = typeof choice.checked === 'boolean' ? choice.checked : undefined;
  const cookiePreference = typeof choice.cookiePreference === 'boolean' ? choice.cookiePreference : undefined;
  return {
    kind: choice.kind as ToggledChoice['kind'],
    label,
    ...(group !== undefined ? { group } : {}),
    ...(options ? { options: options.filter((option) => option !== undefined) } : {}),
    ...(selectableOptions ? { selectableOptions: selectableOptions.filter((option) => option !== undefined) } : {}),
    ...(checked !== undefined ? { checked } : {}),
    ...(cookiePreference !== undefined ? { cookiePreference } : {}),
  };
}

function parseControl(value: unknown): Omit<ControlFacts, 'transaction'> | undefined {
  const facts = record(value);
  const region = record(facts?.region);
  const name = text(facts?.name);
  const tag = text(facts?.tag);
  const role = text(facts?.role);
  const type = text(facts?.type);
  const toggles = parseToggled(facts?.toggles);
  if (
    !facts ||
    !region ||
    name === undefined ||
    !tag ||
    role === undefined ||
    type === undefined ||
    toggles === undefined
  )
    return undefined;
  const formMethod = text(facts.formMethod);
  const formAction = text(facts.formAction);
  return {
    inputName: text(facts.inputName),
    formFieldNames: texts(facts.formFieldNames),
    credentialEntry: flag(facts.credentialEntry),
    masked: flag(facts.masked),
    oneTimeCode: flag(facts.oneTimeCode),
    inputMode: text(facts.inputMode) ?? '',
    maxLength: typeof facts.maxLength === 'number' ? facts.maxLength : -1,
    name,
    visibleLabel: text(facts.visibleLabel) ?? '',
    ...(facts.inForm === true ? { inForm: true } : {}),
    ...(formMethod !== undefined ? { formMethod } : {}),
    ...(formAction !== undefined ? { formAction } : {}),
    role,
    tag,
    type,
    href: text(facts.href) ?? null,
    scripted: flag(facts.scripted),
    ...(facts.ariaExpanded === true ? { ariaExpanded: true } : {}),
    ...(facts.ariaActiveDescendant === true ? { ariaActiveDescendant: true } : {}),
    ...(toggles ? { toggles } : {}),
    cardEntry: flag(facts.cardEntry),
    region: {
      dialog: flag(region.dialog),
      transaction: flag(region.transaction),
      modalOrder: flag(region.modalOrder),
      freeText: flag(region.freeText),
      commits: flag(region.commits),
      accountFields: flag(region.accountFields),
    },
  };
}

/**
 * One CDP session per target: the page's, and each out-of-process frame's. A frame gone meanwhile has nothing to
 * read; any other frame that cannot be opened fails the read.
 */
async function openSessions(page: Page): Promise<Map<Frame, CDPSession>> {
  const sessions = await openTargetSessions(page, (frame) => frame.isDetached());
  if (!sessions) throw new ControlFactsUnavailableError();
  return sessions;
}

/**
 * Every frame each session hosts, with a fresh isolated world holding the reader. A frame that went away
 * meanwhile is left out; any other failure fails the read.
 */
async function hostedFrames(sessions: Iterable<CDPSession>): Promise<ReadonlyMap<string, ScannedFrame>> {
  return (await installReaders(sessions, READER, { unreadTree: false, unreadFrame: frameGone })).frames;
}

/**
 * Scans every frame, children before parents, so each parent knows which of its frames take payment. `detailed`
 * reads each whole document for a checkout too.
 */
async function scanFrames(
  frames: ReadonlyMap<string, ScannedFrame>,
  objectGroup: string,
  detailed: boolean,
): Promise<void> {
  const depth = (hosted: ScannedFrame): number => {
    let levels = 0;
    for (let parent = hosted.parentId; parent; parent = frames.get(parent)?.parentId) levels++;
    return levels;
  };
  const ordered = [...frames.values()].sort((left, right) => depth(right) - depth(left));
  for (const hosted of ordered) {
    const owners: Array<{ child: ScannedFrame; objectId: string }> = [];
    for (const child of frames.values()) {
      if (child.parentId !== hosted.id) continue;
      try {
        const { backendNodeId } = await bounded(hosted.session.send('DOM.getFrameOwner', { frameId: child.id }));
        const { object } = await bounded(
          hosted.session.send('DOM.resolveNode', { backendNodeId, executionContextId: hosted.context, objectGroup }),
        );
        if (object.objectId) owners.push({ child, objectId: object.objectId });
      } catch (error) {
        // A frame removed meanwhile has no owner left to place.
        if (!frameGone(error)) throw error;
      }
    }
    const payments = owners.map(({ child }) => {
      const address = hostAndPath(child.url);
      return (address !== undefined && PAYMENT_FRAME.test(address)) || child.scan?.paymentFields === true;
    });
    const result = await bounded(
      hosted.session.send('Runtime.callFunctionOn', {
        executionContextId: hosted.context,
        functionDeclaration: `function (payments, detailed, ...owners) { return globalThis.${LIBRARY}.scan(owners, payments, detailed); }`,
        arguments: [{ value: payments }, { value: detailed }, ...owners.map(({ objectId }) => ({ objectId }))],
        returnByValue: true,
      }),
      READ_TIMEOUT_MS,
    );
    const scan = result.exceptionDetails ? undefined : parseScan(result.result.value, detailed);
    if (!scan) throw new ControlFactsUnavailableError();
    hosted.scan = scan;
    owners.forEach(({ child }, index) => {
      child.chatOwner = scan.chatOwners[index] === true;
    });
  }
}

async function withHandedIsolatedElement<T>(
  element: ElementHandle,
  frame: Frame,
  sessions: ReadonlyMap<Frame, CDPSession>,
  frames: ReadonlyMap<string, ScannedFrame>,
  selectorName: string,
  run: (handed: HandedElement<ScannedFrame>) => Promise<T>,
): Promise<T> {
  return withHandedElement(
    element,
    frame,
    sessions,
    frames,
    { selectorName, global: LIBRARY, unavailable: () => new ControlFactsUnavailableError() },
    run,
  );
}

/**
 * Hands the exact element into the isolated world of the frame that holds it and reads it there. Every frame
 * its session hosts listens, so sibling frames with the same address are told apart by the node itself.
 */
async function readHandedControl(
  element: ElementHandle,
  frame: Frame,
  sessions: ReadonlyMap<Frame, CDPSession>,
  frames: ReadonlyMap<string, ScannedFrame>,
  selector: string,
  checkout: boolean,
): Promise<{ hosted: ScannedFrame; facts: Omit<ControlFacts, 'transaction'>; region?: CheckoutRegion }> {
  return withHandedIsolatedElement(element, frame, sessions, frames, selector, async ({ hosted, eventName, call }) => {
    const answer = await call(hosted, `read(${JSON.stringify(eventName)})`, READ_TIMEOUT_MS);
    const facts = answer.exceptionDetails ? undefined : parseControl(answer.result.value);
    if (!facts) throw new ControlFactsUnavailableError();
    if (!checkout) return { hosted, facts };
    const read = await bounded(
      hosted.session.send('Runtime.evaluate', {
        contextId: hosted.context,
        expression: `globalThis.${LIBRARY}.checkout(${JSON.stringify(eventName)})`,
        awaitPromise: true,
        returnByValue: true,
      }),
      READ_TIMEOUT_MS,
    );
    const region = read.exceptionDetails ? undefined : parseRegion(read.result.value);
    if (!region) throw new ControlFactsUnavailableError();
    return { hosted, facts, region };
  });
}

/**
 * Reads a control and the page around it in isolated worlds: the control's own facts and region, and the
 * transaction signal across the main frame, every child frame and every open dialog. Throws
 * ControlFactsUnavailableError when any part cannot be read; nothing is ever guessed.
 */
export async function readPageControlFacts(page: Page, element: ElementHandle): Promise<ControlFacts> {
  return (await readIsolated(page, element, false)).facts;
}

/**
 * Before the press, any visible dialog disqualifies it. At opening a code field
 * may be empty. At submission the exact control must submit a populated code.
 * A backend node ID survives a fresh isolated world but not a cloned dialog.
 */
export async function bookingDialogNode(
  page: Page,
  probe: 'any' | 'opening' | ElementHandle,
): Promise<number | undefined> {
  return withOpenSessions(page, async (sessions, frames) => {
    const main = [...frames.values()].find((frame) => !frame.parentId);
    if (!main) throw new ControlFactsUnavailableError();
    const read = async (eventName?: string): Promise<number | undefined> => {
      const answer = await bounded(
        main.session.send('Runtime.evaluate', {
          contextId: main.context,
          expression: `globalThis.${LIBRARY}.verificationDialog(${JSON.stringify(typeof probe === 'string' ? probe : 'submit')}, ${JSON.stringify(eventName ?? '')})`,
        }),
      );
      if (answer.exceptionDetails) throw new ControlFactsUnavailableError();
      const objectId = answer.result.objectId;
      if (!objectId) return undefined;
      const { node } = await bounded(main.session.send('DOM.describeNode', { objectId }));
      return node.backendNodeId;
    };
    if (typeof probe === 'string') return read();
    const selector = isolationSelector(page.context());
    const frame = await probe.ownerFrame();
    if (!selector || frame !== page.mainFrame()) return undefined;
    return withHandedIsolatedElement(probe, frame, sessions, frames, await selector, ({ hosted, eventName }) =>
      hosted === main ? read(eventName) : Promise.resolve(undefined),
    );
  });
}

/** Verified associated `<label>` target plus an isolated-world-verified padding-box click point. */
export interface VerifiedLabelTarget {
  readonly handle: ElementHandle;
  readonly position: { readonly x: number; readonly y: number };
}

async function withOpenSessions<T>(
  page: Page,
  run: (sessions: Map<Frame, CDPSession>, frames: ReadonlyMap<string, ScannedFrame>) => Promise<T>,
): Promise<T> {
  const sessions = await openSessions(page);
  try {
    const frames = await hostedFrames(sessions.values());
    return await run(sessions, frames);
  } finally {
    await Promise.all([...sessions.values()].map((session) => session.detach().catch(() => undefined)));
  }
}

/** Outcome of a verified `<label>` click attempt, keeping dispatch distinct from guard status. */
export type VerifiedLabelClickOutcome =
  | { readonly status: 'not_attempted' }
  | { readonly status: 'clicked'; readonly guard: 'allowed' | 'blocked' | 'unknown' };

/**
 * Resolves and confirms an associated `<label>` handle and isolated-world-verified safe click point for an enabled
 * checkbox/radio `<input>`, installs an isolated-world capture-phase `click` guard binding dispatch atomically to
 * that exact input (cancelling any click whose `label.control` mutated before or during dispatch), runs `run`, and
 * cleans up the guard, label handle, and CDP sessions. Callback errors are always rethrown after cleanup; once `run`
 * reports a dispatched click, guard-status read failures report `{ status: 'clicked', guard: 'unknown' }` so callers
 * never dispatch a second click on the same control.
 */
export async function withVerifiedLabelClick(
  page: Page,
  element: ElementHandle,
  run: (target: VerifiedLabelTarget) => Promise<boolean>,
): Promise<VerifiedLabelClickOutcome> {
  const selector = isolationSelector(page.context());
  if (!selector) return { status: 'not_attempted' };
  let frame: Frame | null;
  let selectorName: string;
  try {
    frame = await element.ownerFrame();
    if (!frame || frame.page() !== page) return { status: 'not_attempted' };
    selectorName = await selector;
    // eslint-disable-next-line no-catch-all/no-catch-all -- isolated label verification fails closed without redirecting
  } catch {
    return { status: 'not_attempted' };
  }
  const activeFrame = frame;
  const runOutcome: {
    state: { readonly thrown: false } | { readonly thrown: true; readonly error: unknown };
  } = { state: { thrown: false } };
  let dispatched = false;
  try {
    return await withOpenSessions(page, (sessions, frames) =>
      withHandedIsolatedElement(
        element,
        activeFrame,
        sessions,
        frames,
        selectorName,
        async ({ hosted, eventName: inputEvent, call }) => {
          const pathAnswer = await call(hosted, `associatedLabelPaths(${JSON.stringify(inputEvent)})`);
          const paths: unknown = pathAnswer.exceptionDetails ? undefined : pathAnswer.result.value;
          if (!Array.isArray(paths) || !paths.length) return { status: 'not_attempted' };
          for (let index = 0; index < paths.length; index++) {
            const steps: unknown = paths[index];
            if (!Array.isArray(steps) || !steps.every((step) => Number.isInteger(step))) continue;
            const found = await activeFrame.evaluateHandle(`(${WALK_NODE_SOURCE})(${JSON.stringify(steps)})`);
            const labelHandle = found.asElement();
            if (!labelHandle) {
              await found.dispose().catch(() => undefined);
              continue;
            }
            const labelEvent = `gws-ea-auth-${randomUUID()}`;
            let guardArmed = false;
            try {
              await call(hosted, `arm(${JSON.stringify(labelEvent)})`);
              const labelHanded = await labelHandle.$(`${selectorName}=${labelEvent}`);
              await labelHanded?.dispose();
              const check = await call(
                hosted,
                `confirmLabel(${JSON.stringify(labelEvent)}, ${JSON.stringify(inputEvent)}, ${index})`,
              );
              if (check.exceptionDetails || check.result.value !== true) continue;
              await labelHandle.scrollIntoViewIfNeeded({ timeout: 250 }).catch(() => undefined);
              const pointAnswer = await call(
                hosted,
                `labelPoint(${JSON.stringify(labelEvent)}, ${JSON.stringify(inputEvent)}, ${index})`,
              );
              const rawPoint = pointAnswer.exceptionDetails ? undefined : record(pointAnswer.result.value);
              const x = typeof rawPoint?.x === 'number' && Number.isFinite(rawPoint.x) ? rawPoint.x : undefined;
              const y = typeof rawPoint?.y === 'number' && Number.isFinite(rawPoint.y) ? rawPoint.y : undefined;
              if (x === undefined || y === undefined) continue;
              const armed = await call(
                hosted,
                `armLabelClickGuard(${JSON.stringify(labelEvent)}, ${JSON.stringify(inputEvent)}, ${index})`,
              );
              if (armed.exceptionDetails || armed.result.value !== true) continue;
              guardArmed = true;
              let clicked = false;
              try {
                clicked = await run({ handle: labelHandle, position: { x, y } });
              } catch (error) {
                runOutcome.state = { thrown: true, error };
                throw error;
              }
              if (!clicked) {
                return { status: 'not_attempted' };
              }
              dispatched = true;
              const disarmed = await call(hosted, `disarmLabelClickGuard(${JSON.stringify(labelEvent)})`);
              guardArmed = false;
              const status = disarmed.exceptionDetails ? undefined : record(disarmed.result.value);
              const guard: 'allowed' | 'blocked' | 'unknown' =
                status?.blocked === false ? 'allowed' : status?.blocked === true ? 'blocked' : 'unknown';
              return { status: 'clicked', guard };
            } finally {
              if (guardArmed) {
                await call(hosted, `disarmLabelClickGuard(${JSON.stringify(labelEvent)})`).catch(() => undefined);
              }
              await call(hosted, `disarm(${JSON.stringify(labelEvent)})`).catch(() => undefined);
              await labelHandle.dispose().catch(() => undefined);
            }
          }
          return { status: 'not_attempted' };
        },
      ),
    );
  } catch {
    if (runOutcome.state.thrown) throw runOutcome.state.error;
    if (dispatched) return { status: 'clicked', guard: 'unknown' };
    return { status: 'not_attempted' };
  }
}

/**
 * Installs a temporary isolated-world capture-phase `submit` listener on `form`'s root (`ShadowRoot` or `window`)
 * while running `operation` (for example pressing Enter on an in-form picker control), preventing Chromium from
 * implicitly submitting the form when page script omits `keydown.preventDefault()`. Fails closed with
 * ControlFactsUnavailableError if the isolated world cannot attach to the control.
 */
export async function withSuppressedFormSubmit<T>(
  page: Page,
  element: ElementHandle,
  operation: () => Promise<T>,
): Promise<T> {
  const selector = isolationSelector(page.context());
  const frame = await element.ownerFrame();
  if (!selector || !frame || frame.page() !== page) throw new ControlFactsUnavailableError();
  const selectorName = await selector;
  return withOpenSessions(page, async (sessions, frames) => {
    let targetSession: CDPSession | undefined;
    let targetContext: number | undefined;
    let suppressedEvent: string | undefined;
    try {
      await withHandedIsolatedElement(
        element,
        frame,
        sessions,
        frames,
        selectorName,
        async ({ session, hosted, eventName, call }) => {
          const installed = await call(hosted, `suppressSubmit(${JSON.stringify(eventName)})`);
          if (installed.exceptionDetails || installed.result.value !== true) throw new ControlFactsUnavailableError();
          targetSession = session;
          targetContext = hosted.context;
          suppressedEvent = eventName;
        },
      );
      return await operation();
    } finally {
      if (targetSession && targetContext !== undefined && suppressedEvent !== undefined) {
        await bounded(
          targetSession.send('Runtime.evaluate', {
            contextId: targetContext,
            expression: `globalThis.${LIBRARY}.unsuppressSubmit(${JSON.stringify(suppressedEvent)})`,
            returnByValue: true,
          }),
          PROTOCOL_READ_TIMEOUT_MS,
        ).catch(() => undefined);
      }
    }
  });
}

/**
 * Reads a checkout around a control: the control's facts, its form, dialog or document line by line with
 * its fields, and every frame's words, wallets and payment entry, all in isolated worlds. Throws
 * ControlFactsUnavailableError when any part cannot be read; nothing is ever guessed.
 */
export async function readCheckoutRegion(page: Page, element: ElementHandle): Promise<CheckoutRead> {
  const read = await readIsolated(page, element, true);
  if (!read.checkout) throw new ControlFactsUnavailableError();
  return { facts: read.facts, ...read.checkout };
}

function isPaymentFrameChain(hosted: ScannedFrame, frames: ReadonlyMap<string, ScannedFrame>): boolean {
  const seen = new Set<string>();
  let current: ScannedFrame | undefined = hosted;
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    const address = hostAndPath(current.url);
    if (address !== undefined && PAYMENT_FRAME.test(address)) return true;
    current = current.parentId ? frames.get(current.parentId) : undefined;
  }
  return false;
}

async function visitPiercedFields(
  page: Page,
  includeSelect: boolean,
  objectGroupPrefix: string,
  onFrame: (input: {
    readonly session: CDPSession;
    readonly hosted: ScannedFrame;
    readonly frames: ReadonlyMap<string, ScannedFrame>;
    readonly handed: readonly { readonly objectId: string }[];
  }) => Promise<void>,
): Promise<void> {
  const objectGroup = `${objectGroupPrefix}-${randomUUID()}`;
  const sessions = await openSessions(page);
  try {
    const frames = await hostedFrames(sessions.values());
    for (const session of sessions.values()) {
      const [{ frameTree }, { root }] = await Promise.all([
        bounded(session.send('Page.getFrameTree')),
        bounded(session.send('DOM.getDocument', { depth: -1, pierce: true }), READ_TIMEOUT_MS),
      ]);
      // Each text field by the frame whose document holds it; another target's frame is that target's to read.
      const fields = new Map<string, number[]>();
      const visit = (node: PiercedNode, frameId: string): void => {
        if (
          node.localName === 'input' ||
          node.localName === 'textarea' ||
          (includeSelect && node.localName === 'select')
        ) {
          fields.set(frameId, [...(fields.get(frameId) ?? []), node.backendNodeId]);
        }
        for (const child of [...(node.children ?? []), ...(node.shadowRoots ?? [])]) visit(child, frameId);
        if (node.contentDocument && node.frameId) visit(node.contentDocument, node.frameId);
      };
      visit(root, frameTree.frame.id);
      for (const [frameId, nodes] of fields) {
        const hosted = frames.get(frameId);
        if (!hosted || hosted.session !== session) throw new ControlFactsUnavailableError();
        const handed: Array<{ objectId: string }> = [];
        for (const backendNodeId of nodes) {
          const { object } = await bounded(
            session.send('DOM.resolveNode', { backendNodeId, executionContextId: hosted.context, objectGroup }),
          );
          if (!object.objectId) throw new ControlFactsUnavailableError();
          handed.push({ objectId: object.objectId });
        }
        await onFrame({ session, hosted, frames, handed });
      }
    }
  } catch (_error) {
    // A scan that cannot complete proves nothing about the page.
    throw new ControlFactsUnavailableError();
  } finally {
    await Promise.all(
      [...sessions.values()].map(async (session) => {
        await session.send('Runtime.releaseObjectGroup', { objectGroup }).catch(() => undefined);
        await session.detach().catch(() => undefined);
      }),
    );
  }
}

/**
 * Host-only values of fields holding a secret: passwords, codes or payment details, in every frame and every
 * shadow root, closed ones included. Each target's pierced DOM tree finds the fields, and each field's value is
 * read in its frame's isolated world, so page script cannot answer for it. Throws ControlFactsUnavailableError
 * when any part cannot be read; nothing is ever guessed.
 */
export async function readPageSecretValues(
  page: Page,
  options?: { readonly takeover?: boolean },
): Promise<readonly string[]> {
  const takeover = options?.takeover === true;
  const values = new Set<string>();
  await visitPiercedFields(page, takeover, 'gws-ea-secret-scan', async ({ session, hosted, frames, handed }) => {
    const inPaymentFrame = takeover && isPaymentFrameChain(hosted, frames);
    const result = await bounded(
      session.send('Runtime.callFunctionOn', {
        executionContextId: hosted.context,
        functionDeclaration: `function (isTakeover, paymentFrame, ...fields) { return fields.filter((field) => globalThis.${LIBRARY}.secretValue(field, isTakeover, paymentFrame)).flatMap((field) => globalThis.${LIBRARY}.readNativeFieldValues(field)); }`,
        arguments: [{ value: takeover }, { value: inPaymentFrame }, ...handed],
        returnByValue: true,
      }),
      READ_TIMEOUT_MS,
    );
    const read: unknown = result.result.value;
    if (result.exceptionDetails || !Array.isArray(read) || read.some((value) => typeof value !== 'string'))
      throw new ControlFactsUnavailableError();
    for (const value of read as string[]) if (value) values.add(value);
  });
  return [...values];
}

/**
 * Post-takeover isolated-world secret scrub: walks the pierced DOM (including closed shadow roots and selects)
 * in every frame, reads non-empty sensitive fields via native getters, clears them via native setters, and
 * verifies read-back emptiness. Throws ControlFactsUnavailableError when any target or frame cannot be read.
 */
export async function scrubPageSecretFields(page: Page): Promise<{
  readonly values: readonly string[];
  readonly clearedCount: number;
  readonly allCleared: boolean;
}> {
  if (!page.frames().length) return { values: [], clearedCount: 0, allCleared: true };
  const values = new Set<string>();
  let clearedCount = 0;
  let allCleared = true;
  await visitPiercedFields(page, true, 'gws-ea-secret-scrub', async ({ session, hosted, frames, handed }) => {
    const inPaymentFrame = isPaymentFrameChain(hosted, frames);
    const result = await bounded(
      session.send('Runtime.callFunctionOn', {
        executionContextId: hosted.context,
        functionDeclaration: `function (paymentFrame, ...fields) { return globalThis.${LIBRARY}.scrubTakeoverFields(paymentFrame, fields); }`,
        arguments: [{ value: inPaymentFrame }, ...handed],
        returnByValue: true,
      }),
      READ_TIMEOUT_MS,
    );
    const parsed = result.exceptionDetails ? undefined : record(result.result.value);
    if (
      !parsed ||
      !Array.isArray(parsed.values) ||
      parsed.values.some((value) => typeof value !== 'string') ||
      typeof parsed.clearedCount !== 'number' ||
      !Number.isInteger(parsed.clearedCount) ||
      parsed.clearedCount < 0 ||
      typeof parsed.allCleared !== 'boolean'
    ) {
      throw new ControlFactsUnavailableError();
    }
    for (const value of parsed.values as string[]) {
      if (value) values.add(value);
    }
    clearedCount += parsed.clearedCount;
    if (!parsed.allCleared) allCleared = false;
  });
  return { values: [...values], clearedCount, allCleared };
}

async function readIsolated(
  page: Page,
  element: ElementHandle,
  checkout: boolean,
): Promise<{ facts: ControlFacts; checkout?: Omit<CheckoutRead, 'facts'> }> {
  const selector = isolationSelector(page.context());
  const frame = await element.ownerFrame();
  if (!selector || !frame || frame.page() !== page) throw new ControlFactsUnavailableError();
  const objectGroup = `gws-ea-control-facts-${randomUUID()}`;
  const sessions = await openSessions(page);
  try {
    const frames = await hostedFrames(sessions.values());
    await scanFrames(frames, objectGroup, checkout);
    const { hosted, facts, region } = await readHandedControl(
      element,
      frame,
      sessions,
      frames,
      await selector,
      checkout,
    );
    const scans = [...frames.values()].flatMap((candidate) => (candidate.scan ? [candidate.scan] : []));
    // The control's frame and every frame around it below the page: a chat widget anywhere there speaks.
    const chain: ScannedFrame[] = [];
    let current: ScannedFrame | undefined = hosted;
    while (current?.parentId) {
      chain.push(current);
      current = frames.get(current.parentId);
    }
    // A field inside a processor's payment frame takes payment details, whatever it is called.
    const paymentFrame = chain.some((candidate) => {
      const address = hostAndPath(candidate.url);
      return address !== undefined && PAYMENT_FRAME.test(address);
    });
    const controlFacts: ControlFacts = {
      ...facts,
      cardEntry:
        facts.cardEntry === true ||
        (paymentFrame &&
          (facts.tag === 'select' ||
            facts.tag === 'textarea' ||
            (facts.tag === 'input' && !NO_TEXT_ENTRY.test(facts.type)))),
      transaction: scans.some((scan) => scan.transaction),
      moneyTerms: scans.some((scan) => scan.moneyTerms),
      feeTerms: scans.some((scan) => scan.feeTerms),
      accountPage: hosted.scan?.signedIn === true && (accountPath(hosted.url) || hosted.scan.accountHeading),
      chatFrame: chain.some((candidate) => candidate.chatOwner === true || chatProvider(candidate.url)),
    };
    if (!region) return { facts: controlFacts };
    const checkoutFrames = [...frames.values()].map((candidate): CheckoutFrame => {
      const read = candidate.scan?.page;
      if (!candidate.scan || !read) throw new ControlFactsUnavailableError();
      return { url: candidate.url, top: !candidate.parentId, signedIn: candidate.scan.signedIn, ...read };
    });
    return { facts: controlFacts, checkout: { region, frameUrl: hosted.url, frames: checkoutFrames } };
  } catch (_error) {
    // Any read that cannot complete leaves the control unknown, never guessed.
    throw new ControlFactsUnavailableError();
  } finally {
    await Promise.all(
      [...sessions.values()].map(async (session) => {
        await session.send('Runtime.releaseObjectGroup', { objectGroup }).catch(() => undefined);
        await session.detach().catch(() => undefined);
      }),
    );
  }
}
