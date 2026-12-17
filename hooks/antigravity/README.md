# AgentMonitor: Antigravity Integration

**No event hooks or OTEL setup are required for Antigravity.** AgentMonitor
integrates automatically by discovering, watching, and importing the SQLite
conversation databases Antigravity writes to disk across both CLI
(`~/.gemini/antigravity-cli/`) and Desktop App 2.36+ (`~/.gemini/antigravity/`),
ignoring legacy `.pb` blobs. Set `AGENTMONITOR_ANTIGRAVITY_DIR` (or pass
`--antigravity-dir <path>` on CLI commands) to restrict discovery to a single
root. For live turn-level context-window occupancy and push quota readings
(including account and plan identity), install the optional Antigravity
statusline bridge with `amon hooks install antigravity-statusline`.

## How it works

Antigravity CLI and Desktop App 2.36+ store each conversation as a
per-conversation SQLite file, a sibling `conversation_summaries.db`, and JSONL
transcript logs under their root (`~/.gemini/antigravity-cli/` or
`~/.gemini/antigravity/`):

```
<antigravity-root>/conversations/<uuid>.db
<antigravity-root>/conversation_summaries.db
<antigravity-root>/brain/<uuid>/.system_generated/logs/transcript_full.jsonl
<antigravity-root>/brain/<uuid>/.system_generated/logs/transcript.jsonl
```

When the same conversation ID exists under both roots, AgentMonitor picks the
copy with the newer DB/WAL mtime, breaking ties by step count and then CLI over
Desktop App. Legacy opaque `.pb` files are ignored.

The `steps` and `gen_metadata` tables hold **plaintext protobuf** blobs (no
encryption, no compression). AgentMonitor decodes them with descriptor-pinned +
empirically-pinned field maps to recover activity, model, token usage, native
LLM latency (`time_to_first_token` + `streaming_duration` -> `duration_ms`),
and cost estimates. See
[antigravity-proto-fieldmap.md](../../docs/specs/baselines/antigravity-proto-fieldmap.md)
for the field map and its provenance. AgentMonitor prefers
`transcript_full.jsonl` when present and non-empty and falls back to the
bounded `transcript.jsonl` mirror (marking truncated fields visibly) so the
session browser and full-text search index prompts, reasoning, assistant
replies, tool calls, bounded head+tail tool outputs (8,192 characters max,
preserving trailing exit codes and Git/PR proofs), and inter-agent messages
directly.

## Setup

Nothing to configure. Run the standard `amon` CLI commands (or start
`amon serve`, which watches and imports automatically):

```bash
# Check discovered roots, agy >= 1.5.22 quota-polling readiness, and bridge status
amon doctor

# Preview or run event/usage/cost backfill
amon import --source antigravity --dry-run
amon import --source antigravity

# Browse-only session-browser sync (dry-run or forced rebuild)
amon sync sessions --source antigravity --dry-run --json
amon sync sessions --source antigravity --force

# Repair project names from conversation_summaries.db
amon sessions repair-projects --json

# Target a single non-default root
amon import --source antigravity --antigravity-dir /path/to/antigravity-cli
amon sync sessions --source antigravity --antigravity-dir /path/to/antigravity-cli
amon sessions repair-projects --antigravity-dir /path/to/antigravity-cli --json
```

## Live Watcher & Statusline Bridge

The **session browser** rows (`browsing_sessions` / `messages` / `session_items`)
and, when auto-import is enabled on the live watcher, **Monitor** event/session
rows (`events` / `sessions`) are projected together from one shared read-only
SQLite snapshot reader (`src/import/antigravity/snapshot.ts`). Live watcher
passes fast-fail on `SQLITE_BUSY` and re-queue onto an async exponential-backoff
timer (never blocking the server event loop), throttle active per-file syncs,
and use composite stat-stamp fast-skip plus separate WAL-aware hashes
(`importHash` over `.db` + non-empty `.db-wal` + summary row, and `watcherHash`
also folding the preferred transcript; `.db-shm` is ignored so reader opens do
not trigger re-hash loops). Manual `amon sync sessions --source antigravity` is
browse-only (matching Claude Code and Codex); use
`amon import --source antigravity` for standalone CLI event import.
The watcher runs on startup, on real-time changes under each resolved root's
`conversations/` (`.db`, `.db-wal`), `conversation_summaries.db` (and `-wal`),
and `brain/<uuid>/.system_generated/logs/` (`transcript_full.jsonl` and
`transcript.jsonl`), and on each 15-minute periodic resync.

During sync, live changes ingest new/updated Antigravity `events` (deduped by
stable `event_id` with legacy `gen:i` bridging, including native `duration_ms`),
reconcile `sessions` bounds and lifecycle (marking active root and subagent
conversations `status='active'` with `<ContextPill>` prompt occupancy while
their latest activity stays within the configured session timeout, keeping
historical conversations `ended`, and letting `idle_check` sweeps transition
`active -> idle -> ended`), apply authoritative run-state (`status`,
`not_fully_idle`, `killed`) from `conversation_summaries.db` to live status,
and broadcast SSE `event` and `session_update` updates so active conversations
appear live in **Monitor -> Active Agents**. AgentMonitor reads `gen_metadata`
prompt token counts for context occupancy and reads each root's
`conversation_summaries.db` (read-only, fail-open on optional reads) for
project identity, session titles, run state, and parent/subagent lineage.

For subscriber quotas, AgentMonitor polls `agy usage --json` every five minutes
on CLI 1.5.22 or later. It preserves separate Gemini and Claude/GPT pools,
including count quotas, disables CLI automatic updates for its child commands,
and shares canonical bucket labels and bounded account/plan identity continuity
with the statusline bridge so alternating collectors do not fragment quota
history. See
[polling configuration](../../docs/system/OPERATIONS.md#provider-quota-polling).

For turn-level context-window updates and push quota readings, install the
bundled statusline bridge (`hooks/antigravity/statusline_bridge.sh`) into
`~/.gemini/antigravity-cli/settings.json`:

```bash
amon hooks install antigravity-statusline --dry-run
amon hooks install antigravity-statusline --force

# Point the bridge at a non-default AgentMonitor URL
amon --url http://127.0.0.1:3141 hooks install antigravity-statusline --force

# Remove the bridge (restoring any wrapped original statusLine.command)
amon hooks install antigravity-statusline --uninstall --force
```

The installer stages `statusline_bridge.sh` into user state
(`${XDG_STATE_HOME:-~/.local/state}/agentmonitor/hooks/antigravity/statusline_bridge.sh`),
backs up `~/.gemini/antigravity-cli/settings.json`, and either configures
`statusLine` standalone or wraps an existing `statusLine.command` (saving the
original command to `~/.gemini/antigravity-cli/agentmonitor-statusline-forward.txt`
so your existing statusline still renders normally). The bridge forwards stdin
JSON asynchronously (1-second `curl` timeout, backgrounded so statusline
rendering never blocks) to:

```text
POST /api/provider-quotas/antigravity/statusline
```

Run `amon doctor` to verify `conversations/` readiness across resolved
Antigravity roots, `agy` CLI availability and `>= 1.5.22` quota-polling
readiness, and statusline bridge detection.

Requests to `/api/provider-quotas/*` are capped at 64 KB. Before persisting
`provider_quotas.raw_payload`, AgentMonitor filters the payload through a
central per-provider field allowlist (retaining only quota and product/version
metadata and dropping `email`, `subagents`, and other unallowlisted fields) and
enforces a 4 KB UTF-8 byte cap.
Normalized quota buckets preserve each reported pool independently of that raw
payload subset. The legacy primary/secondary windows retain the Gemini-first,
third-party-fallback projection. An email, when supplied, is hashed for history
identity and is not retained in the normalized bucket history.

## Fidelity

When `~/.gemini/antigravity-cli/brain/<uuid>/.system_generated/logs/transcript_full.jsonl`
(or an untruncated `transcript.jsonl` with no `truncated_fields`) is present and
parseable, Antigravity sessions project at `fidelity=full`
(`integration_mode=antigravity-transcript`): the session browser, live stream,
tool analytics, and full-text search expose user prompts, thinking text,
assistant responses, tool calls with decoded arguments, and tool results.
When only a bounded mirror containing `truncated_fields` (such as `transcript.jsonl`)
is available, AgentMonitor projects `integration_mode=antigravity-transcript` at
`fidelity=summary` (summary capabilities with explicit `[truncated: ...]` markers
and `has_full_transcript=false`). When no parseable transcript exists, AgentMonitor
falls back cleanly to `fidelity=summary` (`integration_mode=antigravity-sqlite`),
indexing SQLite `steps` kinds (e.g. `run command`, `view file`). If SQLite `steps`
advance ahead of a lagging transcript, trailing unflushed steps preserve `ended_at`
as summary placeholders until the transcript flushes.

Billing token and cost estimates are imported from SQLite `gen_metadata`
(`ModelUsageStats`: input, output, cache write, cache read, and informational thinking
tokens, without adding the field-1 model enum) via `amon import --source antigravity`
and real-time watcher syncs, keyed by stable generation IDs (`messageId`, then
`providerAssignedMessageId`, then `gen_metadata.idx`) with legacy ordinal `gen:i`
bridging. Per-generation timestamps are recovered from `chat_start_metadata.created_at`
or unique `planner_response` message-ID joins (`timestamp_source` provenance in
`metadata`; unattributed generations keep `client_timestamp` unset). Transcript token
fields feed display-only `context_used_tokens` fallback and never create usage or
cost rows. Use `amon costs repair-antigravity-usage --dry-run --json` / `--apply` to
atomically reconcile pre-Slice 1/Slice 2 imported usage rows, migrate legacy ordinal
IDs, and refresh `sessions` aggregates and `session_trace_summary`. Unknown models
preserve exact token buckets while leaving `cost_usd` unpriced (`NULL`) and
surfacing `cost_coverage=unpriced` (or `partial` on mixed sessions); all-zero
measured generations report `usage_coverage=observed_zero` distinctly from
summary-only sessions (`usage_coverage=unavailable`), and unattributed generation
timestamps or unrecorded/running tool outcomes surface explicitly in v2 trace
coverage, session detail coverage popovers, and the content-free warehouse export.

## Skill, Child, Git, and Tool Evidence

- **Tool correlation & `amon monitor tools`:** SQLite `planner_response` field 7
  and `steps.metadata` field 4 (`ChatToolCall`) supply native call IDs and tool
  names for `generic` tool steps (`read_file`, `run_command`, `edit_file`,
  `write_file`, `invoke_subagent`, etc.). These correlate parallel transcript
  calls deterministically, promote `generic` event rows to named `tool_use` /
  `file_change` events for `amon monitor tools`, and support per-session timing
  in `amon monitor tools --session-id <id>`. Ambiguous multi-call receipts
  without native call IDs stay unpaired.
- **Skill consultations:** Verified non-error reads of `SKILL.md` under
  recognized skill roots (`~/.gemini/config/skills`,
  `~/.gemini/antigravity-cli/builtin/skills`, `~/.agents/skills`,
  `~/.claude/skills`, `~/.codex/skills`, repo-local skill roots, and configured
  catalog directories) emit ordered consultation observations and feed
  `/api/v2/analytics/skills/daily`, `/api/v2/analytics/skills/health`, and
  `/api/v2/sessions/:id/skill-context`, with `CHECKPOINT` entries tracked as
  compactions. Prose path mentions, file edits, failed reads, and unlinked
  ambiguous reads never emit consultations.
- **Child/subagent lineage & inter-agent messages:** Parent/child relationships
  combine `conversation_summaries.db` (`parent_conversation_id`,
  `nesting_depth`, `agent_name`) with explicitly correlated non-error
  `invoke_subagent` and `swarm` spawn tool results (`conversationId` + `Role`
  title fallback). Children with missing parents remain visible at top level
  without losing `parent_session_id`. Outbound `send_message` calls and inbound
  `<SYSTEM_MESSAGE>` `[Message]` frames project as `inter_agent_message` items
  governed by prompt-capture redaction.
- **Git attribution:** Repository discovery uses `browsing_sessions.cwd` from
  `conversation_summaries.db`. Antigravity `run_command` / `shell_exec` Git
  commit and PR calls enter Git attribution only when paired with a confirming
  non-error, non-running tool result (including backgrounded commands stitched
  from subsequent `command_status`, `manage_task`, or `<SYSTEM_MESSAGE>`
  completion receipts); unconfirmed commands produce no commit or PR
  attribution.
