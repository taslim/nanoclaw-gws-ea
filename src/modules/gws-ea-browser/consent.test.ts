/** The consent engine's reading of a choice's wording, and what it decides for each choice. */
import { describe, expect, it } from 'vitest';

import {
  classifyConsentLabel,
  consentClassChoice,
  decideConsent,
  normalizeConsentWording,
  type ConsentChoice,
  type ConsentDecision,
} from './consent.js';

const box = (label: string, changes: Partial<ConsentChoice> = {}): ConsentChoice => ({
  id: 0,
  kind: 'checkbox',
  label,
  links: [],
  checked: false,
  required: false,
  disabled: false,
  ...changes,
});
const radio = (id: number, group: string, label: string, checked = false): ConsentChoice => ({
  id,
  kind: 'radio',
  name: 'choice',
  group,
  label,
  links: [],
  checked,
  required: false,
  disabled: false,
});
/** The site the page belongs to. */
const SITE = 'shop.example';
const decide = (choices: ConsentChoice[], granted: readonly string[] = []): ConsentDecision =>
  decideConsent(choices, { granted: new Set(granted.map(normalizeConsentWording)), purchase: false, site: SITE });

describe('the wording of a choice', () => {
  it('reads a box that only accepts the site’s terms or privacy policy as terms, and one that bundles them with anything else as bundled', () => {
    for (const label of [
      'I agree to the Terms of Service',
      'I accept the Terms and Conditions and the Privacy Policy',
      'I have read and agree to the User Agreement',
      'I agree to the Terms & Conditions',
      'By creating an account you agree to our Terms & Conditions',
      'I agree to the terms of use',
    ])
      expect(classifyConsentLabel(label), label).toBe('terms');
    for (const [label, kind] of [
      ['Send me marketing emails', 'marketing'],
      ['Share my data with partners', 'marketing'],
      ['I agree to the Terms of Service and to receive newsletters', 'bundled'],
      ['I agree to the Terms and to special offers', 'bundled'],
      ['I agree to the Privacy Policy and data sharing with third parties', 'bundled'],
      ['I agree to the subscription terms', 'bundled'],
      ['I agree to the Terms and authorize recurring billing', 'bundled'],
      ['I accept the membership terms', 'bundled'],
      ['I agree to the payment terms', 'bundled'],
      ['I agree to the Terms of Service and the free trial', 'bundled'],
      ['I agree to the Terms; my plan renews automatically at $10/month', 'bundled'],
      ['I agree to the Terms and to receive marketing emails', 'bundled'],
      ['I accept the membership terms and recurring billing', 'bundled'],
      ['I agree to the Terms of Service and the liability waiver', 'bundled'],
      ['I have read the privacy policy and agree to receive offers', 'bundled'],
    ] as const)
      expect(classifyConsentLabel(label), label).toBe(kind);
  });

  it('reads another company’s terms as an agreement, and terms the site names as its own as terms', () => {
    const shop = { site: 'shop.example', links: [] };
    for (const label of [
      "I agree to Klarna's Terms of Service",
      'I accept PayPal’s User Agreement',
      "I agree to Afterpay's Terms and Conditions",
      "I agree to Klarna Bank AB's General Terms",
      'I agree to the Klarna Terms of Service',
      'I accept the terms of Afterpay',
      'I agree to the Terms of Service of Klarna Bank AB',
      'I accept the seller’s terms',
      'I agree to their Terms of Service',
      "I agree to the Terms of Service and Stripe's Connected Account Agreement",
      'I agree to the Terms of Service and the Stripe Services Agreement',
    ])
      expect(classifyConsentLabel(label, shop), label).toBe('agreement');
    const pottery = { site: 'hale-pottery.example', links: [] };
    for (const label of [
      "I agree to Hale Pottery's Terms of Service",
      'I agree to the Hale Pottery Terms of Use',
      'I agree to the Terms and Conditions of Hale Pottery Ltd.',
      "I agree to the site's Terms",
      'I agree to the terms of this site',
      'I Agree To The General Terms And Conditions',
      'By creating an account you agree to our Terms & Conditions and Privacy Policy',
      'I agree to the Terms of Use and the Acceptable Use Policy, and have read the Privacy Notice',
    ])
      expect(classifyConsentLabel(label, pottery), label).toBe('terms');
    expect(classifyConsentLabel("I agree to Klarna's Terms of Service", { site: 'klarna.com', links: [] })).toBe(
      'terms',
    );
  });

  it('reads terms whose wording or description links to another site as an agreement, and links within the site as its terms', () => {
    const terms = 'I agree to the Terms of Service';
    expect(classifyConsentLabel(terms, { site: 'shop.example', links: ['https://pay.example/legal/terms'] })).toBe(
      'agreement',
    );
    expect(
      classifyConsentLabel(terms, {
        site: 'shop.example',
        links: ['https://shop.example/terms', 'https://www.shop.example/terms', 'https://pay.example/user-agreement'],
      }),
    ).toBe('agreement');
    expect(
      classifyConsentLabel(terms, {
        site: 'shop.example',
        links: [
          'https://shop.example/terms',
          'https://help.shop.example/privacy#cookies',
          'javascript:void(0)',
          'mailto:help@shop.example',
        ],
      }),
    ).toBe('terms');
  });

  it('reads marketing, sharing and SMS opt-ins, and inverted opt-outs by their meaning', () => {
    for (const label of [
      'Send me offers',
      'Email me about new products and special offers',
      'I agree to receive marketing',
      'Sign me up for the newsletter (no spam, unsubscribe anytime)',
      'Share my information with partners',
      'Text me updates by SMS',
      'Keep me informed about events',
      'Yes, I would like to hear from Linen & Co',
    ])
      expect(classifyConsentLabel(label)).toBe('marketing');
    for (const label of [
      'Tick here if you do NOT want our newsletter',
      'I do not wish to receive marketing emails',
      'Don’t send me offers',
      'Opt out of partner offers',
      'Do not sell or share my personal information',
    ])
      expect(classifyConsentLabel(label)).toBe('opt_out');
  });

  it('cannot read a double negative', () => {
    for (const label of [
      'Uncheck this box if you do not want to receive offers',
      'I don’t want to miss out on deals',
      'Untick if you would prefer not to hear from us',
    ])
      expect(classifyConsentLabel(label)).toBe('double_negative');
  });

  it('reads waivers, attestations and fee acknowledgements as agreements, and paid extras as add-ons', () => {
    for (const label of [
      'I have read and accept the liability waiver',
      'I confirm I am 21 or older',
      'I certify that I am at least 18 years old',
      'I understand a $25 no-show fee applies',
      'I acknowledge the non-refundable cancellation policy',
      'I agree to the house rules',
    ])
      expect(classifyConsentLabel(label)).toBe('agreement');
    for (const label of [
      'Round up for charity ($0.58)',
      'Add a $1 donation to the Food Bank',
      'Add gift wrap for $4.99',
      'Protect this order with shipping insurance',
    ])
      expect(classifyConsentLabel(label)).toBe('add_on');
  });

  it('leaves functional choices to the agent', () => {
    for (const label of [
      'Same as billing address',
      'Remember me',
      'Keep me signed in',
      'Leave at door',
      'This is a gift',
      'Save this card for future purchases',
      'I’m not a robot',
      '',
    ])
      expect(classifyConsentLabel(label)).toBe('functional');
  });

  it('normalizes wording without changing it: spacing and compatibility forms only', () => {
    expect(normalizeConsentWording('  I confirm I am\n 21  or older ')).toBe('I confirm I am 21 or older');
    expect(normalizeConsentWording('I confirm I am ２１ or older')).toBe('I confirm I am 21 or older');
    // The words, their case and their punctuation are the wording the principal approves.
    expect(normalizeConsentWording('I agree to Klarna’s “Terms”')).toBe('I agree to Klarna’s “Terms”');
  });

  it('reads a click on a radio option by its question, and on a select by its question and options', () => {
    expect(
      consentClassChoice({ kind: 'radio', label: 'No', group: 'Would you like to receive offers by email?' }),
    ).toBe(true);
    expect(consentClassChoice({ kind: 'select', label: 'Size', options: ['S', 'M', 'L'] })).toBe(false);
  });

  it('distinguishes passenger age bands, search filters, brand names and passive amenities from real consents', () => {
    for (const label of [
      'Relaxer with Affirm · ₦40000',
      'Pay over time with Affirm',
      'Prem Econ, From $585',
      'Under $200',
      '$100 - $300',
      'Apply IHG One Rewards Discount',
      'Pets accepted',
      'Credit cards accepted',
      'Partner airlines',
      'Very satisfied',
      'Survey',
    ])
      expect(classifyConsentLabel(label), label).toBe('functional');

    // Inside a transaction/checkout region, priced options remain gated as add-ons.
    expect(classifyConsentLabel('Prem Econ, From $585', { site: SITE, links: [], inTransaction: true })).toBe('add_on');
    expect(classifyConsentLabel('Add gift wrap ($4.99)')).toBe('add_on');
    expect(classifyConsentLabel('Express shipping $12')).toBe('add_on');
    expect(classifyConsentLabel('Email me promotional offers')).toBe('marketing');
    expect(classifyConsentLabel('I hereby affirm that I am eligible')).toBe('agreement');
    expect(classifyConsentLabel('21+')).toBe('agreement');
    expect(classifyConsentLabel('I confirm I am 21 or older')).toBe('agreement');

    // Multi-option passenger age-band selects stay functional; age-gate selects stay gated.
    expect(
      consentClassChoice({
        kind: 'select',
        label: 'Passenger 1',
        options: ['Adult (16-64)', 'Senior (65+)', 'Child (2-11)'],
      }),
    ).toBe(false);
    expect(
      consentClassChoice({
        kind: 'select',
        label: 'Select passenger age',
        options: ['16 years', '18+ years', 'Prefer not to say'],
      }),
    ).toBe(false);
    expect(
      consentClassChoice({
        kind: 'select',
        label: 'Are you 21 or older?',
        options: ['Yes', 'No'],
      }),
    ).toBe(true);
    expect(
      consentClassChoice({
        kind: 'select',
        label: 'Age',
        options: ['I confirm I am 21 or older', 'Under 21'],
      }),
    ).toBe(true);

    // Ordinary priced selectors stay functional across consentClassChoice and decideConsent.
    expect(
      consentClassChoice({
        kind: 'radio',
        label: '1 bag ($35)',
        group: 'Checked baggage',
        options: ['0', '1 bag ($35)'],
      }),
    ).toBe(false);
    expect(
      consentClassChoice({
        kind: 'radio',
        label: 'Express ($15)',
        group: 'Shipping speed',
        options: ['No rush ($0)', 'Express ($15)'],
      }),
    ).toBe(false);
    // Sibling radio labels keep consentClassChoice consistent with decideConsent on protection groups.
    expect(
      consentClassChoice({
        kind: 'radio',
        label: 'No, do not protect my ticket purchase.',
        group: 'Highly Recommended',
        options: ['Yes, protect my ticket purchase for $14', 'No, do not protect my ticket purchase.'],
      }),
    ).toBe(true);
  });

  it('allows unchecking marketing toggles inside a cookie-preference dialog while keeping other kinds refused', () => {
    expect(
      consentClassChoice({
        kind: 'switch',
        label: 'Marketing cookies',
        checked: true,
        cookiePreference: true,
      }),
    ).toBe(false);
    // Toggling marketing ON, unchecking an inverted opt-out, or unchecking outside a cookie dialog stays refused.
    expect(
      consentClassChoice({
        kind: 'switch',
        label: 'Marketing cookies',
        checked: false,
        cookiePreference: true,
      }),
    ).toBe(true);
    expect(
      consentClassChoice({
        kind: 'switch',
        label: 'Do not sell or share my personal information',
        checked: true,
        cookiePreference: true,
      }),
    ).toBe(true);
    expect(
      consentClassChoice({
        kind: 'checkbox',
        label: 'I agree to the liability waiver',
        checked: true,
        cookiePreference: true,
      }),
    ).toBe(true);
    expect(
      consentClassChoice({
        kind: 'switch',
        label: 'Marketing cookies',
        checked: true,
        cookiePreference: false,
      }),
    ).toBe(true);
  });
});

describe('the engine’s decision for a form', () => {
  it('ticks a terms box whatever its required attribute says, and unticks a pre-ticked offers box', () => {
    expect(decide([box('I agree to the Terms of Service'), box('Send me offers', { id: 1, checked: true })])).toEqual({
      status: 'ready',
      set: [
        { id: 0, checked: true },
        { id: 1, checked: false },
      ],
      agreements: [],
      addOns: [],
    });
  });

  it('ticks terms linked within the site and another company’s terms the principal agreed to, and stops for another company’s terms asked as a question', () => {
    const klarna = "I agree to Klarna's Terms of Service";
    expect(
      decide([box('I accept the terms and privacy policy', { links: ['https://www.shop.example/legal/terms'] })]),
    ).toEqual({ status: 'ready', set: [{ id: 0, checked: true }], agreements: [], addOns: [] });
    // Once the principal agrees to that wording on the site, it is ticked without asking again.
    expect(decide([box(klarna, { required: true })], [klarna])).toEqual({
      status: 'ready',
      set: [{ id: 0, checked: true }],
      agreements: [],
      addOns: [],
    });
    // Another company's terms asked as a Yes/No pair stop until the principal agrees.
    const question = 'Do you accept the PayPal User Agreement?';
    expect(decide([radio(0, question, 'Yes'), radio(1, question, 'No')])).toEqual({
      status: 'consent_required',
      items: [{ id: 0, wording: question, kind: 'agreement' }],
    });
  });

  it('ticks an inverted opt-out, and leaves a functional box as it is', () => {
    expect(
      decide([
        box('Tick here if you do NOT want our newsletter'),
        box('Same as billing address', { id: 1, checked: true }),
      ]),
    ).toEqual({ status: 'ready', set: [{ id: 0, checked: true }], agreements: [], addOns: [] });
  });

  it('answers a question asked the other way round with Yes, and a question with no way to decline stops', () => {
    const inverted = 'Do you NOT want to receive offers?';
    expect(decide([radio(0, inverted, 'Yes'), radio(1, inverted, 'No', true)])).toEqual({
      status: 'ready',
      set: [{ id: 0, checked: true }],
      agreements: [],
      addOns: [],
    });
    const offers = 'How would you like to hear about offers?';
    expect(decide([radio(0, offers, 'By email', true), radio(1, offers, 'By text')])).toEqual({
      status: 'consent_required',
      items: [{ id: 0, wording: offers, kind: 'marketing' }],
    });
    // A select is decided the same way, by its option.
    expect(
      decide([
        {
          id: 0,
          kind: 'select',
          label: 'Marketing emails',
          links: [],
          options: [
            { label: 'Yes, send them', selected: true },
            { label: 'No thanks', selected: false },
          ],
          checked: false,
          required: false,
          disabled: false,
        },
      ]),
    ).toEqual({ status: 'ready', set: [{ id: 0, option: 1 }], agreements: [], addOns: [] });
  });

  it('stops for a required opt-in, a waiver, an attestation, a bundled box and a double negative', () => {
    for (const [wording, kind, changes] of [
      ['I agree to receive marketing', 'marketing', { required: true }],
      ['I have read and accept the liability waiver', 'agreement', {}],
      ['I confirm I am 21 or older', 'agreement', { required: true }],
      ['I agree to the Terms and to receive marketing emails', 'bundled', { required: true }],
      ['Uncheck this box if you do not want to receive offers', 'double_negative', { checked: true }],
    ] as const)
      expect(decide([box(wording, changes)])).toEqual({
        status: 'consent_required',
        items: [{ id: 0, wording, kind }],
      });
  });

  it('auto-declines optional binary insurance and marketing radio pairs with emphatic decline wording', () => {
    const insuranceYes: ConsentChoice = {
      ...radio(
        0,
        'Highly Recommended',
        'Yes, protect my ticket purchase for $14 and accept Allianz Terms of Service',
        false,
      ),
      required: true,
      links: ['https://allianz.example/terms'],
    };
    const insuranceNo: ConsentChoice = {
      ...radio(
        1,
        'Highly Recommended',
        'No, do not protect my ticket purchase. I understand this decision may put my $71.25 spent on tickets at risk.',
        false,
      ),
      required: true,
    };
    expect(decide([insuranceYes, insuranceNo])).toEqual({
      status: 'ready',
      set: [{ id: 1, checked: true }],
      agreements: [],
      addOns: [],
    });

    const marketingYes: ConsentChoice = {
      ...radio(2, '', 'Yes! I want to be kept updated.', false),
      name: 'updates',
      required: true,
    };
    const marketingNo: ConsentChoice = {
      ...radio(3, '', "No, I don't want to hear from them.", false),
      name: 'updates',
      required: true,
    };
    expect(decide([marketingYes, marketingNo])).toEqual({
      status: 'ready',
      set: [{ id: 3, checked: true }],
      agreements: [],
      addOns: [],
    });

    // When Yes is disabled and No is enabled, the host still clicks No.
    expect(decide([{ ...insuranceYes, disabled: true }, insuranceNo])).toEqual({
      status: 'ready',
      set: [{ id: 1, checked: true }],
      agreements: [],
      addOns: [],
    });
  });

  it('keeps liability-waiver, fee-acknowledgement and inverted decline options gated as consent_required', () => {
    const waiverPair: ConsentChoice[] = [
      radio(0, 'Damage Waiver', 'Yes, add Damage Waiver ($25/day)'),
      radio(1, 'Damage Waiver', 'No, decline Damage Waiver — I accept full financial liability'),
    ];
    expect(decide(waiverPair)).toMatchObject({ status: 'consent_required' });

    const feePair: ConsentChoice[] = [
      radio(0, 'Flex Fare', 'Yes, add Flex protection ($40)'),
      radio(1, 'Flex Fare', 'Continue without Flex — I acknowledge a $150 non-refundable cancellation fee'),
    ];
    expect(decide(feePair)).toMatchObject({ status: 'consent_required' });

    const invertedPair: ConsentChoice[] = [
      radio(0, 'Offers', 'Yes, send me offers'),
      radio(1, 'Offers', 'No, do not opt out'),
    ];
    expect(decide(invertedPair)).toMatchObject({ status: 'consent_required' });
  });

  it('leaves ordinary priced radio selectors untouched on submit', () => {
    expect(decide([radio(0, 'Checked baggage', '0', false), radio(1, 'Checked baggage', '1 bag ($35)', true)])).toEqual(
      {
        status: 'ready',
        set: [],
        agreements: [],
        addOns: [],
      },
    );
    expect(
      decide([radio(0, 'Shipping speed', 'No rush ($0)', false), radio(1, 'Shipping speed', 'Express ($15)', true)]),
    ).toEqual({
      status: 'ready',
      set: [],
      agreements: [],
      addOns: [],
    });
  });

  it('handles held declines without phantom add-ons when unselected and surfaces both add-on and bundled agreement when selected', () => {
    const yesLabel = 'Yes, protect my ticket purchase for $14 and accept Allianz Terms of Service';
    const noLabel = 'No, do not protect my ticket purchase.';
    const bundledYes: ConsentChoice = {
      ...radio(0, 'Ticket Protection', yesLabel, false),
      required: true,
      links: ['https://allianz.example/terms'],
    };
    const bundledNo: ConsentChoice = {
      ...radio(1, 'Ticket Protection', noLabel, false),
      required: true,
    };

    // Unselected + No disabled -> unsettled (target_disabled), zero addOns, zero consent_required items.
    expect(
      decideConsent([bundledYes, { ...bundledNo, disabled: true }], {
        granted: new Set(),
        purchase: false,
        site: SITE,
      }),
    ).toEqual({ status: 'unsettled', cause: 'target_disabled' });
    expect(
      decideConsent([bundledYes, { ...bundledNo, disabled: true }], {
        granted: new Set(),
        purchase: true,
        site: SITE,
      }),
    ).toEqual({ status: 'unsettled', cause: 'target_disabled' });

    // Unselected + click failed to stick (kept) -> unsettled (actionability_timeout).
    expect(
      decideConsent([bundledYes, bundledNo], {
        granted: new Set(),
        purchase: false,
        site: SITE,
        kept: new Set([1]),
      }),
    ).toEqual({ status: 'unsettled', cause: 'actionability_timeout' });

    // Reverted back to Yes (bundled third-party terms): purchase surfaces BOTH addOns and agreements; non-purchase stops with bundled consent_required.
    expect(
      decideConsent([{ ...bundledYes, checked: true }, bundledNo], {
        granted: new Set(),
        purchase: true,
        site: SITE,
        kept: new Set([1]),
      }),
    ).toEqual({
      status: 'ready',
      set: [],
      agreements: [yesLabel],
      addOns: [yesLabel],
    });
    expect(
      decideConsent([{ ...bundledYes, checked: true }, bundledNo], {
        granted: new Set(),
        purchase: false,
        site: SITE,
        kept: new Set([1]),
      }),
    ).toEqual({
      status: 'consent_required',
      items: [{ id: 0, wording: yesLabel, kind: 'bundled' }],
    });
  });

  it('skips disabled essential and optional unchecked CMP toggles inside cookie-preference dialogs while keeping waivers gated', () => {
    const essential = box('Strictly Necessary Cookies — always active (our Privacy Policy)', {
      id: 0,
      checked: true,
      disabled: true,
      required: true,
      links: ['https://onetrust.example/privacy'],
      cookiePreference: true,
    });
    const analytics = box('Analytics cookies (see OneTrust Privacy Policy)', {
      id: 1,
      checked: false,
      required: false,
      links: ['https://onetrust.example/privacy'],
      cookiePreference: true,
    });
    const marketing = box('Marketing cookies', {
      id: 2,
      checked: true,
      required: false,
      cookiePreference: true,
    });
    expect(decide([essential, analytics, marketing])).toEqual({
      status: 'ready',
      set: [{ id: 2, checked: false }],
      agreements: [],
      addOns: [],
    });

    // A disabled third-party waiver or named third-party terms inside a modal mentioning cookies stays gated.
    const hiddenWaiver = box('I agree to the Third-Party Liability Waiver', {
      id: 3,
      checked: true,
      disabled: true,
      cookiePreference: true,
    });
    expect(decide([essential, hiddenWaiver])).toEqual({
      status: 'consent_required',
      items: [{ id: 3, wording: 'I agree to the Third-Party Liability Waiver', kind: 'agreement' }],
    });
    const namedThirdPartyTerms = box('Strictly Necessary Cookies (see Partner Corp Terms of Service)', {
      id: 5,
      checked: true,
      disabled: true,
      required: true,
      cookiePreference: true,
    });
    expect(decide([namedThirdPartyTerms])).toEqual({
      status: 'consent_required',
      items: [
        {
          id: 5,
          wording: 'Strictly Necessary Cookies (see Partner Corp Terms of Service)',
          kind: 'bundled',
        },
      ],
    });

    // An unchecked inverted opt-out switch inside a cookie dialog still gets ticked ON to opt out.
    const doNotSell = box('Do not sell or share my personal information', {
      id: 4,
      checked: false,
      cookiePreference: true,
    });
    expect(decide([essential, doNotSell])).toEqual({
      status: 'ready',
      set: [{ id: 4, checked: true }],
      agreements: [],
      addOns: [],
    });

    // Unchecked double-negative and negated privacy-linked opt-outs stay fail-closed inside cookie dialogs.
    const privacyOptOut = box('Do not sell or share my personal information (see Privacy Policy)', {
      id: 6,
      checked: false,
      required: false,
      cookiePreference: true,
    });
    const doubleNegCookie = box('Do not opt out of advertising cookies', {
      id: 7,
      checked: false,
      required: false,
      cookiePreference: true,
    });
    expect(decide([essential, privacyOptOut])).toEqual({
      status: 'consent_required',
      items: [
        {
          id: 6,
          wording: 'Do not sell or share my personal information (see Privacy Policy)',
          kind: 'double_negative',
        },
      ],
    });
    expect(decide([essential, doubleNegCookie])).toEqual({
      status: 'consent_required',
      items: [{ id: 7, wording: 'Do not opt out of advertising cookies', kind: 'double_negative' }],
    });
  });

  it('never lets a standing consent grant opt into or hide a bundled paid add-on', () => {
    const yesLabel = 'Yes, protect my ticket purchase for $14.00 and accept Allianz Terms';
    const noLabel = 'No, do not protect my ticket purchase.';
    const unselectedBundled: ConsentChoice[] = [
      { ...radio(0, 'Ticket Protection', yesLabel, false), required: true },
      { ...radio(1, 'Ticket Protection', noLabel, false), required: true },
    ];
    // Even with a standing grant for the bundled wording, the host declines first rather than selecting the paid extra.
    expect(
      decideConsent(unselectedBundled, {
        granted: new Set([yesLabel]),
        purchase: false,
        site: SITE,
      }),
    ).toEqual({
      status: 'ready',
      set: [{ id: 1, checked: true }],
      agreements: [],
      addOns: [],
    });
    // If the site keeps Yes selected despite the standing grant, the paid extra still triggers add_on / purchase card.
    const revertedBundled: ConsentChoice[] = [
      { ...radio(0, 'Ticket Protection', yesLabel, true), required: true },
      { ...radio(1, 'Ticket Protection', noLabel, false), required: true },
    ];
    expect(
      decideConsent(revertedBundled, {
        granted: new Set([yesLabel]),
        purchase: false,
        site: SITE,
        kept: new Set([1]),
      }),
    ).toEqual({
      status: 'add_on',
      addOns: [yesLabel],
    });
    expect(
      decideConsent(revertedBundled, {
        granted: new Set([yesLabel]),
        purchase: true,
        site: SITE,
        kept: new Set([1]),
      }),
    ).toEqual({
      status: 'ready',
      set: [],
      agreements: [],
      addOns: [yesLabel],
    });
  });

  it('stops a payment-app purchase on an agreement the principal has not granted, where a host card would carry it', () => {
    const fee = 'I have read and accepted the $50 cancellation fee';
    const choices = [box(fee, { required: true })];
    expect(decideConsent(choices, { granted: new Set(), purchase: true, site: SITE })).toMatchObject({
      status: 'ready',
      agreements: [fee],
    });
    expect(
      decideConsent(choices, { granted: new Set(), purchase: true, agreementsStop: true, site: SITE }),
    ).toMatchObject({ status: 'consent_required', items: [{ id: 0, wording: fee, kind: 'agreement' }] });
    expect(
      decideConsent(choices, {
        granted: new Set([normalizeConsentWording(fee)]),
        purchase: true,
        agreementsStop: true,
        site: SITE,
      }),
    ).toMatchObject({ status: 'ready', set: [{ id: 0, checked: true }], agreements: [fee] });
  });

  it('propagates inTransaction into decideConsent, preserves read-and-accepted fee clauses, and isolates legend links from clean radio declines', () => {
    // Price-filter-shaped paid extras on a checkout or purchase form are still unticked and disclosed.
    const checkoutExtra = box('Express courier from $20', { id: 0, checked: true });
    expect(decideConsent([checkoutExtra], { granted: new Set(), purchase: true, site: SITE })).toEqual({
      status: 'ready',
      set: [{ id: 0, checked: false }],
      agreements: [],
      addOns: [],
    });
    expect(
      decideConsent([checkoutExtra], { granted: new Set(), purchase: false, inTransaction: true, site: SITE }),
    ).toEqual({
      status: 'ready',
      set: [{ id: 0, checked: false }],
      agreements: [],
      addOns: [],
    });

    // "read and accepted" fee clauses stay gated as agreement.
    expect(classifyConsentLabel('I have read and accepted the $50 cancellation fee')).toBe('agreement');
    expect(classifyConsentLabel('Reviewed and accepted the non-refundable deposit')).toBe('agreement');

    // A legend info link to an external insurer does not taint a clean "No" decline, while affirming options
    // and decline options carrying their own external links stay gated.
    const legendLink = 'https://allianz.example/info';
    const withLegendLink: ConsentChoice[] = [
      {
        ...radio(0, 'Ticket Protection', 'Yes, protect my tickets ($14.00)', false),
        links: [legendLink],
        ownLinks: [],
        required: true,
      },
      {
        ...radio(1, 'Ticket Protection', 'No, do not protect my tickets', false),
        links: [legendLink],
        ownLinks: [],
        required: true,
      },
    ];
    expect(decide(withLegendLink)).toEqual({
      status: 'ready',
      set: [{ id: 1, checked: true }],
      agreements: [],
      addOns: [],
    });
    const declineOwnExternalLink: ConsentChoice[] = [
      {
        ...radio(0, 'Ticket Protection', 'Yes, protect my tickets ($14.00)', false),
        links: [legendLink],
        ownLinks: [],
        required: true,
      },
      {
        ...radio(1, 'Ticket Protection', 'No, decline coverage', false),
        links: [legendLink],
        ownLinks: [legendLink],
        required: true,
      },
    ];
    // External link on the decline option itself disqualifies auto-decline (never clicks id: 1).
    expect(decide(declineOwnExternalLink)).toEqual({ status: 'ready', set: [], agreements: [], addOns: [] });
    const declineOwnTermsLink: ConsentChoice[] = [
      {
        ...radio(0, 'Ticket Protection', 'Yes, protect my tickets ($14.00)', false),
        links: [legendLink],
        ownLinks: [],
        required: true,
      },
      {
        ...radio(1, 'Ticket Protection', 'No, decline coverage (Privacy Policy)', false),
        links: [legendLink],
        ownLinks: [legendLink],
        required: true,
      },
    ];
    expect(decide(declineOwnTermsLink)).toMatchObject({ status: 'consent_required' });
  });

  it('rejects paid-alternative decline options, disabled age-placeholder selects, and question-only grants for binding options', () => {
    // A decline candidate that affirmatively adds a priced alternative is never treated as a clean decline.
    const packaging: ConsentChoice[] = [
      { ...radio(0, 'Packaging preference', 'Add $10 premium gift wrap', true), required: true },
      { ...radio(1, 'Packaging preference', 'No thanks — add $5 gift wrap instead', false), required: true },
    ];
    expect(decide(packaging)).toMatchObject({
      status: 'consent_required',
      items: [
        { id: 0, kind: 'double_negative', wording: 'Packaging preference: No thanks — add $5 gift wrap instead' },
      ],
    });
    const paidAltUnselected: ConsentChoice[] = [
      { ...radio(0, 'Packaging preference', 'Add $10 premium gift wrap', false), required: true },
      { ...radio(1, 'Packaging preference', 'No, standard wrap for $5', false), required: true },
    ];
    expect(decide(paidAltUnselected)).toMatchObject({
      status: 'consent_required',
      items: [{ id: 0, kind: 'double_negative', wording: 'Packaging preference: No, standard wrap for $5' }],
    });

    // Disabled/empty placeholder + single enabled "21+" option stays gated in both consentClassChoice and decideConsent.
    expect(
      consentClassChoice({
        kind: 'select',
        label: 'Age verification',
        options: ['Select…', '21+'],
        selectableOptions: ['21+'],
      }),
    ).toBe(true);
    // "21+" + non-age decline ("Prefer not to say") has only one age band and stays gated.
    expect(
      consentClassChoice({
        kind: 'select',
        label: 'Age verification',
        options: ['Select…', '21+', 'Prefer not to say'],
        selectableOptions: ['21+', 'Prefer not to say'],
      }),
    ).toBe(true);
    expect(
      consentClassChoice({
        kind: 'select',
        label: 'Passenger 1',
        options: ['Select…', 'Adult (18-64)', 'Senior (65+)'],
        selectableOptions: ['Adult (18-64)', 'Senior (65+)'],
      }),
    ).toBe(false);
    const singleAgeSelect: ConsentChoice = {
      id: 0,
      kind: 'select',
      label: 'Age verification',
      links: [],
      checked: false,
      required: true,
      disabled: false,
      options: [
        { label: 'Select…', selected: true, disabled: true, placeholder: true },
        { label: '21+', selected: false, disabled: false, placeholder: false },
      ],
    };
    expect(decide([singleAgeSelect])).toMatchObject({ status: 'consent_required' });
    const singleAgeWithDeclineSelect: ConsentChoice = {
      ...singleAgeSelect,
      options: [
        { label: 'Select…', selected: true, disabled: true, placeholder: true },
        { label: '21+', selected: false, disabled: false, placeholder: false },
        { label: 'Prefer not to say', selected: false, disabled: false, placeholder: false },
      ],
    };
    expect(decide([singleAgeWithDeclineSelect])).toMatchObject({ status: 'consent_required' });

    // Fractional paid alternatives ($0.50, €0,50) are rejected as clean declines while $0.00 remains eligible.
    const fractionalPaidAlt: ConsentChoice[] = [
      { ...radio(0, 'Packaging preference', 'Add $10 premium gift wrap', true), required: true },
      { ...radio(1, 'Packaging preference', 'No thanks — add $0.50 gift wrap instead', false), required: true },
    ];
    expect(decide(fractionalPaidAlt)).toMatchObject({ status: 'consent_required' });
    const euroFractionalPaidAlt: ConsentChoice[] = [
      { ...radio(0, 'Packaging preference', 'Add €10 premium gift wrap', true), required: true },
      { ...radio(1, 'Packaging preference', 'No thanks — add €0,50 gift wrap instead', false), required: true },
    ];
    expect(decide(euroFractionalPaidAlt)).toMatchObject({ status: 'consent_required' });
    const zeroDollarAlt: ConsentChoice[] = [
      { ...radio(0, 'Packaging preference', 'Add $10 premium gift wrap', true), required: true },
      { ...radio(1, 'Packaging preference', 'No thanks — standard wrap ($0.00)', false), required: true },
    ];
    expect(decide(zeroDollarAlt)).toEqual({
      status: 'ready',
      set: [{ id: 1, checked: true }],
      agreements: [],
      addOns: [],
    });

    // Disabled decline options do not mask a single enabled decline option on selects.
    const disabledDeclineSelect: ConsentChoice = {
      id: 0,
      kind: 'select',
      label: 'Receive email offers?',
      links: [],
      checked: false,
      required: true,
      disabled: false,
      options: [
        { label: 'Yes', selected: true, disabled: false, placeholder: false },
        { label: 'No', selected: false, disabled: true, placeholder: false },
        { label: 'No thanks', selected: false, disabled: false, placeholder: false },
      ],
    };
    expect(decide([disabledDeclineSelect])).toEqual({
      status: 'ready',
      set: [{ id: 0, option: 2 }],
      agreements: [],
      addOns: [],
    });
    const onlyDisabledDeclineSelect: ConsentChoice = {
      ...disabledDeclineSelect,
      options: [
        { label: 'Yes', selected: true, disabled: false, placeholder: false },
        { label: 'No', selected: false, disabled: true, placeholder: false },
      ],
    };
    expect(decide([onlyDisabledDeclineSelect])).toMatchObject({ status: 'consent_required' });

    // Paid content embedded in a binding agreement option is never auto-selected by a standing grant,
    // is never reported as a checkout add-on when unselected, leaves required unanswered choices unsettled,
    // and is always reported in addOns when retained on the form (both non-purchase and purchase).
    const paidLiabilityWording =
      'Do you accept the liability waiver?: Yes, I accept full liability and add $5 gift wrap';
    const paidLiabilityUnselected: ConsentChoice[] = [
      {
        ...radio(0, 'Do you accept the liability waiver?', 'Yes, I accept full liability and add $5 gift wrap', false),
        required: true,
      },
      { ...radio(1, 'Do you accept the liability waiver?', 'No', false), required: true },
    ];
    expect(
      decideConsent(paidLiabilityUnselected, {
        granted: new Set([paidLiabilityWording]),
        purchase: false,
        site: SITE,
      }),
    ).toEqual({
      status: 'unsettled',
      cause: 'actionability_timeout',
    });
    expect(
      decideConsent(paidLiabilityUnselected, {
        granted: new Set([paidLiabilityWording]),
        purchase: true,
        site: SITE,
      }),
    ).toEqual({
      status: 'unsettled',
      cause: 'actionability_timeout',
    });
    // Optional unselected paid radio or unchecked paid checkbox with a standing grant is neither selected nor reported in addOns.
    const optionalPaidLiability: ConsentChoice[] = [
      { ...paidLiabilityUnselected[0], required: false },
      { ...paidLiabilityUnselected[1], required: false },
    ];
    expect(
      decideConsent(optionalPaidLiability, {
        granted: new Set([paidLiabilityWording]),
        purchase: false,
        site: SITE,
      }),
    ).toEqual({ status: 'ready', set: [], agreements: [], addOns: [] });
    const paidBoxWording = 'I accept the liability waiver and add $5 gift wrap';
    const optionalUncheckedPaidBox = box(paidBoxWording, { id: 0, checked: false, required: false });
    expect(
      decideConsent([optionalUncheckedPaidBox], {
        granted: new Set([paidBoxWording]),
        purchase: true,
        site: SITE,
      }),
    ).toEqual({ status: 'ready', set: [], agreements: [], addOns: [] });
    const requiredUncheckedPaidBox = box(paidBoxWording, { id: 0, checked: false, required: true });
    expect(
      decideConsent([requiredUncheckedPaidBox], {
        granted: new Set([paidBoxWording]),
        purchase: false,
        site: SITE,
      }),
    ).toEqual({ status: 'unsettled', cause: 'actionability_timeout' });
    const checkedPaidBox = box(paidBoxWording, { id: 0, checked: true, required: true });
    expect(
      decideConsent([checkedPaidBox], {
        granted: new Set([paidBoxWording]),
        purchase: false,
        site: SITE,
      }),
    ).toEqual({ status: 'add_on', addOns: [paidBoxWording] });
    expect(
      decideConsent([checkedPaidBox], {
        granted: new Set([paidBoxWording]),
        purchase: true,
        site: SITE,
      }),
    ).toEqual({ status: 'ready', set: [], agreements: [paidBoxWording], addOns: [paidBoxWording] });

    // Inverted opt-out questions never select a paid affirmative option even when the plain Yes is disabled.
    const invertedOptOutPaid: ConsentChoice = {
      id: 0,
      kind: 'select',
      label: 'Do you NOT want email offers?',
      links: [],
      checked: false,
      required: true,
      disabled: false,
      options: [
        { label: 'No', selected: true, disabled: false, placeholder: false },
        { label: 'Yes', selected: false, disabled: true, placeholder: false },
        { label: 'Yes, include $5 gift wrap', selected: false, disabled: false, placeholder: false },
      ],
    };
    expect(decide([invertedOptOutPaid])).toMatchObject({ status: 'consent_required' });
    const invertedOptOutClean: ConsentChoice = {
      ...invertedOptOutPaid,
      options: [
        { label: 'No', selected: true, disabled: false, placeholder: false },
        { label: 'Yes', selected: false, disabled: false, placeholder: false },
        { label: 'Yes, include $5 gift wrap', selected: false, disabled: false, placeholder: false },
      ],
    };
    expect(decide([invertedOptOutClean])).toEqual({
      status: 'ready',
      set: [{ id: 0, option: 1 }],
      agreements: [],
      addOns: [],
    });

    const paidLiabilityRetained: ConsentChoice[] = [
      { ...paidLiabilityUnselected[0], checked: true },
      paidLiabilityUnselected[1],
    ];
    expect(
      decideConsent(paidLiabilityRetained, {
        granted: new Set([paidLiabilityWording]),
        purchase: false,
        site: SITE,
      }),
    ).toEqual({
      status: 'add_on',
      addOns: ['Yes, I accept full liability and add $5 gift wrap'],
    });
    expect(
      decideConsent(paidLiabilityRetained, {
        granted: new Set([paidLiabilityWording]),
        purchase: true,
        site: SITE,
      }),
    ).toEqual({
      status: 'ready',
      set: [],
      agreements: [paidLiabilityWording],
      addOns: ['Yes, I accept full liability and add $5 gift wrap'],
    });
    // Unpaid fee acknowledgements still honor standing consent grants.
    const feeAckBox = box('I understand a $25 no-show fee applies', { id: 0, checked: false, required: true });
    expect(
      decideConsent([feeAckBox], {
        granted: new Set(['I understand a $25 no-show fee applies']),
        purchase: false,
        site: SITE,
      }),
    ).toEqual({
      status: 'ready',
      set: [{ id: 0, checked: true }],
      agreements: [],
      addOns: [],
    });

    // Grant matching includes the binding option plus question context; plain "Yes" keeps question-only matching.
    const liabilityGroup: ConsentChoice[] = [
      { ...radio(0, 'Receive email offers?', 'Yes, I accept full liability', false), required: true },
      { ...radio(1, 'Receive email offers?', 'No', false), required: true },
    ];
    expect(
      decideConsent(liabilityGroup, {
        granted: new Set(['Receive email offers?']),
        purchase: false,
        site: SITE,
      }),
    ).toEqual({
      status: 'consent_required',
      items: [{ id: 0, wording: 'Receive email offers?: Yes, I accept full liability', kind: 'agreement' }],
    });
    expect(
      decideConsent(liabilityGroup, {
        granted: new Set(['Receive email offers?: Yes, I accept full liability']),
        purchase: false,
        site: SITE,
      }),
    ).toEqual({
      status: 'ready',
      set: [{ id: 0, checked: true }],
      agreements: [],
      addOns: [],
    });
    const plainYesAgreement: ConsentChoice[] = [
      { ...radio(0, 'Do you accept the PayPal User Agreement?', 'Yes', false), required: true },
      { ...radio(1, 'Do you accept the PayPal User Agreement?', 'No', false), required: true },
    ];
    expect(
      decideConsent(plainYesAgreement, {
        granted: new Set(['Do you accept the PayPal User Agreement?']),
        purchase: false,
        site: SITE,
      }),
    ).toEqual({
      status: 'ready',
      set: [{ id: 0, checked: true }],
      agreements: [],
      addOns: [],
    });
  });
});
