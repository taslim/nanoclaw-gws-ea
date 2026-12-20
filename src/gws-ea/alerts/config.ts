/** Which assistant is the operator's own, and the space its alerts go to. One choice per machine, changed only here. */
import { randomUUID } from 'node:crypto';
import path from 'node:path';

import { errorCode, isErrno } from '../../community-portal/errors.js';
import { preparePrivateDirectory, type ControlPlanePaths } from '../paths.js';
import { withMachineLock } from '../registry.js';
import { readOwnerOnlyJson, writePrivateTextFile } from '../secrets.js';
import { GwsEaError } from '../types.js';
import { INSTANCE_ID_PATTERN, isRecord } from '../validation.js';

export interface AlertsSetupFailure {
  readonly code: string;
  readonly message: string;
}

export type AlertsChoice =
  | { readonly state: 'off' }
  | {
      readonly state: 'pending';
      readonly instance_id: string;
      /** Saved before Google is asked, so every later attempt gets the same space back. */
      readonly request_id: string;
      /** Why the last attempt stopped; null before the first one has ended. */
      readonly failure: AlertsSetupFailure | null;
    }
  | {
      readonly state: 'ready';
      readonly instance_id: string;
      /** `spaces/{space}` */
      readonly space: string;
      /** `users/{id}`: how Google Chat names the operator. */
      readonly operator_user_id: string;
    };
export type PendingAlerts = Extract<AlertsChoice, { readonly state: 'pending' }>;

export interface AlertsTransition {
  readonly choice: AlertsChoice;
  readonly changed: boolean;
}

const SCHEMA_VERSION = 1;

function alertsConfigFile(paths: ControlPlanePaths): string {
  return path.join(paths.configRoot, 'alerts', 'config.json');
}

function parseChoice(value: unknown): AlertsChoice | undefined {
  if (!isRecord(value) || value.schema_version !== SCHEMA_VERSION) return undefined;
  if (value.state === 'off') return { state: 'off' };
  const { instance_id, request_id, failure, space, operator_user_id } = value;
  if (typeof instance_id !== 'string' || !INSTANCE_ID_PATTERN.test(instance_id)) return undefined;
  if (value.state === 'pending') {
    if (typeof request_id !== 'string' || !request_id) return undefined;
    if (failure === null) return { state: 'pending', instance_id, request_id, failure };
    if (!isRecord(failure) || typeof failure.code !== 'string' || typeof failure.message !== 'string') return undefined;
    return { state: 'pending', instance_id, request_id, failure: { code: failure.code, message: failure.message } };
  }
  if (
    value.state !== 'ready' ||
    typeof space !== 'string' ||
    !/^spaces\/[^/]+$/u.test(space) ||
    typeof operator_user_id !== 'string' ||
    !/^users\/\d+$/u.test(operator_user_id)
  )
    return undefined;
  return { state: 'ready', instance_id, space, operator_user_id };
}

/** Throws a `GwsEaError` when the saved choice cannot be read. */
export async function readAlertsChoice(paths: ControlPlanePaths): Promise<AlertsChoice> {
  const file = alertsConfigFile(paths);
  let stored: unknown;
  try {
    stored = await readOwnerOnlyJson(file, 'The alerts settings', 'invalid_alerts_config');
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return { state: 'off' };
    if (error instanceof GwsEaError) throw error;
    throw new GwsEaError('invalid_alerts_config', `The alerts settings cannot be read (${errorCode(error)}): ${file}`, {
      cause: error,
    });
  }
  const choice = parseChoice(stored);
  if (!choice)
    throw new GwsEaError(
      'invalid_alerts_config',
      `The alerts settings cannot be read. Delete ${file}, then turn alerts on again with gws-ea alerts set --id <instance_id>.`,
    );
  return choice;
}

/** The operator's own assistant, from the moment it is chosen; undefined while alerts are off. */
export async function chosenAssistantId(paths: ControlPlanePaths): Promise<string | undefined> {
  const choice = await readAlertsChoice(paths);
  return choice.state === 'off' ? undefined : choice.instance_id;
}

/** Applies one transition; `next` returns the current choice itself to leave it as it is. */
async function change(
  paths: ControlPlanePaths,
  next: (current: AlertsChoice) => AlertsChoice,
): Promise<AlertsTransition> {
  return withMachineLock(paths, async () => {
    const current = await readAlertsChoice(paths);
    const choice = next(current);
    if (choice === current) return { choice, changed: false };
    const file = alertsConfigFile(paths);
    await preparePrivateDirectory(path.dirname(file));
    await writePrivateTextFile(file, `${JSON.stringify({ schema_version: SCHEMA_VERSION, ...choice })}\n`);
    return { choice, changed: true };
  });
}

/** Choosing the assistant already chosen keeps its space, or the setup under way. */
export function chooseOperatorAssistant(paths: ControlPlanePaths, instanceId: string): Promise<AlertsTransition> {
  return change(paths, (current) =>
    current.state !== 'off' && current.instance_id === instanceId
      ? current
      : { state: 'pending', instance_id: instanceId, request_id: randomUUID(), failure: null },
  );
}

/** An attempt that outlived its choice changes nothing. */
function settle(paths: ControlPlanePaths, attempt: PendingAlerts, settled: AlertsChoice): Promise<AlertsTransition> {
  return change(paths, (current) =>
    current.state === 'pending' && current.request_id === attempt.request_id ? settled : current,
  );
}

export function recordAlertsReady(
  paths: ControlPlanePaths,
  attempt: PendingAlerts,
  created: { readonly space: string; readonly operatorUserId: string },
): Promise<AlertsTransition> {
  return settle(paths, attempt, {
    state: 'ready',
    instance_id: attempt.instance_id,
    space: created.space,
    operator_user_id: created.operatorUserId,
  });
}

export function recordAlertsFailure(
  paths: ControlPlanePaths,
  attempt: PendingAlerts,
  failure: AlertsSetupFailure,
): Promise<AlertsTransition> {
  return settle(paths, attempt, { ...attempt, failure });
}

/** With `instanceId`, only when that assistant is the one chosen. */
export function turnAlertsOff(paths: ControlPlanePaths, instanceId?: string): Promise<AlertsTransition> {
  return change(paths, (current) =>
    current.state === 'off' || (instanceId !== undefined && current.instance_id !== instanceId)
      ? current
      : { state: 'off' },
  );
}
