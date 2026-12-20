# NanoClaw GWS-EA

An opinionated Google Workspace executive assistant built on [NanoClaw](https://github.com/nanocoai/nanoclaw) v2.

Each assistant runs as its own isolated install with a dedicated Google Workspace account, release checkout, background service, Docker containers, OneCLI credential gateway, and databases. You manage all assistants on a machine through the `gws-ea` CLI.

## What it does

- **Google Workspace.** Uses its own account for Google Chat, Gmail (third-party mail runs in a separate `external-email` agent), Calendar, Drive, Docs, Sheets, Slides, and Forms.
- **Planning and follow-through.** Tracks the principal's profile, contacts, preferences, and local timezones. Refreshes a coming-days calendar view, runs a daily evening close, and tracks open follow-ups.
- **Built-in browser.** Runs web tasks in a dedicated Chrome instance via host Playwright and a public-only proxy. Handles saved logins, site consent, page-change watches, live security-check handoffs, and principal-approved purchases through merchant-saved cards or host-sealed Stripe Link checkouts capped to the declared charge.
- **Web pages and connected apps.** With the `web` connector, each assistant serves a Cloudflare Access-protected site (`<name>.<zone>`) with a home page (`/`), HTML artifacts (`/artifacts`), saved logins (`/logins`), live browser handoffs (`/browser`), and connected apps (`/connections`). Principals connect custom remote MCP servers or reviewed catalog apps (Chowdeck, Notion, Granola, Todoist, plus operator-installed Link and Shop) with per-tool approval cards.
- **WhatsApp and voice notes.** Connects WhatsApp per assistant (`gws-ea whatsapp link`) and supports local voice-note transcription through the `voice` connector.
- **Credential boundaries.** Agent containers run Linux and never read raw API keys, OAuth tokens, or website passwords. Model and Google credentials stay in OneCLI, saved logins and OAuth app tokens are encrypted on the host under per-assistant macOS Keychain keys, and Link runs on the host with an owner-only auth file outside container mounts.

## Quick start

### Prerequisites

- **OS:** macOS for Keychain-encrypted logins and connected apps plus Chrome at `/Applications/Google Chrome.app`; base assistant services also run on Linux.
- **Runtime:** Node.js 24+, pnpm 10+, and [Docker Desktop](https://docker.com/products/docker-desktop) or Docker Engine.
- **Google accounts:** an operator Google Cloud account (`gcloud`) and a dedicated Google Workspace account for each assistant.
- **Model provider:** Anthropic (default) or another installed NanoClaw provider, stored in OneCLI.

### Install and create an assistant

```bash
git clone https://github.com/taslim/nanoclaw-gws-ea.git
cd nanoclaw-gws-ea
bash gws-ea.sh
gws-ea create
```

`bash gws-ea.sh` installs Node.js, pnpm, and dependencies through NanoClaw's bootstrap and links `gws-ea` into `~/.local/bin`. `gws-ea create` provisions an assistant on the `prod` track from this checkout's committed release.

> **Do not run NanoClaw directly inside this checkout.** Commands like `nanoclaw.sh`, `pnpm run dev`, `./container/build.sh`, and `/update-nanoclaw` create a separate install in the tool checkout, which `gws-ea` removes on its next `create`, `update`, or `cleanup`.

## Day-to-day operations

### Updating and rollback

```bash
git pull
bash gws-ea.sh
gws-ea update --all
```

Each update stages the new release beside the running assistant, dry-runs central database migrations against a copy of live state, and previews changes before cutover. Roll back any assistant with `gws-ea rollback --id <instance_id>`.

### Lifecycle commands

Use `gws-ea list` and `gws-ea status` to inspect assistants, `gws-ea start`, `stop`, and `restart` to control them (`stop` keeps an assistant off until `start`), `gws-ea alias` to configure an assistant's web email alias, and `gws-ea remove` to tear one down.

### Alerts and diagnosis

`gws-ea alerts set --id <instance_id>` names your own assistant, which then tells you in a Google Chat space of its own when any assistant on the machine runs into trouble. `gws-ea logs` shows what an assistant did and what went wrong without anything anyone wrote; reading another principal's conversation takes their agreement, which `gws-ea logs share` asks for. See the [operator guide](docs/gws-ea-cli.md#alerts).

### Optional connectors

Install, inspect, verify, or uninstall host connectors with `gws-ea connectors <install|show|check|uninstall> <name>`:

| Connector | Purpose                                                                           |
| --------- | --------------------------------------------------------------------------------- |
| `voice`   | Local voice-note transcription (shared host models and binaries)                  |
| `web`     | Per-assistant Cloudflare Tunnel and Access hostname for the assistant's web pages |
| `link`    | Pinned host-run `@stripe/link-cli` for Link connected app and browser checkouts   |
| `shop`    | Operator Shopify OAuth client for the Shop connected app                          |

## Release tracks

Track-to-branch mapping lives in [`src/gws-ea/release-tracks.json`](src/gws-ea/release-tracks.json):

| Track     | Branch    | Purpose                                                                                               |
| --------- | --------- | ----------------------------------------------------------------------------------------------------- |
| `prod`    | `main`    | Promoted releases for operators; the default for `gws-ea create`                                      |
| `dogfood` | `dogfood` | Integration branch where PRs and upstream NanoClaw syncs land first (`gws-ea create --track dogfood`) |

Pass `--source-remote <url>` to deploy from another repository or fork.

## Documentation

- [docs/gws-ea-cli.md](docs/gws-ea-cli.md) — full `gws-ea` CLI, connector, browser, and automation guide
- [docs/gws-ea-artifacts.md](docs/gws-ea-artifacts.md) — HTML artifacts lifecycle and sharing
- [docs/gws-ea-voice.md](docs/gws-ea-voice.md) — `voice` connector setup
- [docs/gws-ea-whatsapp.md](docs/gws-ea-whatsapp.md) — WhatsApp channel setup
- [CLAUDE.md](CLAUDE.md) — architecture, invariants, and maintainer release workflow
- [docs/architecture.md](docs/architecture.md) — underlying NanoClaw v2 architecture

## Legacy branches

Earlier generations stay read-only on [`v2-legacy`](https://github.com/taslim/nanoclaw-gws-ea/tree/v2-legacy) (pre-rebuild v2) and [`v1`](https://github.com/taslim/nanoclaw-gws-ea/tree/v1).

## License

MIT. Built on [NanoClaw](https://github.com/nanocoai/nanoclaw).
