/**
 * Host-only Google Slides REST API v1 client for `gws-ea-workspace`.
 *
 * No client library: every Google API call goes through `googleJson` with the
 * host's own OAuth token in memory, so tokens never reach containers or logs.
 * Thumbnail downloads validate that `contentUrl` points to an HTTPS Google
 * image host, strip credentials/authorization headers, refuse redirects, and
 * enforce a strict streaming byte cap.
 *
 * A leaf module: imports only from `../../gws-ea/validation.js`,
 * `../gws-ea-inbox/gmail-api.js`, and Node built-ins.
 */
import { randomUUID } from 'node:crypto';
import { hasControlCharacters, isRecord } from '../../gws-ea/validation.js';
import { GoogleApiError, googleJson, type GoogleClientOptions } from '../gws-ea-inbox/gmail-api.js';

export const PRESENTATION_MIME_TYPE = 'application/vnd.google-apps.presentation';

export const DEFAULT_THUMBNAIL_MAX_BYTES = 10 * 1024 * 1024;
export const MAX_THUMBNAIL_BYTES_LIMIT = 50 * 1024 * 1024;
export const MAX_SLIDES_TEXT_LENGTH = 50_000;
export const MAX_REPLACEMENT_KEY_LENGTH = 1_000;
export const MAX_BATCH_REQUESTS = 500;

const SLIDES_API = 'https://slides.googleapis.com/v1';
const DRIVE_API = 'https://www.googleapis.com/drive/v3';
const JOB_REQUEST_APP_PROPERTY = 'gws_ea_job_request';
const THUMBNAIL_TIMEOUT_MS = 30_000;
const MAX_TITLE_LENGTH = 500;
const MAX_ID_LENGTH = 256;
const MAX_GROUP_DEPTH = 32;

const REQUEST_KEY_RE = /^[a-f0-9]{64}$/u;
const CUSTOM_OBJECT_ID_RE = /^[a-zA-Z0-9_][a-zA-Z0-9_:-]{4,49}$/u;
const ALLOWED_THUMBNAIL_HOST_RE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:googleusercontent|google)\.com$/u;

export const PREDEFINED_SLIDE_LAYOUTS = [
  'BLANK',
  'TITLE',
  'TITLE_AND_BODY',
  'SECTION_HEADER',
  'TITLE_AND_TWO_COLUMNS',
  'TITLE_ONLY',
  'BIG_NUMBER',
] as const;

export type PredefinedSlideLayout = (typeof PREDEFINED_SLIDE_LAYOUTS)[number];

const PREDEFINED_LAYOUT_SET: ReadonlySet<string> = new Set(PREDEFINED_SLIDE_LAYOUTS);

export const SLIDE_THUMBNAIL_SIZES = ['SMALL', 'MEDIUM', 'LARGE'] as const;

export type SlideThumbnailSize = (typeof SLIDE_THUMBNAIL_SIZES)[number];

const THUMBNAIL_SIZE_SET: ReadonlySet<string> = new Set(SLIDE_THUMBNAIL_SIZES);

export class SlidesValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SlidesValidationError';
  }
}

export type GoogleSlideElementKind = 'shape' | 'table' | 'image' | 'group' | 'other';

export interface GoogleSlideTableCellCoords {
  readonly row: number;
  readonly column: number;
}

export interface GoogleSlideElementSummary {
  readonly objectId: string;
  readonly kind: GoogleSlideElementKind;
  readonly placeholderType?: string;
  readonly text?: string;
  /** Whether the element has text (or autoText) beyond Google Slides's single implicit trailing newline. */
  readonly hasDeletableText?: boolean;
  /** Whether the element contains `autoText` (e.g. slide numbers) that survives `replaceAllText`. */
  readonly hasAutoText?: boolean;
  readonly tableRows?: number;
  readonly tableCols?: number;
  /** Table cell text placed at true `[row][column]` indices; `null` marks slots covered by a merged head cell. */
  readonly tableCells?: readonly (readonly (string | null)[])[];
  /** Per-cell deletable-text flags aligned with `tableCells` (`false` for empty or covered cells). */
  readonly tableCellsHasDeletableText?: readonly (readonly boolean[])[];
  /** Per-cell `autoText` flags aligned with `tableCells` (`false` for empty or covered cells). */
  readonly tableCellsHasAutoText?: readonly (readonly boolean[])[];
  /** Covered merged-cell coordinates keyed by `"row,column"` pointing to their head cell `{ row, column }`. */
  readonly coveredCells?: Readonly<Record<string, GoogleSlideTableCellCoords>>;
}

export interface GoogleSlidePage {
  readonly objectId: string;
  readonly index: number;
  /** Speaker notes shape `speakerNotesObjectId` inside `slideProperties.notesPage.notesProperties`. */
  readonly notesObjectId?: string;
  /** Exact text inside the `speakerNotesObjectId` shape. */
  readonly speakerNotesText?: string;
  /** Whether the `speakerNotesObjectId` shape holds deletable text (beyond Google's implicit trailing newline). */
  readonly speakerNotesHasDeletableText?: boolean;
  /** Whether the `speakerNotesObjectId` shape contains `autoText` that survives `replaceAllText`. */
  readonly speakerNotesHasAutoText?: boolean;
  /** All visible text on the slide (shapes, tables, grouped elements, wordArt). */
  readonly text: string;
  /** Speaker notes text extracted from `slideProperties.notesPage`. */
  readonly notesText: string;
  readonly elements: readonly GoogleSlideElementSummary[];
  /** Every non-body string on the slide and its notes page (link URLs, alt text titles/descriptions, etc.). */
  readonly references: readonly string[];
}

export interface GooglePresentation {
  readonly id: string;
  readonly title: string;
  readonly revisionId: string | undefined;
  readonly slides: readonly GoogleSlidePage[];
  /** Combined slide + speaker notes text across the presentation. */
  readonly text: string;
  /** Extracted text bodies from `masters`, `layouts`, and `notesMaster` (subject to unscoped `replaceAllText`). */
  readonly masterAndLayoutTexts: readonly string[];
  /** All non-body strings across slides, notes, layouts, masters, and notesMaster for full privacy & link coverage. */
  readonly references: readonly string[];
}

export interface SlideThumbnail {
  readonly bytes: Buffer;
  readonly contentType: string;
  readonly width?: number;
  readonly height?: number;
}

export interface SlideThumbnailOptions {
  readonly size?: SlideThumbnailSize;
  readonly maxBytes?: number;
}

export interface SlidesBatchUpdateResult {
  readonly presentationId?: string;
  readonly revisionId?: string;
  readonly replies: readonly Record<string, unknown>[];
}

export interface SlidesReplaceAllTextRequest {
  readonly replaceAllText: {
    readonly containsText: {
      readonly text: string;
      readonly matchCase: boolean;
    };
    readonly replaceText: string;
    readonly pageObjectIds?: readonly string[];
  };
}

export interface SlidesDuplicateObjectRequest {
  readonly duplicateObject: {
    readonly objectId: string;
    readonly objectIds?: Readonly<Record<string, string>>;
  };
}

export interface SlidesCreateSlideRequest {
  readonly createSlide: {
    readonly objectId?: string;
    readonly insertionIndex?: number;
    readonly slideLayoutReference?: {
      readonly predefinedLayout: PredefinedSlideLayout;
    };
  };
}

export interface SlidesDeleteObjectRequest {
  readonly deleteObject: {
    readonly objectId: string;
  };
}

export interface SlidesUpdateSlidesPositionRequest {
  readonly updateSlidesPosition: {
    readonly slideObjectIds: readonly string[];
    readonly insertionIndex: number;
  };
}

export interface SlidesTableCellLocation {
  readonly rowIndex: number;
  readonly columnIndex: number;
}

export interface SlidesDeleteTextRequest {
  readonly deleteText: {
    readonly objectId: string;
    readonly cellLocation?: SlidesTableCellLocation;
    readonly textRange: {
      readonly type: 'ALL' | 'FIXED_RANGE' | 'FROM_START_INDEX';
      readonly startIndex?: number;
      readonly endIndex?: number;
    };
  };
}

export interface SlidesInsertTextRequest {
  readonly insertText: {
    readonly objectId: string;
    readonly cellLocation?: SlidesTableCellLocation;
    readonly insertionIndex: number;
    readonly text: string;
  };
}

export type SlidesApiRequest =
  | SlidesReplaceAllTextRequest
  | SlidesDuplicateObjectRequest
  | SlidesCreateSlideRequest
  | SlidesDeleteObjectRequest
  | SlidesUpdateSlidesPositionRequest
  | SlidesDeleteTextRequest
  | SlidesInsertTextRequest
  | Readonly<Record<string, unknown>>;

export interface CreateFromTemplateInput {
  readonly templateFileId: string;
  readonly title: string;
  readonly folder: string;
  readonly requestKey: string;
}

export interface CreateBlankPresentationInput {
  readonly title: string;
  readonly folder: string;
  readonly requestKey: string;
}

export interface CreateSlideOptions {
  readonly insertionIndex?: number;
  readonly predefinedLayout?: PredefinedSlideLayout;
  readonly objectId?: string;
}

export interface SlidesClientOptions extends GoogleClientOptions {
  /** Token carrying Drive scope for `www.googleapis.com/drive/v3` requests; defaults to `token`. */
  readonly driveToken?: () => Promise<string>;
}

export interface SlidesApi {
  createFromTemplate(input: CreateFromTemplateInput): Promise<string>;
  createBlank(input: CreateBlankPresentationInput): Promise<string>;
  /** Recover a create already attempted; an absent match is not authority to create another. */
  findCreated(requestKey: string): Promise<string | undefined>;
  read(presentationId: string): Promise<GooglePresentation>;
  batchUpdate(
    presentationId: string,
    requests: readonly SlidesApiRequest[],
    requiredRevisionId?: string,
  ): Promise<SlidesBatchUpdateResult>;
  getSlideThumbnail(
    presentationId: string,
    slideObjectId: string,
    options?: SlideThumbnailOptions,
  ): Promise<SlideThumbnail>;
}

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

/**
 * Reject characters Google Slides strips or mangles on insertion:
 * C0 controls other than tab (0x09) and LF (0x0A), DEL/C1 controls (0x7F..0x9F),
 * BMP private-use code points (0xE000..0xF8FF), and lone UTF-16 surrogates.
 */
function hasForbiddenSlidesTextChar(value: string): boolean {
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

function requireIdentifier(value: string, label: string): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_ID_LENGTH ||
    hasControlCharacters(value) ||
    /\s/u.test(value)
  ) {
    throw new SlidesValidationError(`${label} must be a non-empty identifier without whitespace or control characters`);
  }
  return value;
}

function requireCustomObjectId(value: string, label: string): string {
  if (typeof value !== 'string' || !CUSTOM_OBJECT_ID_RE.test(value)) {
    throw new SlidesValidationError(
      `${label} must be 5 to 50 characters matching Google Slides object ID rules ([a-zA-Z0-9_][a-zA-Z0-9_:-]*)`,
    );
  }
  return value;
}

function requireTitle(value: string): string {
  if (
    typeof value !== 'string' ||
    value.trim().length === 0 ||
    value.length > MAX_TITLE_LENGTH ||
    hasControlCharacters(value)
  ) {
    throw new SlidesValidationError(`Presentation title must be one line of 1 to ${MAX_TITLE_LENGTH} characters`);
  }
  return value;
}

function requireRequestKey(value: string): string {
  if (typeof value !== 'string' || !REQUEST_KEY_RE.test(value)) {
    throw new SlidesValidationError('Invalid job presentation request key');
  }
  return value;
}

function requireNonNegativeInt(value: number, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new SlidesValidationError(`${label} must be a non-negative integer`);
  }
  return value;
}

function requireSlidesText(value: string, label: string, maxLength: number): string {
  if (typeof value !== 'string' || value.length > maxLength || hasForbiddenSlidesTextChar(value)) {
    throw new SlidesValidationError(
      `${label} must be at most ${maxLength} characters and contain no forbidden control characters`,
    );
  }
  return value;
}

function generateSlidesObjectId(prefix: string): string {
  return `${prefix}_${randomUUID().replaceAll('-', '').slice(0, 24)}`;
}

function validateThumbnailUrl(rawUrl: string): URL {
  const parsed = URL.parse(rawUrl);
  if (parsed === null) {
    throw new SlidesValidationError('Google Slides thumbnail URL is not a valid URL');
  }
  if (parsed.protocol !== 'https:') {
    throw new SlidesValidationError('Google Slides thumbnail URL must use HTTPS');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new SlidesValidationError('Google Slides thumbnail URL must not contain credentials');
  }
  if (parsed.port !== '') {
    throw new SlidesValidationError('Google Slides thumbnail URL must use the default HTTPS port');
  }
  const hostname = parsed.hostname.toLowerCase();
  if (!ALLOWED_THUMBNAIL_HOST_RE.test(hostname)) {
    throw new SlidesValidationError('Google Slides thumbnail URL is not on an allowed Google image host');
  }
  return parsed;
}

function assertSafeBatchRequests(requests: readonly SlidesApiRequest[]): void {
  if (requests.length > MAX_BATCH_REQUESTS) {
    throw new SlidesValidationError(`Batch update exceeds maximum of ${MAX_BATCH_REQUESTS} requests`);
  }
  for (const [index, request] of requests.entries()) {
    if (!isRecord(request)) {
      throw new SlidesValidationError(`Batch request at index ${index} must be an object`);
    }
    if ('createImage' in request || 'replaceAllShapesWithImage' in request) {
      throw new SlidesValidationError(
        `Batch request at index ${index} uses a disallowed image insertion request (unverified external URLs are forbidden)`,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Pure Request Builders
// ---------------------------------------------------------------------------

/**
 * Build case-sensitive `replaceAllText` requests for template placeholder
 * substitution (`{{key}}`) or targeted text swaps, optionally scoped to
 * specific slide `pageObjectIds`.
 */
export function buildReplaceAllTextRequests(
  replacements: Readonly<Record<string, string>>,
  pageObjectIds?: readonly string[],
  matchCase = true,
): readonly SlidesReplaceAllTextRequest[] {
  const entries = Object.entries(replacements);
  if (entries.length > MAX_BATCH_REQUESTS) {
    throw new SlidesValidationError(`Replacement map exceeds maximum of ${MAX_BATCH_REQUESTS} entries`);
  }

  let validatedPageIds: readonly string[] | undefined;
  if (pageObjectIds !== undefined) {
    if (pageObjectIds.length === 0) {
      throw new SlidesValidationError('pageObjectIds must not be empty when specified');
    }
    validatedPageIds = pageObjectIds.map((id, idx) => requireIdentifier(id, `pageObjectIds[${idx}]`));
  }

  const requests: SlidesReplaceAllTextRequest[] = [];
  for (const [find, replace] of entries) {
    if (find.length === 0) {
      throw new SlidesValidationError('Replacement search text must be non-empty');
    }
    requireSlidesText(find, 'Replacement search text', MAX_REPLACEMENT_KEY_LENGTH);
    requireSlidesText(replace, 'Replacement text', MAX_SLIDES_TEXT_LENGTH);
    requests.push({
      replaceAllText: {
        containsText: { text: find, matchCase },
        replaceText: replace,
        ...(validatedPageIds === undefined ? {} : { pageObjectIds: validatedPageIds }),
      },
    });
  }
  return requests;
}

/**
 * Build a `duplicateObject` request for a slide, plus an `updateSlidesPosition`
 * request when `insertionIndex` is specified so the duplicated slide lands at
 * the exact target index within a single atomic `batchUpdate`.
 */
export function buildDuplicateSlideRequest(
  objectId: string,
  insertionIndex?: number,
  duplicatedObjectId?: string,
): readonly (SlidesDuplicateObjectRequest | SlidesUpdateSlidesPositionRequest)[] {
  requireIdentifier(objectId, 'objectId');
  if (insertionIndex !== undefined) {
    requireNonNegativeInt(insertionIndex, 'insertionIndex');
  }
  if (duplicatedObjectId !== undefined) {
    requireCustomObjectId(duplicatedObjectId, 'duplicatedObjectId');
    if (duplicatedObjectId === objectId) {
      throw new SlidesValidationError('duplicatedObjectId must differ from source objectId');
    }
  }

  if (insertionIndex === undefined) {
    return [
      {
        duplicateObject: {
          objectId,
          ...(duplicatedObjectId === undefined ? {} : { objectIds: { [objectId]: duplicatedObjectId } }),
        },
      },
    ];
  }

  const targetObjectId = duplicatedObjectId ?? generateSlidesObjectId('slide');
  return [
    {
      duplicateObject: {
        objectId,
        objectIds: { [objectId]: targetObjectId },
      },
    },
    {
      updateSlidesPosition: {
        slideObjectIds: [targetObjectId],
        insertionIndex,
      },
    },
  ];
}

/**
 * Build a `createSlide` request with optional insertion index, predefined
 * layout, and custom object ID.
 */
export function buildCreateSlideRequest(options?: CreateSlideOptions): SlidesCreateSlideRequest {
  const objectId = options?.objectId === undefined ? undefined : requireCustomObjectId(options.objectId, 'objectId');
  const insertionIndex =
    options?.insertionIndex === undefined ? undefined : requireNonNegativeInt(options.insertionIndex, 'insertionIndex');
  const predefinedLayout = options?.predefinedLayout;
  if (predefinedLayout !== undefined && !PREDEFINED_LAYOUT_SET.has(predefinedLayout)) {
    throw new SlidesValidationError(`Unsupported predefined layout: ${String(predefinedLayout)}`);
  }

  return {
    createSlide: {
      ...(objectId === undefined ? {} : { objectId }),
      ...(insertionIndex === undefined ? {} : { insertionIndex }),
      ...(predefinedLayout === undefined ? {} : { slideLayoutReference: { predefinedLayout } }),
    },
  };
}

/** Build a `deleteObject` request for removing a slide. */
export function buildDeleteSlideRequest(objectId: string): SlidesDeleteObjectRequest {
  requireIdentifier(objectId, 'objectId');
  return { deleteObject: { objectId } };
}

/** Build an `updateSlidesPosition` request to reorder slides to `insertionIndex`. */
export function buildReorderSlidesRequest(
  slideObjectIds: readonly string[],
  insertionIndex: number,
): SlidesUpdateSlidesPositionRequest {
  if (slideObjectIds.length === 0) {
    throw new SlidesValidationError('slideObjectIds must contain at least one slide ID');
  }
  requireNonNegativeInt(insertionIndex, 'insertionIndex');
  const seen = new Set<string>();
  const validated: string[] = [];
  for (const [idx, id] of slideObjectIds.entries()) {
    requireIdentifier(id, `slideObjectIds[${idx}]`);
    if (seen.has(id)) {
      throw new SlidesValidationError(`Duplicate slide object ID in reorder request: ${id}`);
    }
    seen.add(id);
    validated.push(id);
  }
  return {
    updateSlidesPosition: {
      slideObjectIds: validated,
      insertionIndex,
    },
  };
}

/**
 * Replace all text in a shape or speaker-notes element.
 * Emits `deleteText` only when `hasDeletableText` is true (Google Slides errors
 * with HTTP 400 when deleting from an element holding only its implicit trailing
 * `"\n"`) and `insertText` only when `text` is non-empty (Google Slides errors on
 * empty `insertText`).
 */
export function buildReplaceElementTextRequests(
  objectId: string,
  text: string,
  hasDeletableText: boolean,
): readonly (SlidesDeleteTextRequest | SlidesInsertTextRequest)[] {
  requireIdentifier(objectId, 'objectId');
  requireSlidesText(text, 'Element text', MAX_SLIDES_TEXT_LENGTH);
  if (typeof hasDeletableText !== 'boolean') {
    throw new SlidesValidationError('hasDeletableText must be a boolean');
  }

  const requests: (SlidesDeleteTextRequest | SlidesInsertTextRequest)[] = [];
  if (hasDeletableText) {
    requests.push({
      deleteText: {
        objectId,
        textRange: { type: 'ALL' },
      },
    });
  }
  if (text.length > 0) {
    requests.push({
      insertText: {
        objectId,
        insertionIndex: 0,
        text,
      },
    });
  }
  return requests;
}

/**
 * Replace all text in a single table cell.
 * Emits `deleteText` only when `hasDeletableText` is true and `insertText` only
 * when `text` is non-empty.
 */
export function buildReplaceTableCellTextRequests(
  tableObjectId: string,
  rowIndex: number,
  columnIndex: number,
  text: string,
  hasDeletableText: boolean,
): readonly (SlidesDeleteTextRequest | SlidesInsertTextRequest)[] {
  requireIdentifier(tableObjectId, 'tableObjectId');
  requireNonNegativeInt(rowIndex, 'rowIndex');
  requireNonNegativeInt(columnIndex, 'columnIndex');
  requireSlidesText(text, 'Table cell text', MAX_SLIDES_TEXT_LENGTH);
  if (typeof hasDeletableText !== 'boolean') {
    throw new SlidesValidationError('hasDeletableText must be a boolean');
  }

  const cellLocation: SlidesTableCellLocation = { rowIndex, columnIndex };
  const requests: (SlidesDeleteTextRequest | SlidesInsertTextRequest)[] = [];
  if (hasDeletableText) {
    requests.push({
      deleteText: {
        objectId: tableObjectId,
        cellLocation,
        textRange: { type: 'ALL' },
      },
    });
  }
  if (text.length > 0) {
    requests.push({
      insertText: {
        objectId: tableObjectId,
        cellLocation,
        insertionIndex: 0,
        text,
      },
    });
  }
  return requests;
}

// ---------------------------------------------------------------------------
// Presentation parsing (full text + privacy/link reference extraction)
// ---------------------------------------------------------------------------

function joinTextBlocks(parts: readonly string[]): string {
  let result = '';
  for (const part of parts) {
    if (part.length === 0) continue;
    if (result.length > 0 && !result.endsWith('\n') && !part.startsWith('\n')) {
      result += '\n';
    }
    result += part;
  }
  return result;
}

function pushRef(target: string[], seen: Set<string>, value: string): void {
  if (value.length === 0 || seen.has(value)) return;
  seen.add(value);
  target.push(value);
}

/** Collect every non-empty string anywhere inside `value` into `references`. */
function collectAllStrings(value: unknown, references: string[], seen: Set<string>): void {
  if (typeof value === 'string') {
    pushRef(references, seen, value);
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) collectAllStrings(entry, references, seen);
    return;
  }
  if (isRecord(value)) {
    for (const entry of Object.values(value)) {
      collectAllStrings(entry, references, seen);
    }
  }
}

/**
 * Walk a Google Slides JSON subtree, collecting `textRun.content` into `text`
 * and every other non-empty string (links, alt text, metadata, autoText, etc.)
 * into `references`.
 */
function readSlidesContent(value: unknown, text: string[], references: string[], seen: Set<string>): void {
  if (typeof value === 'string') {
    pushRef(references, seen, value);
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) readSlidesContent(entry, text, references, seen);
    return;
  }
  if (isRecord(value)) {
    for (const [key, entry] of Object.entries(value)) {
      if (key === 'textRun' && isRecord(entry)) {
        if (typeof entry.content === 'string') text.push(entry.content);
        for (const [name, field] of Object.entries(entry)) {
          if (name !== 'content') collectAllStrings(field, references, seen);
        }
      } else if (typeof entry === 'string') {
        pushRef(references, seen, entry);
      } else {
        readSlidesContent(entry, text, references, seen);
      }
    }
  }
}

interface ExtractedTextDetails {
  readonly text: string;
  readonly hasDeletableText: boolean;
  readonly hasAutoText: boolean;
}

function extractTextDetails(textContent: unknown, references: string[], seen: Set<string>): ExtractedTextDetails {
  const runs: string[] = [];
  readSlidesContent(textContent, runs, references, seen);
  const text = runs.join('');

  let hasEndIndexOverOne = false;
  let hasAutoText = false;
  if (isRecord(textContent) && Array.isArray(textContent.textElements)) {
    for (const element of textContent.textElements) {
      if (!isRecord(element)) continue;
      if (typeof element.endIndex === 'number' && element.endIndex > 1) {
        hasEndIndexOverOne = true;
      }
      if (isRecord(element.autoText)) {
        hasAutoText = true;
      }
    }
  }

  const hasDeletableText = hasEndIndexOverOne || hasAutoText || text.replace(/\n$/u, '').length > 0;
  return { text, hasDeletableText, hasAutoText };
}

interface ParsedTableCell {
  readonly rowIndex: number;
  readonly columnIndex: number;
  readonly rowSpan: number;
  readonly columnSpan: number;
  readonly text: string;
  readonly hasDeletableText: boolean;
  readonly hasAutoText: boolean;
}

function walkPageElements(
  elements: readonly unknown[],
  textParts: string[],
  references: string[],
  seenRefs: Set<string>,
  summaries: GoogleSlideElementSummary[],
  depth = 0,
): void {
  if (depth > MAX_GROUP_DEPTH) {
    collectAllStrings(elements, references, seenRefs);
    return;
  }

  for (const entry of elements) {
    if (!isRecord(entry)) {
      collectAllStrings(entry, references, seenRefs);
      continue;
    }

    const objectId = typeof entry.objectId === 'string' ? entry.objectId : '';

    if (isRecord(entry.shape)) {
      const placeholderType =
        isRecord(entry.shape.placeholder) &&
        typeof entry.shape.placeholder.type === 'string' &&
        entry.shape.placeholder.type.length > 0
          ? entry.shape.placeholder.type
          : undefined;
      const {
        text: shapeText,
        hasDeletableText,
        hasAutoText,
      } = extractTextDetails(entry.shape.text, references, seenRefs);
      for (const [key, field] of Object.entries(entry.shape)) {
        if (key !== 'text') collectAllStrings(field, references, seenRefs);
      }
      for (const [key, field] of Object.entries(entry)) {
        if (key !== 'shape') collectAllStrings(field, references, seenRefs);
      }
      if (shapeText.length > 0) textParts.push(shapeText);
      summaries.push({
        objectId,
        kind: 'shape',
        ...(placeholderType === undefined ? {} : { placeholderType }),
        ...(shapeText.length > 0 ? { text: shapeText } : {}),
        hasDeletableText,
        hasAutoText,
      });
      continue;
    }

    if (isRecord(entry.table)) {
      const cellTexts: string[] = [];
      const parsedCells: ParsedTableCell[] = [];
      const rowsArray = Array.isArray(entry.table.tableRows) ? entry.table.tableRows : [];

      for (const [r, row] of rowsArray.entries()) {
        if (!isRecord(row)) {
          collectAllStrings(row, references, seenRefs);
          continue;
        }
        const cells = Array.isArray(row.tableCells) ? row.tableCells : [];
        for (const [c, cell] of cells.entries()) {
          if (!isRecord(cell)) {
            collectAllStrings(cell, references, seenRefs);
            continue;
          }
          const loc = isRecord(cell.location) ? cell.location : undefined;
          const rowIndex =
            loc && typeof loc.rowIndex === 'number' && Number.isInteger(loc.rowIndex) && loc.rowIndex >= 0
              ? loc.rowIndex
              : r;
          const columnIndex =
            loc && typeof loc.columnIndex === 'number' && Number.isInteger(loc.columnIndex) && loc.columnIndex >= 0
              ? loc.columnIndex
              : c;
          const rowSpan =
            typeof cell.rowSpan === 'number' && Number.isInteger(cell.rowSpan) && cell.rowSpan >= 1 ? cell.rowSpan : 1;
          const columnSpan =
            typeof cell.columnSpan === 'number' && Number.isInteger(cell.columnSpan) && cell.columnSpan >= 1
              ? cell.columnSpan
              : 1;
          const { text: cellText, hasDeletableText, hasAutoText } = extractTextDetails(cell.text, references, seenRefs);
          if (cellText.length > 0) cellTexts.push(cellText);
          for (const [key, field] of Object.entries(cell)) {
            if (key !== 'text') collectAllStrings(field, references, seenRefs);
          }
          parsedCells.push({
            rowIndex,
            columnIndex,
            rowSpan,
            columnSpan,
            text: cellText,
            hasDeletableText,
            hasAutoText,
          });
        }
        for (const [key, field] of Object.entries(row)) {
          if (key !== 'tableCells') collectAllStrings(field, references, seenRefs);
        }
      }
      for (const [key, field] of Object.entries(entry.table)) {
        if (key !== 'tableRows') collectAllStrings(field, references, seenRefs);
      }
      for (const [key, field] of Object.entries(entry)) {
        if (key !== 'table') collectAllStrings(field, references, seenRefs);
      }

      let tableRows =
        typeof entry.table.rows === 'number' && Number.isInteger(entry.table.rows) && entry.table.rows >= 0
          ? entry.table.rows
          : rowsArray.length;
      let tableCols =
        typeof entry.table.columns === 'number' && Number.isInteger(entry.table.columns) && entry.table.columns >= 0
          ? entry.table.columns
          : 0;
      for (const cell of parsedCells) {
        if (cell.rowIndex + cell.rowSpan > tableRows) tableRows = cell.rowIndex + cell.rowSpan;
        if (cell.columnIndex + cell.columnSpan > tableCols) tableCols = cell.columnIndex + cell.columnSpan;
      }

      const coveredCells: Record<string, GoogleSlideTableCellCoords> = {};
      const tableCells: (string | null)[][] = Array.from({ length: tableRows }, () =>
        Array.from({ length: tableCols }, () => ''),
      );
      const tableCellsHasDeletableText: boolean[][] = Array.from({ length: tableRows }, () =>
        Array.from({ length: tableCols }, () => false),
      );
      const tableCellsHasAutoText: boolean[][] = Array.from({ length: tableRows }, () =>
        Array.from({ length: tableCols }, () => false),
      );

      for (const cell of parsedCells) {
        if (cell.rowSpan > 1 || cell.columnSpan > 1) {
          for (let dr = 0; dr < cell.rowSpan; dr += 1) {
            for (let dc = 0; dc < cell.columnSpan; dc += 1) {
              if (dr === 0 && dc === 0) continue;
              const coveredRow = cell.rowIndex + dr;
              const coveredCol = cell.columnIndex + dc;
              coveredCells[`${coveredRow},${coveredCol}`] = { row: cell.rowIndex, column: cell.columnIndex };
            }
          }
        }
      }

      for (const cell of parsedCells) {
        if (`${cell.rowIndex},${cell.columnIndex}` in coveredCells) continue;
        tableCells[cell.rowIndex]![cell.columnIndex] = cell.text;
        tableCellsHasDeletableText[cell.rowIndex]![cell.columnIndex] = cell.hasDeletableText;
        tableCellsHasAutoText[cell.rowIndex]![cell.columnIndex] = cell.hasAutoText;
      }

      for (const key of Object.keys(coveredCells)) {
        const [rStr, cStr] = key.split(',');
        const rIdx = Number(rStr);
        const cIdx = Number(cStr);
        tableCells[rIdx]![cIdx] = null;
        tableCellsHasDeletableText[rIdx]![cIdx] = false;
        tableCellsHasAutoText[rIdx]![cIdx] = false;
      }

      const tableText = joinTextBlocks(cellTexts);
      if (tableText.length > 0) textParts.push(tableText);
      const hasCoveredCells = Object.keys(coveredCells).length > 0;
      summaries.push({
        objectId,
        kind: 'table',
        ...(tableText.length > 0 ? { text: tableText } : {}),
        tableRows,
        tableCols,
        tableCells,
        tableCellsHasDeletableText,
        tableCellsHasAutoText,
        ...(hasCoveredCells ? { coveredCells } : {}),
      });
      continue;
    }

    if (isRecord(entry.image)) {
      collectAllStrings(entry, references, seenRefs);
      summaries.push({ objectId, kind: 'image' });
      continue;
    }

    if (isRecord(entry.elementGroup)) {
      for (const [key, field] of Object.entries(entry)) {
        if (key !== 'elementGroup') collectAllStrings(field, references, seenRefs);
      }
      for (const [key, field] of Object.entries(entry.elementGroup)) {
        if (key !== 'children') collectAllStrings(field, references, seenRefs);
      }
      const children = Array.isArray(entry.elementGroup.children) ? entry.elementGroup.children : [];
      const groupTextParts: string[] = [];
      const childSummaries: GoogleSlideElementSummary[] = [];
      walkPageElements(children, groupTextParts, references, seenRefs, childSummaries, depth + 1);
      const groupText = joinTextBlocks(groupTextParts);
      textParts.push(...groupTextParts);
      summaries.push({
        objectId,
        kind: 'group',
        ...(groupText.length > 0 ? { text: groupText } : {}),
      });
      summaries.push(...childSummaries);
      continue;
    }

    const otherTextParts: string[] = [];
    if (isRecord(entry.wordArt) && typeof entry.wordArt.renderedText === 'string') {
      otherTextParts.push(entry.wordArt.renderedText);
      for (const [key, field] of Object.entries(entry.wordArt)) {
        if (key !== 'renderedText') collectAllStrings(field, references, seenRefs);
      }
      for (const [key, field] of Object.entries(entry)) {
        if (key !== 'wordArt') readSlidesContent(field, otherTextParts, references, seenRefs);
      }
    } else {
      readSlidesContent(entry, otherTextParts, references, seenRefs);
    }
    const otherText = joinTextBlocks(otherTextParts);
    if (otherText.length > 0) textParts.push(otherText);
    summaries.push({
      objectId,
      kind: 'other',
      ...(otherText.length > 0 ? { text: otherText } : {}),
    });
  }
}

function parseSlidePage(raw: unknown, index: number): GoogleSlidePage {
  if (!isRecord(raw) || typeof raw.objectId !== 'string' || raw.objectId.length === 0) {
    throw new GoogleApiError(502, 'Google Slides returned an unreadable slide');
  }

  const slideTextParts: string[] = [];
  const slideReferences: string[] = [];
  const seenRefs = new Set<string>();
  const elements: GoogleSlideElementSummary[] = [];

  if (Array.isArray(raw.pageElements)) {
    walkPageElements(raw.pageElements, slideTextParts, slideReferences, seenRefs, elements);
  }

  let notesObjectId: string | undefined;
  let speakerNotesText: string | undefined;
  let speakerNotesHasDeletableText: boolean | undefined;
  let speakerNotesHasAutoText: boolean | undefined;
  const notesTextParts: string[] = [];
  const notesElements: GoogleSlideElementSummary[] = [];
  const slideProperties = isRecord(raw.slideProperties) ? raw.slideProperties : undefined;
  const notesPage = slideProperties && isRecord(slideProperties.notesPage) ? slideProperties.notesPage : undefined;

  if (notesPage) {
    if (
      isRecord(notesPage.notesProperties) &&
      typeof notesPage.notesProperties.speakerNotesObjectId === 'string' &&
      notesPage.notesProperties.speakerNotesObjectId.length > 0
    ) {
      notesObjectId = notesPage.notesProperties.speakerNotesObjectId;
    }
    if (Array.isArray(notesPage.pageElements)) {
      walkPageElements(notesPage.pageElements, notesTextParts, slideReferences, seenRefs, notesElements);
    }
    if (notesObjectId !== undefined) {
      const notesElement = notesElements.find((element) => element.objectId === notesObjectId);
      speakerNotesText = notesElement?.text ?? '';
      speakerNotesHasDeletableText = notesElement?.hasDeletableText ?? false;
      speakerNotesHasAutoText = notesElement?.hasAutoText ?? false;
    }
    for (const [key, field] of Object.entries(notesPage)) {
      if (key !== 'pageElements') collectAllStrings(field, slideReferences, seenRefs);
    }
  }

  if (slideProperties) {
    for (const [key, field] of Object.entries(slideProperties)) {
      if (key !== 'notesPage') collectAllStrings(field, slideReferences, seenRefs);
    }
  }

  for (const [key, field] of Object.entries(raw)) {
    if (key !== 'pageElements' && key !== 'slideProperties') {
      collectAllStrings(field, slideReferences, seenRefs);
    }
  }

  return {
    objectId: raw.objectId,
    index,
    ...(notesObjectId === undefined ? {} : { notesObjectId }),
    ...(speakerNotesText === undefined ? {} : { speakerNotesText }),
    ...(speakerNotesHasDeletableText === undefined ? {} : { speakerNotesHasDeletableText }),
    ...(speakerNotesHasAutoText === undefined ? {} : { speakerNotesHasAutoText }),
    text: joinTextBlocks(slideTextParts),
    notesText: joinTextBlocks(notesTextParts),
    elements,
    references: slideReferences,
  };
}

function extractPageTextBodies(rawPage: unknown, out: string[]): void {
  if (!isRecord(rawPage) || !Array.isArray(rawPage.pageElements)) return;
  const textParts: string[] = [];
  const discardRefs: string[] = [];
  const discardSeen = new Set<string>();
  const discardSummaries: GoogleSlideElementSummary[] = [];
  walkPageElements(rawPage.pageElements, textParts, discardRefs, discardSeen, discardSummaries);
  for (const part of textParts) {
    if (part.length > 0) out.push(part);
  }
}

// ---------------------------------------------------------------------------
// Streaming thumbnail download
// ---------------------------------------------------------------------------

async function readBoundedBytes(response: Response, maxBytes: number): Promise<Buffer> {
  const headerLength = response.headers.get('content-length');
  if (headerLength !== null) {
    const declared = Number(headerLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel();
      throw new SlidesValidationError(`Slide thumbnail exceeds maximum allowed size of ${maxBytes} bytes`);
    }
  }

  if (response.body === null) {
    const arrayBuffer = await response.arrayBuffer();
    if (arrayBuffer.byteLength > maxBytes) {
      throw new SlidesValidationError(`Slide thumbnail exceeds maximum allowed size of ${maxBytes} bytes`);
    }
    return Buffer.from(arrayBuffer);
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    totalBytes += value.byteLength;
    if (totalBytes > maxBytes) {
      await reader.cancel();
      throw new SlidesValidationError(`Slide thumbnail exceeds maximum allowed size of ${maxBytes} bytes`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, totalBytes);
}

// ---------------------------------------------------------------------------
// Host client factory
// ---------------------------------------------------------------------------

export function createSlidesApi(options: SlidesClientOptions): SlidesApi {
  const driveOptions: GoogleClientOptions = {
    ...options,
    token: options.driveToken ?? options.token,
  };

  return {
    async createFromTemplate(input) {
      const templateFileId = requireIdentifier(input.templateFileId, 'templateFileId');
      const title = requireTitle(input.title);
      const folder = requireIdentifier(input.folder, 'folder');
      const requestKey = requireRequestKey(input.requestKey);

      const search = new URLSearchParams({
        supportsAllDrives: 'true',
        ignoreDefaultVisibility: 'true',
        fields: 'id,name,mimeType',
      });
      const payload = await googleJson(
        driveOptions,
        `${DRIVE_API}/files/${encodeURIComponent(templateFileId)}/copy?${search.toString()}`,
        {
          method: 'POST',
          body: {
            name: title,
            parents: [folder],
            writersCanShare: false,
            appProperties: { [JOB_REQUEST_APP_PROPERTY]: requestKey },
          },
        },
      );
      if (!isRecord(payload) || typeof payload.id !== 'string') {
        throw new GoogleApiError(502, 'Google Drive returned an unreadable copied presentation ID');
      }
      if (payload.mimeType !== PRESENTATION_MIME_TYPE) {
        const actual = typeof payload.mimeType === 'string' ? payload.mimeType : 'unknown';
        throw new SlidesValidationError(
          `Template copy returned mimeType "${actual}", expected "${PRESENTATION_MIME_TYPE}"`,
        );
      }
      return payload.id;
    },

    async createBlank(input) {
      const title = requireTitle(input.title);
      const folder = requireIdentifier(input.folder, 'folder');
      const requestKey = requireRequestKey(input.requestKey);

      const search = new URLSearchParams({
        supportsAllDrives: 'true',
        ignoreDefaultVisibility: 'true',
        fields: 'id,name,mimeType',
      });
      const payload = await googleJson(driveOptions, `${DRIVE_API}/files?${search.toString()}`, {
        method: 'POST',
        body: {
          name: title,
          mimeType: PRESENTATION_MIME_TYPE,
          parents: [folder],
          writersCanShare: false,
          appProperties: { [JOB_REQUEST_APP_PROPERTY]: requestKey },
        },
      });
      if (!isRecord(payload) || typeof payload.id !== 'string') {
        throw new GoogleApiError(502, 'Google Drive returned an unreadable presentation ID');
      }
      if (payload.mimeType !== undefined && payload.mimeType !== PRESENTATION_MIME_TYPE) {
        throw new GoogleApiError(502, 'Google Drive created a file with an unexpected MIME type');
      }
      return payload.id;
    },

    async findCreated(requestKey) {
      requireRequestKey(requestKey);
      const query = new URLSearchParams({
        q: `'me' in owners and mimeType = '${PRESENTATION_MIME_TYPE}' and appProperties has { key='${JOB_REQUEST_APP_PROPERTY}' and value='${requestKey}' }`,
        fields: 'files(id),nextPageToken,incompleteSearch',
        pageSize: '2',
        supportsAllDrives: 'true',
        includeItemsFromAllDrives: 'true',
      });
      const payload = await googleJson(driveOptions, `${DRIVE_API}/files?${query.toString()}`);
      if (!isRecord(payload) || !Array.isArray(payload.files)) {
        throw new GoogleApiError(502, 'Google Drive returned an unreadable presentation search');
      }
      if (payload.incompleteSearch === true || payload.nextPageToken !== undefined || payload.files.length > 1) {
        throw new Error('Google could not uniquely confirm the earlier presentation creation');
      }
      const file = payload.files[0] as unknown;
      if (file === undefined) return undefined;
      if (!isRecord(file) || typeof file.id !== 'string') {
        throw new GoogleApiError(502, 'Google Drive returned an unreadable presentation ID');
      }
      return file.id;
    },

    async read(presentationId) {
      requireIdentifier(presentationId, 'presentationId');
      const payload = await googleJson(options, `${SLIDES_API}/presentations/${encodeURIComponent(presentationId)}`);
      if (
        !isRecord(payload) ||
        typeof payload.presentationId !== 'string' ||
        typeof payload.title !== 'string' ||
        (payload.slides !== undefined && !Array.isArray(payload.slides))
      ) {
        throw new GoogleApiError(502, 'Google Slides returned an unreadable presentation');
      }

      const rawSlides = Array.isArray(payload.slides) ? payload.slides : [];
      const slides = rawSlides.map((slide, index) => parseSlidePage(slide, index));

      const allReferences: string[] = [];
      const seenRefs = new Set<string>();
      for (const slide of slides) {
        for (const ref of slide.references) {
          pushRef(allReferences, seenRefs, ref);
        }
      }

      // Collect every string (including template text runs, links, alt text,
      // titles, descriptions) from masters, layouts, and notesMaster so host
      // privacy and link checks cover 100% of the presentation.
      const masterAndLayoutTexts: string[] = [];
      if (Array.isArray(payload.masters)) {
        for (const master of payload.masters) extractPageTextBodies(master, masterAndLayoutTexts);
      }
      if (Array.isArray(payload.layouts)) {
        for (const layout of payload.layouts) extractPageTextBodies(layout, masterAndLayoutTexts);
      }
      if (payload.notesMaster !== undefined) {
        extractPageTextBodies(payload.notesMaster, masterAndLayoutTexts);
      }
      if (payload.masters !== undefined) collectAllStrings(payload.masters, allReferences, seenRefs);
      if (payload.layouts !== undefined) collectAllStrings(payload.layouts, allReferences, seenRefs);
      if (payload.notesMaster !== undefined) collectAllStrings(payload.notesMaster, allReferences, seenRefs);

      const text = joinTextBlocks(slides.flatMap((slide) => [slide.text, slide.notesText]));

      return {
        id: payload.presentationId,
        title: payload.title,
        revisionId: typeof payload.revisionId === 'string' ? payload.revisionId : undefined,
        slides,
        text,
        masterAndLayoutTexts,
        references: allReferences,
      };
    },

    async batchUpdate(presentationId, requests, requiredRevisionId) {
      requireIdentifier(presentationId, 'presentationId');
      assertSafeBatchRequests(requests);
      if (requiredRevisionId !== undefined) {
        requireIdentifier(requiredRevisionId, 'requiredRevisionId');
      }

      const payload = await googleJson(
        options,
        `${SLIDES_API}/presentations/${encodeURIComponent(presentationId)}:batchUpdate`,
        {
          method: 'POST',
          body: {
            ...(requiredRevisionId === undefined ? {} : { writeControl: { requiredRevisionId } }),
            requests,
          },
        },
      );
      if (!isRecord(payload)) {
        throw new GoogleApiError(502, 'Google Slides returned an unreadable batchUpdate response');
      }
      const replies = Array.isArray(payload.replies) ? payload.replies.filter(isRecord) : [];
      const revisionId =
        isRecord(payload.writeControl) && typeof payload.writeControl.requiredRevisionId === 'string'
          ? payload.writeControl.requiredRevisionId
          : undefined;
      const returnedId = typeof payload.presentationId === 'string' ? payload.presentationId : undefined;
      return {
        ...(returnedId === undefined ? {} : { presentationId: returnedId }),
        ...(revisionId === undefined ? {} : { revisionId }),
        replies,
      };
    },

    async getSlideThumbnail(presentationId, slideObjectId, thumbOptions) {
      requireIdentifier(presentationId, 'presentationId');
      requireIdentifier(slideObjectId, 'slideObjectId');

      const size = thumbOptions?.size ?? 'LARGE';
      if (!THUMBNAIL_SIZE_SET.has(size)) {
        throw new SlidesValidationError(`Unsupported thumbnail size: ${String(size)}`);
      }
      const maxBytes = thumbOptions?.maxBytes ?? DEFAULT_THUMBNAIL_MAX_BYTES;
      if (
        typeof maxBytes !== 'number' ||
        !Number.isInteger(maxBytes) ||
        maxBytes <= 0 ||
        maxBytes > MAX_THUMBNAIL_BYTES_LIMIT
      ) {
        throw new SlidesValidationError(`maxBytes must be an integer between 1 and ${MAX_THUMBNAIL_BYTES_LIMIT}`);
      }

      const params = new URLSearchParams({
        'thumbnailProperties.mimeType': 'PNG',
        'thumbnailProperties.thumbnailSize': size,
      });
      const metaUrl = `${SLIDES_API}/presentations/${encodeURIComponent(presentationId)}/pages/${encodeURIComponent(slideObjectId)}/thumbnail?${params.toString()}`;
      const meta = await googleJson(options, metaUrl);
      if (!isRecord(meta) || typeof meta.contentUrl !== 'string') {
        throw new GoogleApiError(502, 'Google Slides returned an unreadable slide thumbnail');
      }

      const validatedUrl = validateThumbnailUrl(meta.contentUrl);
      const width =
        typeof meta.width === 'number' && Number.isFinite(meta.width) && meta.width > 0 ? meta.width : undefined;
      const height =
        typeof meta.height === 'number' && Number.isFinite(meta.height) && meta.height > 0 ? meta.height : undefined;

      // Never send the OAuth Bearer token to the thumbnail CDN URL, and refuse
      // redirects so the request cannot leave the validated Google image host.
      const fetchImpl = options.fetch ?? globalThis.fetch;
      const response = await fetchImpl(validatedUrl.href, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(THUMBNAIL_TIMEOUT_MS),
      }).catch((error: unknown) => {
        throw new GoogleApiError(0, `Google Slides thumbnail could not be reached (${validatedUrl.hostname})`, {
          cause: error,
        });
      });

      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        throw new SlidesValidationError(
          `Google Slides thumbnail host (${validatedUrl.hostname}) attempted an unexpected redirect`,
        );
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new GoogleApiError(
          response.status,
          `Google Slides thumbnail download from ${validatedUrl.hostname} failed (HTTP ${response.status})`,
        );
      }

      const rawContentType = response.headers.get('content-type');
      const contentType = (rawContentType ? rawContentType.split(';')[0].trim().toLowerCase() : '') || 'image/png';
      if (!contentType.startsWith('image/')) {
        await response.body?.cancel();
        throw new GoogleApiError(502, `Google Slides thumbnail returned unexpected content type: ${contentType}`);
      }

      let bytes: Buffer;
      try {
        bytes = await readBoundedBytes(response, maxBytes);
      } catch (error) {
        if (error instanceof SlidesValidationError || error instanceof GoogleApiError) throw error;
        throw new GoogleApiError(0, `Google Slides thumbnail download failed (${validatedUrl.hostname})`, {
          cause: error,
        });
      }
      if (bytes.byteLength === 0) {
        throw new GoogleApiError(502, 'Google Slides thumbnail returned an empty image');
      }

      return {
        bytes,
        contentType,
        ...(width === undefined ? {} : { width }),
        ...(height === undefined ? {} : { height }),
      };
    },
  };
}
