import { createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { parseArtifactDocument, type ArtifactDocument } from '../document.js';
import {
  prepareArtifactView,
  renderArtifactChild,
  renderArtifactViewer,
  type ArtifactView,
  type ArtifactHtmlResponse,
} from './view.js';

export interface ArtifactViewRoute {
  readonly audience: 'private' | 'share' | 'public';
  readonly id: string;
  readonly viewPath: string;
  readonly expectedSourceHash?: string;
}
export interface AuthorizedArtifactView {
  readonly title: string;
  readonly html: string;
  readonly sourceHash: string;
}
export interface ArtifactViewServerOptions {
  readonly hostname: string;
  /** Must resolve the current selected revision and current audience authority on every request, including HEAD/child. */
  readonly resolve: (request: IncomingMessage, route: ArtifactViewRoute) => Promise<AuthorizedArtifactView | undefined>;
}
const UUID = '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}';
function parseRoute(url: string): ArtifactViewRoute | undefined {
  if (!url.startsWith('/artifacts/')) return undefined;
  const route = url.slice('/artifacts'.length);
  const match = new RegExp(`^/(?:((?:share|public))/)?(${UUID})(/frame/([a-f0-9]{64}))?$`, 'u').exec(route);
  if (!match) return undefined;
  return {
    audience: match[1] === 'share' ? 'share' : match[1] === 'public' ? 'public' : 'private',
    id: match[2],
    viewPath: `/artifacts/${match[1] ? `${match[1]}/` : ''}${match[2]}`,
    ...(match[4] ? { expectedSourceHash: match[4] } : {}),
  };
}
/** The hash-pinned child document renders the author's HTML; the viewer around it is host-authored. */
export function isArtifactDocumentPath(pathname: string): boolean {
  return parseRoute(pathname)?.expectedSourceHash !== undefined;
}
const MAX_VIEWS = 64;
const MAX_VIEW_BYTES = 16 * 1024 * 1024;

type CachedView = ArtifactDocument | ArtifactView;
function viewBytes(view: CachedView): number {
  // Charge two bytes per code unit plus array and source-link entries, including expanded URLs.
  let bytes = 2 * view.lang.length;
  const parts = 'childParts' in view ? view.childParts : [view.html, view.staticHtml];
  for (const part of parts) bytes += 2 * part.length + 64;
  for (const hash of view.handlerHashes) bytes += 2 * hash.length + 64;
  for (const { id, label, url } of view.sources) bytes += 2 * (id.length + label.length + url.length) + 192;
  return bytes;
}

/** View-only origin. The caller owns listening and supplies real current authorization; there is no permissive default. */
export function createArtifactViewHandler(
  options: ArtifactViewServerOptions,
): (request: IncomingMessage, response: ServerResponse) => void {
  if (!/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/u.test(options.hostname))
    throw new Error('Invalid canonical artifact host.');
  const views = new Map<string, { view: CachedView; bytes: number }>();
  let used = 0;
  function remember(sourceHash: string, view: CachedView): void {
    const hit = views.get(sourceHash);
    if (hit) {
      views.delete(sourceHash);
      if (hit.view === view) {
        views.set(sourceHash, hit);
        return;
      }
      used -= hit.bytes;
    }
    const bytes = viewBytes(view);
    if (bytes > MAX_VIEW_BYTES) return;
    for (const [key, old] of views) {
      if (views.size < MAX_VIEWS && used + bytes <= MAX_VIEW_BYTES) break;
      views.delete(key);
      used -= old.bytes;
    }
    views.set(sourceHash, { view, bytes });
    used += bytes;
  }

  return (request, response) => {
    const finish = (status: number, body = ''): void => {
      response.writeHead(status, {
        'cache-control': 'no-store',
        'content-type': 'text/plain; charset=utf-8',
        'x-content-type-options': 'nosniff',
        // Sandboxed too: the web server drops any response on a document path without an opaque-origin sandbox.
        'content-security-policy': "default-src 'none'; frame-ancestors 'none'; sandbox",
      });
      response.end(request.method === 'HEAD' ? undefined : body);
    };
    const route = request.url ? parseRoute(request.url) : undefined;
    if (!route) {
      finish(404);
      return;
    }
    const serve = async (): Promise<void> => {
      const selected = await options.resolve(request, route);
      if (!selected) {
        finish(404);
        return;
      }
      if (
        !/^[a-f0-9]{64}$/u.test(selected.sourceHash) ||
        createHash('sha256').update(selected.html).digest('hex') !== selected.sourceHash
      ) {
        finish(503);
        return;
      }
      if (route.expectedSourceHash !== undefined && route.expectedSourceHash !== selected.sourceHash) {
        finish(404);
        return;
      }
      const { sourceHash, html, title } = selected;
      const document = views.get(sourceHash)?.view ?? parseArtifactDocument(html);
      const nonce = randomBytes(24).toString('base64url');
      let rendered: ArtifactHtmlResponse;
      if (route.expectedSourceHash) {
        // Compile script positions only when the frame is requested. Replace the larger parsed inputs.
        const frame = 'childParts' in document ? document : prepareArtifactView(document);
        remember(sourceHash, frame);
        rendered = renderArtifactChild({ document: frame, nonce });
      } else {
        remember(sourceHash, document);
        rendered = renderArtifactViewer({
          document,
          nonce,
          title,
          childUrl: `https://${options.hostname}${route.viewPath}/frame/${sourceHash}`,
        });
      }
      response.writeHead(200, rendered.headers);
      response.end(request.method === 'HEAD' ? undefined : rendered.body);
    };
    void serve().catch((_error: unknown) => {
      if (!response.headersSent) finish(503);
      else response.destroy();
    });
  };
}
