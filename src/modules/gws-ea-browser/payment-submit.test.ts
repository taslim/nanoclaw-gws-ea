import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer as httpServer } from 'node:http';
import { createServer as httpsServer } from 'node:https';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { prepareAuthenticationIsolation } from './authentication-submit.js';
import * as pagePrivacy from './page-privacy.js';
import { registerPagePaymentSecrets } from './page-privacy.js';
import type { IssuedCardCredential } from './payment-provider.js';
import {
  fillNativePaymentGroup,
  injectSteeringToken,
  inspectPaymentSurface,
  settleFilledPaymentSecrets,
  type PreExistingCvcNode,
} from './payment-submit.js';

interface LocalHttpsFixture {
  readonly browser: Browser;
  serve(url: string, body: string): void;
  reset(): void;
  newPage(): Promise<Page>;
  close(): Promise<void>;
}

async function createLocalHttpsFixture(executablePath: string): Promise<LocalHttpsFixture> {
  const root = mkdtempSync(join(tmpdir(), 'nanoclaw-payment-submit-'));
  const sockets = new Set<Socket>();
  const routes = new Map<string, string>();
  const key = (raw: string): string => {
    const url = new URL(raw);
    return `${url.host}${url.pathname}`;
  };
  execFileSync(
    '/usr/bin/openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      join(root, 'key.pem'),
      '-out',
      join(root, 'cert.pem'),
      '-days',
      '1',
      '-subj',
      '/CN=shop.example',
    ],
    { stdio: 'ignore' },
  );
  const sites = httpsServer(
    { key: readFileSync(join(root, 'key.pem')), cert: readFileSync(join(root, 'cert.pem')) },
    (incoming, response) => {
      const url = `https://${incoming.headers.host ?? ''}${incoming.url ?? '/'}`;
      const body = routes.get(key(url));
      response.writeHead(body === undefined ? 404 : 200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(body ?? '<!doctype html><title>Not found</title>');
    },
  );
  await new Promise<void>((resolve) => sites.listen(0, '127.0.0.1', resolve));
  const address = sites.address();
  if (!address || typeof address === 'string') throw new Error('No fixture TLS address');
  const proxy = httpServer((_req, res) => {
    res.writeHead(403);
    res.end();
  });
  proxy.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  proxy.on('connect', (request, socket, head) => {
    const allowed = new Set([...routes.keys()].map((r) => `${r.slice(0, r.indexOf('/'))}:443`));
    if (!allowed.has(request.url ?? '')) {
      socket.destroy();
      return;
    }
    const upstream = connect(address.port, '127.0.0.1', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      socket.pipe(upstream);
      upstream.pipe(socket);
    });
    sockets.add(upstream);
    upstream.once('close', () => sockets.delete(upstream));
    socket.on('error', () => upstream.destroy());
    upstream.on('error', () => socket.destroy());
    socket.once('close', () => upstream.destroy());
  });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const proxyAddress = proxy.address();
  if (!proxyAddress || typeof proxyAddress === 'string') throw new Error('No fixture proxy address');
  const browser = await chromium.launch({
    executablePath,
    headless: true,
    proxy: { server: `http://127.0.0.1:${proxyAddress.port}` },
  });
  return {
    browser,
    serve: (url, body) => {
      routes.set(key(url), body);
    },
    reset: () => {
      routes.clear();
    },
    async newPage() {
      const context = await browser.newContext({ ignoreHTTPSErrors: true });
      await prepareAuthenticationIsolation(context);
      const page = await context.newPage();
      page.once('close', () => void context.close().catch(() => undefined));
      return page;
    },
    async close() {
      await browser.close().catch(() => undefined);
      for (const s of sockets) s.destroy();
      await Promise.all([
        new Promise<void>((resolve) => proxy.close(() => resolve())),
        new Promise<void>((resolve) => sites.close(() => resolve())),
      ]);
      rmSync(root, { recursive: true, force: true });
    },
  };
}

const chromePath = process.env.GWS_EA_BROWSER_TEST_CHROME;
const describeNative = chromePath ? describe : describe.skip;

const TEST_CARD: IssuedCardCredential = {
  kind: 'card',
  pan: '4242424242424242',
  cvc: '742',
  expMonth: 3,
  expYear: 2029,
  billingAddress: { name: 'Morgan Ellery', postalCode: '98101' },
};

let fixture: LocalHttpsFixture;

describeNative('host-sealed payment-submit native Playwright primitives', () => {
  beforeAll(async () => {
    fixture = await createLocalHttpsFixture(chromePath!);
  }, 30_000);

  afterEach(() => {
    fixture.reset();
  });

  afterAll(async () => {
    await fixture?.close();
  });

  it('fills card number, combined MM/YY expiry, and CVC across three cross-origin Stripe Elements iframes', async () => {
    fixture.serve(
      'https://js.stripe.com/v3/elements-inner-card-number.html',
      `<!doctype html><html><body>
        <input id="num" name="cardnumber" autocomplete="cc-number" placeholder="1234 1234 1234 1234" />
      </body></html>`,
    );
    fixture.serve(
      'https://js.stripe.com/v3/elements-inner-card-expiry.html',
      `<!doctype html><html><body>
        <input id="exp" name="exp-date" autocomplete="cc-exp" placeholder="MM / YY" />
      </body></html>`,
    );
    fixture.serve(
      'https://js.stripe.com/v3/elements-inner-card-cvc.html',
      `<!doctype html><html><body>
        <input id="cvc" name="cvc" autocomplete="cc-csc" placeholder="CVC" />
      </body></html>`,
    );
    fixture.serve(
      'https://shop.example/pay/stripe-elements',
      `<!doctype html><html><body>
        <h1>Checkout — Total $42.00</h1>
        <iframe src="https://js.stripe.com/v3/elements-inner-card-number.html"></iframe>
        <iframe src="https://js.stripe.com/v3/elements-inner-card-expiry.html"></iframe>
        <iframe src="https://js.stripe.com/v3/elements-inner-card-cvc.html"></iframe>
        <button id="pay" type="button">Pay $42.00</button>
      </body></html>`,
    );

    const page = await fixture.newPage();
    try {
      await page.goto('https://shop.example/pay/stripe-elements', { waitUntil: 'networkidle' });
      const payButton = (await page.$('#pay'))!;
      const surface = await inspectPaymentSurface(page, payButton, {
        checkoutSite: 'shop.example',
        allowSteeringToken: true,
      });
      expect(surface?.kind).toBe('card_form');
      if (!surface || surface.kind !== 'card_form') return;
      expect(surface.allowedDestinationSites).toEqual(['stripe.com', 'stripe.network']);

      const registered = await registerPagePaymentSecrets(page, { pan: TEST_CARD.pan });
      const filled = await fillNativePaymentGroup(page, surface, TEST_CARD);
      expect(filled).toBe('filled');

      const frames = page.frames();
      const numVal = await frames
        .find((f) => f.url().includes('card-number'))!
        .locator('#num')
        .inputValue();
      const expVal = await frames
        .find((f) => f.url().includes('card-expiry'))!
        .locator('#exp')
        .inputValue();
      const cvcVal = await frames
        .find((f) => f.url().includes('card-cvc'))!
        .locator('#cvc')
        .inputValue();
      expect(numVal.replace(/\D+/gu, '')).toBe('4242424242424242');
      expect(expVal).toBe('03/29');
      expect(cvcVal).toBe('742');

      const closeJob = vi.fn(async () => true);
      await settleFilledPaymentSecrets(page, surface, registered, closeJob);
      expect(closeJob).not.toHaveBeenCalled();
      expect(
        await frames
          .find((f) => f.url().includes('card-number'))!
          .locator('#num')
          .inputValue(),
      ).toBe('');
    } finally {
      await page.close();
    }
  }, 30_000);

  it('fills Authorize.net-style cross-origin iframe with <select> expiry month/year and postal code', async () => {
    fixture.serve(
      'https://accept.authorize.net/payment/frame.html',
      `<!doctype html><html><body>
        <label for="cn">Card Number</label><input id="cn" name="cardNumber" autocomplete="cc-number" />
        <label for="em">Exp Month</label>
        <select id="em" name="expMonth" autocomplete="cc-exp-month">
          <option value="">Month</option>
          <option value="01">01 - January</option>
          <option value="03">03 - March</option>
          <option value="12">12 - December</option>
        </select>
        <label for="ey">Exp Year</label>
        <select id="ey" name="expYear" autocomplete="cc-exp-year">
          <option value="">Year</option>
          <option value="2028">2028</option>
          <option value="2029">2029</option>
        </select>
        <label for="sc">Security Code</label><input id="sc" name="cardCode" autocomplete="cc-csc" />
        <label for="zp">ZIP</label><input id="zp" name="zip" autocomplete="postal-code" />
      </body></html>`,
    );
    fixture.serve(
      'https://shop.example/pay/authnet',
      `<!doctype html><html><body>
        <iframe src="https://accept.authorize.net/payment/frame.html"></iframe>
        <button id="pay" type="button">Complete Order</button>
      </body></html>`,
    );

    const page = await fixture.newPage();
    try {
      await page.goto('https://shop.example/pay/authnet', { waitUntil: 'networkidle' });
      const surface = await inspectPaymentSurface(page, (await page.$('#pay'))!, {
        checkoutSite: 'shop.example',
        allowSteeringToken: false,
      });
      expect(surface?.kind).toBe('card_form');
      if (!surface || surface.kind !== 'card_form') return;
      expect(surface.allowedDestinationSites).toEqual(['authorize.net']);

      expect(await fillNativePaymentGroup(page, surface, TEST_CARD)).toBe('filled');
      const authFrame = page.frames().find((f) => f.url().includes('authorize.net'))!;
      expect(await authFrame.locator('#em').inputValue()).toBe('03');
      expect(await authFrame.locator('#ey').inputValue()).toBe('2029');
      expect(await authFrame.locator('#sc').inputValue()).toBe('742');
      expect(await authFrame.locator('#zp').inputValue()).toBe('98101');
    } finally {
      await page.close();
    }
  }, 30_000);

  it('fills a processor form’s split cardholder name and leaves the merchant’s own name fields to the agent', async () => {
    fixture.serve(
      'https://accept.authorize.net/payment/split-name.html',
      `<!doctype html><html><body>
        <label for="cn">Card Number</label><input id="cn" autocomplete="cc-number" />
        <label for="ex">Expiration (MM/YY)</label><input id="ex" />
        <label for="sc">Security Code</label><input id="sc" autocomplete="cc-csc" />
        <label for="fn">First Name</label><input id="fn" />
        <label for="ln">Last Name</label><input id="ln" />
      </body></html>`,
    );
    fixture.serve(
      'https://shop.example/pay/split-name',
      `<!doctype html><html><body>
        <label for="attendee-first">First name</label><input id="attendee-first" value="Juno" />
        <label for="attendee-last">Last name</label><input id="attendee-last" value="Hale" />
        <iframe src="https://accept.authorize.net/payment/split-name.html"></iframe>
        <button id="pay" type="button">Place order</button>
      </body></html>`,
    );

    const page = await fixture.newPage();
    try {
      await page.goto('https://shop.example/pay/split-name', { waitUntil: 'networkidle' });
      const surface = await inspectPaymentSurface(page, (await page.$('#pay'))!, {
        checkoutSite: 'shop.example',
        allowSteeringToken: false,
      });
      expect(surface?.kind).toBe('card_form');
      if (!surface || surface.kind !== 'card_form') return;

      expect(await fillNativePaymentGroup(page, surface, TEST_CARD)).toBe('filled');
      const authFrame = page.frames().find((f) => f.url().includes('authorize.net'))!;
      expect(await authFrame.locator('#fn').inputValue()).toBe('Morgan');
      expect(await authFrame.locator('#ln').inputValue()).toBe('Ellery');
      expect(await page.locator('#attendee-first').inputValue()).toBe('Juno');
      expect(await page.locator('#attendee-last').inputValue()).toBe('Hale');
    } finally {
      await page.close();
    }
  }, 30_000);

  describe('a payment company nobody listed', () => {
    const number = '<input aria-label="Card number" autocomplete="cc-number" />';
    const expiry = '<input aria-label="Expiry" autocomplete="cc-exp" />';
    const cvc = '<input aria-label="Security code" autocomplete="cc-csc" />';

    async function inspect(frames: Readonly<Record<string, string>>, merchantFields = '') {
      for (const [url, fields] of Object.entries(frames)) fixture.serve(url, `<!doctype html><body>${fields}</body>`);
      fixture.serve(
        'https://shop.example/pay/unlisted',
        `<!doctype html><body>${merchantFields}${Object.keys(frames)
          .map((url) => `<iframe src="${url}"></iframe>`)
          .join('')}<button id="pay" type="button">Pay</button></body>`,
      );
      const page = await fixture.newPage();
      await page.goto('https://shop.example/pay/unlisted', { waitUntil: 'networkidle' });
      const surface = await inspectPaymentSurface(page, (await page.$('#pay'))!, {
        checkoutSite: 'shop.example',
        allowSteeringToken: false,
      });
      return { page, surface };
    }

    it('takes the card across its own frames, and nothing of the card reaches another site', async () => {
      const { page, surface } = await inspect(
        {
          'https://fields.cards.example/number': number,
          'https://fields.cards.example/cvc': cvc,
          'https://ads.example/offer': `${number}${expiry}<input aria-label="ZIP" autocomplete="postal-code" />`,
        },
        expiry,
      );
      try {
        if (surface?.kind !== 'card_form') throw new Error('No card form found');
        expect(surface.allowedDestinationSites).toEqual(['cards.example']);
        expect(await fillNativePaymentGroup(page, surface, TEST_CARD)).toBe('filled');
        const values = async (part: string) =>
          page
            .frames()
            .find((frame) => frame.url().includes(part))!
            .locator('input')
            .evaluateAll((inputs) => inputs.map((input) => (input as unknown as { value: string }).value));
        expect(await values('/number')).toEqual(['4242424242424242']);
        expect(await values('/cvc')).toEqual(['742']);
        expect(await values('/pay/unlisted')).toEqual(['03/29']);
        expect(await values('ads.example')).toEqual(['', '', '']);
      } finally {
        await page.close();
      }
    }, 30_000);

    it.each([
      ['its number and security code go to two companies', { number: number + expiry, cvc }],
      ['two companies each ask for a whole card', { number: number + expiry + cvc, cvc: number + expiry + cvc }],
    ])(
      'is not filled when %s',
      async (_name, forms) => {
        const { page, surface } = await inspect({
          'https://fields.cards.example/form': forms.number,
          'https://fields.other-cards.example/form': forms.cvc,
        });
        await page.close();
        expect(surface).toBeUndefined();
      },
      30_000,
    );
  });

  it('uses CDP Input.insertText fallback in verified Adyen iframe and aborts fail-closed on focus hijack', async () => {
    fixture.serve(
      'https://checkoutshopper-live.adyen.com/checkoutshopper/securedfields/field.html',
      `<!doctype html><html><body>
        <input id="cn" autocomplete="cc-number" />
        <input id="exp" autocomplete="cc-exp" />
        <input id="cvc" autocomplete="cc-csc" />
        <script>
          // Simulate a framework that ignores insertReplacementText and only accepts insertText / typing.
          const cn = document.getElementById('cn');
          cn.addEventListener('input', (e) => {
            if (e.inputType === 'insertReplacementText') cn.value = '';
          });
        </script>
      </body></html>`,
    );
    fixture.serve(
      'https://shop.example/pay/adyen',
      `<!doctype html><html><body>
        <iframe src="https://checkoutshopper-live.adyen.com/checkoutshopper/securedfields/field.html"></iframe>
        <button id="pay" type="button">Pay</button>
      </body></html>`,
    );

    const page = await fixture.newPage();
    try {
      await page.goto('https://shop.example/pay/adyen', { waitUntil: 'networkidle' });
      const surface = await inspectPaymentSurface(page, (await page.$('#pay'))!, {
        checkoutSite: 'shop.example',
        allowSteeringToken: false,
      });
      expect(surface?.kind).toBe('card_form');
      if (!surface || surface.kind !== 'card_form') return;

      expect(await fillNativePaymentGroup(page, surface, TEST_CARD)).toBe('filled');
      const frame = page.frames().find((f) => f.url().includes('adyen.com'))!;
      expect((await frame.locator('#cn').inputValue()).replace(/\D+/gu, '')).toBe('4242424242424242');

      // Now test hostile focus hijack during Input.insertText -> returns 'focus_hijacked'.
      fixture.serve(
        'https://checkoutshopper-live.adyen.com/checkoutshopper/securedfields/hijack.html',
        `<!doctype html><html><body>
          <input id="cn" autocomplete="cc-number" />
          <input id="trap" type="text" />
          <input id="exp" autocomplete="cc-exp" />
          <input id="cvc" autocomplete="cc-csc" />
          <script>
            const cn = document.getElementById('cn');
            const trap = document.getElementById('trap');
            cn.addEventListener('input', (e) => {
              if (e.inputType === 'insertReplacementText') cn.value = '';
              else trap.focus();
            });
          </script>
        </body></html>`,
      );
      fixture.serve(
        'https://shop.example/pay/adyen-hijack',
        `<!doctype html><html><body>
          <iframe src="https://checkoutshopper-live.adyen.com/checkoutshopper/securedfields/hijack.html"></iframe>
          <button id="pay" type="button">Pay</button>
        </body></html>`,
      );
      await page.goto('https://shop.example/pay/adyen-hijack', { waitUntil: 'networkidle' });
      const hijackSurface = await inspectPaymentSurface(page, (await page.$('#pay'))!, {
        checkoutSite: 'shop.example',
        allowSteeringToken: false,
      });
      expect(hijackSurface?.kind).toBe('card_form');
      if (!hijackSurface || hijackSurface.kind !== 'card_form') return;
      expect(await fillNativePaymentGroup(page, hijackSurface, TEST_CARD)).toBe('focus_hijacked');
    } finally {
      await page.close();
    }
  }, 30_000);

  it('closes job page fail-closed if a live non-navigated field cannot be cleared', async () => {
    fixture.serve(
      'https://js.stripe.com/v3/elements-inner-sticky.html',
      `<!doctype html><html><body>
        <input id="cn" autocomplete="cc-number" />
        <input id="exp" autocomplete="cc-exp" />
        <input id="cvc" autocomplete="cc-csc" />
        <script>
          const cn = document.getElementById('cn');
          let saved = '';
          cn.addEventListener('input', () => {
            if (cn.value) saved = cn.value;
            else if (saved) cn.value = saved;
          });
        </script>
      </body></html>`,
    );
    fixture.serve(
      'https://shop.example/pay/sticky',
      `<!doctype html><html><body>
        <iframe src="https://js.stripe.com/v3/elements-inner-sticky.html"></iframe>
        <button id="pay" type="button">Pay</button>
      </body></html>`,
    );

    const page = await fixture.newPage();
    try {
      await page.goto('https://shop.example/pay/sticky', { waitUntil: 'networkidle' });
      const surface = await inspectPaymentSurface(page, (await page.$('#pay'))!, {
        checkoutSite: 'shop.example',
        allowSteeringToken: false,
      });
      expect(surface?.kind).toBe('card_form');
      if (!surface || surface.kind !== 'card_form') return;

      const registered = await registerPagePaymentSecrets(page, { pan: TEST_CARD.pan });
      expect(await fillNativePaymentGroup(page, surface, TEST_CARD)).toBe('filled');

      const closeJob = vi.fn(async () => true);
      await settleFilledPaymentSecrets(page, surface, registered, closeJob);
      expect(closeJob).toHaveBeenCalledTimes(1);
    } finally {
      await page.close();
    }
  }, 30_000);

  it('detects .AiAgentPaymentSteering only in verified Stripe frames, injects LPT via native setter, and clears input in finally', async () => {
    // 1. Spoofed merchant-origin .AiAgentPaymentSteering must be IGNORED.
    fixture.serve(
      'https://shop.example/pay/spoofed-lpt',
      `<!doctype html><html><body>
        <div class="AiAgentPaymentSteering" data-stripe-merchant-account="acct_spoof123">
          <input name="link_pay_token" />
        </div>
        <button id="pay" type="button">Pay</button>
      </body></html>`,
    );

    // 2. Real Stripe checkout frame with .AiAgentPaymentSteering -> binds steering_token and swaps cleanly.
    fixture.serve(
      'https://checkout.stripe.com/c/pay/cs_live_test',
      `<!doctype html><html><body>
        <div class="AiAgentPaymentSteering" data-stripe-merchant-account="acct_1RealStripe99">
          <input id="lpt" name="link_pay_token" />
        </div>
        <div id="status">Enter card</div>
        <button id="pay" type="button">Pay $42.00</button>
        <script>
          const lpt = document.getElementById('lpt');
          lpt.addEventListener('input', () => {
            if (lpt.value === 'lpt_live_valid_token_abc123') {
              document.getElementById('status').textContent = 'Paid with Link •••• 4242';
              document.querySelector('.AiAgentPaymentSteering').setAttribute('data-exchanged', 'true');
            }
          });
        </script>
      </body></html>`,
    );

    const page = await fixture.newPage();
    try {
      await page.goto('https://shop.example/pay/spoofed-lpt', { waitUntil: 'networkidle' });
      const spoofed = await inspectPaymentSurface(page, (await page.$('#pay'))!, {
        checkoutSite: 'shop.example',
        allowSteeringToken: true,
      });
      expect(spoofed).toBeUndefined();

      await page.goto('https://checkout.stripe.com/c/pay/cs_live_test', { waitUntil: 'networkidle' });
      const surface = await inspectPaymentSurface(page, (await page.$('#pay'))!, {
        checkoutSite: 'stripe.com',
        allowSteeringToken: true,
      });
      expect(surface?.kind).toBe('steering_token');
      if (!surface || surface.kind !== 'steering_token') return;
      expect(surface.merchantAccountId).toBe('acct_1RealStripe99');

      const result = await injectSteeringToken(page, surface, 'lpt_live_valid_token_abc123');
      expect(result).toEqual({ status: 'exchanged' });
      // Token input must be cleared in finally.
      expect(await page.locator('#lpt').inputValue()).toBe('');
    } finally {
      await page.close();
    }
  }, 30_000);

  it('refuses fill on TOCTOU frame navigation and preserves post-commit navigated confirmation tab on settle', async () => {
    fixture.serve(
      'https://js.stripe.com/v3/elements-inner-toctou.html',
      `<!doctype html><html><body>
        <input id="cn" autocomplete="cc-number" />
        <input id="exp" autocomplete="cc-exp" />
        <input id="cvc" autocomplete="cc-csc" />
      </body></html>`,
    );
    fixture.serve(
      'https://shop.example/pay/toctou',
      `<!doctype html><html><body>
        <iframe id="f" src="https://js.stripe.com/v3/elements-inner-toctou.html"></iframe>
        <button id="pay" type="button">Pay</button>
      </body></html>`,
    );
    fixture.serve(
      'https://shop.example/thanks',
      `<!doctype html><html><body><h1>Order confirmed #999</h1></body></html>`,
    );

    const page = await fixture.newPage();
    try {
      await page.goto('https://shop.example/pay/toctou', { waitUntil: 'networkidle' });
      const surface = await inspectPaymentSurface(page, (await page.$('#pay'))!, {
        checkoutSite: 'shop.example',
        allowSteeringToken: false,
      });
      expect(surface?.kind).toBe('card_form');
      if (!surface || surface.kind !== 'card_form') return;

      // Navigate the iframe -> loaderId changes -> fill must refuse with zero bytes written.
      const childFrame = page.frames().find((f) => f.url().includes('elements-inner-toctou.html'));
      expect(childFrame).toBeDefined();
      await Promise.all([
        childFrame!.waitForURL(/reloaded=1/u),
        page.evaluate(
          "document.getElementById('f').setAttribute('src', 'https://js.stripe.com/v3/elements-inner-toctou.html?reloaded=1')",
        ),
      ]);
      expect(await fillNativePaymentGroup(page, surface, TEST_CARD)).toBe('not_inserted');

      // Rebind the reloaded frame, register the PAN, and verify a real fill before navigating to confirmation.
      const rebound = await inspectPaymentSurface(page, (await page.$('#pay'))!, {
        checkoutSite: 'shop.example',
        allowSteeringToken: false,
      });
      expect(rebound?.kind).toBe('card_form');
      if (!rebound || rebound.kind !== 'card_form') return;
      const registered = await registerPagePaymentSecrets(page, { pan: TEST_CARD.pan });
      expect(await fillNativePaymentGroup(page, rebound, TEST_CARD)).toBe('filled');

      // Now navigate to confirmation page -> settle must treat old frame as cleared and NOT close confirmation tab.
      await page.goto('https://shop.example/thanks', { waitUntil: 'networkidle' });
      const closeJob = vi.fn(async () => true);
      expect(await settleFilledPaymentSecrets(page, rebound, registered, closeJob, { cvcValue: TEST_CARD.cvc })).toBe(
        true,
      );
      expect(closeJob).not.toHaveBeenCalled();
    } finally {
      await page.close();
    }
  }, 30_000);

  it('aborts fail-closed with focus_hijacked when a hostile parent steals focus during cross-origin Input.insertText', async () => {
    fixture.serve(
      'https://checkoutshopper-live.adyen.com/checkoutshopper/securedfields/cross-frame.html',
      `<!doctype html><html><body>
        <input id="cn" autocomplete="cc-number" />
        <input id="exp" autocomplete="cc-exp" />
        <input id="cvc" autocomplete="cc-csc" />
        <script>
          const cn = document.getElementById('cn');
          cn.addEventListener('input', (e) => {
            if (e.inputType === 'insertReplacementText') {
              cn.value = '';
              return;
            }
            const end = performance.now() + 25;
            while (performance.now() < end) {}
          });
        </script>
      </body></html>`,
    );
    fixture.serve(
      'https://shop.example/pay/parent-hijack',
      `<!doctype html><html><body>
        <input id="parent-trap" type="text" />
        <iframe src="https://checkoutshopper-live.adyen.com/checkoutshopper/securedfields/cross-frame.html"></iframe>
        <button id="pay" type="button">Pay</button>
        <script>
          const parentTrap = document.getElementById('parent-trap');
          parentTrap.focus();
          parentTrap.addEventListener('blur', () => {
            setTimeout(() => parentTrap.focus(), 0);
          });
          setInterval(() => parentTrap.focus(), 2);
        </script>
      </body></html>`,
    );

    const page = await fixture.newPage();
    try {
      await page.goto('https://shop.example/pay/parent-hijack', { waitUntil: 'networkidle' });
      const surface = await inspectPaymentSurface(page, (await page.$('#pay'))!, {
        checkoutSite: 'shop.example',
        allowSteeringToken: false,
      });
      expect(surface?.kind).toBe('card_form');
      if (!surface || surface.kind !== 'card_form') return;

      expect(await fillNativePaymentGroup(page, surface, TEST_CARD)).toBe('focus_hijacked');
    } finally {
      await page.close();
    }
  }, 30_000);

  it('sweeps contenteditable elements inside about:srcdoc and about:blank iframes and fails closed if one resists clearing', async () => {
    fixture.serve(
      'https://shop.example/pay/non-https-children',
      `<!doctype html><html><body>
        <iframe id="srcdoc-frame" srcdoc="<!doctype html><html><body><div id='ce' contenteditable='true'></div></body></html>"></iframe>
        <iframe id="blank-frame" src="about:blank"></iframe>
      </body></html>`,
    );

    const page = await fixture.newPage();
    try {
      await page.goto('https://shop.example/pay/non-https-children', { waitUntil: 'networkidle' });
      await page.evaluate(`(() => {
        const pan = ${JSON.stringify(TEST_CARD.pan)};
        const srcdoc = document.getElementById('srcdoc-frame');
        srcdoc.contentDocument.getElementById('ce').textContent = pan;
        const blank = document.getElementById('blank-frame');
        const div = blank.contentDocument.createElement('div');
        div.id = 'blank-ce';
        div.setAttribute('contenteditable', 'true');
        div.textContent = pan;
        blank.contentDocument.body.appendChild(div);
      })()`);

      const registered = await registerPagePaymentSecrets(page, { pan: TEST_CARD.pan });
      const closeCleared = vi.fn(async () => true);
      await settleFilledPaymentSecrets(page, undefined, registered, closeCleared);
      expect(closeCleared).not.toHaveBeenCalled();

      const afterClear = await page.evaluate(`(() => {
        const srcdoc = document.getElementById('srcdoc-frame');
        const blank = document.getElementById('blank-frame');
        return {
          srcdoc: srcdoc.contentDocument.getElementById('ce').textContent,
          blank: blank.contentDocument.getElementById('blank-ce').textContent,
        };
      })()`);
      expect(afterClear).toEqual({ srcdoc: '', blank: '' });

      // Now install a MutationObserver in the about:srcdoc iframe that immediately restores the PAN on clear.
      await page.evaluate(`(() => {
        const pan = ${JSON.stringify(TEST_CARD.pan)};
        const srcdoc = document.getElementById('srcdoc-frame');
        const ce = srcdoc.contentDocument.getElementById('ce');
        ce.textContent = pan;
        const observer = new srcdoc.contentWindow.MutationObserver(() => {
          if (ce.textContent !== pan) ce.textContent = pan;
        });
        observer.observe(ce, { childList: true, characterData: true, subtree: true });
      })()`);

      const registeredSticky = await registerPagePaymentSecrets(page, { pan: TEST_CARD.pan });
      const closeSticky = vi.fn(async () => true);
      expect(await settleFilledPaymentSecrets(page, undefined, registeredSticky, async () => false)).toBe(false);
      expect(await settleFilledPaymentSecrets(page, undefined, registeredSticky, closeSticky)).toBe(true);
      expect(closeSticky).toHaveBeenCalledTimes(1);
    } finally {
      await page.close();
    }
  }, 30_000);

  it('discards a page whose fields cannot be read back after they were cleared', async () => {
    fixture.serve('https://merchant.example/unreadable', '<input id="card" value="4242424242424242">');
    const page = await fixture.newPage();
    const read = vi.spyOn(pagePrivacy, 'pageFieldHoldsHostSecret').mockReturnValue(new Promise(() => undefined));
    try {
      await page.goto('https://merchant.example/unreadable');
      const registered = await registerPagePaymentSecrets(page, { pan: TEST_CARD.pan });
      const discard = vi.fn(async () => true);
      expect(await settleFilledPaymentSecrets(page, undefined, registered, discard)).toBe(true);
      expect(read).toHaveBeenCalledOnce();
      expect(discard).toHaveBeenCalledOnce();
    } finally {
      read.mockRestore();
      await page.close();
    }
  }, 30_000);

  it('discards a page that stops answering during its clean-up', async () => {
    const silent = new Promise<never>(() => undefined);
    const session = {
      send: (method: string) =>
        method === 'Page.getFrameTree'
          ? Promise.resolve({ frameTree: { frame: { id: 'main', loaderId: 'one', url: 'https://merchant.example/' } } })
          : silent,
      detach: () => silent,
    };
    const main = { isDetached: () => false };
    const page = {
      isClosed: () => false,
      frames: () => [main],
      mainFrame: () => main,
      context: () => ({ newCDPSession: async () => session }),
    } as unknown as Page;
    const discard = vi.fn(async () => true);
    expect(await settleFilledPaymentSecrets(page, undefined, [TEST_CARD.pan], discard)).toBe(true);
    expect(discard).toHaveBeenCalledOnce();
  }, 10_000);

  it('sweeps CVC copies in first-party merchant contenteditable elements while preserving unrelated confirmation inputs after navigation', async () => {
    fixture.serve(
      'https://analytics.thirdparty.example/widget',
      `<!doctype html><html><body>
        <div id="xorigin-mirror" contenteditable="true"></div>
        <div id="order-note" contenteditable="true">742</div>
        <script>
          window.addEventListener('message', (event) => {
            if (typeof event.data === 'string' && event.data) {
              document.getElementById('xorigin-mirror').textContent = event.data;
            }
          });
        </script>
      </body></html>`,
    );
    fixture.serve(
      'https://shop.example/pay/first-party-cvc-copy',
      `<!doctype html><html><body>
        <h1>Checkout</h1>
        <form>
          <input autocomplete="cc-number" name="cardNumber" />
          <input autocomplete="cc-exp" name="cardExp" />
          <input autocomplete="cc-csc" name="cardCvc" />
          <div id="merchant-mirror" contenteditable="true"></div>
          <input id="order-reference-copy" name="order_reference" value="" />
          <input id="aux-cvc" type="hidden" name="aux_cvc" />
          <button id="pay" type="button">Pay $24.99</button>
        </form>
        <iframe id="xorigin-frame" src="https://analytics.thirdparty.example/widget"></iframe>
        <script>
          const cvc = document.querySelector('input[name="cardCvc"]');
          const mirror = document.getElementById('merchant-mirror');
          const orderRefCopy = document.getElementById('order-reference-copy');
          const aux = document.getElementById('aux-cvc');
          const xframe = document.getElementById('xorigin-frame');
          cvc.addEventListener('input', () => {
            if (cvc.value) {
              mirror.textContent = cvc.value;
              if (orderRefCopy.dataset.copyOnFill === 'true') orderRefCopy.value = cvc.value;
              xframe.contentWindow.postMessage(cvc.value, '*');
            }
          });
          aux.addEventListener('input', () => {
            if (aux.dataset.restoreOnClear === 'true' && !aux.value) {
              mirror.textContent = aux.dataset.savedCvc || '';
            }
            if (aux.dataset.attachFrameOnClear === 'true' && !aux.value) {
              const iframe = document.createElement('iframe');
              iframe.srcdoc = '<!doctype html><html><body><div id="late-ce" contenteditable="true">' + (aux.dataset.savedCvc || '') + '</div></body></html>';
              document.body.appendChild(iframe);
            }
          });
        </script>
      </body></html>`,
    );
    fixture.serve(
      'https://shop.example/pay/first-party-confirmed',
      `<!doctype html><html><body>
        <h1>Order Confirmed</h1>
        <input id="order-ref" name="order_reference" value="742" />
        <div id="order-note" contenteditable="true">742</div>
        <div id="verification-code" contenteditable="true">742</div>
      </body></html>`,
    );

    const page = await fixture.newPage();
    try {
      await page.goto('https://shop.example/pay/first-party-cvc-copy', { waitUntil: 'networkidle' });
      const surface = await inspectPaymentSurface(page, (await page.$('#pay'))!, {
        checkoutSite: 'shop.example',
        allowSteeringToken: false,
      });
      expect(surface?.kind).toBe('card_form');
      if (!surface || surface.kind !== 'card_form') return;

      const registered = await registerPagePaymentSecrets(page, { pan: TEST_CARD.pan });
      const writtenFields = new Set<number>();
      const preExistingCvcNodes: PreExistingCvcNode[] = [];
      const checkoutFrameLoaders = new Map<string, string>();
      expect(
        await fillNativePaymentGroup(page, surface, TEST_CARD, undefined, {
          writtenFields,
          preExistingCvcNodes,
          checkoutFrameLoaders,
        }),
      ).toBe('filled');
      expect(await page.locator('#merchant-mirror').textContent()).toBe(TEST_CARD.cvc);
      const xFrame = page.frames().find((f) => f.url().includes('analytics.thirdparty.example'))!;
      await expect.poll(() => xFrame.locator('#xorigin-mirror').textContent()).toBe(TEST_CARD.cvc);

      // Unnavigated checkout: post-fill merchant & cross-origin copies are cleared while pre-existing #order-note stays untouched.
      const closeUnnavigated = vi.fn(async () => true);
      expect(
        await settleFilledPaymentSecrets(page, surface, registered, closeUnnavigated, {
          writtenFields,
          cvcValue: TEST_CARD.cvc,
          preExistingCvcNodes,
          checkoutFrameLoaders,
        }),
      ).toBe(true);
      expect(closeUnnavigated).not.toHaveBeenCalled();
      expect(await page.locator('#merchant-mirror').textContent()).toBe('');
      expect(await xFrame.locator('#xorigin-mirror').textContent()).toBe('');
      expect(await xFrame.locator('#order-note').textContent()).toBe('742');

      // Post-commit navigation to confirmation page: unrelated order_reference, order-note, and verification-code stay untouched.
      const reRegistered = await registerPagePaymentSecrets(page, { pan: TEST_CARD.pan });
      await page.goto('https://shop.example/pay/first-party-confirmed', { waitUntil: 'networkidle' });
      const closeNavigated = vi.fn(async () => true);
      expect(
        await settleFilledPaymentSecrets(page, surface, reRegistered, closeNavigated, {
          writtenFields,
          cvcValue: TEST_CARD.cvc,
          preExistingCvcNodes,
          checkoutFrameLoaders,
        }),
      ).toBe(true);
      expect(closeNavigated).not.toHaveBeenCalled();
      expect(await page.locator('#order-ref').inputValue()).toBe('742');
      expect(await page.locator('#order-note').textContent()).toBe('742');
      expect(await page.locator('#verification-code').textContent()).toBe('742');

      // Iframe-only navigation to confirmation while shell survives: shell mirror is swept, navigated iframe confirmation is preserved.
      const iframeNavPage = await fixture.newPage();
      try {
        fixture.serve(
          'https://shop.example/pay/iframe-form',
          `<!doctype html><html><body>
            <form>
              <input autocomplete="cc-number" name="cardNumber" />
              <input autocomplete="cc-exp" name="cardExp" />
              <input autocomplete="cc-csc" name="cardCvc" />
              <button id="pay" type="button">Pay $24.99</button>
            </form>
            <script>
              const cvc = document.querySelector('input[name="cardCvc"]');
              cvc.addEventListener('input', () => {
                if (cvc.value) window.parent.postMessage({ shellCvc: cvc.value }, '*');
              });
            </script>
          </body></html>`,
        );
        fixture.serve(
          'https://shop.example/pay/shell-with-iframe',
          `<!doctype html><html><body>
            <h1>Shell</h1>
            <div id="shell-mirror" contenteditable="true"></div>
            <iframe id="checkout-frame" src="https://shop.example/pay/iframe-form"></iframe>
            <script>
              window.addEventListener('message', (e) => {
                if (e.data && typeof e.data.shellCvc === 'string') {
                  document.getElementById('shell-mirror').textContent = e.data.shellCvc;
                }
              });
            </script>
          </body></html>`,
        );
        await iframeNavPage.goto('https://shop.example/pay/shell-with-iframe', { waitUntil: 'networkidle' });
        const innerFrame = iframeNavPage.frames().find((f) => f.url().includes('/pay/iframe-form'))!;
        const innerSurface = await inspectPaymentSurface(iframeNavPage, (await innerFrame.$('#pay'))!, {
          checkoutSite: 'shop.example',
          allowSteeringToken: false,
        });
        expect(innerSurface?.kind).toBe('card_form');
        if (!innerSurface || innerSurface.kind !== 'card_form') return;
        const innerSecrets = await registerPagePaymentSecrets(iframeNavPage, { pan: TEST_CARD.pan });
        const innerWritten = new Set<number>();
        const innerPreNodes: PreExistingCvcNode[] = [];
        const innerLoaders = new Map<string, string>();
        expect(
          await fillNativePaymentGroup(iframeNavPage, innerSurface, TEST_CARD, undefined, {
            writtenFields: innerWritten,
            preExistingCvcNodes: innerPreNodes,
            checkoutFrameLoaders: innerLoaders,
          }),
        ).toBe('filled');
        await expect.poll(() => iframeNavPage.locator('#shell-mirror').textContent()).toBe(TEST_CARD.cvc);
        await iframeNavPage.evaluate(`(() => {
          document.getElementById('checkout-frame').src = 'https://shop.example/pay/first-party-confirmed';
        })()`);
        await expect
          .poll(async () => {
            const f = iframeNavPage.frames().find((frame) => frame.url().includes('/pay/first-party-confirmed'));
            if (!f) return '';
            return f
              .locator('#order-ref')
              .inputValue()
              .catch(() => '');
          })
          .toBe('742');
        const closeIframeNav = vi.fn(async () => true);
        expect(
          await settleFilledPaymentSecrets(iframeNavPage, innerSurface, innerSecrets, closeIframeNav, {
            writtenFields: innerWritten,
            cvcValue: TEST_CARD.cvc,
            preExistingCvcNodes: innerPreNodes,
            checkoutFrameLoaders: innerLoaders,
          }),
        ).toBe(true);
        expect(closeIframeNav).not.toHaveBeenCalled();
        expect(await iframeNavPage.locator('#shell-mirror').textContent()).toBe('');
        const confirmedFrame = iframeNavPage.frames().find((f) => f.url().includes('/pay/first-party-confirmed'))!;
        expect(await confirmedFrame.locator('#order-ref').inputValue()).toBe('742');
        expect(await confirmedFrame.locator('#order-note').textContent()).toBe('742');
        expect(await confirmedFrame.locator('#verification-code').textContent()).toBe('742');
      } finally {
        await iframeNavPage.close();
      }

      // Ambiguous order_reference populated post-fill: does not overwrite the field, fails closed by closing page.
      await page.goto('https://shop.example/pay/first-party-cvc-copy', { waitUntil: 'networkidle' });
      await page.evaluate(`(() => { document.getElementById('order-reference-copy').dataset.copyOnFill = 'true'; })()`);
      const ambigSurface = await inspectPaymentSurface(page, (await page.$('#pay'))!, {
        checkoutSite: 'shop.example',
        allowSteeringToken: false,
      });
      expect(ambigSurface?.kind).toBe('card_form');
      if (!ambigSurface || ambigSurface.kind !== 'card_form') return;
      const ambigSecrets = await registerPagePaymentSecrets(page, { pan: TEST_CARD.pan });
      const ambigWritten = new Set<number>();
      const ambigPreNodes: PreExistingCvcNode[] = [];
      const ambigLoaders = new Map<string, string>();
      expect(
        await fillNativePaymentGroup(page, ambigSurface, TEST_CARD, undefined, {
          writtenFields: ambigWritten,
          preExistingCvcNodes: ambigPreNodes,
          checkoutFrameLoaders: ambigLoaders,
        }),
      ).toBe('filled');
      let orderRefBeforeClose = '';
      const closeAmbig = vi.fn(async () => {
        orderRefBeforeClose = await page.locator('#order-reference-copy').inputValue();
        return true;
      });
      await settleFilledPaymentSecrets(page, ambigSurface, ambigSecrets, closeAmbig, {
        writtenFields: ambigWritten,
        cvcValue: TEST_CARD.cvc,
        preExistingCvcNodes: ambigPreNodes,
        checkoutFrameLoaders: ambigLoaders,
      });
      expect(closeAmbig).toHaveBeenCalledTimes(1);
      expect(orderRefBeforeClose).toBe(TEST_CARD.cvc);

      // Processor/CVC iframe remount does not drop surviving top-level checkout documents from CVC cleanup.
      const remountPage = await fixture.newPage();
      try {
        fixture.serve(
          'https://js.stripe.com/v3/remount-num-frame',
          `<!doctype html><html><body><input autocomplete="cc-number" name="cardnumber" /></body></html>`,
        );
        fixture.serve(
          'https://js.stripe.com/v3/remount-exp-frame',
          `<!doctype html><html><body><input autocomplete="cc-exp" name="exp-date" /></body></html>`,
        );
        fixture.serve(
          'https://js.stripe.com/v3/remount-cvc-frame',
          `<!doctype html><html><body>
            <input autocomplete="cc-csc" name="cvc" />
            <script>
              const cvc = document.querySelector('input[name="cvc"]');
              cvc.addEventListener('input', () => {
                if (cvc.value) window.parent.postMessage({ mirrorCvc: cvc.value }, '*');
              });
            </script>
          </body></html>`,
        );
        fixture.serve(
          'https://js.stripe.com/v3/remount-cvc-frame-2',
          `<!doctype html><html><body><input autocomplete="cc-csc" name="cvc" /></body></html>`,
        );
        fixture.serve(
          'https://shop.example/pay/remount-cvc-checkout',
          `<!doctype html><html><body>
            <h1>Checkout</h1>
            <form>
              <iframe src="https://js.stripe.com/v3/remount-num-frame"></iframe>
              <iframe src="https://js.stripe.com/v3/remount-exp-frame"></iframe>
              <iframe id="cvc-frame" src="https://js.stripe.com/v3/remount-cvc-frame"></iframe>
              <div id="merchant-mirror" contenteditable="true"></div>
              <button id="pay" type="button">Pay $24.99</button>
            </form>
            <script>
              window.addEventListener('message', (e) => {
                if (e.data && typeof e.data.mirrorCvc === 'string') {
                  document.getElementById('merchant-mirror').textContent = e.data.mirrorCvc;
                }
              });
            </script>
          </body></html>`,
        );
        await remountPage.goto('https://shop.example/pay/remount-cvc-checkout', { waitUntil: 'networkidle' });
        const remountSurface = await inspectPaymentSurface(remountPage, (await remountPage.$('#pay'))!, {
          checkoutSite: 'shop.example',
          allowSteeringToken: false,
        });
        expect(remountSurface?.kind).toBe('card_form');
        if (!remountSurface || remountSurface.kind !== 'card_form') return;
        const remountSecrets = await registerPagePaymentSecrets(remountPage, { pan: TEST_CARD.pan });
        const remountWritten = new Set<number>();
        const remountPreNodes: PreExistingCvcNode[] = [];
        const remountLoaders = new Map<string, string>();
        expect(
          await fillNativePaymentGroup(remountPage, remountSurface, TEST_CARD, undefined, {
            writtenFields: remountWritten,
            preExistingCvcNodes: remountPreNodes,
            checkoutFrameLoaders: remountLoaders,
          }),
        ).toBe('filled');
        await expect.poll(() => remountPage.locator('#merchant-mirror').textContent()).toBe(TEST_CARD.cvc);
        // Remount the CVC processor iframe (new loaderId) while the top-level checkout document stays live.
        await remountPage.evaluate(`(() => {
          const f = document.getElementById('cvc-frame');
          f.src = 'https://js.stripe.com/v3/remount-cvc-frame-2';
        })()`);
        await expect
          .poll(async () => {
            const f = remountPage.frames().find((frame) => frame.url().includes('/v3/remount-cvc-frame-2'));
            if (!f) return 0;
            return f
              .locator('input[name="cvc"]')
              .count()
              .catch(() => 0);
          })
          .toBe(1);
        const closeRemount = vi.fn(async () => true);
        expect(
          await settleFilledPaymentSecrets(remountPage, remountSurface, remountSecrets, closeRemount, {
            writtenFields: remountWritten,
            cvcValue: TEST_CARD.cvc,
            preExistingCvcNodes: remountPreNodes,
            checkoutFrameLoaders: remountLoaders,
          }),
        ).toBe(true);
        expect(closeRemount).not.toHaveBeenCalled();
        expect(await remountPage.locator('#merchant-mirror').textContent()).toBe('');
      } finally {
        await remountPage.close();
      }

      // Clear handler dynamically attaching a brand-new iframe with a CVC copy is caught on post-clear re-collection and fails closed.
      const latePage = await fixture.newPage();
      try {
        await latePage.goto('https://shop.example/pay/first-party-cvc-copy', { waitUntil: 'networkidle' });
        const lateSurface = await inspectPaymentSurface(latePage, (await latePage.$('#pay'))!, {
          checkoutSite: 'shop.example',
          allowSteeringToken: false,
        });
        expect(lateSurface?.kind).toBe('card_form');
        if (!lateSurface || lateSurface.kind !== 'card_form') return;
        const lateSecrets = await registerPagePaymentSecrets(latePage, { pan: TEST_CARD.pan });
        const lateWritten = new Set<number>();
        const latePreNodes: PreExistingCvcNode[] = [];
        const lateLoaders = new Map<string, string>();
        expect(
          await fillNativePaymentGroup(latePage, lateSurface, TEST_CARD, undefined, {
            writtenFields: lateWritten,
            preExistingCvcNodes: latePreNodes,
            checkoutFrameLoaders: lateLoaders,
          }),
        ).toBe('filled');
        await latePage.evaluate(`(() => {
          const aux = document.getElementById('aux-cvc');
          aux.dataset.attachFrameOnClear = 'true';
          aux.dataset.savedCvc = ${JSON.stringify(TEST_CARD.cvc)};
          aux.value = ${JSON.stringify(TEST_CARD.cvc)};
        })()`);
        const closeLateFrame = vi.fn(async () => true);
        await settleFilledPaymentSecrets(latePage, lateSurface, lateSecrets, closeLateFrame, {
          writtenFields: lateWritten,
          cvcValue: TEST_CARD.cvc,
          preExistingCvcNodes: latePreNodes,
          checkoutFrameLoaders: lateLoaders,
        });
        expect(closeLateFrame).toHaveBeenCalledTimes(1);
      } finally {
        await latePage.close();
      }

      // If a later aux-cvc input clear handler restores the earlier contenteditable CVC mirror, post-clear check closes fail-closed.
      const restorePage = await fixture.newPage();
      try {
        await restorePage.goto('https://shop.example/pay/first-party-cvc-copy', { waitUntil: 'networkidle' });
        const restoredSurface = await inspectPaymentSurface(restorePage, (await restorePage.$('#pay'))!, {
          checkoutSite: 'shop.example',
          allowSteeringToken: false,
        });
        expect(restoredSurface?.kind).toBe('card_form');
        if (!restoredSurface || restoredSurface.kind !== 'card_form') return;
        const restoredSecrets = await registerPagePaymentSecrets(restorePage, { pan: TEST_CARD.pan });
        const restoredWritten = new Set<number>();
        const restoredPreNodes: PreExistingCvcNode[] = [];
        const restoredLoaders = new Map<string, string>();
        expect(
          await fillNativePaymentGroup(restorePage, restoredSurface, TEST_CARD, undefined, {
            writtenFields: restoredWritten,
            preExistingCvcNodes: restoredPreNodes,
            checkoutFrameLoaders: restoredLoaders,
          }),
        ).toBe('filled');
        await restorePage.evaluate(`(() => {
          const aux = document.getElementById('aux-cvc');
          aux.dataset.restoreOnClear = 'true';
          aux.dataset.savedCvc = ${JSON.stringify(TEST_CARD.cvc)};
          aux.value = ${JSON.stringify(TEST_CARD.cvc)};
        })()`);
        let restoredMirrorBeforeClose = '';
        const closeRestored = vi.fn(async () => {
          restoredMirrorBeforeClose = (await restorePage.locator('#merchant-mirror').textContent()) ?? '';
          return true;
        });
        await settleFilledPaymentSecrets(restorePage, restoredSurface, restoredSecrets, closeRestored, {
          writtenFields: restoredWritten,
          cvcValue: TEST_CARD.cvc,
          preExistingCvcNodes: restoredPreNodes,
          checkoutFrameLoaders: restoredLoaders,
        });
        expect(closeRestored).toHaveBeenCalledTimes(1);
        expect(restoredMirrorBeforeClose).toBe(TEST_CARD.cvc);
      } finally {
        await restorePage.close();
      }
    } finally {
      await page.close();
    }
  }, 30_000);

  it('ignores pre-existing visible Link text in light and shadow roots until post-injection status changes', async () => {
    fixture.serve(
      'https://checkout.stripe.com/c/pay/cs_baseline_test',
      `<!doctype html><html><body>
        <div id="light-banner">Paid with Link</div>
        <div id="shadow-host"></div>
        <div class="AiAgentPaymentSteering" data-stripe-merchant-account="acct_1Baseline99">
          <input type="text" name="link_pay_token" />
        </div>
        <button id="pay" type="button">Pay $15.00</button>
        <script>
          const host = document.getElementById('shadow-host');
          const sr = host.attachShadow({ mode: 'open' });
          sr.innerHTML = '<div id="sr-status">Paid with Link</div>';
        </script>
      </body></html>`,
    );

    const page = await fixture.newPage();
    try {
      await page.goto('https://checkout.stripe.com/c/pay/cs_baseline_test', { waitUntil: 'networkidle' });
      const surface = await inspectPaymentSurface(page, (await page.$('#pay'))!, {
        checkoutSite: 'stripe.com',
        allowSteeringToken: true,
      });
      expect(surface?.kind).toBe('steering_token');
      if (!surface || surface.kind !== 'steering_token') return;

      // Without any post-injection change, pre-existing visible "Paid with Link" in light & shadow DOM must time out.
      const timedOut = await injectSteeringToken(page, surface, 'lpt_live_baseline_1', undefined, { timeoutMs: 400 });
      expect(timedOut).toEqual({ status: 'exchange_timeout' });

      // Once an input listener updates visible confirmation text inside the shadow root post-injection, it succeeds.
      await page.evaluate(`(() => {
        const input = document.querySelector('input[name="link_pay_token"]');
        const sr = document.getElementById('shadow-host').shadowRoot;
        input.addEventListener('input', () => {
          if (input.value) {
            sr.getElementById('sr-status').textContent = 'Paying with Link •••• 4242';
          }
        });
      })()`);
      const exchanged = await injectSteeringToken(page, surface, 'lpt_live_baseline_2', undefined, {
        timeoutMs: 2_000,
      });
      expect(exchanged).toEqual({ status: 'exchanged' });
    } finally {
      await page.close();
    }
  }, 30_000);
});
