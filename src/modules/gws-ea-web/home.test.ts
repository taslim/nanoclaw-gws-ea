import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { closeDb, getDb, initTestDb, runMigrations } from '../../db/index.js';
import { DENY, defineGuardedAction, type GuardActor } from '../../guard/index.js';
import '../gws-ea-profile/index.js';
import { createHomePageHandler, homePageGuard } from './home.js';
import { principalPages, type AttentionItem, type PrincipalPageMount, type WebMountPath } from './mounts.js';

const HOST = 'remy.example.test';
const PRINCIPAL = 'morgan@example.test';
const linkGuard = defineGuardedAction({ action: 'test.home-link', decide: () => DENY('test') });
let server: Server;
let port: number;
let pages: PrincipalPageMount[];

function page(
  name: string,
  mountPath: WebMountPath,
  title: string,
  facts: Pick<PrincipalPageMount, 'summary' | 'attention' | 'icon'> = {},
): PrincipalPageMount {
  return {
    name,
    audience: 'principal',
    path: mountPath,
    methods: ['GET'],
    title,
    ...facts,
    linkGuard,
    handler: () => () => undefined,
  };
}

function held(title: string, index: number): AttentionItem {
  return {
    title,
    detail: `Link · Expires ${index}:30 PM`,
    href: `/apps/held/h${index}`,
    action: 'Review',
    app: { name: 'Link', logo: 'link' },
    urgent: true,
  };
}

/** The markup of the Needs you section, or undefined when Home shows none. */
function needsYou(body: string): string | undefined {
  return /<section class="section home-needs"[^>]*>[^]*?<\/section>/u.exec(body)?.[0];
}

interface Reply {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}
function request(identity: string, route = '/', method = 'GET', host = HOST): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest(
      { hostname: '127.0.0.1', port, method, path: route, headers: { host, 'cf-access-jwt-assertion': identity } },
      (response) => {
        let output = '';
        response.on('data', (chunk: Buffer) => {
          output += chunk.toString();
        });
        response.on('end', () =>
          resolve({ status: response.statusCode ?? 0, headers: response.headers, body: output }),
        );
      },
    );
    outgoing.on('error', reject);
    outgoing.end();
  });
}

beforeEach(async () => {
  await runMigrations(await initTestDb());
  await getDb().run(
    'INSERT INTO gws_ea_principal_addresses(email,added_at) VALUES(?,?)',
    PRINCIPAL,
    new Date().toISOString(),
  );
  await getDb().run("UPDATE gws_ea_profile SET assistant_first_name = 'Juno', assistant_last_name = 'Hale'");
  pages = [
    page('home', '/', 'Home', { icon: 'home' }),
    page('logins', '/logins', 'Logins', { icon: 'key', summary: async () => ({ line: '2 logins' }) }),
    page('apps', '/apps', 'Apps <beta>', {
      summary: async () => {
        throw new Error('store unreadable');
      },
    }),
  ];
  server = createServer(
    createHomePageHandler({
      hostname: HOST,
      identity: async (incoming) => {
        const identity = incoming.headers['cf-access-jwt-assertion'];
        return typeof identity === 'string' && identity ? identity : undefined;
      },
      pages: () => pages,
    }),
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No test server port');
  port = address.port;
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await closeDb();
});

it('shows the assistant’s name and a tile for every other page, and a failing summary leaves only the title', async () => {
  const response = await request(PRINCIPAL);
  expect(response.status).toBe(200);
  expect(response.headers['cache-control']).toBe('no-store, no-transform');
  expect(response.headers['content-security-policy']).toMatch(/script-src 'nonce-[\w-]+'.*frame-ancestors 'none'/u);
  expect(response.body).toContain('<h1 class="display">Juno Hale</h1>');
  expect(response.body).toContain('<title>Home · Juno Hale</title>');
  expect(response.body).toMatch(
    /<a class="page-tile" href="\/logins" data-navigation>[^]*?<span class="page-tile-title">Logins<\/span><span class="page-tile-line">2 logins<\/span><\/span>/u,
  );
  expect(response.body).toMatch(
    /<a class="page-tile" href="\/apps" data-navigation>[^]*?<span class="page-tile-title">Apps &lt;beta&gt;<\/span><\/span>/u,
  );
  expect(response.body).not.toContain('store unreadable');
  expect(response.body).not.toContain('class="page-tile" href="/"');
  expect(needsYou(response.body)).toBeUndefined();
  expect(response.body).toContain(
    '<a class="shell-name" href="/" data-navigation><span class="shell-mark" aria-hidden="true">J</span><span>Juno Hale</span></a>',
  );
  expect(response.body).toMatch(
    /<a href="\/" data-navigation aria-current="page"><svg class="icon tab-icon"[^]*?<\/svg><span>Home<\/span><\/a>/u,
  );
  expect(response.body).toMatch(
    /<a href="\/apps" data-navigation><svg class="icon tab-icon"[^]*?<\/svg><span>Apps &lt;beta&gt;<\/span><\/a>/u,
  );
});

it('draws the apps a page names on its tile', async () => {
  pages[2] = page('apps', '/apps', 'Apps', {
    summary: async () => ({
      line: '5 apps',
      apps: [
        { name: 'Notion', logo: 'notion' },
        { name: 'Ledgerly <x>' },
        { name: 'Link', logo: 'link' },
        { name: 'Shop', logo: 'shop' },
        { name: 'Todoist', logo: 'todoist' },
      ],
    }),
  });
  const tile =
    /<a class="page-tile has-apps" href="\/apps"[^]*?<\/a>/u.exec((await request(PRINCIPAL)).body)?.[0] ?? '';
  expect(tile.match(/class="app-icon app-icon-32/gu)).toHaveLength(4);
  expect(tile).toContain('<span class="app-icon app-icon-32 app-icon-initial" aria-hidden="true">L</span>');
  expect(tile).toContain(
    '<span class="app-icon app-icon-32" data-light aria-hidden="true"><svg width="32" height="32"',
  );
  expect(tile).not.toContain('#E44332');
  expect(tile).toContain('<span class="page-tile-line">5 apps</span>');
});

it('lists what needs the principal from every page under Needs you, with one action each, and counts it in the navigation', async () => {
  pages[2] = page('apps', '/apps', 'Apps', {
    attention: async () => [
      held('Send <invoice>', 4),
      {
        title: 'Ledgerly',
        detail: 'Needs reconnecting',
        href: '/apps/app/l/connect',
        action: 'Reconnect',
        app: { name: 'Ledgerly' },
      },
    ],
  });
  const body = (await request(PRINCIPAL)).body;
  const section = needsYou(body) ?? '';
  expect(section).toContain('<h2 class="section-title" id="needs-you">Needs you</h2>');
  const items = section.match(/<a class="attention-item"[^]*?<\/a>/gu) ?? [];
  expect(items).toHaveLength(2);
  expect(items[0]).toContain('href="/apps/held/h4" data-navigation data-attention');
  expect(items[0]).toContain('<span class="attention-title">Send &lt;invoice&gt;</span>');
  expect(items[0]).toContain('<span class="attention-detail">Link · Expires 4:30 PM</span>');
  expect(items[0]).toContain('button-primary attention-action">Review</span>');
  expect(items[0]).toContain('<svg width="40" height="40"');
  expect(items[1]).toContain('button-secondary attention-action">Reconnect</span>');
  expect(items[1]).toContain('app-icon-initial" aria-hidden="true">L</span>');
  expect(body).toMatch(
    /<a href="\/apps" data-navigation><svg class="icon tab-icon"[^]*?<\/svg><span>Apps<\/span><span class="nav-count"><span aria-hidden="true">2<\/span><span class="sr-only">, 2 need you<\/span><\/span><\/a>/u,
  );
  expect(/<li><a href="\/logins"[^]*?<\/li>/u.exec(body)?.[0]).not.toContain('class="nav-count"');
});

it('shows at most four items from one page and links to the rest', async () => {
  pages[2] = page('apps', '/apps', 'Apps', {
    attention: async () => [1, 2, 3, 4, 5, 6].map((index) => held(`Request ${index}`, index)),
  });
  const section = needsYou((await request(PRINCIPAL)).body) ?? '';
  expect(section.match(/data-attention/gu)).toHaveLength(4);
  expect(section).not.toContain('Request 5');
  expect(section).toMatch(/<a class="attention-more" href="\/apps" data-navigation>2 more in Apps<svg/u);
});

it('does not let a page whose facts never settle hold the home page back, or a failing one break it', async () => {
  let asked = 0;
  const never = <T>(): Promise<T> => {
    asked++;
    return new Promise<T>(() => undefined);
  };
  pages[1] = page('logins', '/logins', 'Logins', { summary: never, attention: never });
  pages[2] = page('apps', '/apps', 'Apps', {
    attention: async () => {
      throw new Error('approvals unreadable');
    },
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const pending = request(PRINCIPAL);
    await vi.waitFor(() => expect(asked).toBe(2));
    await vi.advanceTimersByTimeAsync(3000);
    const response = await pending;
    expect(response.status).toBe(200);
    expect(response.body).toMatch(
      /<a class="page-tile" href="\/logins" data-navigation>[^]*?<span class="page-tile-title">Logins<\/span><\/span>/u,
    );
    expect(needsYou(response.body)).toBeUndefined();
    expect(response.body).not.toContain('class="nav-count"');
    expect(response.body).not.toContain('approvals unreadable');
  } finally {
    vi.useRealTimers();
  }
});

it('says so when there are no other pages', async () => {
  pages = [pages[0]];
  expect((await request(PRINCIPAL)).body).toContain('<h2>Nothing here yet</h2>');
});

it('shows navigation only to the principal', async () => {
  for (const identity of ['', 'reader@example.test', 'morgan+tag@example.test']) {
    const response = await request(identity);
    expect(response.status).toBe(404);
    expect(response.body).toBe('');
  }
  expect((await request(PRINCIPAL, '/', 'GET', `${HOST}:443`)).status).toBe(404);
  for (const [route, method] of [
    ['/?view=all', 'GET'],
    ['/', 'POST'],
  ])
    expect((await request(PRINCIPAL, route, method)).status).toBe(404);
  const head = await request(PRINCIPAL, '/', 'HEAD');
  expect(head.status).toBe(200);
  expect(head.body).toBe('');
});

it('lets only main obtain the home link', async () => {
  await getDb().run(
    "INSERT INTO agent_groups(id,name,folder,created_at) VALUES('ag-main','Main','main',?),('ag-other','Other','other',?)",
    new Date().toISOString(),
    new Date().toISOString(),
  );
  await getDb().run("UPDATE gws_ea_profile SET principal_first_name = 'Morgan', main_agent_group_id = 'ag-main'");
  const decide = async (actor: GuardActor): Promise<string> =>
    (await homePageGuard.decide({ actor, payload: {} })).effect;
  expect(await decide({ kind: 'agent', agentGroupId: 'ag-main' })).toBe('allow');
  expect(await decide({ kind: 'agent', agentGroupId: 'ag-other' })).toBe('deny');
  expect(await decide({ kind: 'human', userId: 'whatsapp:morgan' })).toBe('deny');
});

it('is registered by the web module itself at the root', async () => {
  await import('./index.js');
  expect(principalPages().find(({ path }) => path === '/')).toMatchObject({
    name: 'home',
    title: 'Home',
    methods: ['GET', 'HEAD'],
    linkGuard: homePageGuard,
  });
});
