import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { log } from '../../log.js';
import { normalizePaymentIsoTimestamp, onPaymentProviderDisconnected } from '../gws-ea-browser/payment-provider.js';
import { catalogEntry } from './catalog.js';
import { CATALOG_POLICY_FILE_ENV, CONNECTIONS_ROOT_ENV } from './config.js';
import { recordHostCliReceipt } from './host-cli-receipt.js';
import { isHostCliEntry, type HostCliEntry } from './host-process.js';
import { createLinkPaymentProvider, sweepLinkTempFiles, validateLinkApprovalUrl } from './link-payment-provider.js';
import type { ConnectionsStore } from './store.js';
import type { FakeLinkControl, FakeLinkRecord } from './testing/fake-link-cli.js';
import { testConnectionsStore } from './testing/store.js';

const FAKE_LINK = path.join(import.meta.dirname, 'testing', 'fake-link-cli.ts');

function linkEntry(): HostCliEntry {
  const entry = catalogEntry('link');
  if (!entry || !isHostCliEntry(entry)) throw new Error('Link must be a host CLI entry');
  return entry;
}

describe('link-payment-provider', () => {
  let base: string;
  let connectionsDir: string;
  let workDir: string;
  let installDir: string;
  let policyFile: string;
  let store: ConnectionsStore;

  function writePolicy(enabled = true): void {
    fs.writeFileSync(
      policyFile,
      JSON.stringify({
        schemaVersion: 1,
        link: { enabled, versions: { [linkEntry().transport.version]: { installationDir: installDir } } },
        shop: null,
      }),
      { mode: 0o600 },
    );
  }

  function writeAuthFile(): void {
    fs.mkdirSync(workDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(workDir, 'auth.json'),
      JSON.stringify({
        auth: {
          access_token: 'tok_test',
          refresh_token: 'rt_test',
          expires_in: 3600,
          token_type: 'Bearer',
          expires_at: Date.now() + 3_600_000,
        },
        pendingDeviceAuth: null,
      }),
      { mode: 0o600 },
    );
  }

  function writeControl(control: FakeLinkControl): void {
    fs.mkdirSync(workDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(workDir, 'fake-link.json'), JSON.stringify(control));
  }

  function readRecords(): FakeLinkRecord[] {
    const file = path.join(workDir, 'fake-link.jsonl');
    if (!fs.existsSync(file)) return [];
    return fs
      .readFileSync(file, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as FakeLinkRecord);
  }

  async function installFakeCli(): Promise<void> {
    const pkgDir = path.join(installDir, 'node_modules', '@stripe', 'link-cli');
    fs.mkdirSync(path.join(pkgDir, 'dist'), { recursive: true });
    fs.writeFileSync(
      path.join(pkgDir, 'package.json'),
      JSON.stringify({
        name: '@stripe/link-cli',
        version: linkEntry().transport.version,
        type: 'module',
        bin: { 'link-cli': 'dist/cli.js' },
      }),
    );
    fs.writeFileSync(path.join(pkgDir, 'dist', 'cli.js'), `import ${JSON.stringify(pathToFileURL(FAKE_LINK).href)};\n`);
    const undiciDir = path.join(installDir, 'node_modules', 'undici');
    fs.mkdirSync(undiciDir, { recursive: true });
    fs.writeFileSync(path.join(undiciDir, 'package.json'), JSON.stringify({ name: 'undici', version: '7.30.2' }));
    fs.writeFileSync(path.join(undiciDir, 'index.js'), 'module.exports = {};\n');
    await recordHostCliReceipt(installDir, linkEntry().transport);
  }

  async function connectLinkApp(): Promise<void> {
    const app = await store.create({ name: 'Link', transport: 'host_cli', catalogId: 'link' });
    await store.connect(app.id, app.version, { kind: 'none' });
  }

  beforeEach(async () => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'link-pay-provider-')));
    connectionsDir = path.join(base, 'connections');
    workDir = path.join(connectionsDir, 'link');
    installDir = path.join(base, 'install');
    policyFile = path.join(base, 'catalog.json');
    ({ store } = testConnectionsStore(connectionsDir));
    vi.stubEnv(CONNECTIONS_ROOT_ENV, connectionsDir);
    vi.stubEnv(CATALOG_POLICY_FILE_ENV, policyFile);
    await installFakeCli();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    fs.rmSync(base, { recursive: true, force: true });
  });

  it('validates Link/Stripe approval URLs strictly', () => {
    expect(validateLinkApprovalUrl('https://app.link.com/approve/sr_1')).toBe('https://app.link.com/approve/sr_1');
    expect(validateLinkApprovalUrl('https://pay.stripe.com/approve/sr_1')).toBe('https://pay.stripe.com/approve/sr_1');
    expect(validateLinkApprovalUrl('https://evil.example/approve/sr_1')).toBeUndefined();
    expect(validateLinkApprovalUrl('http://app.link.com/approve/sr_1')).toBeUndefined();
    expect(validateLinkApprovalUrl('https://user:pass@app.link.com/approve/sr_1')).toBeUndefined();
  });

  it('gates availability on operator policy, connected app, verified receipt, and auth.json', async () => {
    const provider = createLinkPaymentProvider({ store: async () => store });
    expect((await provider.isAvailable()).available).toBe(false);

    writePolicy(true);
    expect(await provider.isAvailable()).toMatchObject({ available: false, reason: 'not_connected' });

    await connectLinkApp();
    expect(await provider.isAvailable()).toMatchObject({ available: false, reason: 'needs_reconnecting' });

    writeAuthFile();
    expect(await provider.isAvailable()).toEqual({ available: true });

    // Tampered CLI binary fails receipt verification.
    fs.appendFileSync(path.join(installDir, 'node_modules/@stripe/link-cli/dist/cli.js'), '\n// tamper\n');
    expect(await provider.isAvailable()).toMatchObject({ available: false, reason: 'not_installed' });
  });

  it('creates card, recurring, and link_pay_token spend requests with exact --flag=value argv', async () => {
    writePolicy(true);
    await connectLinkApp();
    writeAuthFile();
    const provider = createLinkPaymentProvider({ store: async () => store });

    // One-time card with tricky comma/colon item name and forged approval URL rejected.
    writeControl({
      spendRequest: {
        id: 'sr_card_1',
        status: 'pending_approval',
        approvalUrl: 'https://app.link.com/approve/sr_card_1',
      },
    });
    const cardRes = await provider.createAuthorization({
      intentId: 'intent-card-1',
      idempotencyKey: 'idem-card-1',
      instrumentKind: 'card',
      merchantName: 'Shop: Example, Inc',
      merchantUrl: 'https://shop.example',
      amountMinor: 2499,
      currency: 'USD',
      context:
        'Assistant browser checkout on shop.example for $24.99 USD. Host-verified checkout total locked prior to approval.',
      lineItems: [{ name: 'Mug, Blue: Large', quantity: 1 }],
      totals: [{ type: 'total', displayText: 'Total: USD', amountMinor: 2499 }],
      recurring: { interval: 'month', intervalCount: 1 },
    });
    expect(cardRes).toMatchObject({
      ok: true,
      externalRequestId: 'sr_card_1',
      status: 'pending',
      approvalUrl: 'https://app.link.com/approve/sr_card_1',
    });

    // Link Pay Token omits merchant-name/merchant-url and passes merchant-account-id.
    writeControl({
      spendRequest: {
        id: 'sr_lpt_1',
        status: 'pending_approval',
        approvalUrl: 'https://evil.example/phish',
      },
    });
    const lptRes = await provider.createAuthorization({
      intentId: 'intent-lpt-1',
      idempotencyKey: 'idem-lpt-1',
      instrumentKind: 'steering_token',
      steeringProtocol: 'link_pay_token',
      merchantAccountId: 'acct_123456',
      merchantName: 'Stripe Shop',
      merchantUrl: 'https://checkout.stripe.com',
      amountMinor: 1500,
      currency: 'USD',
      context:
        'Assistant browser checkout on stripe shop for $15.00 USD. Host-verified checkout total locked prior to approval.',
      lineItems: [{ name: 'Sticker Pack', quantity: 1 }],
      totals: [{ type: 'total', displayText: 'Total', amountMinor: 1500 }],
    });
    expect(lptRes).toMatchObject({ ok: true, externalRequestId: 'sr_lpt_1', status: 'pending' });
    // Non-Link approval URL must be stripped.
    if (lptRes.ok) expect(lptRes.approvalUrl).toBeUndefined();

    const records = readRecords();
    expect(records).toHaveLength(4);
    expect(records[0].args).toContain('--no-request-approval');
    expect(records[0].args).not.toContain('--request-approval');
    expect(records[0].args).toContain('--credential-type=card');
    expect(records[0].args).toContain('--currency=usd');
    expect(records[0].args).toContain('--recurring-interval=month');
    expect(records[0].args).toContain('--recurring-interval-count=1');
    expect(records[0].args).toContain('--metadata=gws_ea_intent_id:intent-card-1');
    expect(records[0].args).toContain('--line-item=name:Mug Blue Large,quantity:1');
    expect(records[0].args.slice(-2)).toEqual(['--format', 'json']);
    expect(records[0].proxy).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u);
    expect(records[1].args).toEqual(['spend-request', 'request-approval', 'sr_card_1', '--format', 'json']);

    expect(records[2].args).toContain('--no-request-approval');
    expect(records[2].args).toContain('--credential-type=link_pay_token');
    expect(records[2].args).toContain('--merchant-account-id=acct_123456');
    expect(records[2].args.some((a) => a.startsWith('--merchant-name'))).toBe(false);
    expect(records[2].args.some((a) => a.startsWith('--merchant-url'))).toBe(false);
    expect(records[3].args).toEqual(['spend-request', 'request-approval', 'sr_lpt_1', '--format', 'json']);
  });

  it('handles request-approval failure with externalRequestId, immediate create statuses, and missing merchantAccountId', async () => {
    writePolicy(true);
    await connectLinkApp();
    writeAuthFile();
    const provider = createLinkPaymentProvider({ store: async () => store });

    // Steering token without merchantAccountId is rejected before spawning CLI.
    const missingAccount = await provider.createAuthorization({
      intentId: 'intent-missing-acct',
      idempotencyKey: 'idem-missing-acct',
      instrumentKind: 'steering_token',
      steeringProtocol: 'link_pay_token',
      merchantName: 'Stripe Shop',
      merchantUrl: 'https://checkout.stripe.com',
      amountMinor: 1500,
      currency: 'USD',
      context: 'Checkout for $15.00 USD',
      lineItems: [{ name: 'Item', quantity: 1 }],
      totals: [{ type: 'total', displayText: 'Total', amountMinor: 1500 }],
    });
    expect(missingAccount).toMatchObject({ ok: false, reason: 'rejected' });
    expect(readRecords()).toHaveLength(0);

    // request-approval failure preserves createdId in externalRequestId for durable revocation.
    writeControl({
      spendRequest: {
        id: 'sr_revoke_me',
        requestApprovalError: 'Upstream approval service unavailable',
      },
    });
    const approvalFailed = await provider.createAuthorization({
      intentId: 'intent-approval-fail',
      idempotencyKey: 'idem-approval-fail',
      instrumentKind: 'card',
      merchantName: 'Shop',
      merchantUrl: 'https://shop.example',
      amountMinor: 1000,
      currency: 'USD',
      context: 'Checkout for $10.00 USD',
      lineItems: [{ name: 'Item', quantity: 1 }],
      totals: [{ type: 'total', displayText: 'Total', amountMinor: 1000 }],
    });
    expect(approvalFailed).toEqual({
      ok: false,
      reason: 'error',
      externalRequestId: 'sr_revoke_me',
      message: 'Upstream approval service unavailable',
    });

    // request-approval omitting id falls back to createdId.
    writeControl({
      spendRequest: {
        id: 'sr_id_fallback',
        requestApprovalStatus: 'pending_approval',
        requestApprovalId: null,
      },
    });
    const fallbackRes = await provider.createAuthorization({
      intentId: 'intent-fallback',
      idempotencyKey: 'idem-fallback',
      instrumentKind: 'card',
      merchantName: 'Shop',
      merchantUrl: 'https://shop.example',
      amountMinor: 1000,
      currency: 'USD',
      context: 'Checkout for $10.00 USD',
      lineItems: [{ name: 'Item', quantity: 1 }],
      totals: [{ type: 'total', displayText: 'Total', amountMinor: 1000 }],
    });
    expect(fallbackRes).toMatchObject({
      ok: true,
      externalRequestId: 'sr_id_fallback',
      status: 'pending',
    });

    // Immediate non-created status skips request-approval completely.
    const countBeforeImmediate = readRecords().length;
    writeControl({
      spendRequest: {
        id: 'sr_auto_approved',
        status: 'approved',
      },
    });
    const immediateRes = await provider.createAuthorization({
      intentId: 'intent-immediate',
      idempotencyKey: 'idem-immediate',
      instrumentKind: 'card',
      merchantName: 'Shop',
      merchantUrl: 'https://shop.example',
      amountMinor: 1000,
      currency: 'USD',
      context: 'Checkout for $10.00 USD',
      lineItems: [{ name: 'Item', quantity: 1 }],
      totals: [{ type: 'total', displayText: 'Total', amountMinor: 1000 }],
    });
    expect(immediateRes).toMatchObject({
      ok: true,
      externalRequestId: 'sr_auto_approved',
      status: 'approved',
    });
    expect(readRecords().slice(countBeforeImmediate)).toHaveLength(1);

    // Unrecognized create status still returns externalRequestId for revocation.
    writeControl({
      spendRequest: {
        id: 'sr_weird_status',
        createStatus: 'mystery_state',
      },
    });
    const unknownCreate = await provider.createAuthorization({
      intentId: 'intent-weird',
      idempotencyKey: 'idem-weird',
      instrumentKind: 'card',
      merchantName: 'Shop',
      merchantUrl: 'https://shop.example',
      amountMinor: 1000,
      currency: 'USD',
      context: 'Checkout for $10.00 USD',
      lineItems: [{ name: 'Item', quantity: 1 }],
      totals: [{ type: 'total', displayText: 'Total', amountMinor: 1000 }],
    });
    expect(unknownCreate).toMatchObject({
      ok: false,
      reason: 'error',
      externalRequestId: 'sr_weird_status',
    });

    // Ambiguous create CLI error preserves reason: 'error' so orphan recovery still checks Link.
    writeControl({
      spendRequest: {
        createError: 'Connection reset after sending request',
      },
    });
    const ambiguousCreate = await provider.createAuthorization({
      intentId: 'intent-ambiguous',
      idempotencyKey: 'idem-ambiguous',
      instrumentKind: 'card',
      merchantName: 'Shop',
      merchantUrl: 'https://shop.example',
      amountMinor: 1000,
      currency: 'USD',
      context: 'Checkout for $10.00 USD',
      lineItems: [{ name: 'Item', quantity: 1 }],
      totals: [{ type: 'total', displayText: 'Total', amountMinor: 1000 }],
    });
    expect(ambiguousCreate).toEqual({
      ok: false,
      reason: 'error',
      message: 'Connection reset after sending request',
    });
  });

  it('refuses a spend request answer that is not the one-item array link-cli streams it in', async () => {
    writePolicy(true);
    await connectLinkApp();
    writeAuthFile();
    writeControl({ spendRequest: { id: 'sr_bare', bareStreamedOutput: true } });
    const provider = createLinkPaymentProvider({ store: async () => store });

    const created = await provider.createAuthorization({
      intentId: 'intent-bare',
      idempotencyKey: 'idem-bare',
      instrumentKind: 'card',
      merchantName: 'Shop',
      merchantUrl: 'https://shop.example',
      amountMinor: 1000,
      currency: 'USD',
      context: 'Checkout for $10.00 USD',
      lineItems: [{ name: 'Item', quantity: 1 }],
      totals: [{ type: 'total', displayText: 'Total', amountMinor: 1000 }],
    });
    expect(created).toEqual({ ok: false, reason: 'error', message: 'Link returned an unexpected answer.' });
  });

  it('logs Link failure text except on credential retrievals, and never a Link Pay Token', async () => {
    writePolicy(true);
    await connectLinkApp();
    writeAuthFile();
    const provider = createLinkPaymentProvider({ store: async () => store });
    const token = 'lpt_live_secret_token_777';
    const warn = vi.spyOn(log, 'warn');
    try {
      writeControl({ spendRequest: { createError: 'Upstream approval service unavailable' } });
      await provider.createAuthorization({
        intentId: 'intent-log',
        idempotencyKey: 'idem-log',
        instrumentKind: 'card',
        merchantName: 'Shop',
        merchantUrl: 'https://shop.example',
        amountMinor: 1000,
        currency: 'USD',
        context: 'Checkout for $10.00 USD',
        lineItems: [{ name: 'Item', quantity: 1 }],
        totals: [{ type: 'total', displayText: 'Total', amountMinor: 1000 }],
      });
      expect(warn).toHaveBeenCalledWith('Link command failed', {
        command: 'spend-request create',
        exitCode: 1,
        message: 'Upstream approval service unavailable',
      });

      writeControl({
        spendRequest: { id: 'sr_lpt_bare', status: 'approved', linkPayToken: token, bareStreamedOutput: true },
      });
      expect(await provider.issueCredential('sr_lpt_bare', 'steering_token')).toEqual({
        ok: false,
        reason: 'error',
        message: 'Link returned an unexpected answer.',
      });
      expect(warn).toHaveBeenCalledWith('Link answered in an unexpected shape', {
        command: 'spend-request retrieve',
        shape: 'object',
      });

      writeControl({
        spendRequest: { retrieveError: `Failed to retrieve spend request (500): {"link_pay_token":"${token}"}` },
      });
      expect(await provider.issueCredential('sr_lpt_err', 'steering_token')).toMatchObject({
        ok: false,
        reason: 'error',
      });
      expect(warn).toHaveBeenCalledWith('Link command failed', { command: 'spend-request retrieve', exitCode: 1 });

      expect(JSON.stringify(warn.mock.calls)).not.toContain(token);
    } finally {
      warn.mockRestore();
    }
  });

  it('reads a request-approval answer with only the id and approval URL as awaiting approval', async () => {
    writePolicy(true);
    await connectLinkApp();
    writeAuthFile();
    writeControl({
      spendRequest: {
        id: 'sr_minimal',
        requestApprovalStatus: null,
        approvalUrl: 'https://app.link.com/approve/sr_minimal',
        expiresAt: '2026-12-11T20:00:00Z',
      },
    });
    const provider = createLinkPaymentProvider({ store: async () => store });

    const created = await provider.createAuthorization({
      intentId: 'intent-minimal',
      idempotencyKey: 'idem-minimal',
      instrumentKind: 'card',
      merchantName: 'Shop',
      merchantUrl: 'https://shop.example',
      amountMinor: 1000,
      currency: 'USD',
      context: 'Checkout for $10.00 USD',
      lineItems: [{ name: 'Item', quantity: 1 }],
      totals: [{ type: 'total', displayText: 'Total', amountMinor: 1000 }],
    });
    expect(created).toEqual({
      ok: true,
      externalRequestId: 'sr_minimal',
      status: 'pending',
      approvalUrl: 'https://app.link.com/approve/sr_minimal',
      expiresAt: '2026-12-11T20:00:00.000Z',
    });
  });

  it('maps the spend-request statuses link-cli reports', async () => {
    writePolicy(true);
    await connectLinkApp();
    writeAuthFile();
    const provider = createLinkPaymentProvider({ store: async () => store });

    const cases = [
      ['created', 'pending'],
      ['pending_approval', 'pending'],
      ['approved', 'approved'],
      ['submitted', 'approved'],
      ['succeeded', 'approved'],
      ['denied', 'declined'],
      ['failed', 'declined'],
      ['expired', 'expired'],
      ['canceled', 'cancelled'],
    ] as const;
    for (const [linkStatus, status] of cases) {
      writeControl({ spendRequest: { id: `sr_${linkStatus}`, status: linkStatus } });
      expect(await provider.pollAuthorization(`sr_${linkStatus}`)).toMatchObject({ ok: true, status });
    }
  });

  it('polls authorization, finds orphan by metadata, and issues card (cleaning tmp) and LPT credentials', async () => {
    writePolicy(true);
    await connectLinkApp();
    writeAuthFile();
    const provider = createLinkPaymentProvider({ store: async () => store });

    // Poll requires_action with valid HTTPS action_url.
    writeControl({
      spendRequest: {
        id: 'sr_poll_1',
        status: 'requires_action',
        nextAction: {
          type: 'bank_step_up',
          display_message: 'Verify in Link',
          action_url: 'https://app.link.com/verify/1',
          resolution: 'auto_resume',
          expires_at: null,
        },
      },
    });
    const polled = await provider.pollAuthorization('sr_poll_1');
    expect(polled).toEqual({
      ok: true,
      status: 'requires_action',
      nextAction: {
        type: 'bank_step_up',
        displayMessage: 'Verify in Link',
        actionUrl: 'https://app.link.com/verify/1',
        resolution: 'auto_resume',
        expiresAt: null,
      },
    });

    // Orphan lookup matches gws_ea_intent_id metadata.
    writeControl({
      spendRequest: {
        listItems: [
          { id: 'sr_other', metadata: { gws_ea_intent_id: 'other' } },
          { id: 'sr_found', metadata: { gws_ea_intent_id: 'intent-lost' } },
        ],
      },
    });
    expect(await provider.findOrphanAuthorization?.('intent-lost')).toEqual({
      status: 'found',
      externalRequestId: 'sr_found',
    });
    expect(readRecords().at(-1)?.args).toContain('--include-history');
    expect(await provider.findOrphanAuthorization?.('intent-absent')).toEqual({ status: 'not_found' });

    // Card issue reads via private output file and deletes temp dir in finally.
    writeControl({
      spendRequest: {
        id: 'sr_card_ok',
        status: 'approved',
        card: {
          number: '4242 4242 4242 4242',
          exp_month: 12,
          exp_year: 2029,
          cvc: '842',
          cardholder_name: 'Alex Morgan',
          billing_address: { postal_code: '94107' },
        },
      },
    });
    const cardIssued = await provider.issueCredential('sr_card_ok', 'card');
    expect(cardIssued).toEqual({
      ok: true,
      credential: {
        kind: 'card',
        pan: '4242424242424242',
        expMonth: 12,
        expYear: 2029,
        cvc: '842',
        cardholderName: 'Alex Morgan',
        billingAddress: { postalCode: '94107' },
      },
    });
    const tmpDir = path.join(workDir, 'tmp');
    expect(fs.readdirSync(tmpDir)).toEqual([]);

    // LPT issue reads link_pay_token directly in memory.
    writeControl({
      spendRequest: {
        id: 'sr_lpt_ok',
        status: 'approved',
        linkPayToken: 'lpt_live_secret_token_999',
      },
    });
    const lptIssued = await provider.issueCredential('sr_lpt_ok', 'steering_token');
    expect(lptIssued).toEqual({
      ok: true,
      credential: {
        kind: 'steering_token',
        protocol: 'link_pay_token',
        token: 'lpt_live_secret_token_999',
      },
    });
  });

  it('cancels spend requests even when disabled, handles disconnect without re-notifying, and sweeps tmp files', async () => {
    writePolicy(false);
    await connectLinkApp();
    writeAuthFile();
    writeControl({ spendRequest: { id: 'sr_cancel_1' } });
    const provider = createLinkPaymentProvider({ store: async () => store });

    const cancelled = await provider.cancelAuthorization('sr_cancel_1', { reason: 'disconnect' });
    expect(cancelled).toEqual({ ok: true, status: 'cancelled' });

    // Auth refusal on disconnect does NOT trigger disconnect notification loop.
    const disconnectedSpy = vi.fn();
    const unsub = onPaymentProviderDisconnected(disconnectedSpy);
    try {
      writeControl({ spendRequest: { authRefused: true } });
      const refused = await provider.cancelAuthorization('sr_cancel_2', { reason: 'disconnect' });
      expect(refused).toMatchObject({ ok: false, reason: 'auth_refused' });
      expect(disconnectedSpy).not.toHaveBeenCalled();

      // Normal auth refusal DOES notify payment provider disconnect.
      const refusedNormal = await provider.cancelAuthorization('sr_cancel_3', { reason: 'normal' });
      expect(refusedNormal).toMatchObject({ ok: false, reason: 'auth_refused' });
      expect(disconnectedSpy).toHaveBeenCalledWith('link');
    } finally {
      unsub();
    }

    // Leftover temp files are cleaned by sweepLinkTempFiles().
    const staleDir = path.join(workDir, 'tmp', 'card-stale');
    fs.mkdirSync(staleDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(staleDir, 'card.json'), '{}', { mode: 0o600 });
    await sweepLinkTempFiles();
    expect(fs.existsSync(path.join(workDir, 'tmp'))).toBe(false);
  });

  it('returns structured inconclusive results for findOrphanAuthorization on unavailable, error, invalid response, and timeout', async () => {
    const provider = createLinkPaymentProvider({ store: async () => store });
    expect(await provider.findOrphanAuthorization?.('intent-1')).toEqual({
      status: 'inconclusive',
      reason: 'unavailable',
    });

    writePolicy(true);
    await connectLinkApp();
    writeAuthFile();

    writeControl({ spendRequest: { listError: 'Internal server error details' } });
    expect(await provider.findOrphanAuthorization?.('intent-1')).toEqual({
      status: 'inconclusive',
      reason: 'cli_error',
    });

    const disconnectedSpy = vi.fn();
    const unsub = onPaymentProviderDisconnected(disconnectedSpy);
    try {
      writeControl({ spendRequest: { authRefused: true } });
      expect(await provider.findOrphanAuthorization?.('intent-1')).toEqual({
        status: 'inconclusive',
        reason: 'cli_error',
      });
      expect(disconnectedSpy).toHaveBeenCalledWith('link');
    } finally {
      unsub();
    }

    writeControl({ spendRequest: { listRawResponse: { unexpected: true } } });
    expect(await provider.findOrphanAuthorization?.('intent-1')).toEqual({
      status: 'inconclusive',
      reason: 'invalid_response',
    });

    const shortTimeoutProvider = createLinkPaymentProvider({ store: async () => store, commandTimeoutMs: 250 });
    writeControl({ spendRequest: { listDelayMs: 5_000 } });
    expect(await shortTimeoutProvider.findOrphanAuthorization?.('intent-1')).toEqual({
      status: 'inconclusive',
      reason: 'timeout',
    });
  });

  it('normalizes expires_at timestamps to canonical UTC ISO-8601 and omits malformed values', async () => {
    expect(normalizePaymentIsoTimestamp('2026-12-09T20:00:00Z')).toBe('2026-12-09T20:00:00.000Z');
    expect(normalizePaymentIsoTimestamp('2026-12-09T22:00:00+02:00')).toBe('2026-12-09T20:00:00.000Z');
    expect(normalizePaymentIsoTimestamp('2026-12-09T20:00:00')).toBeUndefined();
    expect(normalizePaymentIsoTimestamp('not-a-timestamp')).toBeUndefined();
    expect(normalizePaymentIsoTimestamp(1733774400000)).toBeUndefined();

    writePolicy(true);
    await connectLinkApp();
    writeAuthFile();
    const provider = createLinkPaymentProvider({ store: async () => store });

    // Non-millisecond UTC on createAuthorization -> canonical .000Z.
    writeControl({
      spendRequest: {
        id: 'sr_ts_utc',
        status: 'pending_approval',
        expiresAt: '2026-12-09T20:00:00Z',
      },
    });
    const createdUtc = await provider.createAuthorization({
      intentId: 'intent-ts-utc',
      idempotencyKey: 'idem-ts-utc',
      instrumentKind: 'card',
      merchantName: 'Shop',
      merchantUrl: 'https://shop.example',
      amountMinor: 500,
      currency: 'USD',
      context: 'Checkout for $5.00 USD',
      lineItems: [{ name: 'Item', quantity: 1 }],
      totals: [{ type: 'total', displayText: 'Total', amountMinor: 500 }],
    });
    expect(createdUtc).toMatchObject({ ok: true, expiresAt: '2026-12-09T20:00:00.000Z' });

    // Offset timestamp on pollAuthorization & nextAction -> canonical UTC.
    writeControl({
      spendRequest: {
        id: 'sr_ts_offset',
        status: 'requires_action',
        expiresAt: '2026-12-09T22:00:00+02:00',
        nextAction: {
          type: 'verify',
          display_message: 'Verify',
          action_url: 'https://app.link.com/verify/ts',
          resolution: 'auto_resume',
          expires_at: '2026-12-09T22:00:00+02:00',
        },
      },
    });
    const polledOffset = await provider.pollAuthorization('sr_ts_offset');
    expect(polledOffset).toMatchObject({
      ok: true,
      expiresAt: '2026-12-09T20:00:00.000Z',
      nextAction: { expiresAt: '2026-12-09T20:00:00.000Z' },
    });

    // Malformed timestamps are omitted (and null on nextAction.expiresAt).
    writeControl({
      spendRequest: {
        id: 'sr_ts_bad',
        status: 'requires_action',
        expiresAt: 'tomorrow at noon',
        nextAction: {
          type: 'verify',
          display_message: 'Verify',
          action_url: 'https://app.link.com/verify/bad',
          resolution: 'auto_resume',
          expires_at: '2026-12-09T20:00:00',
        },
      },
    });
    const polledBad = await provider.pollAuthorization('sr_ts_bad');
    expect(polledBad.ok).toBe(true);
    if (polledBad.ok) {
      expect(polledBad.expiresAt).toBeUndefined();
      expect(polledBad.nextAction?.expiresAt).toBeNull();
    }
  });

  it('handles poll --next-action fallback, poll not_found, bad credential outputs, and cancel already_terminal', async () => {
    writePolicy(true);
    await connectLinkApp();
    writeAuthFile();
    const provider = createLinkPaymentProvider({ store: async () => store });

    // pollAuthorization falls back to --next-action when requires_action response omits next_action.
    writeControl({
      spendRequest: {
        id: 'sr_na_fallback',
        status: 'requires_action',
        omitNextActionOnRetrieve: true,
        nextAction: {
          type: 'step_up',
          display_message: 'Complete check in Link',
          action_url: 'https://app.link.com/step-up/1',
          resolution: 'auto_resume',
          expires_at: '2026-12-09T20:00:00Z',
        },
      },
    });
    const polledFallback = await provider.pollAuthorization('sr_na_fallback');
    expect(polledFallback).toEqual({
      ok: true,
      status: 'requires_action',
      nextAction: {
        type: 'step_up',
        displayMessage: 'Complete check in Link',
        actionUrl: 'https://app.link.com/step-up/1',
        resolution: 'auto_resume',
        expiresAt: '2026-12-09T20:00:00.000Z',
      },
    });
    expect(readRecords().some((r) => r.args.includes('--next-action'))).toBe(true);

    // pollAuthorization maps not found errors to reason: 'not_found'.
    writeControl({ spendRequest: { retrieveError: 'Spend request sr_missing not found' } });
    expect(await provider.pollAuthorization('sr_missing')).toEqual({
      ok: false,
      reason: 'not_found',
      message: 'Spend request not found.',
    });

    // issueCredential rejects corrupt card file and cleans temp directory.
    writeControl({ spendRequest: { id: 'sr_bad_json', status: 'approved', rawCardFileContent: '{not valid json' } });
    expect(await provider.issueCredential('sr_bad_json', 'card')).toMatchObject({
      ok: false,
      reason: 'error',
    });
    expect(fs.readdirSync(path.join(workDir, 'tmp'))).toEqual([]);

    // issueCredential rejects incomplete card payload and cleans temp directory.
    writeControl({
      spendRequest: {
        id: 'sr_incomplete_card',
        status: 'approved',
        rawCardFileContent: JSON.stringify({ card: { number: '4242', exp_month: 12, exp_year: 2029, cvc: '12' } }),
      },
    });
    expect(await provider.issueCredential('sr_incomplete_card', 'card')).toMatchObject({
      ok: false,
      reason: 'error',
    });
    expect(fs.readdirSync(path.join(workDir, 'tmp'))).toEqual([]);

    // issueCredential returns not_approved or expired when link_pay_token is absent.
    writeControl({ spendRequest: { id: 'sr_no_lpt', status: 'pending_approval' } });
    expect(await provider.issueCredential('sr_no_lpt', 'steering_token')).toMatchObject({
      ok: false,
      reason: 'not_approved',
    });

    writeControl({ spendRequest: { id: 'sr_expired_lpt', status: 'expired' } });
    expect(await provider.issueCredential('sr_expired_lpt', 'steering_token')).toMatchObject({
      ok: false,
      reason: 'expired',
    });

    // cancelAuthorization maps terminal spend-request errors to ok: true, status: 'already_terminal'.
    writeControl({ spendRequest: { cancelError: 'Spend request is already cancelled' } });
    expect(await provider.cancelAuthorization('sr_already_done')).toEqual({
      ok: true,
      status: 'already_terminal',
    });
  });
});
