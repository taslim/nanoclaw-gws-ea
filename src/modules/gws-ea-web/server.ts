import type {
  IncomingMessage,
  OutgoingHttpHeader,
  OutgoingHttpHeaders,
  RequestListener,
  ServerResponse,
} from 'node:http';
import type { Duplex } from 'node:stream';
import { log } from '../../log.js';
import {
  isPrincipalWebIdentity,
  type VerifiedWebIdentity,
  type WebIdentity,
  type WebIdentityDetails,
} from './access.js';
import {
  mountCovers,
  normalizeWebPathname,
  type ArtifactReadersMount,
  type PrincipalPageMount,
  type WebMount,
  type WebUpgradeHandler,
} from './mounts.js';

export interface WebRoute {
  readonly mount: WebMount;
  readonly listener: RequestListener;
}
export interface WebUpgradeRoute {
  readonly mount: PrincipalPageMount;
  readonly upgrade: WebUpgradeHandler;
}
export type PrincipalGate = (request: IncomingMessage) => Promise<boolean>;
export type PrincipalUpgradeGate = (request: IncomingMessage) => Promise<VerifiedWebIdentity | undefined>;

export function principalGate(identity: WebIdentity): PrincipalGate {
  return async (request) => isPrincipalWebIdentity(await identity(request));
}

export function principalUpgradeGate(identity: WebIdentityDetails): PrincipalUpgradeGate {
  return async (request) => {
    const verified = await identity(request);
    return verified && (await isPrincipalWebIdentity(verified.email)) ? verified : undefined;
  };
}

const UPGRADE_NOT_FOUND =
  'HTTP/1.1 404 Not Found\r\n' +
  'Connection: close\r\n' +
  'Cache-Control: no-store\r\n' +
  'Content-Type: text/plain; charset=utf-8\r\n' +
  'X-Content-Type-Options: nosniff\r\n' +
  "Content-Security-Policy: default-src 'none'; frame-ancestors 'none'\r\n" +
  'Content-Length: 0\r\n\r\n';

function ignoreSocketError(): void {}

export function refuseUpgrade(socket: Duplex): void {
  if (socket.destroyed) return;
  socket.on('error', ignoreSocketError);
  if (socket.writable && !socket.writableEnded) {
    socket.end(UPGRADE_NOT_FOUND, () => {
      if (!socket.destroyed) socket.destroy();
    });
  } else {
    socket.destroy();
  }
}

export interface WebUpgradeHandlerOptions {
  readonly hostname: string;
  readonly routes: readonly WebUpgradeRoute[];
  readonly principal: PrincipalUpgradeGate;
  readonly isReady: () => boolean;
  readonly inFlightSockets?: Set<Duplex>;
}

export type WebUpgradeListener = (request: IncomingMessage, socket: Duplex, head: Buffer) => void;

/**
 * Only principal mounts may accept WebSocket upgrades, and only after exact Host, Origin, Fetch Metadata,
 * pathname, readiness, and principal JWT checks all pass. Every refusal answers with the same raw 404.
 */
export function createWebUpgradeHandler(options: WebUpgradeHandlerOptions): WebUpgradeListener {
  const expectedOrigin = `https://${options.hostname}`;
  return (request, socket, head) => {
    if (!options.isReady()) return refuseUpgrade(socket);
    if (request.method !== 'GET') return refuseUpgrade(socket);
    if (request.headers.host !== options.hostname) return refuseUpgrade(socket);
    const upgradeHeader = request.headers.upgrade;
    if (typeof upgradeHeader !== 'string' || upgradeHeader.toLowerCase() !== 'websocket') return refuseUpgrade(socket);
    if (request.headers.origin !== expectedOrigin) return refuseUpgrade(socket);
    const fetchSite = request.headers['sec-fetch-site'];
    if (fetchSite !== undefined && fetchSite !== 'same-origin') return refuseUpgrade(socket);
    const fetchMode = request.headers['sec-fetch-mode'];
    if (fetchMode !== undefined && fetchMode !== 'websocket') return refuseUpgrade(socket);
    const pathname = normalizeWebPathname(request.url);
    const route =
      pathname === undefined ? undefined : options.routes.find(({ mount }) => mountCovers(mount.path, pathname));
    if (!pathname || !route) return refuseUpgrade(socket);

    socket.pause();
    options.inFlightSockets?.add(socket);
    let aborted = false;
    const onAbort = (): void => {
      aborted = true;
    };
    socket.on('error', onAbort);
    socket.on('close', onAbort);

    void options
      .principal(request)
      .catch((_error: unknown) => undefined)
      .then((verified) => {
        options.inFlightSockets?.delete(socket);
        socket.off('error', onAbort);
        socket.off('close', onAbort);
        if (aborted || socket.destroyed || !socket.readable || !socket.writable || !options.isReady() || !verified) {
          if (!socket.destroyed) refuseUpgrade(socket);
          return;
        }
        /* eslint-disable no-catch-all/no-catch-all -- a failing mount upgrade handler closes the socket uniformly */
        try {
          route.upgrade.handle(request, socket, head, verified);
          if (!socket.destroyed && socket.isPaused()) socket.resume();
        } catch {
          if (!socket.destroyed) refuseUpgrade(socket);
        }
        /* eslint-enable no-catch-all/no-catch-all */
      });
  };
}

function finish(response: ServerResponse, status: number): void {
  response.shouldKeepAlive = false;
  response.writeHead(status, {
    'cache-control': 'no-store',
    'content-type': 'text/plain; charset=utf-8',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
  });
  response.end();
}

export const unavailableWebHandler: RequestListener = (_request, response) => {
  finish(response, 404);
};

function headerValues(value: OutgoingHttpHeader | undefined): string[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value.map(String) : [String(value)];
}

function policies(
  response: ServerResponse,
  written: string | OutgoingHttpHeaders | OutgoingHttpHeader[] | undefined,
): string[] {
  const values = headerValues(response.getHeader('content-security-policy'));
  if (Array.isArray(written)) {
    for (let index = 0; index + 1 < written.length; index += 2)
      if (String(written[index]).toLowerCase() === 'content-security-policy')
        values.push(...headerValues(written[index + 1]));
  } else if (written && typeof written === 'object') {
    for (const [name, value] of Object.entries(written))
      if (name.toLowerCase() === 'content-security-policy') values.push(...headerValues(value));
  }
  return values;
}

/** CSP splits on ASCII whitespace only, so a directive joined by any other space is not the directive it looks like. */
const CSP_WHITESPACE = /[\t\n\f\r ]+/u;

/**
 * The host's same-origin JSON checks rely on authored content never sharing the host's origin. Every policy must
 * carry the sandbox: a writeHead header replaces one set earlier, so only a sandbox in each one survives whichever
 * Node sends.
 */
function sandboxedOpaque(csp: readonly string[]): boolean {
  const policies = csp.flatMap((value) => value.split(','));
  return (
    policies.length > 0 &&
    policies.every((policy) => {
      // A repeated directive is ignored, so the first sandbox is the one the browser applies.
      const sandbox = policy
        .split(';')
        .map((directive) => directive.toLowerCase().split(CSP_WHITESPACE).filter(Boolean))
        .find(([name]) => name === 'sandbox');
      return sandbox !== undefined && !sandbox.includes('allow-same-origin');
    })
  );
}

/**
 * An authored-content response without an opaque-origin sandbox is dropped before any byte is sent, whatever its
 * status: a browser runs an error document's scripts too.
 */
function requireSandbox(response: ServerResponse, mount: ArtifactReadersMount | PrincipalPageMount): void {
  const writeHead = response.writeHead.bind(response);
  response.writeHead = ((
    statusCode: number,
    reason?: string | OutgoingHttpHeaders | OutgoingHttpHeader[],
    headers?: OutgoingHttpHeaders | OutgoingHttpHeader[],
  ) => {
    if (response.destroyed) return response;
    const written = typeof reason === 'string' ? headers : reason;
    if (!sandboxedOpaque(policies(response, written))) {
      log.error('Web mount sent authored content without an opaque-origin sandbox', { mount: mount.name });
      response.destroy();
      return response;
    }
    return typeof reason === 'string' ? writeHead(statusCode, reason, headers) : writeHead(statusCode, reason);
  }) as ServerResponse['writeHead'];
}

/**
 * The hostname serves only registered mounts. A principal mount is reached only after the principal is
 * verified for this request, so its handler never sees anyone else.
 */
export function createWebHandler(
  hostname: string,
  routes: readonly WebRoute[],
  principal: PrincipalGate,
): RequestListener {
  return (request, response) => {
    if (request.headers.host !== hostname) return finish(response, 404);
    const pathname = normalizeWebPathname(request.url);
    const route = pathname === undefined ? undefined : routes.find(({ mount }) => mountCovers(mount.path, pathname));
    if (!pathname || !route) return finish(response, 404);
    const { mount, listener } = route;
    const allowed = mount.methods.some((method) => method === request.method);
    switch (mount.audience) {
      case 'public':
        if (!allowed) return finish(response, 405);
        return listener(request, response);
      case 'artifact-readers':
        if (!allowed) return finish(response, 405);
        if (mount.authoredContent(pathname)) requireSandbox(response, mount);
        return listener(request, response);
      case 'principal':
        void principal(request)
          .catch((_error: unknown) => false)
          .then((verified) => {
            if (!verified) finish(response, 404);
            else if (!allowed) finish(response, 405);
            else {
              if (mount.authoredContent?.(pathname)) requireSandbox(response, mount);
              listener(request, response);
            }
          })
          .catch((_error: unknown) => {
            if (response.headersSent) response.destroy();
            else finish(response, 404);
          });
        return;
      default: {
        const unhandled: never = mount;
        throw new Error(`Unknown web mount audience ${String(unhandled)}`);
      }
    }
  };
}
