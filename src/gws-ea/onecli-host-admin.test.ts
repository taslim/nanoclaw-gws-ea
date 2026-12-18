import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, expect, it, vi } from 'vitest';

import * as env from '../env.js';
import { hostOnecliAdmin } from '../modules/gws-ea-google/gateway-grants.js';
import { sealedGatewayAdmin } from '../modules/gws-ea-sealed-gateway/gateway.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it.each([
  ['Google grants', hostOnecliAdmin],
  ['sealed agents', () => sealedGatewayAdmin('browser')],
] as const)('resolves each host OneCLI setting independently for %s', async (_label, admin) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'onecli-host-admin-'));
  try {
    const stored = {
      ONECLI_URL: 'http://127.0.0.1:30301',
      ONECLI_GATEWAY_URL: 'http://127.0.0.1:30302',
      ONECLI_API_KEY: 'file-test-key',
    };
    await writeFile(
      path.join(root, '.env'),
      Object.entries(stored)
        .map(([key, value]) => `${key}=${value}`)
        .join('\n'),
    );
    const read = env.readEnvFile;
    vi.spyOn(env, 'readEnvFile').mockImplementation((keys) => read(keys, root));
    for (const key of Object.keys(stored)) vi.stubEnv(key, undefined);
    const requests: string[] = [];
    vi.stubGlobal('fetch', async (input: URL, init: RequestInit) => {
      requests.push(`${input.href} ${new Headers(init.headers).get('authorization')}`);
      return Response.json(init.method === 'POST' ? { invalidated: true } : []);
    });

    await admin().listAgents();
    await admin().invalidateGatewayCache();
    vi.stubEnv('ONECLI_URL', 'http://127.0.0.1:30303');
    vi.stubEnv('ONECLI_API_KEY', 'process-test-key');
    await admin().invalidateGatewayCache();
    vi.stubEnv('ONECLI_GATEWAY_URL', 'http://127.0.0.1:30304');
    await admin().listAgents();
    await admin().invalidateGatewayCache();
    expect(requests).toEqual([
      'http://127.0.0.1:30301/v1/agents Bearer file-test-key',
      'http://127.0.0.1:30302/v1/cache/invalidate Bearer file-test-key',
      'http://127.0.0.1:30302/v1/cache/invalidate Bearer process-test-key',
      'http://127.0.0.1:30303/v1/agents Bearer process-test-key',
      'http://127.0.0.1:30304/v1/cache/invalidate Bearer process-test-key',
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
