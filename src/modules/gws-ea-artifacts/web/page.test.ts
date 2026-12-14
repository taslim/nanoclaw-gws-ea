import { createHash } from 'node:crypto';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { parse } from 'parse5';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWebHandler } from '../../gws-ea-web/server.js';
import { createArtifactViewHandler, type ArtifactViewRoute } from './page.js';
import { artifactsWebMount } from './mount.js';

vi.mock('parse5', async (importOriginal) => {
  const parser = await importOriginal<typeof import('parse5')>();
  return { ...parser, parse: vi.fn(parser.parse) };
});
const id = '12345678-1234-4321-8321-123456789abc';
const html = '<!doctype html><h1>Selected revision</h1>';
const sourceHash = createHash('sha256').update(html).digest('hex');
let server: Server | undefined;
afterEach(async () => {
  vi.mocked(parse).mockClear();
  await new Promise<void>((resolve) => {
    if (server) server.close(() => resolve());
    else resolve();
  });
});
async function fixture(selectedHash = sourceHash) {
  let authorized = true;
  let selected = { title: 'Revision title', html, sourceHash: selectedHash };
  const routes: ArtifactViewRoute[] = [];
  server = createServer(
    createWebHandler(
      'artifact.test',
      [
        {
          mount: artifactsWebMount,
          listener: createArtifactViewHandler({
            hostname: 'artifact.test',
            resolve: async (_request, route) => {
              routes.push(route);
              return authorized ? selected : undefined;
            },
          }),
        },
      ],
      async () => false,
    ),
  );
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing server port.');
  return {
    request: (path: string, method = 'GET', host = 'artifact.test') =>
      new Promise<Response>((resolve, reject) => {
        const request = httpRequest(
          { hostname: '127.0.0.1', port: address.port, path, method, headers: { host } },
          (response) => {
            const chunks: Buffer[] = [];
            response.on('data', (chunk: Buffer) => chunks.push(chunk));
            response.on('end', () =>
              resolve(
                new Response(method === 'HEAD' ? null : Buffer.concat(chunks), {
                  status: response.statusCode,
                  headers: Object.fromEntries(
                    Object.entries(response.headers).flatMap(([name, value]) =>
                      value === undefined ? [] : [[name, Array.isArray(value) ? value.join(',') : value]],
                    ),
                  ),
                }),
              ),
            );
          },
        );
        request.on('error', reject);
        request.end();
      }),
    select(source: string, hash = createHash('sha256').update(source).digest('hex')) {
      selected = { title: 'Current title', html: source, sourceHash: hash };
      return hash;
    },
    revoke: () => {
      authorized = false;
    },
    routes,
  };
}
describe('view-only artifact origin', () => {
  it('reauthorizes each selected wrapper and hash-pinned child, including HEAD and revocation', async () => {
    const { request, revoke, routes } = await fixture();
    for (const route of [`/artifacts/${id}`, `/artifacts/share/${id}`, `/artifacts/public/${id}`]) {
      const wrapper = await request(route);
      expect(wrapper.status).toBe(200);
      expect(wrapper.headers.get('cache-control')).toBe('no-store, no-transform');
      const wrapperHtml = await wrapper.text();
      expect(wrapperHtml).toContain(`${route}/frame/${sourceHash}`);
      expect(wrapperHtml).toContain('sandbox="allow-popups allow-popups-to-escape-sandbox"');
      expect(wrapperHtml).not.toContain('allow-same-origin');
      const child = await request(`${route}/frame/${sourceHash}`);
      expect(child.status).toBe(200);
      // A script-free revision runs no script at all, so no connection allowlist is needed (or sent).
      expect(child.headers.get('content-security-policy')).toContain("script-src 'none'");
      expect(child.headers.get('content-security-policy')).not.toContain('allow-same-origin');
      expect(child.headers.get('connection-allowlist')).toBeNull();
      // The web module drops an unsandboxed authored-content response only on the paths the mount marks.
      expect(artifactsWebMount.authoredContent(`${route}/frame/${sourceHash}`)).toBe(true);
      expect(artifactsWebMount.authoredContent(route)).toBe(false);
      const head = await request(route, 'HEAD');
      expect(head.status).toBe(200);
      expect(await head.text()).toBe('');
      expect(head.headers.get('cache-control')).toBe('no-store, no-transform');
    }
    expect(routes.map((route) => route.audience)).toContain('share');
    expect((await request(`/artifacts/${id}/frame/${'a'.repeat(64)}`)).status).toBe(404);
    revoke();
    expect((await request(`/artifacts/${id}/frame/${sourceHash}`)).status).toBe(404);
  });
  it('reuses parsed frames only after live authorization and hash checks, with fresh nonces', async () => {
    const { select, request, revoke, routes } = await fixture();
    const source = '<!doctype html><p>Authored text</p><script nonce="authored">void 0</script><script>void 1</script>';
    const hash = select(source);
    const path = `/artifacts/share/${id}/frame/${hash}`;
    expect((await request(`/artifacts/share/${id}`)).status).toBe(200);
    // A wrapper needs only the source and static fallback, not executable script positions.
    expect(parse).toHaveBeenCalledTimes(2);
    vi.mocked(parse).mockClear();
    const first = await request(path);
    const firstHtml = await first.text();
    const nonce = (response: Response) =>
      response.headers.get('content-security-policy')?.match(/'nonce-([a-zA-Z0-9_-]+)'/u)?.[1] ?? '';
    expect(first.status).toBe(200);
    expect(nonce(first)).toHaveLength(32);
    expect(firstHtml.split(nonce(first))).toHaveLength(4);
    expect(firstHtml).not.toContain('nonce="authored"');
    expect(parse).toHaveBeenCalled();
    vi.mocked(parse).mockClear();
    const second = await request(path);
    expect(nonce(second)).toHaveLength(32);
    expect(nonce(second)).not.toEqual(nonce(first));
    expect((await second.text()).replaceAll(nonce(second), 'NONCE')).toBe(firstHtml.replaceAll(nonce(first), 'NONCE'));
    expect((await request(`/artifacts/public/${id}`)).status).toBe(200);
    select(source + 'tampered', hash);
    expect((await request(path)).status).toBe(503);
    select(source);
    revoke();
    expect((await request(path, 'HEAD')).status).toBe(404);
    expect((await request(path)).status).toBe(404);
    expect(routes).toHaveLength(7);
    expect(vi.mocked(parse).mock.calls.length).toBe(0);
  });

  it('evicts the least recently used document after 64 distinct revisions', async () => {
    const { request, select } = await fixture();
    const read = async (index: number) => {
      select(`<!doctype html><p>${index}</p>`);
      expect((await request(`/artifacts/${id}`, 'HEAD')).status).toBe(200);
    };
    for (let i = 0; i < 64; i++) await read(i);
    vi.mocked(parse).mockClear();
    await read(0);
    expect(vi.mocked(parse).mock.calls.length).toBe(0);
    await read(64);
    vi.mocked(parse).mockClear();
    await read(0);
    expect(vi.mocked(parse).mock.calls.length).toBe(0);
    await read(1);
    expect(parse).toHaveBeenCalled();
  });

  it('evicts large revisions before the document count reaches 64', async () => {
    const { request, select } = await fixture();
    const read = async (index: number) => {
      select(`<!doctype html><p>${index}${'z'.repeat(1024 * 1024)}</p>`);
      expect((await request(`/artifacts/${id}`, 'HEAD')).status).toBe(200);
    };
    for (let i = 0; i < 9; i++) await read(i);
    vi.mocked(parse).mockClear();
    await read(8);
    expect(vi.mocked(parse).mock.calls.length).toBe(0);
    await read(0);
    expect(parse).toHaveBeenCalled();
  });

  it('rejects host, nonartifact paths, method, query, source/history and encoded aliases before resolving', async () => {
    const { request, routes } = await fixture();
    for (const route of [
      '/',
      '/artifact',
      '/artifactsx',
      '/other',
      `/%61rtifacts/${id}`,
      `/other/${id}`,
      `/artifacts/${id}?revision=1`,
      `/artifacts/${id}/source`,
      `/artifacts/${id}/history`,
      `/artifacts/%31${id.slice(1)}`,
      `/artifacts/${id}/frame/${sourceHash}/`,
    ]) {
      const response = await request(route);
      expect(response.status).toBe(404);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('content-security-policy')).toContain("default-src 'none'");
    }
    expect((await request(`/artifacts/${id}`, 'GET', 'other.test')).status).toBe(404);
    expect((await request(`/artifacts/${id}`, 'POST')).status).toBe(405);
    expect(routes).toHaveLength(0);
  });
  it('refuses corrupt content whose stored source hash no longer matches', async () => {
    const { request } = await fixture('f'.repeat(64));
    const response = await request(`/artifacts/${id}`);
    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.text()).toBe('');
  });
});
