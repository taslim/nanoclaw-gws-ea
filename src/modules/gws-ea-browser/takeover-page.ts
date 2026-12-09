import type { RequestListener } from 'node:http';

import { TIMEZONE } from '../../config.js';
import { getDb } from '../../db/connection.js';
import { formatLocalTime } from '../../timezone.js';
import type { WebIdentity } from '../gws-ea-web/access.js';
import {
  handle,
  InvalidSubmission,
  isPrincipalRequest,
  pageHeaders,
  pageNonce,
  readShell,
  readSubmission,
  refuse,
  sameOriginJson,
  sendPage,
  type Shell,
} from '../gws-ea-web/kit/index.js';
import { registrableSite } from './commit-classifier.js';
import { settleActiveTakeover, takeoverCardResolution } from './takeover-approval.js';
import { renderTakeoverPage, type ActiveTakeoverRow, type TakeoverPageState } from './takeover-page-view.js';
import { stripUnsafeChars, TAKEOVER_ID_PATTERN, TAKEOVER_ID_SOURCE, takeoverSessions } from './takeover-session.js';
import {
  getChallengeStopByTakeoverId,
  listActiveTakeovers,
  type ActiveTakeoverTerminalStatus,
  type ChallengeStop,
  type SettleTakeoverResult,
} from './takeover-store.js';
import { loadPrincipalClock, type PrincipalClock } from './watch-policy.js';

const DETAIL_ROUTE = new RegExp(`^\\/browser\\/(${TAKEOVER_ID_SOURCE})$`, 'u');
const STATUS_ROUTE = new RegExp(`^\\/browser\\/(${TAKEOVER_ID_SOURCE})\\/status$`, 'u');
const ACTION_ROUTE = new RegExp(`^\\/browser\\/(${TAKEOVER_ID_SOURCE})\\/(hand-back|cancel)$`, 'u');

export interface TakeoverPageHandlerOptions {
  readonly hostname: string;
  readonly identity: WebIdentity;
  readonly hasLiveSession?: (takeoverId: string) => boolean;
  readonly settle?: (stopId: string, targetStatus: ActiveTakeoverTerminalStatus) => Promise<SettleTakeoverResult>;
  readonly readShell?: () => Promise<Shell>;
}

async function safePrincipalClock(): Promise<PrincipalClock> {
  /* eslint-disable no-catch-all/no-catch-all -- fall back to install timezone when whereabouts tables are absent */
  try {
    return await loadPrincipalClock();
  } catch {
    return () => TIMEZONE;
  }
  /* eslint-enable no-catch-all/no-catch-all */
}

function formatPrincipalInstantWith(clock: PrincipalClock, isoInstant: string | null): string {
  if (!isoInstant) return '';
  return formatLocalTime(isoInstant, clock(isoInstant));
}

export function formatRemainingTime(isoInstant: string | null, nowMs: number): string {
  if (!isoInstant) return '';
  const targetMs = Date.parse(isoInstant);
  if (!Number.isFinite(targetMs)) return '';
  const remainingMs = targetMs - nowMs;
  if (remainingMs <= 0) return 'Expiring now';
  if (remainingMs < 60_000) return '< 1m left';
  return `${Math.ceil(remainingMs / 60_000)}m left`;
}

async function formatPrincipalInstant(isoInstant: string | null): Promise<string> {
  if (!isoInstant) return '';
  return formatPrincipalInstantWith(await safePrincipalClock(), isoInstant);
}

function parseSafeDisplayAddress(stop: ChallengeStop): {
  readonly host: string;
  readonly path: string;
  readonly siteChanged: boolean;
} {
  const raw = stop.fallback_url || stop.url;
  if (!URL.canParse(raw)) {
    return { host: stripUnsafeChars(stop.site), path: '', siteChanged: false };
  }
  const parsed = new URL(raw);
  const host = stripUnsafeChars(parsed.hostname);
  const pathText = stripUnsafeChars(`${parsed.pathname}${parsed.search}`);
  const currentSite = registrableSite(raw);
  return {
    host: host || stripUnsafeChars(stop.site),
    path: pathText,
    siteChanged: currentSite !== undefined && currentSite !== stop.site,
  };
}

async function loadActiveRows(hasLiveSession: (id: string) => boolean): Promise<ActiveTakeoverRow[]> {
  const stops = await listActiveTakeovers(getDb());
  const validStops = stops.filter(
    (stop): stop is ChallengeStop & { readonly takeover_id: string } =>
      stop.takeover_id !== null && TAKEOVER_ID_PATTERN.test(stop.takeover_id),
  );
  if (validStops.length === 0) return [];
  const clock = validStops.some((stop) => stop.expires_at !== null) ? await safePrincipalClock() : undefined;
  const nowMs = Date.now();
  return validStops.map((stop) => ({
    takeoverId: stop.takeover_id,
    site: stripUnsafeChars(stop.site),
    expiresLabel: clock ? formatPrincipalInstantWith(clock, stop.expires_at) : '',
    remainingLabel: formatRemainingTime(stop.expires_at, nowMs),
    live: hasLiveSession(stop.takeover_id),
  }));
}

function outcomeMessageForSettlement(
  settled: SettleTakeoverResult,
  current: ChallengeStop,
  assistantFirstName: string,
): string {
  const status = settled.transitioned ? settled.outcome : current.status;
  const site = stripUnsafeChars(current.site).replace(/^www\./u, '');
  const subject = assistantFirstName === 'Your assistant' ? 'Your assistant' : assistantFirstName;
  switch (status) {
    case 'handed_back':
      return `${subject} picked up where you left off on ${site}.`;
    case 'cancelled':
      return `${subject} stopped waiting on ${site}.`;
    default:
      return takeoverCardResolution(status);
  }
}

/** Serves the principal-only `/browser` mount; re-checks verified principal identity on every request. */
export function createTakeoverPageHandler(options: TakeoverPageHandlerOptions): RequestListener {
  const hasLiveSession = options.hasLiveSession ?? ((id: string) => takeoverSessions.hasLiveSession(id));
  const settle =
    options.settle ?? ((stopId: string, target: ActiveTakeoverTerminalStatus) => settleActiveTakeover(stopId, target));
  const loadShell = options.readShell ?? readShell;

  return (request, response) => {
    const serve = async (): Promise<void> => {
      const route = (request.url ?? '').split('?', 1)[0];
      const method = request.method ?? '';

      const statusMatch = STATUS_ROUTE.exec(route);
      if (statusMatch) {
        if (method !== 'GET') return refuse(response);
        const secFetchSite = request.headers['sec-fetch-site'];
        if (secFetchSite !== undefined && secFetchSite !== 'same-origin') return refuse(response);
        if (!(await isPrincipalRequest(request, options.hostname, options.identity))) return refuse(response);
        const takeoverId = statusMatch[1];
        const stop = await getChallengeStopByTakeoverId(getDb(), takeoverId);
        if (!stop) return refuse(response);
        const live = stop.status === 'active' && hasLiveSession(takeoverId);
        const payload = live
          ? { state: 'active', status: 'active', expiresAt: stop.expires_at }
          : { state: 'ended', status: stop.status === 'active' ? 'disconnected' : stop.status };
        response.writeHead(200, {
          ...pageHeaders(),
          'content-type': 'application/json; charset=utf-8',
          'cross-origin-resource-policy': 'same-origin',
        });
        response.end(JSON.stringify(payload));
        return;
      }

      const actionMatch = ACTION_ROUTE.exec(route);
      if (actionMatch) {
        if (method !== 'POST') return refuse(response);
        if (!(await isPrincipalRequest(request, options.hostname, options.identity))) return refuse(response);
        if (!sameOriginJson(request, options.hostname)) return refuse(response);
        const data = await readSubmission(request);
        const keys = Object.keys(data);
        if (keys.some((key) => key !== 'from')) throw new InvalidSubmission();
        if (data.from !== undefined && data.from !== 'list' && data.from !== 'detail') throw new InvalidSubmission();

        const takeoverId = actionMatch[1];
        const action = actionMatch[2];
        const stop = await getChallengeStopByTakeoverId(getDb(), takeoverId);
        if (!stop) return refuse(response);

        const shell = await loadShell();
        const targetStatus: ActiveTakeoverTerminalStatus = action === 'hand-back' ? 'handed_back' : 'cancelled';
        const settled = await settle(stop.id, targetStatus);
        const fresh = (await getChallengeStopByTakeoverId(getDb(), takeoverId)) ?? stop;
        const outcome = outcomeMessageForSettlement(settled, fresh, shell.assistantFirstName);
        const nonce = pageNonce();

        if (action === 'cancel' && data.from === 'list') {
          const active = await loadActiveRows(hasLiveSession);
          const state: TakeoverPageState = { view: { kind: 'list', active }, outcome, error: false };
          sendPage(response, {
            status: 200,
            nonce,
            location: '/browser',
            saved: true,
            body: renderTakeoverPage(state, shell, nonce),
          });
          return;
        }

        const endedLabel = await formatPrincipalInstant(fresh.ended_at ?? new Date().toISOString());
        const state: TakeoverPageState = {
          view: {
            kind: 'ended',
            item: {
              takeoverId,
              site: stripUnsafeChars(fresh.site),
              status: fresh.status === 'active' ? targetStatus : fresh.status,
              endedLabel,
            },
          },
          outcome,
          error: false,
        };
        sendPage(response, {
          status: 200,
          nonce,
          location: `/browser/${takeoverId}`,
          saved: true,
          body: renderTakeoverPage(state, shell, nonce),
        });
        return;
      }

      if (method !== 'GET' && method !== 'HEAD') return refuse(response);
      if (route !== '/browser' && !DETAIL_ROUTE.test(route)) return refuse(response);
      if (!(await isPrincipalRequest(request, options.hostname, options.identity))) return refuse(response);

      const isHead = method === 'HEAD';
      const nonce = pageNonce();

      if (route === '/browser') {
        if (isHead) {
          sendPage(response, { status: 200, nonce, location: '/browser', body: undefined });
          return;
        }
        const [shell, active] = await Promise.all([loadShell(), loadActiveRows(hasLiveSession)]);
        const state: TakeoverPageState = { view: { kind: 'list', active }, outcome: '', error: false };
        sendPage(response, {
          status: 200,
          nonce,
          location: '/browser',
          body: renderTakeoverPage(state, shell, nonce),
        });
        return;
      }

      const detailMatch = DETAIL_ROUTE.exec(route);
      if (!detailMatch) return refuse(response);
      const takeoverId = detailMatch[1];
      const [stop, shell] = await Promise.all([
        getChallengeStopByTakeoverId(getDb(), takeoverId),
        isHead ? Promise.resolve(undefined) : loadShell(),
      ]);

      if (!stop) {
        const state: TakeoverPageState = { view: { kind: 'not-found' }, outcome: '', error: false };
        sendPage(response, {
          status: 404,
          nonce,
          location: `/browser/${takeoverId}`,
          body: shell ? renderTakeoverPage(state, shell, nonce) : undefined,
        });
        return;
      }

      if (stop.status === 'active' && hasLiveSession(takeoverId)) {
        const addr = parseSafeDisplayAddress(stop);
        const expiresLabel = shell ? await formatPrincipalInstant(stop.expires_at) : '';
        const remainingLabel = shell ? formatRemainingTime(stop.expires_at, Date.now()) : '';
        const state: TakeoverPageState = {
          view: {
            kind: 'takeover',
            item: {
              takeoverId,
              site: stripUnsafeChars(stop.site),
              host: addr.host,
              path: addr.path,
              siteChanged: addr.siteChanged,
              expiresAt: stop.expires_at ?? '',
              expiresLabel,
              remainingLabel,
            },
          },
          outcome: '',
          error: false,
        };
        sendPage(response, {
          status: 200,
          nonce,
          location: `/browser/${takeoverId}`,
          connectWebsocketHost: options.hostname,
          body: shell ? renderTakeoverPage(state, shell, nonce) : undefined,
        });
        return;
      }

      const effectiveStatus = stop.status === 'active' ? 'disconnected' : stop.status;
      const endedLabel = shell ? await formatPrincipalInstant(stop.ended_at ?? stop.created_at) : '';
      const state: TakeoverPageState = {
        view: {
          kind: 'ended',
          item: {
            takeoverId,
            site: stripUnsafeChars(stop.site),
            status: effectiveStatus,
            endedLabel,
          },
        },
        outcome: '',
        error: false,
      };
      sendPage(response, {
        status: 200,
        nonce,
        location: `/browser/${takeoverId}`,
        body: shell ? renderTakeoverPage(state, shell, nonce) : undefined,
      });
    };

    handle(response, serve);
  };
}
