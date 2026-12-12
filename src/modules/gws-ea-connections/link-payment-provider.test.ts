import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { log } from '../../log.js';
import type { PaymentAuthorizationRequest } from '../gws-ea-browser/payment-provider.js';
import { normalizePaymentIsoTimestamp, onPaymentProviderDisconnected } from '../gws-ea-browser/payment-provider.js';
import { CATALOG_POLICY_FILE_ENV, CONNECTIONS_ROOT_ENV } from './config.js';
import { createLinkPaymentProvider, sweepLinkTempFiles, validateLinkApprovalUrl } from './link-payment-provider.js';
import type { ConnectionsStore } from './store.js';
import {
  installFakeLinkCli,
  LINK_TEST_CARD,
  LINK_TEST_PAY_TOKEN,
  readFakeLinkRecords,
  writeFakeLinkControl,
  writeLinkAuthFile,
  writeLinkPolicy,
  type FakeLinkSetup,
} from './testing/link-harness.js';
import { testConnectionsStore } from './testing/store.js';

/** Every log method, so a test can read everything the provider logged. */
function spyOnLogs(): { readonly text: () => string; readonly count: () => number } {
  const spies = (['debug', 'info', 'warn', 'error', 'fatal'] as const).map((level) => vi.spyOn(log, level));
  return {
    text: () => JSON.stringify(spies.map((spy) => spy.mock.calls)),
    count: () => spies.reduce((total, spy) => total + spy.mock.calls.length, 0),
  };
}

const cardRequest = (overrides: Partial<PaymentAuthorizationRequest> = {}): PaymentAuthorizationRequest => ({
  intentId: 'intent-mug',
  idempotencyKey: 'idem-mug',
  instrumentKind: 'card',
  merchantName: 'Example Coffee Shop',
  merchantUrl: 'https://shop.example',
  amountMinor: 1000,
  currency: 'USD',
  context: 'Checkout for $10.00 USD',
  lineItems: [{ name: 'Item', quantity: 1 }],
  totals: [{ type: 'total', displayText: 'Total', amountMinor: 1000 }],
  ...overrides,
});

describe('link-payment-provider', () => {
  let base: string;
  let connectionsDir: string;
  let workDir: string;
  let installDir: string;
  let policyFile: string;
  let store: ConnectionsStore;

  const writeControl = (control: FakeLinkSetup): void => writeFakeLinkControl(workDir, control);
  const readRecords = () => readFakeLinkRecords(workDir);

  async function connectLinkApp(): Promise<void> {
    const app = await store.create({ name: 'Link', transport: 'host_cli', catalogId: 'link' });
    await store.connect(app.id, app.version, { kind: 'none' });
  }

  async function signedInProvider(): Promise<ReturnType<typeof createLinkPaymentProvider>> {
    writeLinkPolicy(policyFile, installDir);
    await connectLinkApp();
    writeLinkAuthFile(workDir);
    return createLinkPaymentProvider({ store: async () => store });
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
    await installFakeLinkCli(installDir);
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

    writeLinkPolicy(policyFile, installDir);
    expect(await provider.isAvailable()).toMatchObject({ available: false, reason: 'not_connected' });

    await connectLinkApp();
    expect(await provider.isAvailable()).toMatchObject({ available: false, reason: 'needs_reconnecting' });

    writeLinkAuthFile(workDir);
    expect(await provider.isAvailable()).toEqual({ available: true });

    // Tampered CLI binary fails receipt verification.
    fs.appendFileSync(path.join(installDir, 'node_modules/@stripe/link-cli/dist/cli.js'), '\n// tamper\n');
    expect(await provider.isAvailable()).toMatchObject({ available: false, reason: 'not_installed' });
  });

  it('creates card, recurring, and link_pay_token spend requests with exact --flag=value argv', async () => {
    const provider = await signedInProvider();

    // One-time card with tricky comma/colon item name.
    writeControl({ linkScenario: 'card-approved' });
    const cardRes = await provider.createAuthorization(
      cardRequest({
        intentId: 'intent-card-1',
        merchantName: 'Shop: Example, Inc',
        amountMinor: 2499,
        lineItems: [{ name: 'Mug, Blue: Large', quantity: 1 }],
        totals: [{ type: 'total', displayText: 'Total: USD', amountMinor: 2499 }],
        recurring: { interval: 'month', intervalCount: 1 },
      }),
    );
    // link-cli answers request-approval with only the id and approval URL, so the expiry comes from the create.
    expect(cardRes).toEqual({
      ok: true,
      externalRequestId: 'lsrq_card_approved',
      status: 'pending',
      approvalUrl: 'https://app.link.com/approve/lsrq_card_approved',
      expiresAt: '2099-01-01T00:30:00.000Z',
    });

    // Link Pay Token omits merchant-name/merchant-url and passes merchant-account-id.
    writeControl({ linkScenario: 'link-pay-token-approved' });
    const lptRes = await provider.createAuthorization(
      cardRequest({
        instrumentKind: 'steering_token',
        steeringProtocol: 'link_pay_token',
        merchantAccountId: 'acct_123456',
        merchantUrl: 'https://checkout.stripe.com',
      }),
    );
    expect(lptRes).toMatchObject({ ok: true, externalRequestId: 'lsrq_pay_token_approved', status: 'pending' });

    // An approval URL off Link and Stripe is stripped.
    writeControl({ linkScenario: 'pending-approval-off-link' });
    const offLink = await provider.createAuthorization(cardRequest());
    expect(offLink).toMatchObject({ ok: true, externalRequestId: 'lsrq_approval_off_link', status: 'pending' });
    expect(offLink.ok && offLink.approvalUrl).toBeUndefined();

    const records = readRecords();
    expect(records).toHaveLength(6);
    expect(records[0].args).toContain('--no-request-approval');
    expect(records[0].args).not.toContain('--request-approval');
    expect(records[0].args).toContain('--credential-type=card');
    expect(records[0].args).toContain('--currency=usd');
    expect(records[0].args).toContain('--recurring-interval=month');
    expect(records[0].args).toContain('--recurring-interval-count=1');
    expect(records[0].args).toContain('--metadata=gws_ea_intent_id:intent-card-1');
    expect(records[0].args).toContain('--merchant-name=Shop Example Inc');
    expect(records[0].args).toContain('--line-item=name:Mug Blue Large,quantity:1');
    expect(records[0].args.slice(-2)).toEqual(['--format', 'json']);
    expect(records[0].proxy).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u);
    expect(records[1].args).toEqual(['spend-request', 'request-approval', 'lsrq_card_approved', '--format', 'json']);

    expect(records[2].args).toContain('--no-request-approval');
    expect(records[2].args).toContain('--credential-type=link_pay_token');
    expect(records[2].args).toContain('--merchant-account-id=acct_123456');
    expect(records[2].args.some((a) => a.startsWith('--merchant-name'))).toBe(false);
    expect(records[2].args.some((a) => a.startsWith('--merchant-url'))).toBe(false);
    expect(records[3].args).toEqual([
      'spend-request',
      'request-approval',
      'lsrq_pay_token_approved',
      '--format',
      'json',
    ]);
  });

  it('handles request-approval failure with externalRequestId, immediate create statuses, and missing merchantAccountId', async () => {
    const provider = await signedInProvider();

    // Steering token without merchantAccountId is refused before spawning CLI.
    const missingAccount = await provider.createAuthorization(
      cardRequest({ instrumentKind: 'steering_token', steeringProtocol: 'link_pay_token' }),
    );
    expect(missingAccount).toEqual({
      ok: false,
      step: 'approve',
      cause: 'invalid_request',
      detail: 'merchant_account_id',
      retryable: false,
    });
    expect(readRecords()).toHaveLength(0);

    // request-approval failure preserves createdId in externalRequestId for durable revocation.
    writeControl({ linkScenario: 'request-approval-fails' });
    expect(await provider.createAuthorization(cardRequest())).toEqual({
      ok: false,
      step: 'approve',
      cause: 'provider_error',
      detail: 'UNKNOWN',
      retryable: true,
      externalRequestId: 'lsrq_approval_fails',
    });

    // Immediate non-created status skips request-approval completely.
    const countBeforeImmediate = readRecords().length;
    writeControl({ linkScenario: 'card-approved-at-create' });
    expect(await provider.createAuthorization(cardRequest())).toMatchObject({
      ok: true,
      externalRequestId: 'lsrq_card_approved_at_create',
      status: 'approved',
    });
    expect(readRecords().slice(countBeforeImmediate)).toHaveLength(1);

    // A failed create may still have reached Link, so its cause is one orphan recovery checks Link for.
    writeControl({ linkScenario: 'create-fails' });
    expect(await provider.createAuthorization(cardRequest())).toEqual({
      ok: false,
      step: 'approve',
      cause: 'provider_error',
      detail: 'UNKNOWN',
      retryable: true,
    });
  });

  it("keeps Link's own failure text, which can echo a Link Pay Token, out of every result and log", async () => {
    const provider = await signedInProvider();
    const logs = spyOnLogs();

    writeControl({ linkScenario: 'create-fails' });
    const created = await provider.createAuthorization(cardRequest());
    writeControl({ linkScenario: 'retrieve-fails-echoing-token' });
    const issued = await provider.issueCredential('lsrq_retrieve_fails', 'steering_token');

    expect(created).toMatchObject({ ok: false, cause: 'provider_error' });
    expect(issued).toEqual({ ok: false, step: 'issue', cause: 'provider_error', detail: 'UNKNOWN', retryable: true });
    const answers = JSON.stringify([created, issued]);
    expect(answers).not.toContain('Upstream approval service unavailable');
    expect(answers).not.toContain(LINK_TEST_PAY_TOKEN);
    // The caller logs a failure the provider returns.
    expect(logs.count()).toBe(0);
  });

  it('maps the spend-request statuses link-cli reports', async () => {
    const provider = await signedInProvider();
    writeControl({ linkScenario: 'statuses' });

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
      expect(await provider.pollAuthorization('lsrq_statuses'), linkStatus).toMatchObject({ ok: true, status });
    }
  });

  it('polls authorization, finds orphan by metadata, and issues card (cleaning tmp) and LPT credentials', async () => {
    const provider = await signedInProvider();

    // A request that needs 3-D Secure carries its next action in its status details.
    writeControl({ linkScenario: 'three-d-secure' });
    expect(await provider.pollAuthorization('lsrq_three_d_secure')).toEqual({
      ok: true,
      status: 'requires_action',
      nextAction: {
        type: 'three_d_secure',
        displayMessage:
          'Your bank requires additional verification to complete this payment. Please complete the verification to continue.',
        actionUrl:
          'https://example.invalid/link-simulation/finish_setup?verify=3ds_complete&spend_request_id=lsrq_simulation&intended_email=agent%2Bsimulation%40example.invalid&fromEmail=agent%2Bsimulation%40example.invalid',
        resolution: 'auto_resume',
        expiresAt: '2099-01-01T00:30:00.000Z',
      },
      expiresAt: '2099-01-01T00:30:00.000Z',
    });

    // Orphan lookup matches gws_ea_intent_id metadata.
    writeControl({ linkScenario: 'list-with-intent' });
    expect(await provider.findOrphanAuthorization?.('intent-lost')).toEqual({
      status: 'found',
      externalRequestId: 'lsrq_lost_intent',
    });
    expect(readRecords().at(-1)?.args).toContain('--include-history');
    expect(await provider.findOrphanAuthorization?.('intent-absent')).toEqual({ status: 'not_found' });

    // Card issue reads via private output file and deletes temp dir in finally.
    writeControl({ linkScenario: 'card-approved' });
    expect(await provider.issueCredential('lsrq_card_approved', 'card')).toEqual({
      ok: true,
      credential: {
        kind: 'card',
        pan: LINK_TEST_CARD.number,
        expMonth: LINK_TEST_CARD.exp_month,
        expYear: LINK_TEST_CARD.exp_year,
        cvc: LINK_TEST_CARD.cvc,
        billingAddress: {
          name: 'Alex Morgan',
          line1: '100 Harbor Lane',
          city: 'San Francisco',
          state: 'CA',
          postalCode: '94110',
          country: 'US',
        },
      },
    });
    expect(fs.readdirSync(path.join(workDir, 'tmp'))).toEqual([]);

    // LPT issue reads link_pay_token directly in memory.
    writeControl({ linkScenario: 'link-pay-token-approved' });
    expect(await provider.issueCredential('lsrq_pay_token_approved', 'steering_token')).toEqual({
      ok: true,
      credential: { kind: 'steering_token', protocol: 'link_pay_token', token: LINK_TEST_PAY_TOKEN },
    });
  });

  it('cancels spend requests even when disabled, handles disconnect without re-notifying, and sweeps tmp files', async () => {
    writeLinkPolicy(policyFile, installDir, { enabled: false });
    await connectLinkApp();
    writeLinkAuthFile(workDir);
    writeControl({ linkScenario: 'card-approved' });
    const provider = createLinkPaymentProvider({ store: async () => store });

    const cancelled = await provider.cancelAuthorization('lsrq_card_approved', { reason: 'disconnect' });
    expect(cancelled).toEqual({ ok: true, status: 'cancelled' });

    // Auth refusal on disconnect does NOT trigger disconnect notification loop.
    const disconnectedSpy = vi.fn();
    const unsub = onPaymentProviderDisconnected(disconnectedSpy);
    try {
      writeControl({ linkScenario: 'not-authenticated' });
      const refused = await provider.cancelAuthorization('lsrq_not_authenticated', { reason: 'disconnect' });
      expect(refused).toEqual({
        ok: false,
        step: 'revoke',
        cause: 'auth_refused',
        detail: 'NOT_AUTHENTICATED',
        retryable: false,
      });
      expect(disconnectedSpy).not.toHaveBeenCalled();

      // Normal auth refusal DOES notify payment provider disconnect.
      const refusedNormal = await provider.cancelAuthorization('lsrq_not_authenticated', { reason: 'normal' });
      expect(refusedNormal).toMatchObject({ ok: false, cause: 'auth_refused' });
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

  it('returns structured inconclusive results for findOrphanAuthorization on unavailable, error, and timeout', async () => {
    const unavailable = createLinkPaymentProvider({ store: async () => store });
    expect(await unavailable.findOrphanAuthorization?.('intent-1')).toEqual({
      status: 'inconclusive',
      reason: 'unavailable',
    });

    const provider = await signedInProvider();

    writeControl({ linkScenario: 'list-fails' });
    expect(await provider.findOrphanAuthorization?.('intent-1')).toEqual({
      status: 'inconclusive',
      reason: 'cli_error',
    });

    const disconnectedSpy = vi.fn();
    const unsub = onPaymentProviderDisconnected(disconnectedSpy);
    try {
      writeControl({ linkScenario: 'not-authenticated' });
      expect(await provider.findOrphanAuthorization?.('intent-1')).toEqual({
        status: 'inconclusive',
        reason: 'cli_error',
      });
      expect(disconnectedSpy).toHaveBeenCalledWith('link');
    } finally {
      unsub();
    }

    const shortTimeoutProvider = createLinkPaymentProvider({ store: async () => store, commandTimeoutMs: 250 });
    writeControl({ linkScenario: 'list-with-intent', replayDelayMs: 5_000 });
    expect(await shortTimeoutProvider.findOrphanAuthorization?.('intent-1')).toEqual({
      status: 'inconclusive',
      reason: 'timeout',
    });
  });

  it('normalizes expires_at timestamps to canonical UTC ISO-8601 and omits malformed values', () => {
    expect(normalizePaymentIsoTimestamp('2026-12-09T20:00:00Z')).toBe('2026-12-09T20:00:00.000Z');
    expect(normalizePaymentIsoTimestamp('2026-12-09T22:00:00+02:00')).toBe('2026-12-09T20:00:00.000Z');
    expect(normalizePaymentIsoTimestamp('2026-12-09T20:00:00')).toBeUndefined();
    expect(normalizePaymentIsoTimestamp('not-a-timestamp')).toBeUndefined();
    expect(normalizePaymentIsoTimestamp(1733774400000)).toBeUndefined();
  });

  it('answers a request Link does not know as not_found, polled or cancelled', async () => {
    const provider = await signedInProvider();
    writeControl({ linkScenario: 'not-found' });

    expect(await provider.pollAuthorization('lsrq_unknown')).toEqual({
      ok: false,
      step: 'approve',
      cause: 'not_found',
      detail: 'NOT_FOUND',
      retryable: false,
    });
    expect(await provider.cancelAuthorization('lsrq_unknown')).toEqual({ ok: true, status: 'not_found' });
    expect(readRecords().map((record) => record.args.slice(0, 2).join(' '))).toEqual([
      'spend-request retrieve',
      'spend-request cancel',
    ]);
  });

  it('settles a cancel Link refuses once a re-read finds the request already canceled', async () => {
    const provider = await signedInProvider();
    writeControl({ linkScenario: 'cancel-already-canceled' });

    expect(await provider.cancelAuthorization('lsrq_already_canceled')).toEqual({
      ok: true,
      status: 'already_terminal',
    });
    expect(readRecords().map((record) => record.args.slice(0, 3))).toEqual([
      ['spend-request', 'cancel', 'lsrq_already_canceled'],
      ['spend-request', 'retrieve', 'lsrq_already_canceled'],
    ]);
  });

  it('answers an approved card Link has not issued yet as retryable, leaving no card file', async () => {
    const provider = await signedInProvider();
    writeControl({ linkScenario: 'card-approved-without-card' });

    expect(await provider.issueCredential('lsrq_card_not_issued', 'card')).toEqual({
      ok: false,
      step: 'issue',
      cause: 'card_not_issued',
      retryable: true,
      expiresAt: '2099-01-01T00:30:00.000Z',
    });
    expect(fs.readdirSync(path.join(workDir, 'tmp'))).toEqual([]);
  });

  it('refuses to issue a card into a temp directory others can read, before asking Link', async () => {
    const provider = await signedInProvider();
    writeControl({ linkScenario: 'card-approved' });
    fs.mkdirSync(path.join(workDir, 'tmp'), { mode: 0o755 });
    fs.chmodSync(path.join(workDir, 'tmp'), 0o755);

    expect(await provider.issueCredential('lsrq_card_approved', 'card')).toEqual({
      ok: false,
      step: 'issue',
      cause: 'card_file_unwritable',
      retryable: false,
    });
    expect(readRecords()).toHaveLength(0);
  });

  it('refuses a card file without a security code, naming the field and logging no card data', async () => {
    const provider = await signedInProvider();
    const logs = spyOnLogs();
    writeControl({ linkScenario: 'card-approved-missing-cvc' });

    const issued = await provider.issueCredential('lsrq_card_missing_cvc', 'card');

    expect(issued).toEqual({ ok: false, step: 'issue', cause: 'card_file_invalid', detail: 'cvc', retryable: false });
    expect(JSON.stringify(issued)).not.toContain(LINK_TEST_CARD.number);
    expect(logs.text()).not.toContain(LINK_TEST_CARD.number);
    expect(fs.readdirSync(path.join(workDir, 'tmp'))).toEqual([]);
  });

  it('answers a token asked for before approval or after expiry without one', async () => {
    const provider = await signedInProvider();

    writeControl({ linkScenario: 'link-pay-token-pending-approval' });
    expect(await provider.issueCredential('lsrq_pay_token_pending', 'steering_token')).toEqual({
      ok: false,
      step: 'issue',
      cause: 'not_approved',
      retryable: false,
    });

    writeControl({ linkScenario: 'expired' });
    expect(await provider.issueCredential('lsrq_expired', 'steering_token')).toEqual({
      ok: false,
      step: 'issue',
      cause: 'expired',
      retryable: false,
    });
  });
});
