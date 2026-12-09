# opencode-usage

A clickable remaining-quota bar and `/limits` dashboard for the OpenCode TUI.
OpenCode Go, CLIProxyAPI and OpenAI project spend are independent, optional sources; **all are disabled by default**.
No inference requests, credential changes or account mutations are sent; the only write is a reset credit you explicitly confirm in the dashboard.

## Local installation

The source is available on [GitHub](https://github.com/mxl/opencode-usage). The package is not published to npm yet. Clone it locally; no wrapper command or special OpenCode invocation is required.

```sh
git clone https://github.com/mxl/opencode-usage.git
```

Add the **absolute package directory** to the `plugins` array in OpenCode's global `~/.config/opencode/cli.json` (or `$XDG_CONFIG_HOME/opencode/cli.json`), merging with your existing settings:

```json
{
  "$schema": "https://opencode.ai/v2/cli.json",
  "plugins": ["/absolute/path/to/opencode-usage"]
}
```

The package exposes `./tui` and uses the plain default `{ id, setup }` plugin interface compatible with OpenCode 2.2.7 and 2.3.0. Solid and OpenTUI are provided by OpenCode; no build, dependency installation or bundling is required. OpenCode reloads `cli.json` plugin changes automatically. Reload the plugin (for example with `/reload`) after changing opencode-usage configuration, which is loaded during setup. Remove the local package entry to uninstall. Do not also load the old limits plugin: both register `/limits`.

## Configuration

Create `~/.config/opencode-usage/config.json`, or `$XDG_CONFIG_HOME/opencode-usage/config.json` when `XDG_CONFIG_HOME` is set. Missing configuration disables all sources without reading secrets or making requests. Invalid/unreadable configuration disables all sources and shows a sanitized setup error in `/limits`.

Start with [config.example.json](config.example.json). Enable only the sources you use:

```json
{
  "refreshMs": 60000,
  "cacheMs": 30000,
  "timeoutMs": 8000,
  "opencodeGo": { "enabled": true },
  "cliproxyapi": { "enabled": true, "baseUrl": "http://127.0.0.1:4003" }
}
```

Supply credentials in the environment inherited by your normal OpenCode process:

```sh
export OPENCODE_GO_API_KEY='your-go-api-key'
export CLIPROXY_MANAGEMENT_PASSWORD='your-management-password'
```

Alternatively configure explicit secret files containing only their raw credential (surrounding whitespace is trimmed):

```json
{
  "opencodeGo": {
    "enabled": true,
    "apiKeyFile": "~/.config/opencode-usage/secrets/go-key"
  },
  "cliproxyapi": {
    "enabled": true,
    "baseUrl": "http://127.0.0.1:4003",
    "managementPasswordFile": "~/.config/opencode-usage/secrets/cpa-password"
  }
}
```

Use restrictive permissions, for example `chmod 600` on secret files. Explicit files follow symlinks; file ownership, permissions and symlink targets are the operator's responsibility. Nonempty environment credentials take precedence over files. Empty/whitespace environment values fall back to the explicitly configured file. Only absolute paths or `~/` paths are accepted; `~` expansion uses the current user's home. There is **no implicit secret-file search, .env loading, shell expansion, or credential discovery**. Files are never read for disabled sources. Keep credentials out of version control.

`refreshMs` defaults to 60000 (integer, 1000–86400000); `cacheMs` defaults to 30000 (integer, 0–86400000, 0 disables sharing); `timeoutMs` defaults to 8000 (integer, 1–300000), applied per HTTP request. At most four account reads run concurrently. Repeated refreshes coalesce. Configuration is loaded at startup; credentials are read on refresh. Use HTTPS for remote CLIProxyAPI servers; plain HTTP is allowed only for localhost, 127.0.0.1 or ::1. URLs cannot embed credentials, queries or fragments. Authenticated requests reject redirects.

### Sharing one read across OpenCode processes

Every OpenCode process that loads the plugin would otherwise poll on its own timer, so a laptop with dozens of running sessions multiplies the quota requests. With `cacheMs` above zero, successful Go and CLIProxyAPI reads are written to `limits.json` next to `config.json`, and every other process reuses that snapshot until it is older than `cacheMs`. A cold start elects one process through a short-lived `limits.json.lock` (stale after 15 seconds) while the others wait up to 10 seconds for its result, and stop waiting as soon as the lock is released without a snapshot. Each process also delays its first read by a random point inside `refreshMs`, so processes started together do not wake together. Failures are never written, so they are retried on the next refresh instead of being spread.

The snapshot holds only what the dashboard displays — percentages, resets, account labels and statuses — with mode `0600`, is written atomically, and is replaced on each successful read. It may lag the true quota by up to `cacheMs`, which is why the default (30 seconds) stays well inside one refresh. Set `"cacheMs": 0` to keep every process independent; delete `limits.json` to force a shared refresh.

### OpenAI project spend (optional)

Run a separate read-only project-cost broker and configure its **full endpoint**. The broker must hold the OpenAI Admin API key and expose a distinct, read-only bearer token; never supply the Admin key to this plugin. For example, to enable only this source:

```json
{
  "openaiProjectCosts": {
    "enabled": true,
    "endpoint": "http://127.0.0.1:4097/v1/openai/project-costs",
    "tokenFile": "~/.config/opencode-usage/secrets/project-costs-token"
  }
}
```

Alternatively set `OPENAI_PROJECT_COSTS_TOKEN` in OpenCode's environment; it takes precedence over `tokenFile`. Use restrictive file permissions as above. The endpoint must use HTTPS, or HTTP on localhost, 127.0.0.1 or ::1; embedded credentials, queries, fragments and redirects are rejected. The broker must return JSON `{ "amount": 12.34, "currency": "USD", "periodStart": "2026-11-01T00:00:00Z", "periodEnd": "2026-11-19T12:00:00Z", "observedAt": "2026-11-19T12:00:00Z" }`, with UTC timestamps, the current UTC month start, an exclusive cutoff after the start, and an observation at or after the cutoff. The cutoff may be up to five minutes ahead of the local clock to allow for clock skew. This source is disabled by default; setting it up does not activate a broker or modify OpenAI/LiteLLM configuration.

Project spend appears only in `/limits`, not the compact quota bar. It includes direct OpenAI API charges for the broker's configured project, including usage through LiteLLM; it is not a remaining balance, LiteLLM estimate, or Codex quota. It is fetched only on dashboard open and manual refresh, not on the quota auto-refresh timer. Billing data may lag. On failure, the last successful same-month amount remains in TUI memory with its original fetched timestamp and a stale marker; otherwise it is unavailable. Nothing is persisted.

## Reading the display

The bar occupies its own row below OpenCode's status on home and session screens. Click it or run `/limits` for the full dashboard. `Esc` returns to the prior page/session; `R` refreshes.

- When space permits, compact values occupy **5h:W:M** positions: `GO 80:40:-` means 80% five-hour, 40% weekly, no monthly window reported. In narrower bars every account instead shows its shortest reported interval, e.g. `GO 80  AA 63`; groups wrap if needed. Longer-window restrictions can be hidden in this view—open the dashboard to see all windows.
- An exhausted window (0% remaining) shows how long until it resets instead of the zero: up to two units, e.g. `GO 100:87:10d19h` — days and hours, hours and minutes, or minutes. The countdown is red like the zero it replaces. A reset already due or not reported keeps the observed `0`.
- A hit limit holds the account until it resets, so shorter intervals are omitted while a longer one is exhausted, and the surviving windows are labeled instead of padded with gaps: with the monthly limit spent, `GO M:10d19h`; with the weekly one, `WE W:3d M:55`. Longer intervals still show. The dashboard states which limit holds the account.
- Account labels are the first two characters before `@`, uppercased, or `?` if empty. Labels can repeat, including `GO`; the dashboard shows full account identities.
- `-` means absent/not reported or omitted while a longer limit holds the account; `?` means unknown or unavailable. An enabled source failure is shown without hiding other sources.
- Each numeric value is independently colored: below 10% red, below 30% yellow, otherwise the theme's normal text color. Account labels remain neutral. No `!` restriction markers are appended.
- `~` marks captured-header fallback quota, which may be stale. The dashboard shows its observation time when available and reports live-read failures. Quota blocks appear in account status; rate-limited windows, relevant cooldowns and resets appear alongside the remaining quota.
- Banked manual reset credits appear under an account as `Resets: 3 available · 0 usable now` — the first number is what the account has accumulated, the second how many can be spent right now. The line is omitted when nothing is banked. Credits come from the live Codex usage response only, so captured-header accounts and Claude accounts do not show them.
- When an account has a banked reset, `/limits` adds a `Resets…` button. It opens a list of the individual credits that Codex reports — title and expiry — one clickable row each, and nothing is read until the button is pressed. A click spends exactly the credit shown in that row and then forces a fresh quota read; the button ignores further clicks while a spend is in flight. Spending is permanent, so a confirmation dialog has to be accepted first. Refusals (`nothingToReset`, `noCredit`, `alreadyRedeemed`) are reported on the panel and leave the list intact. The plugin never spends a reset on startup, refresh, or on its own.
- The bar lists only accounts CLIProxyAPI can currently route to. Disabled accounts are dashboard-only, marked `[disabled]` there. When every account is disabled the bar instead shows the time until the nearest quota reset, e.g. `CPA 1h11m`; `CPA off` appears only when no reset is known. The dashboard still reads and lists their limits.
- CLIProxyAPI accounts from the enabled providers share the list: Codex accounts and, when `providers.claude` is on, Anthropic (Claude) ones. Claude rows carry a `Claude` tag and report the shared 5h and weekly windows; the dashboard wording for an unspent-but-limited account names the provider that reported it.
- A reset marked `due` is not proof quota replenished; no inference is sent to test it.
- Disabled sources are hidden, not shown as failures. With quota sources disabled the bar is a muted setup link; `/limits` also explains setup when every source is disabled.

## Supported data and security

OpenCode Go reads `https://opencode.ai/zen/go/v1/usage` with its API key.

CLIProxyAPI integration targets **v8 management endpoints**, not generic OpenAI-compatible proxies. It reads `GET /v8/management/credentials` and selects **every account of the enabled providers, including disabled ones**. Codex is read by default; Claude is opt-in through `cliproxyapi.providers`, because a server without Claude accounts should not pay for reads that can only fail:

```json
{ "cliproxyapi": { "enabled": true, "providers": { "codex": true, "claude": false } } }
```

Quota is read with `POST /v8/management/requests/api-call` containing a read-only **GET** addressed to the provider:

- Codex: `https://chatgpt.com/backend-api/wham/usage`, with the literal `Bearer $TOKEN$` placeholder resolved by CLIProxyAPI, the selected auth index and an optional account ID.
- Claude: `https://api.anthropic.com/api/oauth/usage`, using the same placeholder, the OAuth beta marker and the auth index; the body's `five_hour` and `seven_day` windows become the `5h` and `W` positions. Per-model weekly windows are not shown.

Both POSTs are management read proxies, not inference or mutation calls. Other providers are not queried or displayed.

Manual resets are the one write this plugin can perform, and only when you click a credit row. Listing them is a read of `https://chatgpt.com/backend-api/wham/rate-limit-reset-credits`; spending one is a `POST` to `.../rate-limit-reset-credits/consume` carrying that credit's id and a per-click `redeem_request_id`, so a retried click cannot spend a second credit. Only Codex accounts have this endpoint. CLIProxyAPI must expose these endpoints and allow the configured management password; an inference API key is not a management password. When a live read is unavailable, the plugin falls back to the captured `X-Codex-*` or `Anthropic-Ratelimit-Unified-*` signals in the credential list and marks them with `~`.

Quota reading is read-only; the only write is the reset you explicitly confirm in the dashboard. Management credentials still confer broader server privileges. Prefer a trusted local server or protected HTTPS endpoint. Account identifiers and quota metadata are visible in the dashboard; do not share screenshots if they contain personal data. The plugin does not log tokens, response bodies or raw exception messages, and does not persist usage/account data. Server-returned account labels and metadata are displayed; treat your server as trusted. Errors are limited to sanitized categories and HTTP status codes.

## Development

Requires Node.js 20 or newer. No dependencies are needed for the tests:

```sh
npm test
npm pack --dry-run
```

Tests use synthetic fixtures and mocked network/filesystem operations; no live accounts, inference or credentials are needed. TUI tests replace host imports in a VM harness. `config.js` handles validated configuration and explicit credential resolution; `collectors.js` handles requests; `quota.js`, `model.js`, and `colors.js` handle quota parsing and presentation; `tui.js` integrates with OpenCode. Package contents are allowlisted; CI only tests and previews packaging, never publishes.

MIT © 2026 Michael Ledin.
