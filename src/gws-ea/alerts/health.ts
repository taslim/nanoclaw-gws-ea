/** Turns what status observes into what an alert can name. A probe's own words never leave this machine. */
import { EMPTY_CATALOG, type DiagnosticsCatalog } from '../../diagnostics/catalog.js';
import { allowedText, SESSION_REFERENCE } from '../../diagnostics/record.js';
import type { AssistantHealth, HostFacts, ProbeResult, WhatsAppFacts } from '../status.js';
import type { FailingRun, HealthCondition, HealthReading, Verdict } from './problems.js';

/** Undefined for a check that could not be made. */
type Found = 'good' | 'bad' | undefined;

function verdict(probe: ProbeResult): Found {
  switch (probe.status) {
    case 'ok':
      return 'good';
    case 'degraded':
      return 'bad';
    case 'unknown':
      return undefined;
  }
}

function whatsAppVerdict(state: WhatsAppFacts['state']): Found {
  switch (state) {
    case 'needs-relink':
      return 'bad';
    case 'connected':
    case 'unlinked':
      return 'good';
    case 'linking':
    case null:
      return undefined;
  }
}

function isChanging({ created, phase, operation, removal_in_progress: removing }: AssistantHealth): boolean {
  if (!created || removing || operation.state === 'open') return true;
  // Nothing is under way any more, so what it left broken is worth an alert.
  return phase.state === 'fenced' && operation.state !== 'failed';
}

function failingRuns(
  failing: HostFacts['failing'],
  catalog: DiagnosticsCatalog,
): ReadonlyMap<string, FailingRun> | null {
  if (failing === null) return null;
  // Texts the release does not list share one entry, which goes to the longest failing of those tried again.
  const mostTellingLast = [...failing].sort(
    (left, right) => Number(left.attempts > 1) - Number(right.attempts > 1) || right.since.localeCompare(left.since),
  );
  return new Map(
    mostTellingLast.map(({ text, since, attempts, session }) => [
      allowedText(text, catalog),
      {
        since,
        attempts,
        session: session !== null && SESSION_REFERENCE.test(session) ? session : null,
        confirmed: false,
      },
    ]),
  );
}

/** One look. What it finds wrong may be over in a moment, so nothing in it is confirmed. */
export function healthReading(health: AssistantHealth, catalog: DiagnosticsCatalog | undefined): HealthReading {
  if (isChanging(health)) return { state: 'changing' };
  const { service, watched } = health;
  const gateway = watched?.host.gateway ?? null;
  if (service.state === 'off') return { state: 'off' };
  const found: [HealthCondition, Found][] = [
    ['service_stopped', service.running === null ? undefined : service.running ? 'good' : 'bad'],
  ];
  if (watched !== null) {
    const { host, chat, onecli, whatsapp, inbox, workspace, delivery } = watched;
    const receiving = verdict(chat);
    // A chat that stopped only because the sign-in ended is the sign-in's problem.
    const signInEnded = receiving === 'bad' && chat.sign_in_needed === true;
    const google = verdict(workspace);
    const closed = gateway?.state === 'closed';
    found.push(
      // A host that says anything about its gateway answered.
      ['host_unreachable', gateway === null ? verdict(host) : 'good'],
      ['gateway_down', gateway === null ? undefined : closed ? 'bad' : 'good'],
      ['google_signed_out', signInEnded ? 'bad' : google],
      ['chat_not_receiving', signInEnded ? undefined : receiving],
      ['whatsapp_signed_out', whatsAppVerdict(whatsapp.state)],
      ['inbox_failing', inbox.state === null ? undefined : inbox.state === 'unhealthy' ? 'bad' : 'good'],
      [
        'calendar_updates_failing',
        inbox.calendar_notifications === null
          ? undefined
          : inbox.calendar_notifications.state === 'failing'
            ? 'bad'
            : 'good',
      ],
      // A vault that is gone is why the gateway is down, and that is already said.
      ['credentials_unavailable', closed ? undefined : verdict(onecli)],
      ['replies_failing', verdict(delivery)],
    );
  }
  return {
    state: 'observed',
    conditions: new Map(
      found.flatMap(([condition, seen]): [HealthCondition, Verdict][] =>
        seen === undefined ? [] : [[condition, seen === 'bad' ? 'unconfirmed' : 'good']],
      ),
    ),
    gatewayClosedSince: gateway?.state === 'closed' ? gateway.since : null,
    failing: failingRuns(watched?.host.failing ?? null, catalog ?? EMPTY_CATALOG),
  };
}

/** What both looks found wrong, the second taken a minute after the first was done at `firstAt`. */
export function confirmedReading(first: HealthReading, second: HealthReading, firstAt: Date): HealthReading {
  if (first.state !== 'observed' || second.state !== 'observed') return second;
  /** Something that began after the first look is not what that look found. */
  const lasted = (since: string | null): boolean => since !== null && new Date(since).getTime() <= firstAt.getTime();
  const stillWrong = (condition: HealthCondition): boolean =>
    first.conditions.get(condition) === 'unconfirmed' &&
    (condition !== 'gateway_down' || lasted(second.gatewayClosedSince));
  return {
    ...second,
    conditions: new Map(
      [...second.conditions].map(([condition, seen]) => [
        condition,
        seen === 'unconfirmed' && stillWrong(condition) ? 'bad' : seen,
      ]),
    ),
    failing:
      second.failing &&
      new Map(
        // Work that failed once has not been tried again yet, so nothing is known of whether it lasts. Nor is it known
        // while the gateway is down, which already says why work fails.
        [...second.failing].map(([text, run]) => [
          text,
          { ...run, confirmed: second.gatewayClosedSince === null && run.attempts > 1 && lasted(run.since) },
        ]),
      ),
  };
}
