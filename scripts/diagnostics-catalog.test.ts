import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { buildCatalog } from './diagnostics-catalog.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function release(files: Readonly<Record<string, string>>): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'diagnostics-catalog-'));
  roots.push(root);
  for (const [file, source] of Object.entries({ 'container/agent-runner/src/mcp-tools/index.ts': '', ...files })) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), source);
  }
  return root;
}

describe('the diagnostics catalog', () => {
  it('lists fixed log texts, and neither interpolated ones nor those only a test holds', async () => {
    const catalog = await buildCatalog(
      await release({
        'src/a.ts':
          "log.error('The poll failed', { err });\n" +
          'log.warn(`Mail from ${sender} waits`);\n' +
          "options.log.warn(late ? 'It is late' : 'It is ' + 'early');\n" +
          "log.info('Started');\n" +
          "const sweep = retriedWork('The sweep failed');\n",
        'src/a.test.ts': "log.error('Only a test says this');\n",
      }),
    );
    expect(catalog.texts).toEqual(['It is early', 'It is late', 'The poll failed', 'The sweep failed']);
  });

  it('lists codes of two or more words, never a single word', async () => {
    const catalog = await buildCatalog(
      await release({ 'src/a.ts': "refuse('not_actionable'); refuse('invalid-args'); const meal = 'dinner';\n" }),
    );
    expect(catalog.codes).toEqual(['invalid-args', 'not_actionable']);
  });

  it("lists the host's own error classes and the runner's tools", async () => {
    const catalog = await buildCatalog(
      await release({
        'src/a.ts': 'class Refusal extends Error {}\nclass Stop extends Refusal {}\nclass Planner extends Base {}\n',
        'container/agent-runner/src/mcp-tools/mail.ts':
          "export const tool = { name: 'email_send', description: 'Sends mail' };\nconst server = { name: 'nanoclaw' };\n",
      }),
    );
    expect(catalog.errorClasses).toEqual(['Refusal', 'Stop']);
    expect(catalog.tools).toEqual(['email_send']);
  });
});
