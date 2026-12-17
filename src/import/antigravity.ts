import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { config } from '../config.js';
import {
  discoverAntigravityDbFiles,
  type AntigravityDiscoveryOptions,
} from './antigravity/roots.js';
import type { EventType } from '../contracts/event-contract.js';
import { insertEvent, markStatsDirty, resolveEventGitBranch, truncateEventMetadata, type EventRow } from '../db/queries.js';
import { pricingRegistry, storedEventPricingInstant } from '../pricing/index.js';
import { maintainSessionTraceSummary } from '../trace-quality/summary.js';
import type { ParsedImportEvent } from './claude-code.js';
import { sameCost } from './codex-reconcile.js';
import {
  ANTIGRAVITY_START_SOURCE_REF,
  antigravityGenSourceRef,
  antigravityStepSourceRef,
} from './source-ref.js';
import { deriveBillingTokens } from './antigravity/proto.js';
import {
  hashAntigravityImport,
  readAntigravityConversationSnapshot,
  type AntigravityConversationSnapshot,
  type AntigravityHashOptions,
  type AntigravitySnapshotOptions,
} from './antigravity/snapshot.js';

const AGENT_TYPE = 'antigravity';

export function discoverAntigravityLogs(
  dir?: string | readonly string[],
  options?: AntigravityDiscoveryOptions,
): string[] {
  return discoverAntigravityDbFiles(dir, options);
}

export function hashFile(filePath: string, options?: AntigravityHashOptions): string {
  return hashAntigravityImport(filePath, options);
}

const USER_PROMPT_KINDS = new Set(['user_input', 'plan_input', 'ask_question']);
const RESPONSE_KINDS = new Set([
  'planner_response', 'suggested_responses', 'notify_user', 'ephemeral_message',
  'system_message', 'conversation_history', 'critique', 'findings',
  'proposal_feedback', 'manager_feedback', 'code_acknowledgement', 'directory_rules',
]);
const FILE_CHANGE_KINDS = new Set([
  'write_to_file', 'file_change', 'code_action', 'propose_code', 'edit_notebook',
  'write_blob', 'move', 'delete_directory', 'write_file', 'edit_file',
  'replace_file_content', 'multi_replace_file_content',
]);
const FILE_PATH_ARG_KEYS = ['Path', 'TargetFile', 'AbsolutePath', 'file_path', 'path'] as const;
const TOOL_KIND_PREFIXES = ['browser_', 'mcp_', 'cloudsql_', 'blaze_', 'capture_'];
const TOOL_KINDS = new Set([
  'run_command', 'command_status', 'send_command_input', 'shell_exec', 'grep_search',
  'code_search', 'internal_search', 'search_web', 'search_knowledge_base',
  'lookup_knowledge_base', 'trajectory_search', 'find', 'find_all_references',
  'view_file', 'view_file_outline', 'view_code_item', 'view_content_chunk',
  'list_directory', 'list_resources', 'read_resource', 'read_url_content',
  'read_terminal', 'read_notebook', 'execute_notebook', 'run_extension_code',
  'lint_diff', 'lint_applet', 'compile', 'compile_applet',
  'install_applet_dependencies', 'install_applet_package', 'restart_dev_server',
  'generate_image', 'open_browser_url', 'set_up_firebase', 'deploy_firebase',
  'set_up_cloudsql', 'mcp_tool', 'agency_tool_call', 'invoke_subagent',
  'rpc_action', 'workspace_api', 'retrieve_memory', 'retrieve_content', 'tool_search',
]);

export function stepKindToEvent(kind: string | undefined): { type: EventType; toolName?: string } {
  if (!kind) return { type: 'response' };
  if (USER_PROMPT_KINDS.has(kind)) return { type: 'user_prompt' };
  if (kind === 'finish') return { type: 'turn_end' };
  if (kind === 'error_message') return { type: 'error' };
  if (kind === 'git_commit') return { type: 'git_commit', toolName: 'git_commit' };
  if (kind === 'checkpoint') return { type: 'plan_step' };
  if (FILE_CHANGE_KINDS.has(kind)) return { type: 'file_change', toolName: kind };
  if (RESPONSE_KINDS.has(kind)) return { type: 'response' };
  if (TOOL_KINDS.has(kind) || TOOL_KIND_PREFIXES.some((p) => kind.startsWith(p))) {
    return { type: 'tool_use', toolName: kind };
  }
  return { type: 'response' };
}

const STEP_STATUS_DONE = 3;
const STEP_STATUS_ERROR = 7;

function resolveStepEvent(step: AntigravityConversationSnapshot['steps'][number]): {
  type: EventType;
  toolName?: string;
  status: 'success' | 'error';
  outcomeUnrecorded: boolean;
} {
  if (step.envelope.kind === 'generic' && step.toolCall?.name) {
    const toolName = step.toolCall.name;
    const type: EventType = FILE_CHANGE_KINDS.has(toolName) ? 'file_change' : 'tool_use';
    const isError = step.status === STEP_STATUS_ERROR || step.envelope.status === STEP_STATUS_ERROR || step.envelope.hasError;
    const isDone = step.status === STEP_STATUS_DONE || step.envelope.status === STEP_STATUS_DONE;
    return { type, toolName, status: isError ? 'error' : 'success', outcomeUnrecorded: !isError && !isDone };
  }
  const { type, toolName } = stepKindToEvent(step.envelope.kind);
  const isError = type === 'error'
    || step.status === STEP_STATUS_ERROR
    || step.envelope.status === STEP_STATUS_ERROR
    || step.envelope.hasError;
  const isDone = step.status === STEP_STATUS_DONE || step.envelope.status === STEP_STATUS_DONE;
  const isTool = type === 'tool_use' || type === 'file_change';
  return { type, toolName, status: isError ? 'error' : 'success', outcomeUnrecorded: isTool && !isError && !isDone };
}

function eventId(sessionId: string, tag: string): string {
  const h = crypto.createHash('sha256').update(`antigravity:${sessionId}:${tag}`).digest('hex').slice(0, 32);
  return `import-agr-${h}`;
}

function extractStepFilePath(argumentsJson: string | undefined): string | undefined {
  const parsed = parseJsonObject(argumentsJson);
  if (!parsed) return undefined;
  for (const key of FILE_PATH_ARG_KEYS) {
    const value = parsed[key];
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed.length > 0) return trimmed;
    }
  }
  return undefined;
}

const iso = (ms: number | undefined): string | undefined => (ms === undefined ? undefined : new Date(ms).toISOString());

export function antigravitySnapshotToEvents(
  snapshot: AntigravityConversationSnapshot,
  options?: { from?: Date; to?: Date },
): ParsedImportEvent[] {
  const events: ParsedImportEvent[] = [];
  const { sessionId, steps, generations, summary } = snapshot;
  if (steps.length === 0 && generations.length === 0) return events;

  const firstTs = steps.find((s) => s.timestampMs !== undefined)?.timestampMs;
  const sessionModel = generations.find((g) => g.decoded.model)?.decoded.model;
  const summaryProject = summary?.project ?? undefined;

  if (firstTs !== undefined) {
    if (options?.from && firstTs < options.from.getTime()) return events;
    if (options?.to && firstTs > options.to.getTime()) return events;
  }

  events.push({
    event_id: eventId(sessionId, 'session_start'),
    session_id: sessionId,
    agent_type: AGENT_TYPE,
    event_type: 'session_start',
    status: 'success',
    tokens_in: 0,
    tokens_out: 0,
    model: sessionModel,
    project: summaryProject,
    client_timestamp: iso(firstTs),
    metadata: { _source: 'antigravity_db' },
    source: 'import',
    source_ref: ANTIGRAVITY_START_SOURCE_REF,
  });

  for (const step of steps) {
    const { type, toolName, status, outcomeUnrecorded } = resolveStepEvent(step);
    const filePath = type === 'file_change' ? extractStepFilePath(step.toolCall?.argumentsJson) : undefined;
    events.push({
      event_id: eventId(sessionId, `step:${step.idx}`),
      session_id: sessionId,
      agent_type: AGENT_TYPE,
      event_type: type,
      tool_name: toolName,
      status,
      tokens_in: 0,
      tokens_out: 0,
      model: sessionModel,
      project: summaryProject,
      client_timestamp: iso(step.timestampMs),
      metadata: {
        _source: 'antigravity_db',
        kind: step.envelope.kind ?? null,
        step_type: step.step_type,
        ...(step.toolCall?.id ? { tool_call_id: step.toolCall.id } : {}),
        ...(filePath ? { file_path: filePath } : {}),
        ...(outcomeUnrecorded ? { outcome: 'unrecorded' } : {}),
      },
      source: 'import',
      source_ref: antigravityStepSourceRef(step.idx),
    });
  }

  const { msgIdCounts, pmsgIdCounts } = countGenerationIds(generations);

  generations.forEach((gen, i) => {
    const gm = gen.decoded;
    if (!gm.usage) return;
    const b = deriveBillingTokens(gm.usage);
    const model = gm.model ?? sessionModel;
    const at = iso(gen.timestampMs);
    const cost = model
      ? priceAntigravityGeneration(
          model,
          {
            tokens_in: b.tokensIn,
            tokens_out: b.tokensOut,
            cache_read_tokens: b.cacheReadTokens,
            cache_write_tokens: b.cacheWriteTokens,
          },
          { client_timestamp: at },
        )
      : null;

    const stableTag = stableGenerationTag(gm, gen.idx, msgIdCounts, pmsgIdCounts);

    events.push({
      event_id: eventId(sessionId, stableTag),
      legacy_event_id: eventId(sessionId, `gen:${i}`),
      session_id: sessionId,
      agent_type: AGENT_TYPE,
      event_type: 'llm_response',
      status: 'success',
      tokens_in: b.tokensIn,
      tokens_out: b.tokensOut,
      cache_read_tokens: b.cacheReadTokens,
      cache_write_tokens: b.cacheWriteTokens,
      model,
      project: summaryProject,
      cost_usd: cost ?? undefined,
      cost_source: cost != null ? 'estimated' : undefined,
      duration_ms: gm.durationMs,
      client_timestamp: at,
      metadata: {
        _source: 'antigravity_db',
        thoughts_tokens: b.thoughtsTokens,
        timestamp_source: gen.timestampSource,
        usage_observed: true,
        ...(gm.timeToFirstTokenMs !== undefined ? { time_to_first_token_ms: gm.timeToFirstTokenMs } : {}),
        ...(gm.streamingDurationMs !== undefined ? { streaming_duration_ms: gm.streamingDurationMs } : {}),
      },
      source: 'import',
      source_ref: antigravityGenSourceRef(gen.idx),
    });
  });

  return events;
}

// WHY: Each generation can cross a dated rate change even within one session. An unattributed
// generation has no source instant, so it is priced at its stored row's created_at, the instant a
// recalc uses and one that stays fixed across re-imports and repairs.
function priceAntigravityGeneration(
  model: string,
  usage: Pick<ParsedImportEvent, 'tokens_in' | 'tokens_out' | 'cache_read_tokens' | 'cache_write_tokens'>,
  row: { client_timestamp?: string | null; created_at?: string | null },
): number | null {
  return pricingRegistry.calculate(
    model,
    {
      input: usage.tokens_in,
      output: usage.tokens_out,
      cacheRead: usage.cache_read_tokens ?? 0,
      cacheWrite: usage.cache_write_tokens ?? 0,
    },
    storedEventPricingInstant(row),
  );
}

export function antigravityEventPricedForStoredRow(
  event: ParsedImportEvent,
  row: { created_at: string },
): ParsedImportEvent {
  if (event.event_type !== 'llm_response' || event.client_timestamp != null || !event.model) return event;
  const cost = priceAntigravityGeneration(event.model, event, { created_at: row.created_at });
  return { ...event, cost_usd: cost ?? undefined, cost_source: cost != null ? 'estimated' : undefined };
}

function countGenerationIds(generations: AntigravityConversationSnapshot['generations']): {
  msgIdCounts: Map<string, number>;
  pmsgIdCounts: Map<string, number>;
} {
  const msgIdCounts = new Map<string, number>();
  const pmsgIdCounts = new Map<string, number>();
  for (const gen of generations) {
    if (gen.decoded.messageId) {
      msgIdCounts.set(gen.decoded.messageId, (msgIdCounts.get(gen.decoded.messageId) ?? 0) + 1);
    }
    if (gen.decoded.providerAssignedMessageId) {
      pmsgIdCounts.set(
        gen.decoded.providerAssignedMessageId,
        (pmsgIdCounts.get(gen.decoded.providerAssignedMessageId) ?? 0) + 1,
      );
    }
  }
  return { msgIdCounts, pmsgIdCounts };
}

function stableGenerationTag(
  gm: { messageId?: string; providerAssignedMessageId?: string },
  genIdx: number,
  msgIdCounts: ReadonlyMap<string, number>,
  pmsgIdCounts: ReadonlyMap<string, number>,
): string {
  if (gm.messageId && msgIdCounts.get(gm.messageId) === 1) return `gen:msg:${gm.messageId}`;
  if (gm.providerAssignedMessageId && pmsgIdCounts.get(gm.providerAssignedMessageId) === 1) {
    return `gen:pmsg:${gm.providerAssignedMessageId}`;
  }
  return `gen:idx:${genIdx}`;
}

export interface GenerationIdentityMetadata {
  modelEnum: number;
  priorCanonicalIds: string[];
}

export function generationIdentityMetadataByEventId(
  snapshot: AntigravityConversationSnapshot,
): Map<string, GenerationIdentityMetadata> {
  const map = new Map<string, GenerationIdentityMetadata>();
  const { msgIdCounts, pmsgIdCounts } = countGenerationIds(snapshot.generations);
  for (const gen of snapshot.generations) {
    const gm = gen.decoded;
    if (!gm.usage) continue;
    const tag = stableGenerationTag(gm, gen.idx, msgIdCounts, pmsgIdCounts);
    const canonicalId = eventId(snapshot.sessionId, tag);
    const priors: string[] = [];
    if (gm.messageId) {
      const msgEventId = eventId(snapshot.sessionId, `gen:msg:${gm.messageId}`);
      if (msgEventId !== canonicalId) priors.push(msgEventId);
    }
    if (gm.providerAssignedMessageId) {
      const pmsgEventId = eventId(snapshot.sessionId, `gen:pmsg:${gm.providerAssignedMessageId}`);
      if (pmsgEventId !== canonicalId) priors.push(pmsgEventId);
    }
    const idxEventId = eventId(snapshot.sessionId, `gen:idx:${gen.idx}`);
    if (idxEventId !== canonicalId) priors.push(idxEventId);
    map.set(canonicalId, {
      modelEnum: gm.usage.modelEnum ?? 0,
      priorCanonicalIds: priors,
    });
  }
  return map;
}

export interface LegacyGenerationRowCandidate {
  id: number;
  event_id: string;
  model: string | null;
  tokens_in: number;
  tokens_out: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  client_timestamp: string | null;
  metadata?: string | null;
}

function parseJsonObject(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function matchesLegacyGeneration(
  row: LegacyGenerationRowCandidate,
  event: ParsedImportEvent,
  modelEnum: number,
): boolean {
  if (row.model !== (event.model ?? null)) return false;
  if (row.tokens_out !== event.tokens_out) return false;
  if (row.cache_read_tokens !== (event.cache_read_tokens ?? 0)) return false;

  const expectedCacheWrite = event.cache_write_tokens ?? 0;
  const exactMatch = row.tokens_in === event.tokens_in && row.cache_write_tokens === expectedCacheWrite;
  const slice0Match = modelEnum > 0 && row.tokens_in === event.tokens_in + modelEnum && row.cache_write_tokens === 0;
  if (!exactMatch && !slice0Match) return false;

  const rowMeta = parseJsonObject(row.metadata);
  const eventMeta = event.metadata && typeof event.metadata === 'object' && !Array.isArray(event.metadata)
    ? event.metadata as Record<string, unknown>
    : null;
  if (
    rowMeta
    && eventMeta
    && typeof rowMeta.thoughts_tokens === 'number'
    && typeof eventMeta.thoughts_tokens === 'number'
    && rowMeta.thoughts_tokens !== eventMeta.thoughts_tokens
  ) {
    return false;
  }

  return true;
}

export function matchLegacyAntigravityRows<T extends LegacyGenerationRowCandidate>(
  sessionId: string,
  missingEvents: readonly ParsedImportEvent[],
  candidateRows: readonly T[],
  identityByEventId: ReadonlyMap<string, GenerationIdentityMetadata>,
  options?: { ordinalBound?: number; requireOrdinalId?: boolean },
): Map<string, T> {
  const matched = new Map<string, T>();
  if (missingEvents.length === 0 || candidateRows.length === 0) return matched;

  const usedRowIds = new Set<number>();
  const candidatesByEventId = new Map(candidateRows.map((row) => [row.event_id, row]));

  const matchPriorCanonical = (requireExactTimestamp: boolean, event: ParsedImportEvent): T | undefined => {
    if (!event.event_id) return undefined;
    const meta = identityByEventId.get(event.event_id);
    if (!meta || meta.priorCanonicalIds.length === 0) return undefined;
    const targetTs = event.client_timestamp ?? null;
    for (const priorId of meta.priorCanonicalIds) {
      const candidate = candidatesByEventId.get(priorId);
      if (!candidate || usedRowIds.has(candidate.id)) continue;
      if (!matchesLegacyGeneration(candidate, event, meta.modelEnum)) continue;
      if (requireExactTimestamp && candidate.client_timestamp !== targetTs) continue;
      return candidate;
    }
    return undefined;
  };

  let afterPrior: ParsedImportEvent[] = [];
  for (const event of missingEvents) {
    const hit = matchPriorCanonical(true, event);
    if (hit && event.event_id) {
      usedRowIds.add(hit.id);
      matched.set(event.event_id, hit);
    } else {
      afterPrior.push(event);
    }
  }

  const remainingAfterPrior: ParsedImportEvent[] = [];
  for (const event of afterPrior) {
    const hit = matchPriorCanonical(false, event);
    if (hit && event.event_id) {
      usedRowIds.add(hit.id);
      matched.set(event.event_id, hit);
    } else {
      remainingAfterPrior.push(event);
    }
  }
  afterPrior = remainingAfterPrior;

  let eligibleOrdinalRows = candidateRows.filter((row) => !usedRowIds.has(row.id));
  if (options?.requireOrdinalId !== false) {
    const bound = Math.max(options?.ordinalBound ?? 0, candidateRows.length, missingEvents.length, 128) * 2 + 256;
    const legacyOrdinalIds = new Set<string>();
    for (let i = 0; i < bound; i++) {
      legacyOrdinalIds.add(eventId(sessionId, `gen:${i}`));
    }
    eligibleOrdinalRows = eligibleOrdinalRows.filter((row) => legacyOrdinalIds.has(row.event_id));
  }
  if (afterPrior.length === 0 || eligibleOrdinalRows.length === 0) return matched;

  const ordinalByEventId = new Map(eligibleOrdinalRows.map((row) => [row.event_id, row]));
  const remainingEvents: ParsedImportEvent[] = [];

  for (const event of afterPrior) {
    if (!event.event_id) continue;
    const modelEnum = identityByEventId.get(event.event_id)?.modelEnum ?? 0;
    const exactOrdinal = event.legacy_event_id ? ordinalByEventId.get(event.legacy_event_id) : undefined;
    if (exactOrdinal && !usedRowIds.has(exactOrdinal.id) && matchesLegacyGeneration(exactOrdinal, event, modelEnum)) {
      usedRowIds.add(exactOrdinal.id);
      matched.set(event.event_id, exactOrdinal);
    } else {
      remainingEvents.push(event);
    }
  }

  for (const event of remainingEvents) {
    if (!event.event_id) continue;
    const modelEnum = identityByEventId.get(event.event_id)?.modelEnum ?? 0;
    const targetTs = event.client_timestamp ?? null;
    let bestCandidate: T | undefined;
    for (const row of eligibleOrdinalRows) {
      if (usedRowIds.has(row.id) || !matchesLegacyGeneration(row, event, modelEnum)) continue;
      if (row.client_timestamp === targetTs) {
        bestCandidate = row;
        break;
      }
      bestCandidate ??= row;
    }
    if (bestCandidate) {
      usedRowIds.add(bestCandidate.id);
      matched.set(event.event_id, bestCandidate);
    }
  }

  return matched;
}

export function parseAntigravityFile(
  filePath: string,
  options?: { from?: Date; to?: Date } & AntigravitySnapshotOptions,
): ParsedImportEvent[] {
  const snapshot = readAntigravityConversationSnapshot(filePath, {
    includeTranscript: false,
    includeSummary: true,
    retryDelaysMs: options?.retryDelaysMs,
    busyTimeoutMs: options?.busyTimeoutMs,
    throwOnError: options?.throwOnError ?? true,
  });
  return antigravitySnapshotToEvents(snapshot, options);
}

export interface AntigravityIngestOptions {
  from?: Date;
  to?: Date;
  dryRun?: boolean;
  nowMs?: number;
  importStateHash?: string;
  parserVersion?: number;
}

export interface AntigravityIngestResult {
  eventsFound: number;
  eventsImported: number;
  eventsRefreshed: number;
  eventsRemoved: number;
  duplicates: number;
  ingestedEvents: EventRow[];
  sessionStatus: 'active' | 'idle' | 'ended';
}

interface ExistingAntigravityRow extends LegacyGenerationRowCandidate {
  source_ref: string | null;
  created_at: string;
  event_type: string;
  tool_name: string | null;
  status: string;
  project: string | null;
  cost_usd: number | null;
  cost_source: string | null;
  duration_ms: number | null;
}

function targetAntigravitySessionStatus(
  latestActivityIso: string | null,
  existingStatus: string | undefined,
  nowMs: number,
): 'active' | 'idle' | 'ended' {
  const timeoutMinutes = Math.max(1, config.sessionTimeoutMinutes);
  const activeWindowMs = timeoutMinutes * 60_000;
  const idleWindowMs = timeoutMinutes * 2 * 60_000;
  const latestMs = latestActivityIso ? Date.parse(latestActivityIso) : Number.NaN;
  if (Number.isFinite(latestMs) && (nowMs - latestMs) <= activeWindowMs) {
    return 'active';
  }
  if (existingStatus === 'idle' && Number.isFinite(latestMs) && (nowMs - latestMs) <= idleWindowMs) {
    return 'idle';
  }
  return 'ended';
}

export function reconcileAntigravitySessionLifecycle(
  db: Database.Database,
  snapshot: AntigravityConversationSnapshot,
  options: { nowMs?: number; branch?: string | null } = {},
): 'active' | 'idle' | 'ended' {
  const existingSession = db.prepare(
    'SELECT status, project, branch FROM sessions WHERE id = ?',
  ).get(snapshot.sessionId) as { status: string; project: string | null; branch: string | null } | undefined;

  const hasNonImport = db.prepare(
    "SELECT 1 FROM events WHERE session_id = ? AND (source IS NULL OR source != 'import') LIMIT 1",
  ).get(snapshot.sessionId) !== undefined;

  const nowMs = options.nowMs ?? Date.now();
  const desiredStatus = targetAntigravitySessionStatus(snapshot.latestActivityIso, existingSession?.status, nowMs);
  if (!existingSession) return desiredStatus;

  const startedAtIso = snapshot.startedAtIso ?? snapshot.latestActivityIso ?? new Date(nowMs).toISOString();
  const latestAtIso = snapshot.latestActivityIso ?? snapshot.startedAtIso ?? new Date(nowMs).toISOString();
  const summaryProject = snapshot.summary?.project ?? null;
  const timeoutMinutes = Math.max(1, config.sessionTimeoutMinutes);

  if (!hasNonImport) {
    db.prepare(`
      UPDATE sessions
      SET status = @status,
          ended_at = CASE WHEN @status = 'ended' THEN datetime(@latestAt) ELSE NULL END,
          started_at = datetime(@startedAt),
          last_event_at = datetime(@latestAt),
          project = COALESCE(@project, project),
          branch = COALESCE(@branch, branch)
      WHERE id = @id
    `).run({
      id: snapshot.sessionId,
      status: desiredStatus,
      startedAt: startedAtIso,
      latestAt: latestAtIso,
      project: summaryProject,
      branch: options.branch ?? null,
    });
    return desiredStatus;
  }

  db.prepare(`
    UPDATE sessions
    SET started_at = MIN(started_at, datetime(@startedAt)),
        last_event_at = MAX(last_event_at, datetime(@latestAt)),
        status = CASE
          WHEN @status = 'active' THEN 'active'
          WHEN MAX(last_event_at, datetime(@latestAt)) >= datetime(@activeCutoff) THEN CASE WHEN status = 'ended' THEN 'active' ELSE status END
          ELSE @status
        END,
        ended_at = CASE
          WHEN @status = 'active' OR MAX(last_event_at, datetime(@latestAt)) >= datetime(@activeCutoff) THEN NULL
          ELSE COALESCE(ended_at, datetime(@latestAt))
        END,
        project = COALESCE(@project, project),
        branch = COALESCE(@branch, branch)
    WHERE id = @id
  `).run({
    id: snapshot.sessionId,
    status: desiredStatus,
    startedAt: startedAtIso,
    latestAt: latestAtIso,
    activeCutoff: new Date(nowMs - timeoutMinutes * 60_000).toISOString(),
    project: summaryProject,
    branch: options.branch ?? null,
  });

  const updated = db.prepare('SELECT status FROM sessions WHERE id = ?').get(snapshot.sessionId) as { status: string } | undefined;
  return updated?.status === 'active' || updated?.status === 'idle' ? updated.status : 'ended';
}

function safeFileSize(filePath: string): number {
  try {
    return fs.statSync(filePath).size;
  } catch {
    return 0;
  }
}

function deleteStaleAntigravityImportState(db: Database.Database, filePath: string): void {
  const sessionId = path.basename(filePath, '.db');
  const suffixPosix = `/${sessionId}.db`;
  const suffixWin = `\\${sessionId}.db`;
  const exactName = `${sessionId}.db`;
  db.prepare(`
    DELETE FROM import_state
    WHERE source = 'antigravity'
      AND file_path != ?
      AND (
        file_path = ?
        OR (length(file_path) >= ? AND substr(file_path, -?) = ?)
        OR (length(file_path) >= ? AND substr(file_path, -?) = ?)
      )
  `).run(
    filePath,
    exactName,
    suffixPosix.length,
    suffixPosix.length,
    suffixPosix,
    suffixWin.length,
    suffixWin.length,
    suffixWin,
  );
}

export function upsertAntigravityImportState(
  db: Database.Database,
  filePath: string,
  fileHash: string,
  eventsImported: number,
  parserVersion = 1,
): void {
  db.prepare(`
    INSERT INTO import_state (file_path, file_hash, file_size, file_mtime, source, events_imported, imported_at, parser_version)
    VALUES (?, ?, ?, NULL, 'antigravity', ?, datetime('now'), ?)
    ON CONFLICT(file_path) DO UPDATE SET
      file_hash = excluded.file_hash,
      file_size = excluded.file_size,
      file_mtime = excluded.file_mtime,
      events_imported = excluded.events_imported,
      imported_at = datetime('now'),
      parser_version = excluded.parser_version
  `).run(filePath, fileHash, safeFileSize(filePath), eventsImported, parserVersion);
  deleteStaleAntigravityImportState(db, filePath);
}

export function antigravityRowMatches(
  existing: ExistingAntigravityRow,
  event: ParsedImportEvent,
  metadataValue: string,
  nextProject: string | null,
): boolean {
  return existing.event_id === (event.event_id ?? existing.event_id)
    && existing.source_ref === (event.source_ref ?? null)
    && existing.event_type === event.event_type
    && existing.tool_name === (event.tool_name ?? null)
    && existing.status === event.status
    && existing.tokens_in === event.tokens_in
    && existing.tokens_out === event.tokens_out
    && existing.cache_read_tokens === (event.cache_read_tokens ?? 0)
    && existing.cache_write_tokens === (event.cache_write_tokens ?? 0)
    && existing.model === (event.model ?? null)
    && existing.project === nextProject
    && sameCost(existing.cost_usd, event.cost_usd)
    && existing.cost_source === (event.cost_source ?? null)
    && existing.duration_ms === (event.duration_ms ?? null)
    && existing.client_timestamp === (event.client_timestamp ?? null)
    && (existing.metadata ?? '{}') === metadataValue;
}

export function planAntigravityReconcile(
  existingRows: readonly ExistingAntigravityRow[],
  events: readonly ParsedImportEvent[],
  fullEvents: readonly ParsedImportEvent[],
  snapshot: AntigravityConversationSnapshot,
  isDateScoped: boolean,
): { matchedByEvent: Map<ParsedImportEvent, ExistingAntigravityRow>; staleRows: ExistingAntigravityRow[] } {
  const existingById = new Map(existingRows.map((row) => [row.event_id, row]));
  const existingBySourceRef = new Map<string, ExistingAntigravityRow>();
  for (const row of existingRows) {
    if (row.source_ref) existingBySourceRef.set(row.source_ref, row);
  }

  const claimedRowIds = new Set<number>();
  const matchedByEvent = new Map<ParsedImportEvent, ExistingAntigravityRow>();

  for (const event of events) {
    if (!event.event_id) continue;
    const hit = existingById.get(event.event_id);
    if (hit && !claimedRowIds.has(hit.id)) {
      claimedRowIds.add(hit.id);
      matchedByEvent.set(event, hit);
    }
  }

  for (const event of events) {
    if (matchedByEvent.has(event) || !event.source_ref) continue;
    const hit = existingBySourceRef.get(event.source_ref);
    if (hit && !claimedRowIds.has(hit.id)) {
      claimedRowIds.add(hit.id);
      matchedByEvent.set(event, hit);
    }
  }

  const fullCanonicalIds = new Set(
    fullEvents.map((event) => event.event_id).filter((id): id is string => Boolean(id)),
  );
  const protectedCanonicalRowIds = new Set<number>(claimedRowIds);
  if (isDateScoped) {
    for (const row of existingRows) {
      if (fullCanonicalIds.has(row.event_id)) protectedCanonicalRowIds.add(row.id);
    }
  }

  const unmatchedLlmEvents = events.filter(
    (event) => !matchedByEvent.has(event) && event.event_type === 'llm_response' && Boolean(event.event_id),
  );
  const unclaimedLegacyLlms = existingRows.filter(
    (row) => row.event_type === 'llm_response' && row.source_ref === null && !protectedCanonicalRowIds.has(row.id),
  );
  const legacyMatchByEventId = matchLegacyAntigravityRows(
    snapshot.sessionId,
    unmatchedLlmEvents,
    unclaimedLegacyLlms,
    generationIdentityMetadataByEventId(snapshot),
    { ordinalBound: existingRows.length + fullEvents.length },
  );
  for (const event of unmatchedLlmEvents) {
    if (!event.event_id) continue;
    const hit = legacyMatchByEventId.get(event.event_id);
    if (hit && !claimedRowIds.has(hit.id)) {
      claimedRowIds.add(hit.id);
      matchedByEvent.set(event, hit);
    }
  }

  const staleRows = isDateScoped
    ? []
    : existingRows.filter((row) => (
      !claimedRowIds.has(row.id)
      && (row.source_ref?.startsWith('agr:') || (row.source_ref === null && row.event_id.startsWith('import-agr-')))
    ));

  return { matchedByEvent, staleRows };
}

export function loadExistingAntigravityRows(db: Database.Database, sessionId: string): ExistingAntigravityRow[] {
  const hasSourceRef = db.prepare(
    "SELECT 1 FROM pragma_table_info('events') WHERE name = 'source_ref'",
  ).get() !== undefined;
  const sourceRefExpr = hasSourceRef ? 'source_ref' : 'NULL AS source_ref';
  return db.prepare(`
    SELECT id, event_id, ${sourceRefExpr}, event_type, tool_name, status, project, client_timestamp, created_at,
           COALESCE(tokens_in, 0) AS tokens_in,
           COALESCE(tokens_out, 0) AS tokens_out,
           COALESCE(cache_read_tokens, 0) AS cache_read_tokens,
           COALESCE(cache_write_tokens, 0) AS cache_write_tokens,
           model, cost_usd, cost_source, duration_ms, metadata
    FROM events
    WHERE session_id = ? AND agent_type = 'antigravity' AND source = 'import' AND event_id IS NOT NULL
  `).all(sessionId) as ExistingAntigravityRow[];
}

export function ingestAntigravitySnapshot(
  db: Database.Database,
  snapshot: AntigravityConversationSnapshot,
  options: AntigravityIngestOptions = {},
): AntigravityIngestResult {
  const events = antigravitySnapshotToEvents(snapshot, { from: options.from, to: options.to });
  const nowMs = options.nowMs ?? Date.now();
  const isDateScoped = options.from !== undefined || options.to !== undefined;
  const fullEvents = isDateScoped ? antigravitySnapshotToEvents(snapshot) : events;

  if (options.dryRun) {
    const hasEventsTable = db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'events'",
    ).get() !== undefined;
    if (!hasEventsTable) {
      return {
        eventsFound: events.length,
        eventsImported: events.length,
        eventsRefreshed: 0,
        eventsRemoved: 0,
        duplicates: 0,
        ingestedEvents: [],
        sessionStatus: targetAntigravitySessionStatus(snapshot.latestActivityIso, undefined, nowMs),
      };
    }
    const existingRows = loadExistingAntigravityRows(db, snapshot.sessionId);
    const { matchedByEvent, staleRows } = planAntigravityReconcile(
      existingRows,
      events,
      fullEvents,
      snapshot,
      isDateScoped,
    );
    let eventsImported = 0;
    let eventsRefreshed = 0;
    let duplicates = 0;
    for (const event of events) {
      const existing = matchedByEvent.get(event);
      if (existing) {
        const meta = truncateEventMetadata(event.metadata);
        const nextProject = event.project ?? existing.project;
        const priced = antigravityEventPricedForStoredRow(event, existing);
        if (!isDateScoped && !antigravityRowMatches(existing, priced, meta.value, nextProject)) {
          eventsRefreshed++;
        }
        duplicates++;
      } else {
        eventsImported++;
      }
    }
    return {
      eventsFound: events.length,
      eventsImported,
      eventsRefreshed,
      eventsRemoved: staleRows.length,
      duplicates,
      ingestedEvents: [],
      sessionStatus: targetAntigravitySessionStatus(snapshot.latestActivityIso, undefined, nowMs),
    };
  }

  const existingSession = db.prepare(
    'SELECT status, project FROM sessions WHERE id = ?',
  ).get(snapshot.sessionId) as { status: string; project: string | null } | undefined;

  const summaryProject = snapshot.summary?.project ?? existingSession?.project ?? undefined;
  const preliminaryStatus = targetAntigravitySessionStatus(snapshot.latestActivityIso, existingSession?.status, nowMs);
  const gitBranch = summaryProject && preliminaryStatus === 'active'
    ? resolveEventGitBranch({
        project: summaryProject,
        source: 'import',
        client_timestamp: snapshot.latestActivityIso ?? undefined,
      })
    : null;

  let eventsImported = 0;
  let eventsRefreshed = 0;
  let eventsRemoved = 0;
  let duplicates = 0;
  const ingestedEvents: EventRow[] = [];
  let sessionStatus: 'active' | 'idle' | 'ended' = preliminaryStatus;

  const txn = db.transaction(() => {
    const existingRows = loadExistingAntigravityRows(db, snapshot.sessionId);
    const { matchedByEvent, staleRows } = planAntigravityReconcile(
      existingRows,
      events,
      fullEvents,
      snapshot,
      isDateScoped,
    );

    if (!isDateScoped && staleRows.length > 0) {
      const deleteStale = db.prepare(`
        DELETE FROM events
        WHERE id = ? AND session_id = ? AND agent_type = 'antigravity' AND source = 'import'
      `);
      for (const row of staleRows) {
        deleteStale.run(row.id, snapshot.sessionId);
      }
      eventsRemoved = staleRows.length;
    }

    const findGlobalEventId = db.prepare('SELECT id FROM events WHERE event_id = ?');
    const updateFullRow = db.prepare(`
      UPDATE events
      SET event_id = @eventId,
          source_ref = @sourceRef,
          event_type = @eventType,
          tool_name = @toolName,
          status = @status,
          tokens_in = @tokensIn,
          tokens_out = @tokensOut,
          cache_read_tokens = @cacheRead,
          cache_write_tokens = @cacheWrite,
          model = @model,
          project = @project,
          cost_usd = @costUsd,
          cost_source = @costSource,
          duration_ms = @durationMs,
          client_timestamp = @clientTimestamp,
          metadata = @metadata,
          payload_truncated = @truncated
      WHERE id = @id AND session_id = @sessionId AND agent_type = 'antigravity' AND source = 'import'
    `);
    const migrateEventIdStmt = db.prepare(
      "UPDATE events SET event_id = ?, source_ref = COALESCE(source_ref, ?) WHERE id = ? AND session_id = ? AND agent_type = 'antigravity' AND source = 'import'",
    );
    const updateProject = db.prepare(
      "UPDATE events SET project = ? WHERE id = ? AND session_id = ? AND agent_type = 'antigravity' AND source = 'import'",
    );
    const updateEventType = db.prepare(
      "UPDATE events SET event_type = ? WHERE id = ? AND session_id = ? AND agent_type = 'antigravity' AND source = 'import'",
    );
    const updateStepToolEvidence = db.prepare(`
      UPDATE events
      SET event_type = ?, tool_name = ?, status = ?, metadata = ?
      WHERE id = ? AND session_id = ? AND agent_type = 'antigravity' AND source = 'import'
    `);
    const updateLateAttributedGen = db.prepare(`
      UPDATE events
      SET client_timestamp = ?, model = ?, cost_usd = ?, cost_source = ?, duration_ms = ?, metadata = ?
      WHERE id = ? AND session_id = ? AND agent_type = 'antigravity' AND source = 'import'
    `);

    for (const event of events) {
      const existing = matchedByEvent.get(event);
      if (existing) {
        if (event.event_id && event.event_id !== existing.event_id) {
          const conflict = findGlobalEventId.get(event.event_id) as { id: number } | undefined;
          if (conflict && conflict.id !== existing.id) {
            duplicates++;
            continue;
          }
        }
        if (!isDateScoped) {
          const meta = truncateEventMetadata(event.metadata);
          const nextProject = event.project ?? existing.project;
          const priced = antigravityEventPricedForStoredRow(event, existing);
          if (!antigravityRowMatches(existing, priced, meta.value, nextProject)) {
            updateFullRow.run({
              id: existing.id,
              sessionId: snapshot.sessionId,
              eventId: event.event_id ?? existing.event_id,
              sourceRef: event.source_ref ?? null,
              eventType: event.event_type,
              toolName: event.tool_name ?? null,
              status: event.status,
              tokensIn: event.tokens_in,
              tokensOut: event.tokens_out,
              cacheRead: event.cache_read_tokens ?? 0,
              cacheWrite: event.cache_write_tokens ?? 0,
              model: event.model ?? null,
              project: nextProject,
              costUsd: priced.cost_usd ?? null,
              costSource: priced.cost_source ?? null,
              durationMs: event.duration_ms ?? null,
              clientTimestamp: event.client_timestamp ?? null,
              metadata: meta.value,
              truncated: meta.truncated ? 1 : 0,
            });
            eventsRefreshed++;
          }
          duplicates++;
          continue;
        }

        let rowUpdated = false;
        if (event.event_id && event.event_id !== existing.event_id) {
          migrateEventIdStmt.run(event.event_id, event.source_ref ?? null, existing.id, snapshot.sessionId);
          existing.event_id = event.event_id;
          rowUpdated = true;
        }
        if (existing.project == null && event.project != null) {
          updateProject.run(event.project, existing.id, snapshot.sessionId);
          rowUpdated = true;
        }
        if (
          event.tool_name != null
          && (
            existing.tool_name !== event.tool_name
            || existing.event_type !== event.event_type
            || (event.status != null && existing.status !== event.status)
          )
        ) {
          updateStepToolEvidence.run(
            event.event_type,
            event.tool_name,
            event.status ?? existing.status,
            JSON.stringify(event.metadata ?? {}),
            existing.id,
            snapshot.sessionId,
          );
          rowUpdated = true;
        } else if (existing.event_type === 'session_end' && event.event_type === 'turn_end') {
          updateEventType.run(event.event_type, existing.id, snapshot.sessionId);
          existing.event_type = event.event_type;
          rowUpdated = true;
        }
        if (
          event.event_type === 'llm_response'
          && existing.client_timestamp == null
          && event.client_timestamp != null
        ) {
          updateLateAttributedGen.run(
            event.client_timestamp,
            event.model ?? existing.model,
            event.cost_usd ?? null,
            event.cost_source ?? null,
            event.duration_ms ?? null,
            JSON.stringify(event.metadata ?? {}),
            existing.id,
            snapshot.sessionId,
          );
          rowUpdated = true;
        }
        if (rowUpdated) eventsRefreshed++;
        duplicates++;
        continue;
      }

      const inserted = insertEvent(event, { gitBranch, db });
      if (inserted) {
        ingestedEvents.push(inserted);
        eventsImported++;
      } else {
        duplicates++;
      }
    }

    if (!isDateScoped && events.length > 0) {
      sessionStatus = reconcileAntigravitySessionLifecycle(db, snapshot, { nowMs, branch: gitBranch });
    }

    if (eventsImported > 0 || eventsRefreshed > 0 || eventsRemoved > 0) {
      maintainSessionTraceSummary(snapshot.sessionId, db);
    }

    if (options.importStateHash !== undefined && !isDateScoped) {
      upsertAntigravityImportState(
        db,
        snapshot.filePath,
        options.importStateHash,
        eventsImported,
        options.parserVersion ?? 1,
      );
    }
  });

  txn();

  if (eventsImported > 0 || eventsRefreshed > 0 || eventsRemoved > 0) {
    markStatsDirty();
  }

  return {
    eventsFound: events.length,
    eventsImported,
    eventsRefreshed,
    eventsRemoved,
    duplicates,
    ingestedEvents,
    sessionStatus,
  };
}
