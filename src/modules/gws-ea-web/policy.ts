import path from 'node:path';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { readRegularFileBounded } from '../../anchored-dir.js';
import { readEnvFile } from '../../env.js';
import { isRecord } from '../../gws-ea/validation.js';
import { WEB_PUBLIC_PATHS } from '../../gws-ea/web-cloudflare.js';

export const WEB_POLICY_FILE_ENV = 'GWS_EA_WEB_POLICY_FILE';
export const WEB_POLICY_VERSIONS = [1] as const;

/** Host-only: author results carry none of it beyond the hostname in artifact URLs. */
export interface WebPolicyFile {
  readonly schemaVersion: 1;
  readonly enabled: boolean;
  readonly hostname: string;
  readonly listenPort: number;
  readonly accessIssuer: string;
  readonly accessAud: string;
  readonly cloudflare: {
    readonly accountId: string;
    readonly applicationId: string;
    readonly operatorConfigFile: string;
  };
  readonly publicPaths?: readonly string[];
}
export type WebPolicy =
  | { readonly status: 'enabled'; readonly enabled: true; readonly config: WebPolicyFile }
  | { readonly status: 'disabled'; readonly enabled: false; readonly config?: WebPolicyFile }
  | { readonly status: 'unavailable'; readonly enabled: false; readonly reason: 'invalid-web-policy' };

const HOST = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u;
const ID = /^[a-zA-Z0-9_-]{1,256}$/u;

export function isValidWebHostname(value: string): boolean {
  return HOST.test(value);
}
export function parseWebPolicyFile(value: unknown): WebPolicyFile | undefined {
  if (
    !isRecord(value) ||
    Object.keys(value).some(
      (key) =>
        ![
          'schemaVersion',
          'enabled',
          'hostname',
          'listenPort',
          'accessIssuer',
          'accessAud',
          'cloudflare',
          'publicPaths',
        ].includes(key),
    )
  )
    return undefined;
  const cf = value.cloudflare;
  if (
    value.schemaVersion !== 1 ||
    typeof value.enabled !== 'boolean' ||
    typeof value.hostname !== 'string' ||
    !HOST.test(value.hostname) ||
    typeof value.listenPort !== 'number' ||
    !Number.isSafeInteger(value.listenPort) ||
    value.listenPort < 1 ||
    value.listenPort > 65535 ||
    typeof value.accessIssuer !== 'string' ||
    !/^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/u.test(value.accessIssuer) ||
    typeof value.accessAud !== 'string' ||
    !ID.test(value.accessAud) ||
    !isRecord(cf) ||
    Object.keys(cf).some((key) => !['accountId', 'applicationId', 'operatorConfigFile'].includes(key)) ||
    typeof cf.accountId !== 'string' ||
    !ID.test(cf.accountId) ||
    typeof cf.applicationId !== 'string' ||
    !ID.test(cf.applicationId) ||
    typeof cf.operatorConfigFile !== 'string' ||
    !path.isAbsolute(cf.operatorConfigFile) ||
    (value.publicPaths !== undefined && !verifiedPublicPaths(value.publicPaths))
  )
    return undefined;
  return {
    schemaVersion: 1,
    enabled: value.enabled,
    hostname: value.hostname,
    listenPort: value.listenPort,
    accessIssuer: value.accessIssuer,
    accessAud: value.accessAud,
    cloudflare: { accountId: cf.accountId, applicationId: cf.applicationId, operatorConfigFile: cf.operatorConfigFile },
    ...(verifiedPublicPaths(value.publicPaths) ? { publicPaths: [...value.publicPaths] } : {}),
  };
}
function verifiedPublicPaths(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) &&
    value.length === WEB_PUBLIC_PATHS.length &&
    WEB_PUBLIC_PATHS.every((pattern) => value.includes(pattern))
  );
}

// One assistant per host process. Keep only the most recent verified file of
// each kind, with native timestamp precision so same-size rewrites invalidate.
let cachedEnv: { version: string; file: string } | undefined;
let cachedPolicy: { version: string; policy: WebPolicy } | undefined;

function fileVersion(file: string, stat: fs.BigIntStats): string {
  return [file, stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, stat.mode, stat.uid, stat.nlink].join('\0');
}

function ownerOnly(stat: fs.BigIntStats): boolean {
  return (
    stat.nlink === 1n &&
    (stat.mode & 0o077n) === 0n &&
    (typeof process.getuid !== 'function' || stat.uid === BigInt(process.getuid()))
  );
}

export function webPolicyFile(): string | undefined {
  const direct = process.env[WEB_POLICY_FILE_ENV]?.trim();
  if (direct) return direct;
  const env = path.join(process.cwd(), '.env');
  const read = () => readEnvFile([WEB_POLICY_FILE_ENV])[WEB_POLICY_FILE_ENV]?.trim() || undefined;
  try {
    const stat = fs.lstatSync(env, { bigint: true, throwIfNoEntry: false });
    if (!stat) return undefined;
    if (!stat.isFile()) return read();
    const version = fileVersion(env, stat);
    if (version === cachedEnv?.version) return cachedEnv.file;
    const file = read();
    if (file && version === fileVersion(env, fs.lstatSync(env, { bigint: true }))) cachedEnv = { version, file };
    return file;
    // eslint-disable-next-line no-catch-all/no-catch-all -- If metadata is unavailable, retain the ordinary uncached .env read.
  } catch {
    return read();
  }
}

export async function readWebPolicy(file = webPolicyFile()): Promise<WebPolicy> {
  if (!file) return { status: 'disabled', enabled: false };
  /* eslint-disable no-catch-all/no-catch-all -- invalid optional operator state closes this capability without breaking conversation */
  try {
    if (!path.isAbsolute(file)) return { status: 'unavailable', enabled: false, reason: 'invalid-web-policy' };
    const current = fs.lstatSync(file, { bigint: true });
    if (ownerOnly(current) && cachedPolicy?.version === fileVersion(file, current)) return cachedPolicy.policy;
    cachedPolicy = undefined;
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    let bytes: Buffer;
    let version: string;
    try {
      const stat = fs.fstatSync(fd, { bigint: true });
      if (!ownerOnly(stat)) return { status: 'unavailable', enabled: false, reason: 'invalid-web-policy' };
      // The path can change between lstat and open. Bind the entry to the
      // descriptor whose permissions and contents were actually checked.
      version = fileVersion(file, stat);
      bytes = readRegularFileBounded(fd, 16 * 1024);
      if (fileVersion(file, fs.fstatSync(fd, { bigint: true })) !== version)
        return { status: 'unavailable', enabled: false, reason: 'invalid-web-policy' };
    } finally {
      fs.closeSync(fd);
    }
    const config = parseWebPolicyFile(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
    if (!config) return { status: 'unavailable', enabled: false, reason: 'invalid-web-policy' };
    Object.freeze(config.cloudflare);
    if (config.publicPaths) Object.freeze(config.publicPaths);
    Object.freeze(config);
    const policy: WebPolicy = config.enabled
      ? { status: 'enabled', enabled: true, config }
      : { status: 'disabled', enabled: false, config };
    cachedPolicy = { version, policy: Object.freeze(policy) };
    return policy;
  } catch (error) {
    cachedPolicy = undefined;
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
      return { status: 'disabled', enabled: false };
    return { status: 'unavailable', enabled: false, reason: 'invalid-web-policy' };
  }
  /* eslint-enable no-catch-all/no-catch-all */
}

/** Digest of the complete host policy, including ownership and admission coordinates. */
export function webPolicyDigest(value: WebPolicyFile | undefined): string {
  return createHash('sha256')
    .update(JSON.stringify(value) ?? '')
    .digest('hex');
}
