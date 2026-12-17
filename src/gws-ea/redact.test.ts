import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  REDACTED,
  createStreamRedactor,
  envKeyNames,
  redact,
  registerSecret,
  registerSecretDirectory,
} from './redact.js';

const PEM_BODY = [
  'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7',
  'k3n0dBase64BodyLineTwoAbCdEfGhIjKlMnOpQrStUvWxYz0123',
];
const PEM = ['-----BEGIN PRIVATE KEY-----', ...PEM_BODY, '-----END PRIVATE KEY-----'].join('\n');
const MAX_LINE = 64 * 1024;
const OMITTED = '[output line over 64 KiB omitted]';

function uniqueSecret(label: string): string {
  return `${label}-${randomBytes(12).toString('hex')}`;
}

const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

describe('GWS-EA redactor', () => {
  it('redacts registered secret values, including their JSON-escaped and per-line forms', () => {
    const secret = uniqueSecret('value');
    const multiLine = `${uniqueSecret('first')}\n${uniqueSecret('second')}`;
    registerSecret(secret);
    registerSecret(multiLine);
    const [firstLine, secondLine] = multiLine.split('\n');

    expect(redact(`token=${secret}; retry`)).toBe(`token=${REDACTED}; retry`);
    expect(redact(JSON.stringify({ value: multiLine }))).not.toContain(firstLine!);
    expect(redact(`only the second line leaked: ${secondLine}`)).toBe(`only the second line leaked: ${REDACTED}`);
  });

  it('ignores values too short to be distinguishable secrets', () => {
    registerSecret('short');
    registerSecret('   ');
    expect(redact('a short answer')).toBe('a short answer');
  });

  it('registers every file in a secret directory and tolerates a missing directory', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'gws-ea-redact-'));
    roots.push(root);
    const nested = path.join(root, 'nested');
    await mkdir(nested);
    const apiKey = uniqueSecret('api-key');
    const nestedToken = uniqueSecret('nested');
    await writeFile(path.join(root, 'onecli-admin-api-key'), `${apiKey}\n`, { mode: 0o600 });
    await writeFile(path.join(nested, 'refresh-token'), nestedToken, { mode: 0o600 });

    await registerSecretDirectory(root);
    await registerSecretDirectory(path.join(root, 'absent'));

    expect(redact(`stderr: rejected ${apiKey}`)).toBe(`stderr: rejected ${REDACTED}`);
    expect(redact(`refresh ${nestedToken}`)).toBe(`refresh ${REDACTED}`);
  });

  it('passes over databases kept beside the secrets, however large, and still refuses another oversized file', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'gws-ea-redact-'));
    roots.push(root);
    const apiKey = uniqueSecret('api-key');
    const oversized = Buffer.alloc(1024 * 1024 + 1, 'x');
    await writeFile(path.join(root, 'api-key'), apiKey, { mode: 0o600 });
    for (const suffix of ['', '-wal', '-shm', '-journal'])
      await writeFile(path.join(root, `messages.sqlite${suffix}`), oversized, { mode: 0o600 });

    await registerSecretDirectory(root);
    expect(redact(`rejected ${apiKey}`)).toBe(`rejected ${REDACTED}`);

    await writeFile(path.join(root, 'oversized-key'), oversized, { mode: 0o600 });
    await expect(registerSecretDirectory(root)).rejects.toMatchObject({ code: 'unsafe_secret' });
  });

  it('redacts PEM blocks, including JSON-escaped newlines and truncated blocks', () => {
    expect(redact(`before\n${PEM}\nafter`)).toBe(`before\n${REDACTED}\nafter`);

    const escaped = JSON.stringify({ private_key: `${PEM}\n`, client_email: 'bot@example.com' });
    const redactedEscaped = redact(escaped);
    expect(redactedEscaped).not.toContain(PEM_BODY[0]);
    expect(redactedEscaped).toContain('bot@example.com');

    expect(redact(`tail starts mid-key\n${PEM_BODY[1]}\n-----END PRIVATE KEY-----\nlater`)).toBe(`${REDACTED}\nlater`);
    expect(redact(`head\n-----BEGIN PRIVATE KEY-----\n${PEM_BODY[0]}`)).toBe(`head\n${REDACTED}`);
  });

  it('redacts private_key fields even without PEM markers', () => {
    expect(redact('{"private_key": "c29tZS1rZXktbWF0ZXJpYWw=", "type": "service_account"}')).toBe(
      `{"private_key": "${REDACTED}", "type": "service_account"}`,
    );
    expect(redact('{\\"private_key\\": \\"c29tZS1rZXk\\\\n\\"}')).toBe(`{\\"private_key\\": \\"${REDACTED}\\"}`);
  });

  it('redacts bearer headers, URL-embedded passwords, and known token prefixes', () => {
    expect(redact('Authorization: Bearer abc.def-ghi_123')).toBe(`Authorization: Bearer ${REDACTED}`);
    expect(redact('fetch https://operator:hunter2secret@example.com/repo.git')).toBe(
      `fetch https://operator:${REDACTED}@example.com/repo.git`,
    );
    expect(redact('token ya29.a0AfH6SMBx-y_z')).toBe(`token ${REDACTED}`);
    expect(redact('key sk-ant-api03-AbC_dEf-123')).toBe(`key ${REDACTED}`);
    expect(redact('onecli oc_AbCdEfGhIjKlMnOpQrStUv')).toBe(`onecli ${REDACTED}`);
    expect(redact('token eyJhIjoiYWNjb3VudCIsInQiOiJyZWZyZXNoIn0=')).toBe(`token ${REDACTED}`);
    expect(redact('jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.c2lnbmF0dXJl done')).toBe(`jwt ${REDACTED} done`);
  });

  it('leaves ordinary diagnostics intact', () => {
    const diagnostic =
      'ERROR: (gcloud.projects.describe) NOT_FOUND: Project gws-ea-1234 was not found (proc_oc_handler_registry_main, key-id 42)';
    expect(redact(diagnostic)).toBe(diagnostic);
  });

  it('keeps a PEM block redacted when a stream splits it across chunks', () => {
    const stream = createStreamRedactor();
    const secret = uniqueSecret('streamed');
    registerSecret(secret);
    const output = [
      stream.push('step 1/3\n-----BEGIN RSA PRIVATE KEY-----\n'),
      stream.push(`${PEM_BODY[0]}\n`),
      stream.push(`${PEM_BODY[1]}\n-----END RSA PRIVATE KEY-----\nstep 2/3 ${secret.slice(0, 10)}`),
      stream.push(`${secret.slice(10)}\nstep 3/3`),
      stream.end(),
    ].join('');

    expect(output).toBe(`step 1/3\n${REDACTED}\nstep 2/3 ${REDACTED}\nstep 3/3`);
  });

  it('omits a line too long to redact, so a registered secret split across the bound never passes', () => {
    const stream = createStreamRedactor();
    const secret = uniqueSecret('straddles-the-bound');
    registerSecret(secret);
    const output = [
      stream.push(`${'x'.repeat(MAX_LINE - 10)}${secret.slice(0, 10)}`),
      stream.push(`${secret.slice(10)}\n`),
      stream.end(),
    ].join('');

    for (const part of [secret.slice(0, 10), secret.slice(10)]) expect(output).not.toContain(part);
    expect(output).toBe(`${OMITTED}\n`);
  });

  it('omits a line too long to redact, so a token shape split across the bound never passes', () => {
    const stream = createStreamRedactor();
    const token = `ya29.${randomBytes(18).toString('hex')}`;
    const output = [
      stream.push(`${'x'.repeat(MAX_LINE - 11)} ${token.slice(0, 10)}`),
      stream.push(`${token.slice(10)} done\n`),
      stream.end(),
    ].join('');

    for (const part of [token.slice(0, 10), token.slice(10)]) expect(output).not.toContain(part);
    expect(output).toBe(`${OMITTED}\n`);
  });

  it('writes one marker for an overlong line spread over chunks, then redacts the next line as usual', () => {
    const stream = createStreamRedactor();
    const secret = uniqueSecret('next-line');
    registerSecret(secret);
    const output = [
      ...Array.from({ length: 4 }, () => stream.push('y'.repeat(MAX_LINE / 2))),
      stream.push(`${'y'.repeat(100)}\nnext ${secret}\n`),
      stream.end(),
    ].join('');

    expect(output).toBe(`${OMITTED}\nnext ${REDACTED}\n`);
  });

  it('keeps a PEM block swallowed when its BEGIN marker is inside an overlong dropped line', () => {
    const begin = ' -----BEGIN PRIVATE KEY-----';
    const rest = `${begin.slice(12)}\n${PEM_BODY.join('\n')}\n-----END PRIVATE KEY-----\nafter\n`;
    // The marker straddles the bound, then straddles two later chunks of the dropped line.
    const splits = [
      [`${'x'.repeat(MAX_LINE - 12)}${begin.slice(0, 12)}`, rest],
      ['x'.repeat(MAX_LINE), begin.slice(0, 12), rest],
    ];
    for (const chunks of splits) {
      const stream = createStreamRedactor();
      const output = [...chunks.map((chunk) => stream.push(chunk)), stream.end()].join('');
      expect(output).toBe(`${OMITTED}\nafter\n`);
    }
  });

  it('ends a stream cut off inside an overlong line with only its marker, then starts clean', () => {
    const stream = createStreamRedactor();
    const output = [stream.push('z'.repeat(MAX_LINE)), stream.push('the same line'), stream.end()].join('');

    expect(output).toBe(OMITTED);
    expect(stream.push('fresh line\n')).toBe('fresh line\n');
  });

  it('reads .env content as key names only', () => {
    expect(
      envKeyNames('# comment\nONECLI_URL=http://127.0.0.1:1\n\nexport NANOCLAW_EGRESS_NETWORK=x\nnot a pair\n'),
    ).toEqual(['ONECLI_URL', 'NANOCLAW_EGRESS_NETWORK']);
  });
});
