import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Browser, Page } from 'playwright-core';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { writeWebOperatorConfig } from '../../gws-ea/web-cloudflare.js';
import { documentGate, type GuardedPage, type PausedDocument } from './document-gate.js';

beforeEach(() => {
  vi.stubEnv('GWS_EA_CONFIG_ROOT', join(tmpdir(), 'nanoclaw-document-gate-test-empty'));
  vi.stubEnv('GWS_EA_WEB_POLICY_FILE', '');
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

interface Tree {
  frame: { id: string };
  childFrames?: Tree[];
}
interface TargetFacts {
  type: string;
  subtype?: string;
  openerId?: string;
  openerFrameId?: string;
  parentFrameId?: string;
}
/** A page's targets: its own, rooted at its main frame, and one per out-of-process frame. */
interface PageFixture {
  tree: Tree;
  frames?: Tree[];
  unreadable?: boolean;
  silent?: boolean;
}

const tree = (id: string, ...children: string[]): Tree => ({
  frame: { id },
  childFrames: children.map((child) => ({ frame: { id: child } })),
});

/** Playwright pages and a browser session double; frames resolve only through what is given here. */
function fixture(
  targets: Record<string, TargetFacts>,
  fixtures: PageFixture[],
  lookup?: (targetId: string) => Promise<never> | undefined,
  windows: Record<string, number> = {},
) {
  let paused: ((event: unknown) => void) | undefined;
  const answers = new Map<string, string>();
  const waiters = new Map<string, (answer: string) => void>();
  const lookups: string[] = [];
  const pageSessions = { count: 0 };
  const gateSession = {
    on: (name: string, handler: (event: unknown) => void) => {
      if (name === 'Fetch.requestPaused') paused = handler;
    },
    send: async (method: string, params: { targetId?: string; requestId?: string } = {}) => {
      if (method === 'Target.getTargetInfo') {
        const targetId = String(params.targetId);
        lookups.push(targetId);
        const failing = lookup?.(targetId);
        if (failing) return failing;
        const target = targets[targetId];
        if (!target) throw new Error('Protocol error (Target.getTargetInfo): No target with given id found');
        return { targetInfo: { targetId, ...target } };
      }
      if (method === 'Target.getTargets')
        return { targetInfos: Object.entries(targets).map(([targetId, target]) => ({ targetId, ...target })) };
      if (method === 'Browser.getWindowForTarget' && params.targetId && params.targetId in windows) {
        return { windowId: windows[params.targetId] };
      }
      if (method === 'Fetch.continueRequest' || method === 'Fetch.failRequest') {
        const id = String(params.requestId);
        const outcome = method === 'Fetch.continueRequest' ? 'continued' : 'refused';
        answers.set(id, outcome);
        const resolve = waiters.get(id);
        if (resolve) {
          waiters.delete(id);
          resolve(outcome);
        }
      }
      return {};
    },
  };
  const session = (page: PageFixture, root: () => Tree) => ({
    on: () => undefined,
    once: () => undefined,
    detach: async () => undefined,
    send: async (method: string) => {
      if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: root().frame.id } };
      if (method === 'Page.getFrameTree') {
        if (page.silent) return new Promise<never>(() => undefined);
        if (page.unreadable) throw new Error('Protocol error (Page.getFrameTree): Internal error');
        return { frameTree: root() };
      }
      return {};
    },
  });
  const pages = fixtures.map((page) => {
    const main = { isDetached: () => false };
    // Playwright's frame objects, one per out-of-process frame it currently lists.
    const listed = new Map<Tree, { isDetached(): boolean }>();
    const frameOf = (frame: Tree) => {
      let object = listed.get(frame);
      if (!object) listed.set(frame, (object = { isDetached: () => false }));
      return object;
    };
    const fake = {
      context: () => ({
        newCDPSession: async (target: unknown) => {
          if (target === fake) {
            pageSessions.count++;
            return session(page, () => page.tree);
          }
          const frame = (page.frames ?? []).find((candidate) => frameOf(candidate) === target);
          if (!frame)
            throw new Error(
              "This frame does not have a separate CDP session, it is a part of the parent frame's session",
            );
          return session(page, () => frame);
        },
      }),
      mainFrame: () => main,
      frames: () => [main, ...(page.frames ?? []).map(frameOf)],
      isClosed: () => false,
      on: () => undefined,
      once: () => undefined,
      off: () => undefined,
    } as unknown as Page;
    return fake;
  });
  const opens = { count: 0, fail: false };
  const browser = Object.assign(new EventEmitter(), {
    contexts: () => [{ pages: () => pages }],
    newBrowserCDPSession: async () => {
      opens.count++;
      if (opens.fail) throw new Error('Browser session unavailable');
      return gateSession;
    },
  });
  let next = 0;
  const pause = (
    frameId: string,
    resourceType = 'Document',
    headers: Record<string, string> = {},
    method = 'GET',
    url = 'https://shop.example/',
    body: Record<string, unknown> = {},
  ): Promise<string> => {
    const requestId = String(next++);
    const settled = new Promise<string>((resolve) => {
      waiters.set(requestId, resolve);
    });
    paused?.({ requestId, frameId, resourceType, request: { url, method, headers, ...body } });
    const immediate = answers.get(requestId);
    if (immediate !== undefined) {
      waiters.delete(requestId);
      return Promise.resolve(immediate);
    }
    return settled;
  };
  return { browser: browser as unknown as Browser & EventEmitter, pause, lookups, opens, pageSessions, gateSession };
}

function guardedPage() {
  const decide = vi.fn(async (_document: PausedDocument) => ({ allow: true as const }));
  const refuse = vi.fn();
  const page: GuardedPage = { capture: () => ({ decide, refuse }) };
  return { page, decide, refuse };
}

it('refuses saved-login requests before page, worker, subresource or approved job policy can admit them', async () => {
  const root = await mkdtemp(join(tmpdir(), 'browser-document-logins-'));
  const file = join(root, 'web.json');
  const config = {
    schemaVersion: 1,
    enabled: false,
    hostname: 'aya.example.com',
    listenPort: 41234,
    accessIssuer: 'https://team.cloudflareaccess.com',
    accessAud: 'aud',
    cloudflare: { accountId: 'account', applicationId: 'app', operatorConfigFile: join(root, 'web', 'config.json') },
  };
  vi.stubEnv('GWS_EA_WEB_POLICY_FILE', file);
  vi.stubEnv('GWS_EA_CONFIG_ROOT', root);
  try {
    await writeFile(file, JSON.stringify(config), { mode: 0o600 });
    await mkdir(join(root, 'web'), { mode: 0o700 });
    await writeWebOperatorConfig(config.cloudflare.operatorConfigFile, {
      schemaVersion: 1,
      accountId: 'account',
      zoneId: 'zone',
      zoneApex: 'example.com',
      teamName: 'team',
      credentialFile: join(root, 'web', 'management-token'),
      cloudflaredPath: '/usr/local/bin/cloudflared',
      dns: {},
      assistants: {},
    });
    const { browser, pause, lookups } = fixture(
      { main: { type: 'page' }, other: { type: 'page' }, worker: { type: 'worker' } },
      [{ tree: tree('main') }, { tree: tree('other') }],
    );
    const approved = guardedPage();
    const sibling = guardedPage();
    const gate = await documentGate(browser);
    gate.register('main', approved.page);
    gate.register('other', sibling.page);
    for (const [frame, resource, method] of [
      ['main', 'Document', 'GET'],
      ['main', 'Fetch', 'POST'],
      ['other', 'XHR', 'HEAD'],
      ['other', 'Image', 'GET'],
      ['worker', 'Script', 'GET'],
      ['worker', 'Other', 'PUT'],
    ] as const)
      expect(
        await pause(
          frame,
          resource,
          { 'X-Principal': 'true' },
          method,
          'https://AYA.EXAMPLE.COM./logins/item/id/reveal',
        ),
      ).toBe('refused');
    expect(lookups).toEqual([]);
    expect(approved.decide).not.toHaveBeenCalled();
    for (const url of ['https://aya.example.com/artifacts/id', 'https://aya.example.com/artifacts/share/id'])
      expect(await pause('other', 'Document', {}, 'GET', url)).toBe('refused');
    for (const url of ['https://aya.example.com/artifacts/public/id', 'https://other.example/logins'])
      expect(await pause('other', 'Document', {}, 'GET', url)).toBe('continued');
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});

it('places main, cross-site, nested and same-process frames, and windows, with their page, handing each its method and level', async () => {
  const { browser, pause } = fixture(
    {
      main: { type: 'page' },
      widget: { type: 'iframe', parentFrameId: 'main' },
      // A cross-site frame inside the widget's same-process child.
      nested: { type: 'iframe', parentFrameId: 'widget-child' },
      // A window the page opened from one of its frames.
      popup: { type: 'page', openerId: 'main', openerFrameId: 'main-child' },
    },
    [{ tree: tree('main', 'main-child'), frames: [tree('widget', 'widget-child')] }, { tree: tree('popup') }],
  );
  const guarded = guardedPage();
  (await documentGate(browser)).register('main', guarded.page);
  expect(await pause('main', 'Document', {}, 'POST')).toBe('continued');
  for (const frame of ['main-child', 'widget', 'widget-child', 'nested', 'popup'])
    expect(await pause(frame)).toBe('continued');
  // Each document carries its method; a frame's document and a window's are their page's to decide, but never its
  // own top-level document.
  expect(guarded.decide.mock.calls.map(([document]) => [document.method, document.topLevel])).toEqual([
    ['POST', true],
    ...Array.from({ length: 5 }, () => ['GET', false]),
  ]);
});

it('refuses unattributed opener-less pages whenever guarded pages exist, and attributes same-window rel=noopener popups via windowId', async () => {
  const { browser, pause } = fixture(
    {
      main: { type: 'page' },
      sameWinPopup: { type: 'page' },
      foreign: { type: 'page' },
      window: { type: 'page', openerId: 'foreign' },
    },
    [
      { tree: tree('main') },
      { tree: tree('sameWinPopup') },
      { tree: tree('foreign', 'foreign-child') },
      { tree: tree('window') },
    ],
    undefined,
    { main: 10, sameWinPopup: 10, foreign: 20 },
  );
  const guarded = guardedPage();
  (await documentGate(browser)).register('main', guarded.page, { windowId: 10 });
  // Same-window rel=noopener popup is attributed unambiguously to main's guard.
  expect(await pause('sameWinPopup')).toBe('continued');
  expect(guarded.decide).toHaveBeenCalledTimes(1);
  // Foreign/unattributed opener-less pages fail closed whenever any guarded page exists.
  for (const frame of ['foreign', 'foreign-child', 'window']) expect(await pause(frame)).toBe('refused');
});

it('places a frame with the page that hosts it when another guarded page cannot be read', async () => {
  const { browser, pause } = fixture({ one: { type: 'page' }, two: { type: 'page' } }, [
    { tree: tree('one'), unreadable: true },
    { tree: tree('two', 'two-child') },
  ]);
  const [one, two] = [guardedPage(), guardedPage()];
  const gate = await documentGate(browser);
  gate.register('one', one.page);
  gate.register('two', two.page);
  expect(await pause('two-child')).toBe('continued');
  expect(two.decide).toHaveBeenCalledTimes(1);
  expect(one.refuse).not.toHaveBeenCalled();
});

it('refuses what it cannot place, blaming only the pages it is uncertain about', async () => {
  vi.useFakeTimers();
  const { browser, pause } = fixture(
    { one: { type: 'page' }, two: { type: 'page' }, worker: { type: 'service_worker' } },
    [{ tree: tree('one'), unreadable: true }, { tree: tree('two') }],
    (id) => (id === 'broken' ? Promise.reject(new Error('Protocol error: Internal error')) : undefined),
  );
  const [one, two] = [guardedPage(), guardedPage()];
  const gate = await documentGate(browser);
  gate.register('one', one.page);
  gate.register('two', two.page);
  // A same-process frame no readable page hosts may be the unreadable page's own.
  const unknownChild = pause('unknown-child');
  await vi.advanceTimersByTimeAsync(1_500);
  expect(await unknownChild).toBe('refused');
  expect([one.refuse.mock.calls.length, two.refuse.mock.calls.length]).toEqual([1, 0]);
  // A worker is no page's frame.
  expect(await pause('worker')).toBe('refused');
  expect([one.refuse.mock.calls.length, two.refuse.mock.calls.length]).toEqual([1, 0]);
  // A lookup that fails for any reason but a missing target rules out no guarded page.
  expect(await pause('broken')).toBe('refused');
  expect([one.refuse.mock.calls.length, two.refuse.mock.calls.length]).toEqual([2, 1]);
  expect(one.decide).not.toHaveBeenCalled();
  expect(two.decide).not.toHaveBeenCalled();
});

it('refuses a prerender and a frame no page hosts, blaming nobody', async () => {
  vi.useFakeTimers();
  const { browser, pause } = fixture(
    { main: { type: 'page' }, prerendered: { type: 'page', subtype: 'prerender', openerId: 'main' } },
    [{ tree: tree('main') }],
  );
  const guarded = guardedPage();
  (await documentGate(browser)).register('main', guarded.page);
  expect(await pause('prerendered')).toBe('refused');
  const goneChild = pause('gone-child');
  await vi.advanceTimersByTimeAsync(1_500);
  expect(await goneChild).toBe('refused');
  expect(guarded.refuse).not.toHaveBeenCalled();
});

it('walks a parent loop once, and refuses a lookup that never answers within its bound', async () => {
  vi.useFakeTimers();
  const { browser, pause } = fixture(
    { main: { type: 'page' }, a: { type: 'iframe', parentFrameId: 'b' }, b: { type: 'iframe', parentFrameId: 'a' } },
    [{ tree: tree('main') }],
    (id) => (id === 'silent' ? new Promise<never>(() => undefined) : undefined),
  );
  const guarded = guardedPage();
  (await documentGate(browser)).register('main', guarded.page);
  expect(await pause('a')).toBe('refused');
  expect(guarded.refuse).not.toHaveBeenCalled();
  const silentResult = pause('silent');
  await vi.advanceTimersByTimeAsync(2_500);
  expect(await silentResult).toBe('refused');
  expect(guarded.refuse).toHaveBeenCalledTimes(1);
});

it('refuses a service worker script and lets every other request through untouched', async () => {
  const { browser, pause, lookups } = fixture({ main: { type: 'page' } }, [{ tree: tree('main') }]);
  (await documentGate(browser)).register('main', guardedPage().page);
  expect(await pause('worker', 'Other', { 'Service-Worker': 'script' })).toBe('refused');
  expect(await pause('main', 'Other')).toBe('continued');
  expect(lookups).toEqual([]);
});

it('continues a document whose page registered its guard only after the document paused', async () => {
  const { browser, pause } = fixture({}, [{ tree: tree('late') }]);
  const gate = await documentGate(browser);
  const guarded = guardedPage();
  const answer = pause('late');
  gate.register('late', guarded.page);
  expect(await answer).toBe('continued');
  expect(guarded.decide).not.toHaveBeenCalled();
});

it('places a same-process frame once, so its next document is decided without another read', async () => {
  const { browser, pause, lookups } = fixture({ main: { type: 'page' } }, [{ tree: tree('main', 'first') }]);
  const guarded = guardedPage();
  (await documentGate(browser)).register('main', guarded.page);
  expect(await pause('first')).toBe('continued');
  lookups.length = 0;
  expect(await pause('first')).toBe('continued');
  expect(lookups).toEqual([]);
  expect(guarded.decide).toHaveBeenCalledTimes(2);
});

it('covers an unguarded page once, however many placements read it at once', async () => {
  const { browser, pause, pageSessions } = fixture({ main: { type: 'page' } }, [{ tree: tree('main', 'a', 'b', 'c') }]);
  await documentGate(browser);
  expect(await Promise.all(['a', 'b', 'c'].map((frame) => pause(frame)))).toEqual([
    'continued',
    'continued',
    'continued',
  ]);
  expect(pageSessions.count).toBe(1);
});

it('forgets frames no page hosts any more', async () => {
  const fixtures: PageFixture[] = [{ tree: tree('main', 'first') }];
  const { browser, pause, lookups } = fixture({ main: { type: 'page' } }, fixtures);
  (await documentGate(browser)).register('main', guardedPage().page);
  expect(await pause('first')).toBe('continued');
  // The first child is gone; placing the next one reads every tree again and drops it.
  fixtures[0].tree.childFrames = [{ frame: { id: 'second' } }];
  expect(await pause('second')).toBe('continued');
  lookups.length = 0;
  expect(await pause('first')).toBe('refused');
  expect(lookups).toEqual(['first']);
});

it('opens again after an open that failed, and after its browser disconnected', async () => {
  const { browser, opens } = fixture({}, []);
  opens.fail = true;
  await expect(documentGate(browser)).rejects.toThrow('Browser session unavailable');
  opens.fail = false;
  const first = await documentGate(browser);
  expect(await documentGate(browser)).toBe(first);
  browser.emit('disconnected');
  expect(await documentGate(browser)).not.toBe(first);
  expect(opens.count).toBe(3);
});

it('waits for a host target Playwright lists late, and refuses a frame whose host it never lists', async () => {
  vi.useFakeTimers();
  const fixtures: PageFixture[] = [{ tree: tree('main'), frames: [] }];
  const { browser, pause } = fixture(
    {
      main: { type: 'page' },
      // Chrome already runs both widgets as their own targets.
      widget: { type: 'iframe', parentFrameId: 'main' },
      stray: { type: 'iframe', parentFrameId: 'main' },
    },
    fixtures,
  );
  const guarded = guardedPage();
  (await documentGate(browser)).register('main', guarded.page);
  setTimeout(() => fixtures[0].frames?.push(tree('widget', 'widget-child')), 120);
  const latePlaced = pause('widget-child');
  await vi.advanceTimersByTimeAsync(250);
  expect(await latePlaced).toBe('continued');
  expect(guarded.decide).toHaveBeenCalledTimes(1);
  // The stray widget never surfaces, so a frame it may host is refused and its page blamed.
  const strayResult = pause('stray-child');
  await vi.advanceTimersByTimeAsync(1_500);
  expect(await strayResult).toBe('refused');
  expect(guarded.refuse).toHaveBeenCalledTimes(1);
});

it('refuses within its bound a frame whose possible host never answers, blaming only that page', async () => {
  vi.useFakeTimers();
  const { browser, pause } = fixture({ one: { type: 'page' }, two: { type: 'page' } }, [
    { tree: tree('one'), silent: true },
    { tree: tree('two') },
  ]);
  const [one, two] = [guardedPage(), guardedPage()];
  const gate = await documentGate(browser);
  gate.register('one', one.page);
  gate.register('two', two.page);
  const started = Date.now();
  const refused = pause('unknown-child');
  await vi.advanceTimersByTimeAsync(2_500);
  expect(await refused).toBe('refused');
  expect(Date.now() - started).toBeLessThan(4_000);
  expect([one.refuse.mock.calls.length, two.refuse.mock.calls.length]).toEqual([1, 0]);
});

it('holds script submissions in newly created frames and windows from their first request', async () => {
  const { browser, pause } = fixture(
    {
      main: { type: 'page' },
      newFrame: { type: 'iframe', parentFrameId: 'main' },
      popup: { type: 'page', openerId: 'main' },
      other: { type: 'page' },
    },
    [{ tree: tree('main') }, { tree: tree('other') }],
  );
  let held = true;
  const guarded = guardedPage();
  const otherGuarded = guardedPage();
  const gate = await documentGate(browser);
  gate.register('main', {
    capture: () => {
      const refusing = held;
      return { ...guarded.page.capture(), hold: () => (refusing ? () => undefined : undefined) };
    },
  });
  gate.register('other', otherGuarded.page);
  for (const [frame, resource] of [
    ['main', 'XHR'],
    ['newFrame', 'Fetch'],
    ['popup', 'Ping'],
  ] as const)
    expect(await pause(frame, resource, {}, 'POST')).toBe('refused');
  // Popup document creation is also blocked while a submission hold is active on the opener.
  expect(await pause('popup', 'Document', {}, 'GET')).toBe('refused');
  expect(await pause('newFrame', 'Fetch')).toBe('refused');
  expect(await pause('newFrame', 'Fetch', {}, 'HEAD')).toBe('refused');
  expect(await pause('other', 'Fetch', {}, 'POST')).toBe('continued');
  held = false;
  expect(await pause('newFrame', 'Fetch', {}, 'POST')).toBe('continued');
  expect(await pause('popup', 'Document', {}, 'GET')).toBe('continued');
});

it("asks only the placed page's hold about each script request, with its body, and reports a refusal to it alone", async () => {
  const { browser, pause, lookups } = fixture(
    { main: { type: 'page' }, newFrame: { type: 'iframe', parentFrameId: 'main' }, other: { type: 'page' } },
    [{ tree: tree('main') }, { tree: tree('other') }],
  );
  const refused = vi.fn();
  // A hold that refuses what carries its value, or a body it cannot read.
  const refuses = vi.fn(
    (request: { url: string; body?: string }) =>
      request.body === undefined || `${request.url} ${request.body}`.includes('held-value'),
  );
  const guarded = guardedPage();
  const otherGuarded = guardedPage();
  const gate = await documentGate(browser);
  gate.register('main', {
    capture: () => ({
      ...guarded.page.capture(),
      hold: (request) => (refuses(request) ? (resource) => refused(request, resource) : undefined),
    }),
  });
  gate.register('other', otherGuarded.page);
  const before = lookups.length;
  expect(await pause('newFrame', 'Fetch', {}, 'GET', 'https://cdn.example/app.js')).toBe('continued');
  // A request no hold refuses continues without being placed.
  expect(lookups.length).toBe(before);
  expect(refuses).toHaveBeenLastCalledWith({ method: 'GET', url: 'https://cdn.example/app.js', body: '', headers: {} });
  const beacon = 'https://collector.example/beacon';
  expect(await pause('newFrame', 'Ping', {}, 'POST', beacon, { hasPostData: true, postData: 'token' })).toBe(
    'continued',
  );
  expect(await pause('newFrame', 'Ping', {}, 'POST', beacon, { hasPostData: true, postData: 'held-value' })).toBe(
    'refused',
  );
  expect(refused).toHaveBeenCalledWith({ method: 'POST', url: beacon, body: 'held-value', headers: {} }, 'ping');
  const entries = [
    { bytes: Buffer.from('a=held-').toString('base64') },
    { bytes: Buffer.from('value').toString('base64') },
  ];
  expect(await pause('newFrame', 'Fetch', {}, 'POST', beacon, { hasPostData: true, postDataEntries: entries })).toBe(
    'refused',
  );
  // A body Chrome left out cannot be shown not to carry the value.
  expect(await pause('newFrame', 'XHR', {}, 'POST', beacon, { hasPostData: true })).toBe('refused');
  expect(await pause('other', 'XHR', {}, 'POST', beacon, { hasPostData: true, postData: 'held-value' })).toBe(
    'continued',
  );
  expect(refuses).toHaveBeenCalledTimes(5);
  expect(refused).toHaveBeenCalledTimes(3);
});

it('enforces scriptHold on XHR/Fetch/Ping across main, child frames, and workers without touching sibling pages or non-script resources', async () => {
  const { browser, pause } = fixture(
    {
      main: { type: 'page' },
      child: { type: 'iframe', parentFrameId: 'main' },
      other: { type: 'page' },
      worker: { type: 'worker' },
    },
    [{ tree: tree('main') }, { tree: tree('other') }],
  );
  const refused = vi.fn();
  const guarded = guardedPage();
  const otherGuarded = guardedPage();
  let blocking = true;
  const gate = await documentGate(browser);
  gate.register('main', {
    capture: () => ({
      ...guarded.page.capture(),
      ...(blocking
        ? {
            scriptHold: (req) => (req.url.includes('api.stripe.com') ? refused : undefined),
          }
        : {}),
    }),
  });
  gate.register('other', otherGuarded.page);

  // Main frame, OOPIF child, and worker POST Fetch/XHR/Ping to Stripe are refused.
  expect(await pause('main', 'Fetch', {}, 'POST', 'https://api.stripe.com/v1/tokens')).toBe('refused');
  expect(await pause('child', 'XHR', {}, 'POST', 'https://api.stripe.com/v1/tokens')).toBe('refused');
  expect(await pause('child', 'Ping', {}, 'POST', 'https://api.stripe.com/v1/tokens')).toBe('refused');
  expect(await pause('worker', 'Fetch', {}, 'POST', 'https://api.stripe.com/v1/tokens')).toBe('refused');
  expect(refused).toHaveBeenCalledTimes(3);

  // Non-script resources (Image), GET requests, unrelated URLs, and sibling pages continue normally.
  expect(await pause('main', 'Image', {}, 'POST', 'https://api.stripe.com/v1/tokens')).toBe('continued');
  expect(await pause('main', 'Fetch', {}, 'GET', 'https://api.stripe.com/v1/tokens')).toBe('continued');
  expect(await pause('main', 'Fetch', {}, 'POST', 'https://hcaptcha.com/checkcaptcha')).toBe('continued');
  expect(await pause('other', 'Fetch', {}, 'POST', 'https://api.stripe.com/v1/tokens')).toBe('continued');

  blocking = false;
  expect(await pause('main', 'Fetch', {}, 'POST', 'https://api.stripe.com/v1/tokens')).toBe('continued');
});

it('marks popup main documents with popup:true while keeping topLevel:false and keeping child iframes exempt', async () => {
  const { browser, pause } = fixture(
    {
      main: { type: 'page' },
      popup: { type: 'page', openerId: 'main' },
      popupChild: { type: 'iframe', parentFrameId: 'popup' },
      sameWinPopup: { type: 'page' },
    },
    [{ tree: tree('main', 'main-child') }, { tree: tree('popup') }, { tree: tree('sameWinPopup') }],
    undefined,
    { main: 10, sameWinPopup: 10 },
  );
  const guarded = guardedPage();
  (await documentGate(browser)).register('main', guarded.page, { windowId: 10 });

  for (const frame of ['main', 'main-child', 'popup', 'popupChild', 'sameWinPopup']) {
    expect(await pause(frame)).toBe('continued');
  }
  expect(guarded.decide.mock.calls.map(([doc]) => [doc.topLevel, doc.popup === true])).toEqual([
    [true, false],
    [false, false],
    [false, true],
    [false, false],
    [false, true],
  ]);
});

it('keeps popup blocks under submission holds without a second target lookup, while child frames still reach decide', async () => {
  let popupLookups = 0;
  const { browser, pause } = fixture(
    {
      main: { type: 'page' },
      popup: { type: 'page', openerId: 'main' },
      child: { type: 'iframe', parentFrameId: 'main' },
    },
    [{ tree: tree('main') }, { tree: tree('popup') }],
    (id) => {
      if (id === 'popup') {
        popupLookups += 1;
        if (popupLookups > 1) return Promise.reject(new Error('Transient CDP timeout'));
      }
      return undefined;
    },
  );
  const guarded = guardedPage();
  const gate = await documentGate(browser);
  gate.register('main', {
    capture: () => ({ ...guarded.page.capture(), blockPopups: true }),
  });

  expect(await pause('popup', 'Document', {}, 'GET', 'https://other.example/')).toBe('refused');
  expect(popupLookups).toBe(1);
  expect(await pause('child', 'Document', {}, 'GET', 'https://other.example/frame')).toBe('continued');
  expect(guarded.decide).toHaveBeenCalledTimes(1);
});

it('invalidates cached window attribution when a second guard joins the same window', async () => {
  const { browser, pause } = fixture(
    {
      mainA: { type: 'page' },
      mainB: { type: 'page' },
      sameWinPopup: { type: 'page' },
    },
    [{ tree: tree('mainA') }, { tree: tree('mainB') }, { tree: tree('sameWinPopup') }],
    undefined,
    { mainA: 10, mainB: 10, sameWinPopup: 10 },
  );
  const guardA = guardedPage();
  const guardB = guardedPage();
  const gate = await documentGate(browser);
  gate.register('mainA', guardA.page, { windowId: 10 });

  expect(await pause('sameWinPopup')).toBe('continued');
  expect(guardA.decide).toHaveBeenCalledTimes(1);

  // Registering a second guard in window 10 makes window attribution ambiguous and invalidates the cache.
  gate.register('mainB', guardB.page, { windowId: 10 });
  expect(await pause('sameWinPopup')).toBe('refused');
  expect(guardA.decide).toHaveBeenCalledTimes(1);
  expect(guardB.decide).not.toHaveBeenCalled();
});

it('refuses an opener-less page when a window guard registers while its lookup is pending', async () => {
  let releaseTargetLookup!: () => void;
  const targetLookupGate = new Promise<void>((resolve) => {
    releaseTargetLookup = resolve;
  });
  let pausedHandler: ((event: unknown) => void) | undefined;
  const answers = new Map<string, string>();
  const waiters = new Map<string, (answer: string) => void>();
  const gateSession = {
    on: (name: string, handler: (event: unknown) => void) => {
      if (name === 'Fetch.requestPaused') pausedHandler = handler;
    },
    send: async (method: string, params: { targetId?: string; requestId?: string } = {}) => {
      if (method === 'Target.getTargetInfo') {
        if (params.targetId === 'openerless') {
          await targetLookupGate;
          return { targetInfo: { targetId: 'openerless', type: 'page' } };
        }
        return { targetInfo: { targetId: String(params.targetId), type: 'page' } };
      }
      if (method === 'Browser.getWindowForTarget') return { windowId: 10 };
      if (method === 'Fetch.continueRequest' || method === 'Fetch.failRequest') {
        const id = String(params.requestId);
        const outcome = method === 'Fetch.continueRequest' ? 'continued' : 'refused';
        answers.set(id, outcome);
        const resolve = waiters.get(id);
        if (resolve) {
          waiters.delete(id);
          resolve(outcome);
        }
      }
      return {};
    },
  };
  const browser = Object.assign(new EventEmitter(), {
    contexts: () => [],
    newBrowserCDPSession: async () => gateSession,
  }) as unknown as Browser;

  const gate = await documentGate(browser);
  const settled = new Promise<string>((resolve) => {
    waiters.set('req-1', resolve);
  });
  pausedHandler?.({
    requestId: 'req-1',
    frameId: 'openerless',
    resourceType: 'Document',
    request: { url: 'https://shop.example/', method: 'GET', headers: {} },
  });
  await Promise.resolve();
  // A guard registers in window 10 while the opener-less page's lookup is still in flight.
  const lateGuard = guardedPage();
  gate.register('late-main', lateGuard.page, { windowId: 10 });
  releaseTargetLookup();

  expect(await settled).toBe('refused');
  expect(lateGuard.decide).not.toHaveBeenCalled();
});
