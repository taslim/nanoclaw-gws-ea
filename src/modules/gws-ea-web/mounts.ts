import type { IncomingMessage, RequestListener } from 'node:http';
import type { Duplex } from 'node:stream';
import type { GuardActor, GuardedAction } from '../../guard/index.js';
import { WEB_PUBLIC_PATHS } from '../../gws-ea/web-cloudflare.js';
import { listPrincipalAddresses } from '../gws-ea-profile/db.js';
import type { VerifiedWebIdentity, WebIdentity } from './access.js';
import type { AppMark } from './kit/app-logos.js';
import type { PageIconName } from './kit/html.js';
import type { WebPolicyFile } from './policy.js';

export type WebMethod = 'GET' | 'HEAD' | 'POST';
/** `/` matches only the root; any other path matches itself and everything below it. */
export type WebMountPath = '/' | `/${string}`;
export type WebHandlerFactory = (config: WebPolicyFile, identity: WebIdentity) => RequestListener;

export interface WebUpgradeHandler {
  readonly handle: (request: IncomingMessage, socket: Duplex, head: Buffer, identity: VerifiedWebIdentity) => void;
  readonly close: () => Promise<void> | void;
}
export type WebUpgradeFactory = (config: WebPolicyFile) => WebUpgradeHandler;

interface WebMountBase {
  readonly name: string;
  readonly path: WebMountPath;
  readonly methods: readonly WebMethod[];
}

/** Context passed when an outbound guard checks a principal-only subpath link under a principal page mount. */
export interface PrincipalSubpathLinkContext {
  /** True only for host-authored terminal edits of an already-posted approval card (`operation: 'edit'`). */
  readonly terminalCardEdit?: boolean;
  /** True only when the outbound message originated on the host (`sourceSessionId === undefined`). */
  readonly hostAuthored?: boolean;
  /** True when the outbound message originated from the assistant's main agent group. */
  readonly sourceIsMain?: boolean;
}

/** What a page shows on its Home tile. */
export interface PageSummary {
  /** One short line under the page's name, such as a count. */
  readonly line: string;
  /** Apps the tile shows, most relevant first. */
  readonly apps?: readonly AppMark[];
}

/** Something on a page that needs the principal, listed on Home under Needs you. */
export interface AttentionItem {
  /** The action waiting for an answer, in words, or the name of the thing that needs fixing. */
  readonly title: string;
  /** One short line of context, such as the app and when a request expires. */
  readonly detail: string;
  readonly href: WebMountPath;
  /** The verb on the item's one button. */
  readonly action: string;
  readonly app?: AppMark;
  /** Time-bound, so its button is the main one. */
  readonly urgent?: boolean;
}

/** Served only after the web module has verified the principal, on every request. */
export interface PrincipalPageMount extends WebMountBase {
  readonly audience: 'principal';
  readonly handler: WebHandlerFactory;
  /** Optional principal-authenticated WebSocket upgrade lifecycle under `path`. */
  readonly upgrade?: WebUpgradeFactory;
  readonly title: string;
  /** Marks the page in the phone's tab bar. */
  readonly icon?: PageIconName;
  /** A rejection or a late answer leaves the page listed with only its title. */
  readonly summary?: () => Promise<PageSummary>;
  /** A rejection or a late answer counts as nothing needing the principal. */
  readonly attention?: () => Promise<readonly AttentionItem[]>;
  /** Decides which agents may obtain this page's link. */
  readonly linkGuard: GuardedAction;
  /** Returned beside the link, so they must never carry a credential. */
  readonly linkFacts?: (actor: GuardActor) => Promise<Readonly<Record<string, unknown>> | undefined>;
  /**
   * Optional principal-only subpath allowance for canonical `https://<host><pathname>` URLs below `path`
   * (no query, hash, or credentials). Defaults to refusing every subpath below `path`.
   */
  readonly allowSubpathLink?: (pathname: string, context?: PrincipalSubpathLinkContext) => Promise<boolean>;
  /**
   * Where one of the page's apps lives below `path`, found by the name the principal knows it by; otherwise the
   * names there are, or that they cannot be read now. Its link must also pass `allowSubpathLink`.
   */
  readonly appPage?: (name: string) => Promise<AppPageLink>;
  /** Optional predicate identifying paths that serve untrusted authored content and must carry an opaque-origin sandbox CSP. */
  readonly authoredContent?: (pathname: string) => boolean;
}

export type AppPageLink =
  { readonly path: `/${string}` } | { readonly names: readonly string[] } | { readonly unavailable: true };

/** Authorizes its own readers; the web module only enforces sandboxing of authored content. */
export interface ArtifactReadersMount extends WebMountBase {
  readonly audience: 'artifact-readers';
  readonly handler: WebHandlerFactory;
  readonly admissionEmails: () => Promise<readonly string[]>;
  /** Responses on these paths render authored content and must carry an opaque-origin sandbox. */
  readonly authoredContent: (pathname: string) => boolean;
}

// A public mount never receives identity.
export interface PublicMount extends WebMountBase {
  readonly audience: 'public';
  readonly handler: (config: WebPolicyFile) => RequestListener;
}

export type WebMount = PrincipalPageMount | ArtifactReadersMount | PublicMount;

/** A slow page's facts must not hold back the page that shows them. */
export const PAGE_FACTS_WAIT_MS = 3000;

/** Undefined when `read` fails or has not answered within `waitMs`. */
export async function withinWait<T>(
  read: () => Promise<T>,
  waitMs: number = PAGE_FACTS_WAIT_MS,
): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), waitMs);
  });
  /* eslint-disable no-catch-all/no-catch-all -- One page's failing facts must never break the page that shows them. */
  try {
    return await Promise.race([read(), late]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
  /* eslint-enable no-catch-all/no-catch-all */
}

export async function pageAttention(
  page: PrincipalPageMount,
  waitMs: number = PAGE_FACTS_WAIT_MS,
): Promise<readonly AttentionItem[]> {
  const { attention } = page;
  return attention ? ((await withinWait(() => attention(), waitMs)) ?? []) : [];
}

const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const PATH = /^(?:\/[a-z0-9]+(?:-[a-z0-9]+)*)+$/u;
const METHODS: readonly WebMethod[] = ['GET', 'HEAD', 'POST'];

export function mountCovers(path: WebMountPath, pathname: string): boolean {
  return path === '/' ? pathname === '/' : pathname === path || pathname.startsWith(`${path}/`);
}

function overlaps(left: WebMountPath, right: WebMountPath): boolean {
  return mountCovers(left, right) || mountCovers(right, left);
}

/**
 * The pathname every mount is matched on, or undefined when it could address something other than what it
 * spells: an encoded slash, backslash or dot, a dot segment, or an empty segment.
 */
export function normalizeWebPathname(url: string | undefined): string | undefined {
  if (!url?.startsWith('/')) return undefined;
  const [pathname] = url.split('?', 1);
  if (pathname === '/') return pathname;
  if (/%(?:2e|2f|5c)|\\/iu.test(pathname)) return undefined;
  return pathname
    .slice(1)
    .split('/')
    .some((segment) => segment === '' || segment === '.' || segment === '..')
    ? undefined
    : pathname;
}

export class WebMountRegistry {
  private readonly mounts: WebMount[] = [];

  register(mount: WebMount): void {
    if (!NAME.test(mount.name)) throw new Error(`Web mount name "${mount.name}" is invalid.`);
    if (mount.path !== '/' && !PATH.test(mount.path))
      throw new Error(`Web mount "${mount.name}" has an invalid path "${mount.path}".`);
    if (
      mount.methods.length === 0 ||
      new Set(mount.methods).size !== mount.methods.length ||
      mount.methods.some((method) => !METHODS.includes(method))
    )
      throw new Error(`Web mount "${mount.name}" has invalid methods.`);
    if (mount.audience === 'principal' && !mount.title.trim())
      throw new Error(`Principal page "${mount.name}" needs a title.`);
    if (mount.audience === 'public' && !WEB_PUBLIC_PATHS.some((pattern) => pattern === `${mount.path}/*`))
      throw new Error(`Public web mount "${mount.name}" is outside the paths Access serves publicly.`);
    for (const existing of this.mounts) {
      if (existing.name === mount.name) throw new Error(`Web mount "${mount.name}" is already registered.`);
      if (overlaps(existing.path, mount.path))
        throw new Error(`Web mount "${mount.name}" overlaps "${existing.name}" at ${mount.path}.`);
    }
    this.mounts.push(Object.freeze({ ...mount, methods: Object.freeze([...mount.methods]) }));
  }

  all(): readonly WebMount[] {
    return [...this.mounts];
  }

  principalPages(): readonly PrincipalPageMount[] {
    return this.mounts.filter((mount): mount is PrincipalPageMount => mount.audience === 'principal');
  }
}

const registry = new WebMountRegistry();

export function registerWebMount(mount: WebMount): void {
  registry.register(mount);
}

export function webMounts(): readonly WebMount[] {
  return registry.all();
}

export function principalPages(): readonly PrincipalPageMount[] {
  return registry.principalPages();
}

/** Access must admit the principal for principal pages and each artifact-readers mount's own readers. */
export async function webAdmissionEmails(mounts: readonly WebMount[] = webMounts()): Promise<string[]> {
  const [principal, readers] = await Promise.all([
    mounts.some((mount) => mount.audience === 'principal') ? listPrincipalAddresses() : [],
    Promise.all(mounts.flatMap((mount) => (mount.audience === 'artifact-readers' ? [mount.admissionEmails()] : []))),
  ]);
  return [...new Set([...principal.map(({ email }) => email), ...readers.flat()])].sort();
}
