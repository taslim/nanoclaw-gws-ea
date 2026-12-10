import { spawn } from 'node:child_process';
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';

import { isRecord } from '../../gws-ea/validation.js';
import { log } from '../../log.js';
import {
  normalizePaymentIsoTimestamp,
  notifyPaymentProviderDisconnected,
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
const MAX_STDERR_BYTES = 16 * 1024;
const MAX_CREDENTIAL_FILE_BYTES = 16 * 1024;

interface LinkCommandOutput {
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly overflowed: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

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
  const raw = isRecord(payload.next_action)
    ? payload.next_action
    : requiresActionDetails && isRecord(requiresActionDetails.next_action)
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

function extractErrorMessage(parsed: unknown, stderr: string): string {
  if (isRecord(parsed)) {
    if (isRecord(parsed.error) && typeof parsed.error.message === 'string') return parsed.error.message;
    if (typeof parsed.message === 'string') return parsed.message;
  }
  const firstStderrLine = stderr.trim().split(/\r?\n/u)[0] ?? '';
  return firstStderrLine || 'Link command failed';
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

/**
 * link-cli streams `spend-request create`, `request-approval` and `retrieve`, and under `--format json` prints the
 * items they yielded as one array. Each yields exactly one item; a failure prints an error object instead.
 */
function streamedItem(parsed: unknown): Record<string, unknown> | undefined {
  return Array.isArray(parsed) && parsed.length === 1 && isRecord(parsed[0]) ? parsed[0] : undefined;
}

/** Names an answer's shape for the log without its contents, which can carry a Link Pay Token. */
function answerShape(parsed: unknown): string {
  if (parsed === undefined) return 'not JSON';
  if (Array.isArray(parsed)) return `array of ${parsed.length}`;
  return parsed === null ? 'null' : typeof parsed;
}

function readPrivateCredentialFile(filePath: string): Record<string, unknown> {
  const text = readOwnerOnlyText(filePath, MAX_CREDENTIAL_FILE_BYTES);
  if (text === undefined) throw new Error('Link credential file failed safety checks');
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed)) throw new Error('Link credential file had invalid JSON');
  return parsed;
}

function trimmedString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function parseIssuedBillingAddress(raw: unknown): IssuedCardBillingAddress | undefined {
  if (!isRecord(raw)) return undefined;
  const address: IssuedCardBillingAddress = {
    ...(trimmedString(raw.name) ? { name: trimmedString(raw.name) } : {}),
    ...(trimmedString(raw.line1) ? { line1: trimmedString(raw.line1) } : {}),
    ...(trimmedString(raw.line2) ? { line2: trimmedString(raw.line2) } : {}),
    ...(trimmedString(raw.city) ? { city: trimmedString(raw.city) } : {}),
    ...(trimmedString(raw.state) ? { state: trimmedString(raw.state) } : {}),
    ...(trimmedString(raw.postal_code) ? { postalCode: trimmedString(raw.postal_code) } : {}),
    ...(trimmedString(raw.country) ? { country: trimmedString(raw.country) } : {}),
  };
  return Object.keys(address).length > 0 ? address : undefined;
}

function parseIssuedCard(raw: Record<string, unknown>): IssuedCardCredential | undefined {
  const card = isRecord(raw.card) ? raw.card : raw;
  const panRaw = typeof card.number === 'string' ? card.number : typeof card.pan === 'string' ? card.pan : '';
  const pan = panRaw.replace(/\D/gu, '');
  const cvcRaw = typeof card.cvc === 'string' ? card.cvc : typeof card.cvv === 'string' ? card.cvv : '';
  const cvc = cvcRaw.replace(/\D/gu, '');
  const expMonth =
    typeof card.exp_month === 'number'
      ? card.exp_month
      : typeof card.exp_month === 'string'
        ? Number.parseInt(card.exp_month, 10)
        : Number.NaN;
  const expYear =
    typeof card.exp_year === 'number'
      ? card.exp_year
      : typeof card.exp_year === 'string'
        ? Number.parseInt(card.exp_year, 10)
        : Number.NaN;
  if (pan.length < 12 || pan.length > 19 || cvc.length < 3 || cvc.length > 4) return undefined;
  if (!Number.isSafeInteger(expMonth) || expMonth < 1 || expMonth > 12) return undefined;
  if (!Number.isSafeInteger(expYear) || expYear < 2000 || expYear > 2200) return undefined;
  const cardholderName = trimmedString(card.cardholder_name) ?? trimmedString(card.name);
  const billingAddress = parseIssuedBillingAddress(card.billing_address);
  const credential: IssuedCardCredential = {
    kind: 'card',
    pan,
    expMonth,
    expYear,
    cvc,
    ...(cardholderName ? { cardholderName } : {}),
    ...(billingAddress ? { billingAddress } : {}),
  };
  return credential;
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
      const stderrChunks: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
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
      child.stderr.on('data', (chunk: Buffer) => {
        if (stderrBytes >= MAX_STDERR_BYTES) return;
        const remaining = MAX_STDERR_BYTES - stderrBytes;
        const slice = chunk.length <= remaining ? chunk : chunk.subarray(0, remaining);
        stderrBytes += slice.length;
        stderrChunks.push(slice);
      });

      const finish = (exitCode: number | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        resolve({
          exitCode,
          timedOut,
          overflowed,
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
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
      let authPresent = false;
      try {
        authPresent = await fileExists(launch.authFile);
      } catch (fsError) {
        const code = (fsError as NodeJS.ErrnoException | undefined)?.code;
        if (code === 'EACCES' || code === 'EPERM' || code === 'ENOTDIR') {
          return {
            available: false,
            reason: 'needs_reconnecting',
            message: 'Link sign-in credentials are not accessible.',
          };
        }
        throw fsError;
      }
      if (!authPresent) {
        return { available: false, reason: 'needs_reconnecting', message: 'Link sign-in credentials are missing.' };
      }
      return { available: true, launch };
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

  const runStreamedLinkAction = async (
    launch: HostCliLaunch,
    args: readonly string[],
    actionOptions: {
      readonly timeoutMessage: string;
      readonly overflowMessage?: string;
      readonly requireItem?: boolean;
    },
  ): Promise<
    | { readonly ok: true; readonly parsed: Record<string, unknown> | undefined }
    | { readonly ok: false; readonly reason: 'auth_refused' | 'error'; readonly message: string }
  > => {
    // The subcommand only: a later argument can be a spend request's id.
    const command = args.slice(0, 2).join(' ');
    // A failed credential retrieval's message can echo Link's response body, so it stays out of the log.
    const retrievesCredential = args.some((arg) => arg.startsWith('--include='));
    const out = await runLinkJsonCommand(launch, args, commandTimeoutMs);
    if (out.timedOut || out.overflowed) {
      log.warn('Link command did not finish', { command, timedOut: out.timedOut, overflowed: out.overflowed });
      return {
        ok: false,
        reason: 'error',
        message: out.timedOut
          ? actionOptions.timeoutMessage
          : (actionOptions.overflowMessage ?? actionOptions.timeoutMessage),
      };
    }
    const parsed = parseJsonBody(out.stdout);
    if (out.exitCode !== 0) {
      const message = extractErrorMessage(parsed, out.stderr);
      if (isHostCliAuthRefusedMessage(message)) {
        await handleAuthRefused();
        return { ok: false, reason: 'auth_refused', message: 'Link sign-in needs reconnecting.' };
      }
      log.warn('Link command failed', {
        command,
        exitCode: out.exitCode,
        ...(retrievesCredential ? {} : { message: message.slice(0, 500) }),
      });
      return { ok: false, reason: 'error', message };
    }
    const item = streamedItem(parsed);
    if (!item && actionOptions.requireItem !== false) {
      log.warn('Link answered in an unexpected shape', { command, shape: answerShape(parsed) });
      return { ok: false, reason: 'error', message: 'Link returned an unexpected answer.' };
    }
    return { ok: true, parsed: item };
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
      if (!launch) return { ok: false, reason: 'unavailable', message: 'Link is not available.' };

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
        if (!request.merchantAccountId) {
          return {
            ok: false,
            reason: 'rejected',
            message: 'Stripe merchant account ID is required for Link Pay Token.',
          };
        }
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

      const action = await runStreamedLinkAction(launch, args, {
        timeoutMessage: 'Link request timed out.',
        overflowMessage: 'Link output exceeded limit.',
      });
      if (!action.ok) {
        return {
          ok: false,
          reason: action.reason === 'auth_refused' ? 'auth_refused' : 'error',
          message: action.message,
        };
      }
      const parsed = action.parsed;
      const createdId = parsed && typeof parsed.id === 'string' ? parsed.id.trim() : '';
      if (!parsed || !createdId) {
        return { ok: false, reason: 'error', message: 'Link returned an invalid spend request response.' };
      }

      const createStatusRaw = typeof parsed.status === 'string' ? parsed.status.toLowerCase() : '';
      if (createStatusRaw === 'created') {
        const approvalAction = await runStreamedLinkAction(launch, ['spend-request', 'request-approval', createdId], {
          timeoutMessage: 'Link approval request timed out.',
          overflowMessage: 'Link output exceeded limit.',
        });
        if (!approvalAction.ok) {
          return {
            ok: false,
            reason: approvalAction.reason,
            externalRequestId: createdId,
            message: approvalAction.message,
          };
        }
        const approvalParsed = approvalAction.parsed;
        if (!approvalParsed) {
          return {
            ok: false,
            reason: 'error',
            externalRequestId: createdId,
            message: 'Link returned an invalid approval response.',
          };
        }
        // link-cli guarantees only the id and approval URL here; a request it accepted awaits the principal's approval.
        const approvalStatus = approvalParsed.status === undefined ? 'pending' : mapLinkStatus(approvalParsed.status);
        if (!approvalStatus) {
          return {
            ok: false,
            reason: 'error',
            externalRequestId: createdId,
            message: 'Link returned an unrecognized spend-request status.',
          };
        }
        const approvalUrl = validateLinkApprovalUrl(approvalParsed.approval_url ?? approvalParsed.approval_link);
        const nextAction = extractNextAction(approvalParsed);
        const rawExpiresAt = 'expires_at' in approvalParsed ? approvalParsed.expires_at : parsed.expires_at;
        const expiresAt = normalizePaymentIsoTimestamp(rawExpiresAt);
        const resolvedId =
          typeof approvalParsed.id === 'string' && approvalParsed.id.trim() ? approvalParsed.id.trim() : createdId;
        return {
          ok: true,
          externalRequestId: resolvedId,
          status: approvalStatus,
          ...(approvalUrl ? { approvalUrl } : {}),
          ...(nextAction ? { nextAction } : {}),
          ...(expiresAt ? { expiresAt } : {}),
        };
      }

      const status = mapLinkStatus(parsed.status);
      if (!status) {
        return {
          ok: false,
          reason: 'error',
          externalRequestId: createdId,
          message: 'Link returned an unrecognized spend-request status.',
        };
      }
      const approvalUrl = validateLinkApprovalUrl(parsed.approval_url ?? parsed.approval_link);
      const nextAction = extractNextAction(parsed);
      const expiresAt = normalizePaymentIsoTimestamp(parsed.expires_at);
      return {
        ok: true,
        externalRequestId: createdId,
        status,
        ...(approvalUrl ? { approvalUrl } : {}),
        ...(nextAction ? { nextAction } : {}),
        ...(expiresAt ? { expiresAt } : {}),
      };
    },

    async pollAuthorization(externalRequestId: string): Promise<PaymentAuthorizationPollResult> {
      const launch = await requireEnabledLaunch();
      if (!launch) return { ok: false, reason: 'unavailable', message: 'Link is not available.' };

      const action = await runStreamedLinkAction(launch, ['spend-request', 'retrieve', externalRequestId], {
        timeoutMessage: 'Link poll timed out.',
      });
      if (!action.ok) {
        if (action.reason === 'error' && /not found/iu.test(action.message)) {
          return { ok: false, reason: 'not_found', message: 'Spend request not found.' };
        }
        return action;
      }
      const parsed = action.parsed!;

      const status = mapLinkStatus(parsed.status);
      if (!status) {
        return { ok: false, reason: 'error', message: 'Unrecognized spend-request status.' };
      }
      const approvalUrl = validateLinkApprovalUrl(parsed.approval_url ?? parsed.approval_link);
      let nextAction = extractNextAction(parsed);
      if (status === 'requires_action' && !nextAction) {
        const naOut = await runLinkJsonCommand(
          launch,
          ['spend-request', 'retrieve', externalRequestId, '--next-action'],
          commandTimeoutMs,
        );
        const naItem = naOut.exitCode === 0 ? streamedItem(parseJsonBody(naOut.stdout)) : undefined;
        if (naItem) nextAction = extractNextAction(naItem);
      }
      const expiresAt = normalizePaymentIsoTimestamp(parsed.expires_at);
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
      const parsed = parseJsonBody(out.stdout);
      if (out.exitCode !== 0) {
        const message = extractErrorMessage(parsed, out.stderr);
        if (isHostCliAuthRefusedMessage(message)) {
          await handleAuthRefused();
        }
        return { status: 'inconclusive', reason: 'cli_error' };
      }
      if (!Array.isArray(parsed)) return { status: 'inconclusive', reason: 'invalid_response' };
      for (const item of parsed) {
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
      if (!launch) return { ok: false, reason: 'unavailable', message: 'Link is not available.' };

      if (instrumentKind === 'steering_token') {
        const action = await runStreamedLinkAction(
          launch,
          ['spend-request', 'retrieve', externalRequestId, '--include=link_pay_token'],
          { timeoutMessage: 'Link token retrieval timed out.' },
        );
        if (!action.ok) return action;
        const parsed = action.parsed!;
        const token = typeof parsed.link_pay_token === 'string' ? parsed.link_pay_token.trim() : '';
        if (!token) {
          const status = mapLinkStatus(parsed.status);
          return {
            ok: false,
            reason: status === 'expired' ? 'expired' : 'not_approved',
            message: 'Link Pay Token was not present on the spend request.',
          };
        }
        return {
          ok: true,
          credential: { kind: 'steering_token', protocol: 'link_pay_token', token },
        };
      }

      const tmpBase = path.join(launch.workDir, 'tmp');
      await privateDirectory(tmpBase);
      const tempDir = await mkdtemp(path.join(tmpBase, 'card-'));
      await chmod(tempDir, 0o700);
      const outputFile = path.join(tempDir, 'card.json');
      try {
        const action = await runStreamedLinkAction(
          launch,
          ['spend-request', 'retrieve', externalRequestId, '--include=card', `--output-file=${outputFile}`],
          { timeoutMessage: 'Link card retrieval timed out.', requireItem: false },
        );
        if (!action.ok) return action;
        let rawCred: Record<string, unknown>;
        try {
          rawCred = readPrivateCredentialFile(outputFile);
          // eslint-disable-next-line no-catch-all/no-catch-all -- file read failure never leaks raw error paths
        } catch {
          return { ok: false, reason: 'error', message: 'Card credential file was unavailable or invalid.' };
        }
        const card = parseIssuedCard(rawCred);
        if (!card) {
          return { ok: false, reason: 'error', message: 'Issued card credential was incomplete.' };
        }
        return { ok: true, credential: card };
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
        if (error instanceof HostCliUnavailableError) {
          return { ok: false, reason: 'unavailable', message: 'Link CLI installation is unavailable.' };
        }
        throw error;
      }
      let authPresent: boolean;
      try {
        authPresent = await fileExists(launch.authFile);
      } catch (fsError) {
        const code = (fsError as NodeJS.ErrnoException | undefined)?.code;
        if (code === 'EACCES' || code === 'EPERM' || code === 'ENOTDIR') {
          return { ok: false, reason: 'auth_refused', message: 'Link credentials are not accessible.' };
        }
        throw fsError;
      }
      if (!authPresent) {
        return { ok: false, reason: 'auth_refused', message: 'Link credentials are absent.' };
      }
      const out = await runLinkJsonCommand(launch, ['spend-request', 'cancel', externalRequestId], commandTimeoutMs);
      if (out.timedOut || out.overflowed) {
        return { ok: false, reason: 'error', message: 'Link cancel timed out.' };
      }
      const parsed = parseJsonBody(out.stdout);
      if (out.exitCode === 0) {
        return { ok: true, status: 'cancelled' };
      }
      const message = extractErrorMessage(parsed, out.stderr);
      if (
        /already\s+(?:canceled|cancelled|expired|declined|completed)|not\s+found|cannot\s+be\s+cancel/iu.test(message)
      ) {
        return { ok: true, status: 'already_terminal' };
      }
      if (isHostCliAuthRefusedMessage(message)) {
        if (cancelOptions.reason !== 'disconnect') {
          await handleAuthRefused();
        }
        return { ok: false, reason: 'auth_refused', message: 'Link sign-in needs reconnecting.' };
      }
      log.warn('Link spend-request cancel returned error', { exitCode: out.exitCode });
      return { ok: false, reason: 'error', message: 'Link cancel failed.' };
    },
  };
}
