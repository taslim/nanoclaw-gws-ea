/**
 * The Google Sheets API v4 REST calls the host makes with its own OAuth token.
 * No client library: each request is one `fetch` via `googleJson` with the
 * token in its header, so credentials never reach a container or an argument
 * list.
 *
 * A leaf under `src/modules/gws-ea-workspace/`: imports only from
 * `../../gws-ea/validation.js`, `../gws-ea-inbox/gmail-api.js`, and the
 * sibling formula guard (`./sheets-formulas.js`).
 */
import { hasControlCharacters, isRecord } from '../../gws-ea/validation.js';
import { GoogleApiError, googleJson, type GoogleClientOptions } from '../gws-ea-inbox/gmail-api.js';
import {
  SheetsFormulaError,
  validateSheetCellValue,
  validateSheetRows,
  type SheetCellInput,
  type SheetValueInputOption,
} from './sheets-formulas.js';

export const SPREADSHEET_MIME_TYPE = 'application/vnd.google-apps.spreadsheet';

export const MAX_READ_ROWS = 5_000;
export const MAX_READ_CELLS = 25_000;
export const MAX_PRIVACY_CELLS = 100_000;
export const MAX_BATCH_REQUESTS = 1_000;
export const MAX_SHEET_TITLE_CHARS = 100;
export const MAX_SHEET_COLUMN_INDEX = 18_278; // Column ZZZ
export const MAX_SHEET_ROW_INDEX = 10_000_000;

export type SheetsApiRequest = Record<string, unknown>;

export interface SheetColor {
  readonly red: number;
  readonly green: number;
  readonly blue: number;
  readonly alpha?: number;
}

export interface SheetGridProperties {
  readonly rowCount: number;
  readonly columnCount: number;
  readonly frozenRowCount?: number;
  readonly frozenColumnCount?: number;
}

export interface GoogleSheetTab {
  readonly sheetId: number;
  readonly title: string;
  readonly index: number;
  readonly gridProperties: SheetGridProperties;
}

export interface GoogleSpreadsheetMetadata {
  readonly spreadsheetId: string;
  readonly title: string;
  readonly locale?: string;
  readonly timeZone?: string;
  readonly sheets: readonly GoogleSheetTab[];
}

export interface SheetValueRange {
  readonly range: string;
  readonly majorDimension?: string;
  readonly values: readonly (readonly string[])[];
  readonly truncated: boolean;
}

export interface SpreadsheetFormulaEntry {
  readonly formula: string;
  readonly location: string;
}

export interface SpreadsheetPrivacySnapshot {
  readonly spreadsheetId: string;
  readonly title: string;
  readonly sheetTitles: readonly string[];
  /** Every visible value, raw number/boolean, formula string, title, note, validation option/message, conditional rule, custom format pattern, chip email, chart/filter/slicer/protected/named text for host privacy scanning. */
  readonly texts: readonly string[];
  /** Every cell hyperlink, text-format link, rich-text link, and chip rich-link target for host link-access checks. */
  readonly references: readonly string[];
  /** Every raw formula found across cells, data validations, and conditional format rules. */
  readonly formulas: readonly string[];
  /** Human-readable locations (e.g. `Sheet1!A2`) paired with raw formulas for actionable refusals. */
  readonly formulaLocations?: readonly SpreadsheetFormulaEntry[];
}

export interface SheetWriteResult {
  readonly updatedRange: string;
  readonly updatedRows: number;
  readonly updatedColumns: number;
  readonly updatedCells: number;
}

export interface SheetsBatchUpdateResult {
  readonly spreadsheetId: string;
  readonly replies: readonly Record<string, unknown>[];
}

export interface SheetGridRange {
  readonly sheetId: number;
  readonly startRowIndex?: number;
  readonly endRowIndex?: number;
  readonly startColumnIndex?: number;
  readonly endColumnIndex?: number;
}

export interface ParsedA1Range {
  readonly sheetName?: string;
  readonly startRowIndex?: number;
  readonly endRowIndex?: number;
  readonly startColumnIndex?: number;
  readonly endColumnIndex?: number;
}

export type SheetNumberFormatType =
  'TEXT' | 'NUMBER' | 'PERCENT' | 'CURRENCY' | 'DATE' | 'TIME' | 'DATE_TIME' | 'SCIENTIFIC';

export interface HeaderFormatOptions {
  readonly backgroundColor?: string | SheetColor;
  readonly textColor?: string | SheetColor;
  readonly bold?: boolean;
  readonly bottomBorder?: boolean;
  readonly bottomBorderColor?: string | SheetColor;
  readonly wrapStrategy?: 'OVERFLOW_CELL' | 'CLIP' | 'WRAP';
  readonly horizontalAlignment?: 'LEFT' | 'CENTER' | 'RIGHT';
}

export interface BandingOptions {
  readonly headerColor?: string | SheetColor;
  readonly firstBandColor?: string | SheetColor;
  readonly secondBandColor?: string | SheetColor;
}

export type SheetConditionalRule =
  | {
      readonly type:
        | 'NUMBER_GREATER'
        | 'NUMBER_GREATER_THAN_EQ'
        | 'NUMBER_LESS'
        | 'NUMBER_LESS_THAN_EQ'
        | 'NUMBER_EQ'
        | 'NUMBER_NOT_EQ';
      readonly value: number;
    }
  | {
      readonly type: 'NUMBER_BETWEEN' | 'NUMBER_NOT_BETWEEN';
      readonly min: number;
      readonly max: number;
    }
  | {
      readonly type: 'TEXT_CONTAINS' | 'TEXT_NOT_CONTAINS' | 'TEXT_STARTS_WITH' | 'TEXT_ENDS_WITH' | 'TEXT_EQ';
      readonly value: string;
    }
  | { readonly type: 'BLANK' | 'NOT_BLANK' }
  | { readonly type: 'CUSTOM_FORMULA'; readonly formula: string };

export interface ValidatedConditionalRule {
  readonly texts: readonly string[];
  readonly links: readonly string[];
}

export interface ConditionalFormatOptions {
  readonly textColor?: string | SheetColor;
  readonly bold?: boolean;
  readonly index?: number;
}

export interface SheetsApi {
  create(input: {
    readonly title: string;
    readonly sheets?: readonly string[];
    readonly folder: string;
    readonly requestKey: string;
  }): Promise<string>;
  /** Recover a create already attempted; an absent match is not authority to create another. */
  findCreated(requestKey: string): Promise<string | undefined>;
  readMetadata(spreadsheetId: string): Promise<GoogleSpreadsheetMetadata>;
  readValues(
    spreadsheetId: string,
    range: string,
    options?: {
      readonly valueRenderOption?: 'FORMATTED_VALUE' | 'FORMULA';
      readonly maxRows?: number;
      readonly maxCells?: number;
    },
  ): Promise<SheetValueRange>;
  readAllForPrivacy(spreadsheetId: string): Promise<SpreadsheetPrivacySnapshot>;
  writeValues(
    spreadsheetId: string,
    range: string,
    values: readonly (readonly SheetCellInput[])[],
    options?: {
      readonly mode?: 'update' | 'append';
      readonly valueInputOption?: SheetValueInputOption;
    },
  ): Promise<SheetWriteResult>;
  batchUpdate(spreadsheetId: string, requests: readonly SheetsApiRequest[]): Promise<SheetsBatchUpdateResult>;
}

const SHEETS_BASE = 'https://sheets.googleapis.com/v4/spreadsheets';
const DRIVE_FILES = 'https://www.googleapis.com/drive/v3/files';
const REQUEST_KEY_RE = /^[a-f0-9]{64}$/u;
const HEX_COLOR_RE = /^#([0-9a-fA-F]{6})$/u;
const METADATA_FIELDS =
  'spreadsheetId,properties(title,locale,timeZone),sheets(properties(sheetId,title,index,gridProperties(rowCount,columnCount,frozenRowCount,frozenColumnCount)))';
const PRIVACY_FIELDS =
  'spreadsheetId,properties(title),namedRanges(name),sheets(properties(title),charts(spec(title,subtitle,altText)),filterViews(title),slicers(spec(title)),protectedRanges(description),conditionalFormats(booleanRule(condition(type,values(userEnteredValue))),gradientRule),data(startRow,startColumn,rowData(values(formattedValue,userEnteredValue,effectiveValue,hyperlink,note,dataValidation(condition(type,values(userEnteredValue)),inputMessage),userEnteredFormat(numberFormat(pattern),textFormat(link(uri))),textFormatRuns(format(link(uri))),chipRuns(chip(personProperties(email),richLinkProperties(uri)))))))';

// ---------------------------------------------------------------------------
// Validation & parsing helpers
// ---------------------------------------------------------------------------

function unreadable(what: string): GoogleApiError {
  return new GoogleApiError(502, `Google Sheets returned an unreadable ${what}`);
}

function assertNonNegativeInt(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative integer`);
  }
}

function assertPositiveInt(value: number, label: string): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive integer`);
  }
}

function assertValidSheetTitle(title: string): void {
  if (title.trim() === '' || title.length > MAX_SHEET_TITLE_CHARS || hasControlCharacters(title)) {
    throw new Error(`Sheet title must be 1 to ${MAX_SHEET_TITLE_CHARS} characters with no control characters`);
  }
}

function assertValidRangeString(range: string): void {
  if (range.trim() === '' || hasControlCharacters(range)) {
    throw new Error('Range must be a non-empty A1 string without control characters');
  }
}

function assertValidGridRange(gridRange: SheetGridRange): void {
  assertNonNegativeInt(gridRange.sheetId, 'sheetId');
  if (gridRange.startRowIndex !== undefined) assertNonNegativeInt(gridRange.startRowIndex, 'startRowIndex');
  if (gridRange.endRowIndex !== undefined) assertNonNegativeInt(gridRange.endRowIndex, 'endRowIndex');
  if (gridRange.startColumnIndex !== undefined) assertNonNegativeInt(gridRange.startColumnIndex, 'startColumnIndex');
  if (gridRange.endColumnIndex !== undefined) assertNonNegativeInt(gridRange.endColumnIndex, 'endColumnIndex');
  if (
    gridRange.startRowIndex !== undefined &&
    gridRange.endRowIndex !== undefined &&
    gridRange.endRowIndex <= gridRange.startRowIndex
  ) {
    throw new Error('GridRange endRowIndex must be greater than startRowIndex');
  }
  if (
    gridRange.startColumnIndex !== undefined &&
    gridRange.endColumnIndex !== undefined &&
    gridRange.endColumnIndex <= gridRange.startColumnIndex
  ) {
    throw new Error('GridRange endColumnIndex must be greater than startColumnIndex');
  }
}

export function hexToSheetColor(color: string | SheetColor): SheetColor {
  if (typeof color !== 'string') {
    for (const [name, channel] of [
      ['red', color.red],
      ['green', color.green],
      ['blue', color.blue],
    ] as const) {
      if (!Number.isFinite(channel) || channel < 0 || channel > 1) {
        throw new Error(`Color ${name} channel must be between 0 and 1`);
      }
    }
    if (color.alpha !== undefined && (!Number.isFinite(color.alpha) || color.alpha < 0 || color.alpha > 1)) {
      throw new Error('Color alpha channel must be between 0 and 1');
    }
    return color.alpha === undefined
      ? { red: color.red, green: color.green, blue: color.blue }
      : { red: color.red, green: color.green, blue: color.blue, alpha: color.alpha };
  }
  const match = HEX_COLOR_RE.exec(color);
  if (match === null) {
    throw new Error(`Invalid hex color: ${color}`);
  }
  const hex = match[1] ?? '';
  return {
    red: Number.parseInt(hex.slice(0, 2), 16) / 255,
    green: Number.parseInt(hex.slice(2, 4), 16) / 255,
    blue: Number.parseInt(hex.slice(4, 6), 16) / 255,
  };
}

// ---------------------------------------------------------------------------
// A1 notation parser
// ---------------------------------------------------------------------------

function columnLettersToIndex(letters: string): number {
  let result = 0;
  const upper = letters.toUpperCase();
  for (let i = 0; i < upper.length; i += 1) {
    const code = upper.charCodeAt(i);
    if (code < 0x41 || code > 0x5a) {
      throw new Error(`Invalid column letters: ${letters}`);
    }
    result = result * 26 + (code - 0x40);
  }
  const zeroBased = result - 1;
  if (zeroBased < 0 || zeroBased >= MAX_SHEET_COLUMN_INDEX) {
    throw new Error(`Column out of Google Sheets bounds: ${letters}`);
  }
  return zeroBased;
}

function rowDigitsToIndex(digits: string): number {
  if (!/^[1-9]\d*$/u.test(digits)) {
    throw new Error(`Invalid row number: ${digits}`);
  }
  const oneBased = Number.parseInt(digits, 10);
  if (!Number.isSafeInteger(oneBased) || oneBased < 1 || oneBased > MAX_SHEET_ROW_INDEX) {
    throw new Error(`Row out of Google Sheets bounds: ${digits}`);
  }
  return oneBased - 1;
}

interface ParsedRefEndpoint {
  readonly col?: number;
  readonly row?: number;
}

const ENDPOINT_RE = /^\$?([A-Za-z]+)?\$?(\d+)?$/u;

function parseEndpoint(raw: string): ParsedRefEndpoint {
  if (raw === '') throw new Error('Empty A1 range endpoint');
  const match = ENDPOINT_RE.exec(raw);
  if (match === null) {
    throw new Error(`Invalid A1 range endpoint: ${raw}`);
  }
  const colPart = match[1];
  const rowPart = match[2];
  if (colPart === undefined && rowPart === undefined) {
    throw new Error(`Invalid A1 range endpoint: ${raw}`);
  }
  return {
    ...(colPart === undefined ? {} : { col: columnLettersToIndex(colPart) }),
    ...(rowPart === undefined ? {} : { row: rowDigitsToIndex(rowPart) }),
  };
}

function splitSheetPrefix(a1Range: string): { readonly sheetName?: string; readonly cellRange: string } {
  const trimmed = a1Range.trim();
  if (trimmed === '' || hasControlCharacters(trimmed)) {
    throw new Error('A1 range must be a non-empty string without control characters');
  }
  if (trimmed.startsWith("'")) {
    let i = 1;
    let sheetName = '';
    while (i < trimmed.length) {
      const ch = trimmed[i];
      if (ch === "'") {
        if (trimmed[i + 1] === "'") {
          sheetName += "'";
          i += 2;
          continue;
        }
        if (trimmed[i + 1] === '!') {
          if (sheetName === '') throw new Error('Quoted sheet name cannot be empty');
          return { sheetName, cellRange: trimmed.slice(i + 2) };
        }
        throw new Error(`Invalid quoted sheet prefix in A1 range: ${a1Range}`);
      }
      sheetName += ch;
      i += 1;
    }
    throw new Error(`Unterminated quoted sheet prefix in A1 range: ${a1Range}`);
  }

  const bang = trimmed.indexOf('!');
  if (bang === -1) {
    return { cellRange: trimmed };
  }
  const sheetName = trimmed.slice(0, bang);
  if (sheetName === '' || sheetName.includes('!')) {
    throw new Error(`Invalid sheet prefix in A1 range: ${a1Range}`);
  }
  return { sheetName, cellRange: trimmed.slice(bang + 1) };
}

/**
 * Parses an A1 range string (e.g. `'Plan!A1:E50'`, `"'Q1 Plan'!A2:E"`, `'B:D'`,
 * `'2:10'`, `'C5'`) into 0-based start-inclusive, end-exclusive indices.
 */
export function parseA1Range(a1Range: string): ParsedA1Range {
  const { sheetName, cellRange } = splitSheetPrefix(a1Range);
  if (cellRange === '') {
    throw new Error(`Missing cell range in A1 notation: ${a1Range}`);
  }

  const parts = cellRange.split(':');
  if (parts.length > 2) {
    throw new Error(`Invalid A1 range with multiple colons: ${a1Range}`);
  }

  const start = parseEndpoint(parts[0] ?? '');
  if (parts.length === 1) {
    if (start.col === undefined || start.row === undefined) {
      throw new Error(`Single A1 reference must include both column and row: ${a1Range}`);
    }
    return {
      ...(sheetName === undefined ? {} : { sheetName }),
      startRowIndex: start.row,
      endRowIndex: start.row + 1,
      startColumnIndex: start.col,
      endColumnIndex: start.col + 1,
    };
  }

  const end = parseEndpoint(parts[1] ?? '');

  // Reject mismatched pure-row / pure-column endpoints (e.g. `A:5` or `1:E`).
  if (start.col !== undefined && start.row === undefined && end.col === undefined) {
    throw new Error(`Invalid column-to-row A1 range: ${a1Range}`);
  }
  if (start.row !== undefined && start.col === undefined && end.row === undefined) {
    throw new Error(`Invalid row-to-column A1 range: ${a1Range}`);
  }

  const startRowIndex = start.row;
  const endRowIndex = end.row === undefined ? undefined : end.row + 1;
  const startColumnIndex = start.col;
  const endColumnIndex = end.col === undefined ? undefined : end.col + 1;

  if (startRowIndex !== undefined && endRowIndex !== undefined && endRowIndex <= startRowIndex) {
    throw new Error(`Inverted row bounds in A1 range: ${a1Range}`);
  }
  if (startColumnIndex !== undefined && endColumnIndex !== undefined && endColumnIndex <= startColumnIndex) {
    throw new Error(`Inverted column bounds in A1 range: ${a1Range}`);
  }

  return {
    ...(sheetName === undefined ? {} : { sheetName }),
    ...(startRowIndex === undefined ? {} : { startRowIndex }),
    ...(endRowIndex === undefined ? {} : { endRowIndex }),
    ...(startColumnIndex === undefined ? {} : { startColumnIndex }),
    ...(endColumnIndex === undefined ? {} : { endColumnIndex }),
  };
}

/**
 * Resolves an A1 notation string against spreadsheet tab metadata into an exact
 * 0-based `SheetGridRange` for Google Sheets `batchUpdate` requests.
 */
export function a1ToGridRange(
  a1Range: string,
  sheets: readonly Pick<GoogleSheetTab, 'sheetId' | 'title'>[],
): SheetGridRange {
  if (sheets.length === 0) {
    throw new Error('Spreadsheet metadata contains no sheets');
  }
  const parsed = parseA1Range(a1Range);
  let target: Pick<GoogleSheetTab, 'sheetId' | 'title'> | undefined;
  if (parsed.sheetName === undefined) {
    target = sheets[0];
  } else {
    target =
      sheets.find((sheet) => sheet.title === parsed.sheetName) ??
      sheets.find((sheet) => sheet.title.toLowerCase() === parsed.sheetName?.toLowerCase());
  }
  if (target === undefined) {
    throw new Error(`Unknown sheet tab in A1 range: ${parsed.sheetName ?? ''}`);
  }

  const gridRange: SheetGridRange = {
    sheetId: target.sheetId,
    ...(parsed.startRowIndex === undefined ? {} : { startRowIndex: parsed.startRowIndex }),
    ...(parsed.endRowIndex === undefined ? {} : { endRowIndex: parsed.endRowIndex }),
    ...(parsed.startColumnIndex === undefined ? {} : { startColumnIndex: parsed.startColumnIndex }),
    ...(parsed.endColumnIndex === undefined ? {} : { endColumnIndex: parsed.endColumnIndex }),
  };
  assertValidGridRange(gridRange);
  return gridRange;
}

// ---------------------------------------------------------------------------
// High-level Sheets polish & tab request builders (pure functions)
// ---------------------------------------------------------------------------

export function buildFreezeRequest(
  sheetId: number,
  frozenRowCount?: number,
  frozenColumnCount?: number,
): SheetsApiRequest {
  assertNonNegativeInt(sheetId, 'sheetId');
  const fields: string[] = [];
  const gridProperties: Record<string, number> = {};
  if (frozenRowCount !== undefined) {
    assertNonNegativeInt(frozenRowCount, 'frozenRowCount');
    gridProperties.frozenRowCount = frozenRowCount;
    fields.push('gridProperties.frozenRowCount');
  }
  if (frozenColumnCount !== undefined) {
    assertNonNegativeInt(frozenColumnCount, 'frozenColumnCount');
    gridProperties.frozenColumnCount = frozenColumnCount;
    fields.push('gridProperties.frozenColumnCount');
  }
  if (fields.length === 0) {
    throw new Error('buildFreezeRequest requires frozenRowCount and/or frozenColumnCount');
  }
  return {
    updateSheetProperties: {
      properties: { sheetId, gridProperties },
      fields: fields.join(','),
    },
  };
}

export function buildAutoResizeColumnsRequest(
  sheetId: number,
  startColumnIndex: number,
  endColumnIndex: number,
): SheetsApiRequest {
  assertNonNegativeInt(sheetId, 'sheetId');
  assertNonNegativeInt(startColumnIndex, 'startColumnIndex');
  assertPositiveInt(endColumnIndex, 'endColumnIndex');
  if (endColumnIndex <= startColumnIndex) {
    throw new Error('endColumnIndex must be greater than startColumnIndex');
  }
  return {
    autoResizeDimensions: {
      dimensions: {
        sheetId,
        dimension: 'COLUMNS',
        startIndex: startColumnIndex,
        endIndex: endColumnIndex,
      },
    },
  };
}

export function buildHeaderFormatRequest(
  gridRange: SheetGridRange,
  options: HeaderFormatOptions = {},
): SheetsApiRequest {
  assertValidGridRange(gridRange);
  const backgroundColor = hexToSheetColor(options.backgroundColor ?? '#F3F4F6');
  const bold = options.bold ?? true;
  const bottomBorder = options.bottomBorder ?? true;
  const bottomBorderColor = hexToSheetColor(options.bottomBorderColor ?? '#D1D5DB');

  const userEnteredFormat: Record<string, unknown> = {
    backgroundColor,
    textFormat: {
      bold,
      ...(options.textColor === undefined ? {} : { foregroundColor: hexToSheetColor(options.textColor) }),
    },
  };
  const formatFields = ['backgroundColor', 'textFormat.bold'];
  if (options.textColor !== undefined) {
    formatFields.push('textFormat.foregroundColor');
  }
  if (bottomBorder) {
    userEnteredFormat.borders = {
      bottom: { style: 'SOLID', width: 1, color: bottomBorderColor },
    };
    formatFields.push('borders.bottom');
  }
  if (options.wrapStrategy !== undefined) {
    userEnteredFormat.wrapStrategy = options.wrapStrategy;
    formatFields.push('wrapStrategy');
  }
  if (options.horizontalAlignment !== undefined) {
    userEnteredFormat.horizontalAlignment = options.horizontalAlignment;
    formatFields.push('horizontalAlignment');
  }

  return {
    repeatCell: {
      range: gridRange,
      cell: { userEnteredFormat },
      fields: `userEnteredFormat(${formatFields.join(',')})`,
    },
  };
}

export function buildDefaultHeaderPolishRequests(
  sheetId: number,
  colCount: number,
  rowCount?: number,
): SheetsApiRequest[] {
  assertNonNegativeInt(sheetId, 'sheetId');
  assertPositiveInt(colCount, 'colCount');
  if (rowCount !== undefined) {
    assertPositiveInt(rowCount, 'rowCount');
  }
  const headerRange: SheetGridRange = {
    sheetId,
    startRowIndex: 0,
    endRowIndex: 1,
    startColumnIndex: 0,
    endColumnIndex: colCount,
  };
  return [
    buildFreezeRequest(sheetId, 1),
    buildHeaderFormatRequest(headerRange, {
      backgroundColor: '#F3F4F6',
      bold: true,
      bottomBorder: true,
    }),
    buildAutoResizeColumnsRequest(sheetId, 0, colCount),
  ];
}

export function buildNumberFormatRequest(
  gridRange: SheetGridRange,
  type: SheetNumberFormatType,
  pattern?: string,
): SheetsApiRequest {
  assertValidGridRange(gridRange);
  if (pattern !== undefined && (pattern === '' || hasControlCharacters(pattern))) {
    throw new Error('Number format pattern must be non-empty without control characters');
  }
  return {
    repeatCell: {
      range: gridRange,
      cell: {
        userEnteredFormat: {
          numberFormat: {
            type,
            ...(pattern === undefined ? {} : { pattern }),
          },
        },
      },
      fields: 'userEnteredFormat.numberFormat',
    },
  };
}

export function buildBandingRequest(gridRange: SheetGridRange, options: BandingOptions = {}): SheetsApiRequest {
  assertValidGridRange(gridRange);
  return {
    addBanding: {
      bandedRange: {
        range: gridRange,
        rowProperties: {
          headerColor: hexToSheetColor(options.headerColor ?? '#F3F4F6'),
          firstBandColor: hexToSheetColor(options.firstBandColor ?? '#FFFFFF'),
          secondBandColor: hexToSheetColor(options.secondBandColor ?? '#F9FAFB'),
        },
      },
    },
  };
}

export function buildValidationDropdownRequest(
  gridRange: SheetGridRange,
  values: readonly string[],
  strict = true,
): SheetsApiRequest {
  assertValidGridRange(gridRange);
  if (values.length === 0) {
    throw new Error('Dropdown validation requires at least one option');
  }
  for (const item of values) {
    if (item === '' || hasControlCharacters(item)) {
      throw new Error('Dropdown validation options must be non-empty strings without control characters');
    }
  }
  return {
    setDataValidation: {
      range: gridRange,
      rule: {
        condition: {
          type: 'ONE_OF_LIST',
          values: values.map((userEnteredValue) => ({ userEnteredValue })),
        },
        showCustomUi: true,
        strict,
      },
    },
  };
}

/**
 * Validates a conditional-format rule (blocking formulas in non-`CUSTOM_FORMULA`
 * rules and enforcing the formula allowlist + static HYPERLINK rules on
 * `CUSTOM_FORMULA`) and returns every privacy-relevant string and extracted URL.
 */
export function validateConditionalFormatRule(rule: SheetConditionalRule): ValidatedConditionalRule {
  switch (rule.type) {
    case 'BLANK':
    case 'NOT_BLANK':
      return { texts: [], links: [] };
    case 'NUMBER_GREATER':
    case 'NUMBER_GREATER_THAN_EQ':
    case 'NUMBER_LESS':
    case 'NUMBER_LESS_THAN_EQ':
    case 'NUMBER_EQ':
    case 'NUMBER_NOT_EQ':
      if (!Number.isFinite(rule.value)) throw new Error('Conditional format number must be finite');
      return { texts: [String(rule.value)], links: [] };
    case 'NUMBER_BETWEEN':
    case 'NUMBER_NOT_BETWEEN':
      if (!Number.isFinite(rule.min) || !Number.isFinite(rule.max)) {
        throw new Error('Conditional format bounds must be finite numbers');
      }
      return { texts: [String(rule.min), String(rule.max)], links: [] };
    case 'TEXT_CONTAINS':
    case 'TEXT_NOT_CONTAINS':
    case 'TEXT_STARTS_WITH':
    case 'TEXT_ENDS_WITH':
    case 'TEXT_EQ': {
      if (hasControlCharacters(rule.value)) {
        throw new Error('Conditional format text cannot contain control characters');
      }
      if (rule.value.trimStart().startsWith('=')) {
        throw new SheetsFormulaError(`Conditional format ${rule.type} value cannot be a formula.`);
      }
      const checked = validateSheetCellValue(rule.value, { valueInputOption: 'USER_ENTERED' });
      return { texts: rule.value === '' ? [] : [rule.value], links: checked.links };
    }
    case 'CUSTOM_FORMULA': {
      const formula = rule.formula.trimStart().startsWith('=') ? rule.formula : `=${rule.formula}`;
      const checked = validateSheetCellValue(formula, { valueInputOption: 'USER_ENTERED' });
      return { texts: [formula], links: checked.links };
    }
  }
}

function buildConditionValues(
  rule: SheetConditionalRule,
): readonly { readonly userEnteredValue: string }[] | undefined {
  validateConditionalFormatRule(rule);
  switch (rule.type) {
    case 'BLANK':
    case 'NOT_BLANK':
      return undefined;
    case 'NUMBER_GREATER':
    case 'NUMBER_GREATER_THAN_EQ':
    case 'NUMBER_LESS':
    case 'NUMBER_LESS_THAN_EQ':
    case 'NUMBER_EQ':
    case 'NUMBER_NOT_EQ':
      return [{ userEnteredValue: String(rule.value) }];
    case 'NUMBER_BETWEEN':
    case 'NUMBER_NOT_BETWEEN':
      return [{ userEnteredValue: String(rule.min) }, { userEnteredValue: String(rule.max) }];
    case 'TEXT_CONTAINS':
    case 'TEXT_NOT_CONTAINS':
    case 'TEXT_STARTS_WITH':
    case 'TEXT_ENDS_WITH':
    case 'TEXT_EQ':
      return [{ userEnteredValue: rule.value }];
    case 'CUSTOM_FORMULA': {
      const formula = rule.formula.trimStart().startsWith('=') ? rule.formula : `=${rule.formula}`;
      return [{ userEnteredValue: formula }];
    }
  }
}

export function buildConditionalFormatRequest(
  gridRange: SheetGridRange,
  rule: SheetConditionalRule,
  backgroundColor: string | SheetColor,
  options: ConditionalFormatOptions = {},
): SheetsApiRequest {
  assertValidGridRange(gridRange);
  const index = options.index ?? 0;
  assertNonNegativeInt(index, 'index');
  const values = buildConditionValues(rule);
  const textFormat: Record<string, unknown> = {};
  if (options.bold !== undefined) textFormat.bold = options.bold;
  if (options.textColor !== undefined) textFormat.foregroundColor = hexToSheetColor(options.textColor);

  return {
    addConditionalFormatRule: {
      rule: {
        ranges: [gridRange],
        booleanRule: {
          condition: {
            type: rule.type,
            ...(values === undefined ? {} : { values }),
          },
          format: {
            backgroundColor: hexToSheetColor(backgroundColor),
            ...(Object.keys(textFormat).length === 0 ? {} : { textFormat }),
          },
        },
      },
      index,
    },
  };
}

export const buildTabRequests = {
  addSheet(input: {
    readonly title: string;
    readonly index?: number;
    readonly rowCount?: number;
    readonly columnCount?: number;
  }): SheetsApiRequest {
    assertValidSheetTitle(input.title);
    if (input.index !== undefined) assertNonNegativeInt(input.index, 'index');
    if (input.rowCount !== undefined) assertPositiveInt(input.rowCount, 'rowCount');
    if (input.columnCount !== undefined) assertPositiveInt(input.columnCount, 'columnCount');
    const gridProperties: Record<string, number> = {};
    if (input.rowCount !== undefined) gridProperties.rowCount = input.rowCount;
    if (input.columnCount !== undefined) gridProperties.columnCount = input.columnCount;
    return {
      addSheet: {
        properties: {
          title: input.title,
          ...(input.index === undefined ? {} : { index: input.index }),
          ...(Object.keys(gridProperties).length === 0 ? {} : { gridProperties }),
        },
      },
    };
  },

  renameSheet(sheetId: number, title: string): SheetsApiRequest {
    assertNonNegativeInt(sheetId, 'sheetId');
    assertValidSheetTitle(title);
    return {
      updateSheetProperties: {
        properties: { sheetId, title },
        fields: 'title',
      },
    };
  },

  deleteSheet(sheetId: number): SheetsApiRequest {
    assertNonNegativeInt(sheetId, 'sheetId');
    return {
      deleteSheet: { sheetId },
    };
  },

  duplicateSheet(input: {
    readonly sourceSheetId: number;
    readonly newSheetName?: string;
    readonly insertSheetIndex?: number;
  }): SheetsApiRequest {
    assertNonNegativeInt(input.sourceSheetId, 'sourceSheetId');
    if (input.newSheetName !== undefined) assertValidSheetTitle(input.newSheetName);
    if (input.insertSheetIndex !== undefined) assertNonNegativeInt(input.insertSheetIndex, 'insertSheetIndex');
    return {
      duplicateSheet: {
        sourceSheetId: input.sourceSheetId,
        ...(input.newSheetName === undefined ? {} : { newSheetName: input.newSheetName }),
        ...(input.insertSheetIndex === undefined ? {} : { insertSheetIndex: input.insertSheetIndex }),
      },
    };
  },
} as const;

// ---------------------------------------------------------------------------
// Response parsers
// ---------------------------------------------------------------------------

function toGridProperties(value: unknown): SheetGridProperties {
  if (!isRecord(value)) {
    return { rowCount: 0, columnCount: 0 };
  }
  const rowCount = typeof value.rowCount === 'number' && Number.isInteger(value.rowCount) ? value.rowCount : 0;
  const columnCount =
    typeof value.columnCount === 'number' && Number.isInteger(value.columnCount) ? value.columnCount : 0;
  const frozenRowCount =
    typeof value.frozenRowCount === 'number' && Number.isInteger(value.frozenRowCount)
      ? value.frozenRowCount
      : undefined;
  const frozenColumnCount =
    typeof value.frozenColumnCount === 'number' && Number.isInteger(value.frozenColumnCount)
      ? value.frozenColumnCount
      : undefined;
  return {
    rowCount,
    columnCount,
    ...(frozenRowCount === undefined ? {} : { frozenRowCount }),
    ...(frozenColumnCount === undefined ? {} : { frozenColumnCount }),
  };
}

function toSheetTab(value: unknown, fallbackIndex: number): GoogleSheetTab {
  if (!isRecord(value) || !isRecord(value.properties)) {
    throw unreadable('sheet metadata');
  }
  const props = value.properties;
  if (typeof props.sheetId !== 'number' || !Number.isInteger(props.sheetId) || typeof props.title !== 'string') {
    throw unreadable('sheet metadata');
  }
  const index = typeof props.index === 'number' && Number.isInteger(props.index) ? props.index : fallbackIndex;
  return {
    sheetId: props.sheetId,
    title: props.title,
    index,
    gridProperties: toGridProperties(props.gridProperties),
  };
}

function toCellText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value);
}

function toWriteResult(record: Record<string, unknown>, fallbackRange: string): SheetWriteResult {
  const updatedRange = typeof record.updatedRange === 'string' ? record.updatedRange : fallbackRange;
  const updatedRows =
    typeof record.updatedRows === 'number' && Number.isInteger(record.updatedRows) ? record.updatedRows : 0;
  const updatedColumns =
    typeof record.updatedColumns === 'number' && Number.isInteger(record.updatedColumns) ? record.updatedColumns : 0;
  const updatedCells =
    typeof record.updatedCells === 'number' && Number.isInteger(record.updatedCells) ? record.updatedCells : 0;
  return { updatedRange, updatedRows, updatedColumns, updatedCells };
}

function columnIndexToLetters(index: number): string {
  let n = index + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function recordFormula(
  raw: string,
  location: string,
  formulas: Set<string>,
  formulaLocations: SpreadsheetFormulaEntry[],
): void {
  const trimmed = raw.trimStart();
  const normalized = trimmed.startsWith('=') || trimmed.startsWith('+') ? raw : `=${raw}`;
  if (!formulas.has(normalized)) {
    formulas.add(normalized);
    formulaLocations.push({ formula: normalized, location });
  }
}

function collectExtendedValueStrings(
  value: unknown,
  location: string,
  seenInCell: Set<string>,
  texts: string[],
  formulas: Set<string>,
  formulaLocations: SpreadsheetFormulaEntry[],
): void {
  if (!isRecord(value)) return;
  for (const key of ['formulaValue', 'stringValue'] as const) {
    const field = value[key];
    if (typeof field === 'string' && field !== '') {
      if (key === 'formulaValue') {
        recordFormula(field, location, formulas, formulaLocations);
      }
      if (!seenInCell.has(field)) {
        seenInCell.add(field);
        texts.push(field);
      }
    }
  }
  if (typeof value.numberValue === 'number' && Number.isFinite(value.numberValue)) {
    const numericText = String(value.numberValue);
    if (!seenInCell.has(numericText)) {
      seenInCell.add(numericText);
      texts.push(numericText);
    }
  }
  if (typeof value.boolValue === 'boolean') {
    const boolText = String(value.boolValue);
    if (!seenInCell.has(boolText)) {
      seenInCell.add(boolText);
      texts.push(boolText);
    }
  }
}

function isConditionFormulaValue(raw: string): boolean {
  const trimmed = raw.trimStart();
  return trimmed.startsWith('=') || trimmed.startsWith('+');
}

function collectConditionForPrivacy(
  condition: unknown,
  location: string,
  texts: string[],
  formulas: Set<string>,
  formulaLocations: SpreadsheetFormulaEntry[],
): boolean {
  if (!isRecord(condition)) return false;
  let hasContent = false;
  const condType = typeof condition.type === 'string' ? condition.type : '';
  if (Array.isArray(condition.values)) {
    for (const entry of condition.values) {
      if (!isRecord(entry) || typeof entry.userEnteredValue !== 'string' || entry.userEnteredValue === '') continue;
      texts.push(entry.userEnteredValue);
      hasContent = true;
      if (condType === 'CUSTOM_FORMULA' || isConditionFormulaValue(entry.userEnteredValue)) {
        recordFormula(entry.userEnteredValue, location, formulas, formulaLocations);
      }
    }
  }
  return hasContent;
}

function collectConditionalFormatsForPrivacy(
  conditionalFormats: unknown,
  sheetTitle: string,
  texts: string[],
  formulas: Set<string>,
  formulaLocations: SpreadsheetFormulaEntry[],
): void {
  if (!Array.isArray(conditionalFormats)) return;
  for (let i = 0; i < conditionalFormats.length; i += 1) {
    const rule = conditionalFormats[i];
    if (!isRecord(rule)) continue;
    const location = `${sheetTitle} conditional rule #${i + 1}`;
    if (isRecord(rule.booleanRule)) {
      collectConditionForPrivacy(rule.booleanRule.condition, location, texts, formulas, formulaLocations);
    }
    if (isRecord(rule.gradientRule)) {
      for (const pointKey of ['minpoint', 'midpoint', 'maxpoint'] as const) {
        const point = rule.gradientRule[pointKey];
        if (isRecord(point) && typeof point.value === 'string' && point.value !== '') {
          texts.push(point.value);
          if (isConditionFormulaValue(point.value)) {
            recordFormula(point.value, location, formulas, formulaLocations);
          }
        }
      }
    }
  }
}

function collectSheetMetadataTextsForPrivacy(sheet: Record<string, unknown>, texts: string[]): void {
  if (Array.isArray(sheet.charts)) {
    for (const chart of sheet.charts) {
      if (!isRecord(chart) || !isRecord(chart.spec)) continue;
      for (const key of ['title', 'subtitle', 'altText'] as const) {
        const val = chart.spec[key];
        if (typeof val === 'string' && val !== '') texts.push(val);
      }
    }
  }
  if (Array.isArray(sheet.filterViews)) {
    for (const view of sheet.filterViews) {
      if (isRecord(view) && typeof view.title === 'string' && view.title !== '') texts.push(view.title);
    }
  }
  if (Array.isArray(sheet.slicers)) {
    for (const slicer of sheet.slicers) {
      if (
        isRecord(slicer) &&
        isRecord(slicer.spec) &&
        typeof slicer.spec.title === 'string' &&
        slicer.spec.title !== ''
      ) {
        texts.push(slicer.spec.title);
      }
    }
  }
  if (Array.isArray(sheet.protectedRanges)) {
    for (const range of sheet.protectedRanges) {
      if (isRecord(range) && typeof range.description === 'string' && range.description !== '') {
        texts.push(range.description);
      }
    }
  }
}

function collectCellForPrivacy(
  cell: unknown,
  location: string,
  texts: string[],
  references: string[],
  formulas: Set<string>,
  formulaLocations: SpreadsheetFormulaEntry[],
): boolean {
  if (!isRecord(cell)) return false;
  let hasContent = false;
  const seenInCell = new Set<string>();

  if (typeof cell.formattedValue === 'string' && cell.formattedValue !== '') {
    seenInCell.add(cell.formattedValue);
    texts.push(cell.formattedValue);
    hasContent = true;
  }

  const beforeExtended = texts.length;
  collectExtendedValueStrings(cell.userEnteredValue, location, seenInCell, texts, formulas, formulaLocations);
  collectExtendedValueStrings(cell.effectiveValue, location, seenInCell, texts, formulas, formulaLocations);
  if (texts.length > beforeExtended) hasContent = true;

  if (typeof cell.note === 'string' && cell.note !== '') {
    texts.push(cell.note);
    hasContent = true;
  }

  if (typeof cell.hyperlink === 'string' && cell.hyperlink !== '') {
    references.push(cell.hyperlink);
    hasContent = true;
  }

  if (isRecord(cell.dataValidation)) {
    if (typeof cell.dataValidation.inputMessage === 'string' && cell.dataValidation.inputMessage !== '') {
      texts.push(cell.dataValidation.inputMessage);
      hasContent = true;
    }
    if (collectConditionForPrivacy(cell.dataValidation.condition, location, texts, formulas, formulaLocations)) {
      hasContent = true;
    }
  }

  if (isRecord(cell.userEnteredFormat)) {
    if (
      isRecord(cell.userEnteredFormat.numberFormat) &&
      typeof cell.userEnteredFormat.numberFormat.pattern === 'string' &&
      cell.userEnteredFormat.numberFormat.pattern !== ''
    ) {
      texts.push(cell.userEnteredFormat.numberFormat.pattern);
      hasContent = true;
    }
    if (
      isRecord(cell.userEnteredFormat.textFormat) &&
      isRecord(cell.userEnteredFormat.textFormat.link) &&
      typeof cell.userEnteredFormat.textFormat.link.uri === 'string' &&
      cell.userEnteredFormat.textFormat.link.uri !== ''
    ) {
      references.push(cell.userEnteredFormat.textFormat.link.uri);
      hasContent = true;
    }
  }

  if (Array.isArray(cell.textFormatRuns)) {
    for (const run of cell.textFormatRuns) {
      if (!isRecord(run) || !isRecord(run.format) || !isRecord(run.format.link)) continue;
      if (typeof run.format.link.uri === 'string' && run.format.link.uri !== '') {
        references.push(run.format.link.uri);
        hasContent = true;
      }
    }
  }

  if (Array.isArray(cell.chipRuns)) {
    for (const run of cell.chipRuns) {
      if (!isRecord(run) || !isRecord(run.chip)) continue;
      if (
        isRecord(run.chip.personProperties) &&
        typeof run.chip.personProperties.email === 'string' &&
        run.chip.personProperties.email !== ''
      ) {
        texts.push(run.chip.personProperties.email);
        hasContent = true;
      }
      if (
        isRecord(run.chip.richLinkProperties) &&
        typeof run.chip.richLinkProperties.uri === 'string' &&
        run.chip.richLinkProperties.uri !== ''
      ) {
        references.push(run.chip.richLinkProperties.uri);
        hasContent = true;
      }
    }
  }

  return hasContent;
}

function validateInitialSheetNames(sheets: readonly string[]): void {
  const seen = new Set<string>();
  for (const name of sheets) {
    assertValidSheetTitle(name);
    const key = name.toLowerCase();
    if (seen.has(key)) {
      throw new Error(`Duplicate sheet tab name: ${name}`);
    }
    seen.add(key);
  }
}

// ---------------------------------------------------------------------------
// The client
// ---------------------------------------------------------------------------

export interface SheetsClientOptions extends GoogleClientOptions {
  /** Separate OAuth token for Drive v3 calls (`create` and `findCreated`); defaults to `token`. */
  readonly driveToken?: () => Promise<string>;
}

export function createSheetsApi(options: SheetsClientOptions): SheetsApi {
  const driveOptions: GoogleClientOptions =
    options.driveToken === undefined ? options : { ...options, token: options.driveToken };
  const spreadsheetUrl = (spreadsheetId: string) => `${SHEETS_BASE}/${encodeURIComponent(spreadsheetId)}`;

  async function readMetadata(spreadsheetId: string): Promise<GoogleSpreadsheetMetadata> {
    const query = new URLSearchParams({ fields: METADATA_FIELDS });
    const payload = await googleJson(options, `${spreadsheetUrl(spreadsheetId)}?${query.toString()}`);
    if (
      !isRecord(payload) ||
      typeof payload.spreadsheetId !== 'string' ||
      !isRecord(payload.properties) ||
      typeof payload.properties.title !== 'string' ||
      !Array.isArray(payload.sheets)
    ) {
      throw unreadable('spreadsheet metadata');
    }
    const locale = typeof payload.properties.locale === 'string' ? payload.properties.locale : undefined;
    const timeZone = typeof payload.properties.timeZone === 'string' ? payload.properties.timeZone : undefined;
    return {
      spreadsheetId: payload.spreadsheetId,
      title: payload.properties.title,
      ...(locale === undefined ? {} : { locale }),
      ...(timeZone === undefined ? {} : { timeZone }),
      sheets: payload.sheets.map((entry, index) => toSheetTab(entry, index)),
    };
  }

  async function batchUpdate(
    spreadsheetId: string,
    requests: readonly SheetsApiRequest[],
  ): Promise<SheetsBatchUpdateResult> {
    if (requests.length > MAX_BATCH_REQUESTS) {
      throw new Error(`Sheets batchUpdate exceeds maximum of ${MAX_BATCH_REQUESTS} requests`);
    }
    if (requests.length === 0) {
      return { spreadsheetId, replies: [] };
    }
    const payload = await googleJson(options, `${spreadsheetUrl(spreadsheetId)}:batchUpdate`, {
      method: 'POST',
      body: { requests },
    });
    if (!isRecord(payload)) {
      throw unreadable('batchUpdate response');
    }
    const resolvedId = typeof payload.spreadsheetId === 'string' ? payload.spreadsheetId : spreadsheetId;
    const replies = Array.isArray(payload.replies) ? payload.replies.filter(isRecord) : [];
    return { spreadsheetId: resolvedId, replies };
  }

  return {
    async create(input) {
      if (!REQUEST_KEY_RE.test(input.requestKey)) {
        throw new Error('Invalid job spreadsheet request key');
      }
      if (input.title.trim() === '' || hasControlCharacters(input.title)) {
        throw new Error('Spreadsheet title must be non-empty without control characters');
      }
      if (input.sheets !== undefined) {
        validateInitialSheetNames(input.sheets);
      }

      const search = new URLSearchParams({
        supportsAllDrives: 'true',
        fields: 'id',
        ignoreDefaultVisibility: 'true',
      });
      const payload = await googleJson(driveOptions, `${DRIVE_FILES}?${search.toString()}`, {
        method: 'POST',
        body: {
          name: input.title,
          mimeType: SPREADSHEET_MIME_TYPE,
          parents: [input.folder],
          writersCanShare: false,
          appProperties: { gws_ea_job_request: input.requestKey },
        },
      });
      if (!isRecord(payload) || typeof payload.id !== 'string') {
        throw new GoogleApiError(502, 'Google Drive returned an unreadable spreadsheet ID');
      }
      const spreadsheetId = payload.id;

      if (input.sheets !== undefined && input.sheets.length > 0) {
        const metadata = await readMetadata(spreadsheetId);
        const firstTab = metadata.sheets[0];
        if (firstTab === undefined) {
          throw unreadable('initial spreadsheet tab');
        }
        const requests: SheetsApiRequest[] = [];
        const firstDesired = input.sheets[0];
        if (firstDesired !== undefined && firstTab.title !== firstDesired) {
          requests.push(buildTabRequests.renameSheet(firstTab.sheetId, firstDesired));
        }
        for (let i = 1; i < input.sheets.length; i += 1) {
          const title = input.sheets[i];
          if (title !== undefined) {
            requests.push(buildTabRequests.addSheet({ title, index: i }));
          }
        }
        if (requests.length > 0) {
          await batchUpdate(spreadsheetId, requests);
        }
      }

      return spreadsheetId;
    },

    async findCreated(requestKey) {
      if (!REQUEST_KEY_RE.test(requestKey)) {
        throw new Error('Invalid job spreadsheet request key');
      }
      const query = new URLSearchParams({
        q: `'me' in owners and mimeType = '${SPREADSHEET_MIME_TYPE}' and appProperties has { key='gws_ea_job_request' and value='${requestKey}' }`,
        fields: 'files(id),nextPageToken,incompleteSearch',
        pageSize: '2',
      });
      const payload = await googleJson(driveOptions, `${DRIVE_FILES}?${query.toString()}`);
      if (!isRecord(payload) || !Array.isArray(payload.files)) {
        throw new GoogleApiError(502, 'Google Drive returned an unreadable spreadsheet search');
      }
      if (payload.incompleteSearch === true || payload.nextPageToken !== undefined || payload.files.length > 1) {
        throw new Error('Google could not uniquely confirm the earlier spreadsheet creation');
      }
      const file = payload.files[0] as unknown;
      if (file === undefined) return undefined;
      if (!isRecord(file) || typeof file.id !== 'string') {
        throw new GoogleApiError(502, 'Google Drive returned an unreadable spreadsheet ID');
      }
      return file.id;
    },

    readMetadata,

    async readValues(spreadsheetId, range, readOptions) {
      assertValidRangeString(range);
      const valueRenderOption = readOptions?.valueRenderOption ?? 'FORMATTED_VALUE';
      const maxRows = Math.min(readOptions?.maxRows ?? MAX_READ_ROWS, MAX_READ_ROWS);
      const maxCells = Math.min(readOptions?.maxCells ?? MAX_READ_CELLS, MAX_READ_CELLS);
      assertPositiveInt(maxRows, 'maxRows');
      assertPositiveInt(maxCells, 'maxCells');

      const query = new URLSearchParams({ valueRenderOption });
      const payload = await googleJson(
        options,
        `${spreadsheetUrl(spreadsheetId)}/values/${encodeURIComponent(range)}?${query.toString()}`,
      );
      if (!isRecord(payload)) {
        throw unreadable('value range');
      }
      const resolvedRange = typeof payload.range === 'string' ? payload.range : range;
      const majorDimension = typeof payload.majorDimension === 'string' ? payload.majorDimension : undefined;
      if (payload.values === undefined) {
        return {
          range: resolvedRange,
          ...(majorDimension === undefined ? {} : { majorDimension }),
          values: [],
          truncated: false,
        };
      }
      if (!Array.isArray(payload.values)) {
        throw unreadable('value range rows');
      }

      const rows: string[][] = [];
      let cellCount = 0;
      let truncated = false;

      for (const rawRow of payload.values) {
        if (!Array.isArray(rawRow)) {
          throw unreadable('value range row');
        }
        if (rows.length >= maxRows || cellCount >= maxCells) {
          truncated = true;
          break;
        }
        const remaining = maxCells - cellCount;
        if (rawRow.length > remaining) {
          rows.push(rawRow.slice(0, remaining).map(toCellText));
          cellCount += remaining;
          truncated = true;
          break;
        }
        rows.push(rawRow.map(toCellText));
        cellCount += rawRow.length;
      }

      return {
        range: resolvedRange,
        ...(majorDimension === undefined ? {} : { majorDimension }),
        values: rows,
        truncated,
      };
    },

    async readAllForPrivacy(spreadsheetId) {
      const query = new URLSearchParams({
        includeGridData: 'true',
        fields: PRIVACY_FIELDS,
      });
      const payload = await googleJson(options, `${spreadsheetUrl(spreadsheetId)}?${query.toString()}`);
      if (
        !isRecord(payload) ||
        typeof payload.spreadsheetId !== 'string' ||
        !isRecord(payload.properties) ||
        typeof payload.properties.title !== 'string' ||
        !Array.isArray(payload.sheets)
      ) {
        throw unreadable('spreadsheet privacy snapshot');
      }

      const texts: string[] = [];
      const references: string[] = [];
      const sheetTitles: string[] = [];
      const formulas = new Set<string>();
      const formulaLocations: SpreadsheetFormulaEntry[] = [];
      if (payload.properties.title !== '') {
        texts.push(payload.properties.title);
      }
      if (Array.isArray(payload.namedRanges)) {
        for (const named of payload.namedRanges) {
          if (isRecord(named) && typeof named.name === 'string' && named.name !== '') {
            texts.push(named.name);
          }
        }
      }

      let nonEmptyCells = 0;
      for (const sheet of payload.sheets) {
        if (!isRecord(sheet)) continue;
        const props = isRecord(sheet.properties) ? sheet.properties : undefined;
        const sheetTitle = typeof props?.title === 'string' ? props.title : 'Sheet';
        if (typeof props?.title === 'string') {
          sheetTitles.push(props.title);
          if (props.title !== '') texts.push(props.title);
        }
        collectSheetMetadataTextsForPrivacy(sheet, texts);
        collectConditionalFormatsForPrivacy(sheet.conditionalFormats, sheetTitle, texts, formulas, formulaLocations);
        if (!Array.isArray(sheet.data)) continue;
        for (const grid of sheet.data) {
          if (!isRecord(grid) || !Array.isArray(grid.rowData)) continue;
          const startRow = typeof grid.startRow === 'number' && Number.isInteger(grid.startRow) ? grid.startRow : 0;
          const startCol =
            typeof grid.startColumn === 'number' && Number.isInteger(grid.startColumn) ? grid.startColumn : 0;
          for (let r = 0; r < grid.rowData.length; r += 1) {
            const row = grid.rowData[r];
            if (!isRecord(row) || !Array.isArray(row.values)) continue;
            for (let c = 0; c < row.values.length; c += 1) {
              const cell = row.values[c];
              const location = `${sheetTitle}!${columnIndexToLetters(startCol + c)}${startRow + r + 1}`;
              if (collectCellForPrivacy(cell, location, texts, references, formulas, formulaLocations)) {
                nonEmptyCells += 1;
                if (nonEmptyCells > MAX_PRIVACY_CELLS) {
                  throw new GoogleApiError(502, 'Google Sheets returned a spreadsheet too large to scan for privacy');
                }
              }
            }
          }
        }
      }

      return {
        spreadsheetId: payload.spreadsheetId,
        title: payload.properties.title,
        sheetTitles,
        texts,
        references,
        formulas: [...formulas],
        formulaLocations,
      };
    },

    async writeValues(spreadsheetId, range, values, writeOptions) {
      assertValidRangeString(range);
      const mode = writeOptions?.mode ?? 'update';
      const valueInputOption = writeOptions?.valueInputOption ?? 'USER_ENTERED';

      validateSheetRows(values, { valueInputOption });

      const body = {
        range,
        majorDimension: 'ROWS',
        values: values.map((row) => [...row]),
      };

      if (mode === 'append') {
        const query = new URLSearchParams({
          valueInputOption,
          insertDataOption: 'INSERT_ROWS',
        });
        const payload = await googleJson(
          options,
          `${spreadsheetUrl(spreadsheetId)}/values/${encodeURIComponent(range)}:append?${query.toString()}`,
          { method: 'POST', body },
        );
        if (!isRecord(payload) || !isRecord(payload.updates)) {
          throw unreadable('append values response');
        }
        return toWriteResult(payload.updates, range);
      }

      const query = new URLSearchParams({ valueInputOption });
      const payload = await googleJson(
        options,
        `${spreadsheetUrl(spreadsheetId)}/values/${encodeURIComponent(range)}?${query.toString()}`,
        { method: 'PUT', body },
      );
      if (!isRecord(payload)) {
        throw unreadable('update values response');
      }
      return toWriteResult(payload, range);
    },

    batchUpdate,
  };
}
