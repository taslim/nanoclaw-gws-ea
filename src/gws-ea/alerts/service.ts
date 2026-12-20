/** The scheduled job behind the passes. It belongs to the machine, so it reports an assistant that has stopped. */
import os from 'node:os';
import path from 'node:path';

import {
  machineService,
  readServiceDefinition,
  removeMachineService,
  startMachineService,
  writeServiceDefinition,
  type MachineService,
  type MachineServiceControl,
} from '../machine-service.js';
import { CONTROL_PLANE_ROOT, type ControlPlanePaths } from '../paths.js';
import { buildToolEnvironment, runSanitizedCommandOutcome, type SanitizedCommandOutcomeRunner } from '../process.js';
import { withMachineLock } from '../registry.js';
import { renderLaunchdService, renderSystemdSchedule } from '../service-definition.js';
import { readAlertsChoice } from './config.js';
import { alertsFile } from './state.js';
import { PASS_SECONDS } from './thresholds.js';

export interface AlertsJobDependencies {
  readonly run?: SanitizedCommandOutcomeRunner;
  readonly homeDirectory?: string;
  /** The checkout whose `gws-ea` the job runs. */
  readonly toolRoot?: string;
}

interface JobFile {
  readonly file: string;
  readonly definition: string;
}

/** Node may come first on PATH through a version manager's folder for one shell, so the job names its own. */
function jobPath(): string {
  const operators = (buildToolEnvironment().PATH ?? '').split(path.delimiter).filter((entry) => path.isAbsolute(entry));
  return [...new Set([path.dirname(process.execPath), ...operators])].join(path.delimiter);
}

function jobFiles(paths: ControlPlanePaths, service: MachineService, toolRoot: string): JobFile[] {
  const log = alertsFile(paths, 'job.log');
  const input = {
    programArguments: [path.join(toolRoot, 'bin', 'gws-ea'), 'alerts', 'run'],
    workingDirectory: toolRoot,
    environment: {
      HOME: service.homeDirectory,
      PATH: jobPath(),
      GWS_EA_CONFIG_ROOT: paths.configRoot,
      GWS_EA_STATE_ROOT: paths.stateRoot,
    },
    standardOutputPath: log,
    standardErrorPath: log,
  };
  if (service.manager === 'launchd')
    return [
      {
        file: service.definitionFile,
        definition: renderLaunchdService({ ...input, label: service.label, everySeconds: PASS_SECONDS }),
      },
    ];
  const units = renderSystemdSchedule({ ...input, description: 'GWS-EA operator alerts', everySeconds: PASS_SECONDS });
  return [
    { file: service.definitionFile, definition: units.service },
    { file: timerFile(service), definition: units.timer },
  ];
}

const timerFile = (service: MachineService): string => service.definitionFile.replace(/\.service$/u, '.timer');

/** Makes the job match the operator's choice: there and up to date while alerts are on, gone while they are not. */
export async function refreshAlertsJob(
  paths: ControlPlanePaths,
  dependencies: AlertsJobDependencies = {},
): Promise<void> {
  await withMachineLock(paths, async () => {
    const choice = await readAlertsChoice(paths);
    const service = machineService(paths, 'alerts', dependencies.homeDirectory ?? os.homedir());
    const control: MachineServiceControl = {
      name: { title: 'alerts job', code: 'alerts_job' },
      service,
      ...(service.manager === 'launchd' ? {} : { timerFile: timerFile(service) }),
      workingDirectory: paths.configRoot,
      run: dependencies.run ?? runSanitizedCommandOutcome,
    };
    if (choice.state !== 'ready') {
      if ((await readServiceDefinition(service.definitionFile)) !== undefined) await removeMachineService(control);
      return;
    }
    let changed = false;
    for (const { file, definition } of jobFiles(paths, service, dependencies.toolRoot ?? CONTROL_PLANE_ROOT)) {
      if ((await readServiceDefinition(file)) === definition) continue;
      await writeServiceDefinition(file, definition);
      changed = true;
    }
    await startMachineService(control, changed);
  });
}
