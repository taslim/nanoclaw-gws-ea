import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ElementHandle, Frame, Page } from 'playwright-core';

import {
  prepareAuthenticationIsolation,
  inspectNativeCredentialControl,
  fillNativeCredentialGroup,
  activateNativeCredentialControl,
  type NativeCredentialGroup,
} from './authentication-submit.js';
import { prepareChromeProfile, spawnChrome } from './chrome.js';
import { connectChrome, type ChromeConnection } from './connection.js';
import { browserPaths } from './paths.js';

type Location = 'top' | 'same-origin-frame' | 'cross-origin-frame' | 'shadow' | 'ambiguous-frame';
interface Fixture {
  page: Page;
  frame: Frame;
  control: ElementHandle;
  callbacks: string[];
  posts: { url: string; body: string | null }[];
}

// The native-world boundary needs a real Chromium renderer. CI can opt in with its
// Chromium executable; local acceptance uses the same headed Chrome as production.
const chromePath = process.env.GWS_EA_BROWSER_TEST_CHROME;
describe.skipIf(!chromePath)('native authentication submission', { timeout: 30_000 }, () => {
  let root: string;
  let connection: ChromeConnection;
  let sharedPage: Page;
  let currentLocation: Location = 'top';
  let currentCallbacks: string[] = [];
  let currentPosts: Fixture['posts'] = [];

  const form = (id: string): string => `
    <form id="${id}" method="post" action="/login">
      <input name="which" type="hidden" value="${id}">
      <input name="username" autocomplete="username">
      <input name="password" type="password" autocomplete="current-password">
      <button id="${id}-submit" type="submit">Sign in</button>
    </form>`;
  const poison = `<script>
    HTMLFormElement.prototype.submit = function () { authCallback('prototype'); };
    EventTarget.prototype.dispatchEvent = function () { authCallback('dispatch'); return false; };
    window.Event = function () { authCallback('event'); throw new Error('page Event'); };
    document.addEventListener('click', () => authCallback('click'));
    document.addEventListener('submit', () => authCallback('submit'));
  </script>`;

  beforeAll(async () => {
    if (!chromePath) throw new Error('A Chromium executable is required.');
    root = await mkdtemp(join(tmpdir(), 'nanoclaw-auth-native-'));
    const paths = browserPaths(join(root, 'browser'));
    await prepareChromeProfile(paths);
    connection = await connectChrome(await spawnChrome({ chromePath, paths, proxyUrl: 'http://127.0.0.1:9' }), paths);
    await prepareAuthenticationIsolation(connection.context);
    const appeared = connection.context.waitForEvent('page');
    await connection.session.send('Target.createTarget', { url: 'about:blank', newWindow: true, background: true });
    sharedPage = await appeared;
    await sharedPage.exposeFunction('authCallback', (kind: string) => currentCallbacks.push(kind));
    await connection.context.route('**/*', async (route) => {
      const request = route.request();
      if (request.method() === 'POST') {
        currentPosts.push({ url: request.url(), body: request.postData() });
        await route.fulfill({ contentType: 'text/html', body: '<body>Signed in</body>' });
      } else if (new URL(request.url()).pathname === '/host') {
        const origin = currentLocation === 'cross-origin-frame' ? 'https://frame.example' : 'https://auth.example';
        const iframe = `<iframe src="${origin}/frame"></iframe>`;
        await route.fulfill({
          contentType: 'text/html',
          body: iframe.repeat(currentLocation === 'ambiguous-frame' ? 2 : 1),
        });
      } else {
        const forms = `${form('other')}${form('chosen')}`;
        const body =
          currentLocation === 'shadow'
            ? `<body><script>document.body.attachShadow({mode:'open'}).innerHTML = ${JSON.stringify(forms)};</script>${poison}`
            : `${forms}${poison}`;
        await route.fulfill({ contentType: 'text/html', body });
      }
    });
  });

  afterAll(async () => {
    if (sharedPage && !sharedPage.isClosed()) await sharedPage.close();
    await connection?.close();
    if (root) await rm(root, { recursive: true, force: true });
  });

  async function withFixture(location: Location, operation: (fixture: Fixture) => Promise<void>): Promise<void> {
    currentLocation = location;
    currentCallbacks = [];
    currentPosts = [];
    const inFrame = location.endsWith('frame');
    try {
      await sharedPage.goto(`https://auth.example/${inFrame ? 'host' : 'login'}`);
      const frame = inFrame ? sharedPage.frames().find((candidate) => candidate.parentFrame()) : sharedPage.mainFrame();
      if (!frame) throw new Error('The fixture frame is missing.');
      const control = await frame.locator('#chosen-submit').elementHandle();
      if (!control) throw new Error('The fixture control is missing.');
      try {
        await operation({ page: sharedPage, frame, control, callbacks: currentCallbacks, posts: currentPosts });
      } finally {
        await control.dispose();
      }
    } finally {
      await sharedPage.goto('about:blank');
    }
  }

  async function group(frame: Frame, control: ElementHandle): Promise<NativeCredentialGroup | undefined> {
    const submit = await inspectNativeCredentialControl(control, frame);
    const username = await frame.locator('#chosen input[name=username]').elementHandle();
    const password = await frame.locator('#chosen input[name=password]').elementHandle();
    if (!submit || !username || !password) return undefined;
    try {
      const first = await inspectNativeCredentialControl(username, frame);
      const second = await inspectNativeCredentialControl(password, frame);
      return first && second ? { control: submit, fields: [first, second] } : undefined;
    } finally {
      await username.dispose();
      await password.dispose();
    }
  }
  const values = ['fixture-user', 'host-only-fixture-secret'];

  for (const location of ['top', 'same-origin-frame', 'cross-origin-frame', 'shadow'] as const) {
    it(`submits the exact chosen form in ${location} through isolated prototypes and the site’s own callbacks`, async () => {
      await withFixture(location, async ({ frame, control, callbacks, posts }) => {
        if (location === 'cross-origin-frame') {
          // Assert the fixture exercises an out-of-process frame, rather than
          // silently covering only same-process iframe mapping twice.
          const session = await connection.context.newCDPSession(frame);
          await session.detach();
        }
        const signature = await group(frame, control);
        if (!signature) throw new Error('The native authentication signature was refused.');
        expect(await fillNativeCredentialGroup(frame, signature, values, async () => undefined)).toBe('filled');
        expect(await activateNativeCredentialControl(frame, signature, values, async () => undefined)).toBe(
          'activated',
        );
        await expect.poll(() => posts.length, { timeout: 1_500 }).toBe(1);
        expect(posts).toEqual([
          {
            url: `${location === 'cross-origin-frame' ? 'https://frame.example' : 'https://auth.example'}/login`,
            body: 'which=chosen&username=fixture-user&password=host-only-fixture-secret',
          },
        ]);
        expect(callbacks).toEqual(location === 'shadow' ? ['click'] : ['click', 'submit']);
      });
    });
  }

  for (const drift of ['action', 'fields', 'form'] as const) {
    it(`refuses ${drift} drift without substituting the other matching form`, async () => {
      await withFixture('top', async ({ page, frame, control, callbacks, posts }) => {
        const signature = await group(frame, control);
        if (!signature) throw new Error('The native authentication signature was refused.');
        expect(await fillNativeCredentialGroup(frame, signature, values, async () => undefined)).toBe('filled');
        await page.evaluate(`(() => {
          const form = document.getElementById('chosen');
          if (${JSON.stringify(drift)} === 'action') form.action = '/checkout';
          else if (${JSON.stringify(drift)} === 'fields') {
            const field = document.createElement('input'); field.name = 'cc-number'; form.append(field);
          } else {
            const replacement = form.cloneNode(true);
            replacement.querySelector('button').replaceWith(form.querySelector('button'));
            form.replaceWith(replacement);
          }
        })()`);
        expect(await activateNativeCredentialControl(frame, signature, values, async () => undefined)).toBe('changed');
        expect(posts).toEqual([]);
        expect(callbacks).toEqual([]);
      });
    });
  }

  // A show-password toggle leaves the saved password readable on screen, so it is a different field.
  it('writes nothing into a password field that turned to text before the write', async () => {
    await withFixture('top', async ({ page, frame, control, callbacks, posts }) => {
      const signature = await group(frame, control);
      if (!signature) throw new Error('The native authentication signature was refused.');
      await page.evaluate("document.querySelector('#chosen input[name=password]').type = 'text'");
      expect(await fillNativeCredentialGroup(frame, signature, values, async () => undefined)).toBe('not_inserted');
      expect(await frame.locator('#chosen input[name=password]').inputValue()).toBe('');
      expect(posts).toEqual([]);
      expect(callbacks).toEqual([]);
    });
  });

  it('never activates once a filled password field shows as text', async () => {
    await withFixture('top', async ({ page, frame, control, callbacks, posts }) => {
      const signature = await group(frame, control);
      if (!signature) throw new Error('The native authentication signature was refused.');
      expect(await fillNativeCredentialGroup(frame, signature, values, async () => undefined)).toBe('filled');
      await page.evaluate("document.querySelector('#chosen input[name=password]').type = 'text'");
      expect(await activateNativeCredentialControl(frame, signature, values, async () => undefined)).toBe('changed');
      expect(posts).toEqual([]);
      expect(callbacks).toEqual([]);
    });
  });

  it('refuses a document replaced during the last asynchronous liveness check', async () => {
    await withFixture('top', async ({ page, frame, control, callbacks, posts }) => {
      const signature = await group(frame, control);
      if (!signature) throw new Error('The native authentication signature was refused.');
      expect(await fillNativeCredentialGroup(frame, signature, values, async () => undefined)).toBe('filled');
      expect(
        await activateNativeCredentialControl(frame, signature, values, async () => {
          await page.goto('https://other.example/login');
        }),
      ).toBe('uncertain');
      expect(posts).toEqual([]);
      expect(callbacks).toEqual([]);
    });
  });

  it('refuses ambiguous same-URL sibling frames before any submission', async () => {
    await withFixture('ambiguous-frame', async ({ frame, control, callbacks, posts }) => {
      expect(await group(frame, control)).toBeUndefined();
      expect(posts).toEqual([]);
      expect(callbacks).toEqual([]);
    });
  });
});
