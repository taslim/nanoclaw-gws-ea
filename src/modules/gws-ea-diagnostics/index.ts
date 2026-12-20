/** Asks the principal, for the operator, whether one conversation may be read (share.ts). No agent can ask. */
import { register } from '../../cli/registry.js';
import { registerMigration } from '../../db/migrations/index.js';
import { SESSION_REFERENCE } from '../../diagnostics/record.js';
import { SHARE_COMMAND, shareWindow, type ShareWindow } from '../../gws-ea/share-contract.js';
import { conversationSharesMigration } from './migration.js';
import { shareConversation } from './share.js';

registerMigration(conversationSharesMigration);

register({
  name: SHARE_COMMAND,
  description: 'Ask the principal to let the operator read one conversation over one window, or report their answer.',
  access: 'hidden',
  hostOnly: true,
  parseArgs(raw): { readonly session: string; readonly window: ShareWindow } {
    const { session, from, to, ...unknown } = raw;
    const window = shareWindow(from, to, new Date());
    if (Object.keys(unknown).length > 0 || typeof session !== 'string' || !SESSION_REFERENCE.test(session) || !window) {
      throw new Error('This command takes one --session and a past --from and --to at most 48 hours apart.');
    }
    return { session, window };
  },
  handler: ({ session, window }) => shareConversation(session, window),
});
