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
and services. The catalog contains `voice`, `web`, `link`, `shop` and `github`.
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
Link program; shop records the operator's Shopify client; github records an
optional operator GitHub OAuth app. Access remains a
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
[catalog apps](#catalog-apps-link-and-shop) for `link`, `shop` and `github`. The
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

A sign-in lasts seven days on each assistant's address. `gws-ea update` applies
that length to an existing Access app in place. The host still checks every
request against its current readers, so someone removed loses access at once.
Removing any reader also ends every current sign-in on that assistant.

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

Uninstalling Link or Shop first stops new connections, then asks every running
assistant to disconnect its apps of that kind; main gets a note that the
operator turned the app off, and the app stays on the page as Not connected.
Stopped assistants disconnect when they next start. The installed Link versions
or the stored Shop secret are removed only once every running assistant confirms;
until then the result is pending, and rerunning uninstall continues.

```sh
gws-ea connectors install github --client-id CLIENT_ID \
  --client-secret-file ~/.config/gws-ea/github-client-secret
gws-ea connectors show github --id <instance_id>
gws-ea connectors check github
gws-ea connectors uninstall github
```

GitHub is available in every assistant's catalog immediately with a pasted
personal access token (classic PAT with `repo` and `project` scopes, plus
`read:org` for teams, for a bot account or user-owned Projects). Installing the
optional GitHub connector adds browser OAuth sign-in using a confidential GitHub
App / OAuth app registered by the operator; `--client-secret-file` is required
and must be an owner-only file under the operator config root. Install and
`show github` list each assistant's callback URL,
`https://<assistant hostname>/connections/callback/api.githubcopilot.com`: add
each one to the GitHub app (GitHub allows at most 10 callback URLs per app, so
deployments with more than 10 distinct assistant hostnames cannot all share one
app and can use pasted PAT connections or separate apps instead). Disconnecting a non-expiring GitHub token removes it
locally (revoke it in GitHub settings if you also want to invalidate the token
upstream). Uninstalling `github` cancels pending operator OAuth sign-ins and
disconnects operator-OAuth GitHub apps while leaving personal-access-token
connections intact.

## Find and inspect an assistant

```sh
gws-ea list
gws-ea status --id 01234567-89ab-4def-8123-456789abcdef
gws-ea status --id 01234567-89ab-4def-8123-456789abcdef --details
gws-ea logs --id 01234567-89ab-4def-8123-456789abcdef --errors
gws-ea lessons --id 01234567-89ab-4def-8123-456789abcdef
```

`lessons` shows the craft the assistant thinks every assistant should have. Saving one
changes nothing by itself: read the queue now and then, put what holds for everyone
into guidance, a skill or the host, and record what became of each:

```sh
gws-ea ncl --id 01234567-89ab-4def-8123-456789abcdef -- lessons settle --ids lesson-a,lesson-b --status folded
```

`accepted` is agreed but not yet in the product, `folded` is in it, and `declined` is not
a rule for every assistant.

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

## Alerts

When an assistant runs into trouble, its operator hears about it in Google Chat
instead of waiting for someone to report it. One assistant on the machine, your
own, carries the alerts for all of them.

```sh
gws-ea alerts set --id 01234567-89ab-4def-8123-456789abcdef
gws-ea alerts
gws-ea alerts off
```

`create` asks “Is this your own assistant?” until one is chosen; the question can
be skipped, and an unattended create answers yes with `--operator-email`. On an
existing install use `alerts set`. Either way the chosen assistant creates a space
named for alerts with you in it. Accept the invitation and turn on notifications
for the space: a new problem mentions you, and Chat decides whether your phone
shows it. The assistant neither reads nor answers there. Choosing another
assistant creates a new space under it and leaves the old one for you to delete.

A scheduled job checks every assistant every five minutes, outside all of them, so
it also reports an assistant that has stopped. It posts one message when something
was lost, or is still broken a minute after the check found it:

- an assistant's service, host, Google sign-in, inbox or replies stop working;
- its credential gateway is down, so it cannot start work; the warnings and
  retries this causes are not listed besides;
- the host keeps failing at work it tries again by itself, such as starting a
  session or reading its messages;
- the host logs an error, which means it gave something up;
- the same warning keeps coming back, or the host keeps crashing;
- one tool keeps answering with the same refusal;
- an agent says it emailed someone and the host has no record of the email.

A continuing problem is announced once, again only if it becomes much worse, and
once more, under “✅ Fixed” and without a mention, when it is over. Under “❌ New” and
“❌ Much worse” each problem names the command that repairs it or shows more. An assistant turned off with `gws-ea stop` is not reported, nor is one being
updated; one that a failed update left stopped is. `gws-ea alerts` and `gws-ea status` list what is still open and warn when
the checks themselves have stopped.

When a check finds something newly broken, it waits a minute and looks again, and
announces only what is still broken. So a gateway that drops and recovers, as when
Docker restarts, is not announced unless it keeps happening. An error is announced
by the check that reads it: what the host gave up on does not come back.
`gws-ea status --details` names the work a host is trying again right now.

Alerts cannot reach you while the machine is offline, asleep or logging out, which
a macOS update can draw out, or while the chosen assistant's own Google sign-in is
broken. `gws-ea status` shows whether the checks and the sign-in work.

If you roll the chosen assistant back to a release from before alerts, it takes the
alerts space for an ordinary chat and may answer there, even after you update it
again. Once it is updated, run `alerts off`, then `alerts set`, to move alerts to a
new space, and delete the old one.

The job runs from the checkout that last ran a `gws-ea` command which changed an
assistant or the alerts. It starts by itself at login and stops with `alerts off`,
or when the chosen assistant is removed.

## Diagnose an assistant

```sh
gws-ea logs --id 01234567-89ab-4def-8123-456789abcdef --errors --since 2d
gws-ea logs --id 01234567-89ab-4def-8123-456789abcdef --session sess-1766000000000-ab12cd
```

`gws-ea logs` shows what the assistant did and what went wrong without anything
anyone wrote. Each assistant's host keeps this record for 30 days: the fixed text
of its own warnings and errors, error codes and classes, where in the code they
came from, which tool an agent used, how it was answered and how long it took, the
release, and a session reference. Every word in it has to exist in the
release's own source; anything else, such as an error message from a website, is
written as `unlisted` with its place in the code. Names, addresses, subjects,
message text and tool inputs are never recorded.

`--session` follows one conversation, with its agent's tool calls in order.
OpenCode and Cursor agents record no tool calls of their own, only what the host
answered; the view says when a session has no tool log. An assistant on a release from before this record says to update it.

### Read what people wrote

Usually the content-free log is enough. When it is not, `--raw` opens the host's own
log, and `--raw --session` prints one conversation, from the last day or from
`--since`:

```sh
gws-ea logs --id 01234567-89ab-4def-8123-456789abcdef --raw --session sess-1766000000000-ab12cd --since 2026-12-18T09:00
```

Both can hold what people wrote. `gws-ea` does not stop you: whoever runs the
machine can open these files anyway. Before you use either on an assistant that is
not your own, ask its principal, and prefer `--session`, which shows only the
conversation they agreed to. It prints the messages, what the agent asked the host
to do with its inputs, and its tool calls. It leaves out tool results, context
copied from elsewhere and the agent's transcript, which hold things from other
conversations, and saves no copy.

A coding agent diagnosing from this repository starts with the content-free log. It
may go on to the raw logs of the assistant you chose as your own, and opens another
person's only when you explicitly ask.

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
follow-ups. Rollback keeps post-update data unless changed schemas or an explicit
`--snapshot` require restoration; the preview describes what is discarded and
what is retained. Repeat `remove` to continue its teardown journal. External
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
accounts and sites that keep a sign-in only until the browser closes. Chrome
stops when idle and starts again without its old tabs. Removing a saved login
does not sign the browser out of that site.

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
GET submissions. WebSockets to other domains stay offline from the fill until two
seconds after the page's next document. What a cross-site frame has queued on one
can still leave as that frame unloads, because Chrome drops the frame's limit then.
The limits end only once the host has seen the
page's fields clear of the value. If it cannot confirm that, it closes the page, and
quits Chrome when the page does not close; the next errand starts it again with
its sign-ins. When a site answers the sign-in with a puzzle and you take control,
the host puts the password back in its field, under the same limits, until the
site's next document or your handback. Sign-in hosted on another registrable domain, such as an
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

The assistant asks before every purchase and before a booking or other
commitment on your own account. The card in chat shows a picture of the page,
and a purchase card also shows the charge. The card and browser page share one
decision. Answering either closes both, even if the chat card takes time to
update. The assistant shares the browser link when you ask for access or need to
act on the page.

Once you approve, the host presses the button itself and tells the assistant what
happened. An approval covers one press of that button. A running clock or a
changing advert doesn’t affect it. If the button, the page or the total changes,
nothing is pressed and the assistant asks again. If the site asks its own “are you
sure” question, the card quotes it. After an upgrade, the assistant asks again if it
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
for small text and use Pan to move the enlarged image. On a phone, press and hold,
then drag, to move something on the page, such as a puzzle’s slider; a quick drag
scrolls. The viewer shares the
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

A purchase uses what the site already holds, such as a saved card, or a card from
the connected payment app. The host reads the total again just before it presses.
If it has gone up, nothing is charged and the assistant asks at the new price.
A new card goes only into the checkout’s own card form. If that form belongs to a
company the host doesn’t recognize, the approval card names it, and the host stops
if the form later belongs to another.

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
venue entry pages load without commitment stops. A website denial is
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

A successful watch region mark includes a fresh observation: use its
refs for the next action. After an error, observe again before acting.

Use the exact-commit managed update after deployment is authorized. Never
start a second NanoClaw install in this checkout. Before upgrading, finish or
pause browser work and record outstanding approvals and unresolved attempts.
Check the staged preview for the central migrations
`module:gws-ea-browser:current-confirmation` and
`module:gws-ea-browser:on-file-payment`, and unchanged session schemas.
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
retry a reservation on the strength of the restored ledger alone.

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

`logs --raw` and `ncl` keep native output and exits, and `logs --follow` streams
text; other `logs` output has a `--json` result with UTC times. Child arguments after `--` are
unchanged; put child JSON flags there, as in
`gws-ea ncl --id <full-id> -- groups list --json`. Outer no-input flags do not
change the delegated command's interactive behavior.

## Shell completion

`gws-ea completion bash`, `zsh`, or `fish` prints a shell script for the user to
source through their preferred shell configuration. Generation does not install
or execute it. Completion includes nested help/schema paths, scoped options,
local capability names, enum values, and file arguments with spaces. It stops at
`--`; it does not query the registry for ID suggestions.
