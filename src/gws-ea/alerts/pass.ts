/** One check of every assistant on this machine, telling the operator only what changed. */
import path from 'node:path';

import { processLock } from '../../community-portal/process-lock.js';
import { readCatalog } from '../../diagnostics/catalog.js';
import { recordEnd, readRecords } from '../../diagnostics/reader.js';
import { googleJson } from '../../modules/gws-ea-inbox/gmail-api.js';
import { catalogOf, recordDirectory } from '../log-entries.js';
import { preparePrivateDirectory, type ControlPlanePaths } from '../paths.js';
import { readRegistry } from '../registry.js';
import { loadInstanceRuntimeConfig } from '../service.js';
import type { AssistantHealth } from '../status.js';
import { alertsChat, alertsFailure, CHAT } from './chat.js';
import { readAlertsChoice, type AlertsChoice } from './config.js';
import { confirmedReading, healthReading } from './health.js';
import { alertMessage } from './message.js';
import { assistantNames } from './names.js';
import {
  advanceProblems,
  findsNews,
  steadyRun,
  type Announcement,
  type AssistantReading,
  type HealthReading,
} from './problems.js';
import { alertsFile, readAlertsState, writeAlertsState, type AlertsState, type WatchedAssistant } from './state.js';
import { SECOND_LOOK_MS } from './thresholds.js';

export interface AlertsPassDependencies {
  readonly observeHealth: (instanceId: string) => Promise<AssistantHealth>;
  readonly now: () => Date;
  readonly wait: (ms: number) => Promise<void>;
}

export type AlertsPass =
  /** No space to post in yet. */
  | { readonly state: 'idle' }
  /** Another pass is under way. */
  | { readonly state: 'busy' }
  | {
      readonly state: 'completed';
      readonly announced: number;
      /** Assistants whose health or record could not be read this time. */
      readonly unread: readonly string[];
    }
  | { readonly state: 'unposted'; readonly code: string; readonly message: string };

type ReadyAlerts = Extract<AlertsChoice, { readonly state: 'ready' }>;

interface Look {
  readonly reading: AssistantReading;
  readonly watched: WatchedAssistant;
}

async function look(
  paths: ControlPlanePaths,
  instanceId: string,
  before: WatchedAssistant | undefined,
  now: Date,
  { observeHealth }: AlertsPassDependencies,
): Promise<Look> {
  const health = await observeHealth(instanceId);
  const layout = paths.instanceLayout(instanceId);
  const directory = recordDirectory(layout);
  const catalog = await catalogOf(layout);
  const reading = healthReading(health, catalog);
  const position = before?.position ?? recordEnd(directory, now);
  // At first sight only the place to read on from is taken, so a pass that cannot post loses nothing read.
  const { records, next } =
    before === undefined || catalog === undefined
      ? { records: [], next: position }
      : readRecords(directory, catalog, position);
  const running =
    reading.state === 'observed' && health.service.running === true && health.phase.state === 'live'
      ? health.phase.release
      : undefined;
  // A release that keeps no record is silent whatever goes wrong in it.
  const heard = running !== undefined && readCatalog(layout.release(running)) !== undefined ? running : undefined;
  const steady = steadyRun(before?.steady ?? null, heard, now);
  return { reading: { records, health: reading, steady }, watched: { position: next, steady } };
}

/** An assistant that cannot be read keeps its problems as they are, and hides no other's. */
const UNREAD: AssistantReading = { records: [], health: { state: 'changing' }, steady: null };

/** Looks again at each assistant with something newly wrong, so only what is still wrong a minute later is announced. */
async function lookAgain(
  paths: ControlPlanePaths,
  previous: AlertsState,
  readings: Map<string, AssistantReading>,
  { observeHealth, now, wait }: AlertsPassDependencies,
): Promise<readonly string[]> {
  const doubtful = [...readings].filter(([id, { health }]) => findsNews(previous.problems, id, health));
  if (doubtful.length === 0) return [];
  const firstAt = now();
  await wait(SECOND_LOOK_MS);
  const unread: string[] = [];
  await Promise.all(
    doubtful.map(async ([instanceId, first]) => {
      let health: HealthReading = UNREAD.health;
      try {
        const second = healthReading(
          await observeHealth(instanceId),
          await catalogOf(paths.instanceLayout(instanceId)),
        );
        health = confirmedReading(first.health, second, firstAt);
        // eslint-disable-next-line no-catch-all/no-catch-all -- What the first look read in the record is still announced.
      } catch {
        unread.push(instanceId);
      }
      readings.set(instanceId, { ...first, health });
    }),
  );
  return unread;
}

async function post(
  paths: ControlPlanePaths,
  choice: ReadyAlerts,
  announcements: readonly Announcement[],
): Promise<void> {
  const nameOf = await assistantNames(paths);
  const { client } = await alertsChat(await loadInstanceRuntimeConfig(paths.runtimeFile(choice.instance_id)));
  await googleJson(client, `${CHAT}/${choice.space}/messages`, {
    method: 'POST',
    body: { text: alertMessage(announcements, choice.operator_user_id, nameOf) },
  });
}

async function runLocked(
  paths: ControlPlanePaths,
  choice: ReadyAlerts,
  dependencies: AlertsPassDependencies,
): Promise<AlertsPass> {
  const now = dependencies.now();
  const at = now.toISOString();
  const previous = await readAlertsState(paths, choice.space);
  const readings = new Map<string, AssistantReading>();
  const assistants: Record<string, WatchedAssistant> = {};
  const unread: string[] = [];
  await Promise.all(
    Object.keys((await readRegistry(paths)).instances).map(async (instanceId) => {
      const before = previous.assistants[instanceId];
      try {
        const { reading, watched } = await look(paths, instanceId, before, now, dependencies);
        readings.set(instanceId, reading);
        assistants[instanceId] = watched;
        // eslint-disable-next-line no-catch-all/no-catch-all -- One assistant that cannot be read must not silence the others.
      } catch {
        unread.push(instanceId);
        readings.set(instanceId, UNREAD);
        if (before) assistants[instanceId] = before;
      }
    }),
  );
  unread.push(...(await lookAgain(paths, previous, readings, dependencies)));
  const pass = previous.pass + 1;
  const { problems, announcements } = advanceProblems(previous.problems, { now, pass, assistants: readings });
  if (announcements.length > 0) {
    try {
      await post(paths, choice, announcements);
      // eslint-disable-next-line no-catch-all/no-catch-all -- Whatever stopped the message, the next pass works out the same news again.
    } catch (error) {
      const { code, message } = alertsFailure(error, {
        code: 'post_failed',
        message: 'The message could not be sent.',
      });
      const since = previous.posting.state === 'failing' ? previous.posting.since : at;
      await writeAlertsState(paths, {
        ...previous,
        posting: { state: 'failing', code, since },
        // An assistant first seen now is read from here on; the others are read again from where they were.
        assistants: { ...assistants, ...previous.assistants },
      });
      return { state: 'unposted', code, message };
    }
  }
  const next: AlertsState = {
    space: choice.space,
    pass,
    completed_at: at,
    posting: { state: 'accepted' },
    problems,
    assistants,
  };
  await writeAlertsState(paths, next);
  return { state: 'completed', announced: announcements.length, unread };
}

export async function runAlertsPass(
  paths: ControlPlanePaths,
  dependencies: AlertsPassDependencies,
): Promise<AlertsPass> {
  const choice = await readAlertsChoice(paths);
  if (choice.state !== 'ready') return { state: 'idle' };
  const lock = alertsFile(paths, 'pass.lock');
  await preparePrivateDirectory(path.dirname(lock));
  const release = await processLock(lock);
  if (!release) return { state: 'busy' };
  try {
    return await runLocked(paths, choice, dependencies);
  } finally {
    release();
  }
}
