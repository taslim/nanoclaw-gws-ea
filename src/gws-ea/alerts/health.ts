/** Turns what status observes into conditions an alert can name. A probe's own words never leave this machine. */
import type { AssistantHealth, ProbeResult, WhatsAppFacts } from '../status.js';
import type { HealthCondition, HealthReading } from './problems.js';

type Verdict = 'good' | 'bad' | undefined;

/** Undefined for a check that could not be made. */
function verdict(probe: ProbeResult): Verdict {
  switch (probe.status) {
    case 'ok':
      return 'good';
    case 'degraded':
      return 'bad';
    case 'unknown':
      return undefined;
  }
}

function whatsAppVerdict(state: WhatsAppFacts['state']): Verdict {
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

export function healthReading(health: AssistantHealth): HealthReading {
  if (isChanging(health)) return { state: 'changing' };
  const { service, watched } = health;
  if (service.state === 'off') return { state: 'off' };
  const verdicts: [HealthCondition, Verdict][] = [
    ['service_stopped', service.running === null ? undefined : service.running ? 'good' : 'bad'],
  ];
  if (watched !== null) {
    const { host, chat, onecli, whatsapp, inbox, workspace, delivery } = watched;
    const receiving = verdict(chat);
    // A chat that stopped only because the sign-in ended is the sign-in's problem.
    const signInEnded = receiving === 'bad' && chat.sign_in_needed === true;
    const google = verdict(workspace);
    const closed = host.gateway?.state === 'closed';
    verdicts.push(
      // A host that says anything about its gateway answered.
      ['host_unreachable', host.gateway === null ? verdict(host) : 'good'],
      ['gateway_down', host.gateway === null ? undefined : closed ? 'bad' : 'good'],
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
      verdicts.flatMap(([condition, found]): [HealthCondition, 'good' | 'bad'][] =>
        found === undefined ? [] : [[condition, found]],
      ),
    ),
  };
}
