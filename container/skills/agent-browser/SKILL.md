---
name: agent-browser
description: Read-only browsing of public JS-rendered pages (menus, hours, articles, screenshots) when WebFetch falls short. Never use for sign-ins, carts, forms, bookings, or checkout; use start_browser_errand.
allowed-tools: Bash(agent-browser:*)
---

# Read-Only Public Browsing with agent-browser

## Scope — read-only only

Use `agent-browser` **only** to read public pages that require client-side rendering (articles, menus, hours, public tracking or status pages, screenshots).

**Never use `agent-browser` for interactive flows** — including sign-ins, clicking size/option buttons, adding items to a cart, filling forms, booking, or checkout. Delegate all interactive tasks with `start_browser_errand`, which runs on the host's Playwright browser with proper scroll/actionability checks, saved logins, and approval controls.

## Quick start

```bash
agent-browser open <url>        # Navigate to public page
agent-browser wait --load networkidle
agent-browser snapshot          # Read rendered page text / structure
agent-browser close             # Close browser
```

## Core workflow

1. Navigate: `agent-browser open <url>`
2. Wait for client-side content if needed: `agent-browser wait --load networkidle`
3. Read: `agent-browser snapshot` (or `get text`, `get attr`, `screenshot`)
4. Always close when done: `agent-browser close`

## Commands

### Navigation

```bash
agent-browser open <url>      # Navigate to URL
agent-browser back            # Go back
agent-browser forward         # Go forward
agent-browser reload          # Reload page
agent-browser scroll down 500 # Scroll down to load/view content
agent-browser scroll up 500   # Scroll up
agent-browser close           # Close browser
```

### Snapshot (page reading)

```bash
agent-browser snapshot            # Full accessibility tree
agent-browser snapshot -c         # Compact output
agent-browser snapshot -d 3       # Limit depth to 3
agent-browser snapshot -s "#main" # Scope to CSS selector
```

### Get information

```bash
agent-browser get text @e1        # Get element text
agent-browser get html @e1        # Get innerHTML
agent-browser get attr @e1 href   # Get attribute
agent-browser get title           # Get page title
agent-browser get url             # Get current URL
agent-browser get count ".item"   # Count matching elements
```

### Screenshots & PDF

```bash
agent-browser screenshot          # Save to temp directory
agent-browser screenshot path.png # Save to specific path
agent-browser screenshot --full   # Full page
agent-browser pdf output.pdf      # Save as PDF
```

### Wait

```bash
agent-browser wait @e1                     # Wait for element
agent-browser wait 2000                    # Wait milliseconds
agent-browser wait --text "Menu"           # Wait for text
agent-browser wait --load networkidle      # Wait for network idle
```

### Waiting for a custom condition — ALWAYS bound it

Prefer the built-in `wait` subcommands above. Only fall back to `eval`-polling
when you must wait on a custom JS condition (e.g. a loading spinner disappearing).

**Never write an unbounded wait loop.** A bare `until … do sleep; done` that
polls a page condition will loop _forever_ if the condition never becomes true
(page failed to load, selector changed, network stalled). That does not just
fail the command — it wedges the entire agent turn: the runner keeps the model
stream open, later messages get silently swallowed, and the container can hang
for hours without the host's stuck-detection firing.

Always cap the wait with BOTH a wall-clock `timeout` and a max-attempts counter,
and always exit the loop (never leave a `sleep` loop as the last thing running):

```bash
# Bounded wait: succeeds when the condition is met, gives up after ~90s.
timeout 90 bash -c '
  for i in $(seq 1 30); do
    if agent-browser eval "document.querySelector(\".loading\") === null" 2>/dev/null | grep -q true; then
      echo READY; exit 0
    fi
    sleep 3
  done
  echo TIMEOUT; exit 1
'
# Check the exit status / output: on TIMEOUT, snapshot the page and decide —
# do NOT re-enter another unbounded wait.
```

If the wait times out, treat it as a real failure: take a `snapshot` or
`screenshot` to see the actual page state, report what you found, and move on.
Retrying the same unbounded wait is what causes the hang.

### Read-only JavaScript

```bash
agent-browser eval "document.title"   # Inspect read-only DOM/page state
```

## Example: Data extraction

```bash
agent-browser open https://example.com/menu
agent-browser wait --load networkidle
agent-browser snapshot
agent-browser get text @e1  # Get heading or price text
agent-browser get attr @e2 href  # Get link URL
agent-browser screenshot menu.png
agent-browser close
```
