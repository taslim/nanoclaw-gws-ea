/**
 * The apps a principal can connect without an address. Entries are reviewed and pinned here and ship with a release;
 * every rule an entry carries is data applied by exact name.
 */
import fs from 'node:fs';
import path from 'node:path';
import { readRegularFileBounded } from '../../anchored-dir.js';
import linkConnectorPackage from '../../gws-ea/connector-packages/link/package.json' with { type: 'json' };
import { isRecord } from '../../gws-ea/validation.js';
import { log } from '../../log.js';
import { hostOf } from './admit.js';
import type { ToolDefinition } from './canonical.js';
import { catalogPolicyFile } from './config.js';
import type { ClientRegistration, ConnectionApp } from './store.js';

export type CatalogEntryId = 'chowdeck' | 'notion' | 'granola' | 'todoist' | 'shop' | 'link' | 'github';

export type OperatorOAuthClientSlot = 'shop' | 'github';

/**
 * Reviewed OAuth profile for a catalog entry whose authorization server omits
 * RFC 8414 discovery fields, needs pinned minimal scopes, or requires custom
 * token-endpoint conventions (e.g. GitHub's `Accept: application/json` and
 * non-expiring OAuth App tokens).
 */
export interface CatalogOAuthProfile {
  readonly resource: string;
  readonly issuer: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  /** Minimal reviewed scopes requested instead of every scope the resource advertises. */
  readonly scopes: readonly string[];
  /** Server supports S256 PKCE even when its discovery metadata omits `code_challenge_methods_supported`. */
  readonly pkceS256Supported: boolean;
  /** Send `Accept: application/json` on token endpoint requests so GitHub does not return form-encoded text. */
  readonly tokenAcceptJson: boolean;
  /** Preferred client auth method for the token endpoint. */
  readonly clientAuthMethod: 'client_secret_basic' | 'client_secret_post';
  /** Whether the operator connector requires a client secret file. */
  readonly requiresClientSecret: boolean;
  /** True when tokens issued without `expires_in` and without `refresh_token` do not expire on a 1h timer. */
  readonly allowNonExpiringAccessToken: boolean;
  /** Provider-specific token endpoint `error` codes that permanently refuse the grant or client (even on HTTP 200). */
  readonly tokenErrorCodes?: {
    readonly grantRefused?: readonly string[];
    readonly clientRefused?: readonly string[];
  };
}

export type CatalogTransport =
  | { readonly kind: 'remote'; readonly url: string; readonly headers?: Readonly<Record<string, string>> }
  | {
      readonly kind: 'host_cli';
      readonly package: string;
      /** An exact version: the install receipt is verified against it before every spawn. */
      readonly version: string;
      readonly bin: string;
      readonly mcpArgs: readonly string[];
      /**
       * The CLI's MCP mode offers search and call meta-tools rather than its commands, so the host unpacks the inner
       * commands into tools of their own.
       */
      readonly metaTools: boolean;
    };

export type RefusedArgumentMatch =
  | { readonly kind: 'any' }
  /** Main must pass one of these values; leaving it out is refused too, because the app's default may lie outside them. */
  | { readonly kind: 'only'; readonly values: readonly (string | boolean)[] }
  | { readonly kind: 'non_https_url' };

export interface RefusedArgument {
  readonly tools: 'all' | readonly string[];
  readonly argument: string;
  readonly match: RefusedArgumentMatch;
}

export type OperatorPrerequisite = 'none' | 'link_install' | 'shop_client';

export interface CatalogEntry {
  readonly id: CatalogEntryId;
  readonly name: string;
  readonly goodFor: string;
  /** What the app is for in a few words, for places that show it on one line beside the app's name. */
  readonly goodForShort: string;
  readonly requirements?: string;
  readonly transport: CatalogTransport;
  /** Tools whose action the app itself confirms with the principal, so the assistant adds no approval of its own. */
  readonly confirmedByApp: readonly string[];
  /**
   * When present, a positive reviewed allowlist of tool names offered to main; any other tool the upstream lists is
   * withheld at pinning, listing, dispatch, and approved-call replay.
   */
  readonly offered?: readonly string[];
  readonly withheld: readonly string[];
  /**
   * Reviewed read-only tools that skip name-verb/action-enum floors ONLY when the upstream also marks
   * `annotations.readOnlyHint === true`. Suspicious-text, reserved-summary, schema-depth, and destructive checks still apply.
   */
  readonly readOnlyTools?: readonly string[];
  /** Reviewed write tools guaranteed to stay behind the deterministic `ask_first` floor. */
  readonly floorTools?: readonly string[];
  readonly refusedArguments: readonly RefusedArgument[];
  readonly prerequisite: OperatorPrerequisite;
  /** When true, the principal can always connect with a pasted personal access token without operator OAuth setup. */
  readonly supportsPastedToken?: boolean;
  /** Operator OAuth client slot in `catalog.json` when this entry supports operator-configured OAuth sign-in. */
  readonly operatorOAuthClient?: OperatorOAuthClientSlot;
  /** Reviewed OAuth profile when this entry's authorization server requires pinned discovery/token handling. */
  readonly oauthProfile?: CatalogOAuthProfile;
  /**
   * The principal's words for tools whose definitions carry no title. Each names a tool the pinned version lists, in
   * sentence case, as what it does for the principal.
   */
  readonly toolTitles?: Readonly<Record<string, string>>;
}

const ANY = { kind: 'any' } as const;
const NO_RULES = { confirmedByApp: [], withheld: [], refusedArguments: [] } as const;
const EXACT_VERSION = /^\d+\.\d+\.\d+$/u;

const LINK_CLI_VERSION = (() => {
  const version = linkConnectorPackage.dependencies['@stripe/link-cli'];
  if (!EXACT_VERSION.test(version)) {
    throw new Error(`Invalid pinned @stripe/link-cli version in connector-packages/link/package.json: ${version}`);
  }
  return version;
})();

export const CATALOG: readonly CatalogEntry[] = [
  {
    id: 'chowdeck',
    name: 'Chowdeck',
    goodFor: 'Ordering food and groceries for delivery',
    goodForShort: 'Food and grocery delivery',
    transport: { kind: 'remote', url: 'https://api.chowdeck.com/mcp' },
    ...NO_RULES,
    prerequisite: 'none',
  },
  {
    id: 'notion',
    name: 'Notion',
    goodFor: 'Finding, reading and updating pages and databases in Notion',
    goodForShort: 'Pages and databases',
    transport: { kind: 'remote', url: 'https://mcp.notion.com/mcp' },
    ...NO_RULES,
    prerequisite: 'none',
  },
  {
    id: 'granola',
    name: 'Granola',
    goodFor: 'Looking up notes and transcripts of meetings Granola recorded',
    goodForShort: 'Meeting notes and transcripts',
    requirements: 'Transcripts and edits need a paid Granola plan.',
    transport: { kind: 'remote', url: 'https://mcp.granola.ai/mcp' },
    ...NO_RULES,
    prerequisite: 'none',
  },
  {
    id: 'todoist',
    name: 'Todoist',
    goodFor: 'Managing tasks and projects in Todoist',
    goodForShort: 'Tasks and projects',
    transport: { kind: 'remote', url: 'https://ai.todoist.net/mcp' },
    ...NO_RULES,
    prerequisite: 'none',
  },
  {
    id: 'shop',
    name: 'Shop',
    goodFor: 'Finding products and buying from Shopify stores through Shop',
    goodForShort: 'Shopping from Shopify stores',
    // Served at the origin's root; the server answers /mcp with a 404.
    transport: { kind: 'remote', url: 'https://mcp.shop.com/' },
    confirmedByApp: [],
    // Both exist only to issue and return a single-use card for another store, which the assistant cannot use yet.
    withheld: ['create_spend_request', 'get_spend_request'],
    refusedArguments: [],
    prerequisite: 'shop_client',
    operatorOAuthClient: 'shop',
  },
  {
    id: 'github',
    name: 'GitHub',
    goodFor: 'Reading and updating GitHub repositories, issues, pull requests and projects',
    goodForShort: 'Repositories, issues, PRs and projects',
    requirements:
      'Paste a classic personal access token (repo and project scopes; add read:org for teams) for a bot account or user Projects, or sign in with GitHub if your operator enabled OAuth.',
    transport: {
      kind: 'remote',
      url: 'https://api.githubcopilot.com/mcp/',
      headers: { 'X-MCP-Toolsets': 'context,repos,issues,pull_requests,projects' },
    },
    confirmedByApp: [],
    offered: [
      'get_me',
      'get_teams',
      'get_team_members',
      'get_file_contents',
      'list_branches',
      'list_commits',
      'get_commit',
      'list_tags',
      'get_tag',
      'list_releases',
      'get_latest_release',
      'get_release_by_tag',
      'search_code',
      'search_repositories',
      'search_users',
      'search_commits',
      'create_branch',
      'create_or_update_file',
      'push_files',
      'issue_read',
      'list_issues',
      'search_issues',
      'get_label',
      'list_issue_types',
      'list_issue_fields',
      'issue_write',
      'add_issue_comment',
      'update_issue_comment',
      'sub_issue_write',
      'pull_request_read',
      'list_pull_requests',
      'search_pull_requests',
      'create_pull_request',
      'update_pull_request',
      'update_pull_request_branch',
      'merge_pull_request',
      'pull_request_review_write',
      'add_comment_to_pending_review',
      'add_reply_to_pull_request_comment',
      'projects_list',
      'projects_get',
      'projects_write',
    ],
    withheld: [],
    readOnlyTools: [
      'get_me',
      'get_teams',
      'get_team_members',
      'get_file_contents',
      'list_branches',
      'list_commits',
      'get_commit',
      'list_tags',
      'get_tag',
      'list_releases',
      'get_latest_release',
      'get_release_by_tag',
      'search_code',
      'search_repositories',
      'search_users',
      'search_commits',
      'issue_read',
      'list_issues',
      'search_issues',
      'get_label',
      'list_issue_types',
      'list_issue_fields',
      'pull_request_read',
      'list_pull_requests',
      'search_pull_requests',
      'projects_list',
      'projects_get',
    ],
    floorTools: [
      'create_branch',
      'create_or_update_file',
      'push_files',
      'issue_write',
      'add_issue_comment',
      'update_issue_comment',
      'sub_issue_write',
      'create_pull_request',
      'update_pull_request',
      'update_pull_request_branch',
      'merge_pull_request',
      'pull_request_review_write',
      'add_comment_to_pending_review',
      'add_reply_to_pull_request_comment',
      'projects_write',
    ],
    refusedArguments: [],
    prerequisite: 'none',
    supportsPastedToken: true,
    operatorOAuthClient: 'github',
    oauthProfile: {
      resource: 'https://api.githubcopilot.com/mcp/',
      issuer: 'https://github.com/login/oauth',
      authorizationEndpoint: 'https://github.com/login/oauth/authorize',
      tokenEndpoint: 'https://github.com/login/oauth/access_token',
      scopes: ['repo', 'read:org', 'project'],
      pkceS256Supported: true,
      tokenAcceptJson: true,
      clientAuthMethod: 'client_secret_post',
      requiresClientSecret: true,
      allowNonExpiringAccessToken: true,
      tokenErrorCodes: {
        grantRefused: ['bad_refresh_token'],
        clientRefused: ['incorrect_client_credentials'],
      },
    },
  },
  {
    id: 'link',
    name: 'Link',
    goodFor: 'Paying with your Link wallet; you approve each payment in the Link app',
    goodForShort: 'Payments from your Link wallet',
    requirements: 'Payments work only for US and Canadian Link accounts, and financial insights only for US accounts.',
    transport: {
      kind: 'host_cli',
      package: '@stripe/link-cli',
      version: LINK_CLI_VERSION,
      bin: 'link-cli',
      mcpArgs: ['--mcp'],
      metaTools: true,
    },
    confirmedByApp: ['spend-request_create', 'spend-request_request-approval', 'mpp_pay'],
    // The host owns the sign-in, and account setup happens in the Link app. `serve` would expose the signed-in CLI as an
    // HTTP endpoint on a listener of the caller's choosing.
    withheld: [
      'auth_login',
      'auth_upgrade',
      'auth_logout',
      'auth_status',
      'onboard',
      'demo',
      'payment-methods_add',
      'serve',
    ],
    refusedArguments: [
      // Main may never tell Link the principal already approved.
      { tools: 'all', argument: 'approve', match: ANY },
      { tools: 'all', argument: 'approvalDetail', match: ANY },
      { tools: 'all', argument: 'useApprovalPolicy', match: ANY },
      // Files stay the host's: these write card credentials to a path.
      { tools: 'all', argument: 'outputFile', match: ANY },
      { tools: 'all', argument: 'force', match: ANY },
      // Returns card numbers or payment tokens whatever its value.
      { tools: 'all', argument: 'include', match: ANY },
      // Only a shared payment token can be spent by the assistant, through mpp_pay or a UCP checkout. A card or a Link
      // Pay Token reaches it only through `include`, so approving one would open a spending limit it cannot use until
      // host-filled cards exist. Link defaults to a card when the type is left out.
      {
        tools: ['spend-request_create'],
        argument: 'credentialType',
        match: { kind: 'only', values: ['shared_payment_token'] },
      },
      { tools: ['mpp_pay'], argument: 'url', match: { kind: 'non_https_url' } },
      // The principal approves each payment in the Link app; false creates the request without asking them.
      { tools: ['spend-request_create'], argument: 'requestApproval', match: { kind: 'only', values: [true] } },
    ],
    prerequisite: 'link_install',
    toolTitles: {
      'approval-policy_retrieve': 'See your approval policy',
      balances_list: 'See your Link balances',
      insights_list: 'See your financial insights',
      'insights_list-available-types': 'See which insights are available',
      mpp_decode: 'Read a site’s payment request',
      mpp_pay: 'Pay a site',
      'payment-methods_list': 'See your payment methods',
      'payment-methods_retrieve': 'See a payment method',
      'payment-methods_update': 'Rename or set a default payment method',
      report: 'Report how a purchase went',
      'shipping-address_list': 'See your shipping addresses',
      sources_list: 'See your wallet sources',
      'spend-request_cancel': 'Cancel a payment request',
      'spend-request_create': 'Request a payment',
      'spend-request_list': 'See your payment requests',
      'spend-request_request-approval': 'Ask you to approve a payment',
      'spend-request_retrieve': 'See a payment request',
      'spend-request_update': 'Change a payment request',
      transactions_list: 'See your transactions',
      ucp_catalog_search: 'Search for products',
      ucp_checkout_cancel: 'Cancel a checkout',
      ucp_checkout_complete: 'Complete a checkout',
      ucp_checkout_create: 'Start a checkout',
      ucp_checkout_retrieve: 'See a checkout',
      ucp_checkout_update: 'Change a checkout',
      'user-info_retrieve': 'See your account details',
    },
  },
];

function ruleCovers(rule: RefusedArgument, toolName: string): boolean {
  return rule.tools === 'all' || rule.tools.includes(toolName);
}

function argumentSchema(definition: ToolDefinition, argument: string): Record<string, unknown> | undefined {
  const { properties } = definition.inputSchema;
  if (!isRecord(properties) || !Object.hasOwn(properties, argument)) return undefined;
  const schema = properties[argument];
  return isRecord(schema) ? schema : {};
}

function isHttpsUrl(value: unknown): boolean {
  return typeof value === 'string' && URL.canParse(value) && new URL(value).protocol === 'https:';
}

export function refusedArgumentIn(
  entry: CatalogEntry,
  toolName: string,
  args: Record<string, unknown>,
): RefusedArgument | undefined {
  return entry.refusedArguments.find((rule) => {
    if (!ruleCovers(rule, toolName)) return false;
    const present = Object.hasOwn(args, rule.argument);
    const value: unknown = present ? args[rule.argument] : undefined;
    switch (rule.match.kind) {
      case 'any':
        return present;
      case 'only':
        return !rule.match.values.some((allowed) => allowed === value);
      case 'non_https_url':
        return present && !isHttpsUrl(value);
    }
  });
}

export function isConfirmedByApp(entry: Pick<CatalogEntry, 'confirmedByApp'>, toolName: string): boolean {
  return entry.confirmedByApp.includes(toolName);
}

/** Whether a catalog entry permits offering `toolName` (respecting both `withheld` and a positive `offered` list). */
export function isToolOfferedByCatalog(entry: CatalogEntry | undefined, toolName: string): boolean {
  if (!entry) return true;
  if (entry.withheld.includes(toolName)) return false;
  if (entry.offered !== undefined && !entry.offered.includes(toolName)) return false;
  return true;
}

/**
 * Whether every command and argument the entry's rules name is in the app's full listing. A rule that names nothing
 * the app lists no longer describes it, so none of the app's tools can be offered under it. When an entry uses a
 * positive `offered` allowlist, at least one offered tool must appear in the listing so upstream changes to unrelated
 * or optional tools never knock the entire app offline.
 */
export function catalogRulesMatch(entry: CatalogEntry, listing: readonly ToolDefinition[]): boolean {
  const byName = new Map(listing.map((tool) => [tool.name, tool]));
  if (entry.offered !== undefined && !entry.offered.some((name) => byName.has(name))) return false;
  if (![...entry.confirmedByApp, ...entry.withheld].every((name) => byName.has(name))) return false;
  return entry.refusedArguments.every((rule) => {
    const named =
      rule.tools === 'all'
        ? listing.filter((tool) => argumentSchema(tool, rule.argument) !== undefined)
        : rule.tools.map((name) => byName.get(name));
    if (named.length === 0) return false;
    return named.every((tool) => {
      const schema = tool && argumentSchema(tool, rule.argument);
      if (!schema) return false;
      if (rule.match.kind !== 'only') return true;
      const { values } = rule.match;
      // An argument the app now types otherwise could never take the values main must pass.
      if (typeof schema.type === 'string' && !values.every((value) => typeof value === schema.type)) return false;
      if (!Array.isArray(schema.enum)) return true;
      const listed: readonly unknown[] = schema.enum;
      return values.every((value) => listed.includes(value));
    });
  });
}

/**
 * The definition main is offered: arguments it may never pass are gone, and one limited to some values lists only
 * those and is required, so main never relies on the app's default.
 */
export function offeredDefinition(entry: CatalogEntry, definition: ToolDefinition): ToolDefinition {
  const { properties, required } = definition.inputSchema;
  if (!isRecord(properties)) return definition;
  const nextProperties: Record<string, unknown> = { ...properties };
  let nextRequired = Array.isArray(required) ? required.filter((name): name is string => typeof name === 'string') : [];
  let changed = false;
  for (const rule of entry.refusedArguments) {
    const schema = argumentSchema(definition, rule.argument);
    if (!ruleCovers(rule, definition.name) || !schema) continue;
    switch (rule.match.kind) {
      case 'any':
        delete nextProperties[rule.argument];
        nextRequired = nextRequired.filter((name) => name !== rule.argument);
        changed = true;
        break;
      case 'only': {
        const { default: _appDefault, ...rest } = schema;
        nextProperties[rule.argument] = { ...rest, enum: [...rule.match.values] };
        if (!nextRequired.includes(rule.argument)) nextRequired = [...nextRequired, rule.argument];
        changed = true;
        break;
      }
      case 'non_https_url':
        break;
    }
  }
  if (!changed) return definition;
  const { required: _required, ...schemaRest } = definition.inputSchema;
  return {
    ...definition,
    inputSchema: {
      ...schemaRest,
      properties: nextProperties,
      ...(nextRequired.length > 0 ? { required: nextRequired } : {}),
    },
  };
}

export function catalogEntry(id: string): CatalogEntry | undefined {
  return CATALOG.find((entry) => entry.id === id);
}

export type RemoteCatalogEntry = CatalogEntry & {
  readonly transport: Extract<CatalogTransport, { readonly kind: 'remote' }>;
};

export function isRemoteEntry(entry: CatalogEntry): entry is RemoteCatalogEntry {
  return entry.transport.kind === 'remote';
}

function sameCanonicalUrl(a: string, b: string): boolean {
  return URL.canParse(a) && URL.canParse(b) && new URL(a).href === new URL(b).href;
}

/**
 * An app made from the catalog names its entry; one added earlier by address is its entry when it is on that entry's
 * host. A host-run app's placeholder host belongs to no remote entry.
 */
export function catalogEntryFor(
  app: Pick<ConnectionApp, 'catalogId' | 'transport' | 'host'>,
): CatalogEntry | undefined {
  if (app.catalogId !== null) return catalogEntry(app.catalogId);
  if (app.transport !== 'remote') return undefined;
  return CATALOG.find((entry) => entry.transport.kind === 'remote' && hostOf(entry.transport.url) === app.host);
}

/**
 * Normalizes a URL that differs from a remote catalog entry's canonical endpoint solely by a single trailing slash
 * (e.g. `https://api.githubcopilot.com/mcp` -> `https://api.githubcopilot.com/mcp/`). Any other path on the host stays
 * untouched and non-canonical.
 */
export function normalizeCanonicalCatalogUrl(url: string): string {
  if (!URL.canParse(url)) return url;
  const parsed = new URL(url);
  for (const entry of CATALOG) {
    if (entry.transport.kind !== 'remote') continue;
    const canonical = new URL(entry.transport.url);
    if (
      parsed.origin === canonical.origin &&
      parsed.search === canonical.search &&
      parsed.hash === canonical.hash &&
      (parsed.pathname === canonical.pathname ||
        `${parsed.pathname}/` === canonical.pathname ||
        parsed.pathname === `${canonical.pathname}/`)
    ) {
      return canonical.href;
    }
  }
  return url;
}

/**
 * Whether `app` points to the exact canonical endpoint declared by `entry` (not merely another path on the same host).
 * Privileged catalog behaviors — pinned OAuth profiles, operator client credentials, fixed remote headers, and
 * reviewed read-only floor exemptions — apply only when this returns true.
 */
export function isCanonicalCatalogEndpoint(
  app: Pick<ConnectionApp, 'transport' | 'url'>,
  entry: CatalogEntry,
): boolean {
  if (entry.transport.kind !== 'remote') return app.transport === 'host_cli';
  return app.transport === 'remote' && sameCanonicalUrl(app.url, entry.transport.url);
}

/** Resolves `app`'s catalog entry only when its transport and URL match the entry's canonical endpoint. */
export function canonicalCatalogEntryFor(
  app: Pick<ConnectionApp, 'catalogId' | 'transport' | 'host' | 'url'>,
): CatalogEntry | undefined {
  const entry = catalogEntryFor(app);
  return entry && isCanonicalCatalogEndpoint(app, entry) ? entry : undefined;
}

/** Fixed remote request headers declared by a remote catalog entry, if any. */
export function catalogRemoteHeaders(entry: CatalogEntry | undefined): Readonly<Record<string, string>> | undefined {
  return entry?.transport.kind === 'remote' ? entry.transport.headers : undefined;
}

export const CATALOG_POLICY_SCHEMA_VERSION = 1;
const POLICY_MAX_BYTES = 16 * 1024;
const CLIENT_SECRET_MAX_BYTES = 4 * 1024;
/** RFC 6749 client identifiers and secrets are visible ASCII. */
const CLIENT_CREDENTIAL = /^[\x21-\x7e]{1,2048}$/u;

export function isClientCredential(value: string): boolean {
  return CLIENT_CREDENTIAL.test(value);
}

export interface OperatorOAuthClientPolicy {
  readonly clientId: string;
  readonly clientSecretFile: string | null;
}

export interface CatalogPolicy {
  readonly schemaVersion: typeof CATALOG_POLICY_SCHEMA_VERSION;
  readonly link: {
    readonly enabled: boolean;
    readonly versions: Readonly<Record<string, { readonly installationDir: string }>>;
  } | null;
  readonly shop: OperatorOAuthClientPolicy | null;
  readonly github: { readonly clientId: string; readonly clientSecretFile: string } | null;
}

export type CatalogPolicyState =
  | { readonly status: 'absent' }
  | { readonly status: 'read'; readonly policy: CatalogPolicy }
  /** Nothing it names is offered, and nothing is read as the operator disabling it. */
  | { readonly status: 'invalid' };

function absoluteFile(value: unknown): value is string {
  return typeof value === 'string' && path.isAbsolute(value) && path.resolve(value) === value;
}

function parseLink(value: unknown): CatalogPolicy['link'] | undefined {
  if (value === undefined || value === null) return null;
  if (!isRecord(value) || typeof value.enabled !== 'boolean' || !isRecord(value.versions)) return undefined;
  const versions: Record<string, { readonly installationDir: string }> = {};
  for (const [version, install] of Object.entries(value.versions)) {
    if (!EXACT_VERSION.test(version) || !isRecord(install) || !absoluteFile(install.installationDir)) return undefined;
    versions[version] = { installationDir: install.installationDir };
  }
  return { enabled: value.enabled, versions };
}

function parseShop(value: unknown): CatalogPolicy['shop'] | undefined {
  if (value === undefined || value === null) return null;
  if (!isRecord(value) || typeof value.clientId !== 'string' || !isClientCredential(value.clientId)) return undefined;
  const secret = value.clientSecretFile;
  if (secret !== undefined && secret !== null && !absoluteFile(secret)) return undefined;
  return { clientId: value.clientId, clientSecretFile: absoluteFile(secret) ? secret : null };
}

function parseGithub(value: unknown): CatalogPolicy['github'] | undefined {
  if (value === undefined || value === null) return null;
  if (!isRecord(value) || typeof value.clientId !== 'string' || !isClientCredential(value.clientId)) return undefined;
  if (!absoluteFile(value.clientSecretFile)) return undefined;
  return { clientId: value.clientId, clientSecretFile: value.clientSecretFile };
}

function parseCatalogPolicy(value: unknown): CatalogPolicy | undefined {
  if (!isRecord(value) || value.schemaVersion !== CATALOG_POLICY_SCHEMA_VERSION) return undefined;
  const link = parseLink(value.link);
  const shop = parseShop(value.shop);
  const github = parseGithub(value.github);
  if (link === undefined || shop === undefined || github === undefined) return undefined;
  return { schemaVersion: CATALOG_POLICY_SCHEMA_VERSION, link, shop, github };
}

/** A regular file only this user owns and can read, opened without following a link; undefined when it is not one. */
export function readOwnerOnlyText(file: string, maxBytes: number): string | undefined {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (
      stat.nlink !== 1 ||
      (stat.mode & 0o077) !== 0 ||
      (typeof process.getuid === 'function' && stat.uid !== process.getuid())
    )
      return undefined;
    return new TextDecoder('utf-8', { fatal: true }).decode(readRegularFileBounded(fd, maxBytes));
  } finally {
    fs.closeSync(fd);
  }
}

export async function readCatalogPolicy(file = catalogPolicyFile()): Promise<CatalogPolicyState> {
  if (!file) return { status: 'absent' };
  /* eslint-disable no-catch-all/no-catch-all -- bad optional operator state closes the operator's entries, never the page */
  try {
    if (!path.isAbsolute(file)) return invalidPolicy();
    const text = readOwnerOnlyText(file, POLICY_MAX_BYTES);
    if (text === undefined) return invalidPolicy();
    const policy = parseCatalogPolicy(JSON.parse(text));
    return policy ? { status: 'read', policy } : invalidPolicy();
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return { status: 'absent' };
    return invalidPolicy();
  }
  /* eslint-enable no-catch-all/no-catch-all */
}

function invalidPolicy(): CatalogPolicyState {
  log.warn('Catalog policy is unreadable; operator-enabled catalog apps are unavailable');
  return { status: 'invalid' };
}

export function usesOperatorClient(entry: CatalogEntry): boolean {
  return entry.operatorOAuthClient !== undefined;
}

export function operatorOAuthAvailable(entry: CatalogEntry, state: CatalogPolicyState): boolean {
  if (state.status !== 'read' || entry.operatorOAuthClient === undefined) return false;
  return state.policy[entry.operatorOAuthClient] !== null;
}

export type OperatorClient =
  | { readonly status: 'none' }
  | { readonly status: 'registered'; readonly client: ClientRegistration }
  | { readonly status: 'unreadable' };

/**
 * The client the operator registered for the entry. Its secret is read from the owner-only file the policy names at
 * each sign-in, so one the operator rotates is used from the next sign-in on.
 */
export function operatorClient(entry: CatalogEntry, state: CatalogPolicyState): OperatorClient {
  const slot = entry.operatorOAuthClient;
  const record = state.status === 'read' && slot !== undefined ? state.policy[slot] : null;
  if (!record) return { status: 'none' };
  const authMethod = entry.oauthProfile?.clientAuthMethod;
  if (record.clientSecretFile === null) {
    if (entry.oauthProfile?.requiresClientSecret) return { status: 'unreadable' };
    return {
      status: 'registered',
      client: {
        clientId: record.clientId,
        ...(authMethod ? { tokenEndpointAuthMethod: authMethod } : {}),
      },
    };
  }
  let secret: string | undefined;
  /* eslint-disable no-catch-all/no-catch-all -- an unreadable secret closes this sign-in, never the page */
  try {
    secret = readOwnerOnlyText(record.clientSecretFile, CLIENT_SECRET_MAX_BYTES);
  } catch {
    secret = undefined;
  }
  /* eslint-enable no-catch-all/no-catch-all */
  if (secret === undefined || !isClientCredential(secret)) {
    log.warn('The operator’s client secret for a catalog app is unreadable', { entry: entry.id });
    return { status: 'unreadable' };
  }
  return {
    status: 'registered',
    client: {
      clientId: record.clientId,
      clientSecret: secret,
      ...(authMethod ? { tokenEndpointAuthMethod: authMethod } : {}),
    },
  };
}

/** Link counts only while this release's pinned version is installed, so a host never runs a version it did not pin. */
export function operatorEnabled(entry: CatalogEntry, state: CatalogPolicyState): boolean {
  const policy = state.status === 'read' ? state.policy : undefined;
  switch (entry.prerequisite) {
    case 'none':
      return true;
    case 'link_install':
      return (
        entry.transport.kind === 'host_cli' &&
        policy?.link?.enabled === true &&
        Object.hasOwn(policy.link.versions, entry.transport.version)
      );
    case 'shop_client':
      return policy?.shop != null;
  }
}

/**
 * Whether the operator has turned the entry (or its operator OAuth client) off on this host, which retires its
 * operator-backed apps. An entry that is not available yet, such as Link enabled without this release's pinned
 * version, is not off; nor is anything an unreadable policy names.
 */
export function operatorDisabled(entry: CatalogEntry, state: CatalogPolicyState): boolean {
  if (state.status === 'invalid') return false;
  const policy = state.status === 'read' ? state.policy : undefined;
  if (entry.operatorOAuthClient === 'github') return policy?.github == null;
  switch (entry.prerequisite) {
    case 'none':
      return false;
    case 'link_install':
      return policy?.link?.enabled !== true;
    case 'shop_client':
      return policy?.shop == null;
  }
}

export interface AvailableCatalogEntry {
  readonly entry: CatalogEntry;
  readonly app?: ConnectionApp;
}

export interface CatalogPlacement {
  readonly apps: readonly ConnectionApp[];
  readonly entries: Readonly<Record<string, CatalogEntry>>;
  readonly available: readonly AvailableCatalogEntry[];
}

/**
 * An entry is available until one of its apps is connected; one that needs reconnecting is still connected, so it
 * stays with the principal's apps where reconnecting happens. A not-connected app whose entry the operator no longer
 * enables stays with the apps, so it never disappears from the page.
 */
export function placeCatalogApps(apps: readonly ConnectionApp[], state: CatalogPolicyState): CatalogPlacement {
  const entryOf = new Map(apps.map((app) => [app.id, catalogEntryFor(app)]));
  const moved = new Set<string>();
  const available: AvailableCatalogEntry[] = [];
  for (const entry of CATALOG) {
    if (!operatorEnabled(entry, state)) continue;
    const own = apps.filter((app) => entryOf.get(app.id) === entry);
    if (own.some((app) => app.status !== 'not_connected')) continue;
    const reusable = own[0];
    if (reusable) moved.add(reusable.id);
    available.push(reusable ? { entry, app: reusable } : { entry });
  }
  const listed = apps.filter((app) => !moved.has(app.id));
  const entries: Record<string, CatalogEntry> = {};
  for (const app of listed) {
    const entry = entryOf.get(app.id);
    if (entry) entries[app.id] = entry;
  }
  return { apps: listed, entries, available };
}
