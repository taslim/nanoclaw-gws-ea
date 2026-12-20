/** Asks an assistant's principal, through its host, whether the operator may read one conversation over one window. */
import { formatLocalStamp } from '../timezone.js';
import type { CommandOptions } from './command-parser.js';
import { loadCreatedRuntime } from './journal.js';
import { localTimezone } from './log-entries.js';
import { invalidArgument, rawContentIsOperators, sessionReference, writtenTime } from './logs.js';
import { runInstanceNclJson } from './ncl.js';
import type { ControlPlanePaths } from './paths.js';
import { parseShareReply, SHARE_COMMAND, shareWindow, type ShareReply, type ShareWindow } from './share-contract.js';
import { GwsEaError } from './types.js';

export interface ShareRequestDependencies {
  readonly paths: ControlPlanePaths;
  readonly ncl?: typeof runInstanceNclJson;
  /** Called before the host is asked, after which a card may have gone out whatever comes back. */
  readonly asking?: () => void;
}

export interface ShareRequest extends ShareWindow {
  readonly instance_id: string;
  readonly session: string;
  readonly state: 'asked' | 'granted' | 'declined';
  readonly answer_by?: string;
  readonly access_ends_at?: string;
}

/** A span such as 6h would name another window every time it is run, and never find the earlier request. */
function requestedWindow(options: CommandOptions, now: Date): ShareWindow {
  const timezone = localTimezone();
  const [from, to] = (['from', 'to'] as const).map((option) => {
    const at = writtenTime(options[option], timezone);
    if (!at) throw invalidArgument(`--${option} takes a time such as 2026-12-18T09:30.`);
    return at.toISOString();
  });
  const window = shareWindow(from, to, now);
  if (!window) throw invalidArgument('--to must come after --from, at most 48 hours later, and not in the future.');
  return window;
}

/** Why the host could not take the request, when it is something the operator can act on. */
function unaskable(error: unknown, instanceId: string): unknown {
  if (!(error instanceof GwsEaError)) return error;
  if (error.details?.nclCode === 'unknown-command') {
    return new GwsEaError(
      'share_unavailable',
      `This assistant's release cannot ask its principal yet. Update it with gws-ea update --id ${instanceId}.`,
    );
  }
  if (String(error.details?.stderrTail).includes('cannot reach NanoClaw host')) {
    return new GwsEaError(
      'host_not_running',
      `The assistant asks its principal itself, and its host is not running. Start it with gws-ea start --id ${instanceId}.`,
    );
  }
  return error;
}

/** Asks once for a window; asking again for it reports the answer. */
export async function requestShare(
  { paths, ncl = runInstanceNclJson, asking }: ShareRequestDependencies,
  instanceId: string,
  options: CommandOptions,
): Promise<{ readonly request: ShareRequest; readonly asked: boolean }> {
  const session = sessionReference(options.session);
  const window = requestedWindow(options, new Date());
  if (await rawContentIsOperators(paths, instanceId)) {
    throw new GwsEaError(
      'agreement_not_needed',
      `This assistant's conversations are open to you. Read this one with gws-ea logs --id ${instanceId} --raw --session ${session}.`,
    );
  }
  const runtime = await loadCreatedRuntime(paths, instanceId);
  asking?.();
  let reply: unknown;
  try {
    reply = await ncl(runtime, [SHARE_COMMAND, '--session', session, '--from', window.from, '--to', window.to]);
  } catch (error) {
    throw unaskable(error, instanceId);
  }
  const answer = parseShareReply(reply);
  if (answer === undefined) {
    throw new GwsEaError('invalid_child_output', 'The host returned an answer about sharing that cannot be read.');
  }
  const request = { instance_id: instanceId, session, ...window };
  switch (answer.state) {
    case 'asked':
      return { request: { ...request, state: 'asked', answer_by: answer.answer_by }, asked: answer.new_request };
    case 'granted':
      return { request: { ...request, state: 'granted', access_ends_at: answer.access_ends_at }, asked: false };
    case 'declined':
      return { request: { ...request, state: 'declined' }, asked: false };
    case 'unavailable':
      throw shareUnavailable(answer.reason, session);
  }
}

function shareUnavailable(
  reason: Extract<ShareReply, { state: 'unavailable' }>['reason'],
  session: string,
): GwsEaError {
  switch (reason) {
    case 'no_session':
      return new GwsEaError('unknown_session', `This assistant has no session ${session}.`);
    case 'no_principal':
      return new GwsEaError(
        'principal_unreachable',
        'The assistant has no direct message with its principal to ask in. Check it with gws-ea status.',
      );
    case 'not_delivered':
      return new GwsEaError('principal_unreachable', 'The request could not be delivered to the principal. Try again.');
  }
}

export function shareRequestLine({ instance_id: id, session, state, ...times }: ShareRequest, asked: boolean): string {
  const at = (time: string | undefined): string =>
    time === undefined ? '' : `${formatLocalStamp(new Date(time), localTimezone())} (${localTimezone()})`;
  switch (state) {
    case 'asked':
      return `${asked ? 'Asked the principal' : 'The principal has not answered yet'}. They can answer until ${at(times.answer_by)}; run this again to see the answer.`;
    case 'granted':
      return `The principal agreed. Until ${at(times.access_ends_at)}, read it with gws-ea logs --id ${id} --raw --session ${session}.`;
    case 'declined':
      return 'The principal declined. Nothing is shared.';
  }
}
