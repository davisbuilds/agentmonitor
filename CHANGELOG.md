# Changelog

## [0.9.1](https://github.com/davisbuilds/agentmonitor/compare/v0.9.0...v0.9.1) (2026-12-31)


### Bug Fixes

* **database:** copy a live store in one pass ([04be7f9](https://github.com/davisbuilds/agentmonitor/commit/04be7f9c34a6f2fcffde859b924756c30f376273))
* **database:** copy a live store in one pass ([7700d64](https://github.com/davisbuilds/agentmonitor/commit/7700d647b08bf5ef77893983dfd99671c5ce4424))

## [0.9.0](https://github.com/davisbuilds/agentmonitor/compare/v0.8.0...v0.9.0) (2026-12-31)

### Features

- Insights can be generated on your ChatGPT or Claude plan through a signed-in Codex CLI or Claude Code, including under the login service. This is preferred over an API key when both are available; set `AGENTMONITOR_INSIGHTS_AUTH=api_key` to keep using only API keys. ([#505](https://github.com/davisbuilds/agentmonitor/pull/505))
- The default insight models are now `gpt-6-luna`, `claude-sonnet-5-6` and `gemini-3.5-flash-lite`, replacing models their providers have shut down. ([#505](https://github.com/davisbuilds/agentmonitor/pull/505))
- An insight the provider cut short is reported as an error instead of being saved. ([#505](https://github.com/davisbuilds/agentmonitor/pull/505))
- The Analytics tabs no longer make the page wider than a phone screen. ([#505](https://github.com/davisbuilds/agentmonitor/pull/505))

### Bug Fixes

- Added `gemini-4-helium` (`gemini-helium`) pricing and `helium` tier classification so Antigravity and Gemini API usage for Gemini Helium is priced and categorized instead of reporting as unpriced ($0). Restart `amon` after updating to backfill existing unpriced rows. ([#507](https://github.com/davisbuilds/agentmonitor/pull/507))

## [0.8.0](https://github.com/davisbuilds/agentmonitor/compare/v0.7.0...v0.8.0) (2026-12-30)

### Features

- The macOS menu bar panel is more compact. Connection status now sits in the footer
  beside the last update time, and hovering over the drift dot shows its notice there. ([#506](https://github.com/davisbuilds/agentmonitor/pull/506))
- Messages you type while Claude Code is still working now appear in the session
  browser, search and user-message counts, so those counts will rise. ([#502](https://github.com/davisbuilds/agentmonitor/pull/502))
- The first start after upgrading re-reads every Claude transcript. On a 3.8 GB store,
  the server stopped responding for 40 to 70 seconds and finished in about three
  minutes. Sessions whose transcript is gone don't gain their missing messages. ([#502](https://github.com/davisbuilds/agentmonitor/pull/502))

### Bug Fixes

- An empty Antigravity conversation no longer makes every server start copy or re-check
  the whole database, which took 25 to 59 seconds on a 3.8 GB store. The first start
  after upgrading may still do it once. ([#501](https://github.com/davisbuilds/agentmonitor/pull/501))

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
