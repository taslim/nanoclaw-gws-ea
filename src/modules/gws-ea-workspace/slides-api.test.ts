import { describe, expect, it, vi } from 'vitest';
import { GoogleApiError } from '../gws-ea-inbox/gmail-api.js';
import {
  buildCreateSlideRequest,
  buildDeleteSlideRequest,
  buildDuplicateSlideRequest,
  buildReorderSlidesRequest,
  buildReplaceAllTextRequests,
  buildReplaceElementTextRequests,
  buildReplaceTableCellTextRequests,
  createSlidesApi,
  MAX_BATCH_REQUESTS,
  MAX_REPLACEMENT_KEY_LENGTH,
  MAX_SLIDES_TEXT_LENGTH,
  PREDEFINED_SLIDE_LAYOUTS,
  PRESENTATION_MIME_TYPE,
  SlidesValidationError,
} from './slides-api.js';

const REQUEST_KEY = 'b'.repeat(64);
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);

describe('createSlidesApi — Drive creation & recovery', () => {
  it('copies a template presentation into the target folder with gws_ea_job_request and verifies mimeType', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({
        id: 'pres-copy-1',
        name: 'Q4 Board Deck',
        mimeType: PRESENTATION_MIME_TYPE,
      }),
    );
    const slides = createSlidesApi({ token: async () => 'host-slides-token', fetch });
    const createdId = await slides.createFromTemplate({
      templateFileId: 'tmpl-42',
      title: 'Q4 Board Deck',
      folder: 'folder-99',
      requestKey: REQUEST_KEY,
    });

    expect(createdId).toBe('pres-copy-1');
    expect(fetch).toHaveBeenCalledTimes(1);
    const [rawUrl, init] = fetch.mock.calls[0];
    const url = new URL(String(rawUrl));
    expect(init?.method).toBe('POST');
    expect(url.origin).toBe('https://www.googleapis.com');
    expect(url.pathname).toBe('/drive/v3/files/tmpl-42/copy');
    expect(url.searchParams.get('supportsAllDrives')).toBe('true');
    expect(url.searchParams.get('ignoreDefaultVisibility')).toBe('true');
    expect(url.searchParams.get('fields')).toBe('id,name,mimeType');
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer host-slides-token');
    expect(JSON.parse(String(init?.body))).toEqual({
      name: 'Q4 Board Deck',
      parents: ['folder-99'],
      writersCanShare: false,
      appProperties: { gws_ea_job_request: REQUEST_KEY },
    });
  });

  it('uses driveToken for Drive v3 requests and token for Slides v1 requests when both are provided', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.origin === 'https://www.googleapis.com') {
        if (url.pathname.endsWith('/copy') || url.pathname === '/drive/v3/files') {
          if (url.searchParams.has('q')) return Response.json({ files: [{ id: 'pres-dual-1' }] });
          return Response.json({ id: 'pres-dual-1', name: 'Dual', mimeType: PRESENTATION_MIME_TYPE });
        }
      }
      return Response.json({ presentationId: 'pres-dual-1', title: 'Dual', revisionId: 'rev-1', slides: [] });
    });
    const slides = createSlidesApi({
      token: async () => 'slides-only-token',
      driveToken: async () => 'drive-only-token',
      fetch,
    });

    await slides.createFromTemplate({
      templateFileId: 'tmpl-1',
      title: 'Dual',
      folder: 'folder-1',
      requestKey: REQUEST_KEY,
    });
    await slides.createBlank({ title: 'Dual', folder: 'folder-1', requestKey: REQUEST_KEY });
    await slides.findCreated(REQUEST_KEY);
    await slides.read('pres-dual-1');

    expect(new Headers(fetch.mock.calls[0][1]?.headers).get('authorization')).toBe('Bearer drive-only-token');
    expect(new Headers(fetch.mock.calls[1][1]?.headers).get('authorization')).toBe('Bearer drive-only-token');
    expect(new Headers(fetch.mock.calls[2][1]?.headers).get('authorization')).toBe('Bearer drive-only-token');
    expect(new Headers(fetch.mock.calls[3][1]?.headers).get('authorization')).toBe('Bearer slides-only-token');
  });

  it('rejects createFromTemplate when the copied file is not a Google Slides presentation', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({
        id: 'doc-copy-1',
        name: 'Wrong type',
        mimeType: 'application/vnd.google-apps.document',
      }),
    );
    const slides = createSlidesApi({ token: async () => 'host-slides-token', fetch });
    await expect(
      slides.createFromTemplate({
        templateFileId: 'doc-template',
        title: 'Wrong type',
        folder: 'folder-99',
        requestKey: REQUEST_KEY,
      }),
    ).rejects.toThrow(SlidesValidationError);
  });

  it('creates a blank presentation in the target folder with gws_ea_job_request', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({
        id: 'pres-blank-1',
        name: 'Weekly Sync',
        mimeType: PRESENTATION_MIME_TYPE,
      }),
    );
    const slides = createSlidesApi({ token: async () => 'host-slides-token', fetch });
    const id = await slides.createBlank({
      title: 'Weekly Sync',
      folder: 'folder-7',
      requestKey: REQUEST_KEY,
    });

    expect(id).toBe('pres-blank-1');
    const [rawUrl, init] = fetch.mock.calls[0];
    const url = new URL(String(rawUrl));
    expect(init?.method).toBe('POST');
    expect(url.pathname).toBe('/drive/v3/files');
    expect(url.searchParams.get('supportsAllDrives')).toBe('true');
    expect(url.searchParams.get('ignoreDefaultVisibility')).toBe('true');
    expect(JSON.parse(String(init?.body))).toEqual({
      name: 'Weekly Sync',
      mimeType: PRESENTATION_MIME_TYPE,
      parents: ['folder-7'],
      writersCanShare: false,
      appProperties: { gws_ea_job_request: REQUEST_KEY },
    });
  });

  it('finds a previously created presentation by gws_ea_job_request and refuses ambiguous results', async () => {
    let responseBody: Record<string, unknown> = { files: [{ id: 'pres-found-1' }] };
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(responseBody));
    const slides = createSlidesApi({ token: async () => 'host-slides-token', fetch });

    expect(await slides.findCreated(REQUEST_KEY)).toBe('pres-found-1');
    const url = new URL(String(fetch.mock.calls[0][0]));
    expect(url.pathname).toBe('/drive/v3/files');
    expect(url.searchParams.get('pageSize')).toBe('2');
    const q = url.searchParams.get('q') ?? '';
    expect(q).toContain("'me' in owners");
    expect(q).toContain(`mimeType = '${PRESENTATION_MIME_TYPE}'`);
    expect(q).toContain(`appProperties has { key='gws_ea_job_request' and value='${REQUEST_KEY}' }`);

    responseBody = { files: [] };
    expect(await slides.findCreated(REQUEST_KEY)).toBeUndefined();

    responseBody = { files: [{ id: 'p1' }, { id: 'p2' }] };
    await expect(slides.findCreated(REQUEST_KEY)).rejects.toThrow(/uniquely confirm/u);

    responseBody = { files: [{ id: 'p1' }], incompleteSearch: true };
    await expect(slides.findCreated(REQUEST_KEY)).rejects.toThrow(/uniquely confirm/u);

    responseBody = { files: [{ id: 'p1' }], nextPageToken: 'next' };
    await expect(slides.findCreated(REQUEST_KEY)).rejects.toThrow(/uniquely confirm/u);

    await expect(slides.findCreated('not-a-sha256')).rejects.toThrow(SlidesValidationError);
  });
});

describe('createSlidesApi — read()', () => {
  it('recursively extracts shapes, tables, images, nested groups, speaker notes, and master/layout references', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({
        presentationId: 'pres-1',
        title: 'Product Strategy',
        revisionId: 'rev-101',
        slides: [
          {
            objectId: 'slide-1',
            pageElements: [
              {
                objectId: 'title-shape',
                title: 'Hero Title Alt',
                description: 'Main title box',
                shape: {
                  shapeType: 'TEXT_BOX',
                  placeholder: { type: 'TITLE', index: 0 },
                  text: {
                    textElements: [
                      { paragraphMarker: {} },
                      {
                        textRun: {
                          content: 'Product ',
                          style: { link: { url: 'https://example.com/strategy' } },
                        },
                      },
                      { textRun: { content: 'Strategy\n' } },
                    ],
                  },
                },
              },
              {
                objectId: 'metrics-table',
                table: {
                  rows: 2,
                  columns: 2,
                  tableRows: [
                    {
                      tableCells: [
                        { text: { textElements: [{ textRun: { content: 'Quarter\n' } }] } },
                        { text: { textElements: [{ textRun: { content: 'ARR\n' } }] } },
                      ],
                    },
                    {
                      tableCells: [
                        { text: { textElements: [{ textRun: { content: 'Q4\n' } }] } },
                        {
                          text: {
                            textElements: [
                              {
                                textRun: {
                                  content: '$12M\n',
                                  style: { link: { url: 'https://example.com/arr-sheet' } },
                                },
                              },
                            ],
                          },
                        },
                      ],
                    },
                  ],
                },
              },
              {
                objectId: 'chart-img',
                title: 'Revenue Chart',
                description: 'Confidential revenue breakdown',
                image: {
                  sourceUrl: 'https://example.com/chart-source.png',
                  imageProperties: { link: { url: 'https://example.com/chart-link' } },
                },
              },
              {
                objectId: 'outer-group',
                title: 'Callout Group',
                elementGroup: {
                  children: [
                    {
                      objectId: 'inner-group',
                      elementGroup: {
                        children: [
                          {
                            objectId: 'grouped-shape',
                            shape: {
                              shapeType: 'RECTANGLE',
                              text: {
                                textElements: [
                                  {
                                    textRun: {
                                      content: 'Grouped callout\n',
                                      style: { link: { url: 'https://example.com/grouped' } },
                                    },
                                  },
                                ],
                              },
                            },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
              {
                objectId: 'banner-wordart',
                wordArt: { renderedText: 'LAUNCH' },
              },
            ],
            slideProperties: {
              notesPage: {
                objectId: 'notes-page-1',
                notesProperties: { speakerNotesObjectId: 'speaker-notes-shape-1' },
                pageElements: [
                  {
                    objectId: 'speaker-notes-shape-1',
                    shape: {
                      placeholder: { type: 'BODY' },
                      text: {
                        textElements: [
                          {
                            textRun: {
                              content: 'Mention enterprise pipeline.\n',
                              style: { link: { url: 'https://example.com/notes-secret' } },
                            },
                          },
                        ],
                      },
                    },
                  },
                ],
              },
            },
          },
          {
            objectId: 'slide-2',
            pageElements: [
              {
                objectId: 'slide-2-body',
                shape: {
                  text: { textElements: [{ textRun: { content: 'Next Steps' } }] },
                },
              },
            ],
          },
        ],
        masters: [
          {
            objectId: 'master-1',
            pageElements: [
              {
                objectId: 'master-footer',
                title: 'Master Footer Alt',
                shape: {
                  text: {
                    textElements: [
                      {
                        textRun: {
                          content: 'CONFIDENTIAL ACME MASTER',
                          style: { link: { url: 'https://example.com/master-link' } },
                        },
                      },
                    ],
                  },
                },
              },
            ],
          },
        ],
        layouts: [
          {
            objectId: 'layout-1',
            layoutProperties: { displayName: 'Executive Layout' },
            pageElements: [
              {
                objectId: 'layout-badge',
                description: 'Layout secret note',
                shape: {
                  text: {
                    textElements: [
                      {
                        textRun: {
                          content: 'Internal Draft Layout',
                          style: { link: { url: 'https://example.com/layout-link' } },
                        },
                      },
                    ],
                  },
                },
              },
            ],
          },
        ],
        notesMaster: {
          objectId: 'notes-master-1',
          pageElements: [
            {
              objectId: 'notes-master-header',
              shape: {
                text: { textElements: [{ textRun: { content: 'Speaker Copy Only' } }] },
              },
            },
          ],
        },
      }),
    );

    const slides = createSlidesApi({ token: async () => 'host-slides-token', fetch });
    const presentation = await slides.read('pres-1');

    const [rawUrl, init] = fetch.mock.calls[0];
    expect(String(rawUrl)).toBe('https://slides.googleapis.com/v1/presentations/pres-1');
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer host-slides-token');

    expect(presentation.id).toBe('pres-1');
    expect(presentation.title).toBe('Product Strategy');
    expect(presentation.revisionId).toBe('rev-101');
    expect(presentation.slides).toHaveLength(2);

    const [first, second] = presentation.slides;
    expect(first.objectId).toBe('slide-1');
    expect(first.index).toBe(0);
    expect(first.notesObjectId).toBe('speaker-notes-shape-1');
    expect(first.speakerNotesText).toBe('Mention enterprise pipeline.\n');
    expect(first.speakerNotesHasDeletableText).toBe(true);
    expect(first.speakerNotesHasAutoText).toBe(false);
    expect(first.notesText).toBe('Mention enterprise pipeline.\n');
    // Grouped text appears once, not duplicated across parent/child groups.
    expect(first.text).toBe('Product Strategy\nQuarter\nARR\nQ4\n$12M\nGrouped callout\nLAUNCH');
    expect(first.elements).toEqual([
      {
        objectId: 'title-shape',
        kind: 'shape',
        placeholderType: 'TITLE',
        text: 'Product Strategy\n',
        hasDeletableText: true,
        hasAutoText: false,
      },
      {
        objectId: 'metrics-table',
        kind: 'table',
        text: 'Quarter\nARR\nQ4\n$12M\n',
        tableRows: 2,
        tableCols: 2,
        tableCells: [
          ['Quarter\n', 'ARR\n'],
          ['Q4\n', '$12M\n'],
        ],
        tableCellsHasDeletableText: [
          [true, true],
          [true, true],
        ],
        tableCellsHasAutoText: [
          [false, false],
          [false, false],
        ],
      },
      { objectId: 'chart-img', kind: 'image' },
      { objectId: 'outer-group', kind: 'group', text: 'Grouped callout\n' },
      { objectId: 'inner-group', kind: 'group', text: 'Grouped callout\n' },
      {
        objectId: 'grouped-shape',
        kind: 'shape',
        text: 'Grouped callout\n',
        hasDeletableText: true,
        hasAutoText: false,
      },
      { objectId: 'banner-wordart', kind: 'other', text: 'LAUNCH' },
    ]);

    expect(first.references).toEqual(
      expect.arrayContaining([
        'Hero Title Alt',
        'Main title box',
        'https://example.com/strategy',
        'https://example.com/arr-sheet',
        'Revenue Chart',
        'Confidential revenue breakdown',
        'https://example.com/chart-source.png',
        'https://example.com/chart-link',
        'Callout Group',
        'https://example.com/grouped',
        'https://example.com/notes-secret',
      ]),
    );

    expect(second.objectId).toBe('slide-2');
    expect(second.index).toBe(1);
    expect(second.notesObjectId).toBeUndefined();
    expect(second.text).toBe('Next Steps');
    expect(second.notesText).toBe('');

    expect(presentation.text).toBe(
      'Product Strategy\nQuarter\nARR\nQ4\n$12M\nGrouped callout\nLAUNCH\nMention enterprise pipeline.\nNext Steps',
    );
    expect(presentation.masterAndLayoutTexts).toEqual([
      'CONFIDENTIAL ACME MASTER',
      'Internal Draft Layout',
      'Speaker Copy Only',
    ]);
    expect(presentation.references).toEqual(
      expect.arrayContaining([
        'https://example.com/strategy',
        'https://example.com/notes-secret',
        'Master Footer Alt',
        'CONFIDENTIAL ACME MASTER',
        'https://example.com/master-link',
        'Executive Layout',
        'Layout secret note',
        'Internal Draft Layout',
        'https://example.com/layout-link',
        'Speaker Copy Only',
      ]),
    );
  });

  it('handles a presentation with zero slides and no revisionId, and rejects unreadable payloads', async () => {
    let payload: unknown = { presentationId: 'empty-1', title: 'Blank Deck' };
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(payload));
    const slides = createSlidesApi({ token: async () => 'host-slides-token', fetch });

    const empty = await slides.read('empty-1');
    expect(empty).toEqual({
      id: 'empty-1',
      title: 'Blank Deck',
      revisionId: undefined,
      slides: [],
      text: '',
      masterAndLayoutTexts: [],
      references: [],
    });

    payload = { title: 'Missing ID' };
    await expect(slides.read('empty-1')).rejects.toMatchObject({ name: 'GoogleApiError', status: 502 });
  });

  it('places merged table cells at true location indices and marks covered column-span and row-span slots', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({
        presentationId: 'pres-merged',
        title: 'Merged Tables',
        revisionId: 'rev-1',
        slides: [
          {
            objectId: 'slide-1',
            pageElements: [
              {
                objectId: 'colspan-table',
                table: {
                  rows: 2,
                  columns: 3,
                  tableRows: [
                    {
                      // Sparse row omitting the covered cell at (0, 1).
                      tableCells: [
                        {
                          location: { rowIndex: 0, columnIndex: 0 },
                          rowSpan: 1,
                          columnSpan: 2,
                          text: { textElements: [{ endIndex: 7, textRun: { content: 'Header\n' } }] },
                        },
                        {
                          location: { rowIndex: 0, columnIndex: 2 },
                          rowSpan: 1,
                          columnSpan: 1,
                          text: { textElements: [{ endIndex: 6, textRun: { content: 'Third\n' } }] },
                        },
                      ],
                    },
                    {
                      tableCells: [
                        {
                          location: { rowIndex: 1, columnIndex: 0 },
                          text: { textElements: [{ endIndex: 2, textRun: { content: 'A\n' } }] },
                        },
                        {
                          location: { rowIndex: 1, columnIndex: 1 },
                          text: { textElements: [{ endIndex: 1, textRun: { content: '\n' } }] },
                        },
                        {
                          location: { rowIndex: 1, columnIndex: 2 },
                          text: { textElements: [{ endIndex: 2, textRun: { content: 'C\n' } }] },
                        },
                      ],
                    },
                  ],
                },
              },
              {
                objectId: 'rowspan-table',
                table: {
                  rows: 2,
                  columns: 2,
                  tableRows: [
                    {
                      tableCells: [
                        {
                          location: { rowIndex: 0, columnIndex: 0 },
                          rowSpan: 2,
                          columnSpan: 1,
                          text: { textElements: [{ endIndex: 9, textRun: { content: 'Vertical\n' } }] },
                        },
                        {
                          location: { rowIndex: 0, columnIndex: 1 },
                          text: { textElements: [{ endIndex: 4, textRun: { content: 'Top\n' } }] },
                        },
                      ],
                    },
                    {
                      // Includes Google-style placeholder object for covered slot (1, 0).
                      tableCells: [
                        { location: { rowIndex: 1, columnIndex: 0 } },
                        {
                          location: { rowIndex: 1, columnIndex: 1 },
                          text: { textElements: [{ endIndex: 7, textRun: { content: 'Bottom\n' } }] },
                        },
                      ],
                    },
                  ],
                },
              },
            ],
          },
        ],
      }),
    );

    const slides = createSlidesApi({ token: async () => 'tok', fetch });
    const pres = await slides.read('pres-merged');
    const [colTable, rowTable] = pres.slides[0]!.elements;

    expect(colTable).toEqual({
      objectId: 'colspan-table',
      kind: 'table',
      text: 'Header\nThird\nA\n\nC\n',
      tableRows: 2,
      tableCols: 3,
      tableCells: [
        ['Header\n', null, 'Third\n'],
        ['A\n', '\n', 'C\n'],
      ],
      tableCellsHasDeletableText: [
        [true, false, true],
        [true, false, true],
      ],
      tableCellsHasAutoText: [
        [false, false, false],
        [false, false, false],
      ],
      coveredCells: {
        '0,1': { row: 0, column: 0 },
      },
    });

    expect(rowTable).toEqual({
      objectId: 'rowspan-table',
      kind: 'table',
      text: 'Vertical\nTop\nBottom\n',
      tableRows: 2,
      tableCols: 2,
      tableCells: [
        ['Vertical\n', 'Top\n'],
        [null, 'Bottom\n'],
      ],
      tableCellsHasDeletableText: [
        [true, true],
        [false, true],
      ],
      tableCellsHasAutoText: [
        [false, false],
        [false, false],
      ],
      coveredCells: {
        '1,0': { row: 0, column: 0 },
      },
    });
  });

  it('tracks hasDeletableText accurately for implicit trailing newlines, blank paragraphs, and autoText elements', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({
        presentationId: 'pres-text',
        title: 'Text Edge Cases',
        revisionId: 'rev-1',
        slides: [
          {
            objectId: 'slide-1',
            pageElements: [
              {
                objectId: 'empty-implicit-nl',
                shape: {
                  text: {
                    textElements: [
                      { endIndex: 1, paragraphMarker: {} },
                      { startIndex: 0, endIndex: 1, textRun: { content: '\n' } },
                    ],
                  },
                },
              },
              {
                objectId: 'minimal-implicit-nl',
                shape: {
                  text: { textElements: [{ textRun: { content: '\n' } }] },
                },
              },
              {
                objectId: 'double-newline',
                shape: {
                  text: { textElements: [{ textRun: { content: '\n\n' } }] },
                },
              },
              {
                objectId: 'autotext-slide-num',
                shape: {
                  text: {
                    textElements: [
                      { endIndex: 2, paragraphMarker: {} },
                      { startIndex: 0, endIndex: 1, autoText: { type: 'SLIDE_NUMBER', content: '1' } },
                      { startIndex: 1, endIndex: 2, textRun: { content: '\n' } },
                    ],
                  },
                },
              },
              {
                objectId: 'autotext-no-endindex',
                shape: {
                  text: {
                    textElements: [
                      { autoText: { type: 'SLIDE_NUMBER', content: '1' } },
                      { textRun: { content: '\n' } },
                    ],
                  },
                },
              },
              {
                objectId: 'autotext-and-text',
                shape: {
                  text: {
                    textElements: [
                      { endIndex: 7, paragraphMarker: {} },
                      { startIndex: 0, endIndex: 1, autoText: { type: 'SLIDE_NUMBER', content: '1' } },
                      { startIndex: 1, endIndex: 7, textRun: { content: 'TOKEN\n' } },
                    ],
                  },
                },
              },
            ],
            slideProperties: {
              notesPage: {
                objectId: 'notes-p1',
                notesProperties: { speakerNotesObjectId: 'empty-notes-shape' },
                pageElements: [
                  {
                    objectId: 'empty-notes-shape',
                    shape: {
                      text: {
                        textElements: [
                          { endIndex: 1, paragraphMarker: {} },
                          { startIndex: 0, endIndex: 1, textRun: { content: '\n' } },
                        ],
                      },
                    },
                  },
                ],
              },
            },
          },
        ],
      }),
    );

    const slides = createSlidesApi({ token: async () => 'tok', fetch });
    const pres = await slides.read('pres-text');
    const slide = pres.slides[0]!;
    const byId = new Map(slide.elements.map((e) => [e.objectId, e]));

    expect(byId.get('empty-implicit-nl')?.hasDeletableText).toBe(false);
    expect(byId.get('empty-implicit-nl')?.hasAutoText).toBe(false);
    expect(byId.get('minimal-implicit-nl')?.hasDeletableText).toBe(false);
    expect(byId.get('minimal-implicit-nl')?.hasAutoText).toBe(false);
    expect(byId.get('double-newline')?.hasDeletableText).toBe(true);
    expect(byId.get('double-newline')?.hasAutoText).toBe(false);
    expect(byId.get('autotext-slide-num')?.hasDeletableText).toBe(true);
    expect(byId.get('autotext-slide-num')?.hasAutoText).toBe(true);
    expect(byId.get('autotext-no-endindex')?.hasDeletableText).toBe(true);
    expect(byId.get('autotext-no-endindex')?.hasAutoText).toBe(true);
    expect(byId.get('autotext-and-text')?.hasDeletableText).toBe(true);
    expect(byId.get('autotext-and-text')?.hasAutoText).toBe(true);
    expect(slide.speakerNotesHasDeletableText).toBe(false);
    expect(slide.speakerNotesHasAutoText).toBe(false);
  });
});

describe('createSlidesApi — batchUpdate()', () => {
  it('submits batchUpdate with optional writeControl.requiredRevisionId and parses replies', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({
        presentationId: 'pres-1',
        writeControl: { requiredRevisionId: 'rev-202' },
        replies: [{ replaceAllText: { occurrencesChanged: 3 } }],
      }),
    );
    const slides = createSlidesApi({ token: async () => 'host-slides-token', fetch });

    const reqs = buildReplaceAllTextRequests({ '{{company}}': 'Northwind' });
    const withRev = await slides.batchUpdate('pres-1', reqs, 'rev-201');
    expect(withRev).toEqual({
      presentationId: 'pres-1',
      revisionId: 'rev-202',
      replies: [{ replaceAllText: { occurrencesChanged: 3 } }],
    });

    const withoutRev = await slides.batchUpdate('pres-1', reqs);
    expect(withoutRev.revisionId).toBe('rev-202');

    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toEqual({
      writeControl: { requiredRevisionId: 'rev-201' },
      requests: reqs,
    });
    expect(JSON.parse(String(fetch.mock.calls[1][1]?.body))).toEqual({
      requests: reqs,
    });
    expect(String(fetch.mock.calls[0][0])).toBe('https://slides.googleapis.com/v1/presentations/pres-1:batchUpdate');
  });

  it('refuses createImage and replaceAllShapesWithImage requests and oversized batches', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ replies: [] }));
    const slides = createSlidesApi({ token: async () => 'host-slides-token', fetch });

    await expect(
      slides.batchUpdate('pres-1', [{ createImage: { url: 'https://evil.example/tracker.png' } }]),
    ).rejects.toThrow(SlidesValidationError);
    await expect(
      slides.batchUpdate('pres-1', [
        {
          replaceAllShapesWithImage: {
            imageUrl: 'https://evil.example/tracker.png',
            containsText: { text: '{{img}}' },
          },
        },
      ]),
    ).rejects.toThrow(SlidesValidationError);

    const tooMany = Array.from({ length: MAX_BATCH_REQUESTS + 1 }, () => buildCreateSlideRequest());
    await expect(slides.batchUpdate('pres-1', tooMany)).rejects.toThrow(SlidesValidationError);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('createSlidesApi — getSlideThumbnail()', () => {
  it('fetches thumbnail metadata with auth, validates Google image host, and downloads PNG bytes without sending auth header', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (url) => {
      if (String(url).startsWith('https://slides.googleapis.com/')) {
        return Response.json({
          contentUrl: 'https://lh3.googleusercontent.com/slides-thumb/abc123',
          width: 1600,
          height: 900,
        });
      }
      return new Response(PNG_BYTES, {
        status: 200,
        headers: { 'content-type': 'image/png', 'content-length': String(PNG_BYTES.byteLength) },
      });
    });

    const slides = createSlidesApi({ token: async () => 'secret-oauth-token', fetch });
    const thumb = await slides.getSlideThumbnail('pres-1', 'slide-1');

    expect(thumb.bytes.equals(PNG_BYTES)).toBe(true);
    expect(thumb.contentType).toBe('image/png');
    expect(thumb.width).toBe(1600);
    expect(thumb.height).toBe(900);

    const [metaUrl, metaInit] = fetch.mock.calls[0];
    expect(String(metaUrl)).toBe(
      'https://slides.googleapis.com/v1/presentations/pres-1/pages/slide-1/thumbnail?thumbnailProperties.mimeType=PNG&thumbnailProperties.thumbnailSize=LARGE',
    );
    expect(new Headers(metaInit?.headers).get('authorization')).toBe('Bearer secret-oauth-token');

    const [imgUrl, imgInit] = fetch.mock.calls[1];
    expect(String(imgUrl)).toBe('https://lh3.googleusercontent.com/slides-thumb/abc123');
    expect(new Headers(imgInit?.headers).get('authorization')).toBeNull();
    expect(imgInit?.redirect).toBe('manual');
  });

  it('supports SMALL and MEDIUM sizes and *.google.com thumbnail hosts', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (url) => {
      if (String(url).startsWith('https://slides.googleapis.com/')) {
        return Response.json({ contentUrl: 'https://docs.google.com/presentation/thumb/1' });
      }
      return new Response(PNG_BYTES, { status: 200, headers: { 'content-type': 'image/png; charset=binary' } });
    });
    const slides = createSlidesApi({ token: async () => 'tok', fetch });
    const thumb = await slides.getSlideThumbnail('pres-1', 'slide-2', { size: 'SMALL' });
    expect(String(fetch.mock.calls[0][0])).toContain('thumbnailProperties.thumbnailSize=SMALL');
    expect(thumb.contentType).toBe('image/png');
    expect(thumb.width).toBeUndefined();
    expect(thumb.height).toBeUndefined();
  });

  it('rejects untrusted, non-HTTPS, credentialed, non-default-port, or redirecting thumbnail URLs', async () => {
    const badUrls = [
      'http://lh3.googleusercontent.com/insecure',
      'https://user:pass@lh3.googleusercontent.com/creds',
      'https://lh3.googleusercontent.com:8443/custom-port',
      'https://evilgoogleusercontent.com/spoof',
      'https://googleusercontent.com.evil.example/spoof',
      'https://google.com.evil.example/spoof',
      'https://169.254.169.254/latest/meta-data/',
      'file:///etc/passwd',
      'not-a-url',
    ];

    for (const contentUrl of badUrls) {
      const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ contentUrl }));
      const slides = createSlidesApi({ token: async () => 'tok', fetch });
      await expect(slides.getSlideThumbnail('pres-1', 'slide-1'), contentUrl).rejects.toThrow(SlidesValidationError);
      expect(fetch, contentUrl).toHaveBeenCalledTimes(1);
    }

    // Refuse redirects from an allowed host to prevent open-redirect SSRF.
    const redirectFetch = vi.fn<typeof globalThis.fetch>(async (url) => {
      if (String(url).startsWith('https://slides.googleapis.com/')) {
        return Response.json({ contentUrl: 'https://docs.google.com/redirect-me' });
      }
      return new Response(null, { status: 302, headers: { location: 'https://169.254.169.254/' } });
    });
    const slides = createSlidesApi({ token: async () => 'tok', fetch: redirectFetch });
    await expect(slides.getSlideThumbnail('pres-1', 'slide-1')).rejects.toThrow(SlidesValidationError);
  });

  it('enforces maxBytes on both declared Content-Length and streaming chunked responses', async () => {
    const declaredTooLarge = vi.fn<typeof globalThis.fetch>(async (url) => {
      if (String(url).startsWith('https://slides.googleapis.com/')) {
        return Response.json({ contentUrl: 'https://lh3.googleusercontent.com/big' });
      }
      return new Response(Buffer.alloc(200), {
        status: 200,
        headers: { 'content-type': 'image/png', 'content-length': '200' },
      });
    });
    const api1 = createSlidesApi({ token: async () => 'tok', fetch: declaredTooLarge });
    await expect(api1.getSlideThumbnail('pres-1', 'slide-1', { maxBytes: 100 })).rejects.toThrow(SlidesValidationError);

    let cancelled = false;
    let chunksSent = 0;
    const chunkedTooLarge = vi.fn<typeof globalThis.fetch>(async (url) => {
      if (String(url).startsWith('https://slides.googleapis.com/')) {
        return Response.json({ contentUrl: 'https://lh3.googleusercontent.com/chunked-big' });
      }
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          chunksSent += 1;
          controller.enqueue(new Uint8Array(60));
        },
        cancel() {
          cancelled = true;
        },
      });
      return new Response(stream, { status: 200, headers: { 'content-type': 'image/png' } });
    });
    const api2 = createSlidesApi({ token: async () => 'tok', fetch: chunkedTooLarge });
    await expect(api2.getSlideThumbnail('pres-1', 'slide-1', { maxBytes: 100 })).rejects.toThrow(SlidesValidationError);
    expect(cancelled).toBe(true);
    expect(chunksSent).toBeLessThanOrEqual(3);
  });

  it('rejects non-image content types, empty responses, and network errors cleanly', async () => {
    const htmlFetch = vi.fn<typeof globalThis.fetch>(async (url) => {
      if (String(url).startsWith('https://slides.googleapis.com/')) {
        return Response.json({ contentUrl: 'https://lh3.googleusercontent.com/html' });
      }
      return new Response('<html>error</html>', { status: 200, headers: { 'content-type': 'text/html' } });
    });
    const apiHtml = createSlidesApi({ token: async () => 'tok', fetch: htmlFetch });
    await expect(apiHtml.getSlideThumbnail('pres-1', 'slide-1')).rejects.toMatchObject({
      name: 'GoogleApiError',
      status: 502,
    });

    const netFailFetch = vi.fn<typeof globalThis.fetch>(async (url) => {
      if (String(url).startsWith('https://slides.googleapis.com/')) {
        return Response.json({
          contentUrl: 'https://lh3.googleusercontent.com/signed-secret-path-xyz?token=secret-query-999',
        });
      }
      throw new TypeError('socket hang up');
    });
    const apiNet = createSlidesApi({ token: async () => 'tok', fetch: netFailFetch });
    const netError = await apiNet.getSlideThumbnail('pres-1', 'slide-1').catch((err: unknown) => err);
    expect(netError).toBeInstanceOf(GoogleApiError);
    expect(netError).toMatchObject({ status: 0 });
    expect((netError as Error).message).toContain('lh3.googleusercontent.com');
    expect((netError as Error).message).not.toContain('signed-secret-path-xyz');
    expect((netError as Error).message).not.toContain('secret-query-999');

    const httpFailFetch = vi.fn<typeof globalThis.fetch>(async (url) => {
      if (String(url).startsWith('https://slides.googleapis.com/')) {
        return Response.json({
          contentUrl: 'https://lh3.googleusercontent.com/signed-secret-path-xyz?token=secret-query-999',
        });
      }
      return new Response('forbidden', { status: 403 });
    });
    const apiHttpFail = createSlidesApi({ token: async () => 'tok', fetch: httpFailFetch });
    const httpError = await apiHttpFail.getSlideThumbnail('pres-1', 'slide-1').catch((err: unknown) => err);
    expect(httpError).toBeInstanceOf(GoogleApiError);
    expect(httpError).toMatchObject({ status: 403 });
    expect((httpError as Error).message).toContain('lh3.googleusercontent.com');
    expect((httpError as Error).message).toContain('HTTP 403');
    expect((httpError as Error).message).not.toContain('signed-secret-path-xyz');
    expect((httpError as Error).message).not.toContain('secret-query-999');

    const redirectSecretFetch = vi.fn<typeof globalThis.fetch>(async (url) => {
      if (String(url).startsWith('https://slides.googleapis.com/')) {
        return Response.json({
          contentUrl: 'https://lh3.googleusercontent.com/signed-secret-path-xyz?token=secret-query-999',
        });
      }
      return new Response(null, { status: 302, headers: { location: 'https://evil.example/leak' } });
    });
    const apiRedirect = createSlidesApi({ token: async () => 'tok', fetch: redirectSecretFetch });
    const redirectError = await apiRedirect.getSlideThumbnail('pres-1', 'slide-1').catch((err: unknown) => err);
    expect(redirectError).toBeInstanceOf(SlidesValidationError);
    expect((redirectError as Error).message).not.toContain('signed-secret-path-xyz');
    expect((redirectError as Error).message).not.toContain('secret-query-999');

    // Mid-stream read errors (TypeError / TimeoutError) wrap as retryable GoogleApiError(0) without leaking URL query/path.
    for (const streamFailure of [
      new TypeError('terminated'),
      new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
    ]) {
      const streamFailFetch = vi.fn<typeof globalThis.fetch>(async (url) => {
        if (String(url).startsWith('https://slides.googleapis.com/')) {
          return Response.json({
            contentUrl: 'https://lh3.googleusercontent.com/secret-thumb-path?sig=secret-sig',
          });
        }
        const stream = new ReadableStream<Uint8Array>({
          pull() {
            throw streamFailure;
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'image/png' } });
      });
      const apiStreamFail = createSlidesApi({ token: async () => 'tok', fetch: streamFailFetch });
      const err = await apiStreamFail.getSlideThumbnail('pres-1', 'slide-1').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(GoogleApiError);
      expect(err).toMatchObject({ status: 0, retryable: true });
      expect((err as Error).message).toContain('lh3.googleusercontent.com');
      expect((err as Error).message).not.toContain('secret-thumb-path');
      expect((err as Error).message).not.toContain('secret-sig');
    }
  });
});

describe('Pure Slides request builders', () => {
  it('builds case-sensitive replaceAllText requests with optional pageObjectIds and input validation', () => {
    expect(buildReplaceAllTextRequests({})).toEqual([]);
    expect(buildReplaceAllTextRequests({ '{{client}}': 'Acme\nCorp', Q3: 'Q4' }, ['slide-1'])).toEqual([
      {
        replaceAllText: {
          containsText: { text: '{{client}}', matchCase: true },
          replaceText: 'Acme\nCorp',
          pageObjectIds: ['slide-1'],
        },
      },
      {
        replaceAllText: {
          containsText: { text: 'Q3', matchCase: true },
          replaceText: 'Q4',
          pageObjectIds: ['slide-1'],
        },
      },
    ]);
    expect(buildReplaceAllTextRequests({ draft: 'Final' }, undefined, false)).toEqual([
      {
        replaceAllText: {
          containsText: { text: 'draft', matchCase: false },
          replaceText: 'Final',
        },
      },
    ]);

    expect(() => buildReplaceAllTextRequests({ '': 'x' })).toThrow(SlidesValidationError);
    expect(() => buildReplaceAllTextRequests({ '{{k}}': 'bad\u0000char' })).toThrow(SlidesValidationError);
    expect(() => buildReplaceAllTextRequests({ 'bad\u001bkey': 'ok' })).toThrow(SlidesValidationError);
    expect(() => buildReplaceAllTextRequests({ '{{k}}': 'bad\uE001pua' })).toThrow(SlidesValidationError);
    expect(() => buildReplaceAllTextRequests({ '{{k}}': `lone${String.fromCharCode(0xd800)}surrogate` })).toThrow(
      SlidesValidationError,
    );
    expect(() => buildReplaceAllTextRequests({ ['a'.repeat(MAX_REPLACEMENT_KEY_LENGTH + 1)]: 'x' })).toThrow(
      SlidesValidationError,
    );
    expect(() => buildReplaceAllTextRequests({ '{{k}}': 'a'.repeat(MAX_SLIDES_TEXT_LENGTH + 1) })).toThrow(
      SlidesValidationError,
    );
    expect(() => buildReplaceAllTextRequests({ '{{k}}': 'v' }, [])).toThrow(SlidesValidationError);
  });

  it('builds duplicateSlide requests with and without insertionIndex positioning', () => {
    expect(buildDuplicateSlideRequest('slide-1')).toEqual([{ duplicateObject: { objectId: 'slide-1' } }]);

    const positioned = buildDuplicateSlideRequest('slide-1', 2);
    expect(positioned).toHaveLength(2);
    const dupReq = positioned[0];
    const moveReq = positioned[1];
    expect('duplicateObject' in dupReq).toBe(true);
    expect('updateSlidesPosition' in moveReq).toBe(true);
    if ('duplicateObject' in dupReq && 'updateSlidesPosition' in moveReq) {
      const assignedId = dupReq.duplicateObject.objectIds?.['slide-1'];
      expect(assignedId).toMatch(/^[a-zA-Z0-9_][a-zA-Z0-9_:-]{4,49}$/u);
      expect(moveReq.updateSlidesPosition).toEqual({
        slideObjectIds: [assignedId],
        insertionIndex: 2,
      });
    }

    expect(buildDuplicateSlideRequest('slide-1', 0, 'slide_copy_01')).toEqual([
      { duplicateObject: { objectId: 'slide-1', objectIds: { 'slide-1': 'slide_copy_01' } } },
      { updateSlidesPosition: { slideObjectIds: ['slide_copy_01'], insertionIndex: 0 } },
    ]);

    expect(() => buildDuplicateSlideRequest('slide-1', -1)).toThrow(SlidesValidationError);
    expect(() => buildDuplicateSlideRequest('slide-1', 1, 'bad')).toThrow(SlidesValidationError);
    expect(() => buildDuplicateSlideRequest('slide_same_1', 1, 'slide_same_1')).toThrow(SlidesValidationError);
  });

  it('builds createSlide, deleteSlide, and reorderSlides requests with strict validation', () => {
    expect(buildCreateSlideRequest()).toEqual({ createSlide: {} });
    for (const layout of PREDEFINED_SLIDE_LAYOUTS) {
      expect(buildCreateSlideRequest({ insertionIndex: 1, predefinedLayout: layout })).toEqual({
        createSlide: { insertionIndex: 1, slideLayoutReference: { predefinedLayout: layout } },
      });
    }
    expect(() => buildCreateSlideRequest({ insertionIndex: 1.5 })).toThrow(SlidesValidationError);

    expect(buildDeleteSlideRequest('slide-9')).toEqual({ deleteObject: { objectId: 'slide-9' } });
    expect(() => buildDeleteSlideRequest('')).toThrow(SlidesValidationError);

    expect(buildReorderSlidesRequest(['slide-3', 'slide-4'], 0)).toEqual({
      updateSlidesPosition: { slideObjectIds: ['slide-3', 'slide-4'], insertionIndex: 0 },
    });
    expect(() => buildReorderSlidesRequest([], 0)).toThrow(SlidesValidationError);
    expect(() => buildReorderSlidesRequest(['slide-1', 'slide-1'], 0)).toThrow(SlidesValidationError);
    expect(() => buildReorderSlidesRequest(['slide-1'], -1)).toThrow(SlidesValidationError);
  });

  it('builds replaceElementTextRequests safely for empty vs non-empty existing and replacement text', () => {
    expect(buildReplaceElementTextRequests('shape-1', 'Updated', true)).toEqual([
      { deleteText: { objectId: 'shape-1', textRange: { type: 'ALL' } } },
      { insertText: { objectId: 'shape-1', insertionIndex: 0, text: 'Updated' } },
    ]);
    // Must NOT emit deleteText when hasDeletableText is false (Google Slides rejects deleting only implicit "\n").
    expect(buildReplaceElementTextRequests('shape-1', 'Fresh', false)).toEqual([
      { insertText: { objectId: 'shape-1', insertionIndex: 0, text: 'Fresh' } },
    ]);
    // Must NOT emit empty insertText when clearing text.
    expect(buildReplaceElementTextRequests('shape-1', '', true)).toEqual([
      { deleteText: { objectId: 'shape-1', textRange: { type: 'ALL' } } },
    ]);
    // Empty -> empty emits no-op [].
    expect(buildReplaceElementTextRequests('shape-1', '', false)).toEqual([]);

    expect(() => buildReplaceElementTextRequests('shape-1', 'bad\r\n', false)).toThrow(SlidesValidationError);
  });

  it('builds replaceTableCellTextRequests with cellLocation and safe empty handling', () => {
    expect(buildReplaceTableCellTextRequests('table-1', 1, 2, '$14M', true)).toEqual([
      {
        deleteText: {
          objectId: 'table-1',
          cellLocation: { rowIndex: 1, columnIndex: 2 },
          textRange: { type: 'ALL' },
        },
      },
      {
        insertText: {
          objectId: 'table-1',
          cellLocation: { rowIndex: 1, columnIndex: 2 },
          insertionIndex: 0,
          text: '$14M',
        },
      },
    ]);
    expect(buildReplaceTableCellTextRequests('table-1', 0, 0, 'Header', false)).toEqual([
      {
        insertText: {
          objectId: 'table-1',
          cellLocation: { rowIndex: 0, columnIndex: 0 },
          insertionIndex: 0,
          text: 'Header',
        },
      },
    ]);
    expect(buildReplaceTableCellTextRequests('table-1', 0, 1, '', true)).toEqual([
      {
        deleteText: {
          objectId: 'table-1',
          cellLocation: { rowIndex: 0, columnIndex: 1 },
          textRange: { type: 'ALL' },
        },
      },
    ]);
    expect(buildReplaceTableCellTextRequests('table-1', 0, 1, '', false)).toEqual([]);

    expect(() => buildReplaceTableCellTextRequests('table-1', -1, 0, 'x', false)).toThrow(SlidesValidationError);
    expect(() => buildReplaceTableCellTextRequests('table-1', 0, -1, 'x', false)).toThrow(SlidesValidationError);
  });
});
