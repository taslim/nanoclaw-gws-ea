/**
 * Host-only Link `BrowserPaymentProvider` backed by the operator-installed, receipt-verified `@stripe/link-cli`.
 * Every invocation runs behind a fresh public-only proxy with bounded in-memory stdout/stderr capture; card PANs,
 * CVCs, and Link Pay Tokens never leave host memory and never reach logs or containers.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { access, chmod, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';

import { readRegularFileBounded } from '../../anchored-dir.js';
import { isRecord } from '../../gws-ea/validation.js';
import { log } from '../../log.js';
import { httpsOrigin } from '../gws-ea-browser/authentication-signatures.js';
import {
  notifyPaymentProviderDisconnected,
  type BrowserPaymentProvider,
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
  type PaymentProviderAvailability,
} from '../gws-ea-browser/payment-provider.js';
import { startPublicBrowserProxy } from '../gws-ea-browser/proxy.js';
import { catalogEntry, operatorEnabled, readCatalogPolicy } from './catalog.js';
import { connectionsRoot } from './config.js';
import {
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
}

function linkCatalogEntry(): HostCliEntry {
  const entry = catalogEntry('link');
  if (!entry || !isHostCliEntry(entry)) {
    throw new Error('Link host CLI catalog entry is missing');
  }
  return entry;
}

function hasControlOrSpace(value: string): boolean {
  return /\s/u.test(value) || [...value].some((ch) => ch.charCodeAt(0) <= 0x1f || ch.charCodeAt(0) === 0x7f);
}

/** Validates an approval URL returned by Link against Link/Stripe HTTPS hosts only. */
export function validateLinkApprovalUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw || hasControlOrSpace(raw) || !URL.canParse(raw)) return undefined;
  const parsed = new URL(raw);
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return undefined;
  const host = parsed.hostname.toLowerCase();
  const allowed =
    host === 'link.com' || host.endsWith('.link.com') || host === 'stripe.com' || host.endsWith('.stripe.com');
  return allowed ? parsed.href : undefined;
}

/** Validates an external `next_action.action_url` (HTTPS public hostname; rejects IP literals & userinfo). */
function validateNextActionUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw || hasControlOrSpace(raw)) return null;
  if (!httpsOrigin(raw)) return null;
  const parsed = new URL(raw);
  if (parsed.username || parsed.password) return null;
  const host = parsed.hostname.toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return null;
  if (/^\d+(?:\.\d+){3}$/u.test(host) || host.includes(':')) return null;
  return parsed.href;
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

function mapLinkStatus(raw: unknown): PaymentAuthorizationStatus | undefined {
  if (typeof raw !== 'string') return undefined;
  switch (raw.toLowerCase()) {
    case 'created':
    case 'pending':
    case 'pending_approval':
      return 'pending';
    case 'requires_action':
      return 'requires_action';
    case 'approved':
    case 'active':
    case 'completed':
      return 'approved';
    case 'declined':
    case 'rejected':
    case 'failed':
      return 'declined';
    case 'expired':
      return 'expired';
    case 'cancelled':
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
    expiresAt: typeof raw.expires_at === 'string' ? raw.expires_at : null,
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

async function fileExists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false;
    throw error;
  }
}

/** Reads an owner-only regular credential file written by link-cli without following symlinks. */
function readPrivateCredentialFile(filePath: string): Record<string, unknown> {
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      (stat.mode & 0o077) !== 0 ||
      (typeof process.getuid === 'function' && stat.uid !== process.getuid())
    ) {
      throw new Error('Link credential file failed safety checks');
    }
    const text = new TextDecoder('utf-8', { fatal: true }).decode(
      readRegularFileBounded(fd, MAX_CREDENTIAL_FILE_BYTES),
    );
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed)) throw new Error('Link credential file had invalid JSON');
    return parsed;
  } finally {
    fs.closeSync(fd);
  }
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
  const cardholderName =
    typeof card.cardholder_name === 'string' && card.cardholder_name.trim()
      ? card.cardholder_name.trim()
      : typeof card.name === 'string' && card.name.trim()
        ? card.name.trim()
        : undefined;
  const billingAddress = isRecord(card.billing_address) ? card.billing_address : undefined;
  const billingPostalCode =
    billingAddress && typeof billingAddress.postal_code === 'string' && billingAddress.postal_code.trim()
      ? billingAddress.postal_code.trim()
      : undefined;
  return {
    kind: 'card',
    pan,
    expMonth,
    expYear,
    cvc,
    ...(cardholderName ? { cardholderName } : {}),
    ...(billingPostalCode ? { billingPostalCode } : {}),
  };
}

/** Removes any leftover temp directories under `<connectionsRoot>/link/tmp/`. */
export async function sweepLinkTempFiles(): Promise<void> {
  const root = connectionsRoot();
  if (!root || !path.isAbsolute(root)) return;
  const tmpDir = path.join(root, 'link', 'tmp');
  await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
}

/** Runs one Link CLI command behind a fresh public-only proxy with bounded in-memory capture. */
async function runLinkJsonCommand(launch: HostCliLaunch, args: readonly string[]): Promise<LinkCommandOutput> {
  const proxy = await startPublicBrowserProxy();
  try {
    return await new Promise<LinkCommandOutput>((resolve) => {
      const child = spawn(process.execPath, [launch.entryFile, ...args, '--format=json'], {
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
      }, COMMAND_TIMEOUT_MS);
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
  const resolveStore = async (): Promise<ConnectionsStore | undefined> => {
    if (options.store) return options.store();
    try {
      return await getConnectionsStore();
    } catch (error) {
      if (error instanceof ConnectionsStoreError) return undefined;
      throw error;
    }
  };

  const findLinkApp = async (): Promise<
    { readonly id: string; readonly status: 'connected' | 'not_connected' | 'needs_reconnecting' } | undefined
  > => {
    const store = await resolveStore();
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
    const app = await findLinkApp();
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

  const requireEnabledLaunch = async (): Promise<HostCliLaunch | undefined> => {
    const entry = linkCatalogEntry();
    const policy = await readCatalogPolicy();
    if (!operatorEnabled(entry, policy)) return undefined;
    const app = await findLinkApp();
    if (app?.status !== 'connected') return undefined;
    try {
      const launch = await resolveHostCliLaunch(entry);
      if (!(await fileExists(launch.authFile))) return undefined;
      return launch;
    } catch (error) {
      if (error instanceof HostCliUnavailableError) return undefined;
      throw error;
    }
  };

  return {
    id: 'link',
    displayName: 'Link',
    approvalMode: 'external',
    supportedInstruments: ['card', 'steering_token'],
    steeringProtocols: ['link_pay_token'],

    async isAvailable(): Promise<PaymentProviderAvailability> {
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
        const launch = await resolveHostCliLaunch(entry);
        if (!(await fileExists(launch.authFile))) {
          return { available: false, reason: 'needs_reconnecting', message: 'Link sign-in credentials are missing.' };
        }
        return { available: true };
      } catch (error) {
        if (error instanceof HostCliUnavailableError) {
          const reason =
            error.reason === 'not_enabled' || error.reason === 'invalid_install' ? 'not_installed' : 'unavailable';
          return { available: false, reason, message: error.message };
        }
        throw error;
      }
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
        '--request-approval',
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

      const out = await runLinkJsonCommand(launch, args);
      if (out.timedOut || out.overflowed) {
        return {
          ok: false,
          reason: 'error',
          message: out.timedOut ? 'Link request timed out.' : 'Link output exceeded limit.',
        };
      }
      const parsed = parseJsonBody(out.stdout);
      if (out.exitCode !== 0 || !isRecord(parsed) || typeof parsed.id !== 'string') {
        const message = extractErrorMessage(parsed, out.stderr);
        if (isHostCliAuthRefusedMessage(message)) {
          await handleAuthRefused();
          return { ok: false, reason: 'auth_refused', message: 'Link sign-in needs reconnecting.' };
        }
        return { ok: false, reason: 'rejected', message };
      }

      const status = mapLinkStatus(parsed.status);
      if (!status) {
        return { ok: false, reason: 'error', message: 'Link returned an unrecognized spend-request status.' };
      }
      const approvalUrl = validateLinkApprovalUrl(parsed.approval_url ?? parsed.approval_link);
      const nextAction = extractNextAction(parsed);
      return {
        ok: true,
        externalRequestId: parsed.id,
        status,
        ...(approvalUrl ? { approvalUrl } : {}),
        ...(nextAction ? { nextAction } : {}),
        ...(typeof parsed.expires_at === 'string' ? { expiresAt: parsed.expires_at } : {}),
      };
    },

    async pollAuthorization(externalRequestId: string): Promise<PaymentAuthorizationPollResult> {
      const launch = await requireEnabledLaunch();
      if (!launch) return { ok: false, reason: 'unavailable', message: 'Link is not available.' };

      const out = await runLinkJsonCommand(launch, ['spend-request', 'retrieve', externalRequestId]);
      if (out.timedOut || out.overflowed) {
        return { ok: false, reason: 'error', message: 'Link poll timed out.' };
      }
      const parsed = parseJsonBody(out.stdout);
      if (out.exitCode !== 0 || !isRecord(parsed)) {
        const message = extractErrorMessage(parsed, out.stderr);
        if (isHostCliAuthRefusedMessage(message)) {
          await handleAuthRefused();
          return { ok: false, reason: 'auth_refused', message: 'Link sign-in needs reconnecting.' };
        }
        if (/not found/iu.test(message)) {
          return { ok: false, reason: 'not_found', message: 'Spend request not found.' };
        }
        return { ok: false, reason: 'error', message };
      }

      const status = mapLinkStatus(parsed.status);
      if (!status) {
        return { ok: false, reason: 'error', message: 'Unrecognized spend-request status.' };
      }
      const approvalUrl = validateLinkApprovalUrl(parsed.approval_url ?? parsed.approval_link);
      let nextAction = extractNextAction(parsed);
      if (status === 'requires_action' && !nextAction) {
        const naOut = await runLinkJsonCommand(launch, [
          'spend-request',
          'retrieve',
          externalRequestId,
          '--next-action',
        ]);
        const naParsed = parseJsonBody(naOut.stdout);
        if (naOut.exitCode === 0 && isRecord(naParsed)) {
          nextAction = extractNextAction(naParsed);
        }
      }
      return {
        ok: true,
        status,
        ...(approvalUrl ? { approvalUrl } : {}),
        ...(nextAction ? { nextAction } : {}),
        ...(typeof parsed.expires_at === 'string' ? { expiresAt: parsed.expires_at } : {}),
      };
    },

    async findOrphanAuthorization(intentId: string): Promise<string | undefined> {
      const launch = await requireEnabledLaunch();
      if (!launch) return undefined;
      const out = await runLinkJsonCommand(launch, ['spend-request', 'list']);
      if (out.exitCode !== 0 || out.timedOut || out.overflowed) return undefined;
      const parsed = parseJsonBody(out.stdout);
      const list: unknown[] = Array.isArray(parsed)
        ? parsed
        : isRecord(parsed) && Array.isArray(parsed.data)
          ? parsed.data
          : [];
      for (const item of list) {
        if (!isRecord(item) || typeof item.id !== 'string') continue;
        const metadata = isRecord(item.metadata) ? item.metadata : undefined;
        if (metadata?.gws_ea_intent_id === intentId) return item.id;
      }
      return undefined;
    },

    async issueCredential(
      externalRequestId: string,
      instrumentKind: PaymentInstrumentKind,
    ): Promise<PaymentCredentialIssueResult> {
      const launch = await requireEnabledLaunch();
      if (!launch) return { ok: false, reason: 'unavailable', message: 'Link is not available.' };

      if (instrumentKind === 'steering_token') {
        const out = await runLinkJsonCommand(launch, [
          'spend-request',
          'retrieve',
          externalRequestId,
          '--include=link_pay_token',
        ]);
        if (out.timedOut || out.overflowed) {
          return { ok: false, reason: 'error', message: 'Link token retrieval timed out.' };
        }
        const parsed = parseJsonBody(out.stdout);
        if (out.exitCode !== 0 || !isRecord(parsed)) {
          const message = extractErrorMessage(parsed, out.stderr);
          if (isHostCliAuthRefusedMessage(message)) {
            await handleAuthRefused();
            return { ok: false, reason: 'auth_refused', message: 'Link sign-in needs reconnecting.' };
          }
          return { ok: false, reason: 'error', message };
        }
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

      // Single-use card: write to a private 0o700 temp dir under `<connectionsRoot>/link/tmp/` and unlink in finally.
      const tmpBase = path.join(launch.workDir, 'tmp');
      await privateDirectory(tmpBase);
      const tempDir = await mkdtemp(path.join(tmpBase, 'card-'));
      await chmod(tempDir, 0o700);
      const outputFile = path.join(tempDir, 'card.json');
      try {
        const out = await runLinkJsonCommand(launch, [
          'spend-request',
          'retrieve',
          externalRequestId,
          '--include=card',
          `--output-file=${outputFile}`,
        ]);
        if (out.timedOut || out.overflowed) {
          return { ok: false, reason: 'error', message: 'Link card retrieval timed out.' };
        }
        const parsed = parseJsonBody(out.stdout);
        if (out.exitCode !== 0) {
          const message = extractErrorMessage(parsed, out.stderr);
          if (isHostCliAuthRefusedMessage(message)) {
            await handleAuthRefused();
            return { ok: false, reason: 'auth_refused', message: 'Link sign-in needs reconnecting.' };
          }
          return { ok: false, reason: 'error', message };
        }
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
        // Uses resolveInstalledHostCli so cancellation works even when Link was just disabled by the operator,
        // while still enforcing SHA-256 install receipt verification.
        launch = await resolveInstalledHostCli(entry);
      } catch (error) {
        if (error instanceof HostCliUnavailableError) {
          return { ok: false, reason: 'unavailable', message: 'Link CLI installation is unavailable.' };
        }
        throw error;
      }
      if (!(await fileExists(launch.authFile))) {
        return { ok: false, reason: 'auth_refused', message: 'Link credentials are absent.' };
      }
      const out = await runLinkJsonCommand(launch, ['spend-request', 'cancel', externalRequestId]);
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
