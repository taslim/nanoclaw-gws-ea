import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ChildProcess } from 'node:child_process';

import type { Page } from 'playwright-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as chrome from './chrome.js';
import * as connection from './connection.js';
import { browserPaths, ensureBrowserPaths } from './paths.js';
import { BrowserRuntime } from './runtime.js';

let root: string;
let file: string;
let runtime: BrowserRuntime;
let keptJobs: Set<string>;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'browser-runtime-unit-'));
  file = path.join(root, 'browser');
  await ensureBrowserPaths(browserPaths(file));
  keptJobs = new Set(['job-1']);
  runtime = new BrowserRuntime(file, undefined, process.execPath, async (jobId) => keptJobs.has(jobId));
});

afterEach(async () => {
  await runtime.stop();
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

function setupOwnedChrome() {
  const browsers: EventEmitter[] = [];
  const spawn = vi.spyOn(chrome, 'spawnChrome').mockImplementation(async () => {
    const child = Object.assign(new EventEmitter(), {
      pid: 22334 + browsers.length,
      exitCode: null as number | null,
      signalCode: null,
    });
    return { child: child as ChildProcess, debuggerPort: 45679 };
  });
  vi.spyOn(chrome, 'retireChromeProfile').mockResolvedValue();
  vi.spyOn(chrome, 'stopChrome').mockResolvedValue();
  vi.spyOn(connection, 'connectChrome').mockImplementation(async (owned) => {
    const events = new EventEmitter();
    browsers.push(events);
    let connected = true;
    const close = vi.fn(async () => {
      connected = false;
      owned.child.emit('exit', 0, null);
      events.emit('disconnected');
    });
    return {
      child: owned.child,
      debuggerPort: owned.debuggerPort,
      browser: Object.assign(events, { isConnected: () => connected, version: () => 'fixture' }),
      close,
    } as unknown as connection.ChromeConnection;
  });
  vi.spyOn(connection, 'verifyChromePolicy').mockResolvedValue();
  const createPage = vi.spyOn(connection, 'createBackgroundPage').mockImplementation(async () => {
    const pageEvents = new EventEmitter();
    let closed = false;
    return Object.assign(pageEvents, {
      isClosed: () => closed,
      async close() {
        closed = true;
        pageEvents.emit('close');
      },
    }) as unknown as Page;
  });
  return { browsers, spawn, createPage };
}

describe('BrowserRuntime page lookup and stop disconnect notifications', () => {
  it('existingPageForJob returns undefined without launching Chrome or creating a page', async () => {
    const { spawn, createPage } = setupOwnedChrome();
    expect(runtime.existingPageForJob('job-1')).toBeUndefined();
    expect(spawn).not.toHaveBeenCalled();
    expect(createPage).not.toHaveBeenCalled();

    const page = await runtime.pageForJob('job-1');
    // One launch probe + one job page.
    expect(createPage).toHaveBeenCalledTimes(2);
    expect(runtime.existingPageForJob('job-1')).toBe(page);
    expect(runtime.existingPageForJob('job-2')).toBeUndefined();
    expect(createPage).toHaveBeenCalledTimes(2);

    await runtime.closeJob('job-1');
    expect(runtime.existingPageForJob('job-1')).toBeUndefined();
    expect(createPage).toHaveBeenCalledTimes(2);
  });

  it('emits disconnect listeners once when stopping an attached Chrome and stays silent when already disconnected', async () => {
    const { browsers } = setupOwnedChrome();
    const disconnected = vi.fn();
    runtime.onDisconnected(disconnected);

    // Stopping before Chrome ever launched emits nothing.
    await runtime.stop();
    expect(disconnected).not.toHaveBeenCalled();

    // Launching and then calling stop() emits disconnect listeners exactly once.
    await runtime.connection();
    await runtime.stop();
    expect(disconnected).toHaveBeenCalledOnce();
    expect(runtime.existingPageForJob('any')).toBeUndefined();

    // A second stop() does not emit again.
    await runtime.stop();
    expect(disconnected).toHaveBeenCalledOnce();

    // An unexpected disconnect emits once, and a follow-up stop() does not emit a second time.
    await runtime.connection();
    browsers.at(-1)?.emit('disconnected');
    expect(disconnected).toHaveBeenCalledTimes(2);
    await runtime.stop();
    expect(disconnected).toHaveBeenCalledTimes(2);
  });
});
