/** An assistant that has been created, and the Google it talks to, for tests of the operator's alerts. */
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import Database from 'better-sqlite3';

import { GOOGLE_SIGN_IN_CONSENTS } from '../../modules/gws-ea-google/grant.js';
import { deriveGcpClaims } from '../gcp-identity.js';
import {
  recordPrincipalChatAddress,
  recordStepCompleted,
  reserveInstance,
  withInstanceOperation,
  type InstanceOperation,
} from '../journal.js';
import type { ControlPlanePaths } from '../paths.js';
import { getInstanceReservation } from '../registry.js';
import { googleGrantFile } from '../service.js';
import { PROVISION_STEPS } from '../types.js';
import { centralDatabaseFile } from '../verify.js';
import { persistTestRuntime } from './runtime-fixture.js';

export const OPERATOR = 'morgan@example.com';
export const OPERATOR_USER = 'users/5001';
const ASSISTANT_SUB = '900100';

interface SetupRequest {
  readonly requestId: string;
  readonly space: {
    readonly spaceType: string;
    readonly displayName: string;
    readonly spaceDetails: { readonly description: string };
    readonly externalUserAllowed?: boolean;
  };
  readonly memberships: readonly unknown[];
}

function answer(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** Google Chat as documented: a repeated request ID returns the space it made, and a name in use is refused. */
export class FakeGoogle {
  calls = 0;
  readonly setups: SetupRequest[] = [];
  readonly spaces = new Map<string, string>();
  readonly takenNames = new Set<string>();
  refusal: { readonly status: number; readonly message: string } | undefined;
  membersUnavailable = false;
  /** Texts posted, in order, with the space each went to. */
  readonly posted: { readonly space: string; readonly text: string }[] = [];
  postRefusal: { readonly status: number; readonly message: string } | undefined;

  readonly fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    this.calls += 1;
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === 'oauth2.googleapis.com')
      return answer(200, {
        access_token: 'ya29.test',
        expires_in: 3600,
        token_type: 'Bearer',
        scope: new URLSearchParams(String(init?.body)).get('scope'),
      });
    if (url.href === 'https://chat.googleapis.com/v1/spaces:setup') {
      const request = JSON.parse(String(init?.body)) as SetupRequest;
      this.setups.push(request);
      if (this.refusal)
        return answer(this.refusal.status, {
          error: { code: this.refusal.status, message: this.refusal.message, status: 'PERMISSION_DENIED' },
        });
      const made = this.spaces.get(request.requestId);
      if (made === undefined && this.takenNames.has(request.space.displayName))
        return answer(409, { error: { code: 409, message: 'Already exists', status: 'ALREADY_EXISTS' } });
      const name = made ?? `spaces/ALERTS${this.spaces.size + 1}`;
      this.spaces.set(request.requestId, name);
      return answer(200, { name, ...request.space });
    }
    if (/^\/v1\/spaces\/[^/]+\/members$/u.test(url.pathname)) {
      if (this.membersUnavailable) return answer(400, { error: { code: 400, message: 'No members yet' } });
      return answer(200, {
        memberships: [
          { state: 'JOINED', member: { name: `users/${ASSISTANT_SUB}`, type: 'HUMAN' } },
          ...(url.searchParams.get('showInvited') === 'true'
            ? [{ state: 'INVITED', member: { name: OPERATOR_USER, type: 'HUMAN' } }]
            : []),
        ],
      });
    }
    const space = /^\/v1\/(spaces\/[^/]+)\/messages$/u.exec(url.pathname)?.[1];
    if (space !== undefined && init?.method === 'POST') {
      if (this.postRefusal)
        return answer(this.postRefusal.status, {
          error: { code: this.postRefusal.status, message: this.postRefusal.message },
        });
      const { text } = JSON.parse(String(init.body)) as { readonly text: string };
      this.posted.push({ space, text });
      return answer(200, { name: `${space}/messages/${this.posted.length}` });
    }
    throw new Error(`Unexpected Google request: ${url.href}`);
  };
}

export interface AssistantOptions {
  readonly name?: string;
  readonly workspaceEmail?: string;
  readonly principal?: string;
  /** Whether its deployed release ignores the alerts space. */
  readonly knowsMarker?: boolean;
}

export async function deployMarker(checkout: string): Promise<void> {
  await mkdir(path.join(checkout, 'src/gws-ea'), { recursive: true });
  await writeFile(
    path.join(checkout, 'src/gws-ea/alerts-compatibility.json'),
    JSON.stringify({ schemaVersion: 1, contract: 'gws-ea-operator-space-1' }),
  );
}

/** What create leaves behind once the assistant can talk. */
export async function finishCreating(
  paths: ControlPlanePaths,
  operation: InstanceOperation,
  options: AssistantOptions = {},
): Promise<void> {
  const reserved = await getInstanceReservation(paths, operation.instanceId);
  await recordPrincipalChatAddress(operation, options.principal ?? OPERATOR);
  for (const step of PROVISION_STEPS) await recordStepCompleted(operation, step);
  const runtime = await persistTestRuntime(paths, reserved);
  await mkdir(runtime.checkout_root, { recursive: true });
  if (options.knowsMarker ?? true) await deployMarker(runtime.checkout_root);
  const grant = googleGrantFile(runtime);
  await mkdir(path.dirname(grant), { recursive: true, mode: 0o700 });
  await writeFile(
    grant,
    JSON.stringify({
      schema_version: 3,
      account: reserved.exclusive_resource_claims.workspace_email,
      sub: ASSISTANT_SUB,
      client_id: 'client.apps.googleusercontent.com',
      client_secret: 'GOCSPX-test-client-secret',
      consents: GOOGLE_SIGN_IN_CONSENTS.map((scopes, index) => ({
        refresh_token: `1//refresh-token-${index + 1}`,
        scopes: scopes.map((scope) => (scope === 'email' ? 'https://www.googleapis.com/auth/userinfo.email' : scope)),
      })),
      granted_at: '2026-12-19T12:00:00.000Z',
    }),
    { mode: 0o600 },
  );
  const database = centralDatabaseFile(runtime.state_root);
  await mkdir(path.dirname(database), { recursive: true });
  const central = new Database(database);
  try {
    central.exec('CREATE TABLE gws_ea_profile (singleton INTEGER PRIMARY KEY, assistant_first_name TEXT)');
    central.prepare('INSERT INTO gws_ea_profile VALUES (1, ?)').run(options.name ?? 'Juno');
  } finally {
    central.close();
  }
}

let port = 41_000;

/** Creates one assistant, as far as everything about alerts can tell. */
export async function createdAssistant(paths: ControlPlanePaths, options: AssistantOptions = {}): Promise<string> {
  const id = randomUUID();
  port += 2;
  await reserveInstance(paths, {
    instance_id: id,
    release_track: 'dogfood',
    source_remote: 'https://example.com/repo.git',
    deployed_commit: 'a'.repeat(40),
    allocated_ports: { onecli_app: port, onecli_gateway: port + 1 },
    exclusive_resource_claims: {
      ...deriveGcpClaims(id),
      gcp_account: 'operator@example.com',
      workspace_email: options.workspaceEmail ?? `a${port}@example.com`,
      onecli_project: `gws-ea-${id.replaceAll('-', '')}`,
    },
  });
  await withInstanceOperation(paths, id, (operation) => finishCreating(paths, operation, options));
  return id;
}
