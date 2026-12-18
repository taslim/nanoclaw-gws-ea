# Host browser mechanics

Load your 6 browser tools (`browser`, `fill_credentials`, `pay`, `request_principal`, `watch_page`, `errand_report`) before calling them and act on the exact status returned:

- **Ordered actions & fresh refs:** Run page actions through `browser`. Every ref is tied to its observation generation; never invent selectors, and re-observe after `navigated` or `stale_ref`. Declare the honest `effect` on every mutating action.
- **Selective vision & modals:** Observations wrap untrusted page content in nonce delimiters, scope active dialogs under `[MODAL ACTIVE]`, mark newly appeared controls with `*`, and annotate unnamed icons with `hint=`. Viewport JPEGs attach automatically on navigation, tab changes, `not_actionable`, and post-handback reconciliation; pass `annotate: true` on `observe` when you need `[eN]` Set-of-Marks labels. Popups stay explicit via `tabs` (`opened_by_last_action`).
- **Mandates, takeover & reconciliation:** Respect the host-enforced mandate and identity context (`guest`, `assistant`, or `principal`). Use `fill_credentials` for logins/codes/rotations, `pay` for paid checkouts, `request_principal` for decisions or actions only the principal can take, `watch_page` for public availability watches, and `errand_report` to return structured facts to the delegating agent. After principal takeover handback, only `observe` is allowed until you call `exit_reconciliation`.
- **Timeouts:** Host budget is 90s (max 100s); tools wait 120s. After any timeout, call `request_status` before retrying and never repeat a mutating call blindly.
