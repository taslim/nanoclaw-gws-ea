import * as loginStoreModule from './login-store.js';
import { createBrowserQueue } from './index.js';
import fs from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const root = await vi.hoisted(async () => {
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  return join(tmpdir(), 'browser-credential-operation-tests');
});
vi.mock('../../config.js', async (original) => ({
  ...(await original<typeof import('../../config.js')>()),
  DATA_DIR: root,
}));
vi.mock('../../request-wake.js', () => ({ requestWake: vi.fn().mockResolvedValue(true) }));
import Database from 'better-sqlite3';

import {
  closeDb,
  createAgentGroup,
  createMessagingGroup,
  createPendingApproval,
  getAgentGroup,
  getDb,
  initTestDb,
  runMigrations,
} from '../../db/index.js';
import { setDeliveryAdapter } from '../../delivery.js';
import { getRequiredProjectDocSections } from '../../project-doc-sections.js';
import { inboundDbPath } from '../../mailbox/sqlite/paths.js';
import { resolveSystemSession } from '../../session-manager.js';
import type { PendingApproval, Session } from '../../types.js';
import * as approvalsLifecycle from '../approvals/lifecycle.js';
import { handleApprovalsResponse, resumeApprovedApprovals } from '../approvals/response-handler.js';
import { resolveMainConversation } from '../gws-ea-profile/main-note.js';
import * as availability from './availability.js';
import { deliverAction } from './testing/delivery-answer.js';
import { addPrincipalAddress, bindVerifiedPrincipalUser } from '../gws-ea-profile/db.js';
import '../gws-ea-profile/index.js';
import { recordWebAlias } from '../gws-ea-profile/testing/web-alias.js';
import { upsertUserDm } from '../permissions/db/user-dms.js';
import { upsertUser } from '../permissions/db/users.js';
import './index.js';
import { CredentialAttempts } from './credential-attempts.js';
import * as authSubmitModule from './authentication-submit.js';
import {
  credentialAuthorityRequest,
  credentialDestinationRefusal,
  executeCredentialForm,
  executeFillCredentials,
  hasCredentialTransactionCue,
  readBoundTransactionTextInPage,
  readOnlyRequest,
  recoverCredentialAttempts,
  notifyOrphanCredentialAttempts,
  registerCredentialAuthorityDelivery,
  validateCredentialForm,
  verificationResult,
  websiteResult,
} from './credential-operations.js';
import { orphanCredentialNotice } from './credential-wording.js';
import * as fillModule from './fill.js';
import * as observeModule from './observe.js';
import { ensureContainerConfig, updateContainerConfigJson } from '../../db/container-configs.js';
import { BrowserStore } from './db.js';
import { testLoginStore } from './testing/login-store.js';
import type { SavedLogin } from './login-store.js';
import { BrowserQueue } from './queue.js';
import type { BrowserExecutionContext } from './actions.js';
import { openSignupVerification } from './sign-in-mail.js';
import { givenAddressStop } from './web-address.js';

const ORIGIN = 'https://accounts.shop.example';
const USERNAME = 'morgan.ellery@example.com';
const PRINCIPAL_USERNAME = 'remy.vance@example.com';

let directory: string;
let fixture: ReturnType<typeof testLoginStore>;
let attempts: CredentialAttempts;
let main: Session;
let job: Session;

beforeEach(async () => {
  fs.rmSync(root, { recursive: true, force: true });
  directory = await realpath(await mkdtemp(path.join(os.tmpdir(), 'credential-operations-')));
  fixture = testLoginStore(path.join(directory, 'browser'));
  vi.spyOn(loginStoreModule, 'getLoginStore').mockResolvedValue(fixture.store);
  await runMigrations(await initTestDb());
  attempts = new CredentialAttempts({ store: fixture.store });
  for (const id of ['main', 'browser'])
    await createAgentGroup({ id, name: id, folder: id, agent_provider: null, created_at: new Date().toISOString() });
  await getDb().run(
    `UPDATE gws_ea_profile SET assistant_first_name=COALESCE(assistant_first_name,'Juno'),principal_first_name=COALESCE(principal_first_name,'Morgan'),main_agent_group_id = ?, browser_agent_group_id = ? WHERE singleton = 1`,
    'main',
    'browser',
  );
  await recordWebAlias(USERNAME);
  main = (await resolveSystemSession('main', 'system:task:principal')).session;
  job = (await resolveSystemSession('browser', 'system:a2a:main:credentials')).session;
  const errandAt = new Date().toISOString();
  await getDb().run(
    `INSERT OR REPLACE INTO gws_ea_browser_errands
     (id, thread_id, source_agent_group_id, title, goal, identity_context, mandate_json, created_at, updated_at)
     VALUES (?, ?, 'main', 'Credential errand', 'Manage assistant credential', 'assistant', '{"spend":{"mode":"none"},"effects":["navigate","fill"]}', ?, ?)`,
    job.thread_id!,
    job.thread_id!,
    errandAt,
    errandAt,
  );
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await closeDb();
  fs.rmSync(root, { recursive: true, force: true });
  await rm(directory, { recursive: true, force: true });
});

const ask = (fields: Record<string, unknown>, caller: Session = main) =>
  credentialAuthorityRequest(
    { action: 'credential_authority', requestId: 'request', thread: job.thread_id, ...fields },
    caller,
    { attempts },
  );

async function principalLogin(username = USERNAME): Promise<SavedLogin> {
  return fixture.store.create({ site: ORIGIN, username, title: 'Shop', password: 'principal-chosen-password' });
}

/** The assistant's account after a completed signup. */
async function assistantLogin(): Promise<string> {
  const recorded = await ask({ operation: 'signup', site: `${ORIGIN}/join`, username: USERNAME });
  const id = String(recorded.authority);
  expect(await attempts.disclose(id, { jobId: job.thread_id!, origin: ORIGIN })).toMatchObject({ status: 'disclosed' });
  await attempts.markAwaitingVerification(id);
  const finalized = await attempts.confirm(id, { signal: 'success_text' });
  if (finalized.status !== 'finalized' || !finalized.attempt.owned_login_id) throw new Error('not finalized');
  return finalized.attempt.owned_login_id;
}

/** A job context for steps that must never touch the page. */
function context(): { context: BrowserExecutionContext; page: ReturnType<typeof vi.fn> } {
  const page = vi.fn(async () => {
    throw new Error('the page must not be touched');
  });
  return {
    page,
    context: {
      job: { id: job.thread_id },
      store: { db: getDb() },
      page,
      assertActive: async () => undefined,
      remaining: () => 60_000,
    } as unknown as BrowserExecutionContext,
  };
}

describe("main's credential authority", () => {
  it('obtains the exact web address for a fresh guest form and signup before any saved login exists', async () => {
    await getDb().run('UPDATE gws_ea_profile SET assistant_alias = NULL WHERE singleton = 1');
    const email = 'onuj@web.example';
    await recordWebAlias(email);
    expect(await fixture.store.all()).toEqual([]);
    const websiteEmail = async (id: string): Promise<string> => {
      const group = await getAgentGroup(id);
      if (!group) throw new Error('Missing browser identity fixture group');
      const identity = (await getRequiredProjectDocSections(group)).find(
        (section) => section.name === 'Assistant Identity',
      )?.body;
      const address = /web address is `([^`]+)`/u.exec(identity ?? '')?.[1];
      if (address === undefined) throw new Error('The host did not supply a web address');
      return address;
    };

    const guestEmail = await websiteEmail('browser');
    expect(guestEmail).toBe(email);
    expect(await givenAddressStop([guestEmail])).toBeUndefined();
    const signupEmail = await websiteEmail('main');
    expect(await ask({ operation: 'signup', site: ORIGIN, username: signupEmail })).toMatchObject({
      status: 'recorded',
      username: email,
    });
    expect(await fixture.store.all()).toEqual([]);
  });

  it('records a signup for one job, site and account, repeats safely, with its pending password saved', async () => {
    const recorded = await ask({ operation: 'signup', site: `${ORIGIN}/join?ref=home`, username: USERNAME });
    expect(recorded).toEqual({
      status: 'recorded',
      authority: expect.any(String),
      operation: 'signup',
      thread: job.thread_id,
      site: 'shop.example',
      username: USERNAME,
    });
    expect(await ask({ operation: 'signup', site: ORIGIN, username: USERNAME })).toEqual(recorded);
    expect(await attempts.get(String(recorded.authority))).toMatchObject({
      kind: 'signup',
      job_id: job.thread_id,
      origin: ORIGIN,
      phase: 'saved',
    });
    const other = await ask({ operation: 'signup', site: ORIGIN, username: 'juno_eats' });
    expect(other.authority).not.toBe(recorded.authority);
  });

  it('records a password change for an assistant account the principal added under an alias spelling', async () => {
    await getDb().run('UPDATE gws_ea_profile SET assistant_alias = NULL WHERE singleton = 1');
    await recordWebAlias('onuj@corp.example');
    const username = 'Onuj+Shop@corp.example';
    const login = await principalLogin(username);
    const [choice] = await fixture.store.forOrigin(ORIGIN);
    expect(await attempts.accountForLogin(choice!)).toBe('assistant');

    const recorded = await ask({ operation: 'change_password', site: ORIGIN, username });

    expect(recorded).toMatchObject({ status: 'recorded', operation: 'change_password', username });
    expect(await attempts.get(String(recorded.authority))).toMatchObject({
      kind: 'rotation',
      source_login_id: login.id,
      username,
    });
    expect(
      await attempts.disclose(String(recorded.authority), { jobId: job.thread_id!, origin: ORIGIN }),
    ).toMatchObject({
      status: 'disclosed',
      credential: { username },
    });
  });

  it('refuses a change on a principal, edited or missing Login before any page insertion', async () => {
    const before = await attempts.unresolved();
    expect(await ask({ operation: 'change_password', site: ORIGIN, username: USERNAME })).toEqual({
      status: 'not_owned',
    });
    const principal = await principalLogin(PRINCIPAL_USERNAME);
    expect(await ask({ operation: 'change_password', site: ORIGIN, username: USERNAME })).toEqual({
      status: 'not_owned',
    });
    expect(await attempts.unresolved()).toEqual(before);

    await fixture.store.remove(principal.id, principal.version);
    const itemId = await assistantLogin();
    await fixture.store.update(itemId, (await fixture.store.get(itemId)).version, {
      username: PRINCIPAL_USERNAME,
      password: '',
    });
    expect(await ask({ operation: 'change_password', site: ORIGIN, username: USERNAME })).toEqual({
      status: 'not_owned',
    });
    expect(await ask({ operation: 'change_password', site: ORIGIN, username: PRINCIPAL_USERNAME })).toEqual({
      status: 'not_owned',
    });
    await fixture.store.update(itemId, (await fixture.store.get(itemId)).version, {
      username: USERNAME,
      site: 'https://shop.example.net',
      password: '',
    });
    expect(await ask({ operation: 'change_password', site: ORIGIN, username: USERNAME })).toEqual({
      status: 'not_owned',
    });
    expect((await attempts.unresolved()).filter((attempt) => attempt.kind === 'rotation')).toEqual([]);
  });

  it('never records a second signup for an account whose first may have reached the site', async () => {
    const first = String((await ask({ operation: 'signup', site: ORIGIN, username: USERNAME })).authority);
    await attempts.disclose(first, { jobId: job.thread_id!, origin: ORIGIN });
    await attempts.markUnknown(first, { signal: 'interrupted' });
    expect(await ask({ operation: 'signup', site: ORIGIN, username: USERNAME })).toEqual({ status: 'busy' });
    const other = (await resolveSystemSession('browser', 'system:a2a:main:other-errand')).session;
    expect(
      await credentialAuthorityRequest(
        { thread: other.thread_id, operation: 'signup', site: `${ORIGIN}/join`, username: USERNAME },
        main,
        { attempts },
      ),
    ).toEqual({ status: 'busy' });
    expect(await ask({ operation: 'signup', site: ORIGIN, username: 'juno_eats' })).toMatchObject({
      status: 'recorded',
    });
    await attempts.markRejected(first, { signal: 'reconciled' });
    expect(await ask({ operation: 'signup', site: ORIGIN, username: USERNAME })).toMatchObject({ status: 'recorded' });
  });

  it('records a change on an unedited assistant-created Login, bound to that Login, and repeats safely', async () => {
    const itemId = await assistantLogin();
    const recorded = await ask({ operation: 'change_password', site: ORIGIN, username: USERNAME });
    expect(recorded).toMatchObject({ status: 'recorded', operation: 'change_password', username: USERNAME });
    expect(await attempts.get(String(recorded.authority))).toMatchObject({
      kind: 'rotation',
      source_login_id: itemId,
      phase: 'saved',
    });
    expect(await ask({ operation: 'change_password', site: ORIGIN, username: USERNAME })).toEqual(recorded);
    // One change per Login is open at a time: a later errand takes over one that disclosed nothing,
    // and one that may have reached the site keeps the Login busy for every other errand.
    const other = (await resolveSystemSession('browser', 'system:a2a:main:other-errand')).session;
    const taken = await credentialAuthorityRequest(
      { thread: other.thread_id, operation: 'change_password', site: ORIGIN, username: USERNAME },
      main,
      { attempts },
    );
    expect(taken).toMatchObject({ status: 'recorded', operation: 'change_password', username: USERNAME });
    expect(await attempts.get(String(recorded.authority))).toMatchObject({ phase: 'rejected' });
    await attempts.disclose(String(taken.authority), { jobId: other.thread_id!, origin: ORIGIN });
    expect(await ask({ operation: 'change_password', site: ORIGIN, username: USERNAME })).toEqual({ status: 'busy' });
  });

  it('is main-only, needs a live job and an HTTPS site, and offers no other account-security change', async () => {
    await expect(ask({ operation: 'signup', site: ORIGIN, username: USERNAME }, job)).rejects.toMatchObject({
      code: 'forbidden',
    });
    await expect(
      credentialAuthorityRequest(
        { thread: 'system:a2a:main:missing', operation: 'signup', site: ORIGIN, username: USERNAME },
        main,
        { attempts },
      ),
    ).rejects.toMatchObject({ code: 'forbidden' });
    for (const fields of [
      { operation: 'signup', site: 'http://accounts.shop.example', username: USERNAME },
      { operation: 'change_email', site: ORIGIN, username: USERNAME },
      { operation: 'change_two_factor', site: ORIGIN, username: USERNAME },
      { operation: 'signup', site: ORIGIN, username: ' padded ' },
      { operation: 'signup', site: ORIGIN, username: USERNAME, password: 'chosen-by-the-model' },
    ])
      await expect(ask(fields)).rejects.toMatchObject({ code: 'invalid-args' });
    // A job whose cancellation is waiting for an unresolved change accepts no new authority.
    await ask({ operation: 'signup', site: ORIGIN, username: USERNAME });
    await getDb().run(
      'UPDATE gws_ea_browser_errands SET latest_facts_json = ? WHERE id = ?',
      JSON.stringify({ cancel_requested: true }),
      job.thread_id,
    );
    await expect(ask({ operation: 'signup', site: ORIGIN, username: 'juno_eats' })).rejects.toMatchObject({
      code: 'forbidden',
    });
  });
});

describe('the browser credential request', () => {
  const ref = (n: number) => ({ ref: `e${n}`, generation: 3 });

  it('accepts only an authority, fresh element refs and an activation control: never a value', async () => {
    const authority = '6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b';
    expect(
      validateCredentialForm({
        authority,
        username: ref(1),
        new_password: ref(2),
        confirmation: ref(3),
        activate: ref(4),
      }),
    ).toEqual({ authority, username: ref(1), new_password: ref(2), confirmation: ref(3), activate: ref(4) });
    expect(validateCredentialForm({ authority, operation: 'reconcile' })).toEqual({
      authority,
      operation: 'reconcile',
    });
    expect(validateCredentialForm({ authority, operation: 'verify' })).toEqual({ authority, operation: 'verify' });
    expect(validateCredentialForm({ authority, operation: 'verify', code_field: ref(5), activate: ref(6) })).toEqual({
      authority,
      operation: 'verify',
      code_field: ref(5),
      activate: ref(6),
    });
    for (const content of [
      // The host makes every checkbox choice; the agent never names a terms box.
      { authority, username: ref(1), new_password: ref(2), accept_terms: ref(3), activate: ref(4) },
      { authority, operation: 'reconcile', activate: ref(4) },
      { authority, operation: 'reconcile', new_password: ref(2), activate: ref(4) },
      { authority, operation: 'verify', code_field: ref(5) },
      { authority, operation: 'verify', activate: ref(6) },
      { authority, operation: 'verify', new_password: ref(2), activate: ref(4) },
      { authority, operation: 'verify', accept_terms: ref(3) },
      { authority, operation: 'retry', new_password: ref(2), activate: ref(4) },
      { authority, new_password: ref(2), accept_terms: ref(2), activate: ref(4) },
      { authority, new_password: ref(2), code_field: ref(5), activate: ref(4) },
      { authority, activate: ref(4) },
      { authority, new_password: ref(2) },
      { authority, confirmation: ref(3), activate: ref(4) },
      { authority, current_password: ref(1), activate: ref(4) },
      { authority, new_password: ref(2), confirmation: ref(2), activate: ref(4) },
      { authority, new_password: ref(2), activate: ref(2) },
      { authority, new_password: ref(2), activate: ref(4), password: 'model-chosen' },
      { authority, new_password: { ...ref(2), value: 'model-chosen' }, activate: ref(4) },
      { authority: 'op://vault/item', new_password: ref(2), activate: ref(4) },
    ])
      expect(() => validateCredentialForm(content)).toThrow();
    const { context: execution, page } = context();
    await expect(
      executeCredentialForm(
        execution,
        { authority, new_password: ref(2), accept_terms: ref(3), activate: ref(4) },
        { attempts },
      ),
    ).rejects.toMatchObject({ code: 'invalid-args' });
    expect(page).not.toHaveBeenCalled();
  });

  const run = (authority: string, fields: Record<string, unknown> = { new_password: ref(2) }) => {
    const { context: execution, page } = context();
    return {
      page,
      result: executeCredentialForm(execution, { authority, ...fields, activate: ref(4) }, { attempts }),
    };
  };

  it("refuses another job's authority and settled attempts without touching the page or repeating a submission", async () => {
    const recorded = await ask({ operation: 'signup', site: ORIGIN, username: USERNAME });
    const id = String(recorded.authority);
    const foreign = await attempts.prepareSignup({
      jobId: 'system:a2a:main:other',
      origin: ORIGIN,
      username: USERNAME,
    });
    if (foreign.status !== 'prepared') throw new Error(foreign.status);
    const { page: untouched, result: refused } = run(foreign.attempt.id);
    expect(await refused).toEqual({ status: 'refused', reason: 'no_authority' });
    expect(untouched).not.toHaveBeenCalled();
    await expect(run(id, { current_password: ref(1), new_password: ref(2) }).result).rejects.toMatchObject({
      code: 'invalid-args',
    });

    await attempts.disclose(id, { jobId: job.thread_id!, origin: ORIGIN });
    const phases: Array<[() => Promise<unknown>, Record<string, unknown>]> = [
      [async () => undefined, { status: 'outcome_unknown' }],
      [() => attempts.markAwaitingVerification(id), { status: 'verification_requested' }],
      [() => attempts.markUnknown(id), { status: 'outcome_unknown' }],
      [() => attempts.confirm(id, { signal: 'success_text' }), { status: 'account_created' }],
      [async () => undefined, { status: 'account_created' }],
    ];
    for (const [move, expected] of phases) {
      await move();
      const { page, result } = run(id);
      expect(await result).toEqual(expected);
      expect(page).not.toHaveBeenCalled();
    }
    expect(await attempts.get(id)).toMatchObject({ phase: 'finalized' });

    const second = await ask({ operation: 'signup', site: ORIGIN, username: 'juno_eats' });
    await attempts.abandon(String(second.authority));
    expect(await run(String(second.authority)).result).toEqual({ status: 'refused', reason: 'no_authority' });

    // A confirmed rotation writes into the original login, drops its pending password, and rejects username fields.
    const itemId = (await attempts.get(id))!.owned_login_id!;
    const rotation = String((await ask({ operation: 'change_password', site: ORIGIN, username: USERNAME })).authority);
    for (const fields of [{ username: ref(1) }, { username: ref(1), new_password: ref(2) }])
      await expect(run(rotation, fields).result).rejects.toMatchObject({ code: 'invalid-args' });
    const disclosed = await attempts.disclose(rotation, { jobId: job.thread_id!, origin: ORIGIN });
    if (disclosed.status !== 'disclosed') throw new Error(disclosed.status);
    await attempts.markAwaitingVerification(rotation);
    await attempts.confirm(rotation, { signal: 'success_text' });
    const settled = run(rotation);
    expect(await settled.result).toEqual({ status: 'password_changed' });
    expect(settled.page).not.toHaveBeenCalled();
    expect(await attempts.get(rotation)).toMatchObject({ phase: 'finalized', owned_login_id: itemId });
    expect(await fixture.store.secret(itemId, 'password', ORIGIN)).toBe(disclosed.credential.password);
    expect(fixture.hasPending(rotation)).toBe(false);
  });

  it("answers not_watched from verify when the signup's email has no wait, and leaves it for the principal's release", async () => {
    const id = String((await ask({ operation: 'signup', site: ORIGIN, username: USERNAME })).authority);
    // No inbox here, so the wait the submission opens before disclosure could not be opened.
    expect(
      await openSignupVerification({
        jobId: job.thread_id!,
        claimId: 'signup-request',
        attemptId: id,
        origin: ORIGIN,
        username: USERNAME,
      }),
    ).toBe(false);
    await attempts.disclose(id, { jobId: job.thread_id!, origin: ORIGIN });
    await attempts.markAwaitingVerification(id);
    const { context: execution, page } = context();
    expect(await executeCredentialForm(execution, { authority: id, operation: 'verify' }, { attempts })).toEqual({
      status: 'not_watched',
    });
    expect(page).not.toHaveBeenCalled();
    expect(await attempts.get(id)).toMatchObject({ phase: 'awaiting_verification' });
  });

  describe('reconciliation', () => {
    const reconcile = (authority: string, given = attempts) => {
      const { context: execution, page } = context();
      return {
        page,
        result: executeCredentialForm(execution, { authority, operation: 'reconcile' }, { attempts: given }),
      };
    };

    it('refuses an undisclosed attempt and stays inconclusive from unknown after restart without touching the page', async () => {
      const recorded = await ask({ operation: 'signup', site: ORIGIN, username: USERNAME });
      const id = String(recorded.authority);
      const undisclosed = reconcile(id);
      expect(await undisclosed.result).toEqual({ status: 'refused', reason: 'not_disclosed' });
      expect(undisclosed.page).not.toHaveBeenCalled();

      await attempts.disclose(id, { jobId: job.thread_id!, origin: ORIGIN });
      await attempts.markUnknown(id, { signal: 'interrupted' });
      const restarted = new CredentialAttempts({ store: fixture.store });
      const unknown = reconcile(id, restarted);
      expect(await unknown.result).toEqual({ status: 'inconclusive' });
      expect(unknown.page).not.toHaveBeenCalled();
      expect(await attempts.get(id)).toMatchObject({ phase: 'unknown' });
    });

    it('treats hover and scroll as non-read-only so hovered UI or lazy-loaded content cannot confirm a watched rotation', () => {
      const authority = '11111111-1111-4111-8111-111111111111';
      expect(
        readOnlyRequest(
          {
            action: 'browser',
            payload_json: JSON.stringify({ actions: [{ kind: 'hover', ref: 'e1', generation: 1 }] }),
          },
          authority,
        ),
      ).toBe(false);
      expect(
        readOnlyRequest(
          {
            action: 'browser',
            payload_json: JSON.stringify({ actions: [{ kind: 'scroll', direction: 'down' }] }),
          },
          authority,
        ),
      ).toBe(false);
      expect(
        readOnlyRequest(
          {
            action: 'browser',
            payload_json: JSON.stringify({
              actions: [{ kind: 'observe' }, { kind: 'wait', ms: 500 }],
            }),
          },
          authority,
        ),
      ).toBe(true);
    });
  });

  describe('website and verification response classification', () => {
    const state = (lines: readonly string[], passwordForm = false) => ({
      lines: new Set(lines.map((line) => line.toLowerCase())),
      passwordForm,
    });

    it('classifies fresh website outcomes for signup and password changes while ignoring pre-existing page text', () => {
      const before = state(['password must be at least 12 characters.', 'sign out'], true);
      // Hints already on the page before submission never decide the outcome.
      expect(websiteResult('signup', before, state(['password must be at least 12 characters.'], true))).toBe('none');
      expect(websiteResult('signup', before, state(['sign out'], false))).toBe('none');
      expect(websiteResult('signup', before, state(['an account with this email already exists.']))).toBe(
        'account_exists',
      );
      expect(websiteResult('signup', before, state(['password is too weak.'], true))).toBe('password_rejected');
      expect(websiteResult('signup', before, state(['password is too weak.'], false))).toBe('none');
      expect(websiteResult('signup', before, state(['check your email to verify your account.']))).toBe(
        'verification_requested',
      );
      expect(websiteResult('signup', before, state(['account created']))).toBe('confirmed');
      expect(websiteResult('signup', state([], true), state(['log out'], false))).toBe('confirmed');
      expect(websiteResult('signup', state([], true), state(['log out'], true))).toBe('none');
      expect(websiteResult('signup', before, state(['thanks!']))).toBe('none');

      // Password changes reject wrong current passwords, confirm beside email notices, and never wait on email.
      expect(websiteResult('rotation', before, state(['current password is incorrect.'], true))).toBe(
        'current_password_rejected',
      );
      expect(websiteResult('rotation', before, state(['weak password'], true))).toBe('password_rejected');
      expect(websiteResult('rotation', before, state(['we sent you an email to let you know.']))).toBe('none');
      expect(
        websiteResult(
          'rotation',
          before,
          state(['your password has been changed.', 'we sent you an email to let you know.']),
        ),
      ).toBe('confirmed');
    });

    it('classifies email verification outcomes and limits signed-in confirmation to the same document', () => {
      const before = state(['check your email to verify your account.']);
      expect(verificationResult(before, state(['your email has been verified.']), false)).toBe('verified');
      expect(verificationResult(before, state(['welcome to shop']), false)).toBe('verified');
      expect(verificationResult(before, state(['sign out'], false), true)).toBe('verified');
      expect(verificationResult(before, state(['sign out'], true), true)).toBe('none');
      expect(verificationResult(before, state(['sign out'], false), false)).toBe('none');
      expect(
        verificationResult(state(['your email has been verified.']), state(['your email has been verified.']), true),
      ).toBe('none');
    });

    it('ignores return/redirect query params when classifying form destinations while still refusing checkout and security routes', () => {
      for (const url of [
        `${ORIGIN}/account/change-password?return_to=/orders`,
        `${ORIGIN}/account/change-password?next=/checkout&redirect=/billing`,
        `${ORIGIN}/account/change-password?redirect_uri=${encodeURIComponent(`${ORIGIN}/payments`)}&continue=/cart`,
        `${ORIGIN}/account/change-password?callback=/subscribe&from=/pricing&ref=/plans&back=/account/change-email`,
        `${ORIGIN}/account?action=change_password&return_to=/orders`,
      ]) {
        expect(credentialDestinationRefusal(url, 'rotation', 'shop.example'), url).toBeUndefined();
      }

      for (const url of [
        `${ORIGIN}/checkout`,
        `${ORIGIN}/account/orders`,
        `${ORIGIN}/account/change-password?action=checkout`,
        `${ORIGIN}/account/change-password?return_to=/orders&action=checkout`,
        `${ORIGIN}/account/change-password?cmd=subscribe`,
        `${ORIGIN}/account/change-password?op=billing`,
        `${ORIGIN}/account/change-password?mode=upgrade`,
        `${ORIGIN}/account/change-password?step=payment`,
        `${ORIGIN}/account/change-password?intent=purchase`,
        `${ORIGIN}/account/change-password?do=donate`,
      ]) {
        expect(credentialDestinationRefusal(url, 'rotation', 'shop.example'), url).toBe('purchase_control');
      }

      for (const url of [
        `${ORIGIN}/account/change-email`,
        `${ORIGIN}/account/settings?action=change_email`,
        `${ORIGIN}/account/settings?op=update_phone`,
      ]) {
        expect(credentialDestinationRefusal(url, 'rotation', 'shop.example'), url).toBe('account_security');
      }
    });

    it('binds a password-change form when unrelated page footer/help text mentions order total, while still blocking checkout forms', async () => {
      expect(
        hasCredentialTransactionCue({
          formText: 'Current password New password Change password',
          adjacentText: 'Help: Where can I find my order total?',
        }),
      ).toBe(false);
      expect(
        hasCredentialTransactionCue({
          formText: 'Current password New password Order total: $10.00 Change password',
          adjacentText: '',
        }),
      ).toBe(true);
      expect(
        hasCredentialTransactionCue({
          formText: 'Change password',
          adjacentText: 'Order total: $10.00',
        }),
      ).toBe(true);
      expect(
        hasCredentialTransactionCue({
          formText: 'Change password',
          adjacentText: 'Total due: USD 1,249.99',
        }),
      ).toBe(true);
      expect(
        hasCredentialTransactionCue({
          formText: 'Change password',
          adjacentText: 'Due today - €9.50',
        }),
      ).toBe(true);
      expect(
        hasCredentialTransactionCue({
          formText: 'Email Password Create account',
          adjacentText: 'Order total $10.00 due today, charged to your Visa card ending 4242.',
        }),
      ).toBe(true);

      await assistantLogin();
      const prepared = await ask({ operation: 'change_password', site: ORIGIN, username: USERNAME });
      expect(prepared.status).toBe('recorded');
      const authority = String(prepared.authority);

      const makeFacts = (
        overrides: Partial<authSubmitModule.NativeCredentialFacts>,
        action = `${ORIGIN}/account/change-password`,
      ): authSubmitModule.NativeCredentialFacts => ({
        origin: ORIGIN,
        tag: 'INPUT',
        id: '',
        name: 'password',
        type: 'password',
        autocomplete: 'new-password',
        required: true,
        label: '',
        href: '',
        readonly: false,
        disabled: false,
        override: null,
        form: {
          action,
          method: 'post',
          target: '',
          fields: [
            {
              name: 'current_password',
              type: 'password',
              autocomplete: 'current-password',
              readonly: false,
              disabled: false,
            },
            { name: 'new_password', type: 'password', autocomplete: 'new-password', readonly: false, disabled: false },
          ],
        },
        ...overrides,
      });

      const bodyInnerText = vi
        .fn()
        .mockResolvedValue(
          'Security\nCurrent password\nNew password\nChange password\nFooter: Where can I find my order total?',
        );
      const frameEvaluate = vi.fn();
      const frame = {
        url: () => `${ORIGIN}/account/security`,
        isDetached: () => false,
        locator: () => ({
          innerText: bodyInnerText,
          count: vi.fn().mockResolvedValue(1),
        }),
        evaluate: frameEvaluate,
      };
      const makeElement = (role: string) => ({
        role,
        ownerFrame: async () => frame,
        dispose: async () => undefined,
      });
      const currentEl = makeElement('current_password');
      const newEl = makeElement('new_password');
      const activateEl = makeElement('activate');
      const page = {
        mainFrame: () => frame,
        on: vi.fn(),
        off: vi.fn(),
      };
      const context: BrowserExecutionContext = {
        job: { id: job.thread_id! },
        request: { id: 'req-bind-tx' },
        store: new BrowserStore(getDb()),
        page: async () => page,
        assertActive: async () => undefined,
        wakeWaiters: async () => undefined,
        remaining: () => 60_000,
      } as unknown as BrowserExecutionContext;

      const pinRefs = () =>
        new Map([
          ['e1', { frame, element: currentEl }],
          ['e2', { frame, element: newEl }],
          ['e3', { frame, element: activateEl }],
        ]) as unknown as Map<string, observeModule.PinnedBrowserRef>;
      vi.spyOn(observeModule, 'pinBrowserRefs').mockImplementation(async () => pinRefs());
      vi.spyOn(observeModule, 'disposeBrowserRefs').mockResolvedValue(undefined);
      vi.spyOn(fillModule, 'withCredentialPageGuard').mockImplementation(async (_ctx, _page, run) => run());

      const formPayload = {
        authority,
        current_password: ref(1),
        new_password: ref(2),
        activate: ref(3),
      };

      const inspectSpy = vi.spyOn(authSubmitModule, 'inspectNativeCredentialControl');
      const mockBindings = (action: string, buttonLabel = 'Change password') => {
        inspectSpy.mockImplementation(async (el) => {
          const tagged = el as unknown as { role: string };
          if (tagged.role === 'activate') {
            return {
              frameId: 'frame-1',
              loaderId: 'loader-1',
              controlBackendNodeId: 3,
              formBackendNodeId: 10,
              facts: makeFacts(
                { tag: 'BUTTON', type: 'submit', name: '', autocomplete: '', label: buttonLabel },
                action,
              ),
            };
          }
          return {
            frameId: 'frame-1',
            loaderId: 'loader-1',
            controlBackendNodeId: tagged.role === 'current_password' ? 1 : 2,
            formBackendNodeId: 10,
            facts: makeFacts(
              {
                name: tagged.role,
                autocomplete: tagged.role === 'current_password' ? 'current-password' : 'new-password',
              },
              action,
            ),
          };
        });
      };

      // 1. Password-change form with unrelated footer/help text mentioning "order total" binds normally and reaches disclosure.
      mockBindings(`${ORIGIN}/account/change-password`);
      frameEvaluate.mockResolvedValue({
        formText: 'Current password New password Change password',
        adjacentText: 'Where can I find my order total?',
      });
      const discloseSpy = vi.spyOn(attempts, 'disclose').mockResolvedValue({ status: 'refused', reason: 'not_saved' });
      const boundOutcome = await executeCredentialForm(context, formPayload, { attempts });
      expect(boundOutcome).toEqual({ status: 'refused', reason: 'no_authority' });
      expect(discloseSpy).toHaveBeenCalledTimes(1);

      // 2. A form whose own text contains an order total cue is still refused with unsupported_control before disclosure.
      discloseSpy.mockClear();
      bodyInnerText.mockClear();
      frameEvaluate.mockResolvedValue({
        formText: 'Current password New password Order total $29.00 Change password',
        adjacentText: '',
      });
      const txFormOutcome = await executeCredentialForm(context, formPayload, { attempts });
      expect(txFormOutcome).toEqual({ status: 'refused', reason: 'unsupported_control' });
      expect(discloseSpy).not.toHaveBeenCalled();
      expect(bodyInnerText).not.toHaveBeenCalled();

      // 3. If transaction inspection fails (e.g. frame.evaluate rejects on navigation), bindGroup fails closed before disclosure.
      discloseSpy.mockClear();
      bodyInnerText.mockClear();
      frameEvaluate.mockRejectedValueOnce(new Error('Execution context was destroyed'));
      const evalFailedOutcome = await executeCredentialForm(context, formPayload, { attempts });
      expect(evalFailedOutcome).toEqual({ status: 'refused', reason: 'unsupported_control' });
      expect(discloseSpy).not.toHaveBeenCalled();
      expect(bodyInnerText).not.toHaveBeenCalled();

      // 4. An inspected form without transaction cues proceeds to disclosure.
      frameEvaluate.mockResolvedValue({
        formText: 'Change password',
        adjacentText: '',
      });
      const cleanFormOutcome = await executeCredentialForm(context, formPayload, { attempts });
      expect(cleanFormOutcome).toEqual({ status: 'refused', reason: 'no_authority' });
      expect(discloseSpy).toHaveBeenCalledTimes(1);

      // 5. An actual checkout destination URL is still refused with purchase_control before disclosure.
      discloseSpy.mockClear();
      mockBindings(`${ORIGIN}/checkout/password`);
      frameEvaluate.mockResolvedValue({
        formText: 'Current password New password Change password',
        adjacentText: '',
      });
      const checkoutOutcome = await executeCredentialForm(context, formPayload, { attempts });
      expect(checkoutOutcome).toEqual({ status: 'refused', reason: 'purchase_control' });
      expect(discloseSpy).not.toHaveBeenCalled();
    });

    it('includes header and footer text inside a bound form while still ignoring unrelated page chrome', () => {
      interface FakeNode {
        nodeType: number;
        nodeValue?: string;
        tagName?: string;
        childNodes: FakeNode[];
        children: FakeNode[];
        parentElement: FakeNode | null;
        form: FakeNode | null;
        textContent: string;
        innerText: string;
        matches(selector: string): boolean;
        querySelector(selector: string): FakeNode | null;
        closest(selector: string): FakeNode | null;
        contains(other: FakeNode): boolean;
      }

      const matchesSelector = (node: FakeNode, selector: string): boolean => {
        if (node.nodeType !== 1 || !node.tagName) return false;
        const tag = node.tagName.toLowerCase();
        return selector
          .split(',')
          .map((part) => part.trim().toLowerCase())
          .some((part) => part === tag);
      };

      const makeText = (value: string): FakeNode => ({
        nodeType: 3,
        nodeValue: value,
        childNodes: [],
        children: [],
        parentElement: null,
        form: null,
        textContent: value,
        innerText: value,
        matches: () => false,
        querySelector: () => null,
        closest: () => null,
        contains: () => false,
      });

      const makeEl = (tag: string, children: FakeNode[] = []): FakeNode => {
        const el: FakeNode = {
          nodeType: 1,
          tagName: tag.toUpperCase(),
          childNodes: children,
          children: children.filter((child) => child.nodeType === 1),
          parentElement: null,
          form: null,
          get textContent() {
            return el.childNodes.map((child) => child.textContent).join(' ');
          },
          get innerText() {
            return el.childNodes
              .filter((child) => child.tagName !== 'SCRIPT' && child.tagName !== 'STYLE')
              .map((child) => child.innerText)
              .join(' ');
          },
          matches: (selector: string) => matchesSelector(el, selector),
          querySelector: (selector: string): FakeNode | null => {
            for (const child of el.children) {
              if (child.matches(selector)) return child;
              const nested = child.querySelector(selector);
              if (nested) return nested;
            }
            return null;
          },
          closest: (selector: string): FakeNode | null => {
            let current: FakeNode | null = el;
            while (current) {
              if (current.matches(selector)) return current;
              current = current.parentElement;
            }
            return null;
          },
          contains: (other: FakeNode): boolean => {
            if (el === other) return true;
            return el.childNodes.some((child) => child.contains(other));
          },
        };
        for (const child of children) {
          child.parentElement = el;
        }
        return el;
      };

      const attachForm = (form: FakeNode, nodes: FakeNode[]): void => {
        for (const node of nodes) node.form = form;
      };

      // Form with a <header> containing a transaction cue + a <script> tag, alongside an unrelated page <footer>.
      const inputInTxForm = makeEl('input');
      const buttonInTxForm = makeEl('button', [makeText('Change password')]);
      const txForm = makeEl('form', [
        makeEl('header', [makeText('Order total: $10.00')]),
        makeEl('script', [makeText('window.__ignored = true;')]),
        inputInTxForm,
        buttonInTxForm,
      ]);
      attachForm(txForm, [inputInTxForm, buttonInTxForm]);
      const pageFooter = makeEl('footer', [makeText('Where can I find my order total?')]);
      makeEl('main', [txForm, pageFooter]);

      const txScope = readBoundTransactionTextInPage([buttonInTxForm, inputInTxForm]);
      expect(txScope.formText).toContain('Order total: $10.00');
      expect(txScope.formText).not.toContain('__ignored');
      expect(txScope.adjacentText).toBe('');
      expect(hasCredentialTransactionCue(txScope)).toBe(true);

      // Clean form with its own <header>, alongside unrelated page <footer> and nested sibling <footer> chrome.
      const inputInCleanForm = makeEl('input');
      const buttonInCleanForm = makeEl('button', [makeText('Change password')]);
      const cleanForm = makeEl('form', [
        makeEl('header', [makeText('Security settings')]),
        inputInCleanForm,
        buttonInCleanForm,
      ]);
      attachForm(cleanForm, [inputInCleanForm, buttonInCleanForm]);
      const directFooter = makeEl('footer', [makeText('Order total: $10.00')]);
      const nestedFooterContainer = makeEl('div', [
        makeEl('footer', [makeText('Where can I find my order total?')]),
        makeEl('p', [makeText('Need help?')]),
      ]);
      makeEl('main', [cleanForm, directFooter, nestedFooterContainer]);

      const cleanScope = readBoundTransactionTextInPage([buttonInCleanForm, inputInCleanForm]);
      expect(cleanScope.formText).toContain('Security settings');
      expect(cleanScope.adjacentText).toBe('Need help?');
      expect(hasCredentialTransactionCue(cleanScope)).toBe(false);
    });
  });

  describe('executeFillCredentials bookkeeping', () => {
    it('marks credential_filled on site-rejected credential outcomes and does not fail when hasTable throws', async () => {
      const store = new BrowserStore(getDb());
      const now = new Date().toISOString();
      const seedErrand = async (errandId: string) => {
        const threadId = `system:browser:${errandId}`;
        const errandSession = (await resolveSystemSession('browser', threadId)).session;
        await getDb().run(
          `INSERT INTO gws_ea_browser_errands (
             id, thread_id, browser_session_id, source_agent_group_id, matter_id,
             title, goal, identity_context, mandate_json, mandate_revision,
             controller, control_epoch, created_at, updated_at
           ) VALUES (?, ?, ?, 'main', NULL, 'Sign in', 'Sign in', 'assistant', '{}', 1, 'agent', 1, ?, ?)`,
          errandId,
          threadId,
          errandSession.id,
          now,
          now,
        );
      };

      const makeContext = (errandId: string, db = getDb()): BrowserExecutionContext =>
        ({
          job: { id: errandId },
          store: { db },
          page: vi.fn(),
          assertActive: async () => undefined,
          remaining: () => 60_000,
        }) as unknown as BrowserExecutionContext;

      const fillSpy = vi.spyOn(fillModule, 'executeFillSecret');
      for (const status of ['password_rejected', 'account_exists', 'current_password_rejected'] as const) {
        const errandId = `errand-${status}`;
        await seedErrand(errandId);
        fillSpy.mockResolvedValueOnce({ status });
        const result = await executeFillCredentials(makeContext(errandId), { mode: 'saved_login' }, { attempts });
        expect(result).toEqual({ status });
        const row = await getDb().get<{ latest_facts_json: string | null }>(
          'SELECT latest_facts_json FROM gws_ea_browser_errands WHERE id = ?',
          errandId,
        );
        expect(JSON.parse(row?.latest_facts_json ?? '{}')).toMatchObject({ credential_filled: true });
      }

      // A refusal that never touched the site must not set credential_filled.
      const refusedErrandId = 'errand-refused';
      await seedErrand(refusedErrandId);
      fillSpy.mockResolvedValueOnce({ status: 'refused', reason: 'origin_mismatch' });
      await executeFillCredentials(makeContext(refusedErrandId), { mode: 'saved_login' }, { attempts });
      const refusedRow = await getDb().get<{ latest_facts_json: string | null }>(
        'SELECT latest_facts_json FROM gws_ea_browser_errands WHERE id = ?',
        refusedErrandId,
      );
      expect(refusedRow?.latest_facts_json).toBeNull();

      // A DB error in hasTable during bookkeeping must never mask the already-completed fill result.
      fillSpy.mockResolvedValueOnce({ status: 'password_rejected' });
      const failingDb = {
        ...store.db,
        hasTable: vi.fn().mockRejectedValue(new Error('SQLITE_BUSY')),
      };
      const outcome = await executeFillCredentials(
        makeContext('errand-db-error', failingDb as unknown as ReturnType<typeof getDb>),
        { mode: 'saved_login' },
        { attempts },
      );
      expect(outcome).toEqual({ status: 'password_rejected' });
    });
  });
});

describe('restart recovery', () => {
  it('makes an attempt a stopped host left exposed unknown, with no request left to settle it', async () => {
    const exposed = String((await ask({ operation: 'signup', site: ORIGIN, username: USERNAME })).authority);
    await attempts.disclose(exposed, { jobId: job.thread_id!, origin: ORIGIN });
    const waiting = String((await ask({ operation: 'signup', site: ORIGIN, username: 'juno_eats' })).authority);
    await attempts.disclose(waiting, { jobId: job.thread_id!, origin: ORIGIN });
    await attempts.markAwaitingVerification(waiting);
    expect(await getDb().all('SELECT id FROM gws_ea_browser_requests')).toEqual([]);
    await recoverCredentialAttempts(attempts);
    const recovered = await attempts.get(exposed);
    expect(recovered).toMatchObject({ phase: 'unknown' });
    expect(JSON.parse(recovered!.evidence_json!)).toMatchObject({ signal: 'interrupted' });
    // Only an exposed attempt had nothing to settle it; a verification wait keeps its own step.
    expect(await attempts.get(waiting)).toMatchObject({ phase: 'awaiting_verification' });
  });
});

describe("the principal's release of an attempt the host cannot settle", () => {
  const PRINCIPAL = 'gchat:principal-morgan';
  const DM = { channelType: 'gchat', platformId: 'gchat:dm:principal-morgan' };
  let cards: string[];
  let closed: string[];
  let queue: BrowserQueue;

  beforeEach(async () => {
    cards = [];
    closed = [];
    setDeliveryAdapter({
      async deliver(_channelType, _platformId, _threadId, _kind, content) {
        cards.push(content);
        return 'platform-message';
      },
    });
    const at = new Date().toISOString();
    await createMessagingGroup({
      id: 'mg-principal-dm',
      channel_type: DM.channelType,
      platform_id: DM.platformId,
      name: 'Morgan',
      is_group: 0,
      unknown_sender_policy: 'strict',
      created_at: at,
    });
    await upsertUser({ id: PRINCIPAL, kind: 'gchat', display_name: 'Morgan', created_at: at });
    await bindVerifiedPrincipalUser(PRINCIPAL, at);
    await upsertUserDm({
      user_id: PRINCIPAL,
      channel_type: 'gchat',
      messaging_group_id: 'mg-principal-dm',
      resolved_at: at,
    });
    queue = createBrowserQueue(new BrowserStore(), {
      pageForJob: async () => {
        throw new Error('A release never opens a page');
      },
      connection: async () => {
        throw new Error('A release never launches Chrome');
      },
      discardPage: async () => undefined,
      closeJob: async (jobId: string) => {
        closed.push(jobId);
      },
      withActivity: <T>(operation: () => Promise<T>): Promise<T> => operation(),
      onDisconnected: () => () => undefined,
    });
    registerCredentialAuthorityDelivery(() => queue, { attempts });
  });

  const release = (authority: string, caller: Session = main) =>
    credentialAuthorityRequest(
      { action: 'credential_authority', requestId: 'release', thread: job.thread_id, operation: 'release', authority },
      caller,
      { attempts },
    );
  const pending = () =>
    getDb().all<PendingApproval>("SELECT * FROM pending_approvals WHERE action = 'browser_credential_release'");
  const click = async (value: 'approve' | 'reject'): Promise<void> => {
    const [approval] = await pending();
    if (!approval) throw new Error('No card');
    await handleApprovalsResponse({
      questionId: approval.approval_id,
      value,
      userId: PRINCIPAL,
      channelType: DM.channelType,
      platformId: DM.platformId,
      threadId: null,
    });
  };
  /** What the host told main as a system note. */
  const notes = (): string[] => {
    const file = inboundDbPath(main.agent_group_id, main.id);
    if (!fs.existsSync(file)) return [];
    const db = new Database(file, { readonly: true });
    try {
      return (db.prepare('SELECT content FROM messages_in ORDER BY seq').all() as Array<{ content: string }>)
        .map((row) => JSON.parse(row.content) as { sender?: string; text?: string })
        .filter((content) => content.sender === 'system')
        .map((content) => content.text ?? '');
    } finally {
      db.close();
    }
  };
  const holdSite = (at = new Date().toISOString()) =>
    getDb().run(
      "INSERT INTO gws_ea_browser_site_leases (site, job_id, state, updated_at) VALUES ('shop.example', ?, 'active', ?)",
      job.thread_id,
      at,
    );
  const lease = () =>
    getDb().get<{ job_id: string }>("SELECT job_id FROM gws_ea_browser_site_leases WHERE site = 'shop.example'");
  /** A signup the website may or may not have taken. */
  async function disclosedSignup(username = USERNAME): Promise<string> {
    const id = String((await ask({ operation: 'signup', site: ORIGIN, username })).authority);
    await attempts.disclose(id, { jobId: job.thread_id!, origin: ORIGIN });
    return id;
  }
  /** A change on the assistant's own Login that the website may or may not have taken. */
  async function disclosedChange(): Promise<{ id: string; itemId: string }> {
    const itemId = await assistantLogin();
    const id = String((await ask({ operation: 'change_password', site: ORIGIN, username: USERNAME })).authority);
    await attempts.disclose(id, { jobId: job.thread_id!, origin: ORIGIN });
    return { id, itemId };
  }

  it('releases surviving attempts after rollback removes the job or session without recreating them', async () => {
    const jobOnly = await disclosedSignup('soren_job');
    await attempts.markUnknown(jobOnly);
    const jobAndSession = await disclosedSignup('soren_session');
    await attempts.markUnknown(jobAndSession);
    await getDb().run('DELETE FROM gws_ea_browser_errands WHERE id = ?', job.thread_id);
    fixture.setUnavailable(true);
    const reads = fixture.keyReads();
    expect(await release(jobOnly)).toEqual({ status: 'awaiting_principal' });
    expect(await getDb().all('SELECT id FROM gws_ea_browser_errands')).toEqual([]);
    await click('approve');
    expect(await attempts.get(jobOnly)).toMatchObject({ phase: 'rejected' });
    expect(fixture.hasPending(jobOnly)).toBe(false);

    await getDb().run('DELETE FROM sessions WHERE id = ?', job.id);
    expect(await release(jobAndSession)).toEqual({ status: 'awaiting_principal' });
    await click('approve');
    expect(await attempts.get(jobAndSession)).toMatchObject({ phase: 'rejected' });
    expect(fixture.hasPending(jobAndSession)).toBe(false);
    expect(fixture.keyReads()).toBe(reads);
    expect(await getDb().all('SELECT id FROM gws_ea_browser_errands')).toEqual([]);
  });

  it('asks for release through native delivery while Chrome is unavailable', async () => {
    const id = await disclosedSignup('soren_handle');
    await attempts.markUnknown(id);
    vi.spyOn(availability, 'browserAvailability').mockResolvedValue({ available: false, reason: 'chrome-missing' });
    expect(
      await deliverAction(main, 'credential_authority', {
        thread: job.thread_id,
        operation: 'release',
        authority: id,
      }),
    ).toMatchObject({ ok: true, data: { status: 'awaiting_principal' } });
    expect(await pending()).toHaveLength(1);
  });

  it('waits until an orphan is releasable, restores a lost main notice without reading keys, and releases it', async () => {
    const id = await disclosedSignup('soren_orphan');
    await getDb().run('DELETE FROM gws_ea_browser_errands WHERE id = ?', job.thread_id);
    await getDb().run('DELETE FROM sessions WHERE id = ?', job.id);
    const conversation = await resolveMainConversation();
    if (typeof conversation === 'string') throw new Error(conversation);
    const mailbox = new Database(inboundDbPath('main', conversation.session.id));
    try {
      const noteId = `browser-orphan-credential-${id}`;
      const note = () =>
        mailbox.prepare<[string], { content: string }>('SELECT content FROM messages_in WHERE id = ?').all(noteId);
      await notifyOrphanCredentialAttempts(attempts);
      expect(await attempts.get(id)).toMatchObject({ phase: 'exposed' });
      expect(note()).toEqual([]);
      expect(await release(id)).toEqual({ status: 'not_releasable' });
      fixture.setUnavailable(true);
      const reads = fixture.keyReads();
      await recoverCredentialAttempts(attempts);
      expect(await attempts.get(id)).toMatchObject({ phase: 'unknown' });
      expect(note()).toHaveLength(1);
      expect(note()[0].content).toContain(id);
      expect(note()[0].content).toContain(job.thread_id);
      await notifyOrphanCredentialAttempts(attempts);
      expect(note()).toHaveLength(1);
      mailbox.prepare('DELETE FROM messages_in WHERE id = ?').run(noteId);
      await notifyOrphanCredentialAttempts(attempts);
      expect(note()).toHaveLength(1);
      expect(fixture.keyReads()).toBe(reads);
      expect(await getDb().all('SELECT id FROM gws_ea_browser_errands')).toEqual([]);
      expect(await release(id)).toEqual({ status: 'awaiting_principal' });
      await click('approve');
      expect(await attempts.get(id)).toMatchObject({ phase: 'rejected' });
      expect(fixture.hasPending(id)).toBe(false);
    } finally {
      mailbox.close();
    }
  });

  it('replays a restored approved release without claiming a newly added principal login', async () => {
    const id = await disclosedSignup('soren_handle');
    await attempts.markUnknown(id);
    await release(id);
    const [approval] = await pending();
    await click('approve');
    const saved = await fixture.store.create({
      site: ORIGIN,
      username: 'soren_handle',
      title: 'Principal login',
      password: 'principal-chosen-password',
    });
    const released = await attempts.get(id);
    expect(await createPendingApproval({ ...approval, status: 'approved' })).toBe(true);
    fixture.setUnavailable(true);
    const reads = fixture.keyReads();
    await resumeApprovedApprovals();
    expect(await attempts.get(id)).toEqual(released);
    expect(await attempts.accountForLogin(saved)).toBe('principal');
    expect(fixture.keyReads()).toBe(reads);
    expect(await pending()).toEqual([]);
    fixture.setUnavailable(false);
    expect(await fixture.store.secret(saved.id, 'password', ORIGIN)).toBe('principal-chosen-password');
  });

  it('refuses attempts that are settled or never reached the site, other jobs, and every caller but main', async () => {
    const preparing = String((await ask({ operation: 'signup', site: ORIGIN, username: USERNAME })).authority);
    expect(await release(preparing)).toEqual({ status: 'not_releasable' });
    expect(await release(preparing)).toEqual({ status: 'not_releasable' });
    await attempts.disclose(preparing, { jobId: job.thread_id!, origin: ORIGIN });
    // Exposed is still in flight: its own step settles it.
    expect(await release(preparing)).toEqual({ status: 'not_releasable' });
    await attempts.markAwaitingVerification(preparing);
    await attempts.confirm(preparing, { signal: 'success_text' });
    expect(await release(preparing)).toEqual({ status: 'not_releasable' });
    expect(await attempts.get(preparing)).toMatchObject({ phase: 'finalized' });
    expect(await release(preparing)).toEqual({ status: 'not_releasable' });
    const other = await attempts.prepareSignup({
      jobId: 'system:a2a:main:other',
      origin: ORIGIN,
      username: 'maren_other',
    });
    if (other.status !== 'prepared') throw new Error(other.status);
    expect(await release(other.attempt.id)).toEqual({ status: 'not_releasable' });
    const unknown = await disclosedSignup('juno_eats');
    await attempts.markUnknown(unknown, { signal: 'interrupted' });
    await expect(release(unknown, job)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(
      credentialAuthorityRequest(
        { thread: job.thread_id, operation: 'release', authority: unknown, site: ORIGIN },
        main,
        { attempts },
      ),
    ).rejects.toMatchObject({ code: 'invalid-args' });
    expect(await pending()).toEqual([]);
    expect(cards).toEqual([]);
  });

  it('asks the principal plainly, once, and a rejection leaves the change unresolved and its site held', async () => {
    const { id } = await disclosedChange();
    await attempts.markUnknown(id, { signal: 'interrupted' });
    await holdSite();
    expect(await release(id)).toEqual({ status: 'awaiting_principal' });
    expect(await release(id)).toEqual({ status: 'awaiting_principal' });
    expect(await pending()).toHaveLength(1);
    expect(cards).toHaveLength(1);
    const card = JSON.parse(cards[0]) as { question: string };
    expect(card.question).toContain(`I can’t tell whether shop.example changed the password for "${USERNAME}".`);
    expect(card.question).toContain('keep the previous one saved');
    expect(card.question).toContain('This won’t undo changes on the site.');
    expect(card.question).toContain('discard the new password');
    expect(card.question).toContain('reset the password by email');
    await click('reject');
    const declined = notes().at(-1) ?? '';
    expect(declined).toContain(`The principal chose to keep waiting on the password change for "${USERNAME}"`);
    expect(declined).not.toMatch(/admin|browser_credential_release|appr-/u);
    expect(await attempts.get(id)).toMatchObject({ phase: 'unknown' });
    expect(await lease()).toEqual({ job_id: job.thread_id });
    expect(await ask({ operation: 'change_password', site: ORIGIN, username: USERNAME })).toEqual({ status: 'busy' });
  });

  it('finishes an already committed change on approval without reporting a discarded password or holding its site', async () => {
    const { id, itemId } = await disclosedChange();
    const password = fixture.attemptPassword(id);
    await attempts.markUnknown(id, { signal: 'interrupted' });
    await holdSite();
    expect(await release(id)).toEqual({ status: 'awaiting_principal' });
    await attempts.confirm(id, { signal: 'late_response' });
    fixture.setUnavailable(true);
    await click('approve');
    expect(await attempts.get(id)).toMatchObject({ phase: 'finalized', owned_login_id: itemId });
    expect(await lease()).toBeUndefined();
    expect(notes().at(-1)).toContain('was not released: another step settled it first');
    expect(notes().at(-1)).not.toContain('discarded');
    fixture.setUnavailable(false);
    expect(await fixture.store.secret(itemId, 'password', ORIGIN)).toBe(password);
  });

  it('on approval ends the attempt as the principal released it, lifts its site, completes the cancellation and frees the account, discarding the generated password', async () => {
    const id = await disclosedSignup();
    await attempts.markAwaitingVerification(id);
    await holdSite();
    expect(await ask({ operation: 'signup', site: ORIGIN, username: USERNAME })).toEqual({ status: 'busy' });
    const { cancelBrowserJob } = await import('./cancel.js');
    expect(await cancelBrowserJob(job.thread_id!)).toMatchObject({ status: 'in_progress' });
    expect(await release(id)).toEqual({ status: 'awaiting_principal' });
    const signup = JSON.parse(cards[0]) as { title: string; question: string };
    expect(signup.title).toBe('Stop waiting for this signup?');
    expect(signup.question).toContain('I can’t tell whether shop.example created the account');
    expect(signup.question).toContain('Email verification is still pending.');
    expect(signup.question).not.toContain('previous one saved');
    // Asking changes nothing: only the principal's decision does.
    expect(await attempts.get(id)).toMatchObject({ phase: 'awaiting_verification' });
    expect(await lease()).toEqual({ job_id: job.thread_id });
    await click('approve');
    const released = await attempts.get(id);
    expect(released).toMatchObject({ phase: 'rejected', owned_login_id: null, finalized_at: null });
    expect(JSON.parse(released!.evidence_json!)).toMatchObject({ release: 'principal' });
    expect(await lease()).toBeUndefined();
    expect(await getDb().get('SELECT controller FROM gws_ea_browser_errands WHERE id = ?', job.thread_id)).toEqual({
      controller: 'cancelled',
    });
    expect(closed).toContain(job.thread_id);
    expect(fixture.hasPending(id)).toBe(false);
    expect(notes().at(-1)).toContain('generated password was discarded');
    // The account is no longer busy: a new errand may sign up for it.
    const next = (await resolveSystemSession('browser', 'system:a2a:main:next-errand')).session;
    const second = await credentialAuthorityRequest(
      { thread: next.thread_id, operation: 'signup', site: ORIGIN, username: USERNAME },
      main,
      { attempts },
    );
    expect(second).toMatchObject({ status: 'recorded' });
    // A signup whose emailed confirmation code the host already used asks about an unknown outcome, not unconfirmed.
    const secondId = String(second.authority);
    await attempts.disclose(secondId, { jobId: next.thread_id!, origin: ORIGIN });
    await attempts.markAwaitingVerification(secondId);
    await attempts.markUnknown(secondId, { signal: 'none', activation: 'activated', via: 'code' });
    expect(
      await credentialAuthorityRequest(
        {
          action: 'credential_authority',
          requestId: 'release-2',
          thread: next.thread_id,
          operation: 'release',
          authority: secondId,
        },
        main,
        { attempts },
      ),
    ).toEqual({ status: 'awaiting_principal' });
    const secondCard = JSON.parse(cards.at(-1)!) as { question: string };
    expect(secondCard.question).toContain('I can’t tell whether shop.example created the account');
    expect(secondCard.question).not.toContain('Email verification');
  });

  it('resolves releases by errand ID or thread ID and lets main release orphaned holds while rejecting non-main callers', async () => {
    const now = new Date().toISOString();
    const errandId = 'errand-v2-cred-1';
    const threadId = `system:browser:${errandId}`;
    const otherErrandId = 'errand-v2-other-2';
    const otherThreadId = `system:browser:${otherErrandId}`;
    const v2Session = (await resolveSystemSession('browser', threadId)).session;
    const otherSession = (await resolveSystemSession('browser', otherThreadId)).session;
    for (const [id, thread, sessionId] of [
      [errandId, threadId, v2Session.id],
      [otherErrandId, otherThreadId, otherSession.id],
    ] as const) {
      await getDb().run(
        `INSERT INTO gws_ea_browser_errands (
           id, thread_id, browser_session_id, source_agent_group_id, matter_id,
           title, goal, identity_context, mandate_json, mandate_revision,
           controller, control_epoch, created_at, updated_at
         ) VALUES (?, ?, ?, 'main', NULL, 'Sign up', 'Sign up', 'assistant', '{}', 1, 'agent', 1, ?, ?)`,
        id,
        thread,
        sessionId,
        now,
        now,
      );
    }

    const prepared = await attempts.prepareSignup({ jobId: errandId, origin: ORIGIN, username: 'v2_signup' });
    if (prepared.status !== 'prepared') throw new Error(prepared.status);
    const holdId = prepared.attempt.id;
    await attempts.disclose(holdId, { jobId: errandId, origin: ORIGIN });
    await attempts.markUnknown(holdId, { signal: 'interrupted' });

    // Non-orphaned hold rejects wrong existing errand and empty thread, but matches by errand ID or thread ID.
    expect(
      await credentialAuthorityRequest({ thread: otherErrandId, operation: 'release', authority: holdId }, main, {
        attempts,
      }),
    ).toEqual({ status: 'not_releasable' });
    expect(
      await credentialAuthorityRequest({ thread: '', operation: 'release', authority: holdId }, main, { attempts }),
    ).toEqual({ status: 'not_releasable' });
    expect(
      await credentialAuthorityRequest({ thread: errandId, operation: 'release', authority: holdId }, main, {
        attempts,
      }),
    ).toEqual({ status: 'awaiting_principal' });
    expect(
      await credentialAuthorityRequest({ thread: threadId, operation: 'release', authority: holdId }, main, {
        attempts,
      }),
    ).toEqual({ status: 'awaiting_principal' });

    // Delete the errand row to create an orphaned hold, and prepare a fresh orphaned attempt.
    const orphanPrepared = await attempts.prepareSignup({
      jobId: 'errand-deleted-orphan',
      origin: ORIGIN,
      username: 'v2_orphan',
    });
    if (orphanPrepared.status !== 'prepared') throw new Error(orphanPrepared.status);
    const orphanId = orphanPrepared.attempt.id;
    await attempts.disclose(orphanId, { jobId: 'errand-deleted-orphan', origin: ORIGIN });
    await attempts.markUnknown(orphanId, { signal: 'interrupted' });
    const orphanAttempt = (await attempts.get(orphanId))!;

    // Orphan notice names the exact settle_browser_hold call with disposition and hold_id.
    const notice = orphanCredentialNotice(orphanAttempt);
    expect(notice).toContain('settle_browser_hold');
    expect(notice).toContain('disposition "release_credential_hold"');
    expect(notice).toContain(`hold_id ${orphanId}`);
    expect(notice).toContain(`errand_id ${orphanAttempt.job_id}`);

    // A non-main delegator with browser-delegate access cannot release an orphaned hold.
    await createAgentGroup({ id: 'helper', name: 'Helper', folder: 'helper', agent_provider: null, created_at: now });
    await ensureContainerConfig('helper');
    await updateContainerConfigJson('helper', 'capabilities', ['browser-delegate']);
    const helper = (await resolveSystemSession('helper', 'system:task:helper')).session;
    await expect(
      credentialAuthorityRequest({ thread: '', operation: 'release', authority: orphanId }, helper, { attempts }),
    ).rejects.toMatchObject({ code: 'forbidden' });

    // Main can release the orphaned hold even with an empty thread, and approving releases it cleanly.
    expect(
      await credentialAuthorityRequest({ thread: '', operation: 'release', authority: orphanId }, main, { attempts }),
    ).toEqual({ status: 'awaiting_principal' });
    const orphanApproval = (await pending()).find((row) => row.payload.includes(orphanId));
    expect(orphanApproval).toBeDefined();
    await handleApprovalsResponse({
      questionId: orphanApproval!.approval_id,
      value: 'approve',
      userId: PRINCIPAL,
      channelType: DM.channelType,
      platformId: DM.platformId,
      threadId: null,
    });
    expect(await attempts.get(orphanId)).toMatchObject({ phase: 'rejected' });
  });

  it('revokes former principal authority and withdraws superseded release cards when the principal changes', async () => {
    const orphanPrepared = await attempts.prepareSignup({
      jobId: 'errand-orphan-principal-switch',
      origin: ORIGIN,
      username: 'v2_orphan_switch',
    });
    if (orphanPrepared.status !== 'prepared') throw new Error(orphanPrepared.status);
    const orphanId = orphanPrepared.attempt.id;
    await attempts.disclose(orphanId, { jobId: 'errand-orphan-principal-switch', origin: ORIGIN });
    await attempts.markUnknown(orphanId, { signal: 'interrupted' });

    // First request creates a pending release card for PRINCIPAL; repeating reuses it.
    expect(
      await credentialAuthorityRequest({ thread: '', operation: 'release', authority: orphanId }, main, { attempts }),
    ).toEqual({ status: 'awaiting_principal' });
    expect(
      await credentialAuthorityRequest({ thread: '', operation: 'release', authority: orphanId }, main, { attempts }),
    ).toEqual({ status: 'awaiting_principal' });
    const firstCards = (await pending()).filter((row) => row.payload.includes(orphanId));
    expect(firstCards).toHaveLength(1);
    expect(firstCards[0]).toMatchObject({ approver_user_id: PRINCIPAL, status: 'pending' });

    // Changing the selected principal revokes the former principal's release authority on existing pending cards.
    const secondPrincipal = 'gchat:principal-2';
    const at = new Date(Date.now() + 1_000).toISOString();
    await createMessagingGroup({
      id: 'mg-principal-2-dm',
      channel_type: 'gchat',
      platform_id: 'spaces/dm-principal-2',
      name: 'Taylor',
      is_group: 0,
      unknown_sender_policy: 'strict',
      created_at: at,
    });
    await upsertUser({ id: secondPrincipal, kind: 'gchat', display_name: 'Taylor', created_at: at });
    await bindVerifiedPrincipalUser(secondPrincipal, at);
    await upsertUserDm({
      user_id: secondPrincipal,
      channel_type: 'gchat',
      messaging_group_id: 'mg-principal-2-dm',
      resolved_at: at,
    });

    // Even before a fresh release card is requested, the former principal approving their old card must be refused.
    await handleApprovalsResponse({
      questionId: firstCards[0]!.approval_id,
      value: 'approve',
      userId: PRINCIPAL,
      channelType: DM.channelType,
      platformId: DM.platformId,
      threadId: null,
    });
    expect(await attempts.get(orphanId)).toMatchObject({ phase: 'unknown' });
    expect(notes().at(-1)).toContain('only the principal can decide that');

    // A second attempt whose old card is still pending has that old card withdrawn when a fresh card is issued for the new principal.
    const supersededPrepared = await attempts.prepareSignup({
      jobId: 'errand-orphan-principal-withdraw',
      origin: ORIGIN,
      username: 'v2_orphan_withdraw',
    });
    if (supersededPrepared.status !== 'prepared') throw new Error(supersededPrepared.status);
    const supersededId = supersededPrepared.attempt.id;
    await attempts.disclose(supersededId, { jobId: 'errand-orphan-principal-withdraw', origin: ORIGIN });
    await attempts.markUnknown(supersededId, { signal: 'interrupted' });
    // Seed a pending card held by the former principal for this attempt.
    await createPendingApproval({
      ...firstCards[0]!,
      approval_id: 'appr-former-principal-stale',
      payload: JSON.stringify({ attemptId: supersededId, jobId: 'errand-orphan-principal-withdraw' }),
      approver_user_id: PRINCIPAL,
      status: 'pending',
    });

    expect(
      await credentialAuthorityRequest({ thread: '', operation: 'release', authority: supersededId }, main, {
        attempts,
      }),
    ).toEqual({ status: 'awaiting_principal' });
    const afterSwitchCards = (await pending()).filter((row) => row.payload.includes(supersededId));
    expect(afterSwitchCards).toHaveLength(1);
    const secondCard = afterSwitchCards[0];
    expect(secondCard).toMatchObject({ approver_user_id: secondPrincipal, status: 'pending' });
    expect(secondCard!.approval_id).not.toBe('appr-former-principal-stale');

    // A non-pending row for the current principal must not suppress creating a fresh pending card.
    await getDb().run(
      "UPDATE pending_approvals SET status = 'rejected' WHERE approval_id = ?",
      secondCard!.approval_id,
    );
    expect(
      await credentialAuthorityRequest({ thread: '', operation: 'release', authority: supersededId }, main, {
        attempts,
      }),
    ).toEqual({ status: 'awaiting_principal' });
    const pendingForSecond = (await pending()).filter(
      (row) =>
        row.payload.includes(supersededId) && row.approver_user_id === secondPrincipal && row.status === 'pending',
    );
    expect(pendingForSecond).toHaveLength(1);
    expect(pendingForSecond[0]!.approval_id).not.toBe(secondCard!.approval_id);

    // The current principal approving their fresh card releases the attempt cleanly.
    await handleApprovalsResponse({
      questionId: pendingForSecond[0]!.approval_id,
      value: 'approve',
      userId: secondPrincipal,
      channelType: 'gchat',
      platformId: 'spaces/dm-principal-2',
      threadId: null,
    });
    expect(await attempts.get(supersededId)).toMatchObject({ phase: 'rejected' });
  });

  it('does not withdraw pending release approvals belonging to the same approver during concurrent release requests', async () => {
    const prepared = await attempts.prepareSignup({
      jobId: 'errand-concurrent-release',
      origin: ORIGIN,
      username: 'v2_concurrent_release',
    });
    if (prepared.status !== 'prepared') throw new Error(prepared.status);
    const attemptId = prepared.attempt.id;
    await attempts.disclose(attemptId, { jobId: 'errand-concurrent-release', origin: ORIGIN });
    await attempts.markUnknown(attemptId, { signal: 'interrupted' });

    // Simulate two concurrent release requests both passing the open-approval check before either inserts.
    const realDb = getDb();
    const origGet = realDb.get.bind(realDb);
    let releaseOpenChecks = 0;
    const withdrawSpy = vi.spyOn(approvalsLifecycle, 'withdrawApproval');
    const getSpy = vi.spyOn(realDb, 'get').mockImplementation(async (sql, ...params) => {
      if (sql.includes('FROM pending_approvals WHERE action = ? AND payload = ? AND approver_user_id = ?')) {
        releaseOpenChecks += 1;
        if (releaseOpenChecks <= 2) return undefined;
      }
      return origGet(sql, ...params);
    });
    try {
      const [first, second] = await Promise.all([
        credentialAuthorityRequest({ thread: '', operation: 'release', authority: attemptId }, main, { attempts }),
        credentialAuthorityRequest({ thread: '', operation: 'release', authority: attemptId }, main, { attempts }),
      ]);
      expect(first).toEqual({ status: 'awaiting_principal' });
      expect(second).toEqual({ status: 'awaiting_principal' });
      expect(releaseOpenChecks).toBe(2);
      expect(withdrawSpy).not.toHaveBeenCalled();
    } finally {
      getSpy.mockRestore();
      withdrawSpy.mockRestore();
    }

    const surviving = (await pending()).filter(
      (row) => row.payload.includes(attemptId) && row.approver_user_id === PRINCIPAL && row.status === 'pending',
    );
    expect(surviving.length).toBeGreaterThanOrEqual(1);
    expect(notes()).toEqual([]);
  });

  it('refuses executeCredentialForm with forbidden when errand identity cannot be resolved', async () => {
    const jobId = job.thread_id!;
    const prepared = await attempts.prepareSignup({
      jobId,
      origin: ORIGIN,
      username: 'v2_unresolved_identity',
    });
    if (prepared.status !== 'prepared') throw new Error(prepared.status);
    await getDb().run('DELETE FROM gws_ea_browser_errands WHERE id = ?', jobId);
    const execution = {
      job: { id: jobId },
      request: { id: 'req-unresolved' },
      store: new BrowserStore(getDb()),
      runtime: {},
      page: vi.fn(),
      signal: new AbortController().signal,
      remaining: () => 10_000,
      assertActive: async () => undefined,
      wakeWaiters: vi.fn(async () => undefined),
    } as unknown as BrowserExecutionContext;
    await expect(
      executeCredentialForm(execution, { authority: prepared.attempt.id, operation: 'reconcile' }, { attempts }),
    ).rejects.toMatchObject({
      code: 'forbidden',
      message: 'Could not verify the errand account context; credential action refused.',
    });
  });
});

describe("a signup's account email", () => {
  const recordedAttempts = () => attempts.unresolved();

  beforeEach(async () => {
    await getDb().run(
      `UPDATE gws_ea_profile SET assistant_alias = NULL, assistant_first_name = ?, assistant_workspace_email = ? WHERE singleton = 1`,
      'Juno',
      'juno@corp.example',
    );
  });

  it("answers alias_unavailable for one under the assistant's own address until an alias is recorded, then refuses it naming the alias, and records one only under the alias", async () => {
    for (const username of ['juno@corp.example', 'Juno+Shop@corp.example'])
      expect(await ask({ operation: 'signup', site: ORIGIN, username }), username).toEqual({
        status: 'alias_unavailable',
      });
    expect(await recordedAttempts()).toEqual([]);
    await recordWebAlias('onuj@corp.example');
    await expect(ask({ operation: 'signup', site: ORIGIN, username: 'juno@corp.example' })).rejects.toMatchObject({
      code: 'forbidden',
      message: expect.stringContaining('onuj@corp.example'),
    });
    expect(await recordedAttempts()).toEqual([]);
    expect(await ask({ operation: 'signup', site: ORIGIN, username: 'onuj+shop@corp.example' })).toMatchObject({
      status: 'recorded',
      username: 'onuj+shop@corp.example',
    });
  });

  it('refuses third-party email signups and permits a non-email username', async () => {
    await recordWebAlias('onuj@corp.example');
    await expect(ask({ operation: 'signup', site: ORIGIN, username: 'someone@example.org' })).rejects.toMatchObject({
      code: 'forbidden',
    });
    expect(await recordedAttempts()).toEqual([]);
    expect(await ask({ operation: 'signup', site: ORIGIN, username: 'onuj_eats' })).toMatchObject({
      status: 'recorded',
      username: 'onuj_eats',
    });
  });

  it('accepts equivalent alias spellings for signup', async () => {
    await recordWebAlias('onuj@gmail.com');
    for (const [index, username] of ['Onuj+shop@gmail.com', 'O.n.u.j@gmail.com', 'O.N.U.J+SHOP@GMAIL.COM'].entries()) {
      expect(
        await ask({ operation: 'signup', site: `https://accounts-${index}.shop.example`, username }),
        username,
      ).toMatchObject({
        status: 'recorded',
        username,
      });
    }
  });

  it("refuses one under the principal's address in any spelling: the assistant never opens an account in their name", async () => {
    await addPrincipalAddress('morgan@principal.example');
    await recordWebAlias('onuj@corp.example');
    await expect(
      ask({ operation: 'signup', site: ORIGIN, username: 'Morgan+shop@principal.example' }),
    ).rejects.toMatchObject({ code: 'forbidden', message: expect.stringMatching(/saved logins/u) });
    expect(await recordedAttempts()).toEqual([]);
  });
});
