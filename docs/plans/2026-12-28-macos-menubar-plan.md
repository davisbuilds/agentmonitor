---
date: 2026-12-28
author: Antigravity
topic: macos-menubar
status: active
---

# macOS Menu Bar Companion — Lightweight Plan

## Goal

Replace the drifted, unused `agentmonitor-ios` companion with a lightweight,
native SwiftUI macOS 15+ menu bar app (`LSUIElement = true`) colocated in
`macos/` as a zero-dependency SwiftPM package. It acts as a thin read-only
client over the running local AgentMonitor server (`http://127.0.0.1:3141`),
consolidating active sessions, provider quotas, health notices, and Today / 7d /
30d cost & token totals behind a single monochrome menu bar icon.

## Decisions Settled

- **Stack:** Native Swift 6 / SwiftUI `MenuBarExtra` (`.window`), zero third-party
  dependencies, `macOS 15+`.
- **Location:** `macos/` inside `agentmonitor` (SwiftPM package) so Swift models
  and fixtures stay aligned with `/api/v2/*` in the same repo. Existing Node/UI
  gates on Ubuntu stay untouched. `agentmonitor-ios` remains untouched until the
  maintainer chooses to archive it.
- **Closed menu bar footprint:** Icon-only (~18×18pt monochrome 5-bar `amon`
  template glyph matching `frontend/public/favicon.svg`) with an optional small
  corner attention dot (tight quota, offline, stale build, unpriced models, or
  harness drift) — no horizontal text in the menu bar.
- **Interactivity (v1):** Read-only glance + deep-links to `/app/`
  (`#monitor?session=<id>`, `#analytics?view=usage`, `/app/`). Actions (on-demand
  quota refresh, service restart, window focusing, macOS alerts) are deferred to
  Phase 4.
- **Analytics scope (v1):** Today, 7d, and 30d cost and total tokens (all four
  buckets: input + output + cache read + cache write), using local calendar days
  matching `frontend/src/lib/analytics-state.ts`.

## Architecture

- **`AgentMonitorBarCore` (library target):** Pure Foundation/Observation
  module, testable via `swift test` without launching UI:
  - `Models/`: `Codable + Sendable` contracts for `/api/health`,
    `/api/provider-quotas`, `/api/stream` (`stats`, `event`, `session_update`),
    `/api/v2/monitor/sessions`, and `/api/v2/usage/summary`. Unknown enum values
    decode into `.unknown(String)`.
  - `Domain/`:
    - `TimestampParser` — mirrors `frontend/src/lib/format.ts` (`parseTimestamp`,
      handling SQLite UTC space-separated strings, offset-free ISO, and fractional
      seconds).
    - `UsageWindowRange` — local-day `YYYY-MM-DD` window math matching Usage's
      Today (1d), 7d (`today - 6d`), and 30d (`today - 29d`) windows.
    - `QuotaPresentation` — ports `frontend/src/lib/quota-pill.ts` rules
      (active buckets, tightest window, warn ≥60% / danger ≥85%, stale and
      secondary refresh-failure disclosure).
    - `SessionPresentation` — active → idle → recency ordering, subagent folding,
      display titles, and context occupancy.
    - `MenuBarAttention` — derives closed-icon attention state from connection,
      quotas, notices, and active sessions.
    - `Formatters` — compact token counts (carrying 1000K → 1.0M), USD cost,
      relative age, and reset countdowns.
  - `Networking/`: `APIClient` (protocol + `URLSession` implementation) and
    `SSEClient` (`URLSession.bytes` async stream with exponential backoff,
    adapted from `agentmonitor-ios`).
  - `State/`: `MonitorStore` (`@Observable @MainActor`) managing SSE lifecycle,
    throttled on-open refreshes of sessions & Today/7d/30d usage windows, wake
    recovery hooks, and deep-link URL builders.
- **`AgentMonitorBar` (executable target):** SwiftUI `MenuBarExtra` app shell
  (Phase 2).
- **`AgentMonitorBarCoreTests` (test target):** Swift Testing (`@Test`,
  `#expect`) covering JSON decoding against real server response shapes,
  timestamp parsing, date windows, quota/session presentation parity, SSE frame
  parsing, and `MonitorStore` state transitions.

## Phases

1. **Phase 1 — Core Package & Tests (current):**
   - `macos/Package.swift` + `AgentMonitorBarCore` + `AgentMonitorBarCoreTests`
     (plus a minimal compilable `AgentMonitorBar` entrypoint stub).
   - Red/green TDD for models, domain parity helpers, SSE parser, HTTP client,
     and `MonitorStore`.
   - Pass `swift test` and the repo comment ratchet (`python3 scripts/check_comments.py`).
2. **Phase 2 — Menu Bar Icon & Popover UI:**
   - CoreGraphics 5-bar `amon` retina template icon + corner status dot.
   - Instrument Console dark popover: Header, conditional Notices, Quotas,
     Active/Recent Sessions, Today/7d/30d Usage strip, Footer & Settings.
   - Deep-links to `/app/`, `#monitor?session=<id>`, `#analytics?view=usage`.
3. **Phase 3 — Local `.app` Packaging, Launch at Login & Docs:**
   - `macos/scripts/bundle.sh` to emit `AgentMonitor.app` (`LSUIElement = true`)
     with `SMAppService` Launch at Login support.
   - Update `docs/system/ARCHITECTURE.md` and `docs/system/OPERATIONS.md`, plus
     an optional path-filtered `macos-latest` CI workflow for `macos/**`.
4. **Phase 4 — Actions & Notifications (later):**
   - On-demand quota refresh (`POST /api/provider-quotas/:provider/refresh`),
     service restart affordance, optional low-quota/error notifications, and
     terminal/IDE window focusing.
