/**
 * Catalog-bound scope and argument validation for per-job app grants.
 *
 * A job agent may only be granted explicitly reviewed, scope-bounded tools on a
 * canonical catalog app (currently GitHub). Every tool call re-validates exact
 * argument keys and resource bindings against the principal-approved scope;
 * unknown arguments, global searches, repository mutations, raw GraphQL node IDs,
 * and nested project item batches are refused before any upstream request dials.
 */
import { isRecord } from '../../gws-ea/validation.js';
import { canonicalJson, sha256Hex } from '../gws-ea-connections/canonical.js';

export const JOB_APP_GRANT_POLICY_VERSION = 1;

const GITHUB_OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/u;
const GITHUB_REPO_RE = /^[A-Za-z0-9._-]{1,100}$/u;

export const GITHUB_JOB_REPO_TOOLS = [
  'list_issues',
  'issue_read',
  'issue_write',
  'add_issue_comment',
  'update_issue_comment',
  'list_pull_requests',
  'pull_request_read',
  'get_file_contents',
] as const;

export const GITHUB_JOB_PROJECT_TOOLS = ['projects_list', 'projects_get', 'projects_write'] as const;

export const GITHUB_JOB_GRANTABLE_TOOLS = [...GITHUB_JOB_REPO_TOOLS, ...GITHUB_JOB_PROJECT_TOOLS] as const;
export type GitHubJobGrantableTool = (typeof GITHUB_JOB_GRANTABLE_TOOLS)[number];

const GITHUB_GRANTABLE_SET: ReadonlySet<string> = new Set(GITHUB_JOB_GRANTABLE_TOOLS);
const GITHUB_REPO_TOOL_SET: ReadonlySet<string> = new Set(GITHUB_JOB_REPO_TOOLS);
const GITHUB_PROJECT_TOOL_SET: ReadonlySet<string> = new Set(GITHUB_JOB_PROJECT_TOOLS);

export interface GitHubRepoScope {
  readonly owner: string;
  readonly repo: string;
}

export interface GitHubProjectScope {
  readonly owner: string;
  readonly project_number: number;
}

export interface GitHubJobAppScope {
  readonly repos: readonly GitHubRepoScope[];
  readonly projects: readonly GitHubProjectScope[];
}

export type JobAppScope = GitHubJobAppScope;

export type ScopeValidationResult = { readonly ok: true } | { readonly ok: false; readonly reason: string };

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function normalizeGitHubOwner(value: unknown, field: string): string {
  if (typeof value !== 'string') throw new Error(`${field} must be a GitHub owner name.`);
  const trimmed = value.trim();
  if (!GITHUB_OWNER_RE.test(trimmed)) throw new Error(`${field} "${trimmed}" is not a valid GitHub owner name.`);
  return trimmed;
}

function normalizeGitHubRepo(value: unknown, field: string): string {
  if (typeof value !== 'string') throw new Error(`${field} must be a GitHub repository name.`);
  const trimmed = value.trim();
  if (!GITHUB_REPO_RE.test(trimmed) || trimmed === '.' || trimmed === '..') {
    throw new Error(`${field} "${trimmed}" is not a valid GitHub repository name.`);
  }
  return trimmed;
}

export function isJobGrantableCatalog(catalogId: string): catalogId is 'github' {
  return catalogId === 'github';
}

export function parseAndValidateJobAppGrantSpec(
  catalogId: string,
  rawTools: unknown,
  rawScope: unknown,
): { readonly tools: readonly string[]; readonly scope: JobAppScope } {
  if (!isJobGrantableCatalog(catalogId)) {
    throw new Error(`Job agents cannot be granted access to catalog app "${catalogId}".`);
  }
  if (!Array.isArray(rawTools) || rawTools.length === 0) {
    throw new Error('tools must be a non-empty list of grantable GitHub tool names.');
  }
  const seenTools = new Set<string>();
  for (const item of rawTools) {
    if (typeof item !== 'string' || !GITHUB_GRANTABLE_SET.has(item)) {
      throw new Error(
        `Tool "${String(item)}" cannot be granted to a job agent. Grantable GitHub tools: ${GITHUB_JOB_GRANTABLE_TOOLS.join(', ')}.`,
      );
    }
    seenTools.add(item);
  }
  const tools = [...seenTools].sort((a, b) => a.localeCompare(b));

  if (!isRecord(rawScope)) {
    throw new Error('scope must be an object specifying repos and/or projects.');
  }
  for (const key of Object.keys(rawScope)) {
    if (key !== 'repos' && key !== 'projects') {
      throw new Error(`Unexpected scope field "${key}". Only repos and projects are supported for GitHub.`);
    }
  }

  const repos: GitHubRepoScope[] = [];
  const seenRepos = new Set<string>();
  if (rawScope.repos !== undefined) {
    if (!Array.isArray(rawScope.repos))
      throw new Error('scope.repos must be an array of { owner, repo } or "owner/repo".');
    for (const entry of rawScope.repos) {
      let owner: string;
      let repo: string;
      if (typeof entry === 'string') {
        const parts = entry.trim().split('/');
        if (parts.length !== 2) throw new Error(`Invalid repository scope "${entry}"; expected "owner/repo".`);
        owner = normalizeGitHubOwner(parts[0], 'scope.repos.owner');
        repo = normalizeGitHubRepo(parts[1], 'scope.repos.repo');
      } else if (isRecord(entry)) {
        for (const key of Object.keys(entry)) {
          if (key !== 'owner' && key !== 'repo') throw new Error(`Unexpected repo scope field "${key}".`);
        }
        owner = normalizeGitHubOwner(entry.owner, 'scope.repos.owner');
        repo = normalizeGitHubRepo(entry.repo, 'scope.repos.repo');
      } else {
        throw new Error('Each scope.repos entry must be "owner/repo" or { owner, repo }.');
      }
      const key = `${owner.toLowerCase()}/${repo.toLowerCase()}`;
      if (!seenRepos.has(key)) {
        seenRepos.add(key);
        repos.push({ owner, repo });
      }
    }
  }

  const projects: GitHubProjectScope[] = [];
  const seenProjects = new Set<string>();
  if (rawScope.projects !== undefined) {
    if (!Array.isArray(rawScope.projects)) {
      throw new Error('scope.projects must be an array of { owner, project_number }.');
    }
    for (const entry of rawScope.projects) {
      if (!isRecord(entry)) throw new Error('Each scope.projects entry must be { owner, project_number }.');
      for (const key of Object.keys(entry)) {
        if (key !== 'owner' && key !== 'project_number') throw new Error(`Unexpected project scope field "${key}".`);
      }
      const owner = normalizeGitHubOwner(entry.owner, 'scope.projects.owner');
      if (!isPositiveSafeInt(entry.project_number)) {
        throw new Error('scope.projects.project_number must be a positive integer.');
      }
      const key = `${owner.toLowerCase()}#${entry.project_number}`;
      if (!seenProjects.has(key)) {
        seenProjects.add(key);
        projects.push({ owner, project_number: entry.project_number });
      }
    }
  }

  repos.sort((a, b) => `${a.owner}/${a.repo}`.localeCompare(`${b.owner}/${b.repo}`));
  projects.sort((a, b) => a.owner.localeCompare(b.owner) || a.project_number - b.project_number);

  if (repos.length === 0 && projects.length === 0) {
    throw new Error('scope must include at least one GitHub repository or project.');
  }
  if (repos.length > 20 || projects.length > 20) {
    throw new Error('scope may list at most 20 repositories and 20 projects.');
  }

  const needsRepo = tools.some((tool) => GITHUB_REPO_TOOL_SET.has(tool));
  const needsProject = tools.some((tool) => GITHUB_PROJECT_TOOL_SET.has(tool));
  if (needsRepo && repos.length === 0) {
    throw new Error('Repository tools require at least one repository in scope.repos.');
  }
  if (needsProject && projects.length === 0) {
    throw new Error('Project tools require at least one project in scope.projects.');
  }

  return { tools, scope: { repos, projects } };
}

export function jobScopeHash(scope: JobAppScope): string {
  return sha256Hex(canonicalJson(scope)).slice(0, 16);
}

export function formatJobAppScopeLines(catalogId: string, scope: JobAppScope): readonly string[] {
  if (catalogId !== 'github') return [];
  const lines: string[] = [];
  if (scope.repos.length > 0) {
    lines.push(`Repositories: ${scope.repos.map((r) => `${r.owner}/${r.repo}`).join(', ')}`);
  }
  if (scope.projects.length > 0) {
    lines.push(`Projects: ${scope.projects.map((p) => `${p.owner} #${p.project_number}`).join(', ')}`);
  }
  return lines;
}

const TOOL_ALLOWED_ARGS: Readonly<Record<GitHubJobGrantableTool, ReadonlySet<string>>> = {
  list_issues: new Set([
    'owner',
    'repo',
    'state',
    'labels',
    'since',
    'direction',
    'orderBy',
    'perPage',
    'after',
    'fields',
    'field_filters',
  ]),
  issue_read: new Set(['method', 'owner', 'repo', 'issue_number', 'page', 'perPage']),
  issue_write: new Set([
    'method',
    'owner',
    'repo',
    'issue_number',
    'title',
    'body',
    'state',
    'state_reason',
    'labels',
    'assignees',
    'milestone',
    'type',
    'duplicate_of',
    'issue_fields',
  ]),
  add_issue_comment: new Set(['owner', 'repo', 'issue_number', 'body']),
  update_issue_comment: new Set(['owner', 'repo', 'comment_id', 'body']),
  list_pull_requests: new Set([
    'owner',
    'repo',
    'state',
    'head',
    'base',
    'sort',
    'direction',
    'perPage',
    'page',
    'fields',
  ]),
  pull_request_read: new Set(['method', 'owner', 'repo', 'pullNumber', 'page', 'perPage', 'after']),
  get_file_contents: new Set(['owner', 'repo', 'path', 'ref', 'sha', 'fields']),
  projects_list: new Set([
    'method',
    'owner',
    'owner_type',
    'project_number',
    'fields',
    'field_names',
    'per_page',
    'perPage',
    'after',
    'before',
    'query',
  ]),
  projects_get: new Set([
    'method',
    'owner',
    'owner_type',
    'project_number',
    'field_id',
    'item_id',
    'fields',
    'field_names',
  ]),
  projects_write: new Set([
    'method',
    'owner',
    'owner_type',
    'project_number',
    'item_id',
    'item_owner',
    'item_repo',
    'issue_number',
    'pull_request_number',
    'item_type',
    'updated_field',
    'title',
  ]),
};

/** `get_sub_issues` is excluded because GitHub sub-issues can live in repositories outside the approved scope. */
const ISSUE_READ_METHODS = new Set(['get', 'get_comments', 'get_labels']);
const ISSUE_WRITE_METHODS = new Set(['create', 'update']);
const PR_READ_METHODS = new Set([
  'get',
  'get_diff',
  'get_status',
  'get_files',
  'get_review_comments',
  'get_reviews',
  'get_comments',
  'get_check_runs',
]);
const PROJECTS_LIST_METHODS = new Set(['list_project_fields', 'list_project_items']);
const PROJECTS_GET_METHODS = new Set(['get_project', 'get_project_field', 'get_project_item']);
const PROJECTS_WRITE_METHODS = new Set(['add_project_item', 'update_project_item', 'delete_project_item']);

const TOOL_ALLOWED_METHODS: Readonly<Partial<Record<GitHubJobGrantableTool, ReadonlySet<string>>>> = {
  issue_read: ISSUE_READ_METHODS,
  issue_write: ISSUE_WRITE_METHODS,
  pull_request_read: PR_READ_METHODS,
  projects_list: PROJECTS_LIST_METHODS,
  projects_get: PROJECTS_GET_METHODS,
  projects_write: PROJECTS_WRITE_METHODS,
};

/**
 * Returns a narrowed JSON Schema for a job-granted tool containing only the arguments
 * and method values the host validator permits, so the job agent is never steered into
 * passing host-refused fields or methods.
 */
export function narrowJobToolInputSchema(
  catalogId: string,
  toolName: string,
  inputSchema: Record<string, unknown>,
): Record<string, unknown> {
  if (!isJobGrantableCatalog(catalogId) || !GITHUB_GRANTABLE_SET.has(toolName)) return inputSchema;
  const tool = toolName as GitHubJobGrantableTool;
  const allowedArgs = TOOL_ALLOWED_ARGS[tool];
  const allowedMethods = TOOL_ALLOWED_METHODS[tool];
  const next: Record<string, unknown> = { ...inputSchema };
  if (isRecord(inputSchema.properties)) {
    const filtered: Record<string, unknown> = {};
    for (const [key, prop] of Object.entries(inputSchema.properties)) {
      if (!allowedArgs.has(key)) continue;
      if (key === 'method' && allowedMethods && isRecord(prop)) {
        filtered[key] = { ...prop, enum: [...allowedMethods] };
      } else {
        filtered[key] = prop;
      }
    }
    next.properties = filtered;
  }
  if (Array.isArray(inputSchema.required)) {
    next.required = inputSchema.required.filter(
      (key): key is string => typeof key === 'string' && allowedArgs.has(key),
    );
  }
  next.additionalProperties = false;
  return next;
}

/** Raw GraphQL node IDs (e.g. `PVT_...`, `PVTI_...`, `I_...`) or nested `items` arrays are never allowed in job writes. */
const RAW_NODE_ID_RE = /^(?:PVT|PVTI|PVTF|PVTSSF|I|PR|M|R|O|U)_[A-Za-z0-9_-]{4,}$/u;

function hasAllowedArgsOnly(args: Record<string, unknown>, allowed: ReadonlySet<string>): string | undefined {
  for (const key of Object.keys(args)) {
    if (!allowed.has(key)) return key;
  }
  return undefined;
}

function matchesRepoScope(scope: GitHubJobAppScope, owner: unknown, repo: unknown): boolean {
  if (typeof owner !== 'string' || typeof repo !== 'string') return false;
  const o = owner.trim().toLowerCase();
  const r = repo.trim().toLowerCase();
  return scope.repos.some((entry) => entry.owner.toLowerCase() === o && entry.repo.toLowerCase() === r);
}

function matchesProjectScope(scope: GitHubJobAppScope, owner: unknown, projectNumber: unknown): boolean {
  if (typeof owner !== 'string' || !isPositiveSafeInt(projectNumber)) return false;
  const o = owner.trim().toLowerCase();
  return scope.projects.some((entry) => entry.owner.toLowerCase() === o && entry.project_number === projectNumber);
}

function containsRawNodeId(value: unknown, depth = 0): boolean {
  if (depth > 8) return true;
  if (typeof value === 'string') return RAW_NODE_ID_RE.test(value.trim());
  if (Array.isArray(value)) return value.some((item) => containsRawNodeId(item, depth + 1));
  if (isRecord(value)) return Object.values(value).some((item) => containsRawNodeId(item, depth + 1));
  return false;
}

const MAX_OUTBOUND_TEXT_DEPTH = 16;

function exceedsArgDepth(value: unknown, depth = 0): boolean {
  if (depth > MAX_OUTBOUND_TEXT_DEPTH) return true;
  if (Array.isArray(value)) return value.some((item) => exceedsArgDepth(item, depth + 1));
  if (isRecord(value)) return Object.values(value).some((item) => exceedsArgDepth(item, depth + 1));
  return false;
}

/**
 * Validates a single job agent tool call against the grant's catalog, tool allowlist,
 * allowed argument keys, nesting depth bound, and exact resource scope.
 */
export function validateJobToolCallArgs(
  catalogId: string,
  scope: JobAppScope,
  grantedTools: readonly string[],
  toolName: string,
  args: Record<string, unknown>,
): ScopeValidationResult {
  if (!isJobGrantableCatalog(catalogId)) {
    return { ok: false, reason: `App "${catalogId}" does not support job agent grants.` };
  }
  if (!grantedTools.includes(toolName) || !GITHUB_GRANTABLE_SET.has(toolName)) {
    return { ok: false, reason: `Tool "${toolName}" is not included in this job's approved grant.` };
  }
  if (exceedsArgDepth(args)) {
    return { ok: false, reason: 'Tool arguments are too deeply nested to inspect safely.' };
  }
  const tool = toolName as GitHubJobGrantableTool;
  const unexpected = hasAllowedArgsOnly(args, TOOL_ALLOWED_ARGS[tool]);
  if (unexpected !== undefined) {
    return { ok: false, reason: `Argument "${unexpected}" is not permitted for job agent calls to "${tool}".` };
  }

  switch (tool) {
    case 'list_issues': {
      if (!matchesRepoScope(scope, args.owner, args.repo)) {
        return { ok: false, reason: 'Repository is outside this job’s approved GitHub scope.' };
      }
      return { ok: true };
    }
    case 'issue_read': {
      if (typeof args.method !== 'string' || !ISSUE_READ_METHODS.has(args.method)) {
        return { ok: false, reason: 'issue_read requires a supported read method.' };
      }
      if (!matchesRepoScope(scope, args.owner, args.repo)) {
        return { ok: false, reason: 'Repository is outside this job’s approved GitHub scope.' };
      }
      if (!isPositiveSafeInt(args.issue_number)) {
        return { ok: false, reason: 'issue_read requires a positive integer issue_number.' };
      }
      return { ok: true };
    }
    case 'issue_write': {
      if (typeof args.method !== 'string' || !ISSUE_WRITE_METHODS.has(args.method)) {
        return { ok: false, reason: 'issue_write requires method "create" or "update".' };
      }
      if (!matchesRepoScope(scope, args.owner, args.repo)) {
        return { ok: false, reason: 'Repository is outside this job’s approved GitHub scope.' };
      }
      if (args.method === 'update' && !isPositiveSafeInt(args.issue_number)) {
        return { ok: false, reason: 'issue_write update requires a positive integer issue_number.' };
      }
      return { ok: true };
    }
    case 'add_issue_comment': {
      if (!matchesRepoScope(scope, args.owner, args.repo)) {
        return { ok: false, reason: 'Repository is outside this job’s approved GitHub scope.' };
      }
      if (!isPositiveSafeInt(args.issue_number) || typeof args.body !== 'string' || !args.body.trim()) {
        return { ok: false, reason: 'add_issue_comment requires a positive integer issue_number and non-empty body.' };
      }
      return { ok: true };
    }
    case 'update_issue_comment': {
      if (!matchesRepoScope(scope, args.owner, args.repo)) {
        return { ok: false, reason: 'Repository is outside this job’s approved GitHub scope.' };
      }
      if (!isPositiveSafeInt(args.comment_id) || typeof args.body !== 'string' || !args.body.trim()) {
        return { ok: false, reason: 'update_issue_comment requires a positive integer comment_id and non-empty body.' };
      }
      return { ok: true };
    }
    case 'list_pull_requests': {
      if (!matchesRepoScope(scope, args.owner, args.repo)) {
        return { ok: false, reason: 'Repository is outside this job’s approved GitHub scope.' };
      }
      return { ok: true };
    }
    case 'pull_request_read': {
      if (typeof args.method !== 'string' || !PR_READ_METHODS.has(args.method)) {
        return { ok: false, reason: 'pull_request_read requires a supported read method.' };
      }
      if (!matchesRepoScope(scope, args.owner, args.repo)) {
        return { ok: false, reason: 'Repository is outside this job’s approved GitHub scope.' };
      }
      if (!isPositiveSafeInt(args.pullNumber)) {
        return { ok: false, reason: 'pull_request_read requires a positive integer pullNumber.' };
      }
      return { ok: true };
    }
    case 'get_file_contents': {
      if (!matchesRepoScope(scope, args.owner, args.repo)) {
        return { ok: false, reason: 'Repository is outside this job’s approved GitHub scope.' };
      }
      return { ok: true };
    }
    case 'projects_list': {
      if (typeof args.method !== 'string' || !PROJECTS_LIST_METHODS.has(args.method)) {
        return {
          ok: false,
          reason: 'projects_list for a job agent must specify list_project_fields or list_project_items.',
        };
      }
      if (!matchesProjectScope(scope, args.owner, args.project_number)) {
        return { ok: false, reason: 'Project is outside this job’s approved GitHub scope.' };
      }
      return { ok: true };
    }
    case 'projects_get': {
      if (typeof args.method !== 'string' || !PROJECTS_GET_METHODS.has(args.method)) {
        return { ok: false, reason: 'projects_get requires a supported project read method.' };
      }
      if (!matchesProjectScope(scope, args.owner, args.project_number)) {
        return { ok: false, reason: 'Project is outside this job’s approved GitHub scope.' };
      }
      return { ok: true };
    }
    case 'projects_write': {
      if (typeof args.method !== 'string' || !PROJECTS_WRITE_METHODS.has(args.method)) {
        return {
          ok: false,
          reason:
            'projects_write for a job agent only permits add_project_item, update_project_item, or delete_project_item.',
        };
      }
      if (!matchesProjectScope(scope, args.owner, args.project_number)) {
        return { ok: false, reason: 'Project is outside this job’s approved GitHub scope.' };
      }
      if (args.item_id !== undefined && !isPositiveSafeInt(args.item_id)) {
        return { ok: false, reason: 'projects_write item_id must be a positive integer, never a raw node ID.' };
      }
      if (args.issue_number !== undefined && !isPositiveSafeInt(args.issue_number)) {
        return { ok: false, reason: 'projects_write issue_number must be a positive integer.' };
      }
      if (args.pull_request_number !== undefined && !isPositiveSafeInt(args.pull_request_number)) {
        return { ok: false, reason: 'projects_write pull_request_number must be a positive integer.' };
      }
      const hasItemOwner = args.item_owner !== undefined;
      const hasItemRepo = args.item_repo !== undefined;
      if (args.method === 'add_project_item') {
        if (!hasItemOwner || !hasItemRepo || !matchesRepoScope(scope, args.item_owner, args.item_repo)) {
          return {
            ok: false,
            reason: 'add_project_item requires item_owner and item_repo within this job’s approved GitHub scope.',
          };
        }
        if (args.issue_number === undefined && args.pull_request_number === undefined) {
          return { ok: false, reason: 'add_project_item requires issue_number or pull_request_number.' };
        }
      } else if (hasItemOwner || hasItemRepo) {
        if (!hasItemOwner || !hasItemRepo || !matchesRepoScope(scope, args.item_owner, args.item_repo)) {
          return {
            ok: false,
            reason: 'Project item repository is outside this job’s approved GitHub scope.',
          };
        }
      }
      if (containsRawNodeId(args)) {
        return { ok: false, reason: 'Raw GraphQL node IDs are not permitted in job agent project writes.' };
      }
      return { ok: true };
    }
  }
}

/**
 * Recursively extracts every object key, string, and number in a tool-call arguments object so
 * outbound privacy checks and link guards inspect every field regardless of nesting.
 * Callers must validate depth first via `validateJobToolCallArgs`; anything deeper throws.
 */
export function extractOutboundTexts(value: unknown): readonly string[] {
  const texts: string[] = [];
  const stack: Array<{ readonly node: unknown; readonly depth: number }> = [{ node: value, depth: 0 }];
  while (stack.length > 0) {
    const { node, depth } = stack.pop()!;
    if (depth > MAX_OUTBOUND_TEXT_DEPTH) {
      throw new Error('Tool arguments exceeded maximum inspection depth.');
    }
    if (typeof node === 'string') {
      if (node.length > 0) {
        texts.push(node);
      }
    } else if (typeof node === 'number' && Number.isFinite(node)) {
      texts.push(String(node));
    } else if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i -= 1) {
        stack.push({ node: node[i], depth: depth + 1 });
      }
    } else if (isRecord(node)) {
      const entries = Object.entries(node);
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        const [key, child] = entries[i]!;
        stack.push({ node: child, depth: depth + 1 });
        if (key.length > 0) texts.push(key);
      }
    }
  }
  return texts;
}
