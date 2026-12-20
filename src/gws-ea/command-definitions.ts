import { CONNECTOR_CATALOG, CONNECTOR_ACTIONS, type ConnectorName, type ConnectorAction } from './connectors.js';
import {
  managedResultSchema,
  operationDataSchema,
  LIST_DATA_SCHEMA,
  STATUS_DATA_SCHEMA,
  CONNECTOR_OBSERVATION_SCHEMA,
  CONNECTOR_LIST_SCHEMA,
  CONNECTOR_OPERATION_SCHEMA,
  ALIAS_OPERATION_SCHEMA,
  ALERTS_DATA_SCHEMA,
  ALERTS_PASS_SCHEMA,
  LESSONS_DATA_SCHEMA,
  LOGS_DATA_SCHEMA,
  SHARE_DATA_SCHEMA,
} from './result-schema.js';
export type AttemptCommand =
  'create' | 'resume' | 'connect-google' | 'start' | 'stop' | 'restart' | 'update' | 'rollback' | 'remove' | 'cleanup';

export type CommandHandler =
  | { readonly kind: 'attempt'; readonly command: AttemptCommand }
  | { readonly kind: 'observation'; readonly command: 'list' | 'status' | 'logs' | 'lessons' }
  | { readonly kind: 'native'; readonly command: 'ncl' }
  | { readonly kind: 'whatsapp'; readonly command: 'link' | 'unlink' | 'status' }
  | { readonly kind: 'connector'; readonly command: 'list' }
  | { readonly kind: 'connector'; readonly command: ConnectorAction; readonly name: ConnectorName }
  | { readonly kind: 'alias' }
  | { readonly kind: 'alerts'; readonly command: 'show' | 'set' | 'off' | 'run' }
  | { readonly kind: 'share' }
  | { readonly kind: 'discovery'; readonly command: 'help' | 'schema' | 'completion' | 'version' };

export type OutputMode = 'human' | 'json' | 'native' | 'shell';
export type ResultSchema = Readonly<Record<string, unknown>>;

interface OptionBase {
  readonly name: string;
  readonly description: string;
  readonly required?: boolean;
  readonly repeatable?: boolean;
}

export type OptionDefinition =
  | (OptionBase & { readonly type: 'boolean'; readonly short?: string })
  | (OptionBase & {
      readonly type: 'string';
      readonly valueName: string;
      readonly valueKind?: 'file';
      readonly choices?: readonly string[];
    });

export interface ArgumentDefinition {
  readonly name: string;
  readonly description: string;
  readonly required?: boolean;
  readonly variadic?: boolean;
  readonly choices?: readonly string[];
}

export interface CommandDefinition {
  readonly path: readonly string[];
  readonly summary: string;
  readonly group: 'Assistants' | 'Service' | 'Advanced' | 'Connectors' | 'Discovery';
  readonly handler: CommandHandler;
  readonly options: readonly OptionDefinition[];
  readonly arguments?: readonly ArgumentDefinition[];
  readonly scope:
    'new-assistant' | 'assistant' | 'registry' | 'assistant-or-registry' | 'tool-checkout' | 'host' | 'local-interface';
  readonly effects: readonly string[];
  readonly prerequisites: readonly string[];
  readonly recovery: readonly string[];
  readonly examples: readonly string[];
  readonly outputModes: readonly OutputMode[];
  readonly resultSchema: ResultSchema;
  readonly passThrough?: boolean;
}

const value = (
  name: string,
  valueName: string,
  description: string,
  required = false,
): Extract<OptionDefinition, { readonly type: 'string' }> => ({
  name,
  type: 'string',
  valueName,
  description,
  required,
});
const flag = (name: string, description: string): OptionDefinition => ({ name, type: 'boolean', description });
const id = value('id', 'instance_id', 'The full assistant ID; never inferred from the registry.', true);
const yes = flag('yes', "Supply this command's defined confirmation; never substitutes for OAuth consent.");
const secrets: OptionDefinition = {
  ...value('secrets-file', 'file', 'Owner-only file under the config root containing GWS_EA_PROVIDER_CREDENTIAL.'),
  valueKind: 'file',
};
const googleClient: OptionDefinition = {
  ...value('google-client-file', 'file', "Desktop OAuth client downloaded for the assistant's Google sign-in."),
  valueKind: 'file',
};
const aliasOptions: readonly OptionDefinition[] = [
  flag('alias-added', 'Confirm the offered web alias is added in the Google Admin console.'),
  flag('alias-taken', 'The Admin console refused the offered web alias as already in use; offer the next name.'),
  value('alias', 'name', "Use this name, or whole address, for the assistant's web alias instead of the offered one."),
];
const operatorEmail = value(
  'operator-email',
  'email',
  "Your own address, saying this is your assistant: alerts about every assistant here then go to you. Must be its principal's Google Chat address.",
);
const managedModes = ['human', 'json'] as const;
const nativeResult: ResultSchema = {
  type: 'string',
  description: 'Raw delegated output; the child owns its exit contract.',
};
const observationPrerequisites = ['A readable managed registry; observations never repair runtime state.'];
const assistantPrerequisites = ["An explicitly named managed assistant and the command's recorded resources."];

export const COMMON_OPTIONS: readonly OptionDefinition[] = [
  {
    name: 'help',
    type: 'boolean',
    short: 'h',
    description: 'Show help for the selected command without runtime setup.',
  },
  flag('json', 'Emit the command result as JSON; unavailable for native output and shell completion.'),
  flag('no-input', 'Do not prompt or launch a browser; report human prerequisites.'),
  flag('quiet', 'Suppress progress while retaining results and errors.'),
];

export const COMMAND_DEFINITIONS: readonly CommandDefinition[] = [
  ...(['link', 'unlink', 'status'] as const).map((command): CommandDefinition => ({
    path: ['whatsapp', command],
    group: 'Service',
    handler: { kind: 'whatsapp', command },
    scope: 'assistant',
    summary:
      command === 'link'
        ? 'Link the assistant’s own WhatsApp number with a pairing code.'
        : command === 'unlink'
          ? 'Unlink WhatsApp and remove the principal’s WhatsApp binding.'
          : 'Show the assistant’s WhatsApp link state.',
    options: [
      id,
      ...(command === 'link'
        ? [
            value('number', 'e164', 'The assistant’s own WhatsApp number, with country code.'),
            value(
              'principal-number',
              'e164',
              'The principal’s WhatsApp number, with country code. Omit both numbers for a re-link.',
            ),
          ]
        : []),
    ],
    effects:
      command === 'status'
        ? ['Reads the running host’s link state.']
        : command === 'link'
          ? [
              'Claims the assistant’s number and opens one pairing connection. The principal then proves their number with a binding code.',
            ]
          : ['Logs out and deletes the auth store and binding, retaining account-scoped contact refusals and locks.'],
    prerequisites: [...assistantPrerequisites, 'A running assistant host.'],
    recovery: ['Re-link needs no numbers restated; changed numbers require unlink and a fresh binding proof.'],
    examples: [
      `gws-ea whatsapp ${command} --id <instance_id>${command === 'link' ? ' --number +15550000000 --principal-number +447700900123' : ''}`,
    ],
    outputModes: ['human', 'json'],
    resultSchema: managedResultSchema({
      type: 'object',
      properties: {
        state: { enum: ['unlinked', 'linking', 'connected', 'needs-relink'] },
        number: { type: 'string' },
        principal: {
          type: 'object',
          properties: { lid: { type: 'string' }, phoneJid: { type: 'string' } },
          required: ['lid'],
          additionalProperties: false,
        },
        bindingPending: { type: 'boolean' },
        pairingCode: { type: 'string' },
      },
      required: ['state'],
      additionalProperties: false,
    }),
  })),
  {
    path: ['create'],
    group: 'Assistants',
    handler: { kind: 'attempt', command: 'create' },
    summary: 'Provision one assistant and verify its conversation path.',
    scope: 'new-assistant',
    options: [
      ...aliasOptions,
      flag('skip-alias', 'Skip optional web alias setup; configure it later with gws-ea alias.'),
      value('track', 'track', 'Release track: prod by default, or dogfood; other tracks require --source-remote.'),
      value('source-remote', 'remote', 'Repository holding this committed tool release.'),
      value('google-account', 'email', 'Operator Google Cloud account.'),
      value('assistant-first-name', 'name', 'Assistant first name.'),
      value('assistant-last-name', 'name', 'Assistant last name.'),
      value('assistant-workspace-email', 'email', "Assistant's own Google Workspace email."),
      value('principal-first-name', 'name', 'Principal first name.'),
      value('principal-last-name', 'name', 'Principal last name.'),
      { ...value('principal-email', 'email', 'One address the principal uses, in input order.'), repeatable: true },
      value('principal-chat-email', 'email', 'Principal address used for Google Chat; needed with several addresses.'),
      value('principal-timezone', 'iana', 'Principal IANA timezone.'),
      operatorEmail,
      value('provider', 'id', 'Installed agent provider.'),
      secrets,
    ],
    effects: [
      "Deploys this tool's own committed, clean release on the selected track.",
      'Automatically removes a stray NanoClaw install from this authoring checkout, within its existing ownership rules.',
      'Reserves owned resources and journals provisioning; creation can pause for a person.',
    ],
    prerequisites: [
      'Supported host, Docker, Google Cloud and Workspace access, and provider credentials.',
      '--google-account is the operator managing Cloud resources; --assistant-workspace-email is the assistant account receiving mail and Chat.',
      '--principal-email names the person served, once per address; --principal-chat-email selects their Chat address from that list.',
      '--provider selects the agent runtime; its credential identity is independent of the Google identities.',
    ],
    recovery: [
      'Continue the creation journal with resume --id <instance_id>; inspect with status or tear down with remove.',
    ],
    examples: ['gws-ea create', 'gws-ea create --track=dogfood --principal-email=principal@example.com'],
    outputModes: managedModes,
    resultSchema: managedResultSchema(operationDataSchema('create')),
  },
  {
    path: ['list'],
    group: 'Assistants',
    handler: { kind: 'observation', command: 'list' },
    summary: 'Observe every managed assistant from local registry state.',
    scope: 'registry',
    options: [],
    effects: ['Read-only observation; never repairs an assistant.'],
    prerequisites: observationPrerequisites,
    recovery: ['Inspect an assistant with status --id <instance_id>.'],
    examples: ['gws-ea list', 'gws-ea --json list'],
    outputModes: managedModes,
    resultSchema: managedResultSchema(LIST_DATA_SCHEMA),
  },
  {
    path: ['status'],
    group: 'Assistants',
    handler: { kind: 'observation', command: 'status' },
    summary: 'Observe one assistant, its operation, and runtime health.',
    scope: 'assistant',
    options: [id, flag('details', 'Include technical probes, fingerprints, and diagnostics.')],
    effects: ['Read-only live probes; degraded health still returns success after observation.'],
    prerequisites: observationPrerequisites,
    recovery: ["Use the observed operation's continuation or recovery action."],
    examples: ['gws-ea status --id <instance_id> --json'],
    outputModes: managedModes,
    resultSchema: managedResultSchema(STATUS_DATA_SCHEMA),
  },
  {
    path: ['resume'],
    group: 'Assistants',
    handler: { kind: 'attempt', command: 'resume' },
    summary: 'Continue an existing creation journal.',
    scope: 'assistant',
    options: [
      id,
      flag('chat-configured', 'Confirm the offered Chat configuration step.'),
      value('billing-account', 'id', 'Billing account offered by a provisioning pause.'),
      googleClient,
      ...aliasOptions,
      flag('skip-alias', 'Skip optional web alias setup; configure it later with gws-ea alias.'),
      secrets,
    ],
    effects: [
      'Continues journaled provisioning and its pending human step.',
      "Then asks the operator to confirm the enabled browser's web alias is added.",
    ],
    prerequisites: assistantPrerequisites,
    recovery: ["Rerun resume with the pause's supplied inputs, or remove the partially created assistant."],
    examples: ['gws-ea resume --id <instance_id> --chat-configured', 'gws-ea resume --id <instance_id> --alias-added'],
    outputModes: managedModes,
    resultSchema: managedResultSchema(operationDataSchema('resume')),
  },
  {
    path: ['connect-google'],
    group: 'Assistants',
    handler: { kind: 'attempt', command: 'connect-google' },
    summary: "Connect or repair the assistant's own Google authorization.",
    scope: 'assistant',
    options: [id, googleClient, secrets],
    effects: ['Signs the assistant in as its own account; safe to rerun.'],
    prerequisites: assistantPrerequisites,
    recovery: ['Rerun with the supplied Google client file and complete the offered consent step.'],
    examples: ['gws-ea connect-google --id <instance_id> --google-client-file <file>'],
    outputModes: managedModes,
    resultSchema: managedResultSchema(operationDataSchema('connect-google')),
  },
  ...(['start', 'stop', 'restart'] as const).map((command): CommandDefinition => ({
    path: [command],
    group: 'Service',
    handler: { kind: 'attempt', command },
    summary: `${command[0].toUpperCase()}${command.slice(1)} the assistant's recorded host service.`,
    scope: 'assistant',
    options: [id],
    effects:
      command === 'stop'
        ? [
            'Turns the assistant off: disables its service, then stops its host, agent containers, and credential vault.',
            'It stays off through logins, reboots, and Docker restarts until gws-ea start or restart.',
            'Update and rollback refuse an assistant that is off.',
          ]
        : [
            'Turns an assistant that is off back on: brings its credential vault up, then enables its service.',
            'Controls the recorded host service and verifies host readiness.',
          ],
    prerequisites: assistantPrerequisites,
    recovery: ['Inspect status and logs for the explicitly named assistant.'],
    examples: [`gws-ea ${command} --id <instance_id>`],
    outputModes: managedModes,
    resultSchema: managedResultSchema(operationDataSchema(command)),
  })),
  {
    path: ['update'],
    group: 'Assistants',
    handler: { kind: 'attempt', command: 'update' },
    summary: 'Deploy this committed tool release to one or every eligible assistant.',
    scope: 'assistant-or-registry',
    options: [
      { ...id, required: false },
      flag('all', 'Update all assistants sequentially on their own track and repository; exclusive with --id.'),
      value('track', 'track', 'Move one assistant to another release track.'),
      value('source-remote', 'remote', 'Move one assistant to another repository.'),
      yes,
    ],
    effects: [
      'Automatically removes a stray NanoClaw install from this authoring checkout, within its existing ownership rules.',
      'Single-assistant update stages a release before confirmation; then stops briefly, switches, verifies, and retains the previous release.',
      '--all shows the plan before staging, asks once unless --yes is supplied, and pins one target for sequential rollout.',
    ],
    prerequisites: [
      'Pass --id or --all; --all rejects --track and --source-remote.',
      'Tool checkout must be committed and clean; target assistants must satisfy update readiness.',
    ],
    recovery: [
      'Rerun update to continue a cut-short operation or retry follow-ups; rollback uses the retained previous release.',
    ],
    examples: ['gws-ea update --id <instance_id> --yes', 'gws-ea update --all --yes'],
    outputModes: managedModes,
    resultSchema: managedResultSchema(operationDataSchema('update')),
  },
  {
    path: ['rollback'],
    group: 'Assistants',
    handler: { kind: 'attempt', command: 'rollback' },
    summary: 'Return to the retained previous release.',
    scope: 'assistant',
    options: [id, flag('snapshot', 'Restore the pre-update snapshot and explicitly discard post-snapshot data.'), yes],
    effects: [
      'Keeps messages since the update unless a schema change or --snapshot requires restoring the pre-update snapshot.',
      'Shows discarded data before snapshot confirmation.',
    ],
    prerequisites: [...assistantPrerequisites, 'A retained previous release belonging to this assistant.'],
    recovery: ['Rerun rollback to continue it; an unfinished update can also be reverted.'],
    examples: ['gws-ea rollback --id <instance_id>', 'gws-ea rollback --id <instance_id> --snapshot --yes'],
    outputModes: managedModes,
    resultSchema: managedResultSchema(operationDataSchema('rollback')),
  },
  {
    path: ['remove'],
    group: 'Assistants',
    handler: { kind: 'attempt', command: 'remove' },
    summary: "Tear down this assistant's owned resources, including partial creation.",
    scope: 'assistant',
    options: [
      id,
      yes,
      value(
        'abandon',
        'gcp-project,chat-subscription,web',
        'Explicit owned external resources removal may leave behind when they cannot be observed. Web abandonment retains exact cleanup evidence.',
      ),
    ],
    effects: [
      'Removes only recorded owned resources; external resource abandonment must be explicit.',
      'Deletes the saved-login and connected-apps Keychain keys after the host stops; an unreachable key is reported as left behind without failing removal.',
    ],
    prerequisites: [...assistantPrerequisites],
    recovery: ['Rerun removal to continue its retained journal after fixing the stated blocker.'],
    outputModes: managedModes,
    examples: ['gws-ea remove --id <instance_id> --yes'],
    resultSchema: managedResultSchema(operationDataSchema('remove')),
  },
  {
    path: ['lessons'],
    group: 'Assistants',
    handler: { kind: 'observation', command: 'lessons' },
    summary: 'Read the assistant’s craft lessons and their review status.',
    scope: 'assistant',
    options: [id],
    effects: ['Read-only local observation; works while the host is stopped and never repairs state.'],
    prerequisites: observationPrerequisites,
    recovery: ['Update the assistant if it has no lessons store yet.'],
    examples: ['gws-ea lessons --id <instance_id> --json'],
    outputModes: managedModes,
    resultSchema: managedResultSchema(LESSONS_DATA_SCHEMA),
  },
  {
    path: ['logs'],
    group: 'Advanced',
    handler: { kind: 'observation', command: 'logs' },
    summary: 'Show what the assistant did and what went wrong, without anything anyone wrote.',
    scope: 'assistant',
    options: [
      id,
      flag('errors', 'Show only warnings, errors, refusals and failed tool calls.'),
      value(
        'since',
        'time',
        'A span such as 6h or 2d, or a local time such as 2026-12-18T09:30; the last day by default.',
      ),
      value('session', 'reference', 'One session, with its tool calls in order, as an alert or entry names it.'),
      flag('follow', 'Keep showing entries as the host records them.'),
      flag(
        'raw',
        "Stream the host's own log, or with --session print one conversation. Both can hold what people wrote, so they open only for your own assistant, one with no principal yet, or a conversation its principal agreed to share.",
      ),
    ],
    effects: ['Reads local records; works while the host is stopped and never repairs state.'],
    prerequisites: [...assistantPrerequisites, 'A release that keeps a content-free log.'],
    recovery: ['Update the assistant if its release keeps no content-free log yet.'],
    examples: [
      'gws-ea logs --id <instance_id> --errors --since 2d',
      'gws-ea logs --id <instance_id> --session <reference>',
    ],
    outputModes: ['human', 'json', 'native'],
    resultSchema: managedResultSchema(LOGS_DATA_SCHEMA),
  },
  {
    path: ['logs', 'share'],
    group: 'Advanced',
    handler: { kind: 'share' },
    summary: 'Ask the principal to let you read one conversation, or see what they answered.',
    scope: 'assistant',
    options: [
      id,
      value('session', 'reference', 'The session, as an alert or log entry names it.', true),
      value('from', 'time', 'Where the window starts, in local time, such as 2026-12-18T09:30.', true),
      value('to', 'time', 'Where it ends: in the past, and at most 48 hours after the start.', true),
    ],
    effects: [
      'Sends the principal one card from their assistant, naming the conversation and the window.',
      'If they agree, gws-ea logs --raw --session shows that window for 7 days; a decline or no answer shows nothing.',
    ],
    prerequisites: [...assistantPrerequisites, 'The assistant is running.'],
    recovery: ['Run it again with the same times to see the answer; it never sends a second card while one is open.'],
    examples: [
      'gws-ea logs share --id <instance_id> --session <reference> --from 2026-12-18T09:00 --to 2026-12-18T13:00',
    ],
    outputModes: managedModes,
    resultSchema: managedResultSchema(SHARE_DATA_SCHEMA),
  },
  {
    path: ['ncl'],
    group: 'Advanced',
    handler: { kind: 'native', command: 'ncl' },
    summary: "Invoke the assistant's native NanoClaw administration CLI.",
    scope: 'assistant',
    options: [id],
    arguments: [
      { name: 'ncl arguments', description: 'Child arguments after -- are passed through unchanged.', variadic: true },
    ],
    passThrough: true,
    effects: [
      'The delegated ncl command owns its actions, output, and interactive behavior; outer --no-input does not control the child.',
    ],
    prerequisites: [...assistantPrerequisites, 'Created runtime and its native ncl executable.'],
    recovery: ["Use ncl's own help and flags for delegated command behavior."],
    examples: ['gws-ea ncl --id <instance_id> -- groups list --json'],
    outputModes: ['native'],
    resultSchema: nativeResult,
  },
  {
    path: ['cleanup'],
    group: 'Advanced',
    handler: { kind: 'attempt', command: 'cleanup' },
    summary: 'Remove a stray NanoClaw install from this tool checkout.',
    scope: 'tool-checkout',
    options: [],
    effects: [
      'Applies existing narrow ownership rules to the authoring checkout; create and update also perform this cleanup.',
    ],
    prerequisites: ['The launcher identifies the tool checkout and supplies its service helpers.'],
    recovery: ['Fix a reported ownership or teardown blocker, then rerun cleanup.'],
    examples: ['gws-ea cleanup'],
    outputModes: managedModes,
    resultSchema: managedResultSchema(operationDataSchema('cleanup')),
  },
  {
    path: ['connectors', 'list'],
    group: 'Connectors',
    handler: { kind: 'connector', command: 'list' },
    summary: 'List optional connectors, their scope and locally recorded setup.',
    scope: 'host',
    options: [],
    effects: ['Read-only local records; no asset hashing, provider calls or readiness probes.'],
    prerequisites: observationPrerequisites,
    recovery: ['Use connectors show or check for the named connector.'],
    examples: ['gws-ea connectors list --json'],
    outputModes: managedModes,
    resultSchema: managedResultSchema(CONNECTOR_LIST_SCHEMA),
  },
  ...CONNECTOR_CATALOG.flatMap((connector) =>
    CONNECTOR_ACTIONS.map((command): CommandDefinition => ({
      path: ['connectors', command, connector.name],
      group: 'Connectors',
      handler: { kind: 'connector', command, name: connector.name },
      summary: `${command === 'install' ? 'Set up' : command === 'uninstall' ? 'Remove' : command === 'check' ? 'Verify' : 'Inspect'} ${connector.name}. ${connector.summary}`,
      scope: command === 'show' || command === 'check' ? 'assistant-or-registry' : 'host',
      options: connector.options[command],
      effects: [
        ...connector.effects[command],
        `Installation: ${connector.scope.installation}; configuration: ${connector.scope.configuration}; resources: ${connector.scope.resources}.`,
        connector.account,
        connector.scope.access,
      ],
      prerequisites: connector.prerequisites,
      recovery: [
        `Inspect the reported reason; rerun gws-ea connectors ${command === 'uninstall' ? 'uninstall' : 'install'} ${connector.name} to continue setup or cleanup.`,
      ],
      examples:
        connector.name === 'web' && command === 'install'
          ? [
              'gws-ea connectors install web --account ACCOUNT_ID --team TEAM_NAME --zone ZONE_ID',
              'gws-ea connectors install web --account ACCOUNT_ID --team TEAM_NAME --zone ZONE_ID --credential-file ~/.config/gws-ea/cloudflare-api-token --no-input',
              'gws-ea connectors install web',
            ]
          : connector.name === 'shop' && command === 'install'
            ? [
                'gws-ea connectors install shop --client-id CLIENT_ID',
                'gws-ea connectors install shop --client-id CLIENT_ID --client-secret-file ~/.config/gws-ea/shop-client-secret',
              ]
            : [`gws-ea connectors ${command} ${connector.name}`],
      outputModes: managedModes,
      resultSchema: managedResultSchema(
        command === 'show' || command === 'check' ? CONNECTOR_OBSERVATION_SCHEMA : CONNECTOR_OPERATION_SCHEMA,
      ),
    })),
  ),
  {
    path: ['alias'],
    group: 'Assistants',
    handler: { kind: 'alias' },
    summary: 'Set or confirm the assistant’s optional web identity alias.',
    scope: 'assistant',
    options: [id, ...aliasOptions],
    effects: ['Claims a proposed address and records it only after the operator confirms adding it in Google Admin.'],
    prerequisites: assistantPrerequisites,
    recovery: ['Rerun alias with the reported alias confirmation or a new candidate.'],
    examples: ['gws-ea alias --id <instance_id>', 'gws-ea alias --id <instance_id> --alias-added'],
    outputModes: managedModes,
    resultSchema: managedResultSchema(ALIAS_OPERATION_SCHEMA),
  },
  {
    path: ['alerts'],
    group: 'Assistants',
    handler: { kind: 'alerts', command: 'show' },
    summary: 'Show which assistant sends you alerts, what is still wrong, and whether the checks run.',
    scope: 'host',
    options: [],
    effects: ['Read-only local records; never asks Google.'],
    prerequisites: [],
    recovery: ['Follow the next action it names.'],
    examples: ['gws-ea alerts', 'gws-ea alerts --json'],
    outputModes: managedModes,
    resultSchema: managedResultSchema(ALERTS_DATA_SCHEMA),
  },
  {
    path: ['alerts', 'set'],
    group: 'Assistants',
    handler: { kind: 'alerts', command: 'set' },
    summary: 'Choose your own assistant and create its Google Chat space for alerts.',
    scope: 'assistant',
    options: [id, operatorEmail],
    effects: [
      "Alerts about every assistant on this machine go to this assistant's principal, and its raw logs open without asking.",
      'Creates one Google Chat space as the assistant, with its principal in it; the assistant does not read or answer there.',
      'Choosing another assistant creates a new space under it and leaves the earlier space as it is.',
    ],
    prerequisites: [...assistantPrerequisites, 'Without a terminal, --operator-email.'],
    recovery: ['Rerun it to finish a setup that stopped; it never creates a second space for the same choice.'],
    examples: [
      'gws-ea alerts set --id <instance_id>',
      'gws-ea alerts set --id <instance_id> --operator-email principal@example.com',
    ],
    outputModes: managedModes,
    resultSchema: managedResultSchema(ALERTS_DATA_SCHEMA),
  },
  {
    path: ['alerts', 'off'],
    group: 'Assistants',
    handler: { kind: 'alerts', command: 'off' },
    summary: 'Stop sending alerts.',
    scope: 'host',
    options: [],
    effects: ['Forgets the chosen assistant; its Google Chat space stays until someone deletes it.'],
    prerequisites: [],
    recovery: ['Turn alerts on again with gws-ea alerts set --id <instance_id>.'],
    examples: ['gws-ea alerts off'],
    outputModes: managedModes,
    resultSchema: managedResultSchema(ALERTS_DATA_SCHEMA),
  },
  {
    path: ['alerts', 'run'],
    group: 'Advanced',
    handler: { kind: 'alerts', command: 'run' },
    summary: 'Check every assistant once and post what changed; a scheduled job runs this every five minutes.',
    scope: 'host',
    options: [],
    effects: ['Reads health and content-free records, and posts at most one message in the alerts space.'],
    prerequisites: ['Alerts are on.'],
    recovery: ['Nothing is lost when it stops: the next check works out the same news again.'],
    examples: ['gws-ea alerts run'],
    outputModes: managedModes,
    resultSchema: managedResultSchema(ALERTS_PASS_SCHEMA),
  },
  ...(['help', 'schema'] as const).map((command): CommandDefinition => ({
    path: [command],
    group: 'Discovery',
    handler: { kind: 'discovery', command },
    scope: 'local-interface',
    options: [],
    arguments: [{ name: 'command path', description: 'Optional exact command path to discover.', variadic: true }],
    summary:
      command === 'help'
        ? 'Explain the root interface or a selected command.'
        : 'Describe accepted commands and results as JSON.',
    effects: ['Reads only local interface definitions.'],
    prerequisites: command === 'schema' ? ['Pass --json.'] : [],
    recovery: ['Use an accepted command path.'],
    examples: [`gws-ea ${command} update${command === 'schema' ? ' --json' : ''}`],
    outputModes: command === 'help' ? ['human'] : ['json'],
    resultSchema:
      command === 'help'
        ? { type: 'string', description: 'Command help text.' }
        : {
            type: 'object',
            properties: { schema_version: { const: 1 }, commands: { type: 'array', items: { type: 'object' } } },
            required: ['schema_version', 'commands'],
          },
  })),
  {
    path: ['completion'],
    group: 'Discovery',
    handler: { kind: 'discovery', command: 'completion' },
    summary: 'Generate shell completion from the accepted grammar.',
    scope: 'local-interface',
    options: [],
    arguments: [
      {
        name: 'shell',
        description: 'Shell to generate completion for.',
        required: true,
        choices: ['zsh', 'bash', 'fish'],
      },
    ],
    effects: ['Prints a shell script; does not install or execute it.'],
    prerequisites: [],
    recovery: ['Select zsh, bash, or fish.'],
    examples: ['gws-ea completion zsh'],
    outputModes: ['shell'],
    resultSchema: { type: 'string', description: 'Shell completion script.' },
  },
  {
    path: ['--version'],
    group: 'Discovery',
    handler: { kind: 'discovery', command: 'version' },
    summary: 'Identify the tool package release and exact revision when available.',
    scope: 'local-interface',
    options: [],
    effects: ["Reads tool checkout metadata; this is distinct from an assistant's deployed release."],
    prerequisites: [],
    recovery: [],
    examples: ['gws-ea --version'],
    outputModes: ['human', 'json'],
    resultSchema: {
      type: 'object',
      properties: { tool: { const: 'gws-ea' }, version: { type: 'string' }, revision: { type: ['string', 'null'] } },
      required: ['tool', 'version', 'revision'],
    },
  },
];

export function optionsFor(command: CommandDefinition): readonly OptionDefinition[] {
  return [
    ...command.options,
    ...COMMON_OPTIONS.filter((option) => option.name !== 'json' || command.outputModes.includes('json')),
  ];
}

export function findCommand(path: readonly string[]): CommandDefinition | undefined {
  return COMMAND_DEFINITIONS.find(
    (command) => command.path.length === path.length && command.path.every((part, index) => part === path[index]),
  );
}

/** A prefix of registered command paths, such as `capabilities`; a command at the exact path takes precedence. */
export interface CommandNamespace {
  readonly path: readonly string[];
  readonly commands: readonly CommandDefinition[];
}
export type DiscoveryTarget = CommandDefinition | CommandNamespace;
export function findNamespace(path: readonly string[]): CommandNamespace | undefined {
  const commands = COMMAND_DEFINITIONS.filter(
    (command) => command.path.length > path.length && path.every((part, index) => command.path[index] === part),
  );
  return path.length > 0 && commands.length > 0 ? { path, commands } : undefined;
}
