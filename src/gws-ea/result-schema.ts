/** The result schemas command discovery publishes: the machine-readable wire contract. */
import type { ResultSchema } from './command-definitions.js';
import { VOICE_CAPABILITY } from './voice-inspection.js';
import { CONNECTOR_ACTIONS, CONNECTOR_NAMES } from './connectors.js';
import { OPERATION_PHASES } from './operation.js';
import { WEB_CAPABILITY } from './web-connector.js';

const text = { type: 'string' } as const;
// Distinct objects with the plain string shape: result.ts's redaction recognizes these protocol strings by identity.
export const ERROR_CODE_SCHEMA = { type: 'string' } as const;
export const RESUME_FLAGS_SCHEMA = { type: 'string' } as const;
export const PROVISION_PHASE_SCHEMA = { type: 'string' } as const;
const bool = { type: 'boolean' } as const;
const count = { type: 'integer', minimum: 0 } as const;
const time = { type: 'string', format: 'date-time' } as const;
const nil = { type: 'null' } as const;
const nullable = (schema: ResultSchema): ResultSchema => ({ anyOf: [schema, nil] });
const array = (items: ResultSchema): ResultSchema => ({ type: 'array', items });
const choices = (...values: readonly string[]): ResultSchema => ({ type: 'string', enum: values });
const voiceModel = choices(...VOICE_CAPABILITY.models);
const object = (
  properties: Readonly<Record<string, ResultSchema>>,
  required = Object.keys(properties),
): ResultSchema => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});
const release = object({ source_remote: text, release_track: text, deployed_commit: text });
const effect = nullable(bool);
const phase = {
  oneOf: [
    object({ state: { const: 'live' }, release: text }),
    object({ state: { const: 'fenced' } }),
    object({ state: { const: 'unknown' }, reason: text }),
  ],
};
const serviceState = choices('running', 'stopped', 'off', 'not_installed', 'unmanaged', 'unknown');
const releaseView = object({
  deployed_commit: text,
  tool_commit: nullable(text),
  behind_tool_release: effect,
  reason: nullable(text),
});
const followUp = {
  oneOf: [
    object({ kind: { const: 'prune' } }),
    object({ kind: { const: 'rebuild_group_image' }, agent_group_id: text }),
    object({ kind: { const: 'reclaim_image' }, image_id: text }),
  ],
};
const operationFacts = {
  kind: choices('update', 'rollback'),
  phase: choices(...OPERATION_PHASES),
  from: release,
  to: release,
  started_at: time,
  updated_at: time,
};
const continuation = { continue_with: text, revert_with: nullable(text) };
const operation = {
  oneOf: [
    object({ state: { const: 'none' } }),
    object({ state: { const: 'unreadable' }, code: ERROR_CODE_SCHEMA, message: text }),
    object({ state: { const: 'open' }, ...operationFacts, ...continuation }),
    object({ state: { const: 'failed' }, ...operationFacts, ...continuation, outcome: text }),
    object({ state: { const: 'committed' }, ...operationFacts, follow_ups: array(followUp) }),
  ],
};
const sealedStore = object({
  status: choices('available', 'unavailable', 'not_checked'),
  reason: nullable(choices('key_missing', 'key_mismatch', 'keychain_unavailable')),
  operator_action: nullable(text),
});
const probe = (facts: Readonly<Record<string, ResultSchema>> = {}): ResultSchema =>
  object({ status: choices('ok', 'degraded', 'unknown'), reason: nullable(text), ...facts });
const probes = object({
  checkout: probe({ commit: nullable(text) }),
  image: probe({ tag: nullable(text) }),
  service: probe({ state: serviceState, running: nullable(bool) }),
  host: probe({
    gateway: nullable({
      oneOf: [object({ state: { const: 'open' } }), object({ state: { const: 'closed' }, since: time })],
    }),
    failing: nullable(array(object({ text, since: time, attempts: count, session: nullable(text) }))),
  }),
  onecli: probe(),
  principal: probe(),
  main_identity: probe({ agent_group_id: nullable(text) }),
  external_email: probe({ agent_group_id: nullable(text) }),
  whatsapp: probe({
    state: nullable(choices('unlinked', 'linking', 'connected', 'needs-relink')),
    number: nullable(text),
  }),
  external_chat: probe({ agent_group_id: nullable(text) }),
  job_agents: probe({
    count: nullable(count),
    jobs: nullable(
      array(
        probe({
          agent_group_id: nullable(text),
          messaging_group_id: nullable(text),
          state: nullable(text),
          operator_mcp_servers: array(text),
          operator_secret_count: count,
        }),
      ),
    ),
  }),
  workspace: probe({ account: nullable(text) }),
  chat: probe({
    consumer_connected: effect,
    last_pull_at: nullable(time),
    subscription_state: nullable(choices('unknown', 'active', 'suspended', 'expired')),
    subscription_expire_time: nullable(time),
    sign_in_needed: effect,
  }),
  inbox: probe({
    state: nullable(choices('healthy', 'unhealthy')),
    since: nullable(time),
    last_success_at: nullable(time),
    calendar_notifications: nullable(object({ state: choices('unknown', 'ok', 'failing'), reason: nullable(text) })),
    calendar_access: nullable(
      array(
        object({
          address: text,
          access: choices('unchecked', 'bookable', 'readable', 'free-busy', 'none'),
          checked_at: nullable(time),
        }),
      ),
    ),
  }),
  delivery: probe({
    last: nullable(object({ status: text, message_out_id: text, at: time })),
    retrying: nullable(count),
  }),
  web_alias: probe({
    state: nullable(choices('not_configured', 'pending', 'configured')),
    address: nullable(text),
  }),
  browser: probe({
    login_store: sealedStore,
    chrome: choices('available', 'missing', 'unavailable', 'not_checked'),
    isolation: nullable(
      object({
        instance_id: text,
        observed_at: time,
        chrome: object({
          path: text,
          status: choices('not_checked', 'available', 'unavailable'),
          version: nullable(text),
          reason: nullable(text),
        }),
        isolation: object({
          status: choices('not_run', 'passed', 'failed', 'unknown'),
          reason: nullable(text),
          proxy: object({ status: choices('not_run', 'passed', 'failed', 'unknown'), reason: nullable(text) }),
          debugger: object({ status: choices('not_run', 'passed', 'failed', 'unknown'), reason: nullable(text) }),
        }),
        ready: bool,
      }),
    ),
  }),
  voice: probe({
    enabled: effect,
    assets: choices('verified', 'recorded', 'absent', 'invalid', 'unknown'),
    compatibility: choices('compatible', 'unsupported', 'unknown'),
    readiness: choices('ready', 'unavailable', 'unknown'),
    queued: nullable(count),
    inflight: nullable(count),
    last_outcome: nullable(object({ status: choices('recognized', 'no-speech', 'unavailable', 'failed'), at: time })),
    last_failure: nullable(object({ reason: text, at: time })),
  }),
});
export const LIST_DATA_SCHEMA = object({
  observed_at: time,
  assistants: array(
    object({
      instance_id: text,
      account: text,
      track: text,
      deployed_commit: text,
      phase,
      release: releaseView,
      service: object({ state: serviceState, reason: nullable(text) }),
      operation,
      removal_in_progress: bool,
    }),
  ),
});
const artifactReceipt = object({ file: text, size: count, sha256: text });
const voiceReceipt = object({
  schemaVersion: { const: 1 },
  recipe: text,
  platform: choices('darwin', 'linux'),
  architecture: choices('arm64', 'x64'),
  model: voiceModel,
  builtAt: time,
  artifacts: object({
    ffmpeg: artifactReceipt,
    whisperCli: artifactReceipt,
    model: artifactReceipt,
    vad: artifactReceipt,
  }),
});
const source = { url: text, sha256: text };
export const VOICE_CAPABILITY_SCHEMA = object({
  observed_at: time,
  name: { const: 'voice' },
  actions: array(choices(...VOICE_CAPABILITY.actions)),
  scope: { const: 'host' },
  summary: text,
  availability: object({ status: choices('supported', 'unsupported'), platform: text, architecture: text }),
  activation: object({ status: choices('enabled', 'disabled', 'unknown'), enabled: effect, reason: nullable(text) }),
  assets: object({
    status: choices('verified', 'recorded', 'absent', 'invalid', 'unknown'),
    reason: nullable(text),
    selected_directory: nullable(text),
    selected_model: nullable(voiceModel),
    installations: array(
      object({
        model: voiceModel,
        directory: text,
        status: choices('verified', 'recorded', 'absent', 'invalid', 'unknown'),
        reason: nullable(text),
        receipt: nullable(voiceReceipt),
      }),
    ),
    provenance: nullable(voiceReceipt),
  }),
  default_model: voiceModel,
  models: array(voiceModel),
  prerequisites: array(text),
  readiness_limits: array(text),
  recipe: text,
  sources: object({
    whisper: object(source),
    ffmpeg: object(source),
    vad: object({ ...source, filename: text, size: count }),
  }),
  assistants: array(
    object({
      instance_id: text,
      compatibility: choices('compatible', 'unsupported', 'unknown'),
      readiness: choices('ready', 'unavailable', 'unknown'),
      reason: nullable(text),
      consumer: object({
        status: choices('observed', 'unknown', 'not-applicable'),
        enabled: effect,
        queued: nullable(count),
        inflight: nullable(count),
      }),
      last_outcome: nullable(object({ status: choices('recognized', 'no-speech', 'unavailable', 'failed'), at: time })),
      last_failure: nullable(object({ reason: text, at: time })),
    }),
  ),
  compatible_assistant_ids: array(text),
  unsupported_assistant_ids: array(text),
  unknown_assistant_ids: array(text),
  future_compatible_assistants: { const: true },
});
const pause = object(
  {
    phase: PROVISION_PHASE_SCHEMA,
    code: ERROR_CODE_SCHEMA,
    message: text,
    details: array(text),
    actionUrl: text,
    aliasCandidate: nullable(text),
    optional: bool,
    resumeFlag: RESUME_FLAGS_SCHEMA,
    choices: array(object({ id: text, label: text })),
  },
  ['phase', 'code', 'message'],
);
const webMetadata = {
  name: { const: 'web' },
  scope: { const: 'assistant' },
  actions: array(choices(...WEB_CAPABILITY.actions)),
  summary: text,
};
export const WEB_CAPABILITY_SCHEMA = object({
  ...webMetadata,
  instance_id: text,
  observed_at: time,
  activation: choices('enabled', 'disabled', 'unavailable'),
  hostname: nullable(text),
  policy_file: text,
  remote: choices('not_checked', 'verified', 'mismatch', 'unavailable'),
  listener: choices('not_checked', 'listening', 'unavailable'),
  ready: bool,
  reason: nullable(text),
  reason_code: nullable(text),
  operator: object({
    status: choices('configured', 'missing', 'unavailable'),
    account_id: nullable(text),
    team_name: nullable(text),
    zone_id: nullable(text),
    zone_apex: nullable(text),
    pending: nullable(object({ kind: text, attempt: text, started_at: time })),
  }),
});
export const WEB_OPERATION_SCHEMA = object({
  ...webMetadata,
  instance_id: text,
  enabled: bool,
  changed: bool,
  hostname: nullable(text),
});
export const VOICE_OPERATION_SCHEMA = object(
  {
    name: { const: 'voice' },
    scope: { const: 'host' },
    enabled: bool,
    installation_dir: text,
    compatible_assistant_ids: array(text),
    unsupported_assistant_ids: array(text),
    unknown_assistant_ids: array(text),
    future_compatible_assistants: { const: true },
  },
  ['name', 'scope'],
);
const connectorName = choices(...CONNECTOR_NAMES);
const nextAction = {
  oneOf: [
    object({ kind: { const: 'command' }, argv: array(text) }),
    object({ kind: { const: 'external' }, instruction: text, url: text }, ['kind', 'instruction']),
  ],
};
const setupState = choices('not_installed', 'installed', 'pending', 'uninstall_incomplete', 'unknown', 'failed');
const readinessState = object({ status: choices('ready', 'not_ready', 'not_checked', 'unknown'), checked: bool });
const connectorAssistant = object({
  instance_id: text,
  compatibility: choices('compatible', 'unsupported', 'unknown'),
  setup: setupState,
  readiness: readinessState,
  reasons: array(text),
  next_actions: array(nextAction),
});
const LINK_DETAILS_SCHEMA = object({
  name: { const: 'link' },
  policy_file: text,
  pinned_version: text,
  enabled: nullable(bool),
  versions: array(
    object({
      version: text,
      installation_dir: text,
      pinned: bool,
      receipt: choices('verified', 'invalid', 'not_checked'),
      reason: nullable(text),
    }),
  ),
});
const shopRedirect = { instance_id: text, redirect_uri: nullable(text) };
const SHOP_DETAILS_SCHEMA = object({
  name: { const: 'shop' },
  policy_file: text,
  client_id: nullable(text),
  client_secret: bool,
  assistants: array(object(shopRedirect)),
});
const GITHUB_DETAILS_SCHEMA = object({
  name: { const: 'github' },
  policy_file: text,
  client_id: nullable(text),
  client_secret: bool,
  assistants: array(object(shopRedirect)),
});
export const CONNECTOR_OBSERVATION_SCHEMA = object({
  name: connectorName,
  summary: text,
  observed_at: time,
  target: nullable(text),
  actions: array(choices(...CONNECTOR_ACTIONS)),
  scope: object({
    installation: { const: 'host' },
    configuration: { const: 'host' },
    resources: choices('host', 'assistant'),
    access: text,
  }),
  account: text,
  compatibility: choices('compatible', 'unsupported', 'unknown'),
  prerequisites: array(
    object({
      requirement: text,
      status: choices('satisfied', 'missing', 'not_checked', 'unknown'),
      reason: nullable(text),
    }),
  ),
  setup: setupState,
  readiness: readinessState,
  assistants: array(connectorAssistant),
  reasons: array(text),
  next_actions: array(nextAction),
  details: {
    oneOf: [
      VOICE_CAPABILITY_SCHEMA,
      array(WEB_CAPABILITY_SCHEMA),
      LINK_DETAILS_SCHEMA,
      SHOP_DETAILS_SCHEMA,
      GITHUB_DETAILS_SCHEMA,
    ],
  },
});
export const ALERTS_DATA_SCHEMA = {
  oneOf: [
    object({ state: { const: 'off' } }),
    object({
      state: { const: 'pending' },
      instance_id: text,
      assistant: text,
      reason: ERROR_CODE_SCHEMA,
      message: text,
    }),
    object({
      state: { const: 'ready' },
      instance_id: text,
      assistant: text,
      space: text,
      checked_at: nullable(time),
      overdue: bool,
      posting_failure: nullable(object({ code: ERROR_CODE_SCHEMA, since: time })),
      problems: array(
        object({
          instance_id: text,
          assistant: text,
          signal: choices('health', 'failing', 'error', 'warning', 'claim', 'refusal'),
          summary: text,
          opened_at: time,
          command: array(text),
        }),
      ),
    }),
    object({ state: { const: 'unknown' }, message: text }),
  ],
};
export const ALERTS_PASS_SCHEMA = {
  oneOf: [
    object({ state: choices('idle', 'busy') }),
    object({ state: { const: 'completed' }, announced: count, unread: array(text) }),
    object({ state: { const: 'unposted' }, code: ERROR_CODE_SCHEMA, message: text }),
  ],
};
export const STATUS_DATA_SCHEMA = object({
  instance_id: text,
  observed_at: time,
  phase,
  registry: object({ account: text, track: text, source_remote: text, deployed_commit: text }),
  operation,
  removal_in_progress: bool,
  release: releaseView,
  rollback: object({ available: bool, previous_commit: nullable(text), schema_moved: effect, reason: nullable(text) }),
  schema: object({
    central_fingerprint: nullable(text),
    session_fingerprint: nullable(text),
    latest_migration: nullable(text),
    reason: nullable(text),
  }),
  main_turn: object({
    provider: nullable(text),
    last: nullable(
      object({
        status: choices('completed', 'failed'),
        at: time,
        cause: nullable(choices('credentials', 'billing', 'unknown')),
      }),
    ),
    reason: nullable(text),
  }),
  connections: object({
    store: sealedStore,
    apps: nullable(
      array(
        object({
          name: text,
          host: text,
          origin: choices('principal', 'operator'),
          status: choices('connected', 'needs_reconnecting', 'not_connected'),
        }),
      ),
    ),
  }),
  probes,
  connectors: array(CONNECTOR_OBSERVATION_SCHEMA),
  alerts: ALERTS_DATA_SCHEMA,
});
export const CONNECTOR_LIST_SCHEMA = object({ connectors: array(CONNECTOR_OBSERVATION_SCHEMA) });
export const ALIAS_OPERATION_SCHEMA = object({ instance_id: text, pause }, ['instance_id']);
const webProvisioning = object({
  instance_id: text,
  outcome: choices('ready', 'pending', 'unsupported'),
  reason: nullable(text),
  message: nullable(text),
  changed: bool,
});
const catalogRetirement = object({
  instance_id: text,
  outcome: choices('retired', 'stopped', 'unconfirmed'),
  retired: nullable(count),
  remaining: nullable(count),
  message: text,
});
const catalogUninstall = {
  scope: { const: 'host' },
  outcome: choices('removed', 'pending'),
  reason: nullable(text),
  assistants: array(catalogRetirement),
};
export const CONNECTOR_OPERATION_SCHEMA = {
  oneOf: [
    object({
      name: { const: 'link' },
      scope: { const: 'host' },
      enabled: { const: true },
      version: text,
      installation_dir: text,
    }),
    object({ name: { const: 'link' }, enabled: { const: false }, ...catalogUninstall }),
    object({
      name: { const: 'shop' },
      scope: { const: 'host' },
      registered: { const: true },
      client_id: text,
      client_secret: bool,
      assistants: array(object({ ...shopRedirect, message: text })),
      operator_actions: array(text),
    }),
    object({ name: { const: 'shop' }, registered: { const: false }, ...catalogUninstall }),
    object({
      name: { const: 'github' },
      scope: { const: 'host' },
      registered: { const: true },
      client_id: text,
      client_secret: { const: true },
      assistants: array(object({ ...shopRedirect, message: text })),
      operator_actions: array(text),
    }),
    object({ name: { const: 'github' }, registered: { const: false }, ...catalogUninstall }),
    VOICE_OPERATION_SCHEMA,
    object({
      name: { const: 'web' },
      scope: { const: 'host' },
      installed: { const: true },
      changed: bool,
      assistants: array(webProvisioning),
    }),
    object({
      name: { const: 'web' },
      scope: { const: 'host' },
      installed: { const: false },
      outcome: choices('removed', 'pending'),
      changed: bool,
      reason: nullable(text),
      receipt_file: nullable(text),
      operator_actions: array(text),
    }),
  ],
};
const cleanup = object(
  { checkout: text, removed: array(text), incomplete: bool, error: object({ code: ERROR_CODE_SCHEMA, message: text }) },
  ['checkout', 'removed'],
);
const removalPreview = object({
  instanceId: text,
  checkout: text,
  gcpProject: text,
  gcpAccount: text,
  onecliProject: text,
});
const removal = object(
  {
    removed: array(
      choices(
        'whatsapp',
        'nanoclaw',
        'web',
        'chat-subscription',
        'login-key',
        'connections-key',
        'gcp-project',
        'onecli',
        'instance-files',
      ),
    ),
    abandoned: array(object({ resource: choices('gcp-project', 'chat-subscription', 'web'), evidence: text })),
    keyPolicyUnrestored: text,
    memberPolicyUnrestored: text,
    login_key: choices('removed', 'left_behind'),
    connections_key: choices('removed', 'left_behind'),
    alerts_turned_off: { const: true },
  },
  ['removed', 'abandoned'],
);
const updatePreview = object({
  instanceId: text,
  from: release,
  to: release,
  migrations: array(text),
  gateway: object({ current: text, release: text }),
  groupImages: array(object({ id: text, name: text })),
  agentRunnerLockChanged: bool,
  sessionSchemaChanged: bool,
});
const updated = object({ from: release, to: release, rollbackTarget: bool, signInNeeded: nullable(text) });
const assistantUpdate = {
  oneOf: [object({ kind: { const: 'updated' }, updated }), object({ kind: { const: 'completed' }, release })],
};
const turn = {
  oneOf: [
    object({ kind: { const: 'follow_ups' }, release }),
    object({ kind: { const: 'update' }, from: release, to: release, migrations: array(text) }, ['kind', 'from', 'to']),
  ],
};
const candidate = {
  oneOf: [
    object({ instanceId: text, eligible: { const: true }, turn }),
    object({ instanceId: text, eligible: { const: false }, reason: text }),
  ],
};
const plan = object({ toolCommit: text, candidates: array(candidate) });
const targets = array({
  oneOf: [
    object({ instance_id: text, outcome: { const: 'completed' }, update: assistantUpdate }),
    object({ instance_id: text, outcome: { const: 'skipped' }, reason: text }),
    object({ instance_id: text, outcome: choices('busy', 'failed', 'unattempted') }),
  ],
});
const discardedRows = object({ count, ids: array(text) });
const rollbackPreview = object({
  instanceId: text,
  from: release,
  to: release,
  snapshotAt: time,
  reason: choices('central_schema', 'session_schema', 'requested'),
  keptAt: text,
  discarded: object({
    inbound: discardedRows,
    rerun: discardedRows,
    taskFirings: discardedRows,
    redelivered: discardedRows,
    centralRows: array(object({ table: text, count })),
    files: object({ count, paths: array(text) }),
    orphanedAgents: array(text),
    jobAgents: array(object({ agent_group_id: text, messaging_group_id: text, state: text })),
  }),
});
const rollbackFacts = {
  kind: { const: 'rolled_back' },
  from: release,
  to: release,
  snapshotAt: time,
  signInNeeded: nullable(text),
};
const rollback = {
  oneOf: [
    object({ ...rollbackFacts, mode: { const: 'code_only' } }),
    object({ ...rollbackFacts, mode: { const: 'snapshot' }, keptAt: text }),
    object({ kind: { const: 'update_discarded' }, release, discarded: release }),
    object({ kind: choices('follow_ups_finished', 'declined'), release }),
  ],
};
const identity = { instance_id: text };
const common = {
  ...identity,
  connector_next_actions: array(nextAction),
  connector_pending: array(object({ name: choices(...CONNECTOR_NAMES, 'alerts'), reason: text, message: text })),
  cleanup,
  preparation: object({ bootstrap_manifest: choices('retained', 'unknown'), reservation: { const: 'unknown' } }),
};
export function operationDataSchema(command: string): ResultSchema {
  switch (command) {
    case 'create':
    case 'resume':
    case 'connect-google':
      return object({ ...common, pause }, []);
    case 'start':
    case 'stop':
    case 'restart':
      return object(
        {
          ...identity,
          service: object({
            action: { const: command },
            result:
              command === 'start'
                ? choices('started', 'already-running')
                : command === 'stop'
                  ? choices('stopped', 'already-stopped')
                  : choices('restarted', 'started'),
          }),
        },
        [],
      );
    case 'update':
      return object(
        {
          ...common,
          preview: updatePreview,
          staging: object({ retained: { const: true }, release }),
          update: assistantUpdate,
          plan,
          targets,
        },
        [],
      );
    case 'rollback':
      return object({ ...identity, preview: rollbackPreview, rollback }, []);
    case 'remove':
      return object({ ...identity, preview: removalPreview, removal }, []);
    case 'cleanup':
      return object({ cleanup }, []);
    default:
      throw new Error(`No operation data schema for ${command}`);
  }
}
export function managedResultSchema(data: ResultSchema): ResultSchema {
  return object({
    schema_version: { const: 1 },
    command: text,
    outcome: choices('succeeded', 'paused', 'failed', 'busy', 'cancelled'),
    changed: effect,
    data: nullable(data),
    error: nullable(object({ code: ERROR_CODE_SCHEMA, message: text })),
    next_actions: array({
      oneOf: [
        object({ kind: { const: 'command' }, argv: array(text) }),
        object({ kind: { const: 'external' }, instruction: text, url: text }, ['kind', 'instruction']),
      ],
    }),
    diagnostics: object({ run_log: text, step_log: text }, []),
  });
}

const logFacts = { time, kind: text, release: text, session: text };
export const LOGS_DATA_SCHEMA = object(
  {
    instance_id: text,
    since: time,
    unreadable_calls: count,
    tool_log: { type: 'boolean' },
    entries: array({
      oneOf: [
        object(
          {
            ...logFacts,
            kind: { const: 'log' },
            level: choices('warn', 'error', 'fatal'),
            text,
            at: text,
            error_class: text,
            code: text,
          },
          ['time', 'kind', 'level', 'text'],
        ),
        object(
          {
            ...logFacts,
            kind: { const: 'answer' },
            role: text,
            action: text,
            ok: bool,
            code: text,
            status: text,
            duration_ms: count,
          },
          ['time', 'kind', 'role', 'action', 'ok'],
        ),
        object({ ...logFacts, kind: { const: 'outcome' }, area: text, code: text }, ['time', 'kind', 'area', 'code']),
        object({
          time,
          kind: { const: 'call' },
          session: text,
          tool: text,
          outcome: choices('ok', 'failed', 'denied'),
          duration_ms: count,
        }),
      ],
    }),
  },
  ['instance_id', 'since', 'unreadable_calls', 'entries'],
);
export const LESSONS_DATA_SCHEMA = object({
  instance_id: text,
  lessons: array(
    object({ id: text, text, status: choices('queued', 'accepted', 'folded', 'declined'), created_at: time }),
  ),
});
