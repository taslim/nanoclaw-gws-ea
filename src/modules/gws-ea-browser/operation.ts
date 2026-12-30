import type { Page } from 'playwright-core';

export type BrowserOperationStop = 'timeout' | 'interrupted' | 'takeover_yield';

/** Its owner keeps the job lock until `finish` settles: an aborted run's SDK work may still be in flight. */
export class BrowserOperation {
  private readonly controller = new AbortController();
  private readonly timer: NodeJS.Timeout;
  private readonly aborted: Promise<{ stopped: BrowserOperationStop }>;
  private execution: Promise<unknown> | undefined;
  private page: Page | undefined;
  private closing: Promise<void> | undefined;
  private yielded = false;
  private readonly onAbort = (): void => this.cancelAndClose('interrupted');
  readonly signal: AbortSignal = this.controller.signal;

  constructor(
    readonly deadline: number,
    private readonly closeOwnedPage?: () => Promise<void>,
    private readonly parentSignal?: AbortSignal,
  ) {
    this.aborted = new Promise((resolve) => {
      this.signal.addEventListener('abort', () => resolve({ stopped: this.signal.reason as BrowserOperationStop }), {
        once: true,
      });
    });
    this.timer = setTimeout(() => this.cancelAndClose('timeout'), this.remaining());
    this.timer.unref();
    parentSignal?.addEventListener('abort', this.onAbort, { once: true });
    if (parentSignal?.aborted) this.onAbort();
  }

  remaining = (): number => Math.max(0, this.deadline - Date.now());

  assertActive = (): void => {
    if (this.signal.aborted || !this.remaining()) throw new Error('Browser operation is no longer active');
  };

  /** True until a page is owned: its Chrome is not known yet. */
  lostBrowser(): boolean {
    return !this.page?.context().browser()?.isConnected();
  }

  ownPage(page: Page): void {
    this.page = page;
    if (this.signal.aborted && !this.yielded)
      this.closing = Promise.all([this.closing, page.close().catch(() => undefined)]).then(() => undefined);
  }

  /** Soft-yields in-flight agent work for principal takeover without closing the live tab(s). */
  yieldForTakeover(): void {
    if (this.signal.aborted) return;
    this.yielded = true;
    this.controller.abort('takeover_yield');
    const livePage = this.page;
    if (livePage && !livePage.isClosed()) {
      this.closing = livePage
        .context()
        .newCDPSession(livePage)
        .then(async (session) => {
          try {
            await session.send('Page.stopLoading').catch(() => undefined);
          } finally {
            await session.detach().catch(() => undefined);
          }
        })
        .catch(() => undefined);
    }
  }

  /** Hard-aborts the operation and closes the owned page. */
  cancelAndClose(reason: Exclude<BrowserOperationStop, 'takeover_yield'> = 'interrupted'): void {
    if (this.signal.aborted) return;
    this.controller.abort(reason);
    this.closing = this.closePage();
  }

  abort(reason: BrowserOperationStop): void {
    if (reason === 'takeover_yield') {
      this.yieldForTakeover();
      return;
    }
    this.cancelAndClose(reason);
  }

  private async closePage(): Promise<void> {
    if (this.closeOwnedPage) await this.closeOwnedPage().catch(() => undefined);
    else await this.page?.close().catch(() => undefined);
  }

  async run<T>(execute: () => Promise<T>): Promise<{ value: T } | { stopped: BrowserOperationStop }> {
    if (!this.remaining()) this.abort('timeout');
    if (this.signal.aborted) return this.aborted;
    const execution = Promise.resolve().then(execute);
    this.execution = execution;
    return Promise.race([execution.then((value) => ({ value })), this.aborted]);
  }

  async closeAbortedPage(): Promise<void> {
    await this.closing;
  }

  async finish(): Promise<void> {
    clearTimeout(this.timer);
    this.parentSignal?.removeEventListener('abort', this.onAbort);
    if (this.signal.aborted) await this.execution?.catch(() => undefined);
    await this.closing;
  }
}
