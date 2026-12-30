# Changelog

## [0.8.0](https://github.com/davisbuilds/agentmonitor/compare/v0.7.0...v0.8.0) (2026-12-30)


### Features

* **macos:** simplify header to single line and show drift notice inline in footer on hover ([fee644c](https://github.com/davisbuilds/agentmonitor/commit/fee644cf14fdcf1ed28542c270305226f7ba8902))
* **macos:** simplify header to single line and show drift notice inline in footer on hover ([40986c6](https://github.com/davisbuilds/agentmonitor/commit/40986c6c0fba06e7d4a3bdaa94819471b64b6a7d))
* **parser:** store messages typed while Claude Code is working ([6d2537b](https://github.com/davisbuilds/agentmonitor/commit/6d2537b395646498a40c4acd8b4d7ec74b0b4875))

## [0.7.0](https://github.com/davisbuilds/agentmonitor/compare/v0.6.0...v0.7.0) (2026-12-30)

**Before upgrading:** the first start recounts stored sessions, and the server does not
answer health checks until it finishes. That took 52 seconds on a 3.8 GB database. If any
count changes, it first saves a copy as `data/backups/rollback.db`. Version 0.6.0 cannot
open an upgraded database; restore that copy to go back. ([#497](https://github.com/davisbuilds/agentmonitor/pull/497))

### Features

- The menu bar app shows 4 sessions by default instead of 6. The rest stay behind
  the "Show all" toggle. ([#500](https://github.com/davisbuilds/agentmonitor/pull/500))
- The menu bar app's settings show its version. ([#498](https://github.com/davisbuilds/agentmonitor/pull/498))

### Bug Fixes

- **User message counts are lower, including for past sessions.** Only messages a person
  sent now count. Notifications, summaries, injected instructions and subagent prompts
  used to be included, about 4 in 10 on one machine. Total message counts are
  unchanged. ([#497](https://github.com/davisbuilds/agentmonitor/pull/497))
- Interrupted skill calls are now detected. That rate always read zero before. ([#497](https://github.com/davisbuilds/agentmonitor/pull/497))

## [0.6.0](https://github.com/davisbuilds/agentmonitor/compare/360d9842c384021829eac29cdc8521f1794cb03c...v0.6.0) (2026-12-30)

First tagged SemVer baseline release for `@davisbuilds/agentmonitor`, establishing a single release version across the server, `amon` CLI, `/app/` dashboard, `hooks/`, and macOS menu bar bundle.

### Features

* **version:** expose running package version in `GET /api/health`, `amon health`, the `/app/` header (refreshing automatically across SSE reconnects), and the macOS menu bar bundle (`macos/scripts/bundle.sh`) ([89c430d](https://github.com/davisbuilds/agentmonitor/commit/89c430d30a38e5ee4e15f1ae4f9cfb2e6c56cbe2))
