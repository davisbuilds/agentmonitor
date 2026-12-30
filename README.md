<p align="center">
  <img src="docs/assets/amon-header.svg" width="880" alt="AgentMonitor (amon): five vertical signal bars stepped into an A-shaped arch rising to a bright cyan center peak inside a dark rounded tile, beside the AgentMonitor wordmark and amon command label." />
</p>

# AgentMonitor

A local observability console for the AI coding agents you run. AgentMonitor reads the
session history that Claude Code, Codex, and Antigravity CLI already keep on your
machine so you can watch active work, search past sessions, track token usage and
estimated cost across projects, and compare agent cost per delivered outcome. Everything
runs locally on your computer, and its CLI is called `amon`.

Built for single-user local use by developers running multiple coding agents across
projects.

## What it does

- **Monitor** tracks active sessions as live cards with recent tool activity, today and
  30-day spend, context-window fill, and remaining provider plan quota where available.
- **Sessions** browses and full-text searches past transcripts — including thinking
  blocks, tool calls, subagent trees, and pinned messages.
- **Analytics & Usage** charts session activity, projects, tool mix, skill usage, and
  token/cost breakdowns by model and project.
- **Git Outcomes & Cost-per-Outcome** attributes local commits and merged PRs back to
  sessions and compares Claude Code vs. Codex (and Antigravity) cost per delivered unit
  within controlled `(project, size_bucket)` cells.
- **The `amon` CLI** exposes every read as structured JSON so your agents can query
  their own history, run diagnostics (`amon doctor`), or manage background services.
- **Optional extras:** LLM-written insights (on your signed-in ChatGPT or Claude plan, or
  your own OpenAI, Anthropic, or Gemini key), live Claude Code hooks & statusline quota bridge, Codex OTLP telemetry,
  benchmark imports, live SQLite backups, Postgres warehouse export, and macOS
  (`launchd`) / Linux (`systemd --user`) login services.

Claude Code and Codex both import full transcripts from local session files; Codex live
OTEL adds real-time summary activity while a session is running, and Antigravity CLI
history imports at summary level.

## Agent setup

Open your coding agent and paste this:

```text
Set up AgentMonitor for me: https://github.com/davisbuilds/agentmonitor

Read its README first. Clone it if I don't already have a checkout. Using
Node.js >=22.22 (24.24.0 is pinned in .nvmrc) and pnpm 11.29.1, run `pnpm install`
and `pnpm build` in the checkout. Run `node dist/cli.js doctor --json` to verify the
environment, then start it with `node dist/cli.js serve` and keep it running. Give me
the link http://127.0.0.1:3141/app/ once the server answers.

Wait for warmup by checking `node dist/cli.js health --json` until `startup.ready` is
true or `startup.error` has a message. On success, check `node dist/cli.js sessions list
--agent claude` and `--agent codex` to tell me which history it found.

Ask me before anything that changes my system or my agents' settings:
installing Claude Code hooks, editing my Codex config, linking `amon` globally,
installing the login service, or enabling `--portless` (it installs a local HTTPS
certificate and may ask for my password). Don't configure insights or API keys unless I
ask.
```

Prefer running commands yourself? Follow the [quick start](#quick-start).

## Quick start

You need macOS or Linux, Git, [Node.js](https://nodejs.org/) `>=22.22.0` (`24.24.0` is
pinned in `.nvmrc` for `nvm use`), and [pnpm](https://pnpm.io/installation) `11.29.1`.
AgentMonitor runs even with no prior agent history, though there will be nothing to
display until you run a session.

```bash
git clone https://github.com/davisbuilds/agentmonitor.git
cd agentmonitor
pnpm install
pnpm build
node dist/cli.js doctor
node dist/cli.js serve
```

Open <http://127.0.0.1:3141/app/>. Press Ctrl-C in that terminal to stop the server.

### What success looks like

`node dist/cli.js serve` prints:

```text
AgentMonitor listening on http://127.0.0.1:3141
Dashboard: http://localhost:3141/app/
```

The UI loads immediately while AgentMonitor warms up and scans existing Claude Code,
Codex, and Antigravity history in the background. From a second terminal:

```bash
node dist/cli.js doctor
node dist/cli.js health --json
node dist/cli.js sessions list --agent claude   # repeat with --agent codex
```

`startup.ready: true` in `health --json` confirms warmup succeeded (if a phase fails,
`startup.error` reports it). Watchers attach before the initial sweep and rescan history
every 15 minutes; auto-import fills token usage and estimated cost alongside watcher
passes and on a 10-minute fallback cadence.

### Put `amon` on your `PATH`

From here on, commands are written `amon …`. To install `amon` globally from your
checkout:

```bash
pnpm add -g .
```

Make sure pnpm's global bin directory is on `PATH` (`pnpm setup` adds it). Without a
global install, `node dist/cli.js …` from the checkout is the exact same CLI.

### Optional: named HTTPS address (`--portless`)

`amon serve` listens directly on `http://127.0.0.1:3141` by default. Pass `--portless`
(or set `AGENTMONITOR_PORTLESS=1`) to also serve the dashboard at
<https://agentmonitor.localhost> through [Portless](https://github.com/vercel-labs/portless)
(an optional dependency). On first run, Portless creates a local certificate authority,
adds it to your system trust store, and binds port 443, which may prompt for your
password. Hooks and Codex OTEL always post directly to `http://127.0.0.1:3141`.

## Connect your agents

Transcript history imports automatically without touching your agents' settings. To add
live event streaming while sessions are running, start AgentMonitor first, then:

- **Claude Code hooks** (zero `jq` dependency; stages scripts into user state so updates
  never invalidate paths, and backs up `~/.claude/settings.json`):

  ```bash
  amon hooks install claude --dry-run
  amon hooks install claude
  ```

  Restart Claude Code afterwards. Pass `--python` for Python hooks or `--uninstall` to
  remove them. Hooks also include a best-effort `PreToolUse` guard against obviously
  destructive `rm` commands (`AGENTMONITOR_SAFETY=0` disables it). To wrap an existing
  Claude statusline for fallback quota and running-cost readings, run
  `amon hooks install claude-statusline`. See the
  [Claude Code hook guide](hooks/claude-code/README.md).

- **Codex OTEL telemetry** (manages a delimited block in `~/.codex/config.toml` with a
  backup; refuses to overwrite an existing unmanaged `[otel]` table):

  ```bash
  amon hooks install codex --dry-run
  amon hooks install codex
  ```

  Restart your Codex sessions afterwards. Use `amon hooks print-codex-config` if you
  prefer to merge into an existing `[otel]` section manually, and `--uninstall` to
  remove the managed block. Note that `log_user_prompt = true` sends prompt text to your
  local AgentMonitor. See the [Codex guide](hooks/codex/README.md).

Both installers target the URL resolved from your current environment (`--url` or
`AGENTMONITOR_PORT`), so run them with the same port settings as `amon serve`.

## Everyday use

- **Run as a login service (macOS & Linux).** `amon service install` registers a user
  login service — `launchd` on macOS, `systemd --user` on Linux — that starts at login
  and restarts after crashes. Control it with `amon service status`, `start`, `restart`,
  `stop`, and `uninstall`. The service records active `AGENTMONITOR_*` settings while
  deliberately omitting secret-named variables (API keys, tokens, DSNs). Rerun
  `amon service install` after changing settings.
- **Diagnose issues.** Run `amon doctor` (or `amon doctor --json`) to check Node.js
  version, native `better-sqlite3`, database path and file permissions, built frontend
  and pricing tables, discovered agent history roots, live integrations, and server
  health.
- **Update.** Run `git pull`, `pnpm install`, and `pnpm build`, then restart the server
  (`amon service restart` or Ctrl-C + `amon serve`). Until you restart, the app header
  shows **Restart needed**.
- **Query from agents or scripts.** Read commands emit clean JSON with `--json`:

  ```bash
  amon sessions search "rate limit" --json
  amon usage summary --json
  amon analytics outcome-comparison --json
  amon analytics context --json
  amon sessions context <session-id> --json
  amon monitor stats --json
  amon --help
  ```

- **Back up safely while running.** The destination directory must be private (`0700`):

  ```bash
  mkdir -p -m 700 ~/agentmonitor-backups
  amon database backup --output ~/agentmonitor-backups/agentmonitor.db
  ```

## Your data and privacy

- **Storage.** Everything lives in one SQLite database: `data/agentmonitor.db` inside a
  Git checkout (ignored by Git), or
  `${XDG_STATE_HOME:-~/.local/state}/agentmonitor/agentmonitor.db` for packaged installs.
  Set `AGENTMONITOR_DB_PATH` to override.
- **What it reads.** Claude Code history under `~/.claude/projects`, Codex history under
  `~/.codex/sessions`, and Antigravity CLI history under `~/.gemini/antigravity-cli`.
  Override roots with `AGENTMONITOR_CLAUDE_DIR`, `CODEX_HOME`, or
  `AGENTMONITOR_ANTIGRAVITY_DIR`. Source files are never modified; embedded images are
  recorded only by fingerprint and size.
- **Exclusions & redaction.** `AGENTMONITOR_SYNC_EXCLUDE_PATTERNS` skips matching
  folders/files (comma-separated globs, e.g. `*client-project*`). For the live stream,
  setting `AGENTMONITOR_LIVE_CAPTURE_PROMPTS`, `…_REASONING`, or `…_TOOL_ARGUMENTS` to
  `false` redacts those fields in live items.
- **Network.** Listens on `127.0.0.1` by default and rejects cross-origin mutation
  requests.
- **What can leave your machine:**
  - **Insights** — only when you click generate; sends period activity/usage summaries
    plus selected top-session titles and opening prompts to the provider you pick. The
    request goes through your signed-in Codex CLI or Claude Code when there is one, under
    that account's data settings and plan limits, and otherwise uses your API key. Set
    `AGENTMONITOR_INSIGHTS_AUTH=api_key` to use only API keys.
  - **Claude quota** — on macOS, reads Claude Code's existing Keychain token to query
    Anthropic's usage endpoint about every 5 minutes
    (`AGENTMONITOR_CLAUDE_QUOTA_POLL_ENABLED=false` disables it). If you set
    `AGENTMONITOR_CLAUDE_SIGNIN_FILE` and that sign-in yields no reading, it sends
    one minimal Haiku request (`max_tokens: 1`) with your `claude setup-token` token,
    which spends a sliver of your plan quota on each such poll.
  - **Codex & Antigravity quota** — polls `codex app-server` (every minute) and
    `agy usage --json` (every 5 minutes) if those CLIs are installed
    (`AGENTMONITOR_CODEX_QUOTA_POLL_ENABLED=false` /
    `AGENTMONITOR_ANTIGRAVITY_QUOTA_POLL_ENABLED=false` disable them).
  - **Warehouse export** — only when you run `amon warehouse publish` with a Postgres
    DSN (`pg` optional dependency); sends content-free session summaries.
  - **GitHub PR lookups** — off by default; only runs if you set
    `AGENTMONITOR_GITHUB_LOOKUPS=1` (queries `gh` for repo/PR numbers and merge dates).

## Configuration

AgentMonitor works out of the box with no configuration. Settings are read from
environment variables (it does **not** load `.env` automatically; pass
`node --env-file=.env dist/cli.js serve` if you use one):

| Setting | Purpose |
| --- | --- |
| `AGENTMONITOR_DB_PATH` | SQLite database file path |
| `AGENTMONITOR_PORT` | HTTP server port (default `3141`; hooks and Codex must match) |
| `AGENTMONITOR_PORTLESS` | Set to `1` to enable Portless HTTPS proxy (`https://agentmonitor.localhost`) |
| `AGENTMONITOR_CLAUDE_DIR`, `CODEX_HOME` | Roots containing Claude `projects/` and Codex `sessions/` |
| `AGENTMONITOR_SYNC_EXCLUDE_PATTERNS` | Comma-separated globs to skip during history sync |
| `AGENTMONITOR_TIMEZONE` | Time zone for daily rollups (default: host local time) |
| `AGENTMONITOR_INSIGHTS_PROVIDER` | `openai` (default), `anthropic`, or `gemini` |
| `AGENTMONITOR_INSIGHTS_AUTH` | `auto` (default: signed-in ChatGPT or Claude plan first, then the API key), `subscription`, or `api_key` ([details](docs/system/OPERATIONS.md#insight-generation)) |
| `AGENTMONITOR_CLAUDE_SIGNIN_FILE` | Path to a private (`0600`) file holding one `CLAUDE_CODE_OAUTH_TOKEN=<token>` line from `claude setup-token`, used for Claude quota when the Keychain sign-in yields no reading ([details](docs/system/OPERATIONS.md#claude-token-file-fallback)) |

See [Operations](docs/system/OPERATIONS.md#common-configuration) for more and
[`src/config.ts`](src/config.ts) for the complete list.

## Troubleshooting

Start with `amon doctor` — it checks Node.js version, native SQLite, database
permissions, built assets, history roots, integrations, and server health in one pass.

| Symptom | Fix |
| --- | --- |
| `Database is already owned by AgentMonitor runtime PID …` | Another server (often the login service) owns this DB. Check `amon service status`, then reuse it or stop it with `amon service stop`. Don't delete `.runtime.lock` while its PID is alive. |
| Port 3141 is in use | Start with `--port <n>`, then rerun `amon hooks install claude` / `codex` with `AGENTMONITOR_PORT=<n>`. |
| Sessions is empty | Run `amon doctor` and `amon sync sessions --source all --dry-run`. Check `AGENTMONITOR_CLAUDE_DIR`, `CODEX_HOME`, and exclude patterns. |
| App shows **Restart needed** | The build on disk changed since startup; run `amon service restart` or restart `amon serve`. |
| App lists **unpriced models** | Cost totals omit models without pricing entries until an update adds them, rebuilds, and restarts. |
| Certificate or password prompt on `serve` | Only happens when `--portless` / `AGENTMONITOR_PORTLESS=1` is enabled. Run bare `amon serve` for direct HTTP, or inspect with `pnpm exec portless doctor`. |
| Missing `portless` or `pg` optional dependency | Both are optional; install them (or run `pnpm install` without `--no-optional`) when using `--portless` or `amon warehouse publish`. |

Deeper recovery procedures live in [Operations](docs/system/OPERATIONS.md).

## Documentation

- [Features](docs/system/FEATURES.md) — views, analytics, and data boundaries
- [Operations](docs/system/OPERATIONS.md) — runtime, services, hooks, imports, backups, and recovery
- [Architecture](docs/system/ARCHITECTURE.md) — data flow, storage, and module ownership
- [Design](docs/system/DESIGN.md) — UI tokens and brand assets
- [API docs](docs/api/README.md) — ingest and read contracts
- [Vision](docs/project/VISION.md), [Roadmap](docs/project/ROADMAP.md), and [Backlog](docs/project/BACKLOG.md)
- [Full docs index](docs/README.md)

## Contributing

Focused fixes and documentation improvements are welcome. Start with
[Contributing](CONTRIBUTING.md), [source development](docs/system/OPERATIONS.md#source-development),
and the [required checks](AGENTS.md#testing).

## License

[MIT](LICENSE). Third-party material retains its own notices and license terms.
