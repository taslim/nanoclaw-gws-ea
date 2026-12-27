/**
 * Defense-in-depth cell value and formula validator for host-mediated Google
 * Sheets writes and privacy inspection.
 *
 * Security boundaries:
 * - Rejects non-finite numbers (`NaN`, `Infinity`, `-Infinity`), oversized
 *   cells/batches, forbidden control characters (C0 except tab/LF/CR, DEL, C1),
 *   and lone UTF-16 surrogates under both `USER_ENTERED` and `RAW`.
 * - Under `USER_ENTERED`, scans formulas (starting with `=` after optional
 *   leading whitespace, or `+`/`-`/`@` expressions that Google Sheets may
 *   evaluate as formulas) with a real lexer that skips double-quoted string
 *   literals (`""` escaping) and single-quoted sheet names (`'Sheet'!`), while
 *   still catching nested calls, array literals, whitespace/comments between an
 *   identifier and `(`, case-insensitivity, and `_xlfn.`/`_xlws.` prefixes.
 * - Enforces an explicit positive allowlist (`ALLOWED_SHEET_FUNCTIONS`) of safe
 *   local Google Sheets calculation, aggregation, logic, lookup, text, date,
 *   array, and financial functions (deliberately excluding `INDIRECT`,
 *   `IMPORT*`, `IMAGE`, `WEBSERVICE`, `GOOGLEFINANCE`, and any custom Named
 *   Function that could wrap an exfiltration primitive).
 * - Allows `HYPERLINK(url, [label])` only when the first argument is a static
 *   double-quoted string literal that parses as an absolute `http:` or `https:`
 *   URL without embedded credentials, and returns every normalized URL in
 *   `links` so host privacy and link checks scan them.
 */

export const MAX_SHEET_CELL_CHARS = 50_000;
export const MAX_SHEET_WRITE_ROWS = 5_000;
export const MAX_SHEET_WRITE_COLS = 100;
export const MAX_SHEET_WRITE_CELLS = 25_000;

/**
 * Positive allowlist of safe local Google Sheets functions. Any function name
 * outside this set (including `IMPORTRANGE`, `IMPORTDATA`, `IMAGE`, `INDIRECT`,
 * `GOOGLEFINANCE`, and user-defined Named Functions) is rejected.
 */
export const ALLOWED_SHEET_FUNCTIONS: ReadonlySet<string> = new Set([
  // Aggregation, math, and statistics
  'SUM',
  'SUMIF',
  'SUMIFS',
  'SUMPRODUCT',
  'AVERAGE',
  'AVERAGEIF',
  'AVERAGEIFS',
  'COUNT',
  'COUNTA',
  'COUNTBLANK',
  'COUNTIF',
  'COUNTIFS',
  'MIN',
  'MINIFS',
  'MAX',
  'MAXIFS',
  'MEDIAN',
  'MODE',
  'STDEV',
  'STDEVP',
  'VAR',
  'VARP',
  'PERCENTILE',
  'QUARTILE',
  'RANK',
  'LARGE',
  'SMALL',
  'ROUND',
  'ROUNDUP',
  'ROUNDDOWN',
  'MROUND',
  'FLOOR',
  'CEILING',
  'INT',
  'TRUNC',
  'ABS',
  'SIGN',
  'MOD',
  'SQRT',
  'POWER',
  'EXP',
  'LN',
  'LOG',
  'LOG10',
  'PRODUCT',
  'QUOTIENT',
  'PI',
  // Logic and type inspection
  'IF',
  'IFS',
  'IFERROR',
  'IFNA',
  'SWITCH',
  'CHOOSE',
  'AND',
  'OR',
  'NOT',
  'XOR',
  'TRUE',
  'FALSE',
  'ISBLANK',
  'ISERR',
  'ISERROR',
  'ISNA',
  'ISNUMBER',
  'ISTEXT',
  'ISLOGICAL',
  'ISFORMULA',
  'N',
  'T',
  // Local lookup and reference (INDIRECT intentionally excluded)
  'VLOOKUP',
  'HLOOKUP',
  'XLOOKUP',
  'XMATCH',
  'INDEX',
  'MATCH',
  'OFFSET',
  'LOOKUP',
  'ROW',
  'COLUMN',
  'ROWS',
  'COLUMNS',
  // Text processing
  'CONCAT',
  'CONCATENATE',
  'TEXTJOIN',
  'JOIN',
  'SPLIT',
  'LEFT',
  'RIGHT',
  'MID',
  'LEN',
  'TRIM',
  'CLEAN',
  'LOWER',
  'UPPER',
  'PROPER',
  'SUBSTITUTE',
  'REPLACE',
  'FIND',
  'SEARCH',
  'EXACT',
  'REPT',
  'TEXT',
  'VALUE',
  'TO_TEXT',
  'FIXED',
  'CHAR',
  'CODE',
  'REGEXMATCH',
  'REGEXEXTRACT',
  'REGEXREPLACE',
  // Date and time
  'DATE',
  'DATEVALUE',
  'TIME',
  'TIMEVALUE',
  'YEAR',
  'MONTH',
  'DAY',
  'HOUR',
  'MINUTE',
  'SECOND',
  'TODAY',
  'NOW',
  'WEEKDAY',
  'WEEKNUM',
  'ISOWEEKNUM',
  'WORKDAY',
  'WORKDAY.INTL',
  'NETWORKDAYS',
  'NETWORKDAYS.INTL',
  'EDATE',
  'EOMONTH',
  'DATEDIF',
  'DAYS',
  'DAYS360',
  'YEARFRAC',
  // Common local statistical, math, lookup, and query functions
  'QUERY',
  'SEQUENCE',
  'SUBTOTAL',
  'COUNTUNIQUE',
  'COUNTUNIQUEIFS',
  'STDEV.S',
  'STDEV.P',
  'VAR.S',
  'VAR.P',
  'PERCENTILE.INC',
  'PERCENTILE.EXC',
  'QUARTILE.INC',
  'QUARTILE.EXC',
  'RANK.EQ',
  'RANK.AVG',
  'MODE.SNGL',
  'MODE.MULT',
  'CEILING.MATH',
  'FLOOR.MATH',
  'AGGREGATE',
  'SUMSQ',
  'AVEDEV',
  'GEOMEAN',
  'HARMEAN',
  'SLOPE',
  'INTERCEPT',
  'CORREL',
  'FORECAST',
  'TREND',
  'GROWTH',
  'ACOS',
  'ASIN',
  'ATAN',
  'ATAN2',
  'COS',
  'SIN',
  'TAN',
  'DEGREES',
  'RADIANS',
  'FACT',
  'COMBIN',
  'PERMUT',
  'GCD',
  'LCM',
  'EVEN',
  'ODD',
  'ROMAN',
  'ARABIC',
  'BASE',
  'DECIMAL',
  'HEX2DEC',
  'DEC2HEX',
  'BIN2DEC',
  'DEC2BIN',
  'DOLLAR',
  'UNICODE',
  'UNICHAR',
  'ISODD',
  'ISEVEN',
  'ISNONTEXT',
  'ISREF',
  'TYPE',
  'ERROR.TYPE',
  'XIRR',
  'XNPV',
  'MIRR',
  'SLN',
  'SYD',
  'DB',
  'DDB',
  'IPMT',
  'PPMT',
  'CUMIPMT',
  'CUMPRINC',
  'EFFECT',
  'NOMINAL',
  'SPARKLINE',
  // Array and lambda transforms
  'UNIQUE',
  'SORT',
  'SORTN',
  'FILTER',
  'TRANSPOSE',
  'ARRAYFORMULA',
  'FLATTEN',
  'TOCOL',
  'TOROW',
  'VSTACK',
  'HSTACK',
  'WRAPROWS',
  'WRAPCOLS',
  'CHOOSECOLS',
  'CHOOSEROWS',
  'TAKE',
  'DROP',
  'LET',
  'LAMBDA',
  'MAP',
  'REDUCE',
  'SCAN',
  'BYROW',
  'BYCOL',
  'MAKEARRAY',
  // Financial
  'PMT',
  'FV',
  'PV',
  'NPV',
  'IRR',
  'RATE',
  'NPER',
  // Static HTTP(S) links (validated strictly below)
  'HYPERLINK',
]);

/** Higher-order functions whose final argument must be an explicit inline `LAMBDA(...)` call. */
const LAMBDA_CALLBACK_FUNCTIONS: ReadonlySet<string> = new Set([
  'MAP',
  'REDUCE',
  'SCAN',
  'BYROW',
  'BYCOL',
  'MAKEARRAY',
]);

export type SheetCellInput = string | number | boolean | null;
export type SheetValueInputOption = 'USER_ENTERED' | 'RAW';

export interface ValidateSheetCellOptions {
  readonly valueInputOption?: SheetValueInputOption;
}

export interface ValidatedSheetValues {
  readonly links: readonly string[];
}

export class SheetsFormulaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SheetsFormulaError';
  }
}

function hasForbiddenCellChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (
      (code <= 0x001f && code !== 0x0009 && code !== 0x000a && code !== 0x000d) ||
      (code >= 0x007f && code <= 0x009f)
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

function hasAnyControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x001f || (code >= 0x007f && code <= 0x009f)) {
      return true;
    }
  }
  return false;
}

function normalizeSafeHttpUrl(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed === '' || hasAnyControlChar(trimmed) || hasForbiddenCellChar(trimmed)) return undefined;
  const parsed = URL.parse(trimmed);
  if (parsed === null) return undefined;
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
  if (parsed.username !== '' || parsed.password !== '') return undefined;
  if (hasAnyControlChar(parsed.href) || hasForbiddenCellChar(parsed.href)) return undefined;
  return parsed.href;
}

type FormulaToken =
  | { readonly kind: 'ident'; readonly value: string }
  | { readonly kind: 'string'; readonly value: string; readonly closed: boolean }
  | { readonly kind: 'sheet'; readonly value: string }
  | { readonly kind: 'lparen' }
  | { readonly kind: 'rparen' }
  | { readonly kind: 'sep' }
  | { readonly kind: 'other'; readonly value: string };

function isWhitespaceChar(ch: string): boolean {
  return /^\s$/u.test(ch);
}

function isIdentStartChar(ch: string): boolean {
  return /^[\p{L}\p{M}_]$/u.test(ch);
}

function isIdentPartChar(ch: string): boolean {
  return /^[\p{L}\p{M}\p{N}_.]$/u.test(ch);
}

function readCodePoint(source: string, index: number): { readonly ch: string; readonly width: number } {
  const cp = source.codePointAt(index);
  if (cp === undefined) return { ch: '', width: 0 };
  const width = cp > 0xffff ? 2 : 1;
  return { ch: source.slice(index, index + width), width };
}

/**
 * Attempts to read a single-quoted sheet name (`'My Sheet'!` with `''` escapes)
 * starting at `start`. Only succeeds when a closing `'` is immediately followed
 * by `!`, so an ordinary apostrophe in prose cannot swallow a formula call.
 */
function tryReadSheetName(source: string, start: number): { readonly end: number; readonly value: string } | undefined {
  let i = start + 1;
  let value = '';
  while (i < source.length) {
    const ch = source[i];
    if (ch === "'") {
      if (source[i + 1] === "'") {
        value += "'";
        i += 2;
        continue;
      }
      if (source[i + 1] === '!') {
        return { end: i + 1, value };
      }
      return undefined;
    }
    value += ch;
    i += 1;
  }
  return undefined;
}

function tokenizeFormula(source: string): FormulaToken[] {
  const tokens: FormulaToken[] = [];
  let i = 0;

  while (i < source.length) {
    const ch = source[i] ?? '';
    const code = source.charCodeAt(i);
    if (isWhitespaceChar(ch)) {
      i += 1;
      continue;
    }

    // Block comment `/* ... */` (defensive handling if present between identifier and `(`).
    if (code === 0x2f && source.charCodeAt(i + 1) === 0x2a) {
      const close = source.indexOf('*/', i + 2);
      if (close === -1) {
        tokens.push({ kind: 'other', value: '/*' });
        i += 2;
      } else {
        i = close + 2;
      }
      continue;
    }

    // Double-quoted string literal with `""` escaping.
    if (code === 0x22) {
      i += 1;
      let value = '';
      let closed = false;
      while (i < source.length) {
        if (source.charCodeAt(i) === 0x22) {
          if (source.charCodeAt(i + 1) === 0x22) {
            value += '"';
            i += 2;
            continue;
          }
          closed = true;
          i += 1;
          break;
        }
        value += source[i];
        i += 1;
      }
      tokens.push({ kind: 'string', value, closed });
      continue;
    }

    // Single-quoted sheet name `'Sheet Name'!`.
    if (code === 0x27) {
      const sheet = tryReadSheetName(source, i);
      if (sheet !== undefined) {
        tokens.push({ kind: 'sheet', value: sheet.value });
        i = sheet.end;
        continue;
      }
      tokens.push({ kind: 'other', value: "'" });
      i += 1;
      continue;
    }

    const first = readCodePoint(source, i);
    if (isIdentStartChar(first.ch)) {
      const start = i;
      i += first.width;
      while (i < source.length) {
        const part = readCodePoint(source, i);
        if (!isIdentPartChar(part.ch)) break;
        i += part.width;
      }
      tokens.push({ kind: 'ident', value: source.slice(start, i) });
      continue;
    }

    if (code === 0x28) {
      tokens.push({ kind: 'lparen' });
      i += 1;
      continue;
    }

    if (code === 0x29) {
      tokens.push({ kind: 'rparen' });
      i += 1;
      continue;
    }

    if (code === 0x2c || code === 0x3b) {
      tokens.push({ kind: 'sep' });
      i += 1;
      continue;
    }

    tokens.push({ kind: 'other', value: source[i] ?? '' });
    i += 1;
  }

  return tokens;
}

function canonicalFunctionName(identifier: string): string {
  let name = identifier.toUpperCase();
  while (name.startsWith('_XLFN.') || name.startsWith('_XLWS.')) {
    name = name.slice(6);
  }
  return name;
}

function hasMatchingCloseParen(tokens: readonly FormulaToken[], openIndex: number): boolean {
  let depth = 0;
  for (let i = openIndex; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token?.kind === 'lparen') depth += 1;
    else if (token?.kind === 'rparen') {
      depth -= 1;
      if (depth === 0) return true;
    }
  }
  return false;
}

function extractCallArguments(
  tokens: readonly FormulaToken[],
  openIndex: number,
): readonly (readonly FormulaToken[])[] | undefined {
  const args: FormulaToken[][] = [[]];
  let depth = 0;
  for (let i = openIndex; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token.kind === 'lparen') {
      if (depth > 0) args[args.length - 1]!.push(token);
      depth += 1;
    } else if (token.kind === 'rparen') {
      depth -= 1;
      if (depth === 0) return args;
      args[args.length - 1]!.push(token);
    } else if (token.kind === 'sep' && depth === 1) {
      args.push([]);
    } else {
      args[args.length - 1]!.push(token);
    }
  }
  return undefined;
}

function isDirectLambdaCall(arg: readonly FormulaToken[]): boolean {
  if (arg.length < 3) return false;
  const first = arg[0];
  const second = arg[1];
  if (first?.kind !== 'ident' || canonicalFunctionName(first.value) !== 'LAMBDA' || second?.kind !== 'lparen') {
    return false;
  }
  let depth = 0;
  for (let i = 1; i < arg.length; i += 1) {
    const token = arg[i];
    if (token?.kind === 'lparen') depth += 1;
    else if (token?.kind === 'rparen') {
      depth -= 1;
      if (depth === 0) return i === arg.length - 1;
    }
  }
  return false;
}

function validateFormulaTokens(tokens: readonly FormulaToken[], explicitEquals: boolean, links: Set<string>): void {
  for (let i = 0; i < tokens.length; i += 1) {
    const current = tokens[i];
    const next = tokens[i + 1];
    if (current?.kind !== 'ident' || next?.kind !== 'lparen') continue;

    // For non-`=` strings (e.g. bullet prose like `- Buy milk (organic)`), two
    // adjacent bare words have no operator and cannot invoke a Sheets function.
    // Explicit `=` formulas always check every identifier call unconditionally.
    const prev = i > 0 ? tokens[i - 1] : undefined;
    if (!explicitEquals && prev?.kind === 'ident') continue;

    const fnName = canonicalFunctionName(current.value);
    if (!ALLOWED_SHEET_FUNCTIONS.has(fnName)) {
      throw new SheetsFormulaError(
        `Sheets formula function ${fnName} is blocked: only allowlisted local functions are permitted.`,
      );
    }

    if (LAMBDA_CALLBACK_FUNCTIONS.has(fnName)) {
      const args = extractCallArguments(tokens, i + 1);
      if (args === undefined || args.length === 0) {
        throw new SheetsFormulaError(`${fnName} call is missing a closing parenthesis or LAMBDA callback.`);
      }
      const lastArg = args[args.length - 1]!;
      if (!isDirectLambdaCall(lastArg)) {
        throw new SheetsFormulaError(
          `${fnName} requires an explicit inline LAMBDA(...) as its final argument; bare function or named-function references are not allowed.`,
        );
      }
    }

    if (fnName === 'HYPERLINK') {
      const urlToken = tokens[i + 2];
      const afterUrl = tokens[i + 3];
      if (urlToken?.kind !== 'string' || !urlToken.closed) {
        throw new SheetsFormulaError('HYPERLINK requires a static double-quoted string literal as its first argument.');
      }
      if (afterUrl?.kind !== 'sep' && afterUrl?.kind !== 'rparen') {
        throw new SheetsFormulaError(
          'HYPERLINK first argument must be a static URL literal with no dynamic concatenation or expressions.',
        );
      }
      if (!hasMatchingCloseParen(tokens, i + 1)) {
        throw new SheetsFormulaError('HYPERLINK call is missing a closing parenthesis.');
      }
      const normalized = normalizeSafeHttpUrl(urlToken.value);
      if (normalized === undefined) {
        throw new SheetsFormulaError(
          'HYPERLINK URL must be an absolute http:// or https:// URL without embedded credentials.',
        );
      }
      links.add(normalized);
    }
  }
}

function isPotentialFormula(trimmedStart: string): boolean {
  if (trimmedStart === '') return false;
  const first = trimmedStart[0];
  return first === '=' || first === '+' || first === '-' || first === '@';
}

export function validateSheetCellValue(
  value: SheetCellInput,
  options?: ValidateSheetCellOptions,
): ValidatedSheetValues {
  if (value === null || typeof value === 'boolean') {
    return { links: [] };
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new SheetsFormulaError('Sheet cell number must be finite.');
    }
    return { links: [] };
  }
  if (typeof value !== 'string') {
    throw new SheetsFormulaError('Unsupported sheet cell value type.');
  }
  if (value.length > MAX_SHEET_CELL_CHARS) {
    throw new SheetsFormulaError(`Sheet cell exceeds maximum length of ${MAX_SHEET_CELL_CHARS} characters.`);
  }
  if (hasForbiddenCellChar(value)) {
    throw new SheetsFormulaError('Sheet cell contains unsupported control characters or lone surrogates.');
  }

  const mode = options?.valueInputOption ?? 'USER_ENTERED';
  if (mode === 'RAW') {
    return { links: [] };
  }

  const trimmedStart = value.trimStart();
  if (!isPotentialFormula(trimmedStart)) {
    return { links: [] };
  }

  const links = new Set<string>();
  const explicitEquals = trimmedStart[0] === '=';
  const body = trimmedStart.slice(1);
  const tokens = tokenizeFormula(body);
  validateFormulaTokens(tokens, explicitEquals, links);
  return { links: [...links] };
}

export function validateSheetRows(
  rows: readonly (readonly SheetCellInput[])[],
  options?: ValidateSheetCellOptions,
): ValidatedSheetValues {
  if (rows.length > MAX_SHEET_WRITE_ROWS) {
    throw new SheetsFormulaError(`Sheet write exceeds maximum of ${MAX_SHEET_WRITE_ROWS} rows.`);
  }

  const links = new Set<string>();
  let totalCells = 0;

  for (const row of rows) {
    if (row.length > MAX_SHEET_WRITE_COLS) {
      throw new SheetsFormulaError(`Sheet write row exceeds maximum of ${MAX_SHEET_WRITE_COLS} columns.`);
    }
    totalCells += row.length;
    if (totalCells > MAX_SHEET_WRITE_CELLS) {
      throw new SheetsFormulaError(`Sheet write exceeds maximum of ${MAX_SHEET_WRITE_CELLS} cells.`);
    }
    for (const cell of row) {
      const checked = validateSheetCellValue(cell, options);
      for (const link of checked.links) {
        links.add(link);
      }
    }
  }

  return { links: [...links] };
}
