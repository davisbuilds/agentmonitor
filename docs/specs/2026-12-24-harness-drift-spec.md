---
date: 2026-12-24
author: Claude
topic: harness-drift
stage: spec
status: active
source: conversation
risk_profile: routine
readiness: draft
---

# Harness Drift Spec

## Problem

AgentMonitor reads formats no harness documents or versions: Claude Code and
Codex transcripts, Antigravity conversation databases, hook and status line
payloads, OTEL attributes, and model names. The harnesses change them without
notice, and AgentMonitor keeps rendering plausible numbers.

An investigation on 2026-12-24 read six months of merged pull requests, the
parsers, and one installed store:

- **Every upstream change on record was silent.** None raised a parse error or
  a failing test. All test fixtures are synthetic, so tests encode what the
  parsers believe the format is.
- **Change is constant.** One host saw two to three Claude Code versions a
  week. A new transcript record type appears every one to three weeks, and
  the record types the parsers read gain tens of new keys a month. Almost all
  of it is irrelevant to AgentMonitor.
- **The costly changes were not new record types.** About half the upstream
  changes were new models or prices, which are cheap to fix and already have
  a notice. Of the rest, about a third were new record types. The others were
  fields added, removed or reshaped on records the parsers already read,
  values that changed meaning in place, files that moved or changed
  container, and one renamed OTEL event. More than half of that
  non-pricing group needed a data repair or a full re-parse.
- **Discovery was accidental.** Format changes were found by a manual audit
  or while investigating something else, one to three months after the
  upstream change where the delay is known.
- **Finding was not the only delay.** Several findings waited three to six
  weeks for a fix. One record type that carried a pricing signal was filed as
  known but unused, which hid it from the unknown list for months.
- **One detector works: the unpriced-model notice.** It runs in the server
  and shows in the app. The record-type tally in `verify probe ingestion`
  works only when someone runs it from a development checkout, reports all
  history with no date or version, and stores nothing, so an old unknown type
  looks the same as one that appeared yesterday.
- **Harness versions are not recorded.** Claude Code writes its version on
  every transcript line and Codex in each rollout's `session_meta`; neither
  reaches the store in a queryable form. The version of a CLI on `PATH` is
  not a substitute: a desktop app can write transcripts with its own bundled
  build.
- **Some input is discarded with no count:** OTEL log events with an unmapped
  name, hook posts the server rejects, and status line payloads it does not
  accept.

## Contract

AgentMonitor notices an upstream change that degrades what it shows within a
day of the first affected session, tells the operator in the app without
being asked, and stays quiet about changes that do not matter.

Three rules shape every signal:

1. **Loss, not novelty.** A finding is something the parsers depend on that
   stopped arriving, stopped reconciling, or cannot be classified. A new key
   on a known record is never a finding. A new harness version is context for
   a finding, never a finding itself.
2. **Attributed to a harness version.** Every signal is recorded against the
   harness version that wrote the data, taken from the data.
3. **In the running server.** Signals are collected and surfaced by the
   installed service. A probe may report them; none requires a probe.

The work lands as the slices below. Each is useful alone and each later
signal joins the same surface.

### D0. Close the known catalog gap

The Codex record catalog lists every record type a Codex parser branches on,
and the guard test that enforces this covers every parser file. Until it
does, a signal built on "unknown" raises false findings.

### D1. Version ledger and stored observations

The server keeps, for each transcript source file, counts of what it holds:
record kinds, by the harness version that wrote them, with the first and last
record time of each.

- Counts for a file are replaced whole each time the file is tallied, so
  re-reading a file, or reading it after lines were appended, never counts a
  line twice.
- Rows outlive the source file, so history survives a harness deleting or
  compressing its transcripts.
- Only kinds and counts are stored, never record content. A kind is a bounded
  string, and one file can contribute only a bounded number of distinct kinds.
- Classification as read, known but unused, or unknown is applied when the
  data is read, from the current catalog. Cataloguing a kind changes its class
  without another tally.
- A tally runs in the server in the background, one file per event-loop turn,
  over files that changed since their last tally. Existing history is tallied
  the same way after upgrade, with no parser version bump and no rollback
  copy.
- A v2 read returns, per harness, the versions seen with first and last seen
  times, and each record kind with its class, count, and the version and time
  it first appeared.

Verified when:

- tallying a fixture corpus twice gives the counts of tallying it once, and
  appending lines then re-tallying counts each line once;
- a kind that occurs only from the second of two versions reports that version
  and its first record time as first seen;
- per-harness totals over a corpus equal the `verify probe ingestion`
  record-type tally over the same corpus;
- deleting a tallied file leaves its rows, and the read still reports them;
- a record whose `type` is an oversized or unbounded string is counted under
  one bounded overflow kind;
- on an installed store, the unknown kinds the read returns are the ones the
  ingestion probe returns, each with a first-seen version.

### D2. Loss signals

For each harness, a small set of yields is tracked per harness version: the
share of records of a kind that carry what the parsers take from them. The
first set comes from past incidents: assistant turns with usage, cache writes
with their duration split, tool calls with a paired result, spawn calls that
resolve to a child session, and records with a usable timestamp.

- A yield is flagged when a version with enough records falls below the
  preceding versions' rate by more than a stated margin.
- A version with too few records reports insufficient data and is not flagged.

Verified when a fixture in which the second version omits a field is flagged
at that version; the same fixture with only new, unread keys added is not; and
fixtures reproducing three past incidents (the cache-write duration split
absent, a spawn result that changed shape, a creation time that stopped
arriving) are each flagged.

### D3. Reconciliation against the harness's own totals

`amon costs check-sessions` and `amon costs check-claude-sessions` already
compare AgentMonitor's cost for a session with the figure the harness itself
recorded.
The comparison runs as sessions are imported, and the ratio is kept by
harness version. A finding is raised when a version's ratio leaves the band
the manual check documents. Antigravity records no total and is reported as
uncovered.

### D4. Count what is discarded

Unmapped OTEL log event names, OTEL records with no session, rejected hook
posts, and unaccepted status line payloads are counted by day and by name,
bounded as in D1. An OTEL token type the parser does not know is counted as
unknown, not as input tokens. A name that newly accounts for a material share
of a harness's OTEL records is a finding.

Rejected hook posts are counted in the server. The hook scripts keep treating
a rejection as delivered: spooling a payload the server will reject again
would fill the spool's `rejected/` directory without bound if a harness
changed its hook payload.

### D5. Surface

- `/api/health` carries a drift summary, and the app header shows a notice
  beside the unpriced-model notice when there is an open finding.
- `amon doctor` reports open findings.
- A finding names the harness, the version it first appeared in, when, and
  what the operator can do. It clears when its cause does: the kind is
  catalogued, the yield recovers, or the operator dismisses it.
- The notice ships with the first signal that can raise a finding (unknown
  record kinds from D1).

Verified by a `verify run` scenario: a fixture transcript with an uncatalogued
record kind produces the notice in a real browser, and the notice is absent
for a fixture that only adds keys to known records.

### D6. Triage that fits one person's attention

- `amon drift report` prints open findings and, separately, catalog entries
  marked known but unused that have not been reviewed since the harness
  version they were filed at went out of use.
- Catalog entries record the harness version they were reviewed against.
- The report is the input to at most one triage task a week. How it is
  scheduled belongs to the operator's own tooling, not to this repository.

### D7. Canary session

`verify run` gains a scenario per harness that drives the real, installed
harness through a tiny scripted session of known shape (one prompt, one tool
call, one subagent) and asserts that AgentMonitor's projection of it has that
shape. It catches a change of any class within one run.

### D8. Upstream sources

Where a harness's format is readable ahead of time, diff it: Codex's rollout
types between release tags, and Antigravity's protobuf descriptors against
`src/import/antigravity/fieldmap.ts` on each `agy` upgrade. Feasibility is
unverified.

## Scope

### In Scope

- Claude Code, Codex and Antigravity transcripts and conversation stores, and
  the OTEL, hook and status line inputs.
- Detection, attribution to a version, and an operator-visible finding.

### Out of Scope

- Alerts on new keys, new content-block types, or a version change alone.
- Repairing a parser automatically.
- Price changes for an already priced model. The unpriced-model notice covers
  missing rates; a wrong rate needs a vendor price source and is a separate
  problem.
- Combining stores from more than one host. Each store reports its own drift.

## Assumptions And Constraints

- Tallying reads each changed transcript a second time. The ingestion probe
  reads a whole store's history in seconds, and the background tally reads
  only changed files, so the cost is accepted; D1 measures it on a snapshot.
- Antigravity conversation stores do not record the version that wrote them.
  Until a source is found, Antigravity observations are grouped by month
  instead of version.
- D1 adds tables. It is an additive schema version with no row rewrites and
  no rollback copy.
- New public surface in D1, D5 and D6 (a v2 read, a health field, a CLI
  command) is documented in `docs/api/` and OPERATIONS.md as it lands.
- A harness can change faster than findings are triaged. The containment is
  that findings accumulate with their first-seen version and date, so a late
  triage still knows how much history is affected.

## Open Questions

- **Antigravity version source.** Whether the status line's reported version,
  joined by time, is accurate enough to attribute conversation rows. Blocks
  per-version yields for Antigravity in D2, not D1.
- **Canary quota (D7).** Each run spends provider quota. Whether it runs
  automatically when a version is first seen or only on request is the
  maintainer's decision, needed before D7 is scheduled to run.
- **Yield margins (D2).** The drop that counts as a finding is set from the
  per-version spread measured on a real store once D1 has history.

## Order

D0, then D1 with the D5 notice for unknown kinds, then D2 and D3, then D4, D6,
D7 and D8. D2 and D3 depend on D1's per-version attribution. D7 and D8 are
independent of the rest.
