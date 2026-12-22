import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runCli, type CliRuntime } from '../cli.js';
import { parseInvocation } from '../command-parser.js';
import { provisionInstalledConnectors } from '../connector-provisioning.js';
import type { CreateSetupAnswers } from '../create-input.js';
import { withInstanceOperation } from '../journal.js';
import { resolveControlPlanePaths, type ControlPlanePaths } from '../paths.js';
import { provisionAssistantResources } from '../provision.js';
import {
  createdAssistant,
  deployMarker,
  FakeGoogle,
  finishCreating,
  OPERATOR,
  OPERATOR_USER,
} from '../testing/alerts-fixture.js';
import { expectResultContract } from '../testing/result-contract.js';
import { readAlertsChoice, type AlertsChoice } from './config.js';
import { OPERATOR_SPACE_DESCRIPTION } from './marker.js';
import { operatorSpaceCompatibility } from './space.js';
import { PASS_DEADLINE_MS } from './thresholds.js';
import { alertsNextActions } from './view.js';
import { GwsEaError } from '../types.js';

const roots: string[] = [];
let google: FakeGoogle;
let paths: ControlPlanePaths;

beforeEach(async () => {
  google = new FakeGoogle();
  vi.stubGlobal('fetch', google.fetch);
  jobRefreshes = [];
  jobFailure = undefined;
  const root = await mkdtemp(path.join('/tmp', 'gws-ea-alerts-'));
  roots.push(root);
  paths = resolveControlPlanePaths({ configRoot: path.join(root, 'config'), stateRoot: path.join(root, 'state') });
  await mkdir(paths.configRoot, { recursive: true, mode: 0o700 });
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

interface Result {
  readonly outcome: string;
  readonly changed: boolean | null;
  readonly data: Record<string, unknown> | null;
  readonly error: { readonly code: string; readonly message: string } | null;
  readonly next_actions: readonly unknown[];
}

/** What the scheduled job was told to match, each time. */
let jobRefreshes: AlertsChoice['state'][];
let jobFailure: Error | undefined;

async function refreshAlertsJob(): Promise<void> {
  jobRefreshes.push((await readAlertsChoice(paths)).state);
  if (jobFailure) throw jobFailure;
}

async function alerts(...args: readonly string[]): Promise<Result & { readonly exitCode: number }> {
  const out: string[] = [];
  const exitCode = await runCli(['alerts', ...args, '--json'], {
    paths,
    stdout: (line) => out.push(line),
    stderr: () => undefined,
    refreshAlertsJob,
  });
  const result = JSON.parse(out.join('\n')) as Result;
  expectResultContract(args[0]?.startsWith('-') === false ? `alerts ${args[0]}` : 'alerts', result);
  return { ...result, exitCode };
}

const choose = (id: string, email = OPERATOR) => alerts('set', '--id', id, '--operator-email', email);

const finishSetup = { argv: ['gws-ea', 'alerts', 'set', '--id', expect.any(String)], kind: 'command' };

let port = 46_000;

describe('creating the alerts space', () => {
  it('creates one marked space with the operator in it, and saves where it is and who they are', async () => {
    const id = await createdAssistant(paths);

    const result = await choose(id);

    expect(result).toMatchObject({
      exitCode: 0,
      outcome: 'succeeded',
      changed: true,
      data: { state: 'ready', instance_id: id, assistant: 'Juno', space: 'spaces/ALERTS1' },
      next_actions: [],
    });
    expect(google.setups).toEqual([
      {
        requestId: expect.any(String),
        space: {
          spaceType: 'SPACE',
          displayName: 'Assistant alerts',
          spaceDetails: { description: OPERATOR_SPACE_DESCRIPTION },
        },
        memberships: [{ member: { name: `users/${OPERATOR}`, type: 'HUMAN' } }],
      },
    ]);
    expect(await readAlertsChoice(paths)).toEqual({
      state: 'ready',
      instance_id: id,
      space: 'spaces/ALERTS1',
      operator_user_id: OPERATOR_USER,
      ready_at: expect.any(String),
    });
  });

  it('allows external members only for an operator outside the assistant’s domain', async () => {
    const id = await createdAssistant(paths, { principal: 'morgan@example.net' });

    expect((await choose(id, 'morgan@example.net')).data).toMatchObject({ state: 'ready' });

    expect(google.setups.map(({ space }) => space.externalUserAllowed)).toEqual([true]);
  });

  it('takes a numbered name when the plain one is in use', async () => {
    google.takenNames.add('Assistant alerts').add('Assistant alerts 2');
    const id = await createdAssistant(paths);

    expect((await choose(id)).data).toMatchObject({ state: 'ready', space: 'spaces/ALERTS1' });

    expect(google.setups.at(-1)?.space.displayName).toBe('Assistant alerts 3');
  });

  it('gets the same space back when setup stopped after Google created it', async () => {
    const id = await createdAssistant(paths);
    google.membersUnavailable = true;

    expect(await choose(id)).toMatchObject({
      exitCode: 10,
      outcome: 'paused',
      changed: true,
      data: { state: 'pending', instance_id: id, reason: 'google_refused' },
      next_actions: [finishSetup],
    });

    google.membersUnavailable = false;
    // The choice is already made, so finishing it asks for nothing.
    expect(await alerts('set', '--id', id)).toMatchObject({
      outcome: 'succeeded',
      data: { state: 'ready', space: 'spaces/ALERTS1' },
    });
    expect([...google.spaces.values()]).toEqual(['spaces/ALERTS1']);
  });

  it('makes no Google call for a release that would treat the space as a chat, and finishes once updated', async () => {
    const id = await createdAssistant(paths, { knowsMarker: false });

    expect(await choose(id)).toMatchObject({
      outcome: 'paused',
      data: { state: 'pending', reason: 'release_unsupported' },
      next_actions: [{ kind: 'command', argv: ['gws-ea', 'update', '--id', id] }],
    });
    expect(google.calls).toBe(0);

    await deployMarker(paths.checkoutRoot(id));
    const provisioned = await withInstanceOperation(paths, id, (operation) =>
      provisionInstalledConnectors(operation, {}),
    );

    expect(provisioned).toEqual({ pending: [], next_actions: [] });
    expect(await readAlertsChoice(paths)).toMatchObject({ state: 'ready', instance_id: id, space: 'spaces/ALERTS1' });
  });

  it('is supported by the release this checkout deploys', async () => {
    expect(await operatorSpaceCompatibility(process.cwd())).toBe('compatible');
  });
});

describe('choosing the operator’s own assistant', () => {
  it.each([
    ['missing', [], 'input_required', 1],
    ['someone else’s', ['--operator-email', 'remy@example.com'], 'invalid_arguments', 2],
  ])('leaves the choice as it was when the address is %s', async (_case, flags, code, exitCode) => {
    const chosen = await createdAssistant(paths);
    await choose(chosen);
    const before = await readAlertsChoice(paths);
    const other = await createdAssistant(paths);
    const calls = google.calls;

    const result = await alerts('set', '--id', other, ...flags);

    expect(result).toMatchObject({ exitCode, outcome: 'failed', changed: false, error: { code } });
    expect(result.error?.message).toContain(OPERATOR);
    expect(await readAlertsChoice(paths)).toEqual(before);
    expect(google.calls).toBe(calls);
  });

  it.each([
    [true, 'ready'],
    [false, 'off'],
  ])('shows the person asked whose address it is, and a %s answer leaves alerts %s', async (confirmed, state) => {
    const id = await createdAssistant(paths);
    const asked: string[] = [];

    const exitCode = await runCli(['alerts', 'set', '--id', id], {
      paths,
      stdout: () => undefined,
      stderr: () => undefined,
      confirmOperatorAssistant: async (address) => {
        asked.push(address);
        return confirmed;
      },
    });

    expect(exitCode).toBe(0);
    expect(asked).toEqual([OPERATOR]);
    expect(await readAlertsChoice(paths)).toMatchObject({ state });
  });

  it('changes nothing when the same assistant is chosen again', async () => {
    const id = await createdAssistant(paths);
    await choose(id);
    const before = await readAlertsChoice(paths);
    const calls = google.calls;

    expect(await choose(id)).toMatchObject({ outcome: 'succeeded', changed: false, data: { state: 'ready' } });

    expect(await readAlertsChoice(paths)).toEqual(before);
    expect(google.calls).toBe(calls);
  });

  it('creates a new space under another assistant chosen instead', async () => {
    await choose(await createdAssistant(paths));
    const other = await createdAssistant(paths, { name: 'Remy' });

    expect(await choose(other)).toMatchObject({
      changed: true,
      data: { state: 'ready', instance_id: other, assistant: 'Remy', space: 'spaces/ALERTS2' },
    });
  });
});

describe('showing alerts and turning them off', () => {
  it('names the command that turns alerts on while they are off', async () => {
    const out: string[] = [];
    expect(await runCli(['alerts'], { paths, stdout: (line) => out.push(line), stderr: () => undefined })).toBe(0);

    expect(out.join('\n')).toContain('Alerts: off');
    expect(out.join('\n')).toContain('gws-ea alerts set --id <instance_id>');
    expect(await alerts()).toMatchObject({ outcome: 'succeeded', changed: false, data: { state: 'off' } });
  });

  it('turns alerts off, and says nothing changed when they already are', async () => {
    await choose(await createdAssistant(paths));

    expect(await alerts('off')).toMatchObject({ outcome: 'succeeded', changed: true, data: { state: 'off' } });
    expect(await alerts('off')).toMatchObject({ outcome: 'succeeded', changed: false, data: { state: 'off' } });
    expect(await readAlertsChoice(paths)).toEqual({ state: 'off' });
  });

  it('refuses settings it cannot read and names the file to delete', async () => {
    const file = path.join(paths.configRoot, 'alerts', 'config.json');
    await mkdir(path.dirname(file), { mode: 0o700 });
    await writeFile(file, JSON.stringify({ schema_version: 1, state: 'ready' }), { mode: 0o600 });

    await expect(readAlertsChoice(paths)).rejects.toMatchObject({ code: 'invalid_alerts_config' });
    expect(await alerts()).toMatchObject({ data: { state: 'unknown', message: expect.stringContaining(file) } });
  });
});

it('takes a common option on either side of an alerts subcommand', () => {
  expect(parseInvocation(['alerts', '--json', 'run']).definition.path).toEqual(['alerts', 'run']);
  expect(parseInvocation(['alerts', '--json']).definition.path).toEqual(['alerts']);
  expect(() => parseInvocation(['alerts', '--json', 'walk'])).toThrow();
});

it('names the way to another space when Google leaves the operator out of the first', () => {
  expect(alertsNextActions('11111111-1111-4111-8111-111111111111', 'operator_not_found')).toEqual([
    { kind: 'command', argv: ['gws-ea', 'alerts', 'off'] },
    { kind: 'command', argv: ['gws-ea', 'alerts', 'set', '--id', '11111111-1111-4111-8111-111111111111'] },
  ]);
});

describe('the scheduled checks', () => {
  it('start once there is a space and stop when alerts are turned off', async () => {
    const id = await createdAssistant(paths);
    await choose(id);
    await alerts();
    await alerts('off');
    expect(jobRefreshes).toEqual(['ready', 'off']);
  });

  it('fail the command that turns alerts on when they cannot be scheduled, leaving it to be repeated', async () => {
    const id = await createdAssistant(paths);
    jobFailure = new GwsEaError('alerts_job_failed', 'The alerts job could not start.');
    expect(await choose(id)).toMatchObject({ exitCode: 1, outcome: 'failed', error: { code: 'alerts_job_failed' } });
    jobFailure = undefined;
    expect(await choose(id)).toMatchObject({ exitCode: 0, data: { state: 'ready' } });
    expect(google.setups).toHaveLength(1);
  });

  it('follow a command that changes an assistant without changing how it ends', async () => {
    const id = await createdAssistant(paths);
    jobFailure = new GwsEaError('alerts_job_failed', 'The alerts job could not start.');
    const said: string[] = [];
    const exitCode = await runCli(['remove', '--id', id, '--yes'], {
      paths,
      stdout: (line) => said.push(line),
      stderr: (line) => said.push(line),
      removeAssistant: async () => ({ removed: ['instance-files'], abandoned: [] }),
      refreshAlertsJob,
    });
    expect(exitCode).toBe(0);
    expect(jobRefreshes).toEqual(['off']);
    expect(said.join('\n')).toContain('The alerts job could not start.');
  });

  it('end with a result a script can read when a check runs out of time', async () => {
    const scheduled = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, after?: number) => {
      if (after !== PASS_DEADLINE_MS) return scheduled(run, after);
      run();
      return undefined;
    }) as typeof setTimeout);
    const exit = vi.spyOn(process, 'exit').mockReturnValue(undefined as never);
    const out: string[] = [];
    await runCli(['alerts', 'run', '--json'], { paths, stdout: (line) => out.push(line), stderr: () => undefined });
    expect(exit).toHaveBeenCalledWith(1);
    const result: unknown = JSON.parse(out[0]);
    expectResultContract('alerts run', result);
    expect(result).toMatchObject({ outcome: 'failed', error: { code: 'check_timed_out' } });
  });

  it('say when nothing is there to check for', async () => {
    expect(await alerts('run')).toMatchObject({ exitCode: 0, outcome: 'succeeded', data: { state: 'idle' } });
  });
});

describe('creating an assistant', () => {
  const answers = (operatorAssistant: boolean): CreateSetupAnswers => ({
    assistantWorkspaceEmail: 'juno@example.com',
    operatorAssistant,
    bootstrapManifest: {
      schema_version: 2,
      node_path: process.execPath,
      home_directory: '/Users/operator',
      platform: process.platform === 'darwin' ? 'macos' : 'linux',
      running_as_root: false,
      docker_endpoint: 'unix:///var/run/docker.sock',
      provider: {
        id: 'claude',
        name: 'Claude credential',
        type: 'claude',
        host_pattern: 'api.claude.example',
        header_name: null,
        value_format: null,
        path_pattern: null,
        param_name: null,
        param_format: null,
      },
      identity: {
        assistant_first_name: 'Juno',
        assistant_last_name: null,
        principal_first_name: 'Morgan',
        principal_last_name: null,
        principal_timezone: 'America/New_York',
        principal_emails: [OPERATOR],
        principal_chat_email: OPERATOR,
      },
    },
  });

  async function create(operatorAssistant: boolean) {
    const out: string[] = [];
    const asked: boolean[] = [];
    port += 2;
    const ports = { onecli_app: port, onecli_gateway: port + 1 };
    const runtime: CliRuntime = {
      paths,
      stdout: (line) => out.push(line),
      stderr: () => undefined,
      collectCreateInputs: async (context) => {
        asked.push(context.askOperatorAssistant);
        return answers(operatorAssistant);
      },
      checkPrerequisites: async () => ({
        platform: process.platform === 'darwin' ? 'macos' : 'linux',
        homeDirectory: '/Users/operator',
        runningAsRoot: false,
        nodePath: process.execPath,
        dockerEndpoint: 'unix:///var/run/docker.sock',
        account: 'operator@example.com',
      }),
      resolveReleaseTarget: async ({ track, source }) => ({
        release: { source_remote: source.remote, release_track: track, deployed_commit: 'b'.repeat(40) },
      }),
      holdLoopbackPorts: async () => ({ ports, release: async () => undefined }),
      advanceProvision: async (operation, options) => {
        await finishCreating(paths, operation);
        return provisionAssistantResources(operation, options.runtime ?? {}, { skip: true });
      },
    };
    const exitCode = await runCli(
      ['create', '--track', 'dogfood', '--source-remote', 'https://example.com/repo.git', '--json'],
      runtime,
    );
    const result = JSON.parse(out.join('\n')) as Result;
    expectResultContract('create', result);
    return { exitCode, result, asked };
  }

  it('finishes with the alerts space when the operator says it is their own', async () => {
    const { exitCode, result } = await create(true);

    expect(exitCode).toBe(0);
    expect(result.outcome).toBe('succeeded');
    expect(await readAlertsChoice(paths)).toMatchObject({
      state: 'ready',
      instance_id: result.data?.instance_id,
      space: 'spaces/ALERTS1',
    });
  });

  it('finishes with alerts off when nobody says it is the operator’s own, and lets the next create ask', async () => {
    const first = await create(false);

    expect(first).toMatchObject({ exitCode: 0, result: { outcome: 'succeeded' }, asked: [true] });
    expect(await readAlertsChoice(paths)).toEqual({ state: 'off' });
    expect(google.calls).toBe(0);
  });

  it('stops asking once an assistant is chosen, even while its space is pending', async () => {
    await choose(await createdAssistant(paths, { knowsMarker: false }));

    expect((await create(false)).asked).toEqual([false]);
  });

  it('succeeds when Google refuses the space, and names the command that finishes it', async () => {
    google.refusal = { status: 403, message: 'Creating spaces is turned off' };

    const { exitCode, result } = await create(true);

    expect(exitCode).toBe(0);
    expect(result).toMatchObject({
      outcome: 'succeeded',
      data: { connector_pending: [{ name: 'alerts', reason: 'google_refused' }] },
    });
    expect(result.next_actions).toContainEqual({
      kind: 'command',
      argv: ['gws-ea', 'alerts', 'set', '--id', result.data?.instance_id],
    });
    expect(await readAlertsChoice(paths)).toMatchObject({ state: 'pending', failure: { code: 'google_refused' } });
  });
});
