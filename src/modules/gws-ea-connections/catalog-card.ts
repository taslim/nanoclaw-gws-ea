import { isDeepStrictEqual } from 'node:util';

import { quoteForCard } from '../../card-text.js';
import { isRecord } from '../../gws-ea/validation.js';
import { canonicalArgsHash } from './canonical.js';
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
  | { kind: 'fallback'; reason: 'unsupported' | 'arguments' | 'context' };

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
    if (quote.fingerprint !== args.fingerprint || Date.parse(quote.expiresAt) <= now) return missing;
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

/** The relay binds the exact shop and checkout ID on a read. A later update supersedes that read. */
export function shopCheckoutContext(
  args: Record<string, unknown>,
  recent: readonly RecentRelayResult[],
): RecentRelayResult | undefined {
  const { shop, id } = args;
  if (!displayText(shop) || typeof id !== 'string' || !id) return;
  const expected = canonicalArgsHash({ shop, id }).hash;
  for (const row of recent) {
    if (!['get_checkout', 'update_checkout', 'create_checkout'].includes(row.toolName)) continue;
    const result = readJson(row.outcomeJson);
    if (!isRecord(result) || !isRecord(result.structuredContent) || result.structuredContent.id !== id) continue;
    if (row.toolName === 'get_checkout' && row.argsHash === expected) return row;
    return;
  }
  return;
}

function shop(args: Record<string, unknown>, recent: readonly RecentRelayResult[]): CatalogCard {
  const { shop, id, checkout } = args;
  if (
    !hasOnly(args, ['shop', 'id', 'checkout', 'meta']) ||
    !displayText(shop) ||
    typeof id !== 'string' ||
    !isRecord(checkout) ||
    !hasOnly(checkout, ['payment']) ||
    !isRecord(checkout.payment) ||
    !hasOnly(checkout.payment, ['instruments']) ||
    !Array.isArray(checkout.payment.instruments) ||
    checkout.payment.instruments.length !== 1
  )
    return changed;
  const chosen: unknown = checkout.payment.instruments[0];
  if (!isRecord(chosen) || chosen.selected !== true) return changed;
  const row = shopCheckoutContext(args, recent);
  if (!row) return missing;
  const result = readJson(row.outcomeJson);
  if (!isRecord(result)) return missing;
  const output = catalogOutput('shop', row.toolName, result);
  if (
    output.kind !== 'checkout' ||
    !output.instruments.some(
      (instrument) => isRecord(instrument) && isDeepStrictEqual({ ...instrument, selected: true }, chosen),
    )
  )
    return missing;
  // Shop owns the wording of checkout_summary. Keep it intact and never print the instrument on the card.
  return {
    kind: 'linked',
    title: 'Place this order through Shop?',
    lines: [
      quoteForCard(shop),
      quoteForCard(output.summary),
      'Review the payment method and store terms before approving.',
    ],
    source: { toolName: row.toolName, text: JSON.stringify(result.structuredContent) },
  };
}

/** Catalog identity comes from the host. Neither a principal's app label nor an assistant's summary picks the copy. */
export function catalogCard(
  app: CatalogEntryId,
  tool: string,
  args: Record<string, unknown>,
  recent: readonly RecentRelayResult[],
  now: number,
): CatalogCard {
  switch (app) {
    case 'chowdeck':
      if (tool === 'save_address') return saveAddress(args);
      return tool === 'confirm_checkout' ? chowdeck(args, recent, now) : unsupported;
    case 'link':
      return tool === 'payment-methods_update' ? link(args, recent) : unsupported;
    case 'shop':
      return tool === 'complete_checkout' ? shop(args, recent) : unsupported;
    case 'todoist':
      if (tool === 'complete-tasks') return completeTasks(args, recent);
      return todoist(tool, args);
    case 'granola':
      return granola(tool, args);
    case 'notion':
      return notion(tool, args);
  }
}
