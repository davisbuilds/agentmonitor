import { stepKindToEvent } from '../import/antigravity.js';
import { deriveBillingTokens } from '../import/antigravity/proto.js';
import {
  readAntigravityConversationSnapshot,
  type AntigravityConversationSnapshot,
  type AntigravitySnapshotOptions,
  type AntigravityStepRecord,
} from '../import/antigravity/snapshot.js';
import {
  projectIdentityFromCwd,
  unavailableSkillContext,
  type ParsedSkillContext,
  type SessionContextObservation,
} from '../skills/context-observations.js';
import { isAntigravityShellExitTool } from '../skills/invocation-detection.js';
import {
  categorizeAntigravityToolName,
  cleanAntigravitySummaryText,
  matchAntigravityPendingToolCall,
  type AntigravityPendingToolCall,
} from './antigravity-transcript.js';
import type { ContentBlock, ParsedMessage, ParsedSession, ParsedToolCall } from './claude-code.js';
import { isStoredUserMessage, takesUserMessages } from './user-message.js';

const STEP_STATUS_DONE = 3;
const STEP_STATUS_ERROR = 7;

const SYSTEM_STEP_KINDS = new Set([
  'system_message',
  'directory_rules',
]);

const iso = (ms: number | undefined): string | null => (ms === undefined ? null : new Date(ms).toISOString());

function stepLabel(kind: string | undefined): string {
  return kind ? kind.replace(/_/g, ' ') : 'activity';
}

function maxIso(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  return a > b ? a : b;
}

function isToolSummaryStep(step: AntigravityStepRecord, eventType: string): boolean {
  return (step.envelope.kind === 'generic' && Boolean(step.toolCall?.name))
    || eventType === 'tool_use'
    || eventType === 'file_change'
    || eventType === 'git_commit';
}

function parseSummaryToolInput(argumentsJson: string | undefined): unknown {
  if (!argumentsJson) return null;
  try {
    return JSON.parse(argumentsJson) as unknown;
  } catch {
    return argumentsJson;
  }
}

function buildSummaryToolResultBlock(
  step: AntigravityStepRecord,
  toolName: string,
  toolUseId: string | undefined,
  timestamp: string | null,
): ContentBlock {
  const isError = step.status === STEP_STATUS_ERROR
    || step.envelope.status === STEP_STATUS_ERROR
    || step.envelope.hasError;
  const isDone = step.status === STEP_STATUS_DONE || step.envelope.status === STEP_STATUS_DONE;

  if (isError) {
    return {
      type: 'tool_result',
      ...(toolUseId ? { tool_use_id: toolUseId } : {}),
      content: '',
      is_error: true,
      ...(timestamp ? { timestamp } : {}),
    };
  }
  if (isDone && !isAntigravityShellExitTool(toolName)) {
    return {
      type: 'tool_result',
      ...(toolUseId ? { tool_use_id: toolUseId } : {}),
      content: '',
      is_error: false,
      ...(timestamp ? { timestamp } : {}),
    };
  }
  return {
    type: 'tool_result',
    ...(toolUseId ? { tool_use_id: toolUseId } : {}),
    content: '',
    outcome: 'unrecorded',
    ...(timestamp ? { timestamp } : {}),
  };
}

function stepRowToSummaryEntry(
  sessionId: string,
  step: AntigravityStepRecord,
  ordinal: number,
): {
  message: ParsedMessage;
  toolCall: ParsedToolCall | null;
  isUser: boolean;
  label: string;
} {
  const { type, toolName } = stepKindToEvent(step.envelope.kind);
  const role = type === 'user_prompt'
    ? 'user'
    : type === 'error'
      ? 'error'
      : step.envelope.kind && SYSTEM_STEP_KINDS.has(step.envelope.kind)
        ? 'system'
        : 'assistant';
  const timestamp = iso(step.timestampMs);
  const label = stepLabel(step.envelope.kind);

  let blocks: ContentBlock[];
  let hasToolUse = 0;
  let toolCall: ParsedToolCall | null = null;
  if (isToolSummaryStep(step, type)) {
    const name = step.toolCall?.name ?? toolName ?? step.envelope.kind ?? 'tool';
    const parsedInput = parseSummaryToolInput(step.toolCall?.argumentsJson);
    const toolUseId = step.toolCall?.id ?? `antigravity:step:${step.idx}`;
    blocks = [
      {
        type: 'tool_use',
        id: toolUseId,
        name,
        input: parsedInput,
      },
      buildSummaryToolResultBlock(step, name, toolUseId, timestamp),
    ];
    hasToolUse = 1;
    toolCall = {
      session_id: sessionId,
      tool_name: name,
      category: categorizeAntigravityToolName(name),
      tool_use_id: toolUseId,
      input_json: step.toolCall?.argumentsJson ?? null,
      subagent_session_id: null,
      message_ordinal: ordinal,
    };
  } else {
    blocks = [{ type: 'text', text: label }];
  }

  const content = JSON.stringify(blocks);
  return {
    message: {
      session_id: sessionId,
      ordinal,
      role,
      content,
      timestamp,
      has_thinking: 0,
      has_tool_use: hasToolUse,
      content_length: content.length,
    },
    toolCall,
    isUser: role === 'user',
    label,
  };
}

interface TrailingStepContext {
  pendingCalls: readonly AntigravityPendingToolCall[];
  lateNativePendingCalls: readonly AntigravityPendingToolCall[];
  emittedToolCallIds: ReadonlySet<string>;
}

function archiveTrailingPending(
  pending: AntigravityPendingToolCall[],
  lateNative: Map<string, AntigravityPendingToolCall>,
): void {
  for (const call of pending) {
    if (call.nativeId) lateNative.set(call.nativeId, call);
  }
  pending.length = 0;
}

function appendStepSummaryRows(
  sessionId: string,
  steps: readonly AntigravityStepRecord[],
  messages: ParsedMessage[],
  toolCalls: ParsedToolCall[],
  initialUserMessage: string | null,
  initialUserCount: number,
  trailingContext?: TrailingStepContext,
): {
  firstUserMessage: string | null;
  userMessageCount: number;
  sqliteStartedAt: string | null;
  sqliteEndedAt: string | null;
} {
  const times = steps.map((s) => s.timestampMs).filter((t): t is number => t !== undefined);
  const sqliteStartedAt = iso(times.length ? Math.min(...times) : undefined);
  const sqliteEndedAt = iso(times.length ? Math.max(...times) : undefined);

  let firstUserMessage = initialUserMessage;
  let userMessageCount = initialUserCount;

  const pendingCalls = trailingContext ? [...trailingContext.pendingCalls] : [];
  const lateNative = new Map<string, AntigravityPendingToolCall>();
  if (trailingContext) {
    for (const call of trailingContext.lateNativePendingCalls) {
      if (call.nativeId) lateNative.set(call.nativeId, call);
    }
  }
  let seenTrailingPlanner = false;

  for (const step of steps) {
    if (trailingContext) {
      const { type, toolName } = stepKindToEvent(step.envelope.kind);
      if (step.envelope.kind === 'planner_response') {
        seenTrailingPlanner = true;
        archiveTrailingPending(pendingCalls, lateNative);
      } else if (type === 'user_prompt' || type === 'error') {
        archiveTrailingPending(pendingCalls, lateNative);
      } else if (!seenTrailingPlanner && isToolSummaryStep(step, type)) {
        const stepCallId = step.toolCall?.id;
        const hasTranscriptCall = pendingCalls.length > 0
          || Boolean(stepCallId && (lateNative.has(stepCallId) || trailingContext.emittedToolCallIds.has(stepCallId)));
        if (hasTranscriptCall) {
          const isError = step.status === STEP_STATUS_ERROR
            || step.envelope.status === STEP_STATUS_ERROR
            || step.envelope.hasError;
          const isDone = step.status === STEP_STATUS_DONE || step.envelope.status === STEP_STATUS_DONE;
          const isRunning = !isError && !isDone;
          const matched = matchAntigravityPendingToolCall(
            pendingCalls,
            lateNative,
            {},
            (step.envelope.kind ?? '').toUpperCase(),
            step.toolCall,
            !isRunning,
          );
          const matchedId = matched?.id
            ?? (stepCallId && trailingContext.emittedToolCallIds.has(stepCallId) ? stepCallId : undefined);
          const resolvedToolName = matched?.name ?? step.toolCall?.name ?? toolName ?? step.envelope.kind ?? 'tool';
          const timestamp = iso(step.timestampMs);
          const block = buildSummaryToolResultBlock(step, resolvedToolName, matchedId, timestamp);
          const content = JSON.stringify([block]);
          messages.push({
            session_id: sessionId,
            ordinal: messages.length,
            role: 'user',
            content,
            timestamp,
            has_thinking: 0,
            has_tool_use: 0,
            content_length: content.length,
          });
          continue;
        }
      }
    }

    const entry = stepRowToSummaryEntry(sessionId, step, messages.length);
    messages.push(entry.message);
    if (entry.toolCall) toolCalls.push(entry.toolCall);
    if (entry.isUser) {
      if (isStoredUserMessage(entry.message.content)) userMessageCount++;
      firstUserMessage ??= entry.label;
    }
  }

  return { firstUserMessage, userMessageCount, sqliteStartedAt, sqliteEndedAt };
}

function emptySession(sessionId: string): ParsedSession {
  return {
    messages: [],
    toolCalls: [],
    metadata: {
      session_id: sessionId,
      project: null,
      agent: 'antigravity',
      first_message: null,
      started_at: null,
      ended_at: null,
      message_count: 0,
      user_message_count: 0,
      parent_session_id: null,
      relationship_type: null,
      agent_handle: null,
      integration_mode: 'antigravity-sqlite',
      fidelity: 'summary',
    },
    skillContext: unavailableSkillContext(),
  };
}

function buildAntigravitySkillContext(
  projectIdentity: string | null,
  transcript: AntigravityConversationSnapshot['transcript'],
  startupContext: AntigravityConversationSnapshot['startupContext'],
): ParsedSkillContext {
  const startupObservations: SessionContextObservation[] = [];
  const diagnostics: string[] = [];

  if (startupContext?.hasUserRulesSection) {
    for (const load of startupContext.instructionLoads) {
      startupObservations.push({
        ordinal: startupObservations.length,
        kind: 'instruction_load',
        source: 'antigravity_prompt_section',
        timestamp: startupContext.observedAt,
        projectIdentity: projectIdentity ?? undefined,
        metadata: {
          file_path: load.filePath,
          memory_type: load.memoryType,
          load_reason: 'startup_prompt_section',
          utf8_bytes: load.utf8Bytes,
          ...(load.scope ? { scope: load.scope } : {}),
        },
      });
    }
  }

  if (startupContext?.hasSkillsSection && startupContext.skillCatalog) {
    startupObservations.push({
      ordinal: startupObservations.length,
      kind: 'catalog_presentation',
      source: 'antigravity_prompt_section',
      timestamp: startupContext.skillCatalog.observedAt,
      projectIdentity: projectIdentity ?? undefined,
      catalogEntries: startupContext.skillCatalog.entries,
      metadata: {
        measurement: {
          value: startupContext.skillCatalog.utf8Bytes,
          unit: 'utf8_bytes',
          method: 'retained_catalog_block_utf8_bytes/v1',
        },
        truncation: startupContext.skillCatalog.truncation,
        runtime: {
          harnessVersion: null,
          model: startupContext.skillCatalog.model,
          modelVersion: null,
          contextWindowIdentity: null,
          representation: startupContext.source === 'prompt_sections'
            ? 'prompt_section_latest_gen'
            : 'system_prompt_latest_gen',
        },
      },
    });
    if (startupContext.skillCatalog.truncation === 'observed') {
      diagnostics.push('catalog_truncation_observed');
    }
  }

  const offset = startupObservations.length;
  const transcriptObservations: SessionContextObservation[] = transcript
    ? transcript.contextObservations.map(obs => ({ ...obs, ordinal: obs.ordinal + offset }))
    : [];
  if (transcript && transcript.malformedRecords > 0) {
    diagnostics.push('malformed_source_record');
  }

  const instructionLoads = startupContext === null
    ? { observable: false, reason: 'harness_signal_unavailable' }
    : startupContext.hasUserRulesSection
      ? { observable: true }
      : { observable: false, reason: 'instruction_load_signal_absent' };

  const catalogPresentation = startupContext === null
    ? { observable: false, reason: 'harness_signal_unavailable' }
    : startupContext.hasSkillsSection
      ? { observable: true }
      : { observable: false, reason: 'presentation_signal_absent' };

  const orderedConsultations = transcript
    ? (transcript.malformedRecords === 0
        ? { observable: true }
        : { observable: false, reason: 'malformed_source_record' })
    : { observable: false, reason: 'harness_signal_unavailable' };

  const compactionVisibility = transcript
    ? (transcript.malformedRecords === 0
        ? { observable: true }
        : { observable: false, reason: 'malformed_source_record' })
    : { observable: false, reason: 'harness_signal_unavailable' };

  return {
    projectIdentity,
    observations: [...startupObservations, ...transcriptObservations],
    capabilities: {
      orderedConsultations,
      compactionVisibility,
      catalogPresentation,
      instructionLoads,
      diagnostics,
    },
  };
}

export function antigravitySnapshotToParsedSession(snapshot: AntigravityConversationSnapshot): ParsedSession {
  const { sessionId, steps, generations, startupContext, summary, transcript } = snapshot;

  let latestModel: string | undefined;
  let contextUsedTokens: number | undefined;
  for (const gen of generations) {
    const gm = gen.decoded;
    if (gm.model) latestModel = gm.model;
    if (gm.usage) {
      const b = deriveBillingTokens(gm.usage);
      const promptTokens = b.tokensIn + b.cacheReadTokens + b.cacheWriteTokens;
      if (promptTokens > 0) contextUsedTokens = promptTokens;
    }
  }

  const projectIdentity = projectIdentityFromCwd(summary?.cwd);
  const summaryTitle = cleanAntigravitySummaryText(summary?.title);
  const summaryPreview = summary?.title ? null : cleanAntigravitySummaryText(summary?.firstMessage);
  const agentHandle = summary?.agentName ?? null;
  const runState = summary && (summary.status !== null || summary.notFullyIdle !== null || summary.killed !== null)
    ? {
        status: summary.status,
        not_fully_idle: summary.notFullyIdle,
        killed: summary.killed,
      }
    : undefined;

  const skillContext = buildAntigravitySkillContext(projectIdentity, transcript, startupContext);

  if (transcript) {
    const messages = [...transcript.messages];
    const toolCalls = [...transcript.toolCalls];
    const emittedToolCallIds = new Set(
      toolCalls.map(tc => tc.tool_use_id).filter((id): id is string => Boolean(id)),
    );
    const trailingSteps = transcript.maxStepIndex !== null
      ? steps.filter((step) => step.idx > transcript.maxStepIndex!)
      : [];
    const merged = appendStepSummaryRows(
      sessionId,
      trailingSteps,
      messages,
      toolCalls,
      transcript.firstUserMessage,
      transcript.userMessageCount,
      {
        pendingCalls: transcript.pendingCalls,
        lateNativePendingCalls: transcript.lateNativePendingCalls,
        emittedToolCallIds,
      },
    );
    const fallbackStepTimes = !transcript.startedAt || !transcript.endedAt
      ? steps.map((s) => s.timestampMs).filter((t): t is number => t !== undefined)
      : [];
    const fallbackStart = iso(fallbackStepTimes.length ? Math.min(...fallbackStepTimes) : undefined);
    const fallbackEnd = iso(fallbackStepTimes.length ? Math.max(...fallbackStepTimes) : undefined);

    return {
      messages,
      toolCalls,
      metadata: {
        session_id: sessionId,
        project: summary?.project ?? null,
        agent: 'antigravity',
        first_message: summaryTitle ?? merged.firstUserMessage ?? summaryPreview ?? agentHandle,
        cwd: summary?.cwd ?? null,
        title: summaryTitle ?? null,
        started_at: transcript.startedAt ?? fallbackStart,
        ended_at: maxIso(transcript.endedAt ?? fallbackEnd, merged.sqliteEndedAt),
        message_count: messages.length,
        user_message_count: takesUserMessages(summary?.relationshipType) ? merged.userMessageCount : 0,
        parent_session_id: summary?.parentSessionId ?? null,
        relationship_type: summary?.relationshipType ?? null,
        agent_handle: agentHandle,
        context_used_tokens: contextUsedTokens ?? transcript.contextUsedTokens,
        model: latestModel ?? transcript.latestModel,
        integration_mode: 'antigravity-transcript',
        fidelity: transcript.hasTruncatedFields ? 'summary' : 'full',
        ...(runState ? { run_state: runState } : {}),
      },
      skillContext,
    };
  }

  if (steps.length === 0) return emptySession(sessionId);

  const messages: ParsedMessage[] = [];
  const toolCalls: ParsedToolCall[] = [];
  const summarySteps = appendStepSummaryRows(sessionId, steps, messages, toolCalls, null, 0);

  return {
    messages,
    toolCalls,
    metadata: {
      session_id: sessionId,
      project: summary?.project ?? null,
      agent: 'antigravity',
      first_message: summaryTitle ?? summaryPreview ?? agentHandle ?? summarySteps.firstUserMessage,
      cwd: summary?.cwd ?? null,
      title: summaryTitle ?? null,
      started_at: summarySteps.sqliteStartedAt,
      ended_at: summarySteps.sqliteEndedAt,
      message_count: messages.length,
      user_message_count: takesUserMessages(summary?.relationshipType) ? summarySteps.userMessageCount : 0,
      parent_session_id: summary?.parentSessionId ?? null,
      relationship_type: summary?.relationshipType ?? null,
      agent_handle: agentHandle,
      context_used_tokens: contextUsedTokens,
      model: latestModel,
      integration_mode: 'antigravity-sqlite',
      fidelity: 'summary',
      ...(runState ? { run_state: runState } : {}),
    },
    skillContext,
  };
}

export function parseAntigravitySessions(
  filePath: string,
  options?: AntigravitySnapshotOptions,
): ParsedSession {
  const snapshot = readAntigravityConversationSnapshot(filePath, {
    includeTranscript: true,
    includeSummary: true,
    retryDelaysMs: options?.retryDelaysMs,
    busyTimeoutMs: options?.busyTimeoutMs,
    throwOnError: options?.throwOnError ?? true,
    ...(options?.captureToolOutput !== undefined ? { captureToolOutput: options.captureToolOutput } : {}),
  });
  return antigravitySnapshotToParsedSession(snapshot);
}
