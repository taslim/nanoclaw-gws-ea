import fs from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  parseWebPolicyFile,
  readWebPolicy,
  WEB_POLICY_FILE_ENV,
  webPolicyDigest,
  type WebPolicyFile,
} from './policy.js';

const ROOT = path.join(fs.realpathSync(tmpdir()), `gws-ea-artifact-policy-${process.pid}`);
const config: WebPolicyFile = {
  schemaVersion: 1,
  enabled: true,
  hostname: 'views.example.com',
  listenPort: 9123,
  accessIssuer: 'https://team.cloudflareaccess.com',
  accessAud: 'assistant-aud',
  cloudflare: { accountId: 'account', applicationId: 'app', operatorConfigFile: '/private/tmp/operator.json' },
};
beforeEach(() => {
  fs.rmSync(ROOT, { recursive: true, force: true });
  fs.mkdirSync(ROOT, { mode: 0o700 });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(ROOT, { recursive: true, force: true });
});
it('reuses a verified policy until permissions, link count or the file at its path changes', async () => {
  const file = path.join(ROOT, 'policy.json');
  fs.writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
  const opens = vi.spyOn(fs, 'openSync');
  expect(await readWebPolicy(file)).toMatchObject({ status: 'enabled', config });
  expect(await readWebPolicy(file)).toMatchObject({ status: 'enabled', config });
  expect.soft(opens.mock.calls.filter(([name]) => name === file)).toHaveLength(1);

  fs.chmodSync(file, 0o644);
  expect(await readWebPolicy(file)).toMatchObject({ status: 'unavailable' });
  fs.chmodSync(file, 0o600);
  expect(await readWebPolicy(file)).toMatchObject({ status: 'enabled', config });
  fs.linkSync(file, `${file}.alias`);
  expect(await readWebPolicy(file)).toMatchObject({ status: 'unavailable' });
  fs.unlinkSync(`${file}.alias`);
  expect(await readWebPolicy(file)).toMatchObject({ status: 'enabled', config });

  const changed = { ...config, hostname: 'other.example.com' };
  fs.writeFileSync(`${file}.new`, JSON.stringify(changed), { mode: 0o600 });
  fs.renameSync(`${file}.new`, file);
  expect(await readWebPolicy(file)).toMatchObject({ status: 'enabled', config: changed });
  fs.renameSync(file, `${file}.old`);
  fs.symlinkSync(`${file}.old`, file);
  expect(await readWebPolicy(file)).toMatchObject({ status: 'unavailable' });
});

it('binds cached contents to the file opened when a directory changes between lookup and open', async () => {
  const first = path.join(ROOT, 'first');
  const next = path.join(ROOT, 'next');
  const current = path.join(ROOT, 'current');
  const file = path.join(current, 'policy.json');
  fs.mkdirSync(first);
  fs.mkdirSync(next);
  fs.writeFileSync(path.join(first, 'policy.json'), JSON.stringify(config), { mode: 0o600 });
  fs.writeFileSync(path.join(next, 'policy.json'), JSON.stringify({ ...config, enabled: false }), { mode: 0o600 });
  fs.symlinkSync(first, current);
  const open = fs.openSync;
  vi.spyOn(fs, 'openSync').mockImplementationOnce((...args) => {
    fs.unlinkSync(current);
    fs.symlinkSync(next, current);
    return open(...args);
  });
  expect((await readWebPolicy(file)).status).toBe('disabled');
  fs.unlinkSync(current);
  fs.symlinkSync(first, current);
  expect((await readWebPolicy(file)).status).toBe('enabled');
});

it('observes .env replacements and direct environment overrides without rereading unchanged settings', async () => {
  vi.spyOn(process, 'cwd').mockReturnValue(ROOT);
  vi.stubEnv(WEB_POLICY_FILE_ENV, undefined);
  const env = path.join(ROOT, '.env');
  const first = path.join(ROOT, 'first.json');
  const other = path.join(ROOT, 'other.json');
  fs.writeFileSync(first, JSON.stringify(config), { mode: 0o600 });
  fs.writeFileSync(other, JSON.stringify({ ...config, enabled: false }), { mode: 0o600 });
  fs.writeFileSync(env, `${WEB_POLICY_FILE_ENV}=${first}\n`);
  const reads = vi.spyOn(fs, 'readFileSync');
  expect((await readWebPolicy()).status).toBe('enabled');
  expect((await readWebPolicy()).status).toBe('enabled');
  expect.soft(reads.mock.calls.filter(([name]) => name === env)).toHaveLength(1);
  fs.writeFileSync(`${env}.new`, `${WEB_POLICY_FILE_ENV}=${other}\n`);
  fs.renameSync(`${env}.new`, env);
  expect(await readWebPolicy()).toMatchObject({ status: 'disabled', config: { enabled: false } });
  vi.stubEnv(WEB_POLICY_FILE_ENV, first);
  expect((await readWebPolicy()).status).toBe('enabled');
});

it('retains complete disabled coordinates, distinguishes absence from malformed state', async () => {
  const file = path.join(ROOT, 'policy.json');
  expect(await readWebPolicy(file)).toEqual({ status: 'disabled', enabled: false });
  fs.writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
  expect(await readWebPolicy(file)).toEqual({ status: 'enabled', enabled: true, config });
  const disabled = { ...config, enabled: false };
  fs.writeFileSync(file, JSON.stringify(disabled));
  expect(await readWebPolicy(file)).toEqual({ status: 'disabled', enabled: false, config: disabled });
  fs.writeFileSync(file, '{broken');
  expect(await readWebPolicy(file)).toMatchObject({ status: 'unavailable', enabled: false });
});
it.each([
  { schemaVersion: 2 },
  { extra: true },
  { hostname: 'localhost' },
  { hostname: 'UPPER.example.com' },
  { pathPrefix: '/public' },
  { pathPrefix: '/aya/peer' },
  { listenPort: 0 },
  { listenPort: 2.5 },
  { accessIssuer: 'https://team.cloudflareaccess.com.evil.test' },
  { accessIssuer: 'http://team.cloudflareaccess.com' },
  { cloudflare: { ...config.cloudflare, operatorConfigFile: 'relative.json' } },
])('fails closed on malformed or unsupported policy %j', async (change) => {
  const file = path.join(ROOT, 'policy.json');
  fs.writeFileSync(file, JSON.stringify({ ...config, ...change }), { mode: 0o600 });
  expect(await readWebPolicy(file)).toMatchObject({ status: 'unavailable', enabled: false });
});
it.each(['symlink', 'fifo', 'mode', 'oversized'] as const)('refuses unsafe %s policy without hanging', async (kind) => {
  const file = path.join(ROOT, 'policy.json');
  fs.writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
  if (kind === 'symlink') {
    fs.renameSync(file, `${file}.target`);
    fs.symlinkSync(`${file}.target`, file);
  }
  if (kind === 'fifo') {
    fs.unlinkSync(file);
    execFileSync('mkfifo', [file]);
  }
  if (kind === 'mode') fs.chmodSync(file, 0o644);
  if (kind === 'oversized') fs.writeFileSync(file, Buffer.alloc(16 * 1024 + 1));
  expect(await readWebPolicy(file)).toMatchObject({ status: 'unavailable', enabled: false });
});

it('refuses the removed path-prefix field, including the old fixed mount', () => {
  for (const pathPrefix of ['', '/aya', '/artifacts'])
    expect(parseWebPolicyFile({ ...config, pathPrefix })).toBeUndefined();
});

it('keeps the recorded public paths, in any order, so they enter the policy digest', () => {
  const publicPaths = ['/oauth-client/*', '/artifacts/public/*'];
  expect(parseWebPolicyFile({ ...config, publicPaths })).toEqual({ ...config, publicPaths });
  expect(webPolicyDigest(parseWebPolicyFile({ ...config, publicPaths }))).not.toBe(webPolicyDigest(config));
});

it.each([
  { publicPaths: ['/artifacts/public/*'] },
  { publicPaths: ['/artifacts/public/*', '/artifacts/public/*'] },
  { publicPaths: ['/artifacts/public/*', '/oauth-client/*', '/*'] },
  { publicPaths: ['/artifacts/public/*', '/*'] },
  { publicPaths: [] },
  { publicPaths: '/oauth-client/*' },
])('refuses public paths other than the exact verified set %j', (change) => {
  expect(parseWebPolicyFile({ ...config, ...change })).toBeUndefined();
});
