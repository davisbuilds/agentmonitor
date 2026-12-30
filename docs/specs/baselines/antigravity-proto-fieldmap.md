---
date: 2026-11-27
topic: antigravity-cli-import
stage: baseline
status: reference
source: binary-extraction
---

# Antigravity Proto Field Map (Baseline)

Authoritative field numbers for decoding Antigravity CLI conversation databases
(`~/.gemini/antigravity-cli/conversations/<uuid>.db`). This baseline pins the
descriptors used by the shipped importer so they are not reverse-engineered at runtime.

## Provenance

Extracted from both the Antigravity desktop `language_server` binary
(`/Applications/Antigravity.app/Contents/Resources/bin/language_server`, arm64) using
[`protodump`](https://github.com/arkadiyt/protodump) and the Antigravity CLI `agy`
binary (`command -v agy`, arm64) by scanning embedded serialized `FileDescriptorProto`
records:

```bash
go install github.com/arkadiyt/protodump/cmd/protodump@latest
protodump -file "/Applications/Antigravity.app/Contents/Resources/bin/language_server" -output ./protos
# Key files recovered across language_server and agy:
#   third_party/gemini_coder/proto/trajectory.proto          (Step envelope + taxonomy)
#   third_party/jetski/cortex_pb/cortex.proto                (ChatModelMetadata, ChatStartMetadata, ContextWindowMetadata, CortexStepPlannerResponse)
#   third_party/jetski/codeium_common_pb/codeium_common.proto (ModelUsageStats)
#   google/cloud/aiplatform/master/usage_metadata.proto      (Google UsageMetadata)
```

The typed subset consumed by the importer lives in `src/import/antigravity/fieldmap.ts`
(unused exported constants trip `tests/codebase/dead-code.test.ts`).

## SQLite → proto mapping

Each conversation `.db` has a `steps` table. Some columns mirror `gemini_coder.Step`
fields for indexing (`step_type` = `Step.type`, `status`, etc.), but **`step_payload`
is the FULL serialized `gemini_coder.Step` message** — not just the oneof payload.
Verified against real rows: a `step_payload` decodes to top-level fields
`{1: type, 4: status, 5: metadata, <oneof-field>: payload}`, where field 1 equals the
`step_type` column. So the decoder reads `step_payload` as the whole envelope; the
decomposed columns are redundant with fields already inside it. `steps.metadata`
(`CortexStepMetadata`) carries `created_at` at field `1` (`google.protobuf.Timestamp`
`{ seconds: 1, nanos: 2 }`). `gen_metadata` holds the per-generation record.

## Real token accounting — `CortexStepGeneratorMetadata` & `ModelUsageStats` (descriptor-pinned)

The Google `UsageMetadata` schema (below) is not the persisted per-generation billing
record in Antigravity CLI databases. The persisted usage lives inside
`gen_metadata.data` → field **1** (`ChatModelMetadata`, `oneof metadata` on
`exa.cortex_pb.CortexStepGeneratorMetadata`):

- `ChatModelMetadata.system_prompt` (field **1**): `string` — concatenated system prompt (fallback when `prompt_sections` is absent on older DBs)
- `ChatModelMetadata.usage` (field **4**): `.exa.codeium_common_pb.ModelUsageStats`
- `ChatModelMetadata.chat_start_metadata` (field **9**): `.exa.cortex_pb.ChatStartMetadata`
- `ChatModelMetadata.time_to_first_token` (field **11**): `google.protobuf.Duration` (`{ 1: int64 seconds, 2: int32 nanos }`; verified present in 3,392/3,392 generations across 30 local Antigravity DBs)
- `ChatModelMetadata.streaming_duration` (field **12**): `google.protobuf.Duration` (`{ 1: int64 seconds, 2: int32 nanos }`; strictly post-TTFT streaming time, verified present in 3,392/3,392 generations across 30 local DBs). Total `llm_response` latency is `Math.round((ttftMs ?? 0) + (streamingMs ?? 0))` stored in `events.duration_ms`, with integer `time_to_first_token_ms` and `streaming_duration_ms` recorded in `events.metadata`.
- `ChatModelMetadata.prompt_sections` (field **16**): `repeated PromptSection` — primary source for start-up context (`user_rules` and `skills`), retained on the latest `gen_metadata` row (`MAX(idx)`)
- `ChatModelMetadata.response_model` (field **19**), `model_display_name` (field **21**), `response_model_full` (field **22**)

| `ModelUsageStats` field (`gen_metadata` `1 → 4`) | # | Type / Meaning |
|---|---|---|
| `model` | 1 | `.exa.codeium_common_pb.Model` enum (e.g. `1016`, `1020`, `1071`, `1318`, `1531`, `1532`) — non-billing metadata, **never** added to `tokens_in` or `context_used_tokens` |
| `input_tokens` | 2 | `uint64` — uncached full-rate input tokens |
| `output_tokens` | 3 | `uint64` — total output tokens (inclusive of thinking; `3 === 9 + 10` verified across all 853 local records) |
| `cache_write_tokens` | 4 | `uint64` — cache-creation tokens |
| `cache_read_tokens` | 5 | `uint64` — cached input tokens (additive, non-overlapping with `input_tokens`) |
| `message_id` | 7 | `string` — native message ID matching `CortexStepPlannerResponse.message_id` (`20 → 6`) |
| `thinking_output_tokens` | 9 | `uint64` — reasoning subset of `output_tokens` |
| `response_output_tokens` | 10 | `uint64` — answer subset of `output_tokens` |
| `provider_assigned_message_id` | 12 | `string` — provider response ID matching `CortexStepPlannerResponse.provider_assigned_message_id` (`20 → 15`) |

**Billing (`deriveBillingTokens`):** `tokensIn = inputTokens` (field 2 only),
`tokensOut = outputTokens` (field 3, inclusive of thinking),
`cacheWriteTokens = cacheWriteTokens` (field 4),
`cacheReadTokens = cacheReadTokens` (field 5), and
`thoughtsTokens = thinkingTokens` (field 9, informational lane).
`antigravity-sessions.ts` computes prompt context occupancy from `tokensIn + cacheReadTokens + cacheWriteTokens` (never `modelEnum`).

### Generation timestamp recovery & provenance

Each generation in `gen_metadata` resolves its timestamp in strict priority order:
1. `ChatStartMetadata.created_at` (`9 → 4`, `google.protobuf.Timestamp`) → `timestamp_source: 'generation_created_at'` (present in 71/853 local records, June–August 2026).
2. Unique match on `ModelUsageStats.message_id` (`4 → 7`) against `CortexStepPlannerResponse.message_id` (`step_payload` oneof `20 → 6`) in the same conversation → `timestamp_source: 'planner_message_id'` (782/853 local records; duplicate matches refused).
3. Unique match on `ModelUsageStats.provider_assigned_message_id` (`4 → 12`) against `CortexStepPlannerResponse.provider_assigned_message_id` (`step_payload` oneof `20 → 15`) in the same conversation → `timestamp_source: 'planner_provider_message_id'` (duplicate matches refused).
4. Unattributed → `client_timestamp: undefined`, `timestamp_source: 'unavailable'` (never falls back to the session's first step timestamp). Its cost is priced at the stored row's `created_at`, the same instant a cost recalc uses.

### `ContextWindowMetadata` validation (`9 → 10`)

`ChatStartMetadata.context_window_metadata` (field **10**) carries
`estimated_tokens_used` (field **1**), `token_breakdown` (field **3**, `TokenBreakdown`),
and `max_context_tokens` (field **4**).
Local corpus validation confirmed none of these should replace the shipped billing or
occupancy numerators/denominators:
- `estimated_tokens_used` (field **1**) is a pre-request heuristic (163 vs 18,241 actual prompt tokens on older `gemini-3.6-flash` turns; ~5k–7k above actual on Gemini 4 turns). Actual prompt occupancy comes from `input_tokens + cache_read_tokens + cache_write_tokens`.
- `token_breakdown` (field **3**) overestimates actual prompt tokens by **1.42× median** — do **not** treat it as billing-exact tokens.
- `max_context_tokens` (field **4**) holds CLI truncation budgets (`128,000` for `gemini-pro-default`, `256,000` for `gemini-3.6-flash` / `3.8-flash`, `512,000` for `gemini-4-neon` / `gemini-4-hydrogen`), whereas the `agy` statusline bridge reports the underlying `1,048,576`-token model window (`ANTIGRAVITY_DEFAULT_CONTEXT_WINDOW`).

## Start-Up Context Evidence (`prompt_sections`, `executor_metadata`, `trajectory_metadata_blob`)

Corpus validation across 138 CLI conversation DBs (136 with `gen_metadata`, 30 recent
top-level CLI sessions) and 1 Desktop App SQLite DB established the authoritative
start-up context sources and ruled out several non-emitting candidates.

### Primary source: `ChatModelMetadata.prompt_sections` (`gen_metadata.data` `1 → 16`, fallback `1 → 1`)

Verified present in **136/136** CLI sessions with `gen_metadata` (30/30 recent top-level
CLI, 1/1 Desktop App). **Latest-row retention caveat:** Antigravity trims `prompt_sections`
and `system_prompt` from prior `gen_metadata` rows and retains them only on the latest
generation row (`MAX(idx)`). Consequently, start-up rule and skill catalog observations
reflect the latest retained generation's system prompt sections (timestamped by that
generation's resolved timestamp) rather than a historical turn-0 snapshot if rules or
skills changed mid-session.

| `PromptSection` field (`1 → 16`) | # | Wire / Type | Meaning |
|---|---|---|---|
| `title` | 1 | string | Section title (`user_rules`, `skills`, `identity`, etc.) |
| `content` | 2 | string | UTF-8 XML section text (parsed for metadata & byte sizes only; raw bodies are never persisted) |
| `metadata` | 4 | `PromptSectionMetadata` | `{ 1: source_type, 2: template_key, 3: is_internal }` |
| `token_type` | 6 | `TokenType` varint | `1=SYSTEM_PROMPT, 2=TOOLS, 3=RULES, 4=MCP_TOOLS, 5=SKILLS, 6=SUBAGENTS, 7=CHAT_MESSAGES, 8=WORKFLOWS, 9=PLUGINS, 10=FLOWS` |
| `token_source` | 7 | `TokenSource` varint | `1=SYSTEM, 2=USER` |

- **`user_rules` (`title === 'user_rules'`):** wrapped in `<user_rules>...</user_rules>` with `<RULE[<id>]>...</RULE[<id>]>` blocks (`user_global` or absolute file paths). Each block's exact UTF-8 byte length is recorded content-free (`utf8_bytes`).
- **`skills` (`title === 'skills'`):** wrapped in `<skills>...Available skills:\n...</skills>`. Entries are parsed strictly from `- <name> (<path>): <description>` lines **after** `Available skills:` (ignoring prose bullets before the marker), with exact section UTF-8 byte length recorded as `retained_catalog_block_utf8_bytes/v1`.
- **Fallback (`1 → 1` `system_prompt`):** when `prompt_sections` is absent on an older DB, `<user_rules>...</user_rules>` and `<skills>...</skills>` are extracted directly from `ChatModelMetadata.system_prompt`.

### Complementary source: `ExecutorMetadata.loaded_customizations` (`executor_metadata.data` field `18`)

Verified present in **83%** of recent CLI sessions and **100%** of Desktop App DBs
(guarded by `sqlite_master` table existence check so minimal DBs never fail).

| Message / Field | # | Type / Values |
|---|---|---|
| `ExecutorMetadata.loaded_customizations` | 18 | `LoadedCustomizations { 1: repeated LoadedCustomization }` |
| `LoadedCustomization.type` | 1 | `RefreshCustomizationType`: `1=RULE, 2=WORKFLOW, 3=SKILL, 4=AGENT, 5=PLUGIN, 6=HOOKS, 7=MCP, 8=FLOW` |
| `LoadedCustomization.name` | 2 | `string` |
| `LoadedCustomization.path` | 3 | `string` |
| `LoadedCustomization.scope` | 4 | `Scope`: `1=BUILTIN, 2=GLOBAL, 3=WORKSPACE` |
| `LoadedCustomization.status` | 5 | `Status`: `1=ENABLED, 2=DISABLED, 3=TRUNCATED, 4=ERROR, 5=FORCE_DISABLED, 6=DEMOTED` |
| `LoadedCustomization.customization_scope` | 10 | `CustomizationScope`: `1=USER_GLOBAL, 2=USER_PERSONAL, 3=WORKSPACE, 4=REPO_SHARED, 5=ORG_RECOMMENDED, 6=ORG_REQUIRED` |

Used strictly for enrichment:
- Resolves `<RULE[user_global]>` to its actual `path` via unclaimed global `RULE` entries (`type === 1 && (scope === 2 || customization_scope === 1)`), falling back to `file_path: null, memory_type: 'user_global'`.
- Enriches skill catalog entry `scope` (`builtin` / `global` / `workspace`) by matching `path` or `name`.
- Derives catalog `truncation`: `'observed'` if any `SKILL` entry has status `3` (`TRUNCATED`) or `6` (`DEMOTED`), `'not_observed'` if `loaded_customizations` contains `SKILL` entries and none are truncated/demoted, else `'unknown'`.

### Verified absent / non-start-up candidates (do not treat as start-up sources)

| Candidate | Location / Schema | Empirical coverage | Disposition |
|---|---|---|---|
| `directory_rules` | `Step` `oneof 156` (`CortexStepDirectoryRules { 1: content, 2: repeated rule_file_uris }`) | 0/138 CLI, 0/1 App | Not emitted in shipped DBs |
| `ephemeral_message` | `Step` `oneof 103` (`CortexStepEphemeralMessage { 1: content, 2: media, 3: triggered_heuristics, 4: attachments, 5: dom_tree_uri, 6: metadata }`) | 53/138 CLI | 100% `bash_command_reminder`; carries no rules, skills, or memory |
| `conversation_history` | `Step` `oneof 111` (`CortexStepConversationHistory { 1: content }`) | 60/138 CLI (0/60 non-empty) | Always empty |
| Pre-first-`USER_INPUT` `system_message` | `Step` `oneof 114` (`CortexStepSystemMessage { 1: message, 2: render_info, 3: event_type, 4: agent_message, 5: metadata, 6: media }`) | 0/89 top-level CLI, 0/1 App | Not used for start-up context |
| `ChatStartMetadata` fields `1..9` | `gen_metadata.data` `1 → 9` | Present | Checkpoint, cache, and timing metadata only |
| `CortexTrajectoryMetadata.memory_snapshot` & memory steps | `trajectory_metadata_blob.data` field `26` (`MemorySessionSnapshot { 1: access_mode, 2: project_key, 3: project_display_name, 4: frozen_agent_memory, 5: frozen_write_tools_mounted }`); `Step` oneofs `38`, `43`, `112`, `129` | 0/138 CLI, 0/1 App | Memory stays honestly unavailable/unobserved (`null` in context composition) |

## Pinned: token usage schema — `google.cloud.aiplatform.master.UsageMetadata`

Authoritative public schema (not the persisted per-turn billing source in CLI DBs; kept for `decodeGoogleUsage`):

| Field | # |
|---|---|
| `prompt_token_count` | 1 |
| `candidates_token_count` | 2 |
| `total_token_count` | 3 |
| `cached_content_token_count` | 5 |
| `tool_use_prompt_token_count` | 13 |
| `thoughts_token_count` | 14 |

**Cache-inclusive invariant:** `prompt_token_count` *includes* cached tokens. Store `tokens_in = prompt_token_count −
cached_content_token_count`, `cache_read_tokens = cached_content_token_count`,
`tokens_out = candidates_token_count`. `thoughts_token_count` is tracked as its own
lane.

## Pinned: step envelope — `gemini_coder.Step` (`trajectory.proto`)

| Field | # | Type |
|---|---|---|
| `type` | 1 | `CortexStepType` (enum; independent numbering from oneof kind) |
| `status` | 4 | `CortexStepStatus` |
| `metadata` | 5 | `CortexStepMetadata` (`created_at` at `1 → 1`/`2`) |
| `subtrajectory` | 6 | `gemini_coder.Trajectory` |
| `error` | 31 | `CortexErrorDetails` |
| `requested_interaction` | 56 | `exa.cortex_pb.RequestedInteraction` |
| `permissions` | 133 | `exa.cortex_pb.TrajectoryPermissions` |
| `completed_interactions` | 147 | `repeated exa.cortex_pb.CompletedInteraction` |
| `task_details` | 148 | `gemini_coder.TaskDetails` |
| `custom_extensions` | 158 | `exa.cortex_pb.CustomExtensions` |
| `generic_step` | 159 | `gemini_coder.Step` |

## Pinned: step-kind taxonomy — the `oneof step` payload field numbers

122 kinds in `src/import/antigravity/fieldmap.ts` (`STEP_PAYLOAD_KINDS`, including CLI
additions `156: 'directory_rules'` and `157: 'tool_search'`). The **step kind is the
`oneof step` payload field that is present** inside a decoded `step_payload` — this is
the reliable discriminator, and `decodeStepEnvelope` reads it that way.

Rechecked against `agy` 1.6.6 on 2026-12-30: the field numbers above are
unchanged. The descriptors also define `160: 'config'` (`CortexStepConfig`,
`CORTEX_STEP_TYPE_CONFIG` = 141), which `STEP_PAYLOAD_KINDS` leaves out so the
drift notice reports the first one a store holds. None was found in either of
two hosts' conversations.

> **Correction (PR #44 review):** an earlier draft claimed the oneof field number
> *equals* the `steps.step_type` column. It does **not**. `step_type` is the
> `CortexStepType` enum (its own numbering in `cortex.proto`); the
> present oneof field is a different number. Verified against real rows:
> `step_type 14 → user_input (oneof 19)`, `15 → planner_response (20)`,
> `23 → checkpoint (30)`, `90 → ephemeral_message (103)`, `98 → conversation_history
> (111)`. Do **not** map kinds from `step_type`; map from the present oneof field.

Representative kinds relevant to the event taxonomy:

| # | kind | event category |
|---|---|---|
| 8 | `plan_input` / 19 `user_input` / 154 `ask_question` | prompt |
| 20 | `planner_response` / 156 `directory_rules` | response (`llm_response` comes from `gen_metadata`) |
| 28 | `run_command` / 37 `command_status` / 157 `tool_search` | tool_use |
| 10 | `code_action` / 23 `write_to_file` / 98 `file_change` | file_change |
| 13 | `grep_search` / 14 `view_file` / 15 `list_directory` / 85 `code_search` | tool_use |
| 47 | `mcp_tool` / 116 `agency_tool_call` / 143 `invoke_subagent` | tool_use |
| 12 | `finish` | session_end |
| 24 | `error_message` | error |
| 30 | `checkpoint` | plan_step |

## Regenerating

Re-run `protodump` on desktop binaries or scan `agy` for embedded `FileDescriptorProto`
blobs after any Antigravity update, then refresh `src/import/antigravity/fieldmap.ts`
and the Appendix below.

## Appendix: `src/import/antigravity/fieldmap.ts`

```ts
export const USAGE_METADATA_FIELDS = {
  promptTokenCount: 1,
  candidatesTokenCount: 2,
  totalTokenCount: 3,
  cachedContentTokenCount: 5,
  toolUsePromptTokenCount: 13,
  thoughtsTokenCount: 14,
} as const;

export const GEN_METADATA_WRAPPER_FIELD = 1;

export const GENERATOR_METADATA_FIELDS = {
  systemPrompt: 1,
  usage: 4,
  chatStartMetadata: 9,
  timeToFirstToken: 11,
  streamingDuration: 12,
  promptSections: 16,
  model: 19,
  modelDisplay: 21,
  modelFull: 22,
} as const;

export const PROMPT_SECTION_FIELDS = {
  title: 1,
  content: 2,
  tokenType: 6,
  tokenSource: 7,
} as const;

export const EXECUTOR_METADATA_FIELDS = {
  loadedCustomizations: 18,
} as const;

export const LOADED_CUSTOMIZATIONS_FIELDS = {
  items: 1,
} as const;

export const LOADED_CUSTOMIZATION_FIELDS = {
  type: 1,
  name: 2,
  path: 3,
  scope: 4,
  status: 5,
  customizationScope: 10,
} as const;

export const TRAJECTORY_METADATA_FIELDS = {
  memorySnapshot: 26,
} as const;

export const CHAT_START_METADATA_FIELDS = {
  createdAt: 4,
} as const;

export const CORTEX_USAGE_FIELDS = {
  modelEnum: 1,
  inputTokens: 2,
  outputTokens: 3,
  cacheWriteTokens: 4,
  cacheReadTokens: 5,
  messageId: 7,
  thinkingTokens: 9,
  answerTokens: 10,
  providerAssignedMessageId: 12,
} as const;

export const PLANNER_RESPONSE_FIELDS = {
  messageId: 6,
  toolCalls: 7,
  providerAssignedMessageId: 15,
} as const;

export const STEP_METADATA_FIELDS = {
  createdAt: 1,
  toolCall: 4,
} as const;

export const CHAT_TOOL_CALL_FIELDS = {
  id: 1,
  name: 2,
  argumentsJson: 3,
} as const;

export const STEP_FIELDS = {
  type: 1,
  status: 4,
  metadata: 5,
  error: 31,
  subtrajectory: 6,
  taskDetails: 148,
  customExtensions: 158,
  genericStep: 159,
} as const;
```

`STEP_PAYLOAD_KINDS` in `src/import/antigravity/fieldmap.ts` holds all 122 `oneof step`
payload kinds (`7..154` from the original 120-kind map plus `156: 'directory_rules'`
and `157: 'tool_search'`).
