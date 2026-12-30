# AgentMonitor: Claude Code Hook Scripts

Drop-in hook scripts that connect Claude Code to AgentMonitor. Events flow from Claude Code into the dashboard in real-time with zero custom code.

## Quick Start

```bash
amon hooks install claude --dry-run
amon hooks install claude --force
```

This stages the hook scripts into user state (`~/.local/state/agentmonitor/hooks/claude-code`,
so package upgrades never invalidate script paths) and merges `~/.claude/settings.json`
natively in Node (no `jq` required) with a timestamped backup. Hooks fire on:

| Claude Code Event | AgentMonitor Event | Mode |
|---|---|---|
| `SessionStart` | `session_start` | async (non-blocking) |
| `Stop` | `turn_end` | async |
| `SessionEnd` | `session_end` | async |
| `PostToolUse` | `tool_use` | async |
| `PreToolUse` (Bash only) | safety check | sync (can block destructive commands) |
| `UserPromptSubmit` | `user_prompt` | async (non-blocking) |
| `InstructionsLoaded` (all load reasons) | `instruction_load` | async (non-blocking) |

Start AgentMonitor with `amon serve`, then use Claude Code as normal. View events
at `http://127.0.0.1:3141/app/` (or `https://agentmonitor.localhost` when running
`amon serve --portless`); hooks always post directly to `http://127.0.0.1:3141`.

The standalone shell installer remains available as `./hooks/claude-code/install.sh`
for manual use (requires `jq`).

## Options

```bash
# Use Python scripts instead of shell
amon hooks install claude --python --force

# Custom AgentMonitor URL
amon --url http://localhost:9000 hooks install claude --force

# Remove hooks
amon hooks install claude --uninstall --force
```

## Claude Statusline Quota Bridge

On macOS, AgentMonitor [polls Claude plan quota](../../docs/system/OPERATIONS.md#provider-quota-polling)
using Claude Code's existing Keychain sign-in, with an optional
[token file fallback](../../docs/system/OPERATIONS.md#claude-token-file-fallback). The bridge is an optional fallback
for the same 5-hour and 7-day windows when polling is disabled or unavailable.
It also supplies session cost totals for `amon costs check-claude-sessions`.

The bridge posts on each statusline render. The latest observation from either
source supplies the quota snapshot. AgentMonitor marks a bridge reading as
stale if any reported reset time has passed or the reading is more than 60
minutes old.

If you already have a `statusLine.command` configured, wrap it with the bridge:

```bash
amon hooks install claude-statusline --dry-run
amon hooks install claude-statusline --force
```

Options:

```bash
# Point the bridge at a non-default AgentMonitor URL
amon --url http://127.0.0.1:3141 hooks install claude-statusline --force

# Restore your original statusline command
amon hooks install claude-statusline --uninstall --force
```

Uninstall restores the saved original command only while the bridge is still the
active `statusLine.command`. If you have replaced it since, uninstall leaves your
command in place and discards the saved original.

How it works:

```
Claude Code statusline payload
  -> hooks/claude-code/statusline_bridge.sh
  -> POST /api/provider-quotas/claude/statusline
  -> AgentMonitor stores native quota snapshot,
     live context occupancy (aligned to the active auto-compaction ceiling),
     and the session's running cost (for `amon costs check-claude-sessions`)
  -> existing statusline command still renders normally
```

The running cost is `cost.total_cost_usd`, which Claude Code adds to once per
API response for the life of the process; AgentMonitor keeps the latest value
per session with the process start derived from `cost.total_duration_ms`. Only
those numbers, the session id and the Claude Code version are stored.

The installer preserves your existing `statusLine.command` by saving it to `~/.claude/agentmonitor-statusline-forward.txt` and replacing the live command with the bridge wrapper. Restart Claude Code after installation so the updated statusline command is loaded.

## How It Works

```
Claude Code fires hook
  -> pipes JSON to stdin (event-specific fields plus session_id and cwd)
  -> hook script reads stdin, maps fields to AgentMonitor contract
  -> curl POST to localhost:3141/api/events (fire-and-forget), with a fresh
     event_id and the event's own client_timestamp
  -> if the server cannot be reached in time: the event is written to the spool
     (~/.local/state/agentmonitor/hook-spool, or AGENTMONITOR_HOOK_SPOOL_DIR)
     and the server stores it on its next drain (at startup, then every minute)
  -> event appears in dashboard via SSE
```

All telemetry hooks run **async** (non-blocking) so they don't slow down Claude Code. The only sync hook is `PreToolUse` for safety checks on Bash commands.

`InstructionsLoaded` reports the instruction identity and Claude-provided load
metadata only: `file_path`, `memory_type`, `load_reason`, and optional `globs`,
`trigger_file_path`, or `parent_file_path`. It never reads or emits instruction
contents. Each received load is retained separately, including `compact`
reloads.

Delivery is asynchronous. An event the server cannot take in time (it is down,
restarting, or frozen) is spooled rather than dropped: one private file per
event, at most 10,000, drained in the order the events happened (a microsecond
key the hook takes when the event occurs). The event id makes a spooled event
the server also received count once. A replayed event records its own time and
moves its session's status only if nothing newer reached the session first, so
a late Stop cannot idle a session that has worked since. An HTTP error answer is not spooled, and
a hook without `mkdir`/`mv` on its PATH sends but cannot spool. Codex's OTEL
exporter belongs to Codex, so its events are not spooled. `GET /api/health`
reports `hook_spool`: files waiting and what drains stored.

The installer marks SessionStart events
as instruction-load instrumented, but a marked session with no received load
events remains unobservable; it is not evidence that no instruction files
loaded.

## Safety Checks

The `pre_tool_use` script includes optional safety checks:

- **Blocks** an `rm` whose arguments include the root or home directory, or
  everything in it (`/`, `/*`, `~`, `~/`, `~/*`, `$HOME`, `$HOME/*`), in any
  option spelling, after variable assignments or wrappers such as `sudo`, `env`
  and `nice` with their options (`rm -rf /`, `rm --recursive --force ~`,
  `sudo -n /bin/rm -rf "$HOME"`). Each command in a list, pipeline or command
  substitution is checked on its own, including a `$(...)` or backtick
  substitution inside double quotes. Other quoted text never starts a command
  (`;`, `|`, parentheses and blanks in it stay part of one word), and `${HOME}`
  is read as `$HOME`. An `rm` that only appears inside another command's
  arguments, such as a commit message, is not blocked.
- **Logs** sensitive file access by file tools, by the file's name and ignoring
  case: `.env` and `.env.*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.secret`,
  `credentials` and `secrets` files (bare or with a data extension such as
  `.json` or `.yaml`), SSH private keys (`id_rsa`, `id_ed25519`, ...), `.netrc`
  and `.pgpass`. Copies named `*.example`, `*.sample`, `*.template` or `*.dist`
  are not logged.

These checks are best-effort telemetry, not a security control. They read the
command text, not what the shell would run: variables other than `$HOME`
(`rm -rf "$DIR"` with `DIR=/`), escapes, `find / -delete` and scripts are not
blocked, while an `rm` line inside a heredoc body is. Bash commands that read a
file are not checked. Do not rely on them
to stop a destructive command or to audit secret access.

Safety checks are enabled by default. To disable:

```bash
export AGENTMONITOR_SAFETY=0
```

## Scripts

### Shell (default)

| Script | Purpose |
|---|---|
| `send_event.sh` | Shared helper (sourced, not executed directly) |
| `session_start.sh` | Maps `SessionStart` -> `session_start` event |
| `session_end.sh` | Maps `Stop` -> `turn_end` and `SessionEnd` -> `session_end` |
| `post_tool_use.sh` | Maps `PostToolUse` -> `tool_use` event |
| `pre_tool_use.sh` | Safety checks + event on block |
| `user_prompt_submit.sh` | Maps `UserPromptSubmit` -> `user_prompt` event |
| `instructions_loaded.sh` | Maps `InstructionsLoaded` -> content-free `instruction_load` event |

### Python (alternative)

Located in `python/` subdirectory. Uses only Python stdlib (no pip dependencies).

| Script | Purpose |
|---|---|
| `python/send_event.py` | Shared module (imported, not executed) |
| `python/session_start.py` | Maps `SessionStart` -> `session_start` event |
| `python/session_end.py` | Maps `Stop` -> `turn_end` and `SessionEnd` -> `session_end` |
| `python/post_tool_use.py` | Maps `PostToolUse` -> `tool_use` event |
| `python/pre_tool_use.py` | Safety checks + event on block |
| `python/instructions_loaded.py` | Maps `InstructionsLoaded` -> content-free `instruction_load` event |

## Manual Installation

If you prefer to configure hooks manually, add this to `~/.claude/settings.json`:

```json
{
  "hooks": {
    "SessionStart": [
      {
        "matcher": "",
        "hooks": [
          {
            "type": "command",
            "command": "AGENTMONITOR_INSTRUCTION_LOAD_INSTRUMENTED=1 /path/to/agentmonitor/hooks/claude-code/session_start.sh",
            "timeout": 10,
            "async": true
          }
        ]
      }
    ],
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "/path/to/agentmonitor/hooks/claude-code/session_end.sh",
            "timeout": 10,
            "async": true
          }
        ]
      }
    ],
    "SessionEnd": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "/path/to/agentmonitor/hooks/claude-code/session_end.sh",
            "timeout": 10,
            "async": true
          }
        ]
      }
    ],
    "PostToolUse": [
      {
        "matcher": "",
        "hooks": [
          {
            "type": "command",
            "command": "/path/to/agentmonitor/hooks/claude-code/post_tool_use.sh",
            "timeout": 10,
            "async": true
          }
        ]
      }
    ],
    "InstructionsLoaded": [
      {
        "matcher": "",
        "hooks": [
          {
            "type": "command",
            "command": "/path/to/agentmonitor/hooks/claude-code/instructions_loaded.sh",
            "timeout": 10,
            "async": true
          }
        ]
      }
    ],
    "PreToolUse": [
      {
        "matcher": "Bash",
        "hooks": [
          {
            "type": "command",
            "command": "/path/to/agentmonitor/hooks/claude-code/pre_tool_use.sh",
            "timeout": 10,
            "async": false,
            "statusMessage": "AgentMonitor: checking safety..."
          }
        ]
      }
    ]
  }
}
```

Replace `/path/to/agentmonitor` with the actual path to your AgentMonitor checkout.

The managed installer also adds
`AGENTMONITOR_INSTRUCTION_LOAD_INSTRUMENTED=1` to its SessionStart command.
Keep that marker if reproducing the configuration manually so a later
per-session projection can distinguish newly instrumented sessions from legacy
sessions. The marker still does not turn missing asynchronous events into an
observed-empty result.

## Alternative: OpenTelemetry Mode

Claude Code can also export OpenTelemetry. AgentMonitor already bills every
Claude request from the session transcript, so OTEL usage the import covers is
counted once, and OTEL mostly adds a live lead of seconds and usage for
sessions whose transcript never reaches this machine. AgentMonitor stores only
the token and cost metrics; see "Leave Claude Code OTEL export off" in
[DECISIONS.md](../../docs/project/DECISIONS.md) for the measured trade-off.

To enable it, export metrics only:

```bash
export CLAUDE_CODE_ENABLE_TELEMETRY=1
export OTEL_METRICS_EXPORTER=otlp
export OTEL_EXPORTER_OTLP_PROTOCOL=http/json
export OTEL_EXPORTER_OTLP_METRICS_ENDPOINT=http://127.0.0.1:3141/api/otel/v1/metrics
```

Logs (`OTEL_LOGS_EXPORTER=otlp`) carry no usage AgentMonitor reads and roughly
double the stored rows. Leave traces off: the traces route does not ingest
spans yet, and reports each batch's spans as rejected.

**OTel vs Hooks:** Both integration paths can run simultaneously. Hooks give you
safety checks (PreToolUse) and custom event shaping; OTEL metrics give the live
token and cost lead.

**Note:** Only JSON format is currently supported. Protobuf requests get a 415.

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `AGENTMONITOR_URL` | `http://127.0.0.1:3141` | AgentMonitor server URL |
| `AGENTMONITOR_SAFETY` | `1` | Set to `0` to disable safety checks |
| `CLAUDE_CODE_ENABLE_TELEMETRY` | (unset) | Set to `1` to enable OTel export |
| `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` | (unset) | AgentMonitor OTLP metrics endpoint |

## Requirements

- **Shell scripts**: `bash`, `curl`, plus `jq`, `node`, or `python3` for JSON field extraction and safety checks.
- **Python scripts**: Python 3.6+ (stdlib only).
- **Standalone shell installer (`install.sh`)**: `jq` (not needed when installing via `amon hooks install claude`).
