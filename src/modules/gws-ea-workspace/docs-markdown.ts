/**
 * Single-pass GFM Markdown compiler for host-mediated Google Docs creation and
 * updates. Parses Markdown once with `mdast-util-from-markdown` +
 * `mdast-util-gfm` into a normalized, strictly sanitized representation that
 * feeds:
 *
 * 1. Privacy & link checks (`plainText` and exact emitted normalized `links`).
 * 2. Clean host-authored HTML (`renderMarkdownHtml`) for single-request
 *    multipart Drive creation (`Content-Type: text/html`).
 * 3. A single atomic, revision-bound Google Docs `batchUpdate` request array
 *    (`compileDocsBatchRequests`) with headings, lists, blockquotes, code
 *    blocks, inline styles, validated links, and styled native tables.
 *
 * Security boundaries:
 * - Raw HTML nodes are never passed through; only exact `<br>` / `<br/>` tags
 *   become line breaks, and all other HTML is rendered as literal text.
 * - Images are never emitted as `<img>` or `insertInlineImage`; only alt text
 *   is kept.
 * - Links must parse as absolute `http:` or `https:` URLs without credentials.
 * - Characters Google Docs strips or mangles on insertion (C0 controls other
 *   than tab/LF, DEL/C1 controls, BMP private-use characters, lone surrogates)
 *   are rejected after entity decoding so privacy matching and UTF-16 offsets
 *   operate on the exact text Google receives.
 */
import type {
  Blockquote,
  Code,
  Definition,
  Heading,
  List,
  ListItem,
  Paragraph,
  PhrasingContent,
  Root,
  RootContent,
  Table,
} from 'mdast';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';

export const MAX_MARKDOWN_BYTES = 200_000;
export const MAX_LIST_DEPTH = 9;
export const MAX_TABLE_ROWS = 200;
export const MAX_TABLE_COLS = 20;
export const MAX_BATCH_REQUESTS = 2_000;

export class MarkdownValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MarkdownValidationError';
  }
}

export interface TextStyleMarks {
  readonly bold?: boolean;
  readonly italic?: boolean;
  readonly strikethrough?: boolean;
  readonly code?: boolean;
  readonly link?: string;
}

export interface StyledRun {
  readonly text: string;
  readonly marks: TextStyleMarks;
}

export interface ListEntry {
  readonly depth: number;
  readonly ordered: boolean;
  /** Unique identifier of the source Markdown list node containing this entry. */
  readonly listId: number;
  /** True when this entry is a continuation block appearing after a nested list inside the same parent list item. */
  readonly continuation?: boolean;
  /** 1-based start number of the list containing this entry when `ordered` is true. */
  readonly startNumber?: number;
  /** Real 1-based ordinal (`startNumber + itemIndex`) for every ordered list entry. */
  readonly ordinal?: number;
  readonly runs: readonly StyledRun[];
}

export type MarkdownBlock =
  | { readonly kind: 'heading'; readonly level: 1 | 2 | 3 | 4 | 5 | 6; readonly runs: readonly StyledRun[] }
  | { readonly kind: 'paragraph'; readonly runs: readonly StyledRun[] }
  | { readonly kind: 'blockquote'; readonly paragraphs: readonly (readonly StyledRun[])[] }
  | { readonly kind: 'code'; readonly text: string }
  | { readonly kind: 'list'; readonly items: readonly ListEntry[] }
  | { readonly kind: 'table'; readonly rows: readonly (readonly (readonly StyledRun[])[])[] }
  | { readonly kind: 'hr' };

export interface ParsedMarkdownDocument {
  readonly blocks: readonly MarkdownBlock[];
  readonly plainText: string;
  readonly links: readonly string[];
}

export interface DocsBatchTarget {
  readonly tabId?: string;
  readonly mode: 'replace' | 'append';
  readonly bodyEndIndex: number;
  readonly trailingParagraphEmpty: boolean;
}

export type DocsApiRequest = Record<string, unknown>;

const BR_TAG_RE = /^<br\s*\/?>$/iu;

function hasForbiddenDocsChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (
      (code <= 0x001f && code !== 0x0009 && code !== 0x000a) ||
      (code >= 0x007f && code <= 0x009f) ||
      (code >= 0xe000 && code <= 0xf8ff)
    ) {
      return true;
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/**
 * Rejects control characters, BMP private-use characters, and lone surrogates
 * that Google Docs strips or rejects on insertion.
 */
export function assertValidDocsText(value: string, label: string): void {
  if (hasForbiddenDocsChar(value)) {
    throw new MarkdownValidationError(`${label} contains unsupported control or private-use characters.`);
  }
}

export function normalizeLineEndings(value: string): string {
  return value.replace(/\r\n?/gu, '\n');
}

function normalizeIdentifier(identifier: string): string {
  return identifier.trim().replace(/\s+/gu, ' ').toLowerCase();
}

function normalizeSafeHttpUrl(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed === '' || hasForbiddenDocsChar(trimmed)) return undefined;
  const parsed = URL.parse(trimmed);
  if (parsed === null) return undefined;
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
  if (parsed.username !== '' || parsed.password !== '') return undefined;
  if (hasForbiddenDocsChar(parsed.href)) return undefined;
  return parsed.href;
}

function sameMarks(a: TextStyleMarks, b: TextStyleMarks): boolean {
  return (
    Boolean(a.bold) === Boolean(b.bold) &&
    Boolean(a.italic) === Boolean(b.italic) &&
    Boolean(a.strikethrough) === Boolean(b.strikethrough) &&
    Boolean(a.code) === Boolean(b.code) &&
    a.link === b.link
  );
}

function pushRun(runs: StyledRun[], text: string, marks: TextStyleMarks): void {
  if (text === '') return;
  const previous = runs.at(-1);
  if (previous && sameMarks(previous.marks, marks)) {
    runs[runs.length - 1] = { text: previous.text + text, marks: previous.marks };
  } else {
    runs.push({ text, marks });
  }
}

interface ParseContext {
  readonly definitions: ReadonlyMap<string, string>;
  readonly links: Set<string>;
  nextListId: number;
}

function collectDefinitions(root: Root): Map<string, string> {
  const definitions = new Map<string, string>();
  const visit = (nodes: readonly RootContent[]): void => {
    for (const node of nodes) {
      if (node.type === 'definition') {
        const def: Definition = node;
        const key = normalizeIdentifier(def.identifier);
        if (!definitions.has(key)) definitions.set(key, def.url);
      } else if ('children' in node && Array.isArray(node.children)) {
        visit(node.children as readonly RootContent[]);
      }
    }
  };
  visit(root.children);
  return definitions;
}

/**
 * Normalizes prose text from mdast nodes: rejects forbidden Docs chars after
 * entity decoding, replaces tabs with spaces (so host-only list prefixes own
 * `\t`), and collapses soft-wrapped newlines to spaces per CommonMark.
 */
function sanitizeProseText(raw: string): string {
  const normalized = normalizeLineEndings(raw);
  assertValidDocsText(normalized, 'markdown');
  return normalized.replace(/\t/gu, ' ').replace(/\n+/gu, ' ');
}

/** Preserves line breaks inside code blocks while rejecting forbidden Docs chars. */
function sanitizeCodeText(raw: string): string {
  const normalized = normalizeLineEndings(raw);
  assertValidDocsText(normalized, 'markdown');
  return normalized.replace(/\t/gu, '  ');
}

/**
 * Hard break character for the current inline container:
 * - `'newline'`: `\n` (table cells, where `\n` creates a new paragraph inside the cell)
 * - `'softbreak'`: `\v` (paragraphs, blockquotes, list items — Google Docs Shift+Enter inside one paragraph)
 * - `'space'`: `' '` (headings, where breaks flatten cleanly)
 */
type HardBreakMode = 'newline' | 'softbreak' | 'space';

function hardBreakChar(mode: HardBreakMode): string {
  if (mode === 'newline') return '\n';
  if (mode === 'softbreak') return '\v';
  return ' ';
}

function collectPhrasingRuns(
  nodes: readonly PhrasingContent[],
  marks: TextStyleMarks,
  breakMode: HardBreakMode,
  context: ParseContext,
  out: StyledRun[],
): void {
  for (const node of nodes) {
    switch (node.type) {
      case 'text':
        pushRun(out, sanitizeProseText(node.value), marks);
        break;
      case 'html': {
        const raw = normalizeLineEndings(node.value);
        assertValidDocsText(raw, 'markdown');
        if (BR_TAG_RE.test(raw.trim())) {
          pushRun(out, hardBreakChar(breakMode), marks);
        } else {
          // Never pass raw HTML through; treat all other HTML as literal text.
          pushRun(out, sanitizeProseText(raw), marks);
        }
        break;
      }
      case 'inlineCode':
        pushRun(out, sanitizeProseText(node.value), { ...marks, code: true });
        break;
      case 'break':
        pushRun(out, hardBreakChar(breakMode), marks);
        break;
      case 'strong':
        collectPhrasingRuns(node.children, { ...marks, bold: true }, breakMode, context, out);
        break;
      case 'emphasis':
        collectPhrasingRuns(node.children, { ...marks, italic: true }, breakMode, context, out);
        break;
      case 'delete':
        collectPhrasingRuns(node.children, { ...marks, strikethrough: true }, breakMode, context, out);
        break;
      case 'link': {
        const safeUrl = normalizeSafeHttpUrl(node.url);
        if (safeUrl) context.links.add(safeUrl);
        collectPhrasingRuns(node.children, safeUrl ? { ...marks, link: safeUrl } : marks, breakMode, context, out);
        break;
      }
      case 'linkReference': {
        const resolved = context.definitions.get(normalizeIdentifier(node.identifier));
        const safeUrl = resolved === undefined ? undefined : normalizeSafeHttpUrl(resolved);
        if (safeUrl) context.links.add(safeUrl);
        collectPhrasingRuns(node.children, safeUrl ? { ...marks, link: safeUrl } : marks, breakMode, context, out);
        break;
      }
      case 'image':
      case 'imageReference': {
        // Never emit <img> or trigger remote image fetches; preserve alt text only.
        const alt = node.alt ? sanitizeProseText(node.alt) : '';
        if (alt !== '') pushRun(out, alt, marks);
        break;
      }
      case 'footnoteReference': {
        const label = sanitizeProseText(`[${node.label ?? node.identifier}]`);
        pushRun(out, label, marks);
        break;
      }
      default: {
        const exhaustive: never = node;
        throw new MarkdownValidationError(`Unsupported inline Markdown node: ${(exhaustive as { type: string }).type}`);
      }
    }
  }
}

function runsText(runs: readonly StyledRun[]): string {
  return runs.map((run) => run.text).join('');
}

function appendSeparator(runs: StyledRun[], separator: string): void {
  if (runs.length > 0 && !runsText(runs).endsWith(separator)) {
    pushRun(runs, separator, {});
  }
}

/** Flattens a GFM table to readable inline lines when nested inside a list or blockquote. */
function flattenTableRuns(table: Table, context: ParseContext): StyledRun[][] {
  const parsed = parseTable(table, context);
  if (parsed.kind !== 'table') return [];
  return parsed.rows.map((row, rowIndex) => {
    const line: StyledRun[] = [];
    for (const [colIndex, cell] of row.entries()) {
      if (colIndex > 0) pushRun(line, ' | ', {});
      for (const run of cell) {
        pushRun(line, run.text.replace(/\n+/gu, ' '), rowIndex === 0 ? { ...run.marks, bold: true } : run.marks);
      }
    }
    return line;
  });
}

function collectListItems(list: List, depth: number, context: ParseContext, out: ListEntry[]): void {
  if (depth >= MAX_LIST_DEPTH) {
    throw new MarkdownValidationError(`Markdown list nesting exceeds maximum depth of ${MAX_LIST_DEPTH}.`);
  }
  const listId = context.nextListId;
  context.nextListId += 1;
  const ordered = Boolean(list.ordered);
  const startNumber = ordered ? (list.start ?? 1) : undefined;

  for (const [itemIndex, child] of list.children.entries()) {
    const item: ListItem = child;
    const itemRuns: StyledRun[] = [];
    if (typeof item.checked === 'boolean') {
      pushRun(itemRuns, item.checked ? '☑ ' : '☐ ', {});
    }
    let emittedPrimary = false;
    let emittedAny = false;
    const flushRuns = (forceEmpty: boolean): void => {
      if (itemRuns.length === 0 && !forceEmpty) return;
      if (!emittedPrimary) {
        out.push({
          depth,
          ordered,
          listId,
          ...(startNumber === undefined ? {} : { startNumber, ordinal: startNumber + itemIndex }),
          runs: itemRuns.splice(0),
        });
        emittedPrimary = true;
        emittedAny = true;
      } else {
        out.push({
          depth,
          ordered,
          listId,
          continuation: true,
          ...(startNumber === undefined ? {} : { startNumber, ordinal: startNumber + itemIndex }),
          runs: itemRuns.splice(0),
        });
        emittedAny = true;
      }
    };

    for (const block of item.children) {
      switch (block.type) {
        case 'paragraph':
          appendSeparator(itemRuns, ' ');
          collectPhrasingRuns(block.children, {}, 'softbreak', context, itemRuns);
          break;
        case 'list':
          flushRuns(false);
          emittedPrimary = true;
          emittedAny = true;
          collectListItems(block, depth + 1, context, out);
          break;
        case 'code': {
          const codeText = sanitizeCodeText(block.value).replace(/\n/gu, '\v');
          if (codeText !== '') {
            appendSeparator(itemRuns, '\v');
            pushRun(itemRuns, codeText, { code: true });
          }
          break;
        }
        case 'heading':
          appendSeparator(itemRuns, ' ');
          collectPhrasingRuns(block.children, { bold: true }, 'space', context, itemRuns);
          break;
        case 'blockquote': {
          const quoted: StyledRun[][] = [];
          collectBlockquoteParagraphs(block, context, quoted);
          for (const runs of quoted) {
            if (runs.length === 0) continue;
            appendSeparator(itemRuns, '\v');
            for (const run of runs) pushRun(itemRuns, run.text, { ...run.marks, italic: true });
          }
          break;
        }
        case 'table': {
          const lines = flattenTableRuns(block, context);
          for (const line of lines) {
            if (line.length === 0) continue;
            appendSeparator(itemRuns, '\v');
            for (const run of line) pushRun(itemRuns, run.text, run.marks);
          }
          break;
        }
        case 'html': {
          const literal = sanitizeProseText(block.value).trim();
          if (literal !== '') {
            appendSeparator(itemRuns, ' ');
            pushRun(itemRuns, literal, {});
          }
          break;
        }
        case 'thematicBreak':
          appendSeparator(itemRuns, '\v');
          pushRun(itemRuns, '---', {});
          break;
        case 'footnoteDefinition': {
          const label = sanitizeProseText(`[${block.label ?? block.identifier}]: `);
          const nested: MarkdownBlock[] = [];
          collectBlocks(block.children, context, nested);
          const text = nested
            .map(blockPlainText)
            .filter((part) => part !== '')
            .join(' ');
          appendSeparator(itemRuns, '\v');
          pushRun(itemRuns, label, { bold: true });
          if (text !== '') pushRun(itemRuns, text.replace(/\n/gu, '\v'), {});
          break;
        }
        case 'definition':
          break;
        default:
          throw new MarkdownValidationError(
            `Unsupported Markdown block inside list item: ${(block as { type: string }).type}.`,
          );
      }
    }
    flushRuns(!emittedAny);
  }
}

function collectBlockquoteParagraphs(quote: Blockquote, context: ParseContext, out: StyledRun[][]): void {
  for (const child of quote.children) {
    switch (child.type) {
      case 'paragraph': {
        const runs: StyledRun[] = [];
        collectPhrasingRuns(child.children, {}, 'softbreak', context, runs);
        if (runs.length > 0) out.push(runs);
        break;
      }
      case 'blockquote':
        collectBlockquoteParagraphs(child, context, out);
        break;
      case 'heading': {
        const runs: StyledRun[] = [];
        collectPhrasingRuns(child.children, { bold: true }, 'space', context, runs);
        if (runs.length > 0) out.push(runs);
        break;
      }
      case 'code': {
        const text = sanitizeCodeText(child.value).replace(/\n/gu, '\v');
        if (text !== '') out.push([{ text, marks: { code: true } }]);
        break;
      }
      case 'list': {
        const items: ListEntry[] = [];
        collectListItems(child, 0, context, items);
        for (const item of items) {
          const bullet = item.ordered ? `${item.ordinal ?? 1}. ` : '• ';
          const prefix = `${'  '.repeat(item.depth)}${bullet}`;
          out.push([{ text: prefix, marks: {} }, ...item.runs]);
        }
        break;
      }
      case 'table': {
        const lines = flattenTableRuns(child, context);
        for (const line of lines) {
          if (line.length > 0) out.push(line);
        }
        break;
      }
      case 'html': {
        const literal = sanitizeProseText(child.value).trim();
        if (literal !== '') out.push([{ text: literal, marks: {} }]);
        break;
      }
      case 'thematicBreak':
        out.push([{ text: '---', marks: {} }]);
        break;
      case 'footnoteDefinition': {
        const label = sanitizeProseText(`[${child.label ?? child.identifier}]: `);
        const nested: MarkdownBlock[] = [];
        collectBlocks(child.children, context, nested);
        const text = nested
          .map(blockPlainText)
          .filter((part) => part !== '')
          .join('\v');
        out.push([{ text: label, marks: { bold: true } }, ...(text !== '' ? [{ text, marks: {} }] : [])]);
        break;
      }
      case 'definition':
        break;
      default:
        throw new MarkdownValidationError(
          `Unsupported Markdown block inside blockquote: ${(child as { type: string }).type}.`,
        );
    }
  }
}

function parseTable(node: Table, context: ParseContext): MarkdownBlock {
  if (node.children.length === 0) {
    throw new MarkdownValidationError('Markdown table must contain at least one row.');
  }
  if (node.children.length > MAX_TABLE_ROWS) {
    throw new MarkdownValidationError(`Markdown table exceeds maximum of ${MAX_TABLE_ROWS} rows.`);
  }
  const cols = Math.max(...node.children.map((row) => row.children.length));
  if (cols === 0) {
    throw new MarkdownValidationError('Markdown table must contain at least one column.');
  }
  if (cols > MAX_TABLE_COLS) {
    throw new MarkdownValidationError(`Markdown table exceeds maximum of ${MAX_TABLE_COLS} columns.`);
  }
  const rows: StyledRun[][][] = node.children.map((row) => {
    const cells: StyledRun[][] = [];
    for (let c = 0; c < cols; c += 1) {
      const cell = row.children[c];
      const runs: StyledRun[] = [];
      if (cell) collectPhrasingRuns(cell.children, {}, 'newline', context, runs);
      cells.push(runs);
    }
    return cells;
  });
  return { kind: 'table', rows };
}

function collectBlocks(nodes: readonly RootContent[], context: ParseContext, out: MarkdownBlock[]): void {
  for (const node of nodes) {
    switch (node.type) {
      case 'heading': {
        const heading: Heading = node;
        const runs: StyledRun[] = [];
        collectPhrasingRuns(heading.children, {}, 'space', context, runs);
        if (runs.length > 0) out.push({ kind: 'heading', level: heading.depth, runs });
        break;
      }
      case 'paragraph': {
        const paragraph: Paragraph = node;
        const runs: StyledRun[] = [];
        collectPhrasingRuns(paragraph.children, {}, 'softbreak', context, runs);
        if (runs.length > 0) out.push({ kind: 'paragraph', runs });
        break;
      }
      case 'blockquote': {
        const paragraphs: StyledRun[][] = [];
        collectBlockquoteParagraphs(node, context, paragraphs);
        if (paragraphs.length > 0) out.push({ kind: 'blockquote', paragraphs });
        break;
      }
      case 'code': {
        const code: Code = node;
        const text = sanitizeCodeText(code.value);
        out.push({ kind: 'code', text });
        break;
      }
      case 'list': {
        const items: ListEntry[] = [];
        collectListItems(node, 0, context, items);
        if (items.length > 0) out.push({ kind: 'list', items });
        break;
      }
      case 'table':
        out.push(parseTable(node, context));
        break;
      case 'thematicBreak':
        out.push({ kind: 'hr' });
        break;
      case 'html': {
        const raw = normalizeLineEndings(node.value);
        assertValidDocsText(raw, 'markdown');
        const literal = sanitizeProseText(raw).trim();
        if (literal !== '') out.push({ kind: 'paragraph', runs: [{ text: literal, marks: {} }] });
        break;
      }
      case 'footnoteDefinition': {
        const label = sanitizeProseText(`[${node.label ?? node.identifier}]: `);
        const prefix: StyledRun = { text: label, marks: { bold: true } };
        const nested: MarkdownBlock[] = [];
        collectBlocks(node.children, context, nested);
        if (nested.length === 0) {
          out.push({ kind: 'paragraph', runs: [prefix] });
        } else if (nested[0]?.kind === 'paragraph') {
          out.push({ kind: 'paragraph', runs: [prefix, ...nested[0].runs] });
          for (const extra of nested.slice(1)) out.push(extra);
        } else {
          out.push({ kind: 'paragraph', runs: [prefix] });
          for (const block of nested) out.push(block);
        }
        break;
      }
      case 'definition':
        break;
      default:
        throw new MarkdownValidationError(`Unsupported Markdown block: ${(node as { type: string }).type}.`);
    }
  }
}

function blockPlainText(block: MarkdownBlock): string {
  const normalizeBreaks = (value: string): string => value.replace(/\v/gu, '\n');
  switch (block.kind) {
    case 'heading':
    case 'paragraph':
      return normalizeBreaks(runsText(block.runs));
    case 'blockquote':
      return block.paragraphs.map((runs) => normalizeBreaks(runsText(runs))).join('\n');
    case 'code':
      return block.text;
    case 'list':
      return block.items
        .map((item) => {
          const prefix =
            !item.continuation && item.ordered && item.startNumber !== 1 && item.ordinal !== undefined
              ? `${item.ordinal}. `
              : '';
          return `${prefix}${normalizeBreaks(runsText(item.runs))}`;
        })
        .join('\n');
    case 'table':
      return block.rows.map((row) => row.map((cell) => normalizeBreaks(runsText(cell))).join('\t')).join('\n');
    case 'hr':
      return '';
  }
}

/**
 * Parse GFM Markdown once into a strictly sanitized, bounded representation
 * shared by privacy checks, HTML creation, and Docs API batch compilation.
 */
export function parseMarkdownForDocs(source: string): ParsedMarkdownDocument {
  if (Buffer.byteLength(source, 'utf8') > MAX_MARKDOWN_BYTES) {
    throw new MarkdownValidationError(`Markdown exceeds maximum size of ${MAX_MARKDOWN_BYTES} bytes.`);
  }
  const normalized = normalizeLineEndings(source);
  assertValidDocsText(normalized, 'markdown');
  const root = fromMarkdown(normalized, {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  });
  const context: ParseContext = {
    definitions: collectDefinitions(root),
    links: new Set<string>(),
    nextListId: 1,
  };
  const blocks: MarkdownBlock[] = [];
  collectBlocks(root.children, context, blocks);
  const plainText = blocks
    .map(blockPlainText)
    .filter((part) => part !== '')
    .join('\n');
  return {
    blocks,
    plainText,
    links: [...context.links],
  };
}

// ---------------------------------------------------------------------------
// Host-generated HTML for single-request multipart Drive document creation
// ---------------------------------------------------------------------------

function escapeHtmlText(value: string): string {
  return value.replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;');
}

function escapeHtmlAttr(value: string): string {
  return escapeHtmlText(value).replace(/"/gu, '&quot;').replace(/'/gu, '&#39;');
}

function renderRunsHtml(runs: readonly StyledRun[]): string {
  return runs
    .map((run) => {
      let html = escapeHtmlText(run.text).replace(/[\n\v]/gu, '<br>');
      if (run.marks.code) {
        html = `<code style="font-family:Courier New,monospace;background-color:#f3f4f6;padding:1px 3px;white-space:pre-wrap;">${html}</code>`;
      }
      if (run.marks.strikethrough) html = `<s>${html}</s>`;
      if (run.marks.italic) html = `<em>${html}</em>`;
      if (run.marks.bold) html = `<strong>${html}</strong>`;
      if (run.marks.link) {
        html = `<a href="${escapeHtmlAttr(run.marks.link)}" style="color:#1155cc;">${html}</a>`;
      }
      return html;
    })
    .join('');
}

function renderListHtml(items: readonly ListEntry[]): string {
  const parts: string[] = [];
  const stack: Array<{ readonly tag: 'ul' | 'ol'; readonly listId: number; hasOpenLi: boolean }> = [];
  const closeTop = (): void => {
    const popped = stack.pop();
    if (!popped) return;
    if (popped.hasOpenLi) parts.push('</li>');
    parts.push(`</${popped.tag}>`);
  };

  for (const item of items) {
    const tag: 'ul' | 'ol' = item.ordered ? 'ol' : 'ul';
    const targetDepth = item.depth + 1;
    while (stack.length > targetDepth) {
      closeTop();
    }

    const top = stack.at(-1);
    if (item.continuation && stack.length === targetDepth && top && top.hasOpenLi) {
      parts.push(`<p>${renderRunsHtml(item.runs)}</p>`);
      continue;
    }

    if (stack.length === targetDepth && top) {
      if (top.tag !== tag || (tag === 'ol' && top.listId !== item.listId)) {
        closeTop();
      } else if (top.hasOpenLi) {
        parts.push('</li>');
        top.hasOpenLi = false;
      }
    }

    while (stack.length < targetDepth - 1) {
      parts.push('<ul><li>');
      stack.push({ tag: 'ul', listId: -1, hasOpenLi: true });
    }
    if (stack.length < targetDepth) {
      const startAttr =
        tag === 'ol' && item.startNumber !== undefined && item.startNumber !== 1 ? ` start="${item.startNumber}"` : '';
      parts.push(`<${tag}${startAttr}>`);
      stack.push({ tag, listId: item.listId, hasOpenLi: false });
    }

    const current = stack.at(-1);
    parts.push(`<li>${renderRunsHtml(item.runs)}`);
    if (current) current.hasOpenLi = true;
  }

  while (stack.length > 0) {
    closeTop();
  }
  return parts.join('');
}

/**
 * Renders a parsed Markdown document into strictly escaped, host-styled HTML
 * suitable for Google Drive's HTML-to-Google-Doc multipart import.
 */
export function renderMarkdownHtml(document: ParsedMarkdownDocument): string {
  const body = document.blocks
    .map((block) => {
      switch (block.kind) {
        case 'heading':
          return `<h${block.level}>${renderRunsHtml(block.runs)}</h${block.level}>`;
        case 'paragraph':
          return `<p>${renderRunsHtml(block.runs)}</p>`;
        case 'blockquote':
          return `<blockquote style="border-left:3px solid #d0d7de;padding-left:10px;color:#4b5563;">${block.paragraphs.map((runs) => `<p>${renderRunsHtml(runs)}</p>`).join('')}</blockquote>`;
        case 'code':
          return `<pre style="font-family:Courier New,monospace;background-color:#f6f8fa;padding:8px;">${escapeHtmlText(block.text)}</pre>`;
        case 'list':
          return renderListHtml(block.items);
        case 'table': {
          const [header, ...bodyRows] = block.rows;
          const headHtml =
            header === undefined
              ? ''
              : `<thead><tr>${header
                  .map(
                    (cell) =>
                      `<th style="border:1px solid #d0d7de;background-color:#f3f4f6;padding:6px 8px;text-align:left;font-weight:bold;">${renderRunsHtml(cell)}</th>`,
                  )
                  .join('')}</tr></thead>`;
          const rowsHtml =
            bodyRows.length === 0
              ? ''
              : `<tbody>${bodyRows
                  .map(
                    (row) =>
                      `<tr>${row
                        .map(
                          (cell) =>
                            `<td style="border:1px solid #d0d7de;padding:6px 8px;text-align:left;">${renderRunsHtml(cell)}</td>`,
                        )
                        .join('')}</tr>`,
                  )
                  .join('')}</tbody>`;
          return `<table style="border-collapse:collapse;width:100%;">${headHtml}${rowsHtml}</table>`;
        }
        case 'hr':
          return '<hr>';
      }
    })
    .join('\n');
  return `<!doctype html><html><head><meta charset="utf-8"></head><body style="font-family:Arial,sans-serif;font-size:11pt;line-height:1.4;">${body}</body></html>`;
}

// ---------------------------------------------------------------------------
// Single-batch Google Docs API v1 request compiler
// ---------------------------------------------------------------------------

const BORDER_COLOR = { color: { rgbColor: { red: 0.816, green: 0.843, blue: 0.871 } } };
const HEADER_BG_COLOR = { color: { rgbColor: { red: 0.953, green: 0.957, blue: 0.965 } } };
const CODE_BG_COLOR = { color: { rgbColor: { red: 0.965, green: 0.973, blue: 0.98 } } };
const QUOTE_TEXT_COLOR = { color: { rgbColor: { red: 0.294, green: 0.333, blue: 0.388 } } };
const LINK_TEXT_COLOR = { color: { rgbColor: { red: 0.067, green: 0.333, blue: 0.8 } } };

const SOLID_TABLE_BORDER = {
  color: BORDER_COLOR,
  width: { magnitude: 0.75, unit: 'PT' },
  dashStyle: 'SOLID',
};

const CELL_PADDING = { magnitude: 5, unit: 'PT' };

const FULL_PARAGRAPH_STYLE_FIELDS = [
  'namedStyleType',
  'alignment',
  'direction',
  'indentStart',
  'indentFirstLine',
  'indentEnd',
  'lineSpacing',
  'spaceAbove',
  'spaceBelow',
  'borderTop',
  'borderRight',
  'borderLeft',
  'borderBottom',
  'borderBetween',
  'shading',
  'pageBreakBefore',
  'keepWithNext',
  'keepLinesTogether',
].join(',');

const FULL_TEXT_STYLE_FIELDS = [
  'bold',
  'italic',
  'strikethrough',
  'underline',
  'smallCaps',
  'baselineOffset',
  'backgroundColor',
  'foregroundColor',
  'weightedFontFamily',
  'fontSize',
  'link',
].join(',');

function location(index: number, tabId: string | undefined): Record<string, unknown> {
  return tabId ? { index, tabId } : { index };
}

function range(startIndex: number, endIndex: number, tabId: string | undefined): Record<string, unknown> {
  return tabId ? { startIndex, endIndex, tabId } : { startIndex, endIndex };
}

function baseParagraphStyle(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    namedStyleType: 'NORMAL_TEXT',
    alignment: 'START',
    direction: 'LEFT_TO_RIGHT',
    indentStart: { magnitude: 0, unit: 'PT' },
    indentFirstLine: { magnitude: 0, unit: 'PT' },
    indentEnd: { magnitude: 0, unit: 'PT' },
    pageBreakBefore: false,
    keepWithNext: false,
    keepLinesTogether: false,
    ...overrides,
  };
}

function resetParagraphRequests(startIndex: number, endIndex: number, tabId: string | undefined): DocsApiRequest[] {
  return [
    { deleteParagraphBullets: { range: range(startIndex, endIndex, tabId) } },
    {
      updateParagraphStyle: {
        range: range(startIndex, endIndex, tabId),
        paragraphStyle: baseParagraphStyle(),
        fields: FULL_PARAGRAPH_STYLE_FIELDS,
      },
    },
  ];
}

function resetTextStyleRequest(startIndex: number, endIndex: number, tabId: string | undefined): DocsApiRequest {
  return {
    updateTextStyle: {
      range: range(startIndex, endIndex, tabId),
      textStyle: {
        bold: false,
        italic: false,
        strikethrough: false,
        underline: false,
        smallCaps: false,
        baselineOffset: 'NONE',
      },
      fields: FULL_TEXT_STYLE_FIELDS,
    },
  };
}

function pushInlineStyleRequests(
  runs: readonly StyledRun[],
  baseOffset: number,
  tabId: string | undefined,
  extraDefaults: { readonly bold?: boolean; readonly italic?: boolean } | undefined,
  requests: DocsApiRequest[],
): void {
  let cursor = baseOffset;
  for (const run of runs) {
    const length = run.text.length;
    if (length === 0) continue;
    const style: Record<string, unknown> = {};
    const fields: string[] = [];
    if (run.marks.bold || extraDefaults?.bold) {
      style.bold = true;
      fields.push('bold');
    }
    if (run.marks.italic || extraDefaults?.italic) {
      style.italic = true;
      fields.push('italic');
    }
    if (run.marks.strikethrough) {
      style.strikethrough = true;
      fields.push('strikethrough');
    }
    if (run.marks.code) {
      style.weightedFontFamily = { fontFamily: 'Courier New' };
      style.backgroundColor = CODE_BG_COLOR;
      fields.push('weightedFontFamily', 'backgroundColor');
    }
    if (run.marks.link) {
      style.link = { url: run.marks.link };
      style.foregroundColor = LINK_TEXT_COLOR;
      style.underline = true;
      fields.push('link', 'foregroundColor', 'underline');
    }
    if (fields.length > 0) {
      requests.push({
        updateTextStyle: {
          range: range(cursor, cursor + length, tabId),
          textStyle: style,
          fields: fields.join(','),
        },
      });
    }
    cursor += length;
  }
}

/**
 * Google Docs API v1 empty-table cell paragraph start offset for an
 * `insertTable` at `insertIndex` with `cols` columns:
 * table starts at `S = insertIndex + 1`, and zero-based cell `(row, col)`
 * starts at `S + 3 + row * (2 * cols + 1) + 2 * col`.
 */
export function emptyTableCellStartIndex(insertIndex: number, cols: number, row: number, col: number): number {
  const tableStart = insertIndex + 1;
  return tableStart + 3 + row * (2 * cols + 1) + 2 * col;
}

function emitTableBlock(
  rows: readonly (readonly (readonly StyledRun[])[])[],
  baseIndex: number,
  tabId: string | undefined,
  requests: DocsApiRequest[],
): void {
  const rowCount = rows.length;
  const colCount = rows[0]?.length ?? 0;
  if (rowCount === 0 || colCount === 0) return;

  requests.push({
    insertTable: {
      rows: rowCount,
      columns: colCount,
      location: location(baseIndex, tabId),
    },
  });

  // Reset the paragraph Google inserts right above the table at `baseIndex` so
  // it never inherits bullets or paragraph styling from a following list block.
  requests.push(...resetParagraphRequests(baseIndex, baseIndex + 1, tabId));

  // Populate cells from bottom-right to top-left so earlier cell offsets stay valid.
  for (let r = rowCount - 1; r >= 0; r -= 1) {
    const row = rows[r];
    if (!row) continue;
    for (let c = colCount - 1; c >= 0; c -= 1) {
      const cellRuns = row[c];
      if (!cellRuns || cellRuns.length === 0) continue;
      const cellText = runsText(cellRuns);
      if (cellText === '') continue;
      const cellStart = emptyTableCellStartIndex(baseIndex, colCount, r, c);
      requests.push({
        insertText: {
          location: location(cellStart, tabId),
          text: cellText,
        },
      });
      requests.push(resetTextStyleRequest(cellStart, cellStart + cellText.length, tabId));
      pushInlineStyleRequests(cellRuns, cellStart, tabId, r === 0 ? { bold: true } : undefined, requests);
    }
  }

  const tableStart = baseIndex + 1;
  const tableStartLocation = location(tableStart, tabId);

  // Full-table borders and cell padding.
  requests.push({
    updateTableCellStyle: {
      tableRange: {
        tableCellLocation: { tableStartLocation, rowIndex: 0, columnIndex: 0 },
        rowSpan: rowCount,
        columnSpan: colCount,
      },
      tableCellStyle: {
        borderTop: SOLID_TABLE_BORDER,
        borderBottom: SOLID_TABLE_BORDER,
        borderLeft: SOLID_TABLE_BORDER,
        borderRight: SOLID_TABLE_BORDER,
        paddingTop: CELL_PADDING,
        paddingBottom: CELL_PADDING,
        paddingLeft: CELL_PADDING,
        paddingRight: CELL_PADDING,
      },
      fields: 'borderTop,borderBottom,borderLeft,borderRight,paddingTop,paddingBottom,paddingLeft,paddingRight',
    },
  });

  // Header row background shading.
  requests.push({
    updateTableCellStyle: {
      tableRange: {
        tableCellLocation: { tableStartLocation, rowIndex: 0, columnIndex: 0 },
        rowSpan: 1,
        columnSpan: colCount,
      },
      tableCellStyle: {
        backgroundColor: HEADER_BG_COLOR,
      },
      fields: 'backgroundColor',
    },
  });

  // Pin header row and prevent mid-row page splits.
  requests.push({
    updateTableRowStyle: {
      tableStartLocation,
      rowIndices: [0],
      tableRowStyle: {
        tableHeader: true,
        preventOverflow: true,
      },
      fields: 'tableHeader,preventOverflow',
    },
  });
  if (rowCount > 1) {
    requests.push({
      updateTableRowStyle: {
        tableStartLocation,
        rowIndices: Array.from({ length: rowCount - 1 }, (_, i) => i + 1),
        tableRowStyle: {
          preventOverflow: true,
        },
        fields: 'preventOverflow',
      },
    });
  }
}

function emitListBlock(
  items: readonly ListEntry[],
  baseIndex: number,
  needsTrailingNewline: boolean,
  tabId: string | undefined,
  requests: DocsApiRequest[],
): void {
  const hasExplicitStart = items.some(
    (item) => item.ordered && item.startNumber !== undefined && item.startNumber !== 1,
  );

  if (hasExplicitStart) {
    // Google Docs `createParagraphBullets` always starts numbering at 1; render
    // list trees with a non-1 start using each item's real ordinal and indentation.
    const markerOf = (item: ListEntry): string =>
      item.continuation ? '' : item.ordered ? `${item.ordinal ?? 1}. ` : '• ';
    const lines = items.map((item) => `${markerOf(item)}${runsText(item.runs)}`);
    const fullText = lines.join('\n') + (needsTrailingNewline ? '\n' : '');
    if (fullText.length === 0) return;

    requests.push({ insertText: { location: location(baseIndex, tabId), text: fullText } });
    const paragraphRangeEnd = baseIndex + fullText.length + (needsTrailingNewline ? 0 : 1);
    requests.push({ deleteParagraphBullets: { range: range(baseIndex, paragraphRangeEnd, tabId) } });
    requests.push(resetTextStyleRequest(baseIndex, baseIndex + fullText.length, tabId));

    let cursor = baseIndex;
    for (const item of items) {
      const marker = markerOf(item);
      const itemLen = marker.length + runsText(item.runs).length;
      const indent = (item.depth + 1) * 18;
      requests.push({
        updateParagraphStyle: {
          range: range(cursor, cursor + itemLen + 1, tabId),
          paragraphStyle: baseParagraphStyle({
            indentStart: { magnitude: indent, unit: 'PT' },
            indentFirstLine: { magnitude: indent, unit: 'PT' },
          }),
          fields: FULL_PARAGRAPH_STYLE_FIELDS,
        },
      });
      pushInlineStyleRequests(item.runs, cursor + marker.length, tabId, undefined, requests);
      cursor += itemLen + 1;
    }
    return;
  }

  const lines = items.map((item) =>
    item.continuation ? runsText(item.runs) : `${'\t'.repeat(item.depth)}${runsText(item.runs)}`,
  );
  const fullText = lines.join('\n') + (needsTrailingNewline ? '\n' : '');
  if (fullText.length === 0) return;

  requests.push({
    insertText: {
      location: location(baseIndex, tabId),
      text: fullText,
    },
  });

  // Apply base paragraph/text resets and inline runs BEFORE createParagraphBullets,
  // because createParagraphBullets removes leading \t characters and shifts offsets.
  const paragraphRangeEnd = baseIndex + fullText.length + (needsTrailingNewline ? 0 : 1);
  requests.push({
    updateParagraphStyle: {
      range: range(baseIndex, paragraphRangeEnd, tabId),
      paragraphStyle: baseParagraphStyle(),
      fields: FULL_PARAGRAPH_STYLE_FIELDS,
    },
  });
  requests.push(resetTextStyleRequest(baseIndex, baseIndex + fullText.length, tabId));

  let cursor = baseIndex;
  for (const item of items) {
    const contentStart = cursor + (item.continuation ? 0 : item.depth);
    pushInlineStyleRequests(item.runs, contentStart, tabId, undefined, requests);
    cursor = contentStart + runsText(item.runs).length + 1; // +1 for newline
  }

  // First createParagraphBullets call converts all leading \t into nesting levels
  // and strips them across the whole contiguous list, giving root items one shared listId.
  const rootPreset = items[0]?.ordered ? 'NUMBERED_DECIMAL_ALPHA_ROMAN' : 'BULLET_DISC_CIRCLE_SQUARE';
  requests.push({
    createParagraphBullets: {
      range: range(baseIndex, paragraphRangeEnd, tabId),
      bulletPreset: rootPreset,
    },
  });

  // Compute post-strip paragraph ranges (every leading \t has been removed).
  const strippedItems: Array<{ readonly item: ListEntry; readonly start: number; readonly end: number }> = [];
  let strippedCursor = baseIndex;
  for (const item of items) {
    const end = strippedCursor + runsText(item.runs).length + 1;
    strippedItems.push({ item, start: strippedCursor, end });
    strippedCursor = end;
  }

  // If mixed ordered/unordered sublists exist, re-insert each differing run's leading \t
  // characters right before calling createParagraphBullets so Google Docs preserves nesting
  // depth instead of flattening the run to level 0, then immediately strips those tabs back out.
  const rootOrdered = Boolean(items[0]?.ordered);
  const overrideRuns: Array<{
    readonly ordered: boolean;
    readonly entries: Array<{ readonly item: ListEntry; readonly start: number; readonly end: number }>;
  }> = [];
  for (const entry of strippedItems) {
    if (entry.item.continuation || entry.item.ordered === rootOrdered) {
      continue;
    }
    const prev = overrideRuns.at(-1);
    const prevLast = prev?.entries.at(-1);
    if (prev && prevLast && prev.ordered === entry.item.ordered && prevLast.end === entry.start) {
      prev.entries.push(entry);
    } else {
      overrideRuns.push({ ordered: entry.item.ordered, entries: [entry] });
    }
  }
  for (let i = overrideRuns.length - 1; i >= 0; i -= 1) {
    const run = overrideRuns[i];
    if (!run || run.entries.length === 0) continue;
    let addedTabs = 0;
    for (let j = run.entries.length - 1; j >= 0; j -= 1) {
      const entry = run.entries[j];
      if (!entry || entry.item.depth <= 0) continue;
      requests.push({
        insertText: {
          location: location(entry.start, tabId),
          text: '\t'.repeat(entry.item.depth),
        },
      });
      addedTabs += entry.item.depth;
    }
    const runStart = run.entries[0]!.start;
    const runEnd = run.entries.at(-1)!.end + addedTabs;
    requests.push({
      createParagraphBullets: {
        range: range(runStart, runEnd, tabId),
        bulletPreset: run.ordered ? 'NUMBERED_DECIMAL_ALPHA_ROMAN' : 'BULLET_DISC_CIRCLE_SQUARE',
      },
    });
  }

  // Continuation blocks inside a list item stay unbulleted and indented to their parent's depth.
  for (const entry of strippedItems) {
    if (!entry.item.continuation) continue;
    const indent = (entry.item.depth + 1) * 18;
    requests.push({
      deleteParagraphBullets: { range: range(entry.start, entry.end, tabId) },
    });
    requests.push({
      updateParagraphStyle: {
        range: range(entry.start, entry.end, tabId),
        paragraphStyle: baseParagraphStyle({
          indentStart: { magnitude: indent, unit: 'PT' },
          indentFirstLine: { magnitude: indent, unit: 'PT' },
        }),
        fields: FULL_PARAGRAPH_STYLE_FIELDS,
      },
    });
  }
}

/**
 * Compiles a parsed Markdown document into one atomic Google Docs API v1
 * `batchUpdate` request array targeting the given tab body state.
 */
export function compileDocsBatchRequests(document: ParsedMarkdownDocument, target: DocsBatchTarget): DocsApiRequest[] {
  if (!Number.isInteger(target.bodyEndIndex) || target.bodyEndIndex < 2) {
    throw new MarkdownValidationError('Target document tab has an unreadable body range.');
  }
  const { tabId } = target;
  const requests: DocsApiRequest[] = [];
  let baseIndex: number;

  if (target.mode === 'replace') {
    if (target.bodyEndIndex > 2) {
      requests.push({
        deleteContentRange: {
          range: range(1, target.bodyEndIndex - 1, tabId),
        },
      });
    }
    requests.push(...resetParagraphRequests(1, 2, tabId));
    baseIndex = 1;
  } else if (target.bodyEndIndex === 2) {
    requests.push(...resetParagraphRequests(1, 2, tabId));
    baseIndex = 1;
  } else if (target.trailingParagraphEmpty) {
    baseIndex = target.bodyEndIndex - 1;
    requests.push(...resetParagraphRequests(baseIndex, baseIndex + 1, tabId));
  } else {
    requests.push({
      insertText: {
        location: location(target.bodyEndIndex - 1, tabId),
        text: '\n',
      },
    });
    baseIndex = target.bodyEndIndex;
    requests.push(...resetParagraphRequests(baseIndex, baseIndex + 1, tabId));
  }

  // Insert blocks in reverse order at the fixed `baseIndex` so earlier blocks
  // never need offset bookkeeping for already-styled later blocks.
  for (let i = document.blocks.length - 1; i >= 0; i -= 1) {
    const block = document.blocks[i];
    if (!block) continue;
    const nextBlock = document.blocks[i + 1];
    const needsTrailingNewline = nextBlock !== undefined && nextBlock.kind !== 'table';
    const precededList = nextBlock?.kind === 'list';

    switch (block.kind) {
      case 'table':
        emitTableBlock(block.rows, baseIndex, tabId, requests);
        break;
      case 'list':
        emitListBlock(block.items, baseIndex, needsTrailingNewline, tabId, requests);
        break;
      case 'heading': {
        const text = runsText(block.runs);
        const inserted = text + (needsTrailingNewline ? '\n' : '');
        if (inserted.length > 0) {
          requests.push({ insertText: { location: location(baseIndex, tabId), text: inserted } });
        }
        const paragraphEnd = baseIndex + inserted.length + (needsTrailingNewline ? 0 : 1);
        if (precededList) {
          requests.push({ deleteParagraphBullets: { range: range(baseIndex, paragraphEnd, tabId) } });
        }
        requests.push({
          updateParagraphStyle: {
            range: range(baseIndex, paragraphEnd, tabId),
            paragraphStyle: baseParagraphStyle({ namedStyleType: `HEADING_${block.level}` }),
            fields: FULL_PARAGRAPH_STYLE_FIELDS,
          },
        });
        if (text.length > 0) {
          requests.push(resetTextStyleRequest(baseIndex, baseIndex + text.length, tabId));
          pushInlineStyleRequests(block.runs, baseIndex, tabId, undefined, requests);
        }
        break;
      }
      case 'paragraph': {
        const text = runsText(block.runs);
        const inserted = text + (needsTrailingNewline ? '\n' : '');
        if (inserted.length > 0) {
          requests.push({ insertText: { location: location(baseIndex, tabId), text: inserted } });
        }
        const paragraphEnd = baseIndex + inserted.length + (needsTrailingNewline ? 0 : 1);
        if (precededList) {
          requests.push({ deleteParagraphBullets: { range: range(baseIndex, paragraphEnd, tabId) } });
        }
        requests.push({
          updateParagraphStyle: {
            range: range(baseIndex, paragraphEnd, tabId),
            paragraphStyle: baseParagraphStyle(),
            fields: FULL_PARAGRAPH_STYLE_FIELDS,
          },
        });
        if (text.length > 0) {
          requests.push(resetTextStyleRequest(baseIndex, baseIndex + text.length, tabId));
          pushInlineStyleRequests(block.runs, baseIndex, tabId, undefined, requests);
        }
        break;
      }
      case 'blockquote': {
        const lines = block.paragraphs.map(runsText);
        const inserted = lines.join('\n') + (needsTrailingNewline ? '\n' : '');
        if (inserted.length > 0) {
          requests.push({ insertText: { location: location(baseIndex, tabId), text: inserted } });
        }
        const paragraphEnd = baseIndex + inserted.length + (needsTrailingNewline ? 0 : 1);
        if (precededList) {
          requests.push({ deleteParagraphBullets: { range: range(baseIndex, paragraphEnd, tabId) } });
        }
        requests.push({
          updateParagraphStyle: {
            range: range(baseIndex, paragraphEnd, tabId),
            paragraphStyle: baseParagraphStyle({
              indentStart: { magnitude: 14, unit: 'PT' },
              indentFirstLine: { magnitude: 14, unit: 'PT' },
              borderLeft: {
                color: BORDER_COLOR,
                width: { magnitude: 3, unit: 'PT' },
                padding: { magnitude: 8, unit: 'PT' },
                dashStyle: 'SOLID',
              },
            }),
            fields: FULL_PARAGRAPH_STYLE_FIELDS,
          },
        });
        const textLen = lines.join('\n').length;
        if (textLen > 0) {
          requests.push(resetTextStyleRequest(baseIndex, baseIndex + textLen, tabId));
          requests.push({
            updateTextStyle: {
              range: range(baseIndex, baseIndex + textLen, tabId),
              textStyle: { foregroundColor: QUOTE_TEXT_COLOR },
              fields: 'foregroundColor',
            },
          });
          let cursor = baseIndex;
          for (const runs of block.paragraphs) {
            pushInlineStyleRequests(runs, cursor, tabId, undefined, requests);
            cursor += runsText(runs).length + 1;
          }
        }
        break;
      }
      case 'code': {
        // Use \v (soft line breaks) so a multi-line code block stays one shaded paragraph.
        const softCode = block.text.replace(/\n/gu, '\v');
        const inserted = softCode + (needsTrailingNewline ? '\n' : '');
        if (inserted.length > 0) {
          requests.push({ insertText: { location: location(baseIndex, tabId), text: inserted } });
        }
        const paragraphEnd = baseIndex + inserted.length + (needsTrailingNewline ? 0 : 1);
        if (precededList) {
          requests.push({ deleteParagraphBullets: { range: range(baseIndex, paragraphEnd, tabId) } });
        }
        requests.push({
          updateParagraphStyle: {
            range: range(baseIndex, paragraphEnd, tabId),
            paragraphStyle: baseParagraphStyle({
              indentStart: { magnitude: 12, unit: 'PT' },
              indentFirstLine: { magnitude: 12, unit: 'PT' },
              shading: { backgroundColor: CODE_BG_COLOR },
            }),
            fields: FULL_PARAGRAPH_STYLE_FIELDS,
          },
        });
        if (softCode.length > 0) {
          requests.push(resetTextStyleRequest(baseIndex, baseIndex + softCode.length, tabId));
          requests.push({
            updateTextStyle: {
              range: range(baseIndex, baseIndex + softCode.length, tabId),
              textStyle: {
                weightedFontFamily: { fontFamily: 'Courier New' },
                fontSize: { magnitude: 9.5, unit: 'PT' },
              },
              fields: 'weightedFontFamily,fontSize',
            },
          });
        }
        break;
      }
      case 'hr': {
        const inserted = needsTrailingNewline ? '\n' : '';
        if (inserted.length > 0) {
          requests.push({ insertText: { location: location(baseIndex, tabId), text: inserted } });
        }
        const paragraphEnd = baseIndex + 1;
        if (precededList) {
          requests.push({ deleteParagraphBullets: { range: range(baseIndex, paragraphEnd, tabId) } });
        }
        requests.push({
          updateParagraphStyle: {
            range: range(baseIndex, paragraphEnd, tabId),
            paragraphStyle: baseParagraphStyle({
              borderBottom: {
                color: BORDER_COLOR,
                width: { magnitude: 1, unit: 'PT' },
                padding: { magnitude: 4, unit: 'PT' },
                dashStyle: 'SOLID',
              },
            }),
            fields: FULL_PARAGRAPH_STYLE_FIELDS,
          },
        });
        break;
      }
    }

    if (requests.length > MAX_BATCH_REQUESTS) {
      throw new MarkdownValidationError(
        `Document update exceeds maximum of ${MAX_BATCH_REQUESTS} formatting requests; split into smaller sections or tabs.`,
      );
    }
  }

  if (requests.length > MAX_BATCH_REQUESTS) {
    throw new MarkdownValidationError(
      `Document update exceeds maximum of ${MAX_BATCH_REQUESTS} formatting requests; split into smaller sections or tabs.`,
    );
  }
  return requests;
}
