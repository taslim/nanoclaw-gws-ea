import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';

import { isRecord } from '../../gws-ea/validation.js';
import {
  normalizePaymentIsoTimestamp,
  notifyPaymentProviderDisconnected,
  paymentProviderFailure,
  validatePublicHttpsUrl,
  type BrowserPaymentProvider,
  type IssuedCardBillingAddress,
  type IssuedCardCredential,
  type PaymentAuthorizationCreateResult,
  type PaymentAuthorizationPollResult,
  type PaymentAuthorizationRequest,
  type PaymentAuthorizationStatus,
  type PaymentCancelResult,
  type PaymentCredentialIssueResult,
  type PaymentInstrumentKind,
  type PaymentNextAction,
  type PaymentNextActionResolution,
  type PaymentOrphanLookupResult,
  type PaymentProviderAvailability,
  type PaymentProviderCause,
  type PaymentProviderDetail,
  type PaymentProviderFailure,
  type PaymentProviderStep,
} from '../gws-ea-browser/payment-provider.js';
import { startPublicBrowserProxy } from '../gws-ea-browser/proxy.js';
import { catalogEntry, operatorEnabled, readCatalogPolicy, readOwnerOnlyText } from './catalog.js';
import { connectionsRoot } from './config.js';
import {
  fileExists,
  hostCliEnvironment,
  HostCliUnavailableError,
  isHostCliAuthRefusedMessage,
  isHostCliEntry,
  privateDirectory,
  resolveHostCliLaunch,
  resolveInstalledHostCli,
  type HostCliEntry,
  type HostCliLaunch,
} from './host-process.js';
import { getConnectionsRefresher } from './refresher.js';
import { ConnectionsStoreError, getConnectionsStore, type ConnectionsStore } from './store.js';

const COMMAND_TIMEOUT_MS = 30_000;
const KILL_GRACE_MS = 2_000;
const MAX_STDOUT_BYTES = 128 * 1024;
const MAX_CREDENTIAL_FILE_BYTES = 16 * 1024;

interface LinkCommandOutput {
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly overflowed: boolean;
  readonly stdout: string;
}

/** The error codes link-cli 1.7.0's spend-request commands print. */
const LINK_CLI_CODES = [
  'NOT_FOUND',
  'NOT_AUTHENTICATED',
  'POLLING_TIMEOUT',
  'OUTPUT_FILE_EXISTS',
  'OUTPUT_FILE_WRITE_ERROR',
  'INVALID_INPUT',
  'UNKNOWN',
] as const satisfies readonly PaymentProviderDetail[];
type LinkCliCode = (typeof LINK_CLI_CODES)[number];

const isLinkCliCode = (value: unknown): value is LinkCliCode =>
  typeof value === 'string' && (LINK_CLI_CODES as readonly string[]).includes(value);

/** Statuses a cancel Link refused can have reached first: nothing is left to revoke. */
const TERMINAL_LINK_STATUSES: ReadonlySet<string> = new Set(['canceled', 'expired', 'denied', 'failed', 'succeeded']);

interface LinkFailure {
  readonly cause: PaymentProviderCause;
  readonly detail?: PaymentProviderDetail;
}

type LinkRun = { readonly ok: true; readonly parsed: unknown } | ({ readonly ok: false } & LinkFailure);
type LinkItemRun =
  { readonly ok: true; readonly item: Record<string, unknown> } | ({ readonly ok: false } & LinkFailure);

type CardFileField = Extract<
  PaymentProviderDetail,
  'file' | 'json' | 'number' | 'cvc' | 'exp_month' | 'exp_year' | 'billing_address'
>;

export interface LinkPaymentProviderOptions {
  readonly store?: () => Promise<ConnectionsStore | undefined>;
  readonly commandTimeoutMs?: number;
}

function linkCatalogEntry(): HostCliEntry {
  const entry = catalogEntry('link');
  if (!entry || !isHostCliEntry(entry)) {
    throw new Error('Link host CLI catalog entry is missing');
  }
  return entry;
}

/** Validates an approval URL returned by Link against Link/Stripe HTTPS hosts only. */
export function validateLinkApprovalUrl(raw: unknown): string | undefined {
  const valid = validatePublicHttpsUrl(raw);
  if (!valid) return undefined;
  const { host, url } = valid;
  const allowed =
    host === 'link.com' || host.endsWith('.link.com') || host === 'stripe.com' || host.endsWith('.stripe.com');
  return allowed ? url : undefined;
}

function validateNextActionUrl(raw: unknown): string | null {
  return validatePublicHttpsUrl(raw)?.url ?? null;
}

/** Sanitizes a free-text value before embedding into Link CLI `key:value,key:value` flags. */
function sanitizeKvText(value: string, maxLen: number): string {
  const cleaned = value
    .replace(/[\r\n\t,:]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, maxLen);
  return cleaned || 'Item';
}

/** Link's spend-request statuses, as link-cli 1.7.0 reads them; it treats submitted and succeeded as approval reached. */
function mapLinkStatus(raw: unknown): PaymentAuthorizationStatus | undefined {
  if (typeof raw !== 'string') return undefined;
  switch (raw.toLowerCase()) {
    case 'created':
    case 'pending_approval':
      return 'pending';
    case 'requires_action':
      return 'requires_action';
    case 'approved':
    case 'submitted':
    case 'succeeded':
      return 'approved';
    case 'denied':
    case 'failed':
      return 'declined';
    case 'expired':
      return 'expired';
    case 'canceled':
      return 'cancelled';
    default:
      return undefined;
  }
}

function mapNextActionResolution(raw: unknown): PaymentNextActionResolution {
  switch (raw) {
    case 'auto_resume':
    case 'create_new_spend_request':
    case 'create_new_spend_request_after_completion':
      return raw;
    default:
      return 'other';
  }
}

function extractNextAction(payload: Record<string, unknown>): PaymentNextAction | undefined {
  const statusDetails = isRecord(payload.status_details) ? payload.status_details : undefined;
  const requiresActionDetails =
    statusDetails && isRecord(statusDetails.requires_action) ? statusDetails.requires_action : undefined;
  const raw =
    requiresActionDetails && isRecord(requiresActionDetails.next_action)
      ? requiresActionDetails.next_action
      : undefined;
  if (!raw) return undefined;
  const type = typeof raw.type === 'string' && raw.type.trim() ? raw.type.trim() : 'verification_required';
  const displayMessage =
    typeof raw.display_message === 'string' && raw.display_message.trim()
      ? raw.display_message.trim()
      : 'Additional verification is required in Link.';
  return {
    type,
    displayMessage,
    actionUrl: validateNextActionUrl(raw.action_url),
    resolution: mapNextActionResolution(raw.resolution),
    expiresAt: normalizePaymentIsoTimestamp(raw.expires_at) ?? null,
  };
}

/** An HTTP status class decides a failure link-cli reports without a code of its own. */
function causeOfHttpStatus(message: string): PaymentProviderCause {
  const status = /\((\d{3})\)/u.exec(message)?.[1];
  const code = status === undefined ? undefined : Number(status);
  if (code === 404) return 'not_found';
  if (code !== undefined && code >= 400 && code < 500) return 'rejected';
  return 'provider_error';
}

/**
 * Reads a failed command's `{code, message}`. The message can echo Link's response body, a Link Pay Token included,
 * so it is read here only to tell a refused sign-in and an HTTP status class apart, and never kept.
 */
function linkFailure(parsed: unknown): LinkFailure {
  if (!isRecord(parsed) || typeof parsed.code !== 'string') return { cause: 'provider_error' };
  const message = typeof parsed.message === 'string' ? parsed.message : '';
  const code = isLinkCliCode(parsed.code) ? parsed.code : undefined;
  if (code === 'NOT_AUTHENTICATED' || isHostCliAuthRefusedMessage(message)) {
    return code === undefined ? { cause: 'auth_refused' } : { cause: 'auth_refused', detail: code };
  }
  switch (code) {
    case 'NOT_FOUND':
      return { cause: 'not_found', detail: code };
    case 'POLLING_TIMEOUT':
      return { cause: 'timeout', detail: code };
    case 'OUTPUT_FILE_EXISTS':
    case 'OUTPUT_FILE_WRITE_ERROR':
      return { cause: 'card_file_unwritable', detail: code };
    case 'INVALID_INPUT':
      return { cause: 'invalid_request', detail: code };
    case 'UNKNOWN':
      return { cause: causeOfHttpStatus(message), detail: code };
    case undefined:
      // `create` can pass Link's own error code through, which no detail names.
      return { cause: causeOfHttpStatus(message) };
    default: {
      const unhandled: never = code;
      throw new Error(`Unhandled link-cli code ${String(unhandled)}`);
    }
  }
}

function parseJsonBody(stdout: string): unknown {
  const trimmed = stdout.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

function readLinkRun(out: LinkCommandOutput): LinkRun {
  if (out.timedOut) return { ok: false, cause: 'timeout' };
  if (out.overflowed) return { ok: false, cause: 'unexpected_answer' };
  const parsed = parseJsonBody(out.stdout);
  if (out.exitCode === 0) return { ok: true, parsed };
  return { ok: false, ...linkFailure(parsed) };
}

/**
 * link-cli streams `spend-request create`, `request-approval` and `retrieve`, and under `--format json` prints the
 * items they yielded as one array. Each yields exactly one item; a failure prints an error object instead.
 */
function streamedItem(parsed: unknown): Record<string, unknown> | undefined {
  return Array.isArray(parsed) && parsed.length === 1 && isRecord(parsed[0]) ? parsed[0] : undefined;
}

function failed(step: PaymentProviderStep, failure: LinkFailure): PaymentProviderFailure {
  return paymentProviderFailure(step, failure.cause, failure.detail);
}

function withoutCredential(status: PaymentAuthorizationStatus | undefined): PaymentProviderCause {
  if (status === undefined || status === 'approved') return 'unexpected_answer';
  return status === 'expired' ? 'expired' : 'not_approved';
}

/** A verification step can accompany approval or first appear when retrieving the credential. */
function authorizationDetails(item: Record<string, unknown>) {
  const status = mapLinkStatus(item.status);
  const nextAction = extractNextAction(item);
  const expiresAt = normalizePaymentIsoTimestamp(item.expires_at);
  return { status: status === 'approved' && nextAction ? 'requires_action' : status, nextAction, expiresAt } as const;
}

function trimmedString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

const BILLING_ADDRESS_FIELDS = [
  ['name', 'name'],
  ['line1', 'line1'],
  ['line2', 'line2'],
  ['city', 'city'],
  ['state', 'state'],
  ['postal_code', 'postalCode'],
  ['country', 'country'],
] as const satisfies readonly (readonly [string, keyof IssuedCardBillingAddress])[];

/** Link sends an address's absent parts as null or leaves them out. */
function parseIssuedBillingAddress(
  raw: unknown,
): { readonly valid: true; readonly address?: IssuedCardBillingAddress } | { readonly valid: false } {
  if (raw === undefined || raw === null) return { valid: true };
  if (!isRecord(raw)) return { valid: false };
  const address: { -readonly [K in keyof IssuedCardBillingAddress]?: string } = {};
  for (const [field, key] of BILLING_ADDRESS_FIELDS) {
    const value = raw[field];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string') return { valid: false };
    if (value.trim()) address[key] = value.trim();
  }
  return Object.keys(address).length > 0 ? { valid: true, address } : { valid: true };
}

const isIntegerIn = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;

/** The card file as link-cli writes it: the request's identity beside Link's `card` object. */
function parseIssuedCardFile(
  text: string,
):
  | { readonly ok: true; readonly credential: IssuedCardCredential }
  | { readonly ok: false; readonly field: CardFileField } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return { ok: false, field: 'json' };
    throw error;
  }
  if (!isRecord(parsed) || !isRecord(parsed.card)) return { ok: false, field: 'json' };
  const { number, cvc, exp_month: expMonth, exp_year: expYear } = parsed.card;
  if (typeof number !== 'string' || !/^\d{12,19}$/u.test(number)) return { ok: false, field: 'number' };
  if (typeof cvc !== 'string' || !/^\d{3,4}$/u.test(cvc)) return { ok: false, field: 'cvc' };
  if (!isIntegerIn(expMonth, 1, 12)) return { ok: false, field: 'exp_month' };
  if (!isIntegerIn(expYear, 2000, 2200)) return { ok: false, field: 'exp_year' };
  const billing = parseIssuedBillingAddress(parsed.card.billing_address);
  if (!billing.valid) return { ok: false, field: 'billing_address' };
  return {
    ok: true,
    credential: {
      kind: 'card',
      pan: number,
      expMonth,
      expYear,
      cvc,
      ...(billing.address ? { billingAddress: billing.address } : {}),
    },
  };
}

function readIssuedCardFile(
  filePath: string,
):
  | { readonly ok: true; readonly credential: IssuedCardCredential }
  | { readonly ok: false; readonly field: CardFileField } {
  let text: string | undefined;
  try {
    text = readOwnerOnlyText(filePath, MAX_CREDENTIAL_FILE_BYTES);
    // eslint-disable-next-line no-catch-all/no-catch-all -- every unreadable file is one refusal, and its error names the path
  } catch {
    return { ok: false, field: 'file' };
  }
  return text === undefined ? { ok: false, field: 'file' } : parseIssuedCardFile(text);
}

async function authFileState(authFile: string): Promise<'present' | 'missing' | 'inaccessible'> {
  try {
    return (await fileExists(authFile)) ? 'present' : 'missing';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'EACCES' || code === 'EPERM' || code === 'ENOTDIR') return 'inaccessible';
    throw error;
  }
}

export async function sweepLinkTempFiles(): Promise<void> {
  const root = connectionsRoot();
  if (!root || !path.isAbsolute(root)) return;
  const tmpDir = path.join(root, 'link', 'tmp');
  await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
}

async function runLinkJsonCommand(
  launch: HostCliLaunch,
  args: readonly string[],
  timeoutMs = COMMAND_TIMEOUT_MS,
): Promise<LinkCommandOutput> {
  const proxy = await startPublicBrowserProxy();
  try {
    return await new Promise<LinkCommandOutput>((resolve) => {
      // `@stripe/link-cli`'s global flag parser requires `--format json` as two separate argv entries
      // (`--format=json` is rejected with `Unknown flag: --format`), while command-level `--flag=value`
      // flags stay `=`-joined so untrusted merchant strings starting with `--` cannot inject flags.
      const child = spawn(process.execPath, [launch.entryFile, ...args, '--format', 'json'], {
        cwd: launch.workDir,
        env: hostCliEnvironment({ workDir: launch.workDir, authFile: launch.authFile, proxyUrl: proxy.url }),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const stdoutChunks: Buffer[] = [];
      let stdoutBytes = 0;
      let overflowed = false;
      let timedOut = false;
      let settled = false;

      const killChild = (): void => {
        if (settled) return;
        child.kill('SIGTERM');
        setTimeout(() => {
          if (!settled) child.kill('SIGKILL');
        }, KILL_GRACE_MS).unref();
      };

      const deadline = setTimeout(() => {
        timedOut = true;
        killChild();
      }, timeoutMs);
      deadline.unref();

      child.stdout.on('data', (chunk: Buffer) => {
        if (stdoutBytes + chunk.length > MAX_STDOUT_BYTES) {
          overflowed = true;
          killChild();
          return;
        }
        stdoutBytes += chunk.length;
        stdoutChunks.push(chunk);
      });
      // Nothing reads it, but an undrained pipe would stall the CLI once full.
      child.stderr.resume();

      const finish = (exitCode: number | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        resolve({
          exitCode,
          timedOut,
          overflowed,
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        });
      };

      child.once('close', (code) => finish(code));
      child.once('error', () => finish(-1));
    });
  } finally {
    await proxy.close();
  }
}

export function createLinkPaymentProvider(options: LinkPaymentProviderOptions = {}): BrowserPaymentProvider {
  const commandTimeoutMs = options.commandTimeoutMs ?? COMMAND_TIMEOUT_MS;
  const resolveStore = async (): Promise<ConnectionsStore | undefined> => {
    if (options.store) return options.store();
    try {
      return await getConnectionsStore();
    } catch (error) {
      if (error instanceof ConnectionsStoreError) return undefined;
      throw error;
    }
  };

  const findLinkApp = async (
    preloadedStore?: ConnectionsStore,
  ): Promise<
    { readonly id: string; readonly status: 'connected' | 'not_connected' | 'needs_reconnecting' } | undefined
  > => {
    const store = preloadedStore ?? (await resolveStore());
    if (!store) return undefined;
    try {
      const apps = await store.apps();
      const app = apps.find((candidate) => candidate.catalogId === 'link');
      return app ? { id: app.id, status: app.status } : undefined;
    } catch (error) {
      if (error instanceof ConnectionsStoreError) return undefined;
      throw error;
    }
  };

  const handleAuthRefused = async (): Promise<void> => {
    const store = await resolveStore();
    const app = store ? await findLinkApp(store) : undefined;
    if (store && app?.status === 'connected') {
      try {
        const grant = await store.currentGrant(app.id);
        if (grant) {
          await getConnectionsRefresher()
            ?.refuse(app.id, grant.generation)
            .catch(() => undefined);
        }
      } catch (error) {
        if (!(error instanceof ConnectionsStoreError)) throw error;
      }
    }
    await notifyPaymentProviderDisconnected('link');
  };

  const resolveLaunchStatus = async (): Promise<
    | { readonly available: true; readonly launch: HostCliLaunch }
    | Extract<PaymentProviderAvailability, { readonly available: false }>
  > => {
    const entry = linkCatalogEntry();
    const policy = await readCatalogPolicy();
    if (!operatorEnabled(entry, policy)) {
      return { available: false, reason: 'not_installed', message: 'Link is not enabled on this host.' };
    }
    const app = await findLinkApp();
    if (!app || app.status === 'not_connected') {
      return { available: false, reason: 'not_connected', message: 'Link is not connected.' };
    }
    if (app.status === 'needs_reconnecting') {
      return { available: false, reason: 'needs_reconnecting', message: 'Link needs reconnecting.' };
    }
    try {
      const launch = await resolveHostCliLaunch(entry, policy);
      switch (await authFileState(launch.authFile)) {
        case 'inaccessible':
          return {
            available: false,
            reason: 'needs_reconnecting',
            message: 'Link sign-in credentials are not accessible.',
          };
        case 'missing':
          return { available: false, reason: 'needs_reconnecting', message: 'Link sign-in credentials are missing.' };
        case 'present':
          return { available: true, launch };
      }
    } catch (error) {
      if (error instanceof HostCliUnavailableError) {
        const reason =
          error.reason === 'not_enabled' || error.reason === 'invalid_install' ? 'not_installed' : 'unavailable';
        return { available: false, reason, message: error.message };
      }
      throw error;
    }
  };

  const requireEnabledLaunch = async (): Promise<HostCliLaunch | undefined> => {
    const status = await resolveLaunchStatus();
    return status.available ? status.launch : undefined;
  };

  const runStreamedLinkAction = async (launch: HostCliLaunch, args: readonly string[]): Promise<LinkItemRun> => {
    const run = readLinkRun(await runLinkJsonCommand(launch, args, commandTimeoutMs));
    if (!run.ok) {
      if (run.cause === 'auth_refused') await handleAuthRefused();
      return run;
    }
    const item = streamedItem(run.parsed);
    return item ? { ok: true, item } : { ok: false, cause: 'unexpected_answer' };
  };

  return {
    id: 'link',
    displayName: 'Link',
    approvalMode: 'external',
    supportedInstruments: ['card', 'steering_token'],
    steeringProtocols: ['link_pay_token'],

    async isAvailable(): Promise<PaymentProviderAvailability> {
      const status = await resolveLaunchStatus();
      return status.available ? { available: true } : status;
    },

    async createAuthorization(request: PaymentAuthorizationRequest): Promise<PaymentAuthorizationCreateResult> {
      const launch = await requireEnabledLaunch();
      if (!launch) return paymentProviderFailure('approve', 'unavailable');

      const args: string[] = [
        'spend-request',
        'create',
        `--idempotency-key=${request.idempotencyKey}`,
        `--credential-type=${request.instrumentKind === 'steering_token' ? 'link_pay_token' : 'card'}`,
        `--amount=${request.amountMinor}`,
        `--currency=${request.currency.toLowerCase()}`,
        `--context=${request.context}`,
        '--no-request-approval',
        `--metadata=gws_ea_intent_id:${request.intentId}`,
      ];
      if (request.instrumentKind === 'steering_token') {
        if (!request.merchantAccountId)
          return paymentProviderFailure('approve', 'invalid_request', 'merchant_account_id');
        args.push(`--merchant-account-id=${request.merchantAccountId}`);
      } else {
        args.push(`--merchant-name=${sanitizeKvText(request.merchantName, 120)}`);
        args.push(`--merchant-url=${request.merchantUrl}`);
      }
      for (const item of request.lineItems) {
        const parts = [`name:${sanitizeKvText(item.name, 120)}`, `quantity:${item.quantity}`];
        if (item.unitAmountMinor !== undefined) parts.push(`unit_amount:${item.unitAmountMinor}`);
        args.push(`--line-item=${parts.join(',')}`);
      }
      for (const total of request.totals) {
        args.push(
          `--total=type:${total.type},display_text:${sanitizeKvText(total.displayText, 80)},amount:${total.amountMinor}`,
        );
      }
      if (request.recurring) {
        args.push(`--recurring-interval=${request.recurring.interval}`);
        args.push(`--recurring-interval-count=${request.recurring.intervalCount}`);
      }

      const created = await runStreamedLinkAction(launch, args);
      if (!created.ok) return failed('approve', created);
      const externalRequestId = trimmedString(created.item.id);
      if (!externalRequestId) return paymentProviderFailure('approve', 'unexpected_answer');
      const expiresAt = normalizePaymentIsoTimestamp(created.item.expires_at);

      if (created.item.status === 'created') {
        const approval = await runStreamedLinkAction(launch, ['spend-request', 'request-approval', externalRequestId]);
        if (!approval.ok) return { ...failed('approve', approval), externalRequestId };
        // link-cli answers with the approval URL and no status: the request now awaits the principal's approval.
        const approvalUrl = validateLinkApprovalUrl(approval.item.approval_url);
        return {
          ok: true,
          externalRequestId,
          status: 'pending',
          ...(approvalUrl ? { approvalUrl } : {}),
          ...(expiresAt ? { expiresAt } : {}),
        };
      }

      const { status, nextAction } = authorizationDetails(created.item);
      if (!status) return { ...paymentProviderFailure('approve', 'unexpected_answer'), externalRequestId };
      const approvalUrl = validateLinkApprovalUrl(created.item.approval_url);
      return {
        ok: true,
        externalRequestId,
        status,
        ...(approvalUrl ? { approvalUrl } : {}),
        ...(nextAction ? { nextAction } : {}),
        ...(expiresAt ? { expiresAt } : {}),
      };
    },

    async pollAuthorization(externalRequestId: string): Promise<PaymentAuthorizationPollResult> {
      const launch = await requireEnabledLaunch();
      if (!launch) return paymentProviderFailure('approve', 'unavailable');

      const polled = await runStreamedLinkAction(launch, ['spend-request', 'retrieve', externalRequestId]);
      if (!polled.ok) return failed('approve', polled);
      const { status, nextAction, expiresAt } = authorizationDetails(polled.item);
      if (!status) return paymentProviderFailure('approve', 'unexpected_answer');
      const approvalUrl = validateLinkApprovalUrl(polled.item.approval_url);
      return {
        ok: true,
        status,
        ...(approvalUrl ? { approvalUrl } : {}),
        ...(nextAction ? { nextAction } : {}),
        ...(expiresAt ? { expiresAt } : {}),
      };
    },

    async findOrphanAuthorization(intentId: string): Promise<PaymentOrphanLookupResult> {
      const launch = await requireEnabledLaunch();
      if (!launch) return { status: 'inconclusive', reason: 'unavailable' };
      const out = await runLinkJsonCommand(launch, ['spend-request', 'list', '--include-history'], commandTimeoutMs);
      if (out.timedOut) return { status: 'inconclusive', reason: 'timeout' };
      if (out.overflowed) return { status: 'inconclusive', reason: 'overflow' };
      const run = readLinkRun(out);
      if (!run.ok) {
        if (run.cause === 'auth_refused') await handleAuthRefused();
        return { status: 'inconclusive', reason: 'cli_error' };
      }
      if (!Array.isArray(run.parsed)) return { status: 'inconclusive', reason: 'invalid_response' };
      for (const item of run.parsed) {
        if (!isRecord(item) || typeof item.id !== 'string' || !item.id) continue;
        const metadata = isRecord(item.metadata) ? item.metadata : undefined;
        if (metadata?.gws_ea_intent_id === intentId) {
          return { status: 'found', externalRequestId: item.id };
        }
      }
      return { status: 'not_found' };
    },

    async issueCredential(
      externalRequestId: string,
      instrumentKind: PaymentInstrumentKind,
    ): Promise<PaymentCredentialIssueResult> {
      const launch = await requireEnabledLaunch();
      if (!launch) return paymentProviderFailure('issue', 'unavailable');

      if (instrumentKind === 'steering_token') {
        const retrieved = await runStreamedLinkAction(launch, [
          'spend-request',
          'retrieve',
          externalRequestId,
          '--include=link_pay_token',
        ]);
        if (!retrieved.ok) return failed('issue', retrieved);
        const { status, nextAction, expiresAt } = authorizationDetails(retrieved.item);
        if (status === 'requires_action') return { ok: false, cause: 'requires_action', nextAction, expiresAt };
        const token = trimmedString(retrieved.item.link_pay_token);
        if (!token) return paymentProviderFailure('issue', withoutCredential(status));
        return { ok: true, credential: { kind: 'steering_token', protocol: 'link_pay_token', token } };
      }

      const tmpBase = path.join(launch.workDir, 'tmp');
      let tempDir: string;
      try {
        await privateDirectory(tmpBase);
        // mkdtemp creates the directory owner-only (0700).
        tempDir = await mkdtemp(path.join(tmpBase, 'card-'));
        // eslint-disable-next-line no-catch-all/no-catch-all -- whatever stops an owner-only directory, no card file can be written safely
      } catch {
        return paymentProviderFailure('issue', 'card_file_unwritable');
      }
      const outputFile = path.join(tempDir, 'card.json');
      try {
        const retrieved = await runStreamedLinkAction(launch, [
          'spend-request',
          'retrieve',
          externalRequestId,
          '--include=card',
          `--output-file=${outputFile}`,
        ]);
        if (!retrieved.ok) return failed('issue', retrieved);
        const { status, nextAction, expiresAt } = authorizationDetails(retrieved.item);
        if (status === 'requires_action') return { ok: false, cause: 'requires_action', nextAction, expiresAt };
        if (status !== 'approved') return paymentProviderFailure('issue', withoutCredential(status));
        // link-cli writes the file and names it only once Link has issued the card, which can follow approval.
        if (retrieved.item.card_output_file === undefined) {
          return { ...paymentProviderFailure('issue', 'card_not_issued'), expiresAt };
        }
        const card = readIssuedCardFile(outputFile);
        return card.ok
          ? { ok: true, credential: card.credential }
          : paymentProviderFailure('issue', 'card_file_invalid', card.field);
      } finally {
        await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
      }
    },

    async cancelAuthorization(
      externalRequestId: string,
      cancelOptions: { readonly reason?: 'disconnect' | 'normal' } = {},
    ): Promise<PaymentCancelResult> {
      const entry = linkCatalogEntry();
      let launch: HostCliLaunch;
      try {
        launch = await resolveInstalledHostCli(entry);
      } catch (error) {
        if (error instanceof HostCliUnavailableError) return paymentProviderFailure('revoke', 'unavailable');
        throw error;
      }
      if ((await authFileState(launch.authFile)) !== 'present') return paymentProviderFailure('revoke', 'unavailable');

      const refusedSignIn = async (failure: LinkFailure): Promise<PaymentProviderFailure> => {
        if (cancelOptions.reason !== 'disconnect') await handleAuthRefused();
        return failed('revoke', failure);
      };

      const cancelled = readLinkRun(
        await runLinkJsonCommand(launch, ['spend-request', 'cancel', externalRequestId], commandTimeoutMs),
      );
      if (cancelled.ok) return { ok: true, status: 'cancelled' };
      if (cancelled.cause === 'auth_refused') return refusedSignIn(cancelled);
      if (cancelled.cause === 'not_found') return { ok: true, status: 'not_found' };
      if (cancelled.cause === 'rejected') {
        // Link refuses to cancel a request that already ended, in words of its own: its status says whether it did.
        const reread = readLinkRun(
          await runLinkJsonCommand(launch, ['spend-request', 'retrieve', externalRequestId], commandTimeoutMs),
        );
        if (reread.ok) {
          const status = streamedItem(reread.parsed)?.status;
          if (typeof status === 'string' && TERMINAL_LINK_STATUSES.has(status.toLowerCase())) {
            return { ok: true, status: 'already_terminal' };
          }
        } else if (reread.cause === 'not_found') {
          return { ok: true, status: 'not_found' };
        } else if (reread.cause === 'auth_refused') {
          return refusedSignIn(reread);
        }
      }
      return failed('revoke', cancelled);
    },
  };
}
