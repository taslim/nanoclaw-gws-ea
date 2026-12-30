/** Real-Chrome proof that a held page's WebSockets stay on its sites, which no request interception can see. */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';

import * as loginStoreModule from './login-store.js';
import { ensureLeanNavigationGuard, type LeanNavigationGuard } from './navigation-guard.js';
import { holdOnPaymentDestinations, holdOnSite } from './submission-hold.js';
import { testLoginStore } from './testing/login-store.js';

const chromePath = process.env.GWS_EA_BROWSER_TEST_CHROME;
const SECRET = 'correct horse battery';
const PAGE = `<body><iframe src="https://widget.example/frame"></iframe><script>
  if (parent === self) addEventListener('pagehide', () => { const until = performance.now() + 300; while (performance.now() < until); });
  const opened = {};
  globalThis.dial = (name, url) => new Promise((resolve) => {
    const socket = new WebSocket(url);
    socket.onopen = () => { opened[name] = socket; resolve('open'); };
    socket.onerror = () => resolve('refused');
  });
  globalThis.say = (name, text) => opened[name].send(text);
  const worker = new Worker(URL.createObjectURL(new Blob([
    'let s; onmessage = ({ data }) => { if (data.url) { s = new WebSocket(data.url); s.onopen = () => postMessage("open"); s.onerror = () => postMessage("refused"); } else s.send(data.text); };',
  ])));
  globalThis.workerDial = (url) => new Promise((resolve) => { worker.onmessage = ({ data }) => resolve(data); worker.postMessage({ url }); });
  globalThis.workerSay = (text) => worker.postMessage({ text });
</script></body>`;

describe.skipIf(!chromePath)('WebSockets of a page holding a secret', () => {
  const sockets = new Set<Socket>();
  /** Every message a site received, as `host text`. */
  let heard: string[];
  let root: string;
  let server: HttpsServer;
  let proxy: HttpServer;
  let browser: Browser;
  let page: Page;
  let guard: LeanNavigationGuard;

  beforeAll(async () => {
    root = fs.mkdtempSync(join(tmpdir(), 'nanoclaw-socket-hold-'));
    execFileSync(
      '/usr/bin/openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        `${root}/key.pem`,
        '-out',
        `${root}/cert.pem`,
      ].concat(['-days', '1', '-subj', '/CN=shop.example']),
      { stdio: 'ignore' },
    );
    server = createHttpsServer(
      { key: fs.readFileSync(`${root}/key.pem`), cert: fs.readFileSync(`${root}/cert.pem`) },
      (request, response) => {
        response.writeHead(200, { 'content-type': 'text/html', 'access-control-allow-origin': '*' });
        response.end(
          request.url === '/ping' ? 'pong' : request.url === '/frame' ? PAGE.replace(/<iframe.*iframe>/u, '') : PAGE,
        );
      },
    );
    const live = new WebSocketServer({ server });
    live.on('connection', (socket, request) => {
      socket.on('message', (data) => heard.push(`${request.headers.host} ${String(data)}`));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Fixture TLS port missing');
    proxy = createHttpServer();
    proxy.on('connect', (request, socket, head) => {
      if (!request.url?.endsWith('.example:443')) {
        socket.destroy();
        return;
      }
      const upstream = connect(address.port, '127.0.0.1', () => {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) upstream.write(head);
        socket.pipe(upstream).pipe(socket);
      });
      sockets.add(upstream);
      socket.on('error', () => upstream.destroy());
      upstream.on('error', () => socket.destroy());
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const proxyAddress = proxy.address();
    if (!proxyAddress || typeof proxyAddress === 'string') throw new Error('Fixture proxy port missing');
    browser = await chromium.launch({
      executablePath: chromePath,
      headless: true,
      proxy: { server: `http://127.0.0.1:${proxyAddress.port}` },
      args: ['--ignore-certificate-errors'],
    });
  }, 30_000);

  afterAll(async () => {
    await browser?.close();
    for (const socket of sockets) socket.destroy();
    server?.closeAllConnections();
    proxy?.closeAllConnections();
    server?.close();
    proxy?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }, 30_000);

  beforeEach(async () => {
    heard = [];
    vi.spyOn(loginStoreModule, 'getLoginStore').mockResolvedValue(testLoginStore(join(root, 'logins')).store);
    page = await (await browser.newContext()).newPage();
    await page.goto('https://shop.example/sign-in');
    await page.frameLocator('iframe').locator('body').waitFor();
    guard = await ensureLeanNavigationGuard(page);
  });

  afterEach(async () => {
    await page.context().close();
    vi.restoreAllMocks();
  });

  const run = (expression: string, target: Pick<Page, 'evaluate'> = page): Promise<unknown> =>
    target.evaluate(expression);
  const widget = (): Pick<Page, 'evaluate'> => page.frames()[1];
  /** Long enough for a message Chrome did not hold back to arrive. */
  const settle = (): Promise<void> => page.waitForTimeout(400);
  const navigate = (url: string): Promise<unknown> =>
    guard.runWithPolicy({ leasedSite: 'shop.example', beforeNavigate: async () => 'allow' }, () => page.goto(url));

  it.each(['shop.example', 'elsewhere.example'])(
    "keeps the page's sockets on its site until it has been replaced by %s and is gone",
    async (next) => {
      await run(`dial('tracker', 'wss://tracker.example/')`);
      await run(`dial('own', 'wss://live.shop.example/')`);
      await run(`workerDial('wss://tracker.example/')`);
      await run(`dial('tracker', 'wss://tracker.example/')`, widget());

      const release = await holdOnSite(guard, 'shop.example', [SECRET]);
      await run(`say('tracker', 'page ${SECRET}')`);
      await run(`workerSay('worker ${SECRET}')`);
      await run(`say('tracker', 'frame ${SECRET}')`, widget());
      await run(`say('own', 'own')`);
      expect(await run(`dial('late', 'wss://other.example/')`)).toBe('refused');
      expect(await run(`dial('late', 'wss://notshop.example/')`)).toBe('refused');
      expect(await run(`dial('late', 'wss://other.example/')`, widget())).toBe('refused');
      expect(await run(`dial('apex', 'wss://shop.example/')`)).toBe('open');
      expect(await run(`fetch('https://widget.example/ping').then((response) => response.text())`)).toBe('pong');
      await settle();
      expect(heard).toEqual(['live.shop.example own']);

      release();
      await run(`history.pushState({}, '', '/account')`);
      await settle();
      expect(await run(`dial('late', 'wss://other.example/')`)).toBe('refused');

      await navigate(`https://${next}/home`);
      await expect.poll(() => run(`dial('chat', 'wss://chat.example/')`), { timeout: 10_000 }).toBe('open');
      await run(`say('chat', 'hello')`);
      await settle();
      // A cross-site frame's limit ends with its target, so its message may still arrive.
      expect(heard.filter((message) => !message.includes('frame'))).toEqual([
        'live.shop.example own',
        'chat.example hello',
      ]);
    },
    30_000,
  );

  it('lifts once a document replaced during the hold is gone', async () => {
    const release = await holdOnSite(guard, 'shop.example', [SECRET]);
    await navigate('https://shop.example/home');
    expect(await run(`dial('chat', 'wss://chat.example/')`)).toBe('refused');
    release();
    await expect.poll(() => run(`dial('chat', 'wss://chat.example/')`), { timeout: 10_000 }).toBe('open');
  }, 30_000);

  it('allows a socket only where every hold on the document allows it', async () => {
    const release = await holdOnSite(guard, 'shop.example', [SECRET]);
    release();
    const second = await holdOnSite(guard, 'pay.example', [SECRET]);
    expect(await run(`dial('own', 'wss://shop.example/')`)).toBe('refused');
    expect(await run(`dial('pay', 'wss://pay.example/')`)).toBe('refused');
    second();
  }, 30_000);

  it('leaves a checkout its own socket while its payment is held', async () => {
    const release = await holdOnPaymentDestinations(guard, new Set(['pay.example']), [SECRET], {
      checkoutSite: 'shop.example',
    });
    expect(await run(`dial('order', 'wss://live.shop.example/')`)).toBe('open');
    expect(await run(`dial('pay', 'wss://pay.example/')`)).toBe('open');
    expect(await run(`dial('tracker', 'wss://tracker.example/')`)).toBe('refused');
    release();
    await run(`say('order', 'place order')`);
    await expect.poll(() => heard).toEqual(['live.shop.example place order']);
  }, 30_000);
});
