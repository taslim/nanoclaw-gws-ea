# GWS-EA operator and automation guide

`gws-ea` manages Google Workspace assistants from this tool checkout. Each
assistant has a separate full ID, owned resources, creation journal, release,
service, and recovery records.

Start with `gws-ea --help`. Use `gws-ea help update` or `gws-ea update --help`
for a command's flags, scope, effects, prerequisites, recovery, and examples.
`gws-ea help connectors install voice` and
`gws-ea connectors install voice --help` print identical help. Invalid paths
remain errors even with `--help`.

## Connectors and scopes

A connector provides optional functionality that gws-ea sets up outside the
base install: downloaded programs or models, or provisioned accounts
and services. The catalog contains `voice`, `web`, `link` and `shop`.
Each has four commands:

```sh
gws-ea connectors list
gws-ea connectors install <name>
gws-ea connectors uninstall <name>
gws-ea connectors show <name> [--id <instance_id>]
gws-ea connectors check <name> [--id <instance_id>]
```

Installation and configuration belong to the operator host. Voice shares
immutable programs and models; web keeps separate resources
for each assistant in the operator's selected account; link shares the pinned
Link program; shop records the operator's Shopify client. Access remains a
separate decision: agent permissions, the principal's confirmed addresses, and
artifact reader grants retain their own boundaries. Installing a connector
makes its supported functionality available without a second switch.

`list` and `show` read local records only: no asset hashing, provider requests,
provisioning or repair. Their readiness is `not_checked`, and they exit 0 once
observed. `check` performs bounded read-only verification and exits 0 only when
its target is ready; a failure uses `<name>_not_ready`. Without `--id`, it checks
the host and observed supported assistants. Stopped or unreachable assistants
remain `not_checked`, and unsupported releases get an update command; neither
fails the host check. With `--id`, that selected assistant must be ready.
Every observation carries compatibility, prerequisites, setup, readiness and
whether it was checked, scope, reasons and next actions, with connector details.

Create, resume, update, start and restart reconcile installed connectors for
eligible assistants. Existing resources are retained. A missing prerequisite
or operator approval becomes pending with the next action; optional setup never
fails a committed update. Rollback does not provision connectors.

See [voice](gws-ea-voice.md) and [HTML artifacts](gws-ea-artifacts.md) for their lifecycle details, and
[catalog apps](#catalog-apps-link-and-shop) for `link` and `shop`. The
[built-in browser](#browser-access) detects Chrome; the [web alias](#web-alias)
is optional assistant identity.

## Assistant web

The `web` connector gives each assistant a stable address such as
`aya.example.com`. HTML artifacts live at `/artifacts`. The principal’s home at
`/` links to saved logins at `/logins`, connected apps at `/connections` and
browser errands at `/browser`. Main sends their links with `principal_page`. There is one connector install
and no separate feature switch. Cloudflare Access covers the whole hostname
except two public routes: public artifacts at `/artifacts/public`, and client
documents at `/oauth-client`, which sign-in services fetch to identify the
assistant when it connects an app.

An assistant's Access app created before client documents has only the
artifacts route. `gws-ea update` adds the client-document route in place; web
stays up and no reinstall is needed. Rolling an assistant back below the
release that added the route takes its web address offline, because older
releases refuse the updated Access app. Update it again to recover. A
bot-fighting or challenge setting on the zone that covers the assistant's
hostname blocks sign-in services from fetching client documents, so apps that
use them cannot connect.

Only an install still on the older artifacts-only Cloudflare route, from before
Access covered the whole hostname, needs a reinstall instead: uninstall web
using the **current checkout before updating to this release**. Then pull the
release, run `bash gws-ea.sh`, run
`gws-ea update --all`, and run `gws-ea connectors install web` with its setup
options. The old artifacts-only Cloudflare route is deliberately refused; it
cannot protect the logins page. Uninstall keeps saved HTML and logins, while
issued artifact links stop until their serving resources are installed again.

After reinstalling, run `gws-ea connectors check web --id <instance_id>` and
open the assistant's `/logins` link as the principal. A retained artifacts-only
route leaves web not ready.

The operator needs an active Cloudflare DNS zone, an Access team, an
account-scoped management token with the required Tunnel, DNS, Access
application/policy and identity-provider permissions, and `cloudflared`
2025.4.0 or later. Unattended first installs read the token from an owner-only
file inside the operator config root; the default root is `~/.config/gws-ea`, respecting
`XDG_CONFIG_HOME` and `GWS_EA_CONFIG_ROOT`.

```sh
# First install in a terminal: replace ACCOUNT_ID, TEAM_NAME and ZONE_ID.
# The token is entered securely when prompted; no credential file is needed.
gws-ea connectors install web \
  --account ACCOUNT_ID --team TEAM_NAME --zone ZONE_ID

# Unattended first install uses an existing owner-only token file:
gws-ea connectors install web \
  --account <cloudflare_account_id> --team <access_team_subdomain> \
  --zone <active_zone_id> \
  --credential-file <absolute_owner_only_token_file>
gws-ea connectors show web
gws-ea connectors check web --id <instance_id>
gws-ea connectors uninstall web
```

Terminal token entry is hidden. Install validates the token against the selected
zone and Access team before saving its owner-only managed copy. `--json`,
`--no-input`, and runs without a terminal require `--credential-file` on first
install. Later installs reuse the recorded token without prompting.

Install verifies the account, Access team and active zone before recording
configuration. It uses the selected zone's apex: zone `example.com` gives Aya
`aya.example.com`, within Universal SSL's first-level coverage. There is no
`--hostname` option. Later installs reuse the fixed coordinates and verify ready
assistants without restarting their author containers. Pass `--credential-file`
again to rotate the management token; changing the zone requires uninstall first.

The address label uses the web alias's ASCII name reduction, capped at 63
characters. The claim stays fixed across assistant renames. A name with no Latin
letter or one another assistant holds leaves web pending; recreate under another
first name, or remove the holder. There is no suffix or override. A foreign DNS
record, including a covering wildcard, Access destination or tunnel route also
leaves web pending without claiming the name or creating assistant resources.
The reason names the conflict; remove it and rerun install. These web conditions
let create/resume continue to the alias step.

The principal requests a view in conversation and opens its private link with an
email PIN. Every currently confirmed principal address can open private views.
Named guests use their exact invited email; public snapshots need no sign-in.
Check the operator's Cloudflare Access seat allowance for the intended readers.
Viewing requires the operator host and tunnel process. A temporary serving or
verification outage leaves the artifact tools available and `check web` not ready;
ordinary authoring and viewing make no Cloudflare management calls.

Removing one assistant deletes only its DNS record, route and Access application.
Even removing the last assistant retains the installed connector's tunnel, PIN,
service, configuration and tokens for the next assistant. Uninstall closes every
assistant's policy first, then removes verified owned assistant resources and
shared resources last. Issued links stop working; local content and external
resources remain. Its receipt resumes interrupted cleanup, and its result tells
the operator to revoke the management token and remove the original credential
file. Inspect an exact unproven creation and remove any resource it created before
acknowledging it with `--discard-unproven <attempt>`.

See the [artifact guide](gws-ea-artifacts.md) for retention, sharing and native tools.

### Connected apps

On the Connections page at `/connections`, the principal adds the remote MCP
servers they use, by HTTPS address, as apps for main. They connect each one by
signing in at the app's service, pasting an access token, or confirming a server
that needs no sign-in. A service that accepts client documents signs in the
assistant by its document at `/oauth-client/<app id>`. A service that
registers clients itself gets a client for this app alone. Otherwise the page
shows the redirect URI to register and asks for the client details. The operator does not review these apps: once one is
connected, main sends it information to use its tools. Main can add or delete an
app, or ask to change a tool's approval setting, only after the principal approves
a chat card; connecting happens only on the page.

Principal-app credentials never reach an agent or the credential gateway. The
host keeps OAuth access tokens, refresh tokens, pasted tokens and client details
in `connections/apps.db` under the instance root, encrypted under a per-assistant
macOS Keychain key, and renews access tokens before they expire. Main calls
principal apps through a container stdio relay to the host, which adds the token
and forwards calls over the host's public fetch. When a service refuses renewal,
the app reads Needs reconnecting: main loses its tools and gets a note saying so.

Connecting an app pins its tool definitions, sorts each tool in an isolated
one-shot session with deterministic rule floors into "Ask first" or "Just do it",
and opens the Connections review view ("When I'll check with you first"). There
the principal sees each tool's label and reason, flips any tool immediately
without a card, and confirms "Looks right". An app row carries a Needs review
marker until confirmed or whenever tool definitions change. Every "Ask first"
call waits on one bound 👍/👎 card in chat and runs at most once on 👍; long
arguments link to a principal-only held-call view at `/connections/held/<id>`.
The managed assistant browser blocks `/connections` alongside `/logins`.

The page also lists the MCP servers the operator added to main, by host. Those
entries stay outside the principal-app relay. When the gateway supports listing
and removing credentials by host, the principal can disconnect one: its entry in
main's configuration and the operator's gateway credentials on its host are
removed. The assistant's own model and Google credentials stay. Add the server
again to restore it.

`gws-ea status --details` shows a Connected apps line from the running host:
the store's state, then each app's name, host, origin and status. When the key
is missing, different or unavailable it reports `key_missing`, `key_mismatch` or
`keychain_unavailable` with an operator action: log in at the Mac and unlock its
keychain, or have the principal delete the unreadable apps on the Connections
page before the next connection can create a key. Removing an assistant deletes
the store and its Keychain key after stopping the host, without revoking access
at the apps; an unreachable key is reported as left behind (`connections_key`)
without failing removal.

Updates and rollbacks preserve the store. Releases that predate host-held access
tokens cannot read them and expect a published gateway credential, so OAuth
grants that cannot renew end while rolled back; after rolling forward, reconnect
those apps on the Connections page.

### Catalog apps, Link and Shop

The Connections page also lists reviewed catalog apps under Available, which the
principal connects in one action without an address: Chowdeck, Notion, Granola
and Todoist need no operator setup; Link and Shop appear once their connectors
are installed. An app added earlier by address on a catalog app's host counts as
that app. Main knows which apps are available and offers one when an errand the
principal asked for needs it; connecting still happens only on the page. Catalog
apps use the same relay, tool sorting and 👍/👎 cards as any other app. A tool
the app confirms with the principal itself, such as a Link payment, runs without
the card and shows "Asks in Link" until the principal chooses Ask first. The
relay refuses arguments that assert approval, write files, return card numbers or
payment tokens, request a card credential, create a spend request without
Link's approval request, or pay a non-HTTPS address; spend requests that issue a
card are refused until the browser can fill one.

```sh
gws-ea connectors install link
gws-ea connectors show link
gws-ea connectors check link --id <instance_id>
gws-ea connectors uninstall link
```

Installing `link` needs `pnpm` and the npm registry. It installs the Link CLI
version this checkout pins from the committed lockfile, frozen and without
install scripts, into `<config root>/connectors/link/<version>`, records a
receipt covering every file and link installed there, and enables Link in the
host catalog policy `<config root>/catalog.json` that each assistant's `.env`
points to. An assistant offers Link only while the version its release pins is
installed, and verifies that version's whole installation against its receipt
before every start of the program. After an update pins a new version, the
connector provisioning that follows create, resume, update, start and restart
installs it beside the older ones, so a rolled-back assistant keeps its own; a
failed install leaves Link pending with `gws-ea connectors install link` as the
next action. `check` verifies each recorded version's receipt. It is ready when
the version this release pins verifies; an older version that does not verify
is listed with its reason, because only assistants rolled back to a release
that pins it spawn it, and only updating them or that release's install
restores it.

Each assistant runs its own Link process on demand and closes it after five idle
minutes. The process gets a fixed environment, its own working directory under
the connections store and its own public-only proxy for all its traffic. Its
credentials stay in `auth.json` in that directory (0600, outside every container
mount), where the CLI refreshes them; like the store's Keychain key, the file
protects them from other users, not from processes running as the same macOS
user. The principal connects by approving the phrase the page shows in the Link
app; disconnecting signs out and deletes the file. Payments work only for US and
Canadian Link accounts.

```sh
gws-ea connectors install shop --client-id CLIENT_ID
gws-ea connectors install shop --client-id CLIENT_ID \
  --client-secret-file ~/.config/gws-ea/shop-client-secret
gws-ea connectors show shop --id <instance_id>
gws-ea connectors check shop
gws-ea connectors uninstall shop
```

Shop signs in with a client the operator registers in the Shopify Dev Dashboard,
enabled for the `personal_agent` scope and the `https://mcp.shop.com` resource.
Install records its client ID and, when the dashboard issued one, a managed copy
of the secret read from an owner-only file under the operator config root that
holds only the secret. Install and `show shop` list each assistant's redirect
URL, `https://<assistant hostname>/connections/callback/mcp.shop.com`: allow each
one in the Shopify client. An assistant without web serving has none yet.
Creating an assistant while Shop is installed leaves a pending Shop entry naming
the new redirect URL to allow. Rerun install to change the client; principals
reconnect once their sign-in stops renewing. `check` verifies the stored secret
and that every assistant has a redirect URL.

Uninstalling either connector first stops new connections, then asks every
running assistant to disconnect its apps of that kind; main gets a note that the
operator turned the app off, and the app stays on the page as Not connected.
Stopped assistants disconnect when they next start. The installed Link versions
or the stored Shop secret are removed only once every running assistant confirms;
until then the result is pending, and rerunning uninstall continues.

## Find and inspect an assistant

```sh
gws-ea list
gws-ea status --id 01234567-89ab-4def-8123-456789abcdef
gws-ea status --id 01234567-89ab-4def-8123-456789abcdef --details
gws-ea logs --id 01234567-89ab-4def-8123-456789abcdef --errors
gws-ea lessons --id 01234567-89ab-4def-8123-456789abcdef
```

Copy the full ID from `list`; IDs are never selected implicitly or abbreviated.
Narrow output uses stacked records, preserving full IDs. Default status shows
identity, service and conversation condition, active operation, observation time,
and useful next actions. Browser availability, optional alias identity and each
connector appear independently. Not installed is informational; owed operator
setup is degraded. A stopped assistant shows local facts without live connector
checks. An assistant turned off with `gws-ea stop` shows as `off`, names
`gws-ea start` as its next action, and skips its vault and connector checks. `--details` adds probe facts, browser network isolation and technical diagnostics.
Status observes without repair, a run log or an operation lock. Live checks may
use existing host credentials within their connector boundary; output never
contains their values.
Degraded and unknown observations still exit 0: read the facts, not only the exit.
Unknown or unreachable services and consumers do not establish health or drainage.
Human times use the install timezone; machine observations are ISO UTC.

“Last observed agent outcome (main)” shows the last terminal provider turn in main's
selected conversation, with its provider, observation time, and safe failure cause.
It is historical evidence, separate from conversation readiness and task or delivery
success. JSON carries it in `data.main_turn`, outside `data.probes`. A later
successful provider result replaces a failure, including a turn with no response
text. Missing or malformed state and a different configured provider leave `last`
null with a reason. Restarting or replacing credentials does not update the record.
A recorded credential failure includes sign-in guidance. This observation does not
cover every agent or establish that all external effects of a turn succeeded.

`gws-ea --version` identifies this tool's package version and exact checkout
revision. An assistant's deployed revision is a separate fact in `status`.

## Create and continue

Setup retains the assistant's and principal's first names and optional last
names separately. Display names are derived from those components. An omitted
last name is stored as absent, and compound first or last names keep their
boundaries.

Main and the operator can read the principal's current components with
`ncl principal-profile get` and edit them with `set --first-name`, `--last-name`
or `--clear-last-name`. Omitted components stay unchanged. A change sends the
principal a receipt, including a boundary change whose display text is the same.

```sh
gws-ea create
# After a reserved creation pauses:
gws-ea resume --id 01234567-89ab-4def-8123-456789abcdef --chat-configured
```

`create` deploys this tool's clean committed release on `prod` (`main`) unless
`--track` names another: `--track dogfood` (`dogfood`) for the integration line,
or any other track with `--source-remote`. The identities have
different purposes:

- `--google-account`: the operator managing Google Cloud resources.
- `--assistant-workspace-email`: the assistant's own Workspace account receiving
  mail and Chat. Sign in as this account for assistant Google authorization.
- `--principal-email`: one address belonging to the person served. Repeat the
  flag for several addresses; their order is retained.
- `--principal-chat-email`: that person's Chat address, selected from their
  principal addresses when several are supplied.
- `--provider`: the agent runtime. Its credential identity is independent of
  those Google accounts.

Creation offers optional web alias setup after the assistant is talkable. At a
terminal, decline it to finish without an alias, or use `--skip-alias` on create
or resume. That decision is retained on resume and releases an outstanding
unconfirmed candidate. Set the alias later with `gws-ea alias --id <full-id>`.

Creation may pause for an external prerequisite. Once the result confirms an
assistant ID, continue its journal with `resume`; `remove` tears down a partial
creation. Before reservation, inspect the failure and inputs before starting a
new creation. Do not blindly repeat `create` to recover an existing assistant.
`connect-google --id <full-id>` repairs that assistant's own Google connection
and is safe to rerun.

Credentials retain their existing environment, private-file, and gateway
boundaries. A `--secrets-file` is an owner-only file under the config root;
`--google-client-file` is the downloaded desktop OAuth client. Discovery and
recovery never print credential values. Do not place secrets in shell examples.

## Update, roll back, and remove

### Maintainer release tracks

`src/gws-ea/release-tracks.json` declares each product track's backing branch.
A `null` branch means that track has no release. Runtime create/update commands,
release-test fixtures and repository branch filters use this declaration.
Changing it does not rename a branch or change an assistant's deployed commit.

```sh
# Read-only lookup; prints just the backing branch for use in shell commands.
DOGFOOD_BRANCH="$(pnpm --silent run release-tracks:branch dogfood)" || exit
git fetch origin "$DOGFOOD_BRANCH"

# After editing the declaration, update generated CI/CodeRabbit filters.
pnpm run release-tracks:generate
pnpm run release-tracks:check
```

Use the resolved branch as the explicit base for dogfood PRs, and promote
tested `dogfood` commits to `main` (`prod`) by fast-forward. The generator
changes only marked filter sections and deduplicates `main`. CI checks for drift
without rewriting files.

### Assistant lifecycle commands

```sh
gws-ea stop --id 01234567-89ab-4def-8123-456789abcdef
gws-ea start --id 01234567-89ab-4def-8123-456789abcdef
gws-ea update --id 01234567-89ab-4def-8123-456789abcdef
gws-ea update --all
gws-ea rollback --id 01234567-89ab-4def-8123-456789abcdef
gws-ea remove --id 01234567-89ab-4def-8123-456789abcdef
```

`stop` turns an assistant off: it disables its launchd job or systemd unit,
then stops its host, agent containers and credential vault. Nothing of it runs
again, through logins, reboots and Docker restarts, until `start` or `restart`
brings the vault up, turns the service back on and starts the host. A vault
that cannot come up leaves the assistant off. Repeating `stop` finishes a stop
that failed partway. Its web hostname stays configured and serves nothing while
the host is off. `update --all` skips an assistant that is off, and
`update --id` and `rollback --id` refuse it; start it first. An assistant
stopped by a release before this behavior is not off until `stop` runs again.

A single update prepares the release before confirmation. Its preview names
current and target revisions, repository or track changes, migrations, images,
and recovery consequences. Declining leaves the serving release unchanged and
retains staged preparation. `update --all` shows eligibility before preparing
anything, then runs eligible assistants sequentially on their own repository
and track. A busy target stops the rollout; results name completed, skipped,
busy, and unattempted targets.

Repeat `update` or `rollback` for their recorded continuation or receipt
follow-ups. Rollback keeps the assistant's messages and memory unless changed
schemas or an explicit `--snapshot` require restoration. The preview explains
what the assistant retains.

The OneCLI upgrade from 1.42.0 to 1.45.0 converts access to per-agent grants.
Before the first 1.45 boot, the assistant stops all its OneCLI containers,
including retired services. It starts only Postgres to check each project's
policies and take the backup. Conversion publishes the draft.
If the draft changes access, the upgrade stops. Review the pending edits in
1.42 and publish or discard them before retrying. The check ignores renamed
rules, the order of tools within a target and swaps of adjacent rules that
make the same decision. Moving an Allow ahead of a Block or an approval
requirement can change the first matching decision and stops the upgrade.

The upgrade also stops if conversion would drop a request rate limit, a
network or behavioral rule, a Block or approval requirement on a secret,
or a blocking project default. The error lists the affected project and rule
IDs. Verify an equivalent restriction is in force before retiring a rule.
Publish the replacement in 1.42 and retry the update. If there is no
equivalent protection, keep the assistant on 1.42.
The [upstream converter](https://github.com/onecli/onecli/blob/v1.45.0/packages/api/src/services/policy-grant-conversion/convert.ts)
retains blocklist entries and can report success after discarding other rules.

The upgrade stops for provider-wide Blocks and approval requirements because
they would no longer protect future connections. It also stops if a rule
names a disconnected account or one outside the project's connection pool.
Check the account and its scope in 1.42. A connected account in the project
or shared by its organization can still have an individual tool Block.

An explicit Allow rule for every secret in a project or organization, or
every connection of a provider in that scope, also stops the upgrade. OneCLI
would grant only the credentials present during conversion. Replace these
rules with explicit grants in 1.42, publish them and retry. Grant future
credentials individually. This check does not change Main's normal transition
from all-secrets mode.

Rolling back across this upgrade always restores the pre-upgrade OneCLI
database. Credential and grant changes made after the upgrade no longer apply,
even on a code-only rollback. **Previously revoked access can return.**
Review the snapshot time and access changes before confirming. One prompt
covers both databases when the assistant snapshot also goes back. A rollback
that only changes the running code needs no confirmation.

For automation, `rollback --id <instance_id> --json --no-input` executes a
code-only switch immediately if neither database needs restoring. When a
restore needs approval, the command pauses with exit code 10 and
`input_required`. Check `data.preview.onecliDatabase` and the snapshot
time before repeating the command with `--yes`. A preview with
`reason: "onecli_database"` means the assistant keeps its conversations and
memory. An already authorized import can resume without asking again.
Automatic recovery from a failed update uses the update's confirmation.
Use the launcher that performed the upgrade or a newer compatible one.
Older launchers refuse the operation and its rollback point because they
cannot check OneCLI restore progress. Ordinary updates and rollbacks keep
their existing record formats.

If a rollback fails and the return to the newer release is interrupted,
repeat `rollback --id <instance_id>` when the command reports a pending return.
If cleanup failed and the command cannot confirm that record, check
`status --id <instance_id> --details` first. Repeating a completed rollback
can start a new one. After the newer database is back, resuming a pending
switch or restart does not import it again.
If the newer release starts but fails verification, follow the reported
`update` command to fix it forward.

After a downgrade from a running release, the assistant keeps the replaced database in
its newest private `quarantine/` as an owner-only SQL dump. A later quarantine
replaces it when cleanup runs. Treat both the snapshot and quarantine dumps
as sensitive. The quarantined credentials stay inactive. If an upgrade was
interrupted before its release went live, the preview shows `keptAt: null`.
Restoring OneCLI in that case discards the partial migration. After a code-only
rollback, groups created since the upgrade still exist in NanoClaw. Their
OneCLI identities and any grants added since the snapshot are absent from
the restored database. Check each group's required access before resuming
its work. A normal new session can create its identity and attach its model
credential. Review any other grants under the restored release's policy.

Main keeps its model and seven standard Google credentials. On OneCLI 1.45.0,
a helper with Calendar access receives a separate Calendar-only token on
`www.googleapis.com`. The shared Calendar and Drive credential is reserved
for Main with both capabilities. Existing operator grants stay in place.
The assistant's host continues to hold principal-added app credentials.
Before committing a narrower selection the host confirms revocation with
OneCLI and waits for the local gateway to acknowledge cache invalidation.
Requests already in flight can finish. If the gateway cannot confirm the
change, the saved selection stays in place and the host retries its grants.
A sealed agent can use only the model credential recorded for its provider
during setup or upgrade. It cannot have any app connections. The host
checks both conditions when starting or adopting a session.

An unfinished 1.42 setup expects Main to have all-secret access. If
`onecli_secret_mode_mismatch` stops setup, use that assistant's **1.42**
admin API to check the reported agent ID and group identifier in
`GET /v1/agents`. Only if they identify Main and you trust it with every
secret, send `PATCH /v1/agents/<agent-id>/secret-mode` with
`{"mode":"all"}`, confirm `secretMode` is `all` on a fresh read and run
`gws-ea resume --id <assistant-id>`. Keep the admin key on the host.
If access was restricted intentionally, leave setup paused. Never use
this recovery for another agent or a grants-based gateway.

Repeat `remove` to continue its teardown journal. External
resource abandonment needs the command's explicit `--abandon` selection.
Busy results name the blocked command and offer read-only inspection.

`create` and `update` automatically clean a stray NanoClaw install from this
authoring checkout under the existing ownership rules. This cleanup can happen
before a later step pauses or is cancelled. Its scope, removed resources, and
incomplete cleanup remain visible, including under `--quiet`. `gws-ea cleanup`
repeats that authoring-checkout cleanup. Managed assistant state remains governed
by its own lifecycle and ownership rules.

## Web alias

```sh
gws-ea alias --id 01234567-89ab-4def-8123-456789abcdef
```

An assistant may have one web alias: its email for actions on the web in its own
name, guest bookings and checkouts for the principal included, and one of its
mail-routing addresses. Setup offers it independently of browser availability.
Public browsing works without it; an action that would disclose the assistant's
address stops with `alias_unavailable` until it is configured.

The default alias is the assistant's name, lowercased, in ASCII, without spaces,
and reversed (`Juno` gives `onuj`). A name that reads the same reversed moves
its first letter to the end (`Anna` gives `nnaa`). Role addresses such as
`admin` or `postmaster` are never offered; later candidates are numbered.

`alias --id`, or optional alias setup during create/resume, shows the candidate
and where to add it: the assistant's account in Google Admin (Directory > Users),
then User information > Alternate email addresses. The candidate is claimed on
this machine first. Confirm that you added that exact address; if it is taken,
choose the next candidate or a name of your own. No test email is sent.

The command pauses with its next action when confirmation is still needed.
These flags work with `alias --id` and create/resume:

- `--alias-added`: confirm that you added the proposed alias.
- `--alias-taken`: offer the next candidate when the name is already in use.
- `--alias <name>`: propose your own name or whole address; combine with
  `--alias-added` when you have already added it.

`--skip-alias` belongs to create/resume. An unrequested alias is informational;
an outstanding candidate is pending and needs confirmation. A recorded alias
is configured and is not changed by these flags. Gws-ea does not test delivery;
Google can take up to 24 hours to apply a new alias. Start a stopped assistant
before recording its profile identity.

## Browser access

Browsing is built in. Gws-ea detects Google Chrome at
`/Applications/Google Chrome.app`; it never installs a browser and supports no
custom browser path. Missing Chrome refuses a new delegation with a reason and
asks the principal to contact their operator. It does not remove destinations
or cancel existing errands merely because the binary is missing. A launch
failure ends the affected work through the unavailable path.

Main always delegates browser errands. Sealed browser, external-email and
external-chat groups never do. Other groups, including active job agents, need
`browser-delegate` explicitly selected in their stored agent capabilities;
`all` does not grant it. Use the existing capability permission and approval
flow. A permitted group shares the assistant's signed-in browser profile and
saved logins; purchase, consent and watch approvals still go to the principal,
and its errands, cards and notices stay its own. Revoking its permission
cancels its errands.

Updating an existing assistant makes built-in browsing available when Chrome is
present. Retired version-2 access lists no longer grant delegation: select
`browser-delegate` for other groups that should retain access. Retired local
policy records are left untouched for rollback.

### Saved logins

Saved logins are built in and need no setup or outside account. Each assistant
keeps `browser/logins.db` under its instance root, outside NanoClaw update
snapshots and container mounts. Passwords, including generated passwords for
unsettled attempts, are encrypted with AES-256-GCM under a random per-assistant
key in the macOS Keychain. The directory is owner-only (0700), and the file is
owner-only (0600). Website, username and label remain readable so listing and
removing logins work when the key cannot be read. Plaintext passwords exist in
host memory when generated, saved, filled or revealed, and in the principal’s
browser during a requested reveal. Agents receive only opaque handles and
outcomes. Where a page shows a saved login's username as a whole name, the
browser agent reads whose login it is in its place. The host reads a site's
saved logins when the agent arrives there, so a login saved during the visit,
or a read that fails, leaves names as the page wrote them until the next read.

Any process running as the same macOS user can read the key through
`/usr/bin/security`. Encryption protects a copied store file; it does not protect
passwords from another process running as that user. NanoClaw provides no backup
or export of logins and stores no one-time codes. Email-code sign-in is unchanged.
Updates and rollbacks preserve saved logins, account ownership and unsettled
attempts together in the store file. Releases that predate the built-in store
cannot read it.

The assistant saves generated passwords before submitting a signup or password
change. An account belongs to the assistant when its username is any spelling of
its web alias, or a non-email username from a completed signup on that site. Who
added or edited the login does not decide ownership. Other logins belong to the
principal. The assistant changes only its own accounts' passwords; the principal
changes their own password on the site, then updates the saved login. Sign-in
email, phone, two-factor and payment-method changes remain refused.

A confirmed change replaces the saved password and erases the old password from
the store's contents. Filesystem remnants in freed blocks are not erased. An
unsettled attempt keeps its generated password until confirmed, rejected or
released. Releasing it discards that password and preserves the previous saved
login; if the site took it, the assistant can reset it through its own email.
The persistent browser profile keeps every sign-in, including the principal's
accounts.

Main sends the principal their private `https://<assistant-host>/logins` link
when a login is missing or they ask. Cloudflare Access admits the principal and
invited artifact readers; the host permits `/logins` only for the principal's
currently confirmed addresses. They can add or remove logins and edit the
account label, website, username or saved password for either account owner.
Logins are grouped by website and can be searched by site, label or username.
On a login’s details page, Show password fetches only its saved password after
an explicit click, using the current principal Access session. Hide clears it
from the page; it also hides after 30 seconds, when the tab is hidden, or on
navigation. This does not erase browser developer tools or network history.
Pending generated passwords are never revealed. The managed assistant browser
is blocked from every assistant’s saved-logins page and endpoints, even if it
has the principal’s cookies. Each login also has an edit form; a blank
replacement password keeps the current one. An older form cannot overwrite newer saved details. Editing this page changes the saved login, not
the account on the website. A saved change is ready for the next errand. Passwords
are entered on the page, never sent through chat.

An unsent password change gives way to a page edit or removal. Once its password
may have reached the site, the page answers `login_busy` until the attempt is
settled or released. When web setup is missing, main tells the principal to ask
their operator; when installed web is temporarily unavailable, to try again later.

The key is read fresh at each use and is never automatically replaced while any
saved or pending password remains. When it is missing, different or unavailable,
filling, generating, saving and revealing answer `vault_unavailable`: ask the operator.
Listing and removing logins, and settling or releasing attempts, still work.
`gws-ea status --details` reports the running host's login-store state:
`key_missing`, `key_mismatch` or `keychain_unavailable`, with an operator action.
It never reads the key from the CLI; a stopped assistant reports not checked.
Log in at the Mac and unlock its keychain, or have the principal remove unreadable
logins on the page. Once no saved or pending passwords remain, adding a login
can create a key. Removing an assistant deletes its Keychain key after stopping
the host; an unreachable key is reported as left behind without failing removal.

Saved-login sign-in follows the page's current controls, including JavaScript
forms and pages without a form element. The host fills only on the login's
site or another host of the same registrable domain, such as the site's own
sign-in subdomain: a username into an editable text, email or phone field, and a
password only into a field that is masked when written. A username alone stays
in its field, and browser presses the site's own Next; a password is filled,
submitted and cleared in one host step. While a host-filled password is on the
page, its submission, the page's non-GET requests and its navigations must stay
on that domain, or the host answers `origin_mismatch`; it also cancels native
GET submissions. Sign-in hosted on another registrable domain, such as an
identity provider's own, is refused. Sign-in does not depend on a catalog of
website login URLs or on form markup. The host keeps the values out of agent
observations; the intended site's JavaScript receives them.

For a code or magic link emailed to the assistant, the host fills the web alias,
browser presses the site's own send control, and the host then fills the code
from its site-bound mailbox wait and submits it, or opens the link; browser never
sees the code. A code the site sends the principal, by text, email or an
authenticator app, reaches browser in main's message, and browser types it as
ordinary text, into a masked field too; only a password-like value is refused
there. Push approvals and security keys need the principal. There is no automatic CAPTCHA solver.
Completing a challenge in another browser does not sign this browser in.

### Watching and taking control

For an eligible action such as reserving tickets, you can answer the approval
card in chat. The card and browser page share one decision. Answering either
closes both, even if the chat card takes time to update. The assistant shares
the browser link when you ask for access or need to act on the page.

An approval covers one attempt. If the page changes, check the new details
before approving again. After an upgrade, the assistant asks again if it
cannot tell which earlier approval is current. If an interrupted click or
keypress might have submitted a booking, the assistant pauses retries until
the outcome is verified. Check the receipt or account history before asking
it to try again.

Open the assistant’s **Browser** page or follow its authenticated `/browser/<id>`
link. **Needs you** includes decisions and paused sessions. **Live tabs** shows
open pages. **Pending** and **Watches** can contain work without a live page.
**History** groups inactive and finished errands without deleting them. A
stored address alone cannot restore a tab. In the assistant’s tools,
`takeover_available` means the web page can be opened. Check **Live tabs**
or the individual errand for a live connection.

Choose **Take control** on a live errand whenever you need to step in. The host
stops the agent’s input, checks sensitive fields and waits for this viewer to
display a fresh image before enabling page input. A website may pause Chrome
for a question. Only the device taking control can answer it. If the question
was already open, the host checks sensitive fields after the answer, before
showing the page. Reloading discards unsent answers. Other windows stay private while
you control the page. **Fit** keeps the full page viewport on screen. Zoom in
for small text and use Pan to move the enlarged image. The viewer shares the
errand’s Chrome tabs. It cannot operate the Mac desktop, a system file picker,
Apple Pay or a local passkey.

Use **Hand back** to let the assistant continue. If asked about a submission,
report any uncertainty so the assistant checks the outcome before retrying.
**I finished** ends the errand. If the connection drops, open the same errand
and choose **Resume control** before the hold expires. The default hold
deadline is two hours from the original grant. If Chrome loses the tab or the
host restarts, **Ask assistant to check** requests verification without
replaying the last action. The host retries an undelivered handback.

Older versions did not record reliable delivery receipts. If an errand handed
back before the update still says **Checking changes** or **Outcome unconfirmed**,
ask the assistant to verify the result. For a still-active session, main can send
that request with `manage_browser_errand` and `operation: message`. Check the
receipt or account history before attempting the action again. Updating the
host preserves uncertain results and does not resend old requests.

During ordinary agent actions, the browser gate recognizes
payment and card-saving requests by route. Fraud telemetry, bot checks and
3-D Secure verification can run on the same processor. A blocked payment,
order or booking submission (`pay_request`) or card save (`card_save_request`)
stops the agent’s action. The refusal alone says nothing about whether a
merchant charged the principal.

A free checkout can submit during the press and for up to one second afterward.
On sites without a reviewed integration, the host matches the request method,
destination and encoded form fields, including hidden cart IDs. A native form
can submit to its own page by default. Without a declared destination, only a
reviewed merchant integration can authorize a script to place an order.
Another action, a main-frame navigation or a handoff ends the permission.

If the host cannot verify a form or order submission, it stops before clicking
and leaves any matching watch’s booking available. A booking without a form
can still open a verification dialog and make ordinary requests when no active
region watch matches. That step cannot submit an order or spend a watch’s booking.

If a free press opens a dialog with a one-time code field within that second,
the assistant has up to 15 minutes to submit the code in that same dialog.
A receipt, a different button or a replacement dialog cannot use that permission.

Changing a field while consent is pending also blocks submissions to outside
services, except recognized telemetry and verification requests. Account
changes and posting as the principal remain restricted. A blocked request
does not grant the agent permission to retry. A challenge token on a payment
route grants no permission to pay.

### Browser diagnosis and release acceptance

`gws-ea status --id <full-id> --details` checks the selected managed
assistant's browser network isolation without starting Chrome. It reports
proxy and debugger isolation
separately on that assistant network's existing host-gateway route. A stopped
Chrome reports debugger `not_run` and can remain ready when proxy isolation
passes. Starting Chrome, missing or malformed running-listener metadata, changed
targets during the check, or an unobservable probe makes isolation `unknown` and
ready false; a reachable listener fails isolation. This named route check does
not repeat the multi-route/gateway audit or establish isolation from trusted host
processes or ordinary Docker bridge containers.

Host Playwright uses the live Chrome child it launched, with ownership-verified
CDP on an explicit nonzero `127.0.0.1` port. Host health may report that integer
port; debugger endpoint URLs and browser IDs stay private. Browser request
evidence distinguishes an observed website response,
a local rule refusal, a transport failure and a runtime failure; a completed
navigation onto an Access Denied page is still a challenge. Ordinary booking and
venue entry pages load without commitment stops; `purchase_control` in request
evidence records a held commitment control or refused submission request, and
`not_a_purchase` records whether a `purchase` call targeted preparation
(`preparing`) or a changed checkout (`changed`), without exporting page text or
element refs. A website denial is
not proof of its cause or a completed booking. Main reports the practical
limitation; operator evidence stays bounded and redacted.

Chrome starts on demand for an errand or a due watch check. When a browser
container stops, the host releases its pages after outstanding browser operations
settle. A checkout awaiting approval or an authorized commit keeps its page until
that work settles. If Link requests verification or approves a payment before
issuing its card, the host keeps the same payment request open for up to five
minutes. The principal receives any verification link and can cancel by reacting
👎 to the latest payment message in Google Chat or WhatsApp, or by choosing
**Cancel payment** on channels with buttons. Only Link can approve the payment.
A shorter Link deadline takes precedence. New verification
steps and retries never restart the timer. Once Link is ready, the host rechecks
the merchant, checkout control and payment form before proceeding automatically.
If Link requires a new spend request, the principal must approve it separately.
Other running browser containers retain their own pages.

After submitting a connector payment the host clears the credential, then checks
the same page for a fresh receipt for up to 8 seconds. If the merchant shows
payment processing, the window extends to 40 seconds within the operation budget.
The host never submits again while checking. Some ticket sellers report payment
success before collecting attendee details. The host can report that update
separately while keeping the order unconfirmed. Another purchase on that site
waits for a matching receipt, the merchant’s email or the principal’s answer.
Ordinary browsing remains available.

Watches keep their schedules in the database and open temporary pages for each
check; waiting for the next check keeps no browser process alive. Chrome closes
30 seconds after its last page and operation are released. A connected viewer
keeps its live tab available after the worker exits. Closing Chrome preserves the profile
and saved sign-ins. A disconnect interrupts affected operations; the next request
can launch Chrome again without replaying an interrupted action.

Host shutdown refuses new browser work and retires Chrome and its owned helper
processes before reporting success. Startup retires verified leftovers for this
assistant's private profile, refusing processes owned by another live host. Failed
cleanup reports an incomplete shutdown so a managed update still refuses an
unsafe cutover.

Recipe recording and site metadata are optional;
an unavailable recording cannot block ordinary actions or a later permitted
navigation. A successful watch region mark includes a fresh observation: use its
refs for the next action. After an error, observe again before acting.

Use the exact-commit managed update after deployment is authorized. Never
start a second NanoClaw install in this checkout. Before upgrading, finish or
pause browser work and record outstanding approvals and unresolved attempts.
Check the staged preview for the central migration
`module:gws-ea-browser:current-confirmation` and unchanged session schemas.
The updater takes a snapshot after it stops the old release. At startup the
host keeps the open confirmation or the sole confirmation for the current
mandate and control epoch. Ambiguous histories require fresh approval.

**Rollback across this migration restores a snapshot.** This can also happen
automatically if startup fails after migration. A website may have accepted
a booking even if restoring the snapshot removes its hold or makes an old
approval appear unused. Keep new bookings paused until host and browser
health checks pass. Prefer a forward fix if any inputs may have gone through.
After a restore, preserve the displaced state under `quarantine/<operation>/`
before another restore can replace it. Compare attempts since the snapshot
against site receipts and invalidate stale approvals before resuming. Never
retry a reservation on the strength of the restored ledger alone. An older
release also cannot safely save a recording when trace storage failed.
Fix that storage failure forward.

Real OpenTable, Resy and Tock results, sign-in and confirmed-result checks, active
operator focus/Spaces, cross-install isolation and the elapsed watch soak remain
separate release acceptance evidence; anonymous public entry-page checks establish
only entry-page load compatibility, not live booking completion. Follow
[`scripts/browser-live-check/README.md`](../scripts/browser-live-check/README.md)
on the authorized deployed release. Fixture passes and a locked-desktop sample
do not establish those claims.

## Automation and streams

```sh
gws-ea schema --json
gws-ea schema update --json
gws-ea status --id 01234567-89ab-4def-8123-456789abcdef --json
gws-ea update --id 01234567-89ab-4def-8123-456789abcdef --json --no-input
# Review the returned preview before supplying the defined confirmation:
gws-ea update --id 01234567-89ab-4def-8123-456789abcdef --json --no-input --yes
```

Managed `--json` invocations emit one result document on stdout. It contains
`schema_version: 1`, `command`, `outcome`, `changed`, `data`, `error`,
`next_actions`, and `diagnostics`. `changed` is true for confirmed domain
effects, false for confirmed absence of effects, and null for uncertainty;
creating a log alone is not a domain change. A pause can retain preparation.
Treat `next_actions` as domain-specific continuation, not blanket replay advice.
Read `data.assistants` for `list` and `data.probes` for `status`.
The schema publishes argument and option types, repeatability, modes, effects,
and exact result shapes. Help is human-only; combining `--help` with `--json`
returns one usage-error document directing automation to `schema`.

Results and requested previews go to stdout. Progress, prompts, diagnostics, and
cleanup notices go to stderr. Redirected progress uses plain transitions; no
pager is launched. `--quiet` suppresses progress while preserving results,
previews, errors, and cleanup diagnostics. Non-TTY output and a nonempty
`NO_COLOR` suppress color decoration. `--json`, `--no-input`, and unattended
invocations do not prompt, read keys, launch a browser, or offer diagnosis.
`--yes` supplies only a command's defined confirmation; it never supplies OAuth
consent or every future human decision.

| Exit         | Meaning                                     |
| ------------ | ------------------------------------------- |
| 0            | Completed, observed, or declined/cancelled  |
| 1            | Operational failure                         |
| 2            | Invalid invocation                          |
| 10           | Human prerequisite or confirmation required |
| 75           | Busy operation                              |
| 128 + signal | Interrupted                                 |

`logs` and `ncl` keep native output and exits. Child arguments after `--` are
unchanged; put child JSON flags there, as in
`gws-ea ncl --id <full-id> -- groups list --json`. Outer no-input flags do not
change the delegated command's interactive behavior.

## Shell completion

`gws-ea completion bash`, `zsh`, or `fish` prints a shell script for the user to
source through their preferred shell configuration. Generation does not install
or execute it. Completion includes nested help/schema paths, scoped options,
local capability names, enum values, and file arguments with spaces. It stops at
`--`; it does not query the registry for ID suggestions.
