# Changelog

## [0.7.0](https://github.com/davisbuilds/agentmonitor/compare/v0.6.0...v0.7.0) (2026-12-30)


### Features

* **macos:** default sessions list to 4 visible rows ([b90b167](https://github.com/davisbuilds/agentmonitor/commit/b90b167c54cec2e8777cd4d9b7b8abc8b56ec898))
* **macos:** default sessions list to 4 visible rows ([c8f5820](https://github.com/davisbuilds/agentmonitor/commit/c8f58203274720be8f40a787e8c51a2a67cb1be8))
* **macos:** show version label in menu bar settings ([daf404c](https://github.com/davisbuilds/agentmonitor/commit/daf404c04b882cc8c4f392a3ebae3754c1fdcb32))
* **macos:** show version label in menu bar settings ([8406639](https://github.com/davisbuilds/agentmonitor/commit/84066396aec568600b104eb61e0f480870ca1f1a))


### Bug Fixes

* **antigravity:** count user messages by the shared rule ([d1238b3](https://github.com/davisbuilds/agentmonitor/commit/d1238b3d81086a0e19fb1447e9625f0b173d2454))
* **db:** copy the store before recounting user messages ([52ebde8](https://github.com/davisbuilds/agentmonitor/commit/52ebde8ae52e69147f7fbfca1c16ffa7a31e3294))
* **db:** keep a linked subagent's user count at zero when it syncs again ([ffb0d16](https://github.com/davisbuilds/agentmonitor/commit/ffb0d16f21e1b86dc279b01f4e458deb448f84d8))
* **live:** keep the injected mark when a prompt is redacted ([03273ac](https://github.com/davisbuilds/agentmonitor/commit/03273ac7bc68d0171afeb46fa8a1b82ad9bdd4d0))

## [0.6.0](https://github.com/davisbuilds/agentmonitor/compare/360d9842c384021829eac29cdc8521f1794cb03c...v0.6.0) (2026-12-30)

First tagged SemVer baseline release for `@davisbuilds/agentmonitor`, establishing a single release version across the server, `amon` CLI, `/app/` dashboard, `hooks/`, and macOS menu bar bundle.

### Features

* **version:** expose running package version in `GET /api/health`, `amon health`, the `/app/` header (refreshing automatically across SSE reconnects), and the macOS menu bar bundle (`macos/scripts/bundle.sh`) ([89c430d](https://github.com/davisbuilds/agentmonitor/commit/89c430d30a38e5ee4e15f1ae4f9cfb2e6c56cbe2))
