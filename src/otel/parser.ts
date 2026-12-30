import crypto from 'node:crypto';
import type { NormalizedIngestEvent, EventType } from '../contracts/event-contract.js';
import { normalizeCodexSessionId } from '../util/codex-session-id.js';
import { sliceWithoutSplittingSurrogates } from '../util/text.js';
import { parsePatchMeta, slimCodexToolResultMetadata } from './tool-result-metadata.js';
import { markCodexOtelCiphertext } from '../util/encrypted-content.js';

export { parsePatchMeta, type PatchMeta } from './tool-result-metadata.js';


interface OtelKeyValue {
  key: string;
  value: OtelAnyValue;
}

interface OtelAnyValue {
  stringValue?: string;
  intValue?: string | number;
  doubleValue?: number;
  boolValue?: boolean;
  kvlistValue?: { values: OtelKeyValue[] };
  arrayValue?: { values: OtelAnyValue[] };
}

interface OtelResource {
  attributes?: OtelKeyValue[];
}

interface OtelLogRecord {
  /** OTLP's own field for an event's name. Codex fills it with a source location; it is read only to name what is dropped. */
  eventName?: string;
  timeUnixNano?: string;
  observedTimeUnixNano?: string;
  body?: OtelAnyValue;
  attributes?: OtelKeyValue[];
  severityText?: string;
}

/** The instrumentation scope; part of a record's identity for retry dedup. */
interface OtelScope {
  name?: string;
  version?: string;
  attributes?: OtelKeyValue[];
}

interface OtelScopeLogs {
  scope?: OtelScope;
  logRecords?: OtelLogRecord[];
}

interface OtelResourceLogs {
  resource?: OtelResource;
  scopeLogs?: OtelScopeLogs[];
}

export interface OtelLogsPayload {
  resourceLogs?: OtelResourceLogs[];
}

interface OtelNumberDataPoint {
  asInt?: string | number;
  asDouble?: number;
  attributes?: OtelKeyValue[];
  timeUnixNano?: string;
  startTimeUnixNano?: string;
}

interface OtelSum {
  dataPoints?: OtelNumberDataPoint[];
  isMonotonic?: boolean;
  aggregationTemporality?: number;
}

interface OtelGauge {
  dataPoints?: OtelNumberDataPoint[];
}

interface OtelUnreadPoints {
  dataPoints?: unknown[];
}

interface OtelMetric {
  name?: string;
  sum?: OtelSum;
  gauge?: OtelGauge;
  histogram?: OtelUnreadPoints;
  exponentialHistogram?: OtelUnreadPoints;
  summary?: OtelUnreadPoints;
}

/**
 * What became of the records of one name in a payload. `skipped` is a drop on
 * purpose; `unmapped`, `no_session`, `untyped` and `refused` are drops or
 * losses nothing chose.
 */
export interface OtelRecordOutcome {
  agentType: string;
  /** The harness version the resource names. */
  version: string | undefined;
  name: string | undefined;
  /** OTLP's own event name field on a log record, which names it when the attributes do not. */
  nameField?: string | undefined;
  /** The instrumentation scope a log record came under, which tells one unnamed record from another. */
  scope?: string | undefined;
  outcome: 'mapped' | 'skipped' | 'unmapped' | 'no_session' | 'untyped' | 'refused';
  count: number;
}

interface OtelScopeMetrics {
  scope?: OtelScope;
  metrics?: OtelMetric[];
}

interface OtelResourceMetrics {
  resource?: OtelResource;
  scopeMetrics?: OtelScopeMetrics[];
}

export interface OtelMetricsPayload {
  resourceMetrics?: OtelResourceMetrics[];
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function getAttr(attrs: OtelKeyValue[] | undefined, key: string): string | undefined {
  if (!attrs) return undefined;
  const kv = attrs.find(a => a.key === key);
  if (!kv?.value) return undefined;
  if (kv.value.stringValue !== undefined) return kv.value.stringValue;
  if (kv.value.intValue !== undefined) return String(kv.value.intValue);
  if (kv.value.doubleValue !== undefined) return String(kv.value.doubleValue);
  return undefined;
}

function getAttrNumber(attrs: OtelKeyValue[] | undefined, key: string): number | undefined {
  if (!attrs) return undefined;
  const kv = attrs.find(a => a.key === key);
  if (!kv?.value) return undefined;
  if (kv.value.intValue !== undefined) {
    const n = typeof kv.value.intValue === 'number' ? kv.value.intValue : parseInt(kv.value.intValue, 10);
    return Number.isNaN(n) ? undefined : n;
  }
  if (kv.value.doubleValue !== undefined) return kv.value.doubleValue;
  if (kv.value.stringValue !== undefined) {
    const n = parseFloat(kv.value.stringValue);
    return Number.isNaN(n) ? undefined : n;
  }
  return undefined;
}

function getAttrBoolean(attrs: OtelKeyValue[] | undefined, key: string): boolean | undefined {
  if (!attrs) return undefined;
  const kv = attrs.find(a => a.key === key);
  if (!kv?.value) return undefined;
  if (kv.value.boolValue !== undefined) return kv.value.boolValue;
  if (kv.value.stringValue === 'true') return true;
  if (kv.value.stringValue === 'false') return false;
  return undefined;
}

function copyPromptRefAttributes(
  target: Record<string, unknown>,
  attrs: OtelKeyValue[] | undefined,
): void {
  const mappings: Array<[string, string[]]> = [
    ['prompt_name', ['prompt_name', 'prompt.name', 'gen_ai.prompt.name', 'langfuse.prompt.name']],
    ['prompt_version', ['prompt_version', 'prompt.version', 'gen_ai.prompt.version', 'langfuse.prompt.version']],
    ['prompt_label', ['prompt_label', 'prompt.label', 'gen_ai.prompt.label', 'langfuse.prompt.label']],
    ['prompt_hash', ['prompt_hash', 'prompt.hash', 'content_hash', 'gen_ai.prompt.hash', 'langfuse.prompt.hash']],
    ['prompt_source', ['prompt_source', 'prompt.source', 'gen_ai.prompt.source']],
    ['prompt_file_path', ['prompt_file_path', 'prompt.file_path', 'prompt.path']],
  ];

  for (const [metadataKey, attrKeys] of mappings) {
    if (target[metadataKey] != null) continue;
    for (const attrKey of attrKeys) {
      const value = getAttr(attrs, attrKey);
      if (value) {
        target[metadataKey] = value;
        break;
      }
    }
  }
}

function getBodyJson(body: OtelAnyValue | undefined): Record<string, unknown> | undefined {
  if (!body) return undefined;
  if (body.stringValue) {
    try {
      const parsed = JSON.parse(body.stringValue);
      if (typeof parsed === 'object' && parsed !== null) return parsed as Record<string, unknown>;
    } catch {
      // WHY: OTLP also accepts plain string bodies, so failed JSON parsing must preserve the
      // original text.
    }
    return undefined;
  }
  if (body.kvlistValue?.values) {
    const obj: Record<string, unknown> = {};
    for (const kv of body.kvlistValue.values) {
      obj[kv.key] = extractAnyValue(kv.value);
    }
    return obj;
  }
  return undefined;
}

function extractAnyValue(v: OtelAnyValue | undefined): unknown {
  if (!v) return undefined;
  if (v.stringValue !== undefined) return v.stringValue;
  if (v.intValue !== undefined) return typeof v.intValue === 'number' ? v.intValue : parseInt(v.intValue, 10);
  if (v.doubleValue !== undefined) return v.doubleValue;
  if (v.boolValue !== undefined) return v.boolValue;
  if (v.kvlistValue?.values) {
    const obj: Record<string, unknown> = {};
    for (const kv of v.kvlistValue.values) {
      obj[kv.key] = extractAnyValue(kv.value);
    }
    return obj;
  }
  if (v.arrayValue?.values) {
    return v.arrayValue.values.map(extractAnyValue);
  }
  return undefined;
}

// WHY: Exporters replay whole batches after connection failures; retry identity must distinguish a
// replay from new usage.

/** JSON with object keys sorted, so a re-serialized retry hashes the same. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function retryKey(kind: 'log' | 'metric', identity: unknown): string {
  return `otel-${kind}-${crypto.createHash('sha256').update(canonicalJson(identity)).digest('hex').slice(0, 32)}`;
}

function hasNanos(value: string | number | undefined): boolean {
  return value !== undefined && !/^0*$/.test(String(value));
}

/** Codex never sets timeUnixNano; its time is the event.timestamp attribute. */
function logRecordHasTime(record: OtelLogRecord): boolean {
  return hasNanos(record.timeUnixNano)
    || hasNanos(record.observedTimeUnixNano)
    || Boolean(getAttr(record.attributes, 'event.timestamp'));
}

function attrToIso(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? undefined : new Date(ms).toISOString();
}

function nanoToIso(nanos: string | number | undefined): string | undefined {
  // WHY: OTLP encodes uint64 times as strings, although some exporters send numbers.
  let ms: number;
  if (typeof nanos === 'number') ms = Math.floor(nanos / 1_000_000);
  else if (typeof nanos === 'string' && /^\d+$/.test(nanos)) ms = Number(BigInt(nanos) / BigInt(1_000_000));
  else return undefined;
  const date = new Date(ms);
  if (ms <= 0 || Number.isNaN(date.getTime())) return undefined;
  return date.toISOString();
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (value === 'true') return true;
  if (value === 'false') return false;
  return undefined;
}

function maybeParseJsonString(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function extractTextFromContent(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return undefined;

  const parts = value.flatMap(entry => {
    const record = asRecord(entry);
    const text =
      asString(record?.text)
      ?? asString(record?.content)
      ?? asString(record?.summary);
    return text ? [text] : [];
  });

  return parts.length > 0 ? parts.join('\n') : undefined;
}

function splitCommaSeparatedList(value: string | undefined): string[] | undefined {
  if (!value) return undefined;
  const items = value
    .split(',')
    .map(item => item.trim())
    .filter(Boolean);
  return items.length > 0 ? items : undefined;
}

const CLAUDE_EVENT_MAP: Record<string, EventType> = {
  'claude_code.tool_result': 'tool_use',
  'claude_code.tool_use': 'tool_use',
  'claude_code.api_request': 'llm_request',
  'claude_code.api_response': 'llm_response',
  'claude_code.session_start': 'session_start',
  'claude_code.turn_end': 'turn_end',
  'claude_code.session_end': 'session_end',
  'claude_code.file_change': 'file_change',
  'claude_code.git_commit': 'git_commit',
  'claude_code.plan_step': 'plan_step',
  'claude_code.error': 'error',
  'claude_code.user_prompt': 'user_prompt',
  'claude_code.user_prompt_submit': 'user_prompt',
};

const CODEX_EVENT_MAP: Record<string, EventType> = {
  'codex.tool_result': 'tool_use',
  'codex.tool_use': 'tool_use',
  'codex.tool_decision': 'tool_use',
  'codex.api_request': 'llm_request',
  'codex.api_response': 'llm_response',
  'codex.conversation_starts': 'session_start',
  'codex.session_start': 'session_start',
  'codex.turn_end': 'turn_end',
  'codex.session_end': 'session_end',
  'codex.websocket_request': 'llm_request',
  'codex.file_change': 'file_change',
  'codex.error': 'error',
  'codex.user_prompt': 'user_prompt',
  'codex.user_message': 'user_prompt',
};

const SKIP_EVENTS = new Set([
  'claude_code.response',
]);

const CODEX_STREAM_FRAGMENT_KINDS = new Set([
  'response.created',
  'response.in_progress',
  'response.metadata',
  'response.output_item.added',
  'response.output_item.done',
  'response.content_part.added',
  'response.content_part.done',
  'response.output_text.done',
  'response.function_call_arguments.done',
  'response.custom_tool_call_input.done',
  'responsesapi.websocket_timing',
]);

/** The Codex log event names that carry streamed response chunks: SSE, and the websocket transport under both spellings. */
export const CODEX_STREAM_EVENT_NAMES: ReadonlySet<string> = new Set([
  'codex.sse_event',
  'codex.websocket_event',
  'codex.websocket.event',
]);

/**
 * A Codex streaming lifecycle marker or delta, on either transport
 * (`codex.sse_event` or `codex.websocket_event`). Codex exports one per
 * streamed chunk with no content, usage or error, so storing it adds only rows.
 * `response.completed` (usage) and `response.failed` (error) are not fragments.
 */
export function isCodexStreamFragmentKind(kind: string | undefined): boolean {
  if (kind === undefined) return false;
  return CODEX_STREAM_FRAGMENT_KINDS.has(kind) || (kind.startsWith('response.') && kind.endsWith('.delta'));
}

const CODEX_RESPONSE_ITEM_TYPES = new Set([
  'assistant_message',
  'agent_message',
  'message_from_assistant',
  'message_from_user',
  'reasoning',
  'reasoning_summary_delta',
  'reasoning_content_delta',
  'reasoning_summary_part_added',
  'local_shell_call',
  'function_call',
  'function_call_output',
  'tool_search_call',
  'tool_search_output',
  'custom_tool_call',
  'custom_tool_call_output',
  'web_search_call',
  'image_generation_call',
  'ghost_snapshot',
  'compaction',
  'other',
]);

function getCodexPayload(logBody: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  return asRecord(logBody?.payload);
}

function getCodexPayloadType(
  logRecord: OtelLogRecord,
  bodyJson: Record<string, unknown> | undefined,
): string | undefined {
  const payload = getCodexPayload(bodyJson);
  return (
    asString(payload?.type)
    ?? asString(bodyJson?.type)
    ?? getAttr(logRecord.attributes, 'response_item.type')
    ?? getAttr(logRecord.attributes, 'item.type')
    ?? getAttr(logRecord.attributes, 'type')
  );
}

function getCodexEventKind(
  logRecord: OtelLogRecord,
  bodyJson: Record<string, unknown> | undefined,
): string | undefined {
  const payload = getCodexPayload(bodyJson);
  return (
    getAttr(logRecord.attributes, 'event.kind')
    ?? getAttr(logRecord.attributes, 'kind')
    ?? asString(bodyJson?.event_kind)
    ?? asString(bodyJson?.kind)
    ?? asString(payload?.event_kind)
    ?? asString(payload?.kind)
  );
}

function getCodexErrorMessage(
  logRecord: OtelLogRecord,
  bodyJson: Record<string, unknown> | undefined,
): string | undefined {
  const payload = getCodexPayload(bodyJson);
  const nestedError = asRecord(bodyJson?.error);
  const nestedPayloadError = asRecord(payload?.error);
  return (
    getAttr(logRecord.attributes, 'error.message')
    ?? asString(bodyJson?.error)
    ?? asString(payload?.error)
    ?? asString(nestedError?.message)
    ?? asString(nestedPayloadError?.message)
  );
}

function hasCodexTransportFailure(
  logRecord: OtelLogRecord,
  bodyJson: Record<string, unknown> | undefined,
): boolean {
  return (
    getAttrBoolean(logRecord.attributes, 'success') === false
    || asBoolean(bodyJson?.success) === false
    || asBoolean(getCodexPayload(bodyJson)?.success) === false
    || Boolean(getCodexErrorMessage(logRecord, bodyJson))
  );
}

const EVENT_TYPE_SUFFIXES: Record<string, EventType> = {
  tool_result: 'tool_use',
  tool_use: 'tool_use',
  api_request: 'llm_request',
  api_response: 'llm_response',
  session_start: 'session_start',
  turn_end: 'turn_end',
  session_end: 'session_end',
  file_change: 'file_change',
  git_commit: 'git_commit',
  plan_step: 'plan_step',
  error: 'error',
  user_prompt: 'user_prompt',
  user_prompt_submit: 'user_prompt',
  user_message: 'user_prompt',
};

function resolveServiceName(resourceAttrs: OtelKeyValue[] | undefined): string {
  const svc = getAttr(resourceAttrs, 'service.name') ?? '';
  const sdk = getAttr(resourceAttrs, 'telemetry.sdk.name') ?? '';
  const combined = `${svc} ${sdk}`.toLowerCase();
  if (combined.includes('codex')) return 'codex';
  if (combined.includes('claude')) return 'claude_code';
  return svc || 'unknown';
}

function resolveEventType(
  logRecord: OtelLogRecord,
  agentType: string,
  eventName: string | undefined,
  bodyJson: Record<string, unknown> | undefined,
): EventType | null {

  if (eventName) {
    const map = agentType === 'codex' ? CODEX_EVENT_MAP : CLAUDE_EVENT_MAP;
    if (map[eventName]) return map[eventName];

    if (agentType === 'codex') {
      const codexMessageType = getCodexPayloadType(logRecord, bodyJson);
      const codexEventKind = getCodexEventKind(logRecord, bodyJson);
      if ((eventName === 'codex.response' || eventName === 'codex.event_msg')
        && (codexMessageType === 'user_message' || codexMessageType === 'user_prompt')) {
        return 'user_prompt';
      }
      if ((eventName === 'codex.response' || eventName === 'codex.event_msg')
        && codexMessageType && CODEX_RESPONSE_ITEM_TYPES.has(codexMessageType)) {
        return 'response';
      }
      if (eventName === 'codex.sse_event') {
        if (codexEventKind === 'response.completed') return 'llm_response';
        if (codexEventKind === 'response.failed' || hasCodexTransportFailure(logRecord, bodyJson)) {
          return 'error';
        }
        if (isCodexStreamFragmentKind(codexEventKind)) return null;
        if (codexEventKind?.startsWith('response.')) return 'response';
        return null;
      }
      if (eventName !== 'codex.sse_event' && CODEX_STREAM_EVENT_NAMES.has(eventName)) {
        if (codexEventKind === 'response.failed' || hasCodexTransportFailure(logRecord, bodyJson)) {
          return 'error';
        }
        if (isCodexStreamFragmentKind(codexEventKind)) {
          return null;
        }
        if (codexEventKind?.startsWith('response.')) {
          return 'response';
        }
        return null;
      }
    }

    const suffix = eventName.split('.').pop() ?? '';
    if (EVENT_TYPE_SUFFIXES[suffix]) return EVENT_TYPE_SUFFIXES[suffix];
  }

  if (agentType === 'codex') {
    const codexPayloadType = getCodexPayloadType(logRecord, bodyJson);
    if (codexPayloadType === 'user_message' || codexPayloadType === 'user_prompt') {
      return 'user_prompt';
    }
    if (codexPayloadType && CODEX_RESPONSE_ITEM_TYPES.has(codexPayloadType)) {
      return 'response';
    }
  }

  if (logRecord.severityText === 'ERROR') return 'error';

  return null;
}

const VARIANT_PATTERN = /^[A-Za-z0-9_.-]{1,48}$/;

function variantName(name: string | undefined, variant: string | undefined): string | undefined {
  if (name === undefined || variant === undefined) return name;
  return `${name}:${VARIANT_PATTERN.test(variant) ? variant : 'other'}`;
}

// WHY: A request with no session is a loss only when it belongs to a conversation, and the endpoint
// is what tells a model-list lookup from one that does. Only a listed route is kept, because a path
// can hold an id or a name.
const ENDPOINT_FORMS: Record<string, string> = { '/models': 'models', '/responses': 'responses' };

function endpointForm(endpoint: unknown): string | undefined {
  if (endpoint === undefined || endpoint === null) return undefined;
  return typeof endpoint === 'string' && Object.hasOwn(ENDPOINT_FORMS, endpoint) ? ENDPOINT_FORMS[endpoint] : 'other';
}

function harnessVersion(resourceAttrs: OtelKeyValue[] | undefined, attrs?: OtelKeyValue[]): string | undefined {
  return getAttr(resourceAttrs, 'service.version') ?? getAttr(attrs, 'app.version');
}

/** One log record: what became of it, under what name, and the event when it was mapped. */
export interface ParsedLogRecord extends OtelRecordOutcome {
  event?: NormalizedIngestEvent;
}

function parseLogRecord(
  logRecord: OtelLogRecord,
  resourceAttrs: OtelKeyValue[] | undefined,
  scope?: OtelScope,
): ParsedLogRecord {
  const bodyJson = getBodyJson(logRecord.body);
  const payload = getCodexPayload(bodyJson);

  const eventName = getAttr(logRecord.attributes, 'event.name');
  const agentType = resolveServiceName(resourceAttrs);
  const resolvedEventName = eventName ?? getAttr(logRecord.attributes, 'name');
  const counted = {
    agentType, version: harnessVersion(resourceAttrs, logRecord.attributes), name: resolvedEventName, nameField: logRecord.eventName,
    scope: scope?.name, count: 1,
  };
  if (eventName && SKIP_EVENTS.has(eventName)) return { ...counted, outcome: 'skipped' };

  const rawSessionId =
    getAttr(logRecord.attributes, 'gen_ai.session.id')
    ?? getAttr(logRecord.attributes, 'conversation.id')
    ?? getAttr(logRecord.attributes, 'session.id')
    ?? getAttr(resourceAttrs, 'session.id')
    ?? getAttr(resourceAttrs, 'gen_ai.session.id')
    ?? getAttr(resourceAttrs, 'conversation.id')
    ?? (bodyJson?.session_id as string | undefined);

  const eventType = resolveEventType(logRecord, agentType, resolvedEventName, bodyJson);
  if (!eventType) {
    if (agentType !== 'codex' || resolvedEventName === undefined) return { ...counted, outcome: 'unmapped' };
    if (CODEX_STREAM_EVENT_NAMES.has(resolvedEventName)) {
      const kind = getCodexEventKind(logRecord, bodyJson);
      return isCodexStreamFragmentKind(kind)
        ? { ...counted, outcome: 'skipped' }
        : { ...counted, name: variantName(resolvedEventName, kind), outcome: 'unmapped' };
    }
    const itemType = resolvedEventName === 'codex.response' || resolvedEventName === 'codex.event_msg'
      ? getCodexPayloadType(logRecord, bodyJson) : undefined;
    return { ...counted, name: variantName(resolvedEventName, itemType), outcome: 'unmapped' };
  }
  if (!rawSessionId) {
    return { ...counted, name: variantName(resolvedEventName, endpointForm(getAttr(logRecord.attributes, 'endpoint'))), outcome: 'no_session' };
  }
  const sessionId = agentType === 'codex' ? normalizeCodexSessionId(rawSessionId) : rawSessionId;

  const toolName =
    getAttr(logRecord.attributes, 'gen_ai.tool.name')
    ?? getAttr(logRecord.attributes, 'tool_name')
    ?? getAttr(logRecord.attributes, 'tool.name')
    ?? asString(bodyJson?.tool_name)
    ?? asString(bodyJson?.name)
    ?? asString(payload?.tool_name)
    ?? asString(payload?.name);

  const model =
    getAttr(logRecord.attributes, 'gen_ai.request.model')
    ?? getAttr(logRecord.attributes, 'model')
    ?? (bodyJson?.model as string | undefined);

  const rawTokensIn =
    getAttrNumber(logRecord.attributes, 'gen_ai.usage.input_tokens')
    ?? getAttrNumber(logRecord.attributes, 'input_token_count')
    ?? asNumber(bodyJson?.input_tokens)
    ?? asNumber(bodyJson?.input_token_count)
    ?? asNumber(payload?.input_tokens)
    ?? asNumber(payload?.input_token_count);
  const tokensIn = rawTokensIn ?? 0;

  const rawTokensOut =
    getAttrNumber(logRecord.attributes, 'gen_ai.usage.output_tokens')
    ?? getAttrNumber(logRecord.attributes, 'output_token_count')
    ?? asNumber(bodyJson?.output_tokens)
    ?? asNumber(bodyJson?.output_token_count)
    ?? asNumber(payload?.output_tokens)
    ?? asNumber(payload?.output_token_count);
  const tokensOut = rawTokensOut ?? 0;

  // WHY: Anthropic input is already net of cache, while OpenAI includes cached tokens in its input
  // count.
  const anthropicCacheRead =
    getAttrNumber(logRecord.attributes, 'gen_ai.usage.cache_read_input_tokens')
    ?? asNumber(bodyJson?.cache_read_tokens)
    ?? asNumber(payload?.cache_read_tokens);
  const openaiCacheRead =
    getAttrNumber(logRecord.attributes, 'cached_token_count')
    ?? asNumber(bodyJson?.cached_token_count)
    ?? asNumber(bodyJson?.cached_input_tokens)
    ?? asNumber(payload?.cached_token_count)
    ?? asNumber(payload?.cached_input_tokens);
  const cacheReadTokens = anthropicCacheRead ?? openaiCacheRead ?? 0;

  const anthropicCacheWrite =
    getAttrNumber(logRecord.attributes, 'gen_ai.usage.cache_creation_input_tokens');
  const normalizedCacheWrite =
    getAttrNumber(logRecord.attributes, 'cache_write_tokens')
    ?? asNumber(bodyJson?.cache_write_tokens)
    ?? asNumber(payload?.cache_write_tokens);
  const cacheWriteTokens = anthropicCacheWrite ?? normalizedCacheWrite ?? 0;

  const openaiCacheWrite = (
    agentType === 'codex'
    || agentType.toLowerCase().includes('openai')
    || (model ? /^gpt-|^o\d/.test(model.replace(/^openai\//, '').toLowerCase()) : false)
  )
    ? normalizedCacheWrite
    : undefined;

  // WHY: An Anthropic-style cache field prevents safely treating the input as an OpenAI-inclusive
  // total.
  const cacheInclusiveInput = anthropicCacheRead == null
    && anthropicCacheWrite == null
    && ((openaiCacheRead ?? 0) > 0 || (openaiCacheWrite ?? 0) > 0);
  const tokensInNet = cacheInclusiveInput
    ? Math.max(0, (tokensIn as number) - cacheReadTokens - cacheWriteTokens)
    : (tokensIn as number);

  const costUsd =
    getAttrNumber(logRecord.attributes, 'gen_ai.usage.cost')
    ?? asNumber(bodyJson?.cost_usd)
    ?? asNumber(payload?.cost_usd);

  const hasExplicitUsage =
    rawTokensIn !== undefined
    || rawTokensOut !== undefined
    || anthropicCacheRead !== undefined
    || openaiCacheRead !== undefined
    || anthropicCacheWrite !== undefined
    || normalizedCacheWrite !== undefined
    || costUsd !== undefined;

  const durationMs =
    getAttrNumber(logRecord.attributes, 'gen_ai.latency')
    ?? getAttrNumber(logRecord.attributes, 'duration_ms')
    ?? (typeof bodyJson?.duration_ms === 'number' ? bodyJson.duration_ms : undefined);

  const project =
    getAttr(logRecord.attributes, 'project')
    ?? getAttr(resourceAttrs, 'project')
    ?? (bodyJson?.project as string | undefined);

  const branch =
    getAttr(logRecord.attributes, 'branch')
    ?? getAttr(resourceAttrs, 'branch')
    ?? (bodyJson?.branch as string | undefined);

  // WHY: Codex can omit timeUnixNano but still supply event.timestamp. Import time would put old
  // events in today's window.
  const clientTimestamp = nanoToIso(logRecord.timeUnixNano)
    ?? attrToIso(getAttr(logRecord.attributes, 'event.timestamp'))
    ?? nanoToIso(logRecord.observedTimeUnixNano);

  let metadata: unknown = {};
  if (bodyJson) {
    const extracted = new Set([
      'session_id', 'tool_name', 'model', 'input_tokens', 'output_tokens',
      'cache_read_tokens', 'cache_write_tokens', 'cost_usd', 'duration_ms',
      'input_token_count', 'output_token_count', 'cached_token_count', 'cached_input_tokens',
      'project', 'branch',
    ]);
    const remaining: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(bodyJson)) {
      if (!extracted.has(k)) remaining[k] = v;
    }
    if (Object.keys(remaining).length > 0) metadata = remaining;
  } else if (logRecord.body?.stringValue) {
    metadata = { message: logRecord.body.stringValue };
  }

  if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) {
    metadata = {};
  }
  const meta = metadata as Record<string, unknown>;

  if (resolvedEventName) {
    meta.otel_event_name ??= resolvedEventName;
  }
  if (eventType === 'llm_response') {
    meta.usage_observed = hasExplicitUsage;
  }
  copyPromptRefAttributes(meta, logRecord.attributes);
  copyPromptRefAttributes(meta, resourceAttrs);

  if (agentType === 'codex') {
    const codexEventKind = getCodexEventKind(logRecord, bodyJson);
    const codexPayloadType = getCodexPayloadType(logRecord, bodyJson);
    const errorMessage = getCodexErrorMessage(logRecord, bodyJson);
    const success =
      getAttrBoolean(logRecord.attributes, 'success')
      ?? asBoolean(bodyJson?.success)
      ?? asBoolean(payload?.success);

    if (codexEventKind) meta.event_kind ??= codexEventKind;
    if (errorMessage) meta.error ??= errorMessage;
    if (success !== undefined) meta.success ??= success;

    if ((resolvedEventName === 'codex.response' || resolvedEventName === 'codex.event_msg') && codexPayloadType) {
      meta.response_item_type ??= codexPayloadType;
    }

    if (eventType === 'session_start' || eventType === 'user_prompt') {
      const clientAttr = (key: string) => getAttr(logRecord.attributes, key) ?? getAttr(resourceAttrs, key);
      meta.originator ??= clientAttr('originator');
      meta.terminal_type ??= clientAttr('terminal.type');
      meta.app_version ??= clientAttr('app.version');
    }

    if (resolvedEventName === 'codex.conversation_starts') {
      const mcpServers = splitCommaSeparatedList(
        getAttr(logRecord.attributes, 'mcp_servers')
        ?? asString(bodyJson?.mcp_servers)
        ?? asString(payload?.mcp_servers)
      );

      meta.provider_name ??= getAttr(logRecord.attributes, 'provider_name') ?? asString(bodyJson?.provider_name);
      meta.reasoning_effort ??= getAttr(logRecord.attributes, 'reasoning_effort') ?? asString(bodyJson?.reasoning_effort);
      meta.reasoning_summary ??= getAttr(logRecord.attributes, 'reasoning_summary') ?? asString(bodyJson?.reasoning_summary);
      meta.context_window ??= getAttrNumber(logRecord.attributes, 'context_window') ?? asNumber(bodyJson?.context_window);
      meta.auto_compact_token_limit ??= (
        getAttrNumber(logRecord.attributes, 'auto_compact_token_limit')
        ?? asNumber(bodyJson?.auto_compact_token_limit)
      );
      meta.approval_policy ??= getAttr(logRecord.attributes, 'approval_policy') ?? asString(bodyJson?.approval_policy);
      meta.sandbox_policy ??= getAttr(logRecord.attributes, 'sandbox_policy') ?? asString(bodyJson?.sandbox_policy);
      meta.active_profile ??= getAttr(logRecord.attributes, 'active_profile') ?? asString(bodyJson?.active_profile);
      if (mcpServers) meta.mcp_servers ??= mcpServers;
    }

    if (resolvedEventName === 'codex.api_request' || resolvedEventName === 'codex.websocket_request' || resolvedEventName === 'codex.websocket_connect') {
      meta.http_status_code ??= (
        getAttrNumber(logRecord.attributes, 'http.response.status_code')
        ?? asNumber(bodyJson?.http_status_code)
      );
      meta.endpoint ??= getAttr(logRecord.attributes, 'endpoint') ?? asString(bodyJson?.endpoint);
      meta.request_id ??= getAttr(logRecord.attributes, 'auth.request_id') ?? asString(bodyJson?.request_id);
      meta.connection_reused ??= (
        getAttrBoolean(logRecord.attributes, 'auth.connection_reused')
        ?? asBoolean(bodyJson?.connection_reused)
      );
    }

    if (resolvedEventName === 'codex.tool_result' || resolvedEventName === 'codex.tool_decision') {
      const argumentsRaw =
        getAttr(logRecord.attributes, 'arguments')
        ?? asString(bodyJson?.arguments)
        ?? asString(payload?.arguments)
        ?? asString(bodyJson?.input)
        ?? asString(payload?.input);
      const outputRaw =
        getAttr(logRecord.attributes, 'output')
        ?? asString(bodyJson?.output)
        ?? asString(payload?.output);

      meta.call_id ??= getAttr(logRecord.attributes, 'call_id') ?? asString(bodyJson?.call_id) ?? asString(payload?.call_id);
      meta.decision ??= getAttr(logRecord.attributes, 'decision') ?? asString(bodyJson?.decision);
      meta.decision_source ??= getAttr(logRecord.attributes, 'source') ?? asString(bodyJson?.source);
      meta.mcp_server ??= getAttr(logRecord.attributes, 'mcp_server') ?? asString(bodyJson?.mcp_server);
      meta.mcp_server_origin ??= getAttr(logRecord.attributes, 'mcp_server_origin') ?? asString(bodyJson?.mcp_server_origin);

      if (argumentsRaw !== undefined) {
        meta.arguments ??= maybeParseJsonString(argumentsRaw);
      }
      if (outputRaw !== undefined) {
        meta.output ??= outputRaw;
        if (resolvedEventName === 'codex.tool_decision') {
          meta.content_preview ??= sliceWithoutSplittingSurrogates(outputRaw, 500);
        }
      }
    }

    if (resolvedEventName === 'codex.sse_event') {
      meta.reasoning_token_count ??= (
        getAttrNumber(logRecord.attributes, 'reasoning_token_count')
        ?? asNumber(bodyJson?.reasoning_token_count)
      );
      meta.tool_token_count ??= (
        getAttrNumber(logRecord.attributes, 'tool_token_count')
        ?? asNumber(bodyJson?.tool_token_count)
      );
    }

    if (resolvedEventName === 'codex.response' || resolvedEventName === 'codex.event_msg') {
      const extractedText =
        asString(payload?.message)
        ?? asString(bodyJson?.message)
        ?? asString(payload?.text)
        ?? asString(bodyJson?.text)
        ?? extractTextFromContent(payload?.content)
        ?? extractTextFromContent(bodyJson?.content)
        ?? asString(payload?.content_preview)
        ?? asString(bodyJson?.content_preview);

      if (eventType === 'user_prompt' && extractedText) {
        meta.message ??= extractedText;
      }
      if (eventType === 'response' && extractedText) {
        meta.text ??= extractedText;
        meta.content_preview ??= sliceWithoutSplittingSurrogates(extractedText, 500);
      }
    }
  }

  if (eventType === 'user_prompt') {
    const meta = (typeof metadata === 'object' && metadata !== null) ? metadata as Record<string, unknown> : {};
    if (!meta.message) {
      const payload = asRecord(bodyJson?.payload);
      const bodyPromptText =
        (typeof bodyJson?.message === 'string' ? bodyJson.message : undefined)
        ?? (typeof payload?.message === 'string' ? payload.message : undefined);
      const promptText =
        bodyPromptText
        ?? getAttr(logRecord.attributes, 'gen_ai.prompt')
        ?? getAttr(logRecord.attributes, 'message')
        ?? getAttr(logRecord.attributes, 'prompt')
        ?? getAttr(logRecord.attributes, 'codex.prompt')
        ?? getAttr(logRecord.attributes, 'gen_ai.content.prompt');
      if (promptText) {
        metadata = { ...meta, message: promptText };
      } else if (logRecord.body?.stringValue && !bodyJson) {
        metadata = { ...meta, message: logRecord.body.stringValue };
      }
    }
  }

  if (agentType === 'codex' && resolvedEventName === 'codex.tool_result') {
    metadata = slimCodexToolResultMetadata(meta, toolName);
  } else if (toolName === 'apply_patch') {
    const meta = (typeof metadata === 'object' && metadata !== null) ? metadata as Record<string, unknown> : {};
    const patchInput = typeof meta.input === 'string'
      ? meta.input
      : typeof meta.arguments === 'string'
        ? meta.arguments
        : typeof bodyJson?.input === 'string'
          ? bodyJson.input
          : undefined;
    if (patchInput) {
      const patchMeta = parsePatchMeta(patchInput);
      if (patchMeta) {
        metadata = {
          ...meta,
          file_path: patchMeta.file_path,
          lines_added: patchMeta.lines_added,
          lines_removed: patchMeta.lines_removed,
        };
      }
    }
  }

  if (agentType === 'codex' && typeof metadata === 'object' && metadata !== null && !Array.isArray(metadata)) {
    metadata = markCodexOtelCiphertext(metadata as Record<string, unknown>);
  }

  const status = (
    eventType === 'error'
    || getAttrBoolean(logRecord.attributes, 'success') === false
    || asBoolean(bodyJson?.success) === false
    || asBoolean(payload?.success) === false
  ) ? 'error' : 'success';

  const event: NormalizedIngestEvent = {
    event_id: logRecordHasTime(logRecord)
      ? retryKey('log', { resource: resourceAttrs ?? [], scope: scope ?? {}, record: logRecord })
      : undefined,
    session_id: sessionId,
    agent_type: agentType,
    event_type: eventType,
    tool_name: toolName,
    status,
    tokens_in: tokensInNet,
    tokens_out: tokensOut as number,
    cache_read_tokens: cacheReadTokens as number,
    cache_write_tokens: cacheWriteTokens as number,
    model,
    cost_usd: costUsd,
    duration_ms: durationMs,
    project,
    branch,
    client_timestamp: clientTimestamp,
    metadata,
    source: 'otel',
  };
  return { ...counted, outcome: 'mapped', event };
}

/** Every log record of a payload with what became of it. */
export function parseOtelLogRecords(payload: OtelLogsPayload): ParsedLogRecord[] {
  const records: ParsedLogRecord[] = [];

  if (!payload.resourceLogs) return records;

  for (const rl of payload.resourceLogs) {
    const resourceAttrs = rl.resource?.attributes;
    if (!rl.scopeLogs) continue;

    for (const sl of rl.scopeLogs) {
      if (!sl.logRecords) continue;

      for (const lr of sl.logRecords) records.push(parseLogRecord(lr, resourceAttrs, sl.scope));
    }
  }

  return records;
}

export function parseOtelLogs(payload: OtelLogsPayload): NormalizedIngestEvent[] {
  return parseOtelLogRecords(payload).flatMap(record => (record.event ? [record.event] : []));
}

const cumulativeState = new Map<string, number>();
const cumulativeTimes = new Map<string, string | undefined>();

export interface ParsedMetricDelta {
  /** Stable per data point, so a resent export collapses; absent without a time. */
  event_id?: string;
  session_id: string;
  agent_type: string;
  model?: string;
  tokens_in_delta: number;
  tokens_out_delta: number;
  cache_read_delta: number;
  cache_write_delta: number;
  cost_usd_delta: number;
  /**
   * The start of the interval this delta covers, so it can be compared with
   * imported usage: a delta point's start, a cumulative point's previous point,
   * else its own time. Absent when the point has no time.
   */
  client_timestamp?: string;
  /** What this point counts as once the ingest contract admits it, and under what name. */
  counted: OtelRecordOutcome;
  /** The OTEL metric the point came from, which names it when the contract refuses it. */
  metric_name: string;
}

/**
 * A Bucket A operational metric: an outcome/state-tagged counter (e.g.
 * codex.memory.startup{state=skipped_rate_limit}) destined for the otel_metrics
 * table, not the events pipeline. Carries no tokens/cost.
 */
export interface ParsedOperationalMetric {
  /** Stable per data point, so a resent export collapses; absent without a time. */
  point_id?: string;
  session_id: string;
  agent_type: string;
  metric_name: string;
  attrs: Record<string, string | number | boolean>;
  value: number;
  temporality: 'delta' | 'gauge';
  client_timestamp?: string;
}

/**
 * The classified result of a metrics payload:
 *  - `usage`: Claude Code token/cost deltas (→ synthetic llm_response, unchanged)
 *  - `operational`: Bucket A counters (→ otel_metrics)
 *  - `dropped`: metric name → count of datapoints not stored (timings, sizes,
 *    unrecognized). Intake visibility so we are never blind to the stream again.
 *    Deliberately-skipped token/cost metrics are NOT tallied here (handled, not unknown).
 */
export interface ParsedMetrics {
  usage: ParsedMetricDelta[];
  operational: ParsedOperationalMetric[];
  dropped: Record<string, number>;
  /**
   * Usage datapoints refused before cumulative→delta: a negative or non-finite
   * token/cost value is bad data, not a counter reset, and must neither be
   * skipped silently nor become the baseline the next sample diffs against.
   */
  refused: { count: number; metrics: string[] };
  /** What became of every data point that is not in `usage`, added up by name. */
  outcomes: OtelRecordOutcome[];
}

function getDataPointValue(dp: OtelNumberDataPoint): number {
  if (dp.asDouble !== undefined) return dp.asDouble;
  if (dp.asInt !== undefined) {
    return typeof dp.asInt === 'number' ? dp.asInt : parseInt(dp.asInt, 10);
  }
  return 0;
}

function computeDelta(key: string, currentValue: number): number {
  const lastValue = cumulativeState.get(key);
  cumulativeState.set(key, currentValue);

  if (lastValue === undefined) {
    return currentValue;
  }

  const delta = currentValue - lastValue;
  return delta > 0 ? delta : 0;
}

const TOKEN_METRICS = new Set([
  'claude_code.token.usage',
  'codex_cli_rs.token.usage',
  'gen_ai.client.token.usage',
]);

const TOKEN_TYPES = new Set(['input', 'output', 'cacheRead', 'cache_read', 'cacheCreation', 'cache_creation', 'cache_write']);

const COST_METRICS = new Set([
  'claude_code.cost.usage',
  'codex_cli_rs.cost.usage',
  'gen_ai.client.cost.usage',
]);

// WHY: Codex usage already arrives through completion logs; storing its corresponding usage metrics
// would double-count.
const RECOGNIZED_TOKEN_COST = /token_usage|cost_microusd|_tokens$|^codex\.usage\./;
const NOISE_METRIC = /\.duration_ms$|_ms$|_bytes$|\.bytes$/;

function isRecognizedTokenCostMetric(name: string): boolean {
  return RECOGNIZED_TOKEN_COST.test(name);
}

function isNoiseMetric(name: string): boolean {
  return NOISE_METRIC.test(name);
}

const OPERATIONAL_PREFIXES = ['codex.memory.', 'codex.memories.'];
const OPERATIONAL_NAME_SIGNAL = /retry|error|fallback/;

function isOperationalMetric(name: string): boolean {
  return OPERATIONAL_PREFIXES.some(prefix => name.startsWith(prefix))
    || OPERATIONAL_NAME_SIGNAL.test(name);
}

// WHY: Keeping high-cardinality labels such as model or host in every point would multiply
// operational time series.
const OUTCOME_ATTR_KEYS = new Set([
  'state', 'status', 'outcome', 'result', 'reason',
  'error.type', 'error_type', 'fallback_reason', 'failure_reason',
]);

function projectAttrs(attrs: Record<string, string | number | boolean>): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const key of Object.keys(attrs)) {
    if (OUTCOME_ATTR_KEYS.has(key)) out[key] = attrs[key];
  }
  return out;
}

function attributeValue(v: OtelAnyValue | undefined): string | number | boolean | undefined {
  if (!v) return undefined;
  if (v.stringValue !== undefined) return v.stringValue;
  if (v.boolValue !== undefined) return v.boolValue;
  if (v.doubleValue !== undefined) return v.doubleValue;
  if (v.intValue !== undefined) return typeof v.intValue === 'number' ? v.intValue : parseInt(v.intValue, 10);
  return undefined;
}

function attributesToObject(attrs: OtelKeyValue[] | undefined): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  if (!attrs) return out;
  for (const kv of attrs) {
    const value = attributeValue(kv.value);
    if (value !== undefined) out[kv.key] = value;
  }
  return out;
}

function attrsSignature(attrs: Record<string, string | number | boolean>): string {
  return Object.keys(attrs).sort().map(k => `${k}=${attrs[k]}`).join('&');
}

export function parseOtelMetrics(payload: OtelMetricsPayload): ParsedMetrics {
  const usage: ParsedMetricDelta[] = [];
  const operational: ParsedOperationalMetric[] = [];
  const dropped: Record<string, number> = {};
  const drop = (name: string) => { dropped[name] = (dropped[name] ?? 0) + 1; };
  const refused = { count: 0, metrics: [] as string[] };
  const tally = new Map<string, OtelRecordOutcome>();
  const count = (entry: OtelRecordOutcome) => {
    if (entry.count === 0) return;
    const key = [entry.agentType, entry.version ?? '', entry.name ?? '', entry.outcome].join('\n');
    const held = tally.get(key);
    if (held) held.count += entry.count;
    else tally.set(key, { ...entry });
  };
  const result = (): ParsedMetrics => ({ usage, operational, dropped, refused, outcomes: [...tally.values()] });

  if (!payload.resourceMetrics) return result();

  for (const rm of payload.resourceMetrics) {
    const resourceAttrs = rm.resource?.attributes;
    const agentType = resolveServiceName(resourceAttrs);
    const version = harnessVersion(resourceAttrs);
    const resourceSessionId =
      getAttr(resourceAttrs, 'gen_ai.session.id')
      ?? getAttr(resourceAttrs, 'session.id')
      ?? getAttr(resourceAttrs, 'conversation.id')
      ?? 'unknown';

    if (!rm.scopeMetrics) continue;

    for (const sm of rm.scopeMetrics) {
      if (!sm.metrics) continue;

      for (const metric of sm.metrics) {
        const metricName = metric.name ?? '';
        const dataPoints = metric.sum?.dataPoints ?? metric.gauge?.dataPoints ?? [];
        const isCumulative = metric.sum?.aggregationTemporality === 2;
        const isGauge = !metric.sum && !!metric.gauge;
        const isUsage = TOKEN_METRICS.has(metricName) || COST_METRICS.has(metricName);
        const counted = { agentType, version, name: metricName === '' ? undefined : metricName };
        const purposeful = isRecognizedTokenCostMetric(metricName) || isNoiseMetric(metricName);
        // WHY: Only sums and gauges are read. A histogram is lost whatever its name, unless the
        // name is one dropped on purpose. A name that is stored when it comes as a counter is
        // counted under its shape, so a known prefix cannot hide a counter that changed shape.
        const unread = (metric.histogram?.dataPoints?.length ?? 0) + (metric.exponentialHistogram?.dataPoints?.length ?? 0)
          + (metric.summary?.dataPoints?.length ?? 0);
        const reshaped = !purposeful && (isUsage || isOperationalMetric(metricName));
        count({
          ...counted, name: reshaped ? variantName(metricName, 'histogram') : counted.name,
          outcome: purposeful ? 'skipped' : 'unmapped', count: unread,
        });

        for (const dp of dataPoints) {
          const rawSessionId = getAttr(dp.attributes, 'session.id') ?? resourceSessionId;
          const sessionId = agentType === 'codex' ? normalizeCodexSessionId(rawSessionId) : rawSessionId;
          const rawValue = getDataPointValue(dp);
          const pointKey = () => hasNanos(dp.timeUnixNano)
            ? retryKey('metric', { resource: resourceAttrs ?? [], scope: sm.scope ?? {}, metric: metricName, point: dp })
            : undefined;
          // WHY: A change in cumulative start time marks a producer restart even if the new total
          // happens to exceed the old one.
          const seriesStart = dp.startTimeUnixNano ?? '';

          if (isUsage) {
            const model = getAttr(dp.attributes, 'model')
              ?? getAttr(dp.attributes, 'gen_ai.request.model')
              ?? getAttr(resourceAttrs, 'model');
            const tokenType = getAttr(dp.attributes, 'type')
              ?? getAttr(dp.attributes, 'token.type');
            if (!Number.isFinite(rawValue) || rawValue < 0) {
              refused.count++;
              if (!refused.metrics.includes(metricName)) refused.metrics.push(metricName);
              count({ ...counted, outcome: 'refused', count: 1 });
              continue;
            }
            const untyped = TOKEN_METRICS.has(metricName) && (tokenType === undefined || !TOKEN_TYPES.has(tokenType));
            const pointOutcome: OtelRecordOutcome = rawSessionId === 'unknown'
              ? { ...counted, outcome: 'no_session', count: 1 }
              : untyped ? { ...counted, name: variantName(metricName, tokenType), outcome: 'untyped', count: 1 }
                : { ...counted, outcome: 'mapped', count: 1 };
            // WHY: A producer can split one model's usage by labels not stored here, such as a plugin.
            // Each split is its own counter.
            const cacheKey = `${sessionId}|${agentType}|${metricName}|${model ?? ''}|${attrsSignature(attributesToObject(dp.attributes))}|${seriesStart}`;
            const delta = isCumulative ? computeDelta(cacheKey, rawValue) : rawValue;
            const pointTime = nanoToIso(dp.timeUnixNano);
            // WHY: The first point after a collector restart cannot establish when its unseen
            // cumulative growth occurred.
            const intervalStart = isCumulative ? cumulativeTimes.get(cacheKey) : nanoToIso(dp.startTimeUnixNano);
            if (isCumulative) cumulativeTimes.set(cacheKey, pointTime);
            if (delta <= 0) {
              count(pointOutcome);
              continue;
            }

            const entry: ParsedMetricDelta = {
              event_id: pointKey(),
              session_id: sessionId,
              agent_type: agentType,
              model: model ?? undefined,
              tokens_in_delta: 0,
              tokens_out_delta: 0,
              cache_read_delta: 0,
              cache_write_delta: 0,
              cost_usd_delta: 0,
              client_timestamp: intervalStart ?? pointTime,
              counted: pointOutcome,
              metric_name: metricName,
            };
            if (COST_METRICS.has(metricName)) {
              entry.cost_usd_delta = delta;
            } else {
              switch (tokenType) {
                case 'input': entry.tokens_in_delta = delta; break;
                case 'output': entry.tokens_out_delta = delta; break;
                case 'cacheRead':
                case 'cache_read': entry.cache_read_delta = delta; break;
                case 'cacheCreation':
                case 'cache_creation':
                case 'cache_write': entry.cache_write_delta = delta; break;
                default: entry.tokens_in_delta = delta;
              }
            }
            usage.push(entry);
            continue;
          }

          if (isRecognizedTokenCostMetric(metricName)) {
            count({ ...counted, outcome: 'skipped', count: 1 });
            continue;
          }

          if (isNoiseMetric(metricName)) {
            drop(metricName);
            count({ ...counted, outcome: 'skipped', count: 1 });
            continue;
          }

          if (!isOperationalMetric(metricName)) {
            drop(metricName);
            count({ ...counted, outcome: 'unmapped', count: 1 });
            continue;
          }
          count({ ...counted, outcome: 'mapped', count: 1 });
          const fullAttrs = attributesToObject(dp.attributes);
          const attrs = projectAttrs(fullAttrs);

          // WHY: Two upstream series can share the displayed outcome labels but have different
          // counter histories.
          const opKey = `op|${sessionId}|${agentType}|${metricName}|${attrsSignature(fullAttrs)}|${seriesStart}`;
          const delta = isCumulative ? computeDelta(opKey, rawValue) : rawValue;
          if (delta <= 0) continue;

          operational.push({
            point_id: pointKey(),
            session_id: sessionId,
            agent_type: agentType,
            metric_name: metricName,
            attrs,
            value: delta,
            temporality: isGauge ? 'gauge' : 'delta',
            client_timestamp: nanoToIso(dp.timeUnixNano),
          });
        }
      }
    }
  }

  return result();
}

/**
 * Changes whenever the names these parsers map, skip or type change, so counts
 * made under an older mapping can be told from current ones.
 */
export function otelMappingSignature(): string {
  return JSON.stringify([
    CLAUDE_EVENT_MAP, CODEX_EVENT_MAP, [...SKIP_EVENTS], [...CODEX_STREAM_FRAGMENT_KINDS], [...CODEX_STREAM_EVENT_NAMES],
    [...CODEX_RESPONSE_ITEM_TYPES], [...TOKEN_METRICS], [...COST_METRICS], [...TOKEN_TYPES], OPERATIONAL_PREFIXES,
    OPERATIONAL_NAME_SIGNAL.source, RECOGNIZED_TOKEN_COST.source, NOISE_METRIC.source, EVENT_TYPE_SUFFIXES, ENDPOINT_FORMS,
  ]);
}

export function resetCumulativeState(): void {
  cumulativeState.clear();
  cumulativeTimes.clear();
}
