import type { ModuleMigrationName, PortableMigration } from '../../db/migrations/index.js';

/** A delegating agent's reservation bounds, independent of facts supplied by a page or browser job. */
export const browserReservationBoundsMigration: PortableMigration & { name: ModuleMigrationName } = {
  version: 1,
  name: 'module:gws-ea-browser:reservation-bounds',
  async up(db) {
    await db.exec(`
      CREATE TABLE gws_ea_browser_reservation_bounds (
        job_id TEXT PRIMARY KEY REFERENCES gws_ea_browser_jobs(id),
        bounds_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
  },
};

/** Watch grants and the one booking claim outlive queues and browser processes. */
export const browserWatchesMigration: PortableMigration & { name: ModuleMigrationName } = {
  version: 1,
  name: 'module:gws-ea-browser:watches',
  async up(db) {
    await db.exec(`
      CREATE TABLE gws_ea_browser_watches (
        id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES gws_ea_browser_jobs(id), site TEXT NOT NULL,
        check_recipe_id TEXT NOT NULL, check_recipe_version INTEGER NOT NULL,
        parameters_json TEXT NOT NULL, check_key TEXT NOT NULL, bounds_json TEXT NOT NULL,
        approval_id TEXT UNIQUE, approval_json TEXT, approval_finished_at TEXT, authority_id TEXT,
        status TEXT NOT NULL CHECK(status IN ('awaiting_principal','armed','checking','preparing','booking','booked','expired','cancelled','blocked','outcome_unknown')),
        pending_request_id TEXT, booking_recipe_id TEXT, booking_recipe_version INTEGER,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, next_check_at TEXT NOT NULL
      );
      CREATE INDEX gws_ea_browser_watch_due ON gws_ea_browser_watches(status,next_check_at);
      CREATE INDEX gws_ea_browser_watch_job ON gws_ea_browser_watches(job_id,status);
      CREATE TABLE gws_ea_browser_watch_job_claims (
        job_id TEXT PRIMARY KEY REFERENCES gws_ea_browser_jobs(id),
        state TEXT NOT NULL CHECK(state IN ('available','committing','booked','unknown')),
        watch_id TEXT, authority_id TEXT, attempt_id TEXT, request_id TEXT,
        commit_started_at TEXT, finished_at TEXT, last_action_index INTEGER
      );
      CREATE TABLE gws_ea_browser_watch_recipe_links (
        check_recipe_id TEXT NOT NULL, check_recipe_version INTEGER NOT NULL,
        booking_recipe_id TEXT NOT NULL, booking_recipe_version INTEGER NOT NULL,
        source_watch_id TEXT NOT NULL, source_attempt_id TEXT NOT NULL, verified_at TEXT NOT NULL,
        PRIMARY KEY(check_recipe_id,check_recipe_version,booking_recipe_id,booking_recipe_version)
      );
      CREATE TABLE gws_ea_browser_watch_slot_claims (
        site TEXT NOT NULL, slot_key TEXT NOT NULL, job_id TEXT NOT NULL,
        watch_id TEXT NOT NULL, attempt_id TEXT NOT NULL,
        PRIMARY KEY(site,slot_key)
      );
      CREATE TABLE gws_ea_browser_watch_checks (
        id TEXT PRIMARY KEY, site TEXT NOT NULL, check_recipe_id TEXT NOT NULL,
        check_recipe_version INTEGER NOT NULL, parameter_hash TEXT NOT NULL,
        trigger TEXT NOT NULL CHECK(trigger IN ('timer','notify')),
        scheduled_at TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT,
        outcome TEXT, next_check_at TEXT, backoff_until TEXT
      );
      CREATE INDEX gws_ea_browser_watch_check_budget ON gws_ea_browser_watch_checks(site,started_at);
      CREATE TABLE gws_ea_browser_watch_check_members (
        check_id TEXT NOT NULL REFERENCES gws_ea_browser_watch_checks(id),
        watch_id TEXT NOT NULL REFERENCES gws_ea_browser_watches(id),
        PRIMARY KEY(check_id,watch_id)
      );
      CREATE TABLE gws_ea_browser_watch_site_state (
        site TEXT PRIMARY KEY, last_check_at TEXT, last_interval_ms INTEGER,
        next_allowed_at TEXT, backoff_until TEXT, consecutive_blocks INTEGER NOT NULL DEFAULT 0,
        budget_scale REAL NOT NULL DEFAULT 1
      );
      CREATE TABLE gws_ea_browser_watch_notices (
        watch_id TEXT NOT NULL, event_key TEXT NOT NULL, outcome_json TEXT NOT NULL,
        created_at TEXT NOT NULL, delivered_at TEXT, PRIMARY KEY(watch_id,event_key)
      );
      CREATE TABLE gws_ea_browser_watch_notify (
        site TEXT NOT NULL, message_id TEXT NOT NULL, received_at TEXT NOT NULL,
        consumed_at TEXT, PRIMARY KEY(site,message_id)
      );
      CREATE INDEX gws_ea_browser_watch_pending_notices ON gws_ea_browser_watch_notices(created_at) WHERE delivered_at IS NULL;
      CREATE INDEX gws_ea_browser_watch_pending_notify ON gws_ea_browser_watch_notify(site) WHERE consumed_at IS NULL;
      ALTER TABLE gws_ea_browser_authorities ADD COLUMN watch_id TEXT REFERENCES gws_ea_browser_watches(id);
    `);
  },
};

/**
 * A venue's release schedule, written once when its watch is created and outside the bounds the principal
 * approves. Watches set before it have none.
 */
export const browserWatchReleaseMigration: PortableMigration & { name: ModuleMigrationName } = {
  version: 1,
  name: 'module:gws-ea-browser:watch-release',
  async up(db) {
    await db.exec('ALTER TABLE gws_ea_browser_watches ADD COLUMN release_json TEXT;');
  },
};

/** A recipe id is immutable; saving the same task appends a version for future errands. */
export const browserRecipesMigration: PortableMigration & { name: ModuleMigrationName } = {
  version: 1,
  name: 'module:gws-ea-browser:recipes',
  async up(db) {
    await db.exec(`
      CREATE TABLE gws_ea_browser_action_trace (
        job_id TEXT NOT NULL REFERENCES gws_ea_browser_jobs(id),
        action_index INTEGER NOT NULL,
        request_id TEXT NOT NULL,
        step_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY(job_id,action_index)
      );
      CREATE TABLE gws_ea_browser_recipes (
        id TEXT PRIMARY KEY,
        site TEXT NOT NULL,
        name TEXT NOT NULL,
        version INTEGER NOT NULL,
        source_job_id TEXT NOT NULL REFERENCES gws_ea_browser_jobs(id),
        first_action INTEGER NOT NULL,
        last_action INTEGER NOT NULL,
        parameters_json TEXT NOT NULL,
        steps_json TEXT NOT NULL,
        read_only INTEGER NOT NULL CHECK(read_only IN(0,1)),
        created_at TEXT NOT NULL,
        UNIQUE(site,name,version)
      );
      CREATE INDEX gws_ea_browser_recipes_site ON gws_ea_browser_recipes(site,name,version);
    `);
  },
};

export const browserQueueMigration: PortableMigration & { name: ModuleMigrationName } = {
  version: 2,
  name: 'module:gws-ea-browser:durable-queue',
  async up(db) {
    await db.exec(`
      CREATE TABLE gws_ea_browser_jobs (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL UNIQUE,
        browser_session_id TEXT NOT NULL UNIQUE REFERENCES sessions(id),
        source_agent_group_id TEXT NOT NULL REFERENCES agent_groups(id),
        cancelled INTEGER NOT NULL DEFAULT 0 CHECK(cancelled IN (0,1)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE gws_ea_browser_requests (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL REFERENCES gws_ea_browser_jobs(id),
        session_id TEXT NOT NULL REFERENCES sessions(id),
        request_id TEXT NOT NULL,
        action TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        budget_ms INTEGER NOT NULL,
        accepted_at TEXT NOT NULL,
        started_at TEXT,
        commit_started_at TEXT,
        answered_at TEXT,
        answer_json TEXT,
        delivered_at TEXT,
        UNIQUE(session_id, request_id)
      );
      CREATE INDEX gws_ea_browser_requests_pending ON gws_ea_browser_requests(job_id, answered_at, accepted_at);
      CREATE INDEX gws_ea_browser_requests_delivery ON gws_ea_browser_requests(delivered_at, answered_at);
      CREATE TABLE gws_ea_browser_downloads (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL REFERENCES gws_ea_browser_jobs(id),
        request_id TEXT NOT NULL REFERENCES gws_ea_browser_requests(id),
        host_path TEXT NOT NULL,
        filename TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        inbox_path TEXT,
        handed_off_at TEXT
      );
    `);
  },
};

/** Profile-local site ownership and durable wake candidates; never session mailbox state. */
export const browserSiteLeasesMigration: PortableMigration & { name: ModuleMigrationName } = {
  version: 1,
  name: 'module:gws-ea-browser:site-leases',
  async up(db) {
    await db.exec(`
      CREATE TABLE gws_ea_browser_site_leases (
        site TEXT PRIMARY KEY,
        job_id TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('active', 'idle', 'purchase')),
        updated_at TEXT NOT NULL
      );
      CREATE INDEX gws_ea_browser_site_leases_job ON gws_ea_browser_site_leases(job_id);
      CREATE TABLE gws_ea_browser_site_waiters (
        site TEXT NOT NULL,
        job_id TEXT NOT NULL,
        requested_at TEXT NOT NULL,
        PRIMARY KEY (site, job_id)
      );
    `);
  },
};

export const browserRetiredCredentialsMigration: PortableMigration & { name: ModuleMigrationName } = {
  version: 1,
  name: 'module:gws-ea-browser:retired-credentials',
  async up(db) {
    await db.exec('DROP TABLE IF EXISTS gws_ea_browser_credential_attempts');
  },
};

/** Spending state is independent of transient approval cards and session lifetime. */
export const browserPurchaseMigration: PortableMigration & { name: ModuleMigrationName } = {
  version: 4,
  name: 'module:gws-ea-browser:purchases',
  async up(db) {
    await db.exec(`
      ALTER TABLE gws_ea_browser_jobs ADD COLUMN cancel_requested INTEGER NOT NULL DEFAULT 0 CHECK(cancel_requested IN (0,1));
      CREATE TABLE gws_ea_browser_purchase_cards (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL REFERENCES gws_ea_browser_jobs(id),
        request_id TEXT NOT NULL UNIQUE,
        approval_id TEXT UNIQUE,
        approval_json TEXT,
        status TEXT NOT NULL CHECK(status IN ('open','approved','rejected','expired','withdrawn','superseded')),
        facts_json TEXT NOT NULL,
        bounds_json TEXT NOT NULL,
        exception_ids_json TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        notified_at TEXT
      );
      CREATE UNIQUE INDEX gws_ea_browser_current_card ON gws_ea_browser_purchase_cards(job_id) WHERE status = 'open';
      CREATE TABLE gws_ea_browser_reservation_guarantees (
        id TEXT PRIMARY KEY,
        approval_id TEXT NOT NULL UNIQUE,
        principal_user_id TEXT NOT NULL,
        currency TEXT NOT NULL,
        max_total_minor INTEGER NOT NULL CHECK(max_total_minor >= 0),
        created_at TEXT NOT NULL,
        revoked_at TEXT
      );
      CREATE TABLE gws_ea_browser_guarantee_proposals (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id),
        request_id TEXT NOT NULL UNIQUE,
        approval_id TEXT UNIQUE,
        currency TEXT NOT NULL,
        max_total_minor INTEGER NOT NULL,
        expires_at TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('open','approved','withdrawn','expired','rejected')),
        created_at TEXT NOT NULL
      );
      CREATE TABLE gws_ea_browser_authorities (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL REFERENCES gws_ea_browser_jobs(id),
        approval_id TEXT UNIQUE,
        card_id TEXT REFERENCES gws_ea_browser_purchase_cards(id),
        kind TEXT NOT NULL CHECK(kind IN ('checkout','watch','reservation_guarantee')),
        state TEXT NOT NULL CHECK(state IN ('live','committing','committed','unknown','revoked')),
        facts_json TEXT NOT NULL,
        bounds_json TEXT NOT NULL,
        exception_ids_json TEXT NOT NULL,
        guarantee_id TEXT REFERENCES gws_ea_browser_reservation_guarantees(id),
        attempt_id TEXT NOT NULL UNIQUE,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        commit_started_at TEXT,
        commit_request_id TEXT,
        outcome_json TEXT,
        notified_at TEXT,
        UNIQUE(guarantee_id,attempt_id)
      );
      CREATE UNIQUE INDEX gws_ea_browser_live_checkout ON gws_ea_browser_authorities(job_id) WHERE kind = 'checkout' AND state IN ('live','committing');
      CREATE TABLE gws_ea_browser_pending_commits (
        authority_id TEXT PRIMARY KEY REFERENCES gws_ea_browser_authorities(id),
        generation INTEGER NOT NULL DEFAULT 0,
        queued_request_id TEXT
      );
      CREATE TABLE gws_ea_browser_purchase_attempts (
        id TEXT PRIMARY KEY,
        authority_id TEXT NOT NULL UNIQUE REFERENCES gws_ea_browser_authorities(id),
        job_id TEXT NOT NULL,
        site TEXT NOT NULL,
        facts_json TEXT NOT NULL,
        attempted_at TEXT NOT NULL,
        resolution TEXT CHECK(resolution IN ('committed','not_committed')),
        evidence_json TEXT,
        merchant_record_id TEXT,
        merchant_account TEXT,
        reconciled_at TEXT
      );
      CREATE UNIQUE INDEX gws_ea_browser_record_attempt ON gws_ea_browser_purchase_attempts(site,merchant_account,merchant_record_id) WHERE merchant_record_id IS NOT NULL;
      CREATE INDEX gws_ea_browser_unresolved_site ON gws_ea_browser_purchase_attempts(site,resolution);
      CREATE TABLE gws_ea_browser_purchase_blocks (
        site TEXT PRIMARY KEY,
        created_at TEXT NOT NULL
      );
    `);
  },
};

/**
 * Consent stops and the principal's standing grants. A stop is one wording the engine could not agree to on its
 * own, for one job's form; a grant is the principal's agreement to that exact wording on one site and frame
 * origin, live until withdrawn. Grants outlive jobs, so they name no job.
 */
export const browserConsentMigration: PortableMigration & { name: ModuleMigrationName } = {
  version: 1,
  name: 'module:gws-ea-browser:consent',
  async up(db) {
    await db.exec(`
      CREATE TABLE gws_ea_browser_consent_stops (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL REFERENCES gws_ea_browser_jobs(id),
        site TEXT NOT NULL,
        origin TEXT NOT NULL,
        wording TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('marketing','opt_out','agreement','bundled','double_negative')),
        form_fingerprint TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('open','requested','approved','rejected','expired','withdrawn')),
        approval_id TEXT UNIQUE,
        created_at TEXT NOT NULL,
        requested_at TEXT,
        decided_at TEXT
      );
      CREATE INDEX gws_ea_browser_consent_stop_job ON gws_ea_browser_consent_stops(job_id,status);
      CREATE TABLE gws_ea_browser_consent_grants (
        id TEXT PRIMARY KEY,
        site TEXT NOT NULL,
        origin TEXT NOT NULL,
        wording TEXT NOT NULL,
        approval_id TEXT NOT NULL,
        principal_user_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        withdrawn_at TEXT
      );
      CREATE UNIQUE INDEX gws_ea_browser_consent_grant_live ON gws_ea_browser_consent_grants(site,origin,wording) WHERE withdrawn_at IS NULL;
    `);
  },
};

/**
 * Incidents: spending that may have slipped past the host, each recorded with its job's stop. A job records one
 * incident per kind and evidence; an incident from a page names no purchase attempt, and a late confirmation names
 * the attempt recorded not placed.
 */
export const browserIncidentsMigration: PortableMigration & { name: ModuleMigrationName } = {
  version: 1,
  name: 'module:gws-ea-browser:incidents',
  async up(db) {
    await db.exec(`
      CREATE TABLE gws_ea_browser_incidents (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK(kind IN ('unapproved_commit','late_confirmation')),
        site TEXT NOT NULL,
        job_id TEXT NOT NULL REFERENCES gws_ea_browser_jobs(id),
        attempt_id TEXT,
        evidence_key TEXT NOT NULL,
        evidence_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        notified_at TEXT,
        UNIQUE(job_id,kind,evidence_key)
      );
    `);
  },
};

/**
 * Personal-data disclosures: a delegating agent's word that one of its errands may give one site one of the
 * principal's stored private values. A row names the value by its id in the privacy store and never holds it, so
 * no second copy exists; a value removed there leaves its rows naming nothing.
 */
export const browserDisclosuresMigration: PortableMigration & { name: ModuleMigrationName } = {
  version: 1,
  name: 'module:gws-ea-browser:disclosures',
  async up(db) {
    await db.exec(`
      CREATE TABLE gws_ea_browser_disclosures (
        job_id TEXT NOT NULL REFERENCES gws_ea_browser_jobs(id),
        site TEXT NOT NULL,
        value_id TEXT NOT NULL CHECK(value_id LIKE 'pv-%'),
        created_at TEXT NOT NULL,
        PRIMARY KEY(job_id,site,value_id)
      );
    `);
  },
};

/**
 * Checkouts on any site: a free commit's money-less attempt, each paid attempt's payment platform and
 * contact-email account key, and the change a replacement card names, which the change cap counts. Free attempts
 * outlive jobs, so `job_id` is deliberately not a foreign key.
 */
export const browserGenericCheckoutMigration: PortableMigration & { name: ModuleMigrationName } = {
  version: 1,
  name: 'module:gws-ea-browser:generic-checkout',
  async up(db) {
    await db.exec(`
      CREATE TABLE gws_ea_browser_free_attempts (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL,
        request_id TEXT NOT NULL UNIQUE,
        site TEXT NOT NULL,
        platform TEXT,
        account_key TEXT,
        facts_json TEXT NOT NULL,
        attempted_at TEXT NOT NULL,
        resolution TEXT CHECK(resolution IN ('committed','not_committed')),
        evidence_json TEXT,
        merchant_record_id TEXT,
        reconciled_at TEXT
      );
      CREATE INDEX gws_ea_browser_free_attempts_site ON gws_ea_browser_free_attempts(site,resolution);
      ALTER TABLE gws_ea_browser_purchase_attempts ADD COLUMN platform TEXT;
      ALTER TABLE gws_ea_browser_purchase_attempts ADD COLUMN account_key TEXT;
      ALTER TABLE gws_ea_browser_purchase_cards ADD COLUMN change_text TEXT;
    `);
  },
};

/**
 * Wake-on-change watches: on a site with no reader, the region the agent marked, its normalized text as the agent
 * last saw it, when it was marked, and since when the host has not found it. Reader watches leave them null. Wakes
 * are the watch's own notices, so they need no table of their own.
 */
export const browserWatchRegionMigration: PortableMigration & { name: ModuleMigrationName } = {
  version: 1,
  name: 'module:gws-ea-browser:watch-region',
  async up(db) {
    await db.exec(`
      ALTER TABLE gws_ea_browser_watches ADD COLUMN region_json TEXT;
      ALTER TABLE gws_ea_browser_watches ADD COLUMN region_baseline TEXT;
      ALTER TABLE gws_ea_browser_watches ADD COLUMN region_marked_at TEXT;
      ALTER TABLE gws_ea_browser_watches ADD COLUMN region_missing_since TEXT;
    `);
  },
};

/**
 * Purchase outcomes: where each attempt's outcome came from (its page, a step of its checkout, the merchant's
 * email or the principal), when it became unconfirmed and when that was told, and the card that showed the
 * principal a recorded "not placed". A job a `purchase` answered waiting-on-earlier waits on its site until no
 * attempt there is unresolved; `released_at` marks one whose wake is still to be told.
 */
export const browserPurchaseOutcomesMigration: PortableMigration & { name: ModuleMigrationName } = {
  version: 1,
  name: 'module:gws-ea-browser:purchase-outcomes',
  async up(db) {
    await db.exec(`
      ALTER TABLE gws_ea_browser_purchase_attempts ADD COLUMN resolution_source TEXT CHECK(resolution_source IN ('page','email','principal','step'));
      ALTER TABLE gws_ea_browser_purchase_attempts ADD COLUMN unconfirmed_at TEXT;
      ALTER TABLE gws_ea_browser_purchase_attempts ADD COLUMN notified_at TEXT;
      ALTER TABLE gws_ea_browser_purchase_attempts ADD COLUMN answer_card_id TEXT;
      ALTER TABLE gws_ea_browser_free_attempts ADD COLUMN resolution_source TEXT CHECK(resolution_source IN ('page','email','principal','step'));
      ALTER TABLE gws_ea_browser_free_attempts ADD COLUMN unconfirmed_at TEXT;
      ALTER TABLE gws_ea_browser_free_attempts ADD COLUMN notified_at TEXT;
      ALTER TABLE gws_ea_browser_free_attempts ADD COLUMN answer_card_id TEXT;
      CREATE TABLE gws_ea_browser_purchase_waiters (
        site TEXT NOT NULL,
        job_id TEXT NOT NULL,
        requested_at TEXT NOT NULL,
        released_at TEXT,
        PRIMARY KEY(site,job_id)
      );
    `);
  },
};

/** Free checkouts are ordinary presses: nothing records them, and their old attempts settle nothing. */
export const browserFreeAttemptsRetiredMigration: PortableMigration & { name: ModuleMigrationName } = {
  version: 1,
  name: 'module:gws-ea-browser:retired-free-attempts',
  async up(db) {
    await db.exec('DROP TABLE IF EXISTS gws_ea_browser_free_attempts');
  },
};

export const browserConsentOutcomesMigration: PortableMigration & { name: ModuleMigrationName } = {
  version: 1,
  name: 'module:gws-ea-browser:consent-outcomes',
  async up(db) {
    await db.exec(`
      ALTER TABLE gws_ea_browser_consent_stops ADD COLUMN outcome_notified_at TEXT;
      CREATE INDEX gws_ea_browser_consent_pending_outcomes ON gws_ea_browser_consent_stops(decided_at,id)
        WHERE outcome_notified_at IS NULL AND status IN ('approved','rejected','expired','withdrawn');
    `);
    // A direct grant has no card request and returns through its queued tool answer. Once requested_at is
    // set, a null approval id can be an interrupted id write, so deterministic mailbox ids reconcile it.
    await db.run(
      "UPDATE gws_ea_browser_consent_stops SET outcome_notified_at = ? WHERE requested_at IS NULL AND approval_id IS NULL AND status = 'approved'",
      new Date().toISOString(),
    );
  },
};

/**
 * Watches check by the address they were armed on, so no watch or check names a recipe; earlier watches are dropped.
 * A reader watch's booking recipe stays, keyed by site, with the inputs it takes. Authorities that named an earlier
 * watch keep their own record.
 */
export const browserWatchAddressMigration: PortableMigration & { name: ModuleMigrationName } = {
  version: 1,
  name: 'module:gws-ea-browser:watch-address',
  async up(db) {
    await db.exec(`
      UPDATE gws_ea_browser_authorities SET watch_id = NULL WHERE watch_id IS NOT NULL;
      DELETE FROM gws_ea_browser_watch_notices;
      DELETE FROM gws_ea_browser_watch_slot_claims;
      DROP TABLE gws_ea_browser_watch_check_members;
      DROP TABLE gws_ea_browser_watch_checks;
      DROP TABLE gws_ea_browser_watch_recipe_links;
      DROP TABLE gws_ea_browser_watches;
      CREATE TABLE gws_ea_browser_watches (
        id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES gws_ea_browser_jobs(id), site TEXT NOT NULL,
        address TEXT NOT NULL, bounds_json TEXT NOT NULL,
        approval_id TEXT UNIQUE, approval_json TEXT, approval_finished_at TEXT, authority_id TEXT,
        status TEXT NOT NULL CHECK(status IN ('awaiting_principal','armed','checking','preparing','booking','booked','expired','cancelled','blocked','outcome_unknown')),
        pending_request_id TEXT, booking_recipe_id TEXT, booking_recipe_version INTEGER,
        booking_parameters_json TEXT NOT NULL DEFAULT '{}',
        release_json TEXT, region_json TEXT, region_baseline TEXT, region_marked_at TEXT, region_missing_since TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, next_check_at TEXT NOT NULL
      );
      CREATE INDEX gws_ea_browser_watch_due ON gws_ea_browser_watches(status,next_check_at);
      CREATE INDEX gws_ea_browser_watch_job ON gws_ea_browser_watches(job_id,status);
      CREATE TABLE gws_ea_browser_watch_checks (
        id TEXT PRIMARY KEY, site TEXT NOT NULL,
        trigger TEXT NOT NULL CHECK(trigger IN ('timer','notify')),
        scheduled_at TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT,
        outcome TEXT, next_check_at TEXT, backoff_until TEXT
      );
      CREATE INDEX gws_ea_browser_watch_check_budget ON gws_ea_browser_watch_checks(site,started_at);
      CREATE TABLE gws_ea_browser_watch_check_members (
        check_id TEXT NOT NULL REFERENCES gws_ea_browser_watch_checks(id),
        watch_id TEXT NOT NULL REFERENCES gws_ea_browser_watches(id),
        PRIMARY KEY(check_id,watch_id)
      );
      CREATE TABLE gws_ea_browser_watch_recipe_links (
        site TEXT NOT NULL, booking_recipe_id TEXT NOT NULL, booking_recipe_version INTEGER NOT NULL,
        source_watch_id TEXT NOT NULL, source_attempt_id TEXT NOT NULL, verified_at TEXT NOT NULL,
        PRIMARY KEY(site,booking_recipe_id,booking_recipe_version)
      );
    `);
  },
};

/**
 * Host-detected challenge stops and principal browser takeovers. At most one takeover is active per job,
 * enforced by a partial unique index; leased sites track every domain touched during an active takeover
 * orthogonally to site-lease states, and post-handback or expiry grace preserves the solved tab while the
 * browser container wakes.
 */
export const browserTakeoverMigration: PortableMigration & { name: ModuleMigrationName } = {
  version: 1,
  name: 'module:gws-ea-browser:challenge-takeover',
  async up(db) {
    await db.exec(`
      CREATE TABLE gws_ea_browser_challenge_stops (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL REFERENCES gws_ea_browser_jobs(id),
        site TEXT NOT NULL,
        url TEXT NOT NULL,
        fallback_url TEXT NOT NULL,
        document_loader TEXT,
        status TEXT NOT NULL CHECK(status IN ('open','unavailable','superseded','active','handed_back','expired','cancelled','withdrawn','disconnected')),
        takeover_id TEXT UNIQUE,
        approval_id TEXT UNIQUE,
        leased_sites_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        activated_at TEXT,
        expires_at TEXT,
        ended_at TEXT,
        grace_until TEXT,
        outcome_delivered_at TEXT,
        suppression_cleared_at TEXT
      );
      CREATE UNIQUE INDEX gws_ea_browser_challenge_active_job
        ON gws_ea_browser_challenge_stops(job_id) WHERE status = 'active';
      CREATE INDEX gws_ea_browser_challenge_stops_job
        ON gws_ea_browser_challenge_stops(job_id, status);
      CREATE INDEX gws_ea_browser_challenge_stops_active_expiry
        ON gws_ea_browser_challenge_stops(expires_at) WHERE status = 'active';
      CREATE INDEX gws_ea_browser_challenge_pending_outcomes
        ON gws_ea_browser_challenge_stops(ended_at, id)
        WHERE outcome_delivered_at IS NULL AND status IN ('handed_back','expired','cancelled','withdrawn','disconnected');
      CREATE INDEX gws_ea_browser_challenge_grace
        ON gws_ea_browser_challenge_stops(job_id, grace_until) WHERE grace_until IS NOT NULL;
    `);
  },
};

/** Distinguishes interactive challenge stops from script-blocked action stops that escalate to principal takeover. */
export const browserTakeoverStopKindMigration: PortableMigration & { name: ModuleMigrationName } = {
  version: 1,
  name: 'module:gws-ea-browser:takeover-stop-kind',
  async up(db) {
    await db.exec(
      "ALTER TABLE gws_ea_browser_challenge_stops ADD COLUMN stop_kind TEXT NOT NULL DEFAULT 'challenge' CHECK(stop_kind IN ('challenge','blocked_action'));",
    );
  },
};

/**
 * Durable host-sealed payment intents and their link to spending authorities. At most one active intent per job
 * is enforced by a partial unique index; checkout-drift replacements reuse `request_id` with incrementing
 * `attempt_seq` and distinct `idempotency_key`. Card numbers, CVCs, and payment tokens are never stored here.
 */
export const browserPaymentIntentsMigration: PortableMigration & { name: ModuleMigrationName } = {
  version: 1,
  name: 'module:gws-ea-browser:payment-intents',
  async up(db) {
    await db.exec(`
      CREATE TABLE gws_ea_browser_payment_intents (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL REFERENCES gws_ea_browser_jobs(id),
        request_id TEXT NOT NULL,
        attempt_seq INTEGER NOT NULL DEFAULT 1,
        site TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        approval_mode TEXT NOT NULL CHECK(approval_mode IN ('external','host_card')),
        instrument_kind TEXT NOT NULL CHECK(instrument_kind IN ('card','steering_token')),
        state TEXT NOT NULL CHECK(state IN (
          'creating','awaiting_approval','requires_action','approved_ready',
          'issuing','committing','committed','unconfirmed','revoking','aborted'
        )),
        cancel_requested INTEGER NOT NULL DEFAULT 0 CHECK(cancel_requested IN (0,1)),
        idempotency_key TEXT NOT NULL UNIQUE,
        external_request_id TEXT,
        approval_url TEXT,
        next_action_json TEXT,
        status_card_approval_id TEXT UNIQUE,
        status_card_json TEXT,
        authority_id TEXT,
        facts_json TEXT NOT NULL,
        bounds_json TEXT NOT NULL,
        surface_json TEXT NOT NULL,
        change_text TEXT,
        abort_reason TEXT,
        expires_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        notified_at TEXT
      );
      CREATE UNIQUE INDEX gws_ea_browser_active_payment_intent
        ON gws_ea_browser_payment_intents(job_id)
        WHERE state IN ('creating','awaiting_approval','requires_action','approved_ready','issuing','committing');
      CREATE INDEX gws_ea_browser_payment_intent_state
        ON gws_ea_browser_payment_intents(state, approval_mode, updated_at);
      CREATE INDEX gws_ea_browser_payment_intent_request
        ON gws_ea_browser_payment_intents(job_id, request_id);
      CREATE INDEX gws_ea_browser_payment_intent_authority
        ON gws_ea_browser_payment_intents(authority_id) WHERE authority_id IS NOT NULL;
      ALTER TABLE gws_ea_browser_authorities
        ADD COLUMN payment_intent_id TEXT REFERENCES gws_ea_browser_payment_intents(id);
    `);
  },
};

/**
 * Principal-owned durable browser errands, synchronized decisions, private receipt capture,
 * one-booking watch claims, and request control-epoch fencing. Existing jobs are backfilled by
 * identical id so legacy child tables stay valid until later forward migrations drop retired tables.
 */
export const browserErrandsMigration: PortableMigration & { name: ModuleMigrationName } = {
  version: 1,
  name: 'module:gws-ea-browser:errands',
  async up(db) {
    await db.exec(`
      CREATE TABLE gws_ea_browser_errands (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL UNIQUE,
        browser_session_id TEXT UNIQUE REFERENCES sessions(id),
        source_agent_group_id TEXT NOT NULL REFERENCES agent_groups(id),
        matter_id TEXT,
        title TEXT NOT NULL,
        goal TEXT NOT NULL,
        identity_context TEXT NOT NULL CHECK(identity_context IN ('guest','assistant','principal')),
        mandate_json TEXT NOT NULL,
        mandate_revision INTEGER NOT NULL DEFAULT 1,
        controller TEXT NOT NULL DEFAULT 'agent' CHECK(controller IN (
          'agent','awaiting_decision','principal_claiming','principal',
          'principal_frozen','principal_paused','principal_interrupted',
          'reconciling','completed','cancelled'
        )),
        claim_return_to TEXT CHECK(claim_return_to IS NULL OR claim_return_to IN ('agent','awaiting_decision','reconciling')),
        control_epoch INTEGER NOT NULL DEFAULT 1,
        private_mode INTEGER NOT NULL DEFAULT 0 CHECK(private_mode IN (0,1)),
        principal_touched INTEGER NOT NULL DEFAULT 0 CHECK(principal_touched IN (0,1)),
        reconciliation_required INTEGER NOT NULL DEFAULT 0 CHECK(reconciliation_required IN (0,1)),
        judge_in_flight INTEGER NOT NULL DEFAULT 0 CHECK(judge_in_flight IN (0,1)),
        input_draining INTEGER NOT NULL DEFAULT 0 CHECK(input_draining IN (0,1)),
        effect_state TEXT NOT NULL DEFAULT 'none' CHECK(effect_state IN ('none','unknown','confirmed')),
        effect_proof_json TEXT,
        principal_profile_lease TEXT CHECK(principal_profile_lease IS NULL OR principal_profile_lease IN ('assistant','principal')),
        waiting_for_profile INTEGER NOT NULL DEFAULT 0 CHECK(waiting_for_profile IN (0,1)),
        hold_expires_at TEXT,
        current_url TEXT,
        open_tabs_json TEXT NOT NULL DEFAULT '[]',
        latest_report_json TEXT,
        latest_facts_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX gws_ea_browser_errand_profile_lease
        ON gws_ea_browser_errands(principal_profile_lease)
        WHERE principal_profile_lease IS NOT NULL;
      CREATE INDEX gws_ea_browser_errands_controller
        ON gws_ea_browser_errands(controller, updated_at);
      CREATE INDEX gws_ea_browser_errands_source
        ON gws_ea_browser_errands(source_agent_group_id, controller);
      CREATE INDEX gws_ea_browser_errands_matter
        ON gws_ea_browser_errands(matter_id)
        WHERE matter_id IS NOT NULL;
      CREATE INDEX gws_ea_browser_errands_waiting_profile
        ON gws_ea_browser_errands(identity_context, waiting_for_profile)
        WHERE waiting_for_profile = 1;

      CREATE TABLE gws_ea_browser_errand_events (
        id TEXT PRIMARY KEY,
        errand_id TEXT NOT NULL REFERENCES gws_ea_browser_errands(id),
        control_epoch INTEGER NOT NULL,
        kind TEXT NOT NULL,
        actor TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX gws_ea_browser_errand_events_errand
        ON gws_ea_browser_errand_events(errand_id, created_at, id);

      CREATE TABLE gws_ea_browser_decisions (
        id TEXT PRIMARY KEY,
        errand_id TEXT NOT NULL REFERENCES gws_ea_browser_errands(id),
        control_epoch INTEGER NOT NULL,
        mandate_revision INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('decide','judge_confirm','takeover_prompt','unknown_disposition')),
        status TEXT NOT NULL CHECK(status IN ('open','answered','superseded','withdrawn','expired')),
        approval_id TEXT UNIQUE,
        prompt_json TEXT NOT NULL,
        binding_json TEXT,
        answer_json TEXT,
        expires_at TEXT,
        created_at TEXT NOT NULL,
        decided_at TEXT
      );
      CREATE UNIQUE INDEX gws_ea_browser_open_decision
        ON gws_ea_browser_decisions(errand_id)
        WHERE status = 'open';
      CREATE INDEX gws_ea_browser_decisions_errand
        ON gws_ea_browser_decisions(errand_id, created_at);

      CREATE TABLE gws_ea_browser_receipts (
        id TEXT PRIMARY KEY,
        errand_id TEXT REFERENCES gws_ea_browser_errands(id),
        matched_status TEXT NOT NULL CHECK(matched_status IN ('matched','unmatched')),
        gmail_message_id TEXT NOT NULL UNIQUE,
        rfc822_message_id TEXT,
        merchant_domain TEXT NOT NULL,
        sender_address TEXT NOT NULL,
        recipient_address TEXT NOT NULL,
        subject TEXT NOT NULL,
        received_at TEXT NOT NULL,
        raw_mime_path TEXT,
        raw_mime_bytes INTEGER NOT NULL DEFAULT 0,
        sanitized_html_path TEXT,
        scrubbed_text TEXT NOT NULL,
        links_json TEXT NOT NULL DEFAULT '[]',
        attachments_json TEXT NOT NULL DEFAULT '[]',
        forward_target_email TEXT,
        forward_rfc822_message_id TEXT,
        forward_message_id TEXT,
        forwarded_at TEXT,
        created_at TEXT NOT NULL,
        expires_at TEXT
      );
      CREATE INDEX gws_ea_browser_receipts_errand
        ON gws_ea_browser_receipts(errand_id, received_at)
        WHERE errand_id IS NOT NULL;
      CREATE INDEX gws_ea_browser_receipts_unmatched
        ON gws_ea_browser_receipts(matched_status, expires_at);

      CREATE TABLE gws_ea_browser_watch_claims (
        watch_id TEXT PRIMARY KEY,
        errand_id TEXT NOT NULL REFERENCES gws_ea_browser_errands(id),
        state TEXT NOT NULL CHECK(state IN ('available','committing','booked','unknown')),
        attempt_id TEXT,
        request_id TEXT,
        commit_started_at TEXT,
        finished_at TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX gws_ea_browser_watch_claims_errand
        ON gws_ea_browser_watch_claims(errand_id, state);
    `);

    if (await db.hasTable('gws_ea_browser_requests')) {
      const owners = await db.columnOwners?.('control_epoch');
      if (owners === undefined || !owners.includes('gws_ea_browser_requests')) {
        await db.exec('ALTER TABLE gws_ea_browser_requests ADD COLUMN control_epoch INTEGER;');
      }
    }

    if (await db.hasTable('gws_ea_browser_jobs')) {
      const defaultMandate = JSON.stringify({
        spend: { mode: 'confirm_all' },
        effects: ['navigate', 'fill', 'choose'],
      });
      await db.run(
        `INSERT OR IGNORE INTO gws_ea_browser_errands (
           id, thread_id, browser_session_id, source_agent_group_id, matter_id,
           title, goal, identity_context, mandate_json, mandate_revision,
           controller, control_epoch, created_at, updated_at
         )
         SELECT
           id, thread_id, browser_session_id, source_agent_group_id, NULL,
           'Browser errand', 'Migrated browser errand', 'principal', ?, 1,
           CASE WHEN cancelled = 1 THEN 'cancelled' ELSE 'agent' END,
           1, created_at, updated_at
         FROM gws_ea_browser_jobs`,
        defaultMandate,
      );
    }
  },
};

/**
 * Widens persistent browser site leases and waiters to `(identity_context, site)` so
 * `assistant` and `principal` Chrome profiles isolate site serialization while ephemeral
 * `guest` contexts bypass persistent site leases completely.
 */
export const browserSiteLeasesProfileMigration: PortableMigration & { name: ModuleMigrationName } = {
  version: 1,
  name: 'module:gws-ea-browser:site-leases-profile',
  async up(db) {
    await db.exec(`
      CREATE TABLE gws_ea_browser_site_leases_next (
        identity_context TEXT NOT NULL DEFAULT 'principal' CHECK (identity_context IN ('assistant', 'principal')),
        site TEXT NOT NULL,
        job_id TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('active', 'idle', 'purchase')),
        updated_at TEXT NOT NULL,
        PRIMARY KEY (identity_context, site)
      );
      INSERT INTO gws_ea_browser_site_leases_next (identity_context, site, job_id, state, updated_at)
      SELECT 'principal', site, job_id, state, updated_at FROM gws_ea_browser_site_leases;
      DROP TABLE gws_ea_browser_site_leases;
      ALTER TABLE gws_ea_browser_site_leases_next RENAME TO gws_ea_browser_site_leases;
      CREATE INDEX gws_ea_browser_site_leases_job ON gws_ea_browser_site_leases(job_id);

      CREATE TABLE gws_ea_browser_site_waiters_next (
        identity_context TEXT NOT NULL DEFAULT 'principal' CHECK (identity_context IN ('assistant', 'principal')),
        site TEXT NOT NULL,
        job_id TEXT NOT NULL,
        requested_at TEXT NOT NULL,
        PRIMARY KEY (identity_context, site, job_id)
      );
      INSERT INTO gws_ea_browser_site_waiters_next (identity_context, site, job_id, requested_at)
      SELECT 'principal', site, job_id, requested_at FROM gws_ea_browser_site_waiters;
      DROP TABLE gws_ea_browser_site_waiters;
      ALTER TABLE gws_ea_browser_site_waiters_next RENAME TO gws_ea_browser_site_waiters;
    `);
  },
};

/**
 * Repoints durable request, download, disclosure, and payment-intent foreign keys from
 * legacy `gws_ea_browser_jobs(id)` directly onto `gws_ea_browser_errands(id)`.
 */
export const browserErrandFkRepointMigration: PortableMigration & { name: ModuleMigrationName } = {
  version: 1,
  name: 'module:gws-ea-browser:errand-fk-repoint',
  disableForeignKeys: true,
  async up(db) {
    if (await db.hasTable('gws_ea_browser_jobs')) {
      const defaultMandate = JSON.stringify({
        spend: { mode: 'confirm_all' },
        effects: ['navigate', 'fill', 'choose'],
      });
      await db.run(
        `INSERT OR IGNORE INTO gws_ea_browser_errands (
           id, thread_id, browser_session_id, source_agent_group_id, matter_id,
           title, goal, identity_context, mandate_json, mandate_revision,
           controller, control_epoch, created_at, updated_at
         )
         SELECT
           id, thread_id, browser_session_id, source_agent_group_id, NULL,
           'Browser errand', 'Migrated browser errand', 'principal', ?, 1,
           CASE WHEN cancelled = 1 THEN 'cancelled' ELSE 'agent' END,
           1, created_at, updated_at
         FROM gws_ea_browser_jobs`,
        defaultMandate,
      );
    }

    await db.exec(`
      CREATE TABLE gws_ea_browser_requests_next (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL REFERENCES gws_ea_browser_errands(id),
        session_id TEXT NOT NULL REFERENCES sessions(id),
        request_id TEXT NOT NULL,
        action TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        budget_ms INTEGER NOT NULL,
        control_epoch INTEGER,
        accepted_at TEXT NOT NULL,
        started_at TEXT,
        commit_started_at TEXT,
        answered_at TEXT,
        answer_json TEXT,
        delivered_at TEXT,
        UNIQUE(session_id, request_id)
      );
      INSERT INTO gws_ea_browser_requests_next (
        id, job_id, session_id, request_id, action, payload_json, budget_ms, control_epoch,
        accepted_at, started_at, commit_started_at, answered_at, answer_json, delivered_at
      )
      SELECT
        id, job_id, session_id, request_id, action, payload_json, budget_ms, control_epoch,
        accepted_at, started_at, commit_started_at, answered_at, answer_json, delivered_at
      FROM gws_ea_browser_requests;
      DROP TABLE gws_ea_browser_requests;
      ALTER TABLE gws_ea_browser_requests_next RENAME TO gws_ea_browser_requests;
      CREATE INDEX gws_ea_browser_requests_pending ON gws_ea_browser_requests(job_id, answered_at, accepted_at);
      CREATE INDEX gws_ea_browser_requests_delivery ON gws_ea_browser_requests(delivered_at, answered_at);

      CREATE TABLE gws_ea_browser_downloads_next (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL REFERENCES gws_ea_browser_errands(id),
        request_id TEXT NOT NULL REFERENCES gws_ea_browser_requests(id),
        host_path TEXT NOT NULL,
        filename TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        inbox_path TEXT,
        handed_off_at TEXT
      );
      INSERT INTO gws_ea_browser_downloads_next (
        id, job_id, request_id, host_path, filename, bytes, inbox_path, handed_off_at
      )
      SELECT
        id, job_id, request_id, host_path, filename, bytes, inbox_path, handed_off_at
      FROM gws_ea_browser_downloads;
      DROP TABLE gws_ea_browser_downloads;
      ALTER TABLE gws_ea_browser_downloads_next RENAME TO gws_ea_browser_downloads;

      CREATE TABLE gws_ea_browser_disclosures_next (
        job_id TEXT NOT NULL REFERENCES gws_ea_browser_errands(id),
        site TEXT NOT NULL,
        value_id TEXT NOT NULL CHECK(value_id LIKE 'pv-%'),
        created_at TEXT NOT NULL,
        PRIMARY KEY(job_id, site, value_id)
      );
      INSERT INTO gws_ea_browser_disclosures_next (job_id, site, value_id, created_at)
      SELECT job_id, site, value_id, created_at FROM gws_ea_browser_disclosures;
      DROP TABLE gws_ea_browser_disclosures;
      ALTER TABLE gws_ea_browser_disclosures_next RENAME TO gws_ea_browser_disclosures;

      CREATE TABLE gws_ea_browser_payment_intents_next (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL REFERENCES gws_ea_browser_errands(id),
        request_id TEXT NOT NULL,
        attempt_seq INTEGER NOT NULL DEFAULT 1,
        site TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        approval_mode TEXT NOT NULL CHECK(approval_mode IN ('external','host_card')),
        instrument_kind TEXT NOT NULL CHECK(instrument_kind IN ('card','steering_token')),
        state TEXT NOT NULL CHECK(state IN (
          'creating','awaiting_approval','requires_action','approved_ready',
          'issuing','committing','committed','unconfirmed','revoking','aborted'
        )),
        cancel_requested INTEGER NOT NULL DEFAULT 0 CHECK(cancel_requested IN (0,1)),
        idempotency_key TEXT NOT NULL UNIQUE,
        external_request_id TEXT,
        approval_url TEXT,
        next_action_json TEXT,
        status_card_approval_id TEXT UNIQUE,
        status_card_json TEXT,
        authority_id TEXT,
        facts_json TEXT NOT NULL,
        bounds_json TEXT NOT NULL,
        surface_json TEXT NOT NULL,
        change_text TEXT,
        abort_reason TEXT,
        expires_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        notified_at TEXT
      );
      INSERT INTO gws_ea_browser_payment_intents_next (
        id, job_id, request_id, attempt_seq, site, provider_id, approval_mode, instrument_kind,
        state, cancel_requested, idempotency_key, external_request_id, approval_url, next_action_json,
        status_card_approval_id, status_card_json, authority_id, facts_json, bounds_json, surface_json,
        change_text, abort_reason, expires_at, created_at, updated_at, notified_at
      )
      SELECT
        id, job_id, request_id, attempt_seq, site, provider_id, approval_mode, instrument_kind,
        state, cancel_requested, idempotency_key, external_request_id, approval_url, next_action_json,
        status_card_approval_id, status_card_json, authority_id, facts_json, bounds_json, surface_json,
        change_text, abort_reason, expires_at, created_at, updated_at, notified_at
      FROM gws_ea_browser_payment_intents;
      DROP TABLE gws_ea_browser_payment_intents;
      ALTER TABLE gws_ea_browser_payment_intents_next RENAME TO gws_ea_browser_payment_intents;
      CREATE UNIQUE INDEX gws_ea_browser_active_payment_intent
        ON gws_ea_browser_payment_intents(job_id)
        WHERE state IN ('creating','awaiting_approval','requires_action','approved_ready','issuing','committing');
      CREATE INDEX gws_ea_browser_payment_intent_state
        ON gws_ea_browser_payment_intents(state, approval_mode, updated_at);
      CREATE INDEX gws_ea_browser_payment_intent_request
        ON gws_ea_browser_payment_intents(job_id, request_id);
      CREATE INDEX gws_ea_browser_payment_intent_authority
        ON gws_ea_browser_payment_intents(authority_id) WHERE authority_id IS NOT NULL;
    `);
  },
};

/**
 * Repoints `gws_ea_browser_watches` and `gws_ea_browser_watch_job_claims` foreign keys onto
 * `gws_ea_browser_errands(id)` and adds site-agnostic watch columns (`on_match`, `playwright_version`,
 * `ignore_text_json`, `subtractive_selectors_json`, `consent_cookies_json`, `rearm_count`).
 */
export const browserWatchOverhaulMigration: PortableMigration & { name: ModuleMigrationName } = {
  version: 1,
  name: 'module:gws-ea-browser:watch-overhaul',
  disableForeignKeys: true,
  async up(db) {
    if (!(await db.hasTable('gws_ea_browser_errands'))) return;

    if (await db.hasTable('gws_ea_browser_watches')) {
      await db.exec(`
        CREATE TABLE gws_ea_browser_watches_next (
          id TEXT PRIMARY KEY,
          job_id TEXT NOT NULL REFERENCES gws_ea_browser_errands(id),
          site TEXT NOT NULL,
          address TEXT NOT NULL,
          bounds_json TEXT NOT NULL,
          on_match TEXT NOT NULL DEFAULT 'wake_to_confirm' CHECK(on_match IN ('wake_to_confirm','wake_to_book')),
          playwright_version TEXT,
          ignore_text_json TEXT NOT NULL DEFAULT '[]',
          subtractive_selectors_json TEXT NOT NULL DEFAULT '[]',
          consent_cookies_json TEXT NOT NULL DEFAULT '[]',
          rearm_count INTEGER NOT NULL DEFAULT 0,
          approval_id TEXT UNIQUE,
          approval_json TEXT,
          approval_finished_at TEXT,
          authority_id TEXT,
          status TEXT NOT NULL CHECK(status IN (
            'awaiting_principal','armed','checking','triggered','preparing',
            'booking','booked','expired','cancelled','blocked','outcome_unknown'
          )),
          pending_request_id TEXT,
          booking_recipe_id TEXT,
          booking_recipe_version INTEGER,
          booking_parameters_json TEXT NOT NULL DEFAULT '{}',
          release_json TEXT,
          region_json TEXT,
          region_baseline TEXT,
          region_marked_at TEXT,
          region_missing_since TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          next_check_at TEXT NOT NULL
        );
        INSERT INTO gws_ea_browser_watches_next (
          id, job_id, site, address, bounds_json, on_match,
          approval_id, approval_json, approval_finished_at, authority_id,
          status, pending_request_id, booking_recipe_id, booking_recipe_version,
          booking_parameters_json, release_json, region_json, region_baseline,
          region_marked_at, region_missing_since, created_at, updated_at, next_check_at
        )
        SELECT
          id, job_id, site, address, bounds_json, 'wake_to_book',
          approval_id, approval_json, approval_finished_at, authority_id,
          status, pending_request_id, booking_recipe_id, booking_recipe_version,
          booking_parameters_json, release_json, region_json, region_baseline,
          region_marked_at, region_missing_since, created_at, updated_at, next_check_at
        FROM gws_ea_browser_watches
        WHERE job_id IN (SELECT id FROM gws_ea_browser_errands);
        DROP TABLE gws_ea_browser_watches;
        ALTER TABLE gws_ea_browser_watches_next RENAME TO gws_ea_browser_watches;
        CREATE INDEX gws_ea_browser_watch_due ON gws_ea_browser_watches(status, next_check_at);
        CREATE INDEX gws_ea_browser_watch_job ON gws_ea_browser_watches(job_id, status);
      `);

      if (await db.hasTable('gws_ea_browser_watch_check_members')) {
        await db.exec(
          'DELETE FROM gws_ea_browser_watch_check_members WHERE watch_id NOT IN (SELECT id FROM gws_ea_browser_watches);',
        );
      }
      if (await db.hasTable('gws_ea_browser_watch_notices')) {
        await db.exec(
          'DELETE FROM gws_ea_browser_watch_notices WHERE watch_id NOT IN (SELECT id FROM gws_ea_browser_watches);',
        );
      }
      if (await db.hasTable('gws_ea_browser_watch_slot_claims')) {
        await db.exec(
          'DELETE FROM gws_ea_browser_watch_slot_claims WHERE watch_id NOT IN (SELECT id FROM gws_ea_browser_watches);',
        );
      }
    }

    if (await db.hasTable('gws_ea_browser_watch_job_claims')) {
      await db.exec(`
        CREATE TABLE gws_ea_browser_watch_job_claims_next (
          job_id TEXT PRIMARY KEY REFERENCES gws_ea_browser_errands(id),
          state TEXT NOT NULL CHECK(state IN ('available','committing','booked','unknown')),
          watch_id TEXT REFERENCES gws_ea_browser_watches(id),
          authority_id TEXT,
          attempt_id TEXT,
          request_id TEXT,
          commit_started_at TEXT,
          last_action_index INTEGER,
          finished_at TEXT
        );
        INSERT INTO gws_ea_browser_watch_job_claims_next (
          job_id, state, watch_id, authority_id, attempt_id, request_id,
          commit_started_at, last_action_index, finished_at
        )
        SELECT
          job_id, state,
          CASE WHEN watch_id IN (SELECT id FROM gws_ea_browser_watches) THEN watch_id ELSE NULL END,
          authority_id, attempt_id, request_id,
          commit_started_at, last_action_index, finished_at
        FROM gws_ea_browser_watch_job_claims
        WHERE job_id IN (SELECT id FROM gws_ea_browser_errands);
        DROP TABLE gws_ea_browser_watch_job_claims;
        ALTER TABLE gws_ea_browser_watch_job_claims_next RENAME TO gws_ea_browser_watch_job_claims;
      `);
    }
  },
};
