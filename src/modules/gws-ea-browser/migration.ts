import type { DbDriver } from '../../db/driver.js';
import type { ModuleMigrationName, PortableMigration } from '../../db/migrations/index.js';

type BrowserMigration = PortableMigration & { name: ModuleMigrationName };

function sqlMigration(
  name: ModuleMigrationName,
  sql: string,
  version = 1,
  disableForeignKeys?: boolean,
): BrowserMigration {
  return {
    version,
    name,
    ...(disableForeignKeys ? { disableForeignKeys } : {}),
    async up(db) {
      await db.exec(sql);
    },
  };
}

async function backfillJobsToErrands(db: DbDriver): Promise<void> {
  if (!(await db.hasTable('gws_ea_browser_jobs'))) return;
  const defaultMandate = JSON.stringify({ spend: { mode: 'confirm_all' }, effects: ['navigate', 'fill', 'choose'] });
  const cols = await db.all<{ name: string }>('PRAGMA table_info(gws_ea_browser_jobs)');
  const hasCancelRequestedCol = cols.some((col) => col.name === 'cancel_requested');
  const mainGroupId = (await db.hasTable('gws_ea_profile'))
    ? ((await db.get<{ main_agent_group_id: string | null }>('SELECT main_agent_group_id FROM gws_ea_profile LIMIT 1'))
        ?.main_agent_group_id ?? null)
    : null;
  const latestFactsExpr = hasCancelRequestedCol
    ? `CASE WHEN cancel_requested = 1 THEN '{"cancel_requested":true}' ELSE NULL END`
    : 'NULL';
  if (mainGroupId !== null) {
    await db.run(
      `INSERT OR IGNORE INTO gws_ea_browser_errands (id, thread_id, browser_session_id, source_agent_group_id, matter_id, title, goal, identity_context, mandate_json, mandate_revision, controller, control_epoch, latest_facts_json, created_at, updated_at)
       SELECT id, thread_id, browser_session_id, source_agent_group_id, NULL, 'Browser errand', 'Migrated browser errand', CASE WHEN source_agent_group_id = ? THEN 'principal' ELSE 'assistant' END, ?, 1, CASE WHEN cancelled = 1 THEN 'cancelled' ELSE 'agent' END, 1, ${latestFactsExpr}, created_at, updated_at FROM gws_ea_browser_jobs`,
      mainGroupId,
      defaultMandate,
    );
  } else {
    await db.run(
      `INSERT OR IGNORE INTO gws_ea_browser_errands (id, thread_id, browser_session_id, source_agent_group_id, matter_id, title, goal, identity_context, mandate_json, mandate_revision, controller, control_epoch, latest_facts_json, created_at, updated_at)
       SELECT id, thread_id, browser_session_id, source_agent_group_id, NULL, 'Browser errand', 'Migrated browser errand', 'assistant', ?, 1, CASE WHEN cancelled = 1 THEN 'cancelled' ELSE 'agent' END, 1, ${latestFactsExpr}, created_at, updated_at FROM gws_ea_browser_jobs`,
      defaultMandate,
    );
  }
}

export const browserReservationBoundsMigration = sqlMigration(
  'module:gws-ea-browser:reservation-bounds',
  'CREATE TABLE gws_ea_browser_reservation_bounds (job_id TEXT PRIMARY KEY REFERENCES gws_ea_browser_jobs(id), bounds_json TEXT NOT NULL, created_at TEXT NOT NULL);',
);

export const browserWatchesMigration = sqlMigration(
  'module:gws-ea-browser:watches',
  `CREATE TABLE gws_ea_browser_watches (
    id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES gws_ea_browser_jobs(id), site TEXT NOT NULL,
    check_recipe_id TEXT NOT NULL, check_recipe_version INTEGER NOT NULL, parameters_json TEXT NOT NULL,
    check_key TEXT NOT NULL, bounds_json TEXT NOT NULL, approval_id TEXT UNIQUE, approval_json TEXT,
    approval_finished_at TEXT, authority_id TEXT,
    status TEXT NOT NULL CHECK(status IN ('awaiting_principal','armed','checking','preparing','booking','booked','expired','cancelled','blocked','outcome_unknown')),
    pending_request_id TEXT, booking_recipe_id TEXT, booking_recipe_version INTEGER,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, next_check_at TEXT NOT NULL
  );
  CREATE INDEX gws_ea_browser_watch_due ON gws_ea_browser_watches(status,next_check_at);
  CREATE INDEX gws_ea_browser_watch_job ON gws_ea_browser_watches(job_id,status);
  CREATE TABLE gws_ea_browser_watch_job_claims (
    job_id TEXT PRIMARY KEY REFERENCES gws_ea_browser_jobs(id),
    state TEXT NOT NULL CHECK(state IN ('available','committing','booked','unknown')),
    watch_id TEXT, authority_id TEXT, attempt_id TEXT, request_id TEXT, commit_started_at TEXT, finished_at TEXT, last_action_index INTEGER
  );
  CREATE TABLE gws_ea_browser_watch_recipe_links (
    check_recipe_id TEXT NOT NULL, check_recipe_version INTEGER NOT NULL, booking_recipe_id TEXT NOT NULL,
    booking_recipe_version INTEGER NOT NULL, source_watch_id TEXT NOT NULL, source_attempt_id TEXT NOT NULL,
    verified_at TEXT NOT NULL, PRIMARY KEY(check_recipe_id,check_recipe_version,booking_recipe_id,booking_recipe_version)
  );
  CREATE TABLE gws_ea_browser_watch_slot_claims (site TEXT NOT NULL, slot_key TEXT NOT NULL, job_id TEXT NOT NULL, watch_id TEXT NOT NULL, attempt_id TEXT NOT NULL, PRIMARY KEY(site,slot_key));
  CREATE TABLE gws_ea_browser_watch_checks (
    id TEXT PRIMARY KEY, site TEXT NOT NULL, check_recipe_id TEXT NOT NULL, check_recipe_version INTEGER NOT NULL,
    parameter_hash TEXT NOT NULL, trigger TEXT NOT NULL CHECK(trigger IN ('timer','notify')),
    scheduled_at TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT, outcome TEXT, next_check_at TEXT, backoff_until TEXT
  );
  CREATE INDEX gws_ea_browser_watch_check_budget ON gws_ea_browser_watch_checks(site,started_at);
  CREATE TABLE gws_ea_browser_watch_check_members (check_id TEXT NOT NULL REFERENCES gws_ea_browser_watch_checks(id), watch_id TEXT NOT NULL REFERENCES gws_ea_browser_watches(id), PRIMARY KEY(check_id,watch_id));
  CREATE TABLE gws_ea_browser_watch_site_state (site TEXT PRIMARY KEY, last_check_at TEXT, last_interval_ms INTEGER, next_allowed_at TEXT, backoff_until TEXT, consecutive_blocks INTEGER NOT NULL DEFAULT 0, budget_scale REAL NOT NULL DEFAULT 1);
  CREATE TABLE gws_ea_browser_watch_notices (watch_id TEXT NOT NULL, event_key TEXT NOT NULL, outcome_json TEXT NOT NULL, created_at TEXT NOT NULL, delivered_at TEXT, PRIMARY KEY(watch_id,event_key));
  CREATE TABLE gws_ea_browser_watch_notify (site TEXT NOT NULL, message_id TEXT NOT NULL, received_at TEXT NOT NULL, consumed_at TEXT, PRIMARY KEY(site,message_id));
  CREATE INDEX gws_ea_browser_watch_pending_notices ON gws_ea_browser_watch_notices(created_at) WHERE delivered_at IS NULL;
  CREATE INDEX gws_ea_browser_watch_pending_notify ON gws_ea_browser_watch_notify(site) WHERE consumed_at IS NULL;
  ALTER TABLE gws_ea_browser_authorities ADD COLUMN watch_id TEXT REFERENCES gws_ea_browser_watches(id);`,
);

export const browserWatchReleaseMigration = sqlMigration(
  'module:gws-ea-browser:watch-release',
  'ALTER TABLE gws_ea_browser_watches ADD COLUMN release_json TEXT;',
);

export const browserRecipesMigration = sqlMigration(
  'module:gws-ea-browser:recipes',
  `CREATE TABLE gws_ea_browser_action_trace (job_id TEXT NOT NULL REFERENCES gws_ea_browser_jobs(id), action_index INTEGER NOT NULL, request_id TEXT NOT NULL, step_json TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(job_id,action_index));
  CREATE TABLE gws_ea_browser_recipes (
    id TEXT PRIMARY KEY, site TEXT NOT NULL, name TEXT NOT NULL, version INTEGER NOT NULL,
    source_job_id TEXT NOT NULL REFERENCES gws_ea_browser_jobs(id), first_action INTEGER NOT NULL, last_action INTEGER NOT NULL,
    parameters_json TEXT NOT NULL, steps_json TEXT NOT NULL, read_only INTEGER NOT NULL CHECK(read_only IN(0,1)),
    created_at TEXT NOT NULL, UNIQUE(site,name,version)
  );
  CREATE INDEX gws_ea_browser_recipes_site ON gws_ea_browser_recipes(site,name,version);`,
);

export const browserQueueMigration = sqlMigration(
  'module:gws-ea-browser:durable-queue',
  `CREATE TABLE gws_ea_browser_jobs (
    id TEXT PRIMARY KEY, thread_id TEXT NOT NULL UNIQUE, browser_session_id TEXT NOT NULL UNIQUE REFERENCES sessions(id),
    source_agent_group_id TEXT NOT NULL REFERENCES agent_groups(id), cancelled INTEGER NOT NULL DEFAULT 0 CHECK(cancelled IN (0,1)),
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE TABLE gws_ea_browser_requests (
    id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES gws_ea_browser_jobs(id), session_id TEXT NOT NULL REFERENCES sessions(id),
    request_id TEXT NOT NULL, action TEXT NOT NULL, payload_json TEXT NOT NULL, budget_ms INTEGER NOT NULL,
    accepted_at TEXT NOT NULL, started_at TEXT, commit_started_at TEXT, answered_at TEXT, answer_json TEXT, delivered_at TEXT,
    UNIQUE(session_id, request_id)
  );
  CREATE INDEX gws_ea_browser_requests_pending ON gws_ea_browser_requests(job_id, answered_at, accepted_at);
  CREATE INDEX gws_ea_browser_requests_delivery ON gws_ea_browser_requests(delivered_at, answered_at);
  CREATE TABLE gws_ea_browser_downloads (
    id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES gws_ea_browser_jobs(id),
    request_id TEXT NOT NULL REFERENCES gws_ea_browser_requests(id), host_path TEXT NOT NULL, filename TEXT NOT NULL,
    bytes INTEGER NOT NULL, inbox_path TEXT, handed_off_at TEXT
  );`,
  2,
);

export const browserSiteLeasesMigration = sqlMigration(
  'module:gws-ea-browser:site-leases',
  `CREATE TABLE gws_ea_browser_site_leases (site TEXT PRIMARY KEY, job_id TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('active', 'idle', 'purchase')), updated_at TEXT NOT NULL);
  CREATE INDEX gws_ea_browser_site_leases_job ON gws_ea_browser_site_leases(job_id);
  CREATE TABLE gws_ea_browser_site_waiters (site TEXT NOT NULL, job_id TEXT NOT NULL, requested_at TEXT NOT NULL, PRIMARY KEY (site, job_id));`,
);

export const browserRetiredCredentialsMigration = sqlMigration(
  'module:gws-ea-browser:retired-credentials',
  'DROP TABLE IF EXISTS gws_ea_browser_credential_attempts',
);

export const browserPurchaseMigration = sqlMigration(
  'module:gws-ea-browser:purchases',
  `ALTER TABLE gws_ea_browser_jobs ADD COLUMN cancel_requested INTEGER NOT NULL DEFAULT 0 CHECK(cancel_requested IN (0,1));
  CREATE TABLE gws_ea_browser_purchase_cards (
    id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES gws_ea_browser_jobs(id), request_id TEXT NOT NULL UNIQUE,
    approval_id TEXT UNIQUE, approval_json TEXT, status TEXT NOT NULL CHECK(status IN ('open','approved','rejected','expired','withdrawn','superseded')),
    facts_json TEXT NOT NULL, bounds_json TEXT NOT NULL, exception_ids_json TEXT NOT NULL, expires_at TEXT NOT NULL, created_at TEXT NOT NULL, notified_at TEXT
  );
  CREATE UNIQUE INDEX gws_ea_browser_current_card ON gws_ea_browser_purchase_cards(job_id) WHERE status = 'open';
  CREATE TABLE gws_ea_browser_reservation_guarantees (
    id TEXT PRIMARY KEY, approval_id TEXT NOT NULL UNIQUE, principal_user_id TEXT NOT NULL, currency TEXT NOT NULL,
    max_total_minor INTEGER NOT NULL CHECK(max_total_minor >= 0), created_at TEXT NOT NULL, revoked_at TEXT
  );
  CREATE TABLE gws_ea_browser_guarantee_proposals (
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id), request_id TEXT NOT NULL UNIQUE,
    approval_id TEXT UNIQUE, currency TEXT NOT NULL, max_total_minor INTEGER NOT NULL, expires_at TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('open','approved','withdrawn','expired','rejected')), created_at TEXT NOT NULL
  );
  CREATE TABLE gws_ea_browser_authorities (
    id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES gws_ea_browser_jobs(id), approval_id TEXT UNIQUE,
    card_id TEXT REFERENCES gws_ea_browser_purchase_cards(id), kind TEXT NOT NULL CHECK(kind IN ('checkout','watch','reservation_guarantee')),
    state TEXT NOT NULL CHECK(state IN ('live','committing','committed','unknown','revoked')),
    facts_json TEXT NOT NULL, bounds_json TEXT NOT NULL, exception_ids_json TEXT NOT NULL,
    guarantee_id TEXT REFERENCES gws_ea_browser_reservation_guarantees(id), attempt_id TEXT NOT NULL UNIQUE,
    expires_at TEXT NOT NULL, created_at TEXT NOT NULL, commit_started_at TEXT, commit_request_id TEXT,
    outcome_json TEXT, notified_at TEXT, UNIQUE(guarantee_id,attempt_id)
  );
  CREATE UNIQUE INDEX gws_ea_browser_live_checkout ON gws_ea_browser_authorities(job_id) WHERE kind = 'checkout' AND state IN ('live','committing');
  CREATE TABLE gws_ea_browser_pending_commits (authority_id TEXT PRIMARY KEY REFERENCES gws_ea_browser_authorities(id), generation INTEGER NOT NULL DEFAULT 0, queued_request_id TEXT);
  CREATE TABLE gws_ea_browser_purchase_attempts (
    id TEXT PRIMARY KEY, authority_id TEXT NOT NULL UNIQUE REFERENCES gws_ea_browser_authorities(id), job_id TEXT NOT NULL,
    site TEXT NOT NULL, facts_json TEXT NOT NULL, attempted_at TEXT NOT NULL, resolution TEXT CHECK(resolution IN ('committed','not_committed')),
    evidence_json TEXT, merchant_record_id TEXT, merchant_account TEXT, reconciled_at TEXT
  );
  CREATE UNIQUE INDEX gws_ea_browser_record_attempt ON gws_ea_browser_purchase_attempts(site,merchant_account,merchant_record_id) WHERE merchant_record_id IS NOT NULL;
  CREATE INDEX gws_ea_browser_unresolved_site ON gws_ea_browser_purchase_attempts(site,resolution);
  CREATE TABLE gws_ea_browser_purchase_blocks (site TEXT PRIMARY KEY, created_at TEXT NOT NULL);`,
  4,
);

export const browserConsentMigration = sqlMigration(
  'module:gws-ea-browser:consent',
  `CREATE TABLE gws_ea_browser_consent_stops (
    id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES gws_ea_browser_jobs(id), site TEXT NOT NULL, origin TEXT NOT NULL,
    wording TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('marketing','opt_out','agreement','bundled','double_negative')),
    form_fingerprint TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('open','requested','approved','rejected','expired','withdrawn')),
    approval_id TEXT UNIQUE, created_at TEXT NOT NULL, requested_at TEXT, decided_at TEXT
  );
  CREATE INDEX gws_ea_browser_consent_stop_job ON gws_ea_browser_consent_stops(job_id,status);
  CREATE TABLE gws_ea_browser_consent_grants (
    id TEXT PRIMARY KEY, site TEXT NOT NULL, origin TEXT NOT NULL, wording TEXT NOT NULL, approval_id TEXT NOT NULL,
    principal_user_id TEXT NOT NULL, created_at TEXT NOT NULL, withdrawn_at TEXT
  );
  CREATE UNIQUE INDEX gws_ea_browser_consent_grant_live ON gws_ea_browser_consent_grants(site,origin,wording) WHERE withdrawn_at IS NULL;`,
);

export const browserIncidentsMigration = sqlMigration(
  'module:gws-ea-browser:incidents',
  `CREATE TABLE gws_ea_browser_incidents (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('unapproved_commit','late_confirmation')), site TEXT NOT NULL,
    job_id TEXT NOT NULL REFERENCES gws_ea_browser_jobs(id), attempt_id TEXT, evidence_key TEXT NOT NULL,
    evidence_json TEXT NOT NULL, created_at TEXT NOT NULL, notified_at TEXT, UNIQUE(job_id,kind,evidence_key)
  );`,
);

export const browserDisclosuresMigration = sqlMigration(
  'module:gws-ea-browser:disclosures',
  `CREATE TABLE gws_ea_browser_disclosures (
    job_id TEXT NOT NULL REFERENCES gws_ea_browser_jobs(id), site TEXT NOT NULL,
    value_id TEXT NOT NULL CHECK(value_id LIKE 'pv-%'), created_at TEXT NOT NULL, PRIMARY KEY(job_id,site,value_id)
  );`,
);

export const browserGenericCheckoutMigration = sqlMigration(
  'module:gws-ea-browser:generic-checkout',
  `CREATE TABLE gws_ea_browser_free_attempts (
    id TEXT PRIMARY KEY, job_id TEXT NOT NULL, request_id TEXT NOT NULL UNIQUE, site TEXT NOT NULL, platform TEXT,
    account_key TEXT, facts_json TEXT NOT NULL, attempted_at TEXT NOT NULL,
    resolution TEXT CHECK(resolution IN ('committed','not_committed')), evidence_json TEXT, merchant_record_id TEXT, reconciled_at TEXT
  );
  CREATE INDEX gws_ea_browser_free_attempts_site ON gws_ea_browser_free_attempts(site,resolution);
  ALTER TABLE gws_ea_browser_purchase_attempts ADD COLUMN platform TEXT;
  ALTER TABLE gws_ea_browser_purchase_attempts ADD COLUMN account_key TEXT;
  ALTER TABLE gws_ea_browser_purchase_cards ADD COLUMN change_text TEXT;`,
);

export const browserWatchRegionMigration = sqlMigration(
  'module:gws-ea-browser:watch-region',
  `ALTER TABLE gws_ea_browser_watches ADD COLUMN region_json TEXT;
  ALTER TABLE gws_ea_browser_watches ADD COLUMN region_baseline TEXT;
  ALTER TABLE gws_ea_browser_watches ADD COLUMN region_marked_at TEXT;
  ALTER TABLE gws_ea_browser_watches ADD COLUMN region_missing_since TEXT;`,
);

export const browserPurchaseOutcomesMigration = sqlMigration(
  'module:gws-ea-browser:purchase-outcomes',
  `ALTER TABLE gws_ea_browser_purchase_attempts ADD COLUMN resolution_source TEXT CHECK(resolution_source IN ('page','email','principal','step'));
  ALTER TABLE gws_ea_browser_purchase_attempts ADD COLUMN unconfirmed_at TEXT;
  ALTER TABLE gws_ea_browser_purchase_attempts ADD COLUMN notified_at TEXT;
  ALTER TABLE gws_ea_browser_purchase_attempts ADD COLUMN answer_card_id TEXT;
  ALTER TABLE gws_ea_browser_free_attempts ADD COLUMN resolution_source TEXT CHECK(resolution_source IN ('page','email','principal','step'));
  ALTER TABLE gws_ea_browser_free_attempts ADD COLUMN unconfirmed_at TEXT;
  ALTER TABLE gws_ea_browser_free_attempts ADD COLUMN notified_at TEXT;
  ALTER TABLE gws_ea_browser_free_attempts ADD COLUMN answer_card_id TEXT;
  CREATE TABLE gws_ea_browser_purchase_waiters (site TEXT NOT NULL, job_id TEXT NOT NULL, requested_at TEXT NOT NULL, released_at TEXT, PRIMARY KEY(site,job_id));`,
);

export const browserFreeAttemptsRetiredMigration = sqlMigration(
  'module:gws-ea-browser:retired-free-attempts',
  'DROP TABLE IF EXISTS gws_ea_browser_free_attempts',
);

export const browserConsentOutcomesMigration: BrowserMigration = {
  version: 1,
  name: 'module:gws-ea-browser:consent-outcomes',
  async up(db) {
    await db.exec(`
      ALTER TABLE gws_ea_browser_consent_stops ADD COLUMN outcome_notified_at TEXT;
      CREATE INDEX gws_ea_browser_consent_pending_outcomes ON gws_ea_browser_consent_stops(decided_at,id)
        WHERE outcome_notified_at IS NULL AND status IN ('approved','rejected','expired','withdrawn');
    `);
    await db.run(
      "UPDATE gws_ea_browser_consent_stops SET outcome_notified_at = ? WHERE requested_at IS NULL AND approval_id IS NULL AND status = 'approved'",
      new Date().toISOString(),
    );
  },
};

export const browserWatchAddressMigration = sqlMigration(
  'module:gws-ea-browser:watch-address',
  `UPDATE gws_ea_browser_authorities SET watch_id = NULL WHERE watch_id IS NOT NULL;
  DELETE FROM gws_ea_browser_watch_notices;
  DELETE FROM gws_ea_browser_watch_slot_claims;
  DROP TABLE gws_ea_browser_watch_check_members;
  DROP TABLE gws_ea_browser_watch_checks;
  DROP TABLE gws_ea_browser_watch_recipe_links;
  DROP TABLE gws_ea_browser_watches;
  CREATE TABLE gws_ea_browser_watches (
    id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES gws_ea_browser_jobs(id), site TEXT NOT NULL,
    address TEXT NOT NULL, bounds_json TEXT NOT NULL, approval_id TEXT UNIQUE, approval_json TEXT,
    approval_finished_at TEXT, authority_id TEXT,
    status TEXT NOT NULL CHECK(status IN ('awaiting_principal','armed','checking','preparing','booking','booked','expired','cancelled','blocked','outcome_unknown')),
    pending_request_id TEXT, booking_recipe_id TEXT, booking_recipe_version INTEGER,
    booking_parameters_json TEXT NOT NULL DEFAULT '{}', release_json TEXT, region_json TEXT, region_baseline TEXT,
    region_marked_at TEXT, region_missing_since TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, next_check_at TEXT NOT NULL
  );
  CREATE INDEX gws_ea_browser_watch_due ON gws_ea_browser_watches(status,next_check_at);
  CREATE INDEX gws_ea_browser_watch_job ON gws_ea_browser_watches(job_id,status);
  CREATE TABLE gws_ea_browser_watch_checks (
    id TEXT PRIMARY KEY, site TEXT NOT NULL, trigger TEXT NOT NULL CHECK(trigger IN ('timer','notify')),
    scheduled_at TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT, outcome TEXT, next_check_at TEXT, backoff_until TEXT
  );
  CREATE INDEX gws_ea_browser_watch_check_budget ON gws_ea_browser_watch_checks(site,started_at);
  CREATE TABLE gws_ea_browser_watch_check_members (check_id TEXT NOT NULL REFERENCES gws_ea_browser_watch_checks(id), watch_id TEXT NOT NULL REFERENCES gws_ea_browser_watches(id), PRIMARY KEY(check_id,watch_id));
  CREATE TABLE gws_ea_browser_watch_recipe_links (site TEXT NOT NULL, booking_recipe_id TEXT NOT NULL, booking_recipe_version INTEGER NOT NULL, source_watch_id TEXT NOT NULL, source_attempt_id TEXT NOT NULL, verified_at TEXT NOT NULL, PRIMARY KEY(site,booking_recipe_id,booking_recipe_version));`,
);

export const browserTakeoverMigration = sqlMigration(
  'module:gws-ea-browser:challenge-takeover',
  `CREATE TABLE gws_ea_browser_challenge_stops (
    id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES gws_ea_browser_jobs(id), site TEXT NOT NULL, url TEXT NOT NULL,
    fallback_url TEXT NOT NULL, document_loader TEXT,
    status TEXT NOT NULL CHECK(status IN ('open','unavailable','superseded','active','handed_back','expired','cancelled','withdrawn','disconnected')),
    takeover_id TEXT UNIQUE, approval_id TEXT UNIQUE, leased_sites_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL, activated_at TEXT, expires_at TEXT, ended_at TEXT, grace_until TEXT,
    outcome_delivered_at TEXT, suppression_cleared_at TEXT
  );
  CREATE UNIQUE INDEX gws_ea_browser_challenge_active_job ON gws_ea_browser_challenge_stops(job_id) WHERE status = 'active';
  CREATE INDEX gws_ea_browser_challenge_stops_job ON gws_ea_browser_challenge_stops(job_id, status);
  CREATE INDEX gws_ea_browser_challenge_stops_active_expiry ON gws_ea_browser_challenge_stops(expires_at) WHERE status = 'active';
  CREATE INDEX gws_ea_browser_challenge_pending_outcomes ON gws_ea_browser_challenge_stops(ended_at, id)
    WHERE outcome_delivered_at IS NULL AND status IN ('handed_back','expired','cancelled','withdrawn','disconnected');
  CREATE INDEX gws_ea_browser_challenge_grace ON gws_ea_browser_challenge_stops(job_id, grace_until) WHERE grace_until IS NOT NULL;`,
);

export const browserTakeoverStopKindMigration = sqlMigration(
  'module:gws-ea-browser:takeover-stop-kind',
  "ALTER TABLE gws_ea_browser_challenge_stops ADD COLUMN stop_kind TEXT NOT NULL DEFAULT 'challenge' CHECK(stop_kind IN ('challenge','blocked_action'));",
);

const paymentIntentsTableSql = (
  table: string,
  ref: string,
  instruments = "'card','steering_token'",
): string => `CREATE TABLE ${table} (
  id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES ${ref}, request_id TEXT NOT NULL,
  attempt_seq INTEGER NOT NULL DEFAULT 1, site TEXT NOT NULL, provider_id TEXT NOT NULL,
  approval_mode TEXT NOT NULL CHECK(approval_mode IN ('external','host_card')),
  instrument_kind TEXT NOT NULL CHECK(instrument_kind IN (${instruments})),
  state TEXT NOT NULL CHECK(state IN ('creating','awaiting_approval','requires_action','approved_ready','issuing','committing','committed','unconfirmed','revoking','aborted')),
  cancel_requested INTEGER NOT NULL DEFAULT 0 CHECK(cancel_requested IN (0,1)),
  idempotency_key TEXT NOT NULL UNIQUE, external_request_id TEXT, approval_url TEXT, next_action_json TEXT,
  status_card_approval_id TEXT UNIQUE, status_card_json TEXT, authority_id TEXT, facts_json TEXT NOT NULL,
  bounds_json TEXT NOT NULL, surface_json TEXT NOT NULL, change_text TEXT, abort_reason TEXT, expires_at TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, notified_at TEXT
);`;

const PAYMENT_INTENTS_INDEXES = `
  CREATE UNIQUE INDEX gws_ea_browser_active_payment_intent ON gws_ea_browser_payment_intents(job_id)
    WHERE state IN ('creating','awaiting_approval','requires_action','approved_ready','issuing','committing');
  CREATE INDEX gws_ea_browser_payment_intent_state ON gws_ea_browser_payment_intents(state, approval_mode, updated_at);
  CREATE INDEX gws_ea_browser_payment_intent_request ON gws_ea_browser_payment_intents(job_id, request_id);
  CREATE INDEX gws_ea_browser_payment_intent_authority ON gws_ea_browser_payment_intents(authority_id) WHERE authority_id IS NOT NULL;`;

export const browserPaymentIntentsMigration = sqlMigration(
  'module:gws-ea-browser:payment-intents',
  `${paymentIntentsTableSql('gws_ea_browser_payment_intents', 'gws_ea_browser_jobs(id)')}
  ${PAYMENT_INTENTS_INDEXES}
  ALTER TABLE gws_ea_browser_authorities ADD COLUMN payment_intent_id TEXT REFERENCES gws_ea_browser_payment_intents(id);`,
);

export const browserErrandsMigration: BrowserMigration = {
  version: 1,
  name: 'module:gws-ea-browser:errands',
  async up(db) {
    await db.exec(`
      CREATE TABLE gws_ea_browser_errands (
        id TEXT PRIMARY KEY, thread_id TEXT NOT NULL UNIQUE, browser_session_id TEXT UNIQUE REFERENCES sessions(id),
        source_agent_group_id TEXT NOT NULL REFERENCES agent_groups(id), matter_id TEXT, title TEXT NOT NULL, goal TEXT NOT NULL,
        identity_context TEXT NOT NULL CHECK(identity_context IN ('guest','assistant','principal')),
        mandate_json TEXT NOT NULL, mandate_revision INTEGER NOT NULL DEFAULT 1,
        controller TEXT NOT NULL DEFAULT 'agent' CHECK(controller IN ('agent','awaiting_decision','principal_claiming','principal','principal_frozen','principal_paused','principal_interrupted','reconciling','completed','cancelled')),
        claim_return_to TEXT CHECK(claim_return_to IS NULL OR claim_return_to IN ('agent','awaiting_decision','reconciling')),
        control_epoch INTEGER NOT NULL DEFAULT 1,
        private_mode INTEGER NOT NULL DEFAULT 0 CHECK(private_mode IN (0,1)),
        principal_touched INTEGER NOT NULL DEFAULT 0 CHECK(principal_touched IN (0,1)),
        reconciliation_required INTEGER NOT NULL DEFAULT 0 CHECK(reconciliation_required IN (0,1)),
        judge_in_flight INTEGER NOT NULL DEFAULT 0 CHECK(judge_in_flight IN (0,1)),
        input_draining INTEGER NOT NULL DEFAULT 0 CHECK(input_draining IN (0,1)),
        effect_state TEXT NOT NULL DEFAULT 'none' CHECK(effect_state IN ('none','unknown','confirmed')),
        effect_attempt_id TEXT,
        effect_proof_json TEXT,
        principal_profile_lease TEXT CHECK(principal_profile_lease IS NULL OR principal_profile_lease IN ('assistant','principal')),
        waiting_for_profile INTEGER NOT NULL DEFAULT 0 CHECK(waiting_for_profile IN (0,1)),
        hold_expires_at TEXT, current_url TEXT, open_tabs_json TEXT NOT NULL DEFAULT '[]',
        latest_report_json TEXT, latest_facts_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX gws_ea_browser_errand_profile_lease ON gws_ea_browser_errands(principal_profile_lease) WHERE principal_profile_lease IS NOT NULL;
      CREATE INDEX gws_ea_browser_errands_controller ON gws_ea_browser_errands(controller, updated_at);
      CREATE INDEX gws_ea_browser_errands_source ON gws_ea_browser_errands(source_agent_group_id, controller);
      CREATE INDEX gws_ea_browser_errands_matter ON gws_ea_browser_errands(matter_id) WHERE matter_id IS NOT NULL;
      CREATE INDEX gws_ea_browser_errands_waiting_profile ON gws_ea_browser_errands(identity_context, waiting_for_profile) WHERE waiting_for_profile = 1;
      CREATE TABLE gws_ea_browser_errand_events (
        id TEXT PRIMARY KEY, errand_id TEXT NOT NULL REFERENCES gws_ea_browser_errands(id), control_epoch INTEGER NOT NULL,
        kind TEXT NOT NULL, actor TEXT NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE INDEX gws_ea_browser_errand_events_errand ON gws_ea_browser_errand_events(errand_id, created_at, id);
      CREATE TABLE gws_ea_browser_decisions (
        id TEXT PRIMARY KEY, errand_id TEXT NOT NULL REFERENCES gws_ea_browser_errands(id), control_epoch INTEGER NOT NULL,
        mandate_revision INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('decide','judge_confirm','takeover_prompt','unknown_disposition')),
        status TEXT NOT NULL CHECK(status IN ('open','answered','superseded','withdrawn','expired')),
        approval_id TEXT UNIQUE,
        prompt_json TEXT NOT NULL,
        binding_json TEXT,
        answer_json TEXT,
        expires_at TEXT,
        created_at TEXT NOT NULL,
        decided_at TEXT,
        wake_delivered_at TEXT
      );
      CREATE UNIQUE INDEX gws_ea_browser_open_decision ON gws_ea_browser_decisions(errand_id) WHERE status = 'open';
      CREATE INDEX gws_ea_browser_decisions_errand ON gws_ea_browser_decisions(errand_id, created_at);
      CREATE TABLE gws_ea_browser_watch_claims (
        watch_id TEXT PRIMARY KEY, errand_id TEXT NOT NULL REFERENCES gws_ea_browser_errands(id),
        state TEXT NOT NULL CHECK(state IN ('available','committing','booked','unknown')),
        attempt_id TEXT, request_id TEXT, commit_started_at TEXT, finished_at TEXT, updated_at TEXT NOT NULL
      );
      CREATE INDEX gws_ea_browser_watch_claims_errand ON gws_ea_browser_watch_claims(errand_id, state);
    `);
    if (await db.hasTable('gws_ea_browser_requests')) {
      const owners = await db.columnOwners?.('control_epoch');
      if (owners === undefined || !owners.includes('gws_ea_browser_requests')) {
        await db.exec('ALTER TABLE gws_ea_browser_requests ADD COLUMN control_epoch INTEGER;');
      }
    }
    await backfillJobsToErrands(db);
  },
};

export const browserSiteLeasesProfileMigration = sqlMigration(
  'module:gws-ea-browser:site-leases-profile',
  `CREATE TABLE gws_ea_browser_site_leases_next (
    identity_context TEXT NOT NULL DEFAULT 'principal' CHECK (identity_context IN ('assistant', 'principal')),
    site TEXT NOT NULL, job_id TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('active', 'idle', 'purchase')),
    updated_at TEXT NOT NULL, PRIMARY KEY (identity_context, site)
  );
  INSERT INTO gws_ea_browser_site_leases_next (identity_context, site, job_id, state, updated_at)
  SELECT 'principal', site, job_id, state, updated_at FROM gws_ea_browser_site_leases;
  DROP TABLE gws_ea_browser_site_leases;
  ALTER TABLE gws_ea_browser_site_leases_next RENAME TO gws_ea_browser_site_leases;
  CREATE INDEX gws_ea_browser_site_leases_job ON gws_ea_browser_site_leases(job_id);
  CREATE TABLE gws_ea_browser_site_waiters_next (
    identity_context TEXT NOT NULL DEFAULT 'principal' CHECK (identity_context IN ('assistant', 'principal')),
    site TEXT NOT NULL, job_id TEXT NOT NULL, requested_at TEXT NOT NULL, PRIMARY KEY (identity_context, site, job_id)
  );
  INSERT INTO gws_ea_browser_site_waiters_next (identity_context, site, job_id, requested_at)
  SELECT 'principal', site, job_id, requested_at FROM gws_ea_browser_site_waiters;
  DROP TABLE gws_ea_browser_site_waiters;
  ALTER TABLE gws_ea_browser_site_waiters_next RENAME TO gws_ea_browser_site_waiters;`,
);

const REQ_COLS =
  'id, job_id, session_id, request_id, action, payload_json, budget_ms, control_epoch, accepted_at, started_at, commit_started_at, answered_at, answer_json, delivered_at';
const DL_COLS = 'id, job_id, request_id, host_path, filename, bytes, inbox_path, handed_off_at';
const PI_COLS =
  'id, job_id, request_id, attempt_seq, site, provider_id, approval_mode, instrument_kind, state, cancel_requested, idempotency_key, external_request_id, approval_url, next_action_json, status_card_approval_id, status_card_json, authority_id, facts_json, bounds_json, surface_json, change_text, abort_reason, expires_at, created_at, updated_at, notified_at';

export const browserErrandFkRepointMigration: BrowserMigration = {
  version: 1,
  name: 'module:gws-ea-browser:errand-fk-repoint',
  disableForeignKeys: true,
  async up(db) {
    await backfillJobsToErrands(db);
    if (await db.hasTable('gws_ea_browser_requests')) {
      await db.exec(`
        CREATE TABLE gws_ea_browser_requests_next (
          id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES gws_ea_browser_errands(id), session_id TEXT NOT NULL REFERENCES sessions(id),
          request_id TEXT NOT NULL, action TEXT NOT NULL, payload_json TEXT NOT NULL, budget_ms INTEGER NOT NULL, control_epoch INTEGER,
          accepted_at TEXT NOT NULL, started_at TEXT, commit_started_at TEXT, answered_at TEXT, answer_json TEXT, delivered_at TEXT,
          UNIQUE(session_id, request_id)
        );
        INSERT INTO gws_ea_browser_requests_next (${REQ_COLS}) SELECT ${REQ_COLS} FROM gws_ea_browser_requests;
        DROP TABLE gws_ea_browser_requests;
        ALTER TABLE gws_ea_browser_requests_next RENAME TO gws_ea_browser_requests;
        CREATE INDEX gws_ea_browser_requests_pending ON gws_ea_browser_requests(job_id, answered_at, accepted_at);
        CREATE INDEX gws_ea_browser_requests_delivery ON gws_ea_browser_requests(delivered_at, answered_at);
      `);
    }
    if (await db.hasTable('gws_ea_browser_downloads')) {
      await db.exec(`
        CREATE TABLE gws_ea_browser_downloads_next (
          id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES gws_ea_browser_errands(id),
          request_id TEXT NOT NULL REFERENCES gws_ea_browser_requests(id), host_path TEXT NOT NULL, filename TEXT NOT NULL,
          bytes INTEGER NOT NULL, inbox_path TEXT, handed_off_at TEXT
        );
        INSERT INTO gws_ea_browser_downloads_next (${DL_COLS}) SELECT ${DL_COLS} FROM gws_ea_browser_downloads;
        DROP TABLE gws_ea_browser_downloads;
        ALTER TABLE gws_ea_browser_downloads_next RENAME TO gws_ea_browser_downloads;
      `);
    }
    if (await db.hasTable('gws_ea_browser_disclosures')) {
      await db.exec(`
        CREATE TABLE gws_ea_browser_disclosures_next (
          job_id TEXT NOT NULL REFERENCES gws_ea_browser_errands(id), site TEXT NOT NULL,
          value_id TEXT NOT NULL CHECK(value_id LIKE 'pv-%'), created_at TEXT NOT NULL, PRIMARY KEY(job_id, site, value_id)
        );
        INSERT INTO gws_ea_browser_disclosures_next (job_id, site, value_id, created_at)
        SELECT job_id, site, value_id, created_at FROM gws_ea_browser_disclosures;
        DROP TABLE gws_ea_browser_disclosures;
        ALTER TABLE gws_ea_browser_disclosures_next RENAME TO gws_ea_browser_disclosures;
      `);
    }
    if (await db.hasTable('gws_ea_browser_payment_intents')) {
      await db.exec(`
        ${paymentIntentsTableSql('gws_ea_browser_payment_intents_next', 'gws_ea_browser_errands(id)')}
        INSERT INTO gws_ea_browser_payment_intents_next (${PI_COLS}) SELECT ${PI_COLS} FROM gws_ea_browser_payment_intents;
        DROP TABLE gws_ea_browser_payment_intents;
        ALTER TABLE gws_ea_browser_payment_intents_next RENAME TO gws_ea_browser_payment_intents;
        ${PAYMENT_INTENTS_INDEXES}
      `);
    }
  },
};

export const browserWatchOverhaulMigration: BrowserMigration = {
  version: 1,
  name: 'module:gws-ea-browser:watch-overhaul',
  disableForeignKeys: true,
  async up(db) {
    if (!(await db.hasTable('gws_ea_browser_errands'))) return;
    if (await db.hasTable('gws_ea_browser_watches')) {
      const watchCarry =
        'approval_id, approval_json, approval_finished_at, authority_id, status, pending_request_id, booking_recipe_id, booking_recipe_version, booking_parameters_json, release_json, region_json, region_baseline, region_marked_at, region_missing_since, created_at, updated_at, next_check_at';
      await db.exec(`
        CREATE TABLE gws_ea_browser_watches_next (
          id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES gws_ea_browser_errands(id), site TEXT NOT NULL,
          address TEXT NOT NULL, bounds_json TEXT NOT NULL,
          on_match TEXT NOT NULL DEFAULT 'wake_to_confirm' CHECK(on_match IN ('wake_to_confirm','wake_to_book')),
          playwright_version TEXT, ignore_text_json TEXT NOT NULL DEFAULT '[]',
          subtractive_selectors_json TEXT NOT NULL DEFAULT '[]', consent_cookies_json TEXT NOT NULL DEFAULT '[]',
          rearm_count INTEGER NOT NULL DEFAULT 0, approval_id TEXT UNIQUE, approval_json TEXT, approval_finished_at TEXT,
          authority_id TEXT,
          status TEXT NOT NULL CHECK(status IN ('awaiting_principal','armed','checking','triggered','preparing','booking','booked','expired','cancelled','blocked','outcome_unknown')),
          pending_request_id TEXT, booking_recipe_id TEXT, booking_recipe_version INTEGER,
          booking_parameters_json TEXT NOT NULL DEFAULT '{}', release_json TEXT, region_json TEXT, region_baseline TEXT,
          region_marked_at TEXT, region_missing_since TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, next_check_at TEXT NOT NULL
        );
        INSERT INTO gws_ea_browser_watches_next (id, job_id, site, address, bounds_json, on_match, ${watchCarry})
        SELECT id, job_id, site, address, bounds_json,
               CASE WHEN booking_recipe_id IS NOT NULL OR LOWER(site) = 'resy.com' OR approval_id IS NOT NULL THEN 'wake_to_book' ELSE 'wake_to_confirm' END,
               ${watchCarry}
        FROM gws_ea_browser_watches
        WHERE job_id IN (SELECT id FROM gws_ea_browser_errands);
        DROP TABLE gws_ea_browser_watches;
        ALTER TABLE gws_ea_browser_watches_next RENAME TO gws_ea_browser_watches;
        CREATE INDEX gws_ea_browser_watch_due ON gws_ea_browser_watches(status, next_check_at);
        CREATE INDEX gws_ea_browser_watch_job ON gws_ea_browser_watches(job_id, status);
      `);
      for (const child of [
        'gws_ea_browser_watch_check_members',
        'gws_ea_browser_watch_notices',
        'gws_ea_browser_watch_slot_claims',
      ]) {
        if (await db.hasTable(child)) {
          await db.exec(`DELETE FROM ${child} WHERE watch_id NOT IN (SELECT id FROM gws_ea_browser_watches);`);
        }
      }
    }
    if ((await db.hasTable('gws_ea_browser_watch_job_claims')) && (await db.hasTable('gws_ea_browser_watch_claims'))) {
      const migratedAt = new Date().toISOString();
      await db.run(
        `INSERT OR IGNORE INTO gws_ea_browser_watch_claims (watch_id, errand_id, state, attempt_id, request_id, commit_started_at, finished_at, updated_at)
         SELECT watch_id, job_id, state, attempt_id, request_id, commit_started_at, finished_at, COALESCE(finished_at, commit_started_at, ?)
         FROM gws_ea_browser_watch_job_claims
         WHERE watch_id IS NOT NULL
           AND watch_id IN (SELECT id FROM gws_ea_browser_watches)
           AND job_id IN (SELECT id FROM gws_ea_browser_errands)`,
        migratedAt,
      );
    }
  },
};

const RETIRED_TABLES = [
  'gws_ea_browser_purchase_waiters',
  'gws_ea_browser_purchase_blocks',
  'gws_ea_browser_purchase_attempts',
  'gws_ea_browser_pending_commits',
  'gws_ea_browser_free_attempts',
  'gws_ea_browser_authorities',
  'gws_ea_browser_purchase_cards',
  'gws_ea_browser_reservation_bounds',
  'gws_ea_browser_guarantee_proposals',
  'gws_ea_browser_reservation_guarantees',
  'gws_ea_browser_consent_grants',
  'gws_ea_browser_consent_stops',
  'gws_ea_browser_watch_recipe_links',
  'gws_ea_browser_watch_job_claims',
  'gws_ea_browser_watch_slot_claims',
  'gws_ea_browser_action_trace',
  'gws_ea_browser_recipes',
  'gws_ea_browser_incidents',
  'gws_ea_browser_challenge_stops',
  'gws_ea_browser_jobs',
] as const;

export const browserHandbackMigration = sqlMigration(
  'module:gws-ea-browser:handback',
  `ALTER TABLE gws_ea_browser_errands ADD COLUMN principal_touch_id TEXT;
   ALTER TABLE gws_ea_browser_errands ADD COLUMN pending_handback_epoch INTEGER;
   CREATE INDEX gws_ea_browser_history ON gws_ea_browser_errands(updated_at, id);
   CREATE INDEX gws_ea_browser_pending_handback ON gws_ea_browser_errands(id) WHERE pending_handback_epoch IS NOT NULL;`,
);

// Older hosts did not record insertion order. Only an open confirmation
// or the sole candidate for the current mandate can safely be carried over.
// Leave ambiguous histories intact for the principal and require a fresh grant.
export const browserConfirmationMigration = sqlMigration(
  'module:gws-ea-browser:current-confirmation',
  `ALTER TABLE gws_ea_browser_errands ADD COLUMN latest_confirmation_id TEXT;
   UPDATE gws_ea_browser_errands
   SET latest_confirmation_id = (
     SELECT CASE WHEN COUNT(*) = 1 THEN MAX(d.id) ELSE MAX(CASE WHEN d.status = 'open' THEN d.id END) END
       FROM gws_ea_browser_decisions d
      WHERE d.errand_id = gws_ea_browser_errands.id AND d.kind = 'judge_confirm'
        AND d.control_epoch = gws_ea_browser_errands.control_epoch
        AND d.mandate_revision = gws_ea_browser_errands.mandate_revision
   );`,
);

/** Admits payments the site charges to what it already holds. SQLite cannot widen a CHECK in place. */
export const browserOnFilePaymentMigration: BrowserMigration = {
  version: 1,
  name: 'module:gws-ea-browser:on-file-payment',
  disableForeignKeys: true,
  async up(db) {
    await db.exec(`
      ${paymentIntentsTableSql('gws_ea_browser_payment_intents_next', 'gws_ea_browser_errands(id)', "'card','steering_token','on_file'")}
      INSERT INTO gws_ea_browser_payment_intents_next (${PI_COLS}) SELECT ${PI_COLS} FROM gws_ea_browser_payment_intents;
      DROP TABLE gws_ea_browser_payment_intents;
      ALTER TABLE gws_ea_browser_payment_intents_next RENAME TO gws_ea_browser_payment_intents;
      ${PAYMENT_INTENTS_INDEXES}
    `);
  },
};

export const browserLegacyCleanupMigration: BrowserMigration = {
  version: 1,
  name: 'module:gws-ea-browser:legacy-cleanup',
  disableForeignKeys: true,
  async up(db) {
    const at = new Date().toISOString();
    const cancelledWatchApprovalIds: string[] = [];
    if (await db.hasTable('gws_ea_browser_watches')) {
      const legacyWatches = await db.all<{
        id: string;
        job_id: string;
        site: string;
        status: string;
        approval_id: string | null;
      }>(
        `SELECT id, job_id, site, status, approval_id FROM gws_ea_browser_watches
         WHERE status IN ('awaiting_principal','armed','checking','triggered','preparing','booking')
           AND (booking_recipe_id IS NOT NULL OR LOWER(site) = 'resy.com')`,
      );
      const hasNotices = await db.hasTable('gws_ea_browser_watch_notices');
      for (const watch of legacyWatches) {
        if (watch.approval_id) cancelledWatchApprovalIds.push(watch.approval_id);
        const nextStatus = watch.status === 'booking' ? 'outcome_unknown' : 'cancelled';
        await db.run(
          'UPDATE gws_ea_browser_watches SET status = ?, pending_request_id = NULL, updated_at = ? WHERE id = ?',
          nextStatus,
          at,
          watch.id,
        );
        if (hasNotices) {
          await db.run(
            `INSERT INTO gws_ea_browser_watch_notices (watch_id, event_key, outcome_json, created_at)
             VALUES (?, 'legacy_watch_upgrade_cancelled', ?, ?) ON CONFLICT(watch_id, event_key) DO NOTHING`,
            watch.id,
            JSON.stringify({
              type: 'browser_watch_outcome',
              job: watch.job_id,
              errand_id: watch.job_id,
              watch_id: watch.id,
              site: watch.site,
              status: nextStatus,
              reason: 'legacy_watch_retired',
            }),
            at,
          );
        }
      }
    }
    const hasErrands = await db.hasTable('gws_ea_browser_errands');
    const hasErrandEvents = await db.hasTable('gws_ea_browser_errand_events');
    const hasDecisions = await db.hasTable('gws_ea_browser_decisions');
    const hasPaymentIntents = await db.hasTable('gws_ea_browser_payment_intents');

    if (await db.hasTable('gws_ea_browser_purchase_attempts')) {
      const attemptCols = new Set(
        (await db.all<{ name: string }>('PRAGMA table_info(gws_ea_browser_purchase_attempts)')).map((c) => c.name),
      );
      const selectExtras = [
        attemptCols.has('platform') ? 'platform' : 'NULL AS platform',
        attemptCols.has('account_key') ? 'account_key' : 'NULL AS account_key',
        attemptCols.has('unconfirmed_at') ? 'unconfirmed_at' : 'NULL AS unconfirmed_at',
      ].join(', ');
      const unresolvedAttempts = await db.all<{
        id: string;
        authority_id: string;
        job_id: string;
        site: string;
        facts_json: string;
        attempted_at: string;
        evidence_json: string | null;
        platform: string | null;
        account_key: string | null;
        unconfirmed_at: string | null;
      }>(
        `SELECT id, authority_id, job_id, site, facts_json, attempted_at, evidence_json, ${selectExtras}
         FROM gws_ea_browser_purchase_attempts
         WHERE resolution IS NULL
         ORDER BY attempted_at DESC, id DESC`,
      );
      if (unresolvedAttempts.length > 0) {
        if (!hasErrands) {
          throw new Error(
            'Cannot retire gws_ea_browser_purchase_attempts while unresolved purchase attempts exist without gws_ea_browser_errands.',
          );
        }
        const migratedAttemptErrands = new Set<string>();
        for (const attempt of unresolvedAttempts) {
          const errand = await db.get<{
            id: string;
            controller: string;
            control_epoch: number;
            mandate_revision: number;
            effect_state: string;
          }>(
            `SELECT id, controller, control_epoch, mandate_revision, effect_state
             FROM gws_ea_browser_errands
             WHERE id = ? OR thread_id = ?
             ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END
             LIMIT 1`,
            attempt.job_id,
            attempt.job_id,
            attempt.job_id,
          );
          if (!errand) {
            throw new Error(
              `Cannot retire gws_ea_browser_purchase_attempts: unresolved attempt ${attempt.id} has no matching errand row.`,
            );
          }
          const matchingIntent = hasPaymentIntents
            ? await db.get<{ id: string }>(
                'SELECT id FROM gws_ea_browser_payment_intents WHERE id = ? LIMIT 1',
                attempt.id,
              )
            : undefined;
          let paymentIntentId: string | null = matchingIntent?.id ?? null;
          // Preserve every unresolved legacy attempt durably in gws_ea_browser_payment_intents so resolving only
          // the newest attempt cannot clear the errand's reconciliation barrier while older attempts remain unknown.
          if (hasPaymentIntents && !matchingIntent) {
            await db.run(
              `INSERT OR IGNORE INTO gws_ea_browser_payment_intents
               (id, job_id, request_id, attempt_seq, site, provider_id, approval_mode, instrument_kind, state, cancel_requested, idempotency_key, authority_id, facts_json, bounds_json, surface_json, created_at, updated_at)
               VALUES (?, ?, ?, 1, ?, 'legacy', 'host_card', 'card', 'unconfirmed', 0, ?, ?, ?, '{}', '{}', ?, ?)`,
              attempt.id,
              errand.id,
              `legacy-attempt-${attempt.id}`,
              attempt.site,
              `legacy-attempt-${attempt.id}`,
              attempt.authority_id,
              attempt.facts_json,
              attempt.attempted_at,
              attempt.unconfirmed_at ?? at,
            );
            const createdIntent = await db.get<{ id: string }>(
              'SELECT id FROM gws_ea_browser_payment_intents WHERE id = ? LIMIT 1',
              attempt.id,
            );
            paymentIntentId = createdIntent?.id ?? null;
          }
          if (hasErrandEvents) {
            await db.run(
              `INSERT OR IGNORE INTO gws_ea_browser_errand_events
               (id, errand_id, control_epoch, kind, actor, payload_json, created_at)
               VALUES (?, ?, ?, 'legacy_purchase_attempt_migrated', 'host', ?, ?)`,
              `evt-legacy-purchase-${attempt.id}`,
              errand.id,
              errand.control_epoch,
              JSON.stringify({
                attempt_id: attempt.id,
                authority_id: attempt.authority_id,
                site: attempt.site,
                facts_json: attempt.facts_json,
                attempted_at: attempt.attempted_at,
                evidence_json: attempt.evidence_json,
                unconfirmed_at: attempt.unconfirmed_at,
                platform: attempt.platform,
                account_key: attempt.account_key,
                payment_intent_id: paymentIntentId,
              }),
              at,
            );
          }
          if (!migratedAttemptErrands.has(errand.id)) {
            migratedAttemptErrands.add(errand.id);
            const fallbackUrl = attempt.site ? `https://${attempt.site}/` : null;
            await db.run(
              `UPDATE gws_ea_browser_errands
               SET effect_state = CASE WHEN effect_state = 'none' THEN 'unknown' ELSE effect_state END,
                   effect_attempt_id = COALESCE(effect_attempt_id, ?),
                   reconciliation_required = 1,
                   current_url = COALESCE(current_url, ?),
                   updated_at = ?
               WHERE id = ?`,
              attempt.id,
              fallbackUrl,
              at,
              errand.id,
            );
            if (errand.controller === 'agent' && errand.effect_state !== 'confirmed' && hasDecisions) {
              const existingOpen = await db.get<{ id: string }>(
                "SELECT id FROM gws_ea_browser_decisions WHERE errand_id = ? AND status = 'open' LIMIT 1",
                errand.id,
              );
              if (!existingOpen) {
                await db.run(
                  `INSERT INTO gws_ea_browser_decisions
                   (id, errand_id, control_epoch, mandate_revision, kind, status, prompt_json, created_at)
                   VALUES (?, ?, ?, ?, 'unknown_disposition', 'open', ?, ?)`,
                  `dec-legacy-purchase-${attempt.id}`,
                  errand.id,
                  errand.control_epoch,
                  errand.mandate_revision,
                  JSON.stringify({
                    title: 'Confirm previous purchase outcome',
                    summary: `An earlier purchase attempt on ${attempt.site} was still unresolved during upgrade. Confirm whether it completed before retrying.`,
                    site: attempt.site,
                    attempt_id: attempt.id,
                    options: [
                      { label: 'Already submitted', value: 'already_submitted' },
                      { label: 'Did not submit', value: 'did_not_submit' },
                    ],
                  }),
                  at,
                );
                await db.run(
                  "UPDATE gws_ea_browser_errands SET controller = 'awaiting_decision', updated_at = ? WHERE id = ? AND controller = 'agent'",
                  at,
                  errand.id,
                );
              }
            }
          }
        }
      }
    }

    if (await db.hasTable('gws_ea_browser_challenge_stops')) {
      const openChallengeStops = await db.all<{
        id: string;
        job_id: string;
        site: string;
        url: string;
        status: string;
        takeover_id: string | null;
        approval_id: string | null;
      }>(
        `SELECT id, job_id, site, url, status, takeover_id, approval_id
         FROM gws_ea_browser_challenge_stops
         WHERE status IN ('open', 'active')
         ORDER BY created_at DESC, id DESC`,
      );
      if (openChallengeStops.length > 0 && hasErrands) {
        for (const stop of openChallengeStops) {
          const errand = await db.get<{
            id: string;
            controller: string;
            control_epoch: number;
          }>(
            `SELECT id, controller, control_epoch
             FROM gws_ea_browser_errands
             WHERE id = ? OR thread_id = ?
             ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END
             LIMIT 1`,
            stop.job_id,
            stop.job_id,
            stop.job_id,
          );
          if (!errand) continue;
          if (errand.controller !== 'completed' && errand.controller !== 'cancelled') {
            await db.run(
              `UPDATE gws_ea_browser_errands
               SET controller = CASE WHEN controller = 'awaiting_decision' THEN controller ELSE 'principal_interrupted' END,
                   current_url = COALESCE(current_url, ?),
                   reconciliation_required = 1,
                   updated_at = ?
               WHERE id = ?`,
              stop.url || (stop.site ? `https://${stop.site}/` : null),
              at,
              errand.id,
            );
          }
          if (hasErrandEvents) {
            await db.run(
              `INSERT OR IGNORE INTO gws_ea_browser_errand_events
               (id, errand_id, control_epoch, kind, actor, payload_json, created_at)
               VALUES (?, ?, ?, 'legacy_takeover_migrated', 'host', ?, ?)`,
              `evt-legacy-takeover-${stop.id}`,
              errand.id,
              errand.control_epoch,
              JSON.stringify({
                stop_id: stop.id,
                takeover_id: stop.takeover_id,
                approval_id: stop.approval_id,
                status: stop.status,
                site: stop.site,
                url: stop.url,
              }),
              at,
            );
          }
        }
      }
    }

    if (await db.hasTable('pending_approvals')) {
      await db.run(
        "DELETE FROM pending_approvals WHERE status = 'pending' AND action IN ('browser_consent','browser_reservation_guarantee')",
      );
      // Keep delivered legacy browser_takeover cards until host startup withdraws and edits them with a terminal outcome.
      await db.run(
        "DELETE FROM pending_approvals WHERE status = 'pending' AND action = 'browser_takeover' AND platform_message_id IS NULL",
      );
      for (const approvalId of cancelledWatchApprovalIds) {
        await db.run("DELETE FROM pending_approvals WHERE approval_id = ? AND status = 'pending'", approvalId);
      }
    }
    await db.exec(RETIRED_TABLES.map((t) => `DROP TABLE IF EXISTS ${t};`).join('\n'));
  },
};
