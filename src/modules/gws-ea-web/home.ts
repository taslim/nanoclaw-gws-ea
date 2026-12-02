import type { RequestListener } from 'node:http';
import { ALLOW, DENY, defineGuardedAction } from '../../guard/index.js';
import { getMainAgentGroupId } from '../gws-ea-profile/db.js';
import type { WebIdentity } from './access.js';
import {
  escapeHtml,
  icon,
  isPrincipalRequest,
  pageNonce,
  readShell,
  refuse,
  renderAppIcon,
  renderEmptyState,
  renderIconTile,
  renderPageHeader,
  renderPrincipalPage,
  sendPage,
  sendUnavailable,
} from './kit/index.js';
import {
  pageAttention,
  principalPages,
  withinWait,
  type AttentionItem,
  type PageSummary,
  type PrincipalPageMount,
} from './mounts.js';

/** More than this from one page reads as a backlog, which that page itself lays out better. */
const ATTENTION_PER_PAGE = 4;
const TILE_APPS = 4;

export const homePageGuard = defineGuardedAction({
  action: 'gws_ea_web.home_page',
  async decide({ actor }) {
    return actor.kind === 'agent' && actor.agentGroupId === (await getMainAgentGroupId())
      ? ALLOW("Main asks for the principal's home page.")
      : DENY("Only main may obtain the principal's home page.");
  },
});

interface HomePage {
  readonly mount: PrincipalPageMount;
  readonly attention: readonly AttentionItem[];
  readonly summary: PageSummary | undefined;
}

function attentionItem(item: AttentionItem, page: PrincipalPageMount): string {
  const lead = item.app ? renderAppIcon({ ...item.app, size: 40 }) : renderIconTile(page.icon ?? 'apps');
  const action = `<span class="button button-row ${item.urgent ? 'button-primary' : 'button-secondary'} attention-action">${escapeHtml(item.action)}</span>`;
  return `<li><a class="attention-item" href="${escapeHtml(item.href)}" data-navigation data-attention>${lead}<span class="attention-text"><span class="attention-title">${escapeHtml(item.title)}</span><span class="attention-detail">${escapeHtml(item.detail)}</span></span>${action}${icon('arrow', 'attention-chevron')}</a></li>`;
}

function needsYou(pages: readonly HomePage[]): string {
  const items = pages.flatMap(({ mount, attention }) =>
    attention.slice(0, ATTENTION_PER_PAGE).map((item) => attentionItem(item, mount)),
  );
  if (items.length === 0) return '';
  const more = pages
    .filter(({ attention }) => attention.length > ATTENTION_PER_PAGE)
    .map(
      ({ mount, attention }) =>
        `<a class="attention-more" href="${escapeHtml(mount.path)}" data-navigation>${attention.length - ATTENTION_PER_PAGE} more in ${escapeHtml(mount.title)}${icon('arrow')}</a>`,
    )
    .join('');
  return `<section class="section home-needs" aria-labelledby="needs-you"><h2 class="section-title" id="needs-you">Needs you</h2><ul class="attention">${items.join('')}</ul>${more}</section>`;
}

function pageTile({ mount, summary }: HomePage): string {
  const apps = summary?.apps?.slice(0, TILE_APPS) ?? [];
  const cluster = apps.length
    ? `<span class="page-tile-apps">${apps.map((app) => renderAppIcon({ ...app, size: 32 })).join('')}</span>`
    : '';
  const line = summary?.line.trim();
  return `<a class="page-tile${cluster ? ' has-apps' : ''}" href="${escapeHtml(mount.path)}" data-navigation>${renderIconTile(mount.icon ?? 'apps')}${cluster}<span class="page-tile-text"><span class="page-tile-title">${escapeHtml(mount.title)}</span>${line ? `<span class="page-tile-line">${escapeHtml(line)}</span>` : ''}</span>${icon('arrow', 'page-tile-chevron')}</a>`;
}

function homeContent(assistantName: string, pages: readonly HomePage[]): string {
  const heading = renderPageHeader({ title: assistantName, display: true });
  if (pages.length === 0) return `${heading}${renderEmptyState('Nothing here yet', 'apps')}`;
  return `${heading}${needsYou(pages)}<nav class="home-pages" aria-label="Your pages">${pages.map(pageTile).join('')}</nav>`;
}

/*
 * Needs you is a grid of lifted cards on a desktop, each with its one action, and a stack of rows on a phone,
 * where the whole row is the action. The pages are wide tiles on a desktop and rows on a phone.
 */
const HOME_STYLE = `
.home-needs { margin-bottom: 48px; }
.attention { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; padding: 0; list-style: none; }
.attention-item {
  display: flex;
  align-items: center;
  gap: 16px;
  height: 100%;
  min-height: 88px;
  padding: 20px;
  border-radius: 20px;
  background: var(--surface);
  box-shadow: var(--shadow-float);
  transition: transform .14s var(--ease-out), box-shadow .2s ease;
}
.attention-item:active { transform: scale(.99); }
.attention-text { display: flex; flex: 1; flex-direction: column; gap: 3px; min-width: 0; }
.attention-title { font: var(--t-card); letter-spacing: -.015em; overflow-wrap: anywhere; }
.attention-detail { color: var(--muted); font: var(--t-secondary); overflow-wrap: anywhere; }
.attention-action { flex-shrink: 0; }
.attention-chevron { display: none; width: 16px; height: 16px; color: var(--faint); }
.attention-more { display: inline-flex; align-items: center; gap: 4px; min-height: 36px; margin-top: 12px; color: var(--muted); font-size: 14px; font-weight: 500; }
.attention-more .icon { width: 16px; height: 16px; }

.home-pages { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; }
.page-tile {
  --tile-surface: var(--fill);
  position: relative;
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  grid-template-areas: "icon chevron" "text text";
  align-content: space-between;
  gap: 40px 16px;
  min-height: 184px;
  padding: 24px;
  border-radius: 20px;
  background: var(--tile-surface);
  transition: background-color .15s ease, transform .14s var(--ease-out);
}
.page-tile:active { transform: scale(.99); }
.page-tile > .icon-tile, .page-tile-apps { grid-area: icon; justify-self: start; }
.page-tile.has-apps > .icon-tile { display: none; }
.page-tile-apps { display: flex; padding-left: 3px; }
.page-tile-apps .app-icon { box-shadow: 0 0 0 3px var(--tile-surface); transition: box-shadow .15s ease; }
.page-tile-apps .app-icon + .app-icon { margin-left: -6px; }
.page-tile-text { grid-area: text; display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.page-tile-title { font: var(--t-card); font-size: 20px; letter-spacing: -.02em; }
.page-tile-line { color: var(--muted); font-size: 14px; line-height: 1.4; font-variant-numeric: tabular-nums; }
.page-tile-chevron { grid-area: chevron; width: 18px; height: 18px; color: var(--faint); transition: transform .2s var(--ease-out), color .15s ease; }
@media (hover: hover) and (pointer: fine) {
  .attention-item:hover { box-shadow: var(--shadow-pop); }
  .page-tile:hover { --tile-surface: var(--fill-hover); }
  .page-tile:hover .page-tile-chevron { color: var(--icon); transform: translateX(2px); }
  .attention-more:hover { color: var(--text); }
}
@media (max-width: 1023px) {
  .attention { grid-template-columns: minmax(0, 1fr); gap: 12px; }
}
@media (max-width: 719px) {
  .home-needs { margin-bottom: 32px; }
  .attention, .home-pages { display: flex; flex-direction: column; gap: 2px; }
  .attention > li, .home-pages > .page-tile { border-radius: 6px; }
  .attention > li:first-child, .home-pages > .page-tile:first-child { border-top-left-radius: 20px; border-top-right-radius: 20px; }
  .attention > li:last-child, .home-pages > .page-tile:last-child { border-bottom-left-radius: 20px; border-bottom-right-radius: 20px; }
  .attention-item {
    min-height: 64px;
    padding: 12px 16px;
    gap: 14px;
    border-radius: inherit;
    background: var(--fill);
    box-shadow: none;
  }
  .attention-item:active, .page-tile:active { transform: none; background: var(--fill-hover); transition: none; }
  .attention-title { font: var(--t-row); letter-spacing: -.01em; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .attention-detail { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .attention-action { display: none; }
  .attention-chevron { display: block; }
  .page-tile { display: flex; align-items: center; gap: 14px; min-height: 64px; padding: 12px 16px; }
  .page-tile.has-apps > .icon-tile { display: grid; }
  .page-tile-apps { display: none; }
  .page-tile-text { flex: 1; gap: 1px; }
  .page-tile-title { font: var(--t-row); letter-spacing: -.01em; }
  .page-tile-chevron { width: 16px; height: 16px; }
}
`;

interface HomePageOptions {
  readonly hostname: string;
  readonly identity: WebIdentity;
  readonly pages?: () => readonly PrincipalPageMount[];
}

export function createHomePageHandler(options: HomePageOptions): RequestListener {
  const pages = options.pages ?? principalPages;
  return (request, response) => {
    const serve = async (): Promise<void> => {
      if ((request.method !== 'GET' && request.method !== 'HEAD') || request.url !== '/') return refuse(response);
      if (!(await isPrincipalRequest(request, options.hostname, options.identity))) return refuse(response);
      const registered = pages();
      const listed = registered.filter(({ path }) => path !== '/');
      const homePages = await Promise.all(
        listed.map(async (mount): Promise<HomePage> => {
          const { summary } = mount;
          const [attention, read] = await Promise.all([
            pageAttention(mount),
            summary ? withinWait(() => summary()) : undefined,
          ]);
          return { mount, attention, summary: read };
        }),
      );
      const shell = await readShell(
        registered,
        new Map(homePages.map(({ mount, attention }) => [mount.path, attention.length])),
      );
      const nonce = pageNonce();
      sendPage(response, {
        status: 200,
        nonce,
        body:
          request.method === 'HEAD'
            ? undefined
            : renderPrincipalPage(
                {
                  shell,
                  page: '/',
                  title: 'Home',
                  view: 'home',
                  outcome: '',
                  error: false,
                  content: homeContent(shell.assistantName, homePages),
                  style: HOME_STYLE,
                },
                nonce,
              ),
      });
    };
    void serve().catch((_error: unknown) => {
      if (response.headersSent) response.destroy();
      else sendUnavailable(response);
    });
  };
}

export const homeWebMount: PrincipalPageMount = {
  name: 'home',
  audience: 'principal',
  path: '/',
  methods: ['GET', 'HEAD'],
  title: 'Home',
  icon: 'home',
  linkGuard: homePageGuard,
  handler: (config, identity) => createHomePageHandler({ hostname: config.hostname, identity }),
};
