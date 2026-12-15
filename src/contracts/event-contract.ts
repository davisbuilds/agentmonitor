import type { CostSource } from '../pricing/cost-provenance.js';
import type { UsageSpeed } from '../pricing/index.js';
import { normalizeCodexSessionId } from '../util/codex-session-id.js';
import { classifyProjectPath } from '../util/project-path.js';

const EVENT_TYPES = [
  'tool_use',
  'session_start',
  'turn_end',
  'session_end',
  'error',
  'llm_request',
  'llm_response',
  'response',
  'file_change',
  'git_commit',
  'plan_step',
  'user_prompt',
  'instruction_load',
] as const;

export const EVENT_STATUSES = [
  'success',
  'error',
  'timeout',
] as const;

const _EVENT_SOURCES = [
  'api',
  'hook',
  'otel',
  'import',
  // WHY: Batch-imported benchmark cells must not inflate the operator's own activity or usage
  // totals.
  'benchmark',
] as const;

const EVENT_TYPE_SET = new Set<string>(EVENT_TYPES);
const EVENT_STATUS_SET = new Set<string>(EVENT_STATUSES);
const EVENT_SOURCE_SET = new Set<string>(_EVENT_SOURCES);

export type EventType = (typeof EVENT_TYPES)[number];
export type EventStatus = (typeof EVENT_STATUSES)[number];
export type EventSource = (typeof _EVENT_SOURCES)[number];

export interface NormalizedIngestEvent {
  event_id?: string;
  session_id: string;
  agent_type: string;
  event_type: EventType;
  tool_name?: string;
  status: EventStatus;
  tokens_in: number;
  tokens_out: number;
  branch?: string;
  project?: string;
  duration_ms?: number;
  metadata: unknown;
  client_timestamp?: string;
  model?: string;
  cost_usd?: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  /** Of cache_write_tokens, the tokens written to Anthropic's 1-hour cache. */
  cache_write_1h_tokens?: number;
  // WHY: Only importers read a request's speed; the ingest API does not accept one.
  speed?: UsageSpeed;
  source?: EventSource;
  mode?: 'interactive' | 'headless';
  // WHY: Clients cannot claim that a supplied cost came from AgentMonitor's pricing tables.
  cost_source?: CostSource;
  source_ref?: string;
}

export interface ContractValidationError {
  field: string;
  message: string;
}

export type NormalizeEventResult =
  | { ok: true; event: NormalizedIngestEvent }
  | { ok: false; errors: ContractValidationError[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function getRequiredString(
  input: Record<string, unknown>,
  field: string,
  errors: ContractValidationError[]
): string {
  const raw = input[field];
  if (typeof raw !== 'string') {
    errors.push({ field, message: 'must be a string' });
    return '';
  }

  const value = raw.trim();
  if (!value) {
    errors.push({ field, message: 'must be a non-empty string' });
  }
  return value;
}

function getOptionalString(
  input: Record<string, unknown>,
  field: string,
  errors: ContractValidationError[]
): string | undefined {
  const raw = input[field];
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') {
    errors.push({ field, message: 'must be a string when provided' });
    return undefined;
  }

  const value = raw.trim();
  return value || undefined;
}

function normalizeSource(
  input: Record<string, unknown>,
  errors: ContractValidationError[],
): EventSource | undefined {
  const value = getOptionalString(input, 'source', errors);
  if (value === undefined) return undefined;

  if (!EVENT_SOURCE_SET.has(value)) {
    errors.push({
      field: 'source',
      message: `must be one of: ${_EVENT_SOURCES.join(', ')}`,
    });
  }

  return value as EventSource;
}

function getOptionalNonNegativeInt(
  input: Record<string, unknown>,
  field: string,
  errors: ContractValidationError[]
): number | undefined {
  const raw = input[field];
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0) {
    errors.push({ field, message: 'must be a non-negative integer when provided' });
    return undefined;
  }
  return raw;
}

function getOptionalNonNegativeNumber(
  input: Record<string, unknown>,
  field: string,
  errors: ContractValidationError[]
): number | undefined {
  const raw = input[field];
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
    errors.push({ field, message: 'must be a finite non-negative number when provided' });
    return undefined;
  }
  return raw;
}

function normalizeEventType(
  value: string,
  errors: ContractValidationError[]
): EventType {
  if (!EVENT_TYPE_SET.has(value)) {
    errors.push({
      field: 'event_type',
      message: `must be one of: ${EVENT_TYPES.join(', ')}`,
    });
  }
  return value as EventType;
}

function normalizeStatus(
  input: Record<string, unknown>,
  eventType: EventType,
  errors: ContractValidationError[]
): EventStatus {
  const raw = input.status;
  if (raw === undefined || raw === null) {
    return eventType === 'error' ? 'error' : 'success';
  }
  if (typeof raw !== 'string') {
    errors.push({ field: 'status', message: 'must be a string when provided' });
    return eventType === 'error' ? 'error' : 'success';
  }
  if (!EVENT_STATUS_SET.has(raw)) {
    errors.push({
      field: 'status',
      message: `must be one of: ${EVENT_STATUSES.join(', ')}`,
    });
  }
  return raw as EventStatus;
}

function normalizeClientTimestamp(
  input: Record<string, unknown>,
  errors: ContractValidationError[]
): string | undefined {
  const raw = input.client_timestamp;
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') {
    errors.push({ field: 'client_timestamp', message: 'must be an ISO timestamp string when provided' });
    return undefined;
  }

  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    errors.push({ field: 'client_timestamp', message: 'must be a valid timestamp' });
    return undefined;
  }
  return parsed.toISOString();
}

export function normalizeIngestEvent(input: unknown): NormalizeEventResult {
  if (!isRecord(input)) {
    return {
      ok: false,
      errors: [{ field: 'body', message: 'must be a JSON object' }],
    };
  }

  const errors: ContractValidationError[] = [];

  const sessionId = getRequiredString(input, 'session_id', errors);
  const agentType = getRequiredString(input, 'agent_type', errors);
  const eventTypeRaw = getRequiredString(input, 'event_type', errors);
  const eventType = normalizeEventType(eventTypeRaw, errors);
  const status = normalizeStatus(input, eventType, errors);

  const eventId = getOptionalString(input, 'event_id', errors);
  const toolName = getOptionalString(input, 'tool_name', errors);
  const branch = getOptionalString(input, 'branch', errors);
  const cwd = getOptionalString(input, 'cwd', errors);
  const givenProject = getOptionalString(input, 'project', errors);
  let project = givenProject;
  if (cwd) {
    const classified = classifyProjectPath(cwd);
    if (classified.kind === 'scratch') {
      project = undefined;
    } else {
      project = givenProject ?? classified.project ?? undefined;
    }
  }
  const model = getOptionalString(input, 'model', errors);
  const durationMs = getOptionalNonNegativeInt(input, 'duration_ms', errors);
  const tokensIn = getOptionalNonNegativeInt(input, 'tokens_in', errors) ?? 0;
  const tokensOut = getOptionalNonNegativeInt(input, 'tokens_out', errors) ?? 0;
  const cacheReadTokens = getOptionalNonNegativeInt(input, 'cache_read_tokens', errors) ?? 0;
  const cacheWriteTokens = getOptionalNonNegativeInt(input, 'cache_write_tokens', errors) ?? 0;
  const cacheWrite1hTokens = getOptionalNonNegativeInt(input, 'cache_write_1h_tokens', errors) ?? 0;
  if (cacheWrite1hTokens > cacheWriteTokens) {
    errors.push({ field: 'cache_write_1h_tokens', message: 'cannot exceed cache_write_tokens' });
  }
  const costUsd = getOptionalNonNegativeNumber(input, 'cost_usd', errors);
  const clientTimestamp = normalizeClientTimestamp(input, errors);
  const source = normalizeSource(input, errors);

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    event: {
      event_id: eventId,
      session_id: agentType === 'codex' ? normalizeCodexSessionId(sessionId) : sessionId,
      agent_type: agentType,
      event_type: eventType,
      tool_name: toolName,
      status,
      tokens_in: tokensIn,
      tokens_out: tokensOut,
      branch,
      project,
      duration_ms: durationMs,
      metadata: input.metadata ?? {},
      client_timestamp: clientTimestamp,
      model,
      cost_usd: costUsd,
      cache_read_tokens: cacheReadTokens,
      cache_write_tokens: cacheWriteTokens,
      cache_write_1h_tokens: cacheWrite1hTokens,
      source,
    },
  };
}
