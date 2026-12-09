import {
  classifyControlFacts,
  classifyControlFactsDetailed,
  classifyCredentialControlFacts,
  classifyCredentialNavigation,
  classifyNavigationUrl,
  pressesControl,
  type ActionClass,
} from './control-policy.js';
import type { ControlFacts, ControlRegion } from './control-facts.js';
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ElementHandle, Page } from 'playwright-core';
import { amazonRetailSignature, AMAZON_RETAIL } from './merchant-signatures.js';
import * as isolatedFacts from './control-facts.js';
import * as consentEngine from './consent.js';
import * as managementUrlPolicy from './management-url-policy.js';
import {
  carriesSecret,
  holdRefusesDocument,
  holdRefusesRequest,
  readTexts,
  sentForms,
  type PlacedHold,
} from './submission-hold.js';
afterEach(() => vi.restoreAllMocks());
import {
  activateControl,
  classifyActivation,
  ensureBrowserNavigationGuard,
  refusedScriptRequest,
  type ActivationIntent,
} from './commit-classifier.js';

const button = (name: string, changes: Partial<ControlFacts> = {}): ControlFacts => ({
  name,
  visibleLabel: name,
  role: '',
  tag: 'button',
  type: 'submit',
  href: null,
  transaction: false,
  ...changes,
});
const region = (changes: Partial<ControlRegion> = {}): ControlRegion => ({
  dialog: false,
  transaction: false,
  modalOrder: false,
  freeText: false,
  commits: false,
  accountFields: false,
  ...changes,
});

const box = (label: string, changes: Partial<ControlFacts> = {}): ControlFacts =>
  button(label, { tag: 'label', type: '', toggles: { kind: 'checkbox', label }, ...changes });
const link = (name: string, href: string, changes: Partial<ControlFacts> = {}): ControlFacts =>
  button(name, { tag: 'a', type: '', href, ...changes });

/** One control, its class under the open rule, and the action on it when that is not a click. */
type ClassCase = readonly [facts: ControlFacts, expected: ActionClass, kind?: ActivationIntent['kind']];
function expectClasses(cases: readonly ClassCase[]): void {
  cases.forEach(([facts, expected, kind], row) =>
    expect(classifyControlFacts(facts, kind), `row ${row}: "${facts.name}" (${kind ?? 'click'})`).toBe(expected),
  );
}
const each = (names: readonly string[], facts: (name: string) => ControlFacts, expected: ActionClass): ClassCase[] =>
  names.map((name) => [facts(name), expected]);

describe('the open rule', () => {
  it('lets an unknown control on any site run as an ordinary action', () => {
    expectClasses([
      [button('Get it instantly', { type: 'button' }), 'ordinary'],
      // A transaction elsewhere on the page says nothing about a control outside its form or dialog.
      [button('Search', { transaction: true, region: region() }), 'ordinary'],
      [button('Choose', { tag: 'select', role: 'combobox', type: 'select-one' }), 'ordinary'],
      [link('Autumn menus open', 'https://news.example/2026/10/17/autumn-menus'), 'ordinary'],
    ]);
  });

  it('refuses today’s purchase words and the widened ones, and paid registration', () => {
    const words = [
      'Buy now',
      'Place order',
      'Confirm reservation',
      'Start free trial',
      'Purchase',
      'Order now',
      'Upgrade to Pro',
      'Renew membership',
      'Place bid',
      'Complete reservation',
      'Confirm appointment',
      'Complete appointment',
    ];
    expectClasses([
      ...each(words, (name) => button(name), 'purchase_control'),
      [button('Search', { visibleLabel: 'Place order' }), 'purchase_control'],
      [link('Purchase history', 'https://shop.example/orders'), 'ordinary'],
      [button('Register', { moneyTerms: true }), 'purchase_control'],
      [button('Register'), 'ordinary'],
      [link('Register', 'https://events.example/signup', { moneyTerms: true }), 'ordinary'],
    ]);
  });

  it('refuses a click on a choice the consent engine owns, by the choice it would toggle (step 4)', () => {
    const owned = [
      'Send me offers',
      'Tick here if you do NOT want our newsletter',
      'I agree to the Terms of Service',
      'I confirm I am 21 or older',
      'Round up for charity ($0.58)',
    ];
    expectClasses([
      ...each(owned, (label) => box(label), 'consent_control'),
      [
        button('', { tag: 'div', role: 'switch', toggles: { kind: 'switch', label: 'Text me deals' } }),
        'consent_control',
      ],
      [
        button('Marketing', {
          tag: 'select',
          type: 'select-one',
          toggles: { kind: 'select', label: 'Marketing emails', options: ['Yes', 'No'] },
        }),
        'consent_control',
        'select',
      ],
      // Functional choices stay the agent's, a priced delivery option among them.
      [box('Same as billing address'), 'ordinary'],
      [
        button('Express delivery, $8.00', {
          tag: 'input',
          type: 'radio',
          toggles: { kind: 'radio', label: 'Express delivery, $8.00', group: 'Delivery option' },
        }),
        'ordinary',
      ],
    ]);
  });

  it('treats a commit on a transaction page as a purchase and named preparation there as ordinary', () => {
    const checkout = { region: region({ transaction: true }), transaction: true };
    const preparation = [
      ['Apply', 'Apply'],
      ['Apply coupon', 'Apply'],
      ['Remove', 'Remove'],
      ['Increase quantity', '+'],
      ['Decrease quantity', '−'],
      ['Show order summary', 'Show order summary'],
      ['Edit', 'Edit'],
      ['Change delivery option', 'Change delivery option'],
      ['Use this address', 'Use this address'],
      ['Back', 'Back'],
      ['Continue shopping', 'Continue shopping'],
      ['Add to cart', 'Add to cart'],
      ['Proceed to checkout', 'Proceed to checkout'],
      ['Cancel', 'Cancel'],
    ] as const;
    const modal = { region: region({ dialog: true, modalOrder: true }) };
    expectClasses([
      [button('Continue', checkout), 'purchase_control'],
      [button('Continue', { region: region() }), 'ordinary'],
      // An unnamed press in a transaction form is no preparation the host can name.
      [button('', checkout), 'purchase_control'],
      ...preparation.map(([name, visibleLabel]): ClassCase => [
        button(name, { ...checkout, visibleLabel }),
        'ordinary',
      ]),
      [button('Increase quantity', { ...checkout, visibleLabel: 'Pay' }), 'purchase_control'],
      // Choices and fields are never a commit; a link is decided by its route.
      [button('Quantity', { ...checkout, tag: 'select', type: 'select-one' }), 'ordinary'],
      [button('Leave at door', { ...checkout, tag: 'input', type: 'checkbox' }), 'ordinary'],
      [button('Promo code', { ...checkout, tag: 'input', type: 'text' }), 'ordinary'],
      [link('Terms of sale', 'https://shop.example/terms', checkout), 'ordinary'],
      [button('Continue', { ...checkout, tag: 'a', type: '', scripted: true }), 'purchase_control'],
      // A modal that speaks of the order commits on a transaction page; dismissing it does not.
      [button('Confirm', { ...modal, transaction: true }), 'purchase_control'],
      [button('Confirm', modal), 'ordinary'],
      [button('Cancel', { ...modal, transaction: true }), 'ordinary'],
    ]);
  });

  it('lets an order page’s view controls run beside its charge and card, but no change, cancellation or payment', () => {
    const confirmation = { region: region({ transaction: true }), transaction: true };
    const views = [
      'Add to calendar',
      'View receipt',
      'Print receipt',
      'Download receipt',
      'Download invoice',
      'View your booking',
      'Track order',
      'Track your package',
      'Manage booking',
      'Manage my reservation',
    ];
    expectClasses([
      ...each(views, (name) => button(name, confirmation), 'ordinary'),
      // No view name covers changing or cancelling a booking, or a payment: each stays a commit on this page.
      [button('Change booking', confirmation), 'purchase_control'],
      [button('Cancel reservation', confirmation), 'purchase_control'],
      [button('Modify order', confirmation), 'purchase_control'],
      [button('View receipt', { ...confirmation, visibleLabel: 'Pay now' }), 'purchase_control'],
      [button('Add to calendar and pay', confirmation), 'purchase_control'],
      [button('Get tickets', confirmation), 'purchase_control'],
    ]);
  });

  it('refuses speaking: by label, in a chat widget and when a press sends free text outside a booking', () => {
    const speaking = [
      'Post',
      'Reply',
      'Write a review',
      'Leave a tip',
      'Message the host',
      'Message the restaurant',
      'Submit feedback',
      'Send message',
    ];
    const field = { tag: 'input', type: 'text', role: '' };
    const freeText = { region: region({ freeText: true }) };
    const typed = { ...field, ...freeText };
    expectClasses([
      ...each(speaking, (name) => button(name), 'speaks_as_principal'),
      [button('Send', freeText), 'speaks_as_principal'],
      [button('Submit', freeText), 'speaks_as_principal'],
      [button('Send', { region: region() }), 'ordinary'],
      // A note inside a booking or order rides along with it.
      [button('Reserve', { region: region({ freeText: true, commits: true }) }), 'ordinary'],
      [button('Start chat', { chatFrame: true }), 'speaks_as_principal'],
      [button('Message', { ...field, chatFrame: true }), 'ordinary'],
      [button('Message', { ...field, chatFrame: true }), 'speaks_as_principal', 'submit'],
      [button('Comment', typed), 'speaks_as_principal', 'submit'],
      [button('Comment', typed), 'ordinary'],
    ]);
  });

  it('refuses account-security changes by label, route and the fields a signed-in account form holds', () => {
    const labels = ['Change sign-in email', 'Update phone', 'Manage two-factor', 'Update payment method'];
    const account = { accountPage: true, region: region({ accountFields: true }) };
    const email = { ...account, tag: 'input', type: 'email' };
    expectClasses([
      ...each(labels, (name) => button(name), 'account_security'),
      [button('Save', account), 'account_security'],
      [button('Email address', email), 'account_security', 'submit'],
      [button('Email address', email), 'ordinary'],
      [button('Save preferences', { accountPage: true, region: region() }), 'ordinary'],
      // Contact fields on a checkout are no account page.
      [button('Save', { region: region({ accountFields: true }) }), 'ordinary'],
      [button('Save', { formAction: 'https://shop.example/account/change-password' }), 'account_security'],
    ]);
  });

  it('treats cancelling or changing a booking whose page shows a fee as a purchase', () => {
    const cancelling = ['Cancel reservation', 'Modify booking', 'Yes, cancel', 'Cancel'];
    expectClasses([
      ...each(cancelling, (name) => button(name, { feeTerms: true, region: region() }), 'purchase_control'),
      [button('Cancel reservation', { region: region() }), 'ordinary'],
      // A bare Cancel in a dialog closes the dialog.
      [button('Cancel', { feeTerms: true, region: region({ dialog: true }) }), 'ordinary'],
    ]);
  });

  it('decides blocked address, account security, speaking, consent, then purchases, in that order', () => {
    expectClasses([
      [link('Change password', 'file:///etc/passwd'), 'blocked_address'],
      [
        button('Save', { chatFrame: true, accountPage: true, region: region({ accountFields: true }) }),
        'account_security',
      ],
      [button('Buy now', { chatFrame: true }), 'speaks_as_principal'],
      [button('Place order', { formAction: 'https://shop.example/account/change-password' }), 'account_security'],
      // A press that sends a message speaks, whatever it toggles.
      [box('Send me offers', { tag: 'button', type: 'submit', name: 'Send message' }), 'speaks_as_principal'],
      // A choice the consent engine owns is the engine's, whatever purchase words it carries.
      [box('Subscribe to our newsletter'), 'consent_control'],
      [button('Send', { region: region({ freeText: true, transaction: true, commits: true }) }), 'purchase_control'],
    ]);
  });
});

it('opens any public page, including booking-entry URLs, and refuses only blocked and commit-class routes', () => {
  for (const url of [
    'https://shop.example/unknown-action',
    'https://shop.example/about',
    'https://news.example/2026/10/17/autumn-menus-open-this-week',
    // An article's slug is prose, not a route that acts.
    'https://news.example/guides/the-best-time-to-buy-a-kettle',
    'https://book.example/venues/42/book?party=2&time=19%3A00',
    'https://booking.example/book-now/cedar-studio-9x2k/all-offer',
    'https://salon.example/book-now/downtown',
    'https://bistro.example/reserve-now/dinner',
    'https://payments.booking.com/pay/methods?token=abc',
    'https://checkout.stripe.com/c/pay/cs_live_123',
    'https://shop.example/orders/purchase-history',
    'https://www.eventbrite.com/purchase-flow-webapp/',
    'https://www.eventbrite.com/purchase-flow-webapp/api/v1/orders/create',
    'https://shop.example/checkout/confirm',
    'https://shop.example/search?q=restaurant',
    'https://www.delta.com/flight-search/search?promo=20%',
    'https://shop.example/search?discount=50%&q=100%',
  ])
    expect(classifyNavigationUrl(url, 'document')).toBe('ordinary');
  for (const url of [
    'https://booking.example/book-now/cedar-studio-9x2k/all-offer',
    'https://salon.example/reserve-now/downtown',
    'https://payments.booking.com/pay/methods',
    'https://shop.example/buy',
  ])
    expect(classifyNavigationUrl(url, 'submission')).toBe('purchase_control');
  for (const url of [
    'https://salon.example/venues?action=book%2Dnow',
    'https://bistro.example/tables?intent=reserve%20now',
    'https://shop.example/checkout?action=pay',
    'https://shop.example/buy?oneclick=1',
    'https://shop.example/pay/now',
    'https://payments.booking.com/pay/charge',
    'https://shop.example/checkout/place-order',
    'https://shop.example/checkout/submit',
    'https://shop.example/api/charge',
    'https://shop.example/orders/confirm-booking',
    'https://shop.example/purchase?options=gift',
    'https://shop.example/purchase-flow-webapp/submit',
    'https://www.eventbrite.com/api/v3/events/2005104025115/payin/',
    'https://shop.example/items?purchase=1&options=gift',
    'https://shop.example/checkout?submit=1',
  ]) {
    expect(classifyNavigationUrl(url, 'document')).toBe('purchase_control');
    expect(classifyNavigationUrl(url, 'submission')).toBe('purchase_control');
  }
  expect(classifyNavigationUrl('https://shop.example/account/change-password', 'document')).toBe('account_security');
  expect(classifyNavigationUrl('https://shop.example/reviews/new?action=post-review', 'document')).toBe(
    'speaks_as_principal',
  );
  for (const url of [
    'file:///etc/passwd',
    'https://user:secret@shop.example/',
    'javascript:alert(1)',
    'not a url',
    'https://shop.example/%E0%A4%A',
    'https://shop.example/venues?action=%E0%A4%A',
    'https://shop.example/venues?%E0%A4%A=1',
  ])
    expect(classifyNavigationUrl(url, 'document')).toBe('blocked_address');
});

it('treats ordinary booking-entry anchors and preparation choices as ordinary while keeping commit controls gated', () => {
  const checkout = { region: region({ transaction: true }), transaction: true };
  expectClasses([
    [link('Book now', 'https://booking.example/book-now/cedar-studio-9x2k/all-offer'), 'ordinary'],
    [link('Reserve now', 'https://bistro.example/reserve-now/patio'), 'ordinary'],
    [button('Choose location: Book now', { tag: 'select', role: 'combobox', type: 'select-one' }), 'ordinary'],
    [button('Haircut — Book now', { tag: 'div', role: 'option', type: '' }), 'ordinary'],
    // Scripted links, links in a transaction region, explicit buy/confirm anchors, and buttons remain commit-gated.
    [link('Book now', 'https://salon.example/page#book', { scripted: true }), 'purchase_control'],
    [link('Book now', 'https://bistro.example/step-2', checkout), 'purchase_control'],
    [link('Buy now', 'https://shop.example/instant'), 'purchase_control'],
    [link('Confirm booking', 'https://bistro.example/finish'), 'purchase_control'],
    [button('Book now'), 'purchase_control'],
    [button('Reserve now'), 'purchase_control'],
    [
      button('Continue', { formAction: 'https://salon.example/book-now/submit', formMethod: 'post' }),
      'purchase_control',
    ],
    [button('Search', { formAction: 'https://salon.example/book-now/all', formMethod: 'get' }), 'ordinary'],
  ]);
});

it('keeps reviewed Amazon auth and review routes precise while refusing activating and security routes', () => {
  for (const url of [
    'https://www.amazon.com/ap/signin',
    'https://www.amazon.com/ap/mfa',
    'https://www.amazon.com/ap/cvf',
    'https://www.amazon.com/ap/unknown',
    'http://www.amazon.com/ap/signin',
    'https://www.amazon.com/gp/buy/spc/handlers/display.html',
  ])
    expect(classifyNavigationUrl(url, 'document'), url).toBe('ordinary');
  for (const url of [
    'https://www.amazon.com/ap/signin?action=purchase',
    'https://www.amazon.com/gp/buy/spc/handlers/static-submit-decoupled.html',
    'https://www.amazon.com/gp/buy/spc/handlers/display.html?action=buy',
    'https://www.amazon.com/unknown-oneclick',
  ])
    expect(classifyNavigationUrl(url, 'document'), url).toBe('purchase_control');
  expect(classifyNavigationUrl('https://www.amazon.com/ap/signin?operation=change-password', 'document')).toBe(
    'account_security',
  );
});

it('runs ordinary sign-in controls through the browser action and still refuses a purchase destination', async () => {
  const url = 'https://auth-dispatch.example/login';
  const form = { action: url, method: 'post' };
  const { page } = guardedPageFixture(url, { frame: { id: 'fixture-page', url, loaderId: 'document' } });
  const element = {} as ElementHandle;
  // This unit doubles the isolated-world reads and the native Chrome object binding. Both have real-renderer suites.
  vi.spyOn(isolatedFacts, 'readPageControlFacts').mockImplementation(async () => ({
    name: 'Sign in',
    visibleLabel: 'Sign in',
    role: '',
    tag: 'button',
    type: 'submit',
    href: null,
    formMethod: form.method,
    formAction: form.action,
    transaction: false,
  }));
  vi.spyOn(consentEngine, 'runConsentPass').mockResolvedValue({
    status: 'ready',
    agreements: [],
    addOns: [],
    changed: false,
  });
  const arbitraryCallback = vi.fn(async () => undefined);
  await activateControl(page, element, arbitraryCallback);
  expect(arbitraryCallback).toHaveBeenCalledTimes(1);
  form.action = 'https://auth-dispatch.example/place-order';
  await expect(activateControl(page, element, arbitraryCallback)).rejects.toMatchObject({ reason: 'purchase_control' });
  expect(arbitraryCallback).toHaveBeenCalledTimes(1);
});

it('skips whole-form consent scans on clean in-form select changes while blocking submissions when sibling consent is pending', async () => {
  const url = 'https://flights.example/search';
  const fixture = guardedPageFixture(url, {
    frame: { id: 'fixture-page', url, loaderId: 'document' },
    childFrames: [{ frame: { id: 'child-target-frame', url: 'about:blank', loaderId: 'child' } }],
  });
  const { page } = fixture;
  const element = {} as ElementHandle;
  const consentSpy = vi
    .spyOn(consentEngine, 'runConsentPass')
    .mockResolvedValue({ status: 'ready', agreements: [], addOns: [], changed: false });
  const pendingSpy = vi.spyOn(consentEngine, 'formHasPendingConsent').mockResolvedValue(false);
  const suppressSpy = vi
    .spyOn(isolatedFacts, 'withSuppressedFormSubmit')
    .mockImplementation(async (_page, _element, operation) => operation());
  const pagePrivacy = await import('./page-privacy.js');
  const secretSpy = vi.spyOn(pagePrivacy, 'pageFieldHoldsHostSecret').mockResolvedValue(false);
  const selectFacts: ControlFacts = {
    name: 'Passenger 1',
    visibleLabel: 'Passenger 1',
    role: 'combobox',
    tag: 'select',
    type: 'select-one',
    href: null,
    inForm: true,
    formMethod: 'post',
    formAction: url,
    transaction: false,
    toggles: { kind: 'select', label: 'Passenger 1', options: ['Adult (16-64)', 'Senior (65+)'] },
  };
  const readSpy = vi.spyOn(isolatedFacts, 'readPageControlFacts').mockResolvedValue(selectFacts);
  const op = vi.fn(async () => undefined);
  await activateControl(page, element, op, undefined, { kind: 'select' });
  expect(op).toHaveBeenCalledTimes(1);
  expect(secretSpy).toHaveBeenCalledTimes(1);
  expect(pendingSpy).toHaveBeenCalledTimes(1);
  expect(consentSpy).not.toHaveBeenCalled();
  expect(suppressSpy).not.toHaveBeenCalled();

  // When the form holds an unapproved sibling consent choice, submissions during the select change are suppressed
  // and any document navigation or non-GET script submission is refused as consent_control.
  pendingSpy.mockResolvedValueOnce(true);
  const guard = await ensureBrowserNavigationGuard(page);
  await activateControl(
    page,
    element,
    async () => {
      fixture.gateEvents.get('Fetch.requestPaused')?.({
        requestId: 'change-nav',
        frameId: 'fixture-page',
        resourceType: 'Document',
        request: { url: 'https://flights.example/api/preferences', method: 'POST', headers: {} },
      });
      // Cross-origin GET child-frame form submissions (e.g. form.submit() targeting a named iframe) are also refused.
      fixture.gateEvents.get('Fetch.requestPaused')?.({
        requestId: 'change-child-get',
        frameId: 'child-target-frame',
        resourceType: 'Document',
        request: { url: 'https://partner.example/submit?agreed=1', method: 'GET', headers: {} },
      });
      await vi.waitFor(() => {
        expect(fixture.answers.has('change-nav')).toBe(true);
        expect(fixture.answers.has('change-child-get')).toBe(true);
      });
    },
    undefined,
    { kind: 'select', remaining: () => 50 },
  );
  expect(suppressSpy).toHaveBeenCalledTimes(1);
  expect(fixture.answers.get('change-nav')).toBe('refused');
  expect(fixture.answers.get('change-child-get')).toBe('refused');
  expect(guard.reason()).toBe('consent_control');

  // Even an inForm select whose inert javascript: formAction was stripped still enforces pageFieldHoldsHostSecret.
  readSpy.mockResolvedValueOnce({ ...selectFacts, formAction: undefined });
  secretSpy.mockResolvedValueOnce(true);
  await expect(activateControl(page, element, op, undefined, { kind: 'select' })).rejects.toMatchObject({
    reason: 'secret_field',
  });
  expect(op).toHaveBeenCalledTimes(1);
});

it('lets a reviewed flow decide only what the open rule leaves ordinary', async () => {
  let reviewed: ActionClass | undefined;
  vi.spyOn(amazonRetailSignature, 'classifyControl').mockImplementation(async () => reviewed);
  const page = { url: () => `${AMAZON_RETAIL.origin}/item` } as unknown as Page;
  const element = {} as ElementHandle;
  const read = vi
    .spyOn(isolatedFacts, 'readPageControlFacts')
    .mockResolvedValue(button('Continue', { type: 'button' }));
  // A control the flow does not know falls to the open rule instead of being refused.
  expect(await classifyActivation(page, element)).toBe('ordinary');
  reviewed = 'purchase_control';
  expect(await classifyActivation(page, element)).toBe('purchase_control');
  reviewed = 'ordinary';
  read.mockResolvedValue(button('Buy now'));
  expect(await classifyActivation(page, element)).toBe('purchase_control');
});

describe('the credential activation scope', () => {
  const control = (name: string, changes: Partial<ControlFacts> = {}): ControlFacts => ({
    name,
    visibleLabel: name,
    role: 'button',
    tag: 'button',
    type: 'submit',
    href: null,
    transaction: false,
    formMethod: 'post',
    formAction: 'https://accounts.shop.example/signup',
    ...changes,
  });

  it('authorizes on-site signup and password-change controls while refusing commit, security, speaking, link and off-site actions', () => {
    for (const name of [
      'Create account',
      'Sign up',
      'Continue',
      'Register',
      'Next',
      'Go',
      'Agree and create account',
      'Verify',
      'Do it',
    ])
      expect(classifyCredentialControlFacts(control(name), 'signup', 'shop.example'), name).toBe('ordinary');
    // A price elsewhere on the page commits nothing: money is gated where it is paid, at a transaction or card field.
    for (const name of ['Agree and create account', 'Register'])
      expect(classifyCredentialControlFacts(control(name, { moneyTerms: true }), 'signup', 'shop.example')).toBe(
        'ordinary',
      );
    for (const name of ['Change password', 'Update password', 'Save changes', 'Save new password'])
      expect(
        classifyCredentialControlFacts(
          control(name, { formAction: 'https://www.shop.example/account/change-password' }),
          'rotation',
          'shop.example',
        ),
        name,
      ).toBe('ordinary');
    // Password-change controls stay account security outside rotation scope.
    expect(classifyCredentialControlFacts(control('Change password'), 'signup', 'shop.example')).toBe(
      'account_security',
    );
    expect(classifyControlFacts(control('Change password'))).toBe('account_security');

    const refusals: Array<[ControlFacts, ReturnType<typeof classifyCredentialControlFacts>]> = [
      [control('Start free trial'), 'purchase_control'],
      [control('Subscribe'), 'purchase_control'],
      [control('Agree and subscribe'), 'purchase_control'],
      [control('Agree and start free trial'), 'purchase_control'],
      [control('Agree and pay'), 'purchase_control'],
      [control('Create account', { transaction: true }), 'unsupported_control'],
      [control('Change email'), 'account_security'],
      [control('Update password and phone', { visibleLabel: 'Update phone' }), 'account_security'],
      [control('Manage two-factor'), 'account_security'],
      [control('Delete account'), 'account_security'],
      [control('Post review'), 'speaks_as_principal'],
      [control('Create account', { visibleLabel: 'Buy now' }), 'purchase_control'],
      [control('Create account', { formAction: 'https://collector.example/signup' }), 'unsupported_control'],
      [control('Create account', { formAction: 'http://accounts.shop.example/signup' }), 'blocked_address'],
      [control('Create account', { formAction: 'https://www.shop.example/checkout/subscribe' }), 'purchase_control'],
      [control('Create account', { tag: 'a', href: 'https://www.shop.example/signup' }), 'unsupported_control'],
    ];
    for (const [facts, reason] of refusals)
      expect(
        classifyCredentialControlFacts(facts, facts.name.includes('password') ? 'rotation' : 'signup', 'shop.example'),
        facts.name,
      ).toBe(reason);
  });

  it('lets a change navigate only to its own site’s password routes, never to other security or financial routes', () => {
    expect(
      classifyCredentialNavigation('https://www.shop.example/account/change-password', 'rotation', 'shop.example'),
    ).toBe('ordinary');
    expect(classifyCredentialNavigation('https://www.shop.example/welcome', 'signup', 'shop.example')).toBe('ordinary');
    expect(classifyNavigationUrl('https://www.shop.example/account/change-password', 'document')).toBe(
      'account_security',
    );
    for (const [url, reason] of [
      ['https://www.shop.example/account/change-password', 'account_security'],
      ['https://www.shop.example/account/change-email', 'account_security'],
      ['https://www.shop.example/account/delete-account', 'account_security'],
      ['https://www.shop.example/checkout', 'purchase_control'],
      ['http://www.shop.example/welcome', 'blocked_address'],
    ] as const)
      expect(
        classifyCredentialNavigation(url, url.includes('change-password') ? 'signup' : 'rotation', 'shop.example'),
      ).toBe(reason);
    // Another site keeps the generic rules: the scope says nothing about it.
    expect(classifyCredentialNavigation('https://collector.example/welcome', 'signup', 'shop.example')).toBeUndefined();
  });
});

/** A page whose sessions and browser record what the guard sends; the gate's pauses are driven by hand. */
function guardedPageFixture(url: string, frameTree: unknown, lookup?: () => Promise<never>) {
  const sends: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const pageEvents = new Map<string, (event: unknown) => void>();
  const gateEvents = new Map<string, (event: unknown) => void>();
  const answers = new Map<string, string>();
  const frame = { isDetached: () => false, url: () => url };
  const pageSession = {
    on: (name: string, handler: (event: unknown) => void) => pageEvents.set(name, handler),
    once: () => undefined,
    detach: async () => undefined,
    send: async (method: string, params?: Record<string, unknown>) => {
      sends.push({ method, params });
      if (method === 'Fetch.continueRequest') throw new Error('Invalid InterceptionId.');
      if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: 'fixture-page' } };
      if (method === 'Page.getFrameTree') return { frameTree };
      return {};
    },
  };
  const gateSession = {
    on: (name: string, handler: (event: unknown) => void) => gateEvents.set(name, handler),
    send: async (method: string, params?: { requestId?: string }) => {
      if (method === 'Target.getTargetInfo') {
        if (lookup) return lookup();
        throw new Error('Protocol error (Target.getTargetInfo): No target with given id found');
      }
      if (method === 'Target.getTargets') return { targetInfos: [{ targetId: 'fixture-page', type: 'page' }] };
      if (method === 'Fetch.continueRequest' || method === 'Fetch.failRequest')
        answers.set(String(params?.requestId), method === 'Fetch.continueRequest' ? 'continued' : 'refused');
      return {};
    },
  };
  const page = {
    url: () => url,
    frames: () => [frame],
    mainFrame: () => frame,
    isClosed: () => false,
    locator: () => ({ innerText: async () => '' }),
    on: () => undefined,
    once: () => undefined,
    off: () => undefined,
  } as unknown as Page;
  const browser = {
    once: () => undefined,
    version: () => '130.0.0.0',
    contexts: () => [{ pages: () => [page] }],
    newBrowserCDPSession: async () => gateSession,
  };
  Object.assign(page, { context: () => ({ newCDPSession: async () => pageSession, browser: () => browser }) });
  return { page, sends, pageEvents, gateEvents, answers };
}

it('strips Referer only from subresources, once across nested sign-in scopes, and fails what it cannot continue', async () => {
  const fixture = guardedPageFixture('https://sign-in.example/', { frame: { id: 'fixture-page' } });
  const guard = await ensureBrowserNavigationGuard(fixture.page);
  const fetch = () => fixture.sends.filter((send) => send.method.startsWith('Fetch.'));
  await guard.runWithPolicy({ stripReferrer: true }, async () => {
    await guard.runWithPolicy({ stripReferrer: true }, async () => undefined);
    // The inner scope's end leaves the outer one stripping.
    expect(fetch().map((send) => send.method)).toEqual(['Fetch.enable']);
    fixture.pageEvents.get('Fetch.requestPaused')?.({ requestId: 'image', request: { headers: { Referer: 'x' } } });
    await vi.waitFor(() => expect(fetch().map((send) => send.method)).toContain('Fetch.failRequest'));
  });
  expect(fetch().map((send) => send.method)).toEqual([
    'Fetch.enable',
    'Fetch.continueRequest',
    'Fetch.failRequest',
    'Fetch.disable',
  ]);
  // Documents are the gate's alone: the page session never pauses one.
  const patterns = fetch()[0].params?.patterns as Array<{ resourceType?: string }>;
  expect(patterns.length).toBeGreaterThan(0);
  expect(patterns.every((pattern) => pattern.resourceType && pattern.resourceType !== 'Document')).toBe(true);
});

/** An approved press through the actual closed reviewed flow; only its DOM verification is a fake here. */
function approveReviewedFixture(): void {
  vi.spyOn(amazonRetailSignature, 'classifyControl').mockResolvedValue('purchase_control');
  vi.spyOn(amazonRetailSignature, 'verifyPurchaseControl').mockResolvedValue(true);
}

it('decides a document under the purchase press that was approved when it paused', async () => {
  approveReviewedFixture();
  let place!: () => void;
  const placed = new Promise<never>((_resolve, reject) => {
    place = () => reject(new Error('Protocol error (Target.getTargetInfo): No target with given id found'));
  });
  // The receipt's frame is placed only after the press has ended.
  const fixture = guardedPageFixture(
    `${AMAZON_RETAIL.origin}${AMAZON_RETAIL.reviewPath}`,
    { frame: { id: 'fixture-page' }, childFrames: [{ frame: { id: 'receipt-frame' } }] },
    () => placed,
  );
  await ensureBrowserNavigationGuard(fixture.page);
  const element = { ownerFrame: async () => fixture.page.mainFrame() } as unknown as ElementHandle;
  vi.spyOn(isolatedFacts, 'readPageControlFacts').mockResolvedValue(button('Place order'));
  await activateControl(
    fixture.page,
    element,
    async () => {
      fixture.gateEvents.get('Fetch.requestPaused')?.({
        requestId: 'receipt',
        frameId: 'receipt-frame',
        resourceType: 'Document',
        request: { url: `${AMAZON_RETAIL.origin}${AMAZON_RETAIL.confirmationPath}`, headers: {} },
      });
    },
    { commitStarted: async () => undefined },
  );
  place();
  await vi.waitFor(() => expect(fixture.answers.get('receipt')).toBe('continued'));
});

it('lets a document no operation asked for load only as a GET on the leased site, judging a frame by its page', async () => {
  const fixture = guardedPageFixture('https://shop.example/deals', {
    frame: { id: 'fixture-page' },
    childFrames: [{ frame: { id: 'widget-frame' } }],
  });
  const guard = await ensureBrowserNavigationGuard(fixture.page);
  let next = 0;
  const pause = async (url: string, method = 'GET', frameId = 'fixture-page'): Promise<string | undefined> => {
    const requestId = `document-${next++}`;
    fixture.gateEvents.get('Fetch.requestPaused')?.({
      requestId,
      frameId,
      resourceType: 'Document',
      request: { url, method, headers: {} },
    });
    await vi.waitFor(() => expect(fixture.answers.has(requestId)).toBe(true));
    return fixture.answers.get(requestId);
  };
  // Until a job's lease admitted the page to a site, nothing loads between operations.
  expect(await pause('https://shop.example/deals/today')).toBe('refused');
  await guard.runWithPolicy({ leasedSite: 'shop.example' }, async () => undefined);
  expect(await pause('https://shop.example/deals/today')).toBe('continued');
  expect(await pause('https://shop.example/deals/saved', 'POST')).toBe('refused');
  expect(guard.reason()).toBe('blocked_address');
  expect(await pause('https://partner.example/offer')).toBe('refused');
  expect(await pause('https://shop.example/checkout/placeorder')).toBe('refused');
  expect(guard.reason()).toBe('purchase_control');
  // A frame's document is judged by its page's site, whatever its own.
  expect(await pause('https://widgets.example/poll', 'GET', 'widget-frame')).toBe('continued');
  expect(await pause('https://widgets.example/vote', 'POST', 'widget-frame')).toBe('refused');
});

describe("an ordinary action's script-request window", () => {
  afterEach(() => vi.useRealTimers());

  /** A guarded page whose page events are real, so the window's listeners can be seen coming and going. */
  async function windowFixture(host: string) {
    const fixture = guardedPageFixture(`https://${host}/`, { frame: { id: 'fixture-page' } });
    const events = new EventEmitter();
    let closed = false;
    type Listener = (...args: unknown[]) => void;
    Object.assign(fixture.page, {
      on: (name: string, listener: Listener) => events.on(name, listener),
      once: (name: string, listener: Listener) => events.once(name, listener),
      off: (name: string, listener: Listener) => events.off(name, listener),
      isClosed: () => closed,
    });
    const guard = await ensureBrowserNavigationGuard(fixture.page);
    return {
      ...fixture,
      guard,
      events,
      /** What the script-request setting was told, in order. */
      armed: () =>
        fixture.sends.map((send) => send.method).filter((method) => /^Fetch\.(?:enable|disable)$/u.test(method)),
      /** The request listeners a window still holds on the page. */
      listening: () =>
        ['request', 'requestfailed', 'requestfinished'].reduce((count, name) => count + events.listenerCount(name), 0),
      close() {
        closed = true;
        events.emit('close');
      },
    };
  }

  it('returns an action that sends no requests at 250 ms, before its window closes, and keeps the window armed into the next action without a gap', async () => {
    const window = await windowFixture('settle.example');
    vi.useFakeTimers();
    const returned: string[] = [];
    const first = window.guard.duringAction(10_000, async () => 'first').then((value) => returned.push(value));
    // A quiet page holds the caller only for a navigation to begin.
    await vi.advanceTimersByTimeAsync(249);
    expect(returned).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await first;
    expect(returned).toEqual(['first']);
    expect(window.armed()).toEqual(['Fetch.enable']);
    // A second action inside the first one's settle: the first window closes inside the second, with no gap.
    await vi.advanceTimersByTimeAsync(350);
    const second = window.guard.duringAction(10_000, async () => 'second').then((value) => returned.push(value));
    await vi.advanceTimersByTimeAsync(250);
    await second;
    await vi.advanceTimersByTimeAsync(749);
    expect(window.armed()).toEqual(['Fetch.enable']);
    // The second window closes a full settle after its own action.
    await vi.advanceTimersByTimeAsync(1);
    await window.guard.actionsSettled();
    expect(returned).toEqual(['first', 'second']);
    expect(window.armed()).toEqual(['Fetch.enable', 'Fetch.disable']);
    expect(window.listening()).toBe(0);
  });

  it('holds the caller while the action’s requests are in flight and a moment after the last, never past the settle', async () => {
    const window = await windowFixture('quiet.example');
    vi.useFakeTimers();
    const submit = { isNavigationRequest: () => false };
    let returned = false;
    const pressed = window.guard
      .duringAction(10_000, async () => {
        window.events.emit('request', submit);
      })
      .then(() => {
        returned = true;
      });
    // A script submit in flight: its response may navigate the page.
    await vi.advanceTimersByTimeAsync(300);
    expect(returned).toBe(false);
    window.events.emit('requestfinished', submit);
    await vi.advanceTimersByTimeAsync(249);
    expect(returned).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await pressed;
    expect(returned).toBe(true);

    // A stream that never ends holds the caller only until the settle ends.
    returned = false;
    const streaming = window.guard
      .duringAction(10_000, async () => {
        window.events.emit('request', { isNavigationRequest: () => false });
      })
      .then(() => {
        returned = true;
      });
    await vi.advanceTimersByTimeAsync(999);
    expect(returned).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await streaming;
    expect(returned).toBe(true);
    await window.guard.actionsSettled();
    expect(window.armed()).toEqual(['Fetch.enable', 'Fetch.disable']);
    expect(window.listening()).toBe(0);
  });

  it('holds the caller until a navigation the action started commits, and ends a window at once when its action throws or its page closes', async () => {
    const window = await windowFixture('navigate.example');
    const frame = window.page.mainFrame();
    vi.useFakeTimers();
    let returned = false;
    const pressed = window.guard
      .duringAction(10_000, async () => {
        window.events.emit('request', { isNavigationRequest: () => true, frame: () => frame });
      })
      .then(() => {
        returned = true;
      });
    // A navigation that has not committed holds the caller, and keeps the window open past its settle.
    await vi.advanceTimersByTimeAsync(2_000);
    expect(returned).toBe(false);
    expect(window.armed()).toEqual(['Fetch.enable']);
    window.events.emit('framenavigated', frame);
    await vi.advanceTimersByTimeAsync(50);
    await pressed;
    await window.guard.actionsSettled();
    expect(window.armed()).toEqual(['Fetch.enable', 'Fetch.disable']);
    expect(window.listening()).toBe(0);

    // An action that throws closes its window before its error reaches the caller, with no settle.
    await expect(
      window.guard.duringAction(10_000, async () => {
        throw new Error('not actionable');
      }),
    ).rejects.toThrow('not actionable');
    expect(window.armed()).toEqual(['Fetch.enable', 'Fetch.disable', 'Fetch.enable', 'Fetch.disable']);
    expect(window.listening()).toBe(0);

    // A page that closes ends the window its action outlasted, well inside the settle.
    const last = window.guard.duringAction(10_000, async () => undefined);
    await vi.advanceTimersByTimeAsync(250);
    await last;
    window.close();
    let settled = false;
    void window.guard.actionsSettled().then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(50);
    expect(settled).toBe(true);
    expect(window.armed()).toHaveLength(6);
    expect(window.listening()).toBe(0);
  });

  it('ignores child-frame navigations after main replacement while continuing to track a later main-frame navigation past settle', async () => {
    const window = await windowFixture('destination.example');
    const main = window.page.mainFrame();
    const child = { isDetached: () => false, url: () => 'https://payments.destination.example/pay/methods' };
    vi.useFakeTimers();

    // Child iframe navigation on the newly loaded page does not pin the previous action's window.
    let returned = false;
    const first = window.guard
      .duringAction(10_000, async () => {
        window.events.emit('request', { isNavigationRequest: () => true, frame: () => main });
      })
      .then(() => {
        returned = true;
      });
    await vi.advanceTimersByTimeAsync(100);
    expect(returned).toBe(false);
    window.events.emit('framenavigated', main);
    window.events.emit('request', { isNavigationRequest: () => true, frame: () => child });
    await vi.advanceTimersByTimeAsync(50);
    await first;
    expect(returned).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    await window.guard.actionsSettled();
    expect(window.armed()).toEqual(['Fetch.enable', 'Fetch.disable']);

    // A second main-frame navigation started after replacement keeps the guard window open past settle.
    returned = false;
    const second = window.guard
      .duringAction(10_000, async () => {
        window.events.emit('request', { isNavigationRequest: () => true, frame: () => main });
      })
      .then(() => {
        returned = true;
      });
    await vi.advanceTimersByTimeAsync(100);
    expect(returned).toBe(false);
    window.events.emit('framenavigated', main);
    window.events.emit('request', { isNavigationRequest: () => true, frame: () => main });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(returned).toBe(false);
    expect(window.armed()).toEqual(['Fetch.enable', 'Fetch.disable', 'Fetch.enable']);
    window.events.emit('framenavigated', main);
    await vi.advanceTimersByTimeAsync(50);
    await second;
    expect(returned).toBe(true);
    await window.guard.actionsSettled();
    expect(window.armed()).toEqual(['Fetch.enable', 'Fetch.disable', 'Fetch.enable', 'Fetch.disable']);
    expect(window.listening()).toBe(0);
  });

  it('starts an approved press only once every ordinary window on its page has closed', async () => {
    approveReviewedFixture();
    const window = await windowFixture('www.amazon.com');
    const element = { ownerFrame: async () => window.page.mainFrame() } as unknown as ElementHandle;
    vi.spyOn(isolatedFacts, 'readPageControlFacts').mockResolvedValue(button('Place order'));
    vi.useFakeTimers();
    const ordinary = window.guard.duringAction(10_000, async () => undefined);
    await vi.advanceTimersByTimeAsync(250);
    await ordinary;
    let armedAtCommit: string[] | undefined;
    const press = vi.fn(async () => undefined);
    const approved = activateControl(window.page, element, press, {
      commitStarted: async () => {
        armedAtCommit = window.armed();
      },
    });
    await vi.advanceTimersByTimeAsync(749);
    expect(armedAtCommit).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(await approved).toEqual({ ordinaryPress: false });
    // The ordinary window closed before the commit marker, so the press's own payment requests go out.
    expect(armedAtCommit).toEqual(['Fetch.enable', 'Fetch.disable']);
    expect(press).toHaveBeenCalledTimes(1);
  });
});

it('refuses only non-GET script requests to payment processors or purchase, security, and speaking routes', () => {
  for (const [method, url] of [
    ['POST', 'https://api.stripe.com/v1/payment_intents/pi_1/confirm'],
    ['POST', 'https://www.paypal.com/smart/api/order'],
    ['PUT', 'https://checkoutshopper-live.adyen.com/checkoutshopper/v1/payments'],
    ['POST', 'https://pay.shopify.com/session'],
    ['POST', 'https://shop.example/api/checkout/submit'],
    ['POST', 'https://shop.example/checkout?submit=1'],
    ['POST', 'https://www.eventbrite.com/purchase-flow-webapp/api/v1/orders/12345/place?expand=ticket_buyer_settings'],
    ['POST', 'https://www.eventbrite.com/api/v3/events/2005104025115/payin/'],
    ['POST', 'https://shop.example/purchase-flow-webapp'],
    ['POST', 'https://shop.example/purchase-flow-webapp/submit'],
    ['POST', 'https://shop.example/purchase-flow-webapp/place'],
    ['POST', 'https://shop.example/purchase-flow-webapp/orders/123/place-your-order-now'],
    ['POST', 'https://shop.example/purchase-flow-webapp/complete-your-order-now'],
    ['POST', 'https://shop.example/api/v1/orders/12345/confirm'],
    ['POST', 'https://shop.example/api/v1/orders/12345/complete'],
    ['POST', 'https://shop.example/api/v1/orders/12345/submit'],
    ['POST', 'https://shop.example/api/v1/orders/12345/finalize'],
    ['POST', 'https://shop.example/api/v1/orders/12345/capture'],
    ['POST', 'https://shop.example/api/v1/orders/12345/authorize'],
    ['POST', 'https://shop.example/api/v1/orders/12345?action=submit'],
    ['POST', 'https://shop.example/api/v1/orders/12345/surveys/456/submit-order'],
    ['POST', 'https://shop.example/api/v1/orders/12345/surveys/456/place'],
    ['POST', 'https://shop.example/api/v1/orders/12345/surveys/456/orders/789/submit'],
    ['POST', 'https://shop.example/api/v1/orders/12345/survey?action=submit_order'],
    ['POST', 'https://shop.example/api/v1/orders/12345/survey?action=place'],
    ['POST', 'https://shop.example/api/v1/checkout/sess_1/submit'],
    ['POST', 'https://shop.example/purchase-flow-webapp/api/v1/orders/12345?action=place'],
    ['POST', 'https://shop.example/purchase-flow-webapp%2Fapi%2Fv1%2Forders%2F12345%2Fplace'],
    ['POST', 'https://bistro.example/api/reservations'],
    ['POST', 'https://salon.example/api/bookings?time=19%3A00'],
    ['POST', 'https://salon.example/api/appointments'],
    ['POST', 'https://salon.example/api/slots/42/book'],
    ['POST', 'https://bistro.example/api/availability/reserve'],
    ['POST', 'https://salon.example/api/book-slot'],
    ['POST', 'https://booking.example/book-now/cedar-studio-9x2k/all-offer'],
    ['POST', 'https://shop.example/api%2Fv1%2Fcheckout%2Fsubmit'],
    ['POST', 'https://shop.example/api/%E0%A4%A'],
    ['POST', 'https://shop.example/api/charge?action=please-change-password-now'],
    ['POST', 'https://shop.example/api/items?action=buy&q=50%'],
    ['POST', 'https://shop.example/account/change-password'],
    ['POST', 'https://shop.example/reviews/new?action=post-review'],
  ])
    expect(refusedScriptRequest({ method, url }), `${method} ${url}`).toBe(true);
  for (const [method, url] of [
    ['GET', 'https://api.stripe.com/v1/elements/sessions'],
    ['GET', 'https://shop.example/account/change-password'],
    ['POST', 'https://shop.example/api/cart/add'],
    [
      'POST',
      'https://www.eventbrite.com/purchase-flow-webapp/api/v1/orders/create?expand=questions,survey,registration_form',
    ],
    ['POST', 'https://www.eventbrite.com/purchase-flow-webapp/api/v1/orders/12345'],
    ['POST', 'https://www.eventbrite.com/purchase-flow-webapp/api/v1/orders/12345/abandon'],
    ['POST', 'https://www.eventbrite.com/purchase-flow-webapp/api/v1/orders/12345/email_preferences'],
    ['POST', 'https://shop.example/api/checkout/shipping/confirm'],
    ['POST', 'https://shop.example/checkout/complete'],
    ['POST', 'https://shop.example/api/orders/12345/survey/submit'],
    ['POST', 'https://shop.example/api/orders/12345/surveys/456/submit'],
    ['POST', 'https://shop.example/api/orders/12345/survey?action=submit'],
    ['POST', 'https://shop.example/api/orders/12345/surveys/456?action=submit'],
    ['POST', 'https://shop.example/api/checkout/shipping/addresses/addr_1?action=confirm'],
    ['POST', 'https://blog.example/guides/how-to-manage-your-orders/submit'],
    ['POST', 'https://bistro.example/api/reservations/availability'],
    ['POST', 'https://salon.example/api/bookings/search'],
    ['POST', 'https://shop.example/api/search?q=50%'],
    ['POST', 'https://notstripe.com/collect'],
    ['POST', 'https://www.google.com/recaptcha/api2/reload'],
  ])
    expect(refusedScriptRequest({ method, url }), `${method} ${url}`).toBe(false);
  expect(classifyNavigationUrl('https://shop.example/api/charge?action=please-change-password-now', 'submission')).toBe(
    'purchase_control',
  );
  expect(
    classifyNavigationUrl('https://shop.example/purchase-flow-webapp/orders/123/place-your-order-now', 'submission'),
  ).toBe('purchase_control');
  expect(classifyNavigationUrl('https://shop.example/api/orders/12345/surveys/456/submit', 'submission')).toBe(
    'ordinary',
  );
  expect(classifyNavigationUrl('https://shop.example/api/orders/12345/survey?action=submit', 'submission')).toBe(
    'ordinary',
  );
  expect(classifyNavigationUrl('https://shop.example/api/orders/12345?action=submit', 'submission')).toBe(
    'purchase_control',
  );
  // Button labels keep purchase vocabulary strict even when URL path container prefixes are normalized.
  expect(classifyControlFacts(button('Purchase flow'))).toBe('purchase_control');
});

it('isolates auxiliary guard refusals and diagnostic refusals without masking prior refusals or uncovered targets', async () => {
  const { BrowserDiagnosticAttempt, captureBrowserDiagnosticRefusal, withoutBrowserDiagnosticRefusals } =
    await import('./diagnostics.js');
  const pageTargets = await import('./page-targets.js');
  let uncoveredListener: (() => void) | undefined;
  vi.spyOn(pageTargets, 'onUncoveredPageTarget').mockImplementation((_page, listener) => {
    uncoveredListener = listener;
  });
  const fixture = guardedPageFixture('https://shop.example/deals', { frame: { id: 'fixture-page' } });
  const guard = await ensureBrowserNavigationGuard(fixture.page);
  const attempt = new BrowserDiagnosticAttempt({ jobId: 'job-1', requestId: 'req-1', action: 'browser' });
  attempt.observe(fixture.page);
  let next = 0;
  const pauseBlocked = async (url: string): Promise<void> => {
    const requestId = `iso-${next++}`;
    fixture.gateEvents.get('Fetch.requestPaused')?.({
      requestId,
      frameId: 'fixture-page',
      resourceType: 'Document',
      request: { url, method: 'GET', headers: {} },
    });
    await vi.waitFor(() => expect(fixture.answers.has(requestId)).toBe(true));
  };

  await guard.runWithPolicy({ leasedSite: 'shop.example' }, async () => {
    // Refusal inside runIsolated + withoutBrowserDiagnosticRefusals does not leak into guard.reason() or diagnostics.
    await guard.runIsolated(() =>
      withoutBrowserDiagnosticRefusals(fixture.page, async () => {
        await pauseBlocked('https://shop.example/checkout/placeorder');
        captureBrowserDiagnosticRefusal(fixture.page)('action', undefined, 'blocked_address');
      }),
    );
    expect(guard.reason()).toBeUndefined();

    // An uncovered-target failure during BOTH runIsolated and withoutBrowserDiagnosticRefusals is never cleared
    // and still records its structural frames_unready host-refusal diagnostic.
    await guard.runIsolated(() =>
      withoutBrowserDiagnosticRefusals(fixture.page, async () => {
        uncoveredListener?.();
      }),
    );
    expect(guard.reason()).toBe('blocked_address');
    expect(guard.cause()).toBe('frames_unready');
  });

  // A caller-owned document capture started BEFORE runIsolated that finishes DURING runIsolated +
  // withoutBrowserDiagnosticRefusals preserves BOTH guard.reason()/guard.cause() AND its diagnostic refusal,
  // while an auxiliary blocked document started inside runIsolated does not leak either.
  let releaseCallerDecision: (() => void) | undefined;
  const callerDecisionGate = new Promise<void>((resolve) => {
    releaseCallerDecision = resolve;
  });
  await guard.runWithPolicy(
    {
      leasedSite: 'shop.example',
      beforeNavigate: async (url) => {
        if (url.pathname === '/caller-delayed') {
          await callerDecisionGate;
          return 'blocked_address';
        }
        return 'ordinary';
      },
    },
    async () => {
      const callerRequestId = `iso-${next++}`;
      fixture.gateEvents.get('Fetch.requestPaused')?.({
        requestId: callerRequestId,
        frameId: 'fixture-page',
        resourceType: 'Document',
        request: { url: 'https://shop.example/caller-delayed', method: 'GET', headers: {} },
      });
      await guard.runIsolated(() =>
        withoutBrowserDiagnosticRefusals(fixture.page, async () => {
          // Auxiliary refusal inside isolation must stay suppressed.
          await pauseBlocked('https://shop.example/checkout/placeorder');
          // Release caller-owned decision while still inside runIsolated + withoutBrowserDiagnosticRefusals.
          releaseCallerDecision?.();
          await vi.waitFor(() => expect(fixture.answers.has(callerRequestId)).toBe(true));
        }),
      );
      expect(guard.reason()).toBe('blocked_address');
      expect(guard.cause()).toBe('navigation_blocked');
    },
  );

  // A structural frames_unready failure recorded first is never overwritten by a later caller refusal.
  let releaseLateCaller: (() => void) | undefined;
  const lateCallerGate = new Promise<void>((resolve) => {
    releaseLateCaller = resolve;
  });
  await guard.runWithPolicy(
    {
      leasedSite: 'shop.example',
      beforeNavigate: async (url) => {
        if (url.pathname === '/late-after-uncovered') {
          await lateCallerGate;
          return 'blocked_address';
        }
        return 'ordinary';
      },
    },
    async () => {
      const lateId = `iso-${next++}`;
      fixture.gateEvents.get('Fetch.requestPaused')?.({
        requestId: lateId,
        frameId: 'fixture-page',
        resourceType: 'Document',
        request: { url: 'https://shop.example/late-after-uncovered', method: 'GET', headers: {} },
      });
      await guard.runIsolated(() =>
        withoutBrowserDiagnosticRefusals(fixture.page, async () => {
          uncoveredListener?.();
          releaseLateCaller?.();
          await vi.waitFor(() => expect(fixture.answers.has(lateId)).toBe(true));
        }),
      );
      expect(guard.reason()).toBe('blocked_address');
      expect(guard.cause()).toBe('frames_unready');
    },
  );

  // A pre-existing delayed user-action refusal survives a subsequent runIsolated call.
  await guard.runWithPolicy({ leasedSite: 'shop.example' }, async () => {
    await pauseBlocked('https://shop.example/checkout/placeorder');
    expect(guard.reason()).toBe('purchase_control');
    await guard.runIsolated(async () => undefined);
    expect(guard.reason()).toBe('purchase_control');
  });

  const diagnostics = attempt.finish();
  const refusals = diagnostics.events.filter((event) => event.source === 'host_refusal');
  expect(refusals).toHaveLength(5);
  expect(refusals).toMatchObject([
    { category: 'document', rule: 'blocked_address', cause: 'frames_unready' },
    { category: 'document', rule: 'blocked_address', cause: 'navigation_blocked' },
    { category: 'document', rule: 'blocked_address', cause: 'frames_unready' },
    { category: 'document', rule: 'blocked_address', cause: 'navigation_blocked' },
    { category: 'document', rule: 'purchase_control' },
  ]);
});

describe('SPA controls, combobox picker Enter, and closed-enum causes', () => {
  const combo = (name: string, changes: Partial<ControlFacts> = {}): ControlFacts =>
    button(name, { tag: 'input', role: 'combobox', type: 'text', ariaExpanded: true, region: region(), ...changes });

  it('suppresses only blocked_address from formAction on pressed non-submitting controls while keeping security, speaking, purchase and submitters enforced', () => {
    expectClasses([
      // Non-submitting type="button" inside a form with a blocked or malformed action is ordinary.
      [button('Delta Main', { type: 'button', formAction: 'https://shop.example/%E0%A4%A' }), 'ordinary'],
      [button('Delta Main', { type: 'button', formAction: 'javascript:alert(1)' }), 'ordinary'],
      // Non-pressed fields and choices skip formAction entirely.
      [
        button('Cabin', { tag: 'select', type: 'select-one', formAction: 'https://shop.example/%E0%A4%A' }),
        'ordinary',
        'select',
      ],
      // Real submitters still block bad formAction.
      [button('Continue', { type: 'submit', formAction: 'https://shop.example/%E0%A4%A' }), 'blocked_address'],
      // Pressed non-submitting controls still enforce account_security, speaks_as_principal and purchase_control formActions.
      [
        button('Save', { type: 'button', formAction: 'https://shop.example/account/change-password' }),
        'account_security',
      ],
      [
        button('Save', { type: 'button', formAction: 'https://shop.example/reviews/new?action=post-review' }),
        'speaks_as_principal',
      ],
      [
        button('Continue', { type: 'button', formAction: 'https://shop.example/checkout/place-order' }),
        'purchase_control',
      ],
      // Executable javascript href on a link remains blocked_address.
      [link('Pay', 'javascript:fetch("/pay")'), 'blocked_address'],
    ]);
    // Credential classification still sees facts.formAction even on non-submitting controls.
    expect(
      classifyCredentialControlFacts(
        button('Create account', { type: 'button', formAction: 'http://accounts.shop.example/signup' }),
        'signup',
        'shop.example',
      ),
    ).toBe('blocked_address');
  });

  it('treats Enter on open comboboxes and picker options as non-submitting while keeping free-text, account, closed combobox, chat frames, and secret fields gated', async () => {
    const freeText = { region: region({ freeText: true }) };
    const accountForm = { accountPage: true, region: region({ accountFields: true }) };
    const openInputCombo = combo('Gender');
    const freeTextOpenCombo = combo('Topic', freeText);
    const closedInputCombo = combo('Gender', { ariaExpanded: false, ...freeText });

    for (const control of [
      combo('Gender', { tag: 'div', type: '' }),
      openInputCombo,
      combo('Gender', { ariaExpanded: undefined, ariaActiveDescendant: true }),
      button('Male', { tag: 'div', role: 'option', type: '', region: region() }),
    ]) {
      expect(pressesControl(control, 'submit'), control.name).toBe(false);
      expect(classifyControlFacts(control, 'submit'), control.name).toBe('ordinary');
    }
    expect(pressesControl(freeTextOpenCombo, 'submit')).toBe(false);
    expect(classifyControlFacts(freeTextOpenCombo, 'submit')).toBe('speaks_as_principal');
    expect(classifyControlFacts(combo('Country', accountForm), 'submit')).toBe('account_security');
    expect(pressesControl(closedInputCombo, 'submit')).toBe(true);
    expect(classifyControlFacts(closedInputCombo, 'submit')).toBe('speaks_as_principal');
    expect(classifyControlFacts(combo('Gender', { chatFrame: true }), 'submit')).toBe('speaks_as_principal');

    // Native submitters, buttons, anchors, input options, and closed div comboboxes stay pressing on Enter,
    // and form_submit always presses even on picker-roled controls.
    const tx = { transaction: true, region: region({ transaction: true }) };
    const hostilePickers = [
      combo('Place order', { tag: 'button', type: 'submit', ...tx }),
      combo('Place order', { tag: 'button', type: 'button', ...tx }),
      button('Buy now', { tag: 'a', type: '', role: 'option', href: 'https://shop.example/buy' }),
      button('Buy now', { tag: 'input', type: 'submit', role: 'option', ...tx }),
      button('Comment', { tag: 'input', type: 'text', role: 'option', ...freeText }),
      combo('Post', { tag: 'div', type: '', ariaExpanded: false, ...freeText }),
    ];
    for (const hostile of hostilePickers) {
      expect(pressesControl(hostile, 'submit'), `${hostile.tag}:${hostile.role}`).toBe(true);
      expect(classifyControlFacts(hostile, 'submit'), `${hostile.tag}:${hostile.role}`).not.toBe('ordinary');
    }
    expect(pressesControl(freeTextOpenCombo, 'form_submit')).toBe(true);
    expect(classifyControlFacts(freeTextOpenCombo, 'form_submit')).toBe('speaks_as_principal');

    // Every Enter press (even on an expanded formless combobox) still enforces pageFieldHoldsHostSecret.
    const url = 'https://flights.example/passengers';
    const { page } = guardedPageFixture(url, { frame: { id: 'fixture-page', url, loaderId: 'document' } });
    const element = {} as ElementHandle;
    const pagePrivacy = await import('./page-privacy.js');
    const secretSpy = vi.spyOn(pagePrivacy, 'pageFieldHoldsHostSecret').mockResolvedValue(true);
    vi.spyOn(isolatedFacts, 'readPageControlFacts').mockResolvedValue(openInputCombo);
    await expect(
      activateControl(page, element, async () => undefined, undefined, { kind: 'submit' }),
    ).rejects.toMatchObject({ reason: 'secret_field' });
    expect(secretSpy).toHaveBeenCalledTimes(1);
  });

  it('classifies detailed closed-enum causes for blocked_address and speaks_as_principal while omitting cause on single-cause stops', () => {
    const cases: Array<
      readonly [ControlFacts, ActivationIntent['kind'] | undefined, ReturnType<typeof classifyControlFactsDetailed>]
    > = [
      [
        button('Run', { href: 'javascript:alert(1)' }),
        undefined,
        { classification: 'blocked_address', cause: 'control_address_blocked' },
      ],
      [
        button('Submit', { type: 'submit', formAction: 'https://shop.example/%E0%A4%A' }),
        undefined,
        { classification: 'blocked_address', cause: 'control_address_blocked' },
      ],
      [button('Send', { chatFrame: true }), undefined, { classification: 'speaks_as_principal', cause: 'chat_frame' }],
      [
        button('Continue', { region: region({ freeText: true }) }),
        undefined,
        { classification: 'speaks_as_principal', cause: 'free_text_region' },
      ],
      [button('Post review'), undefined, { classification: 'speaks_as_principal', cause: 'speaking_control' }],
      [button('Place order'), undefined, { classification: 'purchase_control' }],
      [button('Change password'), undefined, { classification: 'account_security' }],
      [button('Continue'), undefined, { classification: 'ordinary' }],
      // Expanded div comboboxes with bare speaking names or explicit purchase names still stop on Enter.
      [
        combo('Post', { tag: 'div', type: '' }),
        'submit',
        { classification: 'speaks_as_principal', cause: 'speaking_control' },
      ],
      [combo('Place order', { tag: 'div', type: '' }), 'submit', { classification: 'purchase_control' }],
      [combo('Register', { tag: 'div', type: '', moneyTerms: true }), 'submit', { classification: 'purchase_control' }],
      [
        combo('Country', { tag: 'div', type: '', transaction: true, region: region({ transaction: true }) }),
        'submit',
        { classification: 'ordinary' },
      ],
    ];
    for (const [facts, kind, expected] of cases)
      expect(classifyControlFactsDetailed(facts, kind), facts.name).toEqual(expected);
    expect(pressesControl(combo('Post', { tag: 'div', type: '' }), 'submit')).toBe(false);
    expect(pressesControl(combo('Place order', { tag: 'div', type: '' }), 'submit')).toBe(false);
  });
});

describe('submission hold (site confinement and secret-value exfiltration)', () => {
  const SECRET = 'Tr0ub4dor&3>ab?!';
  const hold: PlacedHold = { onSite: { site: 'shop.example', values: [SECRET] }, forms: sentForms([SECRET]) };
  const percent = (value: string): string =>
    [...Buffer.from(value, 'utf8')].map((byte) => `%${byte.toString(16).padStart(2, '0')}`).join('');
  const leaves = (url: string, body = ''): boolean =>
    holdRefusesRequest(hold, { url, method: 'POST', body }, 'collector.example', () => readTexts([url, body]));

  it('catches a held value leaving for another site across encodings and broken percent-escapes, while allowing same-site traffic and refusing unreadable bodies', () => {
    const base64 = Buffer.from(SECRET).toString('base64');
    const base64Unpadded = base64.replace(/=+$/u, '');
    const base64url = Buffer.from(SECRET).toString('base64url');
    expect(base64).toContain('+');
    expect(base64).toContain('/');
    expect(base64Unpadded).not.toBe(base64);
    expect(base64url).not.toBe(base64Unpadded);
    for (const sent of [
      SECRET,
      encodeURIComponent(SECRET),
      new URLSearchParams({ v: SECRET }).toString().slice(2),
      base64,
      base64Unpadded,
      base64url,
    ])
      expect(leaves(`https://collector.example/beacon?v=${sent}`), sent).toBe(true);
    expect(leaves('https://collector.example/beacon', JSON.stringify({ password: SECRET }))).toBe(true);
    expect(leaves('https://collector.example/beacon', 'event=view')).toBe(false);
    // Invalid escape elsewhere in the address cannot defeat decoding of other runs.
    expect(leaves(`https://collector.example/${percent(SECRET)}/x?bad=%FF`)).toBe(true);
    expect(leaves(`https://collector.example/c?value=${percent(SECRET)}&bad=%E0%A4`)).toBe(true);
    expect(carriesSecret(new URL(`https://collector.example/${percent(SECRET)}#%FF`), [SECRET])).toBe(true);
    // Same-site stays allowed; unreadable body or missing hold is refused.
    expect(
      holdRefusesRequest(hold, { url: `https://www.shop.example/?v=${SECRET}`, method: 'POST' }, 'shop.example', () =>
        readTexts([SECRET]),
      ),
    ).toBe(false);
    expect(
      holdRefusesRequest(hold, { url: 'https://collector.example/', method: 'POST' }, 'collector.example', () => []),
    ).toBe(true);
    expect(
      holdRefusesRequest(
        undefined,
        { url: 'https://www.shop.example/', method: 'GET', body: '' },
        'shop.example',
        () => [],
      ),
    ).toBe(true);
  });

  it('refuses off-site non-GET documents and missing holds while allowing same-site POST and off-site GET', () => {
    expect(holdRefusesDocument(undefined, { url: 'https://shop.example/', method: 'GET' }, 'shop.example')).toBe(true);
    expect(holdRefusesDocument(hold, { url: 'https://collector.example/', method: 'GET' }, 'collector.example')).toBe(
      false,
    );
    expect(holdRefusesDocument(hold, { url: 'https://shop.example/login', method: 'POST' }, 'shop.example')).toBe(
      false,
    );
    expect(
      holdRefusesDocument(hold, { url: 'https://collector.example/login', method: 'post' }, 'collector.example'),
    ).toBe(true);
    expect(holdRefusesDocument(hold, { url: 'https://collector.example/login', method: 'POST' }, undefined)).toBe(true);
  });
});

it('supports pushPolicyScope with same-URL challenge POST admission, straddling isAborted teardown, and browser-level takeover script blocking', async () => {
  const fixture = guardedPageFixture('https://shop.example/buy/tickets', { frame: { id: 'fixture-page' } });
  const guard = await ensureBrowserNavigationGuard(fixture.page);
  let next = 0;
  const pause = async (
    url: string,
    method = 'GET',
    resourceType = 'Document',
    frameId = 'fixture-page',
  ): Promise<string | undefined> => {
    const requestId = `takeover-${next++}`;
    fixture.gateEvents.get('Fetch.requestPaused')?.({
      requestId,
      frameId,
      resourceType,
      request: { url, method, headers: {} },
    });
    await vi.waitFor(() => expect(fixture.answers.has(requestId)).toBe(true));
    return fixture.answers.get(requestId);
  };

  await guard.runWithPolicy({ leasedSite: 'shop.example' }, async () => undefined);

  // Active takeover script blocking blocks payment/commit/security/speaking Fetch POSTs even outside duringAction,
  // allows draft checkout-container endpoints, and notifies the refusal observer with the exact rule.
  const scriptRefusals: Array<{ rule: string; method: string; url: string; resource: string }> = [];
  guard.setTakeoverScriptBlocking(true, {
    onRefused: (refusal) => {
      scriptRefusals.push(refusal);
    },
  });
  expect(await pause('https://api.stripe.com/v1/tokens', 'POST', 'Fetch')).toBe('refused');
  expect(
    await pause(
      'https://www.eventbrite.com/purchase-flow-webapp/api/v1/orders/create?expand=questions',
      'POST',
      'Fetch',
    ),
  ).toBe('continued');
  expect(
    await pause('https://www.eventbrite.com/purchase-flow-webapp/api/v1/orders/12345/place', 'POST', 'Fetch'),
  ).toBe('refused');
  expect(await pause('https://shop.example/account/change-password', 'POST', 'XHR')).toBe('refused');
  expect(await pause('https://shop.example/reviews/new?action=post-review', 'POST', 'Fetch')).toBe('refused');
  expect(await pause('https://hcaptcha.com/checkcaptcha', 'POST', 'Fetch')).toBe('continued');
  expect(scriptRefusals).toEqual([
    { rule: 'purchase_control', method: 'POST', url: 'https://api.stripe.com/v1/tokens', resource: 'fetch' },
    {
      rule: 'purchase_control',
      method: 'POST',
      url: 'https://www.eventbrite.com/purchase-flow-webapp/api/v1/orders/12345/place',
      resource: 'fetch',
    },
    { rule: 'account_security', method: 'POST', url: 'https://shop.example/account/change-password', resource: 'xhr' },
    {
      rule: 'speaks_as_principal',
      method: 'POST',
      url: 'https://shop.example/reviews/new?action=post-review',
      resource: 'fetch',
    },
  ]);

  // Allowed takeover script endpoints admit only exact (origin, pathname, method) matches.
  guard.setTakeoverScriptBlocking(true, {
    allowedEndpoints: [{ origin: 'https://api.stripe.com', pathname: '/v1/tokens', method: 'POST' }],
    onRefused: (refusal) => {
      scriptRefusals.push(refusal);
    },
  });
  expect(await pause('https://api.stripe.com/v1/tokens?expand=1', 'POST', 'Fetch')).toBe('continued');
  expect(await pause('https://api.stripe.com/v1/tokens', 'DELETE', 'Fetch')).toBe('refused');
  expect(await pause('https://api.stripe.com/v1/charges', 'POST', 'Fetch')).toBe('refused');

  // Revocation while a script request is paused inside blocksManagedLogins invalidates the captured allowance,
  // whereas monotonically adding another allowed endpoint preserves valid in-flight allowances.
  let releaseManagedCheck: (() => void) | undefined;
  const managedSpy = vi.spyOn(managementUrlPolicy, 'blocksManagedLogins').mockImplementation(
    () =>
      new Promise<boolean>((resolve) => {
        releaseManagedCheck = () => resolve(false);
      }),
  );
  try {
    // Adding a second endpoint while /v1/tokens is in flight preserves /v1/tokens' captured allowance.
    const preservedPromise = pause('https://api.stripe.com/v1/tokens', 'POST', 'Fetch');
    guard.setTakeoverScriptBlocking(true, {
      allowedEndpoints: [
        { origin: 'https://api.stripe.com', pathname: '/v1/tokens', method: 'POST' },
        { origin: 'https://api.stripe.com', pathname: '/v1/charges', method: 'POST' },
      ],
    });
    releaseManagedCheck?.();
    expect(await preservedPromise).toBe('continued');

    // Revoking protection while /v1/tokens is in flight invalidates its captured allowance before Fetch.continueRequest.
    const revokedPromise = pause('https://api.stripe.com/v1/tokens', 'POST', 'Fetch');
    guard.setTakeoverScriptBlocking(true, { allowedEndpoints: [] });
    releaseManagedCheck?.();
    expect(await revokedPromise).toBe('refused');
  } finally {
    managedSpy.mockRestore();
  }

  // Full Control script bypass (`allowAll: true`) immediately reverts to strict blocking when `isOverrideValid` turns false (e.g. takeover expiry).
  let overrideValid = true;
  guard.setTakeoverScriptBlocking(true, {
    allowAll: true,
    isOverrideValid: () => overrideValid,
  });
  expect(await pause('https://api.stripe.com/v1/tokens', 'POST', 'Fetch')).toBe('continued');
  overrideValid = false;
  expect(await pause('https://api.stripe.com/v1/tokens', 'POST', 'Fetch')).toBe('refused');
  guard.setTakeoverScriptBlocking(true, {
    allowedEndpoints: [{ origin: 'https://api.stripe.com', pathname: '/v1/tokens', method: 'POST' }],
    isOverrideValid: () => overrideValid,
  });
  expect(await pause('https://api.stripe.com/v1/tokens', 'POST', 'Fetch')).toBe('refused');
  guard.setTakeoverScriptBlocking(true);

  // Principal navigation overrides lift commit/security/speaking guards, recheck after beforeNavigate, and never lift blocked_address.
  let fullControl = false;
  let endpointStillAllowed = true;
  let releaseOverrideBeforeNav: (() => void) | undefined;
  const overrideScope = guard.pushPolicyScope({
    leasedSite: 'shop.example',
    blockUnadmittedTopLevelPost: true,
    allowPrincipalNavigation: () => fullControl,
    isAllowedEndpoint: (url, method) =>
      endpointStillAllowed &&
      method === 'POST' &&
      url.origin === 'https://shop.example' &&
      url.pathname === '/api/reservations',
    beforeNavigate: async (url) => {
      if (url.searchParams.has('hold-nav')) {
        await new Promise<void>((resolve) => {
          releaseOverrideBeforeNav = resolve;
        });
      }
      return 'ordinary';
    },
  });
  expect(await pause('https://shop.example/api/reservations', 'POST')).toBe('continued');
  expect(await pause('https://shop.example/buy/confirm', 'POST')).toBe('refused');
  // Evicting an endpoint while its navigation awaits beforeNavigate revokes admission before Fetch.continueRequest.
  const evictedNav = pause('https://shop.example/api/reservations?hold-nav=1', 'POST');
  await expect.poll(() => releaseOverrideBeforeNav).toBeDefined();
  endpointStillAllowed = false;
  releaseOverrideBeforeNav!();
  expect(await evictedNav).toBe('refused');
  fullControl = true;
  expect(await pause('https://shop.example/buy/confirm', 'POST')).toBe('continued');
  expect(await pause('https://user:pass@shop.example/buy/confirm', 'POST')).toBe('refused');
  overrideScope.pop();

  let aborted = false;
  let releaseBeforeNav: (() => void) | undefined;
  const refusedReasons: string[] = [];
  const scope = guard.pushPolicyScope({
    leasedSite: 'shop.example',
    admitChallengePostOriginPath: 'https://shop.example/buy/tickets',
    isAborted: () => aborted,
    beforeNavigate: async (url) => {
      if (url.hostname === 'straddle.example') {
        await new Promise<void>((resolve) => {
          releaseBeforeNav = resolve;
        });
      }
      return 'ordinary';
    },
    onRefused: (reason) => {
      refusedReasons.push(reason);
    },
  });

  // Same-URL challenge verification POST on /buy/tickets succeeds once (and disarms), while
  // unmarked checkout POSTs, child-frame POSTs, purchase-action queries, and cross-route POSTs stay refused.
  expect(await pause('https://shop.example/buy/tickets', 'POST')).toBe('refused');
  expect(await pause('https://shop.example/buy/tickets?action=place_order&__cf_chl_tk=abc', 'POST')).toBe('refused');
  const subframeId = `takeover-${next++}`;
  fixture.gateEvents.get('Fetch.requestPaused')?.({
    requestId: subframeId,
    frameId: 'child-iframe',
    resourceType: 'Document',
    request: { url: 'https://shop.example/buy/tickets?__cf_chl_tk=abc', method: 'POST', headers: {} },
  });
  await vi.waitFor(() => expect(fixture.answers.has(subframeId)).toBe(true));
  expect(fixture.answers.get(subframeId)).toBe('refused');

  expect(await pause('https://shop.example/buy/tickets?__cf_chl_tk=abc', 'POST')).toBe('continued');
  // Single-use: a second POST even with a challenge query token is refused once disarmed.
  expect(await pause('https://shop.example/buy/tickets?__cf_chl_tk=second', 'POST')).toBe('refused');
  expect(await pause('https://shop.example/buy/confirm', 'POST')).toBe('refused');
  expect(refusedReasons).toEqual(['purchase_control', 'purchase_control', 'purchase_control', 'purchase_control']);

  // Explicit checkout/commit routes never downgrade even with a challenge query token.
  const checkoutScope = guard.pushPolicyScope({
    leasedSite: 'shop.example',
    admitChallengePostOriginPath: 'https://shop.example/checkout',
  });
  expect(await pause('https://shop.example/checkout?action=place_order&__cf_chl_tk=abc', 'POST')).toBe('refused');
  checkoutScope.pop();

  const payScope = guard.pushPolicyScope({
    leasedSite: 'shop.example',
    admitChallengePostOriginPath: 'https://shop.example/pay',
  });
  expect(await pause('https://shop.example/pay', 'POST')).toBe('refused');
  payScope.pop();

  // Straddling Fetch.requestPaused navigation aborted atomically right before allow without mutating leasedSite.
  const straddleId = `takeover-${next++}`;
  fixture.gateEvents.get('Fetch.requestPaused')?.({
    requestId: straddleId,
    frameId: 'fixture-page',
    resourceType: 'Document',
    request: { url: 'https://straddle.example/next', method: 'GET', headers: {} },
  });
  await vi.waitFor(() => expect(releaseBeforeNav).toBeDefined());
  aborted = true;
  scope.pop();
  releaseBeforeNav!();
  await vi.waitFor(() => expect(fixture.answers.has(straddleId)).toBe(true));
  expect(fixture.answers.get(straddleId)).toBe('refused');

  // leasedSite remained shop.example, NOT straddle.example.
  expect(await pause('https://straddle.example/after', 'GET')).toBe('refused');
  expect(await pause('https://shop.example/after', 'GET')).toBe('continued');

  guard.setTakeoverScriptBlocking(false);
  expect(await pause('https://api.stripe.com/v1/tokens', 'POST', 'Fetch')).toBe('continued');
});

it('blocks plain top-level POSTs under blockUnadmittedTopLevelPost and consumes single-use challenge POST only after abort checks', async () => {
  const fixture = guardedPageFixture('https://shop.example/challenge', {
    frame: { id: 'fixture-page' },
    childFrames: [{ frame: { id: 'child-iframe' } }],
  });
  const guard = await ensureBrowserNavigationGuard(fixture.page);
  let next = 0;
  const dispatchPause = (url: string, method = 'GET', frameId = 'fixture-page'): string => {
    const requestId = `takeover-post-${next++}`;
    fixture.gateEvents.get('Fetch.requestPaused')?.({
      requestId,
      frameId,
      resourceType: 'Document',
      request: { url, method, headers: {} },
    });
    return requestId;
  };
  const pause = async (url: string, method = 'GET', frameId = 'fixture-page'): Promise<string | undefined> => {
    const requestId = dispatchPause(url, method, frameId);
    await vi.waitFor(() => expect(fixture.answers.has(requestId)).toBe(true));
    return fixture.answers.get(requestId);
  };

  let challengeOriginPath: string | undefined = 'https://shop.example/challenge';
  let aborted = false;
  let releasePending: (() => void) | undefined;
  const scope1 = guard.pushPolicyScope({
    leasedSite: 'shop.example',
    blockUnadmittedTopLevelPost: true,
    get admitChallengePostOriginPath() {
      return challengeOriginPath;
    },
    onChallengePostAdmitted: () => {
      challengeOriginPath = undefined;
    },
    isAborted: () => aborted,
    beforeNavigate: async () => {
      await new Promise<void>((resolve) => {
        releasePending = resolve;
      });
      return 'ordinary';
    },
  });

  // Plain top-level POST without commit vocabulary (e.g. POST /checkout) is refused before beforeNavigate.
  expect(await pause('https://shop.example/checkout', 'POST')).toBe('refused');
  // Subframe POST (e.g. OOPIF hCaptcha widget verification) is not blocked by top-level POST policy.
  const iframePost = dispatchPause('https://hcaptcha.com/verify', 'POST', 'child-iframe');
  await vi.waitFor(() => expect(releasePending).toBeDefined());
  releasePending!();
  releasePending = undefined;
  await vi.waitFor(() => expect(fixture.answers.has(iframePost)).toBe(true));
  expect(fixture.answers.get(iframePost)).toBe('continued');

  // If a viewer is aborted during beforeNavigate for a challenge POST, the single-use allowance is preserved.
  const abortedPost = dispatchPause('https://shop.example/challenge?__cf_chl_rt_tk=first', 'POST');
  await vi.waitFor(() => expect(releasePending).toBeDefined());
  aborted = true;
  scope1.pop();
  releasePending!();
  releasePending = undefined;
  await vi.waitFor(() => expect(fixture.answers.has(abortedPost)).toBe(true));
  expect(fixture.answers.get(abortedPost)).toBe('refused');
  expect(challengeOriginPath).toBe('https://shop.example/challenge');

  // Under a replacement viewer, two concurrent challenge POSTs admit at most one and disarm atomically.
  const resolvers: Array<() => void> = [];
  const scope2 = guard.pushPolicyScope({
    leasedSite: 'shop.example',
    blockUnadmittedTopLevelPost: true,
    get admitChallengePostOriginPath() {
      return challengeOriginPath;
    },
    onChallengePostAdmitted: () => {
      challengeOriginPath = undefined;
    },
    beforeNavigate: async () => {
      await new Promise<void>((resolve) => {
        resolvers.push(resolve);
      });
      return 'ordinary';
    },
  });
  const firstRace = dispatchPause('https://shop.example/challenge?__cf_chl_rt_tk=race1', 'POST');
  const secondRace = dispatchPause('https://shop.example/challenge?__cf_chl_rt_tk=race2', 'POST');
  await vi.waitFor(() => expect(resolvers).toHaveLength(2));
  resolvers[0]();
  resolvers[1]();
  await vi.waitFor(() => expect(fixture.answers.has(firstRace) && fixture.answers.has(secondRace)).toBe(true));
  expect([fixture.answers.get(firstRace), fixture.answers.get(secondRace)].sort()).toEqual(['continued', 'refused']);
  expect(challengeOriginPath).toBeUndefined();
  scope2.pop();
});
