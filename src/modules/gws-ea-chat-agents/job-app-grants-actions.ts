/**
 * Main's chat path for granting and revoking per-job access to principal-connected
 * catalog apps (`grant_job_app`, `revoke_job_app`).
 *
 * `grant_job_app` is always held for the principal's explicit approval card naming
 * the job chat, app, exact repository/project scope, and exact tools. The approval
 * binds the live app ID, credential generation, and pinned tool definition hashes,
 * and re-verifies all of them under the app lock before activating the grant.
 *
 * `revoke_job_app` tightens access immediately without requiring a new approval card.
 */
import { quoteForCard } from '../../card-text.js';
import {
  ActionRefusal,
  actionOf,
  answeredGuard,
  answeringAction,
  forbidden,
  invalidArgs,
  requestIdOf,
  writeActionResponse,
} from '../../cli/delivery-action.js';
import type { ResponseFrame } from '../../cli/frame.js';
import { getDb } from '../../db/connection.js';
import { getMessagingGroup } from '../../db/messaging-groups.js';
import type { DeliveryGuardSpec, GuardedDeliveryHandler } from '../../delivery-guard.js';
import { reenterGuardedDeliveryAction, registerDeliveryAction } from '../../delivery.js';
import { ALLOW, DENY, HOLD, defineGuardedAction, type GuardDecision, type GuardInput } from '../../guard/index.js';
import { hasControlCharacters, isRecord } from '../../gws-ea/validation.js';
import { log } from '../../log.js';
import { clearOutbox, withExistingMailboxSession } from '../../session-manager.js';
import type { PendingApproval, Session } from '../../types.js';
import { registerApprovalHandler, requestApproval } from '../approvals/index.js';
import { getChat } from '../gws-ea-chats/db.js';
import { canonicalCatalogEntryFor, catalogEntry } from '../gws-ea-connections/catalog.js';
import { withAppLock } from '../gws-ea-connections/locks.js';
import { getAppRelay } from '../gws-ea-connections/relay.js';
import { ConnectionsStoreError, getConnectionsStore, type ConnectionsStore } from '../gws-ea-connections/store.js';
import { principalApproverUserId, readMainAgentGroupId } from '../gws-ea-profile/db.js';
import { writeNoteForMain, type NoteForMain, type NoteForMainResult } from '../gws-ea-profile/main-note.js';
import { getJobAgent, getJobAgentForChat } from './jobs.js';
import {
  formatJobAppScopeLines,
  isJobGrantableCatalog,
  parseAndValidateJobAppGrantSpec,
  type JobAppScope,
} from './job-app-grants-scope.js';
import { activateJobAppGrant, revokeJobAppGrant } from './job-app-grants.js';

export const GRANT_JOB_APP_ACTION = 'grant_job_app';
export const REVOKE_JOB_APP_ACTION = 'revoke_job_app';

const GRANT_APPROVAL_BOUND_FIELDS = [
  'jobAgentGroupId',
  'appId',
  'serverKey',
  'catalogId',
  'grantGeneration',
  'baseGrantRevision',
  'toolHashes',
] as const;

const GRANT_FIELDS: ReadonlySet<string> = new Set([
  'action',
  'requestId',
  'chat',
  'app',
  'tools',
  'scope',
  'reason',
  ...GRANT_APPROVAL_BOUND_FIELDS,
]);

const REVOKE_FIELDS: ReadonlySet<string> = new Set(['action', 'requestId', 'chat', 'app']);

export interface JobAppGrantActionDependencies {
  readonly store: () => Promise<ConnectionsStore>;
  readonly pinApp?: (appId: string) => Promise<void>;
  readonly writeNote?: (note: NoteForMain) => Promise<NoteForMainResult>;
}

async function principalHold({ actor, grant }: GuardInput, what: string): Promise<GuardDecision> {
  if (actor.kind !== 'agent' || actor.agentGroupId !== (await readMainAgentGroupId())) {
    return DENY(`Only main may ${what}.`);
  }
  const principal = await principalApproverUserId();
  if (!principal) return DENY(`No verified principal can approve this, so main cannot ${what} now.`);
  if (grant && grant.approver_user_id !== principal) return DENY(`Only the current principal may let main ${what}.`);
  return HOLD(`The principal approves each request to ${what}.`, principal);
}

const coversExactRequest = (grant: PendingApproval, input: GuardInput): boolean =>
  grant.payload === JSON.stringify(input.payload);

export const grantJobAppGuard = defineGuardedAction({
  action: 'gws_ea_chat_agents.grant_job_app',
  grantActionName: GRANT_JOB_APP_ACTION,
  grantCoversRequest: coversExactRequest,
  decide: (input) => principalHold(input, 'grant a job agent access to a connected app'),
});

export const revokeJobAppGuard = defineGuardedAction({
  action: 'gws_ea_chat_agents.revoke_job_app',
  async decide({ actor }) {
    return actor.kind === 'agent' && actor.agentGroupId === (await readMainAgentGroupId())
      ? ALLOW('Main may immediately revoke a job agent’s app access.')
      : DENY('Only main may revoke a job agent’s app access.');
  },
});

function fieldsOnly(content: Record<string, unknown>, allowed: ReadonlySet<string>, takes: string): void {
  if (Object.keys(content).some((key) => !allowed.has(key))) {
    throw invalidArgs(`The request takes only ${takes}.`);
  }
}

function nonEmptyField(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim() || hasControlCharacters(value)) {
    throw invalidArgs(`${name} must be non-empty plain text.`);
  }
  return value.trim();
}

interface ParsedGrantRequest {
  readonly requestId: string;
  readonly chat: string;
  readonly app: string;
  readonly tools: readonly unknown[];
  readonly scope: unknown;
  readonly reason?: string;
  readonly bound?: {
    readonly jobAgentGroupId: string;
    readonly appId: string;
    readonly serverKey: string;
    readonly catalogId: string;
    readonly grantGeneration: number;
    readonly baseGrantRevision: number;
    readonly toolHashes: Readonly<Record<string, string>>;
  };
}

function parseGrantRequest(content: Record<string, unknown>, requestId: string): ParsedGrantRequest {
  fieldsOnly(content, GRANT_FIELDS, 'chat, app, tools, scope, and optional reason');
  const chat = nonEmptyField(content.chat, 'chat');
  const app = nonEmptyField(content.app, 'app');
  if (!Array.isArray(content.tools) || content.tools.length === 0) {
    throw invalidArgs('tools must be a non-empty list of tool names.');
  }
  if (content.reason !== undefined && (typeof content.reason !== 'string' || hasControlCharacters(content.reason))) {
    throw invalidArgs('reason must be plain text with no control characters.');
  }
  const hasAnyBound = GRANT_APPROVAL_BOUND_FIELDS.some((field) => content[field] !== undefined);
  let bound: ParsedGrantRequest['bound'];
  if (hasAnyBound) {
    const jobAgentGroupId = nonEmptyField(content.jobAgentGroupId, 'jobAgentGroupId');
    const appId = nonEmptyField(content.appId, 'appId');
    const serverKey = nonEmptyField(content.serverKey, 'serverKey');
    const catalogId = nonEmptyField(content.catalogId, 'catalogId');
    const grantGeneration = content.grantGeneration;
    if (typeof grantGeneration !== 'number' || !Number.isSafeInteger(grantGeneration) || grantGeneration < 1) {
      throw invalidArgs('Invalid grantGeneration.');
    }
    const baseGrantRevision = content.baseGrantRevision;
    if (typeof baseGrantRevision !== 'number' || !Number.isSafeInteger(baseGrantRevision) || baseGrantRevision < 0) {
      throw invalidArgs('Invalid baseGrantRevision.');
    }
    const rawHashes = content.toolHashes;
    if (!isRecord(rawHashes)) {
      throw invalidArgs('Invalid toolHashes.');
    }
    const toolHashes: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawHashes)) {
      if (typeof v !== 'string' || !v) throw invalidArgs('Invalid toolHashes entry.');
      toolHashes[k] = v;
    }
    bound = { jobAgentGroupId, appId, serverKey, catalogId, grantGeneration, baseGrantRevision, toolHashes };
  }
  return {
    requestId,
    chat,
    app,
    tools: content.tools,
    scope: content.scope,
    ...(typeof content.reason === 'string' && content.reason.trim() ? { reason: content.reason.trim() } : {}),
    ...(bound ? { bound } : {}),
  };
}

function formatGrantCard(input: {
  readonly chatLabel: string;
  readonly appName: string;
  readonly catalogId: string;
  readonly scope: JobAppScope;
  readonly tools: readonly string[];
  readonly reason?: string;
}): { readonly title: string; readonly question: string; readonly facts: Record<string, string> } {
  const title = `Let the job agent for ${quoteForCard(input.chatLabel)} use ${quoteForCard(input.appName)}?`;
  const scopeLines = formatJobAppScopeLines(input.catalogId, input.scope);
  const lines = [
    ...scopeLines,
    ...(input.scope.projects.length > 0 ? ['Project access covers items in that project from any repository.'] : []),
    `Tools: ${input.tools.join(', ')}`,
    ...(input.reason ? [`Why: ${quoteForCard(input.reason)}`] : []),
    'These tools run without asking you again. Approving replaces any existing grant for this chat and app. You can revoke anytime on your Connections page.',
  ];
  return {
    title,
    question: lines.join('\n'),
    facts: {
      chat: input.chatLabel,
      app: input.appName,
      tools: input.tools.join(', '),
      ...(scopeLines.length > 0 ? { scope: scopeLines.join('; ') } : {}),
    },
  };
}

function errorFrame(requestId: string, error: ActionRefusal): ResponseFrame {
  return { id: requestId, ok: false, error: { code: error.code, message: error.message } };
}

async function answer(session: Session, requestId: string, action: string, frame: ResponseFrame): Promise<void> {
  await writeActionResponse(session, requestId, action, frame);
  clearOutbox(session.agent_group_id, session.id, requestId);
}

async function alreadyAnswered(session: Session, requestId: string): Promise<boolean> {
  return (
    (await withExistingMailboxSession(session.agent_group_id, session.id, (mailbox) =>
      mailbox.hasMessage(`action-resp-${requestId}`),
    )) === true
  );
}

async function heldAlready(session: Session, action: string, payload: Record<string, unknown>): Promise<boolean> {
  return (
    (await getDb().get<{ approval_id: string }>(
      'SELECT approval_id FROM pending_approvals WHERE action = ? AND session_id = ? AND payload = ?',
      action,
      session.id,
      JSON.stringify(payload),
    )) !== undefined
  );
}

async function resolveChatLabel(messagingGroupId: string): Promise<string> {
  const mg = await getMessagingGroup(messagingGroupId);
  return mg?.name?.trim() || messagingGroupId;
}

function payloadOf(approval: PendingApproval): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(approval.payload);
    return isRecord(parsed) ? parsed : {};
  } catch (error) {
    if (error instanceof SyntaxError) return {};
    throw error;
  }
}

registerApprovalHandler(GRANT_JOB_APP_ACTION, reenterGuardedDeliveryAction(GRANT_JOB_APP_ACTION), {
  restartSafe: true,
  rejectionNote: (approval, reason) => {
    const p = payloadOf(approval);
    const appName = typeof p.catalogId === 'string' ? (catalogEntry(p.catalogId)?.name ?? p.catalogId) : 'that app';
    const suffix = reason ? `, saying ${JSON.stringify(reason)}` : '';
    return `The principal declined granting the job agent access to ${appName}${suffix}. Nothing changed.`;
  },
});

export function createGrantJobAppAction(dependencies: JobAppGrantActionDependencies): {
  readonly handler: GuardedDeliveryHandler;
  readonly spec: DeliveryGuardSpec;
} {
  const writeNote = dependencies.writeNote ?? writeNoteForMain;

  const handler: GuardedDeliveryHandler = async (content, session) => {
    const requestId = requestIdOf(content);
    if (requestId === undefined) return;

    const parsed = parseGrantRequest(content, requestId);
    const approvalRow = await getDb().get<{ approval_id: string; approver_user_id: string | null }>(
      'SELECT approval_id, approver_user_id FROM pending_approvals WHERE action = ? AND session_id = ? AND payload = ? ORDER BY created_at DESC LIMIT 1',
      GRANT_JOB_APP_ACTION,
      session.id,
      JSON.stringify(content),
    );
    const approvalId = approvalRow?.approval_id ?? `job-app-grant:${session.id}:${requestId}`;
    const approvedByUserId = approvalRow?.approver_user_id ?? (await principalApproverUserId());
    if (!approvedByUserId) {
      throw forbidden('grant_job_app requires a verified principal approval.');
    }

    const note = async (text: string): Promise<void> => {
      await writeNote({
        id: `job-app-grant:${approvalId}`,
        timestamp: new Date().toISOString(),
        text,
        wake: true,
      });
    };

    if (!parsed.bound) {
      await note('Could not apply the approved job app grant: missing bound snapshot fields.');
      return;
    }

    const { bound } = parsed;

    try {
      // Idempotent replay check: if this approval ID already activated a grant, ensure main's
      // idempotent outcome note was written without bumping the grant revision again.
      const existingByApproval = await getDb().get<{ grant_revision: number; tools_json: string; catalog_id: string }>(
        'SELECT grant_revision, tools_json, catalog_id FROM gws_ea_job_app_grants WHERE agent_group_id = ? AND app_id = ? AND approval_id = ?',
        bound.jobAgentGroupId,
        bound.appId,
        approvalId,
      );
      if (existingByApproval) {
        const chatLabel = await resolveChatLabel(parsed.chat);
        const appName = catalogEntry(existingByApproval.catalog_id)?.name ?? existingByApproval.catalog_id;
        const tools = JSON.parse(existingByApproval.tools_json) as string[];
        await note(
          `The principal approved ${appName} access for the job agent in ${JSON.stringify(chatLabel)} (revision ${existingByApproval.grant_revision}; tools: ${tools.join(', ')}).`,
        );
        return;
      }

      const store = await dependencies.store();
      const activated = await withAppLock(bound.appId, async () => {
        const app = await store.get(bound.appId);
        const liveGrant = await store.currentGrant(bound.appId);
        const entry = canonicalCatalogEntryFor(app);
        if (
          app.status !== 'connected' ||
          app.serverKey !== bound.serverKey ||
          !entry ||
          entry.id !== bound.catalogId ||
          !isJobGrantableCatalog(entry.id) ||
          liveGrant?.generation !== bound.grantGeneration
        ) {
          throw forbidden('The app was disconnected or reconnected while waiting for approval; request again.');
        }
        const pinnedTools = await store.listTools(bound.appId);
        const byName = new Map(pinnedTools.map((t) => [t.name, t.definitionHash]));
        const validated = parseAndValidateJobAppGrantSpec(bound.catalogId, parsed.tools, parsed.scope);
        for (const toolName of validated.tools) {
          const currentHash = byName.get(toolName);
          if (!currentHash || currentHash !== bound.toolHashes[toolName]) {
            throw forbidden(`Tool "${toolName}" changed while waiting for approval; request again.`);
          }
        }
        return activateJobAppGrant({
          agentGroupId: bound.jobAgentGroupId,
          appId: app.id,
          serverKey: app.serverKey,
          catalogId: entry.id,
          messagingGroupId: parsed.chat,
          grantGeneration: liveGrant.generation,
          approvalId,
          approvedByUserId,
          tools: validated.tools,
          scope: validated.scope,
          toolHashes: bound.toolHashes,
          expectedBaseRevision: bound.baseGrantRevision,
        });
      });

      const chatLabel = await resolveChatLabel(parsed.chat);
      const appName = catalogEntry(activated.catalogId)?.name ?? activated.catalogId;
      await note(
        `The principal approved ${appName} access for the job agent in ${JSON.stringify(chatLabel)} (revision ${activated.grantRevision}; tools: ${activated.tools.join(', ')}).`,
      );
    } catch (error) {
      if (!(error instanceof ActionRefusal) && !(error instanceof ConnectionsStoreError)) {
        if (!(error instanceof Error) || !error.message.includes('no longer active')) {
          throw error;
        }
      }
      const message =
        error instanceof ActionRefusal
          ? error.message
          : error instanceof ConnectionsStoreError
            ? 'The connected app is unavailable or no longer connected.'
            : error.message;
      log.warn('Approved job app grant did not activate', { approvalId, reason: message });
      await note(`Could not apply the approved job app grant: ${message}`);
    }
  };

  const spec: DeliveryGuardSpec = {
    guardAction: grantJobAppGuard,
    async precheck(content, session) {
      const requestId = requestIdOf(content);
      if (requestId === undefined) return false;
      try {
        parseGrantRequest(content, requestId);
        return true;
      } catch (error) {
        if (!(error instanceof ActionRefusal)) throw error;
        await answer(session, requestId, actionOf(content), errorFrame(requestId, error));
        return false;
      }
    },
    async onDeny(content, session, reason) {
      const requestId = requestIdOf(content);
      if (requestId !== undefined) {
        await answer(session, requestId, actionOf(content), errorFrame(requestId, forbidden(reason)));
      }
    },
    async requestHold(content, session) {
      const requestId = requestIdOf(content);
      if (requestId === undefined) return;
      if (await alreadyAnswered(session, requestId)) return;
      if (GRANT_APPROVAL_BOUND_FIELDS.some((field) => content[field] !== undefined)) {
        await answer(
          session,
          requestId,
          GRANT_JOB_APP_ACTION,
          errorFrame(requestId, invalidArgs('Internal approval binding fields may not be supplied by the caller.')),
        );
        return;
      }

      try {
        const parsed = parseGrantRequest(content, requestId);
        const chat = await getChat(parsed.chat);
        const job = await getJobAgentForChat(parsed.chat);
        if (
          !chat ||
          chat.state !== 'job' ||
          !job ||
          job.state !== 'active' ||
          chat.serving_agent_group_id !== job.agent_group_id
        ) {
          throw forbidden('Only an active job chat with a live job agent can be granted app access.');
        }

        const store = await dependencies.store();
        const app = await store.byServerKey(parsed.app);
        if (!app || app.status !== 'connected') {
          throw forbidden('No connected principal app matches that app key.');
        }
        const entry = canonicalCatalogEntryFor(app);
        if (!entry || !isJobGrantableCatalog(entry.id)) {
          throw forbidden(`Connected app "${app.name}" does not support scoped job-agent grants.`);
        }
        const liveGrant = await store.currentGrant(app.id);
        if (!liveGrant) {
          throw forbidden('That app has no active connection.');
        }
        let validated: ReturnType<typeof parseAndValidateJobAppGrantSpec>;
        try {
          validated = parseAndValidateJobAppGrantSpec(entry.id, parsed.tools, parsed.scope);
        } catch (error) {
          if (error instanceof Error) throw invalidArgs(error.message);
          throw error;
        }

        let pinnedTools = await store.listTools(app.id);
        if (pinnedTools.length === 0 && dependencies.pinApp) {
          await dependencies.pinApp(app.id);
          pinnedTools = await store.listTools(app.id);
        }
        const byName = new Map(pinnedTools.map((t) => [t.name, t.definitionHash]));
        const toolHashes: Record<string, string> = {};
        for (const toolName of validated.tools) {
          const hash = byName.get(toolName);
          if (!hash) {
            throw forbidden(
              `Tool "${toolName}" is not currently pinned on "${app.name}". Wait for tools to finish loading and retry.`,
            );
          }
          toolHashes[toolName] = hash;
        }

        const existingGrantRow = await getDb().get<{ grant_revision: number }>(
          'SELECT grant_revision FROM gws_ea_job_app_grants WHERE agent_group_id = ? AND app_id = ?',
          job.agent_group_id,
          app.id,
        );
        const boundPayload: Record<string, unknown> = {
          action: GRANT_JOB_APP_ACTION,
          requestId,
          chat: parsed.chat,
          app: app.serverKey,
          tools: validated.tools,
          scope: validated.scope,
          ...(parsed.reason === undefined ? {} : { reason: parsed.reason }),
          jobAgentGroupId: job.agent_group_id,
          appId: app.id,
          serverKey: app.serverKey,
          catalogId: entry.id,
          grantGeneration: liveGrant.generation,
          baseGrantRevision: existingGrantRow?.grant_revision ?? 0,
          toolHashes,
        };

        if (!(await heldAlready(session, GRANT_JOB_APP_ACTION, boundPayload))) {
          const approverUserId = await principalApproverUserId();
          const chatLabel = await resolveChatLabel(parsed.chat);
          const card = formatGrantCard({
            chatLabel,
            appName: app.name,
            catalogId: entry.id,
            scope: validated.scope,
            tools: validated.tools,
            reason: parsed.reason,
          });
          const approvalId =
            approverUserId &&
            (await requestApproval({
              session,
              agentName: 'Assistant',
              action: GRANT_JOB_APP_ACTION,
              payload: boundPayload,
              title: card.title,
              question: card.question,
              details: { facts: card.facts },
              approverUserId,
            }));
          if (!approvalId) {
            await answer(
              session,
              requestId,
              GRANT_JOB_APP_ACTION,
              errorFrame(requestId, forbidden('The request could not reach the principal, so nothing changed.')),
            );
            return;
          }
        }

        await answer(session, requestId, GRANT_JOB_APP_ACTION, {
          id: requestId,
          ok: true,
          data: { status: 'awaiting_principal' },
        });
      } catch (error) {
        if (error instanceof ActionRefusal) {
          await answer(session, requestId, GRANT_JOB_APP_ACTION, errorFrame(requestId, error));
          return;
        }
        if (error instanceof ConnectionsStoreError) {
          await answer(
            session,
            requestId,
            GRANT_JOB_APP_ACTION,
            errorFrame(requestId, forbidden('Connected apps are unavailable right now.')),
          );
          return;
        }
        throw error;
      }
    },
  };

  return { handler, spec };
}

export function createRevokeJobAppAction(
  dependencies: Pick<JobAppGrantActionDependencies, 'store'>,
): GuardedDeliveryHandler {
  return answeringAction(REVOKE_JOB_APP_ACTION, async (content) => {
    fieldsOnly(content, REVOKE_FIELDS, 'chat and app');
    const chatId = nonEmptyField(content.chat, 'chat');
    const appKey = nonEmptyField(content.app, 'app');
    const job = await getJobAgentForChat(chatId);
    if (!job) throw forbidden('No live job agent serves that chat.');
    const jobRow = await getJobAgent(job.agent_group_id);
    if (!jobRow) throw forbidden('Job agent not found.');
    const store = await dependencies.store();
    const app = await store.byServerKey(appKey);
    if (!app) throw forbidden('No principal app matches that key.');
    const revoked = await revokeJobAppGrant(job.agent_group_id, app.id, 'revoked_by_main', 'revoked');
    return {
      status: revoked ? 'revoked' : 'not_granted',
      agentGroupId: job.agent_group_id,
      serverKey: app.serverKey,
    };
  });
}

export function registerJobAppGrantActions(
  dependencies: JobAppGrantActionDependencies = {
    store: getConnectionsStore,
    pinApp: async (appId) => {
      const relay = getAppRelay();
      if (relay) await relay.pinApp(appId);
    },
  },
): void {
  const { handler, spec } = createGrantJobAppAction(dependencies);
  registerDeliveryAction(GRANT_JOB_APP_ACTION, handler, spec);
  registerDeliveryAction(
    REVOKE_JOB_APP_ACTION,
    createRevokeJobAppAction(dependencies),
    answeredGuard(revokeJobAppGuard),
  );
}
