import { expect, it, vi } from 'vitest';
import { createDocsApi } from './docs-api.js';

it('reads all document tabs, table text, headers, structural offsets, and link targets through a host-only authenticated request', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () =>
    Response.json({
      documentId: 'doc-1',
      title: 'Itinerary',
      revisionId: 'revision-7',
      tabs: [
        {
          tabProperties: { tabId: 't.0', title: 'First tab', index: 0 },
          documentTab: {
            body: {
              content: [
                {
                  startIndex: 1,
                  endIndex: 11,
                  paragraph: {
                    elements: [
                      { textRun: { content: 'First ', textStyle: { link: { url: 'https://example.com/private' } } } },
                      { textRun: { content: 'day\n' } },
                    ],
                  },
                },
                {
                  startIndex: 11,
                  endIndex: 22,
                  table: {
                    tableRows: [
                      {
                        tableCells: [{ content: [{ paragraph: { elements: [{ textRun: { content: 'Cabin\n' } }] } }] }],
                      },
                    ],
                  },
                },
                {
                  startIndex: 22,
                  endIndex: 23,
                  paragraph: { elements: [{ textRun: { content: '\n' } }] },
                },
              ],
            },
            headers: {
              header: {
                content: [
                  {
                    paragraph: {
                      elements: [
                        {
                          textRun: { content: 'Header\n', textStyle: { link: { url: 'https://example.com/header' } } },
                        },
                      ],
                    },
                  },
                ],
              },
            },
          },
          childTabs: [
            {
              tabProperties: { tabId: 't.1', title: 'Nested tab', index: 0, parentTabId: 't.0' },
              documentTab: {
                body: {
                  content: [
                    {
                      startIndex: 1,
                      endIndex: 12,
                      paragraph: { elements: [{ textRun: { content: 'Second tab\n' } }] },
                    },
                  ],
                },
              },
            },
          ],
        },
      ],
    }),
  );
  const docs = createDocsApi({ token: async () => 'host-token', fetch });
  const result = await docs.read('doc-1', { suggestionsInline: true });
  expect(result.text).toBe('First day\nCabin\n\nHeader\nSecond tab\n');
  expect(result.tabs).toEqual([
    {
      id: 't.0',
      title: 'First tab',
      index: 0,
      childTabIds: ['t.1'],
      text: 'First day\nCabin\n\n',
      nonBodyText: 'Header\n',
      bodyReferences: ['https://example.com/private'],
      nonBodyReferences: ['https://example.com/header'],
      bodyEndIndex: 23,
      endsWithParagraph: true,
      trailingParagraphEmpty: true,
    },
    {
      id: 't.1',
      title: 'Nested tab',
      index: 0,
      parentTabId: 't.0',
      childTabIds: [],
      text: 'Second tab\n',
      nonBodyText: '',
      bodyReferences: [],
      nonBodyReferences: [],
      bodyEndIndex: 12,
      endsWithParagraph: true,
      trailingParagraphEmpty: false,
    },
  ]);
  expect(result.references).toContain('https://example.com/private');
  expect(result.references).toContain('First tab');
  expect(result.revision).toBe('revision-7');
  const [url, init] = fetch.mock.calls[0];
  expect(String(url)).toBe(
    'https://docs.googleapis.com/v1/documents/doc-1?includeTabsContent=true&suggestionsViewMode=SUGGESTIONS_INLINE',
  );
  expect(new Headers(init?.headers).get('authorization')).toBe('Bearer host-token');
});
it('uses revision-bound case-sensitive replacement with optional tab scope rather than accepting arbitrary Google requests', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () =>
    Response.json({ replies: [{ replaceAllText: { occurrencesChanged: 2 } }] }),
  );
  const docs = createDocsApi({ token: async () => 'host-token', fetch });
  await docs.replace('doc-1', 'Friday', 'Saturday', 'revision-7');
  await docs.replace('doc-1', 'Friday', 'Sunday', 'revision-8', 't.1');
  expect(
    fetch.mock.calls.map(([url, init]) => ({
      url: String(url),
      method: init?.method,
      body: JSON.parse(String(init?.body)) as unknown,
    })),
  ).toEqual([
    {
      url: 'https://docs.googleapis.com/v1/documents/doc-1:batchUpdate',
      method: 'POST',
      body: {
        writeControl: { requiredRevisionId: 'revision-7' },
        requests: [{ replaceAllText: { containsText: { text: 'Friday', matchCase: true }, replaceText: 'Saturday' } }],
      },
    },
    {
      url: 'https://docs.googleapis.com/v1/documents/doc-1:batchUpdate',
      method: 'POST',
      body: {
        writeControl: { requiredRevisionId: 'revision-8' },
        requests: [
          {
            replaceAllText: {
              containsText: { text: 'Friday', matchCase: true },
              replaceText: 'Sunday',
              tabsCriteria: { tabIds: ['t.1'] },
            },
          },
        ],
      },
    },
  ]);
});
it('creates plain or HTML initial content with the private recovery marker together, and submits revision-bound batches', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
    if (String(url).endsWith(':batchUpdate')) {
      return Response.json({
        writeControl: { requiredRevisionId: 'revision-9' },
        replies: [{ addDocumentTab: { tabProperties: { tabId: 't.2', title: 'Budget' } } }],
      });
    }
    return Response.json(init?.method === 'POST' ? { id: 'doc-1' } : { files: [{ id: 'doc-1' }] });
  });
  const docs = createDocsApi({ token: async () => 'host-token', fetch });
  const requestKey = 'a'.repeat(64);
  expect(await docs.create({ title: 'Trip plan', text: 'Friday\nCabin', folder: 'job-folder', requestKey })).toBe(
    'doc-1',
  );
  expect(
    await docs.create({
      title: 'Formatted plan',
      text: '<h1>Trip</h1>',
      format: 'html',
      folder: 'job-folder',
      requestKey,
    }),
  ).toBe('doc-1');
  const [url, init] = fetch.mock.calls[0];
  expect(String(url)).toBe(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id&ignoreDefaultVisibility=true',
  );
  expect(new Headers(init?.headers).get('content-type')).toMatch(/^multipart\/related; boundary=/u);
  const plainBody = Buffer.from(init?.body as Uint8Array).toString('utf8');
  expect(plainBody).toContain(
    JSON.stringify({
      name: 'Trip plan',
      mimeType: 'application/vnd.google-apps.document',
      parents: ['job-folder'],
      writersCanShare: false,
      appProperties: { nc_job_doc: requestKey },
    }),
  );
  expect(plainBody).toContain('Content-Type: text/plain; charset=UTF-8\r\n\r\nFriday\nCabin');

  const htmlBody = Buffer.from(fetch.mock.calls[1][1]?.body as Uint8Array).toString('utf8');
  expect(htmlBody).toContain('Content-Type: text/html; charset=UTF-8\r\n\r\n<h1>Trip</h1>');

  expect(await docs.findCreated(requestKey)).toBe('doc-1');
  const query = new URL(String(fetch.mock.calls[2][0])).searchParams.get('q');
  expect(query).toContain("'me' in owners");
  expect(query).toContain(`appProperties has { key='nc_job_doc' and value='${requestKey}' }`);

  const batchResult = await docs.batchUpdate(
    'doc-1',
    [{ addDocumentTab: { tabProperties: { title: 'Budget' } } }],
    'revision-8',
  );
  expect(batchResult).toEqual({
    revisionId: 'revision-9',
    replies: [{ addDocumentTab: { tabProperties: { tabId: 't.2', title: 'Budget' } } }],
  });
});
