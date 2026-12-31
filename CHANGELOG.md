# Changelog

## [0.9.0](https://github.com/davisbuilds/agentmonitor/compare/v0.8.0...v0.9.0) (2026-12-31)


### Features

* **insights:** generate on a ChatGPT or Claude plan ([09870c1](https://github.com/davisbuilds/agentmonitor/commit/09870c1e8b091f971c7f1f8ba6c58c533809cfb9))


### Bug Fixes

* **insights:** close the remaining gaps in plan access ([80354a6](https://github.com/davisbuilds/agentmonitor/commit/80354a6bd72dce2e62cba7a90c85721139265795))
* **insights:** keep session prompts from loading Codex skills ([68cf0c1](https://github.com/davisbuilds/agentmonitor/commit/68cf0c1c1cd13c0e7bf000ff4d8ea88cba47f1aa))
* **insights:** pass an absolute CLAUDE_CONFIG_DIR through unchanged ([a54c95e](https://github.com/davisbuilds/agentmonitor/commit/a54c95e3a3b19ee184a40a7a06d7e39673092500))
* **insights:** stop the provider CLI when AgentMonitor is stopped ([1cf5a05](https://github.com/davisbuilds/agentmonitor/commit/1cf5a05a2c0891e68088c53b4abb954e892ecaf0))
* **pricing:** add Gemini 4 Helium rate card and tier classification ([d231269](https://github.com/davisbuilds/agentmonitor/commit/d23126905997bddd01a0258872023b00a9f9ae7b))
* **pricing:** add Gemini 4 Helium rate card and tier classification ([375e504](https://github.com/davisbuilds/agentmonitor/commit/375e50486cf8e588074db6a0f52b465c3a8b1988))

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
