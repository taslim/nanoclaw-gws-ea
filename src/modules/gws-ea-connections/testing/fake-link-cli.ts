/** Node runs it directly by stripping types, so it imports only builtins. */
import fs from 'node:fs';
import path from 'node:path';

// Tests import only this module's types: a value import would run the CLI in the test process.
const CONTROL_FILE = 'fake-link.json';
const LOG_FILE = 'fake-link.jsonl';
const ANSWER_FILE = 'fake-link-answer';
const SPEND_REQUESTS_FILE = 'fake-link-spend-requests.json';

export interface FakeLinkSpendRequestConfig {
  readonly id?: string;
  readonly status?: string;
  readonly createStatus?: string;
  /** null answers with only what link-cli guarantees: the id and approval URL, no status. */
  readonly requestApprovalStatus?: string | null;
  readonly requestApprovalId?: string | null;
  readonly approvalUrl?: string;
  readonly expiresAt?: string;
  readonly nextAction?: Record<string, unknown> | null;
  readonly omitNextActionOnRetrieve?: boolean;
  readonly card?: {
    readonly number: string;
    readonly exp_month: number;
    readonly exp_year: number;
    readonly cvc: string;
    readonly cardholder_name?: string;
    readonly billing_address?: { readonly postal_code?: string };
  };
  readonly rawCardFileContent?: string;
  readonly linkPayToken?: string;
  readonly listItems?: readonly Record<string, unknown>[];
  readonly listRawResponse?: unknown;
  readonly listError?: string;
  readonly listDelayMs?: number;
  readonly createError?: string;
  readonly requestApprovalError?: string;
  readonly retrieveError?: string;
  readonly cancelError?: string;
  readonly authRefused?: boolean;
  readonly bareStreamedOutput?: boolean;
}

export interface FakeLinkControl {
  readonly login?: 'wait' | 'approve' | 'deny' | 'expire' | 'timeout' | 'garbled' | 'no_phrase';
  readonly verificationUrl?: string;
  readonly phrase?: string;
  readonly token?: string;
  readonly logoutFails?: boolean;
  /** A login that takes this long to exit once asked to stop, as one finishing its last poll would. */
  readonly stopDelayMs?: number;
  /** A sign-out that takes this long, as a slow revoke would. */
  readonly logoutDelayMs?: number;
  readonly spendRequest?: FakeLinkSpendRequestConfig;
}

export interface FakeLinkRecord {
  readonly args: readonly string[];
  readonly authFile: string | null;
  readonly proxy: string | null;
  readonly pid: number;
}

const args = process.argv.slice(2);

if (args.includes('--mcp')) {
  await import(new URL('./fake-stdio-app.ts', import.meta.url).href);
} else {
  const control: FakeLinkControl = fs.existsSync(CONTROL_FILE)
    ? (JSON.parse(fs.readFileSync(CONTROL_FILE, 'utf8')) as FakeLinkControl)
    : {};
  const authFile = process.env.LINK_AUTH_FILE ?? null;
  const record: FakeLinkRecord = { args, authFile, proxy: process.env.LINK_HTTP_PROXY ?? null, pid: process.pid };
  fs.appendFileSync(path.join(process.cwd(), LOG_FILE), `${JSON.stringify(record)}\n`);

  const line = (value: unknown): void => {
    process.stdout.write(`${JSON.stringify(value)}\n`);
  };
  const chunk = (data: Record<string, unknown>): void => line({ type: 'chunk', data });
  const done = (command: string): void => line({ type: 'done', ok: true, meta: { command, duration: '1ms' } });
  const fail = (message: string): never => {
    line({ type: 'error', ok: false, error: { code: 'UNKNOWN', message } });
    process.exit(1);
  };
  const readState = (): { auth: Record<string, unknown> | null; pendingDeviceAuth: unknown } => {
    if (!authFile || !fs.existsSync(authFile)) return { auth: null, pendingDeviceAuth: null };
    return JSON.parse(fs.readFileSync(authFile, 'utf8')) as {
      auth: Record<string, unknown> | null;
      pendingDeviceAuth: unknown;
    };
  };
  const writeState = (state: unknown): void => {
    if (authFile) fs.writeFileSync(authFile, JSON.stringify(state, null, '\t'), { mode: 0o600 });
  };
  const verificationUrl = control.verificationUrl ?? 'https://app.link.com/device?code=fake';
  const phrase = control.phrase ?? 'apple-banana-cherry';
  const token = control.token ?? 'fake-link-token';
  const pendingRecord = {
    authenticated: false,
    credentials_path: authFile,
    pending: true,
    verification_url: verificationUrl,
    phrase,
  };
  const approve = (): void => {
    writeState({
      auth: {
        access_token: token,
        refresh_token: token,
        expires_in: 3600,
        token_type: 'Bearer',
        expires_at: Date.now() + 3_600_000,
      },
      pendingDeviceAuth: null,
    });
    chunk({
      authenticated: true,
      access_token: `${token.slice(0, 20)}...`,
      token_type: 'Bearer',
      credentials_path: authFile,
    });
    done('auth login');
  };

  if (args.some((arg) => arg.startsWith('--format='))) {
    fail('Unknown flag: --format');
  }

  const [group, command] = args;
  if (group === 'auth' && command === 'login') {
    const { stopDelayMs } = control;
    if (stopDelayMs !== undefined)
      process.once('SIGTERM', () => {
        setTimeout(() => process.exit(143), stopDelayMs);
      });
    writeState({
      auth: null,
      pendingDeviceAuth: {
        device_code: 'fake-device',
        interval: 5,
        expires_at: Date.now() + 600_000,
        verification_url: verificationUrl,
        phrase,
      },
    });
    if (control.login === 'no_phrase') chunk({ instruction: 'Present the verification_url to the user.' });
    else
      chunk({
        verification_url: verificationUrl,
        phrase,
        instruction: 'Present the verification_url to the user and ask them to approve in the Link app.',
      });
    chunk(pendingRecord);
    switch (control.login ?? 'wait') {
      case 'approve':
        approve();
        break;
      case 'deny':
        fail('Authorization denied by user.');
        break;
      case 'expire':
        fail('Device code expired. Please restart the login flow.');
        break;
      case 'timeout':
        chunk(pendingRecord);
        done('auth login');
        break;
      case 'garbled':
        process.stdout.write('Polling…\n');
        // A referenced timer keeps the process alive so only the host's kill can end it.
        setInterval(() => undefined, 60_000);
        await new Promise(() => undefined);
        break;
      case 'no_phrase':
      case 'wait':
        for (;;) {
          const answer = fs.existsSync(ANSWER_FILE) ? fs.readFileSync(ANSWER_FILE, 'utf8').trim() : '';
          if (answer === 'approve') {
            approve();
            break;
          }
          if (answer === 'deny') fail('Authorization denied by user.');
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        break;
    }
  } else if (group === 'auth' && command === 'status') {
    const { auth } = readState();
    chunk(
      auth
        ? { authenticated: true, token_type: 'Bearer', credentials_path: authFile }
        : { authenticated: false, credentials_path: authFile },
    );
    done('auth status');
  } else if (group === 'auth' && command === 'logout') {
    if (control.logoutDelayMs !== undefined) await new Promise((resolve) => setTimeout(resolve, control.logoutDelayMs));
    if (control.logoutFails) fail('Request failed: POST https://login.link.com/device/revoke');
    if (authFile) fs.rmSync(authFile, { force: true });
    process.stdout.write('{"authenticated":false}\n');
  } else if (group === 'spend-request') {
    const sr = control.spendRequest ?? {};
    const flagValue = (name: string): string | undefined => {
      const eqPrefix = `--${name}=`;
      for (let i = 0; i < args.length; i += 1) {
        const arg = args[i]!;
        if (arg.startsWith(eqPrefix)) return arg.slice(eqPrefix.length);
        if (arg === `--${name}` && i + 1 < args.length) return args[i + 1];
      }
      return undefined;
    };
    const jsonOut = (payload: unknown): void => {
      process.stdout.write(`${JSON.stringify(payload)}\n`);
    };
    // As link-cli 1.7.0 prints them under --format json: create, request-approval and retrieve stream, so their one
    // item comes inside an array; list and cancel print their value; a failure prints an error object and exits 1.
    const streamedOut = (payload: Record<string, unknown>): void =>
      jsonOut(sr.bareStreamedOutput ? payload : [payload]);
    const jsonErr = (message: string): never => {
      process.stdout.write(`${JSON.stringify({ code: 'UNKNOWN', message })}\n`);
      process.exit(1);
    };
    const readSpendRequests = (): Record<string, Record<string, unknown>> => {
      const file = path.join(process.cwd(), SPEND_REQUESTS_FILE);
      if (!fs.existsSync(file)) return {};
      return JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, Record<string, unknown>>;
    };
    const writeSpendRequests = (state: Record<string, Record<string, unknown>>): void => {
      fs.writeFileSync(path.join(process.cwd(), SPEND_REQUESTS_FILE), JSON.stringify(state));
    };
    const immediateCreateStatuses = new Set([
      'approved',
      'submitted',
      'succeeded',
      'denied',
      'failed',
      'expired',
      'canceled',
    ]);
    if (sr.authRefused || !readState().auth) {
      jsonErr('Not authenticated. Run `link-cli auth login` first.');
    }
    if (command === 'create') {
      if (sr.createError) jsonErr(sr.createError);
      const id = sr.id ?? 'sr_fake_001';
      const noRequestApproval = args.includes('--no-request-approval');
      const status =
        sr.createStatus ??
        (noRequestApproval
          ? sr.status && immediateCreateStatuses.has(sr.status.toLowerCase())
            ? sr.status
            : 'created'
          : (sr.status ?? 'pending_approval'));
      const expiresAt = sr.expiresAt ?? new Date(Date.now() + 15 * 60_000).toISOString();
      const requests = readSpendRequests();
      if (status.toLowerCase() === 'created') {
        const createdPayload: Record<string, unknown> = {
          id,
          status,
          expires_at: expiresAt,
        };
        requests[id] = createdPayload;
        writeSpendRequests(requests);
        streamedOut(createdPayload);
      } else {
        const createdPayload: Record<string, unknown> = {
          id,
          status,
          approval_url: sr.approvalUrl ?? `https://app.link.com/approve/${id}`,
          expires_at: expiresAt,
          ...(sr.nextAction ? { next_action: sr.nextAction } : {}),
        };
        requests[id] = createdPayload;
        writeSpendRequests(requests);
        streamedOut(createdPayload);
      }
    } else if (command === 'request-approval') {
      if (sr.requestApprovalError) jsonErr(sr.requestApprovalError);
      const id = args[2] ?? sr.id ?? 'sr_fake_001';
      const requests = readSpendRequests();
      const existing = requests[id];
      const nextStatus =
        sr.requestApprovalStatus ??
        (sr.status && sr.status.toLowerCase() !== 'created' ? sr.status : 'pending_approval');
      const approvalUrl = sr.approvalUrl ?? `https://app.link.com/approve/${id}`;
      const expiresAt =
        sr.expiresAt ??
        (typeof existing?.expires_at === 'string'
          ? existing.expires_at
          : new Date(Date.now() + 15 * 60_000).toISOString());
      const updatedPayload: Record<string, unknown> =
        sr.requestApprovalStatus === null
          ? { id: sr.requestApprovalId ?? id, approval_url: approvalUrl }
          : {
              ...(sr.requestApprovalId === null ? {} : { id: sr.requestApprovalId ?? id }),
              status: nextStatus,
              approval_url: approvalUrl,
              expires_at: expiresAt,
              ...(sr.nextAction ? { next_action: sr.nextAction } : {}),
            };
      requests[id] = { id, status: nextStatus, ...updatedPayload };
      writeSpendRequests(requests);
      streamedOut({
        ...updatedPayload,
        instruction: 'Present the approval_url to the user and ask them to approve in the Link app.',
        _next: { until: 'status changes from pending_approval' },
      });
    } else if (command === 'retrieve') {
      if (sr.retrieveError) jsonErr(sr.retrieveError);
      const id = args[2] ?? sr.id ?? 'sr_fake_001';
      if (args.includes('--next-action')) {
        streamedOut({ next_action: sr.nextAction ?? null });
      } else {
        const include = flagValue('include');
        const outputFile = flagValue('output-file');
        if (include === 'card' && outputFile && sr.rawCardFileContent !== undefined) {
          fs.writeFileSync(outputFile, sr.rawCardFileContent, { mode: 0o600 });
          streamedOut({
            id,
            status: sr.status ?? 'approved',
            card_output_file: outputFile,
          });
        } else if (include === 'card' && outputFile && sr.card) {
          fs.writeFileSync(
            outputFile,
            JSON.stringify({
              spend_request_id: id,
              card: sr.card,
            }),
            { mode: 0o600 },
          );
          streamedOut({
            id,
            status: sr.status ?? 'approved',
            card_output_file: outputFile,
          });
        } else {
          streamedOut({
            id,
            status: sr.status ?? 'approved',
            ...(sr.approvalUrl ? { approval_url: sr.approvalUrl } : {}),
            ...(sr.expiresAt ? { expires_at: sr.expiresAt } : {}),
            ...(!sr.omitNextActionOnRetrieve && sr.nextAction ? { next_action: sr.nextAction } : {}),
            ...(include === 'link_pay_token' && sr.linkPayToken ? { link_pay_token: sr.linkPayToken } : {}),
          });
        }
      }
    } else if (command === 'list') {
      if (sr.listDelayMs !== undefined) await new Promise((resolve) => setTimeout(resolve, sr.listDelayMs));
      if (sr.listError) jsonErr(sr.listError);
      if (sr.listRawResponse !== undefined) {
        jsonOut(sr.listRawResponse);
      } else {
        jsonOut(sr.listItems ?? []);
      }
    } else if (command === 'cancel') {
      if (sr.cancelError) jsonErr(sr.cancelError);
      jsonOut({ id: args[2] ?? sr.id ?? 'sr_fake_001', status: 'canceled' });
    } else {
      jsonErr(`Unknown spend-request subcommand: ${command ?? ''}`);
    }
  } else {
    fail(`The fake Link CLI does not run ${args.join(' ')}`);
  }
}
