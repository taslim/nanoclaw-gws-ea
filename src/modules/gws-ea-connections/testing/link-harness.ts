/**
 * What every Link test shares: a stub of the Link API the pinned real CLI talks to, the transcripts of its answers
 * that the fake CLI replays, and a fake CLI installed where the host looks for the real one.
 */
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { expect } from 'vitest';

import type { PublicBrowserProxy } from '../../gws-ea-browser/proxy.js';
import { catalogEntry } from '../catalog.js';
import { recordHostCliReceipt } from '../host-cli-receipt.js';
import { isHostCliEntry, type HostCliEntry } from '../host-process.js';
import type {
  FakeLinkControl,
  FakeLinkRecord,
  LinkCliCall,
  LinkOutputFilePlaceholder,
  LinkTranscript,
} from './fake-link-cli.js';
import type { FakeAppControl, FakeAppRecord } from './fake-stdio-app.js';

const FAKE_LINK_CLI = path.join(import.meta.dirname, 'fake-link-cli.ts');
const TRANSCRIPTS = path.join(import.meta.dirname, 'link-transcripts');
const OUTPUT_FILE: LinkOutputFilePlaceholder = '<output-file>';

/** The card every recorded approval issues: Stripe's test Visa, never a real card. */
export const LINK_TEST_CARD = {
  number: '4242424242424242',
  cvc: '749',
  exp_month: 9,
  exp_year: 2030,
  brand: 'visa',
  billing_address: {
    name: 'Alex Morgan',
    line1: '100 Harbor Lane',
    city: 'San Francisco',
    state: 'CA',
    postal_code: '94110',
    country: 'US',
  },
  valid_until: '2099-01-01T00:30:00Z',
} as const;

/** The Link Pay Token every recorded token approval issues. */
export const LINK_TEST_PAY_TOKEN = 'lpt_test_1QwErTyUiOpAsDfGh';

/** Each scenario the real-CLI suite records, by its transcript's file name. */
export type LinkTranscriptName =
  | 'card-approved'
  | 'card-approved-without-postal-code'
  | 'card-approved-at-create'
  | 'card-approved-without-card'
  | 'card-approved-missing-cvc'
  | 'card-output-file-exists'
  | 'link-pay-token-approved'
  | 'link-pay-token-pending-approval'
  | 'pending-approval-off-link'
  | 'request-approval-fails'
  | 'create-fails'
  | 'three-d-secure'
  | 'statuses'
  | 'expired'
  | 'not-found'
  | 'cancel-already-canceled'
  | 'cancel-refused-while-live'
  | 'refresh-refused'
  | 'not-authenticated'
  | 'list-with-intent'
  | 'list-fails'
  | 'retrieve-fails-echoing-token';

export type FakeLinkSetup = Omit<FakeLinkControl, 'linkScenario'> & { readonly linkScenario?: LinkTranscriptName };

export function pinnedLinkEntry(): HostCliEntry {
  const entry = catalogEntry('link');
  if (!entry || !isHostCliEntry(entry)) throw new Error('Link must be a host-run catalog entry');
  return entry;
}

/** The pinned package's layout, its entry file running the fake CLI, with a receipt the host verifies. */
export async function installFakeLinkCli(installDir: string): Promise<void> {
  const { transport } = pinnedLinkEntry();
  const packageDir = path.join(installDir, 'node_modules', '@stripe', 'link-cli');
  fs.mkdirSync(path.join(packageDir, 'dist'), { recursive: true });
  fs.writeFileSync(
    path.join(packageDir, 'package.json'),
    JSON.stringify({
      name: '@stripe/link-cli',
      version: transport.version,
      type: 'module',
      bin: { 'link-cli': 'dist/cli.js' },
    }),
  );
  fs.writeFileSync(
    path.join(packageDir, 'dist', 'cli.js'),
    `import ${JSON.stringify(pathToFileURL(FAKE_LINK_CLI).href)};\n`,
  );
  const undiciDir = path.join(installDir, 'node_modules', 'undici');
  fs.mkdirSync(undiciDir, { recursive: true });
  fs.writeFileSync(path.join(undiciDir, 'package.json'), JSON.stringify({ name: 'undici', version: '7.30.2' }));
  fs.writeFileSync(path.join(undiciDir, 'index.js'), 'module.exports = {};\n');
  await recordHostCliReceipt(installDir, transport);
}

export function writeLinkPolicy(
  policyFile: string,
  installDir: string,
  options: { readonly enabled?: boolean; readonly version?: string } = {},
): void {
  const version = options.version ?? pinnedLinkEntry().transport.version;
  fs.writeFileSync(
    policyFile,
    JSON.stringify({
      schemaVersion: 1,
      link: { enabled: options.enabled ?? true, versions: { [version]: { installationDir: installDir } } },
      shop: null,
    }),
    { mode: 0o600 },
  );
}

/** A saved sign-in with placeholder tokens, or with `signedIn: false` the file a signed-out CLI leaves. */
export function writeLinkAuthFile(
  workDir: string,
  options: { readonly signedIn?: boolean; readonly expiresAt?: number } = {},
): string {
  fs.mkdirSync(workDir, { recursive: true, mode: 0o700 });
  const file = path.join(workDir, 'auth.json');
  const auth =
    options.signedIn === false
      ? null
      : {
          access_token: 'placeholder-access',
          refresh_token: 'placeholder-refresh',
          token_type: 'Bearer',
          expires_in: 3600,
          expires_at: options.expiresAt ?? Date.now() + 3_600_000,
        };
  fs.writeFileSync(file, JSON.stringify({ auth, pendingDeviceAuth: null }), { mode: 0o600 });
  return file;
}

export function writeFakeLinkControl(workDir: string, control: FakeLinkSetup): void {
  fs.mkdirSync(workDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(workDir, 'fake-link.json'), JSON.stringify(control));
}

/** For the app the fake CLI serves under `--mcp`. */
export function writeFakeAppControl(workDir: string, control: FakeAppControl): void {
  fs.mkdirSync(workDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(workDir, 'fake-app.json'), JSON.stringify(control));
}

function readLines<T>(file: string): T[] {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as T);
}

export function readFakeLinkRecords(workDir: string): FakeLinkRecord[] {
  return readLines<FakeLinkRecord>(path.join(workDir, 'fake-link.jsonl'));
}

export function readFakeAppRecords(workDir: string): FakeAppRecord[] {
  return readLines<FakeAppRecord>(path.join(workDir, 'fake-app.jsonl'));
}

export type LinkApiRoute =
  | 'create'
  | 'request_approval'
  | 'retrieve'
  | 'retrieve_card'
  | 'retrieve_link_pay_token'
  | 'list'
  | 'cancel'
  | 'refresh';

export interface LinkApiReply {
  readonly status: number;
  readonly body: unknown;
}

export type LinkApiScript = Partial<Record<LinkApiRoute, readonly LinkApiReply[]>>;

export interface LinkApiRequest {
  readonly route: LinkApiRoute | undefined;
  readonly method: string;
  readonly url: string;
  readonly body: string;
}

export interface LinkApiStub {
  readonly url: string;
  readonly authority: string;
  readonly requests: readonly LinkApiRequest[];
  /** Answers each route with its replies in turn, and with its last reply once they run out. */
  play(script: LinkApiScript): void;
  close(): Promise<void>;
}

function routeOf(method: string, url: URL): LinkApiRoute | undefined {
  if (method === 'POST' && url.pathname === '/device/token') return 'refresh';
  const [resource, id, action, ...rest] = url.pathname.split('/').filter(Boolean);
  if (resource !== 'spend_requests' || rest.length > 0) return undefined;
  if (id === undefined) return method === 'POST' ? 'create' : method === 'GET' ? 'list' : undefined;
  if (action !== undefined) {
    if (method !== 'POST') return undefined;
    return action === 'request_approval' ? 'request_approval' : action === 'cancel' ? 'cancel' : undefined;
  }
  if (method !== 'GET') return undefined;
  switch (url.searchParams.get('include')) {
    case null:
      return 'retrieve';
    case 'card':
      return 'retrieve_card';
    case 'link_pay_token':
      return 'retrieve_link_pay_token';
    default:
      return undefined;
  }
}

function trackSockets(server: net.Server): Set<net.Socket> {
  const sockets = new Set<net.Socket>();
  server.on('connection', (socket: net.Socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  return sockets;
}

async function listen(server: net.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as net.AddressInfo).port;
}

function closeServer(server: net.Server, sockets: Set<net.Socket>): Promise<void> {
  return new Promise<void>((resolve) => {
    server.close(() => resolve());
    for (const socket of sockets) socket.destroy();
  });
}

/** Link's spend-request API and its token endpoint on one loopback port, answering only what a scenario scripts. */
export async function startLinkApiStub(): Promise<LinkApiStub> {
  const requests: LinkApiRequest[] = [];
  let script: LinkApiScript = {};
  const answered = new Map<LinkApiRoute, number>();
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const url = new URL(request.url ?? '/', 'http://link-api.invalid');
      const method = request.method ?? '';
      const route = routeOf(method, url);
      requests.push({
        route,
        method,
        url: `${url.pathname}${url.search}`,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      const replies = route === undefined ? undefined : script[route];
      const index = route === undefined ? 0 : (answered.get(route) ?? 0);
      const reply = replies?.[Math.min(index, replies.length - 1)] ?? {
        status: 501,
        body: { error: { message: `The Link API stub has no reply scripted for ${method} ${url.pathname}` } },
      };
      if (route !== undefined) answered.set(route, index + 1);
      response.writeHead(reply.status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(reply.body));
    });
  });
  const sockets = trackSockets(server);
  const port = await listen(server);
  return {
    url: `http://127.0.0.1:${port}`,
    authority: `127.0.0.1:${port}`,
    requests,
    play(next) {
      script = next;
      answered.clear();
    },
    close: () => closeServer(server, sockets),
  };
}

/**
 * Stands in for the host's public-only proxy, which refuses loopback: it tunnels to the stub's authority alone and
 * refuses everything else, so the CLI reaches nothing beyond the stub.
 */
export async function startLinkApiForwarder(admitted: string): Promise<PublicBrowserProxy> {
  const server = http.createServer((_request, response) => {
    response.writeHead(403).end();
  });
  const sockets = trackSockets(server);
  server.on('connect', (request: http.IncomingMessage, client: net.Socket, head: Buffer) => {
    if (request.url !== admitted) {
      client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    const upstream = net.connect({ host: '127.0.0.1', port: Number(new URL(`http://${admitted}`).port) }, () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      client.pipe(upstream);
      upstream.pipe(client);
    });
    sockets.add(upstream);
    upstream.once('close', () => {
      sockets.delete(upstream);
      client.destroy();
    });
    client.once('close', () => upstream.destroy());
    upstream.on('error', () => client.destroy());
    client.on('error', () => upstream.destroy());
  });
  const port = await listen(server);
  return { port, url: `http://127.0.0.1:${port}`, close: () => closeServer(server, sockets) };
}

/** The real CLI names a call's output file as given, and prints it back, so a recording replaces it. */
export function linkCliCall(call: LinkCliCall, outputFile: string | undefined): LinkCliCall {
  if (outputFile === undefined) return call;
  return {
    ...call,
    args: call.args.map((arg) => arg.replaceAll(outputFile, OUTPUT_FILE)),
    stdout: call.stdout.replaceAll(outputFile, OUTPUT_FILE),
  };
}

export function linkTranscriptText(calls: readonly LinkCliCall[]): string {
  const transcript: LinkTranscript = { calls };
  return `${JSON.stringify(transcript, null, 2)}\n`;
}

export function readLinkTranscriptText(name: LinkTranscriptName): string {
  return fs.readFileSync(path.join(TRANSCRIPTS, `${name}.json`), 'utf8');
}

/** The calls must reproduce the committed transcript byte for byte. */
export function expectLinkTranscriptText(committed: string, calls: readonly LinkCliCall[]): void {
  expect(linkTranscriptText(calls)).toBe(committed);
}

/** GWS_EA_LINK_TRANSCRIPTS=record rewrites the committed transcript; otherwise the calls must reproduce it. */
export function checkLinkTranscript(name: LinkTranscriptName, calls: readonly LinkCliCall[]): void {
  if (process.env.GWS_EA_LINK_TRANSCRIPTS === 'record') {
    fs.mkdirSync(TRANSCRIPTS, { recursive: true });
    fs.writeFileSync(path.join(TRANSCRIPTS, `${name}.json`), linkTranscriptText(calls));
    return;
  }
  expectLinkTranscriptText(readLinkTranscriptText(name), calls);
}
