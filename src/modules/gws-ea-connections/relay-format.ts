import { untrusted } from '../gws-ea-inbox/untrusted.js';
import {
  jobScopeHash,
  narrowJobToolInputSchema,
  type JobAppScope,
} from '../gws-ea-chat-agents/job-app-grants-scope.js';
import { canonicalJson, sha256Hex, type ToolDefinition } from './canonical.js';
import { catalogEntryFor, isConfirmedByApp, isToolOfferedByCatalog, type CatalogEntry } from './catalog.js';
import type { AppPin, ConnectionApp, PinnedAppTool, ToolLabel } from './store.js';

export const MAX_RELAYED_INSTRUCTIONS_CHARS = 2_000;
export const ASK_FIRST_DESCRIPTION_SUFFIX = 'Asks the principal first.';
export const UNSORTED_DESCRIPTION_SUFFIX = 'Still being set up; try again shortly.';

export interface RelayedTool {
  readonly name: string;
  readonly title?: string;
  readonly description?: string;
  readonly inputSchema: Record<string, unknown>;
  readonly annotations?: ToolDefinition['annotations'];
  readonly label: ToolLabel | null;
}

export interface RelayedToolList {
  readonly instructions: string | null;
  readonly tools: readonly RelayedTool[];
  readonly toolsVersion?: string;
}

function appendDescriptionSuffix(description: string | undefined, suffix: string): string {
  const trimmed = description?.trim();
  if (!trimmed) return suffix;
  if (trimmed.includes(suffix)) return trimmed;
  return `${trimmed}\n\n${suffix}`;
}

export function formatRelayedInstructions(instructions: string | null, host: string): string | null {
  const trimmed = instructions?.trim();
  if (!trimmed) return null;
  return untrusted(trimmed, MAX_RELAYED_INSTRUCTIONS_CHARS, host);
}

export function computeToolsVersion(listHash: string, tools: readonly PinnedAppTool[]): string {
  const summary = tools.map((tool) => [tool.name, tool.definitionHash, tool.label]);
  return sha256Hex(canonicalJson({ listHash, tools: summary })).slice(0, 16);
}

/**
 * Said where main calls the tool rather than in its standing guidance: the app's own approval is the decision, so a
 * second ask in chat would add a step and protect nothing.
 */
export function confirmedByAppDescriptionSuffix(appName: string): string {
  return `${appName} asks the principal to approve this itself; tell them once what is waiting, then check the outcome when they say they approved or its window passes, without asking again or adding your own approval.`;
}

/** A command pinned before the app was known as the entry's, or outside its withheld/offered rules, is not offered. */
export function withheldBy(entry: CatalogEntry | undefined, toolName: string): boolean {
  return !isToolOfferedByCatalog(entry, toolName);
}

export function formatToolForMain(pinned: PinnedAppTool, entry: CatalogEntry | undefined): RelayedTool {
  let suffix: string | undefined;
  if (pinned.label === 'ask_first') suffix = ASK_FIRST_DESCRIPTION_SUFFIX;
  else if (pinned.label === null) suffix = UNSORTED_DESCRIPTION_SUFFIX;
  else if (entry && isConfirmedByApp(entry, pinned.definition.name))
    suffix = confirmedByAppDescriptionSuffix(entry.name);
  const description =
    suffix === undefined
      ? pinned.definition.description
      : appendDescriptionSuffix(pinned.definition.description, suffix);
  return {
    name: pinned.definition.name,
    ...(pinned.definition.title === undefined ? {} : { title: pinned.definition.title }),
    ...(description === undefined ? {} : { description }),
    inputSchema: pinned.definition.inputSchema,
    ...(pinned.definition.annotations === undefined ? {} : { annotations: pinned.definition.annotations }),
    label: pinned.label,
  };
}

export function formatRelayedToolList(
  app: ConnectionApp,
  pin: Pick<AppPin, 'instructions' | 'listHash'>,
  tools: readonly PinnedAppTool[],
): RelayedToolList & { readonly toolsVersion: string } {
  const entry = catalogEntryFor(app);
  // A host-run app's address is a placeholder, so its instructions are attributed to the app by name.
  const source = app.transport === 'host_cli' && entry ? entry.name : app.host;
  return {
    instructions: formatRelayedInstructions(pin.instructions, source),
    tools: tools.filter((tool) => !withheldBy(entry, tool.name)).map((tool) => formatToolForMain(tool, entry)),
    toolsVersion: computeToolsVersion(pin.listHash, tools),
  };
}

/**
 * Job agents receive only the tools named in their principal-approved grant whose pinned
 * definition hash still matches the approved hash, with no main-only approval suffixes.
 */
export function formatToolForJob(pinned: PinnedAppTool, catalogId: string): RelayedTool {
  return {
    name: pinned.definition.name,
    ...(pinned.definition.title === undefined ? {} : { title: pinned.definition.title }),
    ...(pinned.definition.description === undefined ? {} : { description: pinned.definition.description }),
    inputSchema: narrowJobToolInputSchema(catalogId, pinned.definition.name, pinned.definition.inputSchema),
    ...(pinned.definition.annotations === undefined ? {} : { annotations: pinned.definition.annotations }),
    label: 'just_do',
  };
}

export function computeJobToolsVersion(
  listHash: string,
  tools: readonly PinnedAppTool[],
  grantRevision: number,
  scope: JobAppScope,
): string {
  const summary = tools.map((tool) => [tool.name, tool.definitionHash]);
  return sha256Hex(canonicalJson({ listHash, grantRevision, scopeHash: jobScopeHash(scope), tools: summary })).slice(
    0,
    16,
  );
}

export function formatRelayedToolListForJob(
  app: ConnectionApp,
  pin: Pick<AppPin, 'instructions' | 'listHash'>,
  tools: readonly PinnedAppTool[],
  jobGrant: {
    readonly catalogId: string;
    readonly tools: readonly string[];
    readonly toolHashes: Readonly<Record<string, string>>;
    readonly grantRevision: number;
    readonly scope: JobAppScope;
  },
): RelayedToolList & { readonly toolsVersion: string } {
  const entry = catalogEntryFor(app);
  const allowed = new Set(jobGrant.tools);
  const matching = tools.filter(
    (tool) =>
      !withheldBy(entry, tool.name) && allowed.has(tool.name) && tool.definitionHash === jobGrant.toolHashes[tool.name],
  );
  return {
    instructions: null,
    tools: matching.map((tool) => formatToolForJob(tool, jobGrant.catalogId)),
    toolsVersion: computeJobToolsVersion(pin.listHash, matching, jobGrant.grantRevision, jobGrant.scope),
  };
}
