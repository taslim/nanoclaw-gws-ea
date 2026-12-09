import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { deriveGcpClaims } from '../../gws-ea/gcp-identity.js';
import * as registryMod from '../../gws-ea/registry.js';
import * as cloudflareMod from '../../gws-ea/web-cloudflare.js';
import { writeWebOperatorConfig } from '../../gws-ea/web-cloudflare.js';
import * as policyMod from '../gws-ea-web/policy.js';
import { blocksManagedLogins } from './management-url-policy.js';

const INSTANCE = '3f2a9c1e-5b7d-4e8f-9a0b-1c2d3e4f5a6b';
let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'browser-management-policy-'));
  vi.stubEnv('GWS_EA_CONFIG_ROOT', root);
  vi.stubEnv('GWS_EA_WEB_POLICY_FILE', join(root, 'web-policy.json'));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

async function ownPolicy(enabled = true): Promise<void> {
  await operatorClaims();
  await writeFile(
    join(root, 'web-policy.json'),
    JSON.stringify({
      schemaVersion: 1,
      enabled,
      hostname: 'aya.example.com',
      listenPort: 41234,
      accessIssuer: 'https://team.cloudflareaccess.com',
      accessAud: 'aud',
      cloudflare: { accountId: 'account', applicationId: 'app', operatorConfigFile: join(root, 'web', 'config.json') },
    }),
    { mode: 0o600 },
  );
}

async function operatorClaims(hostname?: string): Promise<void> {
  await mkdir(join(root, 'web'), { recursive: true, mode: 0o700 });
  await writeWebOperatorConfig(join(root, 'web', 'config.json'), {
    schemaVersion: 1,
    accountId: 'account',
    zoneId: 'zone',
    zoneApex: 'example.com',
    teamName: 'team',
    credentialFile: join(root, 'web', 'management-token'),
    cloudflaredPath: '/usr/local/bin/cloudflared',
    dns: {},
    assistants: hostname ? { [INSTANCE]: { enabled: false, claim: { hostname, listen_port: 41237 } } } : {},
  });
}

async function claim(hostname: string): Promise<void> {
  await writeFile(
    join(root, 'instances.json'),
    JSON.stringify({
      schema_version: 3,
      instances: {
        [INSTANCE]: {
          instance_id: INSTANCE,
          release_track: 'test',
          source_remote: 'https://github.com/example/nanoclaw',
          deployed_commit: 'a'.repeat(40),
          allocated_ports: { onecli_app: 41235, onecli_gateway: 41236 },
          exclusive_resource_claims: {
            ...deriveGcpClaims(INSTANCE),
            gcp_account: 'operator@example.com',
            workspace_email: 'juno@example.com',
            onecli_project: 'juno',
            web: { hostname, listen_port: 41237 },
          },
        },
      },
    }),
    { mode: 0o600 },
  );
}

it('enforces a fail-closed assistant allowlist and blocks Cloudflare Access issuers while allowing public routes and external hosts', async () => {
  await ownPolicy(false);
  for (const route of [
    '/',
    '//',
    '/./',
    '/browser',
    '/browser/takeover-1',
    '//browser',
    '/%62rowser',
    '/foo/../browser',
    '/artifacts/../browser',
    '/artifacts/%2e%2e/browser',
    '/artifacts/%252e%252e/browser',
    '/artifacts/foo%5c..%5cbrowser',
    '/logins',
    '/logins?view=detail',
    '/logins/item/id/reveal',
    '/LOGINS/item/id',
    '/%6cogins',
    '/%256cogins%252fitem/id',
    '/%2flogins/item/id',
    '/logins%2fitem/id',
    '/logins%5citem/id',
    '/logins%3fview=detail',
    '/other%2f..%2flogins',
    '/logins%2f..%2fartifacts/id',
    '/connections',
    '/connections/tool-label',
    '/connections/app/abc/tools',
    '/connections/held/appr-1',
    '/CONNECTIONS/tool-label',
    '/%63onnections/tool-label',
    '/%2563onnections%252ftool-label',
    '/other%2f..%2fconnections/tool-label',
    '/connections%5capp%5cabc%5ctools',
    '/loginsx',
    '/connectionsx',
    '/public',
    '/public/logins',
    '/public/connections',
    '/worker.js',
    '/%61rtifacts/id',
    '/artifacts',
    '/artifacts/id',
    '/artifacts/share/id',
    '/artifacts/public',
    '/artifacts/public/',
    '/artifacts/public/../id',
    '/artifacts/public/%2e%2e/id',
    '/oauth-client',
  ])
    expect(await blocksManagedLogins(`https://AYA.EXAMPLE.COM.${route}`), route).toBe(true);
  for (const route of [
    '/artifacts/public/id',
    '/artifacts/public/id/frame/hash',
    '/artifacts/public/id?next=/logins',
    '/artifacts/public/id?next=/connections',
    '/artifacts/public/id?next=/browser',
    '/oauth-client/app-1',
  ])
    expect(await blocksManagedLogins(`https://aya.example.com${route}`), route).toBe(false);
  expect(await blocksManagedLogins('https://team.cloudflareaccess.com/cdn-cgi/access/login')).toBe(true);
  expect(await blocksManagedLogins('https://other-team.cloudflareaccess.com/')).toBe(true);
  expect(await blocksManagedLogins('https://example.com/')).toBe(false);
  expect(await blocksManagedLogins('https://example.com/browser')).toBe(false);
  expect(await blocksManagedLogins('https://example.com/browser/123')).toBe(false);
  expect(await blocksManagedLogins('https://shop.example/logins/item/id')).toBe(false);
  expect(await blocksManagedLogins('https://shop.example/connections/app/abc/tools')).toBe(false);
  expect(await blocksManagedLogins('https://aya.example.com.evil.example/logins')).toBe(false);
  expect(await blocksManagedLogins('https://aya.example.com.evil.example/connections')).toBe(false);
  expect(await blocksManagedLogins('https://aya.example.com.evil.example/browser')).toBe(false);
});

it('bounds normalization of deeply nested encodings without blocking another public host', async () => {
  await ownPolicy();
  const route = `/%${'25'.repeat(32_768)}6cogins`;
  const nestedArtifactEscape = `/artifacts/%${'25'.repeat(32_768)}2e%2e/browser`;
  const started = performance.now();
  expect(await blocksManagedLogins(`https://aya.example.com${route}`)).toBe(true);
  expect(await blocksManagedLogins(`https://aya.example.com${nestedArtifactEscape}`)).toBe(true);
  expect(await blocksManagedLogins(`https://shop.example${route}`)).toBe(false);
  expect(performance.now() - started).toBeLessThan(1_000);
});

it('keeps public browsing available after uninstall leaves a disabled policy and removes operator metadata', async () => {
  await ownPolicy(false);
  await rm(join(root, 'web', 'config.json'));
  await claim('juno.example.com');
  expect(await blocksManagedLogins('https://shop.example/logins')).toBe(false);
  expect(await blocksManagedLogins('https://aya.example.com/logins')).toBe(true);
  expect(await blocksManagedLogins('https://juno.example.com/logins')).toBe(true);
});

it('reads all assistants retained hostname claims anew for every candidate request', async () => {
  expect(await blocksManagedLogins('https://juno.example.com/logins')).toBe(false);
  await claim('juno.example.com');
  expect(await blocksManagedLogins('https://juno.example.com/logins')).toBe(true);
  expect(await blocksManagedLogins('https://juno.example.com/artifacts/public/id')).toBe(false);
  expect(await blocksManagedLogins('https://juno.example.com/artifacts/id')).toBe(true);
  await claim('sage.example.com');
  expect(await blocksManagedLogins('https://sage.example.com/logins')).toBe(true);
  expect(await blocksManagedLogins('https://juno.example.com/logins')).toBe(false);
});

it('protects retained operator hostname claims even when the machine registry has not recorded them', async () => {
  await ownPolicy();
  await operatorClaims('sage.example.com');
  expect(await blocksManagedLogins('https://sage.example.com/logins/item/id/reveal')).toBe(true);
  expect(await blocksManagedLogins('https://sage.example.com/artifacts/public/id')).toBe(false);
  expect(await blocksManagedLogins('https://sage.example.com/artifacts/share/id')).toBe(true);
  await operatorClaims('juno.example.com');
  expect(await blocksManagedLogins('https://juno.example.com/logins')).toBe(true);
  expect(await blocksManagedLogins('https://sage.example.com/logins')).toBe(false);
});

it('fails sensitive paths and last-known assistant hostnames closed without bricking public sites when authority is unreadable', async () => {
  await ownPolicy();
  await writeFile(join(root, 'instances.json'), '{', { mode: 0o600 });
  for (const sensitive of [
    '/',
    '/logins',
    '/connections',
    '/browser',
    '/browser/takeover-1',
    '//browser',
    '/%62rowser',
    '/foo/../browser',
  ])
    expect(await blocksManagedLogins(`https://unrelated.example${sensitive}`), sensitive).toBe(true);
  expect(await blocksManagedLogins('https://unrelated.example/public')).toBe(false);
  expect(await blocksManagedLogins('https://shop.example/checkout')).toBe(false);
  expect(await blocksManagedLogins('https://aya.example.com/artifacts/public/id')).toBe(false);
  expect(await blocksManagedLogins('https://aya.example.com/artifacts/id')).toBe(true);
  expect(await blocksManagedLogins('https://aya.example.com/oauth-client/app-1')).toBe(false);
  expect(await blocksManagedLogins('https://aya.example.com/private-route')).toBe(true);

  await rm(join(root, 'instances.json'));
  await writeFile(join(root, 'web-policy.json'), '{', { mode: 0o600 });
  expect(await blocksManagedLogins('https://unrelated.example/logins')).toBe(true);
  expect(await blocksManagedLogins('https://unrelated.example/browser/takeover-1')).toBe(true);
  expect(await blocksManagedLogins('https://unrelated.example/')).toBe(true);
  expect(await blocksManagedLogins('https://unrelated.example/public')).toBe(false);
  expect(await blocksManagedLogins('https://shop.example/products/item')).toBe(false);
  expect(await blocksManagedLogins('https://aya.example.com/private-route')).toBe(true);
  expect(await blocksManagedLogins('https://aya.example.com/artifacts/public/id')).toBe(false);
  expect(await blocksManagedLogins('https://aya.example.com/artifacts/id')).toBe(true);
  expect(await blocksManagedLogins('https://team.cloudflareaccess.com/cdn-cgi/access/login')).toBe(true);

  await ownPolicy();
  await writeFile(join(root, 'web', 'config.json'), '{', { mode: 0o600 });
  expect(await blocksManagedLogins('https://unrelated.example/logins')).toBe(true);
  expect(await blocksManagedLogins('https://unrelated.example/public')).toBe(false);
  await rm(join(root, 'web', 'config.json'));
  expect(await blocksManagedLogins('https://unrelated.example/logins')).toBe(true);
  expect(await blocksManagedLogins('https://unrelated.example/public')).toBe(false);
});

it('blocks private and named-share artifact routes on cold degraded lookups while allowing public artifacts', async () => {
  const coldRoot = join(root, 'cold-degraded');
  await mkdir(coldRoot, { recursive: true, mode: 0o700 });
  await writeFile(join(coldRoot, 'web-policy.json'), '{', { mode: 0o600 });
  await writeFile(join(coldRoot, 'instances.json'), '{', { mode: 0o600 });
  vi.stubEnv('GWS_EA_CONFIG_ROOT', coldRoot);
  vi.stubEnv('GWS_EA_WEB_POLICY_FILE', join(coldRoot, 'web-policy.json'));

  for (const blocked of [
    '/artifacts',
    '/artifacts/private-uuid',
    '/artifacts/share/shared-uuid',
    '/ARTIFACTS/private-uuid',
    '/%61rtifacts/private-uuid',
    '/artifacts/public/../private-uuid',
    '/artifacts/public/%2e%2e/private-uuid',
  ]) {
    expect(await blocksManagedLogins(`https://cold-other-assistant.example${blocked}`), blocked).toBe(true);
  }
  expect(await blocksManagedLogins('https://cold-other-assistant.example/artifacts/public/share-1')).toBe(false);
  expect(await blocksManagedLogins('https://cold-other-assistant.example/artifacts/public/share-1/frame/abc')).toBe(
    false,
  );
  expect(await blocksManagedLogins('https://shop.example/checkout')).toBe(false);
});

it('stat-caches resolved hostnames across repeated subresource checks and invalidates on file change', async () => {
  await ownPolicy();
  await claim('juno.example.com');
  const readPolicySpy = vi.spyOn(policyMod, 'readWebPolicy');
  const readRegistrySpy = vi.spyOn(registryMod, 'readRegistry');
  const readOperatorSpy = vi.spyOn(cloudflareMod, 'readWebOperatorConfig');
  try {
    for (const url of [
      'https://aya.example.com/logins',
      'https://aya.example.com/browser/takeover-1',
      'https://aya.example.com/artifacts/public/a1',
      'https://aya.example.com/oauth-client/app-1',
      'https://juno.example.com/logins',
      'https://juno.example.com/',
      'https://shop.example/assets/app.js',
      'https://shop.example/assets/logo.png',
      'https://example.com/browser',
    ])
      await blocksManagedLogins(url);

    expect(readPolicySpy).toHaveBeenCalledTimes(1);
    expect(readRegistrySpy).toHaveBeenCalledTimes(1);
    expect(readOperatorSpy).toHaveBeenCalledTimes(1);

    await claim('sage.example.com');
    expect(await blocksManagedLogins('https://sage.example.com/browser')).toBe(true);
    expect(await blocksManagedLogins('https://juno.example.com/browser')).toBe(false);
    expect(readRegistrySpy).toHaveBeenCalledTimes(2);
  } finally {
    readPolicySpy.mockRestore();
    readRegistrySpy.mockRestore();
    readOperatorSpy.mockRestore();
  }
});

it('finds a service custom configuration root in the host environment file', async () => {
  await claim('juno.example.com');
  vi.stubEnv('GWS_EA_CONFIG_ROOT', '');
  await writeFile(join(root, '.env'), `GWS_EA_CONFIG_ROOT=${root}\n`, { mode: 0o600 });
  const cwd = process.cwd();
  try {
    process.chdir(root);
    expect(await blocksManagedLogins('https://juno.example.com/logins')).toBe(true);
  } finally {
    process.chdir(cwd);
  }
});

it('invalidates cached .env settings when a symlinked .env target is replaced', async () => {
  const rootA = join(root, 'root-a');
  const rootB = join(root, 'root-b');
  await mkdir(rootA, { recursive: true, mode: 0o700 });
  await mkdir(rootB, { recursive: true, mode: 0o700 });
  const writeRegistryFor = async (dir: string, hostname: string) => {
    await writeFile(
      join(dir, 'instances.json'),
      JSON.stringify({
        schema_version: 3,
        instances: {
          [INSTANCE]: {
            instance_id: INSTANCE,
            release_track: 'test',
            source_remote: 'https://github.com/example/nanoclaw',
            deployed_commit: 'a'.repeat(40),
            allocated_ports: { onecli_app: 41235, onecli_gateway: 41236 },
            exclusive_resource_claims: {
              ...deriveGcpClaims(INSTANCE),
              gcp_account: 'operator@example.com',
              workspace_email: 'juno@example.com',
              onecli_project: 'juno',
              web: { hostname, listen_port: 41237 },
            },
          },
        },
      }),
      { mode: 0o600 },
    );
  };
  await writeRegistryFor(rootA, 'first.example.com');
  await writeRegistryFor(rootB, 'second.example.com');
  const envTarget = join(root, 'env-target');
  await writeFile(envTarget, `GWS_EA_CONFIG_ROOT=${rootA}\n`, { mode: 0o600 });
  await symlink(envTarget, join(root, '.env'));

  vi.stubEnv('GWS_EA_CONFIG_ROOT', '');
  const cwd = process.cwd();
  try {
    process.chdir(root);
    expect(await blocksManagedLogins('https://first.example.com/logins')).toBe(true);
    expect(await blocksManagedLogins('https://second.example.com/logins')).toBe(false);

    // Replace the symlink target atomically without modifying the symlink inode itself.
    const nextTarget = join(root, 'env-target.next');
    await writeFile(nextTarget, `GWS_EA_CONFIG_ROOT=${rootB}\n`, { mode: 0o600 });
    await rename(nextTarget, envTarget);
    expect(await blocksManagedLogins('https://second.example.com/logins')).toBe(true);
    expect(await blocksManagedLogins('https://first.example.com/logins')).toBe(false);
  } finally {
    process.chdir(cwd);
  }
});

it.skipIf(process.platform === 'win32')(
  'fails closed without hanging when operator config points to a FIFO',
  async () => {
    await ownPolicy();
    const fifoPath = join(root, 'web', 'config.json');
    await rm(fifoPath);
    execFileSync('mkfifo', ['-m', '600', fifoPath]);

    const started = performance.now();
    expect(await blocksManagedLogins('https://unrelated.example/logins')).toBe(true);
    expect(await blocksManagedLogins('https://unrelated.example/public')).toBe(false);
    expect(performance.now() - started).toBeLessThan(1_000);
  },
);
