# Decision History

Durable decisions that are no longer active follow-ups. Keep the evidence needed
to revisit a decision, but do not use this file as a roadmap or changelog.

## Align context occupancy to the active compaction window (2026-12-29)

**Decision:** store each harness's active auto-compaction ceiling in
`browsing_sessions.context_window_tokens` when the statusline bridge reports
one, matching Codex's reported `model_context_window` and the harnesses' own
CLI statuslines, and fall back to the guarded model/agent raw capacity when no
statusline ceiling is available.

**Supersedes:** the 2026-07 decision not to infer the Claude context window
from the statusline bridge (which predated numeric `context_window` fields and
had only the ambiguous `exceeds_200k_tokens` boolean).

**Evidence:** Codex already reports its effective compaction window (`258,400` /
`475,000`), while Claude Code (since 2.1.336) and Antigravity (since 1.5.30)
report `context_window.used_percentage` against the active auto-compaction
ceiling alongside `total_input_tokens` and raw `context_window_size`. Dividing
by raw 1M / 1 MiB capacity made Claude and Antigravity sessions read ~40–51%
right as they compacted. Deriving the effective ceiling from `used_percentage`
(preserving it across transcript/SQLite syncs, brief >100% pre-compaction
overshoots, and low-percentage integer rounding ambiguity) aligns `/app/` and
the macOS menubar app with all three harnesses' statuslines without a schema or
v2 API change.

**Revisit when:** the UI needs to render both the compaction ceiling and the
raw model capacity simultaneously in separate fields.

## Keep one read worker free of slow reads (2026-12-14)

**Decision:** the read pool classifies each named read by its recent duration
(100 ms or more is bulk), lets bulk reads hold at most all but one worker, and
dispatches queued quick reads before bulk ones. The default pool grows from three
workers to four, so bulk reads keep the three they had.

**Evidence:** on a 2026-12-14 snapshot of the local store, compiled servers
alternated A/B over two rounds with unlimited client connections (Portless serves
the app over HTTP/2). A 3 ms read issued while the Git view's three slow reads ran
took 0.65-0.97 s; with the lane, 2-4 ms. During a warm Overview load the cheap
cards (activity, projects, tools, agents, velocity, change markers) finished
170-285 ms in; with the lane, 4-35 ms. The Overview's total stayed at about
0.6 s, bounded by headlines. Reserving a worker out of three instead slowed the
Git view from about 1.3 s to 1.8-2.2 s, since its three slow reads shared two
workers. Server RSS after the runs rose about 100 MB with the fourth worker.

**Revisit when:** a page's slow reads outnumber the bulk workers often enough to
matter, or worker memory becomes a constraint.

## Serve Analytics reads from worker threads (2026-12-11)

**Decision:** run the Analytics and Usage reads on a pool of `worker_threads`
readers, each with its own query-only SQLite connection, instead of on the main
thread's single connection. Writes stay on the main thread.

**Evidence:** on a 2026-12-11 snapshot of the local store, each Analytics tab
fires its requests together, and the single-threaded server answered them one
after another, so a tab waited for the sum of its reads, and hook and OTLP
ingestion waited behind them (health checks stalled up to 2.3 s during a tab
load). With three workers, under the browser's six-connection limit: Overview
1.6-2.6 s to 0.8 s, Git 2.7-2.9 s to 1.2 s, Skills 1.1 s to 0.6 s, Usage 1.5-1.7 s
to 0.7 s, and health checks during a load stayed under 25 ms. Responses were
identical apart from timestamps. Running the same build with the pool off
reproduced the baseline.

**Revisit when:** a read must write, reads need results the main thread holds in
memory, or worker memory (one connection cache and module set per worker)
becomes a constraint.

## Do not batch the Analytics Overview fetches (2026-07-14)

**Decision:** do not add an `/api/v2/analytics/overview` endpoint solely to batch
the page's independent reads.

**Evidence:** on the 122K-row development database, each analytics endpoint
returned in 1–4 ms (about 14 ms total SQL). The Usage overview improvement removed
redundant coverage work; Analytics has no comparable repeated computation. The
same measurement ruled out the fan-out as the cause of the capability-banner E2E
flake, whose likely area is cold first navigation.

**Revisit when:** profiling finds material duplicated work or latency that a
combined read can eliminate; diagnose the E2E flake separately.

## Monitor filters by agent only (2026-10-15)

**Decision:** Monitor offers a single filter, Agent. Project, event type, tool,
model, branch, and source filtering live in Sessions and Analytics.

**Evidence:** Monitor's bar offered seven filters, but only Agent reached every
read. Project narrowed just the two cost figures; event type, tool, model,
branch, and source narrowed just the recent-event rows inside each agent card.
The stats strip (`/api/v2/monitor/stats`) takes only an agent and a start time,
and a project filter there would scan the events table without a matching index,
where the agent filter needed a dedicated index and plan test to stay fast. With
Monitor showing only what is running now, few cards remain to filter.

**Revisit when:** Monitor regularly shows enough concurrent sessions that
narrowing them by project matters. Then add project to the stats read with an
index measured on a snapshot (`verify probe plans`), and apply it to the cards
and live events in the same change. A `mode` facet would likewise want a
dedicated column rather than `json_extract` on `sessions.metadata`.

## Leave pre-fix Claude rows without a transcript as stored, and disclose (2026-10-29)

**Decision:** Claude rows imported before the 2026-09-22 per-turn billing fix
whose transcript is gone keep their stored usage and cost. FEATURES discloses
that Claude cost from before mid-July 2026 likely reads high. No heuristic
correction and no per-row marker for now.

**Evidence:** the importer then billed a turn once per content-block line.
`amon costs repair-claude-usage` corrects only rows whose transcript survives,
and transcripts restored from offsite backups reach back only to mid-July.
In the months they cover, the repeat lines were about half of July's checkable
imported cost and about a third of August's; that earlier months carry
similar inflation is a hypothesis. The alternatives each had a cost:

- Collapsing identical `(session, timestamp, usage)` tuples would recover most
  of the remainder, but it also collapses distinct turns that share a tuple. How
  often they do is unmeasured, so it trades a known overstatement for an
  unknown understatement.
- A provenance marker that labels these rows in the UI is honest, but it is a
  schema and read-path change across every cost surface. The disclosure gives
  the same warning without that change.

**Revisit when:** a decision rests on Claude cost from before mid-July 2026, or
older transcripts turn up. Measure how often distinct turns share a usage tuple
before any collapse; if a per-row warning is wanted instead, add the provenance
marker.

## Leave Claude Code OTEL export off (2026-10-27)

**Decision:** amon ingests Claude Code's OTEL metrics correctly, but the
installed Claude Code does not export them, and enabling export is not planned.
The import already covers what the metrics would add.

**Evidence:** measured on 2026-10-27 with Claude Code 2.1.311 against a scratch
database:

- Before the parser fix in the same PR, every metric row was stored under
  session `unknown` and every log record was dropped. Claude Code puts
  `session.id` on each point and record, not on the resource, so enabling
  export would have double-counted Claude cost permanently.
- With the fix, each session's metric cost equals its imported cost exactly,
  and the import covers every metric row once the transcript lands.
- Logs and metrics do not double-count: amon stores Claude's `api_request` log
  with no tokens or cost, because Claude sends `cost_usd` and `input_tokens`
  under plain names. A test pins "counted once" so a parser that learns those
  names must deduplicate.
- What enabling would add: a live lead of seconds over the file watcher, and
  usage for sessions whose transcript never reaches this machine. Claude's own
  cost is already checked through `cost-state` (`amon costs check-sessions`).
  Active time, lines changed, commits and edit decisions are exported but not
  stored.
- Space: about five rows per session, model and active export interval, each
  about 1 KB with indexes. At the measured activity that is roughly 7-15% more
  events rows a day, well under 1% of the database a month. Logs add about as
  many rows again with no usage in them. Prompts and responses arrive redacted
  by default; every point carries account identifiers, which amon does not
  store.

**Revisit when:** Claude runs where its transcripts do not reach this machine,
or active-time or edit-decision metrics are wanted (that also needs metric
ingestion beyond tokens and cost). Enable metrics only.
