import fs from 'node:fs';
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const testFixture = vi.hoisted(() => ({
  dataDir: `/tmp/gws-ea-receipts-data-${process.pid}-${Math.random().toString(36).slice(2)}`,
}));

vi.mock('../../config.js', async () => {
  const actual = await vi.importActual<typeof import('../../config.js')>('../../config.js');
  return {
    ...actual,
    DATA_DIR: testFixture.dataDir,
    GROUPS_DIR: `${testFixture.dataDir}/groups`,
  };
});

vi.mock('../../request-wake.js', () => ({ requestWake: vi.fn().mockResolvedValue(true) }));

import { TIMEZONE } from '../../config.js';
import { guard } from '../../guard/index.js';
import { closeDb, getDb, initTestDb, runMigrations } from '../../db/index.js';
import { createAgentGroup } from '../../db/agent-groups.js';
import { createMessagingGroup, createMessagingGroupAgent } from '../../db/messaging-groups.js';
import { getSessionsByAgentGroup } from '../../db/sessions.js';
import { inboundDbPath } from '../../mailbox/sqlite/paths.js';
import { resolveSystemSession } from '../../session-manager.js';
import { formatLocalTime } from '../../timezone.js';
import { FORWARD_TO_PRINCIPAL_GUARD, forwardToPrincipalHandler } from '../gws-ea-inbox/outbound.js';
import { setActiveInbox, type InboxRuntime } from '../gws-ea-inbox/runtime.js';
import { createGmailApi, GoogleApiError, type GmailApi, type GmailMessage } from '../gws-ea-inbox/gmail-api.js';
import { claimSignInMail, createSignInClaim } from '../gws-ea-inbox/claims.js';
import { authenticateSender } from '../gws-ea-inbox/authentication.js';
import { parseGmailMessage, type MailHeader } from '../gws-ea-inbox/mime.js';
import {
  canonicalAllowedReceiptAttachmentMime,
  composeForwardedReceiptMime,
  forwardPrivateReceiptToPrincipal,
  splitMultipartParts,
  splitRawMimeMessage,
  type BrowserReceiptDbRow,
} from '../gws-ea-inbox/receipt-forward.js';
import { loadRoutingContext, routeMail } from '../gws-ea-inbox/route-mail.js';
import './index.js';
import '../gws-ea-inbox/index.js';
import { addPrincipalAddress, principalRecognizer } from '../gws-ea-profile/db.js';
import { createWebIdentity } from '../gws-ea-web/access.js';
import type { WebPolicyFile } from '../gws-ea-web/policy.js';
import { createWebHandler, principalGate } from '../gws-ea-web/server.js';
import { browserTakeoverWebMount } from './takeover-mount.js';
import { createTakeoverPageHandler } from './takeover-page.js';
import { ErrandControlCoordinator } from './errands.js';
import {
  extractReceiptLinks,
  hasReceiptInScope,
  interceptBrowserReceiptMail,
  listUnmatchedReceipts,
  pruneExpiredUnmatchedReceipts,
  readReceiptAttachmentFile,
  readReceiptPreviewHtml,
  RECEIPT_FILE_CSP,
  RECEIPT_PREVIEW_CSP,
  sanitizeReceiptHtml,
  scrubReceiptTextForMain,
  type ReceiptAttachmentMeta,
} from './receipts.js';

const HOST = 'aya.example.com';

// Valid 1x1 PNG bytes (magic header + IHDR/IDAT/IEND) for inline CID QR fixtures.
const VALID_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

function buildRawReceiptMime(options: {
  readonly from: string;
  readonly to: string;
  readonly subject: string;
  readonly html: string;
  readonly text: string;
  readonly cidPng?: { readonly cid: string; readonly bytes: Buffer };
  readonly attachments?: readonly {
    readonly filename: string;
    readonly contentType: string;
    readonly bytes: Buffer;
  }[];
  readonly extraHeaders?: readonly string[];
}): Buffer {
  const mixedBoundary = 'mixed_boundary_test_1';
  const relatedBoundary = 'related_boundary_test_1';
  const altBoundary = 'alt_boundary_test_1';

  const parts: string[] = [];
  const altPart = [
    `Content-Type: multipart/alternative; boundary="${altBoundary}"`,
    '',
    `--${altBoundary}`,
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: 8bit',
    '',
    options.text,
    `--${altBoundary}`,
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: 8bit',
    '',
    options.html,
    `--${altBoundary}--`,
  ].join('\r\n');

  if (options.cidPng) {
    parts.push(
      [
        `Content-Type: multipart/related; boundary="${relatedBoundary}"`,
        '',
        `--${relatedBoundary}`,
        altPart,
        `--${relatedBoundary}`,
        'Content-Type: image/png; name="qr.png"',
        'Content-Transfer-Encoding: base64',
        `Content-ID: <${options.cidPng.cid}>`,
        'Content-Disposition: inline; filename="qr.png"',
        '',
        options.cidPng.bytes.toString('base64'),
        `--${relatedBoundary}--`,
      ].join('\r\n'),
    );
  } else {
    parts.push(altPart);
  }

  for (const att of options.attachments ?? []) {
    parts.push(
      [
        `Content-Type: ${att.contentType}; name="${att.filename}"`,
        'Content-Transfer-Encoding: base64',
        `Content-Disposition: attachment; filename="${att.filename}"`,
        '',
        att.bytes.toString('base64'),
      ].join('\r\n'),
    );
  }

  const headers = [
    `From: ${options.from}`,
    `To: ${options.to}`,
    `Subject: ${options.subject}`,
    'Date: Sun, 13 Dec 2026 15:00:00 +0000',
    'Message-ID: <orig-tix-1@tix.example>',
    ...(options.extraHeaders ?? []),
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${mixedBoundary}"`,
  ];

  return Buffer.from(
    [...headers, '', ...parts.flatMap((part) => [`--${mixedBoundary}`, part]), `--${mixedBoundary}--`, ''].join('\r\n'),
    'utf8',
  );
}

function buildParsedGmailMessage(options: {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  readonly html: string;
  readonly authHeader: string;
  readonly extraHeaders?: readonly MailHeader[];
  readonly attachments?: readonly {
    readonly filename: string;
    readonly mimeType: string;
    readonly bytes: Buffer;
    readonly contentId?: string;
  }[];
  readonly internalDateMs?: number;
}): GmailMessage {
  return {
    id: options.id,
    threadId: `thr-${options.id}`,
    labelIds: ['INBOX'],
    internalDate: String(options.internalDateMs ?? Date.parse('2026-12-13T15:00:00.000Z')),
    payload: {
      mimeType: 'multipart/mixed',
      headers: [
        { name: 'Authentication-Results', value: options.authHeader },
        { name: 'From', value: options.from },
        { name: 'To', value: options.to },
        { name: 'Subject', value: options.subject },
        { name: 'Message-ID', value: `<${options.id}@tix.example>` },
        ...(options.extraHeaders ?? []),
      ],
      parts: [
        {
          mimeType: 'text/plain',
          body: { data: Buffer.from(options.text, 'utf8').toString('base64url'), size: options.text.length },
        },
        {
          mimeType: 'text/html',
          body: { data: Buffer.from(options.html, 'utf8').toString('base64url'), size: options.html.length },
        },
        ...(options.attachments ?? []).map((att) => ({
          filename: att.filename,
          mimeType: att.mimeType,
          headers: att.contentId ? [{ name: 'Content-ID', value: `<${att.contentId}>` }] : [],
          body: { data: att.bytes.toString('base64url'), size: att.bytes.byteLength },
        })),
      ],
    },
  };
}

function makeFakeGmail(
  rawById: Map<string, Buffer>,
  options: {
    readonly onSendRawMedia?: (mime: Buffer) => Promise<{ id: string; threadId: string }>;
    readonly sentIndex?: Array<{ id: string; threadId: string; rfcMessageId: string }>;
  } = {},
): {
  readonly gmail: GmailApi;
  readonly sentMedia: Buffer[];
  readonly sentJson: string[];
} {
  const sentMedia: Buffer[] = [];
  const sentJson: string[] = [];
  const sentIndex = options.sentIndex ?? [];
  let seq = 0;

  const gmail: GmailApi = {
    getProfile: async () => ({ emailAddress: 'soji@assistant.example', historyId: '100' }),
    listHistory: async () => ({ history: [], historyId: '100' }),
    listMessages: async ({ q, labelIds }) => {
      if (q && q.startsWith('rfc822msgid:')) {
        const bare = q.slice('rfc822msgid:'.length);
        return sentIndex
          .filter((entry) => entry.rfcMessageId === `<${bare}>`)
          .map((entry) => ({ id: entry.id, threadId: entry.threadId }));
      }
      if (labelIds?.includes('SENT')) {
        return sentIndex.map((entry) => ({ id: entry.id, threadId: entry.threadId }));
      }
      return [];
    },
    getMessage: async (id, format) => {
      if (format === 'raw') {
        const raw = rawById.get(id);
        return raw ? { id, threadId: `thr-${id}`, raw: raw.toString('base64url') } : undefined;
      }
      if (format === 'metadata') {
        const sent = sentIndex.find((entry) => entry.id === id);
        if (!sent) return undefined;
        return {
          id: sent.id,
          threadId: sent.threadId,
          payload: { headers: [{ name: 'Message-ID', value: sent.rfcMessageId }] },
        };
      }
      return undefined;
    },
    getThread: async () => undefined,
    getAttachment: async () => undefined,
    send: async ({ raw }) => {
      sentJson.push(raw);
      seq += 1;
      return { id: `sent-json-${seq}`, threadId: `thr-sent-${seq}` };
    },
    sendRawMedia: async ({ mime }) => {
      const buf = Buffer.from(mime);
      sentMedia.push(buf);
      if (options.onSendRawMedia) {
        return options.onSendRawMedia(buf);
      }
      seq += 1;
      const msgIdMatch = /Message-ID:\s*(<[^>\r\n]+>)/iu.exec(buf.toString('latin1'));
      const entry = {
        id: `sent-media-${seq}`,
        threadId: `thr-media-${seq}`,
        rfcMessageId: msgIdMatch?.[1] ?? `<sent-${seq}@assistant.example>`,
      };
      sentIndex.push(entry);
      return { id: entry.id, threadId: entry.threadId };
    },
  };

  return { gmail, sentMedia, sentJson };
}

describe('private receipt capture, opaque preview, and verbatim raw-MIME forwarding', () => {
  let tmpRoot: string;
  let server: Server | undefined;

  beforeEach(async () => {
    tmpRoot = fs.mkdtempSync(path.join(fs.realpathSync(tmpdir()), 'gws-ea-receipts-'));
    vi.stubEnv('GWS_EA_BROWSER_ROOT', tmpRoot);
    await initTestDb();
    await runMigrations(getDb());

    const db = getDb();
    const nowIso = '2026-12-13T14:00:00.000Z';
    await createAgentGroup({
      id: 'ag-main',
      name: 'Main',
      folder: 'main',
      agent_provider: 'claude',
      created_at: nowIso,
    });
    await createMessagingGroup({
      id: 'mg-dm',
      channel_type: 'slack',
      platform_id: 'D123',
      instance: 'slack',
      name: 'Principal DM',
      is_group: 0,
      unknown_sender_policy: 'strict',
      created_at: nowIso,
    });
    await createMessagingGroupAgent({
      id: 'mga-1',
      messaging_group_id: 'mg-dm',
      agent_group_id: 'ag-main',
      session_mode: 'agent-shared',
      engage_mode: 'pattern',
      engage_pattern: '.',
      sender_scope: 'all',
      ignored_message_policy: 'accumulate',
      priority: 0,
      created_at: nowIso,
    });
    await db.run(
      `UPDATE gws_ea_profile
       SET assistant_first_name = 'Soji',
           principal_first_name = 'Taslim',
           assistant_workspace_email = 'soji@assistant.example',
           assistant_alias = 'soji.web@assistant.example',
           main_agent_group_id = 'ag-main',
           updated_at = ?
       WHERE singleton = 1`,
      nowIso,
    );
    await db.run(
      `INSERT INTO users (id, kind, display_name, created_at) VALUES ('slack:U123', 'human', 'Taslim', ?)`,
      nowIso,
    );
    await db.run(`INSERT INTO gws_ea_principal_users (user_id, verified_at) VALUES ('slack:U123', ?)`, nowIso);
    await db.run(
      `INSERT INTO user_dms (user_id, channel_type, messaging_group_id, resolved_at) VALUES ('slack:U123', 'slack', 'mg-dm', ?)`,
      nowIso,
    );
    await addPrincipalAddress('taslim@principal.example');
  });

  afterEach(async () => {
    setActiveInbox(undefined);
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
    await closeDb();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    fs.rmSync(testFixture.dataDir, { recursive: true, force: true });
  });

  it('captures bulk confirmation email with HTML link, inline CID QR, bank transfer details, and .pkpass privately without auto-forwarding or leaking to external-email, and serves opaque preview + verbatim forward', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const db = getDb();
    const coordinator = new ErrandControlCoordinator(db);
    const created = await coordinator.createErrand({
      id: 'errand-tix-1',
      threadId: 'thr-tix-1',
      sourceAgentGroupId: 'ag-main',
      isMainDelegator: true,
      title: 'Concert tickets',
      goal: 'Get transfer instructions for concert tickets on Tix',
      identityContext: 'assistant',
      mandate: { spend: { mode: 'none' }, effects: ['navigate', 'fill', 'choose'] },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error(created.message);
    expect(created.errand.id).toBe('errand-tix-1');
    await coordinator.updateErrandLocation('errand-tix-1', {
      currentUrl: 'https://tix.example/checkout/order-99',
    });
    await db.run(
      `UPDATE gws_ea_browser_errands
       SET effect_state = 'unknown',
           effect_attempt_id = 'attempt-tix-1',
           latest_facts_json = ?
       WHERE id = ?`,
      JSON.stringify({ effectAttemptId: 'attempt-tix-1', paymentReference: 'TIX-88412' }),
      'errand-tix-1',
    );

    const pkpassBytes = Buffer.from('PK\x03\x04fake-apple-wallet-pass-bytes', 'binary');
    const html = [
      '<html><body>',
      '<h1>Order Confirmed</h1>',
      '<p>Transfer ₦50,860 to Account 0123456789 before 18:00 WAT.</p>',
      '<a href="https://tickets.example/claim?tok=xyz">View ticket</a>',
      '<a href="javascript:alert(1)">Evil JS link</a>',
      `<a href="https://${HOST}/logins/reveal">Own host phishing link</a>`,
      '<img src="cid:qr@tix.example" alt="Ticket QR" width="200" height="200">',
      '<img src="https://tracker.example/px.gif" width="1" height="1">',
      '<script>window.pwned = true;</script>',
      '<svg onload="alert(2)"><rect/></svg>',
      '<form action="/logins/reveal"><input name="x"></form>',
      '</body></html>',
    ].join('');
    const plainText = [
      'Order confirmed! Your tickets are ready.',
      'Bank transfer reference: TIX-88412 (Account 0123456789, deadline 18:00 WAT).',
      'View ticket: https://tickets.example/claim?tok=xyz',
    ].join('\n');

    const rawMime = buildRawReceiptMime({
      from: 'Tix Africa <tickets@tix.example>',
      to: 'soji.web@assistant.example',
      subject: 'Order confirmed — Your tickets',
      html,
      text: plainText,
      cidPng: { cid: 'qr@tix.example', bytes: VALID_PNG },
      attachments: [
        { filename: 'ticket.pkpass', contentType: 'application/octet-stream', bytes: pkpassBytes },
        { filename: 'evil.svg', contentType: 'image/svg+xml', bytes: Buffer.from('<svg onload=alert(1)/>') },
        { filename: 'evil.html', contentType: 'text/html', bytes: Buffer.from('<script>alert(1)</script>') },
      ],
      extraHeaders: ['Precedence: bulk', 'Auto-Submitted: auto-generated'],
    });

    const rawMap = new Map<string, Buffer>([['gm-tix-1', rawMime]]);
    const { gmail, sentMedia, sentJson } = makeFakeGmail(rawMap);

    const parsed = parseGmailMessage(
      buildParsedGmailMessage({
        id: 'gm-tix-1',
        from: 'Tix Africa <tickets@tix.example>',
        to: 'soji.web@assistant.example',
        subject: 'Order confirmed — Your tickets',
        text: plainText,
        html,
        authHeader: 'mx.google.com; dkim=pass header.d=tix.example; dmarc=pass header.from=tix.example',
        extraHeaders: [
          { name: 'Precedence', value: 'bulk' },
          { name: 'Auto-Submitted', value: 'auto-generated' },
        ],
        attachments: [
          { filename: 'ticket.pkpass', mimeType: 'application/octet-stream', bytes: pkpassBytes },
          { filename: 'evil.svg', mimeType: 'image/svg+xml', bytes: Buffer.from('<svg onload=alert(1)/>') },
        ],
      }),
    );

    const at = new Date('2026-12-13T15:05:00.000Z');
    const runtime: InboxRuntime = {
      gmail,
      setup: () => undefined,
      gmailAddress: async () => 'soji@assistant.example',
      knownGmailAddress: () => 'soji@assistant.example',
      now: () => at,
      sleep: async () => undefined,
      wakeSignIn: () => undefined,
    };
    const context = await loadRoutingContext(new Set(['soji@assistant.example', 'soji.web@assistant.example']), at);

    // Stub web policy so assistant hostname is excluded from extracted/sanitized receipt links.
    const webPolicyFile = path.join(tmpRoot, 'web-policy.json');
    const policy: WebPolicyFile = {
      schemaVersion: 1,
      enabled: true,
      hostname: HOST,
      listenPort: 8443,
      accessIssuer: 'https://team.cloudflareaccess.com',
      accessAud: 'aud',
      cloudflare: { accountId: 'acc', applicationId: 'app', operatorConfigFile: path.join(tmpRoot, 'cf.json') },
    };
    fs.writeFileSync(webPolicyFile, JSON.stringify(policy), { mode: 0o600 });
    vi.stubEnv('GWS_EA_WEB_POLICY_FILE', webPolicyFile);

    const routed = await routeMail(parsed, runtime, context, { limited: true });
    expect(routed).toEqual({ kind: 'settled', outcome: 'private-receipt' });

    // Zero blind auto-forwarding & zero outbound HTTP requests during capture.
    expect(sentMedia).toHaveLength(0);
    expect(sentJson).toHaveLength(0);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Positive confirmation on exact committed merchant domain resolves `unknown` -> `confirmed`.
    const updatedErrand = await coordinator.getErrand('errand-tix-1');
    expect(updatedErrand?.effect_state).toBe('confirmed');

    // Stored privately in DB with allowlisted attachment only (no .svg / .html) and public https link only.
    const row = await db.get<BrowserReceiptDbRow>(
      'SELECT * FROM gws_ea_browser_receipts WHERE gmail_message_id = ?',
      'gm-tix-1',
    );
    expect(row).toBeDefined();
    expect(row!.errand_id).toBe('errand-tix-1');
    expect(row!.matched_status).toBe('matched');
    expect(row!.scrubbed_text).toContain('TIX-88412');
    expect(row!.scrubbed_text).toContain('0123456789');
    expect(row!.scrubbed_text).not.toContain('tok=xyz');

    const storedLinks = JSON.parse(row!.links_json) as Array<{ label: string; href: string; domain: string }>;
    expect(storedLinks).toEqual([
      { label: 'View ticket', href: 'https://tickets.example/claim?tok=xyz', domain: 'tickets.example' },
    ]);
    const storedAtts = JSON.parse(row!.attachments_json) as ReceiptAttachmentMeta[];
    expect(storedAtts).toHaveLength(1);
    expect(storedAtts[0]).toMatchObject({
      name: 'ticket.pkpass',
      mimeType: 'application/vnd.apple.pkpass',
      savedLocally: true,
    });
    expect(row!.disk_bytes).toBeGreaterThan(row!.raw_mime_bytes);
    expect(row!.proof_recorded_at).not.toBeNull();
    expect(row!.main_notified_at).not.toBeNull();

    // Main received a waking note with scrubbed bank-transfer details + opaque receipt_id, and zero bearer token.
    const mainSessions = await getSessionsByAgentGroup('ag-main');
    expect(mainSessions.length).toBeGreaterThan(0);
    const inDb = new Database(inboundDbPath('ag-main', mainSessions[0]!.id), { readonly: true });
    const messages = inDb.prepare('SELECT id, content FROM messages_in').all() as Array<{
      id: string;
      content: string;
    }>;
    inDb.close();
    const note = messages.find((msg) => msg.id === `browser-receipt-${row!.id}`);
    expect(note).toBeDefined();
    expect(note!.content).toContain(row!.id);
    expect(note!.content).toContain('TIX-88412');
    expect(note!.content).not.toContain('tok=xyz');

    // Guarded forward_to_principal delivery action admits main only and rejects non-main groups.
    const allowedMain = await guard(FORWARD_TO_PRINCIPAL_GUARD.guardAction, {
      actor: { kind: 'agent', agentGroupId: 'ag-main', sessionId: mainSessions[0]!.id },
      payload: { receipt_id: row!.id },
    });
    expect(allowedMain.effect).toBe('allow');
    const deniedOther = await guard(FORWARD_TO_PRINCIPAL_GUARD.guardAction, {
      actor: { kind: 'agent', agentGroupId: 'ag-external', sessionId: 'sess-other' },
      payload: { receipt_id: row!.id },
    });
    expect(deniedOther.effect).toBe('deny');
    expect(typeof forwardToPrincipalHandler).toBe('function');

    // Serve through the real gws-ea-web server (`requireSandbox` enforced on authoredContent paths!).
    const identity = createWebIdentity(policy, async (token) =>
      token === 'principal' ? 'taslim@principal.example' : token === 'other' ? 'other@example.com' : undefined,
    );
    const handler = createTakeoverPageHandler({
      hostname: HOST,
      identity,
      receiptsRootDir: tmpRoot,
      forwardGmail: gmail,
      readShell: async () => ({
        assistantFirstName: 'Soji',
        principalFirstName: 'Taslim',
        pages: [{ path: '/browser', title: 'Browser' }],
      }),
    });
    server = createServer(
      createWebHandler(HOST, [{ mount: browserTakeoverWebMount, listener: handler }], principalGate(identity)),
    );
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;

    const req = (
      routePath: string,
      opts: { method?: string; as?: string; body?: string; headers?: Record<string, string> } = {},
    ): Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer }> =>
      new Promise((resolve, reject) => {
        const r = httpRequest(
          {
            hostname: '127.0.0.1',
            port,
            method: opts.method ?? 'GET',
            path: routePath,
            headers: {
              host: HOST,
              ...(opts.as ? { 'cf-access-jwt-assertion': opts.as } : {}),
              ...(opts.headers ?? {}),
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (chunk: Buffer) => chunks.push(chunk));
            res.on('end', () =>
              resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }),
            );
          },
        );
        r.on('error', reject);
        if (opts.body) r.write(opts.body);
        r.end();
      });

    // Parent /browser/<errandId> allows frame-src 'self' while keeping parent default-src 'none' (img-src 'none').
    const pageRes = await req('/browser/errand-tix-1', { as: 'principal' });
    expect(pageRes.status).toBe(200);
    const pageCsp = String(pageRes.headers['content-security-policy'] ?? '');
    expect(pageCsp).toContain("default-src 'none'");
    expect(pageCsp).toContain("frame-src 'self'");
    expect(pageCsp).not.toContain('img-src data:');
    expect(pageRes.body.toString('utf8')).toContain(`src="/browser/errand-tix-1/receipts/${row!.id}/preview"`);

    // Opaque-origin sandboxed preview renders inline CID QR data URI, renders links as non-navigable spans,
    // and strips script/svg/form/tracker/own-host link while the parent page holds the clickable action link.
    expect(pageRes.body.toString('utf8')).toContain('https://tickets.example/claim?tok=xyz');
    const previewRes = await req(`/browser/errand-tix-1/receipts/${row!.id}/preview`, { as: 'principal' });
    expect(previewRes.status).toBe(200);
    expect(previewRes.headers['content-security-policy']).toBe(RECEIPT_PREVIEW_CSP);
    const previewHtml = previewRes.body.toString('utf8');
    expect(previewHtml).toContain(`data:image/png;base64,${VALID_PNG.toString('base64')}`);
    expect(previewHtml).toContain('<span class="receipt-link">View ticket</span>');
    expect(previewHtml).not.toContain('<a ');
    expect(previewHtml).not.toContain('target="_blank"');
    expect(previewHtml).not.toContain('<script');
    expect(previewHtml).not.toContain('<svg');
    expect(previewHtml).not.toContain('<form');
    expect(previewHtml).not.toContain('tracker.example');
    expect(previewHtml).not.toContain('javascript:');
    expect(previewHtml).not.toContain(`https://${HOST}`);

    // Authenticated principal downloads .pkpass by opaque attachmentId with attachment/nosniff/sandbox headers.
    const filePath = `/browser/errand-tix-1/receipts/${row!.id}/files/${storedAtts[0]!.id}`;
    const fileRes = await req(filePath, { as: 'principal' });
    expect(fileRes.status).toBe(200);
    expect(fileRes.headers['content-type']).toBe('application/vnd.apple.pkpass');
    expect(fileRes.headers['content-disposition']).toBe('attachment; filename="ticket.pkpass"');
    expect(fileRes.headers['x-content-type-options']).toBe('nosniff');
    expect(fileRes.headers['content-security-policy']).toBe(RECEIPT_FILE_CSP);
    expect(fileRes.body.equals(pkpassBytes)).toBe(true);

    // Unauthenticated & non-principal callers receive uniform 404.
    expect((await req(filePath)).status).toBe(404);
    expect((await req(filePath, { as: 'other' })).status).toBe(404);
    expect((await req(`/browser/errand-tix-1/receipts/${row!.id}/preview`, { as: 'other' })).status).toBe(404);

    // Forwarding via POST /browser/<errandId>/receipts/<receiptId>/forward sends verbatim raw MIME via media upload.
    const fwdRes = await req(`/browser/errand-tix-1/receipts/${row!.id}/forward`, {
      method: 'POST',
      as: 'principal',
      body: JSON.stringify({}),
      headers: {
        'content-type': 'application/json',
        origin: `https://${HOST}`,
        'sec-fetch-site': 'same-origin',
      },
    });
    expect(fwdRes.status).toBe(200);
    expect(JSON.parse(fwdRes.body.toString('utf8'))).toMatchObject({
      ok: true,
      receiptId: row!.id,
      to: 'taslim@principal.example',
      alreadyForwarded: false,
    });
    expect(sentMedia).toHaveLength(1);
    const sentText = sentMedia[0]!.toString('utf8');
    expect(sentText).toContain('To: taslim@principal.example');
    expect(sentText).toContain('verified domain: tix.example');
    expect(sentText).toContain('Content-ID: <qr@tix.example>');
    expect(sentText).toContain('https://tickets.example/claim?tok=xyz');
    expect(sentText).toContain('Content-Type: application/vnd.apple.pkpass');
    expect(sentText).not.toContain('evil.svg');
    expect(sentText).not.toContain('evil.html');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('enforces verified principal_emails disambiguation and refuses non-principal recipients, even when gws-ea-web is unavailable', async () => {
    const db = getDb();
    await addPrincipalAddress('work@principal.example');
    vi.stubEnv('GWS_EA_WEB_POLICY_FILE', path.join(tmpRoot, 'missing-policy.json'));

    const rawMime = buildRawReceiptMime({
      from: 'orders@shop.example',
      to: 'soji.web@assistant.example',
      subject: 'Your receipt',
      html: '<p>Paid</p><a href="https://shop.example/r/1">Receipt</a>',
      text: 'Paid',
    });
    const receiptDir = path.join(tmpRoot, 'receipts', 'rcpt-multi-1');
    fs.mkdirSync(receiptDir, { recursive: true, mode: 0o700 });
    const rawPath = path.join(receiptDir, 'raw.eml');
    fs.writeFileSync(rawPath, rawMime, { mode: 0o600 });

    await db.run(
      `INSERT INTO gws_ea_browser_receipts (
         id, errand_id, matched_status, gmail_message_id, merchant_domain, sender_address,
         recipient_address, subject, received_at, raw_mime_path, raw_mime_bytes, scrubbed_text, created_at
       ) VALUES ('rcpt-multi-1', NULL, 'unmatched', 'gm-multi-1', 'shop.example', 'orders@shop.example',
         'soji.web@assistant.example', 'Your receipt', '2026-12-13T15:00:00.000Z', ?, ?, 'Paid', '2026-12-13T15:00:00.000Z')`,
      rawPath,
      rawMime.byteLength,
    );

    const { gmail, sentMedia } = makeFakeGmail(new Map([['gm-multi-1', rawMime]]));

    // Ambiguous without `to` when multiple principal emails exist.
    const ambiguous = await forwardPrivateReceiptToPrincipal({
      receiptId: 'rcpt-multi-1',
      gmail,
      browserRootDir: tmpRoot,
    });
    expect(ambiguous).toMatchObject({
      ok: false,
      code: 'ambiguous_recipient',
      principalEmails: ['taslim@principal.example', 'work@principal.example'],
    });
    expect(sentMedia).toHaveLength(0);

    // Arbitrary external recipient refused.
    const unverified = await forwardPrivateReceiptToPrincipal({
      receiptId: 'rcpt-multi-1',
      to: 'attacker@evil.example',
      gmail,
      browserRootDir: tmpRoot,
    });
    expect(unverified).toMatchObject({ ok: false, code: 'unverified_recipient' });
    expect(sentMedia).toHaveLength(0);

    // Verified principal email succeeds even while gws-ea-web is unavailable.
    const ok = await forwardPrivateReceiptToPrincipal({
      receiptId: 'rcpt-multi-1',
      to: 'work@principal.example',
      gmail,
      browserRootDir: tmpRoot,
    });
    expect(ok).toMatchObject({ ok: true, to: 'work@principal.example', alreadyForwarded: false });
    expect(sentMedia).toHaveLength(1);
    expect(sentMedia[0]!.toString('utf8')).toContain('To: work@principal.example');
  });

  it('reconciles a crashed forward retry via rfc822msgid without sending duplicates', async () => {
    const db = getDb();
    const rawMime = buildRawReceiptMime({
      from: 'tickets@tix.example',
      to: 'soji.web@assistant.example',
      subject: 'Your ticket',
      html: '<p>Here is your ticket</p>',
      text: 'Here is your ticket',
    });
    const sentIndex: Array<{ id: string; threadId: string; rfcMessageId: string }> = [];
    let sendCalls = 0;

    const { gmail } = makeFakeGmail(new Map([['gm-retry-1', rawMime]]), {
      sentIndex,
      onSendRawMedia: async (mime) => {
        sendCalls += 1;
        const msgId = /Message-ID:\s*(<[^>\r\n]+>)/iu.exec(mime.toString('latin1'))?.[1] ?? '';
        // Simulate Gmail accepting the message but dropping the HTTP response before returning.
        sentIndex.push({ id: 'gmail-delivered-1', threadId: 'thr-1', rfcMessageId: msgId });
        throw new GoogleApiError(503, 'transient');
      },
    });

    await db.run(
      `INSERT INTO gws_ea_browser_receipts (
         id, errand_id, matched_status, gmail_message_id, merchant_domain, sender_address,
         recipient_address, subject, received_at, scrubbed_text, created_at
       ) VALUES ('rcpt-retry-1', NULL, 'unmatched', 'gm-retry-1', 'tix.example', 'tickets@tix.example',
         'soji.web@assistant.example', 'Your ticket', '2026-12-13T15:00:00.000Z', '', '2026-12-13T15:00:00.000Z')`,
    );

    const first = await forwardPrivateReceiptToPrincipal({
      receiptId: 'rcpt-retry-1',
      gmail,
      browserRootDir: tmpRoot,
      sleep: async () => undefined,
    });
    expect(first).toMatchObject({ ok: true, gmailMessageId: 'gmail-delivered-1', alreadyForwarded: false });
    expect(sendCalls).toBe(1);

    // Second call returns idempotently without hitting Gmail send again.
    const second = await forwardPrivateReceiptToPrincipal({
      receiptId: 'rcpt-retry-1',
      gmail,
      browserRootDir: tmpRoot,
      sleep: async () => undefined,
    });
    expect(second).toMatchObject({ ok: true, gmailMessageId: 'gmail-delivered-1', alreadyForwarded: true });
    expect(sendCalls).toBe(1);
  });

  it('keeps simultaneous OTP and ticket emails separated between sign-in claims and receipt capture', async () => {
    const at = new Date('2026-12-13T15:00:00.000Z');
    await createSignInClaim({
      id: 'claim-tix-1',
      jobId: 'errand-tix-2',
      origin: 'https://tix.example',
      binding: { step: 'login' },
      at,
    });

    const auth = 'mx.google.com; dkim=pass header.d=tix.example; dmarc=pass header.from=tix.example';
    const ticketMail = parseGmailMessage(
      buildParsedGmailMessage({
        id: 'gm-simultaneous-ticket',
        from: 'tickets@tix.example',
        to: 'soji.web@assistant.example',
        subject: 'Order confirmed — Your tickets',
        text: 'Order confirmed! View ticket attached.',
        html: '<a href="https://tix.example/ticket/1">View ticket</a>',
        authHeader: auth,
        attachments: [{ filename: 'ticket.pkpass', mimeType: 'application/vnd.apple.pkpass', bytes: Buffer.from('x') }],
        internalDateMs: at.getTime() + 5_000,
      }),
    );
    const otpMail = parseGmailMessage(
      buildParsedGmailMessage({
        id: 'gm-simultaneous-otp',
        from: 'auth@tix.example',
        to: 'soji.web@assistant.example',
        subject: 'Your verification code',
        text: 'Your sign-in verification code is 642981.',
        html: '<p>Your sign-in verification code is <b>642981</b>.</p>',
        authHeader: auth,
        internalDateMs: at.getTime() + 6_000,
      }),
    );

    expect(await claimSignInMail(ticketMail, new Date(at.getTime() + 10_000))).toBeUndefined();
    const claimed = await claimSignInMail(otpMail, new Date(at.getTime() + 10_000));
    expect(claimed?.id).toBe('claim-tix-1');
    expect(claimed?.gmail_message_id).toBe('gm-simultaneous-otp');
  });

  it('drops unsolicited DKIM bulk phishing & rate-limited mail, while indexing delayed cross-domain automated receipts for 30-day principal recovery', async () => {
    const at = new Date('2026-12-13T16:00:00.000Z');
    const { gmail, sentMedia } = makeFakeGmail(new Map());

    const phishMail = parseGmailMessage(
      buildParsedGmailMessage({
        id: 'gm-phish-1',
        from: 'promo@evil-phish.example',
        to: 'soji@assistant.example',
        subject: 'Claim your urgent prize',
        text: 'Click here now',
        html: '<a href="https://evil-phish.example/steal">Claim</a>',
        authHeader: 'mx.google.com; dkim=pass header.d=evil-phish.example; dmarc=pass header.from=evil-phish.example',
        extraHeaders: [{ name: 'Precedence', value: 'bulk' }],
      }),
    );
    const phishVerdict = authenticateSender(phishMail.headers, {
      principalAddresses: principalRecognizer(['taslim@principal.example']),
    });
    const phishOutcome = await interceptBrowserReceiptMail({
      mail: phishMail,
      verdict: phishVerdict,
      gmail,
      at,
      isAutomatedMail: true,
      checkRateLimit: async () => false,
      browserRootDir: tmpRoot,
    });
    expect(phishOutcome).toEqual({ kind: 'ignored' });
    expect(await listUnmatchedReceipts(at)).toHaveLength(0);

    // Delayed cross-domain ticket sent to the assistant web alias -> recorded header-only for 30-day recovery.
    const crossDomainMail = parseGmailMessage(
      buildParsedGmailMessage({
        id: 'gm-cross-1',
        from: 'receipts@paystack-processor.example',
        to: 'soji.web@assistant.example',
        subject: 'Payment receipt #4412',
        text: 'Receipt for your payment',
        html: '<p>Receipt</p>',
        authHeader:
          'mx.google.com; dkim=pass header.d=paystack-processor.example; dmarc=pass header.from=paystack-processor.example',
        extraHeaders: [{ name: 'Auto-Submitted', value: 'auto-generated' }],
      }),
    );
    const crossVerdict = authenticateSender(crossDomainMail.headers, {
      principalAddresses: principalRecognizer(['taslim@principal.example']),
    });
    const crossOutcome = await interceptBrowserReceiptMail({
      mail: crossDomainMail,
      verdict: crossVerdict,
      gmail,
      at,
      isAutomatedMail: true,
      checkRateLimit: async () => false,
      browserRootDir: tmpRoot,
    });
    expect(crossOutcome.kind).toBe('unmatched-recorded');
    const unmatched = await listUnmatchedReceipts(at);
    expect(unmatched).toHaveLength(1);
    expect(unmatched[0]?.merchantDomain).toBe('paystack-processor.example');
    expect(sentMedia).toHaveLength(0);

    // Over-rate-limit sender is rejected immediately without storing.
    const rateLimitedMail = parseGmailMessage(
      buildParsedGmailMessage({
        id: 'gm-rate-1',
        from: 'receipts@paystack-processor.example',
        to: 'soji.web@assistant.example',
        subject: 'Another receipt',
        text: 'Receipt',
        html: '<p>Receipt</p>',
        authHeader:
          'mx.google.com; dkim=pass header.d=paystack-processor.example; dmarc=pass header.from=paystack-processor.example',
        extraHeaders: [{ name: 'Precedence', value: 'bulk' }],
      }),
    );
    const rateOutcome = await interceptBrowserReceiptMail({
      mail: rateLimitedMail,
      verdict: crossVerdict,
      gmail,
      at,
      isAutomatedMail: true,
      checkRateLimit: async () => true,
      browserRootDir: tmpRoot,
    });
    expect(rateOutcome).toEqual({ kind: 'rate-limited' });

    // Differing RFC 5322 Sender header fails closed even when DKIM/DMARC pass.
    const spoofedSenderMail = parseGmailMessage(
      buildParsedGmailMessage({
        id: 'gm-sender-mismatch-1',
        from: 'tickets@tix.example',
        to: 'soji.web@assistant.example',
        subject: 'Order confirmed — Your tickets',
        text: 'Order confirmed!',
        html: '<p>Order confirmed</p>',
        authHeader: 'mx.google.com; dkim=pass header.d=tix.example; dmarc=pass header.from=tix.example',
        extraHeaders: [
          { name: 'Sender', value: 'relay@other.example' },
          { name: 'Precedence', value: 'bulk' },
        ],
      }),
    );
    const spoofedVerdict = authenticateSender(spoofedSenderMail.headers, {
      principalAddresses: principalRecognizer(['taslim@principal.example']),
    });
    const spoofedOutcome = await interceptBrowserReceiptMail({
      mail: spoofedSenderMail,
      verdict: spoofedVerdict,
      gmail,
      at,
      isAutomatedMail: true,
      checkRateLimit: async () => false,
      browserRootDir: tmpRoot,
    });
    expect(spoofedOutcome).toEqual({ kind: 'ignored' });
  });

  it('omits >18 MB PDF attachments from forwarded MIME with a browser drawer link while keeping Gmail media payload under 25 MB', () => {
    const bigPdf = Buffer.alloc(22 * 1024 * 1024, 0x41);
    const rawMime = buildRawReceiptMime({
      from: 'tickets@tix.example',
      to: 'soji.web@assistant.example',
      subject: 'Large brochure ticket',
      html: '<p>Download your ticket</p>',
      text: 'Download your ticket',
      attachments: [{ filename: 'large-ticket.pdf', contentType: 'application/pdf', bytes: bigPdf }],
    });
    const row: BrowserReceiptDbRow = {
      id: 'rcpt-big-1',
      errand_id: 'errand-big-1',
      matched_status: 'matched',
      gmail_message_id: 'gm-big-1',
      rfc822_message_id: '<big@tix.example>',
      merchant_domain: 'tix.example',
      sender_address: 'tickets@tix.example',
      recipient_address: 'soji.web@assistant.example',
      subject: 'Large brochure ticket',
      received_at: '2026-12-13T15:00:00.000Z',
      raw_mime_path: null,
      raw_mime_bytes: rawMime.byteLength,
      disk_bytes: rawMime.byteLength,
      sanitized_html_path: null,
      scrubbed_text: 'Download your ticket',
      links_json: '[]',
      attachments_json: JSON.stringify([
        {
          id: 'att-big-1',
          name: 'large-ticket.pdf',
          mimeType: 'application/pdf',
          size: bigPdf.byteLength,
          savedLocally: true,
        },
      ]),
      proof_attempt_id: null,
      proof_recorded_at: null,
      main_notified_at: null,
      forward_target_email: null,
      forward_rfc822_message_id: null,
      forward_message_id: null,
      forwarded_at: null,
      created_at: '2026-12-13T15:00:00.000Z',
      expires_at: null,
    };

    const composed = composeForwardedReceiptMime({
      row,
      rawMime,
      fromAddress: 'soji@assistant.example',
      fromDisplayName: 'Soji',
      toAddress: 'taslim@principal.example',
      rfc822MessageId: '<fwd-big@assistant.example>',
      date: new Date('2026-12-13T15:05:00.000Z'),
      browserLink: `https://${HOST}/browser/errand-big-1`,
    });

    const composedStr = composed.mime.toString('utf8');
    expect(composed.omittedAttachments).toEqual(['large-ticket.pdf']);
    expect(composed.mime.byteLength).toBeLessThan(25 * 1024 * 1024);
    expect(composedStr).toContain(`https://${HOST}/browser/errand-big-1`);
    // Both plain and HTML banners format received_at in install timezone rather than raw UTC ISO.
    const expectedLocalReceived = formatLocalTime('2026-12-13T15:00:00.000Z', TIMEZONE);
    expect(composedStr).toContain(`Received: ${expectedLocalReceived}`);
    expect(composedStr).toContain(`<div>Received: ${expectedLocalReceived}</div>`);
    expect(composedStr).not.toContain('Received: 2026-12-13T15:00:00.000Z');

    // Unmatched or unsaved receipts must NOT promise a browser-page download for omitted files.
    const unmatchedComposed = composeForwardedReceiptMime({
      row: { ...row, errand_id: null, matched_status: 'unmatched', attachments_json: '[]' },
      rawMime,
      fromAddress: 'soji@assistant.example',
      fromDisplayName: 'Soji',
      toAddress: 'taslim@principal.example',
      rfc822MessageId: '<fwd-big-unmatched@assistant.example>',
      date: new Date('2026-12-13T15:05:00.000Z'),
    });
    const unmatchedStr = unmatchedComposed.mime.toString('utf8');
    expect(unmatchedComposed.omittedAttachments).toEqual(['large-ticket.pdf']);
    expect(unmatchedStr).toContain('large-ticket.pdf');
    expect(unmatchedStr).not.toContain('remain available to download on your browser page');
    expect(unmatchedStr).not.toContain('remain downloadable');
  });

  it('sends raw message/rfc822 via Gmail uploadType=media endpoint and scrubs bearer URLs cleanly', async () => {
    const requests: Array<{ url: string; contentType: string | null; bodyBytes: number }> = [];
    const client = createGmailApi({
      token: async () => 'tok-test',
      fetch: async (input, init) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        const bodyBuf =
          init?.body instanceof Uint8Array ? Buffer.from(init.body) : Buffer.from(String(init?.body ?? ''));
        requests.push({ url, contentType: headers.get('content-type'), bodyBytes: bodyBuf.byteLength });
        return new Response(JSON.stringify({ id: 'sent-media-ok', threadId: 'thr-ok' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    const mime = Buffer.from('From: a@b.example\r\nTo: c@d.example\r\nSubject: Hi\r\n\r\nHello', 'utf8');
    const result = await client.sendRawMedia!({ mime });
    expect(result).toEqual({ id: 'sent-media-ok', threadId: 'thr-ok' });
    expect(requests).toEqual([
      {
        url: 'https://gmail.googleapis.com/upload/gmail/v1/users/me/messages/send?uploadType=media',
        contentType: 'message/rfc822',
        bodyBytes: mime.byteLength,
      },
    ]);

    expect(
      scrubReceiptTextForMain('Transfer to 0123456789 before 18:00. Ticket: https://tix.example/view?secret=abc123.'),
    ).toBe('Transfer to 0123456789 before 18:00. Ticket: [link saved on browser page — tix.example].');
    expect(
      extractReceiptLinks(
        '<a href="https://aya.example.com/logins/reveal">x</a><a href="http://insecure.example/1">y</a>',
        HOST,
      ),
    ).toEqual([]);
    const sanitized = sanitizeReceiptHtml(
      '<img src="data:image/svg+xml,<svg onload=1>"><p onclick="x()">Safe</p>',
      new Map(),
    );
    expect(sanitized).toContain('<p>Safe</p>');
    expect(sanitized).not.toContain('onclick');
    expect(sanitized).not.toContain('image/svg+xml');
  });

  it('recovers a persisted pending forward after restart without sending again', async () => {
    const db = getDb();
    const rawMime = buildRawReceiptMime({
      from: 'tickets@tix.example',
      to: 'soji.web@assistant.example',
      subject: 'Your ticket',
      html: '<p>Here is your ticket</p>',
      text: 'Here is your ticket',
    });
    const pendingRfcId = '<restart-pending-1@assistant.example>';
    const sentIndex = [{ id: 'gmail-recovered-after-restart', threadId: 'thr-rec-1', rfcMessageId: pendingRfcId }];
    let sendCalls = 0;

    const { gmail } = makeFakeGmail(new Map([['gm-restart-1', rawMime]]), {
      sentIndex,
      onSendRawMedia: async () => {
        sendCalls += 1;
        return { id: 'should-not-send', threadId: 'thr-bad' };
      },
    });

    await db.run(
      `INSERT INTO gws_ea_browser_receipts (
         id, errand_id, matched_status, gmail_message_id, merchant_domain, sender_address,
         recipient_address, subject, received_at, scrubbed_text, created_at
       ) VALUES ('rcpt-restart-1', NULL, 'unmatched', 'gm-restart-1', 'tix.example', 'tickets@tix.example',
         'soji.web@assistant.example', 'Your ticket', '2026-12-13T15:00:00.000Z', '', '2026-12-13T15:00:00.000Z')`,
    );
    await db.run(
      `INSERT INTO gws_ea_browser_receipt_forwards (
         receipt_id, target_email, rfc822_message_id, gmail_message_id,
         status, claim_token, process_id, attempt_started_at, forwarded_at
       ) VALUES ('rcpt-restart-1', 'taslim@principal.example', ?, NULL,
         'sending', 'prior-claim-token', 'prior-crashed-process', '2026-12-13T15:01:00.000Z', NULL)`,
      pendingRfcId,
    );

    const recovered = await forwardPrivateReceiptToPrincipal({
      receiptId: 'rcpt-restart-1',
      gmail,
      browserRootDir: tmpRoot,
      sleep: async () => undefined,
    });
    expect(recovered).toMatchObject({
      ok: true,
      gmailMessageId: 'gmail-recovered-after-restart',
      rfc822MessageId: pendingRfcId,
      alreadyForwarded: true,
    });
    expect(sendCalls).toBe(0);

    const forwardRow = await db.get<{ status: string; gmail_message_id: string | null }>(
      `SELECT status, gmail_message_id FROM gws_ea_browser_receipt_forwards
       WHERE receipt_id = 'rcpt-restart-1' AND target_email = 'taslim@principal.example'`,
    );
    expect(forwardRow).toEqual({ status: 'sent', gmail_message_id: 'gmail-recovered-after-restart' });
  });

  it('recognizes non-automated Booking confirmed / Order #1234 mail addressed to the regular assistant email', async () => {
    const db = getDb();
    const coordinator = new ErrandControlCoordinator(db);
    await coordinator.createErrand({
      id: 'errand-hotel-1',
      threadId: 'thr-hotel-1',
      sourceAgentGroupId: 'ag-main',
      isMainDelegator: true,
      title: 'Hotel booking',
      goal: 'Book hotel room',
      identityContext: 'assistant',
      mandate: { spend: { mode: 'none' }, effects: ['navigate', 'fill', 'choose'] },
    });
    await coordinator.updateErrandLocation('errand-hotel-1', { currentUrl: 'https://stay.example/book' });

    const { gmail } = makeFakeGmail(new Map());
    const bookingMail = parseGmailMessage(
      buildParsedGmailMessage({
        id: 'gm-booking-confirmed-1',
        from: 'reservations@stay.example',
        to: 'soji@assistant.example',
        subject: 'Booking confirmed',
        text: 'Thank you for your booking! Order #1234 is ready.',
        html: '<p>Thank you for your booking! Order #1234 is ready.</p>',
        authHeader: 'mx.google.com; dkim=pass header.d=stay.example; dmarc=pass header.from=stay.example',
      }),
    );
    const verdict = authenticateSender(bookingMail.headers, {
      principalAddresses: principalRecognizer(['taslim@principal.example']),
    });
    const outcome = await interceptBrowserReceiptMail({
      mail: bookingMail,
      verdict,
      gmail,
      at: new Date('2026-12-13T15:10:00.000Z'),
      isAutomatedMail: false,
      checkRateLimit: async () => false,
      browserRootDir: tmpRoot,
    });
    expect(outcome).toMatchObject({ kind: 'captured', errandId: 'errand-hotel-1' });
  });

  it('prevents same-merchant misattribution across multiple errands and binds effect proof to verifiable reference and attempt identity', async () => {
    const db = getDb();
    const coordinator = new ErrandControlCoordinator(db);

    await coordinator.createErrand({
      id: 'errand-a',
      threadId: 'thr-a',
      sourceAgentGroupId: 'ag-main',
      isMainDelegator: true,
      title: 'First Tix order',
      goal: 'Order A',
      identityContext: 'assistant',
      mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
    });
    await coordinator.updateErrandLocation('errand-a', { currentUrl: 'https://tix.example/checkout' });
    await db.run(
      `UPDATE gws_ea_browser_errands
       SET effect_state = 'unknown', effect_attempt_id = 'att-a-1', latest_facts_json = ?, updated_at = '2026-12-13T14:10:00.000Z'
       WHERE id = 'errand-a'`,
      JSON.stringify({ effectAttemptId: 'att-a-1', orderId: 'TIX-11111' }),
    );

    await coordinator.createErrand({
      id: 'errand-b',
      threadId: 'thr-b',
      sourceAgentGroupId: 'ag-main',
      isMainDelegator: true,
      title: 'Second Tix order',
      goal: 'Order B',
      identityContext: 'assistant',
      mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
    });
    await coordinator.updateErrandLocation('errand-b', { currentUrl: 'https://tix.example/checkout' });
    await db.run(
      `UPDATE gws_ea_browser_errands
       SET effect_state = 'unknown', effect_attempt_id = 'att-b-1', latest_facts_json = ?, updated_at = '2026-12-13T14:20:00.000Z'
       WHERE id = 'errand-b'`,
      JSON.stringify({ effectAttemptId: 'att-b-1', orderId: 'TIX-22222' }),
    );

    const { gmail } = makeFakeGmail(new Map());
    const auth = 'mx.google.com; dkim=pass header.d=tix.example; dmarc=pass header.from=tix.example';

    // 1. Ambiguous confirmation without any order reference lands in private recovery rather than resolving B.
    const ambiguousMail = parseGmailMessage(
      buildParsedGmailMessage({
        id: 'gm-ambig-1',
        from: 'tickets@tix.example',
        to: 'soji.web@assistant.example',
        subject: 'Order confirmed',
        text: 'Your order is confirmed.',
        html: '<p>Your order is confirmed.</p>',
        authHeader: auth,
        extraHeaders: [{ name: 'Auto-Submitted', value: 'auto-generated' }],
      }),
    );
    const ambigOutcome = await interceptBrowserReceiptMail({
      mail: ambiguousMail,
      verdict: authenticateSender(ambiguousMail.headers, {
        principalAddresses: principalRecognizer(['taslim@principal.example']),
      }),
      gmail,
      at: new Date('2026-12-13T15:00:00.000Z'),
      isAutomatedMail: true,
      checkRateLimit: async () => false,
      browserRootDir: tmpRoot,
    });
    expect(ambigOutcome.kind).toBe('unmatched-recorded');
    expect((await coordinator.getErrand('errand-a'))?.effect_state).toBe('unknown');
    expect((await coordinator.getErrand('errand-b'))?.effect_state).toBe('unknown');

    // 2. Reference-matched confirmation for older errand A attributes to A and confirms A (not newer B).
    const refMail = parseGmailMessage(
      buildParsedGmailMessage({
        id: 'gm-ref-a-1',
        from: 'tickets@tix.example',
        to: 'soji.web@assistant.example',
        subject: 'Order confirmed — TIX-11111',
        text: 'Order confirmed for reference TIX-11111.',
        html: '<p>Order confirmed for reference TIX-11111.</p>',
        authHeader: auth,
        extraHeaders: [{ name: 'Auto-Submitted', value: 'auto-generated' }],
      }),
    );
    const refOutcome = await interceptBrowserReceiptMail({
      mail: refMail,
      verdict: authenticateSender(refMail.headers, {
        principalAddresses: principalRecognizer(['taslim@principal.example']),
      }),
      gmail,
      at: new Date('2026-12-13T15:01:00.000Z'),
      isAutomatedMail: true,
      checkRateLimit: async () => false,
      browserRootDir: tmpRoot,
    });
    expect(refOutcome).toMatchObject({ kind: 'captured', errandId: 'errand-a' });
    expect((await coordinator.getErrand('errand-a'))?.effect_state).toBe('confirmed');
    expect((await coordinator.getErrand('errand-b'))?.effect_state).toBe('unknown');

    // 3. Stale attempt race: attempt 1's receipt arrives, but during capture the principal starts attempt 2.
    const racingGmail: GmailApi = {
      ...gmail,
      getMessage: async () => {
        await db.run(
          `UPDATE gws_ea_browser_errands
           SET effect_state = 'unknown', effect_attempt_id = 'att-b-2', control_epoch = control_epoch + 1
           WHERE id = 'errand-b'`,
        );
        return undefined;
      },
    };
    const staleMail = parseGmailMessage(
      buildParsedGmailMessage({
        id: 'gm-stale-b-1',
        from: 'tickets@tix.example',
        to: 'soji.web@assistant.example',
        subject: 'Order confirmed — TIX-22222',
        text: 'Order confirmed for reference TIX-22222.',
        html: '<p>Confirmed TIX-22222</p>',
        authHeader: auth,
        extraHeaders: [{ name: 'Auto-Submitted', value: 'auto-generated' }],
      }),
    );
    const staleOutcome = await interceptBrowserReceiptMail({
      mail: staleMail,
      verdict: authenticateSender(staleMail.headers, {
        principalAddresses: principalRecognizer(['taslim@principal.example']),
      }),
      gmail: racingGmail,
      at: new Date('2026-12-13T15:02:00.000Z'),
      isAutomatedMail: true,
      checkRateLimit: async () => false,
      browserRootDir: tmpRoot,
    });
    expect(staleOutcome).toMatchObject({ kind: 'captured', errandId: 'errand-b' });
    // Attempt 2 must NOT be confirmed by attempt 1's receipt.
    expect((await coordinator.getErrand('errand-b'))?.effect_state).toBe('unknown');
    expect((await coordinator.getErrand('errand-b'))?.effect_attempt_id).toBe('att-b-2');
  });

  it('resumes unfinished post-commit proof and main notification on replay and scrubs merchant URLs from subject', async () => {
    const db = getDb();
    const coordinator = new ErrandControlCoordinator(db);
    await coordinator.createErrand({
      id: 'errand-replay-1',
      threadId: 'thr-replay-1',
      sourceAgentGroupId: 'ag-main',
      isMainDelegator: true,
      title: 'Replay tickets',
      goal: 'Buy tickets',
      identityContext: 'assistant',
      mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
    });
    await db.run(
      `UPDATE gws_ea_browser_errands
       SET effect_state = 'unknown', effect_attempt_id = 'att-replay-1'
       WHERE id = 'errand-replay-1'`,
    );
    const subjectWithSecret = 'Order confirmed https://tickets.example/claim?tok=secret-in-subject';
    await db.run(
      `INSERT INTO gws_ea_browser_receipts (
         id, errand_id, matched_status, gmail_message_id, merchant_domain, sender_address,
         recipient_address, subject, received_at, scrubbed_text, proof_attempt_id,
         proof_recorded_at, main_notified_at, created_at
       ) VALUES ('rcpt-replay-1', 'errand-replay-1', 'matched', 'gm-replay-1', 'tix.example',
         'tickets@tix.example', 'soji.web@assistant.example', ?, '2026-12-13T15:00:00.000Z',
         'Paid', 'att-replay-1', NULL, NULL, '2026-12-13T15:00:00.000Z')`,
      subjectWithSecret,
    );

    const { gmail } = makeFakeGmail(new Map());
    const replayMail = parseGmailMessage(
      buildParsedGmailMessage({
        id: 'gm-replay-1',
        from: 'tickets@tix.example',
        to: 'soji.web@assistant.example',
        subject: subjectWithSecret,
        text: 'Paid',
        html: '<p>Paid</p>',
        authHeader: 'mx.google.com; dkim=pass header.d=tix.example; dmarc=pass header.from=tix.example',
      }),
    );
    const outcome = await interceptBrowserReceiptMail({
      mail: replayMail,
      verdict: authenticateSender(replayMail.headers, {
        principalAddresses: principalRecognizer(['taslim@principal.example']),
      }),
      gmail,
      at: new Date('2026-12-13T15:05:00.000Z'),
      isAutomatedMail: true,
      checkRateLimit: async () => false,
      browserRootDir: tmpRoot,
    });
    expect(outcome).toEqual({ kind: 'captured', receiptId: 'rcpt-replay-1', errandId: 'errand-replay-1' });
    expect((await coordinator.getErrand('errand-replay-1'))?.effect_state).toBe('confirmed');

    const row = await db.get<BrowserReceiptDbRow>(
      'SELECT * FROM gws_ea_browser_receipts WHERE id = ?',
      'rcpt-replay-1',
    );
    expect(row?.subject).toBe(subjectWithSecret);
    expect(row?.proof_recorded_at).not.toBeNull();
    expect(row?.main_notified_at).not.toBeNull();

    const mainSessions = await getSessionsByAgentGroup('ag-main');
    const inDb = new Database(inboundDbPath('ag-main', mainSessions[0]!.id), { readonly: true });
    const note = inDb.prepare('SELECT content FROM messages_in WHERE id = ?').get('browser-receipt-rcpt-replay-1') as
      { content: string } | undefined;
    inDb.close();
    expect(note?.content).toBeDefined();
    expect(note!.content).not.toContain('secret-in-subject');
    expect(note!.content).toContain('<<<EXTERNAL_UNTRUSTED_CONTENT');
    expect(note!.content).toContain('[link saved on browser page — tickets.example]');
  });

  it('accounts for preview and attachment bytes in disk quota, marks evicted/denied attachments unavailable, cleans staged dirs on pre-commit races, and preserves distinct same-name same-size PDFs', async () => {
    const db = getDb();
    const coordinator = new ErrandControlCoordinator(db);
    await coordinator.createErrand({
      id: 'errand-quota-1',
      threadId: 'thr-quota-1',
      sourceAgentGroupId: 'ag-main',
      isMainDelegator: true,
      title: 'Quota test',
      goal: 'Tickets',
      identityContext: 'assistant',
      mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
    });
    await coordinator.updateErrandLocation('errand-quota-1', { currentUrl: 'https://tix.example/order' });

    const pdfA = Buffer.from('%PDF-1.4 ticket-AAAA-0001');
    const pdfB = Buffer.from('%PDF-1.4 ticket-BBBB-0002');
    expect(pdfA.byteLength).toBe(pdfB.byteLength);

    const rawTwoPdfs = buildRawReceiptMime({
      from: 'tickets@tix.example',
      to: 'soji.web@assistant.example',
      subject: 'Your tickets',
      html: '<p>Two tickets</p>',
      text: 'Two tickets',
      attachments: [
        { filename: 'ticket.pdf', contentType: 'application/pdf', bytes: pdfA },
        { filename: 'ticket.pdf', contentType: 'application/pdf', bytes: pdfB },
      ],
    });
    const { gmail: gmailTwo } = makeFakeGmail(new Map([['gm-dupname-1', rawTwoPdfs]]));
    const mailTwo = parseGmailMessage(
      buildParsedGmailMessage({
        id: 'gm-dupname-1',
        from: 'tickets@tix.example',
        to: 'soji.web@assistant.example',
        subject: 'Your tickets',
        text: 'Two tickets',
        html: '<p>Two tickets</p>',
        authHeader: 'mx.google.com; dkim=pass header.d=tix.example; dmarc=pass header.from=tix.example',
        attachments: [
          { filename: 'ticket.pdf', mimeType: 'application/pdf', bytes: pdfA },
          { filename: 'ticket.pdf', mimeType: 'application/pdf', bytes: pdfB },
        ],
      }),
    );
    const twoOutcome = await interceptBrowserReceiptMail({
      mail: mailTwo,
      verdict: authenticateSender(mailTwo.headers, {
        principalAddresses: principalRecognizer(['taslim@principal.example']),
      }),
      gmail: gmailTwo,
      at: new Date('2026-12-13T15:00:00.000Z'),
      isAutomatedMail: true,
      checkRateLimit: async () => false,
      browserRootDir: tmpRoot,
    });
    expect(twoOutcome.kind).toBe('captured');
    if (twoOutcome.kind !== 'captured') throw new Error('expected captured');
    const twoRow = await db.get<BrowserReceiptDbRow>(
      'SELECT * FROM gws_ea_browser_receipts WHERE id = ?',
      twoOutcome.receiptId,
    );
    const twoAtts = JSON.parse(twoRow!.attachments_json) as ReceiptAttachmentMeta[];
    expect(twoAtts).toHaveLength(2);
    expect(twoAtts[0]!.id).not.toBe(twoAtts[1]!.id);
    expect(twoAtts.every((a) => a.savedLocally)).toBe(true);

    // Receipt with raw fetch failure still charges preview + PDF bytes against quota and evicts earlier receipt.
    const bigLocalPdf = Buffer.alloc(1500, 0x42);
    const { gmail: gmailNoRaw } = makeFakeGmail(new Map());
    const mailNoRaw = parseGmailMessage(
      buildParsedGmailMessage({
        id: 'gm-noraw-1',
        from: 'tickets@tix.example',
        to: 'soji.web@assistant.example',
        subject: 'Receipt without raw',
        text: 'Receipt',
        html: '<p>Receipt preview</p>',
        authHeader: 'mx.google.com; dkim=pass header.d=tix.example; dmarc=pass header.from=tix.example',
        attachments: [{ filename: 'receipt.pdf', mimeType: 'application/pdf', bytes: bigLocalPdf }],
      }),
    );
    const noRawOutcome = await interceptBrowserReceiptMail({
      mail: mailNoRaw,
      verdict: authenticateSender(mailNoRaw.headers, {
        principalAddresses: principalRecognizer(['taslim@principal.example']),
      }),
      gmail: gmailNoRaw,
      at: new Date('2026-12-13T15:05:00.000Z'),
      isAutomatedMail: true,
      checkRateLimit: async () => false,
      browserRootDir: tmpRoot,
      maxTotalBytes: 3_000,
    });
    expect(noRawOutcome.kind).toBe('captured');
    if (noRawOutcome.kind !== 'captured') throw new Error('expected captured');
    const noRawRow = await db.get<BrowserReceiptDbRow>(
      'SELECT * FROM gws_ea_browser_receipts WHERE id = ?',
      noRawOutcome.receiptId,
    );
    expect(noRawRow!.raw_mime_bytes).toBe(0);
    expect(noRawRow!.disk_bytes).toBeGreaterThanOrEqual(bigLocalPdf.byteLength);

    // First receipt was evicted: disk_bytes = 0, savedLocally = false, and file download returns undefined.
    const evictedRow = await db.get<BrowserReceiptDbRow>(
      'SELECT * FROM gws_ea_browser_receipts WHERE id = ?',
      twoOutcome.receiptId,
    );
    expect(evictedRow!.disk_bytes).toBe(0);
    const evictedAtts = JSON.parse(evictedRow!.attachments_json) as ReceiptAttachmentMeta[];
    expect(evictedAtts.every((a) => a.savedLocally === false)).toBe(true);
    expect(
      await readReceiptAttachmentFile('errand-quota-1', twoOutcome.receiptId, twoAtts[0]!.id, tmpRoot),
    ).toBeUndefined();

    // Receipt exceeding maxTotalBytes writes zero files and does NOT advertise "Attachments saved privately".
    const overQuotaMail = parseGmailMessage(
      buildParsedGmailMessage({
        id: 'gm-overquota-1',
        from: 'tickets@tix.example',
        to: 'soji.web@assistant.example',
        subject: 'Over quota receipt',
        text: 'Receipt',
        html: '<p>Too big</p>',
        authHeader: 'mx.google.com; dkim=pass header.d=tix.example; dmarc=pass header.from=tix.example',
        attachments: [{ filename: 'huge.pdf', mimeType: 'application/pdf', bytes: Buffer.alloc(5000, 0x43) }],
      }),
    );
    const overOutcome = await interceptBrowserReceiptMail({
      mail: overQuotaMail,
      verdict: authenticateSender(overQuotaMail.headers, {
        principalAddresses: principalRecognizer(['taslim@principal.example']),
      }),
      gmail: gmailNoRaw,
      at: new Date('2026-12-13T15:06:00.000Z'),
      isAutomatedMail: true,
      checkRateLimit: async () => false,
      browserRootDir: tmpRoot,
      maxTotalBytes: 1_000,
    });
    expect(overOutcome.kind).toBe('captured');
    if (overOutcome.kind !== 'captured') throw new Error('expected captured');
    const overRow = await db.get<BrowserReceiptDbRow>(
      'SELECT * FROM gws_ea_browser_receipts WHERE id = ?',
      overOutcome.receiptId,
    );
    expect(overRow!.disk_bytes).toBe(0);
    expect(overRow!.sanitized_html_path).toBeNull();
    expect(fs.existsSync(path.join(tmpRoot, 'receipts', overOutcome.receiptId))).toBe(false);
    const mainSessions = await getSessionsByAgentGroup('ag-main');
    const inDb = new Database(inboundDbPath('ag-main', mainSessions[0]!.id), { readonly: true });
    const overNote = inDb
      .prepare('SELECT content FROM messages_in WHERE id = ?')
      .get(`browser-receipt-${overOutcome.receiptId}`) as { content: string } | undefined;
    inDb.close();
    expect(overNote?.content).not.toContain('Attachments saved privately');

    // Pre-commit unique race cleans up staged directory on disk.
    const receiptsBeforeRace = new Set(fs.readdirSync(path.join(tmpRoot, 'receipts')));
    const racingGmail: GmailApi = {
      ...gmailNoRaw,
      getMessage: async () => {
        await db.run(
          `INSERT INTO gws_ea_browser_receipts (
             id, errand_id, matched_status, gmail_message_id, merchant_domain, sender_address,
             recipient_address, subject, received_at, scrubbed_text, main_notified_at, created_at
           ) VALUES ('rcpt-winner-1', 'errand-quota-1', 'matched', 'gm-race-stage-1', 'tix.example',
             'tickets@tix.example', 'soji.web@assistant.example', 'Race', '2026-12-13T15:07:00.000Z',
             'Race', '2026-12-13T15:07:00.000Z', '2026-12-13T15:07:00.000Z')`,
        );
        return undefined;
      },
    };
    const raceMail = parseGmailMessage(
      buildParsedGmailMessage({
        id: 'gm-race-stage-1',
        from: 'tickets@tix.example',
        to: 'soji.web@assistant.example',
        subject: 'Order confirmed',
        text: 'Race',
        html: '<p>Race preview</p>',
        authHeader: 'mx.google.com; dkim=pass header.d=tix.example; dmarc=pass header.from=tix.example',
      }),
    );
    const raceOutcome = await interceptBrowserReceiptMail({
      mail: raceMail,
      verdict: authenticateSender(raceMail.headers, {
        principalAddresses: principalRecognizer(['taslim@principal.example']),
      }),
      gmail: racingGmail,
      at: new Date('2026-12-13T15:07:00.000Z'),
      isAutomatedMail: true,
      checkRateLimit: async () => false,
      browserRootDir: tmpRoot,
    });
    expect(raceOutcome).toEqual({ kind: 'captured', receiptId: 'rcpt-winner-1', errandId: 'errand-quota-1' });
    const receiptsAfterRace = new Set(fs.readdirSync(path.join(tmpRoot, 'receipts')));
    expect([...receiptsAfterRace].filter((dir) => !receiptsBeforeRace.has(dir))).toEqual([]);
  });

  it('bounds sanitizeReceiptHtml output size across repeated CID images while closing tags cleanly', () => {
    const bigPng = Buffer.concat([VALID_PNG, Buffer.alloc(12_000, 0x00)]);
    const cidMap = new Map([['qr@tix.example', { mimeType: 'image/png' as const, data: bigPng }]]);
    const repeatedHtml = `<div>${Array.from({ length: 20 }, () => '<p><img src="cid:qr@tix.example" alt="QR"></p>').join('')}</div>`;
    const rendered = sanitizeReceiptHtml(repeatedHtml, cidMap, { maxOutputBytes: 25_000 });
    expect(Buffer.byteLength(rendered, 'utf8')).toBeLessThanOrEqual(25_000);
    expect(rendered).toContain('data:image/png;base64,');
    expect(rendered.endsWith('</body>\n</html>')).toBe(true);
    expect((rendered.match(/<div/gu) ?? []).length).toBe((rendered.match(/<\/div>/gu) ?? []).length);
  });

  it('filters disallowed parts inside MIME containers, includes scrubbed text when only attachments fit, forwards application/ics as text/calendar, and rejects expired unmatched handles', async () => {
    const db = getDb();
    const baseRow: BrowserReceiptDbRow = {
      id: 'rcpt-mime-1',
      errand_id: 'errand-mime-1',
      matched_status: 'matched',
      gmail_message_id: 'gm-mime-1',
      rfc822_message_id: '<mime@tix.example>',
      merchant_domain: 'tix.example',
      sender_address: 'tickets@tix.example',
      recipient_address: 'soji.web@assistant.example',
      subject: 'Your itinerary',
      received_at: '2026-12-13T15:00:00.000Z',
      raw_mime_path: null,
      raw_mime_bytes: 0,
      disk_bytes: 0,
      sanitized_html_path: null,
      scrubbed_text: 'Scrubbed fallback confirmation text #9912',
      links_json: '[]',
      attachments_json: '[]',
      proof_attempt_id: null,
      proof_recorded_at: null,
      main_notified_at: null,
      forward_target_email: null,
      forward_rfc822_message_id: null,
      forward_message_id: null,
      forwarded_at: null,
      created_at: '2026-12-13T15:00:00.000Z',
      expires_at: null,
    };

    // 1. Disallowed .svg hidden inside multipart/related is stripped while keeping text/html + valid PNG.
    const nestedEvilRaw = Buffer.from(
      [
        'From: tickets@tix.example',
        'To: soji.web@assistant.example',
        'Subject: Your itinerary',
        'MIME-Version: 1.0',
        'Content-Type: multipart/related; boundary="rel_evil"',
        '',
        '--rel_evil',
        'Content-Type: text/html; charset=UTF-8',
        '',
        '<p>Hello</p><img src="cid:qr@tix.example">',
        '--rel_evil',
        'Content-Type: image/png; name="qr.png"',
        'Content-Transfer-Encoding: base64',
        'Content-ID: <qr@tix.example>',
        'Content-Disposition: inline; filename="qr.png"',
        '',
        VALID_PNG.toString('base64'),
        '--rel_evil',
        'Content-Type: image/svg+xml; name="evil.svg"',
        'Content-Disposition: inline; filename="evil.svg"',
        '',
        '<svg onload="alert(1)"/>',
        '--rel_evil--',
      ].join('\r\n'),
      'utf8',
    );
    const filteredRel = composeForwardedReceiptMime({
      row: baseRow,
      rawMime: nestedEvilRaw,
      fromAddress: 'soji@assistant.example',
      toAddress: 'taslim@principal.example',
      rfc822MessageId: '<fwd-rel@assistant.example>',
      date: new Date('2026-12-13T15:05:00.000Z'),
    });
    const filteredRelStr = filteredRel.mime.toString('utf8');
    expect(filteredRelStr).toContain('Content-ID: <qr@tix.example>');
    expect(filteredRelStr).toContain('<p>Hello</p>');
    expect(filteredRelStr).not.toContain('evil.svg');
    expect(filteredRelStr).not.toContain('<svg');

    // 2. Oversized body with a small PDF includes PDF + scrubbed_text fallback + omission notice.
    const hugeBodyWithSmallPdf = buildRawReceiptMime({
      from: 'tickets@tix.example',
      to: 'soji.web@assistant.example',
      subject: 'Your itinerary',
      html: `<p>${'A'.repeat(20_000)}</p>`,
      text: 'A'.repeat(20_000),
      attachments: [
        {
          filename: 'invite.ics',
          contentType: 'application/ics',
          bytes: Buffer.from('BEGIN:VCALENDAR\r\nEND:VCALENDAR'),
        },
      ],
    });
    const bodyOmittedRes = composeForwardedReceiptMime({
      row: baseRow,
      rawMime: hugeBodyWithSmallPdf,
      fromAddress: 'soji@assistant.example',
      toAddress: 'taslim@principal.example',
      rfc822MessageId: '<fwd-body-omit@assistant.example>',
      date: new Date('2026-12-13T15:05:00.000Z'),
      maxBodyBytes: 2_000,
    });
    const bodyOmittedStr = bodyOmittedRes.mime.toString('utf8');
    expect(bodyOmittedStr).toContain('Content-Type: text/calendar');
    expect(bodyOmittedStr).toContain('Scrubbed fallback confirmation text #9912');
    expect(bodyOmittedStr).toContain('original email body could not be forwarded');
    expect(bodyOmittedStr).not.toContain('receipt.eml');

    // 3. Shared MIME classifier normalizes application/ics -> text/calendar.
    expect(canonicalAllowedReceiptAttachmentMime('invite.ics', 'application/ics')).toBe('text/calendar');

    // 4. Expired unmatched receipt rejected in hasReceiptInScope and forwardPrivateReceiptToPrincipal.
    await db.run(
      `INSERT INTO gws_ea_browser_receipts (
         id, errand_id, matched_status, gmail_message_id, merchant_domain, sender_address,
         recipient_address, subject, received_at, scrubbed_text, created_at, expires_at
       ) VALUES ('rcpt-expired-1', NULL, 'unmatched', 'gm-expired-1', 'tix.example', 'tickets@tix.example',
         'soji.web@assistant.example', 'Old receipt', '2026-11-01T00:00:00.000Z', '',
         '2026-11-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`,
    );
    const now = new Date('2026-12-13T15:00:00.000Z');
    expect(await hasReceiptInScope('unmatched', 'rcpt-expired-1', now)).toBe(false);
    const { gmail } = makeFakeGmail(new Map());
    const expiredForward = await forwardPrivateReceiptToPrincipal({
      receiptId: 'rcpt-expired-1',
      gmail,
      now: () => now,
    });
    expect(expiredForward).toMatchObject({ ok: false, code: 'not_found' });
  });

  it('tracks forward history independently per verified recipient and serializes concurrent sends for the same recipient', async () => {
    const db = getDb();
    await addPrincipalAddress('second@principal.example');
    const rawMime = buildRawReceiptMime({
      from: 'tickets@tix.example',
      to: 'soji.web@assistant.example',
      subject: 'Concert pass',
      html: '<p>Enjoy</p>',
      text: 'Enjoy',
    });

    let sendCalls = 0;
    const sentIndex: Array<{ id: string; threadId: string; rfcMessageId: string }> = [];
    const { gmail } = makeFakeGmail(new Map([['gm-multi-fwd-1', rawMime]]), {
      sentIndex,
      onSendRawMedia: async (mime) => {
        sendCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 25));
        const msgId = /Message-ID:\s*(<[^>\r\n]+>)/iu.exec(mime.toString('latin1'))?.[1] ?? `<s-${sendCalls}@x>`;
        const entry = { id: `sent-multi-${sendCalls}`, threadId: `thr-${sendCalls}`, rfcMessageId: msgId };
        sentIndex.push(entry);
        return { id: entry.id, threadId: entry.threadId };
      },
    });

    await db.run(
      `INSERT INTO gws_ea_browser_receipts (
         id, errand_id, matched_status, gmail_message_id, merchant_domain, sender_address,
         recipient_address, subject, received_at, scrubbed_text, created_at
       ) VALUES ('rcpt-multi-fwd-1', NULL, 'unmatched', 'gm-multi-fwd-1', 'tix.example', 'tickets@tix.example',
         'soji.web@assistant.example', 'Concert pass', '2026-12-13T15:00:00.000Z', 'Enjoy', '2026-12-13T15:00:00.000Z')`,
    );

    // Concurrent calls to recipient A serialize into exactly one Gmail send.
    const [a1, a2] = await Promise.all([
      forwardPrivateReceiptToPrincipal({
        receiptId: 'rcpt-multi-fwd-1',
        to: 'taslim@principal.example',
        gmail,
        browserRootDir: tmpRoot,
      }),
      forwardPrivateReceiptToPrincipal({
        receiptId: 'rcpt-multi-fwd-1',
        to: 'taslim@principal.example',
        gmail,
        browserRootDir: tmpRoot,
      }),
    ]);
    expect(sendCalls).toBe(1);
    expect(a1).toMatchObject({ ok: true, to: 'taslim@principal.example', gmailMessageId: 'sent-multi-1' });
    expect(a2).toMatchObject({ ok: true, to: 'taslim@principal.example', gmailMessageId: 'sent-multi-1' });

    // Forwarding to recipient B sends once to B.
    const b1 = await forwardPrivateReceiptToPrincipal({
      receiptId: 'rcpt-multi-fwd-1',
      to: 'second@principal.example',
      gmail,
      browserRootDir: tmpRoot,
    });
    expect(sendCalls).toBe(2);
    expect(b1).toMatchObject({
      ok: true,
      to: 'second@principal.example',
      gmailMessageId: 'sent-multi-2',
      alreadyForwarded: false,
    });

    // Retrying recipient A returns A's original completed send without sending a 3rd email.
    const aRetry = await forwardPrivateReceiptToPrincipal({
      receiptId: 'rcpt-multi-fwd-1',
      to: 'taslim@principal.example',
      gmail,
      browserRootDir: tmpRoot,
    });
    expect(sendCalls).toBe(2);
    expect(aRetry).toMatchObject({
      ok: true,
      to: 'taslim@principal.example',
      gmailMessageId: 'sent-multi-1',
      alreadyForwarded: true,
    });
  });

  it('validates and executes forwardToPrincipalHandler directly across invalid, forbidden, and happy-path requests', async () => {
    const db = getDb();
    const rawMime = buildRawReceiptMime({
      from: 'orders@tix.example',
      to: 'soji.web@assistant.example',
      subject: 'Your concert pass',
      html: '<p>Ticket ready</p><a href="https://tix.example/pass/1">Open pass</a>',
      text: 'Ticket ready',
    });
    const receiptDir = path.join(tmpRoot, 'receipts', 'rcpt-handler-1');
    fs.mkdirSync(receiptDir, { recursive: true, mode: 0o700 });
    const rawPath = path.join(receiptDir, 'raw.eml');
    fs.writeFileSync(rawPath, rawMime, { mode: 0o600 });

    await db.run(
      `INSERT INTO gws_ea_browser_receipts (
         id, errand_id, matched_status, gmail_message_id, merchant_domain, sender_address,
         recipient_address, subject, received_at, raw_mime_path, raw_mime_bytes, scrubbed_text, created_at
       ) VALUES ('rcpt-handler-1', NULL, 'unmatched', 'gm-handler-1', 'tix.example', 'orders@tix.example',
         'soji.web@assistant.example', 'Your concert pass', '2026-12-13T15:00:00.000Z', ?, ?, 'Ticket ready', '2026-12-13T15:00:00.000Z')`,
      rawPath,
      rawMime.byteLength,
    );

    const { gmail, sentMedia } = makeFakeGmail(new Map([['gm-handler-1', rawMime]]));
    setActiveInbox({
      gmail,
      setup: () => undefined,
      gmailAddress: async () => 'soji@assistant.example',
      knownGmailAddress: () => 'soji@assistant.example',
      now: () => new Date('2026-12-13T15:10:00.000Z'),
      sleep: async () => undefined,
      wakeSignIn: () => undefined,
    });

    const { session: mainSession } = await resolveSystemSession('ag-main', 'system:main:forward-handler-test');
    const readResponse = (
      reqId: string,
    ): { ok: boolean; data?: Record<string, unknown>; error?: { code: string; message: string } } => {
      const dbConn = new Database(inboundDbPath(mainSession.agent_group_id, mainSession.id), { readonly: true });
      const row = dbConn.prepare('SELECT content FROM messages_in WHERE id = ?').get(`action-resp-${reqId}`) as
        { content: string } | undefined;
      dbConn.close();
      expect(row).toBeDefined();
      const parsed = JSON.parse(row!.content) as {
        frame: { ok: boolean; data?: Record<string, unknown>; error?: { code: string; message: string } };
      };
      return parsed.frame;
    };

    // Invalid receipt_id format -> invalid-args.
    await forwardToPrincipalHandler({ requestId: 'fwd-bad-id', receipt_id: '../etc/passwd' }, mainSession);
    expect(readResponse('fwd-bad-id')).toMatchObject({ ok: false, error: { code: 'invalid-args' } });

    // Non-string `to` -> invalid-args.
    await forwardToPrincipalHandler(
      { requestId: 'fwd-bad-to', receipt_id: 'rcpt-handler-1', to: ['a@b.com'] },
      mainSession,
    );
    expect(readResponse('fwd-bad-to')).toMatchObject({ ok: false, error: { code: 'invalid-args' } });

    // Unverified external recipient -> forbidden.
    await forwardToPrincipalHandler(
      { requestId: 'fwd-evil-to', receipt_id: 'rcpt-handler-1', to: 'attacker@evil.example' },
      mainSession,
    );
    expect(readResponse('fwd-evil-to')).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    expect(sentMedia).toHaveLength(0);

    // Valid principal recipient -> snake_case success payload and single media upload.
    await forwardToPrincipalHandler(
      { requestId: 'fwd-ok', receipt_id: 'rcpt-handler-1', to: 'taslim@principal.example' },
      mainSession,
    );
    expect(readResponse('fwd-ok')).toMatchObject({
      ok: true,
      data: {
        receipt_id: 'rcpt-handler-1',
        to: 'taslim@principal.example',
        forwarded: true,
        already_forwarded: false,
      },
    });
    expect(sentMedia).toHaveLength(1);
  });

  it('recursively strips nested dangerous MIME parts, drops unparsed raw message/rfc822 fallback, and formats Received in local timezone', () => {
    const row: BrowserReceiptDbRow = {
      id: 'rcpt-nest-1',
      errand_id: 'errand-nest-1',
      matched_status: 'matched',
      gmail_message_id: 'gm-nest-1',
      rfc822_message_id: '<nest@tix.example>',
      merchant_domain: 'tix.example',
      sender_address: 'tickets@tix.example',
      recipient_address: 'soji.web@assistant.example',
      subject: 'Signed ticket receipt',
      received_at: '2026-12-13T15:00:00.000Z',
      raw_mime_path: null,
      raw_mime_bytes: 0,
      disk_bytes: 0,
      sanitized_html_path: null,
      scrubbed_text: 'Order #9921 confirmed for Lagos Jazz Night.',
      links_json: '[]',
      attachments_json: '[]',
      proof_attempt_id: null,
      proof_recorded_at: null,
      main_notified_at: null,
      forward_target_email: null,
      forward_rfc822_message_id: null,
      forward_message_id: null,
      forwarded_at: null,
      created_at: '2026-12-13T15:00:00.000Z',
      expires_at: null,
    };

    // Nested multipart/signed -> multipart/related containing safe HTML, inline PNG, malicious SVG/HTML/ZIP, and detached signature.
    const nestedSignedMime = Buffer.from(
      [
        'From: tickets@tix.example',
        'To: soji.web@assistant.example',
        'Subject: Signed ticket receipt',
        'MIME-Version: 1.0',
        'Content-Type: multipart/signed; boundary="sig_b"; protocol="application/pgp-signature"',
        '',
        '--sig_b',
        'Content-Type: multipart/related; boundary="rel_b"',
        '',
        '--rel_b',
        'Content-Type: text/html; charset=UTF-8',
        'Content-Transfer-Encoding: 8bit',
        '',
        '<p>Ticket #9921</p><img src="cid:qr-nested@tix.example">',
        '--rel_b',
        'Content-Type: image/png; name="qr.png"',
        'Content-Transfer-Encoding: base64',
        'Content-ID: <qr-nested@tix.example>',
        'Content-Disposition: inline; filename="qr.png"',
        '',
        VALID_PNG.toString('base64'),
        '--rel_b',
        'Content-Type: image/svg+xml; name="nested.svg"',
        'Content-Transfer-Encoding: 8bit',
        'Content-Disposition: inline; filename="nested.svg"',
        '',
        '<svg onload="alert(99)"/>',
        '--rel_b',
        'Content-Type: text/html; name="phish.html"',
        'Content-Transfer-Encoding: 8bit',
        'Content-Disposition: attachment; filename="phish.html"',
        '',
        '<script>evil()</script>',
        '--rel_b',
        'Content-Type: application/zip; name="payload.zip"',
        'Content-Transfer-Encoding: base64',
        'Content-Disposition: attachment; filename="payload.zip"',
        '',
        Buffer.from('PK\x03\x04evilzip', 'binary').toString('base64'),
        '--rel_b',
        'Content-Type: application/pdf; name="pass.pdf"',
        'Content-Transfer-Encoding: base64',
        'Content-Disposition: attachment; filename="pass.pdf"',
        '',
        Buffer.from('%PDF-1.4\n', 'utf8').toString('base64'),
        '--rel_b--',
        '--sig_b',
        'Content-Type: application/pgp-signature; name="signature.asc"',
        '',
        '-----BEGIN PGP SIGNATURE-----',
        '--sig_b--',
        '',
      ].join('\r\n'),
      'utf8',
    );

    const composed = composeForwardedReceiptMime({
      row,
      rawMime: nestedSignedMime,
      fromAddress: 'soji@assistant.example',
      fromDisplayName: 'Soji',
      toAddress: 'taslim@principal.example',
      rfc822MessageId: '<fwd-nest@assistant.example>',
      date: new Date('2026-12-13T15:05:00.000Z'),
      timezone: 'America/New_York',
      browserLink: `https://${HOST}/browser/errand-nest-1`,
    });
    const out = composed.mime.toString('utf8');
    expect(out).toContain('Ticket #9921');
    expect(out).toContain('Content-ID: <qr-nested@tix.example>');
    expect(out).toContain('pass.pdf');
    expect(out).not.toContain('nested.svg');
    expect(out).not.toContain('alert(99)');
    expect(out).not.toContain('phish.html');
    expect(out).not.toContain('payload.zip');
    expect(out).not.toContain('BEGIN PGP SIGNATURE');
    expect(out).not.toContain('Received: 2026-12-13T15:00:00.000Z');
    expect(out).toContain('10:00');

    // Malformed / unparseable raw MIME falls back to scrubbed text + browser link rather than message/rfc822 attachment.
    const unparseableRaw = Buffer.from('raw-payload-without-header-separator-<script>bad()</script>', 'utf8');
    const fallbackComposed = composeForwardedReceiptMime({
      row,
      rawMime: unparseableRaw,
      fromAddress: 'soji@assistant.example',
      fromDisplayName: 'Soji',
      toAddress: 'taslim@principal.example',
      rfc822MessageId: '<fwd-fallback@assistant.example>',
      date: new Date('2026-12-13T15:05:00.000Z'),
      timezone: 'America/New_York',
      browserLink: `https://${HOST}/browser/errand-nest-1`,
    });
    const fallbackOut = fallbackComposed.mime.toString('utf8');
    expect(fallbackOut).not.toContain('message/rfc822');
    expect(fallbackOut).not.toContain('<script>bad()</script>');
    expect(fallbackOut).toContain('Order #9921 confirmed for Lagos Jazz Night.');
    expect(fallbackOut).toContain(`https://${HOST}/browser/errand-nest-1`);
  });

  it('recognizes MIME boundaries only on RFC 2046 delimiter lines with permitted trailing whitespace', () => {
    const boundary = 'b_42';
    const rawBody = Buffer.from(
      [
        `--${boundary} \t `,
        'Content-Type: text/plain; charset=UTF-8',
        '',
        `Keep inline mention of --${boundary} in the middle of a line.`,
        `--${boundary}_extended is also ordinary text, not a boundary.`,
        'Final confirmation line stays intact.',
        `--${boundary}\t`,
        'Content-Type: text/html; charset=UTF-8',
        '',
        `<p>Inline --${boundary}-- text stays intact too.</p>`,
        `--${boundary}--  `,
      ].join('\r\n'),
      'utf8',
    );
    const parts = splitMultipartParts(rawBody, boundary);
    expect(parts).toHaveLength(2);
    expect(parts[0]!.bodyBytes.toString('utf8')).toContain('Final confirmation line stays intact.');
    expect(parts[0]!.bodyBytes.toString('utf8')).toContain(`--${boundary}_extended`);
    expect(parts[1]!.bodyBytes.toString('utf8')).toContain(`Inline --${boundary}-- text stays intact too.`);
  });

  it('keeps failed receipt removals tracked and retryable in quota eviction and expiry pruning', async () => {
    const db = getDb();
    const coordinator = new ErrandControlCoordinator(db);
    await coordinator.createErrand({
      id: 'errand-rm-fail',
      threadId: 'thr-rm-fail',
      sourceAgentGroupId: 'ag-main',
      isMainDelegator: true,
      title: 'Removal failure errand',
      goal: 'Test rm failures',
      identityContext: 'assistant',
      mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
    });
    await coordinator.updateErrandLocation('errand-rm-fail', { currentUrl: 'https://tix.example/order' });

    const auth = 'mx.google.com; dkim=pass header.d=tix.example; dmarc=pass header.from=tix.example';
    const pdfA = Buffer.alloc(1_800, 0x41);
    const { gmail } = makeFakeGmail(new Map());
    const firstMail = parseGmailMessage(
      buildParsedGmailMessage({
        id: 'gm-rm-first',
        from: 'tickets@tix.example',
        to: 'soji.web@assistant.example',
        subject: 'First receipt',
        text: 'Order confirmed',
        html: '<p>First receipt</p>',
        authHeader: auth,
        attachments: [{ filename: 'first.pdf', mimeType: 'application/pdf', bytes: pdfA }],
      }),
    );
    const firstOutcome = await interceptBrowserReceiptMail({
      mail: firstMail,
      verdict: authenticateSender(firstMail.headers, {
        principalAddresses: principalRecognizer(['taslim@principal.example']),
      }),
      gmail,
      at: new Date('2026-12-13T15:00:00.000Z'),
      isAutomatedMail: true,
      checkRateLimit: async () => false,
      browserRootDir: tmpRoot,
      maxTotalBytes: 3_500,
    });
    expect(firstOutcome.kind).toBe('captured');
    if (firstOutcome.kind !== 'captured') throw new Error('expected captured');
    const firstBefore = await db.get<BrowserReceiptDbRow>(
      'SELECT * FROM gws_ea_browser_receipts WHERE id = ?',
      firstOutcome.receiptId,
    );
    const firstAtt = (JSON.parse(firstBefore!.attachments_json) as ReceiptAttachmentMeta[])[0]!;
    expect(firstBefore!.disk_bytes).toBeGreaterThanOrEqual(pdfA.byteLength);

    // Second receipt needs eviction, but rm fails: first receipt stays tracked and second declines staging.
    const secondMail = parseGmailMessage(
      buildParsedGmailMessage({
        id: 'gm-rm-second',
        from: 'tickets@tix.example',
        to: 'soji.web@assistant.example',
        subject: 'Second receipt',
        text: 'Order confirmed',
        html: '<p>Second receipt</p>',
        authHeader: auth,
        attachments: [{ filename: 'second.pdf', mimeType: 'application/pdf', bytes: Buffer.alloc(1_800, 0x42) }],
      }),
    );
    const secondOutcome = await interceptBrowserReceiptMail({
      mail: secondMail,
      verdict: authenticateSender(secondMail.headers, {
        principalAddresses: principalRecognizer(['taslim@principal.example']),
      }),
      gmail,
      at: new Date('2026-12-13T15:05:00.000Z'),
      isAutomatedMail: true,
      checkRateLimit: async () => false,
      browserRootDir: tmpRoot,
      maxTotalBytes: 3_500,
      removeDir: async () => {
        throw new Error('EBUSY');
      },
    });
    expect(secondOutcome.kind).toBe('captured');
    if (secondOutcome.kind !== 'captured') throw new Error('expected captured');

    const firstAfter = await db.get<BrowserReceiptDbRow>(
      'SELECT * FROM gws_ea_browser_receipts WHERE id = ?',
      firstOutcome.receiptId,
    );
    expect(firstAfter!.disk_bytes).toBe(firstBefore!.disk_bytes);
    expect(firstAfter!.sanitized_html_path).toBe(firstBefore!.sanitized_html_path);
    expect(
      await readReceiptAttachmentFile('errand-rm-fail', firstOutcome.receiptId, firstAtt.id, tmpRoot),
    ).toBeDefined();

    const secondRow = await db.get<BrowserReceiptDbRow>(
      'SELECT * FROM gws_ea_browser_receipts WHERE id = ?',
      secondOutcome.receiptId,
    );
    expect(secondRow!.disk_bytes).toBe(0);
    expect(secondRow!.sanitized_html_path).toBeNull();
    expect((JSON.parse(secondRow!.attachments_json) as ReceiptAttachmentMeta[])[0]!.savedLocally).toBe(false);

    // Expiry pruning also keeps a row tracked when directory removal fails, then deletes once removal succeeds.
    const expiredDir = path.join(tmpRoot, 'receipts', 'rcpt-exp-rm-1');
    fs.mkdirSync(expiredDir, { recursive: true });
    const expiredRawPath = path.join(expiredDir, 'raw.eml');
    fs.writeFileSync(expiredRawPath, 'raw');
    await db.run(
      `INSERT INTO gws_ea_browser_receipts (
         id, errand_id, matched_status, gmail_message_id, merchant_domain, sender_address,
         recipient_address, subject, received_at, raw_mime_path, raw_mime_bytes, disk_bytes,
         scrubbed_text, created_at, expires_at
       ) VALUES ('rcpt-exp-rm-1', NULL, 'unmatched', 'gm-exp-rm-1', 'tix.example', 'tickets@tix.example',
         'soji.web@assistant.example', 'Expired', '2026-11-01T00:00:00.000Z', ?, 3, 3, '',
         '2026-11-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`,
      expiredRawPath,
    );
    const pruneNow = new Date('2026-12-13T15:10:00.000Z');
    expect(
      await pruneExpiredUnmatchedReceipts(pruneNow, tmpRoot, async () => {
        throw new Error('EACCES');
      }),
    ).toBe(0);
    expect(await db.get('SELECT id FROM gws_ea_browser_receipts WHERE id = ?', 'rcpt-exp-rm-1')).toBeDefined();

    expect(await pruneExpiredUnmatchedReceipts(pruneNow, tmpRoot)).toBe(1);
    expect(await db.get('SELECT id FROM gws_ea_browser_receipts WHERE id = ?', 'rcpt-exp-rm-1')).toBeUndefined();
    expect(fs.existsSync(expiredDir)).toBe(false);
  });

  it('resolves duplicate capture races before evicting existing receipt files', async () => {
    const db = getDb();
    const coordinator = new ErrandControlCoordinator(db);
    await coordinator.createErrand({
      id: 'errand-dup-evict',
      threadId: 'thr-dup-evict',
      sourceAgentGroupId: 'ag-main',
      isMainDelegator: true,
      title: 'Duplicate eviction guard',
      goal: 'Guard existing files',
      identityContext: 'assistant',
      mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
    });
    await coordinator.updateErrandLocation('errand-dup-evict', { currentUrl: 'https://tix.example/order' });

    const auth = 'mx.google.com; dkim=pass header.d=tix.example; dmarc=pass header.from=tix.example';
    const { gmail: baseGmail } = makeFakeGmail(new Map());
    const keeperMail = parseGmailMessage(
      buildParsedGmailMessage({
        id: 'gm-keeper-1',
        from: 'tickets@tix.example',
        to: 'soji.web@assistant.example',
        subject: 'Order confirmed',
        text: 'Order confirmed',
        html: '<p>Keeper receipt</p>',
        authHeader: auth,
        attachments: [{ filename: 'keeper.pdf', mimeType: 'application/pdf', bytes: Buffer.alloc(2_000, 0x4b) }],
      }),
    );
    const keeperOutcome = await interceptBrowserReceiptMail({
      mail: keeperMail,
      verdict: authenticateSender(keeperMail.headers, {
        principalAddresses: principalRecognizer(['taslim@principal.example']),
      }),
      gmail: baseGmail,
      at: new Date('2026-12-13T15:00:00.000Z'),
      isAutomatedMail: true,
      checkRateLimit: async () => false,
      browserRootDir: tmpRoot,
      maxTotalBytes: 3_500,
    });
    expect(keeperOutcome.kind).toBe('captured');
    if (keeperOutcome.kind !== 'captured') throw new Error('expected captured');
    const keeperRowBefore = await db.get<BrowserReceiptDbRow>(
      'SELECT * FROM gws_ea_browser_receipts WHERE id = ?',
      keeperOutcome.receiptId,
    );
    const keeperAtt = (JSON.parse(keeperRowBefore!.attachments_json) as ReceiptAttachmentMeta[])[0]!;

    // Competing duplicate inserts the same gmail_message_id while the losing capture awaits raw MIME.
    const racingGmail: GmailApi = {
      ...baseGmail,
      getMessage: async () => {
        await db.run(
          `INSERT INTO gws_ea_browser_receipts (
             id, errand_id, matched_status, gmail_message_id, merchant_domain, sender_address,
             recipient_address, subject, received_at, scrubbed_text, main_notified_at, created_at
           ) VALUES ('rcpt-dup-winner', 'errand-dup-evict', 'matched', 'gm-dup-race-1', 'tix.example',
             'tickets@tix.example', 'soji.web@assistant.example', 'Dup', '2026-12-13T15:05:00.000Z',
             'Dup', '2026-12-13T15:05:00.000Z', '2026-12-13T15:05:00.000Z')`,
        );
        return undefined;
      },
    };
    const loserMail = parseGmailMessage(
      buildParsedGmailMessage({
        id: 'gm-dup-race-1',
        from: 'tickets@tix.example',
        to: 'soji.web@assistant.example',
        subject: 'Order confirmed',
        text: 'Dup',
        html: `<p>${'X'.repeat(2_000)}</p>`,
        authHeader: auth,
      }),
    );
    const loserOutcome = await interceptBrowserReceiptMail({
      mail: loserMail,
      verdict: authenticateSender(loserMail.headers, {
        principalAddresses: principalRecognizer(['taslim@principal.example']),
      }),
      gmail: racingGmail,
      at: new Date('2026-12-13T15:05:00.000Z'),
      isAutomatedMail: true,
      checkRateLimit: async () => false,
      browserRootDir: tmpRoot,
      maxTotalBytes: 3_500,
    });
    expect(loserOutcome).toEqual({ kind: 'captured', receiptId: 'rcpt-dup-winner', errandId: 'errand-dup-evict' });

    // Existing keeper receipt must NOT have been evicted by the losing duplicate.
    const keeperRowAfter = await db.get<BrowserReceiptDbRow>(
      'SELECT * FROM gws_ea_browser_receipts WHERE id = ?',
      keeperOutcome.receiptId,
    );
    expect(keeperRowAfter!.disk_bytes).toBe(keeperRowBefore!.disk_bytes);
    expect(
      await readReceiptAttachmentFile('errand-dup-evict', keeperOutcome.receiptId, keeperAtt.id, tmpRoot),
    ).toBeDefined();
  });

  it('determines same-merchant uniqueness across all eligible errands beyond 50 rows', async () => {
    const db = getDb();
    const coordinator = new ErrandControlCoordinator(db);
    const baseMs = Date.parse('2026-12-10T10:00:00.000Z');

    // Errand A is the oldest (52nd most recently updated) on tix.example.
    await coordinator.createErrand({
      id: 'errand-win-a',
      threadId: 'thr-win-a',
      sourceAgentGroupId: 'ag-main',
      isMainDelegator: true,
      title: 'Older Tix errand',
      goal: 'Order A',
      identityContext: 'assistant',
      mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
    });
    await coordinator.updateErrandLocation('errand-win-a', { currentUrl: 'https://tix.example/checkout/a' });
    await db.run(
      'UPDATE gws_ea_browser_errands SET latest_facts_json = ?, updated_at = ? WHERE id = ?',
      JSON.stringify({ orderId: 'TIX-OLD-5100' }),
      new Date(baseMs).toISOString(),
      'errand-win-a',
    );

    // 50 newer errands on unrelated sites sit between A and B.
    for (let i = 1; i <= 50; i += 1) {
      const id = `errand-other-${i}`;
      await coordinator.createErrand({
        id,
        threadId: `thr-other-${i}`,
        sourceAgentGroupId: 'ag-main',
        isMainDelegator: true,
        title: `Other ${i}`,
        goal: `Other ${i}`,
        identityContext: 'assistant',
        mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
      });
      await coordinator.updateErrandLocation(id, { currentUrl: `https://shop-${i}.example/item` });
      await db.run(
        'UPDATE gws_ea_browser_errands SET updated_at = ? WHERE id = ?',
        new Date(baseMs + i * 60_000).toISOString(),
        id,
      );
    }

    // Errand B is the newest on tix.example.
    await coordinator.createErrand({
      id: 'errand-win-b',
      threadId: 'thr-win-b',
      sourceAgentGroupId: 'ag-main',
      isMainDelegator: true,
      title: 'Newer Tix errand',
      goal: 'Order B',
      identityContext: 'assistant',
      mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
    });
    await coordinator.updateErrandLocation('errand-win-b', { currentUrl: 'https://tix.example/checkout/b' });
    await db.run(
      'UPDATE gws_ea_browser_errands SET latest_facts_json = ?, updated_at = ? WHERE id = ?',
      JSON.stringify({ orderId: 'TIX-NEW-5200' }),
      new Date(baseMs + 60 * 60_000).toISOString(),
      'errand-win-b',
    );

    const { gmail } = makeFakeGmail(new Map());
    const auth = 'mx.google.com; dkim=pass header.d=tix.example; dmarc=pass header.from=tix.example';

    // Unreferenced confirmation must stay unmatched rather than misattributing to B.
    const unrefMail = parseGmailMessage(
      buildParsedGmailMessage({
        id: 'gm-window-unref',
        from: 'tickets@tix.example',
        to: 'soji.web@assistant.example',
        subject: 'Order confirmed',
        text: 'Your order is confirmed.',
        html: '<p>Confirmed</p>',
        authHeader: auth,
        extraHeaders: [{ name: 'Auto-Submitted', value: 'auto-generated' }],
      }),
    );
    const unrefOutcome = await interceptBrowserReceiptMail({
      mail: unrefMail,
      verdict: authenticateSender(unrefMail.headers, {
        principalAddresses: principalRecognizer(['taslim@principal.example']),
      }),
      gmail,
      at: new Date('2026-12-13T15:00:00.000Z'),
      isAutomatedMail: true,
      checkRateLimit: async () => false,
      browserRootDir: tmpRoot,
    });
    expect(unrefOutcome.kind).toBe('unmatched-recorded');

    // Referenced confirmation for the 52nd errand (A) still matches A accurately.
    const refOldMail = parseGmailMessage(
      buildParsedGmailMessage({
        id: 'gm-window-ref-a',
        from: 'tickets@tix.example',
        to: 'soji.web@assistant.example',
        subject: 'Order confirmed — TIX-OLD-5100',
        text: 'Order confirmed for TIX-OLD-5100.',
        html: '<p>Confirmed TIX-OLD-5100</p>',
        authHeader: auth,
        extraHeaders: [{ name: 'Auto-Submitted', value: 'auto-generated' }],
      }),
    );
    const refOldOutcome = await interceptBrowserReceiptMail({
      mail: refOldMail,
      verdict: authenticateSender(refOldMail.headers, {
        principalAddresses: principalRecognizer(['taslim@principal.example']),
      }),
      gmail,
      at: new Date('2026-12-13T15:01:00.000Z'),
      isAutomatedMail: true,
      checkRateLimit: async () => false,
      browserRootDir: tmpRoot,
    });
    expect(refOldOutcome).toMatchObject({ kind: 'captured', errandId: 'errand-win-a' });
  });

  it('rejects earlier payment-intent references when confirming a newer unresolved attempt', async () => {
    const db = getDb();
    const coordinator = new ErrandControlCoordinator(db);
    await coordinator.createErrand({
      id: 'errand-att-iso',
      threadId: 'thr-att-iso',
      sourceAgentGroupId: 'ag-main',
      isMainDelegator: true,
      title: 'Multi-attempt Tix purchase',
      goal: 'Buy tickets',
      identityContext: 'assistant',
      mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
    });
    await coordinator.updateErrandLocation('errand-att-iso', { currentUrl: 'https://tix.example/checkout' });
    await db.run(
      `INSERT INTO sessions (id, agent_group_id, messaging_group_id, thread_id, agent_provider, status, container_status, last_active, created_at)
       VALUES ('sess-att-iso', 'ag-main', 'mg-dm', 'thr-att-iso', 'claude', 'active', 'idle', '2026-12-13T14:00:00.000Z', '2026-12-13T14:00:00.000Z')`,
    );
    // Earlier attempt A with TIX-11111, newer unresolved attempt B with TIX-22222.
    await db.run(
      `INSERT INTO gws_ea_browser_payment_intents (
         id, job_id, request_id, attempt_seq, site, provider_id, approval_mode, instrument_kind, state,
         cancel_requested, idempotency_key, external_request_id, facts_json, bounds_json, surface_json,
         created_at, updated_at
       ) VALUES (
         'pi-old-1', 'errand-att-iso', 'req-old-1', 1, 'tix.example', 'link', 'external', 'card', 'unconfirmed',
         0, 'idem-old-1', 'TIX-11111', ?, '{}', '{}', '2026-12-13T14:00:00.000Z', '2026-12-13T14:00:00.000Z'
       )`,
      JSON.stringify({ orderId: 'TIX-11111' }),
    );
    await db.run(
      `INSERT INTO gws_ea_browser_payment_intents (
         id, job_id, request_id, attempt_seq, site, provider_id, approval_mode, instrument_kind, state,
         cancel_requested, idempotency_key, external_request_id, facts_json, bounds_json, surface_json,
         created_at, updated_at
       ) VALUES (
         'pi-cur-2', 'errand-att-iso', 'req-cur-2', 2, 'tix.example', 'link', 'external', 'card', 'unconfirmed',
         0, 'idem-cur-2', 'TIX-22222', ?, '{}', '{}', '2026-12-13T14:10:00.000Z', '2026-12-13T14:10:00.000Z'
       )`,
      JSON.stringify({ orderId: 'TIX-22222' }),
    );
    // Even if latest_facts_json still carries the stale reference, it belongs to an earlier attempt.
    await db.run(
      `UPDATE gws_ea_browser_errands
       SET effect_state = 'unknown', effect_attempt_id = 'pi-cur-2', latest_facts_json = ?
       WHERE id = 'errand-att-iso'`,
      JSON.stringify({ orderId: 'TIX-11111' }),
    );

    const { gmail } = makeFakeGmail(new Map());
    const auth = 'mx.google.com; dkim=pass header.d=tix.example; dmarc=pass header.from=tix.example';

    // Late receipt for earlier attempt A (TIX-11111) must NOT confirm current attempt B.
    const oldReceipt = parseGmailMessage(
      buildParsedGmailMessage({
        id: 'gm-old-attempt-rcpt',
        from: 'tickets@tix.example',
        to: 'soji.web@assistant.example',
        subject: 'Order confirmed — TIX-11111',
        text: 'Order confirmed for reference TIX-11111.',
        html: '<p>Confirmed TIX-11111</p>',
        authHeader: auth,
        extraHeaders: [{ name: 'Auto-Submitted', value: 'auto-generated' }],
      }),
    );
    const oldOutcome = await interceptBrowserReceiptMail({
      mail: oldReceipt,
      verdict: authenticateSender(oldReceipt.headers, {
        principalAddresses: principalRecognizer(['taslim@principal.example']),
      }),
      gmail,
      at: new Date('2026-12-13T15:00:00.000Z'),
      isAutomatedMail: true,
      checkRateLimit: async () => false,
      browserRootDir: tmpRoot,
    });
    expect(oldOutcome).toMatchObject({ kind: 'captured', errandId: 'errand-att-iso' });
    expect((await coordinator.getErrand('errand-att-iso'))?.effect_state).toBe('unknown');

    // Receipt for current attempt B (TIX-22222) DOES confirm attempt B.
    const curReceipt = parseGmailMessage(
      buildParsedGmailMessage({
        id: 'gm-cur-attempt-rcpt',
        from: 'tickets@tix.example',
        to: 'soji.web@assistant.example',
        subject: 'Order confirmed — TIX-22222',
        text: 'Order confirmed for reference TIX-22222.',
        html: '<p>Confirmed TIX-22222</p>',
        authHeader: auth,
        extraHeaders: [{ name: 'Auto-Submitted', value: 'auto-generated' }],
      }),
    );
    const curOutcome = await interceptBrowserReceiptMail({
      mail: curReceipt,
      verdict: authenticateSender(curReceipt.headers, {
        principalAddresses: principalRecognizer(['taslim@principal.example']),
      }),
      gmail,
      at: new Date('2026-12-13T15:01:00.000Z'),
      isAutomatedMail: true,
      checkRateLimit: async () => false,
      browserRootDir: tmpRoot,
    });
    expect(curOutcome).toMatchObject({ kind: 'captured', errandId: 'errand-att-iso' });
    expect((await coordinator.getErrand('errand-att-iso'))?.effect_state).toBe('confirmed');
  });

  it('reclaims an abandoned same-process sending claim after a transient DB failure and reconciles without resending', async () => {
    const db = getDb();
    const rawMime = buildRawReceiptMime({
      from: 'tickets@tix.example',
      to: 'soji.web@assistant.example',
      subject: 'Boarding pass',
      html: '<p>Gate 4</p>',
      text: 'Gate 4',
    });

    await db.run(
      `INSERT INTO gws_ea_browser_receipts (
         id, errand_id, matched_status, gmail_message_id, merchant_domain, sender_address,
         recipient_address, subject, received_at, scrubbed_text, created_at
       ) VALUES ('rcpt-db-fail-1', NULL, 'unmatched', 'gm-db-fail-1', 'tix.example', 'tickets@tix.example',
         'soji.web@assistant.example', 'Boarding pass', '2026-12-13T15:00:00.000Z', 'Gate 4',
         '2026-12-13T15:00:00.000Z')`,
    );

    let sendCalls = 0;
    const sentIndex: Array<{ id: string; threadId: string; rfcMessageId: string }> = [];
    let failDbUpdates = false;
    const originalRun = db.run.bind(db);
    const runSpy = vi.spyOn(db, 'run').mockImplementation(async (sql, ...params) => {
      if (failDbUpdates && sql.includes('UPDATE gws_ea_browser_receipt_forwards')) {
        throw new Error('SQLITE_BUSY');
      }
      return originalRun(sql, ...params);
    });

    const { gmail } = makeFakeGmail(new Map([['gm-db-fail-1', rawMime]]), {
      sentIndex,
      onSendRawMedia: async (mime) => {
        sendCalls += 1;
        const msgId = /Message-ID:\s*(<[^>\r\n]+>)/iu.exec(mime.toString('latin1'))?.[1] ?? '<sent-db-fail@x>';
        sentIndex.push({ id: 'sent-db-fail-1', threadId: 'thr-db-fail-1', rfcMessageId: msgId });
        // Simulate DB outage right after Gmail accepts the message, breaking both sent and failed updates.
        failDbUpdates = true;
        return { id: 'sent-db-fail-1', threadId: 'thr-db-fail-1' };
      },
    });

    try {
      await expect(
        forwardPrivateReceiptToPrincipal({
          receiptId: 'rcpt-db-fail-1',
          to: 'taslim@principal.example',
          gmail,
          browserRootDir: tmpRoot,
        }),
      ).rejects.toThrow('SQLITE_BUSY');

      const stuckRow = await db.get<{ status: string }>(
        'SELECT status FROM gws_ea_browser_receipt_forwards WHERE receipt_id = ?',
        'rcpt-db-fail-1',
      );
      expect(stuckRow?.status).toBe('sending');

      // DB recovers: retry in the SAME process reclaims the abandoned claim and reconciles by Message-ID.
      failDbUpdates = false;
      const retry = await forwardPrivateReceiptToPrincipal({
        receiptId: 'rcpt-db-fail-1',
        to: 'taslim@principal.example',
        gmail,
        browserRootDir: tmpRoot,
      });
      expect(sendCalls).toBe(1);
      expect(retry).toMatchObject({
        ok: true,
        receiptId: 'rcpt-db-fail-1',
        gmailMessageId: 'sent-db-fail-1',
        alreadyForwarded: true,
      });
    } finally {
      runSpy.mockRestore();
    }
  });

  it('reports omitted attachment filenames from excluded multipart subtrees and preserves rebuilt multipart/related roots', () => {
    const baseRow: BrowserReceiptDbRow = {
      id: 'rcpt-mime-2',
      errand_id: 'errand-mime-2',
      matched_status: 'matched',
      gmail_message_id: 'gm-mime-2',
      rfc822_message_id: '<mime2@tix.example>',
      merchant_domain: 'tix.example',
      sender_address: 'tickets@tix.example',
      recipient_address: 'soji.web@assistant.example',
      subject: 'Your tickets',
      received_at: '2026-12-13T15:00:00.000Z',
      raw_mime_path: null,
      raw_mime_bytes: 0,
      disk_bytes: 0,
      sanitized_html_path: null,
      scrubbed_text: 'Your tickets are attached.',
      links_json: '[]',
      attachments_json: '[]',
      proof_attempt_id: null,
      proof_recorded_at: null,
      main_notified_at: null,
      forward_target_email: null,
      forward_rfc822_message_id: null,
      forward_message_id: null,
      forwarded_at: null,
      created_at: '2026-12-13T15:00:00.000Z',
      expires_at: null,
    };

    // 1. Nested multipart/mixed holding two PDFs exceeds remaining budget: both filenames are reported.
    const nestedTwoPdfsRaw = Buffer.from(
      [
        'From: tickets@tix.example',
        'To: soji.web@assistant.example',
        'Subject: Your tickets',
        'MIME-Version: 1.0',
        'Content-Type: multipart/mixed; boundary="outer_mix"',
        '',
        '--outer_mix',
        'Content-Type: text/plain; charset=UTF-8',
        '',
        'Enjoy the concert.',
        '--outer_mix',
        'Content-Type: multipart/mixed; boundary="inner_pdfs"',
        '',
        '--inner_pdfs',
        'Content-Type: application/pdf; name="ticket-1.pdf"',
        'Content-Disposition: attachment; filename="ticket-1.pdf"',
        'Content-Transfer-Encoding: base64',
        '',
        Buffer.alloc(1_500, 0x25).toString('base64'),
        '--inner_pdfs',
        'Content-Type: application/pdf; name="ticket-2.pdf"',
        'Content-Disposition: attachment; filename="ticket-2.pdf"',
        'Content-Transfer-Encoding: base64',
        '',
        Buffer.alloc(1_500, 0x26).toString('base64'),
        '--inner_pdfs--',
        '--outer_mix--',
      ].join('\r\n'),
      'utf8',
    );
    const omittedSubtree = composeForwardedReceiptMime({
      row: baseRow,
      rawMime: nestedTwoPdfsRaw,
      fromAddress: 'soji@assistant.example',
      toAddress: 'taslim@principal.example',
      rfc822MessageId: '<fwd-nested@assistant.example>',
      date: new Date('2026-12-13T15:05:00.000Z'),
      maxBodyBytes: 500,
    });
    expect(omittedSubtree.omittedAttachments).toEqual(['ticket-1.pdf', 'ticket-2.pdf']);
    const omittedSubtreeStr = omittedSubtree.mime.toString('utf8');
    expect(omittedSubtreeStr).toContain('ticket-1.pdf');
    expect(omittedSubtreeStr).toContain('ticket-2.pdf');

    // 2. Rebuilt multipart/related preserves `start` and `type` when the original HTML root follows a QR image.
    const relatedStartAfterQr = Buffer.from(
      [
        'From: tickets@tix.example',
        'To: soji.web@assistant.example',
        'Subject: Your tickets',
        'MIME-Version: 1.0',
        'Content-Type: multipart/related; type="text/html"; start="<body@tix.example>"; boundary="rel_start"',
        '',
        '--rel_start',
        'Content-Type: image/png; name="qr.png"',
        'Content-Transfer-Encoding: base64',
        'Content-ID: <qr@tix.example>',
        'Content-Disposition: inline; filename="qr.png"',
        '',
        VALID_PNG.toString('base64'),
        '--rel_start',
        'Content-Type: text/html; charset=UTF-8',
        'Content-ID: <body@tix.example>',
        '',
        '<p>Show this QR</p><img src="cid:qr@tix.example">',
        '--rel_start',
        'Content-Type: image/svg+xml; name="drop.svg"',
        'Content-Disposition: inline; filename="drop.svg"',
        '',
        '<svg onload="alert(1)"/>',
        '--rel_start--',
      ].join('\r\n'),
      'utf8',
    );
    const rebuiltRel = composeForwardedReceiptMime({
      row: baseRow,
      rawMime: relatedStartAfterQr,
      fromAddress: 'soji@assistant.example',
      toAddress: 'taslim@principal.example',
      rfc822MessageId: '<fwd-rel-root@assistant.example>',
      date: new Date('2026-12-13T15:05:00.000Z'),
    });
    const outerParsed = splitRawMimeMessage(rebuiltRel.mime);
    expect(outerParsed?.boundary).toBeDefined();
    const outerChildren = splitMultipartParts(outerParsed!.bodyBytes, outerParsed!.boundary!);
    const relatedChild = outerChildren.find((child) => child.mimeType === 'multipart/related');
    expect(relatedChild).toBeDefined();
    expect(relatedChild!.contentType).toContain('type="text/html"');
    expect(relatedChild!.contentType).toContain('start="<body@tix.example>"');

    // 3. When the original `start` root is dropped and the surviving HTML has no Content-ID, HTML moves to index 0.
    const relatedDroppedRoot = Buffer.from(
      [
        'From: tickets@tix.example',
        'To: soji.web@assistant.example',
        'Subject: Your tickets',
        'MIME-Version: 1.0',
        'Content-Type: multipart/related; type="image/svg+xml"; start="<evil@tix.example>"; boundary="rel_drop"',
        '',
        '--rel_drop',
        'Content-Type: image/svg+xml; name="evil.svg"',
        'Content-ID: <evil@tix.example>',
        '',
        '<svg/>',
        '--rel_drop',
        'Content-Type: image/png; name="qr.png"',
        'Content-Transfer-Encoding: base64',
        'Content-ID: <qr@tix.example>',
        '',
        VALID_PNG.toString('base64'),
        '--rel_drop',
        'Content-Type: text/html; charset=UTF-8',
        '',
        '<p>Fallback body</p><img src="cid:qr@tix.example">',
        '--rel_drop--',
      ].join('\r\n'),
      'utf8',
    );
    const rebuiltDropped = composeForwardedReceiptMime({
      row: baseRow,
      rawMime: relatedDroppedRoot,
      fromAddress: 'soji@assistant.example',
      toAddress: 'taslim@principal.example',
      rfc822MessageId: '<fwd-rel-fallback@assistant.example>',
      date: new Date('2026-12-13T15:05:00.000Z'),
    });
    const outerDropped = splitRawMimeMessage(rebuiltDropped.mime);
    const droppedChildren = splitMultipartParts(outerDropped!.bodyBytes, outerDropped!.boundary!);
    const relatedReplacement = droppedChildren.find((child) => child.mimeType === 'multipart/related');
    expect(relatedReplacement).toBeDefined();
    expect(relatedReplacement!.contentType).toContain('type="text/html"');
    const replacementParts = splitMultipartParts(relatedReplacement!.bodyBytes, relatedReplacement!.boundary!);
    expect(replacementParts[0]!.mimeType).toBe('text/html');
    expect(replacementParts[1]!.mimeType).toBe('image/png');
  });

  it('finishes staging and finalizes an unfinished receipt reservation in place on replay after a DB write outage', async () => {
    const db = getDb();
    const coordinator = new ErrandControlCoordinator(db);
    await coordinator.createErrand({
      id: 'errand-res-outage',
      threadId: 'thr-res-outage',
      sourceAgentGroupId: 'ag-main',
      isMainDelegator: true,
      title: 'Reservation outage recovery',
      goal: 'Recover staged receipt files on replay',
      identityContext: 'assistant',
      mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
    });
    await coordinator.updateErrandLocation('errand-res-outage', { currentUrl: 'https://tix.example/order' });
    await db.run(
      `UPDATE gws_ea_browser_errands
       SET effect_state = 'unknown', effect_attempt_id = 'att-res-1', latest_facts_json = ?
       WHERE id = 'errand-res-outage'`,
      JSON.stringify({ effectAttemptId: 'att-res-1', orderId: 'TIX-77701' }),
    );

    const pdfBytes = Buffer.from('%PDF-1.4\n%reservation-recovery-ticket\n', 'utf8');
    const html = '<html><body><h1>Order Confirmed</h1><img src="cid:qr@tix.example" alt="QR"></body></html>';
    const text = 'Order confirmed for reference TIX-77701.';
    const rawMime = buildRawReceiptMime({
      from: 'tickets@tix.example',
      to: 'soji.web@assistant.example',
      subject: 'Order confirmed — TIX-77701',
      html,
      text,
      cidPng: { cid: 'qr@tix.example', bytes: VALID_PNG },
      attachments: [{ filename: 'ticket.pdf', contentType: 'application/pdf', bytes: pdfBytes }],
      extraHeaders: ['Auto-Submitted: auto-generated'],
    });
    const mail = parseGmailMessage(
      buildParsedGmailMessage({
        id: 'gm-res-outage-1',
        from: 'tickets@tix.example',
        to: 'soji.web@assistant.example',
        subject: 'Order confirmed — TIX-77701',
        text,
        html,
        authHeader: 'mx.google.com; dkim=pass header.d=tix.example; dmarc=pass header.from=tix.example',
        extraHeaders: [{ name: 'Auto-Submitted', value: 'auto-generated' }],
        attachments: [{ filename: 'ticket.pdf', mimeType: 'application/pdf', bytes: pdfBytes }],
      }),
    );
    const verdict = authenticateSender(mail.headers, {
      principalAddresses: principalRecognizer(['taslim@principal.example']),
    });
    let getMessageCalls = 0;
    const { gmail: baseGmail } = makeFakeGmail(new Map([['gm-res-outage-1', rawMime]]));
    const gmail: GmailApi = {
      ...baseGmail,
      getMessage: async (id, format) => {
        getMessageCalls += 1;
        return baseGmail.getMessage(id, format);
      },
    };

    // Simulate DB outage right after the reservation INSERT succeeds: both finalizing UPDATE and rollback DELETE fail.
    let dbOutage = false;
    const originalRun = db.run.bind(db);
    const runSpy = vi.spyOn(db, 'run').mockImplementation(async (sql, ...params) => {
      if (sql.includes('INSERT INTO gws_ea_browser_receipts')) {
        const res = await originalRun(sql, ...params);
        dbOutage = true;
        return res;
      }
      if (
        dbOutage &&
        (sql.includes('UPDATE gws_ea_browser_receipts') || sql.includes('DELETE FROM gws_ea_browser_receipts'))
      ) {
        throw new Error('SQLITE_BUSY');
      }
      return originalRun(sql, ...params);
    });

    try {
      await expect(
        interceptBrowserReceiptMail({
          mail,
          verdict,
          gmail,
          at: new Date('2026-12-13T15:00:00.000Z'),
          isAutomatedMail: true,
          checkRateLimit: async () => false,
          browserRootDir: tmpRoot,
        }),
      ).rejects.toThrow('SQLITE_BUSY');
    } finally {
      runSpy.mockRestore();
    }

    const pendingRow = await db.get<BrowserReceiptDbRow>(
      'SELECT * FROM gws_ea_browser_receipts WHERE gmail_message_id = ?',
      'gm-res-outage-1',
    );
    expect(pendingRow).toBeDefined();
    expect(pendingRow!.disk_bytes).toBeLessThan(0);
    expect(pendingRow!.raw_mime_path).toBeNull();
    expect(pendingRow!.sanitized_html_path).toBeNull();
    expect(pendingRow!.proof_recorded_at).toBeNull();
    expect(pendingRow!.main_notified_at).toBeNull();
    expect(fs.existsSync(path.join(tmpRoot, 'receipts', pendingRow!.id))).toBe(false);
    expect(await hasReceiptInScope('errand-res-outage', pendingRow!.id)).toBe(false);
    expect((await coordinator.getErrand('errand-res-outage'))?.effect_state).toBe('unknown');

    // DB recovers: replay finishes staging files and finalizes the SAME reservation row in place.
    const replayOutcome = await interceptBrowserReceiptMail({
      mail,
      verdict,
      gmail,
      at: new Date('2026-12-13T15:01:00.000Z'),
      isAutomatedMail: true,
      checkRateLimit: async () => false,
      browserRootDir: tmpRoot,
    });
    expect(replayOutcome).toEqual({
      kind: 'captured',
      receiptId: pendingRow!.id,
      errandId: 'errand-res-outage',
    });

    const allRows = await db.all<BrowserReceiptDbRow>(
      'SELECT * FROM gws_ea_browser_receipts WHERE gmail_message_id = ?',
      'gm-res-outage-1',
    );
    expect(allRows).toHaveLength(1);
    const finalized = allRows[0]!;
    expect(finalized.id).toBe(pendingRow!.id);
    expect(finalized.disk_bytes).toBeGreaterThan(0);
    expect(finalized.raw_mime_path).not.toBeNull();
    expect(finalized.sanitized_html_path).not.toBeNull();
    expect(finalized.proof_recorded_at).not.toBeNull();
    expect(finalized.main_notified_at).not.toBeNull();
    expect(await hasReceiptInScope('errand-res-outage', finalized.id)).toBe(true);
    expect((await coordinator.getErrand('errand-res-outage'))?.effect_state).toBe('confirmed');

    const previewHtml = await readReceiptPreviewHtml('errand-res-outage', finalized.id, tmpRoot);
    expect(previewHtml).toContain('data:image/png;base64,');
    const savedAtts = JSON.parse(finalized.attachments_json) as ReceiptAttachmentMeta[];
    expect(savedAtts).toHaveLength(1);
    expect(savedAtts[0]!.savedLocally).toBe(true);
    const attachmentFile = await readReceiptAttachmentFile(
      'errand-res-outage',
      finalized.id,
      savedAtts[0]!.id,
      tmpRoot,
    );
    expect(attachmentFile?.bytes.equals(pdfBytes)).toBe(true);

    // Subsequent replay sees the finalized row and does not re-fetch raw MIME.
    const callsBeforeRepeat = getMessageCalls;
    const repeatOutcome = await interceptBrowserReceiptMail({
      mail,
      verdict,
      gmail,
      at: new Date('2026-12-13T15:02:00.000Z'),
      isAutomatedMail: true,
      checkRateLimit: async () => false,
      browserRootDir: tmpRoot,
    });
    expect(repeatOutcome).toEqual({ kind: 'captured', receiptId: finalized.id, errandId: 'errand-res-outage' });
    expect(getMessageCalls).toBe(callsBeforeRepeat);

    // An intentionally metadata-only capture (over quota) finalizes with disk_bytes = 0 so replay does not re-stage.
    const metaOnlyMail = parseGmailMessage(
      buildParsedGmailMessage({
        id: 'gm-res-meta-only-1',
        from: 'tickets@tix.example',
        to: 'soji.web@assistant.example',
        subject: 'Order receipt',
        text: 'Order receipt saved.',
        html: `<p>${'M'.repeat(600)}</p>`,
        authHeader: 'mx.google.com; dkim=pass header.d=tix.example; dmarc=pass header.from=tix.example',
        extraHeaders: [{ name: 'Auto-Submitted', value: 'auto-generated' }],
      }),
    );
    const metaVerdict = authenticateSender(metaOnlyMail.headers, {
      principalAddresses: principalRecognizer(['taslim@principal.example']),
    });
    const metaFirst = await interceptBrowserReceiptMail({
      mail: metaOnlyMail,
      verdict: metaVerdict,
      gmail,
      at: new Date('2026-12-13T15:03:00.000Z'),
      isAutomatedMail: true,
      checkRateLimit: async () => false,
      browserRootDir: tmpRoot,
      maxTotalBytes: 100,
    });
    expect(metaFirst.kind).toBe('captured');
    if (metaFirst.kind !== 'captured') throw new Error('expected captured');
    const metaRow = await db.get<BrowserReceiptDbRow>(
      'SELECT * FROM gws_ea_browser_receipts WHERE id = ?',
      metaFirst.receiptId,
    );
    expect(metaRow!.disk_bytes).toBe(0);
    const callsAfterMetaFirst = getMessageCalls;
    const metaReplay = await interceptBrowserReceiptMail({
      mail: metaOnlyMail,
      verdict: metaVerdict,
      gmail,
      at: new Date('2026-12-13T15:04:00.000Z'),
      isAutomatedMail: true,
      checkRateLimit: async () => false,
      browserRootDir: tmpRoot,
      maxTotalBytes: 100,
    });
    expect(metaReplay).toEqual(metaFirst);
    expect(getMessageCalls).toBe(callsAfterMetaFirst);
  });

  it('does not let an older unresolved payment intent with a newer updated_at prove a separate principal attempt', async () => {
    const db = getDb();
    const coordinator = new ErrandControlCoordinator(db);
    await coordinator.createErrand({
      id: 'errand-no-fallback-proof',
      threadId: 'thr-no-fallback-proof',
      sourceAgentGroupId: 'ag-main',
      isMainDelegator: true,
      title: 'Principal retry after older unconfirmed payment intent',
      goal: 'Buy concert tickets',
      identityContext: 'assistant',
      mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
    });
    await coordinator.updateErrandLocation('errand-no-fallback-proof', { currentUrl: 'https://tix.example/checkout' });
    await db.run(
      `INSERT INTO sessions (id, agent_group_id, messaging_group_id, thread_id, agent_provider, status, container_status, last_active, created_at)
       VALUES ('sess-no-fb', 'ag-main', 'mg-dm', 'thr-no-fallback-proof', 'claude', 'active', 'idle', '2026-12-13T14:00:00.000Z', '2026-12-13T14:00:00.000Z')`,
    );

    // Principal claims control and starts a new unknown-effect attempt (eff-...) at 14:15.
    const claimed = await coordinator.requestTakeControl(
      'errand-no-fallback-proof',
      1,
      new Date('2026-12-13T14:10:00.000Z'),
    );
    expect(claimed.ok).toBe(true);
    await coordinator.markInputDrained('errand-no-fallback-proof', new Date('2026-12-13T14:11:00.000Z'));
    const confirmed = await coordinator.confirmPrincipalControl('errand-no-fallback-proof', 2, {
      now: new Date('2026-12-13T14:12:00.000Z'),
    });
    expect(confirmed.ok).toBe(true);
    const principalAttempt = await coordinator.recordPrincipalInteraction('errand-no-fallback-proof', 2, {
      possibleSubmission: true,
      now: new Date('2026-12-13T14:15:00.000Z'),
    });
    expect(principalAttempt.ok).toBe(true);
    if (!principalAttempt.ok) throw new Error('expected ok');
    expect(principalAttempt.errand.effect_attempt_id).toMatch(/^eff-/u);

    // An older payment intent transitions to `unconfirmed` at 14:30 (AFTER the principal attempt started at 14:15!).
    await db.run(
      `INSERT INTO gws_ea_browser_payment_intents (
         id, job_id, request_id, attempt_seq, site, provider_id, approval_mode, instrument_kind, state,
         cancel_requested, idempotency_key, external_request_id, facts_json, bounds_json, surface_json,
         created_at, updated_at
       ) VALUES (
         'pi-older-a', 'errand-no-fallback-proof', 'req-older-a', 1, 'tix.example', 'link', 'external', 'card', 'unconfirmed',
         0, 'idem-older-a', 'TIX-OLD-301', ?, '{}', '{}', '2026-12-13T14:00:00.000Z', '2026-12-13T14:30:00.000Z'
       )`,
      JSON.stringify({ orderId: 'TIX-OLD-301' }),
    );
    // Errand metadata contains both the stale older ref and the new principal attempt's own ref.
    await db.run(
      `UPDATE gws_ea_browser_errands SET latest_facts_json = ? WHERE id = 'errand-no-fallback-proof'`,
      JSON.stringify({
        effectAttemptId: principalAttempt.errand.effect_attempt_id,
        previousOrderId: 'TIX-OLD-301',
        orderId: 'TIX-NEW-402',
      }),
    );

    const { gmail } = makeFakeGmail(new Map());
    const auth = 'mx.google.com; dkim=pass header.d=tix.example; dmarc=pass header.from=tix.example';

    // Receipt carrying older intent A's external reference MUST NOT confirm the new principal attempt.
    const oldIntentReceipt = parseGmailMessage(
      buildParsedGmailMessage({
        id: 'gm-older-intent-late',
        from: 'tickets@tix.example',
        to: 'soji.web@assistant.example',
        subject: 'Order confirmed — TIX-OLD-301',
        text: 'Order confirmed for reference TIX-OLD-301.',
        html: '<p>Confirmed TIX-OLD-301</p>',
        authHeader: auth,
        extraHeaders: [{ name: 'Auto-Submitted', value: 'auto-generated' }],
      }),
    );
    const oldOutcome = await interceptBrowserReceiptMail({
      mail: oldIntentReceipt,
      verdict: authenticateSender(oldIntentReceipt.headers, {
        principalAddresses: principalRecognizer(['taslim@principal.example']),
      }),
      gmail,
      at: new Date('2026-12-13T15:00:00.000Z'),
      isAutomatedMail: true,
      checkRateLimit: async () => false,
      browserRootDir: tmpRoot,
    });
    expect(oldOutcome).toMatchObject({ kind: 'captured', errandId: 'errand-no-fallback-proof' });
    expect((await coordinator.getErrand('errand-no-fallback-proof'))?.effect_state).toBe('unknown');

    // Receipt carrying the principal attempt's own non-older-intent reference DOES confirm the attempt.
    const newAttemptReceipt = parseGmailMessage(
      buildParsedGmailMessage({
        id: 'gm-new-principal-attempt',
        from: 'tickets@tix.example',
        to: 'soji.web@assistant.example',
        subject: 'Order confirmed — TIX-NEW-402',
        text: 'Order confirmed for reference TIX-NEW-402.',
        html: '<p>Confirmed TIX-NEW-402</p>',
        authHeader: auth,
        extraHeaders: [{ name: 'Auto-Submitted', value: 'auto-generated' }],
      }),
    );
    const newOutcome = await interceptBrowserReceiptMail({
      mail: newAttemptReceipt,
      verdict: authenticateSender(newAttemptReceipt.headers, {
        principalAddresses: principalRecognizer(['taslim@principal.example']),
      }),
      gmail,
      at: new Date('2026-12-13T15:01:00.000Z'),
      isAutomatedMail: true,
      checkRateLimit: async () => false,
      browserRootDir: tmpRoot,
    });
    expect(newOutcome).toMatchObject({ kind: 'captured', errandId: 'errand-no-fallback-proof' });
    expect((await coordinator.getErrand('errand-no-fallback-proof'))?.effect_state).toBe('confirmed');
  });

  it('loads payment intents stored under separate thread-based job IDs for attribution, proof, and merchant-site checks', async () => {
    const db = getDb();
    const coordinator = new ErrandControlCoordinator(db);

    await coordinator.createErrand({
      id: 'errand-sep-job-1',
      threadId: 'thr-sep-job-1',
      sourceAgentGroupId: 'ag-main',
      isMainDelegator: true,
      title: 'Thread-keyed payment job',
      goal: 'Buy concert ticket 1',
      identityContext: 'assistant',
      mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
    });
    await coordinator.createErrand({
      id: 'errand-sep-job-2',
      threadId: 'thr-sep-job-2',
      sourceAgentGroupId: 'ag-main',
      isMainDelegator: true,
      title: 'Dedicated-job-id payment job',
      goal: 'Buy concert ticket 2',
      identityContext: 'assistant',
      mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
    });

    await db.run(
      `INSERT INTO sessions (id, agent_group_id, messaging_group_id, thread_id, agent_provider, status, container_status, last_active, created_at)
       VALUES
         ('sess-sep-1', 'ag-main', 'mg-dm', 'thr-sep-job-1', 'claude', 'active', 'idle', '2026-12-13T14:00:00.000Z', '2026-12-13T14:00:00.000Z'),
         ('sess-sep-2', 'ag-main', 'mg-dm', 'thr-sep-job-2', 'claude', 'active', 'idle', '2026-12-13T14:00:00.000Z', '2026-12-13T14:00:00.000Z')`,
    );

    // Payment intents linked to each errand resolve attribution, proof, and merchant-site checks
    // even when current_url is off-merchant (3DS) or NULL.
    await db.run(
      `INSERT INTO gws_ea_browser_payment_intents (
         id, job_id, request_id, attempt_seq, site, provider_id, approval_mode, instrument_kind, state,
         cancel_requested, idempotency_key, external_request_id, facts_json, bounds_json, surface_json,
         created_at, updated_at
       ) VALUES
         ('pi-sep-1', 'errand-sep-job-1', 'req-sep-1', 1, 'tix.example', 'link', 'external', 'card', 'committing',
          0, 'idem-sep-1', 'TIX-SEP-1001', ?, '{}', '{}', '2026-12-13T14:05:00.000Z', '2026-12-13T14:05:00.000Z'),
         ('pi-sep-2', 'errand-sep-job-2', 'req-sep-2', 1, 'tix.example', 'link', 'external', 'card', 'unconfirmed',
          0, 'idem-sep-2', 'TIX-SEP-2002', ?, '{}', '{}', '2026-12-13T14:06:00.000Z', '2026-12-13T14:06:00.000Z')`,
      JSON.stringify({ orderId: 'TIX-SEP-1001' }),
      JSON.stringify({ orderId: 'TIX-SEP-2002' }),
    );

    // Errand 1 is currently on a 3DS redirect URL (off-merchant); Errand 2 has no current_url at all.
    // Both site matching, disambiguation, proof, and merchant-site checks must resolve through the separate job IDs.
    await db.run(
      `UPDATE gws_ea_browser_errands
       SET current_url = 'https://3ds.bank.example/challenge', effect_state = 'unknown', effect_attempt_id = 'pi-sep-1'
       WHERE id = 'errand-sep-job-1'`,
    );
    await db.run(
      `UPDATE gws_ea_browser_errands
       SET current_url = NULL, effect_state = 'unknown', effect_attempt_id = 'req-sep-2'
       WHERE id = 'errand-sep-job-2'`,
    );

    const { gmail } = makeFakeGmail(new Map());
    const auth = 'mx.google.com; dkim=pass header.d=tix.example; dmarc=pass header.from=tix.example';

    const receipt1 = parseGmailMessage(
      buildParsedGmailMessage({
        id: 'gm-sep-job-1',
        from: 'tickets@tix.example',
        to: 'soji.web@assistant.example',
        subject: 'Order confirmed — TIX-SEP-1001',
        text: 'Order confirmed for TIX-SEP-1001.',
        html: '<p>Confirmed TIX-SEP-1001</p>',
        authHeader: auth,
        extraHeaders: [{ name: 'Auto-Submitted', value: 'auto-generated' }],
      }),
    );
    const outcome1 = await interceptBrowserReceiptMail({
      mail: receipt1,
      verdict: authenticateSender(receipt1.headers, {
        principalAddresses: principalRecognizer(['taslim@principal.example']),
      }),
      gmail,
      at: new Date('2026-12-13T15:00:00.000Z'),
      isAutomatedMail: true,
      checkRateLimit: async () => false,
      browserRootDir: tmpRoot,
    });
    expect(outcome1).toMatchObject({ kind: 'captured', errandId: 'errand-sep-job-1' });
    expect((await coordinator.getErrand('errand-sep-job-1'))?.effect_state).toBe('confirmed');
    expect((await coordinator.getErrand('errand-sep-job-2'))?.effect_state).toBe('unknown');

    const receipt2 = parseGmailMessage(
      buildParsedGmailMessage({
        id: 'gm-sep-job-2',
        from: 'tickets@tix.example',
        to: 'soji.web@assistant.example',
        subject: 'Order confirmed — TIX-SEP-2002',
        text: 'Order confirmed for TIX-SEP-2002.',
        html: '<p>Confirmed TIX-SEP-2002</p>',
        authHeader: auth,
        extraHeaders: [{ name: 'Auto-Submitted', value: 'auto-generated' }],
      }),
    );
    const outcome2 = await interceptBrowserReceiptMail({
      mail: receipt2,
      verdict: authenticateSender(receipt2.headers, {
        principalAddresses: principalRecognizer(['taslim@principal.example']),
      }),
      gmail,
      at: new Date('2026-12-13T15:01:00.000Z'),
      isAutomatedMail: true,
      checkRateLimit: async () => false,
      browserRootDir: tmpRoot,
    });
    expect(outcome2).toMatchObject({ kind: 'captured', errandId: 'errand-sep-job-2' });
    expect((await coordinator.getErrand('errand-sep-job-2'))?.effect_state).toBe('confirmed');
  });

  it('matches only complete merchant reference tokens and accepts exact tokens before sentence punctuation', async () => {
    const db = getDb();
    const coordinator = new ErrandControlCoordinator(db);
    await coordinator.createErrand({
      id: 'errand-exact-tok',
      threadId: 'thr-exact-tok',
      sourceAgentGroupId: 'ag-main',
      isMainDelegator: true,
      title: 'Exact reference token test',
      goal: 'Buy concert ticket',
      identityContext: 'assistant',
      mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
    });
    await coordinator.updateErrandLocation('errand-exact-tok', { currentUrl: 'https://tix.example/checkout' });
    await db.run(
      `UPDATE gws_ea_browser_errands
       SET effect_state = 'unknown', effect_attempt_id = 'att-exact-1', latest_facts_json = ?
       WHERE id = 'errand-exact-tok'`,
      JSON.stringify({ effectAttemptId: 'att-exact-1', orderId: 'TIX-1234' }),
    );

    const { gmail } = makeFakeGmail(new Map());
    const auth = 'mx.google.com; dkim=pass header.d=tix.example; dmarc=pass header.from=tix.example';

    // Compound reference TIX-1234-2 must NOT match expected reference TIX-1234.
    const compoundMail = parseGmailMessage(
      buildParsedGmailMessage({
        id: 'gm-exact-compound',
        from: 'tickets@tix.example',
        to: 'soji.web@assistant.example',
        subject: 'Order confirmed — TIX-1234-2',
        text: 'Order confirmed for reference TIX-1234-2.',
        html: '<p>Confirmed TIX-1234-2</p>',
        authHeader: auth,
        extraHeaders: [{ name: 'Auto-Submitted', value: 'auto-generated' }],
      }),
    );
    const compoundOutcome = await interceptBrowserReceiptMail({
      mail: compoundMail,
      verdict: authenticateSender(compoundMail.headers, {
        principalAddresses: principalRecognizer(['taslim@principal.example']),
      }),
      gmail,
      at: new Date('2026-12-13T15:00:00.000Z'),
      isAutomatedMail: true,
      checkRateLimit: async () => false,
      browserRootDir: tmpRoot,
    });
    expect(compoundOutcome).toMatchObject({ kind: 'captured', errandId: 'errand-exact-tok' });
    expect((await coordinator.getErrand('errand-exact-tok'))?.effect_state).toBe('unknown');

    // Exact reference followed by sentence punctuation DOES confirm the active attempt.
    const exactMail = parseGmailMessage(
      buildParsedGmailMessage({
        id: 'gm-exact-punct',
        from: 'tickets@tix.example',
        to: 'soji.web@assistant.example',
        subject: 'Order confirmed: TIX-1234!',
        text: 'Order confirmed for reference TIX-1234. Enjoy the event.',
        html: '<p>Confirmed TIX-1234.</p>',
        authHeader: auth,
        extraHeaders: [{ name: 'Auto-Submitted', value: 'auto-generated' }],
      }),
    );
    const exactOutcome = await interceptBrowserReceiptMail({
      mail: exactMail,
      verdict: authenticateSender(exactMail.headers, {
        principalAddresses: principalRecognizer(['taslim@principal.example']),
      }),
      gmail,
      at: new Date('2026-12-13T15:01:00.000Z'),
      isAutomatedMail: true,
      checkRateLimit: async () => false,
      browserRootDir: tmpRoot,
    });
    expect(exactOutcome).toMatchObject({ kind: 'captured', errandId: 'errand-exact-tok' });
    expect((await coordinator.getErrand('errand-exact-tok'))?.effect_state).toBe('confirmed');
  });

  it('rejects unscoped or earlier-attempt errand facts when confirming a newer principal attempt', async () => {
    const db = getDb();
    const coordinator = new ErrandControlCoordinator(db);
    await coordinator.createErrand({
      id: 'errand-fact-scope',
      threadId: 'thr-fact-scope',
      sourceAgentGroupId: 'ag-main',
      isMainDelegator: true,
      title: 'Principal retry without payment intents',
      goal: 'Submit booking',
      identityContext: 'assistant',
      mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
    });
    await coordinator.updateErrandLocation('errand-fact-scope', { currentUrl: 'https://tix.example/checkout' });

    const claimed = await coordinator.requestTakeControl('errand-fact-scope', 1, new Date('2026-12-13T14:00:00.000Z'));
    expect(claimed.ok).toBe(true);
    await coordinator.markInputDrained('errand-fact-scope', new Date('2026-12-13T14:01:00.000Z'));
    const confirmed = await coordinator.confirmPrincipalControl('errand-fact-scope', 2, {
      now: new Date('2026-12-13T14:02:00.000Z'),
    });
    expect(confirmed.ok).toBe(true);

    // Attempt A starts and records its own order reference.
    const attemptA = await coordinator.recordPrincipalInteraction('errand-fact-scope', 2, {
      possibleSubmission: true,
      now: new Date('2026-12-13T14:05:00.000Z'),
    });
    expect(attemptA.ok).toBe(true);
    if (!attemptA.ok) throw new Error('expected attemptA ok');
    const attemptAId = attemptA.errand.effect_attempt_id!;

    await db.run(
      `UPDATE gws_ea_browser_errands SET latest_facts_json = ? WHERE id = 'errand-fact-scope'`,
      JSON.stringify({
        orderId: 'TIX-UNSCOPED-100',
        attemptRecord: { effectAttemptId: attemptAId, orderId: 'TIX-ATT-A100' },
      }),
    );

    // Attempt B starts; latest_facts_json is not cleared and still holds attempt A's and unscoped references.
    const attemptB = await coordinator.recordPrincipalInteraction('errand-fact-scope', 2, {
      possibleSubmission: true,
      now: new Date('2026-12-13T14:10:00.000Z'),
    });
    expect(attemptB.ok).toBe(true);
    if (!attemptB.ok) throw new Error('expected attemptB ok');
    const attemptBId = attemptB.errand.effect_attempt_id!;
    expect(attemptBId).not.toBe(attemptAId);

    const { gmail } = makeFakeGmail(new Map());
    const auth = 'mx.google.com; dkim=pass header.d=tix.example; dmarc=pass header.from=tix.example';

    // Receipt carrying attempt A's exact order reference must NOT confirm attempt B.
    const mailA = parseGmailMessage(
      buildParsedGmailMessage({
        id: 'gm-scope-att-a',
        from: 'tickets@tix.example',
        to: 'soji.web@assistant.example',
        subject: 'Order confirmed — TIX-ATT-A100',
        text: 'Order confirmed for reference TIX-ATT-A100.',
        html: '<p>Confirmed TIX-ATT-A100</p>',
        authHeader: auth,
        extraHeaders: [{ name: 'Auto-Submitted', value: 'auto-generated' }],
      }),
    );
    const outA = await interceptBrowserReceiptMail({
      mail: mailA,
      verdict: authenticateSender(mailA.headers, {
        principalAddresses: principalRecognizer(['taslim@principal.example']),
      }),
      gmail,
      at: new Date('2026-12-13T15:00:00.000Z'),
      isAutomatedMail: true,
      checkRateLimit: async () => false,
      browserRootDir: tmpRoot,
    });
    expect(outA).toMatchObject({ kind: 'captured', errandId: 'errand-fact-scope' });
    expect((await coordinator.getErrand('errand-fact-scope'))?.effect_state).toBe('unknown');

    // Unscoped fact reference must also NOT confirm attempt B.
    const mailUnscoped = parseGmailMessage(
      buildParsedGmailMessage({
        id: 'gm-scope-unscoped',
        from: 'tickets@tix.example',
        to: 'soji.web@assistant.example',
        subject: 'Order confirmed — TIX-UNSCOPED-100',
        text: 'Order confirmed for reference TIX-UNSCOPED-100.',
        html: '<p>Confirmed TIX-UNSCOPED-100</p>',
        authHeader: auth,
        extraHeaders: [{ name: 'Auto-Submitted', value: 'auto-generated' }],
      }),
    );
    const outUnscoped = await interceptBrowserReceiptMail({
      mail: mailUnscoped,
      verdict: authenticateSender(mailUnscoped.headers, {
        principalAddresses: principalRecognizer(['taslim@principal.example']),
      }),
      gmail,
      at: new Date('2026-12-13T15:01:00.000Z'),
      isAutomatedMail: true,
      checkRateLimit: async () => false,
      browserRootDir: tmpRoot,
    });
    expect(outUnscoped).toMatchObject({ kind: 'captured', errandId: 'errand-fact-scope' });
    expect((await coordinator.getErrand('errand-fact-scope'))?.effect_state).toBe('unknown');

    // Facts scoped to attempt B DO confirm attempt B.
    await db.run(
      `UPDATE gws_ea_browser_errands SET latest_facts_json = ? WHERE id = 'errand-fact-scope'`,
      JSON.stringify({
        effectAttemptId: attemptBId,
        orderId: 'TIX-ATT-B200',
        previous: { effectAttemptId: attemptAId, orderId: 'TIX-ATT-A100' },
      }),
    );
    const mailB = parseGmailMessage(
      buildParsedGmailMessage({
        id: 'gm-scope-att-b',
        from: 'tickets@tix.example',
        to: 'soji.web@assistant.example',
        subject: 'Order confirmed — TIX-ATT-B200',
        text: 'Order confirmed for reference TIX-ATT-B200.',
        html: '<p>Confirmed TIX-ATT-B200</p>',
        authHeader: auth,
        extraHeaders: [{ name: 'Auto-Submitted', value: 'auto-generated' }],
      }),
    );
    const outB = await interceptBrowserReceiptMail({
      mail: mailB,
      verdict: authenticateSender(mailB.headers, {
        principalAddresses: principalRecognizer(['taslim@principal.example']),
      }),
      gmail,
      at: new Date('2026-12-13T15:02:00.000Z'),
      isAutomatedMail: true,
      checkRateLimit: async () => false,
      browserRootDir: tmpRoot,
    });
    expect(outB).toMatchObject({ kind: 'captured', errandId: 'errand-fact-scope' });
    expect((await coordinator.getErrand('errand-fact-scope'))?.effect_state).toBe('confirmed');
  });

  it('keeps reservations pending when rollback or replay cleanup fails, and cleans stale files before over-quota metadata-only finalization', async () => {
    const db = getDb();
    const coordinator = new ErrandControlCoordinator(db);
    await coordinator.createErrand({
      id: 'errand-cleanup-guard',
      threadId: 'thr-cleanup-guard',
      sourceAgentGroupId: 'ag-main',
      isMainDelegator: true,
      title: 'Cleanup ownership guard',
      goal: 'Keep staged files owned by pending reservation',
      identityContext: 'assistant',
      mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
    });
    await coordinator.updateErrandLocation('errand-cleanup-guard', { currentUrl: 'https://tix.example/order' });

    const html = `<p>${'C'.repeat(400)}</p>`;
    const rawMime = buildRawReceiptMime({
      from: 'tickets@tix.example',
      to: 'soji.web@assistant.example',
      subject: 'Order receipt',
      html,
      text: 'Order receipt saved.',
      extraHeaders: ['Auto-Submitted: auto-generated'],
    });
    const mail = parseGmailMessage(
      buildParsedGmailMessage({
        id: 'gm-cleanup-guard-1',
        from: 'tickets@tix.example',
        to: 'soji.web@assistant.example',
        subject: 'Order receipt',
        text: 'Order receipt saved.',
        html,
        authHeader: 'mx.google.com; dkim=pass header.d=tix.example; dmarc=pass header.from=tix.example',
        extraHeaders: [{ name: 'Auto-Submitted', value: 'auto-generated' }],
      }),
    );
    const verdict = authenticateSender(mail.headers, {
      principalAddresses: principalRecognizer(['taslim@principal.example']),
    });
    const { gmail } = makeFakeGmail(new Map([['gm-cleanup-guard-1', rawMime]]));

    // 1. Fresh staging writes files, finalizing UPDATE fails, AND rollback removeDir fails:
    //    reservation must stay pending (NOT deleted) so stale files remain tracked.
    const originalRun = db.run.bind(db);
    const runSpy = vi.spyOn(db, 'run').mockImplementation(async (sql, ...params) => {
      if (sql.includes('UPDATE gws_ea_browser_receipts')) {
        throw new Error('SQLITE_BUSY_FINALIZE');
      }
      return originalRun(sql, ...params);
    });
    try {
      await expect(
        interceptBrowserReceiptMail({
          mail,
          verdict,
          gmail,
          at: new Date('2026-12-13T15:00:00.000Z'),
          isAutomatedMail: true,
          checkRateLimit: async () => false,
          browserRootDir: tmpRoot,
          removeDir: async () => {
            throw new Error('EBUSY_ROLLBACK');
          },
        }),
      ).rejects.toThrow('SQLITE_BUSY_FINALIZE');
    } finally {
      runSpy.mockRestore();
    }

    const pendingRow = await db.get<BrowserReceiptDbRow>(
      'SELECT * FROM gws_ea_browser_receipts WHERE gmail_message_id = ?',
      'gm-cleanup-guard-1',
    );
    expect(pendingRow).toBeDefined();
    expect(pendingRow!.disk_bytes).toBeLessThan(0);
    const staleDir = path.join(tmpRoot, 'receipts', pendingRow!.id);
    expect(fs.existsSync(path.join(staleDir, 'raw.eml'))).toBe(true);

    // 2. Pending reservation cannot be forwarded before capture finishes.
    const pendingForward = await forwardPrivateReceiptToPrincipal({
      receiptId: pendingRow!.id,
      to: 'taslim@principal.example',
      gmail,
      assistantAddress: 'soji@assistant.example',
      browserRootDir: tmpRoot,
    });
    expect(pendingForward).toMatchObject({ ok: false, code: 'not_found' });

    // 3. Replay with failing removeDir fails and keeps the reservation pending (both over-quota and write paths).
    await expect(
      interceptBrowserReceiptMail({
        mail,
        verdict,
        gmail,
        at: new Date('2026-12-13T15:01:00.000Z'),
        isAutomatedMail: true,
        checkRateLimit: async () => false,
        browserRootDir: tmpRoot,
        maxTotalBytes: 100,
        removeDir: async () => {
          throw new Error('EBUSY_REPLAY_OVER_QUOTA');
        },
      }),
    ).rejects.toThrow('EBUSY_REPLAY_OVER_QUOTA');
    const stillPending1 = await db.get<BrowserReceiptDbRow>(
      'SELECT * FROM gws_ea_browser_receipts WHERE id = ?',
      pendingRow!.id,
    );
    expect(stillPending1!.disk_bytes).toBeLessThan(0);

    await expect(
      interceptBrowserReceiptMail({
        mail,
        verdict,
        gmail,
        at: new Date('2026-12-13T15:02:00.000Z'),
        isAutomatedMail: true,
        checkRateLimit: async () => false,
        browserRootDir: tmpRoot,
        removeDir: async () => {
          throw new Error('EBUSY_REPLAY_WRITE');
        },
      }),
    ).rejects.toThrow('EBUSY_REPLAY_WRITE');
    const stillPending2 = await db.get<BrowserReceiptDbRow>(
      'SELECT * FROM gws_ea_browser_receipts WHERE id = ?',
      pendingRow!.id,
    );
    expect(stillPending2!.disk_bytes).toBeLessThan(0);

    // 4. Once cleanup succeeds, an over-quota replay removes the stale directory and finalizes metadata-only (disk_bytes = 0).
    const finalizedOutcome = await interceptBrowserReceiptMail({
      mail,
      verdict,
      gmail,
      at: new Date('2026-12-13T15:03:00.000Z'),
      isAutomatedMail: true,
      checkRateLimit: async () => false,
      browserRootDir: tmpRoot,
      maxTotalBytes: 100,
    });
    expect(finalizedOutcome).toEqual({
      kind: 'captured',
      receiptId: pendingRow!.id,
      errandId: 'errand-cleanup-guard',
    });
    expect(fs.existsSync(staleDir)).toBe(false);

    const finalizedRow = await db.get<BrowserReceiptDbRow>(
      'SELECT * FROM gws_ea_browser_receipts WHERE id = ?',
      pendingRow!.id,
    );
    expect(finalizedRow!.disk_bytes).toBe(0);
    expect(finalizedRow!.raw_mime_path).toBeNull();

    // 5. Finalized metadata-only receipt (disk_bytes = 0) IS forwardable via Gmail fallback.
    const metaForward = await forwardPrivateReceiptToPrincipal({
      receiptId: pendingRow!.id,
      to: 'taslim@principal.example',
      gmail,
      assistantAddress: 'soji@assistant.example',
      browserRootDir: tmpRoot,
      now: () => new Date('2026-12-13T15:04:00.000Z'),
    });
    expect(metaForward).toMatchObject({ ok: true, receiptId: pendingRow!.id, to: 'taslim@principal.example' });
  });

  it('preserves the original proof epoch across reservation replay and pending-row adoption', async () => {
    const db = getDb();
    const coordinator = new ErrandControlCoordinator(db);
    const auth = 'mx.google.com; dkim=pass header.d=tix.example; dmarc=pass header.from=tix.example';

    // Case A: Replay path after takeover advances epoch 1 -> 2 without replacing effect_attempt_id.
    await coordinator.createErrand({
      id: 'errand-epoch-replay',
      threadId: 'thr-epoch-replay',
      sourceAgentGroupId: 'ag-main',
      isMainDelegator: true,
      title: 'Epoch preserved across replay',
      goal: 'Buy concert ticket',
      identityContext: 'assistant',
      mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
    });
    await coordinator.updateErrandLocation('errand-epoch-replay', { currentUrl: 'https://tix.example/checkout' });
    await db.run(
      `UPDATE gws_ea_browser_errands
       SET effect_state = 'unknown', effect_attempt_id = 'att-ep-1', latest_facts_json = ?
       WHERE id = 'errand-epoch-replay'`,
      JSON.stringify({ effectAttemptId: 'att-ep-1', orderId: 'TIX-EP-1001' }),
    );

    const replayMail = parseGmailMessage(
      buildParsedGmailMessage({
        id: 'gm-epoch-replay-1',
        from: 'tickets@tix.example',
        to: 'soji.web@assistant.example',
        subject: 'Order confirmed — TIX-EP-1001',
        text: 'Order confirmed for reference TIX-EP-1001.',
        html: '<p>Confirmed TIX-EP-1001</p>',
        authHeader: auth,
        extraHeaders: [{ name: 'Auto-Submitted', value: 'auto-generated' }],
      }),
    );
    const replayVerdict = authenticateSender(replayMail.headers, {
      principalAddresses: principalRecognizer(['taslim@principal.example']),
    });
    const { gmail } = makeFakeGmail(new Map());

    const origRun = db.run.bind(db);
    let failWrites = false;
    const spy = vi.spyOn(db, 'run').mockImplementation(async (sql, ...params) => {
      if (sql.includes('INSERT INTO gws_ea_browser_receipts')) {
        const res = await origRun(sql, ...params);
        failWrites = true;
        return res;
      }
      if (
        failWrites &&
        (sql.includes('UPDATE gws_ea_browser_receipts') || sql.includes('DELETE FROM gws_ea_browser_receipts'))
      ) {
        throw new Error('SQLITE_BUSY_EPOCH');
      }
      return origRun(sql, ...params);
    });
    try {
      await expect(
        interceptBrowserReceiptMail({
          mail: replayMail,
          verdict: replayVerdict,
          gmail,
          at: new Date('2026-12-13T15:00:00.000Z'),
          isAutomatedMail: true,
          checkRateLimit: async () => false,
          browserRootDir: tmpRoot,
        }),
      ).rejects.toThrow('SQLITE_BUSY_EPOCH');
    } finally {
      spy.mockRestore();
    }

    // Takeover advances epoch 1 -> 2 while keeping the same unresolved effect_attempt_id.
    const takeover = await coordinator.requestTakeControl(
      'errand-epoch-replay',
      1,
      new Date('2026-12-13T15:00:30.000Z'),
    );
    expect(takeover.ok).toBe(true);
    expect((await coordinator.getErrand('errand-epoch-replay'))?.control_epoch).toBe(2);
    expect((await coordinator.getErrand('errand-epoch-replay'))?.effect_attempt_id).toBe('att-ep-1');

    // Replay finishes staging, but MUST reject the epoch-1 proof against the epoch-2 errand.
    const replayOutcome = await interceptBrowserReceiptMail({
      mail: replayMail,
      verdict: replayVerdict,
      gmail,
      at: new Date('2026-12-13T15:01:00.000Z'),
      isAutomatedMail: true,
      checkRateLimit: async () => false,
      browserRootDir: tmpRoot,
    });
    expect(replayOutcome).toMatchObject({ kind: 'captured', errandId: 'errand-epoch-replay' });
    expect((await coordinator.getErrand('errand-epoch-replay'))?.effect_state).toBe('unknown');
    const replayRow = await db.get<BrowserReceiptDbRow>(
      'SELECT * FROM gws_ea_browser_receipts WHERE gmail_message_id = ?',
      'gm-epoch-replay-1',
    );
    expect(replayRow!.proof_recorded_at).toBeNull();
    expect(replayRow!.proof_attempt_id).toBeNull();

    // Case B: Adoption of a pending row on the fresh path also honors the pending row's original epoch.
    await coordinator.createErrand({
      id: 'errand-epoch-adopt',
      threadId: 'thr-epoch-adopt',
      sourceAgentGroupId: 'ag-main',
      isMainDelegator: true,
      title: 'Epoch preserved across pending adoption',
      goal: 'Buy second concert ticket',
      identityContext: 'assistant',
      mandate: { spend: { mode: 'none' }, effects: ['navigate'] },
    });
    await coordinator.updateErrandLocation('errand-epoch-adopt', { currentUrl: 'https://tix.example/checkout' });
    await db.run(
      `UPDATE gws_ea_browser_errands
       SET effect_state = 'unknown', effect_attempt_id = 'att-ep-2', latest_facts_json = ?
       WHERE id = 'errand-epoch-adopt'`,
      JSON.stringify({ effectAttemptId: 'att-ep-2', orderId: 'TIX-EP-2002' }),
    );

    const adoptMail = parseGmailMessage(
      buildParsedGmailMessage({
        id: 'gm-epoch-adopt-1',
        from: 'tickets@tix.example',
        to: 'soji.web@assistant.example',
        subject: 'Order confirmed — TIX-EP-2002',
        text: 'Order confirmed for reference TIX-EP-2002.',
        html: '<p>Confirmed TIX-EP-2002</p>',
        authHeader: auth,
        extraHeaders: [{ name: 'Auto-Submitted', value: 'auto-generated' }],
      }),
    );
    const adoptVerdict = authenticateSender(adoptMail.headers, {
      principalAddresses: principalRecognizer(['taslim@principal.example']),
    });

    // Simulate a racing fresh caller that sees no existing row initially; during prepareReceiptCapture,
    // an epoch-1 pending reservation appears and takeover advances the errand to epoch 2.
    const racingAdoptGmail: GmailApi = {
      ...gmail,
      getMessage: async () => {
        await db.run(
          `INSERT INTO gws_ea_browser_receipts (
             id, errand_id, matched_status, gmail_message_id, merchant_domain, sender_address,
             recipient_address, subject, received_at, disk_bytes, scrubbed_text, proof_attempt_id, created_at
           ) VALUES ('rcpt-adopt-ep1', 'errand-epoch-adopt', 'matched', 'gm-epoch-adopt-1', 'tix.example',
             'tickets@tix.example', 'soji.web@assistant.example', 'Order confirmed — TIX-EP-2002',
             '2026-12-13T15:02:00.000Z', -1, 'Confirmed', ?, '2026-12-13T15:02:00.000Z')`,
          JSON.stringify({ attemptId: 'att-ep-2', controlEpoch: 1 }),
        );
        await coordinator.requestTakeControl('errand-epoch-adopt', 1, new Date('2026-12-13T15:02:10.000Z'));
        return undefined;
      },
    };
    const adoptOutcome = await interceptBrowserReceiptMail({
      mail: adoptMail,
      verdict: adoptVerdict,
      gmail: racingAdoptGmail,
      at: new Date('2026-12-13T15:02:20.000Z'),
      isAutomatedMail: true,
      checkRateLimit: async () => false,
      browserRootDir: tmpRoot,
    });
    expect(adoptOutcome).toEqual({
      kind: 'captured',
      receiptId: 'rcpt-adopt-ep1',
      errandId: 'errand-epoch-adopt',
    });
    expect((await coordinator.getErrand('errand-epoch-adopt'))?.control_epoch).toBe(2);
    expect((await coordinator.getErrand('errand-epoch-adopt'))?.effect_state).toBe('unknown');
  });
});
