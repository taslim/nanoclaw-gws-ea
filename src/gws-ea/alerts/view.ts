/** How status and `gws-ea alerts` tell the operator where their alerts go. */
import { formatLocalStamp } from '../../timezone.js';
import type { ControlPlanePaths } from '../paths.js';
import { safeErrorMessage } from '../redact.js';
import type { NextAction } from '../result.js';
import { readAlertsChoice, type PendingAlerts } from './config.js';
import { bySeverity, problemCommand, problemSummary } from './message.js';
import { assistantNames } from './names.js';
import type { ProblemSubject } from './problems.js';
import { readAlertsState } from './state.js';
import { PASS_SECONDS } from './thresholds.js';

const OVERDUE_MS = 3 * PASS_SECONDS * 1000;

/** Something the operator was told about that is not over. */
export interface AlertedProblem {
  readonly instance_id: string;
  readonly assistant: string;
  readonly signal: ProblemSubject['signal'];
  readonly summary: string;
  readonly opened_at: string;
  readonly command: readonly string[];
}

export type AlertsView =
  | { readonly state: 'off' }
  | {
      readonly state: 'pending';
      readonly instance_id: string;
      readonly assistant: string;
      readonly reason: string;
      readonly message: string;
    }
  | {
      readonly state: 'ready';
      readonly instance_id: string;
      readonly assistant: string;
      readonly space: string;
      /** The last pass whose news reached the space, or that had none. */
      readonly checked_at: string | null;
      /** Passes should come far more often than this. */
      readonly overdue: boolean;
      readonly posting_failure: { readonly code: string; readonly since: string } | null;
      readonly problems: readonly AlertedProblem[];
    }
  | { readonly state: 'unknown'; readonly message: string };

export function pendingAlerts(choice: PendingAlerts): { readonly reason: string; readonly message: string } {
  return choice.failure === null
    ? { reason: 'setup_unfinished', message: 'The alerts space has not been created yet.' }
    : { reason: choice.failure.code, message: choice.failure.message };
}

/** Never throws: settings that cannot be read are reported as unknown. */
export async function observeAlerts(paths: ControlPlanePaths, now: Date = new Date()): Promise<AlertsView> {
  try {
    const choice = await readAlertsChoice(paths);
    const nameOf = await assistantNames(paths);
    switch (choice.state) {
      case 'off':
        return { state: 'off' };
      case 'pending':
        return {
          state: 'pending',
          instance_id: choice.instance_id,
          assistant: nameOf(choice.instance_id),
          ...pendingAlerts(choice),
        };
      case 'ready': {
        const { completed_at: checkedAt, posting, problems } = await readAlertsState(paths, choice.space);
        return {
          state: 'ready',
          instance_id: choice.instance_id,
          assistant: nameOf(choice.instance_id),
          space: choice.space,
          checked_at: checkedAt,
          overdue: now.getTime() - new Date(checkedAt ?? choice.ready_at).getTime() > OVERDUE_MS,
          posting_failure: posting.state === 'failing' ? { code: posting.code, since: posting.since } : null,
          problems: problems
            .filter((problem) => problem.state === 'open')
            .sort(bySeverity)
            .map((problem) => ({
              instance_id: problem.instance_id,
              assistant: nameOf(problem.instance_id),
              signal: problem.subject.signal,
              summary: problemSummary(problem),
              opened_at: problem.opened_at,
              command: problemCommand(problem),
            })),
        };
      }
    }
    // eslint-disable-next-line no-catch-all/no-catch-all -- An observation beside other facts must not hide them.
  } catch (error) {
    return { state: 'unknown', message: safeErrorMessage(error) };
  }
}

/** What finishes a setup that stopped for `reason`. */
export function alertsNextActions(instanceId: string, reason: string): readonly NextAction[] {
  const command = (...words: string[]): NextAction => ({
    kind: 'command',
    argv: ['gws-ea', ...words, '--id', instanceId],
  });
  switch (reason) {
    case 'release_unsupported':
    case 'release_unknown':
      return [command('update')];
    case 'sign_in_needed':
      return [command('connect-google'), command('alerts', 'set')];
    // Trying again returns the same space, so only a new choice gets another one.
    case 'operator_not_found':
      return [{ kind: 'command', argv: ['gws-ea', 'alerts', 'off'] }, command('alerts', 'set')];
    default:
      return [command('alerts', 'set')];
  }
}

function readySummary(view: Extract<AlertsView, { readonly state: 'ready' }>, timezone: string): string {
  const at = (time: string): string => formatLocalStamp(new Date(time), timezone);
  const through = `on, through ${view.assistant}`;
  if (view.posting_failure)
    return `${through}, but nothing has reached you since ${at(view.posting_failure.since)} (${view.posting_failure.code})`;
  if (view.overdue) {
    const last = view.checked_at === null ? 'no check has finished' : `the last check was ${at(view.checked_at)}`;
    return `${through}, but ${last}; gws-ea alerts set --id ${view.instance_id} starts them again`;
  }
  if (view.checked_at === null) return `${through}; the first check has not finished yet`;
  const count = view.problems.length;
  return `${through}; checked ${at(view.checked_at)}, ${count === 0 ? 'nothing open' : `${count} open`}`;
}

export function alertsSummary(view: AlertsView, timezone: string): string {
  switch (view.state) {
    case 'off':
      return 'off; turn them on with gws-ea alerts set --id <instance_id>, naming your own assistant';
    case 'pending': {
      const steps = alertsNextActions(view.instance_id, view.reason).flatMap((action) =>
        action.kind === 'command' ? [action.argv.join(' ')] : [],
      );
      return `waiting on ${view.assistant} (${view.reason}): ${view.message} Finish with ${steps.join(', then ')}`;
    }
    case 'ready':
      return readySummary(view, timezone);
    case 'unknown':
      return `unknown: ${view.message}`;
  }
}
