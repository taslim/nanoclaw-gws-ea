import { randomUUID } from 'node:crypto';
import type { BrowserContext, Page } from 'playwright-core';

import { createBackgroundPage, type ChromeConnection } from './connection.js';
import { releaseBrowserUploads } from './files.js';
import { hasLeanSubmissionHold, hasLeanSubmissionHoldSync } from './navigation-guard.js';
import { pageHostnameIsPrivate, sanitizeBrowserUrl } from './page-privacy.js';
import { pageTargetId } from './page-targets.js';

const PAGE_CLOSE_TIMEOUT_MS = 5_000;
export const MAX_TABS_PER_ERRAND = 8;

export interface ErrandTabInfo {
  readonly tabId: string;
  readonly page: Page;
  readonly openerTabId: string | null;
  readonly targetId: string | undefined;
  readonly createdAt: string;
}

export interface ErrandTabSummary {
  readonly tabId: string;
  readonly url: string;
  readonly openerTabId: string | null;
  readonly activeForAgent: boolean;
  readonly activeForViewer: boolean;
}

interface ErrandTabSet {
  readonly errandId: string;
  readonly tabs: ErrandTabInfo[];
  agentActiveTabId: string;
  viewerActiveTabId: string;
  lastOpenedTabId: string | null;
  windowId: number | undefined;
}

type TabChangeListener = (errandId: string, tabs: readonly ErrandTabSummary[]) => void;

async function checkTabSubmissionHold(
  page: Page,
): Promise<'clear' | 'submission_hold_active' | 'submission_hold_check_failed'> {
  /* eslint-disable no-catch-all/no-catch-all -- failed guard installation must fail closed and refuse popup attachment */
  try {
    return (await hasLeanSubmissionHold(page)) ? 'submission_hold_active' : 'clear';
  } catch {
    return 'submission_hold_check_failed';
  }
  /* eslint-enable no-catch-all/no-catch-all */
}

function isAllowedPopupScheme(url: string): boolean {
  if (!url || url === 'about:blank') return true;
  if (!URL.canParse(url)) return false;
  const protocol = new URL(url).protocol;
  return protocol === 'http:' || protocol === 'https:' || protocol === 'about:';
}

function sanitizeTabSummaryUrl(page: Page, rawUrl: string): string {
  if (!rawUrl || rawUrl === 'about:blank') return 'about:blank';
  const sanitized = sanitizeBrowserUrl(page, rawUrl);
  if (!sanitized) return '';
  if (URL.canParse(sanitized) && pageHostnameIsPrivate(page, new URL(sanitized).hostname)) return '';
  return sanitized;
}

async function resolvePageTargetAndWindow(
  connection: ChromeConnection,
  context: BrowserContext,
  page: Page,
): Promise<{ readonly targetId: string | undefined; readonly windowId: number | undefined }> {
  let targetId: string | undefined = pageTargetId(page);
  let windowId: number | undefined;
  try {
    if (!targetId && typeof context?.newCDPSession === 'function') {
      const cdp = await context.newCDPSession(page);
      try {
        const info = await cdp.send('Target.getTargetInfo');
        targetId = info.targetInfo.targetId;
      } finally {
        await cdp.detach().catch(() => undefined);
      }
    }
    if (targetId && typeof connection.session?.send === 'function') {
      const win = await connection.session.send('Browser.getWindowForTarget', { targetId });
      if (win && typeof win.windowId === 'number') windowId = win.windowId;
    }
    // eslint-disable-next-line no-catch-all/no-catch-all -- Test doubles or closed targets may omit window metadata.
  } catch {
    // Best-effort metadata lookup; callers fail closed when windowId is required.
  }
  return { targetId, windowId };
}

/**
 * Multi-tab per-errand window manager.
 *
 * Splits tab switching by audience:
 * - Human takeover viewers automatically follow newly opened popups (OAuth, 3DS, PayPal).
 * - The browser agent's active tab stays explicit (`lastOpenedTabId` surfaces new tabs
 *   without silently changing where agent actions dispatch).
 */
export class ErrandTabManager {
  private readonly errands = new Map<string, ErrandTabSet>();
  private readonly refusedOpenPages = new Map<string, Set<Page>>();
  private readonly pageToErrand = new WeakMap<Page, { readonly errandId: string; readonly tabId: string }>();
  private readonly pendingPages = new WeakSet<Page>();
  private readonly listeners = new Set<TabChangeListener>();
  private readonly context: BrowserContext;
  private opening: Promise<void> = Promise.resolve();
  private pendingCreationTarget: string | undefined;
  private pendingCreationTargetPromise: Promise<string | undefined> | undefined;
  private readonly onContextPage: (page: Page) => void;
  private detached = false;

  constructor(
    private readonly connection: ChromeConnection,
    context?: BrowserContext,
    private readonly browserContextId?: string,
  ) {
    this.context = context ?? connection.context;
    this.onContextPage = (page: Page) => {
      void this.handleUnrequestedPage(page).catch(() => undefined);
    };
    if (typeof this.context?.on === 'function') {
      this.context.on('page', this.onContextPage);
    }
  }

  get size(): number {
    return this.errands.size;
  }

  jobs(): readonly string[] {
    const jobIds = new Set(this.errands.keys());
    for (const [jobId, pages] of [...this.refusedOpenPages.entries()]) {
      for (const page of [...pages]) {
        if (page.isClosed()) pages.delete(page);
      }
      if (pages.size === 0) {
        this.refusedOpenPages.delete(jobId);
      } else {
        jobIds.add(jobId);
      }
    }
    return [...jobIds];
  }

  onTabChange(listener: TabChangeListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emitTabChange(set: ErrandTabSet): void {
    const summary = this.summarizeSet(set);
    for (const listener of [...this.listeners]) listener(set.errandId, summary);
  }

  private summarizeSet(set: ErrandTabSet): ErrandTabSummary[] {
    return set.tabs
      .filter((tab) => !tab.page.isClosed())
      .map((tab) => {
        const rawUrl = typeof tab.page.url === 'function' ? tab.page.url() : 'about:blank';
        return {
          tabId: tab.tabId,
          url: sanitizeTabSummaryUrl(tab.page, rawUrl),
          openerTabId: tab.openerTabId,
          activeForAgent: tab.tabId === set.agentActiveTabId,
          activeForViewer: tab.tabId === set.viewerActiveTabId,
        };
      });
  }

  windowIdForErrand(errandId: string): number | undefined {
    return this.errands.get(errandId)?.windowId;
  }

  lastOpenedTabId(errandId: string): string | null {
    return this.errands.get(errandId)?.lastOpenedTabId ?? null;
  }

  tabsForErrand(errandId: string): readonly ErrandTabSummary[] {
    const set = this.errands.get(errandId);
    return set ? this.summarizeSet(set) : [];
  }

  allPagesForErrand(errandId: string): readonly Page[] {
    const pages: Page[] = [];
    const seen = new Set<Page>();
    const set = this.errands.get(errandId);
    if (set) {
      for (const tab of set.tabs) {
        if (!tab.page.isClosed() && !seen.has(tab.page)) {
          seen.add(tab.page);
          pages.push(tab.page);
        }
      }
    }
    const refused = this.refusedOpenPages.get(errandId);
    if (refused) {
      for (const page of [...refused]) {
        if (page.isClosed()) {
          refused.delete(page);
        } else if (!seen.has(page)) {
          seen.add(page);
          pages.push(page);
        }
      }
      if (refused.size === 0) this.refusedOpenPages.delete(errandId);
    }
    return pages;
  }

  pageForTab(errandId: string, tabId: string): Page | undefined {
    const set = this.errands.get(errandId);
    if (!set) return undefined;
    return set.tabs.find((tab) => tab.tabId === tabId && !tab.page.isClosed())?.page;
  }

  activeTabForAgent(errandId: string): Page | undefined {
    const set = this.errands.get(errandId);
    if (!set) return undefined;
    const found = set.tabs.find((tab) => tab.tabId === set.agentActiveTabId && !tab.page.isClosed());
    if (found) return found.page;
    return set.tabs.find((tab) => !tab.page.isClosed())?.page;
  }

  activeTabForViewer(errandId: string): Page | undefined {
    const set = this.errands.get(errandId);
    if (!set) return undefined;
    const found = set.tabs.find((tab) => tab.tabId === set.viewerActiveTabId && !tab.page.isClosed());
    if (found) return found.page;
    return set.tabs.find((tab) => !tab.page.isClosed())?.page;
  }

  selectAgentTab(errandId: string, tabId: string): Page | undefined {
    const set = this.errands.get(errandId);
    if (!set) return undefined;
    const target = set.tabs.find((tab) => tab.tabId === tabId && !tab.page.isClosed());
    if (!target) return undefined;
    set.agentActiveTabId = target.tabId;
    if (set.lastOpenedTabId === target.tabId) set.lastOpenedTabId = null;
    this.emitTabChange(set);
    return target.page;
  }

  selectViewerTab(errandId: string, tabId: string): Page | undefined {
    const set = this.errands.get(errandId);
    if (!set) return undefined;
    const target = set.tabs.find((tab) => tab.tabId === tabId && !tab.page.isClosed());
    if (!target) return undefined;
    set.viewerActiveTabId = target.tabId;
    this.emitTabChange(set);
    return target.page;
  }

  /** Returns the errand's existing live agent-active page without creating a window. */
  existingPageForJob(jobId: string): Page | undefined {
    const set = this.errands.get(jobId);
    if (!set) return undefined;
    const live = set.tabs.filter((tab) => !tab.page.isClosed());
    if (live.length === 0) {
      this.errands.delete(jobId);
      return undefined;
    }
    return this.activeTabForAgent(jobId);
  }

  async pageForJob(jobId: string): Promise<Page> {
    const prior = this.opening;
    let release!: () => void;
    this.opening = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prior;
    let resolvePendingTarget!: (targetId: string | undefined) => void;
    const pendingTarget = new Promise<string | undefined>((resolve) => {
      resolvePendingTarget = resolve;
    });
    this.pendingCreationTargetPromise = pendingTarget;
    let matchedPage: Page | undefined;
    try {
      if (this.detached) throw new Error('Errand tab manager is closed');
      const existing = this.existingPageForJob(jobId);
      if (existing) return existing;
      const page = await createBackgroundPage(this.connection, this.context, this.browserContextId, {
        onTargetCreated: (targetId) => {
          this.pendingCreationTarget = targetId;
          resolvePendingTarget(targetId);
        },
        onPageMatched: (candidate) => {
          matchedPage = candidate;
          this.pendingPages.add(candidate);
        },
      });
      matchedPage = page;
      this.pendingPages.add(page);
      if (this.detached) {
        await closePageBounded(page);
        throw new Error('Errand tab manager is closed');
      }
      const { targetId, windowId } = await resolvePageTargetAndWindow(this.connection, this.context, page);
      if (this.detached) {
        await closePageBounded(page);
        throw new Error('Errand tab manager is closed');
      }
      const tabId = `tab-${randomUUID().slice(0, 8)}`;
      const entry: ErrandTabInfo = {
        tabId,
        page,
        openerTabId: null,
        targetId,
        createdAt: new Date().toISOString(),
      };
      const set: ErrandTabSet = {
        errandId: jobId,
        tabs: [entry],
        agentActiveTabId: tabId,
        viewerActiveTabId: tabId,
        lastOpenedTabId: null,
        windowId,
      };
      this.errands.set(jobId, set);
      this.pageToErrand.set(page, { errandId: jobId, tabId });
      this.bindTabClose(set, entry);
      this.emitTabChange(set);
      return page;
    } finally {
      resolvePendingTarget(undefined);
      if (this.pendingCreationTargetPromise === pendingTarget) {
        this.pendingCreationTargetPromise = undefined;
      }
      this.pendingCreationTarget = undefined;
      if (matchedPage) this.pendingPages.delete(matchedPage);
      release();
    }
  }

  private untrackRefusedOpenPage(errandId: string, page: Page): void {
    const current = this.refusedOpenPages.get(errandId);
    if (!current) return;
    current.delete(page);
    if (current.size === 0) this.refusedOpenPages.delete(errandId);
  }

  private trackRefusedOpenPage(errandId: string, page: Page): void {
    if (this.detached || page.isClosed()) return;
    let set = this.refusedOpenPages.get(errandId);
    if (!set) {
      set = new Set();
      this.refusedOpenPages.set(errandId, set);
    }
    if (set.has(page)) return;
    set.add(page);
    if (typeof page.once === 'function') {
      page.once('close', () => {
        this.untrackRefusedOpenPage(errandId, page);
      });
    }
  }

  private async closeRefusedPopup(errandId: string, popup: Page): Promise<void> {
    this.trackRefusedOpenPage(errandId, popup);
    await closePageBounded(popup);
    if (popup.isClosed()) {
      this.untrackRefusedOpenPage(errandId, popup);
    } else {
      this.trackRefusedOpenPage(errandId, popup);
    }
  }

  /**
   * Attaches a popup page to its originating errand. Human viewers follow the popup immediately;
   * the agent stays on its current tab and sees `lastOpenedTabId` until it explicitly switches.
   */
  async attachPopup(
    errandId: string,
    popup: Page,
    openerTabId: string | null = null,
    knownTargetId?: string,
  ): Promise<
    { readonly attached: true; readonly tabId: string } | { readonly attached: false; readonly reason: string }
  > {
    if (this.detached) {
      await closePageBounded(popup);
      return { attached: false, reason: 'errand_not_found' };
    }
    const set = this.errands.get(errandId);
    if (!set) {
      await closePageBounded(popup);
      return { attached: false, reason: 'errand_not_found' };
    }
    if (this.pageToErrand.has(popup)) {
      const existing = this.pageToErrand.get(popup);
      return existing ? { attached: true, tabId: existing.tabId } : { attached: false, reason: 'already_tracked' };
    }
    const url = typeof popup.url === 'function' ? popup.url() : 'about:blank';
    if (!isAllowedPopupScheme(url)) {
      await this.closeRefusedPopup(errandId, popup);
      return { attached: false, reason: 'disallowed_scheme' };
    }
    const liveTabs = set.tabs.filter((tab) => !tab.page.isClosed());
    if (liveTabs.length >= MAX_TABS_PER_ERRAND) {
      await this.closeRefusedPopup(errandId, popup);
      return { attached: false, reason: 'max_tabs_reached' };
    }
    for (const tab of liveTabs) {
      const holdCheck = await checkTabSubmissionHold(tab.page);
      if (holdCheck !== 'clear') {
        await this.closeRefusedPopup(errandId, popup);
        return { attached: false, reason: holdCheck };
      }
    }

    const targetId = knownTargetId ?? (await resolvePageTargetAndWindow(this.connection, this.context, popup)).targetId;
    for (const tab of [...set.tabs]) {
      if (tab.page.isClosed()) continue;
      const holdCheck = await checkTabSubmissionHold(tab.page);
      if (holdCheck !== 'clear') {
        await this.closeRefusedPopup(errandId, popup);
        return { attached: false, reason: holdCheck };
      }
    }
    // Revalidate all invariants synchronously right before registration so no hold or teardown can interleave.
    if (this.detached || this.errands.get(errandId) !== set) {
      await this.closeRefusedPopup(errandId, popup);
      return { attached: false, reason: 'errand_not_found' };
    }
    if (popup.isClosed()) {
      return { attached: false, reason: 'popup_closed' };
    }
    if (this.pageToErrand.has(popup)) {
      return { attached: false, reason: 'already_tracked' };
    }
    const urlAfterAwait = typeof popup.url === 'function' ? popup.url() : 'about:blank';
    if (!isAllowedPopupScheme(urlAfterAwait)) {
      await this.closeRefusedPopup(errandId, popup);
      return { attached: false, reason: 'disallowed_scheme' };
    }
    const liveTabsAfterAwait = set.tabs.filter((tab) => !tab.page.isClosed());
    if (liveTabsAfterAwait.length >= MAX_TABS_PER_ERRAND) {
      await this.closeRefusedPopup(errandId, popup);
      return { attached: false, reason: 'max_tabs_reached' };
    }
    if (liveTabsAfterAwait.some((tab) => hasLeanSubmissionHoldSync(tab.page))) {
      await this.closeRefusedPopup(errandId, popup);
      return { attached: false, reason: 'submission_hold_active' };
    }

    const tabId = `tab-${randomUUID().slice(0, 8)}`;
    const entry: ErrandTabInfo = {
      tabId,
      page: popup,
      openerTabId,
      targetId,
      createdAt: new Date().toISOString(),
    };
    set.tabs.push(entry);
    set.viewerActiveTabId = tabId;
    set.lastOpenedTabId = tabId;
    this.pageToErrand.set(popup, { errandId, tabId });
    this.bindTabClose(set, entry);
    this.emitTabChange(set);
    return { attached: true, tabId };
  }

  private isTrackedOrPendingPage(page: Page): boolean {
    return this.detached || page.isClosed() || this.pageToErrand.has(page) || this.pendingPages.has(page);
  }

  private async handleUnrequestedPage(page: Page): Promise<void> {
    if (this.isTrackedOrPendingPage(page)) return;
    await Promise.resolve();
    if (this.isTrackedOrPendingPage(page)) return;

    let openerPage: Page | null = null;
    try {
      if (typeof page.opener === 'function') openerPage = await page.opener();
      // eslint-disable-next-line no-catch-all/no-catch-all -- Opener lookup can fail on detached popup targets.
    } catch {
      openerPage = null;
    }
    if (this.isTrackedOrPendingPage(page)) return;

    if (openerPage) {
      const owner = this.pageToErrand.get(openerPage);
      if (owner) {
        if (this.pageForTab(owner.errandId, owner.tabId) !== openerPage) {
          await closePageBounded(page);
          return;
        }
        await this.attachPopup(owner.errandId, page, owner.tabId);
        return;
      }
    }

    // Fallback for target="_blank" rel="noopener" popups: attribute strictly by unique Chrome windowId.
    const { targetId, windowId } = await resolvePageTargetAndWindow(this.connection, this.context, page);
    if (this.isTrackedOrPendingPage(page)) return;
    if (targetId !== undefined && targetId === this.pendingCreationTarget) return;
    const pendingTargetPromise = this.pendingCreationTargetPromise;
    if (pendingTargetPromise) {
      const createdTarget = await pendingTargetPromise;
      if (this.isTrackedOrPendingPage(page)) return;
      if (targetId !== undefined && createdTarget !== undefined && targetId === createdTarget) return;
    }

    if (windowId !== undefined) {
      const matches = [...this.errands.values()].filter((set) => set.windowId === windowId);
      if (matches.length === 1 && matches[0]) {
        await this.attachPopup(matches[0].errandId, page, matches[0].agentActiveTabId, targetId);
        return;
      }
    }

    // Ambiguous opener-less popup across concurrent errands: close fail-closed.
    if (this.errands.size > 0 && !this.isTrackedOrPendingPage(page)) {
      await page.close().catch(() => undefined);
    }
  }

  private bindTabClose(set: ErrandTabSet, entry: ErrandTabInfo): void {
    entry.page.once('close', () => {
      const index = set.tabs.indexOf(entry);
      if (index !== -1) set.tabs.splice(index, 1);
      const remaining = set.tabs.filter((tab) => !tab.page.isClosed());
      if (remaining.length === 0) {
        if (this.errands.get(set.errandId) === set) this.errands.delete(set.errandId);
      } else {
        const restoreTarget =
          (entry.openerTabId ? remaining.find((tab) => tab.tabId === entry.openerTabId) : undefined) ??
          remaining.at(-1)!;
        if (set.viewerActiveTabId === entry.tabId) set.viewerActiveTabId = restoreTarget.tabId;
        if (set.agentActiveTabId === entry.tabId) set.agentActiveTabId = restoreTarget.tabId;
        if (set.lastOpenedTabId === entry.tabId) set.lastOpenedTabId = null;
      }
      this.emitTabChange(set);
    });
  }

  async closeTab(errandId: string, tabId: string): Promise<boolean> {
    const set = this.errands.get(errandId);
    if (!set) return false;
    const entry = set.tabs.find((tab) => tab.tabId === tabId);
    if (!entry) return false;
    await closePageBounded(entry.page);
    return true;
  }

  async closeJob(jobId: string): Promise<void> {
    await this.opening;
    const set = this.errands.get(jobId);
    this.errands.delete(jobId);
    const refused = this.refusedOpenPages.get(jobId);
    const refusedSnapshot = refused ? [...refused] : [];
    const pages: Page[] = [];
    if (set) {
      pages.push(...set.tabs.map((tab) => tab.page));
      set.tabs.length = 0;
    }
    for (const page of refusedSnapshot) {
      if (!page.isClosed()) pages.push(page);
    }
    if (pages.length > 0) {
      await Promise.all(pages.map((page) => closePageBounded(page)));
    }
    for (const page of refusedSnapshot) {
      if (page.isClosed()) this.untrackRefusedOpenPage(jobId, page);
    }
  }

  async close(): Promise<void> {
    this.detached = true;
    if (typeof this.context?.off === 'function') {
      this.context.off('page', this.onContextPage);
    }
    await this.opening;
    const jobIds = new Set([...this.errands.keys(), ...this.refusedOpenPages.keys()]);
    await Promise.all([...jobIds].map((jobId) => this.closeJob(jobId)));
  }
}

export async function closePageBounded(page: Page): Promise<void> {
  let timeout: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      page.close().catch(() => undefined),
      new Promise<void>((resolve) => {
        timeout = setTimeout(resolve, PAGE_CLOSE_TIMEOUT_MS);
        timeout.unref();
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
  if (page.isClosed()) await releaseBrowserUploads(page);
}

/** Backwards-clean alias while legacy callers migrate onto ErrandTabManager. */
export const JobWindows = ErrandTabManager;
export type JobWindows = ErrandTabManager;
