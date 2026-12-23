/**
 * The pinned real Link CLI, installed by scripts/install-link-cli-for-tests.ts, driven through the payment provider
 * against a loopback stub of the Link API. Each scenario's CLI answers must reproduce its committed transcript, which
 * the fake CLI replays to every other Link test; GWS_EA_LINK_TRANSCRIPTS=record rewrites them.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const seam = vi.hoisted(() => ({
  api: undefined as { readonly url: string; readonly authority: string } | undefined,
  observe: undefined as ((child: ChildProcess, args: readonly string[]) => void) | undefined,
}));
/** Watches each spawn, so a test reads every CLI answer the provider got. */
vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof import('node:child_process')>();
  const observed = (...args: Parameters<typeof actual.spawn>): ChildProcess => {
    const child = actual.spawn(...args);
    seam.observe?.(child, args[1]);
    return child;
  };
  return { ...actual, spawn: observed };
});
/** Points the CLI at the stub; production passes no base URL, so the CLI talks only to Link. */
vi.mock('./host-process.js', async (original) => {
  const actual = await original<typeof import('./host-process.js')>();
  return {
    ...actual,
    hostCliEnvironment: (input: Parameters<typeof actual.hostCliEnvironment>[0]): Record<string, string> => {
      if (!seam.api) throw new Error('No Link API stub is running');
      return { ...actual.hostCliEnvironment(input), LINK_API_BASE_URL: seam.api.url, LINK_AUTH_BASE_URL: seam.api.url };
    },
  };
});
/**
 * Verifies the fixed test installation once instead of hashing its 21,000 files before every spawn. host-process.test.ts
 * keeps the real check in front of the real CLI, and host-cli-receipt.test.ts covers what it refuses.
 */
vi.mock('./host-cli-receipt.js', async (original) => {
  const actual = await original<typeof import('./host-cli-receipt.js')>();
  const verified = new Map<string, ReturnType<typeof actual.verifyHostCliReceipt>>();
  return {
    ...actual,
    verifyHostCliReceipt: (...[directory, transport]: Parameters<typeof actual.verifyHostCliReceipt>) => {
      const key = JSON.stringify([directory, transport.package, transport.version]);
      const result = verified.get(key) ?? actual.verifyHostCliReceipt(directory, transport);
      verified.set(key, result);
      return result;
    },
  };
});
/** The host's public-only proxy refuses loopback, so the stub is reached through a forwarder that admits only it. */
vi.mock('../gws-ea-browser/proxy.js', async (original) => {
  const actual = await original<typeof import('../gws-ea-browser/proxy.js')>();
  const { startLinkApiForwarder } = await import('./testing/link-harness.js');
  return {
    ...actual,
    startPublicBrowserProxy: () => {
      if (!seam.api) throw new Error('No Link API stub is running');
      return startLinkApiForwarder(seam.api.authority);
    },
  };
});

import type { PaymentAuthorizationRequest } from '../gws-ea-browser/payment-provider.js';
import { onPaymentProviderDisconnected, validatePublicHttpsUrl } from '../gws-ea-browser/payment-provider.js';
import { startPublicBrowserProxy } from '../gws-ea-browser/proxy.js';
import { CATALOG_POLICY_FILE_ENV, CONNECTIONS_ROOT_ENV } from './config.js';
import { verifyHostCliReceipt } from './host-cli-receipt.js';
import { hostCliEnvironment } from './host-process.js';
import { createLinkPaymentProvider } from './link-payment-provider.js';
import type { ConnectionsStore } from './store.js';
import type { LinkCliCall, LinkTranscript } from './testing/fake-link-cli.js';
import {
  checkLinkTranscript,
  expectLinkTranscriptText,
  LINK_TEST_CARD,
  LINK_TEST_PAY_TOKEN,
  linkCliCall,
  pinnedLinkEntry,
  readLinkTranscriptText,
  startLinkApiStub,
  writeLinkAuthFile,
  writeLinkPolicy,
  type LinkApiReply,
  type LinkApiStub,
  type LinkTranscriptName,
} from './testing/link-harness.js';
import { testConnectionsStore } from './testing/store.js';

const linkInstall = process.env.GWS_EA_LINK_CLI_TEST_INSTALL;

const CONTEXT =
  'Purchase of one ceramic mug at Example Coffee Shop for the office kitchen, which the principal approved in chat today.';
const CREATED_AT = '2026-12-11T17:00:00Z';
/** 2099-01-01T00:30:00Z: Link sends a spend request's expiry in Unix seconds. */
const EXPIRES_AT = 4070910600;
/** As spend-request simulate --scenario three_d_secure gives it in link-cli 1.7.0's own catalog. */
const THREE_D_SECURE = {
  type: 'three_d_secure',
  resolution: 'auto_resume',
  display_message:
    'Your bank requires additional verification to complete this payment. Please complete the verification to continue.',
  action_url:
    'https://example.invalid/link-simulation/finish_setup?verify=3ds_complete&spend_request_id=lsrq_simulation&intended_email=agent%2Bsimulation%40example.invalid&fromEmail=agent%2Bsimulation%40example.invalid',
  expires_at: '2099-01-01T00:30:00Z',
} as const;

const cardRequest = (id: string): PaymentAuthorizationRequest => ({
  intentId: `intent-${id}`,
  idempotencyKey: `idem-${id}`,
  instrumentKind: 'card',
  merchantName: 'Example Coffee Shop',
  merchantUrl: 'https://shop.example',
  amountMinor: 2499,
  currency: 'USD',
  context: CONTEXT,
  lineItems: [{ name: 'Ceramic Mug', quantity: 1, unitAmountMinor: 2499 }],
  totals: [{ type: 'total', displayText: 'Total', amountMinor: 2499 }],
});

const payTokenRequest = (id: string): PaymentAuthorizationRequest => ({
  intentId: `intent-${id}`,
  idempotencyKey: `idem-${id}`,
  instrumentKind: 'steering_token',
  steeringProtocol: 'link_pay_token',
  merchantAccountId: 'acct_1ExampleMerchant',
  merchantName: 'Example Coffee Shop',
  merchantUrl: 'https://checkout.stripe.com',
  amountMinor: 1500,
  currency: 'USD',
  context: CONTEXT,
  lineItems: [{ name: 'Pro Plan', quantity: 1 }],
  totals: [{ type: 'total', displayText: 'Total', amountMinor: 1500 }],
});

const ok = (body: unknown): LinkApiReply => ({ status: 200, body });
const failure = (status: number, message: string): LinkApiReply => ({ status, body: { error: { message } } });

/** A card spend request as Link's API answers with it. */
function cardSpendRequest(id: string, status: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    status,
    credential_type: 'card',
    amount: 2499,
    currency: 'usd',
    merchant_name: 'Example Coffee Shop',
    merchant_url: 'https://shop.example',
    context: CONTEXT,
    line_items: [{ name: 'Ceramic Mug', quantity: 1, unit_amount: 2499 }],
    totals: [{ type: 'total', display_text: 'Total', amount: 2499 }],
    metadata: { gws_ea_intent_id: `intent-${id}` },
    created_at: CREATED_AT,
    updated_at: CREATED_AT,
    expires_at: EXPIRES_AT,
    ...extra,
  };
}

/** A Link Pay Token spend request: Link resolves the merchant from its Stripe account. */
function payTokenSpendRequest(
  id: string,
  status: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    status,
    credential_type: 'link_pay_token',
    merchant_account_id: 'acct_1ExampleMerchant',
    amount: 1500,
    currency: 'usd',
    context: CONTEXT,
    line_items: [{ name: 'Pro Plan', quantity: 1 }],
    totals: [{ type: 'total', display_text: 'Total', amount: 1500 }],
    metadata: { gws_ea_intent_id: `intent-${id}` },
    created_at: CREATED_AT,
    updated_at: CREATED_AT,
    expires_at: EXPIRES_AT,
    ...extra,
  };
}

const approvalLink = (id: string): LinkApiReply => ok({ id, approval_link: `https://app.link.com/approve/${id}` });

/** What the CLI writes to a card retrieval's output file: the request's identity beside its card. */
function cardFileFor(request: Record<string, unknown>): Record<string, unknown> {
  return {
    spend_request_id: request.id,
    merchant_name: request.merchant_name,
    merchant_url: request.merchant_url,
    context: request.context,
    created_at: request.created_at,
    card: request.card,
  };
}

interface ObservedCall {
  readonly call: LinkCliCall;
  /** The output file's mode when the call wrote one. */
  readonly cardFileMode: number | undefined;
  /** The fake replays no stderr, so the real CLI must write none. */
  readonly stderr: string;
}

describe.skipIf(!linkInstall && !process.env.CI)(
  'the pinned Link CLI against the Link API stub',
  { timeout: 60_000 },
  () => {
    let base: string;
    let workDir: string;
    let store: ConnectionsStore;
    let stub: LinkApiStub;
    let entryFile: string;
    let observed: ObservedCall[];

    beforeEach(async () => {
      if (!linkInstall) {
        throw new Error(
          'Set GWS_EA_LINK_CLI_TEST_INSTALL to a directory scripts/install-link-cli-for-tests.ts installed.',
        );
      }
      ({ entryFile } = await verifyHostCliReceipt(linkInstall, pinnedLinkEntry().transport));
      base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'link-cli-real-')));
      const connections = path.join(base, 'connections');
      workDir = path.join(connections, 'link');
      const policyFile = path.join(base, 'catalog.json');
      vi.stubEnv(CONNECTIONS_ROOT_ENV, connections);
      vi.stubEnv(CATALOG_POLICY_FILE_ENV, policyFile);
      writeLinkPolicy(policyFile, linkInstall);
      ({ store } = testConnectionsStore(connections));
      const app = await store.create({ name: 'Link', transport: 'host_cli', catalogId: 'link' });
      await store.connect(app.id, app.version, { kind: 'none' });
      writeLinkAuthFile(workDir);
      stub = await startLinkApiStub();
      seam.api = stub;
      observed = [];
      seam.observe = (child, args) => {
        if (args[0] !== entryFile) return;
        const callArgs = args.slice(1);
        const outputFlag = callArgs.find((arg) => arg.startsWith('--output-file='));
        const outputFile = outputFlag?.slice('--output-file='.length);
        // The CLI refuses an existing output file, so one already there is not this call's.
        const preexisting = outputFile !== undefined && fs.existsSync(outputFile);
        const stdout: Buffer[] = [];
        const stderr: Buffer[] = [];
        child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk));
        child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk));
        // Registered before the provider's own close listener, so the file is read before the provider deletes it.
        child.once('close', (exitCode: number | null) => {
          if (exitCode === null) throw new Error(`The Link CLI was killed running ${callArgs.join(' ')}`);
          const wrote = outputFile !== undefined && !preexisting && fs.existsSync(outputFile);
          observed.push({
            call: linkCliCall(
              {
                args: callArgs,
                exitCode,
                stdout: Buffer.concat(stdout).toString('utf8'),
                cardFile: wrote ? fs.readFileSync(outputFile, 'utf8') : null,
              },
              outputFile,
            ),
            cardFileMode: wrote ? fs.statSync(outputFile).mode & 0o777 : undefined,
            stderr: Buffer.concat(stderr).toString('utf8'),
          });
        });
      };
    });

    afterEach(async () => {
      seam.observe = undefined;
      seam.api = undefined;
      await stub?.close();
      vi.unstubAllEnvs();
      if (base) fs.rmSync(base, { recursive: true, force: true });
    });

    const provider = () => createLinkPaymentProvider({ store: async () => store });
    const calls = (): LinkCliCall[] => observed.map(({ call }) => call);
    const parsedStdout = (index: number): unknown => JSON.parse(observed[index]?.call.stdout ?? 'null');
    const expectTranscript = (name: LinkTranscriptName): void => {
      expect(observed.map(({ stderr }) => stderr)).toEqual(observed.map(() => ''));
      checkLinkTranscript(name, calls());
    };
    const requestBodies = (): string => stub.requests.map((request) => request.body).join('\n');

    /** Runs the CLI the way the provider does, for a call the provider never makes. */
    async function runCli(args: readonly string[]): Promise<void> {
      const proxy = await startPublicBrowserProxy();
      try {
        await new Promise<void>((resolve, reject) => {
          const child = spawn(process.execPath, [entryFile, ...args, '--format', 'json'], {
            cwd: workDir,
            env: hostCliEnvironment({ workDir, authFile: path.join(workDir, 'auth.json'), proxyUrl: proxy.url }),
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          child.once('close', () => resolve());
          child.once('error', reject);
        });
      } finally {
        await proxy.close();
      }
    }

    it('creates a card request that awaits approval, then reads it approved, issues its card file and cancels it', async () => {
      const id = 'lsrq_card_approved';
      const approved = cardSpendRequest(id, 'approved');
      stub.play({
        create: [ok(cardSpendRequest(id, 'created'))],
        request_approval: [approvalLink(id)],
        retrieve: [ok(approved)],
        retrieve_card: [ok({ ...approved, card: LINK_TEST_CARD })],
        cancel: [ok(cardSpendRequest(id, 'canceled'))],
      });
      const link = provider();

      const created = await link.createAuthorization(cardRequest(id));
      const polled = await link.pollAuthorization(id);
      const issued = await link.issueCredential(id, 'card');
      const cancelled = await link.cancelAuthorization(id);

      expect(created).toEqual({
        ok: true,
        externalRequestId: id,
        status: 'pending',
        approvalUrl: `https://app.link.com/approve/${id}`,
        expiresAt: '2099-01-01T00:30:00.000Z',
      });
      expect(validatePublicHttpsUrl(created.ok ? created.approvalUrl : undefined)).toBeDefined();
      expect(polled).toEqual({ ok: true, status: 'approved', expiresAt: '2099-01-01T00:30:00.000Z' });
      expect(issued).toEqual({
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
      expect(cancelled).toEqual({ ok: true, status: 'cancelled' });
      const cardCall = observed.find(({ call }) => call.cardFile !== null);
      expect(JSON.parse(cardCall?.call.cardFile ?? 'null')).toEqual(cardFileFor({ ...approved, card: LINK_TEST_CARD }));
      expect(cardCall?.cardFileMode).toBe(0o600);
      const create = stub.requests.find((request) => request.route === 'create');
      expect(JSON.parse(create?.body ?? 'null')).toMatchObject({
        credential_type: 'card',
        amount: 2499,
        currency: 'usd',
        line_items: [{ name: 'Ceramic Mug', quantity: 1, unit_amount: 2499 }],
        totals: [{ type: 'total', display_text: 'Total', amount: 2499 }],
        metadata: { gws_ea_intent_id: `intent-${id}` },
      });
      expect(stub.requests.map((request) => request.route)).toEqual([
        'create',
        'request_approval',
        'retrieve',
        'retrieve_card',
        'cancel',
      ]);
      expect(requestBodies()).not.toContain(LINK_TEST_CARD.number);
      expectTranscript('card-approved');
    });

    it('issues a card without a billing postal code when Link holds none', async () => {
      const id = 'lsrq_card_no_postal_code';
      const { postal_code: _postalCode, ...address } = LINK_TEST_CARD.billing_address;
      const card = { ...LINK_TEST_CARD, billing_address: address };
      const approved = cardSpendRequest(id, 'approved');
      stub.play({
        create: [ok(cardSpendRequest(id, 'created'))],
        request_approval: [approvalLink(id)],
        retrieve: [ok(approved)],
        retrieve_card: [ok({ ...approved, card })],
        cancel: [ok(cardSpendRequest(id, 'canceled'))],
      });
      const link = provider();

      expect(await link.createAuthorization(cardRequest(id))).toMatchObject({
        ok: true,
        status: 'pending',
      });
      expect(await link.pollAuthorization(id)).toMatchObject({ ok: true, status: 'approved' });
      const issued = await link.issueCredential(id, 'card');
      expect(await link.cancelAuthorization(id)).toEqual({ ok: true, status: 'cancelled' });

      expect(issued.ok && issued.credential.kind === 'card' ? issued.credential.billingAddress : undefined).toEqual({
        name: 'Alex Morgan',
        line1: '100 Harbor Lane',
        city: 'San Francisco',
        state: 'CA',
        country: 'US',
      });
      expectTranscript('card-approved-without-postal-code');
    });

    it('reads a card request Link approves as it creates it, without asking for approval', async () => {
      const id = 'lsrq_card_approved_at_create';
      const approved = cardSpendRequest(id, 'approved');
      stub.play({ create: [ok(approved)], retrieve_card: [ok({ ...approved, card: LINK_TEST_CARD })] });
      const link = provider();

      const created = await link.createAuthorization(cardRequest(id));
      const issued = await link.issueCredential(id, 'card');

      expect(created).toEqual({
        ok: true,
        externalRequestId: id,
        status: 'approved',
        expiresAt: '2099-01-01T00:30:00.000Z',
      });
      expect(issued).toMatchObject({ ok: true, credential: { kind: 'card', pan: LINK_TEST_CARD.number } });
      expect(stub.requests.map((request) => request.route)).toEqual(['create', 'retrieve_card']);
      expectTranscript('card-approved-at-create');
    });

    it('writes no card file for an approved request whose card Link has not issued', async () => {
      const id = 'lsrq_card_not_issued';
      stub.play({ retrieve_card: [ok(cardSpendRequest(id, 'approved'))] });

      const issued = await provider().issueCredential(id, 'card');

      expect(issued).toEqual({
        ok: false,
        step: 'issue',
        cause: 'card_not_issued',
        retryable: true,
        expiresAt: '2099-01-01T00:30:00.000Z',
      });
      expect(observed).toHaveLength(1);
      expect(observed[0]?.call).toMatchObject({ exitCode: 0, cardFile: null });
      expect(parsedStdout(0)).toEqual([expect.not.objectContaining({ card_output_file: expect.anything() })]);
      expect(parsedStdout(0)).toEqual([expect.objectContaining({ id, status: 'approved' })]);
      expectTranscript('card-approved-without-card');
    });

    it('writes the card file Link sends without a security code, which the provider refuses', async () => {
      const id = 'lsrq_card_missing_cvc';
      const { cvc: _cvc, ...card } = LINK_TEST_CARD;
      stub.play({ retrieve_card: [ok({ ...cardSpendRequest(id, 'approved'), card })] });

      const issued = await provider().issueCredential(id, 'card');

      expect(issued).toEqual({ ok: false, step: 'issue', cause: 'card_file_invalid', detail: 'cvc', retryable: false });
      const written = JSON.parse(observed[0]?.call.cardFile ?? 'null') as { card: Record<string, unknown> };
      expect(written.card).not.toHaveProperty('cvc');
      expect(written.card.number).toBe(LINK_TEST_CARD.number);
      expectTranscript('card-approved-missing-cvc');
    });

    it('refuses a second card retrieval to an output file that already exists', async () => {
      const id = 'lsrq_card_output_exists';
      stub.play({ retrieve_card: [ok({ ...cardSpendRequest(id, 'approved'), card: LINK_TEST_CARD })] });
      const outputDir = fs.mkdtempSync(path.join(base, 'card-'));
      const outputFile = path.join(outputDir, 'card.json');
      const retrieve = ['spend-request', 'retrieve', id, '--include=card', `--output-file=${outputFile}`];

      await runCli(retrieve);
      await runCli(retrieve);

      expect(observed.map(({ call }) => call.exitCode)).toEqual([0, 1]);
      expect(observed[0]?.call.cardFile).not.toBeNull();
      expect(observed[1]?.call.cardFile).toBeNull();
      expect(parsedStdout(1)).toEqual({
        code: 'OUTPUT_FILE_EXISTS',
        message: 'OUTPUT_FILE_EXISTS: <output-file> already exists. Use --force to overwrite.',
      });
      expectTranscript('card-output-file-exists');
    });

    it('creates a Link Pay Token request for the merchant account, then issues its token once approved', async () => {
      const id = 'lsrq_pay_token_approved';
      const approved = payTokenSpendRequest(id, 'approved');
      stub.play({
        create: [ok(payTokenSpendRequest(id, 'created'))],
        request_approval: [approvalLink(id)],
        retrieve: [ok(approved)],
        retrieve_link_pay_token: [ok({ ...approved, link_pay_token: LINK_TEST_PAY_TOKEN })],
        cancel: [ok(payTokenSpendRequest(id, 'canceled'))],
      });
      const link = provider();

      const created = await link.createAuthorization(payTokenRequest(id));
      const polled = await link.pollAuthorization(id);
      const issued = await link.issueCredential(id, 'steering_token');
      const cancelled = await link.cancelAuthorization(id);

      expect(created).toMatchObject({ ok: true, externalRequestId: id, status: 'pending' });
      expect(polled).toMatchObject({ ok: true, status: 'approved' });
      expect(issued).toEqual({
        ok: true,
        credential: { kind: 'steering_token', protocol: 'link_pay_token', token: LINK_TEST_PAY_TOKEN },
      });
      expect(cancelled).toEqual({ ok: true, status: 'cancelled' });
      const create = JSON.parse(stub.requests.find((request) => request.route === 'create')?.body ?? 'null') as Record<
        string,
        unknown
      >;
      expect(create).toMatchObject({ credential_type: 'link_pay_token', merchant_account_id: 'acct_1ExampleMerchant' });
      expect(create).not.toHaveProperty('merchant_name');
      expect(create).not.toHaveProperty('merchant_url');
      expectTranscript('link-pay-token-approved');
    });

    it('answers a token retrieval before approval without a token', async () => {
      const id = 'lsrq_pay_token_pending';
      stub.play({
        create: [ok(payTokenSpendRequest(id, 'created'))],
        request_approval: [approvalLink(id)],
        retrieve_link_pay_token: [ok(payTokenSpendRequest(id, 'pending_approval'))],
      });
      const link = provider();

      expect(await link.createAuthorization(payTokenRequest(id))).toMatchObject({
        ok: true,
        status: 'pending',
      });
      expect(await link.issueCredential(id, 'steering_token')).toEqual({
        ok: false,
        step: 'issue',
        cause: 'not_approved',
        retryable: false,
      });
      expectTranscript('link-pay-token-pending-approval');
    });

    it('keeps an approval link off Link and Stripe out of the answer', async () => {
      const id = 'lsrq_approval_off_link';
      stub.play({
        create: [ok(cardSpendRequest(id, 'created'))],
        request_approval: [ok({ id, approval_link: 'https://evil.example/phish' })],
      });

      expect(await provider().createAuthorization(cardRequest(id))).toEqual({
        ok: true,
        externalRequestId: id,
        status: 'pending',
        expiresAt: '2099-01-01T00:30:00.000Z',
      });
      expectTranscript('pending-approval-off-link');
    });

    it('keeps the created request when asking for its approval fails', async () => {
      const id = 'lsrq_approval_fails';
      stub.play({
        create: [ok(cardSpendRequest(id, 'created'))],
        request_approval: [failure(503, 'Upstream approval service unavailable')],
      });

      expect(await provider().createAuthorization(cardRequest(id))).toEqual({
        ok: false,
        step: 'approve',
        cause: 'provider_error',
        detail: 'UNKNOWN',
        retryable: true,
        externalRequestId: id,
      });
      expect(parsedStdout(1)).toEqual({
        code: 'UNKNOWN',
        message: 'Failed to request approval (503): Upstream approval service unavailable',
      });
      expectTranscript('request-approval-fails');
    });

    it('sends a recurring request whose merchant name looks like a flag, and answers its failed create as a provider error', async () => {
      stub.play({ create: [failure(500, 'Upstream approval service unavailable')] });

      const created = await provider().createAuthorization({
        ...cardRequest('lsrq_create_fails'),
        merchantName: '--help',
        recurring: { interval: 'month', intervalCount: 1 },
      });

      expect(created).toEqual({
        ok: false,
        step: 'approve',
        cause: 'provider_error',
        detail: 'UNKNOWN',
        retryable: true,
      });
      const create = stub.requests.find((request) => request.route === 'create');
      expect(JSON.parse(create?.body ?? 'null')).toMatchObject({
        merchant_name: '--help',
        recurring: { interval: 'month', interval_count: 1 },
      });
      expectTranscript('create-fails');
    });

    it.each(['requires_action', 'approved'] as const)(
      'returns verification details during a %s card retrieval',
      async (status) => {
        const id = 'lsrq_verify_at_issue';
        stub.play({
          retrieve_card: [
            ok(
              cardSpendRequest(id, status, {
                status_details: { requires_action: { next_action: THREE_D_SECURE } },
              }),
            ),
          ],
        });
        expect(await provider().issueCredential(id, 'card')).toMatchObject({
          ok: false,
          cause: 'requires_action',
          nextAction: { actionUrl: THREE_D_SECURE.action_url, resolution: 'auto_resume' },
          expiresAt: '2099-01-01T00:30:00.000Z',
        });
        expect(observed[0]?.call.cardFile).toBeNull();
      },
    );

    it('reads the next action of a request that needs 3-D Secure from its status details', async () => {
      const id = 'lsrq_three_d_secure';
      stub.play({
        retrieve: [
          ok(
            cardSpendRequest(id, 'requires_action', {
              status_details: { requires_action: { next_action: THREE_D_SECURE } },
            }),
          ),
        ],
      });

      expect(await provider().pollAuthorization(id)).toEqual({
        ok: true,
        status: 'requires_action',
        nextAction: {
          type: 'three_d_secure',
          displayMessage: THREE_D_SECURE.display_message,
          actionUrl: THREE_D_SECURE.action_url,
          resolution: 'auto_resume',
          expiresAt: '2099-01-01T00:30:00.000Z',
        },
        expiresAt: '2099-01-01T00:30:00.000Z',
      });
      expect(stub.requests).toHaveLength(1);
      expectTranscript('three-d-secure');
    });

    it('maps every spend-request status Link reports, the terminal ones included', async () => {
      const id = 'lsrq_statuses';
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
      stub.play({ retrieve: cases.map(([linkStatus]) => ok(cardSpendRequest(id, linkStatus))) });
      const link = provider();

      const statuses: unknown[] = [];
      for (const _case of cases) {
        const polled = await link.pollAuthorization(id);
        statuses.push(polled.ok ? polled.status : polled);
      }

      expect(statuses).toEqual(cases.map(([, status]) => status));
      expectTranscript('statuses');
    });

    it('answers an expired request as expired, with no token to issue', async () => {
      const id = 'lsrq_expired';
      stub.play({
        retrieve: [ok(payTokenSpendRequest(id, 'expired'))],
        retrieve_link_pay_token: [ok(payTokenSpendRequest(id, 'expired'))],
      });
      const link = provider();

      expect(await link.pollAuthorization(id)).toMatchObject({ ok: true, status: 'expired' });
      expect(await link.issueCredential(id, 'steering_token')).toMatchObject({ ok: false, cause: 'expired' });
      expectTranscript('expired');
    });

    it('answers a request Link does not know as not found, with NOT_FOUND on retrieval and a 404 on cancel', async () => {
      const id = 'lsrq_unknown';
      stub.play({
        retrieve: [failure(404, 'No such spend request')],
        cancel: [failure(404, 'No such spend request')],
      });
      const link = provider();

      expect(await link.pollAuthorization(id)).toEqual({
        ok: false,
        step: 'approve',
        cause: 'not_found',
        detail: 'NOT_FOUND',
        retryable: false,
      });
      expect(await link.cancelAuthorization(id)).toEqual({ ok: true, status: 'not_found' });
      expect(parsedStdout(0)).toMatchObject({ code: 'NOT_FOUND' });
      expect(parsedStdout(1)).toEqual({
        code: 'UNKNOWN',
        message: 'Failed to cancel spend request (404): No such spend request',
      });
      expectTranscript('not-found');
    });

    it('settles a cancel Link refuses once a re-read finds the request already canceled', async () => {
      const id = 'lsrq_already_canceled';
      stub.play({
        cancel: [failure(400, 'This spend request is already canceled.')],
        retrieve: [ok(cardSpendRequest(id, 'canceled'))],
      });

      expect(await provider().cancelAuthorization(id)).toEqual({ ok: true, status: 'already_terminal' });
      expect(stub.requests.map((request) => request.route)).toEqual(['cancel', 'retrieve']);
      expect(parsedStdout(0)).toEqual({
        code: 'UNKNOWN',
        message: 'Failed to cancel spend request (400): This spend request is already canceled.',
      });
      expectTranscript('cancel-already-canceled');
    });

    it('keeps a cancel Link refuses as refused while a re-read finds the request still live', async () => {
      const id = 'lsrq_cancel_refused_live';
      stub.play({
        cancel: [failure(400, 'This spend request cannot be canceled right now.')],
        retrieve: [ok(cardSpendRequest(id, 'approved'))],
      });

      expect(await provider().cancelAuthorization(id)).toEqual({
        ok: false,
        step: 'revoke',
        cause: 'rejected',
        detail: 'UNKNOWN',
        retryable: false,
      });
      expect(stub.requests.map((request) => request.route)).toEqual(['cancel', 'retrieve']);
      expectTranscript('cancel-refused-while-live');
    });

    it('answers a refused cancel as refused sign-in, and reports the disconnect, when its re-read is refused sign-in', async () => {
      const id = 'lsrq_cancel_reread_refused';
      stub.play({
        cancel: [failure(400, 'This spend request cannot be canceled right now.')],
        retrieve: [{ status: 401, body: { error: { message: 'Invalid access token' } } }],
        refresh: [
          { status: 401, body: { error: 'invalid_grant', error_description: 'The refresh token is invalid.' } },
        ],
      });
      const disconnected = vi.fn();
      const unsubscribe = onPaymentProviderDisconnected(disconnected);
      try {
        expect(await provider().cancelAuthorization(id)).toEqual({
          ok: false,
          step: 'revoke',
          cause: 'auth_refused',
          detail: 'UNKNOWN',
          retryable: false,
        });
        expect(disconnected).toHaveBeenCalledWith('link');
      } finally {
        unsubscribe();
      }
      expect(stub.requests.map((request) => request.route)).toEqual(['cancel', 'retrieve', 'refresh']);
      expectTranscript('cancel-reread-refused');
    });

    it('answers every call as refused sign-in once Link refuses the token refresh', async () => {
      const id = 'lsrq_refresh_refused';
      const unauthorized: LinkApiReply = { status: 401, body: { error: { message: 'Invalid access token' } } };
      stub.play({
        create: [unauthorized],
        retrieve: [unauthorized],
        list: [unauthorized],
        cancel: [unauthorized],
        refresh: [
          { status: 401, body: { error: 'invalid_grant', error_description: 'The refresh token is invalid.' } },
        ],
      });
      const link = provider();

      const created = await link.createAuthorization(cardRequest(id));
      const polled = await link.pollAuthorization(id);
      const orphan = await link.findOrphanAuthorization?.(`intent-${id}`);
      const cancelled = await link.cancelAuthorization(id, { reason: 'disconnect' });

      const refused = { ok: false, cause: 'auth_refused', detail: 'UNKNOWN', retryable: false };
      expect(created).toEqual({ ...refused, step: 'approve' });
      expect(polled).toEqual({ ...refused, step: 'approve' });
      expect(orphan).toEqual({ status: 'inconclusive', reason: 'cli_error' });
      expect(cancelled).toEqual({ ...refused, step: 'revoke' });
      expect(stub.requests.filter((request) => request.route === 'refresh')).toHaveLength(4);
      expectTranscript('refresh-refused');
    });

    it('answers every call as refused sign-in without reaching Link when the CLI holds no sign-in', async () => {
      writeLinkAuthFile(workDir, { signedIn: false });
      const id = 'lsrq_not_authenticated';
      const link = provider();

      const orphan = await link.findOrphanAuthorization?.('intent-not-authenticated');
      const onDisconnect = await link.cancelAuthorization(id, { reason: 'disconnect' });
      const onCancel = await link.cancelAuthorization(id, { reason: 'normal' });
      const polled = await link.pollAuthorization(id);

      expect(orphan).toEqual({ status: 'inconclusive', reason: 'cli_error' });
      const refused = { ok: false, cause: 'auth_refused', retryable: false };
      expect([onDisconnect, onCancel]).toEqual([
        { ...refused, step: 'revoke', detail: 'NOT_AUTHENTICATED' },
        { ...refused, step: 'revoke', detail: 'NOT_AUTHENTICATED' },
      ]);
      // retrieve reports the missing sign-in without its code, in the same words.
      expect(polled).toEqual({ ...refused, step: 'approve', detail: 'UNKNOWN' });
      expect(stub.requests).toEqual([]);
      expectTranscript('not-authenticated');
    });

    it("finds an earlier request by the intent in its metadata, in Link's full history", async () => {
      stub.play({
        list: [
          ok({
            data: [
              cardSpendRequest('lsrq_other_intent', 'expired', { metadata: { gws_ea_intent_id: 'intent-other' } }),
              cardSpendRequest('lsrq_lost_intent', 'pending_approval', {
                metadata: { gws_ea_intent_id: 'intent-lost' },
              }),
            ],
          }),
        ],
      });
      const link = provider();

      expect(await link.findOrphanAuthorization?.('intent-lost')).toEqual({
        status: 'found',
        externalRequestId: 'lsrq_lost_intent',
      });
      expect(await link.findOrphanAuthorization?.('intent-absent')).toEqual({ status: 'not_found' });
      expect(stub.requests.map((request) => `${request.method} ${request.url}`)).toEqual([
        'GET /spend_requests?include_history=true',
        'GET /spend_requests?include_history=true',
      ]);
      expectTranscript('list-with-intent');
    });

    it('answers a failed history lookup as inconclusive', async () => {
      stub.play({ list: [failure(500, 'Internal server error')] });

      expect(await provider().findOrphanAuthorization?.('intent-list-fails')).toEqual({
        status: 'inconclusive',
        reason: 'cli_error',
      });
      expectTranscript('list-fails');
    });

    it("answers a failed token retrieval with a closed cause, since Link's message can echo the token", async () => {
      const id = 'lsrq_retrieve_fails';
      stub.play({ retrieve_link_pay_token: [{ status: 500, body: { link_pay_token: LINK_TEST_PAY_TOKEN } }] });

      const issued = await provider().issueCredential(id, 'steering_token');

      expect(issued).toEqual({ ok: false, step: 'issue', cause: 'provider_error', detail: 'UNKNOWN', retryable: true });
      expect(parsedStdout(0)).toEqual({
        code: 'UNKNOWN',
        message: `Failed to retrieve spend request (500): {"link_pay_token":"${LINK_TEST_PAY_TOKEN}"}`,
      });
      expectTranscript('retrieve-fails-echoing-token');
    });
  },
);

describe('the committed Link transcripts', () => {
  it('fail the comparison when one byte changes', () => {
    const committed = readLinkTranscriptText('card-approved');
    const { calls } = JSON.parse(committed) as LinkTranscript;
    const at = committed.indexOf('lsrq_card_approved');
    const changed = `${committed.slice(0, at)}L${committed.slice(at + 1)}`;

    expectLinkTranscriptText(committed, calls);
    expect(() => expectLinkTranscriptText(changed, calls)).toThrow();
  });
});
