# Git History And Branch Hygiene

This document records the intended history policy. GitHub is authoritative for the
current remote settings; verify it before a merge-policy decision that depends on
the exact configuration.

Merge settings and main protection verified against `davisbuilds/agentmonitor`:
2026-12-30. Query GitHub live before relying on current remote enforcement.

## Intended Policy

- Preserve meaningful commit boundaries. Squash merging stays disabled.
- Use a merge commit by default so the PR remains a discoverable boundary.
- Rebase and merge when the branch already contains clean, reviewable commits and a
  linear history is materially clearer.
- Clean up WIP/fixup commits before merge because individual commits reach `main`.
- Delete merged remote branches.

## Current GitHub Settings

The live values on the verification date were:

| Setting | Value |
| --- | --- |
| Merge commits | enabled |
| Rebase merges | enabled |
| Squash merges | disabled |
| Delete branch on merge | enabled |
| `merge_commit_title` | `MERGE_MESSAGE` |
| `merge_commit_message` | `PR_TITLE` |

Query them directly:

```bash
gh api repos/davisbuilds/agentmonitor \
  --jq '{allow_squash_merge,allow_merge_commit,allow_rebase_merge,delete_branch_on_merge,merge_commit_title,merge_commit_message}'
```

## Main Protection

The live protected requirements on the verification date were:

- strict required checks: `Lint, Build, Test` and `E2E (Playwright)`;
- review conversations must be resolved; and
- required approving reviews: `0`.

Query them directly:

```bash
gh api repos/davisbuilds/agentmonitor/branches/main/protection \
  --jq '{strict:.required_status_checks.strict,contexts:.required_status_checks.contexts,conversations:.required_conversation_resolution.enabled,approvals:.required_pull_request_reviews.required_approving_review_count}'
```

Workflow source remains authoritative for what each job executes. The primary CI
workflow is [`.github/workflows/ci.yml`](../../.github/workflows/ci.yml); security
and workflow-analysis jobs are defined separately. `Lint, Build, Test` aggregates
`Lint and build`, `Node tests`, and `Release commit categories`.

## Release Classification

CI checks the subject of every non-merge PR commit rather than only the PR title,
because individual commits are preserved on `main`. Main-push and manual
`workflow_dispatch` CI runs fetch complete Git history and validate every
unreleased non-merge commit from the real `v<manifest version>` tag to the tested
head (falling back to the configured `bootstrap-sha` when that tag does not yet
exist). Earlier failed pushes remain covered; a later valid push cannot mask an
unclassified commit. Pushes must preserve existing ancestry, and missing
references or a baseline outside the tested head's ancestry fail closed.
Pull requests above 250 commits must be split because GitHub's PR commit list
endpoint caps at 250; accumulated release history on `main` has no such cap.

Use `type(scope): description` (scope optional) on every non-merge commit.
Reword Git-generated revert subjects to `revert: ...`. The CI check enforces
syntax, not whether a category truthfully describes the diff; reviewers own that
judgment.

| Commit | Release effect |
| --- | --- |
| `fix:` or `perf:` | Patch (`0.x.Y`) |
| `feat:` | Minor (`0.X.0`) |
| Any category with `!` or a `BREAKING CHANGE:` footer | Minor before `1.0.0`; major from `1.0.0` onward |
| `revert:` | Patch, with a Reverts section (`revert!:` if incompatible) |
| `docs:`, `test:`, `chore:`, `build:`, `ci:`, `style:`, `refactor:` without a breaking marker | No release by themselves |

Pre-1.0 releases use minor bumps for both features and explicitly breaking
changes; graduation to `1.0.0` is a deliberate maintainer decision. Plain commit
subjects are rejected rather than silently omitted from release consideration.
Neither squash merging nor conventional merge-commit subjects are required.

Product SemVer applies to the whole `@davisbuilds/agentmonitor` release unit
(server, `amon` CLI, `/app/` SPA, `hooks/`, and macOS menu bar bundle). Keep it
distinct from internal monotonic versions: SQLite `user_version` schema numbers,
per-harness `importParserVersion`/`watcherParserVersion`, the `/api/v2/*` route
prefix, and `build.stale` content fingerprints.

- Use `feat:` for user-visible capabilities across `/app/`, `amon`, the macOS
  menu bar companion, `/api/v2/*`, or new harness/provider support.
- Use `fix:` for user-visible bug fixes, pricing-table updates
  (`src/pricing/data/*.json`), cost/usage/deduplication accuracy fixes, harness
  drift adaptations for upstream format changes, and runtime dependency fixes
  (`fix(deps):`).
- Use `perf:` for user-visible latency or memory improvements.
- Reserve `chore(deps):` and `build:` for dev-only tooling or maintenance without
  a consumer-facing fix, and `chore(drift):` for catalog entries that silence
  unconsumed records without fixing a user-facing defect.

Release Please maintains version and changelog updates in a dedicated PR. Review
its proposed version and consumer-facing notes, verify CI, then merge using the
existing merge-commit or rebase policy. See
[Operations → Releases](../system/OPERATIONS.md#releases) for the workflow
boundary and version surfaces.

## Working Hygiene

1. Create a short-lived branch from current `main`.
2. Commit coherent units with reviewable messages.
3. Run the repository's required local checks before pushing.
4. Resolve review threads and required checks before merging.
5. Use merge commit by default; choose rebase when the branch history already reads
   cleanly without a PR merge node.
6. Fetch with pruning and remove local branches already merged into `main`.
