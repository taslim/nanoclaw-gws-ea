import { describe, expect, it } from 'vitest';

import type { AssistantHealth } from '../status.js';
import { healthReading } from './health.js';

type Watched = NonNullable<AssistantHealth['watched']>;

const release = {
  release_track: 'dogfood',
  source_remote: 'https://example.com/repo.git',
  deployed_commit: 'a'.repeat(40),
} as const;
const update = {
  kind: 'update',
  phase: 'switched',
  from: release,
  to: release,
  started_at: '2026-11-02T09:00:00.000Z',
  updated_at: '2026-11-02T09:00:00.000Z',
  continue_with: 'gws-ea update',
  revert_with: null,
  outcome: '',
} as const;
const ok = { status: 'ok', reason: null } as const;
const bad = { status: 'degraded', reason: 'Why' } as const;
const unseen = { status: 'unknown', reason: 'Why' } as const;

const answering = { ...ok, gateway: { state: 'open' } } as const;
const silent = { ...bad, gateway: null } as const;
const gatewayDown = { ...bad, gateway: { state: 'closed', since: '2026-11-02T08:58:00.000Z' } } as const;
const chat = {
  consumer_connected: true,
  last_pull_at: null,
  subscription_state: null,
  subscription_expire_time: null,
  sign_in_needed: false,
};
const notifications = { state: 'ok', reason: null } as const;
const inbox = {
  state: 'healthy',
  since: null,
  last_success_at: null,
  calendar_notifications: null,
  calendar_access: null,
} as const;

function health(watched: Partial<Watched> = {}, facts: Partial<AssistantHealth> = {}): AssistantHealth {
  return {
    created: true,
    phase: { state: 'live', release: 'aaaaaaaa' },
    operation: { state: 'none' },
    removal_in_progress: false,
    service: { ...ok, state: 'running', running: true },
    watched: {
      host: answering,
      chat: { ...ok, ...chat },
      onecli: ok,
      whatsapp: { ...ok, state: 'connected', number: null },
      inbox: { ...ok, ...inbox },
      workspace: { ...ok, account: null },
      delivery: { ...ok, last: null, retrying: 0 },
      ...watched,
    },
    ...facts,
  };
}

/** The conditions found bad, and those nothing could be said about. */
function found(observed: AssistantHealth) {
  const reading = healthReading(observed);
  if (reading.state !== 'observed') return reading.state;
  return [...reading.conditions].filter(([, verdict]) => verdict === 'bad').map(([condition]) => condition);
}

describe('reading health for alerts', () => {
  it.each<[string, Partial<Watched>, string[]]>([
    ['a host that does not answer', { host: silent }, ['host_unreachable']],
    ['a host whose gateway is down', { host: gatewayDown }, ['gateway_down']],
    ['a vault that took the gateway with it, once', { host: gatewayDown, onecli: bad }, ['gateway_down']],
    ['a chat that stopped', { chat: { ...bad, ...chat } }, ['chat_not_receiving']],
    ['a chat stopped by an ended sign-in', { chat: { ...bad, ...chat, sign_in_needed: true } }, ['google_signed_out']],
    ['a Google connection to repair', { workspace: { ...bad, account: null } }, ['google_signed_out']],
    ['WhatsApp signed out', { whatsapp: { ...bad, state: 'needs-relink', number: null } }, ['whatsapp_signed_out']],
    ['WhatsApp being linked', { whatsapp: { ...bad, state: 'linking', number: null } }, []],
    ['an unhealthy inbox', { inbox: { ...bad, ...inbox, state: 'unhealthy' } }, ['inbox_failing']],
    [
      'calendar notifications failing',
      { inbox: { ...bad, ...inbox, calendar_notifications: { ...notifications, state: 'failing' } } },
      ['calendar_updates_failing'],
    ],
    [
      'calendar notifications not on yet',
      { inbox: { ...bad, ...inbox, calendar_notifications: { ...notifications, state: 'unknown' } } },
      [],
    ],
    ['a vault that is gone', { onecli: bad }, ['credentials_unavailable']],
    ['undelivered replies', { delivery: { ...bad, last: null, retrying: 2 } }, ['replies_failing']],
  ])('names %s', (_, watched, conditions) => {
    expect(found(health(watched))).toEqual(conditions);
  });

  it('says nothing about a check that could not be made', () => {
    const reading = healthReading(health({ onecli: unseen, host: { ...unseen, gateway: null } }));
    if (reading.state !== 'observed') throw new Error('A running assistant is observed');
    expect(reading.conditions.has('credentials_unavailable')).toBe(false);
    expect(reading.conditions.has('host_unreachable')).toBe(false);
    expect(reading.conditions.has('gateway_down')).toBe(false);
    expect(reading.conditions.get('service_stopped')).toBe('good');
  });

  it('tells a stopped service from one turned off and from an assistant being changed', () => {
    const stopped = { ...bad, state: 'stopped', running: false } as const;
    expect(found(health({}, { service: stopped, watched: null }))).toEqual(['service_stopped']);
    expect(found(health({}, { service: { ...stopped, state: 'off' }, watched: null }))).toBe('off');
    const during: Partial<AssistantHealth>[] = [
      { created: false },
      { removal_in_progress: true },
      { phase: { state: 'fenced' } },
      { operation: { state: 'open', ...update } },
    ];
    for (const facts of during)
      expect(found(health({}, { ...facts, service: stopped, watched: null }))).toBe('changing');
  });

  it('reports what a failed update left stopped', () => {
    const left = { service: { ...bad, state: 'stopped', running: false }, watched: null } as const;
    const operation = { state: 'failed', ...update } as const;
    expect(found(health({}, { ...left, operation }))).toEqual(['service_stopped']);
    expect(found(health({}, { ...left, operation, phase: { state: 'fenced' } }))).toEqual(['service_stopped']);
  });
});
