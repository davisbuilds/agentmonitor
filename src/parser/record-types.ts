// WHY: Unknown record types otherwise disappear silently when a producer changes its format.

import { STEP_FIELDS, STEP_PAYLOAD_KINDS } from '../import/antigravity/fieldmap.js';
import { decodeMessage, getVarint } from '../import/antigravity/proto.js';

export interface RecordTypeCatalog {
  read: Readonly<Record<string, string>>;
  knownUnused: Readonly<Record<string, string>>;
  /** The day the known-unused entries were last checked against real transcripts, as YYYY-MM-DD. */
  reviewed: string;
  /** Known-unused kinds checked on a later day than `reviewed`. Set one after looking at a kind `amon drift report` lists as grown. */
  reviewedKinds?: Readonly<Record<string, string>>;
}

/** Claude Code transcripts, by the line's top-level `type`. A queued command is `attachment/queued_command`. */
export const CLAUDE_RECORD_TYPES: RecordTypeCatalog = {
  read: {
    user: 'session browser, import',
    assistant: 'session browser, import (usage and cost)',
    'attachment/queued_command': 'session browser, when a person typed it mid-turn; the rest are notices and other agents\' messages',
    system: 'session browser (compaction boundaries)',
    'ai-title': 'session title',
    'custom-title': 'session title (a rename, over ai-title)',
    'cost-state': 'costs check-claude-sessions --transcripts',
    error: 'import (legacy event-style lines)',
    tool_use: 'import (legacy event-style lines)',
    tool_result: 'import (legacy event-style lines)',
  },
  knownUnused: {
    attachment: 'every other attachment: context the harness adds; no transcript or usage content amon shows',
    'agent-name': 'mirrors the custom-title or ai-title beside it',
    'last-prompt': 'harness UI state',
    'permission-mode': 'harness UI state',
    mode: 'harness UI state',
    'pr-link': 'harness UI state',
    'atis-latch': 'harness UI state',
    'queue-operation': 'harness input queue',
    'bridge-session': 'harness remote-session bookkeeping',
    'frame-link': 'harness UI state',
    'tools-used': 'harness UI state',
    'artifact-autoreact-ledger': 'harness artifact bookkeeping',
    'artifact-comment-monitor': 'harness artifact bookkeeping',
    'file-history-snapshot': 'harness undo history',
    'file-history-delta': 'harness undo history',
    'api-request': 'request system prompt and parameters; usage comes from assistant lines',
    'api-request-blob': 'request payload bodies',
    'api-request-shape': 'request shape digests',
    'api-request-route': 'provider and credential kind of a request; cost uses the model id',
    'call-started': 'tool call start marker; tool calls and their times come from assistant lines',
    'session-owner': 'account and organization ids; sessions are not attributed to an account',
    'derived-from': 'the session this one was compacted, cleared, resumed or started from; lineage is inferred from copied lines',
    'fork-context-ref': 'parent session of a forked subagent; links come from spawn results',
    relocated: 'working directory the session moved to; project comes from each line\'s cwd',
    'data-flow-records': 'harness data-flow bookkeeping',
    'data-flow-incomplete': 'harness data-flow bookkeeping',
  },
  reviewed: '2026-12-24',
  reviewedKinds: { attachment: '2026-12-30', 'agent-name': '2026-12-28', 'api-request-route': '2026-12-28', 'derived-from': '2026-12-30' },
};

/**
 * Codex rollouts, by top-level `type`, and for `event_msg` and `response_item`
 * by `type/payload.type`. A `response_item` with a role but no payload type is
 * an older-format `message`.
 */
export const CODEX_RECORD_TYPES: RecordTypeCatalog = {
  read: {
    session_meta: 'session identity and lineage',
    turn_context: 'model, working directory, subagent boundary',
    'event_msg/thread_settings_applied': 'import usage (Fast mode pricing)',
    'event_msg/token_count': 'import usage (cumulative counter), context occupancy',
    'event_msg/agent_reasoning': 'legacy session browser and live reasoning summaries',
    'event_msg/task_started': 'skill catalog turn boundary',
    'event_msg/task_complete': 'skill catalog turn boundary',
    'event_msg/turn_started': 'skill catalog turn boundary',
    'event_msg/turn_completed': 'skill catalog turn boundary',
    'event_msg/turn_aborted': 'skill catalog turn boundary',
    'event_msg/user_message': 'skill catalog turn boundary',
    'event_msg/thread_rolled_back': 'skill catalog invalidation',
    'event_msg/raw_response_completed': 'import usage (guardian approval reviews)',
    token_usage_record: 'import usage (compaction requests), thread total',
    compacted: 'compaction observations and billing',
    world_state: 'instruction-load observations',
    'response_item/message': 'session browser',
    'response_item/reasoning': 'session browser and live reasoning summaries when non-empty',
    'response_item/function_call': 'session browser tool calls, import file changes',
    'response_item/custom_tool_call': 'session browser tool calls, import file changes',
    'response_item/function_call_output': 'session browser tool-result receipts',
    'response_item/custom_tool_call_output': 'session browser tool-result receipts',
    'response_item/agent_message': 'session browser inter-agent messages',
  },
  knownUnused: {
    'response_item/additional_tools': 'tool catalog presentation, once per rollout',
    inter_agent_communication_metadata: 'inter-agent routing metadata',
    'event_msg/item_completed': 'structured items; their ids do not link to call ids',
    'response_item/web_search_call': 'built-in web search, open and find actions; not shown as tool calls',
    'response_item/tool_search_call': 'deferred-tool search; not shown as a tool call',
    'response_item/tool_search_output': 'deferred-tool search result',
    'response_item/compaction': 'encrypted compaction item; compactions come from compacted records',
    'response_item/configuration_update': 'mid-session reasoning effort change; effort is not recorded',
  },
  reviewed: '2026-12-24',
  reviewedKinds: { 'response_item/additional_tools': '2026-12-30' },
};

export function claudeRecordKind(line: unknown): string | null {
  if (typeof line !== 'object' || line === null) return null;
  const { type, attachment } = line as { type?: unknown; attachment?: { type?: unknown } | null };
  if (typeof type !== 'string') return null;
  return type === 'attachment' && attachment?.type === 'queued_command' ? 'attachment/queued_command' : type;
}

export function codexRecordKind(line: unknown): string | null {
  if (typeof line !== 'object' || line === null) return null;
  const { type, payload } = line as { type?: unknown; payload?: { type?: unknown; role?: unknown } };
  if (typeof type !== 'string') return null;
  if (type !== 'event_msg' && type !== 'response_item') return type;
  if (typeof payload?.type === 'string') return `${type}/${payload.type}`;
  return type === 'response_item' && typeof payload?.role === 'string' ? `${type}/message` : type;
}

export interface RecordTypeTally {
  lines: number;
  /** Lines that are not JSON, or carry no type. */
  untyped: number;
  read: Record<string, number>;
  known_unused: Record<string, number>;
  unknown: Record<string, number>;
}

export function emptyRecordTypeTally(): RecordTypeTally {
  return { lines: 0, untyped: 0, read: {}, known_unused: {}, unknown: {} };
}

/** Add one transcript's lines to `tally`, by the kind `kindOf` gives each. */
export function tallyRecordTypes(
  content: string,
  kindOf: (line: unknown) => string | null,
  catalog: RecordTypeCatalog,
  tally: RecordTypeTally,
): RecordTypeTally {
  for (const raw of content.split('\n')) {
    if (!raw.trim()) continue;
    tally.lines++;
    let kind: string | null;
    try {
      kind = kindOf(JSON.parse(raw));
    } catch {
      kind = null;
    }
    if (kind === null) {
      tally.untyped++;
      continue;
    }
    recordKind(kind, catalog, tally);
  }
  return tally;
}

function recordKind(kind: string, catalog: RecordTypeCatalog, tally: RecordTypeTally): void {
  const bucket = Object.hasOwn(catalog.read, kind) ? tally.read
    : Object.hasOwn(catalog.knownUnused, kind) ? tally.known_unused
      : tally.unknown;
  bucket[kind] = (bucket[kind] ?? 0) + 1;
}

// WHY: Fields 56 (requested_interaction), 133 (permissions), and 147 (completed_interactions) are
// non-oneof Step envelope fields from trajectory.proto that the importer does not consume.
const ANTIGRAVITY_STEP_ENVELOPE_FIELDS = new Set<number>([
  ...Object.values(STEP_FIELDS),
  56,
  133,
  147,
]);

const ANTIGRAVITY_TRANSCRIPT_BOOKKEEPING: Readonly<Record<string, string>> = {
  CONVERSATION_HISTORY: 'compacted prior-context recap; skipped by transcript parser',
  EPHEMERAL_MESSAGE: 'ephemeral harness notice; skipped by transcript parser',
  SUGGESTED_RESPONSES: 'harness UI quick-reply suggestions; skipped by transcript parser',
};

const ANTIGRAVITY_TRANSCRIPT_EXPLICIT_READ: Readonly<Record<string, string>> = {
  USER_INPUT: 'session browser user prompt',
  PLAN_INPUT: 'session browser user plan input',
  ASK_QUESTION: 'session browser user question response',
  SYSTEM_MESSAGE: 'session browser system instruction',
  DIRECTORY_RULES: 'session browser directory rules instruction',
  NOTIFY_USER: 'session browser assistant message',
  TASK_BOUNDARY: 'session browser task boundary assistant note',
  ERROR_MESSAGE: 'session browser error message',
  PLANNER_RESPONSE: 'session browser assistant response, thinking, and tool calls',
  CHECKPOINT: 'session browser compaction context observation',
  GENERIC: 'session browser generic tool result',
  LIST_DIRECTORY: 'session browser tool result',
  EDIT_FILE: 'session browser tool result',
  WRITE_FILE: 'session browser tool result',
  READ_FILE: 'session browser tool result',
  LIST_DIR: 'session browser tool result',
  FIND_BY_NAME: 'session browser tool result',
  REPLACE_FILE_CONTENT: 'session browser tool result',
  MULTI_REPLACE_FILE_CONTENT: 'session browser tool result',
};

const ANTIGRAVITY_TRANSCRIPT_FIELDS_READ: Readonly<Record<string, string>> = {
  step_index: 'step ordering, deduplication, and SQLite step correlation',
  type: 'transcript entry discriminator',
  status: 'tool result error or running outcome',
  created_at: 'message and session timestamp',
  model: 'latest model fallback',
  input_tokens: 'context occupancy fallback',
  cache_read_tokens: 'context occupancy fallback',
  thinking: 'assistant thinking block',
  content: 'message text or tool result output',
  error: 'error message or tool result error text',
  tool_calls: 'assistant tool_use calls',
  tool_call_id: 'tool result call correlation',
  call_id: 'tool result call correlation',
  conversationId: 'subagent conversation link',
  conversation_id: 'subagent conversation link',
  subagent_conversation_id: 'subagent conversation link',
  truncated_fields: 'truncation marker and summary fidelity signal',
};

const ANTIGRAVITY_TRANSCRIPT_FIELDS_UNUSED: Readonly<Record<string, string>> = {
  source: 'step emitter label; role comes from entry type',
  output_tokens: 'per-step output count; usage and cost come from SQLite gen_metadata',
  exit_code: 'command exit status (agy 1.5.31+); parser currently checks result text for non-zero exit',
  error_code: 'status code of a failed model request; the error text beside it is what is shown',
  media: 'attached media metadata (agy 1.5.31+); transcript parser keeps text only',
  response_id: 'model response id on planner responses; nothing correlates on it',
};

// WHY: A step whose payload holds only the envelope is kinded by its type number, which the field
// map does not name. Each is listed singly so a new one is still reported.
const ANTIGRAVITY_PAYLOADLESS_STEP_TYPES: Readonly<Record<number, string>> = {
  23: 'checkpoint step with no payload',
  101: 'step with no payload, after a planner response or tool result',
  132: 'step with no payload, after a planner response or tool result',
};

function buildAntigravityRecordTypes(): RecordTypeCatalog {
  const read: Record<string, string> = {};
  const knownUnused: Record<string, string> = {};

  for (const kind of Object.values(STEP_PAYLOAD_KINDS)) {
    read[`sqlite/${kind}`] = 'SQLite step envelope (import and summary projection)';
    const upper = kind.toUpperCase();
    if (Object.hasOwn(ANTIGRAVITY_TRANSCRIPT_BOOKKEEPING, upper)) {
      knownUnused[`transcript/${upper}`] = ANTIGRAVITY_TRANSCRIPT_BOOKKEEPING[upper];
    } else {
      read[`transcript/${upper}`] = ANTIGRAVITY_TRANSCRIPT_EXPLICIT_READ[upper] ?? 'session browser tool result';
    }
  }
  for (const [type, reason] of Object.entries(ANTIGRAVITY_TRANSCRIPT_EXPLICIT_READ)) {
    read[`transcript/${type}`] = reason;
  }
  for (const [type, reason] of Object.entries(ANTIGRAVITY_TRANSCRIPT_BOOKKEEPING)) {
    knownUnused[`transcript/${type}`] = reason;
  }
  for (const [field, reason] of Object.entries(ANTIGRAVITY_TRANSCRIPT_FIELDS_READ)) {
    read[`transcript_field/${field}`] = reason;
  }
  for (const [field, reason] of Object.entries(ANTIGRAVITY_TRANSCRIPT_FIELDS_UNUSED)) {
    knownUnused[`transcript_field/${field}`] = reason;
  }
  for (const [type, reason] of Object.entries(ANTIGRAVITY_PAYLOADLESS_STEP_TYPES)) {
    knownUnused[`sqlite/step_type:${type}`] = reason;
  }

  return { read, knownUnused, reviewed: '2026-12-24' };
}

/**
 * Antigravity conversation SQLite step kinds (`sqlite/<kind>`), JSONL transcript
 * entry types (`transcript/<TYPE>`), and JSONL top-level fields (`transcript_field/<key>`).
 */
export const ANTIGRAVITY_RECORD_TYPES: RecordTypeCatalog = buildAntigravityRecordTypes();

export function antigravitySqliteStepKind(stepPayload: Buffer, stepType?: number): string | null {
  if (!stepPayload || stepPayload.length === 0) return null;
  const fields = decodeMessage(stepPayload);
  if (fields.size === 0) return null;
  for (const [num, name] of Object.entries(STEP_PAYLOAD_KINDS)) {
    if (fields.has(Number(num))) return `sqlite/${name}`;
  }
  const unknownFields = [...fields.keys()]
    .filter(fieldNum => !ANTIGRAVITY_STEP_ENVELOPE_FIELDS.has(fieldNum))
    .sort((a, b) => a - b);
  if (unknownFields.length > 0) return `sqlite/field:${unknownFields[0]}`;
  const enumType = getVarint(fields, STEP_FIELDS.type) ?? stepType;
  if (typeof enumType === 'number' && Number.isFinite(enumType)) {
    return `sqlite/step_type:${enumType}`;
  }
  return null;
}

export function antigravityTranscriptRecordKind(line: unknown): string | null {
  if (typeof line !== 'object' || line === null || Array.isArray(line)) return null;
  const type = (line as { type?: unknown }).type;
  if (typeof type !== 'string') return null;
  const trimmed = type.trim();
  return trimmed.length > 0 ? `transcript/${trimmed}` : null;
}

export function antigravityTranscriptFieldKinds(line: unknown): string[] {
  if (typeof line !== 'object' || line === null || Array.isArray(line)) return [];
  return Object.keys(line as Record<string, unknown>).map(key => `transcript_field/${key}`);
}

/** Add Antigravity SQLite step rows to `tally` using `ANTIGRAVITY_RECORD_TYPES`. */
export function tallyAntigravitySqliteSteps(
  steps: ReadonlyArray<{ step_payload: Buffer; step_type?: number }>,
  tally: RecordTypeTally,
  catalog: RecordTypeCatalog = ANTIGRAVITY_RECORD_TYPES,
): RecordTypeTally {
  for (const step of steps) {
    tally.lines++;
    const kind = antigravitySqliteStepKind(step.step_payload, step.step_type);
    if (kind === null) {
      tally.untyped++;
      continue;
    }
    recordKind(kind, catalog, tally);
  }
  return tally;
}

/** Add one Antigravity JSONL transcript's entry types and top-level fields to `tally`. */
export function tallyAntigravityTranscript(
  content: string,
  tally: RecordTypeTally,
  catalog: RecordTypeCatalog = ANTIGRAVITY_RECORD_TYPES,
): RecordTypeTally {
  for (const raw of content.split('\n')) {
    if (!raw.trim()) continue;
    tally.lines++;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      tally.untyped++;
      continue;
    }
    const kind = antigravityTranscriptRecordKind(parsed);
    if (kind === null) {
      tally.untyped++;
      continue;
    }
    recordKind(kind, catalog, tally);
    for (const fieldKind of antigravityTranscriptFieldKinds(parsed)) {
      recordKind(fieldKind, catalog, tally);
    }
  }
  return tally;
}
