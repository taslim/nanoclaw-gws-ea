import fs from 'node:fs';
import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type RequestListener,
  type Server,
} from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { afterEach, expect, it } from 'vitest';
import { closeDb, getDb, initTestDb, runMigrations } from '../../../db/index.js';
import { DENY, defineGuardedAction } from '../../../guard/index.js';
import '../../gws-ea-profile/index.js';
import type { PrincipalPageMount, WebMountPath } from '../mounts.js';
import {
  escapeHtml,
  icon,
  InvalidSubmission,
  pageHeaders,
  pageNonce,
  readShell,
  readSubmission,
  refuse,
  renderAppIcon,
  renderButton,
  renderCopyButton,
  renderCopyIconButton,
  renderField,
  renderKeyValues,
  renderMenu,
  renderPageHeader,
  renderPageHeading,
  renderPrincipalPage,
  renderRow,
  renderSegmented,
  renderStack,
  sameOriginJson,
  sendJson,
  sendPage,
  sendUnavailable,
  type Shell,
} from './index.js';

const HOST = 'juno.example.test';
const linkGuard = defineGuardedAction({ action: 'test.kit-link', decide: () => DENY('test') });
const shell: Shell = {
  assistantFirstName: 'Juno <Hale>',
  pages: [
    { title: 'Home', path: '/' },
    { title: 'Logins', path: '/logins' },
  ],
};
let server: Server | undefined;

afterEach(async () => {
  server?.closeAllConnections();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
});

function page(
  name: string,
  mountPath: WebMountPath,
  title: string,
  attention?: PrincipalPageMount['attention'],
): PrincipalPageMount {
  return {
    name,
    audience: 'principal',
    path: mountPath,
    methods: ['GET'],
    title,
    ...(attention ? { attention } : {}),
    linkGuard,
    handler: () => () => undefined,
  };
}

interface Reply {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}
async function serve(listener: RequestListener, method = 'GET', body?: string): Promise<Reply> {
  server = createServer(listener);
  await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No test server port');
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest({ hostname: '127.0.0.1', port: address.port, method, path: '/' }, (response) => {
      let output = '';
      response.on('data', (chunk: Buffer) => {
        output += chunk.toString();
      });
      response.on('end', () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: output }));
    });
    outgoing.on('error', reject);
    outgoing.end(body);
  });
}

function incoming(headers: Readonly<Record<string, string>>): IncomingMessage {
  return { headers } as unknown as IncomingMessage;
}

function sample(nonce: string): string {
  return renderPrincipalPage(
    {
      shell,
      page: '/logins',
      title: 'Saved logins',
      view: 'list',
      outcome: 'Saved <now>.',
      error: false,
      content: `<form method="post" action="/logins/remove" data-send data-confirm-title="Remove login?" data-confirm-action="Remove login" data-confirm-message="Remove it?"><button class="button" type="submit" id="remove">Remove</button></form>${renderMenu(
        'actions-menu',
        'Actions',
        [
          '<button type="button" role="menuitem" tabindex="-1">Rename</button>',
          '<form method="post" action="/logins/remove" data-send data-confirm-title="Delete?" data-confirm-action="Delete" data-confirm-message="Delete it?"><button type="submit" role="menuitem" tabindex="-1">Delete</button></form>',
        ],
      )}<code id="redirect-uri">https://${HOST}/callback</code>${renderCopyButton('redirect-uri', 'Copy redirect URI')}${renderCopyIconButton('redirect-uri', 'Copy address')}<form method="post" action="/logins/choice" data-send><input type="hidden" name="tool" value="send">${renderSegmented(
        {
          label: 'Send money',
          name: 'label',
          value: 'ask_first',
          options: [
            { value: 'ask_first', label: 'Ask first' },
            { value: 'just_do', label: 'Just do it' },
          ],
        },
      )}</form><ul class="stack">${renderRow({
        title: 'Ledgerly',
        trailing: renderMenu('row-menu', 'Ledgerly options', [
          '<button type="button" role="menuitem" tabindex="-1">Disconnect</button>',
        ]),
      })}</ul>`,
    },
    nonce,
  );
}

it('sends no-store and no-transform, nosniff, a nonce CSP and no framing on every kind of kit response', async () => {
  const nonce = pageNonce();
  const responses = [
    await serve((_request, response) => refuse(response)),
    await serve((_request, response) => sendUnavailable(response)),
    await serve((_request, response) => sendJson(response, 409, { error: 'Changed.' })),
    await serve((_request, response) =>
      sendPage(response, { status: 200, nonce, body: sample(nonce), location: '/logins', saved: true }),
    ),
  ];
  for (const response of responses) {
    expect(response.headers['cache-control']).toBe('no-store, no-transform');
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(response.headers['content-security-policy']).toMatch(
      /^default-src 'none'; script-src '(?:nonce-[\w-]+|none)'/u,
    );
  }
  expect(responses[0]).toMatchObject({ status: 404, body: '' });
  expect(responses[3].headers['content-security-policy']).toContain(
    `script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'`,
  );
  expect(responses[3].headers['x-page-location']).toBe('/logins');
  expect(responses[3].headers['x-page-saved']).toBe('true');
  expect(pageHeaders()['content-security-policy']).toContain("script-src 'none'; style-src 'none'");
});

it('emits wss connect-src for valid connectWebsocketHost, rejects invalid hosts, and renders globe and reload icons', async () => {
  const nonce = pageNonce();
  const headers = pageHeaders(nonce, { connectWebsocketHost: HOST });
  expect(headers['content-security-policy']).toContain(`connect-src 'self' wss://${HOST};`);
  expect(headers['content-security-policy']).toContain("default-src 'none';");
  expect(headers['content-security-policy']).not.toContain('img-src');

  const reply = await serve((_request, response) =>
    sendPage(response, { status: 200, nonce, body: sample(nonce), connectWebsocketHost: HOST }),
  );
  expect(reply.headers['content-security-policy']).toContain(`connect-src 'self' wss://${HOST};`);

  for (const badHost of [
    '',
    ' ',
    `${HOST} https://evil.example`,
    `${HOST}; img-src *`,
    `${HOST}:443`,
    `https://${HOST}`,
    'AYA.example.test',
    'localhost',
  ]) {
    expect(() => pageHeaders(nonce, { connectWebsocketHost: badHost }), badHost).toThrow(/host/iu);
  }

  expect(icon('globe')).toContain('<svg');
  expect(icon('reload')).toContain('<svg');
});

it('accepts a change only as bounded same-origin JSON', () => {
  const json = { 'content-type': 'application/json' };
  expect(sameOriginJson(incoming({ ...json, 'sec-fetch-site': 'same-origin' }), HOST)).toBe(true);
  expect(sameOriginJson(incoming({ ...json, origin: `https://${HOST}` }), HOST)).toBe(true);
  for (const headers of [
    { ...json, 'sec-fetch-site': 'cross-site', origin: `https://${HOST}` },
    { ...json, 'sec-fetch-site': 'same-site' },
    { ...json, origin: 'https://remy.example.test' },
    json,
    { 'content-type': 'text/plain', 'sec-fetch-site': 'same-origin' },
    { ...json, 'sec-fetch-site': 'same-origin', 'content-length': '16385' },
  ])
    expect(sameOriginJson(incoming(headers), HOST), JSON.stringify(headers)).toBe(false);
});

it('reads one JSON object of at most 16 KiB and refuses anything else', async () => {
  const read = async (body: string): Promise<unknown> => {
    let result: unknown;
    await serve(
      (request, response) => {
        void readSubmission(request).then(
          (value) => {
            result = value;
            response.end();
          },
          (error: unknown) => {
            result = error;
            response.end();
          },
        );
      },
      'POST',
      body,
    );
    return result;
  };
  expect(await read('{"handle":"x"}')).toEqual({ handle: 'x' });
  for (const body of ['{', '[]', 'null', '"text"', JSON.stringify({ padding: 'x'.repeat(16 * 1024) })])
    expect(await read(body)).toBeInstanceOf(InvalidSubmission);
});

it('puts the outcome under the page title, or first when the page has no title, and never inside escaped text', () => {
  const page = (content: string) =>
    renderPrincipalPage(
      { shell, page: '/logins', title: 'T', view: 'v', outcome: 'Done.', error: false, content },
      'n',
    );
  const titled = page(`${renderPageHeading('Logins')}<p>Body</p>`);
  expect(titled.indexOf('<h1>Logins</h1>')).toBeLessThan(titled.indexOf('>Done.</p>'));
  expect(titled.indexOf('>Done.</p>')).toBeLessThan(titled.indexOf('<p>Body</p>'));
  expect(titled).not.toContain('<!--outcome-->');
  const untitled = page('<p>Body</p>');
  expect(untitled.indexOf('>Done.</p>')).toBeLessThan(untitled.indexOf('<p>Body</p>'));
  // A replacement string would read these as substitution patterns.
  const dollars = renderPrincipalPage(
    {
      shell,
      page: '/logins',
      title: 'T',
      view: 'v',
      outcome: 'Paid $$ and $` too.',
      error: false,
      content: renderPageHeading('Logins'),
    },
    'n',
  );
  expect(dollars).toContain('>Paid $$ and $` too.</p>');
  const escaped = page(renderPageHeading(escapeHtml('<!--outcome-->')));
  expect(escaped.match(/id="outcome"/gu)).toHaveLength(1);
  expect(escaped).toContain('<h1>&amp;lt;!--outcome--&amp;gt;</h1>');
});

it('draws the shell with the escaped assistant name and the current page marked', () => {
  const html = sample('nonce-value');
  expect(html).toContain(
    '<a class="shell-name" href="/" data-navigation><span class="shell-mark" aria-hidden="true">J</span><span>Juno &lt;Hale&gt;</span></a>',
  );
  expect(
    renderPrincipalPage(
      {
        shell: { ...shell, pages: [shell.pages[1]] },
        page: '/logins',
        title: 'T',
        view: 'v',
        outcome: '',
        error: false,
        content: '',
      },
      'n',
    ),
  ).toContain(
    '<p class="shell-name"><span class="shell-mark" aria-hidden="true">J</span><span>Juno &lt;Hale&gt;</span></p>',
  );
  const counted = renderPrincipalPage(
    {
      shell: { ...shell, pages: [shell.pages[0], { ...shell.pages[1], attention: 1 }] },
      page: '/',
      title: 'T',
      view: 'v',
      outcome: '',
      error: false,
      content: '',
    },
    'n',
  );
  expect(counted).toContain(
    '<span class="tab-label">Logins</span><span class="nav-count"><span aria-hidden="true">1</span><span class="sr-only">, 1 needs you</span></span></a>',
  );
  expect(html).toMatch(
    /<a href="\/" data-navigation><svg class="icon tab-icon" viewBox="0 0 24 24" fill="none"[^]*?<\/svg><span class="tab-label">Home<\/span><\/a>/u,
  );
  expect(html).toMatch(
    /<a href="\/logins" data-navigation aria-current="page"><svg class="icon tab-icon" viewBox="0 0 24 24" fill="currentColor"[^]*?<\/svg><span class="tab-label">Logins<\/span><\/a>/u,
  );
  expect(html).toContain('<title>Saved logins · Logins · Juno &lt;Hale&gt;</title>');
  expect(html).toContain('>Saved &lt;now&gt;.</p>');
  expect(html).toContain('<p id="announcer" class="sr-only" role="status" aria-live="polite"></p>');
  expect(html.match(/nonce="nonce-value"/gu)).toHaveLength(2);
  expect(escapeHtml(`"'&`)).toBe('&quot;&#39;&amp;');
});

it('draws buttons whose pending label shares the label’s space, and links drawn as buttons', () => {
  expect(
    renderButton({
      label: 'Add <login>',
      variant: 'primary',
      pendingLabel: 'Adding…',
      attributes: { id: 'add', 'data-x': true },
    }),
  ).toBe(
    '<button class="button button-primary" id="add" data-x type="submit" data-pending-label="Adding…"><span class="button-text"><span data-button-label>Add &lt;login&gt;</span><span data-button-pending>Adding…</span></span></button>',
  );
  expect(renderButton({ label: 'Review', variant: 'secondary', size: 'row', href: '/connections/held/a?b"' })).toBe(
    '<a class="button button-secondary button-row" href="/connections/held/a?b&quot;" data-navigation><span>Review</span></a>',
  );
  expect(renderButton({ label: 'Cancel', variant: 'quiet', type: 'button', ariaLabel: 'Cancel adding' })).toBe(
    '<button class="button button-quiet" aria-label="Cancel adding" type="button"><span>Cancel</span></button>',
  );
});

it('draws a two-option choice as a radio group whose options post their own values', () => {
  const choice = renderSegmented({
    label: 'Send <money>',
    name: 'label',
    value: 'just_do',
    options: [
      { value: 'ask_first', label: 'Ask first' },
      { value: 'just_do', label: 'Just do it' },
    ],
    attributes: { 'data-tool': 'send' },
  });
  expect(choice).toMatch(
    /^<div class="segmented" role="radiogroup" aria-label="Send &lt;money&gt;" data-segmented data-tool="send">/u,
  );
  expect(choice).toContain(
    '<button class="segmented-option" type="submit" role="radio" name="label" value="ask_first" aria-checked="false" tabindex="-1">Ask first</button>',
  );
  expect(choice).toContain(
    '<button class="segmented-option" type="submit" role="radio" name="label" value="just_do" aria-checked="true" tabindex="0">Just do it</button>',
  );
  const unknown = renderSegmented({
    label: 'Send',
    name: 'label',
    value: undefined,
    options: [
      { value: 'ask_first', label: 'Ask first' },
      { value: 'just_do', label: 'Just do it' },
    ],
  });
  expect(unknown.match(/aria-checked="true"/gu)).toBeNull();
  expect(unknown.match(/tabindex="0"/gu)).toHaveLength(1);
  const unmatched = renderSegmented({
    label: 'Send',
    name: 'label',
    value: 'retired',
    options: [
      { value: 'ask_first', label: 'Ask first' },
      { value: 'just_do', label: 'Just do it' },
    ],
  });
  expect(unmatched.match(/aria-checked="true"/gu)).toBeNull();
  expect(unmatched).toContain('value="ask_first" aria-checked="false" tabindex="0"');
});

it('draws an app’s own logo, or a neutral initial tile for an app without one, sized and hidden from assistive technology', () => {
  const logo = renderAppIcon({ name: 'Notion', logo: 'notion', size: 48 });
  expect(logo).toMatch(
    /^<span class="app-icon app-icon-48" data-light aria-hidden="true"><svg width="48" height="48" aria-hidden="true" focusable="false" xmlns=/u,
  );
  expect(logo).not.toContain('rx=');
  expect(renderAppIcon({ name: 'Link', logo: 'link', size: 32 })).not.toContain('data-light');
  expect(renderAppIcon({ name: ' ledgerly <x>', size: 40 })).toBe(
    '<span class="app-icon app-icon-40 app-icon-initial" aria-hidden="true">L</span>',
  );
});

it('draws rows that link as a whole, or link beside their own control, in one stack', () => {
  const linked = renderRow({ title: 'Notion <n>', sub: 'Notes and docs', href: '/connections/app/n' });
  expect(linked).toMatch(
    /^<li><a class="row" href="\/connections\/app\/n" data-navigation><span class="row-main"><span class="row-title">Notion &lt;n&gt;<\/span><span class="row-sub">Notes and docs<\/span><\/span><svg class="icon row-chevron"/u,
  );
  const controlled = renderRow({
    title: 'Ledgerly',
    lead: renderAppIcon({ name: 'Ledgerly', size: 40 }),
    href: '/connections/app/l',
    trailing: '<button>Reconnect</button>',
    attributes: { 'data-app': 'l' },
  });
  expect(controlled).toMatch(
    /^<li class="row" data-app="l"><a class="row-link" href="\/connections\/app\/l" data-navigation><span class="row-lead">/u,
  );
  expect(controlled).toMatch(/<\/a><button>Reconnect<\/button><\/li>$/u);
  expect(renderRow({ title: 'Static' })).toBe(
    '<li class="row"><span class="row-main"><span class="row-title">Static</span></span></li>',
  );
  expect(renderStack([linked], 'Your apps')).toMatch(/^<ul class="stack" aria-label="Your apps"><li>/u);
});

it('draws headers, key and value pairs and fields with their contracts', () => {
  const header = renderPageHeader({
    title: 'Notion',
    app: { name: 'Notion', logo: 'notion' },
    status: { label: 'Needs reconnecting', tone: 'warning' },
    actions: '<button id="menu">More</button>',
  });
  expect(header).toContain('<div class="page-heading"><div class="page-title"><span class="app-icon app-icon-64"');
  expect(header).toContain(
    '<h1>Notion</h1><div class="page-metadata"><span class="badge badge-warning">Needs reconnecting</span></div>',
  );
  expect(header).toMatch(/<\/div><\/div><button id="menu">More<\/button><\/div><!--outcome-->$/u);
  expect(renderPageHeader({ title: 'Wren', display: true })).toContain('<h1 class="display">Wren</h1>');
  expect(
    renderKeyValues([
      { label: 'Username', value: 'juno@example.test', id: 'username', action: '<button>Copy</button>' },
      { label: 'Raw', value: '{"a":1}', mono: true },
    ]),
  ).toBe(
    '<dl class="kv"><div class="kv-row"><dt>Username</dt><dd id="username">juno@example.test</dd><div class="kv-action"><button>Copy</button></div></div><div class="kv-row"><dt>Raw</dt><dd class="mono">{&quot;a&quot;:1}</dd></div></dl>',
  );
  expect(
    renderField({
      id: 'site',
      label: 'Website',
      control: '<input id="site">',
      optional: true,
      error: 'Enter <a> site',
    }),
  ).toBe(
    '<div class="field"><label for="site">Website <span class="optional" aria-hidden="true">Optional</span></label><input id="site"><p class="field-error" id="site-error">Enter &lt;a&gt; site</p></div>',
  );
});

it('counts what needs the principal on each page for the navigation, ignoring a page that fails to say', async () => {
  await runMigrations(await initTestDb());
  try {
    const item = { title: 'Send', detail: 'Link', href: '/apps/held/1' as const, action: 'Review' };
    const pages = [
      page('home', '/', 'Home'),
      page('apps', '/apps', 'Apps', async () => [item, item]),
      page('logins', '/logins', 'Logins', async () => {
        throw new Error('unreadable');
      }),
    ];
    expect((await readShell(pages)).pages).toEqual([
      { title: 'Home', path: '/' },
      { title: 'Apps', path: '/apps', attention: 2 },
      { title: 'Logins', path: '/logins' },
    ]);
    expect((await readShell(pages, new Map([['/logins', 3]]))).pages.map(({ attention }) => attention)).toEqual([
      undefined,
      undefined,
      3,
    ]);
  } finally {
    await closeDb();
  }
});

it("reads the assistant's first name and lists home first, then pages in registration order", async () => {
  await runMigrations(await initTestDb());
  try {
    const pages = [page('logins', '/logins', 'Logins'), page('home', '/', 'Home'), page('apps', '/apps', 'Apps')];
    expect(await readShell(pages)).toEqual({
      assistantFirstName: 'Your assistant',
      pages: [
        { title: 'Home', path: '/' },
        { title: 'Logins', path: '/logins' },
        { title: 'Apps', path: '/apps' },
      ],
    });
    await getDb().run("UPDATE gws_ea_profile SET assistant_first_name = 'Juno', assistant_last_name = 'Hale'");
    expect((await readShell(pages)).assistantFirstName).toBe('Juno');
  } finally {
    await closeDb();
  }
});

it('keeps artifact viewing outside the shell', () => {
  const artifacts = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'gws-ea-artifacts');
  const importers = fs
    .readdirSync(artifacts)
    .filter((file) => file.endsWith('.ts'))
    .filter((file) => /gws-ea-web\/kit\//u.test(fs.readFileSync(path.join(artifacts, file), 'utf8')));
  expect(importers).toEqual([]);
});

const chromePath = process.env.GWS_EA_BROWSER_TEST_CHROME;
it.skipIf(!chromePath).each([320, 1200])(
  'keeps dialogs and menus keyboard-operable and announces copies in Chrome at %ipx',
  async (width) => {
    const browser = await chromium.launch({ executablePath: chromePath, headless: true });
    try {
      const context = await browser.newContext({ viewport: { width, height: 800 } });
      await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: `https://${HOST}` });
      const sent: string[] = [];
      const bodies: unknown[] = [];
      await context.route(`https://${HOST}/**`, async (route) => {
        if (route.request().method() === 'POST') {
          sent.push(new URL(route.request().url()).pathname);
          bodies.push(route.request().postDataJSON());
        }
        const nonce = pageNonce();
        await route.fulfill({ status: 200, headers: { ...pageHeaders(nonce) }, body: sample(nonce) });
      });
      const page = await context.newPage();
      page.setDefaultTimeout(5000);
      await page.goto(`https://${HOST}/logins`);
      const focused = (): Promise<string> =>
        page.evaluate<string>(
          "document.activeElement.id || document.activeElement.getAttribute('aria-label') || document.activeElement.textContent",
        );

      expect(await page.evaluate<boolean>('document.documentElement.scrollWidth <= innerWidth')).toBe(true);
      // A phone needs 44px targets; a desktop's pointer is precise enough for compact controls.
      const minimum = width < 720 ? 44 : 36;
      expect(
        await page.evaluate<string[]>(
          `[...document.querySelectorAll('.shell-nav a, button')].filter(element => { const r = element.getBoundingClientRect(); return r.width > 0 && (r.width < ${minimum} || r.height < ${minimum}); }).map(element => element.getAttribute('aria-label') || element.textContent)`,
        ),
      ).toEqual([]);
      if (width < 720) {
        // The tabs float as a centred capsule and show only their icons, while each keeps its page's name.
        const capsule = await page.locator('.shell-nav ul').boundingBox();
        expect(capsule).not.toBeNull();
        if (capsule) {
          expect(Math.abs(capsule.x - (width - capsule.x - capsule.width))).toBeLessThanOrEqual(1);
          expect(800 - (capsule.y + capsule.height)).toBeGreaterThanOrEqual(16);
        }
        expect(
          await page
            .locator('.tab-label')
            .evaluateAll((labels) => labels.every((label) => label.getBoundingClientRect().width <= 1)),
        ).toBe(true);
        await page.getByRole('link', { name: 'Logins', exact: true }).waitFor();
      }

      await page.locator('#remove').focus();
      await page.keyboard.press('Enter');
      const dialog = page.getByRole('dialog', { name: 'Remove login?' });
      await dialog.waitFor();
      expect(await dialog.textContent()).toContain('Remove it?');
      expect(await focused()).toBe('confirm-cancel');
      await page.keyboard.press('Tab');
      expect(await focused()).toBe('confirm-action');
      await page.keyboard.press('Tab');
      expect(await focused()).toBe('confirm-cancel');
      await page.keyboard.press('Shift+Tab');
      expect(await focused()).toBe('confirm-action');
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden' });
      expect(await focused()).toBe('remove');
      expect(sent).toEqual([]);

      // On a phone the menu is a sheet that ends with its own Cancel, which a desktop dropdown leaves out.
      const sheet = width < 720;
      const lastItem = sheet ? 'Cancel' : 'Delete';
      const menuButton = page.getByRole('button', { name: 'Actions' });
      await menuButton.focus();
      await page.keyboard.press('ArrowDown');
      expect(await menuButton.getAttribute('aria-expanded')).toBe('true');
      expect(await focused()).toBe('Rename');
      await page.keyboard.press('ArrowDown');
      expect(await focused()).toBe('Delete');
      await page.keyboard.press('ArrowDown');
      expect(await focused()).toBe(sheet ? 'Cancel' : 'Rename');
      await page.keyboard.press('End');
      expect(await focused()).toBe(lastItem);
      await page.keyboard.press('Escape');
      expect(await page.getByRole('menu').isHidden()).toBe(true);
      expect(await focused()).toBe('Actions');
      await page.keyboard.press('ArrowUp');
      expect(await focused()).toBe(lastItem);
      if (sheet) await page.keyboard.press('ArrowUp');
      expect(await focused()).toBe('Delete');
      await page.keyboard.press('Enter');
      await page.getByRole('dialog', { name: 'Delete?' }).waitFor();
      expect(await page.getByRole('menu').isHidden()).toBe(true);
      // A tapped Cancel slides a phone sheet away first, so focus returns when it has gone.
      await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
      await expect.poll(focused).toBe('Actions');
      expect(sent).toEqual([]);
      if (sheet) {
        // A row's menu opens above the scrim, so its items take the tap.
        await page.getByRole('button', { name: 'Ledgerly options' }).click();
        const item = page.getByRole('menuitem', { name: 'Disconnect' });
        await item.waitFor();
        await expect
          .poll(() =>
            item.evaluate((element) => {
              const box = element.getBoundingClientRect();
              return element.ownerDocument.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) === element;
            }),
          )
          .toBe(true);
        await page.keyboard.press('Escape');
        await expect.poll(() => page.getByRole('menu').count()).toBe(0);
      }

      await page.getByRole('button', { name: 'Copy redirect URI' }).click();
      await expect.poll(() => page.locator('#announcer').textContent()).toBe('Copied.');
      expect(await page.getByRole('button', { name: 'Copy redirect URI' }).textContent()).toBe('Copied');
      expect(await page.evaluate<string>('navigator.clipboard.readText()')).toBe(`https://${HOST}/callback`);
      // An icon button shows a check while copied, then its own icon again.
      const iconCopy = page.getByRole('button', { name: 'Copy address' });
      await iconCopy.click();
      await expect.poll(() => iconCopy.getAttribute('data-copied')).toBe('');
      expect(await iconCopy.locator('.copy-done').isVisible()).toBe(true);
      await expect.poll(() => iconCopy.getAttribute('data-copied'), { timeout: 4000 }).toBeNull();
      expect(await iconCopy.locator('.copy-idle').isVisible()).toBe(true);

      // The chosen option sends nothing; an arrow key chooses the other one and posts its value.
      const choice = page.getByRole('radiogroup', { name: 'Send money' });
      await choice.getByRole('radio', { name: 'Ask first' }).click();
      expect(sent).toEqual([]);
      await choice.getByRole('radio', { name: 'Ask first' }).focus();
      await page.keyboard.press('ArrowRight');
      await expect.poll(() => sent).toEqual(['/logins/choice']);
      expect(bodies).toEqual([{ tool: 'send', label: 'just_do' }]);
      await page.locator('main').waitFor();
      // Focus stays in the group once the choice is saved, so the arrow keys still move between its options.
      await expect.poll(focused).toBe('Ask first');

      await page.locator('#remove').click();
      await page.getByRole('dialog').getByRole('button', { name: 'Remove login' }).click();
      await expect.poll(() => sent).toEqual(['/logins/choice', '/logins/remove']);
      await context.close();
    } finally {
      await browser.close();
    }
  },
  30_000,
);
