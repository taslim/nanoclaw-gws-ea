/**
 * GWS-EA's matters: what the assistant must come back to after the current
 * turn, however small. Each matter holds the principal's words for it, its
 * open loop, links to where the facts live, its next look, and whether it is
 * open; big projects split into strands one level deep. Only `main` keeps
 * matters, through main-only `ncl matters` verbs whose answers are bare data
 * for it, never words for the principal. `get` reads each link live from its
 * source (`render.ts`).
 *
 * A matter's next look is one scheduled task in main's conversation
 * (`looks.ts`), the evening close gives main time to look back, look ahead and read
 * what waited for it (`sync.ts`), and the host keeps both on time without the
 * model (`loop.ts`). Forgetting a person takes them off every matter
 * (`forget.ts`).
 */
import { registerResource, type ColumnDef } from '../../cli/crud.js';
import { localizeIsoTimestamps } from '../../cli/format.js';
import type { CallerContext } from '../../cli/frame.js';
import { registerMigration } from '../../db/migrations/index.js';
import { optionalString } from '../../gws-ea/validation.js';
import { onHostStart } from '../../host-lifecycle.js';
import { registerPersonForgetHook, registerPersonForgetReview } from '../gws-ea-people/index.js';
import { assertMainCaller } from '../gws-ea-profile/db.js';
import {
  getMatter,
  cancelClosedMatterJobs,
  LINK_KINDS,
  listClosedMatters,
  listOpenMatters,
  openMattersSharing,
  placeInMatter,
  placeNowhere,
  type LinkRef,
  type Matter,
  type Placed,
} from './db.js';
import { forgetFromMatters, mattersToRewrite } from './forget.js';
import { closeMatterAndLook, lookVerdict, openMatterWithLook, updateMatterAndLook } from './looks.js';
import { runMattersLoop } from './loop.js';
import { keepOpenMattersPublished } from './open-view.js';
import {
  gwsEaMattersMigration,
  gwsEaMatterJobsMigration,
  gwsEaMatterChatsMigration,
  gwsEaMatterPlanningMigration,
  gwsEaTimeAnchorsMigration,
  gwsEaCloseClockMigration,
  gwsEaMatterOpenLoopChangedMigration,
} from './migration.js';
import { parseNextLook, type NextLook } from './next-look.js';
import { hasLiveLinks, renderMatter } from './render.js';
import { TIMEZONE } from '../../config.js';
import { loadTimeline, zoneAt, zoneForDay, type Timeline } from '../gws-ea-whereabouts/timeline.js';
import { onWhereaboutsChange, registerPendingClockReader } from '../gws-ea-whereabouts/changes.js';
import { pendingLocalItems, setTaskClock } from './anchors.js';
import { log } from '../../log.js';
import { mainConversation, oneAtATime } from './looks.js';
import { cancelDailySync, keepClose, closeVerdict, finishClose, forgetSundaySnapshot, todayVerdict } from './sync.js';
import { morningVerdict } from './morning.js';
import {
  clearCloseReports,
  closeReportDurabilityMigration,
  closeRunsMigration,
  type CloseReportDisposition,
} from './close-runs.js';
import './ledger.js';

registerMigration(closeRunsMigration);
registerMigration(closeReportDurabilityMigration);
registerMigration(gwsEaMattersMigration);
registerMigration(gwsEaMatterJobsMigration);
registerMigration(gwsEaMatterChatsMigration);
registerMigration(gwsEaMatterPlanningMigration);
registerMigration(gwsEaTimeAnchorsMigration);
registerMigration(gwsEaCloseClockMigration);
registerMigration(gwsEaMatterOpenLoopChangedMigration);
registerPendingClockReader(pendingLocalItems);
onWhereaboutsChange(async () => {
  await oneAtATime(async () => {
    const conversation = await mainConversation();
    if (conversation) await keepClose(conversation);
  }).catch((error: unknown) => log.warn('Close clock waits for the next loop pass', { err: error }));
});

onHostStart(async ({ signal }) => {
  await cancelClosedMatterJobs();
  await cancelDailySync();
  // Started, not awaited: host startup never waits on a pass.
  void runMattersLoop(signal);
  void keepOpenMattersPublished(signal);
});

registerPersonForgetReview('gws-ea-matters:forget', mattersToRewrite);
registerPersonForgetHook('gws-ea-matters:forget', forgetFromMatters);
registerPersonForgetHook('gws-ea-matters:sunday-snapshot', forgetSundaySnapshot);
registerPersonForgetHook('gws-ea-close:report-text', clearCloseReports);

// ---------------------------------------------------------------------------
// `ncl matters …` — main's read and write path.
// ---------------------------------------------------------------------------

const NO_LIVE_LINKS_NUDGE =
  'Note: this matter has no live links (event, thread, file, chat, or job) — link one with `ncl matters place` when one exists so looks read live state.';

function matterOf(value: unknown): Matter | undefined {
  if (value === null || typeof value !== 'object') return undefined;
  if ('matter' in value) return matterOf(value.matter);
  if ('open' in value && typeof value.open === 'boolean' && 'links' in value && Array.isArray(value.links)) {
    return value as Matter;
  }
  return undefined;
}

function formatMatterWrite(result: unknown): string {
  const json = JSON.stringify(localizeIsoTimestamps(result), null, 2);
  const matter = matterOf(result);
  if (matter === undefined || !matter.open || hasLiveLinks(matter.links)) return json;
  return `${json}\n${NO_LIVE_LINKS_NUDGE}`;
}

interface Opened extends Placed {
  /** Open matters already linking the same person, chat or memory file. */
  readonly also_open: readonly { readonly id: string; readonly title: string }[];
}

function isOpened(value: unknown): value is Opened {
  return value !== null && typeof value === 'object' && 'also_open' in value && Array.isArray(value.also_open);
}

function formatMatterOpened(result: unknown): string {
  if (!isOpened(result)) return formatMatterWrite(result);
  const { also_open: alsoOpen, ...placed } = result;
  const written = formatMatterWrite(placed);
  if (alsoOpen.length === 0) return written;
  const others = alsoOpen.map(({ id, title }) => `${id} (${JSON.stringify(title)})`).join(', ');
  return `${written}\nNote: already open with the same person, chat or memory file: ${others}. If one of them is this same work, place this one's links there and close this one.`;
}

/** The guard admits any agent whose CLI scope reaches this resource; matters are the canonical main's alone. */
async function asMain<T>(ctx: CallerContext, work: () => Promise<T>): Promise<T> {
  await assertMainCaller(ctx, 'matters');
  return work();
}

function flag(name: string): string {
  return `--${name.replace(/_/g, '-')}`;
}

function requiredString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== 'string') throw new Error(`${flag(key)} is required`);
  return value;
}

/** The links the per-kind flags name, each flag holding one or more comma-separated references. */
function linksFrom(args: Record<string, unknown>): LinkRef[] {
  const links: LinkRef[] = [];
  for (const kind of LINK_KINDS) {
    const value = optionalString(args[kind]);
    if (value === undefined) continue;
    for (const reference of value.split(',')) {
      if (reference.trim() !== '') links.push({ kind, reference });
    }
  }
  return links;
}

/** `--unlink`: comma-separated `kind:reference` pairs, as `get` shows each link. */
function unlinksFrom(args: Record<string, unknown>): LinkRef[] {
  const value = optionalString(args.unlink);
  if (value === undefined) return [];
  return value
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '')
    .map((entry) => {
      const colon = entry.indexOf(':');
      const kind = colon > 0 ? LINK_KINDS.find((candidate) => candidate === entry.slice(0, colon)) : undefined;
      if (kind === undefined) {
        throw new Error(
          `--unlink takes kind:reference, the kind one of ${LINK_KINDS.join(', ')}, such as person:p-1a2b3c4d5e6f; got ${JSON.stringify(entry)}`,
        );
      }
      return { kind, reference: entry.slice(colon + 1) };
    });
}

/** `--parent`: a project's id, or "" for none. */
function parentFrom(args: Record<string, unknown>): string | null | undefined {
  const value = optionalString(args.parent);
  if (value === undefined) return undefined;
  return value.trim() === '' ? null : value;
}

/** Checked before anything is written. */
function nextLookFrom(args: Record<string, unknown>, timeline: Timeline): { look: NextLook | undefined; zone: string } {
  const at = optionalString(args.look);
  const cron = optionalString(args.look_cron);
  if (args.fixed === true && at === undefined && cron === undefined)
    throw new Error('--fixed accompanies --look or --look-cron');
  if (at === undefined && cron === undefined) return { look: undefined, zone: TIMEZONE };
  const date = at?.trim().slice(0, 10);
  const zone = date && /^\d{4}-\d{2}-\d{2}$/u.test(date) ? zoneForDay(timeline, date) : zoneAt(timeline, Date.now());
  if (zone === null)
    throw new Error('The zone in effect for this look is unknown; record the stay’s zone before setting the look');
  return { look: parseNextLook({ at, cron }, zone), zone };
}

const ID_ARG: ColumnDef = {
  name: 'id',
  type: 'string',
  required: true,
  description: 'The matter, by the id `open` or `list` gave.',
};
const TITLE_ARG: ColumnDef = {
  name: 'title',
  type: 'string',
  description: 'What the principal calls it, in their own words: one line.',
};
const OPEN_LOOP_ARG: ColumnDef = {
  name: 'open_loop',
  type: 'string',
  description: 'What the principal wants and what happens next, in two or three lines. Rewrite it as things change.',
};
const PARENT_ARG: ColumnDef = {
  name: 'parent',
  type: 'string',
  description:
    'The project this is a strand of, by id. Strands go one level deep: a strand cannot be a project, and a project cannot be a strand.',
};
const LOOK_ARGS: ColumnDef[] = [
  { name: 'fixed', type: 'boolean', description: 'Keep this look on its original zone clock through travel.' },
  {
    name: 'look',
    type: 'string',
    description:
      'The next look, once: morning or a date and time on the local clock where the principal will be that day (2026-10-14T09:00), or with its UTC offset.',
  },
  {
    name: 'look_cron',
    type: 'string',
    description:
      "The next look, repeating: a five-field cron expression on the local clock where the principal will be that day, at most four times a day. For a date that comes back every year (0 9 14 3 *) or a project's step-back (0 9 * * 1).",
  },
];
const PLANNING_ARGS: ColumnDef[] = [
  {
    name: 'due',
    type: 'string',
    description:
      'Due local date (YYYY-MM-DD), or a fixed instant with its UTC offset. Empty clears it; separate from the next look.',
  },
  {
    name: 'needs_minutes',
    type: 'number',
    description: "Minutes of the principal's time needed; 0 means no principal time needed.",
  },
  { name: 'place', type: 'string', description: 'Saved whereabouts place id, or a place in words. Empty clears it.' },
];

function planningFrom(args: Record<string, unknown>) {
  return {
    dueAt: optionalString(args.due),
    needsMinutes: typeof args.needs_minutes === 'number' ? args.needs_minutes : undefined,
    place: optionalString(args.place),
  };
}

const LINK_ARGS: ColumnDef[] = [
  {
    name: 'chat',
    type: 'string',
    description:
      'Chats by messaging-group id, comma-separated. A chat can be linked to any number of matters, each with its own handler account.',
  },
  {
    name: 'job',
    type: 'string',
    description:
      'Browser errand threads, comma-separated; use the thread returned when you send the errand. A job sits in one open matter; placing it moves it. Closing its matter cancels it.',
  },
  {
    name: 'thread',
    type: 'string',
    description:
      'Email threads by key (mail-…), comma-separated. A thread sits in one open matter: placing it moves it.',
  },
  {
    name: 'event',
    type: 'string',
    description:
      'Calendar events, each as <calendar id>/<event id>, comma-separated. An event sits in one open matter: placing it moves it.',
  },
  {
    name: 'file',
    type: 'string',
    description: 'Drive files by file id, comma-separated. A file sits in one open matter: placing it moves it.',
  },
  {
    name: 'person',
    type: 'string',
    description:
      'People by their id in the people store (p-…), comma-separated. A person can be in any number of matters.',
  },
  {
    name: 'memory',
    type: 'string',
    description: 'Memory files by path (memory/…), comma-separated. A memory file can be in any number of matters.',
  },
];

registerResource({
  name: 'matter',
  plural: 'matters',
  // Custom verbs only: the generic CRUD handlers that read `table` and `idColumn` are not enabled.
  table: 'gws_ea_matters',
  idColumn: 'id',
  description:
    "What you must come back to after this turn, however small: one matter each, with a title in the principal's words, the open loop (what they want and what happens next), links to where the facts live, the next look, and whether it is open. A thread, event, file or browser errand sits in one open matter at a time. Only main may use them, and no one else ever sees one.",
  columns: [
    { name: 'id', type: 'string', description: 'The matter.', generated: true },
    { name: 'title', type: 'string', description: "The principal's words for it." },
    { name: 'open_loop', type: 'string', description: 'What the principal wants and what happens next.' },
    { name: 'parent_id', type: 'string', description: 'The project it is a strand of.' },
    { name: 'outcome', type: 'string', description: 'How it ended, once closed.' },
    { name: 'look_task_id', type: 'string', description: 'The scheduled task that is its next look.' },
    { name: 'due_at', type: 'string', description: 'Due local date or fixed instant, separate from the next look.' },
    { name: 'needs_minutes', type: 'number', description: 'Minutes of the principal’s time needed.' },
    { name: 'place', type: 'string', description: 'Saved place id or place in words.' },
    { name: 'deferrals', type: 'number', description: 'Check-ins moved without an open-loop change.', generated: true },
    { name: 'updated_at', type: 'string', description: 'When it last changed.', generated: true },
  ],
  operations: {},
  customOperations: {
    open: {
      access: 'open',
      description:
        'Open a matter for something you must come back to, with its next look and the links you have.\n\n' +
        'A thread, event, file or browser errand in another open matter moves here; the answer names where it came from. Give --parent to open it as a strand of a project, when part of the project needs its own next look; links the whole project shares stay with the project.',
      args: [
        { ...TITLE_ARG, required: true },
        { ...OPEN_LOOP_ARG, required: true },
        ...LOOK_ARGS,
        ...PLANNING_ARGS,
        PARENT_ARG,
        ...LINK_ARGS,
      ],
      examples: [
        'ncl matters open --title "Acme renewal" --open-loop "Wants it signed by Friday. Waiting on their redlines." --look 2026-10-14T09:00 --thread mail-0a1b2c3d --person p-1a2b3c4d5e6f',
        'ncl matters open --title "Juno\'s birthday" --open-loop "Gift and a card every year." --look-cron "0 9 7 3 *" --person p-1a2b3c4d5e6f',
      ],
      formatHuman: formatMatterOpened,
      handler: async (args, ctx) =>
        asMain(ctx, async () => {
          const timeline = await loadTimeline();
          const { look, zone } = nextLookFrom(args, timeline);
          if (look === undefined) throw new Error('A matter opens with its next look: give --look or --look-cron');
          const opened = await openMatterWithLook(
            {
              title: requiredString(args, 'title'),
              openLoop: requiredString(args, 'open_loop'),
              parentId: parentFrom(args) ?? undefined,
              links: linksFrom(args),
              ...planningFrom(args),
            },
            look,
            { timeline, zone, fixed: args.fixed === true },
          );
          return { ...opened, also_open: await openMattersSharing(opened.matter.id) } satisfies Opened;
        }),
    },
    place: {
      access: 'open',
      description:
        'Place pieces in an open matter, or nowhere when nothing about them needs keeping.\n\n' +
        'A thread, event, file or job in another open matter moves here, and the answer names where it came from. To merge two matters, place one’s links in the other, then close it. With --nowhere, give threads, events, files or jobs and no matter: each leaves the open matter it was in, and no matter opens. ' +
        'A thread waits to be placed before you hand it over with email_handoff, and external-email reads none of its mail until you do.',
      args: [
        {
          name: 'id',
          type: 'string',
          description: 'The open matter to place them in, by id. Leave it out with --nowhere.',
        },
        { name: 'nowhere', type: 'boolean', description: 'Place the threads, events or files in no matter.' },
        ...LINK_ARGS,
      ],
      examples: [
        'ncl matters place m-1a2b3c4d5e6f --thread mail-0a1b2c3d --file 1AbCdEfGhIjK',
        'ncl matters place --nowhere --thread mail-0a1b2c3d',
      ],
      handler: async (args, ctx) =>
        asMain(ctx, async () => {
          const links = linksFrom(args);
          if (args.nowhere === true) {
            if (args.id !== undefined) throw new Error('--nowhere places pieces in no matter: leave out the matter id');
            return { nowhere: await placeNowhere(links) };
          }
          const id = optionalString(args.id);
          if (id === undefined)
            throw new Error(
              '--id is required: the matter to place them in, or --nowhere. For a new matter, use ncl matters open with the same links.',
            );
          return placeInMatter(id, links);
        }),
    },
    update: {
      access: 'open',
      description:
        'Change a matter: reword it, move its next look, change its project, or take links off it.\n\n' +
        'Its title, open loop and, once closed, its outcome change without reopening it. A next look replaces the one it has; on a closed matter it reopens it, unless one of its threads, events or files now sits in another open matter, which the refusal names. A repeating next look is never replaced by a one-off: a one-off follow-up, such as checking a gift arrived, is a matter of its own. --unlink and --parent apply to an open matter. To add links, use place.',
      args: [
        ID_ARG,
        TITLE_ARG,
        OPEN_LOOP_ARG,
        { name: 'outcome', type: 'string', description: "A closed matter's outcome, reworded: one line." },
        { ...PARENT_ARG, description: `${PARENT_ARG.description} "" makes it a matter of its own.` },
        ...LOOK_ARGS,
        ...PLANNING_ARGS,
        {
          name: 'unlink',
          type: 'string',
          description:
            'Links to take off, comma-separated: join each kind and reference from `get` with a colon, such as person:p-1a2b3c4d5e6f.',
        },
      ],
      examples: [
        'ncl matters update m-1a2b3c4d5e6f --open-loop "Redlines are back. They sign Thursday." --look 2026-10-16T10:00',
        'ncl matters update m-1a2b3c4d5e6f --unlink person:p-1a2b3c4d5e6f',
      ],
      formatHuman: formatMatterWrite,
      handler: async (args, ctx) =>
        asMain(ctx, async () => {
          const timeline = await loadTimeline();
          const { look, zone } = nextLookFrom(args, timeline);
          return updateMatterAndLook(
            {
              id: requiredString(args, 'id'),
              title: optionalString(args.title),
              openLoop: optionalString(args.open_loop),
              outcome: optionalString(args.outcome),
              parentId: parentFrom(args),
              unlink: unlinksFrom(args),
              ...planningFrom(args),
            },
            look,
            { timeline, zone, fixed: args.fixed === true },
          );
        }),
    },
    close: {
      access: 'open',
      description:
        'Close a matter with its outcome in a line, when nothing is left to come back to. Its next look ends.\n\n' +
        'What lasts belongs in memory. A closed matter stays readable with `get`. A project closes after its strands. New mail on its threads waits for you to place them again.',
      args: [ID_ARG, { name: 'outcome', type: 'string', required: true, description: 'How it ended: one line.' }],
      examples: ['ncl matters close m-1a2b3c4d5e6f --outcome "Signed on the 9th; terms in memory/clients/acme.md"'],
      handler: async (args, ctx) =>
        asMain(ctx, async () =>
          closeMatterAndLook({ id: requiredString(args, 'id'), outcome: requiredString(args, 'outcome') }),
        ),
    },
    get: {
      access: 'open',
      description:
        'Read one matter, open or closed, as it stands now: its words, next look, project and strands, and each link read live from Gmail, Calendar and Drive.\n\n' +
        'The view says when its links were read. Read it again before acting on one read a while ago. A link whose source did not answer says so.',
      args: [ID_ARG],
      examples: ['ncl matters get m-1a2b3c4d5e6f'],
      // The view is the answer, printed as it is.
      formatHuman: (view) => String(view),
      handler: async (args, ctx) =>
        asMain(ctx, async () => {
          const id = requiredString(args, 'id');
          const matter = await getMatter(id);
          if (!matter) throw new Error(`No matter ${JSON.stringify(id.trim())} exists`);
          return renderMatter(matter);
        }),
    },
    look: {
      access: 'open',
      description:
        "A next look's pre-task script, which runs on its own when the look comes: whether it wakes you, and while the matter is open, the matter read live as get reads it. To read a matter yourself, use get.",
      args: [ID_ARG],
      examples: ['ncl matters look m-1a2b3c4d5e6f'],
      // The runner reads the last line of a script's output as its verdict: one line of JSON.
      formatHuman: (verdict) => JSON.stringify(verdict),
      handler: async (args, ctx) => asMain(ctx, () => lookVerdict(requiredString(args, 'id'))),
    },
    evening: {
      access: 'open',
      description:
        'The host-kept evening close. Read its run facts; after both planning results and updating any matters they need, once ncl day has been read in this session, mark the open run done and leave main your report. Omit delivery flags for a quiet close (receipt only), pass --for-morning to hold an actionable report for the morning gate, or pass --notify to wake main now.',
      args: [
        { name: 'run', type: 'string', description: 'Close-run id supplied by the host task.' },
        { name: 'done', type: 'string', description: 'Open close-run id to complete in this session.' },
        { name: 'report', type: 'string', description: 'Your report for main; a repeat for this run keeps the first.' },
        {
          name: 'for_morning',
          type: 'boolean',
          description: 'Hold an actionable report for main’s morning gate instead of staying quiet.',
        },
        { name: 'notify', type: 'boolean', description: 'Wake main now for what you judge needs the principal.' },
      ],
      examples: [
        'ncl matters evening',
        'ncl matters evening --done gws-ea-close-123 --report "Nothing needs Morgan now."',
        'ncl matters evening --done gws-ea-close-123 --for-morning --report "Juno’s lunch still unconfirmed; confirm before noon."',
      ],
      formatHuman: (verdict) => JSON.stringify(verdict),
      handler: async (args, ctx) =>
        asMain(ctx, async () => {
          if (ctx.caller !== 'agent') throw new Error('An evening close belongs to its calling session.');
          const done = optionalString(args.done);
          if (done === undefined) return closeVerdict(ctx.sessionId, optionalString(args.run));
          const forMorning = args.for_morning === true;
          const notify = args.notify === true;
          if (forMorning && notify) throw new Error('Use either --for-morning or --notify, not both.');
          const disposition: CloseReportDisposition = notify ? 'notify' : forMorning ? 'for-morning' : 'quiet';
          return finishClose(ctx.sessionId, done, optionalString(args.report), disposition);
        }),
    },
    morning: {
      access: 'open',
      description: 'The morning gate’s facts and looks held for its local date.',
      args: [{ name: 'date', type: 'string', required: true, description: 'Local date supplied by the host.' }],
      formatHuman: (verdict) => JSON.stringify(verdict),
      handler: async (args, ctx) => asMain(ctx, () => morningVerdict(requiredString(args, 'date'))),
    },
    today: {
      access: 'open',
      description:
        "Your own list for today: today's looks, the matters handed back without one, and the threads waiting to be placed. Read it alongside their calendar when they ask for a morning rundown, and send one morning message. Tell them what needs their attention, in their words; keep this list to yourself.",
      args: [],
      examples: [
        'ncl matters today',
        'ncl tasks create --in-conversation --name "morning rundown" --recurrence "30 7 * * *" --script "ncl matters today" --prompt "Their morning rundown: their day from the calendar, and what on your list needs them"',
      ],
      formatHuman: (verdict) => JSON.stringify(verdict),
      handler: async (_args, ctx) => asMain(ctx, todayVerdict),
    },
    list: {
      access: 'open',
      description:
        "List every open matter's title and open loop, most recently changed first, each project's strands under it; or, with --closed, the closed ones with their outcomes.",
      args: [
        { name: 'closed', type: 'boolean', description: 'List closed matters instead, most recently closed first.' },
      ],
      examples: ['ncl matters list', 'ncl matters list --closed'],
      handler: async (args, ctx) =>
        asMain(ctx, async () => (args.closed === true ? listClosedMatters() : listOpenMatters())),
    },
  },
});

registerResource({
  name: 'clock',
  plural: 'clock',
  table: 'gws_ea_time_anchors',
  idColumn: 'series_id',
  description:
    "Main's reminder and look clocks: local follows the principal; fixed keeps the moment in its original zone.",
  columns: [],
  operations: {},
  customOperations: Object.fromEntries(
    (['fixed', 'local'] as const).map((mode) => [
      mode,
      {
        access: 'open' as const,
        description:
          mode === 'fixed'
            ? 'Restore and keep the instant the original zone clock names.'
            : 'Follow the local clock through stays.',
        args: [{ name: 'task', type: 'string' as const, required: true, description: 'Task series id.' }],
        handler: async (args: Record<string, unknown>, ctx: CallerContext) =>
          asMain(ctx, () =>
            oneAtATime(async () => setTaskClock(requiredString(args, 'task'), mode === 'fixed', await loadTimeline())),
          ),
      },
    ]),
  ),
});
