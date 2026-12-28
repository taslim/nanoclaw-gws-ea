/**
 * The host's Drive client: each call is one request with the host's own
 * Drive token in its header, shares only with one person at a time and never
 * emails them, and reads Google's answers the way the home folder relies on
 * (a file gone, a permission already gone, an address Google will not share
 * with, a rate limit that is only worth waiting out).
 */
import { describe, expect, it } from 'vitest';

import { GoogleApiError } from '../gws-ea-inbox/gmail-api.js';
import {
  createDriveApi,
  generateDriveFileId,
  FOLDER_MIME_TYPE,
  isShareRefusal,
  SHORTCUT_MIME_TYPE,
} from './drive-api.js';

interface Recorded {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

function stubGoogle(reply: (request: Recorded) => { status: number; body?: unknown }) {
  const requests: Recorded[] = [];
  const fetch = (async (input: string | URL, init?: RequestInit) => {
    const request: Recorded = {
      method: init?.method ?? 'GET',
      url: new URL(String(input)),
      headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>)),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    };
    requests.push(request);
    const { status, body } = reply(request);
    return new Response(body === undefined ? null : JSON.stringify(body), { status });
  }) as typeof globalThis.fetch;
  const api = createDriveApi({ token: async () => 'host-drive-token', fetch });
  return { api, requests, fetch };
}

/** Drive's error body, as its v3 API words one. */
function driveError(status: number, reason: string, message: string) {
  return { status, body: { error: { code: status, message, errors: [{ domain: 'global', reason, message }] } } };
}

const FOLDER = {
  id: 'folder-1',
  name: 'Morgan Ellery · Juno',
  mimeType: FOLDER_MIME_TYPE,
  trashed: false,
  parents: ['root-1'],
};

describe('the Drive client', () => {
  it('allocates one native ID and sends that same ID when creating a folder', async () => {
    const { api, requests, fetch } = stubGoogle((request) =>
      request.url.pathname.endsWith('/generateIds')
        ? { status: 200, body: { ids: ['reserved-folder'] } }
        : { status: 200, body: { id: 'reserved-folder', mimeType: FOLDER_MIME_TYPE } },
    );
    const id = await generateDriveFileId({ token: async () => 'host-drive-token', fetch });
    expect(id).toBe('reserved-folder');
    await api.createFile({ id, name: 'Documents', mimeType: FOLDER_MIME_TYPE, parents: ['home'] });
    expect(requests[0].method).toBe('GET');
    expect(requests[0].url.pathname).toBe('/drive/v3/files/generateIds');
    expect(requests[0].url.searchParams.get('count')).toBe('1');
    expect(requests[0].url.searchParams.get('space')).toBe('drive');
    expect(requests[0].headers.authorization).toBe('Bearer host-drive-token');
    expect(requests[1].body).toEqual({
      id: 'reserved-folder',
      name: 'Documents',
      mimeType: FOLDER_MIME_TYPE,
      parents: ['home'],
    });
  });
  it('reads a file with the host token, asking only for what the host reads, and says when it is gone', async () => {
    const { api, requests } = stubGoogle((request) =>
      request.url.pathname.endsWith('/folder-1') ? { status: 200, body: FOLDER } : { status: 404 },
    );
    expect(await api.getFile('folder-1')).toEqual(FOLDER);
    expect(await api.getFile('deleted-1')).toBeUndefined();
    const [request] = requests;
    expect(request.method).toBe('GET');
    expect(request.url.origin).toBe('https://www.googleapis.com');
    expect(request.url.pathname).toBe('/drive/v3/files/folder-1');
    expect(request.url.searchParams.get('fields')).toBe(
      'id,name,mimeType,trashed,parents,owners(emailAddress,permissionId),sharingUser(emailAddress,permissionId),sharedWithMeTime,capabilities(canShare),modifiedTime,lastModifyingUser(emailAddress,permissionId),version,shortcutDetails(targetId,targetMimeType)',
    );
    expect(request.url.searchParams.get('supportsAllDrives')).toBe('true');
    expect(request.headers.authorization).toBe('Bearer host-drive-token');
  });

  it('reads who owns a file, who shared it with the assistant and when, and whether the assistant can share it', async () => {
    const { api } = stubGoogle(() => ({
      status: 200,
      body: {
        id: 'itinerary-1',
        name: 'Lake trip',
        owners: [{ emailAddress: 'remy.vance@example.com', permissionId: '0901', displayName: 'Remy Vance' }],
        sharingUser: { emailAddress: 'morgan.fixture@gmail.com', permissionId: '0902', displayName: 'Morgan' },
        sharedWithMeTime: '2026-10-09T15:00:00.000Z',
        capabilities: { canShare: false, canEdit: false },
      },
    }));
    expect(await api.getFile('itinerary-1')).toEqual({
      id: 'itinerary-1',
      name: 'Lake trip',
      owners: [{ emailAddress: 'remy.vance@example.com', permissionId: '0901' }],
      sharingUser: { emailAddress: 'morgan.fixture@gmail.com', permissionId: '0902' },
      sharedWithMeTime: '2026-10-09T15:00:00.000Z',
      canShare: false,
    });
  });

  it('reads when a file last changed and who changed it', async () => {
    const { api } = stubGoogle(() => ({
      status: 200,
      body: {
        id: 'budget-1',
        name: 'Q4 budget',
        modifiedTime: '2026-10-09T15:00:00.000Z',
        lastModifyingUser: { emailAddress: 'juno@acme.example', permissionId: '0903', displayName: 'Juno Hale' },
      },
    }));
    expect(await api.getFile('budget-1')).toEqual({
      id: 'budget-1',
      name: 'Q4 budget',
      modifiedTime: '2026-10-09T15:00:00.000Z',
      lastModifyingUser: { emailAddress: 'juno@acme.example', permissionId: '0903' },
    });
  });

  it('creates a file with its name, type and parents, and reads back what it made', async () => {
    const { api, requests } = stubGoogle(() => ({ status: 200, body: { ...FOLDER, id: 'folder-2' } }));
    expect(await api.createFile({ name: 'Morgan Ellery · Juno', mimeType: FOLDER_MIME_TYPE })).toMatchObject({
      id: 'folder-2',
      trashed: false,
    });
    await api.createFile({
      name: 'Trip plan',
      mimeType: 'application/vnd.google-apps.document',
      parents: ['folder-2'],
      ignoreDefaultVisibility: true,
    });
    const [folder, document] = requests;
    expect(folder.method).toBe('POST');
    expect(folder.url.pathname).toBe('/drive/v3/files');
    expect(folder.url.searchParams.get('ignoreDefaultVisibility')).toBeNull();
    expect(document.url.searchParams.get('ignoreDefaultVisibility')).toBe('true');
    expect(folder.url.searchParams.get('fields')).toBe(
      'id,name,mimeType,trashed,parents,owners(emailAddress,permissionId),sharingUser(emailAddress,permissionId),sharedWithMeTime,capabilities(canShare),modifiedTime,lastModifyingUser(emailAddress,permissionId),version,shortcutDetails(targetId,targetMimeType)',
    );
    expect(folder.body).toEqual({ name: 'Morgan Ellery · Juno', mimeType: FOLDER_MIME_TYPE });
    expect(document.body).toEqual({
      name: 'Trip plan',
      mimeType: 'application/vnd.google-apps.document',
      parents: ['folder-2'],
    });
  });

  it('lists direct non-trashed folder children across pages and creates Drive shortcuts', async () => {
    const { api, requests } = stubGoogle((request) => {
      if (request.method === 'GET' && request.url.pathname === '/drive/v3/files') {
        const pageToken = request.url.searchParams.get('pageToken');
        if (pageToken === null) {
          return {
            status: 200,
            body: {
              files: [{ id: 'doc-1', name: 'Plan', mimeType: 'application/vnd.google-apps.document' }],
              nextPageToken: 'p2',
            },
          };
        }
        return {
          status: 200,
          body: {
            files: [
              {
                id: 'sc-1',
                name: 'External Sheet',
                mimeType: SHORTCUT_MIME_TYPE,
                shortcutDetails: {
                  targetId: 'sheet-9',
                  targetMimeType: 'application/vnd.google-apps.spreadsheet',
                },
              },
            ],
          },
        };
      }
      if (request.method === 'POST' && request.url.pathname === '/drive/v3/files') {
        return {
          status: 200,
          body: {
            id: 'sc-2',
            name: 'Vendor Tracker',
            mimeType: SHORTCUT_MIME_TYPE,
            parents: ['folder-1'],
            shortcutDetails: { targetId: 'sheet-22', targetMimeType: 'application/vnd.google-apps.spreadsheet' },
          },
        };
      }
      return { status: 404 };
    });

    const children = await api.listChildren('folder-1');
    expect(children).toHaveLength(2);
    expect(children[1]?.shortcutDetails).toEqual({
      targetId: 'sheet-9',
      targetMimeType: 'application/vnd.google-apps.spreadsheet',
    });
    expect(requests[0]?.url.searchParams.get('q')).toBe("'folder-1' in parents and trashed = false");
    expect(requests[0]?.url.searchParams.get('includeItemsFromAllDrives')).toBe('true');

    const shortcut = await api.createShortcut({
      name: 'Vendor Tracker',
      targetId: 'sheet-22',
      parents: ['folder-1'],
      ignoreDefaultVisibility: true,
    });
    expect(shortcut.id).toBe('sc-2');
    expect(requests[2]?.url.searchParams.get('ignoreDefaultVisibility')).toBe('true');
    expect(requests[2]?.body).toEqual({
      name: 'Vendor Tracker',
      mimeType: SHORTCUT_MIME_TYPE,
      parents: ['folder-1'],
      shortcutDetails: { targetId: 'sheet-22' },
    });
  });

  it('trashes and restores a file in place', async () => {
    const { api, requests } = stubGoogle((request) => ({
      status: 200,
      body: { ...FOLDER, trashed: (request.body as { trashed: boolean }).trashed },
    }));
    expect(await api.updateFile('folder-1', { trashed: true })).toMatchObject({ trashed: true });
    expect(await api.updateFile('folder-1', { trashed: false })).toMatchObject({ trashed: false });
    expect(requests.map((request) => [request.method, request.url.pathname, request.body])).toEqual([
      ['PATCH', '/drive/v3/files/folder-1', { trashed: true }],
      ['PATCH', '/drive/v3/files/folder-1', { trashed: false }],
    ]);
  });

  it("reads a file's whole access list across pages, inherited and published access included, and fails closed on malformed entries", async () => {
    const owner = { id: '0800', type: 'user', role: 'owner', emailAddress: 'juno@northwind.example' };
    const inherited = {
      id: '0812',
      type: 'user',
      role: 'writer',
      emailAddress: 'morgan.fixture@gmail.com',
      permissionDetails: [{ permissionType: 'file', role: 'writer', inherited: true, inheritedFrom: 'folder-1' }],
    };
    const { api, requests } = stubGoogle((request) =>
      request.url.searchParams.get('pageToken') === null
        ? { status: 200, body: { permissions: [owner], nextPageToken: 'p2' } }
        : { status: 200, body: { permissions: [inherited] } },
    );
    expect(await api.listPermissions('doc-1')).toEqual([owner, inherited]);
    expect(requests).toHaveLength(2);
    expect(requests[0].url.pathname).toBe('/drive/v3/files/doc-1/permissions');
    expect(requests[0].url.searchParams.get('includePermissionsForView')).toBe('published');
    expect(requests[0].url.searchParams.get('fields')).toBe(
      'nextPageToken,permissions(id,type,role,emailAddress,domain,deleted,expirationTime,view,permissionDetails(permissionType,role,inherited,inheritedFrom))',
    );
    expect(requests[1].url.searchParams.get('pageToken')).toBe('p2');

    const malformed = stubGoogle(() => ({ status: 200, body: { permissions: [owner, { type: 'user' }] } }));
    await expect(malformed.api.listPermissions('doc-1')).rejects.toMatchObject({ status: 502 });
  });

  it('creates anyone permissions with allowFileDiscovery=false and without sendNotificationEmail, and updates roles', async () => {
    const { api, requests } = stubGoogle((request) => {
      if (request.method === 'PATCH') {
        return { status: 200, body: { id: 'anyoneWithLink', type: 'anyone', role: 'writer' } };
      }
      return { status: 200, body: { id: 'anyoneWithLink', type: 'anyone', role: 'reader' } };
    });
    expect(await api.createPermission('doc-1', { type: 'anyone', role: 'reader' })).toEqual({
      id: 'anyoneWithLink',
      type: 'anyone',
      role: 'reader',
    });
    expect(requests[0].url.searchParams.get('sendNotificationEmail')).toBeNull();
    expect(requests[0].body).toEqual({ type: 'anyone', role: 'reader', allowFileDiscovery: false });

    expect(await api.updatePermission('doc-1', 'anyoneWithLink', { role: 'writer' })).toEqual({
      id: 'anyoneWithLink',
      type: 'anyone',
      role: 'writer',
    });
    expect(requests[1].method).toBe('PATCH');
    expect(requests[1].url.pathname).toBe('/drive/v3/files/doc-1/permissions/anyoneWithLink');
    expect(requests[1].body).toEqual({ role: 'writer' });
  });

  it('shares with one person by address, never emailing them, and reads back the permission Drive made', async () => {
    const { api, requests } = stubGoogle(() => ({
      status: 200,
      body: { id: '0812', type: 'user', role: 'writer', emailAddress: 'morgan.fixture@gmail.com' },
    }));
    expect(
      await api.createPermission('folder-1', { emailAddress: 'morgan.fixture@gmail.com', role: 'writer' }),
    ).toEqual({ id: '0812', type: 'user', role: 'writer', emailAddress: 'morgan.fixture@gmail.com' });
    const [request] = requests;
    expect(request.method).toBe('POST');
    expect(request.url.pathname).toBe('/drive/v3/files/folder-1/permissions');
    expect(request.url.searchParams.get('sendNotificationEmail')).toBe('false');
    expect(request.body).toEqual({ type: 'user', role: 'writer', emailAddress: 'morgan.fixture@gmail.com' });

    await api.createPermission('form-1', {
      type: 'user',
      emailAddress: 'mira@acme.example',
      role: 'reader',
      view: 'published',
    });
    expect(requests[1].body).toEqual({
      type: 'user',
      role: 'reader',
      emailAddress: 'mira@acme.example',
      view: 'published',
    });
    await expect(
      api.createPermission('form-1', {
        type: 'user',
        emailAddress: 'mira@acme.example',
        role: 'writer',
        view: 'published',
      }),
    ).rejects.toThrow(/role=reader/u);
  });

  it('removes a permission, says when it was already gone, and never reads a refusal as gone', async () => {
    const { api, requests } = stubGoogle((request) => {
      if (request.url.pathname.endsWith('/0812')) return { status: 204 };
      if (request.url.pathname.endsWith('/0813')) {
        return driveError(403, 'insufficientFilePermissions', 'The user does not have sufficient permissions.');
      }
      if (request.url.pathname.endsWith('/0814')) return driveError(500, 'backendError', 'Backend Error');
      return { status: 404 };
    });
    expect(await api.deletePermission('folder-1', '0812')).toBe(true);
    expect(await api.deletePermission('folder-1', '0899')).toBe(false);
    expect(requests[0].method).toBe('DELETE');
    expect(requests[0].url.pathname).toBe('/drive/v3/files/folder-1/permissions/0812');
    // Access Drive kept is not gone: the caller must hear the failure, not a quiet false.
    await expect(api.deletePermission('folder-1', '0813')).rejects.toMatchObject({ status: 403 });
    await expect(api.deletePermission('folder-1', '0814')).rejects.toMatchObject({ status: 500 });
  });

  it("finds an address's permission id through Drive v2, and nothing when Drive knows none", async () => {
    const { api, requests } = stubGoogle((request) =>
      request.url.pathname.includes('morgan.fixture') ? { status: 200, body: { id: '0812' } } : { status: 404 },
    );
    expect(await api.permissionId('morgan.fixture@gmail.com')).toBe('0812');
    expect(await api.permissionId('nobody@nowhere.example')).toBeUndefined();
    expect(requests[0].url.origin).toBe('https://www.googleapis.com');
    expect(requests[0].url.pathname).toBe('/drive/v2/permissionIds/morgan.fixture%40gmail.com');
  });

  it("lists a file's pending access requests across pages", async () => {
    const proposal = {
      fileId: 'doc-1',
      proposalId: 'ap-1',
      requesterEmailAddress: 'remy@acme.example',
      recipientEmailAddress: 'juno@northwind.example',
      requestMessage: 'Could I see the agenda?',
      createTime: '2026-10-09T08:00:00.000Z',
      rolesAndViews: [{ role: 'reader' }],
    };
    const { api, requests } = stubGoogle((request) =>
      request.url.searchParams.get('pageToken') === null
        ? { status: 200, body: { accessProposals: [proposal], nextPageToken: 'p2' } }
        : { status: 200, body: {} },
    );
    expect(await api.listAccessProposals('doc-1')).toEqual([proposal]);
    expect(requests.map((request) => request.url.pathname)).toEqual([
      '/drive/v3/files/doc-1/accessproposals',
      '/drive/v3/files/doc-1/accessproposals',
    ]);
  });

  it("lists a file's comments across pages, with whom each is for and never who wrote it", async () => {
    const assigned = {
      id: 'c-1',
      content: '+juno@northwind.example please update the totals',
      resolved: false,
      modifiedTime: '2026-10-10T08:00:00.000Z',
      assigneeEmailAddress: 'juno@northwind.example',
      mentionedEmailAddresses: ['juno@northwind.example'],
      replies: [{ content: 'The total is twelve.' }],
    };
    const { api, requests } = stubGoogle((request) =>
      request.url.searchParams.get('pageToken') === null
        ? {
            status: 200,
            body: {
              comments: [
                {
                  ...assigned,
                  replies: [...assigned.replies, { content: 'Deleted', deleted: true }],
                  author: { displayName: 'Remy Vance', me: false },
                },
                { id: 'c-2', content: 'Looks good', resolved: true },
                { content: 'no id' },
              ],
              nextPageToken: 'p2',
            },
          }
        : { status: 200, body: {} },
    );
    expect(await api.listComments('doc-1')).toEqual([assigned, { id: 'c-2', content: 'Looks good', resolved: true }]);
    expect(requests.map((request) => request.url.pathname)).toEqual([
      '/drive/v3/files/doc-1/comments',
      '/drive/v3/files/doc-1/comments',
    ]);
    expect(requests[0].url.searchParams.get('fields')).toBe(
      'nextPageToken,comments(id,content,htmlContent,quotedFileContent(mimeType,value),replies(id,content,htmlContent,deleted,action,modifiedTime,assigneeEmailAddress,mentionedEmailAddresses),resolved,createdTime,modifiedTime,assigneeEmailAddress,mentionedEmailAddresses)',
    );
    expect(requests[0].url.searchParams.get('includeDeleted')).toBeNull();
    expect(requests[1].url.searchParams.get('pageToken')).toBe('p2');
  });

  it('creates comment replies and resolve actions, and exports PDFs with a strict byte cap', async () => {
    const { api, requests } = stubGoogle(() => ({
      status: 200,
      body: { id: 'reply-1', content: 'Updated.', action: 'resolve', modifiedTime: '2026-10-10T09:00:00.000Z' },
    }));
    expect(await api.createCommentReply('doc-1', 'c-1', { content: 'Updated.', action: 'resolve' })).toEqual({
      id: 'reply-1',
      content: 'Updated.',
      action: 'resolve',
      modifiedTime: '2026-10-10T09:00:00.000Z',
    });
    expect(requests[0].method).toBe('POST');
    expect(requests[0].url.pathname).toBe('/drive/v3/files/doc-1/comments/c-1/replies');
    expect(requests[0].body).toEqual({ content: 'Updated.', action: 'resolve' });

    const pdfApi = createDriveApi({
      token: async () => 'tok',
      fetch: async () => new Response(Buffer.from('%PDF-1.4\nbody'), { status: 200 }),
    });
    const bytes = await pdfApi.exportFile('doc-1', 'application/pdf', { maxBytes: 1024 });
    expect(bytes.toString('utf8')).toBe('%PDF-1.4\nbody');
    await expect(pdfApi.exportFile('doc-1', 'application/pdf', { maxBytes: 4 })).rejects.toMatchObject({
      status: 403,
      reason: 'exportSizeLimitExceeded',
    });

    let cancelled = false;
    const declaredOversizeApi = createDriveApi({
      token: async () => 'tok',
      fetch: async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array([1, 2, 3]));
            },
            cancel() {
              cancelled = true;
              throw new Error('stream close failure');
            },
          }),
          { status: 200, headers: { 'content-length': '999999' } },
        ),
    });
    await expect(declaredOversizeApi.exportFile('doc-1', 'application/pdf', { maxBytes: 100 })).rejects.toMatchObject({
      status: 403,
      reason: 'exportSizeLimitExceeded',
    });
    expect(cancelled).toBe(true);
  });

  it('refuses an unreadable answer rather than guessing', async () => {
    const { api } = stubGoogle(() => ({ status: 200, body: { name: 'no id' } }));
    await expect(api.getFile('folder-1')).rejects.toMatchObject({ name: 'GoogleApiError', status: 502 });
    await expect(api.createFile({ name: 'x', mimeType: FOLDER_MIME_TYPE })).rejects.toMatchObject({ status: 502 });
  });
});

describe('Google refusing a share', () => {
  it("is final for an address Google will not share with: no Google account, or the sharing policy's no", async () => {
    const noAccount = driveError(
      400,
      'invalidSharingRequest',
      'Bad Request. User message: "There is no Google account associated with this email address."',
    );
    const policy = driveError(403, 'shareOutNotPermitted', 'Sharing outside the organization is not allowed.');
    for (const answer of [noAccount, policy]) {
      const { api } = stubGoogle(() => answer);
      const error: unknown = await api
        .createPermission('folder-1', { emailAddress: 'morgan@nowhere.example', role: 'writer' })
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(GoogleApiError);
      expect(isShareRefusal(error)).toBe(true);
    }
  });

  it("carries Google's reason with the error", async () => {
    const { api } = stubGoogle(() => driveError(400, 'invalidSharingRequest', 'Bad Request.'));
    await expect(
      api.createPermission('folder-1', { emailAddress: 'morgan@nowhere.example', role: 'writer' }),
    ).rejects.toMatchObject({ status: 400, reason: 'invalidSharingRequest' });
  });

  it('is never a rate limit, a server error, an expired token, or no answer at all', async () => {
    const answers = [
      driveError(
        403,
        'sharingRateLimitExceeded',
        'Rate limit exceeded. User message: "Sorry, you have exceeded your sharing quota."',
      ),
      driveError(403, 'userRateLimitExceeded', 'User rate limit exceeded.'),
      driveError(429, 'rateLimitExceeded', 'Rate limit exceeded.'),
      driveError(503, 'backendError', 'Backend Error'),
      driveError(401, 'authError', 'Invalid Credentials'),
    ];
    for (const answer of answers) {
      const { api } = stubGoogle(() => answer);
      const error: unknown = await api
        .createPermission('folder-1', { emailAddress: 'morgan.fixture@gmail.com', role: 'writer' })
        .catch((caught: unknown) => caught);
      expect(error, JSON.stringify(answer)).toBeInstanceOf(GoogleApiError);
      expect(isShareRefusal(error), JSON.stringify(answer)).toBe(false);
    }
    const unreachable = createDriveApi({
      token: async () => 'host-drive-token',
      fetch: (async () => {
        throw new TypeError('fetch failed');
      }) as typeof globalThis.fetch,
    });
    const error: unknown = await unreachable
      .createPermission('folder-1', { emailAddress: 'morgan.fixture@gmail.com', role: 'writer' })
      .catch((caught: unknown) => caught);
    expect(error).toMatchObject({ status: 0 });
    expect(isShareRefusal(error)).toBe(false);
    expect(isShareRefusal(new Error('not from Google'))).toBe(false);
  });
});
