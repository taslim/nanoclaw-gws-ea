/**
 * The consent engine: the host makes every checkbox, switch, radio and select choice in a form before any
 * submission it performs or lets run, and the principal approves the exceptions.
 *
 * An isolated world lists every choice in the target form, or in a formless control's region (the region the
 * classifier reads), with its wording, state and links. The engine reads each wording for its meaning: a box that
 * only accepts the site's own terms is ticked, whatever its `required` attribute says; marketing, newsletters,
 * partner sharing, SMS and offers end opted out, inverted wording included; paid extras and donations are
 * unticked; and an agreement beyond the site's terms (another party's terms, named or linked, a waiver, an
 * attestation, a fee acknowledgement, a box bundling the terms with anything, a double negative, or an opt-in the
 * site requires) stops with `consent_required` unless the principal approved that exact wording on that site
 * before. Functional choices stay the agent's. The host acts with real clicks on the box or its label, then reads
 * again after the page settles, so the check before the press is what the page holds then: an opt-out the site
 * undoes stops, and an extra it keeps makes the press a purchase.
 *
 * Inside a purchase the agreements go on the purchase card instead, and an extra the site keeps selected
 * joins the facts the card shows as a charge.
 */
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

import type { ElementHandle, Frame, Page } from 'playwright-core';
import { getDomain, getDomainWithoutSuffix } from 'tldts';

import { getDb } from '../../db/connection.js';
import type { DbDriver } from '../../db/driver.js';
import { untrusted } from '../gws-ea-inbox/untrusted.js';
import { EXACT_NODE_HANDOFF_SOURCE, isolationSelector } from './authentication-submit.js';
import {
  CHOICE_SOURCE,
  COOKIE_PREFERENCE_DIALOG_SOURCE,
  COOKIE_PREFERENCE_SAFETY_SOURCE,
  ControlFactsUnavailableError,
  PAGE_VOCABULARY,
  WALK_NODE_SOURCE,
  frameGone,
  moneyTerms,
  record,
  type ToggledChoice,
} from './control-facts.js';
import {
  attachFrameTarget,
  bounded,
  frameTreeFrames,
  installReader,
  PROTOCOL_READ_TIMEOUT_MS,
  type IsolatedReader,
} from './page-targets.js';
import { pageTextHoldsPaymentSecret } from './page-privacy.js';

// ---------------------------------------------------------------- what a choice's wording means

export type ConsentLabelKind =
  'terms' | 'marketing' | 'opt_out' | 'add_on' | 'agreement' | 'bundled' | 'double_negative' | 'functional';

/** The site's own terms: what a delegated signup accepts with the account. */
const siteTerms =
  /\b(?:terms(?:\s+(?:of\s+(?:service|use)|(?:and|&)\s+conditions))?|user\s+agreement|privacy\s+(?:policy|notice|statement))\b/iu;
/** What never rides along with a site's terms. */
const notSiteTerms =
  /\b(?:marketing|newsletters?|news|offers?|promotions?|promotional|partners?|third[\s-]+part(?:y|ies)|shar(?:e|ing)|advertis\w*|sponsors?|surveys?|updates|e-?mails?|sms|texts?|pay(?:ment|ments|ing)?|billing|billed|charges?|fees?|prices?|pricing|purchases?|orders?|sales?|trials?|subscri\w*|renew\w*|recurring|memberships?|plans?|cards?|credit|refunds?)\b|[$€£¥]/iu;

/** The documents a terms box may name, each read for whose it is. */
const termsDocuments =
  /\b(?:terms(?:\s+of\s+(?:service|use))?|conditions(?:\s+of\s+use)?|agreements?|polic(?:y|ies)|notices?|statements?)\b/giu;

/**
 * The words around a document a terms box names that say whose it is. A name is a capitalized word that is neither
 * one every sentence has nor one describing the document. Vocabulary is data: widen or narrow it here.
 */
const TERMS_OWNER_VOCABULARY = {
  /** A possessive, kept apart from the contractions that look like one. */
  possessive: /^(.+?)(?:'s|')$/u,
  contraction: /^(?:it|that|there|here|what|who|where|he|she|let)$/iu,
  /** The site naming itself: "our terms", "of your service". */
  selfPronoun: /^(?:our|your)$/iu,
  /** The site naming itself: "the site's terms", "the terms of the Company". */
  selfNoun: /^(?:site|website|store|shop|app|service|platform|company)$/iu,
  /** Another party named only by a pronoun. */
  otherPronoun: /^(?:their|its|his|her)$/iu,
  /** What follows "of" before whose document it is: "the terms of the …". */
  determiner: /^(?:the|this|these)$/iu,
  /** A word of a name: capitalized, or a brand's inner capital ("eBay"). */
  name: /^[\p{Lu}\p{N}]|^\p{Ll}+\p{Lu}/u,
  /** Capitalized words that are not names: what a sentence says around one. */
  notName:
    /^(?:the|a|an|this|these|that|those|our|your|my|i|we|you|to|and|or|of|with|by|for|in|on|at|from|as|under|per|all|any|both|each|every|please|yes|agree[ds]?|accept(?:s|ed)?|acknowledge[sd]?|consent|read|have|has|understood|understand|review(?:ed)?|confirm|view|see|open)$/iu,
  /** Capitalized words that describe a document, not whose it is. */
  descriptor:
    /^(?:general|standard|full|updated|current|latest|new|revised|applicable|following|relevant|complete|additional|supplemental|important|acceptable|end|website|web|site|online|services?|customers?|users?|members?|bookings?|reservations?|account|legal|platform|app|store|shop|community|global|master|basic|main|tickets?|events?|guests?|rental|hire|delivery|shipping|returns?|use|sale|carriage|business|entry|access|admission|participation|stay|licen[cs]es?|conditions|agreement|policy|privacy|cookies?|data)$/iu,
  /** What joins the words of one name. */
  joiner: /^[&+]$/u,
  /** A company's legal form after its name. */
  legalForm: /^(?:inc|llc|ltd|limited|corp|corporation|co|company|gmbh|plc|ag|sa|ab|bv|nv|pty|llp|lp)$/iu,
  /** Punctuation that ends a clause, which a name never crosses. */
  clauseEnd: /[,;:!?]/u,
} as const satisfies Record<string, RegExp>;

// Vocabulary is data: widen or narrow it here, never by changing the order the engine decides in.
const CONSENT_VOCABULARY = {
  marketing:
    /\b(?:marketing|newsletters?|offers?|promotions?|promotional|promos?|deals|(?:receive|send(?:\s+me)?|e-?mail(?:\s+me)?|text(?:\s+me)?|exclusive|special|member|promotional|marketing)\s+(?:\w+\s+){0,2}(?:discounts?|coupons?)|(?:discounts?|coupons?)\s+(?:by|via)\s+(?:e-?mail|sms|text)|(?:receive|send(?:\s+me)?|e-?mail(?:\s+me)?|latest|product|company|brand|event)\s+news\b|\bnews\s+(?:and|&)\s+(?:offers?|updates?|promotions?|events?)|announcements?|(?:e-?mail|sms|text|product|occasional|weekly|monthly)\s+updates?|updates?\s+(?:from|about|on)|(?:keep\s+me|be\s+kept)\s+(?:informed|posted|updated|in\s+the\s+loop)|(?:share|sharing|disclose|sell|transfer)\b[^.;]{0,40}?\bpartners?|\bpartners?\s+(?:offers?|promotions?|marketing|e-?mails?|updates?|deals|ads|advertising)|(?:offers?|promotions?|marketing|e-?mails?|updates?|deals|communications?)\s+from\s+(?:our\s+|selected\s+|trusted\s+)?partners?|affiliates?|third[\s-]+part(?:y|ies)|sponsors?|advertis\w*|ads|(?:participate\s+in|receive|send(?:\s+me)?|invite\s+me\s+to|contact\s+me\s+for|e-?mail(?:\s+me)?(?:\s+about)?)\s+(?:\w+\s+){0,2}surveys?|sms|text\s+messages?|texts|whatsapp|push\s+notifications?|(?:e-?mail|text|call|contact|message)\s+me|be\s+contacted|hear\s+from|mailing\s+list|subscribe\s+to|sign\s+me\s+up)\b/iu,
  sharing:
    /\b(?:sell|shar(?:e|ing)|disclos(?:e|ing|ure)|transfer)\b[^.;]{0,40}?\b(?:data|information|info|details)\b|\bdata\s+(?:sharing|sales?)\b/iu,
  /** A paid extra or a donation. */
  addOn:
    /\b(?:donat(?:e|es|ion|ions)|charit(?:y|ies|able)|round(?:ing)?\s+up|tip|gratuity|insurance|insure|protection\s+plan|(?:ticket|order|purchase|trip|travel|flight|event|shipping|delivery|package|damage|buyer)\s+protection|protect\s+(?:this|my|your)\s+(?:(?:\w+\s+){0,2})?(?:order|purchase|trip|booking|tickets?|flight|stay|event)|warrant(?:y|ies)|gift\s+wrap(?:ping)?|carbon\s+(?:offset|neutral)|add-?on|extended\s+(?:warranty|protection|coverage))\b/iu,
  /** Add-on action verbs paired with a price on a standalone box. */
  addOnVerb: /\b(?:add|include|upgrade|protect|insure|donate|tip|wrap)\b/iu,
  /** Faceted search-filter price ranges outside a transaction region. */
  priceFilter:
    /\b(?:from|under|over|below|above|up\s+to|starting\s+(?:at|from))\s+(?:[$€£¥₹₩]\s?\d|\d[\d,.]*\s?(?:[€£¥]|usd|eur|gbp|cad|aud))|(?:[$€£¥₹₩]\s?\d[\d,.]*)\s*(?:[-–—]|to)\s*(?:[$€£¥₹₩]?\s?\d[\d,.]*|\+)|(?:[$€£¥₹₩]\s?\d[\d,.]*\+)/iu,
  /** Only a donation or a tip is an extra in a group of options; a priced option is what is bought. */
  donation: /\b(?:donat(?:e|es|ion|ions)|charit(?:y|ies|able)|round(?:ing)?\s+up|tip|gratuity)\b/iu,
  amount:
    /(?:[$€£¥₹₩]\s?\d(?:[\d,.]*\d)?|\d(?:[\d,.]*\d)?\s?(?:[€£¥]|\b(?:usd|eur|gbp|cad|aud|nzd|jpy|chf|inr|mxn|sgd|hkd)\b))/iu,
  waiver:
    /\b(?:waivers?|waive[sd]?|hold\s+harmless|indemnif\w*|releases?\s+(?:\w+\s+){0,4}?(?:from|of)\s+(?:all\s+|any\s+)?(?:liability|claims)|assum(?:e|es|ption\s+of)\s+(?:all\s+|the\s+)?risks?|liability|arbitration|class\s+action)\b/iu,
  /** Explicit clause or first-person legal attestation. */
  explicitAttestation:
    /\b(?:i\s+am\s+(?:at\s+least\s+|over\s+|older\s+than\s+)?\d{2}|i'm\s+(?:at\s+least\s+|over\s+)?\d{2}|(?:legal|drinking|minimum)\s+age|of\s+(?:legal\s+)?age|(?:(?:i|we)\s+(?:hereby\s+)?)?(?:certify|attest|declare|affirm|swear)\s+(?:that|to|under|i|we|my|the|this|all)\b|(?:i|we)\s+(?:hereby\s+)?(?:certify|attest|declare|affirm|swear)\b|confirm\s+(?:that\s+)?(?:i|we|the|this|my|all)\b|under\s+penalty|true\s+and\s+(?:accurate|correct|complete)|eligib(?:le|ility))/iu,
  /** Standalone age-gate threshold ("21+", "over 18", "18 years old"), excluded only for multi-option select age bands. */
  bareAge: /(?:at\s+least|over|aged?)\s+\d{2}\b|\d{2}\s*(?:\+|years?\s+(?:old|of\s+age)|or\s+(?:older|over))/iu,
  acknowledges:
    /\b(?:acknowledge[sd]?|understand|accepts?|(?:\b(?:i|we|you|have|has|(?:read|understood|reviewed)\s+and)\s+)accepted|agree[sd]?|consent|authori[sz]e)\b/iu,
  fee: /\b(?:fees?|charges?|charged|penalt(?:y|ies)|deposits?|non-?refundable|no-?shows?|cancell?ation|refunds?|surcharges?|pre-?authori[sz]ation)\b/iu,
  consents:
    /\b(?:agree[sd]?|consent(?:s|ed)?|accepts?|(?:\b(?:i|we|you|have|has|(?:read|understood|reviewed)\s+and)\s+)accepted|acknowledge[sd]?|authori[sz]e[sd]?)\b/iu,
  /** Words that say the opposite of what follows them; two make a double negative. */
  negation:
    /\b(?:do\s+not|does\s+not|did\s+not|would\s+not|rather\s+not|prefer\s+not|[a-z]+n't|not|never|no|none|opt[\s-]?out|unsubscribe|un-?(?:tick|check|select)|deselect|decline|refuse|stop|exclude|miss(?:ing)?|lose|losing)\b/giu,
  /** Reassurance about later choices, which says nothing about this box. */
  reassurance:
    /\bno\s+spam\b[^.;,)]*|\byou\s+(?:can|may)\s+(?:always\s+)?(?:unsubscribe|opt[\s-]?out|change\s+your\s+mind)\b[^.;)]*|\b(?:unsubscribe|opt[\s-]?out)\s+(?:at\s+)?any\s*time\b|\bwe(?:\s+will|'ll)?\s+never\s+(?:share|sell|spam|rent|pass)\b[^.;)]*|\bwe\s+won't\s+(?:share|sell|spam|rent|pass)\b[^.;)]*|\(optional\)/giu,
  /** A billing address is where a card is billed, never a charge. */
  billingDetails: /\bbilling\s+(?:address|details|info(?:rmation)?|name|phone|zip|post(?:al\s+)?code)\b/giu,
  /** A radio option or select option that declines. */
  declines:
    /^(?:no\b|none\b|nope\b|not\s+now\b|not\s+interested\b|never\b|decline\b|opt[\s-]?out\b|unsubscribe\b|continue\s+without\b|without\b|skip\b|prefer\s+not\s+to\b|i(?:'ll|\s+will)\s+(?:pass|risk)\b|i\s+(?:do\s+not|don't)\b|do\s+not\b|don't\b|\$?0(?:[.,]00)?$)/iu,
  /** Genuinely inverted wording on an option ("No, do not opt out", "I don't want to miss out") that cannot auto-decline. */
  invertedDecline:
    /\b(?:do\s+not|does\s+not|did\s+not|would\s+not|rather\s+not|prefer\s+not|[a-z]+n't|not|never)\s+(?:(?:want|wish|like)\s+to\s+)?(?:opt[\s-]?out|unsubscribe|decline|refuse|exclude|un-?(?:tick|check|select)|deselect|miss(?:\s+out)?|not\b)|\bun-?(?:tick|check|select)\b[^.;]{0,40}?\b(?:do\s+not|don't|not|never)\b/iu,
  /** A radio option or select option that agrees. */
  affirms: /^(?:yes\b|yep\b|sure\b|ok(?:ay)?\b|i\s+(?:do|agree|accept|consent|confirm)\b|agree\b|accept\b|confirm\b)/iu,
  /** Essential / strictly-necessary toggle wording inside a cookie-preference dialog. */
  essentialCookie: /\b(?:strictly\s+)?(?:necessary|essential|required)\b/iu,
} as const satisfies Record<string, RegExp>;

/** Wording as the engine keys it: compatibility forms and spacing normalized, the words themselves unchanged. */
export function normalizeConsentWording(text: string): string {
  return text.normalize('NFKC').replace(/\s+/gu, ' ').trim();
}

/** The wording as the vocabulary reads it: one apostrophe, without reassurance about later choices. */
function readable(text: string): string {
  return normalizeConsentWording(text)
    .replace(/[‘’ʼ´`]/gu, "'")
    .replace(CONSENT_VOCABULARY.reassurance, ' ');
}

/** Whether a box accepts only the site's terms: marketing, data sharing and money keep their own authority. */
function termsConsentLabel(label: string): boolean {
  return siteTerms.test(label) && !notSiteTerms.test(label) && !moneyTerms.test(label);
}

/** The words of a stretch of wording, without the quotes, brackets and full stops around them. */
function wordsOf(text: string): string[] {
  return text
    .split(/\s+/u)
    .map((token) => token.replace(/^[("'“[]+|[)"”\].]+$/gu, ''))
    .filter(Boolean);
}

/**
 * Whose terms a wording names: a possessive just before a document it names ("Klarna's Terms", "the seller's
 * terms"), a name directly before it ("the PayPal User Agreement"), or a name after "of" ("the terms of Afterpay").
 * The site naming itself ("our terms", "the site's terms", "the terms of this site") names no one; another party
 * named only by a pronoun ("their terms") is ''.
 */
function termsOwners(words: string): string[] {
  const vocabulary = TERMS_OWNER_VOCABULARY;
  /** Whom a word names as owner ("Klarna" in "Klarna's"); none for a contraction or any other word. */
  const possessorOf = (token: string): string | undefined => {
    const possessor = vocabulary.possessive.exec(token)?.[1];
    return possessor !== undefined && !vocabulary.contraction.test(possessor) ? possessor : undefined;
  };
  /** The words of one name, read away from the document: capitalized words, joined by & or +. */
  const nameRun = (tokens: readonly string[]): string[] => {
    const run: string[] = [];
    for (const token of tokens) {
      const joins = vocabulary.joiner.test(token) && run.length > 0;
      if (!joins && (!vocabulary.name.test(token) || vocabulary.notName.test(token))) break;
      run.push(token);
    }
    while (run.length && vocabulary.joiner.test(run[run.length - 1])) run.pop();
    return run;
  };
  /** A run's name without the words describing the document, or none when nothing else is left. */
  const named = (run: readonly string[]): string | undefined => {
    const name = run.filter((token) => !vocabulary.descriptor.test(token));
    return name.some((token) => !vocabulary.joiner.test(token)) ? name.join(' ') : undefined;
  };
  const owners: string[] = [];
  for (const match of words.matchAll(termsDocuments)) {
    const back = wordsOf(words.slice(0, match.index).split(vocabulary.clauseEnd).at(-1) ?? '').reverse();
    const ahead = wordsOf(words.slice(match.index + match[0].length).split(vocabulary.clauseEnd)[0] ?? '');
    // A possessive or another's pronoun within three words before it, else a name directly before it.
    const near = back
      .slice(0, 3)
      .findIndex((token) => vocabulary.otherPronoun.test(token) || possessorOf(token) !== undefined);
    const possessor = near === -1 ? undefined : possessorOf(back[near]);
    if (near === -1) {
      const before = named(nameRun(back).reverse());
      if (before !== undefined) owners.push(before);
    } else if (possessor === undefined) owners.push('');
    else if (!vocabulary.selfNoun.test(possessor)) {
      const name = nameRun([possessor, ...back.slice(near + 1)]).reverse();
      owners.push(name.length ? name.join(' ') : possessor);
    }
    if (ahead[0]?.toLowerCase() !== 'of') continue;
    const after = vocabulary.determiner.test(ahead[1] ?? '') ? ahead.slice(2) : ahead.slice(1);
    if (vocabulary.otherPronoun.test(after[0] ?? '')) owners.push('');
    else if (!vocabulary.selfPronoun.test(after[0] ?? '') && !vocabulary.selfNoun.test(after[0] ?? '')) {
      const name = named(nameRun(after));
      if (name !== undefined) owners.push(name);
    }
  }
  return owners;
}

/** Whether a party a wording names is the site: its name, legal form aside, is the site's own name. */
function siteNamed(owner: string, site: string): boolean {
  const own = getDomainWithoutSuffix(site, { allowPrivateDomains: true });
  if (!own || !owner) return false;
  const { legalForm, joiner } = TERMS_OWNER_VOCABULARY;
  const squash = (text: string): string => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const words = owner.split(' ').map((token) => token.replace(/\.$/u, ''));
  const name = [...words];
  while (name.length > 1 && [legalForm, joiner].some((form) => form.test(name.at(-1) ?? ''))) name.pop();
  return [words, name]
    .flatMap((form) => [form.join(' '), form.join(' ').replace(/[&+]/gu, ' and ')])
    .some((form) => squash(form) === squash(own));
}

/** A registrable domain, as the principal sees a site; a host with none, such as an address, is itself. */
function registrableSite(hostname: string): string {
  return getDomain(hostname, { allowPrivateDomains: true }) ?? hostname;
}

/** The site a link leads to, or none for a link that leads to no site (a script or a mail address). */
function linkedSite(link: string): string | undefined {
  try {
    const url = new URL(link);
    return url.protocol === 'http:' || url.protocol === 'https:' ? registrableSite(url.hostname) : undefined;
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return undefined;
  }
}

/** Where a choice is read: the page's site, and the addresses its wording, question and description link to. */
export interface ConsentPlace {
  /** The site the page belongs to, whatever frame holds the choice. */
  readonly site: string;
  readonly links: readonly string[];
  /** Whether the choice sits inside a transaction/checkout region. */
  readonly inTransaction?: boolean;
}

/**
 * Whether terms are the site's own: every party the wording names is the site, and every link in the wording or
 * its description stays on the site. Read with no site, any named party is another's.
 */
function siteOwnTerms(words: string, place: ConsentPlace | undefined): boolean {
  const site = place?.site ?? '';
  return termsOwners(words).every((owner) => siteNamed(owner, site)) && !hasExternalLink(place);
}

function negations(label: string): number {
  return [...label.replace(/\bno[\s-]?shows?\b/giu, 'noshow').matchAll(CONSENT_VOCABULARY.negation)].length;
}

function hasExternalLink(place: ConsentPlace | undefined): boolean {
  const site = place?.site ?? '';
  return (place?.links ?? []).some((link) => {
    const linked = linkedSite(link);
    return linked !== undefined && linked !== site;
  });
}

function hasAttestation(words: string, allowBareAge: boolean): boolean {
  return (
    CONSENT_VOCABULARY.explicitAttestation.test(words) || (!allowBareAge && CONSENT_VOCABULARY.bareAge.test(words))
  );
}

function classifyLabel(words: string, place: ConsentPlace | undefined, allowBareAge: boolean): ConsentLabelKind {
  const vocabulary = CONSENT_VOCABULARY;
  const terms = siteTerms.test(words);
  const marketing = vocabulary.marketing.test(words) || vocabulary.sharing.test(words);
  const priced = vocabulary.amount.test(words);
  const binding =
    vocabulary.waiver.test(words) ||
    hasAttestation(words, allowBareAge) ||
    (vocabulary.acknowledges.test(words) && (vocabulary.fee.test(words) || priced));
  const priceFilter =
    place?.inTransaction !== true &&
    vocabulary.priceFilter.test(words) &&
    !vocabulary.addOn.test(words) &&
    !vocabulary.addOnVerb.test(words);
  const money =
    vocabulary.addOn.test(words) ||
    (!priceFilter && (priced || (!marketing && moneyTerms.test(words.replace(vocabulary.billingDetails, ' ')))));
  const consenting = vocabulary.consents.test(words);
  if (!terms && !marketing && !money && !binding && !consenting) return 'functional';
  const negated = negations(words);
  if (negated >= 2 || (terms && negated > 0) || (money && !binding && negated > 0)) return 'double_negative';
  if (terms) {
    if (binding || marketing || money || !termsConsentLabel(words)) return 'bundled';
    return siteOwnTerms(words, place) ? 'terms' : 'agreement';
  }
  if (binding) return 'agreement';
  if (money) return 'add_on';
  if (marketing) return negated ? 'opt_out' : 'marketing';
  return 'agreement';
}

const ZERO_AMOUNT =
  /^(?:[$€£¥₹₩]\s?0+(?:[.,]0+)*|0+(?:[.,]0+)*\s?(?:[€£¥]|usd|eur|gbp|cad|aud|nzd|jpy|chf|inr|mxn|sgd|hkd))$/iu;
const LEADING_DECLINE_PREFIX = /^(?:no(?:\s+thanks?|\s+thank\s+you)?|nope)[\s,;:—–-]*/iu;
const LEADING_CLAUSE_NEGATION =
  /^(?:(?:i\s+)?(?:do\s+not|does\s+not|did\s+not|don't|won't|would\s+not|rather\s+not|prefer\s+not)|continue\s+without|without|not|never|skip|decline|refuse|no)\b/iu;
const PAID_ALTERNATIVE_CLAUSE =
  /\b(?:add(?:ing)?|includ(?:e|ing)|upgrad(?:e|ing)|donat(?:e|ing)|tip(?:ping)?|buy(?:ing)?|choos(?:e|ing)|select(?:ing)?|pick(?:ing)?|switch(?:ing)?\s+to|pay(?:ing)?|wrap(?:ping)?|instead|just|only)\b|\bfor\s+(?:[$€£¥₹₩]\s?\d|\d)/iu;
const AGE_BAND_OPTION =
  /(?:^|\b)(?:adult|senior|child(?:ren)?|infant|baby|toddler|youth|teen(?:ager)?|young\s+adult)\b|\b\d{1,3}\s*(?:[-–—]|to)\s*\d{1,3}\b|\b\d{1,3}\s*\+(?!\w)|\b(?:under|over|below|above|at\s+least|aged?)\s+\d{1,3}\b|\b\d{1,3}\s*(?:years?|yrs?|months?|mos?)\b|^\d{1,3}$/iu;

function hasNonZeroAmount(text: string): boolean {
  const matches = text.match(new RegExp(CONSENT_VOCABULARY.amount.source, 'giu')) ?? [];
  return matches.some((match) => !ZERO_AMOUNT.test(match.trim()));
}

function hasPaidContent(words: string, place: ConsentPlace | undefined): boolean {
  const vocabulary = CONSENT_VOCABULARY;
  if (vocabulary.addOn.test(words)) return true;
  const priceFilter =
    place?.inTransaction !== true && vocabulary.priceFilter.test(words) && !vocabulary.addOnVerb.test(words);
  if (priceFilter) return false;
  return hasNonZeroAmount(words) && (!vocabulary.fee.test(words) || vocabulary.addOnVerb.test(words));
}

function isAgeBandOption(words: string): boolean {
  if (!words) return false;
  if (
    CONSENT_VOCABULARY.declines.test(words) ||
    CONSENT_VOCABULARY.explicitAttestation.test(words) ||
    negations(words) > 0
  ) {
    return false;
  }
  return AGE_BAND_OPTION.test(words) || CONSENT_VOCABULARY.bareAge.test(words);
}

function distinctAgeBandCount(labels: readonly string[]): number {
  const bands = new Set<string>();
  for (const label of labels) {
    const words = readable(label);
    if (isAgeBandOption(words)) bands.add(words.toLowerCase());
  }
  return bands.size;
}

function hasPaidAlternative(words: string): boolean {
  if (!hasNonZeroAmount(words)) return false;
  const remainder = words.replace(LEADING_DECLINE_PREFIX, '').trim();
  for (const clause of remainder.split(/[;—–-]+|\.(?!\d)|,\s+/u)) {
    const trimmed = clause.trim();
    if (!trimmed || !hasNonZeroAmount(trimmed)) continue;
    if (LEADING_CLAUSE_NEGATION.test(trimmed)) continue;
    if (CONSENT_VOCABULARY.addOn.test(trimmed) || PAID_ALTERNATIVE_CLAUSE.test(trimmed)) return true;
  }
  return false;
}

function isCleanOptionDecline(
  words: string,
  place: ConsentPlace | undefined,
  preclassified?: ConsentLabelKind,
): boolean {
  const vocabulary = CONSENT_VOCABULARY;
  const startsDecline = vocabulary.declines.test(words);
  const invertedOptOut = !startsDecline && (preclassified ?? classifyLabel(words, place, false)) === 'opt_out';
  if (!startsDecline && !invertedOptOut) return false;
  if (vocabulary.invertedDecline.test(words)) return false;
  if (vocabulary.waiver.test(words)) return false;
  if (hasAttestation(words, false)) return false;
  if (vocabulary.acknowledges.test(words) && vocabulary.fee.test(words)) return false;
  if (hasPaidAlternative(words)) return false;
  if (siteTerms.test(words) || hasExternalLink(place)) return false;
  return true;
}

/**
 * What a box's wording asks, read for its meaning. The order decides the most binding reading first:
 * a double negative or a box bundling the site's terms with anything else cannot be read safely, an agreement
 * outranks an extra, an extra outranks marketing, and a box with no consent vocabulary is functional. Terms
 * that name or link to another party than the site the page belongs to are an agreement.
 */
export function classifyConsentLabel(label: string, place?: ConsentPlace): ConsentLabelKind {
  return classifyLabel(readable(label), place, false);
}

interface GroupAnalysis {
  readonly kind: ConsentLabelKind;
  readonly asked: ConsentLabelKind;
  readonly optionKinds: readonly ConsentLabelKind[];
  readonly cleanDeclines: readonly boolean[];
  readonly hasAddOn: boolean;
  readonly questionHasPaidContent: boolean;
  readonly optionHasPaidContent: readonly boolean[];
  readonly optionalBundled: boolean;
}

const GROUP_KIND_ORDER: readonly ConsentLabelKind[] = [
  'double_negative',
  'bundled',
  'agreement',
  'terms',
  'marketing',
  'opt_out',
  'add_on',
];

function analyzeGroup(
  question: string,
  options: readonly string[],
  controlKind: 'radio' | 'select',
  place?: ConsentPlace,
  optionPlaces?: readonly ConsentPlace[],
  declineOptionPlaces?: readonly ConsentPlace[],
  selectableOptionLabels?: readonly string[],
  optionDisabled?: readonly boolean[],
): GroupAnalysis {
  const questionWords = readable(question);
  const asked = classifyLabel(questionWords, place, false);
  const allowBareAge =
    controlKind === 'select' && asked === 'functional' && distinctAgeBandCount(selectableOptionLabels ?? options) >= 2;
  const normalizedOptions = options.map((option) => readable(option));
  const preclassified: Array<ConsentLabelKind | undefined> = normalizedOptions.map((words, index) => {
    if (CONSENT_VOCABULARY.declines.test(words)) return undefined;
    return classifyLabel(words, optionPlaces?.[index] ?? place, allowBareAge);
  });
  const cleanDeclines = normalizedOptions.map((words, index) =>
    isCleanOptionDecline(words, declineOptionPlaces?.[index] ?? optionPlaces?.[index] ?? place, preclassified[index]),
  );
  const hasAddOn =
    CONSENT_VOCABULARY.addOn.test(questionWords) ||
    normalizedOptions.some((words, index) => !cleanDeclines[index] && CONSENT_VOCABULARY.addOn.test(words));
  const questionHasPaidContent = hasPaidContent(questionWords, place);
  const optionHasPaidContent = normalizedOptions.map(
    (words, index) => !cleanDeclines[index] && hasPaidContent(words, optionPlaces?.[index] ?? place),
  );
  const optionKinds = normalizedOptions.map((words, index): ConsentLabelKind => {
    if (cleanDeclines[index]) return 'functional';
    if (CONSENT_VOCABULARY.invertedDecline.test(words)) return 'double_negative';
    const raw = preclassified[index] ?? classifyLabel(words, optionPlaces?.[index] ?? place, allowBareAge);
    return raw === 'add_on' && !hasAddOn ? 'functional' : raw;
  });
  const questionKind: ConsentLabelKind = asked === 'add_on' && !hasAddOn ? 'functional' : asked;
  const allKinds = [questionKind, ...optionKinds];
  const kind = GROUP_KIND_ORDER.find((candidate) => allKinds.includes(candidate)) ?? 'functional';
  const enabledDeclineCount = cleanDeclines.filter((clean, index) => clean && optionDisabled?.[index] !== true).length;
  const totalDeclineCount = cleanDeclines.filter(Boolean).length;
  const declineCount = enabledDeclineCount > 0 ? enabledDeclineCount : totalDeclineCount;
  const mandatoryQuestion = asked === 'agreement' || asked === 'bundled' || asked === 'double_negative';
  const optionalBundled =
    kind === 'bundled' &&
    !mandatoryQuestion &&
    declineCount === 1 &&
    !optionKinds.some((optionKind) => optionKind === 'agreement' || optionKind === 'double_negative') &&
    (hasAddOn ||
      normalizedOptions.some(
        (words, index) =>
          !cleanDeclines[index] && (CONSENT_VOCABULARY.marketing.test(words) || CONSENT_VOCABULARY.sharing.test(words)),
      ));
  return {
    kind,
    asked,
    optionKinds,
    cleanDeclines,
    hasAddOn,
    questionHasPaidContent,
    optionHasPaidContent,
    optionalBundled,
  };
}

function classifyGroup(
  question: string,
  options: readonly string[],
  controlKind: 'radio' | 'select' = 'radio',
  place?: ConsentPlace,
  selectableOptionLabels?: readonly string[],
): ConsentLabelKind {
  return analyzeGroup(question, options, controlKind, place, undefined, undefined, selectableOptionLabels).kind;
}

/** Whether a click on this choice is the consent engine's to make: any choice but a functional one. */
export function consentClassChoice(choice: ToggledChoice, options?: { readonly inTransaction?: boolean }): boolean {
  const place: ConsentPlace | undefined = options?.inTransaction
    ? { site: '', links: [], inTransaction: true }
    : undefined;
  switch (choice.kind) {
    case 'checkbox':
    case 'switch': {
      const labelKind = classifyConsentLabel(choice.label, place);
      if (choice.cookiePreference === true && choice.checked === true && labelKind === 'marketing') return false;
      return labelKind !== 'functional';
    }
    case 'radio':
      return (
        classifyGroup(choice.group ?? '', choice.options?.length ? choice.options : [choice.label], 'radio', place) !==
        'functional'
      );
    case 'select':
      return (
        classifyGroup(choice.label, choice.options ?? [], 'select', place, choice.selectableOptions) !== 'functional'
      );
  }
}

// ---------------------------------------------------------------- what the engine decides for a form

export interface ConsentOption {
  readonly label: string;
  readonly selected: boolean;
  readonly disabled?: boolean;
  readonly placeholder?: boolean;
}
/** One choice in the form, as the isolated world reads it. */
export interface ConsentChoice {
  readonly id: number;
  readonly kind: ToggledChoice['kind'];
  /** A box's or switch's wording, a radio option's, or a select's question. */
  readonly label: string;
  /** A radio option's question. */
  readonly group?: string;
  /** The radio group the option answers with its siblings. */
  readonly name?: string;
  /** The addresses its wording, question and description link to. */
  readonly links: readonly string[];
  /** For radio options, links from the option's own wording and aria-describedby only (excluding fieldset legend). */
  readonly ownLinks?: readonly string[];
  readonly checked: boolean;
  readonly required: boolean;
  readonly disabled: boolean;
  /** True only inside a visible, non-transactional cookie-preference dialog. */
  readonly cookiePreference?: boolean;
  readonly options?: readonly ConsentOption[];
}
/** A choice to set: a box, switch or radio option to this state, or a select to this option. */
export type ConsentSetting =
  { readonly id: number; readonly checked: boolean } | { readonly id: number; readonly option: number };
/** Wording only the principal can agree to, and the choice that agreeing ticks. */
export interface ConsentItem {
  readonly id: number;
  readonly wording: string;
  readonly kind: ConsentLabelKind;
}
/** `unreadable_control`: wording holding a card number or token the host put on the page, never recorded or carried. */
export type ConsentUnsettledCause = 'target_disabled' | 'actionability_timeout' | 'unreadable_control';
export type ConsentDecision =
  | {
      readonly status: 'ready';
      readonly set: ConsentSetting[];
      /** Inside a purchase: every agreement the submission carries, approved or awaiting the card. */
      readonly agreements: string[];
      /** Inside a purchase: the paid extras the submission carries. */
      readonly addOns: string[];
    }
  | { readonly status: 'consent_required'; readonly items: ConsentItem[] }
  | { readonly status: 'add_on'; readonly addOns: string[] }
  | { readonly status: 'unsettled'; readonly cause: ConsentUnsettledCause };
export interface ConsentContext {
  /** The wordings the principal agreed to on this site and frame origin. */
  readonly granted: ReadonlySet<string>;
  /**
   * The site the page belongs to, its top document's registrable domain: the only party whose own terms a box may
   * accept, even inside another party's frame.
   */
  readonly site: string;
  readonly purchase: boolean;
  /**
   * Inside a purchase whose approval is not the host's own card: wording the principal has not agreed to stops for
   * a consent request rather than joining a card.
   */
  readonly agreementsStop?: boolean;
  /** True when the control's form/region is a transaction surface (always true when `purchase` is true). */
  readonly inTransaction?: boolean;
  /** Choices the host already set that did not hold. */
  readonly kept?: ReadonlySet<number>;
}

/** The one option a test picks out, or undefined when none or several do. */
function single(
  options: readonly ConsentOption[],
  test: (option: ConsentOption, index: number) => boolean,
): number | undefined {
  const matching = options.flatMap((option, index) => (test(option, index) ? [index] : []));
  return matching.length === 1 ? matching[0] : undefined;
}
function singleEligible(
  options: readonly ConsentOption[],
  test: (option: ConsentOption, index: number) => boolean,
): number | undefined {
  const enabled = options.flatMap((option, index) => (option.disabled !== true && test(option, index) ? [index] : []));
  if (enabled.length === 1) return enabled[0];
  if (enabled.length > 1) return undefined;
  return single(options, test);
}
const affirms = (option: ConsentOption): boolean => CONSENT_VOCABULARY.affirms.test(readable(option.label));

/**
 * Inside a verified cookie-preference dialog, skip consent stops only for:
 * (a) disabled essential/strictly-necessary cookie toggles lacking waiver, attestation, fee, add-on or non-cookie third-party terms;
 * (b) optional already-unchecked non-opt-out toggles even when linked to external CMP/vendor privacy policies.
 */
function skipCookiePreferenceChoice(choice: ConsentChoice, kind: ConsentLabelKind, site: string): boolean {
  if (choice.cookiePreference !== true) return false;
  const words = readable(choice.label);
  const vocabulary = CONSENT_VOCABULARY;
  const dangerous =
    vocabulary.waiver.test(words) ||
    hasAttestation(words, false) ||
    (vocabulary.acknowledges.test(words) && vocabulary.fee.test(words)) ||
    vocabulary.addOn.test(words) ||
    vocabulary.amount.test(words);
  if (dangerous) return false;
  if (choice.disabled && vocabulary.essentialCookie.test(words)) {
    const nonCookieTerms = siteTerms.test(words) && !termsOwners(words).every((owner) => siteNamed(owner, site));
    if (!nonCookieTerms) return true;
  }
  if (!choice.required && !choice.checked && kind !== 'opt_out' && kind !== 'double_negative' && negations(words) === 0)
    return true;
  return false;
}

export function decideConsent(choices: readonly ConsentChoice[], context: ConsentContext): ConsentDecision {
  const set: ConsentSetting[] = [];
  const items: ConsentItem[] = [];
  const agreements: string[] = [];
  const addOns: string[] = [];
  let unsettled: ConsentUnsettledCause | undefined;
  const held = (id: number, disabled: boolean): boolean => disabled || context.kept?.has(id) === true;
  /** Wording that needs the principal: a stop, or inside a purchase a line on the card unless agreements stop. */
  const ask = (item: ConsentItem): void => {
    if (context.purchase && !context.agreementsStop) agreements.push(item.wording);
    else items.push(item);
  };
  const agreed = (wording: string): void => {
    if (context.purchase) agreements.push(wording);
  };
  const { site } = context;
  const inTransaction = context.purchase || context.inTransaction === true;
  const txFlag = inTransaction ? { inTransaction: true as const } : {};
  const decidedGroups = new Set<string>();
  for (const choice of choices) {
    if (choice.kind === 'checkbox' || choice.kind === 'switch') {
      const kind = classifyConsentLabel(choice.label, { site, links: choice.links, ...txFlag });
      if (skipCookiePreferenceChoice(choice, kind, site)) continue;
      const wording = normalizeConsentWording(choice.label);
      const granted = context.granted.has(wording);
      let want: boolean;
      switch (kind) {
        case 'functional':
          continue;
        case 'terms':
        case 'opt_out':
          want = true;
          break;
        case 'add_on':
          want = choice.required;
          if (want) addOns.push(wording);
          break;
        case 'marketing':
          if (choice.required && !granted) {
            ask({ id: choice.id, wording, kind });
            continue;
          }
          want = granted;
          if (granted) agreed(wording);
          break;
        case 'agreement':
        case 'bundled':
        case 'double_negative': {
          const choiceHasPaidContent = hasPaidContent(readable(choice.label), { site, links: choice.links, ...txFlag });
          if (choiceHasPaidContent) {
            if (choice.checked) {
              addOns.push(wording);
              if (granted) agreed(wording);
              else ask({ id: choice.id, wording, kind });
            } else if (!granted) {
              ask({ id: choice.id, wording, kind });
            } else if (choice.required) {
              unsettled ??= choice.disabled ? 'target_disabled' : 'actionability_timeout';
            }
            continue;
          }
          if (!granted) {
            ask({ id: choice.id, wording, kind });
            continue;
          }
          want = true;
          agreed(wording);
          break;
        }
      }
      if (choice.checked === want) continue;
      if (!held(choice.id, choice.disabled)) set.push({ id: choice.id, checked: want });
      // A choice the host cannot set: an extra the site keeps is a charge, and an opt-in it keeps an agreement.
      else if (kind === 'add_on') addOns.push(wording);
      else if (kind === 'marketing' || kind === 'opt_out') ask({ id: choice.id, wording, kind });
      continue;
    }
    const group =
      choice.kind === 'radio'
        ? choices.filter(
            (other) => other.kind === 'radio' && (other.name ?? `#${other.id}`) === (choice.name ?? `#${choice.id}`),
          )
        : [choice];
    const key = choice.kind === 'radio' ? `radio:${choice.name ?? `#${choice.id}`}` : `select:${choice.id}`;
    if (decidedGroups.has(key)) continue;
    decidedGroups.add(key);
    const question = choice.kind === 'radio' ? (choice.group ?? '') : choice.label;
    const options: readonly ConsentOption[] =
      choice.kind === 'radio'
        ? group.map((option) => ({ label: option.label, selected: option.checked, disabled: option.disabled }))
        : (choice.options ?? []);
    const optionPlaces: readonly ConsentPlace[] =
      choice.kind === 'radio'
        ? group.map((option) => ({ site, links: option.links, ...txFlag }))
        : options.map(() => ({ site, links: choice.links, ...txFlag }));
    const declineOptionPlaces: readonly ConsentPlace[] =
      choice.kind === 'radio'
        ? group.map((option) => ({ site, links: option.ownLinks ?? option.links, ...txFlag }))
        : optionPlaces;
    const groupPlace: ConsentPlace = { site, links: group.flatMap((option) => option.links), ...txFlag };
    const selectableOptionLabels =
      choice.kind === 'select'
        ? options
            .filter((option) => option.disabled !== true && option.placeholder !== true)
            .map((option) => option.label)
        : undefined;
    const optionDisabled = options.map((option) => option.disabled === true);
    const analysis = analyzeGroup(
      question,
      options.map((option) => option.label),
      choice.kind,
      groupPlace,
      optionPlaces,
      declineOptionPlaces,
      selectableOptionLabels,
      optionDisabled,
    );
    const { kind } = analysis;
    if (kind === 'functional') continue;
    const affirming = singleEligible(options, affirms);
    const declining = singleEligible(options, (_option, index) => analysis.cleanDeclines[index]);
    const questionWording = normalizeConsentWording(question);
    const isBindingOptionKind = (optionKind: ConsentLabelKind): boolean =>
      optionKind === 'agreement' || optionKind === 'bundled' || optionKind === 'double_negative';
    const combineWording = (base: string, extra: string): string =>
      base && extra && extra !== base ? `${base}: ${extra}` : extra || base;
    const affirmingOptionKind = affirming !== undefined ? analysis.optionKinds[affirming] : undefined;
    const bindingOptionWordings = options
      .filter((_option, index) => isBindingOptionKind(analysis.optionKinds[index]))
      .map((option) => normalizeConsentWording(option.label))
      .filter(Boolean);
    const bindingContext =
      affirming !== undefined && affirmingOptionKind !== undefined && isBindingOptionKind(affirmingOptionKind)
        ? normalizeConsentWording(options[affirming].label)
        : bindingOptionWordings.join(' / ');
    const baseWording = questionWording || normalizeConsentWording(options[affirming ?? 0]?.label ?? '');
    const wording = bindingContext ? combineWording(questionWording, bindingContext) : baseWording;
    const selected = options.findIndex((option) => option.selected);
    const required = group.some((option) => option.required);
    const granted = context.granted.has(wording);
    const affirmingHasPaidContent =
      affirming !== undefined &&
      (affirmingOptionKind === 'add_on' || analysis.optionHasPaidContent[affirming] || analysis.questionHasPaidContent);
    const selectedHasPaidContent =
      selected !== -1 &&
      !analysis.cleanDeclines[selected] &&
      (analysis.optionKinds[selected] === 'add_on' ||
        analysis.optionHasPaidContent[selected] ||
        analysis.questionHasPaidContent);
    let target: number | undefined;
    if (kind === 'terms') {
      target = affirming;
    } else if (kind === 'marketing' || kind === 'opt_out' || kind === 'add_on' || analysis.optionalBundled) {
      const affirmWording =
        analysis.optionalBundled && affirming !== undefined
          ? combineWording(questionWording, normalizeConsentWording(options[affirming].label))
          : wording;
      const affirmGranted = analysis.optionalBundled ? context.granted.has(affirmWording) : granted;
      if (
        kind !== 'add_on' &&
        !analysis.hasAddOn &&
        !affirmingHasPaidContent &&
        affirmGranted &&
        affirming !== undefined
      ) {
        target = affirming;
        agreed(affirmWording);
      } else {
        const optOutAffirming = singleEligible(
          options,
          (option, index) =>
            affirms(option) &&
            !analysis.questionHasPaidContent &&
            !analysis.optionHasPaidContent[index] &&
            analysis.optionKinds[index] !== 'add_on' &&
            !isBindingOptionKind(analysis.optionKinds[index]),
        );
        // A question asked the other way round ("Do you NOT want offers?") opts out with its unpaid Yes.
        target = !analysis.optionalBundled && analysis.asked === 'opt_out' ? optOutAffirming : declining;
        if (target === undefined && selected !== -1) {
          if (selectedHasPaidContent || kind === 'add_on')
            addOns.push(normalizeConsentWording(options[selected].label));
          if (kind !== 'add_on') ask({ id: choice.id, wording, kind });
          continue;
        }
        if (target === undefined && required && kind !== 'add_on') {
          ask({ id: choice.id, wording, kind });
          continue;
        }
      }
    } else {
      if (selectedHasPaidContent) {
        addOns.push(normalizeConsentWording(options[selected].label) || wording);
      }
      if (!granted || affirming === undefined || affirmingHasPaidContent) {
        if (!granted || affirming === undefined) {
          ask({ id: choice.id, wording, kind });
        } else if (selectedHasPaidContent) {
          agreed(wording);
        } else if (required && (selected === -1 || options[selected]?.placeholder === true)) {
          const affirmingDisabled =
            choice.kind === 'radio'
              ? group[affirming].disabled
              : choice.disabled || options[affirming]?.disabled === true;
          unsettled ??= affirmingDisabled ? 'target_disabled' : 'actionability_timeout';
        }
        continue;
      }
      target = affirming;
      agreed(wording);
    }
    if (target === undefined || target === selected) continue;
    const id = choice.kind === 'radio' ? group[target].id : choice.id;
    const targetDisabled =
      choice.kind === 'radio' ? group[target].disabled : choice.disabled || options[target]?.disabled === true;
    if (!held(id, targetDisabled)) {
      set.push(choice.kind === 'radio' ? { id, checked: true } : { id, option: target });
    } else if (selected === -1) {
      unsettled ??= targetDisabled ? 'target_disabled' : 'actionability_timeout';
    } else {
      const selectedLabel = normalizeConsentWording(options[selected].label);
      const selectedKind = analysis.optionKinds[selected];
      const selectedHasAddOn =
        selectedHasPaidContent || (!analysis.cleanDeclines[selected] && hasNonZeroAmount(readable(selectedLabel)));
      if (selectedHasAddOn) addOns.push(selectedLabel || wording);
      if (
        analysis.optionalBundled ||
        selectedKind === 'bundled' ||
        selectedKind === 'agreement' ||
        selectedKind === 'double_negative'
      ) {
        const selectedWording = selectedLabel || wording;
        if (!context.granted.has(selectedWording)) {
          ask({
            id: choice.kind === 'radio' ? group[selected].id : choice.id,
            wording: selectedWording,
            kind: selectedKind === 'agreement' || selectedKind === 'double_negative' ? selectedKind : 'bundled',
          });
        }
      } else if (!selectedHasAddOn && kind !== 'terms') {
        ask({ id, wording, kind });
      }
    }
  }
  if (!context.purchase) {
    if (items.length) return { status: 'consent_required', items };
    if (unsettled) return { status: 'unsettled', cause: unsettled };
    if (addOns.length) return { status: 'add_on', addOns };
  } else {
    if (items.length) return { status: 'consent_required', items };
    if (unsettled) return { status: 'unsettled', cause: unsettled };
  }
  return { status: 'ready', set, agreements, addOns };
}

// ---------------------------------------------------------------- reading the form in an isolated world

const WORLD = 'gws-ea-consent';
const LIBRARY = '__gwsEaConsent';
/** How long the page has to undo a choice before the host reads it again. */
const SETTLE_MS = 200;
const PRESS_TIMEOUT_MS = 2_000;

/** The isolated-world half: plain JavaScript, its region rule a copy of the classifier's in control-facts. */
const librarySource = String.raw`(sources) => {
  ${CHOICE_SOURCE}
  ${COOKIE_PREFERENCE_DIALOG_SOURCE}
  ${EXACT_NODE_HANDOFF_SOURCE}
  const re = {};
  for (const key of Object.keys(sources)) re[key] = new RegExp(sources[key], 'iu');
  ${COOKIE_PREFERENCE_SAFETY_SOURCE}
  const getter = (type, name) => Object.getOwnPropertyDescriptor(type.prototype, name).get;
  const formElements = (form) => Array.from(getter(HTMLFormElement, 'elements').call(form));
  const associated = [HTMLButtonElement, HTMLInputElement, HTMLSelectElement, HTMLTextAreaElement, HTMLFieldSetElement,
    HTMLOutputElement, HTMLObjectElement];
  const formOf = (node) => {
    const type = associated.find((candidate) => node instanceof candidate);
    if (type) return getter(type, 'form').call(node);
    for (let current = node; current; current = choiceParent(current)) if (current instanceof HTMLFormElement) return current;
    return null;
  };
  const isField = (element) => element instanceof HTMLInputElement || element instanceof HTMLSelectElement ||
    element instanceof HTMLTextAreaElement;
  const editable = (element) => element instanceof HTMLElement && element.isContentEditable &&
    !(choiceParent(element) instanceof HTMLElement && choiceParent(element).isContentEditable);
  const BUTTON = 'button,input[type="submit" i],input[type="button" i],input[type="image" i],[role="button" i]';
  const pressable = (element) => element.matches(BUTTON) ||
    (element instanceof HTMLAnchorElement && (element.getAttribute('href') || '').trim().startsWith('#'));
  const dialogOf = (node) => {
    for (let current = node; current; current = choiceParent(current)) {
      const dialog = current instanceof HTMLDialogElement ? current.open : /^(?:alert)?dialog$/u.test(choiceRole(current));
      if (dialog && choiceShown(current)) return current;
    }
    return null;
  };
  // The classifier's region for a control: its form, or the nearest element grouping a formless control with
  // what it presses (a field for a button, a control to press for a field), bounded by an open dialog.
  const regionOf = (node) => {
    const form = formOf(node);
    if (form) return { form, root: form, members: [...new Set([...choiceDescendants(form), ...formElements(form)])] };
    const limit = dialogOf(node) || document.body || document.documentElement;
    const entry = isField(node) || editable(node);
    let region = limit;
    for (let current = choiceParent(node); current; current = choiceParent(current)) {
      if (choiceDescendants(current).some((element) => element !== node &&
        (entry ? pressable(element) : isField(element) || editable(element)))) {
        region = current;
        break;
      }
      if (current === limit) break;
    }
    const members = [region];
    const visit = (element) => {
      for (const child of choiceChildren(element))
        if (!(child instanceof HTMLFormElement)) {
          members.push(child);
          visit(child);
        }
    };
    visit(region);
    return { form: null, root: region, members };
  };
  // The exact-node handoff: each handed node, in the order the host handed it.
  const slots = new Map();
  const arm = (eventName) => {
    const accept = exactNodeFilter();
    const slot = { nodes: [], roots: exactNodeRoots() };
    slot.listener = (event) => {
      if (!accept(event)) return;
      slot.nodes.push(event.target);
    };
    for (const root of slot.roots) root.addEventListener(eventName, slot.listener, true);
    slots.set(eventName, slot);
    return true;
  };
  const disarm = (eventName) => {
    const slot = slots.get(eventName);
    if (slot) for (const root of slot.roots) root.removeEventListener(eventName, slot.listener, true);
    return slots.delete(eventName);
  };
  const received = (eventName) => (slots.has(eventName) ? slots.get(eventName).nodes.length : 0);
  let choices = [];
  // What narrows the host's search for a choice's handle; the handed node is checked here, never trusted by itself.
  const hint = (choice) => ({
    element: choice instanceof HTMLInputElement ? 'input' : choice instanceof HTMLSelectElement ? 'select' : 'role',
    id: choice.id || '',
    name: choice.getAttribute('name') || '',
    role: choiceRole(choice),
  });
  const read = (controlEvent) => {
    const control = slots.get(controlEvent);
    if (!control || control.nodes.length !== 1 || !control.nodes[0].isConnected) return null;
    const { form, root, members } = regionOf(control.nodes[0]);
    const dialog = dialogOf(control.nodes[0]);
    const inTransaction = Boolean(
      (root && cookieDialogGuards.isTransaction(root)) || (dialog && cookieDialogGuards.isTransaction(dialog)),
    );
    choices = members.filter((element) => choiceKind(element));
    const safeDialogCache = new Map();
    const isSafeCookieDialog = (dialogEl) => {
      if (!safeDialogCache.has(dialogEl))
        safeDialogCache.set(dialogEl, cookieDialogGuards.isSafeCookieDialog(dialogEl));
      return safeDialogCache.get(dialogEl);
    };
    const groupName = (choice) => {
      const group = choiceMembers(choice);
      return choice instanceof HTMLInputElement && choice.name ? 'name:' + choice.name : 'group:' + choices.indexOf(group[0]);
    };
    const targetChoice = toggledBy(control.nodes[0]);
    const targetChoiceId = targetChoice ? choices.indexOf(targetChoice) : -1;
    return {
      origin: location.origin,
      inTransaction,
      targetChoiceId,
      form: form ? { action: getter(HTMLFormElement, 'action').call(form), method: getter(HTMLFormElement, 'method').call(form) } : null,
      fields: (form ? formElements(form) : members.filter(isField)).map((field) => ({ name: field.name || '', type: field.type || '' })),
      choices: choices.map((choice, id) => {
        const kind = choiceKind(choice);
        const group = kind === 'radio' ? choiceMembers(choice) : [choice];
        return {
          id,
          kind,
          label: choiceLabel(choice),
          links: choiceLinks(choice),
          ...(kind === 'radio' ? { ownLinks: choiceOwnLinks(choice), group: choiceGroup(choice), name: groupName(choice) } : {}),
          ...(kind === 'select' ? { options: Array.from(choice.options, (option) => ({
            label: choiceSquash(option.label || option.text),
            selected: option.selected,
            disabled: option.matches(':disabled'),
            placeholder: option.value.trim() === '' })) } : {}),
          checked: choice instanceof HTMLInputElement ? choice.checked : kind !== 'select' && choice.getAttribute('aria-checked') === 'true',
          required: group.some((member) => member.required === true || member.getAttribute('aria-required') === 'true'),
          disabled: choice.matches(':disabled') || choice.getAttribute('aria-disabled') === 'true',
          ...(cookiePreferenceDialog(choice, isSafeCookieDialog) ? { cookiePreference: true } : {}),
          hint: hint(choice),
        };
      }),
    };
  };
  const targetPaths = (choiceId) => {
    const choice = choices[choiceId];
    if (!choice || !choice.isConnected) return [];
    const seen = new Set();
    const out = [];
    const add = (node, role) => {
      if (!node || !node.isConnected || seen.has(node)) return;
      seen.add(node);
      const steps = choicePathOf(node);
      if (steps) out.push({ role, steps });
    };
    add(choice, 'choice');
    const labels = choice.labels ? Array.from(choice.labels) : [];
    for (const label of labels) add(label, 'label');
    for (let current = choiceParent(choice); current; current = choiceParent(current)) {
      if (
        current instanceof HTMLFormElement ||
        current instanceof HTMLFieldSetElement ||
        current === document.body ||
        current === document.documentElement
      )
        break;
      if (toggledBy(current) === choice) add(current, 'wrapper');
    }
    return out;
  };
  // Which handed nodes are the choice, its labels, or its single-choice styled wrappers, in the order handed.
  const identify = (eventName, choiceId) => {
    const slot = slots.get(eventName);
    const choice = choices[choiceId];
    if (!slot || !choice) return null;
    const labels = choice.labels ? Array.from(choice.labels) : [];
    return slot.nodes.map((node) => {
      if (node === choice) return 'choice';
      if (labels.includes(node)) return 'label';
      if (
        node instanceof Element &&
        !(node instanceof HTMLFormElement) &&
        !(node instanceof HTMLFieldSetElement) &&
        node !== document.body &&
        node !== document.documentElement &&
        toggledBy(node) === choice
      )
        return 'wrapper';
      return 'other';
    });
  };
  const handedNode = (eventName, index) => {
    const slot = slots.get(eventName);
    const node = slot && slot.nodes[index];
    return node && node.isConnected ? node : null;
  };
  const hit = (x, y) => {
    let element = document.elementFromPoint(x, y);
    while (element && element.shadowRoot) {
      const inner = element.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === element) break;
      element = inner;
    }
    return element;
  };
  // Whether a handed node shows a box a press could land on.
  const shown = (eventName, index) => {
    const target = handedNode(eventName, index);
    if (!target || !choiceShown(target)) return false;
    const box = target.getBoundingClientRect();
    return box.width >= 1 && box.height >= 1;
  };
  // Where a press on the handed target lands on it and toggles exactly this choice, and nothing else that acts.
  const point = (eventName, index, choiceId) => {
    const choice = choices[choiceId];
    const target = handedNode(eventName, index);
    if (!choice || !target) return null;
    const box = target.getBoundingClientRect();
    if (box.width < 1 || box.height < 1) return null;
    const style = getComputedStyle(target);
    const pwBorderLeft = parseInt(style.borderLeftWidth || '', 10) || 0;
    const pwBorderTop = parseInt(style.borderTopWidth || '', 10) || 0;
    const borderLeft = parseFloat(style.borderLeftWidth || '') || 0;
    const borderTop = parseFloat(style.borderTopWidth || '') || 0;
    const borderRight = parseFloat(style.borderRightWidth || '') || 0;
    const borderBottom = parseFloat(style.borderBottomWidth || '') || 0;
    const padLeft = box.left + borderLeft;
    const padTop = box.top + borderTop;
    const padWidth = box.width - borderLeft - borderRight;
    const padHeight = box.height - borderTop - borderBottom;
    if (padWidth < 1 || padHeight < 1) return null;
    for (const [fx, fy] of [[0.5, 0.5], [0.1, 0.5], [0.9, 0.5], [0.5, 0.2], [0.5, 0.8], [0.03, 0.5]]) {
      const vx = padLeft + padWidth * fx;
      const vy = padTop + padHeight * fy;
      const landed = hit(vx, vy);
      if (!landed || !choiceWithin(target, landed) || toggledBy(landed) !== choice) continue;
      let acts = false;
      for (let current = landed; current && current !== target; current = choiceFlatParent(current))
        if (current !== choice && (choicePresses(current) || choiceKind(current))) acts = true;
      const x = vx - box.left - pwBorderLeft;
      const y = vy - box.top - pwBorderTop;
      if (!acts && x > 0 && x < padWidth && y > 0 && y < padHeight) return { x, y };
    }
    return null;
  };
  return { arm, disarm, received, read, targetPaths, identify, shown, point };
}`;

const consentSafetySources: Readonly<Record<string, string>> = Object.fromEntries(
  (
    [
      'total',
      'charge',
      'amount',
      'savedCard',
      'cardField',
      'cardEntry',
      'giftCard',
      'noTextEntry',
      'expressPay',
      'commitName',
      'bookingField',
      'accountField',
      'credentialAutocomplete',
    ] as const
  ).map((key) => [key, PAGE_VOCABULARY[key].source]),
);

const READER: IsolatedReader = {
  world: WORLD,
  global: LIBRARY,
  source: `(${librarySource})(${JSON.stringify(consentSafetySources)})`,
};

/** Narrows the host's search for a choice's handle; the isolated world still confirms each node it is handed. */
interface ChoiceHint {
  readonly element: 'input' | 'select' | 'role';
  readonly id: string;
  readonly name: string;
  readonly role: string;
}
interface ConsentRead {
  readonly origin: string;
  readonly inTransaction: boolean;
  readonly targetChoiceId: number;
  readonly form: { readonly action: string; readonly method: string } | null;
  readonly fields: ReadonlyArray<{ readonly name: string; readonly type: string }>;
  readonly choices: ReadonlyArray<ConsentChoice & { readonly hint: ChoiceHint }>;
}

const text = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);
const integer = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isInteger(value) ? value : undefined;
const KINDS: ReadonlySet<unknown> = new Set(['checkbox', 'switch', 'radio', 'select']);
const HINT_ELEMENTS: ReadonlySet<unknown> = new Set(['input', 'select', 'role']);

function parseHint(value: unknown): ChoiceHint | undefined {
  const hint = record(value);
  const id = text(hint?.id);
  const name = text(hint?.name);
  const role = text(hint?.role);
  if (!hint || !HINT_ELEMENTS.has(hint.element) || id === undefined || name === undefined || role === undefined)
    return undefined;
  return { element: hint.element as ChoiceHint['element'], id, name, role };
}

/** The read as the world returned it; anything malformed is no read at all. */
function parseRead(value: unknown): ConsentRead | undefined {
  const read = record(value);
  const origin = text(read?.origin);
  if (!read || !origin || !Array.isArray(read.fields) || !Array.isArray(read.choices)) return undefined;
  const form = read.form === null ? null : record(read.form);
  const action = text(form?.action);
  const method = text(form?.method);
  if (form !== null && (action === undefined || method === undefined)) return undefined;
  const fields = read.fields.map((raw) => {
    const field = record(raw);
    const name = text(field?.name);
    const type = text(field?.type);
    return name === undefined || type === undefined ? undefined : { name, type };
  });
  const choices = read.choices.map((raw) => {
    const choice = record(raw);
    const id = integer(choice?.id);
    const label = text(choice?.label);
    const links: unknown = choice?.links;
    const linkList = Array.isArray(links) ? links.map((link: unknown) => text(link)) : undefined;
    const hint = parseHint(choice?.hint);
    if (
      !choice ||
      id === undefined ||
      !KINDS.has(choice.kind) ||
      label === undefined ||
      !linkList ||
      linkList.some((link) => link === undefined) ||
      !hint ||
      typeof choice.checked !== 'boolean' ||
      typeof choice.required !== 'boolean' ||
      typeof choice.disabled !== 'boolean'
    )
      return undefined;
    const ownLinksRaw: unknown = choice.ownLinks;
    const ownLinkList = Array.isArray(ownLinksRaw) ? ownLinksRaw.map((link: unknown) => text(link)) : undefined;
    if (ownLinkList?.some((link) => link === undefined)) return undefined;
    const group = text(choice.group);
    const name = text(choice.name);
    const options = Array.isArray(choice.options)
      ? choice.options.map((rawOption) => {
          const option = record(rawOption);
          const optionLabel = text(option?.label);
          return optionLabel === undefined || typeof option?.selected !== 'boolean'
            ? undefined
            : {
                label: optionLabel,
                selected: option.selected,
                ...(typeof option.disabled === 'boolean' ? { disabled: option.disabled } : {}),
                ...(typeof option.placeholder === 'boolean' ? { placeholder: option.placeholder } : {}),
              };
        })
      : undefined;
    if (options?.some((option) => option === undefined)) return undefined;
    return {
      id,
      kind: choice.kind as ConsentChoice['kind'],
      label,
      links: linkList.filter((link) => link !== undefined),
      ...(ownLinkList ? { ownLinks: ownLinkList.filter((link) => link !== undefined) } : {}),
      ...(group !== undefined ? { group } : {}),
      ...(name !== undefined ? { name } : {}),
      checked: choice.checked,
      required: choice.required,
      disabled: choice.disabled,
      ...(typeof choice.cookiePreference === 'boolean' ? { cookiePreference: choice.cookiePreference } : {}),
      ...(options ? { options: options.filter((option) => option !== undefined) } : {}),
      hint,
    };
  });
  if (fields.some((field) => field === undefined) || choices.some((choice) => choice === undefined)) return undefined;
  return {
    origin,
    inTransaction: read.inTransaction === true,
    targetChoiceId: integer(read.targetChoiceId) ?? -1,
    form: form === null || action === undefined || method === undefined ? null : { action, method },
    fields: fields.filter((field) => field !== undefined),
    choices: choices.filter((choice) => choice !== undefined),
  };
}

/** One read of the form, and the isolated world it was read in, for setting its choices. */
interface ConsentRound {
  readonly read: ConsentRead;
  readonly frame: Frame;
  call(expression: string): Promise<unknown>;
  /** Hands the exact node into the world under `eventName`. */
  hand(element: ElementHandle, eventName: string): Promise<void>;
  close(): Promise<void>;
}

/**
 * Hands the control into a fresh isolated world of each frame its session hosts, keeps the one world that
 * received it, and reads the control's form there. Any part that cannot complete fails the read; nothing is
 * guessed.
 */
async function readRound(page: Page, control: ElementHandle): Promise<ConsentRound> {
  const selector = isolationSelector(page.context());
  const frame = await control.ownerFrame();
  if (!selector || !frame || frame.page() !== page) throw new ControlFactsUnavailableError();
  const name = await selector;
  // The CDP session of the frame's own target, or of the nearest ancestor an in-process frame shares.
  const attached = await attachFrameTarget(frame, PROTOCOL_READ_TIMEOUT_MS);
  if (!attached) throw new ControlFactsUnavailableError();
  const { session } = attached;
  const close = async (): Promise<void> => {
    await session.detach().catch(() => undefined);
  };
  try {
    const { frameTree } = await bounded(session.send('Page.getFrameTree'));
    const contexts: number[] = [];
    for (const { id } of frameTreeFrames(frameTree)) {
      try {
        const contextId = await installReader(session, id, READER);
        if (contextId === undefined) throw new ControlFactsUnavailableError();
        contexts.push(contextId);
      } catch (error) {
        if (!frameGone(error)) throw error;
      }
    }
    const callIn = async (contextId: number, expression: string): Promise<unknown> => {
      const answer = await bounded(
        session.send('Runtime.evaluate', {
          contextId,
          expression: `globalThis.${LIBRARY}.${expression}`,
          returnByValue: true,
        }),
      );
      if (answer.exceptionDetails) throw new ControlFactsUnavailableError();
      const value: unknown = answer.result.value;
      return value;
    };
    const hand = async (element: ElementHandle, eventName: string): Promise<void> => {
      const handed = await element.$(`${name}=${eventName}`);
      await handed?.dispose();
    };
    const controlEvent = `gws-ea-auth-${randomUUID()}`;
    for (const contextId of contexts) await callIn(contextId, `arm(${JSON.stringify(controlEvent)})`);
    await hand(control, controlEvent);
    const counts = await Promise.all(
      contexts.map((contextId) => callIn(contextId, `received(${JSON.stringify(controlEvent)})`)),
    );
    const holding = contexts.filter((_contextId, index) => counts[index] !== 0);
    if (holding.length !== 1 || counts[contexts.indexOf(holding[0])] !== 1) throw new ControlFactsUnavailableError();
    const [world] = holding;
    const read = parseRead(await callIn(world, `read(${JSON.stringify(controlEvent)})`));
    for (const contextId of contexts) await callIn(contextId, `disarm(${JSON.stringify(controlEvent)})`);
    if (!read) throw new ControlFactsUnavailableError();
    return { read, frame, call: (expression) => callIn(world, expression), hand, close };
  } catch (_error) {
    await close();
    // A form that cannot be read whole is never guessed at.
    throw new ControlFactsUnavailableError();
  }
}

/**
 * Handles for one choice, its labels, and its styled single-choice wrappers, walked from isolated-world paths and
 * confirmed in the isolated world as that exact choice, one of its labels, or one of its single-choice wrappers.
 */
async function choiceHandles(
  round: ConsentRound,
  choice: ConsentRead['choices'][number],
): Promise<{
  eventName: string;
  targets: Array<{ handle: ElementHandle; index: number; role: 'choice' | 'label' | 'wrapper' }>;
  dispose(): Promise<void>;
}> {
  const rawPaths: unknown = await round.call(`targetPaths(${choice.id})`);
  const validSteps: number[][] = [];
  if (Array.isArray(rawPaths)) {
    for (const entry of rawPaths) {
      const item = record(entry);
      const steps: unknown = item?.steps;
      if (Array.isArray(steps) && steps.every((step): step is number => Number.isInteger(step))) {
        validSteps.push(steps);
      }
    }
  }
  const walked = await Promise.all(
    validSteps.map(async (steps) => {
      const found = await round.frame
        .evaluateHandle(`(${WALK_NODE_SOURCE})(${JSON.stringify(steps)})`)
        .catch(() => null);
      const element = found?.asElement();
      if (element) return element;
      await found?.dispose().catch(() => undefined);
      return null;
    }),
  );
  const handles: ElementHandle[] = walked.filter((element): element is ElementHandle => element !== null);
  const eventName = `gws-ea-auth-${randomUUID()}`;
  const dispose = async (): Promise<void> => {
    await round.call(`disarm(${JSON.stringify(eventName)})`).catch(() => undefined);
    await Promise.all(handles.map((handle) => handle.dispose().catch(() => undefined)));
  };
  let roles: unknown;
  try {
    await round.call(`arm(${JSON.stringify(eventName)})`);
    for (const handle of handles) await round.hand(handle, eventName);
    roles = await round.call(`identify(${JSON.stringify(eventName)}, ${choice.id})`);
  } catch (error) {
    await dispose();
    throw error;
  }
  const targets: Array<{ handle: ElementHandle; index: number; role: 'choice' | 'label' | 'wrapper' }> = [];
  if (Array.isArray(roles) && roles.length === handles.length)
    handles.forEach((handle, index) => {
      const role: unknown = roles[index];
      if (role === 'choice' || role === 'label' || role === 'wrapper') targets.push({ handle, index, role });
    });
  // The choice itself first, then its labels, then styled single-choice wrappers; one node handed twice is pressed once.
  const roleOrder = { choice: 0, label: 1, wrapper: 2 } as const;
  const unique = targets.filter(
    (target, position) => targets.findIndex((other) => other.index === target.index) === position,
  );
  unique.sort((left, right) => roleOrder[left.role] - roleOrder[right.role]);
  return { eventName, targets: unique, dispose };
}

/**
 * Sets one choice as a person would: a real click on the box when the press lands on it, else on one of its
 * labels where the press toggles it and nothing else; a select by its option. A press that cannot land leaves
 * the choice as it was, for the next read to report.
 */
async function setChoice(round: ConsentRound, setting: ConsentSetting): Promise<void> {
  const choice = round.read.choices[setting.id];
  if (!choice) return;
  const { eventName, targets, dispose } = await choiceHandles(round, choice);
  try {
    if ('option' in setting) {
      const select = targets.find((target) => target.role === 'choice');
      if (select)
        await select.handle
          .selectOption({ index: setting.option }, { timeout: PRESS_TIMEOUT_MS })
          .catch(() => undefined);
      return;
    }
    for (const target of targets) {
      // A box hidden behind its styled label cannot be pressed; its label still can.
      if ((await round.call(`shown(${JSON.stringify(eventName)}, ${target.index})`)) !== true) continue;
      const scrolled = await target.handle
        .scrollIntoViewIfNeeded({ timeout: PRESS_TIMEOUT_MS })
        .then(() => true)
        .catch(() => false);
      const position = scrolled
        ? record(await round.call(`point(${JSON.stringify(eventName)}, ${target.index}, ${choice.id})`))
        : undefined;
      if (typeof position?.x !== 'number' || typeof position.y !== 'number') continue;
      const pressed = await target.handle
        .click({ position: { x: position.x, y: position.y }, timeout: PRESS_TIMEOUT_MS })
        .then(() => true)
        .catch(() => false);
      if (pressed) return;
    }
  } finally {
    await dispose();
  }
}

// ---------------------------------------------------------------- the pass

/** An agreement a submission carries: the site and frame origin it stands on, and its exact wording. */
export interface ConsentAgreement {
  readonly site: string;
  readonly origin: string;
  readonly wording: string;
}
/** What the pass found that only the principal can agree to, with where it was found. */
export interface ConsentStopFacts {
  readonly site: string;
  readonly origin: string;
  readonly fingerprint: string;
  readonly items: readonly ConsentItem[];
}
/** A recorded stop, as the browser agent hears it: the id it asks the principal with, and what it names. */
export interface ConsentStopView {
  readonly stop_id: string | null;
  readonly site: string;
  readonly wording: string;
}
export type ConsentPassResult =
  | {
      readonly status: 'ready';
      /** Inside a purchase: the agreements the submission carries, for the card. */
      readonly agreements: readonly ConsentAgreement[];
      /** Inside a purchase: the paid extras the submission carries, for the card. */
      readonly addOns: readonly string[];
      /** Whether the host clicked or changed any choice during the pass. */
      readonly changed: boolean;
    }
  | {
      readonly status: 'consent_required';
      readonly stops: readonly ConsentStopView[];
      /** Whether the host had set a choice in the form before it stopped: false for a stop on its first read. */
      readonly hostChanged: boolean;
    }
  | { readonly status: 'add_on'; readonly addOns: readonly string[] }
  | { readonly status: 'unsettled'; readonly cause: ConsentUnsettledCause };

export interface ConsentScope {
  readonly jobId: string;
  readonly db: DbDriver;
  /** When false (for example auxiliary cookie-banner presses), stops are not written to the job's table. */
  readonly recordStops?: boolean;
}
export interface ConsentPassOptions {
  /** Inside a purchase: agreements join the card instead of stopping, and kept extras join its facts. */
  readonly purchase?: boolean;
  /** Inside a purchase a payment connector approves: agreements stop instead, since no host card carries them. */
  readonly agreementsStop?: boolean;
  /** The operation's job and database; omitted only when there is no job to record a stop for. */
  readonly scope?: ConsentScope;
  readonly assertActive?: () => Promise<void>;
}

/** The site a page belongs to: its top document's registrable domain, as the principal sees it. */
function siteOf(page: Page): string {
  try {
    return registrableSite(new URL(page.mainFrame().url()).hostname);
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    throw new ControlFactsUnavailableError();
  }
}

/** The form's shape, so a stop names the form it was found in: where it goes and what it holds. */
function fingerprint(read: ConsentRead): string {
  const shape = {
    origin: read.origin,
    action: read.form ? read.form.action.replace(/[?#].*$/u, '') : null,
    method: read.form?.method.toLowerCase() ?? null,
    fields: read.fields.map((field) => `${field.type}:${field.name}`).sort(),
  };
  return createHash('sha256').update(JSON.stringify(shape)).digest('hex');
}

/**
 * Read-only check of whether `control`'s form holds any unapproved or unset consent choice (zero clicks, zero DB
 * writes). Used to guard non-pressed in-form select/toggle/picker changes against change-triggered submissions.
 */
export async function formHasPendingConsent(
  page: Page,
  control: ElementHandle,
  options: { readonly scope?: ConsentScope; readonly ignoreTargetChoice?: boolean } = {},
): Promise<boolean> {
  const site = siteOf(page);
  const round = await readRound(page, control);
  try {
    const choices =
      options.ignoreTargetChoice && round.read.targetChoiceId >= 0
        ? round.read.choices.filter((choice) => choice.id !== round.read.targetChoiceId)
        : round.read.choices;
    let granted: Set<string>;
    try {
      granted = await liveConsentGrants(options.scope?.db ?? getDb(), site, round.read.origin);
      // eslint-disable-next-line no-catch-all/no-catch-all -- absent DB fails closed to empty grants
    } catch {
      granted = new Set();
    }
    const decision = decideConsent(choices, {
      granted,
      purchase: false,
      inTransaction: round.read.inTransaction,
      site,
    });
    return decision.status !== 'ready' || decision.set.length > 0;
  } finally {
    await round.close();
  }
}

/**
 * The one consent check before every submission: reads the control's form, makes every choice the engine owns
 * with real clicks, waits for the page to settle and reads again, so what it answers is what the page holds just
 * before the press. `ready` lets the press go; outside a purchase, `consent_required` names
 * the recorded stops, and whether the host had set a choice first, and `add_on` an extra the press would buy.
 * Nothing is pressed here.
 */
export async function runConsentPass(
  page: Page,
  control: ElementHandle,
  options: ConsentPassOptions = {},
): Promise<ConsentPassResult> {
  const scope = options.scope;
  const purchase = options.purchase === true;
  const site = siteOf(page);
  const decide = async (round: ConsentRound, kept?: ReadonlySet<number>): Promise<ConsentDecision> =>
    decideConsent(round.read.choices, {
      granted: await liveConsentGrants(scope?.db ?? getDb(), site, round.read.origin),
      purchase,
      ...(purchase && options.agreementsStop ? { agreementsStop: true } : {}),
      inTransaction: purchase || round.read.inTransaction,
      site,
      ...(kept ? { kept } : {}),
    });
  const answer = async (
    round: ConsentRound,
    decision: ConsentDecision,
    hostChanged: boolean,
  ): Promise<ConsentPassResult> => {
    const wordings =
      decision.status === 'consent_required'
        ? decision.items.map((item) => item.wording)
        : decision.status === 'ready'
          ? [...decision.agreements, ...decision.addOns]
          : decision.status === 'add_on'
            ? decision.addOns
            : [];
    if (wordings.some((wording) => pageTextHoldsPaymentSecret(page, wording)))
      return { status: 'unsettled', cause: 'unreadable_control' };
    switch (decision.status) {
      case 'ready':
        return {
          status: 'ready',
          agreements: decision.agreements.map((wording) => ({ site, origin: round.read.origin, wording })),
          addOns: decision.addOns,
          changed: hostChanged,
        };
      case 'add_on':
        return decision;
      case 'unsettled':
        return decision;
      case 'consent_required':
        return {
          status: 'consent_required',
          stops: await recordConsentStops(scope, {
            site,
            origin: round.read.origin,
            fingerprint: fingerprint(round.read),
            items: decision.items,
          }),
          hostChanged,
        };
    }
  };
  const first = await readRound(page, control);
  try {
    const decision = await decide(first);
    if (decision.status !== 'ready' || !decision.set.length) return await answer(first, decision, false);
    for (const setting of decision.set) {
      await options.assertActive?.();
      await setChoice(first, setting);
    }
  } finally {
    await first.close();
  }
  await sleep(SETTLE_MS);
  await options.assertActive?.();
  const second = await readRound(page, control);
  try {
    const decision = await decide(second);
    if (decision.status !== 'ready' || !decision.set.length) return await answer(second, decision, true);
    // What the host set and the page undid is the page's own choice now: only the principal can keep it.
    return await answer(second, await decide(second, new Set(decision.set.map((setting) => setting.id))), true);
  } finally {
    await second.close();
  }
}

/**
 * A site's consent wording as an agent reads it, in an answer, a notice or a grant list: the site wrote it, so it
 * arrives inside untrusted markers that name the site. The principal's card quotes it plainly.
 */
export function siteWording(wording: string, site: string): string {
  return untrusted(wording, 2000, site);
}

export function consentStopsForAgent(stops: readonly ConsentStopView[]): ConsentStopView[] {
  return stops.map((stop) => ({ ...stop, wording: siteWording(stop.wording, stop.site) }));
}

export class BrowserConsentStop extends Error {
  readonly reason = 'consent_required';
  constructor(readonly stops: readonly ConsentStopView[]) {
    super('consent_required');
  }
}

// ---------------------------------------------------------------- stops and the principal's grants

const STOPS = 'gws_ea_browser_consent_stops';
const GRANTS = 'gws_ea_browser_consent_grants';

export interface ConsentStop {
  id: string;
  job_id: string;
  site: string;
  origin: string;
  wording: string;
  kind: 'marketing' | 'opt_out' | 'agreement' | 'bundled' | 'double_negative';
  form_fingerprint: string;
  status: 'open' | 'requested' | 'approved' | 'rejected' | 'expired' | 'withdrawn';
  approval_id: string | null;
  created_at: string;
  requested_at: string | null;
  decided_at: string | null;
  outcome_notified_at: string | null;
}
export interface ConsentGrant {
  id: string;
  site: string;
  origin: string;
  wording: string;
  approval_id: string;
  principal_user_id: string;
  created_at: string;
  withdrawn_at: string | null;
}

/**
 * Records one stop per wording for the job: the id the browser agent asks the principal with. A wording this job
 * already put to the principal on the same site and frame origin names that stop, whatever form it reappears in,
 * so a retry waits on the card already out or hears the decline already given; otherwise an open stop for the same
 * form is reused. With no job, nothing can be asked, and the stop carries no id.
 */
export async function recordConsentStops(
  scope: ConsentScope | undefined,
  stop: ConsentStopFacts,
): Promise<ConsentStopView[]> {
  const views: ConsentStopView[] = [];
  for (const item of stop.items) {
    const kind = item.kind;
    if (
      kind !== 'marketing' &&
      kind !== 'opt_out' &&
      kind !== 'agreement' &&
      kind !== 'bundled' &&
      kind !== 'double_negative'
    )
      continue;
    if (!scope || scope.recordStops === false) {
      views.push({ stop_id: null, site: stop.site, wording: item.wording });
      continue;
    }
    const id = await scope.db.transaction(async () => {
      const asked = await scope.db.get<{ id: string }>(
        `SELECT id FROM ${STOPS} WHERE job_id = ? AND site = ? AND origin = ? AND wording = ? AND status IN ('requested','rejected') ORDER BY created_at DESC,id DESC LIMIT 1`,
        scope.jobId,
        stop.site,
        stop.origin,
        item.wording,
      );
      if (asked) return asked.id;
      const open = await scope.db.get<{ id: string }>(
        `SELECT id FROM ${STOPS} WHERE job_id = ? AND site = ? AND origin = ? AND wording = ? AND form_fingerprint = ? AND status = 'open'`,
        scope.jobId,
        stop.site,
        stop.origin,
        item.wording,
        stop.fingerprint,
      );
      if (open) return open.id;
      const created = randomUUID();
      await scope.db.run(
        `INSERT INTO ${STOPS}(id,job_id,site,origin,wording,kind,form_fingerprint,status,created_at) VALUES(?,?,?,?,?,?,?,'open',?)`,
        created,
        scope.jobId,
        stop.site,
        stop.origin,
        item.wording,
        kind,
        stop.fingerprint,
        new Date().toISOString(),
      );
      return created;
    });
    views.push({ stop_id: id, site: stop.site, wording: item.wording });
  }
  return views;
}

export function getConsentStop(db: DbDriver, id: string): Promise<ConsentStop | undefined> {
  return db.get<ConsentStop>(`SELECT * FROM ${STOPS} WHERE id = ?`, id);
}

/** The wordings the principal agreed to on this site in this frame origin, none withdrawn. */
export async function liveConsentGrants(db: DbDriver, site: string, origin: string): Promise<Set<string>> {
  if (!(await db.hasTable(GRANTS))) return new Set();
  const rows = await db.all<{ wording: string }>(
    `SELECT wording FROM ${GRANTS} WHERE site = ? AND origin = ? AND withdrawn_at IS NULL`,
    site,
    origin,
  );
  return new Set(rows.map((row) => row.wording));
}

export async function agreementsGranted(db: DbDriver, agreements: readonly ConsentAgreement[]): Promise<boolean> {
  for (const agreement of agreements)
    if (!(await liveConsentGrants(db, agreement.site, agreement.origin)).has(agreement.wording)) return false;
  return true;
}

/**
 * The principal's standing agreement to one exact wording on one site and frame origin. Idempotent: a replayed
 * approval, or a wording already agreed, records nothing new.
 */
export async function recordConsentGrant(
  db: DbDriver,
  grant: { site: string; origin: string; wording: string; approvalId: string; principalUserId: string },
): Promise<void> {
  const id = `consent-${createHash('sha256')
    .update(`${grant.approvalId}\0${grant.site}\0${grant.origin}\0${grant.wording}`)
    .digest('hex')}`;
  await db.run(
    `INSERT INTO ${GRANTS}(id,site,origin,wording,approval_id,principal_user_id,created_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`,
    id,
    grant.site,
    grant.origin,
    grant.wording,
    grant.approvalId,
    grant.principalUserId,
    new Date().toISOString(),
  );
}
