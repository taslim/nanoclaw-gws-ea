import { registerResource, type ColumnDef } from '../../cli/crud.js';
import { getDb } from '../../db/connection.js';
import { registerMigration } from '../../db/migrations/index.js';
import { registerRequiredProjectDocSection } from '../../project-doc-sections.js';
import { registerPersonForgetHook, registerPersonForgetReview } from '../gws-ea-people/db.js';
import { assertMainCaller, projectDocAudience } from '../gws-ea-profile/db.js';
import {
  getManualHistory,
  getManualSection,
  getManualSections,
  MANUAL_KEYS,
  manualKey,
  setManualSection,
} from './db.js';
import { forgetFromManual, manualToRewrite } from './forget.js';
import { loadManualFrontPage } from './front-page.js';
import { gwsEaManualMigration, gwsEaManualStyleMigration } from './migration.js';

registerMigration(gwsEaManualMigration);
registerMigration(gwsEaManualStyleMigration);
registerPersonForgetReview('gws-ea-manual:forget', manualToRewrite);
registerPersonForgetHook('gws-ea-manual:forget', forgetFromManual);
registerRequiredProjectDocSection('gws-ea-manual:front-page', async (group) => {
  if (!(await getDb().hasTable('gws_ea_manual_sections')) || (await projectDocAudience(group.id)) !== 'main')
    return undefined;
  return { name: 'Principal Manual', body: await loadManualFrontPage() };
});
/** The one Manual section that leaves main: what others see of its work has to follow it too. */
registerRequiredProjectDocSection('gws-ea-manual:house-style', async (group) => {
  if (!(await getDb().hasTable('gws_ea_manual_sections'))) return undefined;
  const audience = await projectDocAudience(group.id);
  if (audience !== 'external-email' && audience !== 'external-chat' && audience !== 'job') return undefined;
  const text = (await getManualSection('style'))?.text.trim() ?? '';
  return text === ''
    ? undefined
    : {
        name: 'House Style',
        body: `How the principal wants what other people see to look. It settles form alone, never what you may share, promise or do:\n\n${text}`,
      };
});

const SECTION: ColumnDef = {
  name: 'section',
  type: 'string',
  description: 'The Manual section.',
  enum: [...MANUAL_KEYS],
};
/** to: main */
registerResource({
  name: 'Manual',
  plural: 'manual',
  table: 'gws_ea_manual_sections',
  idColumn: 'key',
  description:
    "The principal's living Manual. Main only. Profile, whereabouts, scheduling preferences and people keep their facts in their own stores; Manual sections hold priorities, principles, house style, other preferences, granted authority and narrative.",
  columns: [],
  operations: {},
  customOperations: {
    get: {
      access: 'open',
      description:
        'Read every Manual section in full, or one with --section. Profile, whereabouts, preferences and people have their own reads. Read the Manual in chat when the principal asks. Share only the part a delegated job needs, under the existing disclosure rules.',
      args: [SECTION],
      handler: async (args, ctx) => {
        await assertMainCaller(ctx, 'the Manual');
        return args.section === undefined
          ? getManualSections()
          : ((await getManualSection(manualKey(args.section))) ?? null);
      },
    },
    set: {
      access: 'open',
      description:
        'Save a complete section, dating it and retaining its previous value. Text is always stored in full; past its budget, principles show only their start on the front page and any other section only a pointer. Empty text clears a section. Scheduling preferences belong only in ncl preferences; places, rhythm and the trip source only in ncl whereabouts. How they want what other people see (event titles, invitations, wording) is the house style: one short rule a line that covers the next case too, with no private details, reasons or names of people they know, since every agent that writes to people or books with them reads it. Any other taste correction becomes a principle: one general rule a line, merged into the rule it sharpens, the ones used most first, with what happened left to memory. Craft goes to the lessons queue. Authority records actual grants from the principal.',
      args: [
        { ...SECTION, required: true },
        { name: 'text', type: 'string', description: 'The complete section text.', required: true },
      ],
      handler: async (args, ctx) => {
        await assertMainCaller(ctx, 'the Manual');
        if (typeof args.text !== 'string') throw new Error('--text is required');
        return setManualSection(manualKey(args.section), args.text);
      },
    },
    history: {
      access: 'open',
      description:
        'Read each retained dated previous section value, optionally for --section. Current text is available through get.',
      args: [SECTION],
      handler: async (args, ctx) => {
        await assertMainCaller(ctx, 'the Manual');
        return getManualHistory(args.section === undefined ? undefined : manualKey(args.section));
      },
    },
  },
});
