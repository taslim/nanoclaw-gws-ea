import { tmpdir } from 'node:os';
import path from 'node:path';
import { vi, type Mock } from 'vitest';

/** One root per test process, so purchase suites running side by side never share state. */
export const purchaseTestRoot = path.join(tmpdir(), `nanoclaw-browser-pay-${process.pid}`);

export async function mockedConfig(): Promise<typeof import('../../../config.js')> {
  return {
    ...(await vi.importActual<typeof import('../../../config.js')>('../../../config.js')),
    DATA_DIR: purchaseTestRoot,
    GROUPS_DIR: `${purchaseTestRoot}/groups`,
  };
}

export function mockedContainerRunner(): Record<string, Mock> {
  return {
    getContainerStartedAtMs: vi.fn(() => Date.now()),
    isContainerRunning: vi.fn(() => false),
    killContainer: vi.fn(),
    registerSessionAdmissionPolicy: vi.fn(),
    setAutoGroupImageRefresh: vi.fn(),
    wakeContainer: vi.fn(async () => true),
  };
}
