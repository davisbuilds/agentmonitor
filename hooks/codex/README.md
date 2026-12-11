# AgentMonitor: Codex CLI Integration

Codex CLI integrates with AgentMonitor via its native OpenTelemetry (OTLP) export. Events, token usage, and cost data flow directly into the AgentMonitor dashboard.

## Setup

Preview and install the managed OTEL block into `~/.codex/config.toml`:

```bash
amon hooks install codex --dry-run
amon hooks install codex --force
```

To remove the managed block later, run `amon hooks install codex --uninstall --force`.
If you already have a custom `[otel]` section in `~/.codex/config.toml`, print the
snippet and merge it manually:

```bash
amon hooks print-codex-config
```

The generated block looks like:

```toml
[otel]
log_user_prompt = true

[otel.exporter.otlp-http]
endpoint = "http://127.0.0.1:3141/api/otel/v1/logs"
protocol = "json"

[otel.metrics_exporter.otlp-http]
endpoint = "http://127.0.0.1:3141/api/otel/v1/metrics"
protocol = "json"
```

Start AgentMonitor with `amon serve`, then use Codex as normal. View events at
`http://127.0.0.1:3141/app/` (or `https://agentmonitor.localhost` with
`amon serve --portless`); Codex exports OTEL directly to `http://127.0.0.1:3141`.

## What Gets Captured

| Codex Activity | AgentMonitor Event |
|---|---|
| API request to model | `llm_request` |
| API response | `llm_response` |
| Tool execution (shell, file edit) | `tool_use` |
| Session start/end | `session_start` / `session_end` |
| Errors | `error` |

All events are tagged with `source=otel` and `agent_type=codex`.

## Filtering

View only Codex events in the API:

```bash
# All Codex events
curl 'http://localhost:3141/api/v2/monitor/events?agent=codex'

# Only OTel-sourced events
curl 'http://localhost:3141/api/v2/monitor/events?source=otel'

# Combined filters
curl 'http://localhost:3141/api/v2/monitor/events?agent=codex&source=otel'
```

## Notes

- Only JSON OTLP format is supported. Set `protocol = "json"` in the config.
- Codex uses the service name `codex_cli_rs` in its OTLP exports, which AgentMonitor maps to `agent_type=codex`.
- Token usage and cost metrics are captured when Codex exports them via OTLP metrics.
- After editing `~/.codex/config.toml`, restart all running Codex sessions. Existing sessions keep the old OTEL endpoint until restarted.

## Alternative: Seed Script

To generate demo Codex events without a real Codex instance:

```bash
pnpm seed
```
