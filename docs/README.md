# Documentation

This folder holds durable reference material that source and Git history do not
communicate efficiently. Source, tests, `amon --help`, and live GitHub settings
remain authoritative for exact routes, response types, flags, configuration
parsing, schema details, and repository settings.

## Start Here

- New to the project: [../README.md](../README.md)
- Running the app locally: [system/OPERATIONS.md](system/OPERATIONS.md)
- Understanding the product surface: [system/FEATURES.md](system/FEATURES.md)
- Understanding the internals: [system/ARCHITECTURE.md](system/ARCHITECTURE.md)

## API

- API index: [api/README.md](api/README.md)
- v1 ingest contract: [api/event-contract.md](api/event-contract.md)
- Content-free activity read semantics: [api/activity-contract.md](api/activity-contract.md)

## Integrations

- Claude Code hooks: [../hooks/claude-code/README.md](../hooks/claude-code/README.md)
- Codex OTEL setup: [../hooks/codex/README.md](../hooks/codex/README.md)

## System

- Features and product surface: [system/FEATURES.md](system/FEATURES.md)
- Operations and recovery workflows: [system/OPERATIONS.md](system/OPERATIONS.md)
- Architecture, data ownership, and invariants: [system/ARCHITECTURE.md](system/ARCHITECTURE.md)
- App design system and brand assets: [system/DESIGN.md](system/DESIGN.md)
- Local trace-quality layer: [system/trace-quality.md](system/trace-quality.md)
- Read-only usage budgets: [system/usage-budgets.md](system/usage-budgets.md)
- Declared plan prices: [system/plan-prices.md](system/plan-prices.md)

## Project

- Vision and product direction: [project/VISION.md](project/VISION.md)
- Roadmap: [project/ROADMAP.md](project/ROADMAP.md)
- Future work: [project/BACKLOG.md](project/BACKLOG.md)
- Durable decisions: [project/DECISIONS.md](project/DECISIONS.md)
- Git history policy: [project/GIT_HISTORY_POLICY.md](project/GIT_HISTORY_POLICY.md)

## Archive And Planning

- Active specs: [specs/](specs)
- Active implementation plans: [plans/](plans)
- Historical designs, specs, plans, and research: local gitignored `docs/archive/`
