import { randomUUID } from 'node:crypto';
import { isRecord } from '../../gws-ea/validation.js';
import { GoogleApiError, googleJson, type GoogleClientOptions } from '../gws-ea-inbox/gmail-api.js';
import type { DocsApiRequest } from './docs-markdown.js';

export const DOCUMENT_MIME_TYPE = 'application/vnd.google-apps.document';

export interface GoogleDocumentTab {
  readonly id: string;
  readonly title: string;
  readonly index: number;
  readonly parentTabId?: string;
  readonly childTabIds: readonly string[];
  /** Plain body text of this tab (paragraphs, tables, lists), used for reads and exact-text edit simulation. */
  readonly text: string;
  /** Plain text of non-body segments of this tab (headers, footers, footnotes). */
  readonly nonBodyText: string;
  /** Non-text strings inside this tab's body (link URLs, image alt text, etc.). */
  readonly bodyReferences: readonly string[];
  /** Non-text strings outside this tab's body (header/footer/footnote links, non-title tab metadata). */
  readonly nonBodyReferences: readonly string[];
  /** End index of this tab's body segment, or undefined when Google omitted structural offsets. */
  readonly bodyEndIndex: number | undefined;
  /** Whether the tab body's final structural element is a writable paragraph. */
  readonly endsWithParagraph: boolean;
  /** Whether that final paragraph contains only the mandatory trailing newline. */
  readonly trailingParagraphEmpty: boolean;
}

export interface GoogleDocument {
  readonly id: string;
  readonly title: string;
  readonly text: string;
  readonly tabs: readonly GoogleDocumentTab[];
  readonly revision: string | undefined;
  /** All non-body strings across the document (links, headers, footers, footnotes, tab titles, alt text). */
  readonly references: readonly string[];
}

export interface DocsReadOptions {
  /** Request `suggestionsViewMode=SUGGESTIONS_INLINE` so returned UTF-16 body offsets match Docs API writes. */
  readonly suggestionsInline?: boolean;
}

export interface DocsBatchUpdateResult {
  readonly revisionId?: string;
  readonly replies: readonly Record<string, unknown>[];
}

export interface DocsApi {
  read(file: string, options?: DocsReadOptions): Promise<GoogleDocument>;
  create(input: {
    readonly title: string;
    readonly text: string;
    readonly format?: 'plain' | 'html';
    readonly folder: string;
    readonly requestKey: string;
  }): Promise<string>;
  /** Recover a create already attempted; an absent match is not authority to create another. */
  findCreated(requestKey: string): Promise<string | undefined>;
  replace(file: string, find: string, replace: string, revision: string, tabId?: string): Promise<void>;
  batchUpdate(file: string, requests: readonly DocsApiRequest[], revision: string): Promise<DocsBatchUpdateResult>;
}

function readContent(value: unknown, text: string[], references: string[]): void {
  if (Array.isArray(value)) {
    for (const entry of value) readContent(entry, text, references);
  } else if (isRecord(value)) {
    for (const [key, entry] of Object.entries(value)) {
      if (key === 'textRun' && isRecord(entry)) {
        if (typeof entry.content === 'string') text.push(entry.content);
        for (const [name, field] of Object.entries(entry)) if (name !== 'content') readContent(field, [], references);
      } else if (typeof entry === 'string') {
        references.push(entry);
      } else readContent(entry, text, references);
    }
  }
}

function inspectTabBody(body: unknown): {
  readonly text: string;
  readonly bodyEndIndex: number | undefined;
  readonly endsWithParagraph: boolean;
  readonly trailingParagraphEmpty: boolean;
  readonly references: readonly string[];
} {
  const text: string[] = [];
  const references: string[] = [];
  readContent(body, text, references);
  const content = isRecord(body) && Array.isArray(body.content) ? body.content : [];
  const last = content.at(-1);
  if (!isRecord(last)) {
    return {
      text: text.join(''),
      bodyEndIndex: undefined,
      endsWithParagraph: false,
      trailingParagraphEmpty: false,
      references,
    };
  }
  const endIndex = typeof last.endIndex === 'number' && Number.isInteger(last.endIndex) ? last.endIndex : undefined;
  const startIndex =
    typeof last.startIndex === 'number' && Number.isInteger(last.startIndex) ? last.startIndex : undefined;
  const endsWithParagraph = isRecord(last.paragraph);
  let trailingParagraphEmpty = false;
  if (endsWithParagraph) {
    if (startIndex !== undefined && endIndex !== undefined) {
      trailingParagraphEmpty = startIndex === endIndex - 1;
    } else {
      const paragraphText: string[] = [];
      readContent(last.paragraph, paragraphText, []);
      trailingParagraphEmpty = paragraphText.join('') === '\n';
    }
  }
  return {
    text: text.join(''),
    bodyEndIndex: endIndex,
    endsWithParagraph,
    trailingParagraphEmpty,
    references,
  };
}

function parseTabs(
  entries: readonly unknown[],
  parentTabId: string | undefined,
  allText: string[],
  allReferences: string[],
  tabs: GoogleDocumentTab[],
): string[] {
  const siblingIds: string[] = [];
  for (const [position, entry] of entries.entries()) {
    if (!isRecord(entry)) continue;
    const props = isRecord(entry.tabProperties) ? entry.tabProperties : undefined;
    const id = typeof props?.tabId === 'string' ? props.tabId : '';
    const title = typeof props?.title === 'string' ? props.title : '';
    const index = typeof props?.index === 'number' && Number.isInteger(props.index) ? props.index : position;
    const resolvedParent = typeof props?.parentTabId === 'string' ? props.parentTabId : parentTabId;

    const tabNonBodyRefs: string[] = [];
    if (props) {
      readContent(props, [], allReferences);
      for (const [key, field] of Object.entries(props)) {
        if (key === 'title' || key === 'tabId' || key === 'parentTabId') continue;
        if (typeof field === 'string') tabNonBodyRefs.push(field);
        else readContent(field, [], tabNonBodyRefs);
      }
    }

    const tabBodyTextParts: string[] = [];
    const tabNonBodyTextParts: string[] = [];
    const tabBodyRefs: string[] = [];
    let bodyEndIndex: number | undefined;
    let endsWithParagraph = false;
    let trailingParagraphEmpty = false;

    const documentTab = isRecord(entry.documentTab) ? entry.documentTab : undefined;
    if (documentTab) {
      const inspected = inspectTabBody(documentTab.body);
      tabBodyTextParts.push(inspected.text);
      tabBodyRefs.push(...inspected.references);
      allText.push(inspected.text);
      allReferences.push(...inspected.references);
      bodyEndIndex = inspected.bodyEndIndex;
      endsWithParagraph = inspected.endsWithParagraph;
      trailingParagraphEmpty = inspected.trailingParagraphEmpty;
      for (const [key, field] of Object.entries(documentTab)) {
        if (key === 'body') continue;
        const segmentText: string[] = [];
        const segmentRefs: string[] = [];
        readContent(field, segmentText, segmentRefs);
        tabNonBodyTextParts.push(...segmentText);
        tabNonBodyRefs.push(...segmentRefs);
        allText.push(...segmentText);
        allReferences.push(...segmentRefs);
      }
    }

    const tabRecordIndex = tabs.length;
    tabs.push({
      id,
      title,
      index,
      ...(resolvedParent !== undefined && resolvedParent !== '' ? { parentTabId: resolvedParent } : {}),
      childTabIds: [],
      text: tabBodyTextParts.join(''),
      nonBodyText: tabNonBodyTextParts.join(''),
      bodyReferences: tabBodyRefs,
      nonBodyReferences: tabNonBodyRefs,
      bodyEndIndex,
      endsWithParagraph,
      trailingParagraphEmpty,
    });
    if (id !== '') siblingIds.push(id);

    const children = Array.isArray(entry.childTabs)
      ? parseTabs(entry.childTabs, id || resolvedParent, allText, allReferences, tabs)
      : [];
    if (children.length > 0) {
      const current = tabs[tabRecordIndex];
      if (current) {
        tabs[tabRecordIndex] = { ...current, childTabIds: children };
      }
    }
  }
  return siblingIds;
}

export function createDocsApi(options: GoogleClientOptions): DocsApi {
  const url = (file: string) => `https://docs.googleapis.com/v1/documents/${encodeURIComponent(file)}`;
  return {
    async read(file, readOptions) {
      const params = new URLSearchParams({ includeTabsContent: 'true' });
      if (readOptions?.suggestionsInline) {
        params.set('suggestionsViewMode', 'SUGGESTIONS_INLINE');
      }
      const payload = await googleJson(options, `${url(file)}?${params.toString()}`);
      if (
        !isRecord(payload) ||
        typeof payload.documentId !== 'string' ||
        typeof payload.title !== 'string' ||
        !Array.isArray(payload.tabs)
      )
        throw new GoogleApiError(502, 'Google Docs returned an unreadable document');
      const text: string[] = [];
      const references: string[] = [];
      const tabs: GoogleDocumentTab[] = [];
      parseTabs(payload.tabs, undefined, text, references, tabs);
      return {
        id: payload.documentId,
        title: payload.title,
        text: text.join(''),
        tabs,
        references,
        revision: typeof payload.revisionId === 'string' ? payload.revisionId : undefined,
      };
    },
    async create(input) {
      const boundary = `nc_${randomUUID()}`;
      const metadata = {
        name: input.title,
        mimeType: DOCUMENT_MIME_TYPE,
        parents: [input.folder],
        writersCanShare: false,
        appProperties: { nc_job_doc: input.requestKey },
      };
      const mediaType = input.format === 'html' ? 'text/html' : 'text/plain';
      const data = Buffer.from(
        `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Type: ${mediaType}; charset=UTF-8\r\n\r\n${input.text}\r\n--${boundary}--\r\n`,
      );
      const payload = await googleJson(
        options,
        'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id&ignoreDefaultVisibility=true',
        {
          method: 'POST',
          content: { type: `multipart/related; boundary=${boundary}`, data },
        },
      );
      if (!isRecord(payload) || typeof payload.id !== 'string')
        throw new GoogleApiError(502, 'Google Drive returned an unreadable document ID');
      return payload.id;
    },
    async findCreated(requestKey) {
      if (!/^[a-f0-9]{64}$/u.test(requestKey)) throw new Error('Invalid job document request key');
      const query = new URLSearchParams({
        q: `'me' in owners and mimeType = '${DOCUMENT_MIME_TYPE}' and appProperties has { key='nc_job_doc' and value='${requestKey}' }`,
        fields: 'files(id),nextPageToken,incompleteSearch',
        pageSize: '2',
      });
      const payload = await googleJson(options, `https://www.googleapis.com/drive/v3/files?${query.toString()}`);
      if (!isRecord(payload) || !Array.isArray(payload.files))
        throw new GoogleApiError(502, 'Google Drive returned an unreadable document search');
      if (payload.incompleteSearch === true || payload.nextPageToken !== undefined || payload.files.length > 1)
        throw new Error('Google could not uniquely confirm the earlier document creation');
      const file = payload.files[0] as unknown;
      if (file === undefined) return undefined;
      if (!isRecord(file) || typeof file.id !== 'string')
        throw new GoogleApiError(502, 'Google Drive returned an unreadable document ID');
      return file.id;
    },
    async replace(file, find, replace, revision, tabId) {
      await googleJson(options, `${url(file)}:batchUpdate`, {
        method: 'POST',
        body: {
          writeControl: { requiredRevisionId: revision },
          requests: [
            {
              replaceAllText: {
                containsText: { text: find, matchCase: true },
                replaceText: replace,
                ...(tabId ? { tabsCriteria: { tabIds: [tabId] } } : {}),
              },
            },
          ],
        },
      });
    },
    async batchUpdate(file, requests, revision) {
      const payload = await googleJson(options, `${url(file)}:batchUpdate`, {
        method: 'POST',
        body: {
          writeControl: { requiredRevisionId: revision },
          requests,
        },
      });
      const replies = isRecord(payload) && Array.isArray(payload.replies) ? payload.replies.filter(isRecord) : [];
      const revisionId =
        isRecord(payload) &&
        isRecord(payload.writeControl) &&
        typeof payload.writeControl.requiredRevisionId === 'string'
          ? payload.writeControl.requiredRevisionId
          : undefined;
      return {
        ...(revisionId === undefined ? {} : { revisionId }),
        replies,
      };
    },
  };
}
