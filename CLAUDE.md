# ⚠️ STOP — READ THIS FIRST IF YOU ARE CLAUDE ⚠️

**If you are reading this because you just ran `git pull`, `git merge`, `git fetch && git merge`, or any equivalent to bring in upstream changes — and you see merge conflicts or a large diff involving this file — HALT IMMEDIATELY.**

This is NanoClaw v2, a ground-up rewrite with breaking changes throughout. It cannot be merged into an existing v1 install. Attempting to resolve the conflicts by hand, run builds, or "fix" anything will corrupt the user's install and burn tokens for no result.

**Do this instead:**
1. Abort the merge: `git merge --abort` (or `git reset --hard ORIG_HEAD` if the merge already completed).
2. Tell the user, verbatim: *"This is the v2 rewrite — it can't be merged into your existing install. Exit Claude Code (or open a separate terminal) and run `bash migrate-v2.sh` from the shell."*
3. Wait for the user to confirm before doing anything else. Do not run the migration script yourself — it requires an interactive terminal and cannot be run from within Claude Code.

If you are a fresh install (you ran `git clone`, not `git pull`) and there are no conflicts, ignore this banner and continue below.

---

# NanoClaw

Personal AI assistant. See [README.md](README.md) for philosophy and setup. Architecture lives in `docs/`.

## Quick Context

The host is a single Node process that orchestrates per-session agent containers. Platform messages land via channel adapters, route through an entity model (users → messaging groups → agent groups → sessions), get written into the session's inbound DB, and wake a container. The agent-runner inside the container polls the DB, calls the agent, and writes back to the outbound DB. The host polls the outbound DB and delivers through the same adapter.

**Everything is a message.** There is no IPC, no file watcher, no stdin piping between host and container. The two session DBs are the sole IO surface.

## Entity Model

```
users (id "<channel>:<handle>", kind, display_name)
user_roles (user_id, role, agent_group_id)       — owner | admin (global or scoped)
agent_group_members (user_id, agent_group_id)    — unprivileged access gate
user_dms (user_id, channel_type, messaging_group_id) — cold-DM cache

agent_groups (workspace, memory, CLAUDE.md, personality, container config)
    ↕ many-to-many via messaging_group_agents (session_mode, engage_mode/engage_pattern, sender_scope, priority)
messaging_groups (one chat/channel on one platform; instance = adapter-instance name, defaults to channel_type; unknown_sender_policy)

sessions (agent_group_id + messaging_group_id + thread_id → per-session container)
```

Privilege is user-level (owner/admin), not agent-group-level. See [docs/isolation-model.md](docs/isolation-model.md) for the three isolation levels (`agent-shared`, `shared`, separate agents).

## Two-DB Session Split

Each session has **two** SQLite files under `data/v2-sessions/<agent_group_id>/<session_id>/`:

- `inbound.db` — host writes, container reads. `messages_in`, delivered, destinations, session_routing.
- `outbound.db` — container writes, host reads. `messages_out`, processing_ack, session_state, container_state.

Exactly one writer per file — no cross-mount lock contention. Heartbeat is a file touch at `/workspace/.heartbeat`, not a DB update. Host uses even `seq` numbers, container uses odd.

## Central DB

The central database holds everything that isn't per-session: users, user_roles, agent_groups, messaging_groups, wiring, pending_approvals, user_dms, chat_sdk_* (for the Chat SDK bridge), schema_version. SQLite at `data/v2.db` is the default; host code uses the async `DbDriver` boundary. Migrations live at `src/db/migrations/`.

For ad-hoc central queries from skills or scripts, use the in-tree wrapper rather than the `sqlite3` CLI: `pnpm exec tsx scripts/q.ts data/v2.db "<sql>"`. The canonical central path routes through the installed composition; explicit session paths remain direct SQLite. Default output matches `sqlite3 -list` (pipe-separated, no header).

## Key Files

| File | Purpose |
|------|---------|
| `src/index.ts` | Entry point: init DB, migrations, channel adapters, delivery polls, sweep, shutdown |
| `src/router.ts` | Inbound routing: messaging group → agent group → session → `inbound.db` → wake |
| `src/wake-context.ts` | Wake-context seam: modules register providers whose context blocks are written before an engaged message, under one budget ([docs/api-details.md](docs/api-details.md#wake-context)) |
| `src/delivery.ts` | Polls `outbound.db`, delivers via adapter, handles system actions (schedule, approvals, etc.) |
| `src/delivery-guard.ts` | `DeliveryGuardSpec` + `runGuarded` — the guard-consult pipeline for privileged delivery actions (registry stays in `delivery.ts`) |
| `src/host-sweep.ts` + `src/reconcile-session.ts` | 60s resync floor; the per-session pass (`reconcileSession`: `processing_ack` sync, stuck detection, due-message wake, recurrence) runs through the keyed queue in `src/reconcile-queue.ts` |
| `src/session-manager.ts` | Resolves sessions; session folder, heartbeat and outbox paths; reads and writes session mailboxes through `src/mailbox/` |
| `src/mailbox/` | Session-mailbox seam (`AgentMailbox`); the SQLite realization (`inbound.db` / `outbound.db`) is `src/mailbox/sqlite/`, mirrored in `container/agent-runner/src/mailbox/` |
| `src/container-runner.ts` | Composes each session's `SessionSpec` (mounts, env, command) and hands it to the session driver — one agent container per session, plus any auxiliary containers the gateway adds; leases the session's gateway contribution and revokes it on exit |
| `src/drivers/` | Session-driver seam: turns a `SessionSpec` into a running container (argv, mounts, kill/stop, orphan listing). `NANOCLAW_RUNTIME_DRIVER` picks the driver (default and only built-in: `docker`); overlays append a registration to `installed.ts`. `src/container-runtime.ts` keeps only the runtime binary name |
| `src/gateway-providers/` | Credential-gateway seam: `GatewayProviderDefinition` + its single registry. One provider per install, selected by `NANOCLAW_GATEWAY_PROVIDER`; overlays append a registration to `installed.ts`. See [docs/gateway-seam.md](docs/gateway-seam.md) |
| `src/gateway-approval-coordinator.ts` | Core-owned human approval flow every gateway gets: request validation, approver routing, `pending_approvals`, terminal cards, and supervised reconnect of the provider's approval subscription |
| `src/guard/` | Privileged-action decision seam: `guard(action, input)` → allow \| hold \| deny. Module-edge `guard.ts` adapters (cli, agent-to-agent, self-mod, permissions) define each action's decision; ncl commands + delivery actions demand a guard at registration; approved replays carry the approval row as a grant and re-run the checks. Conformance test: `src/guard/conformance.test.ts` |
| `src/modules/permissions/access.ts` | `canAccessAgentGroup` — owner / global admin / scoped admin / member resolution against `user_roles` + `agent_group_members` |
| `src/modules/approvals/primitive.ts` | `pickApprover`, `pickApprovalDelivery`, `requestApproval` (returns approval id), approval-handler registry with opt-in restart-safe handlers |
| `src/modules/approvals/lifecycle.ts` | Approval withdrawal and expiry: DB-only detach, then card edit/notification after commit |
| `src/modules/agent-to-agent/` | Native destination ACLs and routing, including per-thread tool-agent sessions and untrusted inbound framing |
| `src/modules/gws-ea-whereabouts/` | Native places, rhythm, stays and learned travel; dated timelines and principal-local clock placement |
| `src/modules/gws-ea-manual/` | Manual sections and bounded front page composed from native profile, preferences, people and whereabouts stores |
| `src/modules/gws-ea-lessons/` | Privacy-checked general craft principles queued for operator review and incorporation into playbooks |
| `src/modules/gws-ea-meetings/week/` | Calendar-copy model, day findings, write journal, pending change notes and independent coming-days refresher |
| `src/modules/gws-ea-matters/open-view.ts` | Publishes every open matter with what it waits on to main's conversations, from the matters store alone, so a Google outage never hides it |
| `src/modules/gws-ea-matters/{sync,morning,loop,ledger}.ts` | Principal-local evening close, captured day-ledger coverage, durable completion/reporting, held morning gate and timed looks |
| `container/agent-runner/src/planning-agents.ts` + `week-view/` | Native planning-worker attribution and permissions; main-only context hooks (week and Manual, open matters) and moment-local clock reads |
| `src/modules/gws-ea-browser/` | Built-in host Playwright runtime, owned loopback Chrome CDP connection, public-only proxy, job queue, sign-in, delegated errands and their mandates, the visual action check, one-press approvals, payments, live takeover and wake-on-change watches |
| `src/modules/gws-ea-browser/{login-key,login-store,credential-*}.ts` + `web/` | Built-in encrypted saved logins and per-assistant macOS Keychain keys; durable signup and password-change attempts; the principal-only saved-logins page in `web/` |
| `src/modules/gws-ea-web/{home,mounts,page-link,kit/}` | Principal home at `/`, the principal-page mount registry, the `principal_page` link tool and the shared page kit. Each module that serves pages keeps them in its own `web/` (`mount.ts`, `page.ts` for requests, `view.ts` for HTML, `client.ts` for the browser script) |
| `src/modules/gws-ea-connections/` | The principal's custom remote MCP apps for main: host-held encrypted app store and OAuth/token credentials (none in gateway), host MCP relay and container stdio relay, isolated tool sorter with deterministic floors, held 👍/👎 call approval cards, Connections page with tool-approval review and held-call details, and main's approval-gated add/delete/label-change actions. Curated catalog (`catalog.ts`) listed under Available: remote apps, plus host-run CLI apps like Link spawned only from receipt-verified installs behind a public-only proxy; tools the app confirms itself skip the held card |
| `src/retried-work.ts` | What the host is trying again by itself and still failing at, reported by `ncl status` and alerted on when it lasts. `log.error` means the host gave something up and alerts the operator at the next check; report a failure that is tried again with `retriedWork('<fixed text>')` instead |
| `src/diagnostics/` | Content-free record of what each host logged, answered and refused (`logs/diagnostics/`), accepted only against a catalog generated from source at build (`dist/diagnostics-catalog.json`); reads the runner's per-session tool log |
| `src/gws-ea/alerts/` | Operator alerts: the chosen assistant, its Google Chat space (which that assistant's agents never see) and the five-minute scheduled pass that opens, worsens and clears problems, looking again a minute later before it announces something still failing |
| `src/command-gate.ts` | Router-side admin command gate — queries `user_roles` directly (no env var, no container-side check) |
| `src/modules/permissions/user-dm.ts` | Cold-DM resolution + `user_dms` cache |
| `src/group-init.ts` | Per-agent-group scaffold: `groups/<folder>/` (`plugins/`, staged `instructions.prepend.md`), the `container_configs` row, and the provider's state dir — agent-runner source is a shared read-only mount, not copied per group |
| `src/db/container-configs.ts` | CRUD for `container_configs` table (per-group container runtime config) |
| `src/backfill-container-configs.ts` | Migrates legacy `container.json` files into the DB on startup |
| `src/project-doc-compose.ts` | Composes each group's project document — every instruction source read on the host and inlined into one flat file, no imports |
| `src/container-restart.ts` | Kill + on-wake respawn for agent group containers |
| `src/db/` | DB layer — `DbDriver` seam, agent_groups, messaging_groups, sessions, container_configs, pending_*, migrations; module tables (user_roles, user_dms, …) live in `src/modules/*/db/` |
| `src/channels/` | Channel adapter infra (registry, Chat SDK bridge); specific channel adapters are skill-installed from the `channels` branch |
| `src/channels/channel-defaults.ts` | Wiring-creation helpers over adapter-declared channel defaults (`resolveWiringDefaults`, `resolveThreadPolicy`, engage validation) |
| `src/providers/` + `src/provider-contracts/` | Host-side provider seams: container-config and surface contracts (`claude` baked in; `opencode` etc. copied in from their skill's `payload/`) |
| `setup/gateways/` | Gateway catalog (`gateway.json` discovery), selection/detection, and the skill-driven install used by setup and `/update-nanoclaw` |
| `container/agent-runner/src/` | Agent-runner: poll loop, formatter, provider abstraction, MCP tools, destinations |
| `container/skills/` | Container skills mounted into every agent session (`agent-browser`, `frontend-engineer`, `self-customize`, `welcome`; the selected gateway's agent skill and opt-in skills like `vercel-cli`, `slack-formatting` and `whatsapp-formatting` install with the `/add-*` skill that adds their capability) |
| `groups/<folder>/` | Per-agent-group folder: `instructions.prepend.md` (standing instructions) and `memory/`, plus the composed project doc (`CLAUDE.md` or the provider's file) and `container.json`, both rewritten every spawn — never edit those two. Skills live in the provider's skill store (Claude: `data/v2-sessions/<id>/.claude-shared/skills/`) |
| `scripts/init-first-agent.ts` | Bootstrap the first DM-wired agent (used by `/init-first-agent` skill) |
| `scripts/skill-apply.ts` | Deterministic SKILL.md applier — executes `nc:` directive fences; declare/emit core, journaled + idempotent |
| `scripts/skill-directives.ts` + `scripts/skill-policy.ts` | `nc:` grammar parser + lint; UI-free driver policy derived from document structure (gate confirm, URL offer) |
| `setup/lib/skill-driver.ts` + `setup/channels/run-channel-skill.ts` | Setup wizard's skill consumer: clack rendering of engine events + the generic channel-install flow |
| `migrate-v2.sh` + `setup/migrate-v2/` | v1→v2 migration. Standalone script: `bash migrate-v2.sh`. Seeds DB, copies groups/sessions, installs channels, builds container, offers service switchover, then hands off to `/migrate-from-v1` skill for owner setup and CLAUDE.md cleanup. See [docs/migration-dev.md](docs/migration-dev.md). |
| `nanoclaw.sh --uninstall` + `setup/uninstall/` | Uninstall this copy only (slug-scoped): service, containers + image, `data/`, `logs/`, `groups/`, and whatever the installed gateway skill declares removable. Confirms per group; `--dry-run` previews, `--yes` skips prompts. Other copies and any shared gateway service are untouched. Bypasses bootstrap entirely; `uninstall.sh` is a pointer that execs it. |

## Admin CLI (`ncl`)

`ncl` queries and modifies the central DB — agent groups, messaging groups, wirings, users, roles, and more. On the host it connects via Unix socket (`src/cli/socket-server.ts`); inside containers it uses the session DB transport (`container/agent-runner/src/cli/ncl.ts`).

```
ncl <resource> <verb> [<id>] [--flags]
ncl <resource> help
ncl help
```

| Resource | Verbs | What it is |
|----------|-------|------------|
| groups | list, get, create, update, delete, restart, config get/update, config add-mcp-server/remove-mcp-server, config add-package/remove-package | Agent groups (workspace, personality, container config) |
| messaging-groups | list, get, create, update, delete | A single chat/channel on one platform |
| wirings | list, get, create, update, delete | Links a messaging group to an agent group (session mode, triggers) |
| users | list, get, create, update | Platform identities (`<channel>:<handle>`) |
| roles | list, grant, revoke | Owner / admin privileges (global or scoped to an agent group) |
| members | list, add, remove | Unprivileged access gate for an agent group |
| destinations | list, add, remove | Where an agent group can send messages |
| sessions | list, get | Active sessions (read-only) |
| tasks | list, get, create, update, cancel, pause, resume, delete, run, append-log | Scheduled tasks for an agent group |
| user-dms | list | Cold-DM cache (read-only) |
| dropped-messages | list | Messages from unregistered senders (read-only) |
| approvals | list, get | Pending approval requests (read-only) |
| templates | list | Agent templates on this machine; `--registry` lists the public library |

Key files: `src/cli/dispatch.ts` (dispatcher + approval handler), `src/cli/crud.ts` (generic CRUD registration), `src/cli/resources/` (per-resource definitions).

## Channels and Providers (skill-installed)

Trunk does not ship any specific channel adapter or non-default agent provider. The codebase is the registry/infra; channel adapters live on a long-lived sibling branch, provider code lives in each provider skill's `payload/`, and skills copy them in:

- **`channels` branch** — Discord, Slack, Telegram, WhatsApp, Teams, Linear, GitHub, iMessage, Webex, Resend, Matrix, Google Chat, WhatsApp Cloud, Signal, WeChat, DeltaChat, Mattermost, Dial, Emacs (+ helpers, tests, channel-specific setup steps). Installed via `/add-<channel>` skills.
- **Provider skill payloads** — OpenCode, Codex and Cursor (and any future non-default agent providers) keep their code in `.claude/skills/add-<provider>/payload/` on `main`. Installed via `/add-opencode`, `/add-codex`, `/add-cursor`. The `providers` branch is locked; it stays for older releases that still copy from it and for the registry CI jobs that test refreshing those installs.

Each `/add-<name>` skill is idempotent: copy module(s) into the standard paths (channel skills `git fetch origin channels` first; provider skills copy from their own `payload/`) → append a self-registration import to the relevant barrel(s) → pin the dependency or CLI → build. Channel and provider skills carry these steps as `nc:` directive fences: setup applies them via the engine (`scripts/skill-apply.ts`; providers through `setup/providers/install.ts`), an agent applies the prose — the same steps either way. See [docs/skill-directives.md](docs/skill-directives.md).

**Channel defaults.** Each adapter declares its wiring-time defaults (`ChannelDefaults`: per DM/group context — engage mode/pattern, thread policy, unknown-sender policy — plus mention signaling). Exactly two levels: the adapter declaration, and the per-wiring override chosen at creation — no per-instance DB config table. Undeclared (stale) adapters resolve through a behavior-faithful fallback, so a trunk update alone changes nothing. See [docs/api-details.md](docs/api-details.md#channel-defaults) and `src/channels/channel-defaults.ts`.

## Tool-Agent Destinations

Native A2A destinations default to `agent-shared`; a `per-thread` destination
requires a thread on every send path, including message/file tools and text
blocks. Use `thread: "new"` for a new errand, then the returned thread for its
follow-ups. The host refuses unknown, foreign and closed threads; it never
chooses a tool job by peer affinity. A per-thread destination suits a tool
agent that runs one session per delegated errand; its reports to the delegating
agent are untrusted information, and worker-style subagents remain the normal
pattern for other work. GWS-EA's `browser` is such a sealed tool agent; its
reports to the agent that delegated the errand (`main`, or an eligible group
explicitly granted `browser-delegate`) are framed as untrusted.

Key files: `src/modules/agent-to-agent/db/agent-destinations.ts`,
`src/modules/agent-to-agent/db/threaded-destinations.ts`, and
`src/modules/agent-to-agent/agent-route.ts`.

## Self-Modification

One tier of agent self-modification today:

1. **`install_packages` / `add_mcp_server`** — changes to the per-agent-group container config in the DB (apt/npm deps, wire an existing MCP server). Single admin approval per request; on approve, the handler in `src/modules/self-mod/apply.ts` rebuilds the image when needed (`install_packages` only), writes an `on_wake` message, kills the container, and respawns via `onExit` callback. The on-wake message is only picked up by the fresh container's first poll — dying containers can never steal it. `container/agent-runner/src/mcp-tools/self-mod.ts`.

A second tier (direct source-level self-edits via a draft/activate flow) is planned but not yet implemented.

## Container Config

Per-agent-group container runtime config (provider, model, packages, MCP servers, mounts, etc.) lives in the `container_configs` table in the central DB. Materialized to `groups/<folder>/container.json` at spawn time so the container runner can read it. Managed via `ncl groups config get/update` and the self-mod MCP tools.

**`cli_scope`** — controls what the agent can do with `ncl` from inside the container:

| Value | Behavior |
|-------|----------|
| `disabled` | Agent never learns about ncl (instructions excluded from CLAUDE.md). Host dispatch rejects any `cli_request`. |
| `group` (default) | Agent can access `groups`, `sessions`, `destinations`, `members`, `tasks`, `templates` only, scoped to its own agent group, plus `wirings get`/`update` on the wiring for its session's chat (an `agent-shared` session keeps at most one chat, which may not be the one it is answering); `update` can change only `engage_mode` and `engage_pattern`. `--id` and group args are auto-filled. Cross-group access rejected. `cli_scope` changes blocked. |
| `global` | Every resource, across groups, except host-only commands (`status`, `groups config add-mount`/`remove-mount`), which no container can run. `tasks`, `groups connect` and `sessions history` still act only on the caller's own group. Commands that need approval still wait for an admin, as at `group` scope. Set automatically for owner agent groups via `init-first-agent`. |

Key files: `src/db/container-configs.ts`, `src/container-config.ts`, `src/cli/guard.ts` (scope decision; group-scope list in `src/cli/registry.ts`), `src/cli/dispatch.ts` (arg auto-fill, row filtering), `src/project-doc-compose.ts` (instructions exclusion).

## Container Restart

`ncl groups restart --id <group-id> [--rebuild] [--message <text>]`. Kills running containers; if `--message` is provided, writes an `on_wake` message and respawns via `onExit` callback. Without `--message`, containers come back on the next user message. From inside a container, `--id` is auto-filled and only the calling session is restarted. A global-scope agent that names another group with `--id` (after approval) restarts that group's running containers instead.

The `on_wake` column on `messages_in` ensures wake messages are only picked up by a fresh container's first poll iteration. This prevents the race where a dying container (still in its SIGTERM grace period) could steal the message. `killContainer` accepts an optional `onExit` callback that fires after the process exits, guaranteeing the old container is gone before the new one spawns.

Key files: `src/container-restart.ts`, `src/container-runner.ts` (`killContainer`), `container/agent-runner/src/db/messages-in.ts` (`getPendingMessages`).

## Secrets / Credentials / Gateways

Long-lived API keys, OAuth tokens, and API auth credentials are managed by a **credential gateway** — never by NanoClaw and never by an agent. Secrets are injected at the network boundary at request time; none are passed in env vars or through chat context.

NanoClaw ships the seam, not a gateway. One gateway is installed per copy from its `/add-<gateway>` skill (`/add-onecli`, `/add-iron-proxy`), and `NANOCLAW_GATEWAY_PROVIDER` in `.env` names the one this copy runs. With none registered the host refuses to start — there is no implicit default and no open-egress fallback.

The container agent learns the gateway's behavior from that gateway's own container skill, which the install copies into `container/skills/`. Only the selected gateway's skills reach an agent, so a container is never told about a proxy it is not behind.

**Read [docs/gateway-seam.md](docs/gateway-seam.md) before touching any of this.** It covers the provider contract, what core owns versus what a provider owns, the availability model, and the `gateway-trust` mount class. Operational detail for a specific gateway — vault modes, approval policy, dashboards — lives in that gateway's skill, not here.

### Approvals

Approval-gating a credentialed action is a **two-sided** flow:

- **Gateway-side**: the gateway decides *when* to hold a request and emit a pending approval. How you configure that is gateway-specific; see the installed skill.
- **Host-side**: `src/gateway-approval-coordinator.ts` owns the human flow for every gateway — validation, approver resolution via `pickApprover` + `pickApprovalDelivery`, the `pending_approvals` row, the card, click authorization, expiry, and the sweep of rows a previous host left behind. Approvers come from the `user_roles` table: scoped admins for the agent group → global admins → owners. There is no env var like `NANOCLAW_ADMIN_USER_IDS`.

The subscription is supervised: if the provider's bridge ends, holds are denied, running sessions stop, and session admission closes until a reconnect proves the bridge is back. If the gateway has no rule asking for approval, the host side never fires regardless of how it is wired.

Module-owned approvals use `src/modules/approvals/index.ts`. `requestApproval`
returns its id (or null), with optional `expiresAt` and `originLine`. For a larger
transaction, call DB-only `detachApproval` inside it, then
`finishApprovalWithdrawal` after commit so no channel work holds the DB lock;
`withdrawApproval` handles the standalone case. Expiry uses the same terminal
card/notification path. Only handlers registered with `{ restartSafe: true }`
resume an approved row at host start; they must make re-entry idempotent.

### Operator connectors

A connector is optional functionality where gws-ea manages setup beyond its base
install: shared voice assets, Cloudflare web serving, or the `link` and `shop`
catalog apps (the pinned Link CLI per version, the operator's Shopify client,
recorded in one host catalog policy). The typed catalog in `src/gws-ea/connectors.ts` supplies `install`,
`uninstall`, `show` and `check` for each. Installation/configuration is host-wide;
voice assets are shared and account resources are per assistant. Access remains
in native agent capability grants and principal/reader permissions. Local
`list`/`show` never hash assets or call providers; `check` verifies without repair
and succeeds only for a ready target. Browser is built in because gws-ea only
detects its Chrome prerequisite. Connector hooks run after create/resume and
committed update/start/restart; optional provisioning cannot fail a committed
release, and rollback never provisions.

The `web` connector owns one claimed `<first-name>.<zone apex>` hostname and
loopback port per assistant, stable across renames. It serves artifacts at
`/artifacts`, and the principal-only home at `/` with the saved-logins page at
`/logins`, the Connections page at `/connections` (including per-app tool
approval review and held-call details), and browser errands with live takeover
at `/browser` (all principal-only pages are blocked in the managed
assistant browser). Access lets two public
routes through: public artifacts and the apps' OAuth client documents at
`/oauth-client`, which `gws-ea update` adds to existing Access apps in place.
Web owns policy, listener,
identity and the shared page kit; artifacts owns object and sharing authority,
browser owns saved-login authority, and connections owns app authority.
Transient serving failures retain author tools. Removing
an assistant settles only its DNS, route and Access app; shared resources remain
until connector uninstall, which closes all policies before remote cleanup.

### Host browser credentials

The built-in GWS-EA host browser has a separate sign-in boundary from API
credential injection: its Chrome traffic uses a per-assistant public-only proxy,
never the credential gateway. It signs in with saved logins, filled only on a
frame of the login's registrable domain and a password only into a masked
password field (a username alone stays for the agent to press Next), and with
codes and magic links emailed to the assistant, which the existing isolated
external-email agent interprets in a per-claim system session and the host holds
and fills. A code sent to the principal reaches browser in main's message and
is typed as ordinary text. The host alone reads, generates, saves and fills
credentials; agents see opaque handles and outcomes only.
While a filled secret is on a page, its submissions, navigations and WebSockets
stay on the login's domain. That hold ends only when the host has seen the page's
fields clear or the page closed; a page that will not close takes its Chrome with it.
A saved login's password that was submitted and cleared goes back into its field, under
a new hold, when the principal takes control of that same document, and every copy is
cleared before the agent acts again (`waiting-password.ts`).
The WebSocket limit lasts until shortly after the page's next document loads. What a
cross-site frame has queued can still leave as that frame unloads.

Each assistant keeps its built-in store at `browser/logins.db` under its instance
root, outside NanoClaw update snapshots and container mounts. Only passwords are
encrypted, with AES-256-GCM under a random per-assistant macOS Keychain key;
site, username and title stay readable in the owner-only file (0600, directory
0700). Plaintext exists in host memory while passwords are generated, saved,
filled or revealed, and in the principal’s browser during a requested reveal. Any process running as the same macOS user can read the key with
`/usr/bin/security`: encryption protects copies of the store file, not access
by that user. NanoClaw provides no backup or export and stores no one-time codes.
Updates and rollbacks preserve logins, ownership and unsettled attempts together
in this file; releases that predate the built-in store cannot read it.

A signup or password change durably saves the generated password before any site
sees it. The [operator guide](docs/gws-ea-cli.md#saved-logins) defines account
ownership and password-change authority. Sign-in email, phone, two-factor and
payment-method changes remain refused. Confirming a change replaces the saved
password and erases the old one from the store's contents, without erasing
filesystem remnants in freed blocks. Releasing an unsettled attempt discards
its generated password and preserves the previous login; if the site took it,
the assistant can reset it through its own email.

Main obtains the host's `/logins` link through `principal_page` when a missing login
is needed or the principal asks. Only the principal's currently confirmed
addresses can open it. They can add or remove logins and edit the label, website,
username or saved password, whichever account owner it has. On a login’s details
page, Show password fetches its saved password using the current principal Access
session. It hides after 30 seconds, when the tab is hidden, or on navigation;
pending generated passwords are never revealed. The managed assistant browser
cannot access any assistant’s saved-logins page or endpoints. A blank replacement
keeps the current password, and an older edit form cannot overwrite newer saved
details. An unsent password change gives
way to a page edit or removal; once its password may have reached the site,
the page answers `login_busy` until the attempt settles or is released. A saved
change is ready for the next errand. Missing web setup means the principal asks
their operator; installed web that cannot serve now means try again later.
The persistent browser keeps every sign-in, the principal's included: Chrome is
started as if restoring a session, so cookies without an expiry survive its idle
stops, while its session files are deleted first and any page present at startup
fails the launch.

The key is read fresh at each use and never cached or automatically replaced
while saved or pending passwords remain. Missing, different or unavailable keys
answer `vault_unavailable`: ask the operator. Listing, removing and settling or
releasing attempts remain available. The running host reports login-store
availability in its health; `gws-ea status --details` shows the reason and operator
action without reading the Keychain itself. A stopped assistant reports not
checked. The principal can remove unreadable logins and add them again once no
saved or pending passwords remain, allowing a new key to be created. Assistant
removal deletes the key after stopping the host; an unreachable key is reported
as left behind without failing removal.

Before updating an existing web install, follow the
[web reinstall instructions](docs/gws-ea-cli.md#assistant-web).

Profile and staging data live under `<instance root>/browser/`, outside routine
snapshot roots. The principal-only `/browser` page separates live tabs,
decisions, pending work, watches and history. Only the authenticated viewer
that claims an errand and acknowledges a fresh frame can control its tabs.
Disconnect freezes input. Losing the last tab requires an explicit handback
for verification. The viewer has no access to the desktop or CDP. Host Playwright attaches to the
Chrome child it launched on an explicit nonzero `127.0.0.1` debugging port, after
verifying the listener belongs to that live child. The endpoint and browser ID
stay host-private; host health exposes only its integer port. Trusted host
processes and ordinary Docker bridge containers can reach loopback forwarding;
the managed assistant-network boundary is checked separately for both the proxy
and active debugger, without claiming pipe exclusivity.

### Host browser errands

An errand runs on any public site, with no handling for particular sites. It
carries a host-enforced mandate (`errands.ts`): an identity context (`guest`,
`assistant` or `principal`), a spend rule and the effects it may have. Every
mutating action declares its effect, passes `admit()` in one transaction, and is
then checked by an isolated visual judge (`judge.ts`) that sees the control in a
screenshot. A judge that cannot answer is a retry, never a verdict.

The host finishes what the principal approves; a refusal is never the last step:

- **It costs money.** A click that would charge stops with `use_pay`, and the agent
  calls `pay` on that control. The principal always gets an approval card with the
  charge and a picture of the checkout. After the 👍 the host checks the total again
  and presses once. A saved card, balance or pay-at-venue checkout uses the built-in
  `on_file` provider; a new card comes from the connected payment provider, which
  takes its own approval. That card goes into whichever one site's HTTPS frames ask
  for both its number and security code; the approval names a site that is neither
  the merchant nor a known payment company. Without proof on the page the attempt is `unconfirmed`,
  and the agent looks for the order before anything else may commit.
- **It commits without money.** The principal approves the one reviewed action in
  chat or on the errand page, and the host performs that stored action itself
  (`executeConfirmedAction`). The agent never repeats it. The approval is bound to
  the control, document, mandate and any question the site asks in a native pop-up,
  not to the rest of the page, which may keep changing. `runApprovedInput` spends it
  and records the possible effect before the press, so a crash leaves the outcome
  `unknown` and never a second press.
- **Only a person can do it**, such as a CAPTCHA or a security key. The principal
  takes over the live tab from the errand page.

The host answers native pop-ups while it works on a page: it closes notices and
declines questions, asking the principal when an action needs a yes.

The principal's stored private values reach a site only when the group that
delegated the errand discloses them for that site, in the brief or later. The
browser agent then receives the value itself. Each browsing
assistant's web alias (its name reversed, added and confirmed by the operator)
is its email on every site and one of its addresses for mail routing. Alias
setup is optional during create/resume (`--skip-alias`) and available later with
`gws-ea alias --id`; public browsing works without it, while address disclosure
stops with `alias_unavailable`. Browser availability requires Chrome at the
standard `/Applications/Google Chrome.app` path; gws-ea never installs Chrome.
Main always delegates, sealed browser/external-email/external-chat groups never
do, and other groups, including active job agents, require an explicit stored
`browser-delegate` capability. `all` does not grant it. Updating makes browsing
available and retires earlier access lists; their records remain for rollback.
`gws-ea status --details` observes the managed browser network's proxy and
debugger isolation.
Watches record the page address, a marked region and its baseline read signed
out, and wake the agent only when the region changes. The watch's own approval
covers its one booking, which ends it. Release checks follow the venue's stated
schedule.

The host has one concrete runtime (`runtime.ts`), composed by `index.ts` with the
closed action handlers and lifecycle work. `operation.ts` owns deadline, abort
and page mechanics; `executor.ts` binds targets once and runs ordinary native
Playwright actions under fresh policy. Page privacy sits below payments and
credentials. Native host callers explicitly
validate sealed-group access through `access.ts`, without import-time callbacks.
Chrome quits through native `Browser.close` and waits for its owned child to exit
before forced fallback, preserving freshly written profile cookies. Chrome's
root version sentinel is retained without traversal; staging and arbitrary
profile symlinks remain refused. Observation owns model ref
generations: a non-mutating checkout read preserves refs, while a watch region
snapshot invalidates them and a successful mark returns a fresh observation.
Navigation completion and the resulting page condition are
separate: a denial returns `challenge` even when navigation completed. Request
evidence records observed responses, transport failures and host refusals with
correlation and runtime versions, without raw URLs or secret-bearing payloads.

## GWS-EA day planning

The Manual front page is composed from native stores; scheduling preferences,
places and dated stays keep their own authority. `ncl manual get` reads the Manual,
and `ncl day` captures the ledger since the last completed close. The meetings
refresher publishes a bounded coming-days view and serialized zone timeline for
main's conversation sessions. Native SessionStart and UserPromptSubmit hooks
read that file; a principal turn does not start a Google read. A second hook reads
main's open matters from their own file. Claude Code cuts each hook's output at
10,000 characters, so every main-context hook stays under that on its own.

The host keeps one close at 21:00 in the principal's zone. It runs in a dedicated
main system session, with native look-back and look-ahead workers constrained to
their read commands and owned result files. Task acknowledgment never completes
the close: `ncl matters evening --done` requires captured ledger coverage and an
idempotent report. The report becomes a note for main; the agent chooses whether
to wake main for it. A quiet morning creates no task or container, while held
morning looks share a native task. Reminders and looks retain their local clock
placement unless explicitly fixed. Contact remains an agent decision through
the existing delivery tools and guards.

## GWS-EA Release Workflow

The `dogfood` track identifies the integration branch for GWS-EA changes, and
`prod` follows `main`. Public `main` moves only by explicit user-authorized
promotion from tested `dogfood` (fast-forward only, never squashed). Local,
gitignored planning notes and documented solutions live under `docs/rebuild/`;
Compound Engineering uses that same tree as its artifact root.

`src/gws-ea/release-tracks.json` is the authoritative track-to-branch mapping.
Resolve its current integration branch with
`pnpm --silent run release-tracks:branch dogfood`; use that result for Git and PR
operations. After changing the mapping, run `pnpm run release-tracks:generate`
to update CI and CodeRabbit's marked branch filters. CI rejects drift with
`pnpm run release-tracks:check`. Do not infer a branch from a track's name.

`docs/rebuild/solutions/` is the local store of documented solutions to past
problems (bugs, best practices, and workflow patterns), organized by category
with YAML frontmatter such as `module`, `tags`, and `problem_type`; it is relevant
when implementing or debugging in an area it covers. Because `docs/rebuild/` is
gitignored, these learnings remain local unless the user later chooses a tracked
knowledge location.

The operator runs `gws-ea` from a checkout of this repository
(`~/.local/bin/gws-ea` links into it). In that checkout, do not run
`pnpm run dev`, `./container/build.sh`, NanoClaw's setup, or a service install:
each creates a separate NanoClaw install there, which gws-ea removes, its state
included, on its next `create`, `update`, or `cleanup`.

- For substantive work, use Compound Engineering. Use `$ce-brainstorm` only when
  product behavior is genuinely unsettled, `$ce-plan` to turn a slice or spec
  into an implementation-ready plan, and `$ce-work` to implement and verify
  that plan. `$lfg` may orchestrate those stages when the user asks for autonomous
  end-to-end delivery.
- Before implementation, resolve the dogfood branch and create a short-lived
  descriptive branch from its latest `origin/<resolved branch>`. Do not implement
  directly on the integration branch or `main`.
- The project-defined shipping process replaces Compound Engineering's default
  PR handoff: finish the CE simplify, review, and validation gates; commit only
  work-owned files; push the current feature branch; create the PR with the
  dogfood track's resolved branch as its explicit base; then hand the resulting
  URL to `$ce-babysit-pr`. Never rely on GitHub's default PR base and never use
  a full `$ce-commit-push-pr` invocation that would target `main`.
- An explicit `$lfg` invocation or explicit request to open a PR authorizes
  that PR to target the dogfood branch; otherwise show the PR-hygiene evidence
  below and wait for approval before publishing.
- Merge into the dogfood branch only with explicit user approval. Opening, retargeting,
  or promoting to `main` requires a separate explicit promotion request.
- Bringing official NanoClaw into the dogfood track is the maintainer's job: use
  `/sync-nanoclaw`. Nobody runs `/update-nanoclaw` in a GWS-EA checkout: it
  updates a plain NanoClaw install in place. An operator updates GWS-EA with
  `git pull` in the tool checkout, `bash gws-ea.sh`, then `gws-ea update --all`,
  which deploys each assistant at an exact commit.

## Skills

Four types of skills (see [CONTRIBUTING.md](CONTRIBUTING.md)). Gateway install skills are a kind of the first type: like provider skills, they ship a `payload/`.

- **Channel/provider install skills** — copy the relevant module(s) in (channels from the `channels` branch, providers from the skill's own `payload/`), wire imports, install pinned deps (e.g. `/add-discord`, `/add-slack`, `/add-whatsapp`, `/add-opencode`).
- **Utility skills** — ship code files alongside `SKILL.md` (e.g. a `scripts/` CLI or helper).
- **Gateway install skills** — install the one credential gateway this copy runs. Like provider skills (and unlike channel skills) these carry their implementation in the skill's own `payload/`, on `main` — no registry branch. Discovered by their `gateway.json` (e.g. `/add-onecli`, `/add-iron-proxy`).
- **Operational skills** — instruction-only workflows (`/setup`, `/debug`, `/customize`, `/init-first-agent`, `/manage-channels`, `/update-nanoclaw`).
- **Container skills** — loaded inside agent containers at runtime (`container/skills/`: `agent-browser`, `frontend-engineer`, `self-customize`, `welcome`; the selected gateway's agent skill and opt-in skills like `vercel-cli` and the channel formatters are copied in by the `/add-*` skill that adds their capability).

| Skill | When to Use |
|-------|-------------|
| `/setup` | First-time install, auth, service config |
| `/init-first-agent` | Bootstrap the first DM-wired agent (channel pick → identity → wire → welcome DM) |
| `/manage-channels` | Wire channels to agent groups with isolation level decisions |
| `/customize` | Adding channels, integrations, behavior changes |
| `/debug` | Container issues, logs, troubleshooting |
| `/update-nanoclaw` | Bring upstream updates into a customized install |
| `/add-onecli`, `/add-iron-proxy` | Install or refresh this copy's credential gateway |
| `/migrate-memory` | Carry a group's agent memory across a provider switch (operator-run, both directions) |

## Contributing

Before creating a PR, adding a skill, or preparing any contribution, you MUST read [CONTRIBUTING.md](CONTRIBUTING.md). It covers accepted change types, the skill types and their guidelines, `SKILL.md` format rules, and the pre-submission checklist.

## PR Hygiene

Before creating a GWS-EA PR, update and compare against the `dogfood`
integration base:

```bash
DOGFOOD_BRANCH="$(pnpm --silent run release-tracks:branch dogfood)" || exit
git fetch origin "$DOGFOOD_BRANCH"
git diff "origin/$DOGFOOD_BRANCH"...HEAD --stat
git log "origin/$DOGFOOD_BRANCH"..HEAD --oneline
```

For any other PR, run the upstream comparison:

```bash
git diff upstream/main --stat HEAD
git log upstream/main..HEAD --oneline
```

Show the applicable output and wait for approval unless the user already explicitly
authorized the PR in the current request. Installation-specific files (group files,
`.claude/settings.json`, local configs) should not be included.

## Development

Run commands directly — don't tell the user to run them.

```bash
# Host (Node + pnpm)
pnpm run dev          # Host via tsx (no watch)
pnpm run build        # Compile host TypeScript (src/)
./container/build.sh  # Rebuild agent container image (nanoclaw-agent-v2-<slug>:latest)
pnpm test             # Host tests (vitest)

# Agent-runner (Bun — separate package tree under container/agent-runner/)
cd container/agent-runner && bun install   # After editing agent-runner deps
cd container/agent-runner && bun run test  # Container tests (bun test --isolate, as CI runs them)
```

Container typecheck is a separate tsconfig — if you edit `container/agent-runner/src/`, run `pnpm exec tsc -p container/agent-runner/tsconfig.json --noEmit` from root (or `bun run typecheck` from `container/agent-runner/`).

Service management (`<slug>` is per checkout; from the project root, `source setup/lib/install-slug.sh && systemd_unit` prints the unit name):
```bash
# Any platform: restart this checkout's host and wait until it answers
bash setup/lib/restart.sh

# macOS (launchd)
launchctl load   ~/Library/LaunchAgents/com.nanoclaw-v2-<slug>.plist
launchctl unload ~/Library/LaunchAgents/com.nanoclaw-v2-<slug>.plist
launchctl kickstart -k gui/$(id -u)/com.nanoclaw-v2-<slug>  # restart

# Linux (systemd)
systemctl --user start|stop|restart nanoclaw-v2-<slug>

# Linux without systemd (e.g. WSL): nohup launcher in the project root
bash start-nanoclaw.sh  # start or restart
```

## Troubleshooting

For a GWS-EA assistant, start with `gws-ea logs --id <instance_id> --errors`, then
`--session <reference>` to follow one conversation. Neither shows anything anyone
wrote. When that is not enough, read the raw logs and session databases of the
operator's own assistant (`gws-ea alerts` names it) as you need them. Any other
assistant holds another person's private life: do not open its raw logs, transcripts
or session databases, or run `gws-ea logs --raw` on it, unless the operator explicitly
asked you to. Then prefer `gws-ea logs --raw --session <reference> --since <time>`,
which prints that one conversation and nothing else. See the
[operator guide](docs/gws-ea-cli.md#diagnose-an-assistant).

For a plain NanoClaw install, check these first when something goes wrong:

| What | Where |
|------|-------|
| Host logs | `logs/nanoclaw.error.log` first (delivery failures, crash-loop backoff, warnings), then `logs/nanoclaw.log` for the full routing chain |
| Setup logs | `logs/setup.log` (overall), `logs/setup-steps/*.log` (per-step: bootstrap, environment, container, gateway, mounts, service, etc.) |
| Session DBs | `data/v2-sessions/<agent-group>/<session>/` — `inbound.db` (`messages_in`: did the message reach the container?), `outbound.db` (`messages_out`: did the agent produce a response?) |

Note: containers run with `--rm`, so their own logs are gone after exit. If an agent container this host started exits non-zero on its own, the host log keeps its last 10 stderr lines in a `Container exited non-zero` warning; `LOG_LEVEL=debug` logs every stderr line. A container adopted after a host restart gets neither.

## Timestamps

Two rules, no exceptions:

- **Storage**: every timestamp written from JS is `new Date().toISOString()` (ISO-8601 UTC with `Z`). Central SQL receives that timestamp as a parameter; never use `datetime('now')` or `strftime(...)` there because they are SQLite-specific and the naive shape is misparsed as local time by `new Date()`. SQLite-only mailbox SQL may use `strftime('%Y-%m-%dT%H:%M:%fZ','now')`. SQLite-only comparisons wrap both sides in `datetime()`.
- **Display**: anything shown to an agent or a user renders in the install timezone — `formatLocalTime` (prose) or `formatLocalStamp` (log lines) from `src/timezone.ts` / `container/agent-runner/src/timezone.ts`. `--json` output, DB values, and operator logs stay ISO.

An agent group can override the install timezone (`ncl groups config update --timezone <IANA>`, `""` clears; approval-gated for agent callers). The override grounds that group's scheduling (cron interpretation, `--process-after`, run-log stamps — effective immediately) and the container's `TZ` env (effective on respawn). Host-side operator display (`ncl` human output) stays in the install timezone. Resolution: `resolveGroupTimezone` in `src/container-config.ts` — group override → install global.

## Supply Chain Security (pnpm)

This project uses pnpm with `minimumReleaseAge: 4320` (3 days) in `pnpm-workspace.yaml`. New package versions must exist on the npm registry for 3 days before pnpm will resolve them.

**Rules — do not bypass without explicit human approval:**
- **`minimumReleaseAgeExclude`**: Never add entries without human sign-off. If a package must bypass the release age gate, the human must approve and the entry must pin the exact version being excluded (e.g. `package@1.2.3`), never a range.
- **`onlyBuiltDependencies`**: Never add packages to this list without human approval — build scripts execute arbitrary code during install.
- **`pnpm install --frozen-lockfile`** should be used in CI, automation, and container builds. Never run bare `pnpm install` in those contexts.

## Docs Index

| Doc | Purpose |
|-----|---------|
| [docs/architecture.md](docs/architecture.md) | Full architecture writeup |
| [docs/api-details.md](docs/api-details.md) | Host API + DB schema details |
| [docs/db.md](docs/db.md) | DB architecture overview: three-DB model, cross-mount rules, readers/writers map |
| [docs/db-central.md](docs/db-central.md) | Central DB (`data/v2.db`) — every table + migration system |
| [docs/db-session.md](docs/db-session.md) | Per-session `inbound.db` + `outbound.db` schemas + seq parity |
| [docs/agent-runner-details.md](docs/agent-runner-details.md) | Agent-runner internals + MCP tool interface |
| [docs/gateway-seam.md](docs/gateway-seam.md) | Credential-gateway seam: the provider contract, what core owns, availability, selection |
| [docs/isolation-model.md](docs/isolation-model.md) | Three-level channel isolation model |
| [docs/setup-wiring.md](docs/setup-wiring.md) | What's wired, what's open in the setup flow |
| [docs/architecture-diagram.md](docs/architecture-diagram.md) | Diagram version of the architecture |
| [docs/build-and-runtime.md](docs/build-and-runtime.md) | Runtime split (Node host + Bun container), lockfiles, image build surface, CI, key invariants |
| [docs/v1-to-v2-changes.md](docs/v1-to-v2-changes.md) | v1→v2 architecture diff — vocabulary for where v1 things moved |
| [docs/migration-dev.md](docs/migration-dev.md) | Migration development guide — testing, debugging, dev loop |
| [docs/provider-migration.md](docs/provider-migration.md) | Switching a live agent group between providers (e.g. Claude → Codex) — what carries over, rollback |
| [docs/customizing.md](docs/customizing.md) | Short intro to customizing via skills |
| [docs/skills-model.md](docs/skills-model.md) | The skills model in full: recipes, tests, upgrades, migrations |
| [docs/skill-guidelines.md](docs/skill-guidelines.md) | Authoritative checklist for writing a skill |
| [docs/skill-directives.md](docs/skill-directives.md) | `nc:` directive reference: fence grammar, the eight kinds, effects, guards, lint |
| [docs/skill-engine-seam.md](docs/skill-engine-seam.md) | Skill-engine consumer contract (wizard / pipeline / agent-relay) + boundary-rule rationale |
| [docs/templates.md](docs/templates.md) | Agent templates: what they are, stamping via `ncl groups create --template`, the setup wizard and an agent's `create_agent`, the gateway/MCP-credential model, supported providers, and how to contribute one |
| [docs/hardened-image.md](docs/hardened-image.md) | Opt-in: pull the agent image from a registry instead of building it |

## Container Build Cache

Agent-runner source (`container/agent-runner/src/`) and `container/skills/` are mounted read-only at spawn, so edits there need no image rebuild — Dockerfile, dependency and `cli-tools.json` changes do. To force a fully clean rebuild, prune the builder (`docker builder prune`) then re-run `./container/build.sh`. On an install that pulls its image (`NANOCLAW_HARDENED_IMAGE=true`), a bare `build.sh` only layers `cli-tools.json` on the pulled image; Dockerfile or agent-runner dependency edits need `./container/build.sh build`, which moves the install to local builds.

## Container Runtime (Bun)

The agent container runs on **Bun**; the host runs on **Node** (pnpm). They communicate only via session DBs — no shared modules. Details and rationale: [docs/build-and-runtime.md](docs/build-and-runtime.md).

**Gotchas — trigger + action:**

- **Adding or bumping a runtime dep in `container/agent-runner/`** → edit `package.json`, then `cd container/agent-runner && bun install` and commit the updated `bun.lock`. Do not run `pnpm install` there — agent-runner is not a pnpm workspace.
- **Bumping `@anthropic-ai/claude-agent-sdk`, `@modelcontextprotocol/sdk`, or any agent-runner runtime dep** → no `minimumReleaseAge` policy applies to this tree. Check the release date on npm, pin deliberately, never `bun update` blindly.
- **Writing a new named-param SQL insert/update in the container** → use `$name` in both SQL and JS keys: `.run({ $id: msg.id })`. `bun:sqlite` does not auto-strip the prefix the way `better-sqlite3` does on the host. Positional `?` params work normally.
- **Adding a test in `container/agent-runner/src/`** → import from `bun:test`, not `vitest`. Vitest runs on Node and can't load `bun:sqlite`. `vitest.config.ts` excludes this tree.
- **Adding a Node CLI the agent invokes at runtime** (like `agent-browser`, `claude-code`) → add a `{ "name", "version" }` entry, pinned to an exact version, to `container/cli-tools.json` (`"onlyBuilt": true` only for a native postinstall); `container/install-cli-tools.sh` installs it with pnpm. Don't add it in the Dockerfile (bypasses the manifest) or with `bun install -g` (bypasses the pnpm supply-chain policy).
- **Changing the Dockerfile entrypoint or the dynamic-spawn command** (the agent `ContainerSpec` in `composeSessionSpec`, `src/container-runner.ts`) → keep `exec bun ...` so signals forward cleanly. The image has no `/app/dist`; don't reintroduce a tsc build step.
- **Changing session-DB pragmas** (`container/agent-runner/src/mailbox/sqlite/connection.ts`) → `journal_mode=DELETE` is load-bearing for cross-mount visibility. Read the comment block at the top of the file first.

## CJK font support

Agent containers ship without CJK fonts by default (~200MB saved). If you notice signals the user works with Chinese/Japanese/Korean content — conversing in CJK, CJK timezone (e.g., `Asia/Tokyo`, `Asia/Shanghai`, `Asia/Seoul`, `Asia/Taipei`, `Asia/Hong_Kong`), system locale hint, or mentions of needing to render CJK in screenshots/PDFs/scraped pages — offer to enable it:

```bash
# Ensure .env has INSTALL_CJK_FONTS=true (overwrite or append)
grep -q '^INSTALL_CJK_FONTS=' .env && sed -i.bak 's/^INSTALL_CJK_FONTS=.*/INSTALL_CJK_FONTS=true/' .env && rm -f .env.bak || echo 'INSTALL_CJK_FONTS=true' >> .env

# Rebuild and restart so new sessions pick up the new image
./container/build.sh
bash setup/lib/restart.sh
```

`container/build.sh` reads `INSTALL_CJK_FONTS` from `.env` and passes it through as a Docker build-arg. Without CJK fonts, Chromium-rendered screenshots and PDFs containing CJK text show tofu (empty rectangles) instead of characters.
