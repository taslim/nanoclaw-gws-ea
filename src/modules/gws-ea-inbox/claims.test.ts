import { afterEach, beforeEach, expect, it } from 'vitest';
import { closeDb, initTestDb, runMigrations } from '../../db/index.js';
import { getDb } from '../../db/connection.js';
import { browserSignInAssistantOnlyMigration, browserSignInMigration } from '../gws-ea-browser/sign-in-migration.js';
import {
  claimSignInMail,
  createSignInClaim,
  getSignInClaim,
  finishSignInClaim,
  recoverSignInClaims,
} from './claims.js';
import { parseGmailMessage } from './mime.js';
import { gwsEaInboxMigration } from './migration.js';
import { registerMigration } from '../../db/migrations/index.js';

registerMigration(gwsEaInboxMigration);

const at = new Date('2026-10-15T20:00:00.000Z');
function mail(id: string, offset = 10, signer = 'shop.example', to?: string) {
  return parseGmailMessage({
    id,
    threadId: id,
    internalDate: String(at.getTime() + offset),
    payload: {
      headers: [
        { name: 'Authentication-Results', value: `mx.google.com; dkim=pass header.d=${signer}` },
        { name: 'From', value: `login@${signer}` },
        ...(to === undefined ? [] : [{ name: 'To', value: to }]),
      ],
    },
  });
}
const input = {
  id: 'claim',
  jobId: 'job',
  origin: 'https://www.shop.example',
  binding: { frame: 0, field: 'e1', generation: 1 },
  at,
};
beforeEach(async () => {
  await runMigrations(await initTestDb());
  await browserSignInMigration.up(getDb());
  await browserSignInAssistantOnlyMigration.up(getDb());
});
afterEach(async () => {
  await closeDb();
});

it('reserves one message atomically before a tool turn and retains only that message until the fixed expiry', async () => {
  const claim = await createSignInClaim(input);
  const matches = await Promise.all([claimSignInMail(mail('first'), at), claimSignInMail(mail('second'), at)]);
  expect(matches.filter(Boolean)).toHaveLength(1);
  expect((await getSignInClaim(claim.id))?.gmail_message_id).toBe('first');
  expect(await claimSignInMail(mail('first'), at)).toBeDefined();
  await finishSignInClaim(claim.id);
  expect(await claimSignInMail(mail('first'), at)).toBeDefined();
  expect(await claimSignInMail(mail('second'), at)).toBeUndefined();
  expect(await claimSignInMail(mail('first'), new Date(at.getTime() + 180_001))).toBeUndefined();
});
it('ignores mail before the claim and from foreign domains', async () => {
  await createSignInClaim(input);
  expect(await claimSignInMail(mail('old', -1), at)).toBeUndefined();
  expect(await claimSignInMail(mail('foreign', 1, 'evil.example'), at)).toBeUndefined();
});
it("keeps the assistant's claims and drops principal ones when principal relays retire", async () => {
  await getDb().exec('DROP TABLE gws_ea_browser_sign_in_claims');
  await browserSignInMigration.up(getDb());
  for (const [id, source] of [
    ['claim', 'assistant'],
    ['relay', 'principal'],
  ])
    await getDb().run(
      `INSERT INTO gws_ea_browser_sign_in_claims(id,job_id,source,origin,domain,binding_json,since_at,expires_at,state)
       VALUES(?,'job',?,'https://www.shop.example','shop.example','{}',?,?,'waiting')`,
      id,
      source,
      at.toISOString(),
      new Date(at.getTime() + 180_000).toISOString(),
    );
  await browserSignInAssistantOnlyMigration.up(getDb());
  expect(await getSignInClaim('claim')).toMatchObject({ state: 'waiting', domain: 'shop.example' });
  expect(await getSignInClaim('relay')).toBeUndefined();
  await expect(
    getDb().run(
      `INSERT INTO gws_ea_browser_sign_in_claims(id,job_id,source,origin,domain,binding_json,since_at,expires_at,state)
       VALUES('later','job','principal','https://www.shop.example','shop.example','{}',?,?,'waiting')`,
      at.toISOString(),
      at.toISOString(),
    ),
  ).rejects.toThrow(/source/u);
  await createSignInClaim({ ...input, id: 'after' });
  expect(await claimSignInMail(mail('after'), at)).toMatchObject({ id: 'after' });
});
it('recovers without a live field binding while preserving a message already withheld from routing', async () => {
  await createSignInClaim(input);
  await claimSignInMail(mail('first'), at);
  await recoverSignInClaims(at);
  expect((await getSignInClaim('claim'))?.state).toBe('finished');
  expect(await claimSignInMail(mail('first'), at)).toBeDefined();
  expect(await claimSignInMail(mail('second'), at)).toBeUndefined();
  expect(JSON.stringify(await getSignInClaim('claim'))).not.toContain('code');
});
it("supersedes the job's earlier sign-in claim, never a signup's verification claim", async () => {
  await createSignInClaim({
    ...input,
    id: 'signup',
    binding: { attempt: 'attempt-1', username: 'morgan@example.com' },
  });
  await createSignInClaim({ ...input, id: 'first-sign-in', at: new Date(at.getTime() + 1) });
  await createSignInClaim({ ...input, id: 'second-sign-in', at: new Date(at.getTime() + 2) });
  expect((await getSignInClaim('first-sign-in'))?.state).toBe('finished');
  expect((await getSignInClaim('signup'))?.state).toBe('waiting');
  expect(await claimSignInMail(mail('verification', 10, 'shop.example', 'morgan@example.com'), at)).toMatchObject({
    id: 'signup',
  });
  expect(await claimSignInMail(mail('code', 20), at)).toMatchObject({ id: 'second-sign-in' });
});
it("binds a signup's verification claim to its account: mail to any other address keeps its ordinary routing", async () => {
  await createSignInClaim({ ...input, binding: { attempt: 'attempt-1', username: 'morgan.ellery@example.com' } });
  expect(await claimSignInMail(mail('unaddressed'), at)).toBeUndefined();
  expect(await claimSignInMail(mail('other', 10, 'shop.example', 'juno.hale@example.com'), at)).toBeUndefined();
  expect(
    await claimSignInMail(mail('bound', 20, 'shop.example', 'Morgan Ellery <Morgan.Ellery@example.com>'), at),
  ).toMatchObject({ id: 'claim', gmail_message_id: 'bound' });
});

it('admits signup activation mail with a PDF attachment while still rejecting ticket/receipt mail', async () => {
  await createSignInClaim({
    ...input,
    id: 'signup-pdf',
    binding: { attempt: 'attempt-pdf', username: 'morgan@example.com' },
  });

  const makeWithAttachment = (opts: {
    id: string;
    subject: string;
    text: string;
    filename: string;
    mimeType: string;
  }) =>
    parseGmailMessage({
      id: opts.id,
      threadId: opts.id,
      internalDate: String(at.getTime() + 10),
      payload: {
        mimeType: 'multipart/mixed',
        headers: [
          { name: 'Authentication-Results', value: 'mx.google.com; dkim=pass header.d=shop.example' },
          { name: 'From', value: 'accounts@shop.example' },
          { name: 'To', value: 'morgan@example.com' },
          { name: 'Subject', value: opts.subject },
        ],
        parts: [
          { mimeType: 'text/plain', body: { data: Buffer.from(opts.text, 'utf8').toString('base64url') } },
          {
            filename: opts.filename,
            mimeType: opts.mimeType,
            body: { data: Buffer.from('%PDF-1.4', 'utf8').toString('base64url'), size: 8 },
          },
        ],
      },
    });

  // Receipt PDF and .pkpass/.ics without sign-in cues must be rejected.
  expect(
    await claimSignInMail(
      makeWithAttachment({
        id: 'rcpt-pdf',
        subject: 'Your concert',
        text: 'Enjoy the show.',
        filename: 'ticket.pdf',
        mimeType: 'application/pdf',
      }),
      at,
    ),
  ).toBeUndefined();
  expect(
    await claimSignInMail(
      makeWithAttachment({
        id: 'rcpt-ics',
        subject: 'Upcoming event',
        text: 'Calendar invite attached.',
        filename: 'event.ics',
        mimeType: 'text/calendar',
      }),
      at,
    ),
  ).toBeUndefined();

  // Signup activation email with a PDF attachment reserves the waiting claim.
  expect(
    await claimSignInMail(
      makeWithAttachment({
        id: 'signup-activate',
        subject: 'Activate your account',
        text: 'Click here to activate your account and complete your registration.',
        filename: 'terms.pdf',
        mimeType: 'application/pdf',
      }),
      at,
    ),
  ).toMatchObject({ id: 'signup-pdf', gmail_message_id: 'signup-activate' });

  // Generic PDF attachment without receipt cues also reserves a fresh claim when no receipt cues appear.
  await createSignInClaim({
    ...input,
    id: 'signup-welcome-pdf',
    binding: { attempt: 'attempt-pdf-2', username: 'morgan@example.com' },
  });
  expect(
    await claimSignInMail(
      makeWithAttachment({
        id: 'signup-welcome',
        subject: 'Welcome to Shop',
        text: 'Please click the link to finish setting up your profile.',
        filename: 'welcome-guide.pdf',
        mimeType: 'application/pdf',
      }),
      at,
    ),
  ).toMatchObject({ id: 'signup-welcome-pdf', gmail_message_id: 'signup-welcome' });

  // Ticket PDF with a generic "Sign in to view your tickets" footer must not steal a waiting signup claim.
  await createSignInClaim({
    ...input,
    id: 'signup-footer-guard',
    binding: { attempt: 'attempt-footer', username: 'morgan@example.com' },
  });
  expect(
    await claimSignInMail(
      makeWithAttachment({
        id: 'ticket-signin-footer',
        subject: 'Your tickets are ready',
        text: 'Sign in to view your tickets before the event.',
        filename: 'ticket.pdf',
        mimeType: 'application/pdf',
      }),
      at,
    ),
  ).toBeUndefined();
  expect(
    await claimSignInMail(
      makeWithAttachment({
        id: 'real-activation-after-ticket',
        subject: 'Activate your account',
        text: 'Please activate your account to continue.',
        filename: 'welcome.pdf',
        mimeType: 'application/pdf',
      }),
      at,
    ),
  ).toMatchObject({ id: 'signup-footer-guard', gmail_message_id: 'real-activation-after-ticket' });
});

it('leaves waiting sign-in claims open when payment-received or bank-transfer receipts arrive without attachments', async () => {
  await createSignInClaim({
    ...input,
    id: 'claim-payment-cue',
    binding: { attempt: 'attempt-pay-cue', username: 'morgan@example.com' },
  });

  const makeTextMail = (id: string, subject: string, text: string) =>
    parseGmailMessage({
      id,
      threadId: id,
      internalDate: String(at.getTime() + 10),
      payload: {
        mimeType: 'text/plain',
        headers: [
          { name: 'Authentication-Results', value: 'mx.google.com; dkim=pass header.d=shop.example' },
          { name: 'From', value: 'billing@shop.example' },
          { name: 'To', value: 'morgan@example.com' },
          { name: 'Subject', value: subject },
        ],
        body: { data: Buffer.from(text, 'utf8').toString('base64url') },
      },
    });

  expect(
    await claimSignInMail(makeTextMail('pay-rcvd', 'Payment received', 'Payment received for your booking.'), at),
  ).toBeUndefined();
  expect(
    await claimSignInMail(makeTextMail('bank-xfer', 'Bank transfer details', 'Complete your bank transfer soon.'), at),
  ).toBeUndefined();
  expect(
    await claimSignInMail(makeTextMail('dl-ticket', 'Ready', 'Click below to download ticket now.'), at),
  ).toBeUndefined();

  // The waiting claim remains unreserved for the actual verification email.
  expect(
    await claimSignInMail(makeTextMail('real-otp', 'Your sign-in code', 'Your verification code is 991234.'), at),
  ).toMatchObject({ id: 'claim-payment-cue', gmail_message_id: 'real-otp' });
});

it('admits passwordless sign-in prompts that mention receipt terms while still rejecting ticket-view sign-in footers', async () => {
  const makeTextMail = (id: string, subject: string, text: string) =>
    parseGmailMessage({
      id,
      threadId: id,
      internalDate: String(at.getTime() + 10),
      payload: {
        mimeType: 'text/plain',
        headers: [
          { name: 'Authentication-Results', value: 'mx.google.com; dkim=pass header.d=shop.example' },
          { name: 'From', value: 'accounts@shop.example' },
          { name: 'To', value: 'morgan@example.com' },
          { name: 'Subject', value: subject },
        ],
        body: { data: Buffer.from(text, 'utf8').toString('base64url') },
      },
    });

  await createSignInClaim({
    ...input,
    id: 'claim-passwordless-1',
    binding: { attempt: 'attempt-pwless-1', username: 'morgan@example.com' },
  });

  // Ticket/order emails with sign-in footers must still be rejected even without attachments.
  expect(
    await claimSignInMail(
      makeTextMail('footer-no-att', 'Your tickets are ready', 'Sign in to view your tickets before the event.'),
      at,
    ),
  ).toBeUndefined();
  expect(
    await claimSignInMail(
      makeTextMail(
        'footer-click-view',
        'Order confirmed',
        'Thank you for your order. Click here to sign in to view your tickets.',
      ),
      at,
    ),
  ).toBeUndefined();
  expect(
    await claimSignInMail(
      makeTextMail('footer-subj-tickets', 'Sign in to view your tickets', 'Click Continue below to view your tickets.'),
      at,
    ),
  ).toBeUndefined();

  // Passwordless sign-in prompt asking the user to continue reaches the waiting claim despite receipt term.
  expect(
    await claimSignInMail(
      makeTextMail(
        'pwless-continue',
        'Sign in to your account',
        'Click Continue below. You can view your invoice after you sign in.',
      ),
      at,
    ),
  ).toMatchObject({ id: 'claim-passwordless-1', gmail_message_id: 'pwless-continue' });

  // Explicit sign-in action CTA also reaches a fresh waiting claim despite mentioning a receipt.
  await createSignInClaim({
    ...input,
    id: 'claim-passwordless-2',
    binding: { attempt: 'attempt-pwless-2', username: 'morgan@example.com' },
  });
  expect(
    await claimSignInMail(
      makeTextMail(
        'pwless-action',
        'Account access',
        'Click the button below to sign in to your account. You can download your receipt afterward.',
      ),
      at,
    ),
  ).toMatchObject({ id: 'claim-passwordless-2', gmail_message_id: 'pwless-action' });
});
