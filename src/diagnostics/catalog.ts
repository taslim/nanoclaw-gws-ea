import fs from 'node:fs';
import path from 'node:path';

/** Written by `scripts/diagnostics-catalog.ts` as part of the build, so it always describes the code beside it. */
export const CATALOG_FILE = path.join('dist', 'diagnostics-catalog.json');

/**
 * The values a diagnostics record may show, all taken from source. Anything else could be something a person wrote,
 * so it is recorded as unlisted.
 */
export interface DiagnosticsCatalog {
  readonly texts: ReadonlySet<string>;
  readonly codes: ReadonlySet<string>;
  readonly errorClasses: ReadonlySet<string>;
  readonly tools: ReadonlySet<string>;
}

const LISTS = ['texts', 'codes', 'errorClasses', 'tools'] as const;

export const EMPTY_CATALOG: DiagnosticsCatalog = {
  texts: new Set(),
  codes: new Set(),
  errorClasses: new Set(),
  tools: new Set(),
};

function parseCatalog(source: string): DiagnosticsCatalog | undefined {
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
  if (typeof value !== 'object' || value === null) return undefined;
  const lists = value as Record<string, unknown>;
  const set = (key: (typeof LISTS)[number]): ReadonlySet<string> | undefined => {
    const list = lists[key];
    return Array.isArray(list) && list.every((item) => typeof item === 'string') ? new Set(list) : undefined;
  };
  const [texts, codes, errorClasses, tools] = LISTS.map(set);
  return texts && codes && errorClasses && tools ? { texts, codes, errorClasses, tools } : undefined;
}

/** Undefined when the release at `root` has no readable catalog. */
export function readCatalog(root: string): DiagnosticsCatalog | undefined {
  try {
    return parseCatalog(fs.readFileSync(path.join(root, CATALOG_FILE), 'utf8'));
  } catch (error) {
    if (error instanceof Error && 'code' in error) return undefined;
    throw error;
  }
}

/** Entries outlive the release that wrote them, so a reader accepts what any release still on disk could have said. */
export function mergeCatalogs(catalogs: readonly DiagnosticsCatalog[]): DiagnosticsCatalog {
  const merge = (key: (typeof LISTS)[number]): ReadonlySet<string> =>
    new Set(catalogs.flatMap((catalog) => [...catalog[key]]));
  return { texts: merge('texts'), codes: merge('codes'), errorClasses: merge('errorClasses'), tools: merge('tools') };
}
