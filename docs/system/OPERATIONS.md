# Operations

This document owns local setup, runtime operation, integrations, recovery, and
verification procedures. Use `amon --help` for the exact command surface and
[`src/config.ts`](../../src/config.ts) for exact environment parsing and defaults.

Related references:

- Product behavior: [FEATURES.md](FEATURES.md)
- Architecture and data ownership: [ARCHITECTURE.md](ARCHITECTURE.md)
- API ownership: [../api/README.md](../api/README.md)
- Claude integration: [../../hooks/claude-code/README.md](../../hooks/claude-code/README.md)
- Codex integration: [../../hooks/codex/README.md](../../hooks/codex/README.md)
- Antigravity integration: [../../hooks/antigravity/README.md](../../hooks/antigravity/README.md)

## Built Product

The [README quick start](../../README.md#quick-start) is the consumer path. It
runs the built CLI in place, which needs no global install:

```bash
pnpm build
node dist/cli.js serve                 # http://127.0.0.1:3141/app/
```

`pnpm add -g .` (pnpm 11 removed `pnpm link --global`) puts the same entrypoint on `PATH` as `amon` and `agentmonitor`.
pnpm's global bin directory must be on `PATH` (`pnpm setup`). `amon <command>` and
`node dist/cli.js <command>` are interchangeable from the checkout.

Local reads require an existing database file when you select one with `--db-path` or
`AGENTMONITOR_DB_PATH`: the `sessions`, `live`, `pins`, `monitor`, `usage`, `analytics`,
`quality`, `insights`, and `benchmarks` reads, `amon ops metrics` and `amon drift report` all refuse a path
that names no file.
A missing file produces exit code 4, `Database not found: <path>` on stderr, and no
output, and nothing is created at that path, so a typo or an unmounted volume cannot
pass for an empty store. An initialized empty store returns a successful, empty result.
With no path configured, the first read on a fresh install initializes the default store.

Commands that only inspect or repair existing data refuse a missing database at any
path with the same exit code: `database storage`; the previews of `import`, the `costs`
commands, `sessions repair-projects`, and `warehouse publish`; and the applying forms
of `costs recalc`, `costs repair-*-usage`, `sessions repair-projects`, and
`warehouse publish`. The other `database` maintenance commands refuse a missing source
with their own diagnostics. Only `amon serve`, `import`, `import benchmark`,
`sync sessions`, and `sync git` create a store at a new path; `sync sessions --dry-run`
previews a missing store as empty.

`amon serve` runs Express directly on `http://127.0.0.1:3141` by default (redirecting
`/` to `/app/`). Pass `--portless` (or set `AGENTMONITOR_PORTLESS=1`) to also expose
`https://agentmonitor.localhost` through the optional `portless` dependency. Its first
run generates a local certificate authority, adds it to the system trust store, and
binds port 443, elevating with `sudo` on macOS and Linux. `pnpm exec portless doctor`
inspects that state. `--no-portless` remains accepted as an explicit override of
`AGENTMONITOR_PORTLESS=1`. Hooks, OTLP exporters, and direct API clients remain on
`:3141`. Ctrl-C shuts down the runtime and removes any Portless route.

`amon doctor [--url <url>] [--json]` runs read-only checks covering the Node.js runtime,
`better-sqlite3`, database path and file permissions, built frontend and pricing assets,
local agent history roots (including Antigravity `conversations/` across resolved roots),
Antigravity CLI availability and `>= 1.5.22` quota-polling readiness,
optional live hooks/OTEL/statusline integrations, and server health, which warns
when the server reports unpriced models or harness drift findings.
It reports Claude hooks only when the settings file `amon hooks install claude`
writes (under `CLAUDE_CONFIG_DIR`, else `~/.claude`) holds AgentMonitor hook
entries; a statusline bridge or another mention of AgentMonitor does not count.

The server opens its HTTP listener after schema initialization. `GET /api/health`
returns HTTP 200 with `status: "ok"` during warmup and after a warmup failure.
Use `amon health --json` to check `startup.ready` for successful warmup,
`startup.watcher_synced` for initial sync completion, and
`startup.trace_backfill_pending` for pending trace backfill. `startup.error`
is `null` until a phase fails. It then names the first failed phase and its error.
The server still attempts the remaining phases and `startup.ready` stays `false`.
See the
[startup health contract](../api/README.md#startup-health-and-readiness).

During warmup the server fills in missing costs and trace summaries, warms the
stats cache, and syncs watched history. Trace backfill yields between batches.
With `--no-watch`, the server skips watcher startup and initial sync, and
`startup.watcher_synced` starts as `true`.

The live watchers attach before the initial sweep of Claude Code, Codex, and
Antigravity history. The initial and 15-minute sweeps yield between files so the
server can handle requests during a sweep. `[watcher] Watching … for changes`
reports watcher attachment. `[watcher] Initial sync complete` covers Claude Code
only. `[watcher] Codex sync` and `[watcher] Antigravity sync` print when they find
files.

On macOS, the Claude Code, Codex, and Antigravity `brain/` watchers rely on
FSEvents, which can drop events under heavy disk activity or while another
watcher attaches. A file whose event was dropped updates at the next 15-minute
sweep; see the
[backlog entry](../project/BACKLOG.md#live-transcript-events-can-be-lost-on-macos).

Antigravity sources are discovered across both `~/.gemini/antigravity-cli/`
(CLI) and `~/.gemini/antigravity/` (Desktop App 2.36+) by default, ignoring
legacy `.pb` blobs (set `AGENTMONITOR_ANTIGRAVITY_DIR` or pass
`--antigravity-dir` to restrict discovery to one root). Each root holds
`conversations/<uuid>.db`,
`brain/<uuid>/.system_generated/logs/transcript_full.jsonl` or its
`transcript.jsonl` fallback, and `conversation_summaries.db` alongside the
conversation databases. When auto-import is enabled, live file and WAL updates
and resyncs use the shared read-only snapshot reader
(`src/import/antigravity/snapshot.ts`) to update browser tables and
`events`/`sessions` in one pass (fast-failing on `SQLITE_BUSY` with async
backoff requeue and per-file throttling on the live server). Conversations
active within `AGENTMONITOR_SESSION_TIMEOUT` become `active` (with
authoritative run-state from `conversation_summaries.db` reflected in live
status) and older imports stay `ended`.

With auto-import enabled, Claude and Codex watcher passes check `import_state`
staleness on every file pass and trigger a throttled per-file event import
(default `AGENTMONITOR_IMPORT_THROTTLE_SECONDS=30`) reusing the transcript
bytes already read by the watcher. As a fallback, a periodic sweep runs 5
seconds after warmup attempts finish and every
`AGENTMONITOR_AUTO_IMPORT_MINUTES` (default 10), keyed strictly on
`import_state` stamps so current files are skipped without reading disk.
`--no-import` or an interval of `0` disables both the watcher-triggered import
paths (including Antigravity watcher event ingestion) and the periodic
fallback; `amon sync sessions --source antigravity` is likewise browse-only
and does not write `events` or `import_state`. Event import runs synchronously
per file and a very large transcript can briefly delay requests.

### Provider Quota Polling

On startup, `amon serve` runs `codex app-server` from `PATH` to read Codex quota
and records an error snapshot when the Codex CLI is absent.

On macOS, `amon serve` also polls Claude plan quota every five minutes. Each
poll uses `/usr/bin/security` to read the existing `Claude Code-credentials`
Keychain item. It sends a valid Claude plan access token as bearer
authentication to `GET https://api.anthropic.com/api/oauth/usage` and, when that
succeeds, to `GET https://api.anthropic.com/api/oauth/profile` for the account's
current plan. Neither request consumes inference quota; each refuses redirects
and times out after ten seconds. From the profile response AgentMonitor
reads only the organization type and rate-limit tier and discards the rest,
including the account's name and email. AgentMonitor reads the credential
without modifying the Keychain, refreshing the token, or storing or logging
credential fields; it stores only the plan derived from the responses and the
credential ([Quota history](#quota-history)). It records a sanitized failure if
the credential is missing, expired, or lacks a supported plan (Pro, Max, Team,
or Enterprise). A failed or malformed profile response does not fail the poll.

Set `AGENTMONITOR_CLAUDE_QUOTA_POLL_ENABLED=false` to opt out, or set
`AGENTMONITOR_CLAUDE_QUOTA_POLL_INTERVAL_MS` to change the interval. Polling is
off on other platforms.

#### Claude token file fallback

The Keychain sign-in expires and must be renewed by signing in to Claude Code
again. A long-lived token from `claude setup-token` does not expire that way, but
Anthropic refuses it on the usage and profile endpoints. Set
`AGENTMONITOR_CLAUDE_SIGNIN_FILE` to a file holding that token, and a poll whose
Keychain path yields no reading reads quota from the rate-limit headers of one
inference request instead. The fallback runs only when the Keychain credential
is missing, expired, or unreadable, or when the usage endpoint answers with a
non-success status. A healthy Keychain poll, a network failure, or a malformed
usage response never triggers it. Without the setting, polling behaves as
before.

The file is read as data at each poll and never sourced, so replacing the token
needs no restart. It may hold blank lines and `#` comment lines plus exactly one
`CLAUDE_CODE_OAUTH_TOKEN=<token>` line: no `export`, quotes, or whitespace in the
value, no other keys, and no duplicates. AgentMonitor refuses a file that is not
a regular file or grants any group or other permission (use `chmod 600`). A
refused file records a sanitized error and sends no request.

The request is `POST https://api.anthropic.com/v1/messages` to
`claude-haiku-5-5` with `max_tokens: 1`, so each fallback poll spends a small
amount of real plan quota. It refuses redirects and times out after ten
seconds. AgentMonitor discards the response body and reads only
`anthropic-ratelimit-unified-5h-utilization` and `-7d-utilization` (fractions,
stored as percentages) with their `-reset` times (Unix seconds). A `429` at the
limit still carries them and counts as a reading. These headers are
undocumented and can change without notice; a response without them records an
error. The token-count endpoint returns no such headers. Readings record source
`claude-ratelimit-headers` and no plan of their own, so they carry the plan the
poll last observed, as statusline readings do ([Quota history](#quota-history)).
`amon service install` records the path, not the token, in the service
definition. The [Claude statusline bridge](../../hooks/claude-code/README.md#claude-statusline-quota-bridge)
can supply readings on any platform. A failed poll retains the last good reading
as stale and interrupts its history interval. A slow poll cannot replace a newer
pushed reading.

Antigravity polling runs every five minutes by default. It checks `agy --version`
before invoking `agy usage --json`, which requires CLI 1.5.22 or later. The reader
preserves all reported Gemini and Claude/GPT pools, including count quotas and
missing reset times, without running inference. Each child receives
`AGY_CLI_DISABLE_AUTO_UPDATE=true`; monitoring never requests a binary upgrade.
Both commands share a ten-second deadline and bounded output. Sign-in must work
in the server's execution context; a terminal and a login service can differ.
Failures preserve stale readings and carry sanitized diagnostics.

Set `AGENTMONITOR_ANTIGRAVITY_QUOTA_POLL_ENABLED=false` to opt out,
`AGENTMONITOR_ANTIGRAVITY_QUOTA_POLL_INTERVAL_MS` to change the interval, or
`AGENTMONITOR_ANTIGRAVITY_COMMAND` to select a binary (default `agy` on `PATH`).
The [statusline bridge](../../hooks/antigravity/README.md) remains supported.

#### Quota history

Schema 37 adds `provider_quota_bucket_history` for absolute per-pool readings and
`provider_quota_collection_state` for the latest collection context. Healthy,
identical readings extend one row's `observed_until`, observation count, and
maximum observed gap. Every changed reading is retained, including changes
within five minutes. A failed poll, missing pool, source/version/account/plan
change, or gap exceeding three native poll intervals starts a separate interval;
push sources use a 15-minute continuity limit. Missing observations are not
treated as evidence of zero consumption. Source-reported reset changes are
retained, without inferring that each change is a new quota cycle.

Account identifiers are hashed in history; unavailable identities and source
versions remain unknown. The native AGY response currently supplies no account
or plan identity, so alternating `antigravity-cli-usage` polls and
`antigravity-statusline` pushes share canonical bucket labels and carry recent
statusline account/plan identity across bounded intervals to preserve
continuity; when no statusline identity was observed, account changes remain
unknown. The Claude OAuth poll records the plan Anthropic's profile endpoint
reports for the sign-in: the organization's plan type, narrowed to its
rate-limit tier when that tier names it (`max_5x`, `max_20x`); a missing or
malformed tier records the plan type alone. The plan stored in Claude Code's
sign-in is a snapshot from when it was written and can name a plan from before
an upgrade, so it is only a fallback. When the profile check fails or returns
no recognized plan, the poll carries the plan last recorded for Claude for up
to 24 hours after it was observed, and uses the stored sign-in's plan (narrowed
the same way) only when no plan was recorded in that time. A live check that
fails therefore never alternates a reading between the live plan and a stale
stored one. Once the profile check has failed for more than 24 hours the stored
plan takes over, and while it keeps failing, changes to the stored plan reach
history up to 24 hours late. `claude-statusline` pushes carry the plan the poll
last observed for up to 24 hours, so Claude history no longer alternates
between a plan and none; a change of Claude source still starts a separate
interval. `claude-ratelimit-headers` readings from the
[token file fallback](#claude-token-file-fallback) carry the plan the same way,
falling back to the stored sign-in's plan when the Keychain item was readable.
Both poll methods are one collector: when a poll fails, the reading the poll
produced last goes stale and its interval ends with `failure`, whichever method
produced it, and an error snapshot's `source` names the method that failed
last. Switching between the two methods starts a separate interval, because
the header fractions are rounded differently from the usage endpoint's
percentages. Claude history written before plan recording has no plan and is not
backfilled. No credentials or broad native response envelopes are stored. Legacy
`provider_quotas` windows and `provider_quota_samples` remain supported; future
legacy samples also preserve all changes and collection gaps. Existing history
is neither rewritten nor backfilled with inferred continuity. New history will
need coverage and forecast evaluation before supporting a depletion estimate.

### Login Service (macOS and Linux)

```bash
amon service install     # or: node dist/cli.js service install
amon service status
amon service start       # start an installed service if it has no running PID
amon service restart     # after every rebuild or update; also starts a stopped service
amon service stop        # stays installed; starts again on demand or at login
amon service uninstall
```

On macOS, `amon service install` writes the launchd agent
`~/Library/LaunchAgents/dev.agentmonitor.serve.plist` and starts it (logs go to
`~/Library/Logs/agentmonitor/serve.log`, which nothing rotates). On Linux, it
writes the `systemd --user` unit
`${XDG_CONFIG_HOME:-~/.config}/systemd/user/agentmonitor.service`, reloads the
user daemon, and enables + starts it (logs are read via
`journalctl --user -u agentmonitor.service`).

The service runs the build the installing CLI belongs to (`node <install>/dist/cli.js serve
--no-portless`) from the install root, starts at login, and restarts the server
when it exits with an error. A server that was stopped (`amon service stop`,
`amon service uninstall`) exits cleanly and stays stopped: `stop` unloads/stops the
service while keeping its definition file, waits for the server to exit, and leaves it stopped
until `amon service start` or the next login. `amon service start` reads the
database path from the installed plist/unit and refuses to launch while another process
owns it. If the service manager already reports a running PID, `start` leaves that process running.
`amon service start --json` reports `{"outcome":"started"}` or
`{"outcome":"already-running"}`. Use `amon service status` to check whether the
server responds after a start.

The service also records the installing Node executable. After upgrading Node,
run `service install` with the new Node and the existing service settings in
effect, then check `service status`. A restart alone keeps the recorded executable.

`amon service status` asks the server's `/api/health` as well as launchd. A
responding server reports `warming up` during startup or `warmup failed: <message>`
after a failure. Both appear in `health_detail` with `responding: true` in JSON.
A loaded server that does not answer within 3s reads `not responding` and reports
`responding: false` in JSON.

Under the service, a watchdog thread ends a server whose event loop has not run
for 5 minutes while it used under 1s of CPU. This indicates a wait in a blocking
call. Launchd starts the server again and the log says `[watchdog]`. A long
import keeps the CPU busy and is left to finish.

When reading git activity, the service skips session directories guarded by a
macOS privacy prompt (Desktop, Documents, Downloads, Movies, Music, Pictures,
iCloud Drive, CloudStorage, `/Volumes`). A read would wait for someone to answer
the prompt. Sessions run there have no commit attribution under the service.

launchd starts the server without the shell's environment. The install records
`PATH` (the Codex quota reader runs `codex app-server`), `CODEX_HOME`,
`CLAUDE_CONFIG_DIR`, and the `AGENTMONITOR_*` settings in effect when it runs, and lists them. The service
runs from the install root, so relative and `~` paths in those settings are
recorded as the absolute paths they meant where the install ran. A setting whose
name marks a secret (`KEY`, `TOKEN`, `SECRET`, `PASSWORD`, `CREDENTIAL`, `DSN`)
is left out and named as skipped, and generic provider keys such as
`OPENAI_API_KEY` are never read. Under the service, insights therefore run only on
a signed-in Codex CLI or Claude Code found on the recorded `PATH`. Without one the
app hides its Insights view unless insights are already saved, which stay readable
but cannot be regenerated. After
changing a setting, rerun the install: it stops the service's own server, waits
for that process to exit, and starts the new one. It refuses while a server it does not run owns the database;
stop that one first.

The service serves the direct port only. `https://agentmonitor.localhost` comes
from Portless, which runs one HTTPS proxy per machine, shared by every project
that uses it. To keep the named URL with the service, run that proxy at boot from
a global install (`npm install -g portless`, then `portless service install`) and
give AgentMonitor a static route: `portless alias agentmonitor 3141`. The alias
outlives server restarts, so the URL works however the server is started; while
the server is down, the proxy answers with an error rather than refusing the
connection. `portless doctor` checks the proxy, its routes and the certificate.

### Runtime Ownership

Long-running startup is exclusive per resolved SQLite database. A competing
runtime targeting the same database exits before HTTP and background work and
reports the owning PID and path. Dead-process state recovers automatically. Do not
delete an adjacent `.runtime.lock` while its reported PID is live.

Different explicit database paths may run concurrently. One-shot reads, backup,
import, sync, recalculation, and warehouse publication do not acquire runtime
ownership. Shutdown stops HTTP reconnects, timers, SSE clients, quota work,
watchers, and SQLite before releasing the lock, allowing an immediate restart.

**Restart after every rebuild.** A server keeps the code it started with, and a
one-shot command runs the build now on disk. After a rebuild the two can write the
same rows in different ways: an unrestarted server once kept billing Claude usage
the pre-fix way for hours while the fixed importer ran beside it. So the server
fingerprints its compiled modules and pricing tables at startup and records that
fingerprint in its `.runtime.lock`. When the build on disk changes:

- the app header shows **Restart needed**;
- `/api/health` reports `build.stale: true`, with the `started` and `current`
  fingerprints;
- the server logs a `[build]` warning once;
- any CLI command other than `serve` warns on stderr when the server on the same
  database runs a different build.

The fingerprint hashes content, so rebuilding the same source does not trigger it.
A server run from source (`pnpm dev`) reports `build.tracked: false`.

## Source Development

After upgrading the Codex session parser (lineage, or the subagent boundary),
preserve a closed database backup and rehearse
`amon sync sessions --source codex --force` on a separate database path before
reparsing the live projection. Unchanged files otherwise keep their old
projection; deploying the binary alone cannot reclassify or trim that history.
For paginated history, copy the complete physical rollout family and its referenced
prefixes into the scratch source tree. A leaf file alone cannot prove its history.
Unknown source shapes remain unclassified. Reparse reads native files but never
modifies them. [Daily activity](../api/activity-contract.md#daily-conversation-activity)
is an aggregate read; inspect its response separately from the older
created-identity inventory.

```bash
pnpm install
pnpm dev          # TypeScript server with watch mode
pnpm frontend:dev # Svelte HMR server with API proxy
```

Open `http://127.0.0.1:3141/app/` for the backend-served app or
`http://127.0.0.1:5173/app/` for the frontend HMR path. The backend serves the last
`frontend/dist` build; run `pnpm frontend:watch` to rebuild it as you edit.

During development, `pnpm cli -- ...` runs the TypeScript CLI entrypoint. After a
build/link, use `amon ...`. `agentmonitor` is an equivalent executable alias.
Finite read commands support `--json` for stable machine consumption and reserve
stderr for diagnostics. Unsupported flags fail instead of being ignored.

Use help at the level being automated:

```bash
pnpm cli -- --help
pnpm cli -- usage --help
pnpm cli -- analytics --help
amon --help
```

Package scripts remain compatibility wrappers for older workflows. Prefer the CLI
for new operator documentation and automation.

## Common Configuration

All configuration is optional and comes from the process environment.
[`src/config.ts`](../../src/config.ts) is the complete authority;
[`.env.example`](../../.env.example) provides a practical local-runtime starting
point. Nothing loads a `.env` file automatically. Export the variables, or pass a
file through Node (`node --env-file=.env dist/cli.js serve`), where variables already
set in the shell take precedence. For a linked `amon`, export the variables
instead. Common controls include:

| Concern | Variables |
| --- | --- |
| Listener and database | `AGENTMONITOR_HOST`, `AGENTMONITOR_PORT`, `AGENTMONITOR_DB_PATH` |
| Analytics reads | `AGENTMONITOR_READ_WORKERS` (default 4; worker threads that serve Analytics and Usage reads on their own read-only connections, one of them kept free of slow reads; `0` serves them on the main thread) |
| Event/SSE limits | `AGENTMONITOR_MAX_PAYLOAD_KB`, `AGENTMONITOR_SESSION_TIMEOUT`, `AGENTMONITOR_STATS_INTERVAL`, `AGENTMONITOR_MAX_SSE_CLIENTS`, `AGENTMONITOR_SSE_HEARTBEAT_MS` |
| Discovery and sync | `AGENTMONITOR_PROJECTS_DIR`, `AGENTMONITOR_CLAUDE_DIR`, `AGENTMONITOR_ANTIGRAVITY_DIR`, `AGENTMONITOR_AUTO_IMPORT_MINUTES`, `AGENTMONITOR_SYNC_EXCLUDE_PATTERNS` |
| Live fidelity/privacy | `AGENTMONITOR_ENABLE_LIVE_TAB`, `AGENTMONITOR_CODEX_LIVE_MODE`, `AGENTMONITOR_CODEX_CONTEXT_WINDOW`, `AGENTMONITOR_LIVE_CAPTURE_PROMPTS`, `AGENTMONITOR_LIVE_CAPTURE_REASONING`, `AGENTMONITOR_LIVE_CAPTURE_TOOL_ARGUMENTS`, `AGENTMONITOR_LIVE_DIFF_PAYLOAD_MAX_BYTES` |
| Provider quotas | `AGENTMONITOR_CODEX_QUOTA_POLL_INTERVAL_MS`, `AGENTMONITOR_CLAUDE_QUOTA_POLL_INTERVAL_MS` (default 300000), `AGENTMONITOR_CLAUDE_QUOTA_POLL_ENABLED` (default true on macOS), `AGENTMONITOR_CLAUDE_SIGNIN_FILE` (no default; [token file fallback](#claude-token-file-fallback)) |
| Antigravity quotas | `AGENTMONITOR_ANTIGRAVITY_QUOTA_POLL_ENABLED` (default true), `AGENTMONITOR_ANTIGRAVITY_QUOTA_POLL_INTERVAL_MS` (default 300000), `AGENTMONITOR_ANTIGRAVITY_COMMAND` (default `agy`) |
| Hook spool | `AGENTMONITOR_HOOK_SPOOL_DIR` (default `~/.local/state/agentmonitor/hook-spool`; set it for the hooks and the server alike) |
| Git activity | `AGENTMONITOR_GIT_POLL_INTERVAL_MS` (default 10 minutes; `0` turns it off), `AGENTMONITOR_GITHUB_LOOKUPS` (default off; `1` asks GitHub, through `gh`, whether sessions' pull requests merged, and for the size and commits of the pull requests you merged), `AGENTMONITOR_GIT_AUTHOR_EMAILS` (comma-separated author emails for My work), `AGENTMONITOR_GIT_EXCLUDE_DIRS` (path list of local Git repository exclusions) |
| Skill catalogs | `AGENTMONITOR_SKILL_CATALOG_DIRS` |
| Usage budgets | `AGENTMONITOR_USAGE_BUDGETS_PATH` |
| Plan prices | `AGENTMONITOR_PLAN_PRICES_PATH` ([plan-prices.md](plan-prices.md)) |
| Reporting zone | `AGENTMONITOR_TIMEZONE` |
| Aggregate warehouse | `AGENTMONITOR_WAREHOUSE_DSN`, `AGENTMONITOR_WAREHOUSE_ACCOUNT`, `AGENTMONITOR_WAREHOUSE_SCHEMA`, `AGENTMONITOR_WAREHOUSE_BI_ROLE` |

`AGENTMONITOR_TIMEZONE` names the IANA zone (for example `America/New_York`) that
every user-facing day is reported in. It defaults to the host's zone; an invalid
name falls back to the host's rather than failing startup. The aggregate warehouse
export ignores it and keeps UTC days, so rows already exported stay comparable.

The default database follows the package installation rather than the invoking
shell directory. An explicit relative `AGENTMONITOR_DB_PATH` resolves against the
working directory. `AGENTMONITOR_CLAUDE_DIR` and `AGENTMONITOR_ANTIGRAVITY_DIR`
expand a leading `~` and resolve relative paths against the working directory, the
same way for the server, `amon import`, and `amon doctor`.

### Insight generation

Insight generation uses `AGENTMONITOR_INSIGHTS_PROVIDER`,
`AGENTMONITOR_INSIGHTS_AUTH`, and the selected provider's API-key, model, and
optional base-URL variables. The accepted aliases and default models are
intentionally source-owned because provider configuration changes more frequently
than the monitoring runtime.

`AGENTMONITOR_INSIGHTS_AUTH` picks how OpenAI and Anthropic are reached:

- `auto` (default) uses a ChatGPT plan through Codex CLI or a Claude plan through
  Claude Code when that CLI is signed in, and the API key otherwise. A provider with a
  custom base URL uses only that endpoint and its key, so without the key (as under the
  login service) it is unavailable.
- `subscription` never uses an API key for them, or a custom base URL.
- `api_key` never runs either CLI.
- Any other value makes OpenAI and Anthropic unavailable.

When a provider is unavailable, `setup` in `amon insights list --json` says why. The page
shows the same text while Insights is offered.

Gemini always uses its API key. Sign-in is checked with `codex login status` and
`claude auth status`, which send no content; the page reuses a result for a minute, and
generation always checks again. A CLI that does not support the isolation described
below counts as unavailable, and so does a Codex login kept in the system keyring
instead of Codex's default file (`codex login -c 'cli_auth_credentials_store="file"'` saves
one to the file). If a provider would now be reached differently from what
the page showed, nothing is sent and the page shows the new access. A plan call that
fails is reported and not retried on the API key.

AgentMonitor runs the unmodified CLI and never reads its credentials for this. Each
call gets an empty private directory, and shell, file, browser and subagent tools,
skills, hooks, user settings, project instructions and session history are off, so it
cannot change anything on the machine and does not appear as a session. API keys are left out of its
environment. Codex still offers the model a few built-in tools, including a JavaScript
scratchpad with no file access and a patch tool. Its read-only sandbox blocks the patch
tool's writes, but the error can confirm whether a file contains a line the model guesses.
Codex also still adds a global `AGENTS.md` from `CODEX_HOME`, which can influence the
wording of an insight. It would also load an installed skill that a session prompt names
as `$skill`, so AgentMonitor sends an invisible character after each such `$` and removes
it from the reply. Plan limits and the signed-in account's own data settings apply.

## Integration Setup

### Claude Code

```bash
amon hooks install claude --dry-run
amon hooks install claude --force
```

`amon hooks install claude` stages the hook scripts into user state
(`${XDG_STATE_HOME:-~/.local/state}/agentmonitor/hooks/claude-code`) and merges
`~/.claude/settings.json` natively in Node (no `jq` required, with a timestamped
backup), so package upgrades or `npx` cache cleanups never break installed hooks.
If `settings.json` or Codex's `config.toml` is a symlink (for example into a
dotfiles repository), the installers edit the link's target and write the backup
beside it, leaving the link in place.
Pass `--python` for Python hooks or `--uninstall` to remove them. To wrap an
existing Claude statusline for fallback quota and running-cost telemetry, run
`amon hooks install claude-statusline --dry-run` followed by `--force`.

Restart Claude Code after installation. The hook emits asynchronous, content-free
instruction-load metadata in addition to lifecycle and tool events. It never reads
or emits instruction file contents. See the dedicated hook README for current hook
names and payload details.

### Codex

```bash
amon hooks install codex --dry-run
amon hooks install codex --force
```

`amon hooks install codex` manages a delimited `# >>> agentmonitor otel >>>` block
in `~/.codex/config.toml` (creating a timestamped backup and refusing to overwrite
unmanaged `[otel]` tables; pass `--uninstall` to remove the managed block). Use
`amon hooks print-codex-config` when merging into an existing custom `[otel]`
section by hand.

The generated `~/.codex/config.toml` snippet points JSON OTLP logs and metrics to
the direct backend. Start AgentMonitor before the Codex session. If Codex terminal
activity is visible but `source=otel` stops updating, confirm the configured
endpoint is `127.0.0.1:3141` rather than a stale port.

Codex `otel-only` mode is summary-oriented. It provides live activity and usage,
while the separate local-session watcher supplies historical transcript-derived
data where available. It does not claim Claude-equivalent live transcript,
reasoning, or diff fidelity.

### Antigravity

No event hooks or OTLP setup are required. AgentMonitor automatically discovers
and watches SQLite conversation databases (`conversations/<uuid>.db`),
`conversation_summaries.db`, and companion transcript logs
(`brain/<uuid>/.system_generated/logs/transcript_full.jsonl` or
`transcript.jsonl`) across both `~/.gemini/antigravity-cli/` (CLI) and
`~/.gemini/antigravity/` (Desktop App 2.36+), ignoring legacy `.pb` blobs. When
the same conversation ID exists under both roots, the copy with the newer
DB/WAL mtime wins (ties break by step count, then CLI over Desktop App). Set
`AGENTMONITOR_ANTIGRAVITY_DIR` (or pass `--antigravity-dir <path>` on CLI
commands) to restrict discovery to a single root.

To forward turn-level context-window occupancy and push quota readings
(including account and plan identity), install the optional statusline bridge:

```bash
amon hooks install antigravity-statusline --dry-run
amon hooks install antigravity-statusline --force
```

`amon hooks install antigravity-statusline` stages `statusline_bridge.sh` into
`${XDG_STATE_HOME:-~/.local/state}/agentmonitor/hooks/antigravity`, backs up
`~/.gemini/antigravity-cli/settings.json`, and configures `statusLine`
standalone or wraps an existing `statusLine.command` (saving the original to
`~/.gemini/antigravity-cli/agentmonitor-statusline-forward.txt`). Pass
`--uninstall` to remove the bridge and restore any wrapped command.

CLI maintenance, diagnostics, and verification commands for Antigravity:

```bash
amon doctor                                             # checks conversations/ across roots, agy >= 1.5.22 quota readiness, and bridge
amon import --source antigravity                        # event/usage/cost backfill (--dry-run, --force, --antigravity-dir)
amon sync sessions --source antigravity                 # browse-only session sync (--dry-run, --force, --antigravity-dir)
amon sessions repair-projects --antigravity-dir <path>  # re-derive projects from conversation_summaries.db (--apply to write)
pnpm --silent verify run antigravity-live --json        # compiled-app live WAL + browser verification
```

Antigravity is also covered by `verify probe` (`ingestion`, `pipelines`,
`resync`, `plans`, `hotspots`). See
[../../hooks/antigravity/README.md](../../hooks/antigravity/README.md) for
statusline payload details, fidelity rules, and usage repair.

## Import And Session Recovery

Use `amon import --help`, `amon import benchmark --help`, and
`amon sync sessions --help` for the current flags. The important distinction is:

- `amon import` reconstructs event history and cost-bearing rows. When writing
  to a file-backed database, it acquires runtime ownership before opening the
  store and refuses if an AgentMonitor server already owns it (the running
  server already imports transcripts); stop the server first or pass `--dry-run`
  to preview read-only alongside a running server.
- `amon sync sessions` reconstructs browsing sessions, messages, turns, items, tool
  calls, and transcript-derived analytics across `--source claude|codex|antigravity|all`
  (with optional `--claude-dir`, `--codex-home`, and `--antigravity-dir`). It stays
  browse-only and does not write `events` or `import_state`.

`import_state` and `watched_files` protect those paths independently. If browser
tables are restored, cleared, or fall behind while watcher hashes survive, normal
startup treats unchanged files as current. Startup warns when a discoverable
Claude/Codex transcript is cached as parsed but lacks its browser projection.

Preserve the database, then rebuild browser history explicitly:

```bash
amon sync sessions --source all --force
```

The same forced sync fills a field added to the browser projection for sessions
stored before it, such as the `cwd` a session started in (schema v26).

Codex compresses a finished rollout to `.jsonl.zst` and removes the plain file.
Discovery, the watcher, `amon import` and the repairs read both forms as one
rollout, keyed by the same name, so recovery rebuilds compressed history too.
Re-reading a rollout imported before it was compressed adds only the usage the
earlier pass had not yet seen; event ids dedupe the rest.

The server reads commits from the repositories sessions ran in, every
`AGENTMONITOR_GIT_POLL_INTERVAL_MS`, starting 30 seconds after startup. A
session started in a directory that is not a repository, such as `~/Dev`,
covers the repositories directly inside it (not hidden ones, not deeper). A
repository's first read reaches back to the day before its first session, at
most a year; later reads reread from 14 days before the previous read, so
downtime leaves no gap, and drop commits git no longer lists. Each pass also
records whether each commit has reached a main branch (any remote's default),
from the remote-tracking branches as the last `git fetch` left them: the pass
never fetches.

Set `AGENTMONITOR_GIT_EXCLUDE_DIRS` to skip local Git collection for one or more
directory trees. Use physical directory paths separated by `:` on macOS and
Linux or `;` on Windows. Both background polling and `amon sync git` check the
session directory, each child repo discovered there, and each worktree's common
repository. An exclusion matches a whole directory name and its descendants.
Session import and GitHub lookups have their own settings. To persist exclusions
for a login service, run `amon service install` with this setting and the other
service settings in effect. To remove local Git history collected earlier, see
[Excluded Git cache prune](#excluded-git-cache-prune).

At startup, the server reads Git's effective `user.email` from
`AGENTMONITOR_PROJECTS_DIR` for the **My work** view. Set
`AGENTMONITOR_GIT_AUTHOR_EMAILS` to the full list of your author emails when you
use aliases, including work or GitHub noreply addresses. Matching ignores case
and surrounding whitespace. When no author email can be resolved, My work shows
proven session commits. For a login service, rerun `amon service install` with
the setting to record it in launchd.

With
`AGENTMONITOR_GITHUB_LOOKUPS=1`, each pass then asks GitHub, read-only through
`gh` and as its signed-in user, for the pull requests that user merged in the
last year, a month at a time with their size and commits (the current month
again at most hourly, an ended one once more a day after it ends, then never),
and about the pull requests sessions opened
in the last year: one GraphQL request per 50, never
again for one already merged, and at most hourly for the rest. A month or a
merged pull request GitHub answered only in part (an error beside the data,
or a month returning fewer pull requests than the search counts) is asked
about again on the next pass. Months read are kept per login, so signing `gh`
in as another account reads that account's year. Local git alone
shows a merge only once its commit is pulled. Without `gh`, or signed out, the
pass logs that GitHub did not answer, and merged counts fall back to local
merge commits, as they are with lookups off. The login service keeps the
`AGENTMONITOR_*` settings of the shell that installed it, so turn lookups on
for it with `AGENTMONITOR_GITHUB_LOOKUPS=1 amon service install`. `amon sync git` runs one pass on demand, for instance right after the
forced session sync above fills session directories.

`amon import --force` cannot restore tool-call or inferred-skill history. Date
scoped imports intentionally do not update whole-file skip state. Benchmark import
creates segregated `source='benchmark'` rows; it does not fabricate transcripts for
ephemeral benchmark runs.

After upgrading the Claude Desktop invocation-mode correction, existing Desktop
sessions may retain `headless` until their transcript is parsed again. To repair
stored Monitor mode from available transcripts, run
`amon import --source claude-code --force`. Duplicate events are preserved and
the session mode is patched independently; a forced Claude session sync also
patches it for existing Monitor sessions. Neither path can infer a corrected
mode when the source transcript is gone. Delegated/internal lineage is unchanged.


Benchmark delivery is explicit; the session watcher does not watch OpenBench
result directories. After a scored campaign finishes, verify its sealed run with
OpenBench on the execution host, transfer the unchanged results JSONL privately
to the dashboard host, check its SHA-256 against the verified source, and run
`amon import benchmark /absolute/path/to/results.jsonl` there. Reimporting the
same study and cell is idempotent. Add `--dry-run` to preview the input without
opening a database. Check `amon benchmarks list` or the Benchmarks page for the
expected study and cell count before calling delivery complete.
Keep qualification controls separate from scored studies.

Canonical Harbor rows use their embedded suite manifest hash as the study key
and suite ID as the label when top-level study fields are absent. Malformed
Harbor identities are skipped instead of grouped under the shared `suite-runs`
directory. Explicit row identity and `--study` retain their precedence; ordinary
legacy rows retain the directory-name fallback. The importer reads identity but
does not verify OpenBench's seals or promote results to publishable evidence.
Re-importing a canonical Harbor file from the directory it was first imported
from replaces each cell an older importer stored under that directory's name
(`legacy_rows_replaced` in the summary), so the collapsed `suite-runs` study
disappears. A file moved to a differently named directory cannot match those
rows; re-import it from a directory with the original name.

## Database Backup And Repair Safety

Database repair previews and cost checks use read-only connections and can run
while the server writes to the database. Run a preview before applying a repair.

Create an application-consistent backup while the WAL writer remains active:

```bash
amon database backup --output /absolute/private/path/agentmonitor.db
```

The command requires an absolute regular-file destination whose parent directory
already exists, is not a symbolic link, is owned by the current user, and is
private (mode `0700` or stricter). It refuses source/sidecar paths and unsafe
replacements, creates a mode-`0600` staged database through
SQLite's online backup API, validates it, and publishes it atomically. Use
`--replace` to replace an existing valid target. The operator manages
[manual backup retention](#manual-backup-retention).

Before a repair that rewrites the install database, stop duplicate runtimes, create
the backup, and inspect ownership:

```bash
lsof -nP data/agentmonitor.db data/agentmonitor.db-wal data/agentmonitor.db-shm
```

A build refuses a store that a newer build has migrated. The server does not
start, and CLI commands exit with status 3 and name both schema versions. Nothing
is written. To keep using the store, install the build that migrated it; going
back to an older backup instead discards everything written since. `amon
database backup` still copies such a store.

A raw forensic snapshot must keep the database, WAL, and SHM together. Copying a
live main database alone is incomplete. Tests refuse to open the install database,
but maintenance commands may mutate an explicitly selected database.

### Tool-call output column removal

Schema version 39 removes the unused tool-call output and output-length columns.
Before upgrading a file-backed store that still has these columns, startup claims
runtime ownership, then writes and validates `data/backups/rollback.db` beside
the database. A store still below v38 gets one copy, taken before the v38 link
repair, that covers both upgrades. The migration runs
`ALTER TABLE tool_calls DROP COLUMN result_content` and
`ALTER TABLE tool_calls DROP COLUMN result_content_length` in the schema
transaction, after the v36 and v38 data migrations; a failed drop rolls back the
whole upgrade, including the version marker. Retained tool-call fields and other
tables are unchanged; result payloads remain in messages and live items. The v2
TypeScript tool-call row type omits the two removed fields; trace-quality reads
expose the derived result hash, summary and status instead.

- **CLI commands meanwhile.** A CLI write command that finds the removal pending
  while a server owns the store refuses with exit status 3 and asks for
  `amon service restart`, as the v35 conversion does.
- **Afterwards.** Rehearse on a disposable copy first. After upgrading, verify
  health, tool-call counts and retained fields, and error/success observations
  with `amon quality observations <trace-id> --json`, then delete the rollback
  copy.
- **Rolling back.** Stop all writers and restore the validated pre-upgrade
  `rollback.db` before running the previous build. Restoring discards writes
  made since that backup. A v38 build refuses the upgraded store.

### Manual Backup Retention

Local copies created with `amon database backup` are short-lived rollback
checkpoints for maintenance windows; durable long-term backups belong to your
host's scheduled off-host or system backup mechanism.

1. Create a validated rollback copy before a destructive database rewrite,
   repair (`prune-live-bloat`, `scrub-otel-metadata`, `repair-*`), compaction,
   or data-moving migration. Code-only deployments and purely additive column
   migrations that rewrite zero rows do not need a retained local copy (if you
   take a brief safety copy before restarting, remove it once health passes).
2. Write to one fixed private file path per installation (for example
   `<install>/data/backups/rollback.db` with `amon database backup --replace`)
   instead of creating per-PR timestamped directories. For a compaction-only
   window, use `amon database compact --backup` with that fixed target.
3. Verify `/api/health` and the affected data after the change, then delete the
   temporary `rollback.db` and any disposable rehearsal copies immediately. Keep
   a local rollback copy past the maintenance window only for an active,
   unresolved incident, and remove it once the incident closes.

## Storage Maintenance

Three things keep the database from growing without bound:

- **WAL cap.** Every connection sets `journal_size_limit` to 64 MB, so a checkpoint
  truncates the WAL back to that size after a burst of writes. Without the limit,
  SQLite keeps the WAL at its largest size indefinitely.
- **Search-index merge.** Deleted or replaced messages leave dead entries in the
  FTS index until a merge reaches them. The server merges the index in bounded
  steps 10 minutes after startup and every 6 hours, pausing between steps so
  requests and file events are served meanwhile. On a clean index a run is one
  step that finds nothing. Before this existed, one store's index had grown to
  13 times its rebuilt size, with 93% of it dead entries.
- **Explicit compaction.** Free pages stay inside the file until a `VACUUM`. That
  only runs when you ask for it.

The server also tallies transcript record kinds in the background, 2 minutes
after the first watcher sync and every 15 minutes. A run reads only the
transcripts that changed since their last tally and have been unchanged for 15
minutes, or have waited 6 hours, in slices of about 20 ms. The first run after
an upgrade reads every transcript once. It does not run under `--no-watch`.
`GET /api/v2/harness-drift` reports the result
([contract](../api/README.md#harness-drift)).

### A harness starts writing a record kind no parser knows

The parsers skip a record kind they do not know, so whatever it carries is
missing from every view with no error. The app header then shows a
**harness changes** notice, `/api/health` lists the kinds under
`harness_drift`, `amon doctor` warns on the server check, and the server log
warns once per new set. Each names the harness and the version the kind first
appeared in.

`amon drift report` names the transcripts that hold the kind and shows how one
record of it is built. Decide whether it holds
something a view should show. List the kind in `src/parser/record-types.ts`
as read, with the parser change that reads it, or as known unused with a note
saying what it holds. The catalog loads from the build, so the notice clears
after a rebuild and `amon service restart`.

### A record the parsers read changes shape

The notice can also say a share fell, for example "Fewer assistant turns that
carry token usage: 0%, was 100%", with the version the fall began. The record
kind is still arriving, but something the parsers take from it is not, so
views built on it are wrong from that version on. `GET /api/v2/harness-drift`
lists every share under `yields`, with its recent rate by version.

`amon drift report` shows a record that lost the value beside one that carried
it, and which transcripts fall short. Compare them with the parser. When the parser is
changed to read the new shape, change the matching check in
`src/drift/tally.ts` to accept it too and raise `TALLY_VERSION` in
`src/drift/sweep.ts`, so every transcript is counted again. The finding
closes when the share is back within its margin. Shares and margins are
defined in `src/drift/yields.ts`. When the harness dropped the value for good
and nothing can be read instead, [accept the fall](#triage-a-drift-finding).

### Live sessions leave no transcript

The notice can also say "Live sessions with no transcript: 2 of the last 8
have one". Claude Code hooks reported those sessions while they ran, but no
transcript for them was imported, so their messages, tools and costs are
missing from Sessions and Usage. The likely cause is a harness version that
writes its transcripts somewhere else or under another name.
`GET /api/v2/harness-drift` lists the counts under `arrivals`. Codex counts
are listed there too but never raise the notice: Codex reports every
conversation over OpenTelemetry, including the ones it keeps no rollout for.
Those are a run started with `--ephemeral`, with any review or subagent it
starts, and Codex's own title, catch-up, memory and approval-review threads.
Their tokens and cost are stored from telemetry; their messages are not. To
keep a review's transcript, run `codex exec review` without `--ephemeral`:
the review is then imported as a subagent of the session that started it.

`amon drift report` lists the sessions. Find where the harness writes a current session's transcript and compare it
with the directories the watcher reads (`amon doctor` lists them). When the
location or file name changed, change the harness adapter's discovery to
match; the watcher then imports the sessions it missed and the finding
closes once half or more of the recent sessions have a transcript. A
transcript that is on disk but matches `AGENTMONITOR_SYNC_EXCLUDE_PATTERNS`
is left out on purpose and is not counted; if the skipped directories cannot
be read, the server logs that once and judges no session. Sessions of fewer than five live
events are not counted either, since a session that never ran a turn writes
no transcript. The rule is in `src/drift/arrival.ts`.

### Input a harness sends is dropped

The notice can also name something a harness sends to the server, with what
became of it: "codex.tool_outcome: 1.8K dropped, not mapped. OTEL log event,
15% of what it sent in 14 days". The server counts every OpenTelemetry log
record, metric data point and event post it receives by name and by what
became of it, and raises a name that is dropped or misread, is not listed as
known, and is a material part of what the harness sends over that route.
`GET /api/v2/harness-drift` lists the counts under `discards`
([contract](../api/README.md#harness-drift)).

`amon drift report` gives the versions that sent the name and what else
arrived on the same route, and says what to change for each case:

- **No parser maps it.** If a mapped name beside it stopped as this one
  began, the harness renamed it: map the new name in `src/otel/parser.ts`.
  If nothing a view shows depends on it, list it in
  `src/otel/known-unused.ts` with a note saying what it is.
- **It names no session.** The parser maps it and found none of the session
  attributes it reads. What follows a colon is the endpoint the request went
  to, or `other` for one the parser does not list. If requests to it belong
  to a conversation, check whether the harness renamed a session attribute;
  if they never do, as with a lookup of the model list, list the name.
- **It has no name.** `(unnamed):` is followed by the instrumentation scope
  the records came under, not an endpoint. If the harness sends its events
  from that scope, the attribute that names an event moved: check
  `src/otel/parser.ts`. If it only writes log lines there, list the name.
  Such a record is dropped as unmapped, or for naming no session when the
  parser reads it as an error by its severity or as an item by the type it
  carries, and each outcome is listed separately.
- **Its token type is not known.** The count is stored as input tokens, so
  totals are wrong until the type is mapped in `src/otel/parser.ts`. The name
  ends in the type.
- **Refused.** For a hook or other event post, the name is the event type and
  the field the contract refused: fix the hook that posts it, or the contract
  in `src/contracts/event-contract.ts`. `(protobuf)` means the sender is not
  set to `http/json`, `(too_large)` means its batches are over the route's
  size limit, and `(unreadable)` means the body held nothing the route reads.
  A sender that names no known harness shows as `other`.

A mapped or listed name clears after a rebuild and `amon service restart`:
the counts made under the old mapping are no longer read, so the count starts
again. A refused name clears within two days of the last refusal. When what
is read from a record changes and no name table does, raise `READ_REVISION`
in `src/drift/ingest-revision.ts` so the old counts stop being judged.

Counts are stored every 15 seconds and when the server stops, and kept for 90
days. Only names are stored, so there is no record to look at afterwards; to
see one, capture what the harness sends with a local OTLP receiver. Trace
spans are not counted. The rule is in `src/drift/ingest-outcomes.ts`.

### Triage a drift finding

```bash
amon drift report
```

It reads the local store and, for one record per finding, the transcript the
finding points at. `--json` gives the same content. Run it on the host whose
app shows the notice: each host has its own store and its own transcripts.
The report names local transcript paths and session ids, so check it before
pasting any of it into an issue or pull request.

- **Findings.** An unknown kind comes with the transcripts that held it most
  recently, the kinds beside it, and the key names and value types of one
  record. A fallen share comes with its rate by version, how many transcripts
  fall short, the record kinds that set those apart, and a record that missed
  beside one that carried the value. Missing transcripts come with their
  sessions. Dropped input comes with its count by version and what else
  arrived on the same route. A key is printed only when it reads as a field name, and no value
  is printed. A short word used as a map key, such as a name, and an id with
  few digits in it still read as field names, which is one reason to check
  the report before sharing it.
  When no record can be shown, the report says how many of the transcripts it
  tried are gone, could not be read (unreadable, or larger than 64 MB), or no
  longer hold a whole record of the kind.
- **Accepted falls.** A fall that is the new normal is recorded in
  `src/drift/dispositions.ts` with the signal, the version the report names,
  a reason and the date, then rebuilt and restarted like a catalog change.
  The version to use is the one in the report's last line for the finding,
  which is not always the version the finding is dated from. That version
  then starts a baseline of its own: the notice clears, and a
  further fall past the margin raises it again. After the restart, run the
  report again and read the entry's level: a version with few records is
  measured together with the versions after it, so confirm the level and the
  versions it was measured over are the ones meant. The report says what each
  entry came to on this store. `no fall here` means the entry does nothing on
  this host; remove it only when every host says so. A share of transcripts
  accepted at half or less cannot be flagged again until it recovers, and the
  report says so. An unknown kind has no entry here, since the catalog is its
  exit, and missing transcripts cannot be accepted.
- **Known-unused kinds.** Each catalog in `src/parser/record-types.ts` carries
  the date its known-unused entries were last checked against real
  transcripts. The report lists a kind whose share of the harness's records
  has at least tripled since, on at least 20 records before and after and 5
  transcripts after. Look at what it holds now, then give it its own date
  under `reviewedKinds`, or move it to `read` with the parser change. Entries
  older than six months are counted, not listed.
- **Dropped input.** For each harness and route, the report gives how many
  records arrived in 14 days and how many were mapped, skipped on purpose,
  and dropped or misread, with how much of that falls under known names. It
  lists the largest names that are not known and not yet material, so a
  growing one is seen before it raises the notice. A line about records
  counted under another build's mapping is expected for up to 14 days after
  an upgrade that changed the mapping. With no such upgrade, it means the
  server has not restarted since the last build.
- **New versions.** The report lists, per harness, the versions the store has
  seen in transcripts that are newer than the one recorded under
  `RELEASE_NOTES_READ` in `src/drift/dispositions.ts`. Antigravity's
  transcripts name no version, so its versions are the installed ones its
  quota readings recorded; a store with no such reading lists none. For
  Antigravity, `agy changelog` prints the notes. Read the harness's
  release notes for that range, looking for changes to hooks, telemetry,
  token accounting, sessions, subagents and where files are written, then
  raise the entry to the newest version read. The data checks catch a format
  change once enough records show it; the release notes are the only source
  for a value that keeps its shape and changes its meaning, and for data
  written somewhere the server does not look.

Check the current state at any time; this is read-only and safe while the server
runs (from a checkout, `pnpm --silent verify probe reclaim --json` also projects
what a compaction would free, without stopping anything; see
[Probing the installed service](#probing-the-installed-service)):

```bash
amon database storage
```

It reports the database, WAL, free-page and search-index sizes. Reading a bloated
search index takes a while, since every page of it is visited. Add `--detailed` to
see SQLite table and index page totals, the largest objects, and historical bloat
candidates. Add `--json` for structured output.

```bash
amon database storage --detailed --json
amon database prune-live-bloat --json
amon database scrub-otel-metadata --json
```

These previews can run beside the writing server. Detailed storage reports
estimated row payload bytes for live projection bloat and compares the recorded
and normalized JSON size for Codex OTEL tool results. A row can qualify for
multiple prune categories. Compaction determines actual file-size recovery.

`prune-live-bloat` defaults to `dangling-codex-turns`, `empty-turns`, and
`orphaned-live`. Pass a comma-separated `--category` list to select categories.
Orphaned rows are identified by database references. Native Codex import twins
require explicit opt-in using `--category codex-import-twins`. Eligibility
requires a matching rollout with equivalent coverage and zero native user or
transcript references. The preview reports excluded twins.

`scrub-otel-metadata` applies the same normalization as new Codex OTEL tool
results. It also replaces Codex ciphertext with size markers in the arguments of
any tool event and in prompt and response text, as ingest now does. It keeps the
event, call outcome, edit statistics, usage, and cost fields. The report includes skip counts when a row cannot be parsed or the
preview limits would discard skill or structured evidence.

Review the preview on the target database. To apply, stop the server and pass
that preview's digest to the same command, using the same categories for a prune:

```bash
amon database prune-live-bloat --apply --expect-digest <sha256-from-preview>
amon database scrub-otel-metadata --apply --expect-digest <sha256-from-preview>
```

Both commands require exclusive runtime ownership, verify the database file
identity when opening it, and recompute the digest inside the write transaction.
If the digest changed, preview again. The apply and derived summary updates
commit together. To rehearse, use an online copy from
[`verify probe snapshot`](#probing-the-installed-service) and point both previews
and applies at that copy with the global `--db-path` flag. Remove the copy after
verification. Historical cleanup is optional after upgrading and can be planned
independently of service startup.

To return free pages to the filesystem, stop the server, then compact:

```bash
amon database compact --backup /absolute/private/path/before-compact.db
```

The command takes runtime ownership, so it refuses while a server owns the
database and a server cannot start partway through. It first writes a validated
backup (the same checks as `amon database backup`, and it never replaces an
existing file), then merges the search index fully, runs `VACUUM`, truncates the
WAL, and runs `quick_check`. The volume holding the database needs about twice the
database's size free for the rewrite, plus its size again when the backup is on
the same volume, and the backup's volume needs room for the backup; the command
checks both before writing anything. On one multi-gigabyte
store it took under three minutes and roughly halved the file. Keep the backup
until the restarted server looks right.

### Historical summary timestamp repair

`scripts/repair-summary-timestamps.ts` repairs only offset-free UTC database-time
fallbacks with matching event/turn lineage. It excludes file-backed/transcript
projections, client-supplied timestamps and ambiguous matches. It changes no
event rows, message counts, payloads or identities. Session start additionally
must match the first source event; this conservative rule can leave old fields
unresolved. It is not a blanket timezone conversion or a replay of ingestion.

Stop all writers and preserve a validated SQLite backup first. Restore that backup
to a disposable file and rehearse there before applying to the install database.
Use absolute paths; preview opens the database read-only and prints only counts
and a candidate digest, not session identifiers or contents:

```sh
pnpm exec tsx scripts/repair-summary-timestamps.ts --db /absolute/database.db
pnpm exec tsx scripts/repair-summary-timestamps.ts --db /absolute/database.db \
  --apply --expect-digest <digest-from-reviewed-preview>
```

Apply re-inventories under an immediate transaction and refuses a mismatched
digest. Any write failure rolls back the whole repair. The digest is a drift
guard, not proof of a backup or writer shutdown; those remain operator duties.
Verify integrity, compare all non-target columns with the backup, and check that
changed values differ only by the UTC marker/ISO separator. A repeated preview
must report zero eligible changes; `unresolvedFields` may remain nonzero. Restart
the newly built runtime afterward so new fallbacks keep their timezone marker.

### Excluded Git cache prune

Preview which cached repository roots and commit rows match the configured
Git exclusions:

```bash
export AGENTMONITOR_GIT_EXCLUDE_DIRS="$HOME/Dev/reference-clones"
amon database prune-git-cache --json
```

Apply the preview to the same database after stopping the server:

```bash
amon database prune-git-cache --apply --expect-digest <digest-from-preview>
```

The command rechecks the preview's repository and commit identities in the
delete transaction. If they changed, run a fresh preview. The prune removes
the selected local commit history and its repository scan records. Cached pull
request records and commit membership have their own lifecycle. A pruned repo
can be scanned again if it is later admitted and a session still points to it.
On restart or manual Git sync, use the same exclusions to keep the selected
repos out of collection.

### Codex stream fragment prune

Before the ingest filter covered `codex.sse_event`, Codex's per-chunk stream
fragments were stored as content-free `response` events, each with a projected
turn. On one store they were about half of all event rows. The ingest filter
stops new ones (see [ARCHITECTURE](ARCHITECTURE.md#events)). This command removes
those already stored:

```bash
amon database prune-codex-fragments --json      # preview, no writes
amon database prune-codex-fragments --apply --expect-digest <digest-from-preview>
```

A row is removed only if it meets all of these:

- it is a Codex OTEL `response` row with no usage or cost;
- its metadata holds exactly `otel_event_name` (`codex.sse_event`,
  `codex.websocket_event`, or its alias `codex.websocket.event`) and a fragment
  `event_kind`.

A row with any other metadata key stays. The apply works in this order:

1. It takes runtime ownership, so it refuses while the server runs.
2. It recomputes the inventory and refuses unless the digest matches the
   preview.
3. In one transaction, it removes the rows and their projected turns and items,
   recounts and re-bounds the affected projections, and rebuilds their trace
   summaries.

Order matters:

1. Deploy the filter first.
2. Stop the service.
3. Take `amon database backup`.
4. Rehearse the apply on a copy of that backup, and check the following against
   the copy before the apply:
   - non-fragment rows are unchanged;
   - Monitor costs are unchanged to the cent;
   - a second preview reports 0 rows.
5. Apply to the live store, then restart.
6. `amon database compact --backup <path>` returns the freed pages.

### Imported Claude usage repair

Until 2026-09-22 the Claude Code importer billed one event per assistant JSONL
line. Claude writes one line per content block and repeats the turn's `usage` on
each, so affected turns were counted two to five times, and cost followed the
tokens. New imports are correct; rows already stored are not, because `event_id`
is per line and dedup skips them on re-import.

`amon costs repair-claude-usage` re-parses the discoverable transcripts and
aligns each stored row to what its line should have contributed. It reports by
default and writes only with `--apply`:

```sh
amon costs repair-claude-usage --json          # preview, no writes
amon costs repair-claude-usage --apply
```

Take a validated backup first (see above). Rows are never deleted: a repeat line
keeps its event and loses only the usage it double-counted, so transcripts,
event history and tool-call projections are unchanged. Re-running finds nothing
further to correct.

The repair also bills each transcript line once when several rows hold it:

- a line stored under both its uuid id and its positional id keeps the uuid row;
- a resumed session's transcript repeats its predecessor's lines with the same
  uuids, and the copy in the transcript it was resumed from keeps the line.
  Resuming copies the whole history, so the source is the transcript whose
  lines all appear in the other; when neither contains the other (the original
  was used again after the resume) both copies are reported as ambiguous;
- a positional id that a transcript and one of its child agents both minted
  belongs to the transcript once every child line that bills something has a
  row of its own. The repair corrects only token and cost columns, so a row the
  child wrote (its timestamp and model) is zeroed when the transcript's line
  bills nothing, and is otherwise left ambiguous rather than given the
  transcript's tokens under the child's provenance.

Later imports keep these decisions. When a re-import would write a line's usage
back onto a row that bills nothing (an append to the resumed transcript, or the
full re-read after an import parser upgrade), it applies the same rule to the
transcripts that hold the line. It leaves the row zeroed when another stored
copy of the line bills it and the repair would zero this one or report the
copies as ambiguous. Otherwise the row is corrected, so a line is never left
unbilled. A date-scoped import, or one of a transcript with malformed lines,
never writes usage onto a row that bills nothing; the next full import decides.
Builds before this rule re-billed repaired copies on re-import, which billed the
turn twice in costs and in the session trace summary. To recover such a store,
upgrade, then run the repair again: the re-billed copies are reported as
`rows_deduplicated` and zeroed, and later imports leave them zeroed.

A row that now bills different, non-zero tokens keeps a reported cost; an
estimated cost is recomputed from the new tokens. On a store older than cost
provenance, the preview classifies unlabelled costs in memory using the same
rules as startup. Applying the repair records the labels before changing usage,
so the classification uses the tokens the cost was written for.

Each turn is billed with the usage on its **last** line. Every line of a turn
repeats its input and cache counts; a main transcript repeats the final output
count as well, but a child agent's transcript records output block by block, so
only its last line is final. The importer refreshes a turn it stored while the
turn was still being written, and the repair brings older rows up to the final
count.

To check imported cost against Claude Code's own accounting, run
`amon costs check-claude-sessions`. It compares each session the statusline
bridge has reported with the imported cost for the same process window; a
ratio a little under 1 is expected, and one near 2 would mean lines are being
counted per content block again. No ratio is given while any imported row in
the window has usage but no cost (an unpriced model), since the sum would skip
it and read low.

`amon costs check-claude-sessions --transcripts` needs no statusline bridge.

- **Source.** It reads the latest `cost-state` line that Claude Code writes into
  each transcript when a process exits or resumes. That line holds the
  session's running cost and tokens per model, subagents included. To tell an
  unimported model from one with no transcript, it searches the session's
  transcripts, including those of agents a workflow started.
- **Window.** A checkpoint has no timestamp. It is cut at the timestamped line
  before it, and starts at its own `startTime`:
  - a resumed process that restores the session's cost state keeps the original
    start;
  - one that does not, starts from zero.
- **Output.** It compares the imported cost in that window per model. A model
  the harness billed but amon holds no rows for is reported one of two ways:
  - **Not in the transcripts:** neither the session's transcript nor its
    subagent transcripts record it in the window. This is usage no transcript
    recorded, such as side requests on a smaller model.
  - **Not imported:** the transcripts record it, so the import missed it. For
    example, the session is excluded by `AGENTMONITOR_SYNC_EXCLUDE_PATTERNS`, or
    it was imported with a date filter.
- **Coverage and rate.** The checkpoint's cost is Claude Code's own price, which
  can disagree with the pricing page. So each model and session also prices
  the checkpoint's own tokens at amon's rates:
  - `coverage` is amon's cost over that figure: the share of the usage the
    harness billed that amon holds;
  - `rate` is that figure over the harness's cost: below 1, the harness bills
    more per token than amon's rate card. Claude Code 2.1.311 bills Sonnet 5.5
    cache reads at 0.1x base input where Anthropic's page says 0.05x, so a
    Sonnet 5.5 session reads a ratio below 1 at full coverage.

  The checkpoint does not split cache writes by TTL, so they take the 1-hour
  share amon stored for that model. A prompt-size tier is chosen per request,
  and the checkpoint holds only totals. So a tiered model (Claude Haiku 5.5,
  for example) is priced only while its total prompt stays within the lowest
  threshold, where no request can have crossed it. Past that, it reports no
  coverage, and neither does its session. A model with any Fast-mode request is
  left unpriced for the same reason.
- **Scope.** It reads only the newest `--limit` top-level transcripts, and
  writes nothing.

`amon costs check-sessions [--source claude-code|codex|antigravity|all]` asks
the same question of every source at once. Each source is checked against the
total its harness records itself:

| Source | Instrument | Unit | Expect |
|---|---|---|---|
| `claude-code` | the `cost-state` checkpoint above | dollars | a little under 1 |
| `codex` | the thread total on the rollout's last own `token_usage_record` | tokens | exactly 1 |
| `antigravity` | none: it records no total of its own | | |

- **Statuses.** A session that cannot be compared is named, not left out:
  - `no_checkpoint` and `no_cut` for Claude;
  - `no_thread_total` for a Codex rollout from before 0.154;
  - `not_imported` when amon holds no import rows for it.
- **Summary.** Each source reports how many recent sessions were checked, and
  the minimum, median and maximum ratio. Claude also reports the spread of
  `coverage`, and each Claude row carries `coverage` and `rate_ratio`.
  `--json` adds each session's row, with Claude's per-model split under
  `detail`.
- **Reading a Codex ratio below 1.** On a rollout still being written, it is
  the import's lag, and the next import closes it. On a finished one, it is
  usage the import did not bill. The per-request import (see ARCHITECTURE)
  bills every request Codex recorded.
- **Scope.** It reads the newest `--limit` sessions per source and writes
  nothing.

The repair also fills in the 1-hour part of each row's cache writes. Claude
transcripts split each request's cache writes into a 5-minute and a 1-hour part
(`message.usage.cache_creation`), and the 1-hour part bills at 2x input rather
than 1.25x. Rows imported before schema v15 carry no split, so they bill every
cache write at the 5-minute rate. The repair takes the split from the transcript
and re-estimates an `estimated` cost; a reported cost is kept. Token totals do not
change. `rows_split_1h` counts these rows, and `cost_reclaimed_usd` is net, so it
goes negative when the raised costs outweigh the reclaimed ones. A row whose
transcript records no split, or whose transcript is gone, is left as it is.

Applying also re-derives `session_trace_summary` for every repaired session:
that rollup stores its own token and cost totals, the trace-quality API and
warehouse export read it directly, and startup backfill skips rows already at
the current projection version.

Two classes of row are reported rather than repaired, because neither has an
unambiguous source:

- `rows_without_transcript` — the file is gone. Event history outlives its
  transcripts, and a missing source is not evidence of anything.
- `rows_ambiguous` — transcripts disagree on what an `event_id` holds. A
  child-agent transcript embeds its parent's `sessionId` and positional ids
  derive from (session, line index), so parent and child collide on the same
  line number. The id is the parent's once the child's line has a row of its
  own; until then the row may be the child's only record. A row the child
  wrote also stays ambiguous when the parent's line bills something.

Repair matches a stored row under either identity scheme: the current id,
derived from the transcript line's own `uuid`, and the positional id every row
imported before that change still carries. A row keyed the old way is therefore
still repairable.

Recovering child-agent usage that the old id scheme dropped is a separate step,
and it must precede the repair:

```sh
amon import --source claude-code --force   # recover, then repair
```

`import_state` records those transcripts as seen, so only `--force` revisits
them. The same holds for transcripts restored from a backup to their original
paths: `import_state` still has each one at the hash it was imported with, so
restore first, then force the import. Expect totals to **rise** here: this
imports events that were never stored, and it gives dropped child lines the
rows of their own that let the repair settle their collisions.

Both were exercised on a local store on 2026-09-22, after a validated backup and
a full rehearsal on a copy of it. Expected shape, which is what to check against
your own run rather than a specific total:

- the forced import bridges the overwhelming majority of events as duplicates
  and imports only the child-agent rows that the old scheme dropped;
- the repair corrects roughly one matched row in six, reclaiming the usage those
  repeat lines double-counted, and re-derives a summary per affected session;
- a second run of either is a no-op, and `PRAGMA integrity_check` stays `ok`.

Both ran safely with the server live, so stopping it is not required; a backup
still is.

The repair cannot reach two classes of row, so a repaired database still carries
inflated historical cost that no local evidence can settle. The report counts
them separately: `rows_ambiguous` (transcripts that disagree on an id)
and `rows_without_transcript` (the source file is gone). On the store used
above the second class was the large majority of pre-fix imported rows —
unrepairable evidence typically outnumbers repairable by several times over,
because event history outlives the transcripts it came from.

### Imported Codex usage repair

The Codex usage repair covers stored rows from earlier importer defects:

- **Copied subagent history.** A `thread_spawn` subagent's rollout can open with
  a copy of its parent's history, with the parent's cumulative token counters
  and file edits re-stamped at spawn time. Each copied counter was billed again,
  so affected subagents imported hundreds of times what Codex's own OTEL saw.
- **Rewritten rollouts.** Import ids are positions in the rollout. When Codex
  rewrites a rollout, the ids move. Insert-only import left the old rows
  alongside the new ones, and a model refresh wrote the file's cost onto stale
  tokens.
- **Paginated or reverted history.** A continuation can retain the native thread
  id while referencing a bounded prefix of another physical rollout. Parsing its
  counters from zero billed historical usage again; reconciling each physical
  file separately could also replace another member's requests. A revert removes
  conversation history, but does not undo the bill for the discarded requests.

Import now reconciles a native session's complete discoverable rollout family in
one transaction. Ancestors initialize each member's accounting; only its own
requests are emitted, including genuinely billed old suffixes outside the current
conversation. A subagent is billed from its first own turn (see ARCHITECTURE).
Rows already stored can be reconciled with the same path through the repair:

```sh
amon costs repair-codex-usage --json            # preview, no writes
amon costs repair-codex-usage --apply
```

`--apply` takes runtime ownership, so it refuses while a server owns the
database, and a server cannot start partway through.

Compaction requests were unbilled until 2026-10-26. Codex's cumulative
`token_count` leaves them out. Rollouts from Codex 0.154 onward record each
request in a `token_usage_record`, and each `compacted` line names its request.
The import now bills them (see ARCHITECTURE), and the repair adds them to
sessions stored earlier as `compaction` rows.

Since 2026-10-27, a rollout recorded per request from its first request is
billed one row per request instead of one per counter step. The repair moves a
session stored from the counter to per-request rows. Both the counter rows it
removes and the request rows it adds are classed `instrument_switch`, so the
preview shows the switch apart from real orphans. The session's token total is
unchanged, apart from requests the counter had left out. A compaction already
stored keeps its row, because both paths key it by `response_id`.

It reconciles each discoverable native session once through the importer's own
family path, so a repaired session is what a fresh complete import would store.
The preview compares the planned rows to the stored rows in memory. A forced
parse of an isolated raw leaf cannot establish inherited accounting or complete
ownership. Use this command for event usage and `amon sync sessions --source
codex --force` for the separate browser projection, with complete source families
available to both.

**Procedure:**

1. Take a validated backup (see above).
2. Rehearse on a copy. Also copy the source `sessions` tree and `config.toml` to
   a scratch Codex directory, keeping all physical members and referenced
   prefixes, including compressed files. Preview and apply must read identical
   bytes. Then run:

   ```sh
   amon database backup --output <private-dir>/rehearsal.db
   AGENTMONITOR_DB_PATH=<private-dir>/rehearsal.db \
     amon serve --port 3999 --no-import --no-watch --no-portless
   ```

   Record `/api/v2/monitor/stats` overall and with `?agent=codex` after this
   first startup, which prices any missing costs on the copy. Stop the server.
   Then run the preview and the apply with `--codex-dir <scratch>`, restart the
   server, and read the same endpoints again. Require no failed sessions,
   unclassified rows, counter mismatches or unverified history totals before
   proceeding; inspect the other exceptions below separately.
3. Stop the live server and verify its port is free. A rollout that grows
   during the apply is reconciled again by the next import, but the Monitor's
   stats cache only resets on restart.
4. Back up the live database again, then preview it and compare the preview
   with the rehearsal. Then run `--apply`, restart the server, and check that a
   second preview reports no changes, no failed sessions, no unclassified rows,
   no counter mismatches and no unverified history totals. Check both current
   and historical usage windows: inherited cost must not move to the continuation
   date, and reverted requests must retain their original costs and timestamps.

**Reading the report.** Each changed row is classified by the evidence it
carries:

| Class | Meaning |
|---|---|
| `copied_history` | a parent's row, dropped from a subagent |
| `orphaned` | an id the rewritten rollout no longer produces |
| `refresh_drift` | stale tokens under a cost that already matches the file |
| `repriced` | same tokens, cost from older rates, or from the turn's model where the request names its own |
| `subagent_model` | a subagent's session model, moved from its parent's first turn to its own |
| `annotated` | only non-usage fields differ |
| `compaction` | a compaction request Codex recorded but left out of its counter |
| `instrument_switch` | a counter row replaced, or a request row added, as a session moves to per-request billing |
| `rollout_history` | a stored row updated or removed when the native session's physical rollout family is reconciled |
| `appended` | new usage since the last import |
| `unclassified` | none of the above |

**Do not apply with failed sessions, unclassified rows, counter mismatches or
unverified history totals.** Check these report fields and outside instruments:

- `sessions_failed` must be empty. Missing, ambiguous or invalid history sources
  fail closed for their native session; its existing rows stay stored.
- `history_sessions_checked` counts changed paginated sessions with a native
  total available for each physical member's own span. The check sums those
  spans, preserving billed reverted suffixes rather than comparing the whole
  ledger with only the current conversation's final counter.
- `history_totals_unverified` must be empty. It names changed sessions whose
  available source totals cannot establish that physical-span conservation.
- `counter_mismatches` must be empty. Each changed session's repaired usage is
  compared with Codex's own total for it. For a single ordinary rollout:
  - the thread total on its last `token_usage_record`, for any session whose
    rollout has one (Codex 0.154+, counted in `thread_sessions_checked`). This
    includes subagents, because the total counts only the thread's own
    requests;
  - otherwise, for a plain session, the final cumulative counter.

  Exceptions:
  - Rollouts whose counter restarts mid-session are counted in
    `counter_sessions_reset` and skipped, because their final counter
    understates what was billed.
  - A session holding a compaction the import could not bill is named in
    `compaction_sessions_unbilled`, whichever instrument checks it. It is left
    out of the total check, because its total is not expected to match.
- `subagent_otel` compares each changed subagent that has no thread total with
  Codex's per-request OTEL, before and after. `otel_ratios_moved_away` must be
  0. OTEL is the weaker instrument where a thread total exists. On 2026-10-26 it
  missed a request in a subagent that Codex itself recorded: after billing
  compactions, that subagent's import equalled its thread total exactly and
  read about 1.02× OTEL.

A rollout that does not name its model is attributed to the `config.toml`
model. The repair keeps the model already stored for such rows, because
today's config says nothing about an older session.

**What to expect in the Monitor:**

- The Codex Monitor total changes by the import change plus the change in
  counted OTEL rows. Deleting rows can move a session's latest import timestamp
  earlier, and the OTEL rows after it then count again.
- Other agents are unchanged.
- Usage rows can move to other days as they take back their rollout
  timestamps.

A session whose rollout is gone is counted in `sessions_without_rollout` and
left as stored. An ordinary rollout that cannot prove which session it owns, or
that has a line that does not parse, is counted in `sessions_unreconciled` and
gets insert-only import as before. A paginated family's missing or invalid
referenced prefix, including malformed source records, instead fails without
replacing any stored rows; normal import reports the error too. A failed session
rolls back on its own. It is listed in
`sessions_failed` and the CLI exits with partial success. Restore or resolve the
source problem before rerunning.

Synthetic regression coverage validated on 2026-11-11 exercises bounded prefixes,
both discovery orders, forced and unchanged reruns, appends, native request records
before the next counter, missing-prefix preservation, and repair idempotence.
These checks validate the supported source contract; they do not migrate existing
browser aliases or replace the rehearsal on the target database.

**Measured shape.** This was rehearsed on 2026-09-24 against a copy of a local
store and a snapshot of its rollouts:
- the changed subagents moved from 140–810× OTEL to 0.976–0.994×;
- every changed plain session landed on its rollout's own counter, apart from
  the few whose counter restarts mid-session, which that check skips;
- the Codex Monitor total fell by about 45%;
- a second apply changed nothing.

### Imported Antigravity usage repair

Antigravity rows imported before the Slice 1/Slice 2 descriptor and reader
fixes carried three defects:

- **Inflated input tokens and costs.** `ModelUsageStats` field 1 (the internal
  `.exa.codeium_common_pb.Model` enum) was added into `tokens_in`, and
  `cache_write_tokens` (field 4) was omitted.
- **Misplaced generation timestamps.** Generations without an explicit
  `ChatStartMetadata.created_at` inherited the conversation's first step
  timestamp instead of joining `CortexStepPlannerResponse` by `message_id` /
  `provider_assigned_message_id` or staying unattributed (`client_timestamp`
  unset).
- **Ordinal generation IDs.** `gen_metadata` rows were keyed as ordinal `gen:i`
  rather than stable `messageId` / `providerAssignedMessageId` / `gen_metadata.idx`
  identities.

Because those legacy rows already hold `import-agr-*` IDs in SQLite, normal
insert-only imports skip or leave older rows alongside newer IDs. Reconcile
them atomically from the conversation `.db` files with:

```sh
amon costs repair-antigravity-usage --dry-run --json   # read-only preview
amon costs repair-antigravity-usage --apply
```

Options:

- `--dry-run` (also the default when `--apply` is omitted): previews changed
  sessions, row mutations, legacy ID migrations, and before/after token and cost
  totals across changed sessions using a read-only connection.
- `--apply`: takes exclusive runtime ownership on the database (refusing while
  `amon serve` runs against that database), migrates legacy ordinal `gen:i` rows
  and removes preexisting duplicates under stable `gen:msg:<messageId>` /
  `gen:pmsg:<providerAssignedMessageId>` / `gen:idx:<idx>` IDs, rewrites usage,
  model, project, cost, `cost_source`, `client_timestamp`, and metadata, updates
  `sessions` bounds/lifecycle (`reconcileAntigravitySessionLifecycle`), refreshes
  `session_trace_summary`, and records the current shared WAL-aware
  `import_state` hash only when every row the importer reconciles (steps
  included) already matches the conversation, all in a single per-session
  transaction. Otherwise the next import or watcher pass re-reads the
  conversation and brings the remaining rows up to date.
- `--antigravity-dir <path>` and global `--db-path <path>` target an isolated
  source root or database snapshot.

Missing conversation databases are counted in `sessions_without_source` and left
untouched; databases that are corrupt, missing the `gen_metadata` table, or locked
past bounded read retries are counted in
`files_unreadable` and preserve stored rows. If any session transaction fails, that session rolls back
and appears in `sessions_failed` with partial-success exit status while
completed sessions commit cleanly. Restart the AgentMonitor server after
`--apply` so the Monitor refreshes cached stats. Rehearse `--dry-run --json` and
`--apply --json` on a disposable `amon database backup` snapshot first and
confirm a second `--dry-run --json` reports `sessions_changed: 0`.

### Project name repair

New sessions are named after their repository (see FEATURES). Rows stored
earlier carry the old names: the working directory's basename for events,
Monitor sessions and Codex browser rows, and a decoded folder name for Claude
browser rows. `amon sessions repair-projects` re-derives each session from its
transcript or Antigravity `conversation_summaries.db` (supporting `--claude-dir`,
`--codex-dir`, and `--antigravity-dir`) and renames those rows; event and
session rows change only where they still carry the old basename. It reports by
default and writes only with `--apply`:

```sh
amon sessions repair-projects --json            # preview, no writes
amon sessions repair-projects --apply
```

Take a validated backup first, and restart the server afterwards so the
Monitor's cached totals pick up the names. Re-running finds nothing further to
rename.

Sessions whose transcript is gone keep their names, since nothing is left to
re-derive them from. To rename or clear those by hand, pass `--names` a JSON
object from each stored name to its new name, or to `null` for no project. It
matches whole names only, changes events, Monitor sessions, browser rows and
trace summaries alike, reads no transcripts, and previews until `--apply`. A
new name may not also be a stored name in the same list (a chain or a swap);
run those as separate lists:

```sh
echo '{"feed-code-coverage-backfill-feed-2026-05-05": "feed", "tmp": null}' > names.json
amon sessions repair-projects --names names.json --json   # preview, no writes
amon sessions repair-projects --names names.json --apply
```

### Pricing a newly released model

An unpriced model bills as **$0**, not as an error, and its rows keep a NULL
cost. To catch one early, the app header shows an **unpriced models** notice,
`/api/health` lists them under `pricing.unpriced_models`, and the server log
warns once per new set; each covers usage from the last 7 days. Add the rate
from the vendor's live pricing page, never from a multiplier: recent models
break the usual cache ratios. Rates load once from the build, so a pricing update reaches the server
only with a rebuild and restart, and every `amon serve` startup prices those
NULL-cost usage rows before it starts accepting requests. Adding a model therefore
needs no manual backfill. A one-shot command does the same thing without a restart:

```bash
amon costs recalc --missing-only --dry-run --json   # report what would be priced
amon costs recalc --missing-only                    # apply
```

### Cost provenance and correcting a rate

Each stored cost records its `cost_source`. `reported` is the producer's own
figure: a captured benchmark bill, Claude Code's cost attribute or cost metric,
or any cost an API client sends. `estimated` came from our pricing tables. A
recalc only ever rewrites `estimated` rows and fills NULL ones. It never touches
`reported`. When a published rate turns out to be wrong, fix the table and run
a full recalc:

```bash
amon costs recalc --dry-run --json   # preview rates and provenance without writes
amon costs recalc
```

The recalc re-derives the cached trace summary of every non-benchmark session it
changes in the same transaction, so a failed run rolls back whole.

Cost rows written before provenance was recorded are labelled on first startup
(or by a recalc). Producers that never send a cost (the Codex and Antigravity
importers) are estimates. Benchmark costs are reported. Elsewhere
a stored cost equal to the tables at the event's time is taken as an estimate
and any other as reported. Ambiguity resolves toward `reported`: a mislabelled
estimate just stays stale, while a mislabelled reported cost could be
overwritten.

## Trace-Quality Reclaim

The lean trace-quality model no longer uses the old persisted trace, observation,
score, prompt, and projection tables. Existing databases retain them until the
operator runs the explicit reclaim:

```bash
pnpm reclaim:trace-quality --dry-run
pnpm reclaim:trace-quality
```

The live command drops the obsolete derived tables and runs `VACUUM`; it may need
temporary free space comparable to the database and a brief exclusive lock. It is
never run during normal startup. Source events and session-browser rows remain
untouched, while `session_trace_summary` and `trace_quality_export_state` remain.

## Aggregate Warehouse Export

`amon warehouse publish` optionally publishes content-free
`session_trace_summary` rows to AgentMonitor's own Postgres schema. Normal startup,
ingestion, imports, and the local UI do not require Postgres.

```bash
amon warehouse publish --dry-run --json
AGENTMONITOR_WAREHOUSE_DSN=postgresql://... amon warehouse publish
```

The live path upserts one row per `(account, session_id)` and records a publication
lineage row. Re-publication does not retract a warehouse row when local data is
later deleted, but it does delete the account's rows for session ids that a row
it publishes supersedes (a Codex rollout alias of a session published under its
UUID). `--dry-run` reports how many it would retract, using a read-only local
connection. If trace summaries are missing or stale, it warns that backfill is
pending and plans from the summaries already stored. It needs no DSN and opens
no Postgres connection.
`--min-batch` prevents accidental tiny publishes but is not a privacy threshold.
Changing the account label can duplicate BI identity and emits a warning.

The mapped row is restricted to the content-free allowlist described in
[trace-quality.md](trace-quality.md). Langfuse trace/eval depth remains a separate
deferred path.

## Performance Measurement

`pnpm bench:usage` measures the complete running-server Usage overview path,
including JSON serialization and validation. It separates warmup from measured
samples and can enforce a locally chosen `--max-median-ms` when the machine,
database snapshot, and date range are named. The repository has no universal
latency constant.

Use the workspace measurement guide before making a decision from a benchmark.
Record the entrypoint, dataset/window, host, warmup policy, sample count, and
whether the server was source or built.

## Verification

### Disposable compiled-app verification

The development-only `pnpm verify` CLI provides known fixtures, browser checks,
and inspectable evidence. Build first; the driver uses `tsx`, but the application,
watcher, schema, queries, and frontend come from the compiled outputs. See the
[pilot framing](../design/2026-10-01-verification-cli-pilot-design.md) for goals and
extraction criteria. `pnpm verify --help` owns exact syntax and exit codes;
`pnpm --silent verify list --json` is the executable workflow map.

```bash
pnpm build
pnpm test:browser-runtime # requires patched installed Google Chrome
pnpm --silent verify run live-session --json
pnpm --silent verify run usage --json
pnpm --silent verify run antigravity-live --json
pnpm --silent verify run harness-drift --json
```

Each one-shot run starts its own loopback app and stops it after verification,
failure, or handled interruption. Live verification appends a synthetic Claude
JSONL message and observes the real watcher, projection, API, and browser update
without a reload. Usage verification seeds 1,000 events plus session metadata,
checks independently known totals, and changes the browser's project filter.
It tests aggregation/rendering, not usage ingestion or real provider pricing.
Antigravity live verification seeds a WAL-mode conversation database,
`conversation_summaries.db`, and `transcript_full.jsonl`, verifies Sessions list,
detail, nested subagent lineage, search, Usage, and Live/Monitor views, then
commits a live WAL-only step and generation update and observes both the Live
browser stream (without reload) and updated Usage totals.
Harness-drift verification plants a known record with a new key, then a record
kind no parser knows, in one transcript per harness, then a Claude Code
version whose assistant turns carry no token usage, then Claude Code sessions
reported through hooks of which most have no transcript, then an
OpenTelemetry batch whose event name no parser maps, sent over HTTP beside a
name listed as known. It runs the compiled tally after each and checks
`/api/health`, `/api/v2/harness-drift`, `amon drift report` and the header
notice in the open page. The host starts the tally, the write of the ingest
counts and the stats message itself, so the server's own schedule for them is
not covered; `tests/ingest-outcomes-timer.test.ts` and the shutdown test in
`tests/cli-runtime.test.ts` cover the write.

For exploration, `pnpm --silent verify start --json` returns a URL and session
directory. Open that URL with ordinary browser tools; `advance <directory>` adds
a synthetic transcript message. `run <scenario> --session <directory>` checks
that instance and leaves it running. `inspect <directory>` reads evidence or
queries session state; `stop <directory>` confirms shutdown and is repeatable.
Control uses a session-specific local token, not a stored PID. Concurrent runs
against the same session are refused. If a runner is forcibly killed, stop that
session and start another rather than bypassing its stale lock.

The host uses a disposable SQLite database and explicit fixture directories,
without inheriting application overrides or provider credentials. It expires
after one hour. This exercises `createApp` and the watcher, **not** full
`amon serve` startup, Portless, external hooks, provider authentication, or the
installed service. It is not an OS sandbox for arbitrary code. Keep exploration
to synthetic inputs; evidence may contain anything submitted to this instance.

Every run writes schema-versioned `result.json`, API observations, browser logs,
screenshots, and a Playwright trace when available. It identifies the Git revision
and dirty state, hashes of compiled trees/verifier/benchmark/lockfile, browser,
host, individual checks, errors, and cleanup status. Builds changed since session
start are refused; source freshness is not inferred from a build hash. Rebuild
before testing a source change, then start a new session. Missing prerequisites
are `blocked`; later checks remain `not_run`. A green result covers only the
named workflow and build. Inspect the recorded paths or use
`pnpm exec playwright show-trace <trace.zip>`.

Usage records endpoint warmups and five measured samples using the existing
benchmark, separately from single browser navigation/filter-to-asserted-card
observations. Browser timings include automation overhead and are not statistical
latency estimates. There is no default performance gate. Optional usage thresholds
apply to the API median and browser filter sample; choose them for a named host
and fixture, not as a production guarantee.

Sessions and evidence live under the OS temporary directory with owner-only
access. Stopping releases processes, ports, watchers, and database handles;
it deliberately retains files so failures remain inspectable. Copy evidence you
need to keep, then remove the exact stopped session/evidence directories when
finished. There is no promised OS retention interval or automatic disk quota.
Runs have a two-minute deadline; a hard-killed runner may leave its host until
the one-hour expiry. Startup failure logs remain at the path in the error.

### Browser interaction checks

The `e2e/ui-*.spec.ts` Playwright specs drive the built `/app/` (`frontend/dist`) in
Chrome and assert how an interaction behaves, not only what it shows. The server
side runs from source. Each file seeds its own temporary database through
`e2e/isolated-db.ts` (which also moves the hook and execution spools there),
serves it with `createApp()` on an OS-assigned loopback port, waits for its fixture to render, and removes the directory afterwards. They
never touch the installed service, its database, or port 3141.

```bash
pnpm build
pnpm exec playwright test --project=chromium e2e/ui-*.spec.ts
```

| Behavior | Entry point | Spec | Expected outcome |
| --- | --- | --- | --- |
| Popover opens from its trigger | Monitor: Tokens breakdown (left), Quota (right) | `ui-motion` | `transform-origin` is the trigger-side top corner; `opacity` and `scale` transition from `0`/`0.95` over 140ms with the ease-out curve |
| Reduced motion | Same popover with `prefers-reduced-motion: reduce` | `ui-motion` | The panel opens at rest and `document.getAnimations()` is empty |
| Disclosure turns and reverses | Sessions viewer: a message's Thinking toggle | `ui-motion` | One glyph node rotates to 90deg; a second click mid-turn reverses from its current angle; `aria-expanded` follows |
| Small controls have 24px targets | Analytics `ⓘ`; Monitor status dot and Tokens; viewer coverage button | `ui-hit-targets` | Every edge and corner point of the 24px box centred on the control hits it; the `ⓘ` still draws 20px and opens from a click 1.5px outside it |
| Activity map has no dead gaps | Sessions viewer at desktop width | `ui-hit-targets` | The midpoint between two drawn bars hits one of the two bucket buttons |
| Search accepts what people type | Sessions search box; the jump palette | `ui-search-input` | A hyphenated file name, a branch name and an unmatched quote each return their match and no syntax error |

Timing assertions read the page's own animations one frame after a click made
inside the page, so they do not depend on automation latency. Each check fails on
a build without the behavior; rebuild before rerunning after a source change.

### Probing the installed service

`pnpm --silent verify probe <name> --json` investigates the real install rather
than a fixture. By default it reads the database of the globally linked `amon`
(its checkout's `data/agentmonitor.db`); `--db <path>` names another file. See the
[pilot framing](../design/2026-10-01-verification-cli-pilot-design.md) for why
probes may read it and the rules they follow.

```bash
pnpm build
pnpm --silent verify probe health --json                     # build/staleness, listener, DB and WAL sizes
pnpm --silent verify probe ingestion --json                  # import/watcher state of discoverable conversations
pnpm --silent verify probe monitor-stats --agent codex --json # per-statement timing and query plan
pnpm --silent verify probe outcome-comparison --json          # controlled (project, size) cost-per-outcome comparison
pnpm --silent verify probe quota-forecast --json             # quota coverage and conditional pace backtests
pnpm --silent verify probe plan-yield --json                 # API-rate dollars per quota window, per plan, and unexplained quota movement
pnpm --silent verify probe snapshot --json                   # disposable copy for probes that write
pnpm --silent verify probe resync <transcript.jsonl|conversation.db> [--db <snapshot>] --json
pnpm --silent verify probe plans --db <snapshot> --index-sql 'CREATE INDEX ...' --json  # index impact
pnpm --silent verify probe hotspots --db <snapshot> --json   # slowest reads behind the routes
pnpm --silent verify probe layout --db <snapshot> --json     # column heights of each page's panel layout
pnpm --silent verify probe reclaim --json                    # what database compact would free
pnpm --silent verify probe index-audit --json                # which events indexes statements still need
pnpm --silent verify probe readers --db <snapshot-file> --json  # digests of what every payload reader serves
pnpm --silent verify probe pipelines --db <snapshot-file> --corpus <corpus-dir> --json  # content-free digests across 10 Contract tables in clean, incremental, steady modes
pnpm --silent verify probe subagent-links --json             # subagent link coverage and why the rest are unlinked
pnpm --silent verify readers-compare <evidence-a> <evidence-b> --json  # exit 0 when two readers runs match
pnpm --silent verify pipelines-compare <evidence-a> <evidence-b> --json  # exit 0 when two pipelines runs match with zero steady writes
```

Read probes open the database `readonly` with `query_only` in a child process
that is killed, with anything it started, at its deadline (`--timeout-ms`
overrides the per-probe default), so a slow statement cannot hold a WAL snapshot
open indefinitely. `resync` writes
only to a fresh scratch database, removed afterwards, or to a snapshot directory
created by `probe snapshot`; any other `--db` is refused. A snapshot needs free
temporary space of twice the database size and stays until you remove its
directory; one that fails or is interrupted mid-copy is removed. Re-sync needs a
transcript of at least two lines, one kept and one appended. It reports whether
the append continued from the first sync's checkpoint (`end_to_end_parses`)
and, among the phases, how long parsing only the appended lines takes
(`resumed_parse_ms`) beside a whole-file parse (`parse_ms`).

`quota-forecast` reads `provider_quota_bucket_history` without contacting a
provider. Its `measurements.bucket_history` summarizes the new collection;
`measurements.series` reports each provider and bucket separately, including
count-only and disabled pools. `measurements.legacy` describes retained
`provider_quota_samples` as coverage only. Legacy rows never become fallback
forecasts and are not added to per-pool observation counts. All reads share one
read transaction; the probe does not migrate or alter its target.

Each pool is divided into chronological segments. Collection failures, gaps,
missing buckets, changed source/version/account/plan, shifted reset timestamps,
and changed quota kind interrupt comparability. Returning to an earlier account
or reset value does not reconnect earlier observations. Account identities are
used for separation without emitting stored account keys. Missing account or
source identity blocks models by default; unknown plan/version metadata remains
explicit. For a provider known to use one account throughout the retained history,
opt in with `--assume-single-account claude`; repeat the flag for another provider,
for example `--assume-single-account antigravity`. Supported names are `claude`,
`codex`, and `antigravity`. Assumptions apply only to selected providers and only
in this read-only analysis. `observations.account_scope` records the selections
and observed identity counts; affected segments and current scenarios warn
`assumed_single_account_per_provider` while their account remains null. If a
provider has multiple observed identities anywhere in retained bucket history,
its unknown-account segments stay blocked with an explicit conflict reason;
known-account segments keep their ordinary eligibility. Existing identity, reset,
source, and collection boundaries are never joined, and history is never rewritten.
Unobserved account switches cannot be detected. The collector retains one current
snapshot per provider; concurrent login profiles are not collected separately.
Count-only and disabled pools retain coverage but receive no percentage forecast.

Conditional scenarios compare persistence (hold the last usage percentage), the
most recent hour's slope (at least 45 minutes between retained endpoints), and
usage divided by elapsed time in the quota window. Current scenarios require a
reading within the probe's 15-minute tolerance from the latest still-open segment.
This is an analysis tolerance, not a collector-liveness check or each provider's
source-specific dashboard freshness limit. An older eligible segment is
never substituted after a failure, disabled pool, or other ineligible latest
reading. A missing rate stays null. Values above 100 mean projected demand would
exceed the allowance, not that more allowance is available.

`plan-yield` reads the same history with the same segments and account rules
(including `--assume-single-account`) and joins each quota cycle with the store's
usage events inside the observed span. Per provider, pool and plan it reports
each cycle's movement, movement no local usage explains, API-rate dollars, tokens
and model mix, dollars per 100% of explained movement (the headline) and of all
movement (the floor), how the window ended and the observed fraction; then a
count, median and range across included cycles, with windows used elsewhere and
windows with materially unpriced usage counted apart. `--plan-prices PATH` names the
[plan price file](plan-prices.md); without it the probe uses the caller's
`AGENTMONITOR_PLAN_PRICES_PATH`, else the installed checkout's
`config/plan-prices.json`, and `observations.plan_prices_source` says which.
`observations.definitions` defines every measure, and the
[plan value design](../design/2026-12-18-plan-value-design.md) records why.
The analysis lives in `src/usage/plan-yield.ts`, the same code Analytics →
Usage → Plan value, `GET /api/v2/usage/plan-value` and
`amon usage plan-value [--date-from <date>] [--date-to <date>] [--json]` run.
The product read differs only in scope: it reads the history and usage for the
requested days (default the last 30) plus an eight-day lead on each side, and it
treats each provider as one account unless two are observed, where the probe
reads the whole history and needs `--assume-single-account`.

Backtests use only actual endpoints at or before each cutoff and keep cutoff
and outcome in the same segment. They compare all three methods on identical
eligible pairs, with an outcome observed within 15 minutes before reset, and
report exclusions. This outcome is a proxy for the reset-time total; exhaustion
timing is not validated. A later failure can close a segment without invalidating
an earlier prediction whose inputs and outcome were inside that segment.

Compressed holds retain first/last timestamps, observation counts and maximum
poll gaps, but not every polling time. A future interval endpoint cannot be
clipped to a historical cutoff to invent an observation. Final counts and gaps
are coverage diagnostics, not proof that exact intermediate observations were
available at that cutoff. Exact reset changes remain distinct, without claiming
independent quota cycles. Backtests consequently select retained endpoints and
do not establish general forecast accuracy.

A successful probe (`status: observed`) means the evidence was read, not that
forecasting is ready. Blockers, missing rates, and zero eligible comparisons are
explicit; zero comparisons does not mean zero error. No method is automatically
selected or presented as a calibrated Monitor forecast. The probe changes
neither the dashboard nor stored telemetry.

`plans` measures an index's effect before it ships. On a snapshot it runs the
compiled app's startup migrations, creates the `--index-sql` candidate (or uses an
existing `--index NAME`), drives a built-in list of read routes, and records
each statement that touches the index's table. It compares plans with the index
present and with it dropped inside a rolled-back transaction, then times and
reports the statements whose plans change. Use it to find
regressions elsewhere, not only the read the index targets. It reports truncated
SQL and plans, not results; the route list is a sample, so a statement reached
only by other routes or by writes is not compared. Both this probe and `hotspots`
save the statements they recorded, with their parameters (identifiers such as
session ids), to `sql-corpus/routes.jsonl` in the evidence directory for
`index-audit`. Like
`resync`, it refuses any `--db` that is not a snapshot from `probe snapshot`.
`--index-sql` accepts exactly one `CREATE INDEX` or `CREATE UNIQUE INDEX`
statement, parsed by SQLite before execution; SQL scripts and other operations
are rejected. It must create a new index in the snapshot's main database. Use
`--index` to compare an existing index, including one already shipped by startup
migrations.

`hotspots` finds where reads spend their time. It drives the same routes on a
snapshot, records every distinct read statement they run, on any table, and then
times (three warm runs) and explains each one on a read-only connection. It lists
the 25 slowest, each with its route, truncated SQL, plan, and hints from the plan:
`aggregate_row_lookups` (a count or sum whose index does not cover the columns it
filters, so every match costs a table lookup), `row_lookups`, `temp_btree`, and
`full_scan`. The hints rank what to look at; they are not verdicts. Run it after an
index or query change, and when a route is slow but its own statements look fast in
isolation. The same snapshot and route-list limits as `plans` apply.

`layout` checks that a page's side-by-side columns of panels stay about the same
height. It runs the compiled app on a snapshot, opens Monitor, Sessions, each
Analytics view except Insights, and Benchmarks in a browser at 1440 and 1920 px,
waits until no read is in flight and three measurements agree, and measures every
grid marked `data-balanced-columns`: each column's height and each panel's. A
layout whose shortest column is under four fifths of its tallest is listed under
`measurements.uneven`. The CLI exits 1 on an uneven layout, on a page that did
not settle or had a read fail (`measurements.unmeasured_pages`, with the reason
in `observations.failed_pages`: a panel whose read failed renders a short error
block, not itself), and when it measured no layout at all, and names each under
`errors`. `observations.layouts` holds every
measurement, so the panel to move is visible. Panel heights depend on the data:
run it on a snapshot of a real store, at the default range (no `--from`/`--to`),
after adding, removing, moving or resizing a panel on a marked page. Panel heights differ
between stores, so when agentmonitor runs on more than one machine, measure on a snapshot from
each. A fixture
store shows whether the probe works, not whether the layout is even. A grid
without the marker is not measured; DESIGN.md → Layout language says which
grids carry it.

Both probes report `attempted_routes`, HTTP failures in `failed_routes` (`-1`
means the request failed without a response), and an explicit `coverage` summary.
`complete` means this built-in sample finished, not that every product route or
query was covered. A failed route or statement makes coverage `partial`;
statement failures include the route, truncated SQL, and error. An `observed`
result can have partial coverage: inspect it before interpreting no changes or
no hotspots as evidence. For example, a query using `INDEXED BY` cannot be
compared after its required index is dropped.

`reclaim` answers whether `amon database compact` is worth a stop. It copies the
database through the online backup API (a read, like `snapshot`), runs compact's
own steps on the copy (a full search-index `optimize`, `VACUUM`, and a WAL
checkpoint), and reports current against projected sizes and the reclaimable
bytes. The parent deletes the copy when the probe ends, even if the worker failed
or was killed, so nothing with database content is left behind. It needs free
temporary space of about twice the database size. Timings are for the copy, not
for compact on the installed database, which also writes and validates a backup.

`index-audit` asks which indexes the app's statements still need. The default
is `events`. Repeat `--table` to audit several tables against one corpus and
check their combined drop set.

```bash
pnpm --silent verify probe index-audit --table events --table session_turns --table session_items --json
```

It runs the unit test suite with a preload that
records each distinct statement, writers included, along with those its plan
tests explain (a plan test pins a query shape on purpose). It then copies the
installed database's schema, without rows, into the evidence directory. The
app never runs `ANALYZE`, so SQLite plans from the schema alone; the probe checks
that by requiring every statement to plan identically on the copy and on the
real database, and leaves out and reports any that do not. On the copy it drops
each index in turn, inside a rolled-back transaction, and compares every
statement's plan, not only the plans that name the index: a partial index can
steer the planner without appearing in a plan. A plan is worse when it gains a
full scan, a temporary sort, row lookups, an automatic index, fewer indexed
search terms, a search that no longer constrains a column it did (as many
terms, far more rows), or trades a partial index for a full one, or when the
statement no longer prepares (`INDEXED BY`). Each index is reported as `constraint`
(unique, never proposed), `unused`, `replaceable`, or `needed`, with its size.
`plan_tests_only` marks one held only by a shape a plan test explains, which may
be a stale copy of a rewritten query. The proposed `drop_set` adds unused and
then replaceable indexes, largest first, re-checking every statement against
the whole set, so two indexes that only stand in for each other are not both
dropped. The recorded suite gets its own temp directory in the evidence
directory, removed when the probe ends even if the deadline killed it. Add the
route reads of a `hotspots` or `plans` run with
`--corpus <evidence>/sql-corpus` (repeatable, replacing the test run). The audit
compares query plans. Time a candidate's affected reads on a disposable database
before dropping it. The reproducible Tier 2 benchmark uses a populated synthetic
store and compares output parity, query plans, and warm and cold reads.

```bash
node --import tsx scripts/verify/index-benchmark.ts
```

`readers` checks that a change to how items are stored leaves what readers
serve unchanged. It copies the `--db` file into its evidence directory and
never writes the source: it refuses a source with an uncheckpointed WAL, and it
fails if the source changed during the run. It then runs this checkout's
compiled app on the copy and records a SHA-256 and byte count for:

- every item the live items API returns, plus the page walks (forward with
  `cursor`, backward from `tail` with `before`, and first pages by kind and
  limit);
- every trace-quality trace and its observations, discovered without a date
  filter;
- `session_trace_summary` rows, before and after a rebuild of every session's
  summary, plus the traces and observations of summaries the rebuild created
  (their `created_at`, which is the rebuild time, is left out);
- per-session Git and friction;
- the analytics routes over the snapshot's full date range;
- `amon live items` output for one session per harness;
- the reclaimable row counts in the `database storage --detailed` report
  (physical layout such as page counts and the largest objects is reported,
  not compared), and the live-bloat inventory taken with a fixed path so its
  digest compares across copies.

It also records live items and observations latency on the largest session. The
evidence holds digests, not content.

To compare two builds, keep one snapshot read-only, run `readers` from each
build's checkout against it, and pass the two evidence directories to
`readers-compare`. It only reports a match when both runs finished, read every
stored item, and had no failed reader request. Request-time `asOf` fields are left out of analytics
digests, and the date range is widened by a day on each side so that no
reporting time zone cuts off boundary data.
Stored byte counts in maintenance output are reported but not compared, since a
storage change is expected to move them. On a store of a few hundred thousand
items a run takes between a quarter of an hour and three quarters, depending on
machine load, most of it the per-session Git route.

`pipelines` checks that changes to the Claude, Codex, or Antigravity watcher and import
write paths preserve stored rows across all ten Contract tables (`events`,
`sessions`, `import_state`, `browsing_sessions`, `messages`, `tool_calls`,
`session_turns`, `session_items`, `watched_files`, and
`session_trace_summary`). It copies both the read-only `--db` snapshot and the
frozen `--corpus` directory (`claude/projects/.../*.jsonl` or `claude/*.jsonl`,
`codex/sessions/.../*.jsonl[.zst]`, optional `codex/archived_sessions/...`,
optional `codex/config.toml`, `antigravity/conversations/.../*.db`, and optional
`antigravity/conversation_summaries.db` + `antigravity/brain/...`) into `pipelines-copy/` inside the evidence
directory, never writing either source, and removes `pipelines-copy/` on exit
or `SIGKILL`. It pins `Date.now`, deterministic file mtimes, an empty
`AGENTMONITOR_PROJECTS_DIR`, and a pinned `config.toml`, then runs three
modes:

- **clean**: clears only the corpus sessions' owned rows and state rows from a
  snapshot copy, runs Claude, Codex, and Antigravity watcher sync plus import, and dumps
  content-free per-field digests;
- **steady**: runs one watcher sync and import pass directly on the primed
  clean-replay store with no file changes and asserts zero SQLite writes
  (`steady_writes === 0`);
- **incremental**: replays each corpus transcript chunk-by-chunk (including a
  mid-line split) through the watcher file-change seam with deterministic
  mtimes and fake clock steps, finishes with one import pass, and dumps digests.

Run `pipelines` from two checkouts on the same snapshot and corpus, then pass
both evidence directories to `pipelines-compare`. It exits 0 only when both
runs are `observed` with `steady_writes === 0`, non-empty corpus coverage, and
zero mismatched rows across every `(mode, table)` pair, reporting exact
differing table, key, and field names on any mismatch.

`item-integrity` checks reference rows on a read-only connection. For every
transcript-backed live item it reports:

- whether resolver v1 would turn it into a reference;
- why the rest stay inline (`too_small`, `not_transcript`, `mismatch`,
  `no_block`);
- the payload and table bytes conversion would free;
- for references that already exist, the totals and any that do not resolve
  (`source_message_missing`, `unknown_resolver`, `payload_mismatch`).

With `--convert-copy NEW-DIR` it first copies `--db` into that directory,
upgrades the copy with this checkout, and converts its items. Running `readers`
on that copy against a plain copy shows whether every reader is unchanged.

```bash
pnpm --silent verify probe item-integrity --db <snapshot-file> --json
pnpm --silent verify probe item-integrity --db <snapshot-file> --convert-copy <new-dir> --json
```

`subagent-links` measures how many subagent sessions a spawn call links to, per
agent, on a read-only connection. It sorts every unlinked subagent into one of
three causes:

- `unlinked_parent_absent`: the store has no parent session.
- `unlinked_named_in_store`: a stored spawn call's handle, or for Claude an
  `agentId:` line in a stored result of the parent or a sibling, names the
  subagent, yet no call links to it. This is a linking defect.
- `unlinked_unnamed`: the store holds no record of the spawn. Typical causes are
  a parent transcript that was deleted before it recorded the spawn, or that never
  recorded it, and a skill forked by a slash command.

`linkable_coverage` is linked / (linked + `unlinked_named_in_store`). Track it
rather than raw `coverage`, which also counts spawns the store never received.

```bash
pnpm --silent verify probe subagent-links --db <snapshot-file> --json
```

`outcome-comparison` runs a read-only controlled cost-per-outcome comparison
over merged pull requests using the same session-timeline attribution and
`SIZE_BUCKETS` (`<200`, `200-499`, `500-999`, `1000+`) as
`getAnalyticsOutcomes`. It groups single-agent merged pull requests into
`(project, size_bucket)` cells, separates mixed-agent and unknown-size pull
requests, and computes both combined-count and overlap-weighted controlled
differences exclusively across cells where both agents meet `--min-cell-prs`
(default `3`). Non-overlapping and under-powered cells are reported separately
so thin overlap is never mistaken for a controlled result.

```bash
pnpm --silent verify probe outcome-comparison --json
pnpm --silent verify probe outcome-comparison --from 2026-09-01 --to 2026-12-01 --min-cell-prs 3 --pair claude,codex --json
```

Schema version 40 adds `events.speed`, and the same release raises the Codex
import parser version. The first start re-reads every Codex rollout and corrects
stored Fast-mode usage, which earlier builds priced at standard rates. It changes
the speed and cost of those rows only: none is added or removed, and tokens stay
the same. On a store of about 3 GB with 990 rollouts the re-read and its rollback
copy took about 40 seconds.

- **Preview first** with the new build, before it opens the store for writing:
  `amon costs repair-codex-usage --json` classes these rows `repriced`.
- **Archived rollouts are not scanned.** Correct those sessions by copying
  `$CODEX_HOME/archived_sessions` to `sessions` inside a scratch directory and
  passing that directory to `amon costs repair-codex-usage --codex-dir`. Preview,
  then stop the server and add `--apply`.
- **Claude usage** stored before this release keeps standard rates until
  `amon import --source claude-code --force` re-reads its transcripts.
- **To hand the store back to a v39 build,** set `PRAGMA user_version = 39`
  while no server runs. A v39 build ignores the column, re-reads the rollouts
  under its own parser version, and returns their Fast-mode rows to standard
  rates. When the upgrade starts from v39, `data/backups/rollback.db` is written
  after the column is added, so it holds the earlier costs but is itself at
  version 40; restoring it needs the same `PRAGMA`.

Schema version 36 adds `browsing_sessions.agent_handle` and
`tool_calls.subagent_handle`, which link spawn calls to the subagent sessions
they started. It also clears links on tools that never start a subagent. The
same release raises the Claude, Codex and Antigravity watcher parser versions,
so the first start re-parses every session file in its startup sweep to fill
the links.

- **During the sweep** the server answers, and `/api/health` reports
  `startup.watcher_synced: false` until it finishes. On a store of about 3 GB
  with 1,242 session files, a full re-parse took about two minutes.
- **No rollback copy is needed.** The columns are additive, and the links the
  upgrade clears pointed at sessions that never existed.
- **To hand the store back to a v35 build,** set `PRAGMA user_version = 35`
  while no server runs. A v35 build ignores the two columns.

The release that adds Codex inter-agent messages raises the Codex watcher
parser version again. The first start re-parses every Codex rollout in the
startup sweep (about a minute and a half on a store of about 3 GB). This adds
the `agent` turns and replaces stored ciphertext in tool arguments with markers.
Pins move with their messages.

Schema version 38 links Claude spawn calls from the result text the store
already holds. A Claude subagent's own transcript records its Agent results
without `toolUseResult`. Sessions whose transcripts were deleted before v36 were
never re-parsed for handles. In both cases the stored result keeps the
`agentId:` line Claude Code appends, and the upgrade links the call from it. It
also gives every Claude `agent-` session the handle its id carries. The upgrade
fills only empty link columns and needs no re-parse. When it has links to fill,
it first writes and validates `data/backups/rollback.db` (logged on stderr),
because the transcripts those links come from may be gone. Check `/api/health`
and a few linked subagents, then delete the copy. To hand the store back to a
v37 build, restore that copy, or set `PRAGMA user_version = 37` while no server
runs; the filled links then stay, and a v37 build reads them like any other link.

Schema version 44 recounts each session's user messages from its stored
messages, by the rule in FEATURES.md → Analytics And Skill Evidence. Prompt
totals can drop sharply: to 0.6 of the earlier figure on one host. It re-parses
nothing. When a count will change, it first writes and validates
`data/backups/rollback.db` (logged on stderr). With that copy the upgrade took
under a minute on a store of about 3.8 GB, and health is unavailable meanwhile.
Check `/api/health` and the totals, then delete the copy. To hand the store back
to a v43 build, restore that copy, or set `PRAGMA user_version = 43` while no
server runs; the corrected counts then stay.

The release that stores messages typed while Claude Code is working raises the
Claude watcher parser version. The first start re-reads every Claude transcript,
and stored sessions gain the messages they were missing. A session whose
transcript is gone keeps what it has. On a store of about 3.8 GB the start took
three to three and a half minutes. Health answers after about 5 seconds, then
not for 40 to 70 seconds while `data/backups/rollback.db` is written and
checked, and then pauses for up to 8 seconds at a time until the sync ends.
Messages after an added one move down, and pins move with them. A saved
`#sessions` link to a message that moved opens an earlier message. An earlier
build reads the transcripts again and drops the added messages, so handing the
store back needs no restore. Check `/api/health` and a few sessions, then delete
the copy.

Whenever a start (with or without `--no-watch`), `amon sync sessions`, or
`amon import` finds session files recorded under an older watcher or import
parser version that the run will re-parse, `ensureParserUpgradeRollback` first
makes sure `data/backups/rollback.db` holds the store as it was before that
upgrade. An import upgrade counts when auto-import is on (including
Antigravity live watcher runs) and for `amon import`, and does not count under
`--no-import`, `AGENTMONITOR_AUTO_IMPORT_MINUTES=0`, or browse-only
`amon sync sessions`. An existing copy is kept in two cases:

- **It predates a schema migration** (its `PRAGMA user_version` is older than
  the store's), and no file waiting for the parser upgrade was parsed after it
  was taken. This keeps the pre-migration copy when the same release also
  raises a parser version, including when the process restarts before the
  sweep records progress.
- **The sweep is resuming.** Some files are already re-parsed under the new
  version, and every file still waiting is unchanged since the copy. This
  covers an interrupted sweep and one that spans watcher and import parser
  upgrades.

Any other copy is replaced. A copy that an older parser kept writing after,
such as one left from an earlier upgrade and never deleted, is replaced with a
`replacing the rollback copy` line on stderr. A fresh parser-only sweep replaces
an earlier copy at the current schema version. If the existing copy cannot be
inspected, or a copy the sweep would keep fails validation, the sweep stops and
leaves the file in place for review. Files that are gone or failed to parse do
not count. An empty Antigravity conversation counts as upgraded once it is read. New copies are logged on stderr. After the sweep, check
`/api/health`, the migrated data, and the re-parsed sessions, then delete
`rollback.db`.

When several changes that raise a parser version are merging together, upgrade the
running service once, after the last of them. Each upgrade in between copies the
whole store again and re-parses every affected session. If you do upgrade in
between, let the sweep finish and delete its copy before the next upgrade: a
second parser upgrade that starts during an unfinished sweep replaces the copy
that sweep took.

A schema upgrade that takes a rollback copy (v33, v35, v38, v39 and v44) keeps an
existing `rollback.db` when it is the copy of a parser upgrade that stopped
partway, by the resuming rule above with every harness and both parser phases
counted. That copy predates both upgrades, and the upgrade logs `kept the
existing rollback copy` on stderr. Restoring it discards the partial re-parse
and the migration together. Otherwise the schema upgrade replaces any existing
copy. The server and the CLI write commands apply this rule; verification
tooling, which works on disposable stores, does not.

Schema version 35 converts transcript-backed live items into reference rows
the first time the server starts with that build.

- **Before rows change.** The runtime owns the store, writes and validates
  `data/backups/rollback.db`, then converts inside the migration transaction.
  It prints the converted and left-inline counts and the duration on stderr.
  On a store of about 3 GB and 450,000 items the whole upgrade, backup
  included, took under half a minute.
- **During the upgrade.** Health is unavailable while it runs. Hook events are
  spooled and replayed, but OTEL exports sent in that window are lost, so
  upgrade while no agent sessions are active.
- **If the process dies mid-conversion,** the store stays on v34 with every
  payload intact, and the next start converts again.
- **CLI commands meanwhile.** A CLI write command that finds the conversion
  pending while a server owns the store refuses with exit status 3 and asks for
  `amon service restart`. CLI reads keep working against v34 without
  converting.
- **Afterwards.** Compact to return the freed pages:
  `amon service stop`, `amon database compact --backup <private path>`, then
  `amon service start`. Remove `rollback.db` and the compact backup once
  health and the data are verified.
- **Rolling back** from v35 means restoring `rollback.db`, which discards
  every event received since the upgrade, then reinstalling a v34 build.

Schema version 34 only adds the empty `ref_*` columns to `session_items`, so
an older build that refuses the store can be given it back. Do this only after
checking two things:

- `PRAGMA user_version` is 34;
- `SELECT COUNT(*) FROM session_items WHERE ref_message_id IS NOT NULL`
  returns 0.

Then set `PRAGMA user_version = 33` while no server runs. If any reference
exists, restore `data/backups/rollback.db` instead: an older build would serve
a reference row's partial inline payload as if it were the whole item.

Monitor-stats and hotspots name their timing sum `sum_statement_medians_ms`.
It adds separately measured statement medians; it is not endpoint latency or a
representative workload duration. Hotspots deduplicates reads by SQL and
parameters and reports the first route that encountered each one, rather than
weighting statements by production frequency.

Health reports `database_size_matches` as a size comparison only;
`target_matches_running_server` stays `unknown`. Equal sizes do not identify the
server's database.

Ingestion resolves `--claude-dir`, `--codex-home`, and `--antigravity-dir` first,
then the caller's `AGENTMONITOR_CLAUDE_DIR`, `CODEX_HOME`, and
`AGENTMONITOR_ANTIGRAVITY_DIR`, then home-directory defaults. Repeat
`--exclude PATTERN` to override `AGENTMONITOR_SYNC_EXCLUDE_PATTERNS`. Use
`--exclude ""` to clear exclusions. Relative roots resolve against the
invocation directory. `observations.discovery` records the probe's resolved
settings with the running service's scope marked `unknown`.

`observations.antigravity` counts conversation databases using the Antigravity
watcher's discovery scope. It compares each imported database's stored importer
fingerprint with the current fingerprint, which covers the database, its
non-empty WAL, the conversation's summary row, and its transcripts, but not
the SHM file. Antigravity stores a null import mtime by design.
`fingerprint_unavailable` counts databases whose fingerprint read failed. These
are observations of live files that can change during the scan. For all three
providers, `missing_browser_projection` counts files marked parsed by the
watcher that lack a browsing session. An Antigravity database can be parsed
successfully with zero browsable messages.

For Claude, Codex, and Antigravity, `record_types` tallies each discovered
transcript (and for Antigravity, SQLite step kinds and transcript entry
types/fields) against `src/parser/record-types.ts` in three buckets:
- `read`: types a parser or check consumes;
- `known_unused`: types skipped on purpose, each with a stated reason;
- `unknown`: types that are neither.

A type in `unknown` is a harness format change no parser looks at yet. Decide
whether to read it, then list it in one of the two sets; the record-types test
fails when a parser branches on a type that is not listed as read. Lines that
are not JSON or carry no type count as `untyped`. Only counts leave the worker.

Re-sync removes its copied transcripts and scratch database after success,
failure, deadline expiry, or handled interruption. Parent-side cleanup runs after
the worker exits, including when it is killed. `--retain-transcripts` explicitly
keeps the transcript copies for debugging; `content_artifacts` lists those paths
and any retained snapshot. Explicit snapshots are never deleted by re-sync.
If the parent itself is forcibly killed, cleanup cannot run: inspect and remove
its evidence directory manually. The `cleanup` field reports cleanup failure
rather than claiming the content was removed.

Results use the run evidence layout (`result.json` under an
`agentmonitor-evidence-*` directory) and add the target kind, path, and file sizes
before and after. `monitor-stats` times the statements the endpoint itself runs on
a separate connection with the server's page cache size; it omits the idle-session
update the endpoint performs and does not go through HTTP. Structured observations
contain counts, timings, plans, and scope metadata rather than transcript bodies.
Explicitly retained transcripts and snapshots contain real content; worker logs
are diagnostic output, not a sanitized export. Keep evidence from a real store
out of public issues and commits.

`pnpm test:verify` type-checks the driver and exercises lifecycle isolation,
interruption, real browser workflows, missing prerequisites, explicit timing
failure, and a wrong-but-plausible compiled aggregation mutation. The ingestion
probe fixture syncs disposable Antigravity databases with the built CLI and
checks current, WAL-only changed, unseen and excluded databases, and a missing
browser projection. Run it after building with `node --import tsx --test
--test-name-pattern='ingestion reports Antigravity' scripts/verify/probe.integration.test.ts`.
The suite also replays
the same four synthetic Codex requests as a single rollout and as a resumed session
with reverted work and a copied prefix. The compiled importer runs against a fresh
fixture database for each layout. The usage API must report the native totals and
the correct billing day on initial import, repeat import, and forced replay. Run
just that check after building with
`node --import tsx --test scripts/verify/codex-accounting.integration.test.ts`.
The full verification suite temporarily
modifies a local `dist` file and restores it; run it serially without concurrent
builds or other verification against that checkout. Its probe tests run against
fixture databases from the disposable host, never the installed one. The deadline
test observes the SQL recorder in its own worker's process group and checks that
no living group members remain. Other recorders can run alongside it. The normal
tests do not require Chromium or a built app; they cover the probes' read-only
opener and target guards. CI runs it in its own `Verification scenarios` job,
which the `E2E (Playwright)` check requires; locally, run it in a worktree, never
the checkout the login service loads.

The pre-push checks match the required `Lint, Build, Test` CI check:

```bash
python3 scripts/check_comments.py
pnpm lint
pnpm frontend:check
pnpm frontend:test
pnpm build
pnpm test
pnpm test:parity:ts
pnpm test:v2:contract:ts
```

The two HTTP suites start a disposable server with background provider quota
polling disabled. The quota parity case posts its own snapshots.

`pnpm test` runs the suite through `scripts/test/run-node-tests.mjs`, which
gives it a private temp directory and fails the run, naming each entry, when a
test leaves anything under `os.tmpdir()`. The directory is removed either way.
The tsx and Node compile caches are linked to the shared ones and are not counted.
CI splits the suite by file across two jobs with `AGENTMONITOR_TEST_SHARD=1/2`
and `2/2` (Node's `--test-shard`) and sets `AGENTMONITOR_TEST_CONCURRENCY=4`
for its four-vCPU runners; the script rejects malformed values and does not
pass either variable on to the tests. Locally, leave both unset.

If frontend TypeScript or Svelte changes, also run:

```bash
pnpm frontend:check
pnpm frontend:test
```

Main branch protection currently requires `Lint, Build, Test` and
`E2E (Playwright)`. Neither runs checks itself. `Lint, Build, Test` passes
only when the parallel `Lint and build` job and both `Node tests` shards did;
`E2E (Playwright)` only when the `Playwright` and `Verification scenarios` jobs
did. A new job that should gate merges belongs in one of their `needs`. The CI workflow also runs a
Gitleaks job. Current workflow
definitions and live branch protection are authoritative; see
[GIT_HISTORY_POLICY.md](../project/GIT_HISTORY_POLICY.md) for the verification
commands.

Parity and v2 contract commands remain available for focused API work. The
skill-context built-product oracle runs compiled parsers, schema, API, and browser
behavior against isolated Claude, Codex, and Antigravity fixtures:

```bash
pnpm build
pnpm verify:skill-context-built
```

On upgrade, normal Codex synchronization refreshes eligible retained sources
with an older context evidence projection, including unchanged rollouts.
Until that completes, context coverage is unverified. Sessions with unavailable
source files retain their other session data and continue to report unverified
context. The built oracle verifies this refresh on a disposable store.

Set `AGENTMONITOR_VERIFY_DOJO_RUNTIME=1` to add the optional local cross-repository
Dojo extractor smoke when that sibling checkout is present. It is not a CI
dependency because `~/Dev` is not a monorepo.

## Manual Built-Product Check

1. Run `pnpm build`, then `amon serve`.
2. Open `https://agentmonitor.localhost` and confirm the root redirects to `/app/`.
3. Open an agent card on Monitor and confirm its **Capture** settings match your
   configuration.
4. Start a Claude, Codex, or Antigravity session and verify new activity appears without a full
   page reload.
5. When capture is disabled, confirm payloads render redacted.
6. Treat Codex `otel-only` sessions as summary-oriented.

Runtime databases and related artifacts (`data/`, `*.db`, WAL/SHM files) must not
be committed.

## macOS Menu Bar Companion

The optional native SwiftUI menu bar companion lives under `macos/` as a
zero-dependency SwiftPM package targeting macOS 15+ and Swift 6. It is a
read-only client of the running local server (`http://127.0.0.1:3141` by
default) and never opens SQLite directly.

```bash
# Run core model, parity, networking, and store tests
(cd macos && swift test)

# Build a release AgentMonitor.app bundle (LSUIElement = true)
macos/scripts/bundle.sh

# Build, install into ~/Applications/AgentMonitor.app, and launch
macos/scripts/bundle.sh --install --open
```

Launch at Login uses `SMAppService.mainApp` and is available when running from
the bundled `AgentMonitor.app` (not when launched unbundled via `swift run`).
The Server URL, active-session dot preference, and Launch at Login toggle are
configured from the gear button in the popover footer.

`macos/scripts/bundle.sh` reads the package SemVer from root `package.json` for
`CFBundleShortVersionString` (and its core `X.Y.Z` for `CFBundleVersion`),
rather than hardcoding a separate menu bar version. Pass `--print-version` to
inspect the resolved version without building.

## Releases

`@davisbuilds/agentmonitor` versions the whole product as one SemVer release
unit: the Node server, `amon` CLI, `/app/` Svelte SPA (`frontend/package.json`
is kept in lockstep), `hooks/`, and the macOS menu bar bundle.

Runtime version surfaces that read root `package.json`:

- `amon --version` and `amon doctor`
- `GET /api/health` (`version` field) and `amon health`
- `/app/` header version label (populated from `/api/health`)
- `macos/scripts/bundle.sh` (`CFBundleShortVersionString`) and the macOS menu bar
  Settings panel (app bundle version alongside server version from `/api/health`)
- Warehouse runs export (`amon_version`)

[`.github/workflows/release-please.yml`](../../.github/workflows/release-please.yml)
runs Release Please after a successful `push` to `main` in
[`.github/workflows/ci.yml`](../../.github/workflows/ci.yml). Before requesting
a release token, it checks that `heads/main` still matches the validated CI
commit (a point-in-time preflight, not an atomic lock against subsequent pushes).
The workflow uses repository Actions variable `RELEASE_APP_CLIENT_ID` and secret
`RELEASE_APP_PRIVATE_KEY` scoped to Contents, Issues, and Pull requests write
with no repository checkout in the jobs that hold the token.

Release Please proposes a release PR updating `package.json`,
`frontend/package.json`, `.release-please-manifest.json`, and `CHANGELOG.md`.
Review the release notes and PR body alongside normal CI, then merge
through the standard merge-commit or rebase policy (no auto-merge is configured).
After the merged release PR passes `main` CI, Release Please creates the `vX.Y.Z`
tag and GitHub Release. npm publication remains a separate maintainer action.

Release notes come from the `## Release note` section of each merged pull request,
not from commit subjects. After Release Please updates its PR, a job with read-only
permissions builds the notes with `scripts/release_notes.py`. A second job, which runs
no repository code, saves them to `CHANGELOG.md` and the release PR body. A change with
no usable note is published as its commit subject and listed above the published notes
for review.

Every `main` push rebuilds the notes, so do not edit them in the release PR. Edit the
source pull request's section and rerun the latest Release Please run. The `Release
note` check on each PR requires a section that fits its commits and title, because the
merge commit carries the title to Release Please. Try it locally with
`python3 scripts/release_notes.py check --title TITLE --body-file FILE origin/main`.
The script and its test, `python3 scripts/test_release_notes.py`, are shared unchanged
with other repositories, so change every copy together.

`.release-please-manifest.json` starts at `0.5.0` with `bootstrap-sha` pinned to
`360d9842c384021829eac29cdc8521f1794cb03c` (the pre-rollout `main` commit)
rather than manufacturing historical tags. See
[Git history policy](../project/GIT_HISTORY_POLICY.md#release-classification)
for commit categories and pre-1.0 bump rules.

## Browser runtime

macOS Chromium projects use installed Google Chrome with a separate temporary
Playwright profile and Chromium sandbox. Run `pnpm test:browser-runtime` to
exercise the actual root configuration and version guard. The global setup
rejects versions older than 159.0.8154.58 before loading pages. This floor tracks
[Google's December 8, 2026 security release](https://chromereleases.googleblog.com/2026/12/stable-channel-update-for-desktop_01009249016.html),
including the fixes absent from Playwright 1.65.2's bundled 159.0.8154.6.
Project names and snapshot paths remain `chromium`.

Hosted Ubuntu x64 CI downloads official Chrome for Testing 159.0.8154.59 from
Google's versioned storage URL into a fresh runner-temporary directory. It
verifies the archive SHA-256 before extraction or execution, then exports the
executable through `PLAYWRIGHT_CHROME_EXECUTABLE_PATH`. Both browser jobs remove
their own directory after the final consumer, including on failure. The pinned
hash was recorded from the official HTTPS artifact; it is byte-integrity
verification, not a publisher signature or attestation. The recent release is
selected for the December security fixes rather than waiting for a routine
seven-day update window.

Explicit executable overrides pass the same actual-version guard; there is no
silent fallback. macOS uses the existing installed app without overwriting a
shared browser, and its sandbox policy is unchanged. Refresh the archive pin,
hash, floor, guard boundary tests and verification prerequisite together after
reviewing official releases; an exact pin or historical floor does not establish
coverage of future advisories.
Review this early-release exception by December 18, 2026. CI maintainers own
renewal; return to Playwright's bundled browser once its actual version covers
the reviewed security floor and the same browser/verification suites pass.

## CI secret scanner

The Gitleaks job scans the full Git history with redaction enabled. Its
`.github/security-tools/scan-git.sh` entry point builds Gitleaks 8.30.1 using
an exact Go 1.27.5 Linux amd64 archive and the checked-in `go.mod`/`go.sum`
graph, verifies the resulting executable's SHA-256, then starts the scan.
The official 8.30.1 image and release binary retain older Go runtimes and
dependency graphs; an immutable image digest alone would preserve those inputs.

The locked build updates Brotli to 1.2.7 and `klauspost/compress` to 1.20.2 to
cover the reviewed decoder advisories. Dependency checksum verification and the
expected executable hash prevent silent graph or compiler changes; they do not
establish that every reachable behavior is vulnerability-free. Archive scanning
keeps Gitleaks' default depth zero. Enabling archive traversal needs separate
qualification. The reviewed `x/crypto` advisory concerns OpenPGP packages absent
from the compiled imports; a package-level advisory match alone does not show
that the scanner invokes the affected code.

CI maintainers own this build and its renewal. Review by December 18, 2026,
including the early adoption of Go 1.27.5 for its security fixes. Keep the
compiler archive, module locks, expected executable hash, synthetic-secret and
clean-history checks consistent. Return to a supported publisher artifact with
an immutable digest once its embedded runtime and dependencies cover these
fixes and the same scanner controls pass. Compiler downloads, module caches,
build output and the scanner are temporary job data; the script removes its
owned directory on success or failure. The job has a ten-minute timeout to allow
the bounded compiler download retries and a cold module build.
