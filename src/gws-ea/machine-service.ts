/** A service gws-ea runs once for the whole machine, outside every assistant: where it lives, starting and stopping it. */
import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { isErrno } from '../community-portal/errors.js';
import type { ControlPlanePaths } from './paths.js';
import { buildToolEnvironment, type SanitizedCommandOutcomeRunner } from './process.js';
import { readOwnerOnlyFile, removePrivateFile, writePrivateTextFile } from './secrets.js';
import { GwsEaError } from './types.js';

export interface MachineService {
  readonly manager: 'launchd' | 'systemd-user' | 'systemd-system';
  readonly definitionFile: string;
  /** Holds a digest of the configuration root, so two installs on one machine never share a service. */
  readonly label: string;
  readonly homeDirectory: string;
}

/** What to call the service when it fails, and the prefix of its error codes. */
export interface MachineServiceName {
  readonly title: string;
  readonly code: string;
}

export interface MachineServiceControl {
  readonly name: MachineServiceName;
  readonly service: MachineService;
  /** Set when a timer starts it. */
  readonly timerFile?: string;
  readonly workingDirectory: string;
  readonly run: SanitizedCommandOutcomeRunner;
}

const LAUNCHD_ABSENT = 113;
const UNLOAD_POLLS = 50;
const UNLOAD_POLL_MS = 100;

/** Throws off macOS and Linux. `kind` becomes part of the label. */
export function machineService(paths: ControlPlanePaths, kind: string, homeDirectory: string): MachineService {
  const uid = process.getuid?.();
  if (uid === undefined || !['darwin', 'linux'].includes(process.platform))
    throw new GwsEaError('unsupported_platform', 'A machine-wide service needs macOS or Linux.');
  const label = `com.gws-ea.${kind}.${createHash('sha256').update(paths.configRoot).digest('hex').slice(0, 16)}`;
  const manager = process.platform === 'darwin' ? 'launchd' : uid === 0 ? 'systemd-system' : 'systemd-user';
  const definitionFile =
    manager === 'launchd'
      ? path.join(homeDirectory, 'Library', 'LaunchAgents', `${label}.plist`)
      : manager === 'systemd-system'
        ? `/etc/systemd/system/${label}.service`
        : path.join(homeDirectory, '.config', 'systemd', 'user', `${label}.service`);
  return { manager, definitionFile, label, homeDirectory };
}

/** Undefined when there is none. */
export function readServiceDefinition(file: string): Promise<string | undefined> {
  return readOwnerOnlyFile(file).catch((cause: unknown) => {
    if (isErrno(cause, 'ENOENT')) return undefined;
    throw cause;
  });
}

export interface ServiceDefinitionFile {
  readonly file: string;
  readonly definition: string;
}

export async function writeServiceDefinition(file: string, definition: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await writePrivateTextFile(file, definition);
}

function uidOf({ name }: MachineServiceControl): number {
  const uid = process.getuid?.();
  if (uid === undefined)
    throw new GwsEaError(`${name.code}_unavailable`, `Cannot identify the user of the ${name.title}.`);
  return uid;
}

function invoke(
  { service, workingDirectory, run }: MachineServiceControl,
  command: string,
  args: readonly string[],
): ReturnType<SanitizedCommandOutcomeRunner> {
  const runtimeDirectory = process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.()}`;
  return run({
    command,
    args,
    cwd: workingDirectory,
    env: buildToolEnvironment(
      { HOME: service.homeDirectory, PATH: '/usr/local/bin:/usr/bin:/bin' },
      service.manager === 'systemd-user'
        ? {
            XDG_RUNTIME_DIR: runtimeDirectory,
            DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS || `unix:path=${runtimeDirectory}/bus`,
          }
        : {},
    ),
    timeoutMs: 10_000,
    outputLimitBytes: 4096,
  });
}

function systemctl(control: MachineServiceControl, args: readonly string[]): ReturnType<SanitizedCommandOutcomeRunner> {
  return invoke(control, 'systemctl', [...(control.service.manager === 'systemd-user' ? ['--user'] : []), ...args]);
}

const serviceUnit = ({ service }: MachineServiceControl): string => `${service.label}.service`;

/** Unloads a launchd job. A run under way takes a moment to end, so its absence is what counts, not bootout's answer. */
async function unload(control: MachineServiceControl, target: string): Promise<boolean> {
  await invoke(control, 'launchctl', ['bootout', target]);
  for (let poll = 0; poll < UNLOAD_POLLS; poll += 1) {
    if ((await invoke(control, 'launchctl', ['print', target])).exitCode === LAUNCHD_ABSENT) return true;
    await delay(UNLOAD_POLL_MS);
  }
  return false;
}

/** Starts it unless it already runs. `replacing` takes effect now, whether or not it runs. */
export async function startMachineService(
  control: MachineServiceControl,
  replacing: readonly ServiceDefinitionFile[] = [],
): Promise<void> {
  const { name, service } = control;
  const failed = new GwsEaError(`${name.code}_failed`, `The ${name.title} could not start.`);
  if (service.manager === 'launchd') {
    const domain = `gui/${uidOf(control)}`;
    const target = `${domain}/${service.label}`;
    let running = (await invoke(control, 'launchctl', ['print', target])).exitCode === 0;
    if (running && replacing.length > 0) {
      if (!(await unload(control, target))) throw failed;
      running = false;
    }
    // Only once the old one has gone: the file on disk is how the next run knows whether it did.
    for (const { file, definition } of replacing) await writeServiceDefinition(file, definition);
    if (!running && (await invoke(control, 'launchctl', ['bootstrap', domain, service.definitionFile])).exitCode !== 0)
      throw failed;
    return;
  }
  for (const { file, definition } of replacing) await writeServiceDefinition(file, definition);
  const unit = control.timerFile === undefined ? serviceUnit(control) : path.basename(control.timerFile);
  if (
    (await systemctl(control, ['daemon-reload'])).exitCode !== 0 ||
    (await systemctl(control, ['enable', '--now', unit])).exitCode !== 0
  )
    throw failed;
}

/** Leaves its definition in place: it is proven stopped before anything is removed. */
async function stop(control: MachineServiceControl): Promise<void> {
  const { name, service } = control;
  const unproven = new GwsEaError(
    `${name.code}_unavailable`,
    `The ${name.title} could not be stopped and verified stopped.`,
  );
  if (service.manager === 'launchd') {
    const target = `gui/${uidOf(control)}/${service.label}`;
    const { exitCode } = await invoke(control, 'launchctl', ['print', target]);
    if (exitCode === LAUNCHD_ABSENT) return;
    if (exitCode !== 0 || !(await unload(control, target))) throw unproven;
    return;
  }
  // A timer first, so it cannot start again the run that is stopped next.
  const units = [...(control.timerFile === undefined ? [] : [path.basename(control.timerFile)]), serviceUnit(control)];
  for (const unit of units) {
    const stopped = await systemctl(control, ['disable', '--now', unit]);
    const observed = await systemctl(control, ['show', unit, '--property=LoadState', '--property=ActiveState']);
    if (
      observed.exitCode !== 0 ||
      !/^ActiveState=(?:inactive|failed)$/mu.test(observed.stdout) ||
      (stopped.exitCode !== 0 && !/^LoadState=not-found$/mu.test(observed.stdout))
    )
      throw unproven;
  }
}

export async function removeMachineService(control: MachineServiceControl): Promise<void> {
  await stop(control);
  if (control.timerFile !== undefined) await removePrivateFile(control.timerFile);
  await removePrivateFile(control.service.definitionFile);
  if (control.service.manager !== 'launchd' && (await systemctl(control, ['daemon-reload'])).exitCode !== 0)
    throw new GwsEaError(
      `${control.name.code}_unavailable`,
      `The definition of the ${control.name.title} was removed but systemd could not reload.`,
    );
}
