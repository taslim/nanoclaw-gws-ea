import { quoteForCard } from '../../card-text.js';
import { isRecord } from '../../gws-ea/validation.js';
import type { ShopCheckout } from './shop-checkout.js';
import type { CatalogEntryId } from './catalog.js';
import { catalogOutput, displayText, hasOnly, readJson } from './catalog-output.js';
import type { RecentRelayResult } from './store.js';

interface Preview {
  readonly title: string;
  readonly lines: readonly string[];
}

export type CatalogCard =
  | ({ kind: 'full' } & Preview)
  | ({ kind: 'linked'; source: { toolName: string; text: string }; quoteExpiresAt?: string } & Preview)
  | { kind: 'fallback'; reason: 'unsupported' | 'arguments' | 'context'; quoteExpiresAt?: string };

const unsupported = { kind: 'fallback', reason: 'unsupported' } as const;
const changed = { kind: 'fallback', reason: 'arguments' } as const;
const missing = { kind: 'fallback', reason: 'context' } as const;

function labelledFields(args: Record<string, unknown>, labels: Record<string, string>): string[] | undefined {
  const lines: string[] = [];
  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(labels, key) || !displayText(value)) return;
    lines.push(`${labels[key]} · ${quoteForCard(value)}`);
  }
  return lines;
}

function completeTasks(args: Record<string, unknown>, recent: readonly RecentRelayResult[]): CatalogCard {
  const { ids } = args;
  if (!hasOnly(args, ['ids']) || !Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length) return changed;
  const row = recent.find((item) => item.toolName === 'find-tasks');
  if (!row) return missing;
  const result = readJson(row.outcomeJson);
  if (!isRecord(result)) return missing;
  const tasks = catalogOutput('todoist', row.toolName, result);
  if (tasks.kind !== 'tasks') return missing;
  const lines: string[] = [];
  for (const id of ids) {
    if (typeof id !== 'string') return changed;
    const name = tasks.names.get(id);
    if (!displayText(name)) return missing;
    lines.push(quoteForCard(name));
  }
  return {
    kind: 'linked',
    title: ids.length === 1 ? 'Complete this task in Todoist?' : `Complete ${ids.length} tasks in Todoist?`,
    lines,
    source: {
      toolName: row.toolName,
      text: JSON.stringify(ids.map((id: string) => ({ id, content: tasks.names.get(id) }))),
    },
  };
}

function todoist(tool: string, args: Record<string, unknown>): CatalogCard {
  if (tool !== 'add-tasks' && tool !== 'add-projects') return unsupported;
  const tasks = tool === 'add-tasks';
  const key = tasks ? 'tasks' : 'projects';
  const entries = args[key];
  if (!hasOnly(args, [key]) || !Array.isArray(entries) || !entries.length) return changed;
  const lines: string[] = [];
  for (const entry of entries) {
    if (!isRecord(entry)) return changed;
    const { [tasks ? 'content' : 'name']: name, ...details } = entry;
    if (!displayText(name)) return changed;
    const fields = labelledFields(
      details,
      tasks
        ? {
            description: 'Notes',
            dueString: 'Due',
            deadlineDate: 'Deadline',
            priority: 'Priority',
            duration: 'Duration',
          }
        : { color: 'Color', viewStyle: 'View' },
    );
    if (!fields) return changed;
    lines.push([quoteForCard(name), ...fields].join('\n'));
  }
  const noun = tasks ? 'task' : 'project';
  return {
    kind: 'full',
    title: entries.length === 1 ? `Add this ${noun} to Todoist?` : `Add ${entries.length} ${key} to Todoist?`,
    lines,
  };
}

function notion(tool: string, args: Record<string, unknown>): CatalogCard {
  if (tool !== 'notion-create-pages') return unsupported;
  const { pages } = args;
  if (!hasOnly(args, ['pages']) || !Array.isArray(pages) || !pages.length) return changed;
  const lines: string[] = [];
  for (const [index, page] of pages.entries()) {
    if (
      !isRecord(page) ||
      !hasOnly(page, ['properties', 'content']) ||
      !isRecord(page.properties) ||
      !hasOnly(page.properties, ['title']) ||
      !displayText(page.properties.title)
    )
      return changed;
    lines.push(`${pages.length === 1 ? 'Title' : `Page ${index + 1}`} · ${quoteForCard(page.properties.title)}`);
    if (page.content !== undefined) {
      if (!displayText(page.content)) return changed;
      lines.push(`Content · ${quoteForCard(page.content)}`);
    }
  }
  return {
    kind: 'full',
    title: pages.length === 1 ? 'Create this page in Notion?' : `Create ${pages.length} pages in Notion?`,
    lines,
  };
}

function granola(tool: string, args: Record<string, unknown>): CatalogCard {
  if (tool !== 'create_folder') return unsupported;
  const { title, ...details } = args;
  const fields = labelledFields(details, { description: 'Description' });
  return displayText(title) && fields
    ? { kind: 'full', title: 'Create this folder in Granola?', lines: [quoteForCard(title), ...fields] }
    : changed;
}

function saveAddress(args: Record<string, unknown>): CatalogCard {
  const { confirmed, latitude, longitude, pretty_name, street, city, state, country, ...optional } = args;
  const fields = labelledFields(optional, {
    house_number: 'House number',
    floor: 'Floor',
    direction: 'Directions',
    tag: 'Label',
  });
  if (
    confirmed !== true ||
    !Number.isFinite(latitude) ||
    !Number.isFinite(longitude) ||
    !displayText(pretty_name) ||
    !displayText(street) ||
    !displayText(city) ||
    !displayText(state) ||
    !displayText(country) ||
    !fields
  )
    return changed;
  return {
    kind: 'full',
    title: 'Save this address in Chowdeck?',
    lines: [
      quoteForCard(pretty_name),
      quoteForCard(`${street}, ${city}, ${state}, ${country}`),
      ...fields,
      `Map location · ${latitude}, ${longitude}`,
    ],
  };
}

// A name is optional. Do not associate the order with the first restaurant in a search or a substring of its ID.
function restaurant(recent: readonly RecentRelayResult[], vendorId: number): string | undefined {
  for (const row of recent) {
    if (row.toolName !== 'search_restaurants') continue;
    const result = readJson(row.outcomeJson);
    if (!isRecord(result) || result.isError) continue;
    const output = catalogOutput('chowdeck', row.toolName, result);
    if (output.kind === 'unused') continue;
    if (output.kind !== 'restaurants') return;
    const name = output.names.get(vendorId);
    if (name) return quoteForCard(name);
  }
  return undefined;
}

function chowdeck(args: Record<string, unknown>, recent: readonly RecentRelayResult[], now: number): CatalogCard {
  if (
    !hasOnly(args, ['checkout_id', 'fingerprint', 'confirmed']) ||
    args.confirmed !== true ||
    typeof args.checkout_id !== 'string' ||
    typeof args.fingerprint !== 'string'
  )
    return changed;
  for (const row of recent) {
    if (row.toolName !== 'prepare_checkout') continue;
    const result = readJson(row.outcomeJson);
    if (!isRecord(result) || result.isError) continue;
    const quote = catalogOutput('chowdeck', row.toolName, result);
    if (quote.kind !== 'quote') return missing;
    if (quote.id !== args.checkout_id) continue;
    if (quote.fingerprint !== args.fingerprint) return missing;
    if (Date.parse(quote.expiresAt) <= now) return { ...missing, quoteExpiresAt: quote.expiresAt };
    const vendor = restaurant(recent, quote.vendorId);
    return {
      kind: 'linked',
      title: `Place this Chowdeck order for ${quote.total}?`,
      lines: [vendor ?? `Vendor #${quote.vendorId}`, ...quote.lines],
      quoteExpiresAt: quote.expiresAt,
      source: { toolName: row.toolName, text: JSON.stringify(result.structuredContent) },
    };
  }
  return missing;
}

function link(args: Record<string, unknown>, recent: readonly RecentRelayResult[]): CatalogCard {
  const { id, nickname, isDefault } = args;
  if (
    !hasOnly(args, ['id', 'nickname', 'isDefault']) ||
    typeof id !== 'string' ||
    (nickname !== undefined && !displayText(nickname)) ||
    (isDefault !== undefined && isDefault !== 'true' && isDefault !== 'false') ||
    (nickname === undefined && isDefault === undefined)
  )
    return changed;
  const row = recent.find((item) => item.toolName === 'payment-methods_list');
  if (!row) return missing;
  const result = readJson(row.outcomeJson);
  if (!isRecord(result)) return missing;
  const methods = catalogOutput('link', row.toolName, result);
  if (methods.kind !== 'methods') return missing;
  const label = methods.labels.get(id);
  if (!label || [...methods.labels.values()].filter((value) => value === label).length !== 1) return missing;
  return {
    kind: 'linked',
    title: 'Update this card in Link?',
    lines: [
      label,
      ...(nickname ? [`New name · ${quoteForCard(nickname)}`] : []),
      ...(isDefault
        ? [
            isDefault === 'true'
              ? 'Make it your default payment method.'
              : 'Stop using it as your default payment method.',
          ]
        : []),
    ],
    source: { toolName: row.toolName, text: label },
  };
}

function shop(args: Record<string, unknown>, review: ShopCheckout | undefined): CatalogCard {
  const { shop, id, checkout } = args;
  if (
    !hasOnly(args, ['shop', 'id', 'checkout', 'meta']) ||
    !displayText(shop) ||
    typeof id !== 'string' ||
    !isRecord(checkout) ||
    !hasOnly(checkout, ['payment']) ||
    !isRecord(checkout.payment) ||
    !hasOnly(checkout.payment, ['instruments'])
  )
    return changed;
  // The host matched the original call digest before redacting the selected instrument.
  if (!review?.preview || !review.preview.warnings.every(displayText)) return missing;
  const { links } = review.document;
  if (links !== undefined && !(Array.isArray(links) && links.length === 0)) return missing;
  return {
    kind: 'linked',
    title: 'Place this Shop order?',
    lines: [
      `From ${quoteForCard(shop)}`,
      quoteForCard(review.preview.summary),
      ...review.preview.warnings.map((warning) => quoteForCard(warning)),
      `Pay with ${review.method}`,
      'I’ll ask again if the order changes.',
    ],
    source: { toolName: 'get_checkout', text: JSON.stringify(review.document) },
  };
}

function positiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function githubRepoLine(args: Record<string, unknown>): string | undefined {
  const { owner, repo } = args;
  return displayText(owner) && displayText(repo) ? `Repository · ${quoteForCard(`${owner}/${repo}`)}` : undefined;
}

function optionalDisplayText(value: unknown): string | undefined | null {
  if (value === undefined) return undefined;
  return displayText(value) ? value : null;
}

function optionalDisplayTextList(value: unknown): readonly string[] | undefined | null {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every(displayText)) return null;
  return value;
}

function optionalItemId(value: unknown): string | undefined | null {
  if (value === undefined) return undefined;
  if (positiveInt(value)) return String(value);
  return displayText(value) ? value : null;
}

function optionalUpdatedField(value: unknown): string | undefined | null {
  if (value === undefined) return undefined;
  if (!isRecord(value) || !hasOnly(value, ['id', 'value'])) return null;
  const id = optionalItemId(value.id);
  const fieldValue =
    typeof value.value === 'number' && Number.isFinite(value.value)
      ? String(value.value)
      : displayText(value.value)
        ? quoteForCard(value.value)
        : null;
  if (id === undefined || id === null || fieldValue === null) return null;
  return `${quoteForCard(id)} = ${fieldValue}`;
}

function github(tool: string, args: Record<string, unknown>): CatalogCard {
  switch (tool) {
    case 'issue_write': {
      if (
        !hasOnly(args, [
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
        ])
      )
        return changed;
      const repoLine = githubRepoLine(args);
      const { method, issue_number } = args;
      if (!repoLine || (method !== 'create' && method !== 'update')) return changed;
      const title = optionalDisplayText(args.title);
      const body = optionalDisplayText(args.body);
      const state = optionalDisplayText(args.state);
      const stateReason = optionalDisplayText(args.state_reason);
      const labels = optionalDisplayTextList(args.labels);
      const assignees = optionalDisplayTextList(args.assignees);
      if (
        title === null ||
        body === null ||
        state === null ||
        stateReason === null ||
        labels === null ||
        assignees === null
      )
        return changed;
      if (issue_number !== undefined && !positiveInt(issue_number)) return changed;
      if (method === 'create' && title === undefined) return changed;
      if (method === 'update' && issue_number === undefined) return changed;
      const lines = [repoLine];
      if (issue_number !== undefined) lines.push(`Issue · #${issue_number}`);
      if (title !== undefined) lines.push(`Title · ${quoteForCard(title)}`);
      if (state !== undefined) lines.push(`State · ${quoteForCard(state)}`);
      if (stateReason !== undefined) lines.push(`Reason · ${quoteForCard(stateReason)}`);
      if (labels !== undefined)
        lines.push(`Labels · ${labels.length > 0 ? labels.map((label) => quoteForCard(label)).join(', ') : 'none'}`);
      if (assignees !== undefined)
        lines.push(
          `Assignees · ${assignees.length > 0 ? assignees.map((assignee) => quoteForCard(assignee)).join(', ') : 'none'}`,
        );
      if (body !== undefined) lines.push(`Body · ${quoteForCard(body)}`);
      return {
        kind: 'full',
        title: method === 'create' ? 'Create this GitHub issue?' : `Update GitHub issue #${issue_number}?`,
        lines,
      };
    }
    case 'add_issue_comment': {
      const repoLine = githubRepoLine(args);
      const { issue_number, body } = args;
      if (
        !repoLine ||
        !positiveInt(issue_number) ||
        !displayText(body) ||
        !hasOnly(args, ['owner', 'repo', 'issue_number', 'body'])
      )
        return changed;
      return {
        kind: 'full',
        title: `Comment on GitHub issue #${issue_number}?`,
        lines: [repoLine, `Issue · #${issue_number}`, `Comment · ${quoteForCard(body)}`],
      };
    }
    case 'create_pull_request': {
      if (!hasOnly(args, ['owner', 'repo', 'title', 'head', 'base', 'body', 'draft'])) return changed;
      const repoLine = githubRepoLine(args);
      const { title, head, base, draft } = args;
      const body = optionalDisplayText(args.body);
      if (!repoLine || !displayText(title) || !displayText(head) || !displayText(base) || body === null) return changed;
      if (draft !== undefined && typeof draft !== 'boolean') return changed;
      const lines = [repoLine, `Title · ${quoteForCard(title)}`, `Branch · ${quoteForCard(`${head} → ${base}`)}`];
      if (draft === true) lines.push('Draft · yes');
      if (body !== undefined) lines.push(`Body · ${quoteForCard(body)}`);
      return { kind: 'full', title: 'Open this GitHub pull request?', lines };
    }
    case 'merge_pull_request': {
      // GitHub's merge_pull_request handler enforces only `expectedHeadSha` (not `sha`); reject `sha` so the card
      // falls back to raw arguments instead of implying an unenforced merge guard.
      if (
        !hasOnly(args, [
          'owner',
          'repo',
          'pullNumber',
          'merge_method',
          'commit_title',
          'commit_message',
          'expectedHeadSha',
        ])
      )
        return changed;
      const repoLine = githubRepoLine(args);
      const { pullNumber } = args;
      const mergeMethod = optionalDisplayText(args.merge_method);
      const commitTitle = optionalDisplayText(args.commit_title);
      const commitMessage = optionalDisplayText(args.commit_message);
      const expectedHeadSha = optionalDisplayText(args.expectedHeadSha);
      if (
        !repoLine ||
        !positiveInt(pullNumber) ||
        mergeMethod === null ||
        commitTitle === null ||
        commitMessage === null ||
        expectedHeadSha === null
      )
        return changed;
      const lines = [repoLine, `Pull request · #${pullNumber}`];
      if (mergeMethod !== undefined) lines.push(`Method · ${quoteForCard(mergeMethod)}`);
      if (commitTitle !== undefined) lines.push(`Commit · ${quoteForCard(commitTitle)}`);
      if (commitMessage !== undefined) lines.push(`Message · ${quoteForCard(commitMessage)}`);
      if (expectedHeadSha !== undefined) lines.push(`Head SHA · ${quoteForCard(expectedHeadSha)}`);
      return { kind: 'full', title: `Merge GitHub pull request #${pullNumber}?`, lines };
    }
    case 'projects_write': {
      if (!hasOnly(args, ['owner', 'owner_type', 'project_number', 'method', 'title', 'item_id', 'updated_field']))
        return changed;
      const { owner, project_number, method } = args;
      const ownerType = optionalDisplayText(args.owner_type);
      const title = optionalDisplayText(args.title);
      const itemId = optionalItemId(args.item_id);
      const updatedField = optionalUpdatedField(args.updated_field);
      if (
        !displayText(owner) ||
        !displayText(method) ||
        ownerType === null ||
        title === null ||
        itemId === null ||
        updatedField === null
      )
        return changed;
      if (project_number !== undefined && !positiveInt(project_number)) return changed;
      const lines = [`Owner · ${quoteForCard(owner)}`, `Action · ${quoteForCard(method)}`];
      if (ownerType !== undefined) lines.push(`Owner type · ${quoteForCard(ownerType)}`);
      if (project_number !== undefined) lines.push(`Project · #${project_number}`);
      if (title !== undefined) lines.push(`Title · ${quoteForCard(title)}`);
      if (itemId !== undefined) lines.push(`Item · ${quoteForCard(itemId)}`);
      if (updatedField !== undefined) lines.push(`Field · ${updatedField}`);
      return {
        kind: 'full',
        title:
          project_number !== undefined ? `Update GitHub project #${project_number}?` : 'Update this GitHub project?',
        lines,
      };
    }
    default:
      return unsupported;
  }
}

/** Catalog identity comes from the host. Neither a principal's app label nor an assistant's summary picks the copy. */
export function catalogCard(
  app: CatalogEntryId,
  tool: string,
  args: Record<string, unknown>,
  recent: readonly RecentRelayResult[],
  now: number,
  review?: ShopCheckout,
): CatalogCard {
  switch (app) {
    case 'chowdeck':
      if (tool === 'save_address') return saveAddress(args);
      return tool === 'confirm_checkout' ? chowdeck(args, recent, now) : unsupported;
    case 'link':
      return tool === 'payment-methods_update' ? link(args, recent) : unsupported;
    case 'shop':
      return tool === 'complete_checkout' ? shop(args, review) : unsupported;
    case 'todoist':
      if (tool === 'complete-tasks') return completeTasks(args, recent);
      return todoist(tool, args);
    case 'granola':
      return granola(tool, args);
    case 'notion':
      return notion(tool, args);
    case 'github':
      return github(tool, args);
  }
}
