import type { Page } from 'playwright-core';

import { createBackgroundPage, type ChromeConnection } from './connection.js';
import { releaseBrowserUploads } from './files.js';

const PAGE_CLOSE_TIMEOUT_MS = 5_000;

/** One working page per job; target creation is serialized so simultaneous jobs cannot share a page event. */
export class JobWindows {
  private readonly pages = new Map<string, Page>();
  private opening: Promise<void> = Promise.resolve();

  constructor(private readonly connection: ChromeConnection) {}

  get size(): number {
    return this.pages.size;
  }

  jobs(): readonly string[] {
    return [...this.pages.keys()];
  }

  /** Returns the job's live page if one already exists; never creates a new background window. */
  existingPageForJob(jobId: string): Page | undefined {
    const existing = this.pages.get(jobId);
    if (!existing) return undefined;
    if (existing.isClosed()) {
      this.pages.delete(jobId);
      return undefined;
    }
    return existing;
  }

  async pageForJob(jobId: string): Promise<Page> {
    const prior = this.opening;
    let release!: () => void;
    this.opening = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prior;
    try {
      const existing = this.existingPageForJob(jobId);
      if (existing) return existing;
      const page = await createBackgroundPage(this.connection);
      this.pages.set(jobId, page);
      page.once('close', () => {
        if (this.pages.get(jobId) === page) this.pages.delete(jobId);
      });
      return page;
    } finally {
      release();
    }
  }

  async closeJob(jobId: string): Promise<void> {
    await this.opening;
    const existing = this.pages.get(jobId);
    this.pages.delete(jobId);
    if (!existing) return;
    let timeout: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        existing.close().catch(() => undefined),
        new Promise<void>((resolve) => {
          timeout = setTimeout(resolve, PAGE_CLOSE_TIMEOUT_MS);
          timeout.unref();
        }),
      ]);
    } finally {
      if (timeout) clearTimeout(timeout);
    }
    // A timed-out close can still be using selected files; its close hook releases them later.
    if (existing.isClosed()) await releaseBrowserUploads(existing);
  }

  async close(): Promise<void> {
    await this.opening;
    for (const jobId of [...this.pages.keys()]) await this.closeJob(jobId);
  }
}
