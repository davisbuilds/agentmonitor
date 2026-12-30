# Changelog

## [0.6.0](https://github.com/davisbuilds/agentmonitor/compare/360d9842c384021829eac29cdc8521f1794cb03c...v0.6.0) (2026-12-30)

First tagged SemVer baseline release for `@davisbuilds/agentmonitor`, establishing a single release version across the server, `amon` CLI, `/app/` dashboard, `hooks/`, and macOS menu bar bundle.

### Features

* **version:** expose running package version in `GET /api/health`, `amon health`, the `/app/` header (refreshing automatically across SSE reconnects), and the macOS menu bar bundle (`macos/scripts/bundle.sh`) ([89c430d](https://github.com/davisbuilds/agentmonitor/commit/89c430d30a38e5ee4e15f1ae4f9cfb2e6c56cbe2))
