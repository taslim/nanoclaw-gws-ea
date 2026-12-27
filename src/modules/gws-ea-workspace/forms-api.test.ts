import { describe, expect, it } from 'vitest';

import { GoogleApiError } from '../gws-ea-inbox/gmail-api.js';
import {
  buildAddQuestionRequest,
  buildAddSectionRequest,
  buildDeleteItemRequest,
  buildMoveItemRequest,
  buildQuestionTitleMap,
  buildUpdateFormInfoRequest,
  buildUpdateItemRequest,
  createFormsApi,
  FORM_MIME_TYPE,
  FORM_REQUEST_KEY_PROPERTY,
  FormsValidationError,
  MAX_CHOICE_OPTIONS,
} from './forms-api.js';

interface RecordedRequest {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

function stubGoogle(reply: (request: RecordedRequest, index: number) => { status: number; body?: unknown }) {
  const requests: RecordedRequest[] = [];
  const fetch = (async (input: string | URL, init?: RequestInit) => {
    const request: RecordedRequest = {
      method: init?.method ?? 'GET',
      url: new URL(String(input)),
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined,
    };
    const index = requests.length;
    requests.push(request);
    const { status, body } = reply(request, index);
    return new Response(body === undefined ? null : JSON.stringify(body), { status });
  }) as typeof globalThis.fetch;

  const api = createFormsApi({ token: async () => 'host-forms-token', fetch });
  return { api, requests };
}

const REQUEST_KEY = 'a'.repeat(64);

describe('createFormsApi.create and findCreated', () => {
  it('creates a form with only info.title/documentTitle, moves it out of root into folder with appProperties, and applies description via batchUpdate', async () => {
    const { api, requests } = stubGoogle((req) => {
      if (req.url.origin === 'https://forms.googleapis.com' && req.url.pathname === '/v1/forms') {
        return { status: 200, body: { formId: 'form-1', revisionId: 'rev-1' } };
      }
      if (req.url.origin === 'https://www.googleapis.com' && req.method === 'GET') {
        return { status: 200, body: { parents: ['my-drive-root'] } };
      }
      if (req.url.origin === 'https://www.googleapis.com' && req.method === 'PATCH') {
        return { status: 200, body: { id: 'form-1', parents: ['job-folder'] } };
      }
      if (req.url.pathname === '/v1/forms/form-1:batchUpdate') {
        return { status: 200, body: { writeControl: { requiredRevisionId: 'rev-2' }, replies: [{}] } };
      }
      return { status: 500 };
    });

    const formId = await api.create({
      title: 'Team Offsite RSVP',
      documentTitle: 'Offsite RSVP Form',
      description: 'Please confirm attendance.\nDietary notes welcome.',
      folder: 'job-folder',
      requestKey: REQUEST_KEY,
    });

    expect(formId).toBe('form-1');
    expect(requests).toHaveLength(4);

    // 1. Forms create: ONLY info.title and info.documentTitle, with explicit unpublished=true
    expect(requests[0].method).toBe('POST');
    expect(requests[0].url.href).toBe('https://forms.googleapis.com/v1/forms?unpublished=true');
    expect(requests[0].headers.authorization).toBe('Bearer host-forms-token');
    expect(requests[0].body).toEqual({
      info: { title: 'Team Offsite RSVP', documentTitle: 'Offsite RSVP Form' },
    });

    // 2. Drive GET parents
    expect(requests[1].method).toBe('GET');
    expect(requests[1].url.pathname).toBe('/drive/v3/files/form-1');
    expect(requests[1].url.searchParams.get('fields')).toBe('parents');
    expect(requests[1].url.searchParams.get('supportsAllDrives')).toBe('true');

    // 3. Drive PATCH: move out of root into target folder + lock writersCanShare + stamp appProperties
    expect(requests[2].method).toBe('PATCH');
    expect(requests[2].url.pathname).toBe('/drive/v3/files/form-1');
    expect(requests[2].url.searchParams.get('addParents')).toBe('job-folder');
    expect(requests[2].url.searchParams.get('removeParents')).toBe('my-drive-root');
    expect(requests[2].url.searchParams.get('supportsAllDrives')).toBe('true');
    expect(requests[2].body).toEqual({
      appProperties: { [FORM_REQUEST_KEY_PROPERTY]: REQUEST_KEY },
      writersCanShare: false,
    });

    // 4. Forms batchUpdate: apply description with requiredRevisionId
    expect(requests[3].method).toBe('POST');
    expect(requests[3].url.pathname).toBe('/v1/forms/form-1:batchUpdate');
    expect(requests[3].body).toEqual({
      writeControl: { requiredRevisionId: 'rev-1' },
      requests: [
        {
          updateFormInfo: {
            info: { description: 'Please confirm attendance.\nDietary notes welcome.' },
            updateMask: 'description',
          },
        },
      ],
    });
  });

  it('skips batchUpdate when description is omitted and avoids duplicating target folder parent', async () => {
    const { api, requests } = stubGoogle((req) => {
      if (req.url.pathname === '/v1/forms') return { status: 200, body: { formId: 'form-2' } };
      if (req.method === 'GET') return { status: 200, body: { parents: ['job-folder', 'old-root'] } };
      return { status: 200, body: { id: 'form-2', parents: ['job-folder'] } };
    });

    const formId = await api.create({
      title: 'Quick Poll',
      folder: 'job-folder',
      requestKey: 'req-42',
    });

    expect(formId).toBe('form-2');
    expect(requests).toHaveLength(3);
    expect(requests[0].body).toEqual({ info: { title: 'Quick Poll', documentTitle: 'Quick Poll' } });
    expect(requests[2].url.searchParams.get('addParents')).toBeNull();
    expect(requests[2].url.searchParams.get('removeParents')).toBe('old-root');
  });

  it('exposes granular createUnpublished, moveToFolder, and setDescription helpers', async () => {
    const { api, requests } = stubGoogle((req) => {
      if (req.url.origin === 'https://forms.googleapis.com' && req.url.pathname === '/v1/forms') {
        return { status: 200, body: { formId: 'form-step', revisionId: 'rev-1' } };
      }
      if (req.url.origin === 'https://www.googleapis.com' && req.method === 'GET') {
        return { status: 200, body: { parents: ['root'] } };
      }
      if (req.url.origin === 'https://www.googleapis.com' && req.method === 'PATCH') {
        return { status: 200, body: { id: 'form-step', parents: ['job-folder'] } };
      }
      if (req.url.pathname === '/v1/forms/form-step:batchUpdate') {
        return { status: 200, body: { writeControl: { requiredRevisionId: 'rev-2' }, replies: [{}] } };
      }
      return { status: 500 };
    });

    const created = await api.createUnpublished({ title: 'Granular Form' });
    expect(created).toEqual({ formId: 'form-step', revisionId: 'rev-1' });
    expect(requests[0].url.href).toBe('https://forms.googleapis.com/v1/forms?unpublished=true');
    expect(requests[0].body).toEqual({
      info: { title: 'Granular Form', documentTitle: 'Granular Form' },
    });

    await api.moveToFolder(created.formId, { folder: 'job-folder', requestKey: REQUEST_KEY });
    expect(requests[2].method).toBe('PATCH');
    expect(requests[2].url.searchParams.get('addParents')).toBe('job-folder');
    expect(requests[2].url.searchParams.get('removeParents')).toBe('root');
    expect(requests[2].body).toEqual({
      appProperties: { [FORM_REQUEST_KEY_PROPERTY]: REQUEST_KEY },
      writersCanShare: false,
    });

    await api.setDescription(created.formId, 'Added after move', { requiredRevisionId: created.revisionId });
    expect(requests[3].url.pathname).toBe('/v1/forms/form-step:batchUpdate');
    expect(requests[3].body).toEqual({
      writeControl: { requiredRevisionId: 'rev-1' },
      requests: [{ updateFormInfo: { info: { description: 'Added after move' }, updateMask: 'description' } }],
    });
  });

  it('validates create inputs before making any network calls', async () => {
    const { api, requests } = stubGoogle(() => ({ status: 200, body: {} }));

    await expect(api.create({ title: '   ', folder: 'folder-1', requestKey: REQUEST_KEY })).rejects.toThrow(
      FormsValidationError,
    );
    await expect(api.create({ title: 'Line1\nLine2', folder: 'folder-1', requestKey: REQUEST_KEY })).rejects.toThrow(
      FormsValidationError,
    );
    await expect(
      api.create({ title: 'Valid', description: 'Bad\u0007bell', folder: 'folder-1', requestKey: REQUEST_KEY }),
    ).rejects.toThrow(FormsValidationError);
    await expect(api.create({ title: 'Valid', folder: '../escape', requestKey: REQUEST_KEY })).rejects.toThrow(
      FormsValidationError,
    );
    await expect(api.create({ title: 'Valid', folder: 'folder-1', requestKey: "bad' or '1'='1" })).rejects.toThrow(
      FormsValidationError,
    );

    expect(requests).toHaveLength(0);
  });

  it('finds a previously created form by requestKey and rejects ambiguous Drive searches', async () => {
    const { api, requests } = stubGoogle((req) => {
      const q = req.url.searchParams.get('q') ?? '';
      if (q.includes(REQUEST_KEY)) return { status: 200, body: { files: [{ id: 'form-found' }] } };
      if (q.includes('missing-key')) return { status: 200, body: { files: [] } };
      if (q.includes('ambiguous-key')) {
        return { status: 200, body: { files: [{ id: 'form-a' }, { id: 'form-b' }] } };
      }
      return { status: 200, body: { files: [{ id: 'form-x' }], incompleteSearch: true } };
    });

    expect(await api.findCreated(REQUEST_KEY)).toBe('form-found');
    const firstQuery = requests[0].url.searchParams.get('q') ?? '';
    expect(firstQuery).toContain("'me' in owners");
    expect(firstQuery).toContain(`mimeType = '${FORM_MIME_TYPE}'`);
    expect(firstQuery).toContain(`appProperties has { key='${FORM_REQUEST_KEY_PROPERTY}' and value='${REQUEST_KEY}' }`);
    expect(requests[0].url.searchParams.get('supportsAllDrives')).toBe('true');

    expect(await api.findCreated('missing-key')).toBeUndefined();
    await expect(api.findCreated('ambiguous-key')).rejects.toThrow(/uniquely confirm/u);
    await expect(api.findCreated('incomplete-key')).rejects.toThrow(/uniquely confirm/u);
    await expect(api.findCreated("bad'key")).rejects.toThrow(FormsValidationError);
  });

  it('uses driveToken for Drive v3 requests and token for Forms v1 requests, and refuses unconfirmed folder moves', async () => {
    const seen: RecordedRequest[] = [];
    const customFetch = (async (input: string | URL, init?: RequestInit) => {
      const request: RecordedRequest = {
        method: init?.method ?? 'GET',
        url: new URL(String(input)),
        headers: Object.fromEntries(new Headers(init?.headers).entries()),
        body: typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined,
      };
      seen.push(request);
      if (request.url.origin === 'https://forms.googleapis.com' && request.url.pathname === '/v1/forms') {
        return new Response(JSON.stringify({ formId: 'form-split', revisionId: 'rev-1' }), { status: 200 });
      }
      if (request.url.origin === 'https://www.googleapis.com' && request.method === 'GET') {
        if (request.url.pathname === '/drive/v3/files') {
          return new Response(JSON.stringify({ files: [{ id: 'form-split' }] }), { status: 200 });
        }
        return new Response(JSON.stringify({ parents: ['root'] }), { status: 200 });
      }
      if (request.url.origin === 'https://www.googleapis.com' && request.method === 'PATCH') {
        return new Response(JSON.stringify({ id: 'form-split', parents: ['job-folder'] }), { status: 200 });
      }
      return new Response(JSON.stringify({ writeControl: { requiredRevisionId: 'rev-2' }, replies: [{}] }), {
        status: 200,
      });
    }) as typeof globalThis.fetch;

    const splitApi = createFormsApi({
      token: async () => 'forms-only-token',
      driveToken: async () => 'drive-only-token',
      fetch: customFetch,
    });

    await splitApi.create({
      title: 'Split Token Form',
      description: 'Desc',
      folder: 'job-folder',
      requestKey: REQUEST_KEY,
    });
    expect(await splitApi.findCreated(REQUEST_KEY)).toBe('form-split');

    const formsAuths = seen
      .filter((req) => req.url.origin === 'https://forms.googleapis.com')
      .map((req) => req.headers.authorization);
    const driveAuths = seen
      .filter((req) => req.url.origin === 'https://www.googleapis.com')
      .map((req) => req.headers.authorization);
    expect(formsAuths).toEqual(['Bearer forms-only-token', 'Bearer forms-only-token']);
    expect(driveAuths).toEqual(['Bearer drive-only-token', 'Bearer drive-only-token', 'Bearer drive-only-token']);

    const unmoved = stubGoogle((req) => {
      if (req.url.pathname === '/v1/forms') return { status: 200, body: { formId: 'form-bad' } };
      if (req.method === 'GET') return { status: 200, body: { parents: ['root'] } };
      return { status: 200, body: { id: 'form-bad', parents: ['root'] } };
    });
    await expect(
      unmoved.api.create({ title: 'Stuck', folder: 'job-folder', requestKey: REQUEST_KEY }),
    ).rejects.toMatchObject({ name: 'GoogleApiError', status: 502 });
  });
});

describe('createFormsApi.read', () => {
  it('parses form metadata, publishState, all item types, and collects 100% of texts and references for privacy/link checks', async () => {
    const { api, requests } = stubGoogle(() => ({
      status: 200,
      body: {
        formId: 'form-full',
        revisionId: 'rev-10',
        responderUri: 'https://docs.google.com/forms/d/e/1FAIpQLTest/viewform',
        linkedSheetId: 'sheet-99',
        info: {
          title: 'Vendor Intake',
          documentTitle: 'Vendor Intake (2026)',
          description: 'See https://docs.google.com/document/d/guide-1/edit before submitting.',
        },
        publishSettings: {
          publishState: {
            isPublished: true,
            isAcceptingResponses: false,
          },
        },
        items: [
          {
            itemId: 'i-text',
            title: 'Company name',
            description: 'Legal entity name',
            questionItem: {
              question: {
                questionId: 'q-1',
                required: true,
                textQuestion: { paragraph: false },
              },
            },
          },
          {
            itemId: 'i-para',
            title: 'Project summary',
            questionItem: {
              question: {
                questionId: 'q-2',
                required: false,
                textQuestion: { paragraph: true },
              },
            },
          },
          {
            itemId: 'i-radio',
            title: 'Region',
            questionItem: {
              question: {
                questionId: 'q-3',
                required: true,
                choiceQuestion: {
                  type: 'RADIO',
                  shuffle: true,
                  options: [{ value: 'US' }, { value: 'EU' }, { isOther: true }],
                },
                grading: {
                  pointValue: 1,
                  correctAnswers: { answers: [{ value: 'US' }] },
                  whenRight: {
                    text: 'Confirmed US region',
                    material: [{ link: { uri: 'https://example.com/us-policy', displayText: 'US Policy' } }],
                  },
                },
              },
              image: {
                altText: 'Region map alt',
                contentUri: 'https://lh3.googleusercontent.com/region-map',
              },
            },
          },
          {
            itemId: 'i-checkbox',
            title: 'Services needed',
            questionItem: {
              question: {
                questionId: 'q-4',
                choiceQuestion: {
                  type: 'CHECKBOX',
                  options: [{ value: 'Design' }, { value: 'Engineering' }],
                },
              },
            },
          },
          {
            itemId: 'i-dropdown',
            title: 'Tier',
            questionItem: {
              question: {
                questionId: 'q-5',
                choiceQuestion: {
                  type: 'DROP_DOWN',
                  options: [{ value: 'Standard' }, { value: 'Enterprise' }],
                },
              },
            },
          },
          {
            itemId: 'i-scale',
            title: 'Urgency',
            questionItem: {
              question: {
                questionId: 'q-6',
                required: true,
                scaleQuestion: { low: 1, high: 5, lowLabel: 'Low priority', highLabel: 'Immediate' },
              },
            },
          },
          {
            itemId: 'i-date',
            title: 'Target launch',
            questionItem: {
              question: {
                questionId: 'q-7',
                dateQuestion: { includeTime: true, includeYear: true },
              },
            },
          },
          {
            itemId: 'i-time',
            title: 'Kickoff duration',
            questionItem: {
              question: {
                questionId: 'q-8',
                timeQuestion: { duration: true },
              },
            },
          },
          {
            itemId: 'i-grid',
            title: 'Availability matrix',
            questionGroupItem: {
              questions: [
                { questionId: 'q-9a', required: true, rowQuestion: { title: 'Monday' } },
                { questionId: 'q-9b', required: false, rowQuestion: { title: 'Tuesday' } },
              ],
              grid: {
                columns: {
                  type: 'RADIO',
                  options: [{ value: 'Morning' }, { value: 'Afternoon' }],
                },
              },
              image: { altText: 'Grid helper diagram', sourceUri: 'https://example.com/grid.png' },
            },
          },
          {
            itemId: 'i-section',
            title: 'Section 2: Security',
            description: 'Security compliance details',
            pageBreakItem: {},
          },
          {
            itemId: 'i-textblock',
            title: 'Important notice',
            description: 'Visit https://example.com/terms.',
            textItem: {},
          },
          {
            itemId: 'i-image',
            title: 'Architecture figure',
            imageItem: {
              image: {
                altText: 'Confidential architecture alt text',
                contentUri: 'https://lh3.googleusercontent.com/arch-img',
                sourceUri: 'https://example.com/arch.png',
              },
            },
          },
          {
            itemId: 'i-video',
            title: 'Overview clip',
            videoItem: {
              caption: 'Internal walkthrough caption',
              video: { youtubeUri: 'https://www.youtube.com/watch?v=demo123' },
            },
          },
          {
            itemId: 'i-future',
            title: 'Future field test',
            unrecognizedPayload: { hiddenSecret: 'confidential-token-phrase', link: 'https://secret.example/x' },
          },
        ],
      },
    }));

    const form = await api.read('form-full');
    expect(requests[0].url.href).toBe('https://forms.googleapis.com/v1/forms/form-full');
    expect(requests[0].headers.authorization).toBe('Bearer host-forms-token');

    expect(form.id).toBe('form-full');
    expect(form.title).toBe('Vendor Intake');
    expect(form.documentTitle).toBe('Vendor Intake (2026)');
    expect(form.description).toBe('See https://docs.google.com/document/d/guide-1/edit before submitting.');
    expect(form.responderUri).toBe('https://docs.google.com/forms/d/e/1FAIpQLTest/viewform');
    expect(form.linkedSheetId).toBe('sheet-99');
    expect(form.isPublished).toBe(true);
    expect(form.isAcceptingResponses).toBe(false);
    expect(form.revisionId).toBe('rev-10');

    expect(form.items).toHaveLength(14);
    expect(form.items[0]).toEqual({
      itemId: 'i-text',
      questionId: 'q-1',
      title: 'Company name',
      description: 'Legal entity name',
      kind: 'text',
      required: true,
    });
    expect(form.items[1]).toMatchObject({ itemId: 'i-para', kind: 'paragraph', required: false });
    expect(form.items[2]).toMatchObject({
      itemId: 'i-radio',
      kind: 'radio',
      required: true,
      options: ['US', 'EU'],
      shuffle: true,
      hasOtherOption: true,
    });
    expect(form.items[3]).toMatchObject({ kind: 'checkbox', options: ['Design', 'Engineering'] });
    expect(form.items[4]).toMatchObject({ kind: 'dropdown', options: ['Standard', 'Enterprise'] });
    expect(form.items[5]).toMatchObject({
      kind: 'scale',
      scaleLow: 1,
      scaleHigh: 5,
      scaleLowLabel: 'Low priority',
      scaleHighLabel: 'Immediate',
    });
    expect(form.items[6]).toMatchObject({ kind: 'date', includeTime: true, includeYear: true });
    expect(form.items[7]).toMatchObject({ kind: 'time', duration: true });
    expect(form.items[8]).toMatchObject({
      kind: 'question_group',
      required: true,
      options: ['Morning', 'Afternoon'],
      rowQuestions: [
        { questionId: 'q-9a', title: 'Monday', required: true },
        { questionId: 'q-9b', title: 'Tuesday', required: false },
      ],
    });
    expect(form.items[9]).toMatchObject({ kind: 'section', sectionHeader: true, title: 'Section 2: Security' });
    expect(form.items[10]).toMatchObject({ kind: 'text_block', title: 'Important notice' });
    expect(form.items[11]).toMatchObject({ kind: 'image' });
    expect(form.items[12]).toMatchObject({ kind: 'video' });
    expect(form.items[13]).toMatchObject({ kind: 'unknown' });

    // Privacy coverage: every human text string is in `texts`
    for (const expectedText of [
      'Vendor Intake',
      'Vendor Intake (2026)',
      'See https://docs.google.com/document/d/guide-1/edit before submitting.',
      'Company name',
      'Legal entity name',
      'US',
      'EU',
      'Confirmed US region',
      'US Policy',
      'Region map alt',
      'Low priority',
      'Immediate',
      'Monday',
      'Tuesday',
      'Morning',
      'Afternoon',
      'Grid helper diagram',
      'Section 2: Security',
      'Security compliance details',
      'Confidential architecture alt text',
      'Internal walkthrough caption',
    ]) {
      expect(form.texts).toContain(expectedText);
    }

    // Link & hidden-field coverage: every embedded URL, media URI, and unknown nested string is in `references`,
    // while top-level `responderUri` metadata is kept on `form.responderUri` and excluded from `references`.
    expect(form.references).not.toContain('https://docs.google.com/forms/d/e/1FAIpQLTest/viewform');
    for (const expectedRef of [
      'https://docs.google.com/document/d/guide-1/edit',
      'https://example.com/terms',
      'sheet-99',
      'https://example.com/us-policy',
      'https://lh3.googleusercontent.com/region-map',
      'https://example.com/grid.png',
      'https://lh3.googleusercontent.com/arch-img',
      'https://example.com/arch.png',
      'https://www.youtube.com/watch?v=demo123',
      'confidential-token-phrase',
      'https://secret.example/x',
    ]) {
      expect(form.references).toContain(expectedRef);
    }

    // Question title map covers both standalone and grid row questions
    const titleMap = buildQuestionTitleMap(form);
    expect(titleMap.get('q-1')).toBe('Company name');
    expect(titleMap.get('q-9a')).toBe('Availability matrix: Monday');
    expect(titleMap.get('q-9b')).toBe('Availability matrix: Tuesday');
  });

  it('throws 502 GoogleApiError on unreadable form payloads', async () => {
    const { api } = stubGoogle(() => ({ status: 200, body: { info: { title: 'No ID' } } }));
    await expect(api.read('form-1')).rejects.toMatchObject({ name: 'GoogleApiError', status: 502 });
  });
});

describe('createFormsApi.batchUpdate and setPublishSettings', () => {
  it('submits batchUpdate with writeControl and parses replies, revisionId, and optional form', async () => {
    const { api, requests } = stubGoogle(() => ({
      status: 200,
      body: {
        writeControl: { requiredRevisionId: 'rev-11' },
        replies: [{ createItem: { itemId: 'item-new', questionId: ['q-new'] } }],
        form: {
          formId: 'form-1',
          revisionId: 'rev-11',
          info: { title: 'Updated' },
          items: [],
        },
      },
    }));

    const result = await api.batchUpdate(
      'form-1',
      [buildAddQuestionRequest({ kind: 'text', title: 'Email', required: true }, 0)],
      { requiredRevisionId: 'rev-10', includeFormInResponse: true },
    );

    expect(requests[0].method).toBe('POST');
    expect(requests[0].url.href).toBe('https://forms.googleapis.com/v1/forms/form-1:batchUpdate');
    expect(requests[0].body).toEqual({
      includeFormInResponse: true,
      writeControl: { requiredRevisionId: 'rev-10' },
      requests: [
        {
          createItem: {
            item: {
              title: 'Email',
              questionItem: {
                question: {
                  required: true,
                  textQuestion: { paragraph: false },
                },
              },
            },
            location: { index: 0 },
          },
        },
      ],
    });
    expect(result.revisionId).toBe('rev-11');
    expect(result.replies).toEqual([{ createItem: { itemId: 'item-new', questionId: ['q-new'] } }]);
    expect(result.form?.id).toBe('form-1');
    expect(result.form?.title).toBe('Updated');
  });

  it('rejects empty batchUpdate requests before calling Google', async () => {
    const { api, requests } = stubGoogle(() => ({ status: 200, body: {} }));
    await expect(api.batchUpdate('form-1', [])).rejects.toThrow(FormsValidationError);
    expect(requests).toHaveLength(0);
  });

  it('sends exact Forms API v1 setPublishSettings payloads and rejects impossible unpublished+accepting state', async () => {
    const { api, requests } = stubGoogle(() => ({ status: 200, body: {} }));

    await api.setPublishSettings('form-1', { isPublished: true, isAcceptingResponses: true });
    await api.setPublishSettings('form-1', { isPublished: true, isAcceptingResponses: false });
    await api.setPublishSettings('form-1', { isPublished: false, isAcceptingResponses: false });

    expect(requests.map((r) => ({ method: r.method, url: r.url.href, body: r.body }))).toEqual([
      {
        method: 'POST',
        url: 'https://forms.googleapis.com/v1/forms/form-1:setPublishSettings',
        body: {
          publishSettings: { publishState: { isPublished: true, isAcceptingResponses: true } },
          updateMask: 'publishState',
        },
      },
      {
        method: 'POST',
        url: 'https://forms.googleapis.com/v1/forms/form-1:setPublishSettings',
        body: {
          publishSettings: { publishState: { isPublished: true, isAcceptingResponses: false } },
          updateMask: 'publishState',
        },
      },
      {
        method: 'POST',
        url: 'https://forms.googleapis.com/v1/forms/form-1:setPublishSettings',
        body: {
          publishSettings: { publishState: { isPublished: false, isAcceptingResponses: false } },
          updateMask: 'publishState',
        },
      },
    ]);

    await expect(api.setPublishSettings('form-1', { isPublished: false, isAcceptingResponses: true })).rejects.toThrow(
      FormsValidationError,
    );
    expect(requests).toHaveLength(3);
  });
});

describe('createFormsApi.listResponses', () => {
  it('follows nextPageToken across multiple pages so multi-page forms never silently truncate at 20', async () => {
    const makePage = (start: number, count: number) =>
      Array.from({ length: count }, (_, idx) => ({
        responseId: `resp-${start + idx}`,
        createTime: '2026-10-01T10:00:00Z',
        lastSubmittedTime: '2026-10-01T10:01:00Z',
        respondentEmail: `user${start + idx}@example.com`,
        answers: {
          'q-1': {
            questionId: 'q-1',
            textAnswers: { answers: [{ value: `Answer ${start + idx}` }] },
          },
          'q-upload': {
            questionId: 'q-upload',
            fileUploadAnswers: {
              answers: [{ fileId: `file-${start + idx}`, fileName: 'resume.pdf', mimeType: 'application/pdf' }],
            },
          },
        },
      }));

    const { api, requests } = stubGoogle((req) => {
      const token = req.url.searchParams.get('pageToken');
      if (token === null) return { status: 200, body: { responses: makePage(1, 20), nextPageToken: 'page-2' } };
      if (token === 'page-2') return { status: 200, body: { responses: makePage(21, 20), nextPageToken: 'page-3' } };
      return { status: 200, body: { responses: makePage(41, 15) } };
    });

    const page = await api.listResponses('form-1', {
      pageSize: 20,
      filter: 'timestamp >= 2026-10-01T00:00:00Z',
      questionTitles: { 'q-1': 'Your Name', 'q-upload': 'Attachment' },
    });

    expect(requests).toHaveLength(3);
    expect(requests[0].url.searchParams.get('filter')).toBe('timestamp >= 2026-10-01T00:00:00Z');
    expect(requests[1].url.searchParams.get('pageToken')).toBe('page-2');
    expect(requests[2].url.searchParams.get('pageToken')).toBe('page-3');

    expect(page.totalReturned).toBe(55);
    expect(page.responses).toHaveLength(55);
    expect(page.truncated).toBe(false);
    expect(page.nextPageToken).toBeUndefined();
    expect(page.responses[0]).toEqual({
      responseId: 'resp-1',
      createTime: '2026-10-01T10:00:00Z',
      lastSubmittedTime: '2026-10-01T10:01:00Z',
      respondentEmail: 'user1@example.com',
      answers: [
        { questionId: 'q-1', questionTitle: 'Your Name', values: ['Answer 1'] },
        { questionId: 'q-upload', questionTitle: 'Attachment', values: ['resume.pdf (file-1)'] },
      ],
    });
  });

  it('sets truncated: true and preserves nextPageToken when hitting maxPages cap', async () => {
    const { api, requests } = stubGoogle((req) => {
      const token = req.url.searchParams.get('pageToken');
      if (token === null) return { status: 200, body: { responses: [{ responseId: 'r-1' }], nextPageToken: 'p2' } };
      return { status: 200, body: { responses: [{ responseId: 'r-2' }], nextPageToken: 'p3' } };
    });

    const result = await api.listResponses('form-1', { maxPages: 2 });
    expect(requests).toHaveLength(2);
    expect(result.totalReturned).toBe(2);
    expect(result.truncated).toBe(true);
    expect(result.nextPageToken).toBe('p3');
  });

  it('enforces maxResponses cleanly both on page boundaries and mid-page slices', async () => {
    // Boundary case: pageSize matches remaining, nextPageToken remains
    const boundary = stubGoogle((req) => {
      const token = req.url.searchParams.get('pageToken');
      if (token === null) {
        return {
          status: 200,
          body: { responses: [{ responseId: 'r-1' }, { responseId: 'r-2' }], nextPageToken: 'p2' },
        };
      }
      return {
        status: 200,
        body: { responses: [{ responseId: 'r-3' }], nextPageToken: 'p3' },
      };
    });
    const boundaryRes = await boundary.api.listResponses('form-1', { maxResponses: 3, pageSize: 2 });
    expect(boundary.requests[1].url.searchParams.get('pageSize')).toBe('1');
    expect(boundaryRes.totalReturned).toBe(3);
    expect(boundaryRes.truncated).toBe(true);
    expect(boundaryRes.nextPageToken).toBe('p3');

    // Mid-page slice: server ignores pageSize and returns extra items
    const overflow = stubGoogle(() => ({
      status: 200,
      body: {
        responses: [{ responseId: 'r-1' }, { responseId: 'r-2' }, { responseId: 'r-3' }],
        nextPageToken: 'p2',
      },
    }));
    const overflowRes = await overflow.api.listResponses('form-1', { maxResponses: 2 });
    expect(overflowRes.responses.map((r) => r.responseId)).toEqual(['r-1', 'r-2']);
    expect(overflowRes.totalReturned).toBe(2);
    expect(overflowRes.truncated).toBe(true);
    expect(overflowRes.nextPageToken).toBeUndefined();
  });

  it('handles empty responses and rejects looping nextPageToken', async () => {
    const empty = stubGoogle(() => ({ status: 200, body: {} }));
    expect(await empty.api.listResponses('form-1')).toEqual({
      responses: [],
      totalReturned: 0,
      truncated: false,
    });

    const looping = stubGoogle(() => ({
      status: 200,
      body: { responses: [{ responseId: 'r-1' }], nextPageToken: 'stuck' },
    }));
    await expect(looping.api.listResponses('form-1', { pageToken: 'stuck' })).rejects.toBeInstanceOf(GoogleApiError);
  });
});

describe('pure request builders', () => {
  it('builds validated updateFormInfo requests', () => {
    expect(buildUpdateFormInfoRequest({ title: 'New Title' })).toEqual({
      updateFormInfo: { info: { title: 'New Title' }, updateMask: 'title' },
    });
    expect(buildUpdateFormInfoRequest({ description: '' })).toEqual({
      updateFormInfo: { info: { description: '' }, updateMask: 'description' },
    });
    expect(buildUpdateFormInfoRequest({ title: 'Title', description: 'Line 1\nLine 2' })).toEqual({
      updateFormInfo: { info: { title: 'Title', description: 'Line 1\nLine 2' }, updateMask: 'title,description' },
    });
    expect(() => buildUpdateFormInfoRequest({})).toThrow(FormsValidationError);
    expect(() => buildUpdateFormInfoRequest({ title: 'Bad\nTitle' })).toThrow(FormsValidationError);
    expect(() => buildUpdateFormInfoRequest({ description: 'Bad\u001bescape' })).toThrow(FormsValidationError);
  });

  it('builds all 8 validated question kinds in buildAddQuestionRequest', () => {
    expect(buildAddQuestionRequest({ kind: 'text', title: 'Name', required: true }, 0)).toEqual({
      createItem: {
        item: {
          title: 'Name',
          questionItem: { question: { required: true, textQuestion: { paragraph: false } } },
        },
        location: { index: 0 },
      },
    });

    expect(
      buildAddQuestionRequest({ kind: 'paragraph', title: 'Bio', description: 'Short bio\n2-3 lines' }, 1),
    ).toEqual({
      createItem: {
        item: {
          title: 'Bio',
          description: 'Short bio\n2-3 lines',
          questionItem: { question: { textQuestion: { paragraph: true } } },
        },
        location: { index: 1 },
      },
    });

    expect(
      buildAddQuestionRequest(
        { kind: 'radio', title: 'Meal', options: ['Veg', 'Fish'], shuffle: true, includeOther: true, required: true },
        2,
      ),
    ).toEqual({
      createItem: {
        item: {
          title: 'Meal',
          questionItem: {
            question: {
              required: true,
              choiceQuestion: {
                type: 'RADIO',
                options: [{ value: 'Veg' }, { value: 'Fish' }, { isOther: true }],
                shuffle: true,
              },
            },
          },
        },
        location: { index: 2 },
      },
    });

    expect(
      buildAddQuestionRequest({ kind: 'checkbox', title: 'Days', options: ['Mon', 'Tue'], includeOther: true }, 3),
    ).toMatchObject({
      createItem: {
        item: {
          questionItem: {
            question: {
              choiceQuestion: { type: 'CHECKBOX', options: [{ value: 'Mon' }, { value: 'Tue' }, { isOther: true }] },
            },
          },
        },
        location: { index: 3 },
      },
    });

    expect(buildAddQuestionRequest({ kind: 'dropdown', title: 'Size', options: ['S', 'M', 'L'] }, 4)).toMatchObject({
      createItem: {
        item: { questionItem: { question: { choiceQuestion: { type: 'DROP_DOWN' } } } },
        location: { index: 4 },
      },
    });
    expect(() =>
      buildAddQuestionRequest({ kind: 'dropdown', title: 'Size', options: ['S', 'M'], includeOther: true }, 4),
    ).toThrow(FormsValidationError);

    expect(
      buildAddQuestionRequest(
        { kind: 'scale', title: 'Satisfaction', low: 1, high: 5, lowLabel: 'Poor', highLabel: 'Great' },
        5,
      ),
    ).toEqual({
      createItem: {
        item: {
          title: 'Satisfaction',
          questionItem: {
            question: {
              scaleQuestion: { low: 1, high: 5, lowLabel: 'Poor', highLabel: 'Great' },
            },
          },
        },
        location: { index: 5 },
      },
    });

    expect(
      buildAddQuestionRequest({ kind: 'date', title: 'Start date', includeTime: false, includeYear: true }, 6),
    ).toEqual({
      createItem: {
        item: {
          title: 'Start date',
          questionItem: { question: { dateQuestion: { includeTime: false, includeYear: true } } },
        },
        location: { index: 6 },
      },
    });

    expect(buildAddQuestionRequest({ kind: 'time', title: 'Duration', duration: true }, 7)).toEqual({
      createItem: {
        item: {
          title: 'Duration',
          questionItem: { question: { timeQuestion: { duration: true } } },
        },
        location: { index: 7 },
      },
    });
  });

  it('rejects invalid choice options, scale bounds, control characters, bad indices, and forbidden media URLs', () => {
    // Choice validation
    expect(() => buildAddQuestionRequest({ kind: 'radio', title: 'Q', options: [] }, 0)).toThrow(FormsValidationError);
    expect(() => buildAddQuestionRequest({ kind: 'checkbox', title: 'Q', options: ['A', 'A'] }, 0)).toThrow(
      FormsValidationError,
    );
    expect(() => buildAddQuestionRequest({ kind: 'dropdown', title: 'Q', options: ['   '] }, 0)).toThrow(
      FormsValidationError,
    );
    expect(() =>
      buildAddQuestionRequest(
        {
          kind: 'radio',
          title: 'Too many',
          options: Array.from({ length: MAX_CHOICE_OPTIONS + 1 }, (_, i) => `Opt ${i}`),
        },
        0,
      ),
    ).toThrow(FormsValidationError);
    expect(() => buildAddQuestionRequest({ kind: 'radio', title: 'Q', options: ['Good', 'Bad\u0000'] }, 0)).toThrow(
      FormsValidationError,
    );

    // Scale validation
    expect(() => buildAddQuestionRequest({ kind: 'scale', title: 'Q', low: 2, high: 5 }, 0)).toThrow(
      FormsValidationError,
    );
    expect(() => buildAddQuestionRequest({ kind: 'scale', title: 'Q', low: 1, high: 1 }, 0)).toThrow(
      FormsValidationError,
    );
    expect(() => buildAddQuestionRequest({ kind: 'scale', title: 'Q', low: 1, high: 11 }, 0)).toThrow(
      FormsValidationError,
    );
    expect(() =>
      buildAddQuestionRequest({ kind: 'scale', title: 'Q', low: 0, high: 5, lowLabel: 'Bad\nLabel' }, 0),
    ).toThrow(FormsValidationError);

    // Index & control char validation
    expect(() => buildAddQuestionRequest({ kind: 'text', title: 'Q' }, -1)).toThrow(FormsValidationError);
    expect(() => buildAddQuestionRequest({ kind: 'text', title: 'Q' }, 1.5)).toThrow(FormsValidationError);
    expect(() => buildAddQuestionRequest({ kind: 'text', title: 'Bad\u007fTitle' }, 0)).toThrow(FormsValidationError);

    // Reject sneaky media fields at runtime
    const withImage = { kind: 'text', title: 'Q', image: { sourceUri: 'https://evil.example/pixel.png' } };
    expect(() => buildAddQuestionRequest(withImage as never, 0)).toThrow(FormsValidationError);
  });

  it('builds section, updateItem, moveItem, and deleteItem requests with validation', () => {
    expect(buildAddSectionRequest({ title: 'Part 2', description: 'Final questions' }, 3)).toEqual({
      createItem: {
        item: { title: 'Part 2', description: 'Final questions', pageBreakItem: {} },
        location: { index: 3 },
      },
    });
    expect(() => buildAddSectionRequest({ title: '' }, 0)).toThrow(FormsValidationError);

    expect(
      buildUpdateItemRequest({
        itemId: 'item-1',
        index: 0,
        title: 'Updated title',
        required: false,
      }),
    ).toEqual({
      updateItem: {
        item: {
          itemId: 'item-1',
          title: 'Updated title',
          questionItem: { question: { required: false } },
        },
        location: { index: 0 },
        updateMask: 'title,questionItem.question.required',
      },
    });

    expect(
      buildUpdateItemRequest({
        index: 2,
        question: { kind: 'dropdown', options: ['Alpha', 'Beta'], required: true },
      }),
    ).toEqual({
      updateItem: {
        item: {
          questionItem: {
            question: {
              required: true,
              choiceQuestion: { type: 'DROP_DOWN', options: [{ value: 'Alpha' }, { value: 'Beta' }] },
            },
          },
        },
        location: { index: 2 },
        updateMask: 'questionItem.question.required,questionItem.question.choiceQuestion',
      },
    });

    expect(() => buildUpdateItemRequest({ index: 0 })).toThrow(FormsValidationError);
    expect(() =>
      buildUpdateItemRequest({ index: 0, required: true, question: { kind: 'text', required: false } }),
    ).toThrow(FormsValidationError);

    expect(buildMoveItemRequest(4, 1)).toEqual({
      moveItem: { originalLocation: { index: 4 }, newLocation: { index: 1 } },
    });
    expect(() => buildMoveItemRequest(2, 2)).toThrow(FormsValidationError);
    expect(() => buildMoveItemRequest(-1, 2)).toThrow(FormsValidationError);

    expect(buildDeleteItemRequest(3)).toEqual({
      deleteItem: { location: { index: 3 } },
    });
    expect(() => buildDeleteItemRequest(-1)).toThrow(FormsValidationError);
  });
});
