import { readFile, readdir } from 'node:fs/promises';
import { EventEmitter } from 'node:events';

import type { Browser, Page } from 'playwright-core';
import { describe, expect, it, vi } from 'vitest';

import type { ChromeConnection } from './connection.js';
import { documentGate } from './document-gate.js';
import { ensureLeanNavigationGuard, hasLeanSubmissionHoldSync } from './navigation-guard.js';
import { coverPageTargets } from './page-targets.js';
import { ErrandTabManager, MAX_TABS_PER_ERRAND } from './windows.js';
import { retainBrowserUpload } from './files.js';
import { BrowserOperation } from './operation.js';
import { registerPageAccount, registerPageRedaction } from './page-privacy.js';
import { attachModalController } from './vendor/modal-state.js';

function fixture(injectPopup = false, failSetup = false) {
  const events = new EventEmitter();
  const pages: Page[] = [];
  const targets = new WeakMap<Page, string>();
  const sends: { method: string; parameters: unknown }[] = [];
  const context = {
    waitForEvent: (_event: string, options: { predicate: (page: Page) => Promise<boolean> }) =>
      new Promise<Page>((resolve, reject) => {
        const listener = (page: Page): void => {
          void options.predicate(page).then((matches) => {
            if (matches) {
              events.off('page', listener);
              resolve(page);
            }
          }, reject);
        };
        events.on('page', listener);
      }),
    addInitScript: async () => undefined,
    newCDPSession: async (page: Page) => ({
      send: async (method: string) => {
        if (failSetup && method === 'Page.setInterceptFileChooserDialog') throw new Error('Page setup failed');
        return { targetInfo: { targetId: targets.get(page) } };
      },
      detach: async () => undefined,
    }),
  };
  function createPage(target: string): Page {
    const pageEvents = new EventEmitter();
    let closed = false;
    const page = {
      setDefaultTimeout: vi.fn(),
      setDefaultNavigationTimeout: vi.fn(),
      viewportSize: () => null,
      frames: () => [],
      isClosed: () => closed,
      on: pageEvents.on.bind(pageEvents),
      once: pageEvents.once.bind(pageEvents),
      off: pageEvents.off.bind(pageEvents),
      context: () => context,
      async close() {
        closed = true;
        pageEvents.emit('close');
      },
    } as unknown as Page;
    targets.set(page, target);
    return page;
  }
  const connection = {
    context,
    session: {
      async send(method: string, parameters: unknown) {
        sends.push({ method, parameters });
        if (method === 'Browser.getWindowForTarget') {
          return { windowId: 1 };
        }
        if (method === 'Target.closeTarget') {
          const target = (parameters as { targetId: string }).targetId;
          await pages.find((page) => targets.get(page) === target)?.close();
          return { success: true };
        }
        const targetId = `target-${pages.length + 1}`;
        if (injectPopup) events.emit('page', createPage('unrelated-popup'));
        const page = createPage(targetId);
        pages.push(page);
        events.emit('page', page);
        return { targetId };
      },
    },
  } as unknown as ChromeConnection;
  return { windows: new ErrandTabManager(connection), sends, pages };
}

describe('quiet job windows', () => {
  it('bounds a stalled page close while keeping the page listed and its upload until it actually closes', async () => {
    const { windows } = fixture();
    const first = await windows.pageForJob('first');
    const other = await windows.pageForJob('other');
    const remove = vi.fn(async () => undefined);
    retainBrowserUpload(first, { path: '/synthetic-staging/upload', remove });
    const originalClose = first.close.bind(first);
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const close = vi.spyOn(first, 'close').mockImplementationOnce(async () => {
      await blocked;
      await originalClose();
    });
    vi.useFakeTimers();
    let complete = false;
    const closing = windows.closeJob('first').then(() => {
      complete = true;
    });
    try {
      await vi.advanceTimersByTimeAsync(4_999);
      expect(complete).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(complete).toBe(true);
      expect(windows.size).toBe(1);
      expect(windows.allPagesForErrand('first')).toEqual([first]);
      expect(other.isClosed()).toBe(false);
      expect(remove).not.toHaveBeenCalled();
      release();
      await close.mock.results[0]?.value;
      expect(remove).toHaveBeenCalledOnce();
      expect(windows.jobs()).toEqual(['other']);
    } finally {
      release();
      await closing;
      await windows.close();
      vi.useRealTimers();
    }
  });

  it('creates simultaneous jobs in distinct background windows and reuses only their own page', async () => {
    const { windows, sends } = fixture();
    const [first, second] = await Promise.all([windows.pageForJob('first'), windows.pageForJob('second')]);
    expect(first).not.toBe(second);
    expect(await windows.pageForJob('first')).toBe(first);
    expect(sends.filter((entry) => entry.method === 'Target.createTarget')).toEqual(
      Array.from({ length: 2 }, () => ({
        method: 'Target.createTarget',
        parameters: { url: 'about:blank', newWindow: true, background: true },
      })),
    );
    await windows.closeJob('first');
    expect(first.isClosed()).toBe(true);
    expect(second.isClosed()).toBe(false);
    expect(windows.jobs()).toEqual(['second']);
    await windows.close();
    expect(second.isClosed()).toBe(true);
    expect(windows.size).toBe(0);
  });
  it('binds its page to the returned target id even if an unrelated popup event arrives first', async () => {
    const { windows, pages } = fixture(true);
    expect(await windows.pageForJob('job')).toBe(pages[0]);
    await windows.close();
  });
  it('closes its created target if page security setup fails', async () => {
    const { windows, pages } = fixture(true, true);
    await expect(windows.pageForJob('job')).rejects.toThrow('Page setup failed');
    expect(pages[0].isClosed()).toBe(true);
    expect(windows.size).toBe(0);
  });
  it('returns an existing live page without creating a replacement after close or before launch', async () => {
    const { windows, sends } = fixture();
    expect(windows.existingPageForJob('missing')).toBeUndefined();
    expect(sends).toEqual([]);

    const page = await windows.pageForJob('job');
    expect(windows.existingPageForJob('job')).toBe(page);
    expect(sends.filter((entry) => entry.method === 'Target.createTarget')).toHaveLength(1);

    await page.close();
    expect(windows.existingPageForJob('job')).toBeUndefined();
    expect(sends.filter((entry) => entry.method === 'Target.createTarget')).toHaveLength(1);

    const second = await windows.pageForJob('job-two');
    expect(windows.existingPageForJob('job-two')).toBe(second);
    await windows.closeJob('job-two');
    expect(windows.existingPageForJob('job-two')).toBeUndefined();
    expect(sends.filter((entry) => entry.method === 'Target.createTarget')).toHaveLength(2);
  });

  it('has no OS focus, foreground-target or trace path in runtime source', async () => {
    const names = await readdir(new URL('.', import.meta.url));
    for (const name of names.filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))) {
      const source = await readFile(new URL(name, import.meta.url), 'utf8');
      expect(source, name).not.toMatch(
        /\bbringToFront\s*\(|['"]Target\.activateTarget['"]|--enable-automation|--remote-allow-origins|\btracing\s*\./,
      );
      expect(source, name).not.toMatch(/\bpage\.route\s*\(|\bcontext\.newPage\s*\(/);
    }
  });

  it('splits popup tab focus by audience, restores opener on close, and enforces 8-tab cap', async () => {
    const { windows } = fixture();
    expect(windows).toBeInstanceOf(ErrandTabManager);
    const mainPage = await windows.pageForJob('errand-1');
    const makePopup = (url = 'https://oauth.example/login'): Page => {
      const pe = new EventEmitter();
      let closed = false;
      return {
        url: () => url,
        isClosed: () => closed,
        on: pe.on.bind(pe),
        once: pe.once.bind(pe),
        off: pe.off.bind(pe),
        async close() {
          closed = true;
          pe.emit('close');
        },
      } as unknown as Page;
    };

    const popup = makePopup();
    const initialTabId = windows.tabsForErrand('errand-1')[0]?.tabId ?? null;
    const attached = await windows.attachPopup('errand-1', popup, initialTabId);
    expect(attached.attached).toBe(true);
    if (!attached.attached) return;

    // Human viewer follows popup automatically; agent active tab stays explicit on mainPage.
    expect(windows.activeTabForViewer('errand-1')).toBe(popup);
    expect(windows.activeTabForAgent('errand-1')).toBe(mainPage);
    expect(windows.lastOpenedTabId('errand-1')).toBe(attached.tabId);

    // Explicit agent tab selection switches agent tab and clears lastOpenedTabId.
    expect(windows.selectAgentTab('errand-1', attached.tabId)).toBe(popup);
    expect(windows.activeTabForAgent('errand-1')).toBe(popup);
    expect(windows.lastOpenedTabId('errand-1')).toBeNull();

    // Closing popup restores focus to opener tab.
    await popup.close();
    expect(windows.activeTabForViewer('errand-1')).toBe(mainPage);
    expect(windows.activeTabForAgent('errand-1')).toBe(mainPage);

    // Disallowed popup schemes are rejected and closed immediately.
    const badPopup = makePopup('file:///etc/passwd');
    expect(await windows.attachPopup('errand-1', badPopup, initialTabId)).toEqual({
      attached: false,
      reason: 'disallowed_scheme',
    });
    expect(badPopup.isClosed()).toBe(true);

    // Popup storm beyond MAX_TABS_PER_ERRAND closes excess tabs cleanly.
    for (let i = 1; i < MAX_TABS_PER_ERRAND; i++) {
      expect(
        (await windows.attachPopup('errand-1', makePopup(`https://shop.example/p/${i}`), initialTabId)).attached,
      ).toBe(true);
    }
    const overflow = makePopup('https://shop.example/overflow');
    expect(await windows.attachPopup('errand-1', overflow, initialTabId)).toEqual({
      attached: false,
      reason: 'max_tabs_reached',
    });
    expect(overflow.isClosed()).toBe(true);
    await windows.close();
  });

  it('captures confirm() dialogs via ModalState without auto-accepting and preserves live tabs on yieldForTakeover', async () => {
    const pageEvents = new EventEmitter();
    let closed = false;
    const stopLoading = vi.fn(async () => ({}));
    const fakePage = {
      isClosed: () => closed,
      on: pageEvents.on.bind(pageEvents),
      once: pageEvents.once.bind(pageEvents),
      off: pageEvents.off.bind(pageEvents),
      context: () => ({
        addInitScript: async () => undefined,
        newCDPSession: async () => ({ send: stopLoading, detach: async () => undefined }),
      }),
      async close() {
        closed = true;
        pageEvents.emit('close');
      },
    } as unknown as Page;

    const modalController = attachModalController(fakePage, { autoDismissDialogs: false });
    const accept = vi.fn(async () => undefined);
    const dismiss = vi.fn(async () => undefined);
    const raced = modalController.raceAgainstModalStates(() => new Promise<string>(() => undefined));
    pageEvents.emit('dialog', {
      type: () => 'confirm',
      message: () => 'Complete payment?',
      defaultValue: () => '',
      accept,
      dismiss,
    });
    const outcome = await raced;
    expect(outcome.ok).toBe(false);
    expect(accept).not.toHaveBeenCalled();
    expect(dismiss).not.toHaveBeenCalled();
    if (outcome.ok) throw new Error('Expected modal interruption');
    expect(outcome.modal.kind).toBe('dialog');
    if (outcome.modal.kind !== 'dialog') throw new Error('Expected dialog modal');
    expect(outcome.modal.dialogType).toBe('confirm');
    await modalController.resolveDialog(outcome.modal.id, { accept: false });
    expect(dismiss).toHaveBeenCalledOnce();

    const op = new BrowserOperation(Date.now() + 5_000);
    op.ownPage(fakePage);
    op.yieldForTakeover();
    await op.finish();
    expect(closed).toBe(false);
    expect(stopLoading).toHaveBeenCalledWith('Page.stopLoading');
  });

  it('rejects popup attachment when closeJob runs while popup metadata lookup is pending', async () => {
    const events = new EventEmitter();
    let releaseWindowLookup!: () => void;
    const windowLookupGate = new Promise<void>((resolve) => {
      releaseWindowLookup = resolve;
    });
    const pages: Page[] = [];
    const targets = new WeakMap<Page, string>();
    const context = {
      waitForEvent: (_event: string, options: { predicate: (page: Page) => Promise<boolean> }) =>
        new Promise<Page>((resolve, reject) => {
          const listener = (page: Page): void => {
            void options.predicate(page).then((matches) => {
              if (matches) {
                events.off('page', listener);
                resolve(page);
              }
            }, reject);
          };
          events.on('page', listener);
        }),
      addInitScript: async () => undefined,
      newCDPSession: async (page: Page) => ({
        send: async (method: string) => {
          if (method === 'Target.getTargetInfo' && !targets.has(page)) {
            await windowLookupGate;
            return { targetInfo: { targetId: 'popup-target' } };
          }
          return { targetInfo: { targetId: targets.get(page) } };
        },
        detach: async () => undefined,
      }),
    };
    const makePage = (target?: string, url = 'https://shop.example/'): Page => {
      const pe = new EventEmitter();
      let closed = false;
      const page = {
        setDefaultTimeout: vi.fn(),
        setDefaultNavigationTimeout: vi.fn(),
        viewportSize: () => null,
        frames: () => [],
        url: () => url,
        isClosed: () => closed,
        on: pe.on.bind(pe),
        once: pe.once.bind(pe),
        off: pe.off.bind(pe),
        context: () => context,
        async close() {
          closed = true;
          pe.emit('close');
        },
      } as unknown as Page;
      if (target) targets.set(page, target);
      return page;
    };
    const connection = {
      context,
      session: {
        async send(method: string) {
          if (method === 'Browser.getWindowForTarget') return { windowId: 7 };
          const targetId = `target-${pages.length + 1}`;
          const page = makePage(targetId);
          pages.push(page);
          events.emit('page', page);
          return { targetId };
        },
      },
    } as unknown as ChromeConnection;

    const windows = new ErrandTabManager(connection);
    await windows.pageForJob('errand-race');
    const popup = makePage(undefined, 'https://oauth.example/step');
    const attaching = windows.attachPopup('errand-race', popup);
    await Promise.resolve();
    await windows.closeJob('errand-race');
    releaseWindowLookup();

    expect(await attaching).toEqual({ attached: false, reason: 'errand_not_found' });
    expect(popup.isClosed()).toBe(true);
    expect(windows.tabsForErrand('errand-race')).toEqual([]);
    await windows.close();
  });

  it('rejects popup attachment when a submission hold starts while target lookup is pending', async () => {
    const events = new EventEmitter();
    let markLookupStarted!: () => void;
    const lookupStarted = new Promise<void>((resolve) => {
      markLookupStarted = resolve;
    });
    let releaseLookup!: () => void;
    const lookupGate = new Promise<void>((resolve) => {
      releaseLookup = resolve;
    });
    const pages: Page[] = [];
    const targets = new WeakMap<Page, string>();
    const browser = Object.assign(new EventEmitter(), {
      contexts: () => [{ pages: () => pages }],
      newBrowserCDPSession: async () => ({
        on: () => undefined,
        send: async (method: string) => {
          if (method === 'Target.getTargets') return { targetInfos: [{ targetId: 'target-1', type: 'page' }] };
          return {};
        },
      }),
    }) as unknown as Browser;
    const context = {
      browser: () => browser,
      waitForEvent: (_event: string, options: { predicate: (page: Page) => Promise<boolean> }) =>
        new Promise<Page>((resolve, reject) => {
          const listener = (page: Page): void => {
            void options.predicate(page).then((matches) => {
              if (matches) {
                events.off('page', listener);
                resolve(page);
              }
            }, reject);
          };
          events.on('page', listener);
        }),
      addInitScript: async () => undefined,
      newCDPSession: async (page: Page) => ({
        on: () => undefined,
        once: () => undefined,
        send: async (method: string) => {
          if (method === 'Target.getTargetInfo' && !targets.has(page)) {
            markLookupStarted();
            await lookupGate;
            return { targetInfo: { targetId: 'popup-hold-target' } };
          }
          if (method === 'Page.getFrameTree') {
            return { frameTree: { frame: { id: targets.get(page) ?? 'target-1' } } };
          }
          return { targetInfo: { targetId: targets.get(page) ?? 'target-1' } };
        },
        detach: async () => undefined,
      }),
    };
    const makePage = (target?: string, url = 'https://shop.example/checkout'): Page => {
      const pe = new EventEmitter();
      let closed = false;
      const pageMainFrame = { isDetached: () => closed, url: () => url };
      const page = {
        setDefaultTimeout: vi.fn(),
        setDefaultNavigationTimeout: vi.fn(),
        viewportSize: () => null,
        mainFrame: () => pageMainFrame,
        frames: () => [pageMainFrame],
        url: () => url,
        isClosed: () => closed,
        on: pe.on.bind(pe),
        once: pe.once.bind(pe),
        off: pe.off.bind(pe),
        context: () => context,
        async close() {
          closed = true;
          pe.emit('close');
        },
      } as unknown as Page;
      if (target) targets.set(page, target);
      return page;
    };
    const connection = {
      context,
      session: {
        async send(method: string) {
          if (method === 'Browser.getWindowForTarget') return { windowId: 11 };
          const targetId = `target-${pages.length + 1}`;
          const page = makePage(targetId);
          pages.push(page);
          events.emit('page', page);
          return { targetId };
        },
      },
    } as unknown as ChromeConnection;

    const windows = new ErrandTabManager(connection);
    const mainPage = await windows.pageForJob('errand-hold');
    await documentGate(browser);
    await coverPageTargets(mainPage, async () => undefined);
    const guard = await ensureLeanNavigationGuard(mainPage);

    const popup = makePage(undefined, 'https://oauth.example/confirm');
    const attaching = windows.attachPopup('errand-hold', popup);
    await lookupStarted;

    let releaseHold!: () => void;
    const holding = guard.runWithPolicy(
      {
        hold: () => () => undefined,
      },
      () =>
        new Promise<void>((resolve) => {
          releaseHold = resolve;
        }),
    );

    releaseLookup();
    expect(await attaching).toEqual({ attached: false, reason: 'submission_hold_active' });
    expect(popup.isClosed()).toBe(true);
    expect(windows.activeTabForViewer('errand-hold')).toBe(mainPage);

    // Once the submission hold ends, an eligible popup attaches normally.
    releaseHold();
    await holding;
    const afterHoldPopup = makePage('popup-after-hold', 'https://oauth.example/done');
    const attachedAfterHold = await windows.attachPopup('errand-hold', afterHoldPopup, null, 'popup-after-hold');
    expect(attachedAfterHold.attached).toBe(true);
    expect(windows.activeTabForViewer('errand-hold')).toBe(afterHoldPopup);
    await windows.close();
  });

  it('does not close a second errand window while createBackgroundPage is still running, while closing foreign popups', async () => {
    const events = new EventEmitter();
    const pages: Page[] = [];
    const targets = new WeakMap<Page, string>();
    const windowIds = new Map<string, number>();
    let releaseSecondTarget!: () => void;
    const secondTargetGate = new Promise<void>((resolve) => {
      releaseSecondTarget = resolve;
    });
    let markSecondMetadataLookedUp!: () => void;
    const secondMetadataLookedUp = new Promise<void>((resolve) => {
      markSecondMetadataLookedUp = resolve;
    });
    const context = {
      on: events.on.bind(events),
      off: events.off.bind(events),
      waitForEvent: (_event: string, options: { predicate: (page: Page) => Promise<boolean> }) =>
        new Promise<Page>((resolve, reject) => {
          const listener = (page: Page): void => {
            void options.predicate(page).then((matches) => {
              if (matches) {
                events.off('page', listener);
                resolve(page);
              }
            }, reject);
          };
          events.on('page', listener);
        }),
      addInitScript: async () => undefined,
      newCDPSession: async (page: Page) => ({
        send: async () => ({ targetInfo: { targetId: targets.get(page) } }),
        detach: async () => undefined,
      }),
    };
    const makePage = (target: string, url = 'https://shop.example/'): Page => {
      const pe = new EventEmitter();
      let closed = false;
      const page = {
        setDefaultTimeout: vi.fn(),
        setDefaultNavigationTimeout: vi.fn(),
        viewportSize: () => null,
        frames: () => [],
        url: () => url,
        opener: async () => null,
        isClosed: () => closed,
        on: pe.on.bind(pe),
        once: pe.once.bind(pe),
        off: pe.off.bind(pe),
        context: () => context,
        async close() {
          closed = true;
          pe.emit('close');
        },
      } as unknown as Page;
      targets.set(page, target);
      return page;
    };
    const connection = {
      context,
      session: {
        async send(method: string, params: { targetId?: string } = {}) {
          if (method === 'Browser.getWindowForTarget') {
            if (params.targetId === 'target-2') markSecondMetadataLookedUp();
            return { windowId: windowIds.get(String(params.targetId)) ?? 999 };
          }
          const num = pages.length + 1;
          const targetId = `target-${num}`;
          windowIds.set(targetId, 100 + num);
          const page = makePage(targetId);
          pages.push(page);
          events.emit('page', page);
          if (num === 2) await secondTargetGate;
          return { targetId };
        },
      },
    } as unknown as ChromeConnection;

    const windows = new ErrandTabManager(connection);
    const first = await windows.pageForJob('errand-a');
    const secondPromise = windows.pageForJob('errand-b');
    // Wait deterministically until handleUnrequestedPage finishes metadata lookup while Target.createTarget is still pending.
    await secondMetadataLookedUp;
    await Promise.resolve();
    await Promise.resolve();
    expect(pages[1]?.isClosed()).toBe(false);
    releaseSecondTarget();
    const second = await secondPromise;

    expect(first.isClosed()).toBe(false);
    expect(second.isClosed()).toBe(false);
    expect(windows.existingPageForJob('errand-b')).toBe(second);

    // An unrelated foreign opener-less popup in an unknown window is still closed fail-closed.
    const foreign = makePage('foreign-target', 'https://evil.example/');
    windowIds.set('foreign-target', 9999);
    events.emit('page', foreign);
    await vi.waitFor(() => expect(foreign.isClosed()).toBe(true));

    await windows.close();
  });

  it('resolves pages by tabId via pageForTab and sanitizes private or token-bearing URLs in tab summaries', async () => {
    const { windows } = fixture();
    const mainPage = await windows.pageForJob('errand-sanitize');
    const makePopup = (url: string): Page => {
      const pe = new EventEmitter();
      let closed = false;
      return {
        url: () => url,
        isClosed: () => closed,
        on: pe.on.bind(pe),
        once: pe.once.bind(pe),
        off: pe.off.bind(pe),
        async close() {
          closed = true;
          pe.emit('close');
        },
      } as unknown as Page;
    };

    const tokenPopup = makePopup('https://user:pass@oauth.example/cb?code=secret123&step=2#frag');
    const privateHostPopup = makePopup('https://rowan.example/account');
    registerPageAccount(privateHostPopup, 'rowan', '[rowan]');
    registerPageRedaction(tokenPopup, 'hiddenVal');

    const r1 = await windows.attachPopup('errand-sanitize', tokenPopup);
    const r2 = await windows.attachPopup('errand-sanitize', privateHostPopup);
    expect(r1.attached && r2.attached).toBe(true);
    if (!r1.attached || !r2.attached) throw new Error('expected attachments');

    expect(windows.pageForTab('errand-sanitize', r1.tabId)).toBe(tokenPopup);
    expect(windows.pageForTab('errand-sanitize', r2.tabId)).toBe(privateHostPopup);
    expect(windows.pageForTab('errand-sanitize', 'missing-tab')).toBeUndefined();

    const tabs = windows.tabsForErrand('errand-sanitize');
    expect(tabs.find((t) => t.tabId === r1.tabId)?.url).toBe('https://oauth.example/cb?step=2');
    expect(tabs.find((t) => t.tabId === r2.tabId)?.url).toBe('');
    expect(windows.pageForTab('errand-sanitize', tabs[0]!.tabId)).toBe(mainPage);
    await windows.close();
  });

  it('preserves pending modals on retryable Playwright failure, blocks duplicate in-flight replies, and removes on success or stale target', async () => {
    const pageEvents = new EventEmitter();
    let closed = false;
    const fakePage = {
      isClosed: () => closed,
      on: pageEvents.on.bind(pageEvents),
      once: pageEvents.once.bind(pageEvents),
      off: pageEvents.off.bind(pageEvents),
    } as unknown as Page;

    const controller = attachModalController(fakePage, { autoDismissDialogs: false });
    let releaseFirstSetFiles!: () => void;
    let attempt = 0;
    const setFiles = vi.fn(async (files: string[]) => {
      attempt += 1;
      if (attempt === 1) {
        await new Promise<void>((resolve) => {
          releaseFirstSetFiles = resolve;
        });
        throw new Error(`Invalid file count: ${files.length}`);
      }
    });

    pageEvents.emit('filechooser', { isMultiple: () => false, setFiles });
    const [chooser] = controller.publicStates();
    expect(chooser?.kind).toBe('filechooser');
    if (!chooser) throw new Error('expected filechooser');

    // First attempt is in flight: modal stays present and duplicate concurrent call returns false.
    const firstAttempt = controller.resolveFileChooser(chooser.id, ['/tmp/a.txt', '/tmp/b.txt']);
    expect(controller.publicStates()).toHaveLength(1);
    expect(await controller.resolveFileChooser(chooser.id, ['/tmp/a.txt'])).toBe(false);
    releaseFirstSetFiles();
    await expect(firstAttempt).rejects.toThrow('Invalid file count: 2');

    // Retryable failure kept the modal intact; retry now succeeds and removes it.
    expect(controller.publicStates()).toHaveLength(1);
    expect(await controller.resolveFileChooser(chooser.id, ['/tmp/a.txt'])).toBe(true);
    expect(controller.publicStates()).toHaveLength(0);

    // Non-retryable target-closed dialog error removes the stale modal and rethrows.
    const accept = vi.fn(async () => {
      throw new Error('Target page, context or browser has been closed');
    });
    pageEvents.emit('dialog', {
      type: () => 'confirm',
      message: () => 'Proceed?',
      defaultValue: () => '',
      accept,
      dismiss: vi.fn(async () => undefined),
    });
    const [dlg] = controller.publicStates();
    if (!dlg) throw new Error('expected dialog');
    await expect(controller.resolveDialog(dlg.id, { accept: true })).rejects.toThrow('closed');
    expect(controller.publicStates()).toHaveLength(0);

    closed = true;
    pageEvents.emit('close');
  });

  it('closes popups and returns a refusal if submission hold guard installation rejects before or during metadata lookup', async () => {
    const events = new EventEmitter();
    const pages: Page[] = [];
    const targets = new WeakMap<Page, string>();
    let releaseLookup!: () => void;
    let markLookupStarted!: () => void;
    let delayLookup = false;
    const lookupStarted = new Promise<void>((resolve) => {
      markLookupStarted = resolve;
    });
    const lookupGate = new Promise<void>((resolve) => {
      releaseLookup = resolve;
    });
    let releaseGuardInstall!: () => void;
    let guardInstallGate = new Promise<void>((resolve) => {
      releaseGuardInstall = resolve;
    });

    const failingBrowser = Object.assign(new EventEmitter(), {
      contexts: () => [{ pages: () => pages }],
      newBrowserCDPSession: async () => {
        await guardInstallGate;
        throw new Error('CDP guard installation failed');
      },
    }) as unknown as Browser;

    const context = {
      browser: () => failingBrowser,
      on: events.on.bind(events),
      off: events.off.bind(events),
      waitForEvent: (_event: string, options: { predicate: (page: Page) => Promise<boolean> }) =>
        new Promise<Page>((resolve, reject) => {
          const listener = (page: Page): void => {
            void options.predicate(page).then((matches) => {
              if (matches) {
                events.off('page', listener);
                resolve(page);
              }
            }, reject);
          };
          events.on('page', listener);
        }),
      addInitScript: async () => undefined,
      newCDPSession: async (page: Page) => ({
        send: async (method: string) => {
          if (method === 'Target.getTargetInfo' && !targets.has(page) && delayLookup) {
            markLookupStarted();
            await lookupGate;
            return { targetInfo: { targetId: 'popup-after-lookup' } };
          }
          return { targetInfo: { targetId: targets.get(page) ?? 'popup-early' } };
        },
        detach: async () => undefined,
      }),
    };

    const makePage = (target?: string, url = 'https://shop.example/'): Page => {
      const pe = new EventEmitter();
      let closed = false;
      const page = {
        setDefaultTimeout: vi.fn(),
        setDefaultNavigationTimeout: vi.fn(),
        viewportSize: () => null,
        frames: () => [],
        url: () => url,
        opener: async () => null,
        isClosed: () => closed,
        on: pe.on.bind(pe),
        once: pe.once.bind(pe),
        off: pe.off.bind(pe),
        context: () => context,
        async close() {
          closed = true;
          pe.emit('close');
        },
      } as unknown as Page;
      if (target) targets.set(page, target);
      return page;
    };

    const connection = {
      context,
      session: {
        async send(method: string) {
          if (method === 'Browser.getWindowForTarget') return { windowId: 21 };
          const targetId = `target-${pages.length + 1}`;
          const page = makePage(targetId);
          pages.push(page);
          events.emit('page', page);
          return { targetId };
        },
      },
    } as unknown as ChromeConnection;

    const windows = new ErrandTabManager(connection);
    const mainPage = await windows.pageForJob('errand-guard-fail');

    // Case 1: guard installation starts during metadata lookup and rejects while second hold check awaits it.
    delayLookup = true;
    const popupDuringLookup = makePage(undefined, 'https://oauth.example/step');
    const attachingDuringLookup = windows.attachPopup('errand-guard-fail', popupDuringLookup);
    await lookupStarted;
    const guardInstall1 = ensureLeanNavigationGuard(mainPage).catch(() => undefined);
    releaseLookup();
    // Let resolvePageTargetAndWindow complete so attachPopup enters the second hasLeanSubmissionHold await.
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
    releaseGuardInstall();
    await guardInstall1;
    expect(await attachingDuringLookup).toEqual({ attached: false, reason: 'submission_hold_check_failed' });
    expect(popupDuringLookup.isClosed()).toBe(true);

    // Case 2: guard installation is already in flight and rejects at the first hold check.
    delayLookup = false;
    guardInstallGate = new Promise<void>((resolve) => {
      releaseGuardInstall = resolve;
    });
    const guardInstall2 = ensureLeanNavigationGuard(mainPage).catch(() => undefined);
    const popupEarly = makePage('popup-early', 'https://oauth.example/early');
    const attachingEarly = windows.attachPopup('errand-guard-fail', popupEarly);
    await Promise.resolve();
    releaseGuardInstall();
    await guardInstall2;
    expect(await attachingEarly).toEqual({ attached: false, reason: 'submission_hold_check_failed' });
    expect(popupEarly.isClosed()).toBe(true);
    expect(windows.tabsForErrand('errand-guard-fail')).toHaveLength(1);
    await windows.close();
  });

  it('rejects and closes a popup from a stale opener after closeJob fails to close the old page and the job reopens', async () => {
    const events = new EventEmitter();
    const pages: Page[] = [];
    const targets = new WeakMap<Page, string>();
    const context = {
      on: events.on.bind(events),
      off: events.off.bind(events),
      waitForEvent: (_event: string, options: { predicate: (page: Page) => Promise<boolean> }) =>
        new Promise<Page>((resolve, reject) => {
          const listener = (page: Page): void => {
            void options.predicate(page).then((matches) => {
              if (matches) {
                events.off('page', listener);
                resolve(page);
              }
            }, reject);
          };
          events.on('page', listener);
        }),
      addInitScript: async () => undefined,
      newCDPSession: async (page: Page) => ({
        send: async () => ({ targetInfo: { targetId: targets.get(page) } }),
        detach: async () => undefined,
      }),
    };
    const makePage = (target: string, url = 'https://shop.example/', openerPage: Page | null = null): Page => {
      const pe = new EventEmitter();
      let closed = false;
      const page = {
        setDefaultTimeout: vi.fn(),
        setDefaultNavigationTimeout: vi.fn(),
        viewportSize: () => null,
        frames: () => [],
        url: () => url,
        opener: async () => openerPage,
        isClosed: () => closed,
        on: pe.on.bind(pe),
        once: pe.once.bind(pe),
        off: pe.off.bind(pe),
        context: () => context,
        async close() {
          closed = true;
          pe.emit('close');
        },
      } as unknown as Page;
      targets.set(page, target);
      return page;
    };
    const connection = {
      context,
      session: {
        async send(method: string) {
          // Return the same windowId for both generations to ensure stale openers do not fall back to window attribution.
          if (method === 'Browser.getWindowForTarget') return { windowId: 77 };
          const targetId = `target-${pages.length + 1}`;
          const page = makePage(targetId);
          pages.push(page);
          events.emit('page', page);
          return { targetId };
        },
      },
    } as unknown as ChromeConnection;

    const windows = new ErrandTabManager(connection);
    const oldPage = await windows.pageForJob('errand-reopen');
    // Simulate oldPage refusing to close during closeJob.
    vi.spyOn(oldPage, 'close').mockRejectedValueOnce(new Error('Target.close failed'));
    await windows.closeJob('errand-reopen');
    expect(oldPage.isClosed()).toBe(false);

    // Reopen the errand with a fresh replacement page.
    const replacementPage = await windows.pageForJob('errand-reopen');
    expect(replacementPage).not.toBe(oldPage);

    // A popup whose opener is the stale oldPage must be closed and NOT attached to the replacement tab set.
    const stalePopup = makePage('stale-popup', 'https://evil.example/popup', oldPage);
    events.emit('page', stalePopup);
    await vi.waitFor(() => expect(stalePopup.isClosed()).toBe(true));
    expect(windows.tabsForErrand('errand-reopen')).toHaveLength(1);
    expect(windows.activeTabForViewer('errand-reopen')).toBe(replacementPage);

    // A popup from the live replacementPage still attaches normally.
    const validPopup = makePage('valid-popup', 'https://oauth.example/ok', replacementPage);
    events.emit('page', validPopup);
    await vi.waitFor(() => expect(windows.activeTabForViewer('errand-reopen')).toBe(validPopup));
    expect(validPopup.isClosed()).toBe(false);

    await windows.close();
  });

  it('tracks refused popups that fail to close in allPagesForErrand until they close or closeJob runs', async () => {
    const { windows } = fixture();
    const mainPage = await windows.pageForJob('errand-refused');
    const makeStubbornPopup = (
      url: string,
    ): { page: Page; forceClose: () => void; allowCloseOnNextCall: () => void } => {
      const pe = new EventEmitter();
      let closed = false;
      let allowClose = false;
      const page = {
        url: () => url,
        isClosed: () => closed,
        on: pe.on.bind(pe),
        once: pe.once.bind(pe),
        off: pe.off.bind(pe),
        close: vi.fn(async () => {
          if (!allowClose) throw new Error('Target.close failed');
          closed = true;
          pe.emit('close');
        }),
      } as unknown as Page;
      return {
        page,
        allowCloseOnNextCall: () => {
          allowClose = true;
        },
        forceClose: () => {
          allowClose = true;
          closed = true;
          pe.emit('close');
        },
      };
    };

    const stubborn1 = makeStubbornPopup('file:///etc/passwd');
    expect(await windows.attachPopup('errand-refused', stubborn1.page)).toEqual({
      attached: false,
      reason: 'disallowed_scheme',
    });
    expect(stubborn1.page.isClosed()).toBe(false);
    expect(windows.tabsForErrand('errand-refused')).toHaveLength(1);
    expect(windows.allPagesForErrand('errand-refused')).toEqual([mainPage, stubborn1.page]);

    // When the refused popup eventually closes, it is removed automatically.
    stubborn1.forceClose();
    expect(windows.allPagesForErrand('errand-refused')).toEqual([mainPage]);

    // A refused popup that stays open until closeJob is closed and cleaned on closeJob.
    const stubborn2 = makeStubbornPopup('javascript:alert(1)');
    expect(await windows.attachPopup('errand-refused', stubborn2.page)).toEqual({
      attached: false,
      reason: 'disallowed_scheme',
    });
    expect(windows.allPagesForErrand('errand-refused')).toEqual([mainPage, stubborn2.page]);
    stubborn2.allowCloseOnNextCall();
    await windows.closeJob('errand-refused');
    expect(stubborn2.page.isClosed()).toBe(true);
    expect(windows.allPagesForErrand('errand-refused')).toEqual([]);
    await windows.close();
  });

  it('retains an unclosed refused popup when closeJob cannot close it so a later closeJob retries it', async () => {
    const { windows } = fixture();
    const mainPage = await windows.pageForJob('errand-refused-retry');
    const pe = new EventEmitter();
    let closed = false;
    let allowClose = false;
    const closeSpy = vi.fn(async () => {
      if (!allowClose) throw new Error('Target.close failed');
      closed = true;
      pe.emit('close');
    });
    const stubborn = {
      url: () => 'file:///etc/passwd',
      isClosed: () => closed,
      on: pe.on.bind(pe),
      once: pe.once.bind(pe),
      off: pe.off.bind(pe),
      close: closeSpy,
    } as unknown as Page;

    expect(await windows.attachPopup('errand-refused-retry', stubborn)).toEqual({
      attached: false,
      reason: 'disallowed_scheme',
    });
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(windows.allPagesForErrand('errand-refused-retry')).toEqual([mainPage, stubborn]);

    // First closeJob closes mainPage but fails to close the refused popup; popup must stay registered.
    await windows.closeJob('errand-refused-retry');
    expect(mainPage.isClosed()).toBe(true);
    expect(stubborn.isClosed()).toBe(false);
    expect(closeSpy).toHaveBeenCalledTimes(2);
    expect(windows.allPagesForErrand('errand-refused-retry')).toEqual([stubborn]);
    expect(windows.jobs()).toEqual(['errand-refused-retry']);

    // Subsequent closeJob finds the retained refused popup and closes it cleanly.
    allowClose = true;
    await windows.closeJob('errand-refused-retry');
    expect(stubborn.isClosed()).toBe(true);
    expect(closeSpy).toHaveBeenCalledTimes(3);
    expect(windows.allPagesForErrand('errand-refused-retry')).toEqual([]);
    expect(windows.jobs()).toEqual([]);
    await windows.close();
  });

  it('tracks a refused popup before its close starts so a concurrent closeJob finds and handles it', async () => {
    const { windows } = fixture();
    const mainPage = await windows.pageForJob('errand-refused-concurrent');

    let markFirstCloseStarted!: () => void;
    const firstCloseStarted = new Promise<void>((resolve) => {
      markFirstCloseStarted = resolve;
    });
    let releaseFirstClose!: () => void;
    const firstCloseGate = new Promise<void>((resolve) => {
      releaseFirstClose = resolve;
    });

    const pe = new EventEmitter();
    let closed = false;
    let closeAttempts = 0;
    const closeSpy = vi.fn(async () => {
      closeAttempts += 1;
      if (closeAttempts === 1) {
        markFirstCloseStarted();
        await firstCloseGate;
        throw new Error('Initial Target.close failed');
      }
      if (closeAttempts === 2) {
        throw new Error('Concurrent closeJob retry failed');
      }
      closed = true;
      pe.emit('close');
    });
    const popup = {
      url: () => 'file:///etc/passwd',
      isClosed: () => closed,
      on: pe.on.bind(pe),
      once: pe.once.bind(pe),
      off: pe.off.bind(pe),
      close: closeSpy,
    } as unknown as Page;

    const attaching = windows.attachPopup('errand-refused-concurrent', popup);
    await firstCloseStarted;

    // Popup is already tracked before closeRefusedPopup finishes.
    expect(windows.allPagesForErrand('errand-refused-concurrent')).toEqual([mainPage, popup]);

    // Concurrent closeJob finds the popup while the initial close is still pending.
    await windows.closeJob('errand-refused-concurrent');
    expect(mainPage.isClosed()).toBe(true);
    expect(closeSpy).toHaveBeenCalledTimes(2);
    expect(windows.allPagesForErrand('errand-refused-concurrent')).toEqual([popup]);

    // Initial close now fails; popup remains tracked and is closed by a follow-up closeJob.
    releaseFirstClose();
    expect(await attaching).toEqual({ attached: false, reason: 'disallowed_scheme' });
    expect(popup.isClosed()).toBe(false);
    expect(windows.allPagesForErrand('errand-refused-concurrent')).toEqual([popup]);

    await windows.closeJob('errand-refused-concurrent');
    expect(popup.isClosed()).toBe(true);
    expect(closeSpy).toHaveBeenCalledTimes(3);
    expect(windows.allPagesForErrand('errand-refused-concurrent')).toEqual([]);
    await windows.close();
  });

  it('treats pending navigation guard installation conservatively in synchronous final submission-hold recheck', async () => {
    const events = new EventEmitter();
    const pages: Page[] = [];
    const targets = new WeakMap<Page, string>();
    let markLookupStarted!: () => void;
    const lookupStarted = new Promise<void>((resolve) => {
      markLookupStarted = resolve;
    });
    let releaseLookup!: () => void;
    const lookupGate = new Promise<void>((resolve) => {
      releaseLookup = resolve;
    });
    let releaseFirstGuard!: () => void;
    const firstGuardGate = new Promise<void>((resolve) => {
      releaseFirstGuard = resolve;
    });
    let releaseSecondGuard!: () => void;
    const secondGuardGate = new Promise<void>((resolve) => {
      releaseSecondGuard = resolve;
    });
    let gateCalls = 0;
    const browser = Object.assign(new EventEmitter(), {
      contexts: () => [{ pages: () => pages }],
      newBrowserCDPSession: async () => {
        gateCalls += 1;
        if (gateCalls === 1) await secondGuardGate;
        return {
          on: () => undefined,
          send: async (method: string) => {
            if (method === 'Target.getTargets') {
              return {
                targetInfos: [
                  { targetId: 'target-1', type: 'page' },
                  { targetId: 'target-2', type: 'page' },
                ],
              };
            }
            return {};
          },
        };
      },
    }) as unknown as Browser;
    const context = {
      browser: () => browser,
      waitForEvent: (_event: string, options: { predicate: (page: Page) => Promise<boolean> }) =>
        new Promise<Page>((resolve, reject) => {
          const listener = (page: Page): void => {
            void options.predicate(page).then((matches) => {
              if (matches) {
                events.off('page', listener);
                resolve(page);
              }
            }, reject);
          };
          events.on('page', listener);
        }),
      addInitScript: async () => undefined,
      newCDPSession: async (page: Page) => ({
        on: () => undefined,
        once: () => undefined,
        send: async (method: string) => {
          if (method === 'Target.getTargetInfo' && !targets.has(page)) {
            markLookupStarted();
            await lookupGate;
            return { targetInfo: { targetId: 'popup-pending' } };
          }
          if (method === 'Page.getFrameTree') {
            return { frameTree: { frame: { id: targets.get(page) ?? 'target-1' } } };
          }
          return { targetInfo: { targetId: targets.get(page) ?? 'target-1' } };
        },
        detach: async () => undefined,
      }),
    };
    const makePage = (target?: string, url = 'https://shop.example/'): Page => {
      const pe = new EventEmitter();
      let closed = false;
      const mainFrame = { isDetached: () => closed, url: () => url };
      const page = {
        setDefaultTimeout: vi.fn(),
        setDefaultNavigationTimeout: vi.fn(),
        viewportSize: () => null,
        mainFrame: () => mainFrame,
        frames: () => [mainFrame],
        url: () => url,
        isClosed: () => closed,
        on: pe.on.bind(pe),
        once: pe.once.bind(pe),
        off: pe.off.bind(pe),
        context: () => context,
        async close() {
          closed = true;
          pe.emit('close');
        },
      } as unknown as Page;
      if (target) targets.set(page, target);
      return page;
    };
    const connection = {
      context,
      session: {
        async send(method: string) {
          if (method === 'Browser.getWindowForTarget') return { windowId: 33 };
          const targetId = `target-${pages.length + 1}`;
          const page = makePage(targetId);
          pages.push(page);
          events.emit('page', page);
          return { targetId };
        },
      },
    } as unknown as ChromeConnection;

    const windows = new ErrandTabManager(connection);
    const tab1 = await windows.pageForJob('errand-pending-sync');
    const tab2 = makePage('target-2', 'https://shop.example/two');
    pages.push(tab2);
    expect((await windows.attachPopup('errand-pending-sync', tab2, null, 'target-2')).attached).toBe(true);

    // Pause documentGate for tab1 on its own browser object so tab1's guard stays pending after tab2 resolves.
    const browserForTab1 = Object.assign(new EventEmitter(), {
      contexts: () => [{ pages: () => [tab1] }],
      newBrowserCDPSession: async () => {
        await firstGuardGate;
        return {
          on: () => undefined,
          send: async (method: string) => {
            if (method === 'Target.getTargets') return { targetInfos: [{ targetId: 'target-1', type: 'page' }] };
            return {};
          },
        };
      },
    }) as unknown as Browser;
    vi.spyOn(tab1, 'context').mockReturnValue({
      ...context,
      browser: () => browserForTab1,
    } as unknown as ReturnType<Page['context']>);
    await coverPageTargets(tab1, async () => undefined);
    await coverPageTargets(tab2, async () => undefined);

    // First hold loop clears both tabs; pause in target lookup before starting tab2's guard install.
    const popup = makePage(undefined, 'https://oauth.example/step');
    const attaching = windows.attachPopup('errand-pending-sync', popup);
    await lookupStarted;

    const tab2GuardInstall = ensureLeanNavigationGuard(tab2);
    expect(hasLeanSubmissionHoldSync(tab2)).toBe(true);
    expect(hasLeanSubmissionHoldSync(tab1)).toBe(false);
    releaseLookup();

    // Let attachPopup enter the second hold loop, pass tab1 (no guard yet), and await tab2's pending guard.
    for (let i = 0; i < 8; i += 1) await Promise.resolve();

    // Start installing a guard on tab1 (still pending!) and release tab2's guard so execution hits the final sync check.
    const tab1GuardInstall = ensureLeanNavigationGuard(tab1);
    expect(hasLeanSubmissionHoldSync(tab1)).toBe(true);
    releaseSecondGuard();
    await tab2GuardInstall;
    expect(hasLeanSubmissionHoldSync(tab2)).toBe(false);

    // Synchronous final recheck must fail closed while tab1's guard is still installing.
    expect(await attaching).toEqual({ attached: false, reason: 'submission_hold_active' });
    expect(popup.isClosed()).toBe(true);

    // Once tab1's guard finishes installing with no active hold, sync check clears and a new popup attaches.
    releaseFirstGuard();
    await tab1GuardInstall;
    expect(hasLeanSubmissionHoldSync(tab1)).toBe(false);
    const nextPopup = makePage('popup-clear', 'https://oauth.example/clear');
    expect((await windows.attachPopup('errand-pending-sync', nextPopup, null, 'popup-clear')).attached).toBe(true);
    await windows.close();
  });
});
