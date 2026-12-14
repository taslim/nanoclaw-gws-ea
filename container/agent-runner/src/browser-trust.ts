/**
 * Chromium on Linux ignores NODE_EXTRA_CA_CERTS and SSL_CERT_FILE and trusts only
 * the system roots plus ~/.pki/nssdb, so a TLS-inspecting gateway's CA must be
 * imported there or every agent-browser page fails. HOME is per-container (--rm),
 * so the database is fresh on every spawn and always matches the mounted CA.
 */
import { execFile } from 'child_process';
import { promisify } from 'node:util';
import fs from 'fs';
import os from 'os';
import path from 'path';

type Run = (cmd: string, args: string[]) => void | Promise<void>;

interface TrustOptions {
  caPath?: string;
  home?: string;
  run?: Run;
  log?: (msg: string) => void;
}

const PEM_BLOCK = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;

const execute = promisify(execFile);
const defaultRun: Run = async (cmd, args) => {
  await execute(cmd, args);
};

// A runner serves one session. All Bash calls in that session, including planning
// workers, wait for the same NSS import. Other providers have no pre-shell gate.
let pending = Promise.resolve(0);

export async function prepareBrowserTrust(
  provider: string,
  capabilities: ReadonlySet<string>,
  options: TrustOptions,
): Promise<void> {
  if (!capabilities.has('shell')) return;
  pending = trustGatewayCaForChromium(options);
  if (provider !== 'claude') await pending;
}

export function chromiumTrustReady(): Promise<number> {
  return pending;
}

export async function trustGatewayCaForChromium(opts: TrustOptions = {}): Promise<number> {
  const caPath = opts.caPath ?? process.env.NODE_EXTRA_CA_CERTS;
  const home = opts.home ?? process.env.HOME ?? os.homedir();
  const run = opts.run ?? defaultRun;
  const log = opts.log ?? (() => {});
  if (!caPath || !fs.existsSync(caPath)) return 0;

  const nssDir = path.join(home, '.pki', 'nssdb');
  const db = `sql:${nssDir}`;
  try {
    const certs = fs.readFileSync(caPath, 'utf8').match(PEM_BLOCK) ?? [];
    if (certs.length === 0) return 0;
    fs.mkdirSync(nssDir, { recursive: true, mode: 0o700 });
    if (!fs.existsSync(path.join(nssDir, 'cert9.db'))) {
      await run('certutil', ['-N', '-d', db, '--empty-password']);
    }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-ca-'));
    try {
      for (const [i, pem] of certs.entries()) {
        const file = path.join(tmp, `${i}.pem`);
        fs.writeFileSync(file, pem + '\n');
        await run('certutil', ['-A', '-d', db, '-n', `nanoclaw-gateway-ca-${i}`, '-t', 'C,,', '-i', file]);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    log(`Trusted ${certs.length} gateway CA certificate(s) for Chromium`);
    return certs.length;
  } catch (err) {
    // Never fatal: the agent still runs, only browser HTTPS through the gateway fails.
    log(`Could not add gateway CA to Chromium trust: ${err instanceof Error ? err.message : String(err)}`);
    return 0;
  }
}
