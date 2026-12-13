import { readFile, readdir } from 'node:fs/promises';
import { EventEmitter } from 'node:events';

import type { Page } from 'playwright-core';
import { describe, expect, it, vi } from 'vitest';

import type { ChromeConnection } from './connection.js';
import { ErrandTabManager, JobWindows, MAX_TABS_PER_ERRAND } from './windows.js';
import { retainBrowserUpload } from './files.js';
import { BrowserOperation } from './operation.js';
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
  return { windows: new JobWindows(connection), sends, pages };
}

describe('quiet job windows', () => {
  it('bounds a stalled page close while retaining its upload until the page actually closes', async () => {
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
      expect(windows.jobs()).toEqual(['other']);
      expect(other.isClosed()).toBe(false);
      expect(remove).not.toHaveBeenCalled();
      release();
      await close.mock.results[0]?.value;
      expect(remove).toHaveBeenCalledOnce();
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
    if (!outcome.ok && outcome.modal.kind === 'dialog') {
      expect(outcome.modal.dialogType).toBe('confirm');
      await modalController.resolveDialog(outcome.modal.id, { accept: false });
      expect(dismiss).toHaveBeenCalledOnce();
    }

    const op = new BrowserOperation(Date.now() + 5_000);
    op.ownPage(fakePage);
    op.yieldForTakeover();
    await op.finish();
    expect(closed).toBe(false);
    expect(stopLoading).toHaveBeenCalledWith('Page.stopLoading');
  });
});
