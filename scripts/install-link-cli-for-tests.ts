/**
 * Installs the pinned Link CLI the way `gws-ea connectors install link` does, into a directory the real-CLI tests
 * read from GWS_EA_LINK_CLI_TEST_INSTALL.
 *
 * Usage: node --import tsx scripts/install-link-cli-for-tests.ts <empty or absent directory>
 */
import { mkdir, mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { installPinnedLinkPackage, pinnedLinkTransport } from '../src/gws-ea/catalog-connector.js';
import { recordHostCliReceipt } from '../src/modules/gws-ea-connections/host-cli-receipt.js';

const [target] = process.argv.slice(2);
if (!target) throw new Error('Usage: install-link-cli-for-tests.ts <directory>');

await mkdir(target, { recursive: true, mode: 0o700 });
if ((await readdir(target)).length > 0) throw new Error(`${target} is not empty`);
// The receipt names the entry file by its canonical path, which the host compares against.
const directory = await realpath(target);
const home = await mkdtemp(path.join(os.tmpdir(), 'link-cli-install-home-'));
try {
  await installPinnedLinkPackage({ directory, home });
} finally {
  await rm(home, { recursive: true, force: true });
}
await recordHostCliReceipt(directory, pinnedLinkTransport());
process.stdout.write(`${directory}\n`);
