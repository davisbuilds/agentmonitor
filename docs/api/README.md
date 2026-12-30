# API Docs

AgentMonitor exposes unversioned ingestion and stream routes and a canonical v2
application contract. Exact routes are executable source facts; this page records ownership
and directs readers to the relevant contract.

## v1 Compatibility Surface

V1 owns event and OTLP ingestion, provider quota bridges, health, and the shared
SSE stream. It serves no reads: the former `GET /api/events`, `/api/stats*`,
`/api/sessions*`, and `/api/filter-options` routes answer 404; their v2
equivalents live under `/api/v2/monitor/*`.

- Ingest semantics: [event-contract.md](event-contract.md)
- Route source: [../../src/api/router.ts](../../src/api/router.ts)

## Startup Health And Readiness

`GET /api/health` returns HTTP 200 and `status: "ok"` once the listener is up,
including during warmup and after a warmup failure. Its top-level `version`
field reports the running package SemVer read from root `package.json` at
startup. Its `startup` object reports progress and the first failure.

- `ready` becomes `true` when post-listen warmup succeeds, including the initial
  watcher sweep when enabled. It stays `false` when a warmup phase fails.
- `watcher_synced` becomes `true` after the initial watcher sweep completes.
  With `--no-watch`, it is `true` from the first health response.
- `trace_backfill_pending` becomes `false` once trace-summary backfill finishes
  or confirms the summaries are current.
- `error` is `null` until a warmup phase fails. It then holds a short string
  identifying the first failed phase and its error.

The server still attempts the remaining warmup phases after a failure.
Scheduled event auto-import, when enabled, starts after those attempts finish.

On successful warmup, the shared `GET /api/stream` broadcasts one SSE data
message with this JSON body.

```json
{
  "type": "startup_ready",
  "payload": {
    "ready": true,
    "watcher_synced": true,
    "trace_backfill_pending": false,
    "error": null
  }
}
```

Subscribe without `agent_type` or `event_type` to receive this live-only message.
Read `GET /api/health` after connecting or reconnecting to reconcile readiness
if the transition occurred before the stream opened. Use `build.stale` on a
tracked build to check whether the service still needs to load a rebuilt
artifact. The [service operations guide](../system/OPERATIONS.md) covers
rebuild and restart.

## v2 Canonical App Contract

The Svelte app and agent-first CLI consume v2. Its route families cover Monitor,
Live, sessions, search, analytics, usage, insights, benchmarks, trace quality,
operational metrics, pins, skill context, harness drift, and filter metadata.

- Content-free activity reads and their coverage limits: [activity-contract.md](activity-contract.md)
- Route source and response wiring: [../../src/api/v2/router.ts](../../src/api/v2/router.ts)
- Query contracts: [../../src/db/v2-queries.ts](../../src/db/v2-queries.ts)

### Harness drift

`GET /api/v2/harness-drift` reports what the transcripts of each harness hold:
the harness versions seen, and every record kind with its class, count, and the
version and time it first appeared.

- `collected: false` means the server has not tallied any transcript yet, which
  is different from having found nothing. The lists are then empty.
- Counts are per transcript, not per session. A harness that copies history
  into a new transcript is counted in both, so these are not product totals.
- A kind's `class` (`read`, `known_unused`, `unknown`, `untyped`, `overflow`)
  is decided when the response is built, from the current record-type catalog.
  Cataloguing a kind changes its class in the next response.
- A `version` or `first_seen_version` of `null` means no line in the transcript
  named a version. Antigravity conversation stores never do.
- Entries with `field: true` are top-level transcript keys counted beside their
  records. They are left out of `unknown_kinds` and of each version's `records`.
- Each harness also lists `yields`: how much of what the parsers take from
  its records is still arriving, compared between harness versions. A yield is
  a share from 0 to 1. `field` yields count records of a kind that carry a
  value the parsers read, `presence` yields count transcripts that hold a
  record kind at all, and `typed` is the share of lines that name a type.
  Codex token counts and turn contexts are looked for only in rollouts the
  model answered in, reviews left out: Codex also writes rollouts for
  conversations that run no turn of their own.
- Versions are compared in pools. Consecutive versions are pooled until they
  hold enough opportunities (50 records, or 20 transcripts for a presence
  yield), and a pool is flagged when its rate is more than 10 points (50 for
  presence) below the pooled rate of the last three pools that were not
  flagged. `pools` lists the 12 most recent.
- A fall recorded in `src/drift/dispositions.ts` is not flagged. `accepted`
  lists what each entry for the yield came to on this store: `in_effect`,
  `not_judged` when the store has no version from that one on, no baseline
  before it, or less than a pool of records since with no fall in them, or
  `no_fall`. Where one is in effect, the version it was applied
  at begins a pool marked `accepted: true`, with no `baseline_rate`, and later
  pools are compared from it on. The entry's `rate` and `through_version` are
  that pool's rate and last version, null until a pool holds it: a small
  accepted version is measured together with the versions after it.
- While a yield is `dropped`, `baseline_versions` lists the version ranges
  the fall is compared with, and `accept_at_version` is the version to name
  in an entry that would accept it: the first from the fall on whose own rate
  fell, whose acceptance leaves nothing flagged, and whose accepted level is
  the level the yield is at now; failing that, the first whose own rate fell,
  then the earliest whose acceptance leaves nothing flagged. Both are empty
  or null otherwise.
- A yield's `status` is `dropped` while its most recent pool is flagged, with
  the version and time the run of flagged pools began; `insufficient_data`
  when no pool is full yet; and `unversioned` when the harness's records name
  no version, as Antigravity's do, so there is a rate but nothing to compare.
- `arrivals` says, for each harness that reports sessions while they run
  (Claude Code through hooks, Codex through OpenTelemetry), how many of those
  sessions also have an imported transcript. It counts the 10 most recent
  sessions of the last 14 days that reported at least 5 live events and have
  been quiet for an hour. A session row that live events created on their own
  is not a transcript. For Claude Code, `status` is `missing` when at least 5
  are counted and fewer than half have a transcript, and `insufficient_data`
  below 5; a session whose transcript is on disk but matches the sync exclude
  patterns is left out, and when those transcripts cannot be listed no session
  is judged. Codex is `not_judged`: it reports every conversation over
  OpenTelemetry, including the ones it keeps no rollout for (a run started
  with `--ephemeral`, and its own background and approval-review threads),
  and nothing it sends tells those apart, so its counts are given and
  nothing is concluded from them.
  Antigravity reports no live sessions and has no entry. `arrivals` is read
  from live activity, so it is filled when `collected` is false.
- `discards` says, for each harness and each channel input reaches the server
  on (`otel_log`, `otel_metric`, `event_post`), what became of the records it
  sent in the last 14 days: `records`, of which `mapped`, `skipped` on purpose
  and `discarded`, and how much of `discarded` falls under names listed as
  known (`known_discarded`). Each entry of its own `discards` list is one name
  with one outcome: `unmapped` (no parser maps the name, so the record is
  dropped), `no_session` (mapped, but it names no session), `untyped` (a token
  count whose type no parser knows, stored as input tokens) or `refused` (the
  ingest contract or the route rejected it). `share` is the name's records over
  the channel's records apart from the skipped ones.
- A name is the OTEL event or metric name, or an event post's type. A name
  followed by `:` and a second part is a form of it: an event the parser maps
  only in other forms, a token type, the field the contract refused,
  `histogram` for a metric that is stored when it comes as a counter, or, on a
  mapped log record with no session, the endpoint the request went to
  (`codex.api_request:models`; `other` for any endpoint the parser does not
  list). `(unnamed)` is a record with no name, followed by `:` and the
  instrumentation scope it came under when that reads as a name of at most
  80 characters (`(unnamed):codex_otel::auth_storage`). `(other)` is every name that could not
  be stored (a character outside letters, digits and `. _ - :`, more than 96
  characters, or past 512 names for the harness and channel in a day), and
  `(protobuf)`, `(unreadable)` and `(too_large)` are whole requests nothing
  could be read from. The second part of a name can be an attribute's value
  (an event kind or a token type), kept only when it reads as a name. Nothing
  else from a record is stored: no other attribute value and no body.
- The harness is read from what the sender says it is. `other` is a sender
  that names no known harness; its names are kept as `(other)`. What it had
  refused keeps the contract's field name or one of the fixed names above.
- An entry is `known` when `src/otel/known-unused.ts` lists it, and `material`
  when it is not known and at least 50 records carry it and, for an outcome
  other than `refused`, they are at least 5% of the channel and the harness is
  a known one. A refused name is material only while it was last counted
  today or yesterday (UTC). A prefix in the known list covers a `:histogram`
  name only when that name was never stored as a counter. The list holds up to 50 names, material first,
  then those not known, then the known; `unlisted_discards` counts the rest.
- Counts are held in memory and stored every 15 seconds and at shutdown, so
  they lag by that much and a process that is killed loses up to that much.
  Only counts made under the mapping the running server was built with are
  read, so a build that maps a name stops reporting what earlier builds
  dropped under it. `discards` is filled when `collected` is false.
- The response carries no transcript content, path or session id.

`GET /api/health` and the shared SSE `stats` message carry a `harness_drift`
summary of the same data, which the app's header notice shows.

- `findings` lists the open findings, newest first seen first, at most 20.
  `total` counts them all. `collected` means the same as above.
- A finding's `signal` says what raised it, and decides its other fields.
  `unknown_record_kind` is a record kind no parser knows, with the harness,
  the version and time it first appeared, and how many records and
  transcripts hold it. `yield_drop` is a yield whose status is `dropped`, with
  its `label`, the current and earlier rate, and the version the drop began.
  `transcripts_missing` is an arrival whose status is `missing`, with the
  live source, how many recent sessions were judged and how many have a
  transcript; it names no version, and its time is when the oldest judged
  session with no transcript began. It can be listed while `collected` is
  false. `discarded_input` is a material entry of `discards`, with its
  `channel`, `name`, `outcome`, `records`, `share` and `window_days`; its
  version is the one that first sent it, null when none was named, and its
  time is the first day it was counted. It can be listed while `collected`
  is false too.
- A finding closes when its cause does. For an unknown kind, that is a server
  running a build whose catalog lists it. For a yield, that is a pool back
  within its margin. For missing transcripts, that is half or more of the
  recent sessions having one again. For dropped input, that is a server
  running a build that maps the name or lists it as known, or for a refused
  name, two days without a refusal.
- The summary follows a new tally at once, live sessions and dropped input
  within a minute, and the catalog and the known list only at startup.

Response-shape compatibility is enforced by the API and CLI test suites. Add
durable semantics here or in a focused contract document when an external client
needs more than the TypeScript route and query definitions.

`GET /api/v2/monitor/stats` and the shared SSE `stats` message carry
`quota_monitor` with the same freshness semantics as `GET /api/provider-quotas`.
A snapshot with windows is `stale` if the latest refresh failed, any window's
reported reset time has passed, or `windows_observed_at` is older than the
source's freshness limit. The limit is three configured poll intervals for
`codex-app-server` (three minutes by default), `claude-oauth-usage`,
`claude-ratelimit-headers`, and `antigravity-cli-usage` (15 minutes by default
for each), and 60 minutes for statusline bridges and other sources.
`claude-ratelimit-headers` is the Claude poll's token file fallback; it and
`claude-oauth-usage` are one collector. Native Claude and Antigravity polls use
their start time: a poll finishing after a newer pushed reading cannot replace
it. When the collector that produced the current reading fails, the snapshot
retains the last good values and their observation time, sets `status=error`
and `stale=true`, and breaks history continuity. Claude (statusline bridge and
OAuth poll) and Antigravity (statusline bridge and CLI poll) each have two
collectors. A failure of the other collector leaves an `available` reading's
`status`, `source`, `stale` and history unchanged. It sets only `error_message`
and moves `updated_at` to the failed attempt, so on an `available` snapshot an
`error_message` with `updated_at` later than `windows_observed_at` means another
collector's refresh failed at `updated_at`. The reading's own collector clears
it on its next write. An explicitly different account does not inherit the
previous account's stale values.

Snapshots add `buckets`, an array of named quota pools with `id`, `label`,
`used_percent`, `remaining_percent`, `remaining_amount`, `resets_at`,
`window_minutes`, `disabled`, and `observed_at`. Unknown amounts, percentages,
durations, and resets are null. A legacy reading with no recorded timestamp can
have an empty `observed_at`. Count quotas do not imply a percentage. The existing
`primary` and `secondary` fields remain compatible; AGY projects Gemini windows
there, falling back to third-party windows when Gemini is absent. Its `buckets`
preserve all reported pools. Codex and Claude retain their existing two-window
collection coverage. Migrated legacy snapshots expose derived buckets without
backfilling history.

`POST /api/provider-quotas/:provider` accepts up to 64 unique named `buckets`,
plus optional `source_version` and `account_key` (hashed for history). Values must
be finite, percentages within 0–100, and amounts nonnegative. Invalid bounded
fields return HTTP 400. Explicit older or equal snapshot timestamps are ignored.
When no buckets are supplied, the existing primary/secondary inputs are used.

`GET /api/v2/search` and `amon sessions search` read `q` as FTS5 query syntax
(`AND`, `OR`, `NOT`, `"phrases"`, `prefix*`). When SQLite rejects it as syntax (a
hyphenated name, an unmatched quote, a stray colon), each whitespace-separated
word is matched literally instead, so the request returns results rather than
HTTP 400.

For `GET /api/v2/search` and `amon sessions search`, pass the response’s `cursor` to
continue the same query and sort. Omit it to start over. A malformed cursor or one
from the other sort produces HTTP 400 or CLI exit 2. A full page can return a cursor
even when the following page is empty.

`GET /api/v2/analytics/git-activity` accepts `commit_scope=mine` for commits
matching the server's Git author emails or proved by a monitored session.
The scope applies to commit counts and their coverage. With `mine`,
`author_identity_configured` tells the client whether author-email matching
was available. The endpoint returns all contributors when `commit_scope=all`
or the parameter is omitted. See [Git activity setup](../system/OPERATIONS.md)
for author aliases.

`GET /api/v2/sessions/:id/skill-context` separates validated Codex catalog
emissions in `catalog.occurrences` from the latest reconstructable state in
`catalog.current`. Each occurrence identifies its source, full or update kind,
and scope. Its byte measurement describes the retained block. A current
source reports its effective entries and basis when observed or a reason when
unknown. Only a supported harness-wide full listing is eligible for comparison
against a harness-wide expected realization. Pathless AGENTS.md evidence has
a null file path. Previously derived Codex evidence reports
`codex_context_evidence_unverified` until its source is reprocessed.

## Related Docs

- Product surface and feature notes: [../system/FEATURES.md](../system/FEATURES.md)
- Architecture and data flow: [../system/ARCHITECTURE.md](../system/ARCHITECTURE.md)
- Runtime and integration setup: [../system/OPERATIONS.md](../system/OPERATIONS.md)
