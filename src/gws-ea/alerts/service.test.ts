import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { machineService } from '../machine-service.js';
import { resolveControlPlanePaths, type ControlPlanePaths } from '../paths.js';
import type { SanitizedCommand, SanitizedCommandOutcomeRunner } from '../process.js';
import { chooseOperatorAssistant, recordAlertsReady, turnAlertsOff } from './config.js';
import { refreshAlertsJob } from './service.js';

// A job that will not stop is asked again for seconds.
vi.mock('node:timers/promises', () => ({ setTimeout: async () => undefined }));

const ID = '11111111-1111-4111-8111-111111111111';
const TOOL = '/opt/gws-ea checkout';

/** A service manager that holds at most the alerts job, as launchd or systemd would. */
class Manager {
  loaded = false;
  refusesToStart = false;
  refusesToStop = false;
  /** How often launchd still lists the job after it was told to unload it. */
  unloading = 0;
  private stopping = false;
  /** Whether a systemd timer's check is under way. */
  checking = false;
  readonly commands: string[][] = [];

  readonly run: SanitizedCommandOutcomeRunner = async ({ command, args }: SanitizedCommand) => {
    const words = args.filter((argument) => argument !== '--user');
    this.commands.push([command, ...words]);
    const [verb] = words;
    if (command === 'launchctl') {
      if (verb === 'print') {
        if (this.stopping && this.unloading-- <= 0) this.loaded = this.stopping = false;
        return this.answer(this.loaded ? 0 : 113);
      }
      if (verb === 'bootout') {
        this.stopping = !this.refusesToStop;
        // Its answer when a run under way has not ended yet.
        return this.answer(this.unloading > 0 ? 36 : 0);
      }
      if (verb === 'bootstrap') {
        if (this.refusesToStart) return this.answer(5);
        this.loaded = true;
      }
      return this.answer(0);
    }
    if (verb === 'enable') {
      if (this.refusesToStart) return this.answer(1);
      this.loaded = true;
    }
    const timer = words.some((word) => word.endsWith('.timer'));
    if (verb === 'disable') {
      if (timer) this.loaded = false;
      else this.checking = false;
    }
    const active = timer ? this.loaded : this.checking;
    return this.answer(0, verb === 'show' ? `LoadState=loaded\nActiveState=${active ? 'active' : 'inactive'}\n` : '');
  };

  private answer(exitCode: number, stdout = '') {
    return { exitCode, stdout, stderr: '' };
  }

  starts(): number {
    return this.commands.filter(([, verb]) => verb === 'bootstrap' || verb === 'enable').length;
  }
}

let root: string;
let paths: ControlPlanePaths;
let manager: Manager;

beforeEach(async () => {
  root = await mkdtemp(path.join('/tmp', 'gws-ea-job-'));
  paths = resolveControlPlanePaths({ configRoot: path.join(root, 'config'), stateRoot: path.join(root, 'state') });
  await mkdir(paths.configRoot, { recursive: true, mode: 0o700 });
  manager = new Manager();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

const refresh = (toolRoot = TOOL): Promise<void> =>
  refreshAlertsJob(paths, { run: manager.run, homeDirectory: root, toolRoot });

async function turnOn(): Promise<void> {
  const { choice } = await chooseOperatorAssistant(paths, ID);
  if (choice.state !== 'pending') throw new Error('Choosing an assistant starts its setup');
  await recordAlertsReady(paths, choice, { space: 'spaces/ALERTS1', operatorUserId: 'users/5001' });
}

const definition = (): string => machineService(paths, 'alerts', root).definitionFile;
const exists = (file: string): Promise<boolean> =>
  stat(file).then(
    () => true,
    () => false,
  );

// As root the Linux job belongs to the system, so these would write to the machine's own /etc/systemd.
const PLATFORMS = process.getuid?.() === 0 ? (['darwin'] as const) : (['darwin', 'linux'] as const);

describe.each(PLATFORMS)('the alerts job on %s', (platform) => {
  beforeEach(() => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);
  });

  it('runs a check every five minutes from the operator’s checkout, with Node where this command found it', async () => {
    vi.stubEnv('PATH', `relative/bin:/opt/homebrew/bin:${path.dirname(process.execPath)}`);
    await turnOn();
    await refresh();
    const unit = await readFile(definition(), 'utf8');
    expect(unit).toContain(`${path.dirname(process.execPath)}:/opt/homebrew/bin`);
    expect(unit).not.toContain('relative/bin');
    if (platform === 'darwin') {
      expect(unit).toContain(`<string>${TOOL}/bin/gws-ea</string>`);
      expect(unit).toContain('<key>StartInterval</key>\n    <integer>300</integer>');
      expect(unit).not.toContain('KeepAlive');
    } else {
      expect(unit).toContain(`ExecStart="${TOOL}/bin/gws-ea" alerts run`);
      expect(unit).toContain('Type=oneshot');
      const timer = definition().replace(/\.service$/u, '.timer');
      expect(await readFile(timer, 'utf8')).toContain('OnUnitInactiveSec=300');
      expect(manager.commands).toContainEqual(['systemctl', 'enable', '--now', path.basename(timer)]);
    }
    expect(manager.loaded).toBe(true);
  });

  it('is set up only while alerts have a space to go to', async () => {
    await refresh();
    await chooseOperatorAssistant(paths, ID);
    await refresh();
    expect(manager.commands).toEqual([]);
    await turnOn();
    await refresh();
    expect(manager.loaded).toBe(true);
    await turnAlertsOff(paths);
    manager.checking = true;
    await refresh();
    expect(manager.loaded).toBe(false);
    if (platform === 'linux') expect(manager.checking).toBe(false);
    expect(await exists(definition())).toBe(false);
    expect(await exists(definition().replace(/\.service$/u, '.timer'))).toBe(false);
  });

  it('follows the checkout when it moves, and starts again a job that was not loaded', async () => {
    await turnOn();
    await refresh();
    await refresh('/opt/moved');
    expect(await readFile(definition(), 'utf8')).toContain('/opt/moved/bin/gws-ea');
    expect(manager.loaded).toBe(true);
    manager.loaded = false;
    await refresh('/opt/moved');
    expect(manager.loaded).toBe(true);
  });

  it('says so when the job cannot start', async () => {
    await turnOn();
    manager.refusesToStart = true;
    await expect(refresh()).rejects.toMatchObject({ code: 'alerts_job_failed' });
  });
});

it('tries again to replace a launchd job that would not stop', async () => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
  await turnOn();
  await refresh();
  manager.refusesToStop = true;
  await expect(refresh('/opt/moved')).rejects.toMatchObject({ code: 'alerts_job_failed' });
  manager.refusesToStop = false;
  await refresh('/opt/moved');
  expect(manager.starts()).toBe(2);
  expect(await readFile(definition(), 'utf8')).toContain('/opt/moved/bin/gws-ea');
});

it('waits for a check under way to end before removing the launchd job', async () => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
  await turnOn();
  await refresh();
  await turnAlertsOff(paths);
  manager.unloading = 3;
  await refresh();
  expect(manager.loaded).toBe(false);
  expect(await exists(definition())).toBe(false);
});

it('leaves a loaded launchd job alone when nothing about it changed', async () => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
  await turnOn();
  await refresh();
  await refresh();
  expect(manager.starts()).toBe(1);
});
