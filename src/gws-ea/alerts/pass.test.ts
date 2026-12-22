import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { processLock } from '../../community-portal/process-lock.js';
import { CATALOG_FILE } from '../../diagnostics/catalog.js';
import { resolveControlPlanePaths, type ControlPlanePaths } from '../paths.js';
import type { AssistantHealth, ServiceState } from '../status.js';
import { createdAssistant, FakeGoogle, OPERATOR_USER } from '../testing/alerts-fixture.js';
import { LISTED_TEXT, writeRecords, writeReleaseCatalog } from '../testing/diagnostics-fixture.js';
import { chooseOperatorAssistant, recordAlertsReady, turnAlertsOff } from './config.js';
import { runAlertsPass, type AlertsPass } from './pass.js';
import { alertsFile } from './state.js';
import { alertsSummary, observeAlerts } from './view.js';

const RELEASE = 'aaaaaaaa';
const PASS = 5 * 60_000;
const SESSION = 'sess-1797600000000-ab12cd';

const ok = { status: 'ok', reason: null } as const;

interface Vitals {
  readonly service?: ServiceState;
  readonly whatsapp?: 'connected' | 'needs-relink';
  readonly updating?: boolean;
  readonly gateway?: 'open' | 'closed';
}

function health({
  service = 'running',
  whatsapp = 'connected',
  updating = false,
  gateway = 'open',
}: Vitals = {}): AssistantHealth {
  const running = service === 'running';
  return {
    created: true,
    phase: updating ? { state: 'fenced' } : { state: 'live', release: RELEASE },
    operation: { state: 'none' },
    removal_in_progress: false,
    service: {
      status: running ? 'ok' : 'degraded',
      reason: 'Private words of a probe',
      state: service,
      running,
    },
    watched: !running
      ? null
      : {
          host:
            gateway === 'open'
              ? { ...ok, gateway: { state: gateway } }
              : {
                  status: 'degraded',
                  reason: 'Private words of a probe',
                  gateway: { state: gateway, since: '2026-11-02T08:58:00.000Z' },
                },
          chat: {
            ...ok,
            consumer_connected: true,
            last_pull_at: null,
            subscription_state: null,
            subscription_expire_time: null,
            sign_in_needed: false,
          },
          onecli: ok,
          whatsapp: {
            status: whatsapp === 'connected' ? 'ok' : 'degraded',
            reason: 'WhatsApp needs-relink (+447700900123).',
            state: whatsapp,
            number: '+447700900123',
          },
          inbox: {
            ...ok,
            state: 'healthy',
            since: null,
            last_success_at: null,
            calendar_notifications: null,
            calendar_access: null,
          },
          workspace: { ...ok, account: null },
          delivery: { ...ok, last: null, retrying: 0 },
        },
  };
}

let root: string;
let paths: ControlPlanePaths;
let google: FakeGoogle;
let now: number;
let vitals: Map<string, Vitals>;

beforeEach(async () => {
  root = await mkdtemp(path.join('/tmp', 'gws-ea-pass-'));
  paths = resolveControlPlanePaths({ configRoot: path.join(root, 'config'), stateRoot: path.join(root, 'state') });
  await mkdir(paths.configRoot, { recursive: true, mode: 0o700 });
  google = new FakeGoogle();
  vi.stubGlobal('fetch', google.fetch);
  now = Date.parse('2026-11-02T09:00:00.000Z');
  vitals = new Map();
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(root, { recursive: true, force: true });
});

async function assistant(name: string): Promise<string> {
  const id = await createdAssistant(paths, { name });
  await writeReleaseCatalog(paths.instanceLayout(id), RELEASE);
  vitals.set(id, {});
  return id;
}

/** As `gws-ea alerts set` leaves it once Google has made the space. */
async function alertThrough(id: string, space = 'spaces/ALERTS1'): Promise<void> {
  const { choice } = await chooseOperatorAssistant(paths, id);
  if (choice.state !== 'pending') throw new Error('Choosing an assistant starts its setup');
  await recordAlertsReady(paths, choice, { space, operatorUserId: OPERATOR_USER });
}

async function pass(): Promise<AlertsPass> {
  now += PASS;
  return runAlertsPass(paths, {
    observeHealth: async (id) => health(vitals.get(id)),
    now: () => new Date(now),
  });
}

const at = (): string => new Date(now + 1000).toISOString();

const failed = (id: string, extra: Readonly<Record<string, unknown>> = {}): Promise<void> =>
  writeRecords(paths.instanceLayout(id), [
    { kind: 'log', time: at(), release: RELEASE, level: 'error', text: LISTED_TEXT, session: SESSION, ...extra },
  ]);

const texts = (): string[] => google.posted.map(({ text }) => text);

describe('an alerts pass', () => {
  it('tells the operator once about each thing that goes wrong in a day across three assistants, and when it is over', async () => {
    const [juno, remy, ada] = [await assistant('Juno'), await assistant('Remy'), await assistant('Ada')];
    await failed(juno, { text: 'Said before alerts were on' });
    await alertThrough(juno);
    expect(await pass()).toEqual({ state: 'completed', announced: 0, unread: [] });

    // Every pass for twelve hours, from the same failure in two assistants.
    for (let count = 0; count < 144; count += 1) {
      await failed(juno);
      await failed(remy);
      if (count === 20) vitals.set(ada, { whatsapp: 'needs-relink' });
      if (count === 40) vitals.set(ada, {});
      if (count === 60) vitals.set(remy, { service: 'off' });
      if (count === 80) vitals.set(juno, { updating: true });
      if (count === 90) vitals.set(juno, {});
      await pass();
    }

    expect(texts()).toEqual([
      [`<${OPERATOR_USER}> New`, `• *Juno*, *Remy*: Error: “${LISTED_TEXT}”`, '  `gws-ea alerts`'].join('\n'),
      [`<${OPERATOR_USER}> New`, '• *Ada*: WhatsApp is signed out.', `  \`gws-ea whatsapp link --id ${ada}\``].join(
        '\n',
      ),
      'Over\n• *Ada*: WhatsApp is signed out.',
    ]);
  }, 30_000);

  it('says at once that a gateway is down, and nothing of one that came back before the pass', async () => {
    const juno = await assistant('Juno');
    await alertThrough(juno);
    await pass();
    await failed(juno, { level: 'warn' });
    await pass();
    expect(texts()).toEqual([]);

    vitals.set(juno, { gateway: 'closed' });
    await pass();
    expect(texts()).toEqual([
      [
        `<${OPERATOR_USER}> New`,
        '• *Juno*: It cannot start work: its credential gateway is down.',
        `  \`gws-ea status --details --id ${juno}\``,
      ].join('\n'),
    ]);
  });

  it('still reports through an assistant that is turned off', async () => {
    const [juno, remy] = [await assistant('Juno'), await assistant('Remy')];
    await alertThrough(juno);
    vitals.set(juno, { service: 'off' });
    vitals.set(remy, { service: 'stopped' });
    await pass();
    await pass();
    expect(texts()).toEqual([
      [`<${OPERATOR_USER}> New`, '• *Remy*: Its service has stopped.', `  \`gws-ea start --id ${remy}\``].join('\n'),
    ]);
  });

  it('keeps what could not be posted and sends it with whatever is new, saying meanwhile why nothing arrives', async () => {
    const juno = await assistant('Juno');
    await alertThrough(juno);
    await pass();
    await failed(juno);
    google.postRefusal = { status: 403, message: 'Private words from Google' };
    expect(await pass()).toMatchObject({ state: 'unposted', code: 'google_refused' });
    const since = new Date(now).toISOString();
    vitals.set(juno, { whatsapp: 'needs-relink' });
    await pass();
    expect(await observeAlerts(paths, new Date(now))).toMatchObject({
      state: 'ready',
      posting_failure: { code: 'google_refused', since },
      problems: [],
    });

    google.postRefusal = undefined;
    await pass();
    await pass();
    expect(google.posted).toHaveLength(2);
    expect(texts()[0]).toContain(LISTED_TEXT);
    expect(texts()[1]).toContain('WhatsApp is signed out.');
    expect(await observeAlerts(paths, new Date(now))).toMatchObject({
      posting_failure: null,
      problems: [
        { assistant: 'Juno', signal: 'health', command: ['gws-ea', 'whatsapp', 'link', '--id', juno] },
        { assistant: 'Juno', signal: 'error', command: ['gws-ea', 'logs', '--id', juno, '--session', SESSION] },
      ],
    });
  });

  it('reads an assistant from when it was first seen, even when that pass could not post', async () => {
    const juno = await assistant('Juno');
    await alertThrough(juno);
    await pass();
    await failed(juno);
    google.postRefusal = { status: 403, message: 'Private words from Google' };
    const remy = await assistant('Remy');
    await pass();
    await failed(remy);
    google.postRefusal = undefined;
    await pass();
    expect(texts()).toHaveLength(1);
    expect(texts()[0]).toContain('*Juno*, *Remy*');
  });

  it('posts nothing a record may not hold, nor what a health check said', async () => {
    const juno = await assistant('Juno');
    await alertThrough(juno);
    await pass();
    const secret = 'Morgan is leaving on Friday';
    vitals.set(juno, { whatsapp: 'needs-relink' });
    await writeRecords(paths.instanceLayout(juno), [
      { kind: 'log', time: at(), level: 'error', text: secret, code: secret, at: secret, session: secret },
      { kind: 'answer', time: at(), role: secret, action: secret, ok: false, code: secret },
      { kind: 'outcome', time: at(), area: secret, code: secret },
      { kind: secret, time: at(), text: LISTED_TEXT },
    ]);
    await pass();
    await pass();
    const posted = texts().join('\n');
    expect(posted).toContain('Error, its text not shown here');
    expect(posted).not.toMatch(/Morgan|Friday|447700900123|needs-relink/u);
    expect(await readFile(alertsFile(paths, 'state.json'), 'utf8')).not.toMatch(/Morgan|Friday|447700900123/u);
  });

  it('is not silenced by one assistant it cannot read', async () => {
    const [juno, remy] = [await assistant('Juno'), await assistant('Remy')];
    await alertThrough(juno);
    await pass();
    await failed(juno);
    now += PASS;
    const outcome = await runAlertsPass(paths, {
      observeHealth: async (id) => {
        if (id === remy) throw new Error('Private words of a failure');
        return health();
      },
      now: () => new Date(now),
    });
    expect(outcome).toEqual({ state: 'completed', announced: 1, unread: [remy] });
  });

  it('takes silence for an end only from a release that keeps a record', async () => {
    const juno = await assistant('Juno');
    await alertThrough(juno);
    await pass();
    await failed(juno);
    await pass();
    const catalog = path.join(paths.instanceLayout(juno).release(RELEASE), CATALOG_FILE);
    await rename(catalog, `${catalog}.away`);
    now += 8 * 24 * 60 * 60 * 1000;
    expect(await pass()).toMatchObject({ announced: 0 });
    now += 8 * 24 * 60 * 60 * 1000;
    expect(await pass()).toMatchObject({ announced: 0 });

    await rename(`${catalog}.away`, catalog);
    await pass();
    now += 8 * 24 * 60 * 60 * 1000;
    expect(await pass()).toMatchObject({ announced: 1 });
    expect(texts().at(-1)).toMatch(/^Over/u);
  });

  it('leaves the work to a pass already under way', async () => {
    const juno = await assistant('Juno');
    await alertThrough(juno);
    await pass();
    await failed(juno);
    const release = await processLock(alertsFile(paths, 'pass.lock'));
    expect(await pass()).toEqual({ state: 'busy' });
    expect(google.posted).toEqual([]);
    release?.();
    expect(await pass()).toMatchObject({ announced: 1 });
  });

  it('does nothing until there is a space, and starts from the present in a new one', async () => {
    const [juno, remy] = [await assistant('Juno'), await assistant('Remy')];
    expect(await pass()).toEqual({ state: 'idle' });
    await alertThrough(juno);
    await pass();
    await failed(juno);
    await pass();
    expect(google.posted).toHaveLength(1);

    await turnAlertsOff(paths);
    await failed(juno);
    expect(await pass()).toEqual({ state: 'idle' });
    await alertThrough(remy, 'spaces/ALERTS2');
    await pass();
    expect(google.posted).toHaveLength(1);
    await failed(juno);
    await pass();
    expect(google.posted.at(-1)).toMatchObject({ space: 'spaces/ALERTS2' });
  });

  it('starts afresh from state it cannot read', async () => {
    const juno = await assistant('Juno');
    await alertThrough(juno);
    await pass();
    await writeFile(alertsFile(paths, 'state.json'), '{"schema_version":1,"space":"spaces/ALERTS1","problems":[{}]}');
    expect(await pass()).toMatchObject({ state: 'completed', announced: 0 });
    await failed(juno);
    expect(await pass()).toMatchObject({ announced: 1 });
  });

  it('says when the checks have stopped', async () => {
    const juno = await assistant('Juno');
    await alertThrough(juno);
    await pass();
    expect(alertsSummary(await observeAlerts(paths, new Date(now + 2 * PASS)), 'UTC')).toBe(
      'on, through Juno; checked 2026-11-02 09:05, nothing open',
    );
    expect(alertsSummary(await observeAlerts(paths, new Date(now + 4 * PASS)), 'UTC')).toContain(
      'but the last check was 2026-11-02 09:05',
    );
  });
});
