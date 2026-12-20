/** Creating the operator's alerts space, as the assistant they chose. */
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { isErrno } from '../../community-portal/errors.js';
import type { GoogleGrant } from '../../modules/gws-ea-google/grant.js';
import { GoogleApiError, googleJson, type GoogleClientOptions } from '../../modules/gws-ea-inbox/gmail-api.js';
import { withAssistantLock } from '../assistant-lock.js';
import { OPERATOR_EMAIL_FLAG, operatorChoiceEffect, operatorEmailProblem } from '../create-input.js';
import { loadCreatedRuntime, readProvisionJournal } from '../journal.js';
import type { ControlPlanePaths } from '../paths.js';
import { loadInstanceRuntimeConfig } from '../service.js';
import { GwsEaError } from '../types.js';
import { isRecord } from '../validation.js';
import { alertsChat, alertsFailure, CHAT } from './chat.js';
import {
  chooseOperatorAssistant,
  readAlertsChoice,
  recordAlertsFailure,
  recordAlertsReady,
  type AlertsChoice,
  type PendingAlerts,
} from './config.js';
import { OPERATOR_SPACE_DESCRIPTION } from './marker.js';

const DISPLAY_NAME = 'Assistant alerts';
const MAX_NAMES = 20;
const OPERATOR_SPACE_CONTRACT = 'gws-ea-operator-space-1';

type RecordEffect = (changed: true | null) => void;

type OperatorSpaceCompatibility = 'compatible' | 'unsupported' | 'unknown';

/** Whether a release's host ignores the alerts space; one that does not would take it as an ordinary chat. */
export async function operatorSpaceCompatibility(checkout: string): Promise<OperatorSpaceCompatibility> {
  try {
    const marker: unknown = JSON.parse(
      await readFile(path.join(checkout, 'src/gws-ea/alerts-compatibility.json'), 'utf8'),
    );
    if (!isRecord(marker) || marker.schemaVersion !== 1 || typeof marker.contract !== 'string') return 'unknown';
    return marker.contract === OPERATOR_SPACE_CONTRACT ? 'compatible' : 'unsupported';
  } catch (cause) {
    if (isErrno(cause, 'ENOENT') || isErrno(cause, 'ENOTDIR')) return 'unsupported';
    if (cause instanceof SyntaxError) return 'unknown';
    throw cause;
  }
}

function domainOf(address: string): string {
  return address.slice(address.lastIndexOf('@') + 1).toLowerCase();
}

/** A name Google says is taken is numbered; the repeated request ID returns a space already made for this choice. */
async function createSpace(
  client: GoogleClientOptions,
  grant: GoogleGrant,
  operator: string,
  requestId: string,
): Promise<string> {
  for (let number = 1; ; number += 1) {
    try {
      const space = await googleJson(client, `${CHAT}/spaces:setup`, {
        method: 'POST',
        body: {
          space: {
            spaceType: 'SPACE',
            displayName: number === 1 ? DISPLAY_NAME : `${DISPLAY_NAME} ${number}`,
            spaceDetails: { description: OPERATOR_SPACE_DESCRIPTION },
            ...(domainOf(operator) === domainOf(grant.account) ? {} : { externalUserAllowed: true }),
          },
          requestId,
          memberships: [{ member: { name: `users/${operator}`, type: 'HUMAN' } }],
        },
      });
      if (!isRecord(space) || typeof space.name !== 'string' || !/^spaces\/[^/]+$/u.test(space.name))
        throw new GoogleApiError(502, 'Google Chat created a space without naming it');
      return space.name;
    } catch (error) {
      if (!(error instanceof GoogleApiError) || error.status !== 409 || number === MAX_NAMES) throw error;
    }
  }
}

async function operatorUserId(client: GoogleClientOptions, grant: GoogleGrant, space: string): Promise<string> {
  // The operator is listed as invited until they open the space.
  const listed = await googleJson(client, `${CHAT}/${space}/members?showInvited=true&pageSize=100`);
  const memberships: unknown[] = isRecord(listed) && Array.isArray(listed.memberships) ? listed.memberships : [];
  const people = memberships.flatMap((membership) => {
    const member = isRecord(membership) && isRecord(membership.member) ? membership.member : undefined;
    return isRecord(membership) &&
      (membership.state === 'JOINED' || membership.state === 'INVITED') &&
      member?.type === 'HUMAN' &&
      typeof member.name === 'string' &&
      /^users\/\d+$/u.test(member.name) &&
      member.name !== `users/${grant.sub}`
      ? [member.name]
      : [];
  });
  const [operator, ...others] = people;
  if (operator === undefined || others.length > 0)
    throw new GwsEaError(
      'operator_not_found',
      'Google Chat does not list you as the one other person in the alerts space.',
    );
  return operator;
}

async function setUpSpace(
  paths: ControlPlanePaths,
  attempt: PendingAlerts,
  recordEffect: RecordEffect | undefined,
): Promise<{ readonly space: string; readonly operatorUserId: string }> {
  const runtime = await loadInstanceRuntimeConfig(paths.runtimeFile(attempt.instance_id));
  const compatibility = await operatorSpaceCompatibility(runtime.checkout_root);
  if (compatibility !== 'compatible')
    throw new GwsEaError(
      `release_${compatibility}`,
      "This assistant's release cannot keep an alerts space apart from its chats. Update it, and setup finishes by itself.",
    );
  const operator = await assistantPrincipalAddress(paths, attempt.instance_id);
  const { client, grant } = await alertsChat(runtime);
  const space = await createSpace(client, grant, operator, attempt.request_id);
  recordEffect?.(true);
  return { space, operatorUserId: await operatorUserId(client, grant, space) };
}

/**
 * Finishes the setup this assistant was chosen for, if one is pending. What
 * stops it is kept with the choice rather than thrown, so an assistant's own
 * lifecycle never fails for it. Call it while holding that assistant's lock.
 */
export async function finishAlertsSetup(
  paths: ControlPlanePaths,
  instanceId: string,
  recordEffect?: RecordEffect,
): Promise<AlertsChoice> {
  const choice = await readAlertsChoice(paths);
  if (choice.state !== 'pending' || choice.instance_id !== instanceId) return choice;
  let created: Awaited<ReturnType<typeof setUpSpace>>;
  try {
    created = await setUpSpace(paths, choice, recordEffect);
    // eslint-disable-next-line no-catch-all/no-catch-all -- Every failure is recorded as why alerts wait; the same request ID retries it.
  } catch (error) {
    const failure = alertsFailure(error, {
      code: 'setup_failed',
      message: 'The alerts space could not be set up.',
    });
    // A request cut short may still have created the space.
    if (failure.code === 'google_unavailable') recordEffect?.(null);
    return (await recordAlertsFailure(paths, choice, failure)).choice;
  }
  return (await recordAlertsReady(paths, choice, created)).choice;
}

/** The principal's Google Chat address, fixed when the assistant was created. */
async function assistantPrincipalAddress(paths: ControlPlanePaths, instanceId: string): Promise<string> {
  const address = (await readProvisionJournal(paths, instanceId)).decisions.principal_chat_email;
  if (address === undefined)
    throw new GwsEaError(
      'principal_address_missing',
      "This assistant has no recorded address for its principal's chat.",
    );
  return address;
}

/** Undefined when the operator declined, which leaves the choice as it was. */
export async function setOperatorAssistant(
  paths: ControlPlanePaths,
  instanceId: string,
  operator: {
    readonly email?: string;
    /** Absent when no person can be asked. */
    readonly confirm?: (principalAddress: string) => Promise<boolean>;
  },
  recordEffect?: RecordEffect,
): Promise<AlertsChoice | undefined> {
  await loadCreatedRuntime(paths, instanceId);
  const principalAddress = await assistantPrincipalAddress(paths, instanceId);
  const flag = `--${OPERATOR_EMAIL_FLAG}`;
  if (operator.email !== undefined) {
    const problem = operatorEmailProblem(operator.email, principalAddress);
    if (problem) throw new GwsEaError('invalid_arguments', `${flag}: ${problem}`, { details: { flag } });
  } else {
    const current = await readAlertsChoice(paths);
    if (current.state === 'off' || current.instance_id !== instanceId) {
      if (!operator.confirm)
        throw new GwsEaError(
          'input_required',
          `${operatorChoiceEffect(principalAddress)} If that is you, pass ${flag} with your address.`,
          { details: { flag } },
        );
      if (!(await operator.confirm(principalAddress))) return undefined;
    }
  }
  return withAssistantLock(paths, instanceId, async () => {
    if ((await chooseOperatorAssistant(paths, instanceId)).changed) recordEffect?.(true);
    return finishAlertsSetup(paths, instanceId, recordEffect);
  });
}
