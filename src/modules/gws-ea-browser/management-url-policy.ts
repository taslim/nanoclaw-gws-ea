import { lstatSync, statSync } from 'node:fs';
import path from 'node:path';

import { isErrno } from '../../community-portal/errors.js';
import { readEnvFile } from '../../env.js';
import { resolveControlPlanePaths, type ControlPlanePaths } from '../../gws-ea/paths.js';
import { readRegistry } from '../../gws-ea/registry.js';
import { readWebOperatorConfig } from '../../gws-ea/web-cloudflare.js';
import { readWebPolicy, WEB_POLICY_FILE_ENV, type WebPolicy } from '../gws-ea-web/policy.js';

const SENSITIVE_DEGRADED_RE = /^\/+(?:(?:logins|connections|browser)(?:\/|$)|$)/u;
const ARTIFACTS_DEGRADED_RE = /^\/+artifacts(?:\/|$)/u;
const ENV_KEYS = ['GWS_EA_CONFIG_ROOT', WEB_POLICY_FILE_ENV];
const MAX_CACHED_CONTEXTS = 32;

type FileStamp = string;

interface CachedEnvFile {
  readonly file: string;
  readonly stamp: FileStamp;
  readonly values: Readonly<Record<string, string>>;
}

interface ResolvedAuthority {
  readonly assistantHostnames: ReadonlySet<string>;
  readonly issuerHostnames: ReadonlySet<string>;
  readonly degraded: boolean;
}

interface CachedAuthority extends ResolvedAuthority {
  readonly policyStamp: FileStamp;
  readonly configRootStamp: FileStamp;
  readonly registryStamp: FileStamp;
  readonly operatorConfigFile: string | undefined;
  readonly operatorStamp: FileStamp;
  readonly lastKnownAssistantHostnames: ReadonlySet<string>;
  readonly lastKnownIssuerHostnames: ReadonlySet<string>;
}

let cachedEnvFile: CachedEnvFile | undefined;
const authorityCache = new Map<string, CachedAuthority>();

function normalizeHostname(hostname: string): string {
  return hostname.toLowerCase().replace(/\.+$/u, '');
}

function isCloudflareAccessHost(hostname: string): boolean {
  return hostname === 'cloudflareaccess.com' || hostname.endsWith('.cloudflareaccess.com');
}

function issuerHostnameOf(accessIssuer: string): string | undefined {
  return URL.canParse(accessIssuer) ? normalizeHostname(new URL(accessIssuer).hostname) : undefined;
}

function isCleanPublicArtifactPath(candidate: string): boolean {
  if (candidate.includes('\\') || candidate.includes('\0') || /[?#]/u.test(candidate)) return false;
  const segments = candidate.split('/');
  if (
    segments[0] !== '' ||
    segments[1] !== 'artifacts' ||
    segments[2] !== 'public' ||
    segments.length < 4 ||
    segments.slice(2).some((segment) => segment === '' || segment === '.' || segment === '..')
  ) {
    return false;
  }
  return path.posix.normalize(candidate) === candidate;
}

function isCleanAllowedPath(candidate: string): boolean {
  if (isCleanPublicArtifactPath(candidate)) return true;
  if (candidate.includes('\\') || candidate.includes('\0') || /[?#]/u.test(candidate)) return false;
  const segments = candidate.split('/');
  if (
    segments[0] !== '' ||
    segments[1] !== 'oauth-client' ||
    segments.length < 3 ||
    segments.slice(2).some((segment) => segment === '' || segment === '.' || segment === '..')
  ) {
    return false;
  }
  return path.posix.normalize(candidate) === candidate;
}

function walkDecodedPath(pathname: string, check: (candidate: string) => boolean, mode: 'every' | 'some'): boolean {
  let candidate = pathname;
  for (let depth = 0; depth < 4; depth++) {
    const matched = check(candidate);
    if (mode === 'every' ? !matched : matched) return matched;
    const decoded = candidate.replace(/%([a-f\d]{2})/giu, (_escape, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    );
    if (decoded === candidate) return mode === 'every';
    candidate = decoded;
  }
  const hasRemainingEscapes = /%[a-f\d]{2}/iu.test(candidate);
  return mode === 'every' ? check(candidate) && !hasRemainingEscapes : check(candidate) || hasRemainingEscapes;
}

function isAllowedAssistantPath(pathname: string): boolean {
  return walkDecodedPath(pathname, isCleanAllowedPath, 'every');
}

function normalizedSensitivePath(candidate: string): boolean {
  const slashes = candidate.replaceAll('\\', '/').split(/[?#]/u, 1)[0].toLowerCase();
  const routes = [slashes, path.posix.normalize(slashes)];
  if (routes.some((route) => SENSITIVE_DEGRADED_RE.test(route))) return true;
  if (routes.some((route) => ARTIFACTS_DEGRADED_RE.test(route))) {
    return !isCleanPublicArtifactPath(candidate);
  }
  return false;
}

function isSensitiveDegradedPath(pathname: string): boolean {
  return walkDecodedPath(pathname, normalizedSensitivePath, 'some');
}

function pathStamp(target: string | undefined, options?: { readonly followSymlink?: boolean }): FileStamp {
  if (!target) return 'none';
  try {
    const info = lstatSync(target, { bigint: true });
    const kind = info.isFile() ? 'file' : info.isDirectory() ? 'dir' : info.isSymbolicLink() ? 'symlink' : 'other';
    const base = `${kind}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}:${info.mode}`;
    if (options?.followSymlink && info.isSymbolicLink()) {
      const resolved = statSync(target, { bigint: true });
      const targetKind = resolved.isFile() ? 'file' : resolved.isDirectory() ? 'dir' : 'other';
      return `${base}->${targetKind}:${resolved.ino}:${resolved.size}:${resolved.mtimeNs}:${resolved.ctimeNs}:${resolved.mode}`;
    }
    return base;
    // eslint-disable-next-line no-catch-all/no-catch-all -- Treat unexpected lstat failures as uncacheable so policy re-checks and fails closed.
  } catch (error) {
    if (isErrno(error, 'ENOENT') || isErrno(error, 'ENOTDIR')) return 'absent';
    return `error:${error instanceof Error && 'code' in error ? String(error.code) : 'unknown'}`;
  }
}

function isCacheableStamp(stamp: FileStamp): boolean {
  return !stamp.startsWith('error:');
}

function resolveEnvSettings(): {
  readonly configRoot: string | undefined;
  readonly policyFile: string | undefined;
} {
  const envConfigRoot = process.env.GWS_EA_CONFIG_ROOT?.trim();
  const envPolicyFile = process.env[WEB_POLICY_FILE_ENV]?.trim();
  if (envConfigRoot && envPolicyFile) {
    return { configRoot: envConfigRoot, policyFile: envPolicyFile };
  }
  const file = path.join(process.cwd(), '.env');
  const stamp = pathStamp(file, { followSymlink: true });
  let fileValues: Readonly<Record<string, string>>;
  if (cachedEnvFile && cachedEnvFile.file === file && cachedEnvFile.stamp === stamp && isCacheableStamp(stamp)) {
    fileValues = cachedEnvFile.values;
  } else {
    fileValues = stamp === 'absent' ? {} : readEnvFile(ENV_KEYS);
    if (isCacheableStamp(stamp)) cachedEnvFile = { file, stamp, values: fileValues };
  }
  return {
    configRoot: envConfigRoot || fileValues.GWS_EA_CONFIG_ROOT?.trim() || undefined,
    policyFile: envPolicyFile || fileValues[WEB_POLICY_FILE_ENV]?.trim() || undefined,
  };
}

function storeCachedAuthority(key: string, entry: CachedAuthority): void {
  if (authorityCache.has(key)) authorityCache.delete(key);
  else if (authorityCache.size >= MAX_CACHED_CONTEXTS) {
    const oldest = authorityCache.keys().next().value;
    if (oldest !== undefined) authorityCache.delete(oldest);
  }
  authorityCache.set(key, entry);
}

async function resolveAuthority(): Promise<ResolvedAuthority> {
  const { configRoot, policyFile } = resolveEnvSettings();

  let paths: ControlPlanePaths | undefined;
  let pathsInvalid = false;
  if (configRoot && !path.isAbsolute(configRoot)) {
    pathsInvalid = true;
  } else {
    try {
      paths = resolveControlPlanePaths({ configRoot });
      // eslint-disable-next-line no-catch-all/no-catch-all -- Invalid or symlinked control-plane root degrades authority fail-closed on sensitive paths.
    } catch (_error) {
      pathsInvalid = true;
    }
  }

  const contextKey = JSON.stringify([
    policyFile ?? '',
    pathsInvalid ? `invalid:${configRoot ?? ''}` : (paths?.registryFile ?? ''),
  ]);
  const cached = authorityCache.get(contextKey);

  const policyStamp = pathStamp(policyFile);
  const configRootStamp = pathStamp(paths?.configRoot);
  const registryStamp = pathStamp(paths?.registryFile);
  const cachedOperatorStamp = pathStamp(cached?.operatorConfigFile);

  if (
    cached &&
    !pathsInvalid &&
    policyStamp === cached.policyStamp &&
    configRootStamp === cached.configRootStamp &&
    registryStamp === cached.registryStamp &&
    cachedOperatorStamp === cached.operatorStamp &&
    isCacheableStamp(policyStamp) &&
    isCacheableStamp(configRootStamp) &&
    isCacheableStamp(registryStamp) &&
    isCacheableStamp(cachedOperatorStamp)
  ) {
    return cached;
  }

  let degraded = pathsInvalid;
  const assistantHostnames = new Set<string>();
  const issuerHostnames = new Set<string>();

  const policyPromise: Promise<WebPolicy> = policyFile
    ? readWebPolicy(policyFile).catch(() => ({
        status: 'unavailable' as const,
        enabled: false as const,
        reason: 'invalid-web-policy' as const,
      }))
    : Promise.resolve({ status: 'disabled', enabled: false });

  const registryPromise =
    paths && registryStamp !== 'absent'
      ? readRegistry(paths).catch((_error: unknown) => {
          degraded = true;
          return undefined;
        })
      : Promise.resolve(undefined);

  const [policy, registry] = await Promise.all([policyPromise, registryPromise]);

  if (policy.status === 'unavailable') {
    degraded = true;
  } else if (policy.config) {
    assistantHostnames.add(normalizeHostname(policy.config.hostname));
    const issuerHost = issuerHostnameOf(policy.config.accessIssuer);
    if (issuerHost) issuerHostnames.add(issuerHost);
  }

  if (registry) {
    for (const instance of Object.values(registry.instances)) {
      const claimed = instance.exclusive_resource_claims.web?.hostname;
      if (claimed) assistantHostnames.add(normalizeHostname(claimed));
    }
  }

  const operatorConfigFile = policy.status !== 'unavailable' ? policy.config?.cloudflare.operatorConfigFile : undefined;
  const operatorStamp =
    operatorConfigFile === cached?.operatorConfigFile ? cachedOperatorStamp : pathStamp(operatorConfigFile);

  if (operatorConfigFile) {
    try {
      const operator = await readWebOperatorConfig(operatorConfigFile);
      if (operator) {
        for (const assistant of Object.values(operator.assistants)) {
          assistantHostnames.add(normalizeHostname(assistant.claim.hostname));
        }
        issuerHostnames.add(normalizeHostname(`${operator.teamName}.cloudflareaccess.com`));
      } else if (policy.enabled) {
        degraded = true;
      }
      // eslint-disable-next-line no-catch-all/no-catch-all -- Invalid operator metadata degrades authority fail-closed on sensitive paths.
    } catch (_error) {
      degraded = true;
    }
  }

  if (degraded && cached) {
    for (const host of cached.lastKnownAssistantHostnames) assistantHostnames.add(host);
    for (const host of cached.lastKnownIssuerHostnames) issuerHostnames.add(host);
  }

  const entry: CachedAuthority = {
    policyStamp,
    configRootStamp,
    registryStamp,
    operatorConfigFile,
    operatorStamp,
    assistantHostnames,
    issuerHostnames,
    degraded,
    lastKnownAssistantHostnames: new Set(assistantHostnames),
    lastKnownIssuerHostnames: new Set(issuerHostnames),
  };
  storeCachedAuthority(contextKey, entry);
  return entry;
}

/**
 * Managed Chrome may carry the principal's Access cookies, so assistant hosts permit only
 * public `/artifacts/public/...` and `/oauth-client/...` routes and Cloudflare Access issuers
 * are always blocked. When optional web metadata is unreadable, sensitive mounts (`/`,
 * `/logins`, `/connections`, `/browser`), Access issuers, and last-known assistant hostnames
 * fail closed without blocking unrelated public sites.
 */
export async function blocksManagedLogins(rawUrl: string): Promise<boolean> {
  const url = new URL(rawUrl);
  if (!['http:', 'https:'].includes(url.protocol)) return false;
  const hostname = normalizeHostname(url.hostname);
  if (isCloudflareAccessHost(hostname)) return true;

  const authority = await resolveAuthority();
  if (authority.issuerHostnames.has(hostname)) return true;
  if (authority.assistantHostnames.has(hostname)) return !isAllowedAssistantPath(url.pathname);
  if (authority.degraded) return isSensitiveDegradedPath(url.pathname);
  return false;
}
