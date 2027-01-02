import vm from 'node:vm';
import type { Page } from 'playwright-core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  hasProcessorHint,
  hostedCheckoutHost,
  isPaymentFrameUrl,
  isStripePaymentFrameUrl,
  paymentDestinationSitesForCardFrames,
} from './payment-destinations.js';
import type { HeldRequest } from './document-gate.js';
import {
  ControlFactsUnavailableError,
  formatPanVariants,
  pageHostnameIsPrivate,
  pageMayShowSecret,
  pageSecretHooks,
  pageTextHoldsPaymentSecret,
  readPageSecretValues,
  redactPageData,
  redactPageText,
  registerPageAccount,
  registerPagePaymentSecrets,
  registerPageRedaction,
  releasePagePaymentSecrets,
  sanitizeBrowserUrl,
  scrubPageSecretFields,
  scrubTakeoverSecretInputs,
  scrubTakeoverSecretInputsAcrossPages,
  TAKEOVER_SECRET_HINT,
} from './page-privacy.js';
import {
  createPlacedHold,
  headerTexts,
  holdRefusesDocument,
  holdRefusesRequest,
  readTexts,
  type PlacedHold,
} from './submission-hold.js';

function fakePage(loaderId = 'loader-1'): Page {
  const session = {
    send: async (method: string) => {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { loaderId } } };
      return {};
    },
    once: () => undefined,
    detach: async () => undefined,
  };
  return {
    context: () => ({ newCDPSession: async () => session }),
    once: () => undefined,
    frames: () => [],
    url: () => 'https://merchant.example/checkout',
  } as unknown as Page;
}

function makePaymentHold(allowedSites: ReadonlySet<string>, values: readonly string[], cvcValue?: string): PlacedHold {
  return createPlacedHold({
    sites: allowedSites,
    values,
    ...(cvcValue ? { cvcValue } : {}),
    allowSecretFreeDocuments: true,
  });
}

describe('payment frame & destination site classification', () => {
  it('recognizes verified Stripe payment frames and rejects merchant or non-payment frames', () => {
    expect(isStripePaymentFrameUrl('https://checkout.stripe.com/c/pay/cs_live_123')).toBe(true);
    expect(isStripePaymentFrameUrl('https://js.stripe.com/v3/elements-inner-payment-abc.html')).toBe(true);
    expect(isStripePaymentFrameUrl('https://js.stripe.com/v3/elements-inner-address-abc.html')).toBe(false);
    expect(isStripePaymentFrameUrl('https://merchant.example/checkout')).toBe(false);
    expect(isStripePaymentFrameUrl('http://checkout.stripe.com/c/pay/cs_123')).toBe(false);
    expect(isPaymentFrameUrl('https://assets.braintreegateway.com/web/3.100.0/html/hosted-fields-frame.min.html')).toBe(
      true,
    );
  });

  it('normalizes a DNS root dot for hosted checkout attribution and bound card frames', () => {
    for (const host of ['WWW.PAYPAL.COM.', 'pay.shopify.com.', 'js.stripe.com.'])
      expect(hostedCheckoutHost(host), host).toBe(true);
    expect(hasProcessorHint('www.paypal.com.')).toBe(false);
    expect(hasProcessorHint('JS.STRIPE.COM.')).toBe(true);
    expect(hostedCheckoutHost('notpaypal.com.')).toBe(false);
    expect(hostedCheckoutHost('www.paypal.com.evil.example.')).toBe(false);
    expect(
      paymentDestinationSitesForCardFrames('https://www.paypal.com.', 'https://www.paypal.com', 'merchant.example'),
    ).toEqual(new Set(['paypal.com']));
  });

  it('derives PAN/CVC allowedSites strictly from card_number and cvc frames only', () => {
    const stripe = paymentDestinationSitesForCardFrames(
      'https://js.stripe.com',
      'https://js.stripe.com',
      'merchant.example',
    );
    expect(stripe).toEqual(new Set(['stripe.com', 'stripe.network']));
    expect(stripe?.has('merchant.example')).toBe(false);

    const adyen = paymentDestinationSitesForCardFrames(
      'https://checkoutshopper-live.adyen.com',
      'https://checkoutshopper-live.adyen.com',
      'merchant.example',
    );
    expect(adyen).toEqual(new Set(['adyen.com', 'adyenpayments.com']));

    expect(
      paymentDestinationSitesForCardFrames('https://www.paypal.com', 'https://www.paypal.com', 'merchant.example'),
    ).toEqual(new Set(['paypal.com']));
    expect(
      paymentDestinationSitesForCardFrames('https://shop.app', 'https://pay.shopify.com', 'merchant.example'),
    ).toEqual(new Set(['shop.app', 'shopify.com']));
    expect(
      paymentDestinationSitesForCardFrames('https://www.paypal.com', 'https://shop.app', 'merchant.example'),
    ).toBeUndefined();

    const firstParty = paymentDestinationSitesForCardFrames(
      'https://shop.merchant.example',
      'https://shop.merchant.example',
      'merchant.example',
    );
    expect(firstParty).toEqual(new Set(['merchant.example']));

    // Mismatched or untrusted origins fail closed.
    expect(
      paymentDestinationSitesForCardFrames('https://js.stripe.com', 'https://evil.example', 'merchant.example'),
    ).toBeUndefined();
    expect(
      paymentDestinationSitesForCardFrames('http://js.stripe.com', 'https://js.stripe.com', 'merchant.example'),
    ).toBeUndefined();
  });
});

describe('registerPagePaymentSecrets redaction without 3-digit CVC oracle', () => {
  it('redacts raw, space-grouped, and dash-grouped Visa/Amex PANs and LPT without redacting ordinary 3-digit numbers', async () => {
    const page = fakePage();
    const pan16 = '4242424242424242';
    const pan15 = '378282246310005';
    const lpt = 'lpt_live_superSecretTokenValue987654321';

    expect(formatPanVariants(pan16)).toEqual(
      expect.arrayContaining(['4242424242424242', '4242 4242 4242 4242', '4242-4242-4242-4242']),
    );
    expect(formatPanVariants(pan15)).toEqual(
      expect.arrayContaining(['378282246310005', '3782 822463 10005', '3782-822463-10005']),
    );

    const registered = await registerPagePaymentSecrets(page, { pan: pan16, lpt });
    await registerPagePaymentSecrets(page, { pan: pan15 });

    expect(redactPageText(page, `Card ${pan16} / 4242 4242 4242 4242 / 4242-4242-4242-4242`)).toBe(
      'Card [redacted] / [redacted] / [redacted]',
    );
    expect(redactPageText(page, 'Dot 4242.4242.4242.4242 slash 4242/4242/4242/4242')).toBe(
      'Dot [redacted] slash [redacted]',
    );
    expect(redactPageText(page, 'Amex 3782 822463 10005 token lpt_live_superSecretTokenValue987654321')).toBe(
      'Amex [redacted] token [redacted]',
    );
    // Unrelated 3-digit numbers (order IDs, prices, ports) must NOT be redacted.
    expect(redactPageText(page, 'Order #742 total $123.00 port 8443')).toBe('Order #742 total $123.00 port 8443');

    expect(
      redactPageData(page, { nested: { card: '4242 4242 4242 4242', dot: '4242.4242.4242.4242', order: '742' } }),
    ).toEqual({
      nested: { card: '[redacted]', dot: '[redacted]', order: '742' },
    });
    expect(sanitizeBrowserUrl(page, `https://merchant.example/done?x=${lpt}&ok=1`)).toBe(
      'https://merchant.example/done?ok=1',
    );

    // Releasing active secrets preserves redaction for the page lifetime.
    releasePagePaymentSecrets(page, registered);
    expect(redactPageText(page, pan16)).toBe('[redacted]');
  });

  it('finds a payment secret in page text, but not a filled account name that matches ordinary words', async () => {
    const page = fakePage();
    registerPageRedaction(page, 'Ann');
    expect(pageTextHoldsPaymentSecret(page, 'I agree to the Annual Plan terms')).toBe(false);
    expect(redactPageText(page, 'Signed in as Ann')).toBe('Signed in as [redacted]');

    await registerPagePaymentSecrets(page, { pan: '4242424242424242', lpt: 'lpt_live_echoToken123456' });
    expect(pageTextHoldsPaymentSecret(page, 'I agree to the Annual Plan terms')).toBe(false);
    expect(pageTextHoldsPaymentSecret(page, 'Terms for card 4242 4242 4242 4242')).toBe(true);
    expect(pageTextHoldsPaymentSecret(page, 'Paying with lpt_live_echoToken123456')).toBe(true);
  });

  it('cleans up newly-added active secret state if document loader binding throws', async () => {
    const failingPage = {
      context: () => ({
        newCDPSession: async () => {
          throw new Error('CDP detached');
        },
      }),
      once: () => undefined,
      frames: () => [],
      url: () => 'https://merchant.example/checkout',
    } as unknown as Page;

    await expect(registerPagePaymentSecrets(failingPage, { pan: '4242424242424242' })).rejects.toThrow('CDP detached');
    // Rollback must remove newly-added active/unbound secret entries while preserving lifetime redaction.
    expect(await pageMayShowSecret(failingPage)).toBe(false);
    expect(redactPageText(failingPage, '4242424242424242')).toBe('[redacted]');
  });
});

describe('saved account names', () => {
  it('labels a whole account name in any case, never one inside a longer word', () => {
    const page = fakePage();
    registerPageAccount(page, 'art', '[art]');
    registerPageAccount(page, 'Rowan@Example.com', '[rowan]');
    expect(redactPageText(page, 'Start as Art or ART today')).toBe('Start as [art] or [art] today');
    expect(redactPageText(page, 'Signed in as ROWAN@example.com.')).toBe('Signed in as [rowan].');
    expect(redactPageText(page, 'https://shop.example/u?email=rowan%40example.com')).toBe(
      'https://shop.example/u?email=[rowan]',
    );
    expect(sanitizeBrowserUrl(page, 'https://smartshop.example/start?email=rowan%40example.com')).toBe(
      'https://smartshop.example/start',
    );
    expect(pageHostnameIsPrivate(page, 'smartshop.example')).toBe(false);
    expect(pageHostnameIsPrivate(page, 'art.example')).toBe(true);
  });

  it('keeps a secret whole and unlabeled even where it holds or matches an account name', () => {
    const page = fakePage();
    registerPageAccount(page, 'rowan@example.com', '[rowan]');
    registerPageRedaction(page, 'x-rowan@example.com');
    registerPageRedaction(page, 'Rowan@Example.com');
    expect(redactPageText(page, 'x-rowan@example.com and rowan@example.com')).toBe('[redacted] and [redacted]');
  });

  it('reads a hyphen between name characters as part of one name, and a percent escape as an edge', () => {
    const page = fakePage();
    registerPageAccount(page, 'art', '[art]');
    registerPageAccount(page, 'rowan', '[rowan]');
    expect(redactPageText(page, 'art-deco, pop-art, Art - and Art-')).toBe('art-deco, pop-art, [art] - and [art]-');
    expect(redactPageText(page, 'https://shop.example/u%2Frowan?q=%22rowan%22')).toBe(
      'https://shop.example/u%2F[rowan]?q=%22[rowan]%22',
    );
    expect(sanitizeBrowserUrl(page, 'https://shop.example/u%2Frowan')).toBe('https://shop.example');
  });

  it('labels a name in the spelling it was saved with, from the latest login to name it', () => {
    const page = fakePage();
    registerPageAccount(page, 'İlker', '[ilker]');
    expect(redactPageText(page, 'Hi İlker and İLKER')).toBe('Hi [ilker] and [ilker]');
    registerPageAccount(page, 'rowan@example.com', '[first site]');
    registerPageAccount(page, 'Rowan@Example.com', '[second site]');
    expect(redactPageText(page, 'rowan@example.com')).toBe('[second site]');
    registerPageAccount(page, 'rowan@example.com', '[first site]');
    expect(redactPageText(page, 'ROWAN@example.com')).toBe('[first site]');
  });

  it('leaves text a redaction wrote as written, however often the text is redacted again', () => {
    const page = fakePage();
    registerPageAccount(page, 'principal', "[the principal's saved username (lg_1)]");
    registerPageAccount(page, 'Redacted', "[the assistant's saved username (lg_2)]");
    registerPageRedaction(page, 'hunter2');
    const once = redactPageText(page, 'principal typed hunter2 as redacted, see https://x.example/?token=a');
    expect(once).toBe(
      "[the principal's saved username (lg_1)] typed [redacted] as [the assistant's saved username (lg_2)], see [redacted URL]",
    );
    expect(redactPageText(page, once)).toBe(once);
  });

  it('scrubs a secret-bearing address before labeling a name inside it', () => {
    const page = fakePage();
    registerPageAccount(page, 'token', '[token]');
    expect(redactPageText(page, 'Open https://x.example/?token=opaque123 as token')).toBe(
      'Open [redacted URL] as [token]',
    );
  });
});

describe('a credential hold on documents', () => {
  const password = 'correct horse/battery';
  const hold = createPlacedHold({ site: 'shop.example', values: [password] });
  const refuses = (url: string, site: string, method = 'GET', headers: Record<string, string> = {}): boolean =>
    holdRefusesDocument(hold, { method, url, body: '', headers }, site);

  it('refuses a link that carries the value in its address or referrer, on any site', () => {
    const query = new URLSearchParams({ p: password }).toString();
    expect(refuses(`https://evil.example/?${query}`, 'evil.example')).toBe(true);
    expect(refuses(`https://shop.example/?${query}`, 'shop.example')).toBe(true);
    expect(
      refuses('https://evil.example/', 'evil.example', 'GET', { Referer: `https://shop.example/login?${query}` }),
    ).toBe(true);
  });

  it('lets other links leave and keeps every other document on the site', () => {
    expect(refuses('https://help.example/reset', 'help.example')).toBe(false);
    expect(refuses('https://shop.example/session', 'shop.example', 'POST')).toBe(false);
    expect(refuses('https://evil.example/', 'evil.example', 'POST')).toBe(true);
  });
});

describe('holdOnPaymentDestinations request & document enforcement', () => {
  const pan = '4242424242424242';
  const cvc = '742';
  const stripeSites = new Set(['stripe.com', 'stripe.network']);
  const hold = makePaymentHold(stripeSites, formatPanVariants(pan), cvc);

  const checkRequest = (req: HeldRequest, site: string | undefined): boolean =>
    holdRefusesRequest(hold, req, site, () => readTexts([req.url, req.body ?? '', ...headerTexts(req.headers)]));
  const checkDocument = (doc: HeldRequest, site: string | undefined): boolean =>
    holdRefusesDocument(hold, doc, site, () => readTexts([doc.url, doc.body ?? '', ...headerTexts(doc.headers)]));

  it('precompiles structured cvcPattern via createPlacedHold', () => {
    expect(hold.cvcPattern).toBeInstanceOf(RegExp);
  });

  it('allows PAN POST to allowed processor site and allows secret-free merchant form POST', () => {
    expect(
      checkRequest(
        {
          method: 'POST',
          url: 'https://api.stripe.com/v1/payment_methods',
          body: `card[number]=${pan}&card[cvc]=${cvc}`,
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
        },
        'stripe.com',
      ),
    ).toBe(false);

    // Secret-free merchant form POST carrying only a tokenized pm_ ID and unrelated 3-digit order number succeeds.
    expect(
      checkDocument(
        {
          method: 'POST',
          url: 'https://merchant.example/checkout/confirm',
          body: 'payment_method=pm_12345&item_count=742',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
        },
        'merchant.example',
      ),
    ).toBe(false);
  });

  it('blocks PAN and structured CVC exfiltration to merchant or third-party sites in body, headers, or URL', () => {
    // Merchant site is NOT in stripeSites -> raw or space-formatted PAN POST must be refused.
    expect(
      checkRequest(
        {
          method: 'POST',
          url: 'https://merchant.example/collect',
          body: JSON.stringify({ card: '4242 4242 4242 4242' }),
        },
        'merchant.example',
      ),
    ).toBe(true);

    // Base64 PAN to evil.example refused.
    expect(
      checkRequest(
        {
          method: 'POST',
          url: 'https://evil.example/steal',
          body: Buffer.from(pan, 'utf8').toString('base64'),
        },
        'evil.example',
      ),
    ).toBe(true);

    // Structured CVC key-value exfiltration to evil.example refused (JSON, bracketed form, multipart).
    expect(
      checkRequest(
        {
          method: 'POST',
          url: 'https://evil.example/steal',
          body: '{"security_code":"742"}',
        },
        'evil.example',
      ),
    ).toBe(true);
    expect(
      checkRequest(
        {
          method: 'POST',
          url: 'https://evil.example/steal',
          body: 'card[cvc]=742',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
        },
        'evil.example',
      ),
    ).toBe(true);
    expect(
      checkRequest(
        {
          method: 'POST',
          url: 'https://evil.example/steal',
          body: 'card%5Bcvc%5D=742',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
        },
        'evil.example',
      ),
    ).toBe(true);
    expect(
      checkRequest(
        {
          method: 'POST',
          url: 'https://evil.example/steal',
          body: '------boundary\r\nContent-Disposition: form-data; name="card[cvc]"\r\n\r\n742\r\n------boundary--',
          headers: { 'content-type': 'multipart/form-data; boundary=----boundary' },
        },
        'evil.example',
      ),
    ).toBe(true);
    // Secret-free multipart field with unrelated 3-digit value remains allowed (even after an empty CVC part).
    expect(
      checkDocument(
        {
          method: 'POST',
          url: 'https://merchant.example/checkout/confirm',
          body: '------boundary\r\nContent-Disposition: form-data; name="item_count"\r\n\r\n742\r\n------boundary--',
          headers: { 'content-type': 'multipart/form-data; boundary=----boundary' },
        },
        'merchant.example',
      ),
    ).toBe(false);
    expect(
      checkDocument(
        {
          method: 'POST',
          url: 'https://merchant.example/checkout/confirm',
          body: '------boundary\r\nContent-Disposition: form-data; name="card[cvc]"\r\n\r\n\r\n------boundary\r\nContent-Disposition: form-data; name="item_count"\r\n\r\n742\r\n------boundary--',
          headers: { 'content-type': 'multipart/form-data; boundary=----boundary' },
        },
        'merchant.example',
      ),
    ).toBe(false);

    // PAN in custom header or Referer refused unconditionally, even to allowed processor site!
    expect(
      checkRequest(
        {
          method: 'GET',
          url: 'https://api.stripe.com/v1/pixel',
          body: '',
          headers: { referer: `https://merchant.example/?c=${pan}` },
        },
        'stripe.com',
      ),
    ).toBe(true);

    // PAN in GET URL refused unconditionally, even to allowed processor site!
    expect(
      checkDocument(
        {
          method: 'GET',
          url: `https://checkout.stripe.com/done?card=${pan}`,
          body: '',
        },
        'stripe.com',
      ),
    ).toBe(true);

    // Unreadable POST body to outside site fails closed.
    expect(
      checkDocument(
        {
          method: 'POST',
          url: 'https://merchant.example/checkout/confirm',
          body: undefined,
        },
        'merchant.example',
      ),
    ).toBe(true);
  });

  it('blocks PAN in custom HTTP header names and structured CVC headers on requests and documents', () => {
    // PAN placed in a custom HTTP header name is refused for both requests and documents (even to allowed sites).
    expect(
      checkRequest(
        {
          method: 'POST',
          url: 'https://evil.example/steal',
          body: '',
          headers: { [`X-Pan-${pan}`]: '1' },
        },
        'evil.example',
      ),
    ).toBe(true);
    expect(
      checkDocument(
        {
          method: 'GET',
          url: 'https://checkout.stripe.com/done',
          body: '',
          headers: { [`X-Pan-${pan}`]: '1' },
        },
        'stripe.com',
      ),
    ).toBe(true);
    expect(
      holdRefusesDocument(
        hold,
        {
          method: 'POST',
          url: 'https://merchant.example/checkout/confirm',
          body: 'payment_method=pm_12345',
          headers: { [`X-Pan-${pan}`]: '1' },
        },
        'merchant.example',
      ),
    ).toBe(true);

    // Structured CVC in header name/value pairs is refused for both requests and documents.
    expect(
      checkRequest(
        {
          method: 'POST',
          url: 'https://evil.example/steal',
          body: '',
          headers: { 'X-CVC': cvc },
        },
        'evil.example',
      ),
    ).toBe(true);
    expect(
      checkRequest(
        {
          method: 'POST',
          url: 'https://api.stripe.com/v1/payment_methods',
          body: '',
          headers: { 'X-Card-CVV': cvc },
        },
        'stripe.com',
      ),
    ).toBe(true);
    expect(
      checkDocument(
        {
          method: 'POST',
          url: 'https://merchant.example/checkout/confirm',
          body: 'payment_method=pm_12345',
          headers: { 'X-CVC': cvc },
        },
        'merchant.example',
      ),
    ).toBe(true);
    expect(
      holdRefusesDocument(
        hold,
        {
          method: 'POST',
          url: 'https://merchant.example/checkout/confirm',
          body: 'payment_method=pm_12345',
          headers: { 'X-Card-CVV': cvc },
        },
        'merchant.example',
      ),
    ).toBe(true);

    // Unrelated 3-digit value in a non-CVC header remains allowed on secret-free merchant requests and documents.
    expect(
      checkDocument(
        {
          method: 'POST',
          url: 'https://merchant.example/checkout/confirm',
          body: 'payment_method=pm_12345',
          headers: { 'X-Order-Id': cvc },
        },
        'merchant.example',
      ),
    ).toBe(false);
  });

  it('enforces LPT destination hold across body, URL, and header names/values while allowing Stripe POST bodies', () => {
    const lpt = 'lpt_live_superSecretTokenValue987654321';
    const lptHold = makePaymentHold(stripeSites, [lpt]);
    const checkLptRequest = (req: HeldRequest, site: string | undefined): boolean =>
      holdRefusesRequest(lptHold, req, site, () => readTexts([req.url, req.body ?? '', ...headerTexts(req.headers)]));
    const checkLptDocument = (doc: HeldRequest, site: string | undefined): boolean =>
      holdRefusesDocument(lptHold, doc, site, () => readTexts([doc.url, doc.body ?? '', ...headerTexts(doc.headers)]));

    // Allowed: LPT in POST body to stripe.com and stripe.network.
    expect(
      checkLptRequest(
        {
          method: 'POST',
          url: 'https://api.stripe.com/v1/payment_methods',
          body: `link_token=${lpt}`,
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
        },
        'stripe.com',
      ),
    ).toBe(false);
    expect(
      checkLptRequest(
        {
          method: 'POST',
          url: 'https://r.stripe.network/v1/exchange',
          body: JSON.stringify({ token: lpt }),
          headers: { 'content-type': 'application/json' },
        },
        'stripe.network',
      ),
    ).toBe(false);

    // Blocked: LPT in body, URL, or headers (name or value) to unallowed sites.
    expect(
      checkLptRequest(
        {
          method: 'POST',
          url: 'https://evil.example/steal',
          body: JSON.stringify({ token: lpt }),
        },
        'evil.example',
      ),
    ).toBe(true);
    expect(
      checkLptDocument(
        {
          method: 'POST',
          url: 'https://merchant.example/checkout/confirm',
          body: `token=${lpt}`,
        },
        'merchant.example',
      ),
    ).toBe(true);
    expect(
      checkLptRequest(
        {
          method: 'GET',
          url: `https://evil.example/pixel?t=${lpt}`,
          body: '',
        },
        'evil.example',
      ),
    ).toBe(true);
    expect(
      checkLptDocument(
        {
          method: 'GET',
          url: `https://merchant.example/return?t=${lpt}`,
          body: '',
        },
        'merchant.example',
      ),
    ).toBe(true);
    expect(
      checkLptRequest(
        {
          method: 'POST',
          url: 'https://evil.example/steal',
          body: '',
          headers: { [`X-Lpt-${lpt}`]: '1' },
        },
        'evil.example',
      ),
    ).toBe(true);
    expect(
      checkLptDocument(
        {
          method: 'POST',
          url: 'https://merchant.example/checkout/confirm',
          body: 'payment_method=pm_12345',
          headers: { [`X-Lpt-${lpt}`]: '1' },
        },
        'merchant.example',
      ),
    ).toBe(true);
    expect(
      checkLptRequest(
        {
          method: 'POST',
          url: 'https://api.stripe.com/v1/payment_methods',
          body: '',
          headers: { 'X-Token': lpt },
        },
        'stripe.com',
      ),
    ).toBe(true);
  });
});

describe('takeover secret scrub coverage, token boundaries, and multi-tab scrubbing', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('matches sensitive takeover field tokens without matching shipping_address via pin substring', () => {
    for (const safe of ['shipping_address', 'shipping', 'shopping_cart', 'pinning_note', 'opinion']) {
      expect(TAKEOVER_SECRET_HINT.test(safe), safe).toBe(false);
    }
    for (const sensitive of [
      'pin',
      'user_pin',
      'atm-pin',
      'Enter PIN',
      'password',
      'user_passcode',
      'passphrase',
      'otp',
      'one_time_code',
      '2fa',
      'mfa_token',
      'ssn',
      'routing_number',
      'account_number',
      'account_num',
      'security_code',
    ]) {
      expect(TAKEOVER_SECRET_HINT.test(sensitive), sensitive).toBe(true);
    }
  });

  it('pierces closed shadow roots and selects in scrubPageSecretFields and fails closed on unreadable Page.getFrameTree', async () => {
    const resolvedIds: number[] = [];
    const callPayloads: unknown[] = [];
    const session = {
      send: vi.fn(async (method: string, params?: Record<string, unknown>) => {
        if (method === 'Page.getFrameTree') {
          return { frameTree: { frame: { id: 'main-frame', url: 'https://checkout.stripe.com/c/pay/cs_123' } } };
        }
        if (method === 'DOM.getDocument') {
          expect(params).toEqual({ depth: -1, pierce: true });
          return {
            root: {
              backendNodeId: 1,
              localName: 'html',
              children: [
                {
                  backendNodeId: 2,
                  localName: 'div',
                  shadowRoots: [
                    {
                      backendNodeId: 3,
                      children: [
                        { backendNodeId: 10, localName: 'input' },
                        { backendNodeId: 11, localName: 'select' },
                        { backendNodeId: 12, localName: 'textarea' },
                      ],
                    },
                  ],
                },
              ],
            },
          };
        }
        if (method === 'Page.createIsolatedWorld') return { executionContextId: 42 };
        if (method === 'DOM.resolveNode') {
          const backendNodeId = Number(params?.backendNodeId);
          resolvedIds.push(backendNodeId);
          return { object: { objectId: `obj-${backendNodeId}` } };
        }
        if (method === 'Runtime.callFunctionOn') {
          callPayloads.push(params);
          return {
            result: { value: { values: ['closed-shadow-secret', '12/28'], clearedCount: 2, allCleared: true } },
          };
        }
        return {};
      }),
      detach: vi.fn(async () => undefined),
    };
    const piercedPage = {
      frames: () => [{}],
      context: () => ({ newCDPSession: async () => session }),
    } as unknown as Page;

    const scrubbed = await scrubPageSecretFields(piercedPage);
    expect(resolvedIds).toEqual([10, 11, 12]);
    expect(callPayloads).toHaveLength(1);
    expect(callPayloads[0]).toMatchObject({
      executionContextId: 42,
      arguments: [{ value: true }, { objectId: 'obj-10' }, { objectId: 'obj-11' }, { objectId: 'obj-12' }],
    });
    expect(scrubbed).toEqual({ values: ['closed-shadow-secret', '12/28'], clearedCount: 2, allCleared: true });

    const brokenFrameTreePage = {
      frames: () => [{}],
      context: () => ({
        newCDPSession: async () => ({
          send: async (method: string) => {
            if (method === 'Page.getFrameTree') throw new Error('Protocol error (Page.getFrameTree): Target closed');
            return {};
          },
          detach: async () => undefined,
        }),
      }),
    } as unknown as Page;
    await expect(scrubPageSecretFields(brokenFrameTreePage)).rejects.toBeInstanceOf(ControlFactsUnavailableError);
  });

  it('uses isolated scrub results, marks unreadableFrame when clearing fails or loader read fails, and rethrows programming errors', async () => {
    const page1 = fakePage('loader-clear');
    vi.spyOn(pageSecretHooks, 'scrubPageSecretFields').mockResolvedValueOnce({
      values: ['s3cr3t-shadow'],
      clearedCount: 1,
      allCleared: true,
    });
    const cleared = await scrubTakeoverSecretInputs(page1);
    expect(cleared).toEqual({ scrubbedCount: 1, unreadableFrame: false, permanentlyTainted: true });
    expect(redactPageText(page1, 'val=s3cr3t-shadow')).toBe('val=[redacted]');
    expect(await pageMayShowSecret(page1)).toBe(true);

    // When a detected field stays non-empty after clear attempt, unreadableFrame is true so caller closes the page.
    const page2 = fakePage('loader-stuck');
    vi.spyOn(pageSecretHooks, 'scrubPageSecretFields').mockResolvedValueOnce({
      values: ['stuck-secret'],
      clearedCount: 0,
      allCleared: false,
    });
    const stuck = await scrubTakeoverSecretInputs(page2);
    expect(stuck).toEqual({ scrubbedCount: 0, unreadableFrame: true, permanentlyTainted: true });
    expect(redactPageText(page2, 'val=stuck-secret')).toBe('val=[redacted]');

    // When loader tree read fails with a CDP error after secret discovery, recover via unreadableFrame without throwing.
    const cdpFailPage = {
      context: () => ({
        newCDPSession: async () => ({
          send: async () => {
            throw new Error('Protocol error (Page.getFrameTree): Target closed');
          },
          once: () => undefined,
          detach: async () => undefined,
        }),
      }),
      once: () => undefined,
      frames: () => [],
      url: () => 'https://merchant.example/login',
    } as unknown as Page;
    vi.spyOn(pageSecretHooks, 'scrubPageSecretFields').mockResolvedValueOnce({
      values: ['cdp-secret'],
      clearedCount: 1,
      allCleared: true,
    });
    const recovered = await scrubTakeoverSecretInputs(cdpFailPage);
    expect(recovered).toEqual({ scrubbedCount: 1, unreadableFrame: true, permanentlyTainted: true });
    expect(redactPageText(cdpFailPage, 'cdp-secret')).toBe('[redacted]');
    // Unbound secret remains tracked because loader binding failed.
    expect(await pageMayShowSecret(cdpFailPage)).toBe(true);

    // Genuine programming errors from loader lookup are never swallowed as unreadableFrame.
    const bugPage = {
      context: () => ({
        newCDPSession: async () => {
          throw new TypeError('unexpected null deref');
        },
      }),
      once: () => undefined,
      frames: () => [],
      url: () => 'https://merchant.example/login',
    } as unknown as Page;
    vi.spyOn(pageSecretHooks, 'scrubPageSecretFields').mockResolvedValueOnce({
      values: [],
      clearedCount: 0,
      allCleared: true,
    });
    await expect(scrubTakeoverSecretInputs(bugPage)).rejects.toThrow(TypeError);
  });

  it('scrubs every live tab across an errand via scrubTakeoverSecretInputsAcrossPages', async () => {
    const tab1 = Object.assign(fakePage('loader-tab-1'), { isClosed: () => false });
    const tab2 = Object.assign(fakePage('loader-tab-2'), { isClosed: () => false });
    const brokenTab = Object.assign(fakePage('loader-tab-3'), { isClosed: () => false });
    const closedTab = Object.assign(fakePage('loader-tab-4'), { isClosed: () => true });

    const spy = vi.spyOn(pageSecretHooks, 'scrubPageSecretFields').mockImplementation(async (page) => {
      if (page === tab1) return { values: [], clearedCount: 0, allCleared: true };
      if (page === tab2) return { values: ['secondary-tab-pw'], clearedCount: 1, allCleared: true };
      throw new ControlFactsUnavailableError();
    });

    const result = await scrubTakeoverSecretInputsAcrossPages([tab1, tab2, tab2, brokenTab, closedTab]);
    expect(spy).toHaveBeenCalledTimes(3);
    expect(result).toEqual({ scrubbedCount: 1, unreadableFrame: true, permanentlyTainted: true });
    expect(redactPageText(tab2, 'pw=secondary-tab-pw')).toBe('pw=[redacted]');
  });

  it('scrubs sensitive multi-selects with empty leading option, checks remaining selected options, and resolves aria-labelledby hints', async () => {
    interface MockElementConfig {
      readonly backendNodeId: number;
      readonly localName: 'input' | 'select';
      readonly attrs?: Record<string, string>;
      readonly value?: string;
      readonly options?: Array<{ value: string; selected: boolean; sticky?: boolean }>;
    }

    function createIsolatedScrubPage(
      elementsById: Record<string, { textContent: string }>,
      configs: readonly MockElementConfig[],
    ): {
      readonly page: Page;
      readonly fieldMap: Map<number, Record<string, unknown>>;
    } {
      const sandbox = vm.createContext({
        Object,
        Array,
        Set,
        Map,
        RegExp,
        Boolean,
        String,
        Number,
      });
      vm.runInContext(
        `
        class MockRoot {
          constructor(byId) { this._byId = byId; }
          getElementById(id) { return this._byId[id] || null; }
        }
        class Element {
          constructor(attrs = {}, root = null) {
            this._attrs = { ...attrs };
            this._root = root;
            this.id = attrs.id || '';
            this.name = attrs.name || '';
            this.labels = [];
            this.textContent = '';
          }
          getAttribute(name) { return Object.prototype.hasOwnProperty.call(this._attrs, name) ? this._attrs[name] : null; }
          getRootNode() { return this._root; }
          checkVisibility() { return true; }
        }
        class HTMLElement extends Element {}
        class HTMLInputElement extends HTMLElement {
          constructor(attrs = {}, value = '', root = null) {
            super(attrs, root);
            this.type = attrs.type || 'text';
            this.inputMode = attrs.inputmode || '';
            this.maxLength = -1;
            this._value = value;
          }
          get value() { return this._value; }
          set value(next) { this._value = String(next); }
        }
        class HTMLTextAreaElement extends HTMLElement {
          constructor(attrs = {}, value = '', root = null) {
            super(attrs, root);
            this._value = value;
          }
          get value() { return this._value; }
          set value(next) { this._value = String(next); }
        }
        class HTMLOptionElement extends HTMLElement {
          constructor(value, selected, sticky = false) {
            super({});
            this._value = value;
            this._selected = selected;
            this._sticky = sticky;
          }
          get value() { return this._value; }
          get selected() { return this._selected; }
          set selected(next) { if (!this._sticky) this._selected = Boolean(next); }
        }
        class HTMLSelectElement extends HTMLElement {
          constructor(attrs = {}, options = [], root = null) {
            super(attrs, root);
            this.multiple = Boolean(attrs.multiple);
            this._options = options;
          }
          get options() { return this._options; }
          get selectedIndex() { return this._options.findIndex((o) => o._selected); }
          set selectedIndex(idx) {
            if (idx === -1) {
              for (const option of this._options) {
                if (!option._sticky) option._selected = false;
              }
            }
          }
          get value() {
            const first = this._options.find((o) => o._selected);
            return first ? first._value : '';
          }
        }
        class HTMLButtonElement extends HTMLElement {}
        class HTMLFieldSetElement extends HTMLElement {}
        class HTMLFormElement extends HTMLElement {}
        class HTMLOutputElement extends HTMLElement {}
        class HTMLObjectElement extends HTMLElement {}
        class HTMLAnchorElement extends HTMLElement {}
        class HTMLAreaElement extends HTMLElement {}
        class HTMLDialogElement extends HTMLElement {}
        class HTMLLabelElement extends HTMLElement {}
        class HTMLLegendElement extends HTMLElement {}
        class HTMLScriptElement extends HTMLElement {}
        class HTMLStyleElement extends HTMLElement {}
        class HTMLIFrameElement extends HTMLElement {}
        class ShadowRoot {}
        class Text {}
        globalThis.Element = Element;
        globalThis.HTMLElement = HTMLElement;
        globalThis.HTMLInputElement = HTMLInputElement;
        globalThis.HTMLTextAreaElement = HTMLTextAreaElement;
        globalThis.HTMLOptionElement = HTMLOptionElement;
        globalThis.HTMLSelectElement = HTMLSelectElement;
        globalThis.HTMLButtonElement = HTMLButtonElement;
        globalThis.HTMLFieldSetElement = HTMLFieldSetElement;
        globalThis.HTMLFormElement = HTMLFormElement;
        globalThis.HTMLOutputElement = HTMLOutputElement;
        globalThis.HTMLObjectElement = HTMLObjectElement;
        globalThis.HTMLAnchorElement = HTMLAnchorElement;
        globalThis.HTMLAreaElement = HTMLAreaElement;
        globalThis.HTMLDialogElement = HTMLDialogElement;
        globalThis.HTMLLabelElement = HTMLLabelElement;
        globalThis.HTMLLegendElement = HTMLLegendElement;
        globalThis.HTMLScriptElement = HTMLScriptElement;
        globalThis.HTMLStyleElement = HTMLStyleElement;
        globalThis.HTMLIFrameElement = HTMLIFrameElement;
        globalThis.ShadowRoot = ShadowRoot;
        globalThis.Text = Text;
        globalThis.MockRoot = MockRoot;
        globalThis.document = { documentElement: new HTMLElement(), body: new HTMLElement() };
        globalThis.window = globalThis;
        `,
        sandbox,
      );

      const makeRoot = vm.runInContext('(byId) => new MockRoot(byId)', sandbox) as (
        byId: Record<string, { textContent: string }>,
      ) => unknown;
      const makeInput = vm.runInContext(
        '(attrs, value, root) => new HTMLInputElement(attrs, value, root)',
        sandbox,
      ) as (attrs: Record<string, string>, value: string, root: unknown) => Record<string, unknown>;
      const makeOption = vm.runInContext(
        '(value, selected, sticky) => new HTMLOptionElement(value, selected, sticky)',
        sandbox,
      ) as (value: string, selected: boolean, sticky: boolean) => unknown;
      const makeSelect = vm.runInContext(
        '(attrs, options, root) => new HTMLSelectElement(attrs, options, root)',
        sandbox,
      ) as (attrs: Record<string, string>, options: unknown[], root: unknown) => Record<string, unknown>;

      const root = makeRoot(elementsById);
      const fieldMap = new Map<number, Record<string, unknown>>();
      const objectsById = new Map<string, unknown>();
      for (const cfg of configs) {
        const node =
          cfg.localName === 'select'
            ? makeSelect(
                cfg.attrs ?? {},
                (cfg.options ?? []).map((opt) => makeOption(opt.value, opt.selected, Boolean(opt.sticky))),
                root,
              )
            : makeInput(cfg.attrs ?? {}, cfg.value ?? '', root);
        fieldMap.set(cfg.backendNodeId, node);
      }

      const mainFrame = { isDetached: () => false };
      const session = {
        send: async (method: string, params: Record<string, unknown> = {}) => {
          if (method === 'Page.getFrameTree') {
            return { frameTree: { frame: { id: 'frame-1', loaderId: 'loader-1', url: 'https://merchant.example/' } } };
          }
          if (method === 'Page.createIsolatedWorld') {
            return { executionContextId: 101 };
          }
          if (method === 'Runtime.evaluate') {
            const value: unknown = vm.runInContext(String(params.expression), sandbox);
            return { result: { value } };
          }
          if (method === 'DOM.getDocument') {
            return {
              root: {
                backendNodeId: 1,
                localName: 'html',
                children: configs.map((cfg) => ({ backendNodeId: cfg.backendNodeId, localName: cfg.localName })),
              },
            };
          }
          if (method === 'DOM.resolveNode') {
            const backendNodeId = Number(params.backendNodeId);
            const objectId = `obj-${backendNodeId}`;
            objectsById.set(objectId, fieldMap.get(backendNodeId));
            return { object: { objectId } };
          }
          if (method === 'Runtime.callFunctionOn') {
            const fn = vm.runInContext(`(${String(params.functionDeclaration)})`, sandbox) as (
              ...args: unknown[]
            ) => unknown;
            const rawArgs = (params.arguments as Array<{ value?: unknown; objectId?: string }>) ?? [];
            const resolvedArgs = rawArgs.map((arg) =>
              arg.objectId !== undefined ? objectsById.get(arg.objectId) : arg.value,
            );
            return { result: { value: fn(...resolvedArgs) } };
          }
          return {};
        },
        detach: async () => undefined,
      };
      const page = {
        mainFrame: () => mainFrame,
        frames: () => [mainFrame],
        context: () => ({ newCDPSession: async () => session }),
      } as unknown as Page;
      return { page, fieldMap };
    }

    // 1. Multi-select with empty first selected option + non-empty later selected options, plus aria-labelledby "Security code" vs "Shipping address".
    const { page, fieldMap } = createIsolatedScrubPage(
      {
        'sec-lbl': { textContent: 'Security code' },
        'ship-lbl': { textContent: 'Shipping address' },
      },
      [
        {
          backendNodeId: 10,
          localName: 'select',
          attrs: { name: 'cc-exp-month', multiple: 'true' },
          options: [
            { value: '', selected: true },
            { value: '09-secret', selected: true },
            { value: '12-secret', selected: true },
          ],
        },
        {
          backendNodeId: 11,
          localName: 'input',
          attrs: { type: 'text', 'aria-labelledby': 'sec-lbl' },
          value: '8842',
        },
        {
          backendNodeId: 12,
          localName: 'input',
          attrs: { type: 'text', name: 'shipping_address', 'aria-labelledby': 'ship-lbl' },
          value: '123 Main St',
        },
      ],
    );

    const detected = await readPageSecretValues(page, { takeover: true });
    expect(detected).toEqual(['09-secret', '12-secret', '8842']);

    const scrubbed = await scrubPageSecretFields(page);
    expect(scrubbed).toEqual({
      values: ['09-secret', '12-secret', '8842'],
      clearedCount: 2,
      allCleared: true,
    });
    const selectEl = fieldMap.get(10) as { options: Array<{ selected: boolean }>; selectedIndex: number };
    expect(selectEl.options.every((opt) => !opt.selected)).toBe(true);
    expect(selectEl.selectedIndex).toBe(-1);
    expect((fieldMap.get(11) as { value: string }).value).toBe('');
    expect((fieldMap.get(12) as { value: string }).value).toBe('123 Main St');

    // 2. Sticky later selected option behind an empty first option must fail verification (allCleared: false).
    const stickyHarness = createIsolatedScrubPage({}, [
      {
        backendNodeId: 20,
        localName: 'select',
        attrs: { name: 'user_pin', multiple: 'true' },
        options: [
          { value: '', selected: true },
          { value: 'sticky-9999', selected: true, sticky: true },
        ],
      },
    ]);
    const stickyResult = await scrubPageSecretFields(stickyHarness.page);
    expect(stickyResult).toEqual({
      values: ['sticky-9999'],
      clearedCount: 0,
      allCleared: false,
    });
  });
});
