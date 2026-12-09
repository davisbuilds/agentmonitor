import type { ContentBlock, ParsedChunk, ParsedSession, ParsedMessage, ParsedSubagentLink, ParsedToolCall, ParsedToolReceipt } from './claude-code.js';
import { config } from '../config.js';
import { findSubagentBoundary } from './codex-subagent-boundary.js';
import { codexSubagentTitle, promptTitleFromTexts } from './session-title.js';
import { codexInvocationMode } from '../util/invocation-mode.js';
import { projectIdentityFromCwd } from '../skills/context-observations.js';
import { CODEX_CONTEXT_EVIDENCE_VERSION } from '../skills/codex-evidence-version.js';
import { codexRecord as asRecord } from '../skills/codex-catalog.js';
import { CodexContextParser, type CodexContextParseState } from './codex-context.js';
import {
  extractCodexCommandFromInputJson,
  extractCodexSkillReads,
  fingerprintCodexCommand,
} from '../skills/invocation-detection.js';
import { projectNameFromCwd } from '../util/project-identity.js';
import { isFailedCodexToolResult } from '../util/codex-tool-result.js';
import { isCodexUuid } from '../util/codex-session-id.js';

interface CodexTokenUsage {
  input_tokens?: number;
  cached_input_tokens?: number;
  output_tokens?: number;
  total_tokens?: number;
}

interface CodexPayload {
  id?: string;
  cwd?: string;
  originator?: string;
  timestamp?: string;
  role?: string;
  content?: Array<{ type: string; text?: string }>;
  name?: string;
  input?: string;
  arguments?: string;
  type?: string;
  info?: {
    last_token_usage?: CodexTokenUsage;
    total_token_usage?: CodexTokenUsage;
    model_context_window?: number;
  } | null;
  [key: string]: unknown;
}

interface CodexLine {
  timestamp?: string;
  type?: string;
  payload?: CodexPayload;
}

function categorizeCodexToolName(toolName: string): string {
  switch (toolName) {
    case 'exec_command':
    case 'shell_command':
      return 'Bash';
    case 'apply_patch':
      return 'Edit';
    default:
      return 'Other';
  }
}

function parseToolInput(payload: CodexLine['payload']): unknown {
  if (!payload) return null;

  if (typeof payload.input === 'string' && payload.input.length > 0) {
    return payload.input;
  }

  if (typeof payload.arguments === 'string' && payload.arguments.length > 0) {
    try {
      return withEncryptedArgumentsMarked(JSON.parse(payload.arguments));
    } catch {
      return payload.arguments;
    }
  }

  return null;
}

const FERNET_TOKEN = /^gAAAAA[A-Za-z0-9_-]{40,}={0,2}$/;

/**
 * Codex encrypts what agents send each other, including the `message`
 * argument of `spawn_agent` and `send_message`. The ciphertext is unreadable
 * here, so a call keeps a marker with its size in place of it.
 */
function withEncryptedArgumentsMarked(input: unknown): unknown {
  const record = asRecord(input);
  if (!record) return input;
  let marked: Record<string, unknown> | null = null;
  for (const [key, value] of Object.entries(record)) {
    if (typeof value !== 'string' || !FERNET_TOKEN.test(value)) continue;
    marked ??= { ...record };
    marked[key] = { encrypted: true, bytes: value.length };
  }
  return marked ?? input;
}

const QUOTED_FERNET_TOKEN = /gAAAAA[A-Za-z0-9_-]{40,}={0,2}/g;

/** Text that quotes an encrypted argument, as Codex review prompts do, keeps a marker in its place. */
function withQuotedCiphertextMarked(text: string | null): string | null {
  return text?.replace(QUOTED_FERNET_TOKEN, token => `[encrypted, ${token.length} bytes]`) ?? null;
}

const INTER_AGENT_HEADER = /^Message Type: (\S+)\n(?:[^\n]*\n)*?Payload:\n?([\s\S]*)$/;

/** A Codex `agent_message`: who sent it to whom, its type, and its text unless Codex encrypted it. */
function interAgentBlock(payload: Record<string, unknown>): ContentBlock | null {
  const author = payload['author'];
  const recipient = payload['recipient'];
  const content = payload['content'];
  if (typeof author !== 'string' || typeof recipient !== 'string' || !Array.isArray(content)) return null;
  const parts = content.map(part => asRecord(part)).filter(part => part !== undefined);
  const header = parts.find(part => part['type'] === 'input_text' && typeof part['text'] === 'string')?.['text'] as string | undefined;
  const match = header?.match(INTER_AGENT_HEADER);
  const text = withQuotedCiphertextMarked((match ? match[2] : header ?? '').trim());
  const encrypted = parts.some(part => part['type'] === 'encrypted_content');
  return {
    type: 'agent_message',
    author,
    recipient,
    message_type: (match?.[1] ?? 'message').toLowerCase(),
    ...(text ? { text } : encrypted ? { encrypted: true } : {}),
  };
}

function extractTextBlock(value: unknown): string | null {
  const block = asRecord(value);
  const type = block?.['type'];
  const text = block?.['text'];
  return (type === 'text' || type === 'input_text' || type === 'output_text')
    && typeof text === 'string' && text.trim() ? text : null;
}

function collectReasoningTexts(value: unknown, allowedTypes: ReadonlySet<string>, out: string[]): void {
  if (typeof value === 'string') {
    if (value.trim()) out.push(value);
    return;
  }
  if (!Array.isArray(value)) return;
  for (const part of value) {
    if (typeof part === 'string') {
      if (part.trim()) out.push(part);
      continue;
    }
    const block = asRecord(part);
    if (!block) continue;
    const type = block['type'];
    const text = block['text'];
    if ((type === undefined || (typeof type === 'string' && allowedTypes.has(type)))
      && typeof text === 'string' && text.trim()) {
      out.push(text);
    }
  }
}

const REASONING_SUMMARY_TYPES = new Set(['summary_text', 'text']);
const REASONING_CONTENT_TYPES = new Set(['reasoning_text', 'summary_text', 'text']);

function extractReasoningText(payload: CodexPayload): string | null {
  const parts: string[] = [];
  collectReasoningTexts(payload['summary'], REASONING_SUMMARY_TYPES, parts);
  collectReasoningTexts(payload['content'], REASONING_CONTENT_TYPES, parts);
  if (parts.length === 0) return null;
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    const normalized = part.trim();
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    deduped.push(part);
  }
  return deduped.length > 0 ? deduped.join('\n\n') : null;
}

/** Longest tool-output preview a receipt keeps, in characters. */
const TOOL_OUTPUT_PREVIEW_CHARS = 2_000;
/** Calls kept waiting for an output across continued parses; older ones are given up. */
const OPEN_CALL_LIMIT = 1_000;
const SOURCE_ORDINAL_WIDTH = 1_000;

function toolCallId(payload: CodexPayload): string | undefined {
  const callId = payload['call_id'];
  return typeof callId === 'string' && callId ? callId : undefined;
}

function isToolResult(payload: CodexPayload): boolean {
  return payload.type === 'function_call_output' || payload.type === 'custom_tool_call_output';
}

/**
 * The subagent a spawn_agent output reports: its agent path (`task_name`), or,
 * from Codex versions before agent paths, its thread id (`agent_id`).
 */
function spawnedAgent(output: string): { subagent_handle: string | null; subagent_session_id?: string } | null {
  if (!output.startsWith('{')) return null;
  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = asRecord(JSON.parse(output));
  } catch {
    return null;
  }
  const agentPath = parsed?.['task_name'];
  if (typeof agentPath === 'string' && agentPath.startsWith('/')) return { subagent_handle: agentPath };
  const agentId = parsed?.['agent_id'];
  if (typeof agentId === 'string' && isCodexUuid(agentId)) return { subagent_handle: null, subagent_session_id: agentId.toLowerCase() };
  return null;
}

/** A tool output's text: a plain string, or the text of its content parts. */
function toolOutputText(output: unknown): string {
  if (typeof output === 'string') return output;
  if (!Array.isArray(output)) return '';
  return output
    .map(part => {
      const block = asRecord(part);
      return typeof block?.['text'] === 'string' ? block['text'] : '';
    })
    .join('');
}


/** What a Codex parse carries forward; see ClaudeParseState. */
export interface CodexParseState {
  messageCount: number;
  sourceOrdinal: number;
  firstUserMessage: string | null;
  title: string | null;
  startedAt: string | null;
  endedAt: string | null;
  userMessageCount: number;
  cwd: string | null;
  latestCwd: string | null;
  originator?: string;
  parentSessionId: string | null;
  relationshipType: string | null;
  agentHandle?: string | null;
  harnessVersion: string | null;
  contextUsedTokens?: number;
  contextWindowReported?: number;
  malformedRecords: number;
  contextEvidence: CodexContextParseState;
  /** Calls still waiting for their output, by call id, with their message ordinal. */
  openCalls?: Record<string, number>;
  lastReasoningText?: string | null;
}

export interface CodexParseOptions {
  /** Keep a bounded preview of each tool output. Defaults to the live tool-argument capture setting. */
  captureToolOutput?: boolean;
  inheritedThroughOrdinal?: number;
}

export function parseCodexSessionMessages(
  jsonlContent: string,
  sessionId: string,
  filePath?: string,
  options?: CodexParseOptions,
): ParsedSession {
  return parseCodexSessionChunk(jsonlContent, sessionId, filePath, undefined, options).parsed;
}

/**
 * Parse Codex rollout lines, continuing from `state` when given (see
 * ParsedChunk). A parse is not resumable while a later line could still change
 * what it produced: before the session_meta line, while a subagent's own first
 * turn is still unseen, or after a catalog presentation recorded a model or
 * context window that only a later line would supply.
 */
export function parseCodexSessionChunk(
  jsonlContent: string,
  sessionId: string,
  filePath?: string,
  state?: CodexParseState,
  options?: CodexParseOptions,
): ParsedChunk<CodexParseState> {
  const messages: ParsedMessage[] = [];
  const toolCalls: ParsedToolCall[] = [];
  const receipts: ParsedToolReceipt[] = [];
  const captureToolOutput = options?.captureToolOutput ?? config.live.capture.toolArguments;
  // WHY: Continuation output can belong to a call stored by an earlier parse.
  const openCalls = new Map<string, number>(Object.entries(state?.openCalls ?? {}));
  const chunkCalls = new Map<string, number>();
  const ordinalBase = state?.messageCount ?? 0;
  let firstUserMessage: string | null = state?.firstUserMessage ?? null;
  let title: string | null = state?.title ?? null;
  let startedAt: string | null = state?.startedAt ?? null;
  let endedAt: string | null = state?.endedAt ?? null;
  let userMessageCount = state?.userMessageCount ?? 0;
  let cwd: string | null = state?.cwd ?? null;
  let originator: string | undefined = state?.originator;
  let parentSessionId: string | null = state?.parentSessionId ?? null;
  let relationshipType: string | null = state?.relationshipType ?? null;
  let agentHandle: string | null = state?.agentHandle ?? null;
  const subagentLinks: ParsedSubagentLink[] = [];
  let harnessVersion: string | null = state?.harnessVersion ?? null;
  let contextUsedTokens: number | undefined = state?.contextUsedTokens;
  let contextWindowReported: number | undefined = state?.contextWindowReported;
  let malformedRecords = state?.malformedRecords ?? 0;
  let lastReasoningText: string | null = state?.lastReasoningText ?? null;
  let resumable = true;
  const contextEvidence = new CodexContextParser(state?.contextEvidence);

  const emitReasoning = (text: string, timestamp: string | null): void => {
    const normalized = text.trim();
    if (!normalized) return;
    if (lastReasoningText !== null && lastReasoningText === normalized) return;
    lastReasoningText = normalized;
    const blocks: ContentBlock[] = [{ type: 'thinking', text }];
    const contentJson = JSON.stringify(blocks);
    messages.push({
      session_id: sessionId,
      ordinal: ordinalBase + messages.length,
      role: 'assistant',
      content: contentJson,
      timestamp,
      has_thinking: 1,
      has_tool_use: 0,
      content_length: contentJson.length,
    });
  };

  const lines: Array<{ line: CodexLine; ordinal: number }> = [];
  let sourceOrdinal = state?.sourceOrdinal ?? 0;
  for (const raw of jsonlContent.split('\n')) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    try {
      const line = asRecord(JSON.parse(trimmed));
      if (!line) throw new Error('invalid source record');
      lines.push({ line: line as CodexLine, ordinal: sourceOrdinal });
    } catch {
      malformedRecords++;
      lines.push({ line: { type: 'malformed_source_record' }, ordinal: sourceOrdinal });
    }
    sourceOrdinal++;
  }

  // WHY: A spawned subagent may begin with its parent's history, which is already visible in the
  // parent transcript.
  if (!state) {
    const boundary = findSubagentBoundary(lines.map(entry => entry.line));
    if (boundary.kind === 'unresolved') resumable = false;
    if (boundary.kind === 'resolved') {
      const preBoundary = lines.slice(0, boundary.line);
      const copyStart = preBoundary.findIndex(entry =>
        entry.line.type === 'turn_context' || entry.line.type === 'compacted');
      const inherited = copyStart >= 0 && preBoundary.slice(copyStart).some(entry =>
        entry.line.type === 'turn_context'
        || (entry.line.type === 'event_msg' && entry.line.payload?.type === 'token_count'));
      if (inherited) lines.splice(copyStart, boundary.line - copyStart);
    }
    if (!lines.some(({ line }) => line.type === 'session_meta' && line.payload)) resumable = false;
  }

  for (const { line } of state ? [] : lines) {
    if (line.type === 'session_meta' && line.payload) {
      cwd = typeof line.payload.cwd === 'string' ? line.payload.cwd : null;
      startedAt = line.payload.timestamp ?? line.timestamp ?? null;
      endedAt = startedAt;
      originator = line.payload.originator;
      const source = line.payload['source'];
      const subagent = asRecord(source)?.['subagent'];
      const spawn = asRecord(asRecord(subagent)?.['thread_spawn']);
      const parent = spawn?.['parent_thread_id'] ?? line.payload['parent_thread_id'];
      if (spawn || line.payload['thread_source'] === 'subagent') {
        relationshipType = 'subagent';
        parentSessionId = typeof parent === 'string' && parent
          ? (isCodexUuid(parent) ? parent.toLowerCase() : parent)
          : null;
        title = codexSubagentTitle(spawn?.['agent_path']);
        agentHandle = typeof spawn?.['agent_path'] === 'string' && spawn['agent_path'] ? spawn['agent_path'] : null;
      } else if (typeof subagent === 'string'
        && ['compact', 'memory_consolidation', 'memory_extraction'].includes(subagent)) {
        relationshipType = 'internal';
      } else if (asRecord(subagent)?.['other'] === 'guardian' || line.payload['thread_source'] === 'guardian_review') {
        relationshipType = 'internal';
      } else if (typeof source === 'string' && ['cli', 'vscode', 'exec'].includes(source)) {
        relationshipType = 'conversation';
      }
      harnessVersion = typeof line.payload['cli_version'] === 'string'
        ? line.payload['cli_version']
        : null;
      break;
    }
  }
  let latestCwd = state ? state.latestCwd : cwd;
  const toolResults = new Map<string, CodexPayload>();
  const failedReads = new Set<string>();
  for (const { line } of lines) {
    if (line.type !== 'response_item' || !line.payload || !isToolResult(line.payload)) continue;
    const callId = toolCallId(line.payload);
    if (callId && !toolResults.has(callId)) toolResults.set(callId, line.payload);
  }

  for (const [index, { line, ordinal }] of lines.entries()) {
    const contextOrdinal = ordinal * SOURCE_ORDINAL_WIDTH;
    contextEvidence.inspect(line, contextOrdinal, latestCwd,
      ordinal <= (options?.inheritedThroughOrdinal ?? -1), lines[index + 1]?.line);
    const timestamp = line.timestamp ?? null;
    if (timestamp) {
      // WHY: A fork's inherited messages can predate its own creation; they cannot establish the
      // child's start time.
      if (!startedAt) startedAt = timestamp;
      if (!endedAt || timestamp > endedAt) endedAt = timestamp;
    }

    if (line.type === 'event_msg' && line.payload?.type === 'token_count') {
      const info = line.payload.info;
      const lastUsage = info?.last_token_usage;
      if (lastUsage && typeof lastUsage.input_tokens === 'number') {
        contextUsedTokens = lastUsage.input_tokens;
      }
      if (typeof info?.model_context_window === 'number') {
        contextWindowReported = info.model_context_window;
      }
      continue;
    }

    if (line.type === 'event_msg' && line.payload?.type === 'agent_reasoning') {
      const text = line.payload['text'];
      if (typeof text === 'string') emitReasoning(text, timestamp);
      continue;
    }

    if (line.type === 'turn_context' && typeof line.payload?.cwd === 'string') {
      latestCwd = line.payload.cwd;
    }
    if (line.type !== 'response_item' || !line.payload) continue;
    const payloadCwd = line.payload.cwd;
    if (typeof payloadCwd === 'string' && payloadCwd.trim()) latestCwd = payloadCwd;

    if (line.payload.type === 'reasoning') {
      const reasoningText = extractReasoningText(line.payload);
      if (reasoningText) emitReasoning(reasoningText, timestamp);
      continue;
    }

    if (line.payload.type === 'agent_message') {
      const block = interAgentBlock(line.payload as Record<string, unknown>);
      if (block) {
        const contentJson = JSON.stringify([block]);
        lastReasoningText = null;
        messages.push({
          session_id: sessionId,
          ordinal: ordinalBase + messages.length,
          role: 'agent',
          content: contentJson,
          timestamp,
          has_thinking: 0,
          has_tool_use: 0,
          content_length: contentJson.length,
        });
      }
      continue;
    }

    const role = line.payload.role;
    const contentBlocks = line.payload.content;
    const toolName = line.payload.name;
    const toolInput = parseToolInput(line.payload);
    const callId = toolCallId(line.payload);

    if (isToolResult(line.payload) && callId) {
      const text = toolOutputText(line.payload['output']);
      const spawned = spawnedAgent(text);
      if (spawned) subagentLinks.push({ tool_use_id: callId, ...spawned });
      const receipt: ContentBlock = {
        type: 'tool_result',
        tool_use_id: callId,
        content: captureToolOutput ? text.slice(0, TOOL_OUTPUT_PREVIEW_CHARS) : '',
        ...(timestamp ? { timestamp } : {}),
        output_bytes: Buffer.byteLength(text, 'utf8'),
        ...(failedReads.has(callId) ? { is_error: true } : { outcome: 'unrecorded' }),
      };
      const index = chunkCalls.get(callId);
      if (index !== undefined) {
        const message = messages[index];
        const withReceipt = [...(JSON.parse(message.content) as ContentBlock[]), receipt];
        message.content = JSON.stringify(withReceipt);
        message.content_length = message.content.length;
        chunkCalls.delete(callId);
      } else if (openCalls.has(callId)) {
        receipts.push({ ordinal: openCalls.get(callId)!, block: receipt });
      }
      openCalls.delete(callId);
      continue;
    }

    if (toolName && !role) {
      const inputJson = toolInput != null ? JSON.stringify(toolInput) : null;
      const callType = line.payload.type;
      if (callType === 'function_call' || callType === 'custom_tool_call' || callType === undefined) {
        const command = inputJson?.includes('SKILL.md') ? extractCodexCommandFromInputJson(inputJson) : undefined;
        const reads = command ? extractCodexSkillReads(toolName, command) : [];
        const result = callId ? toolResults.get(callId) : undefined;
        if (reads.length && callId && result && isFailedCodexToolResult(result, reads[0]!.wrapped)) {
          failedReads.add(callId);
        } else if (reads.length) {
          // WHY: A later failure can invalidate a provisional read already published by this parse.
          if (callId && !result) resumable = false;
          if (reads.length > SOURCE_ORDINAL_WIDTH) contextEvidence.state.diagnostics.add('context_history_limit');
          const projectIdentity = projectIdentityFromCwd(latestCwd) ?? undefined;
          for (const [readIndex, read] of reads.slice(0, SOURCE_ORDINAL_WIDTH).entries()) {
            const commandFingerprint = fingerprintCodexCommand(read.command);
            for (const skillName of read.skillNames) {
              contextEvidence.emit({
                ordinal: contextOrdinal + readIndex,
                kind: 'consultation',
                source: 'codex_response_item',
                timestamp,
                skillName,
                commandFingerprint,
                projectIdentity,
                metadata: { ...(callId ? { call_id: callId } : {}), read_index: readIndex },
              });
            }
          }
        }
      }

      const blocks: ContentBlock[] = [{
        type: 'tool_use',
        ...(callId ? { id: callId } : {}),
        name: toolName,
        input: toolInput,
      }];

      toolCalls.push({
        session_id: sessionId,
        tool_name: toolName,
        category: categorizeCodexToolName(toolName),
        tool_use_id: callId ?? null,
        input_json: inputJson,
        subagent_session_id: null,
        message_ordinal: ordinalBase + messages.length,
      });
      if (callId) {
        chunkCalls.set(callId, messages.length);
        openCalls.set(callId, ordinalBase + messages.length);
      }

      const contentJson = JSON.stringify(blocks);
      lastReasoningText = null;
      messages.push({
        session_id: sessionId,
        ordinal: ordinalBase + messages.length,
        role: 'assistant',
        content: contentJson,
        timestamp,
        has_thinking: 0,
        has_tool_use: 1,
        content_length: contentJson.length,
      });
      continue;
    }

    if (!role || !Array.isArray(contentBlocks)) continue;

    const blocks: ContentBlock[] = [];
    for (const block of contentBlocks) {
      const text = withQuotedCiphertextMarked(extractTextBlock(block));
      if (text) {
        blocks.push({ type: 'text', text });
      }
    }

    if (blocks.length === 0) continue;

    const contentJson = JSON.stringify(blocks);
    lastReasoningText = null;

    if (role === 'user') {
      userMessageCount++;
      firstUserMessage ??= promptTitleFromTexts(blocks.flatMap(block => block.text ? [block.text] : []));
    }

    messages.push({
      session_id: sessionId,
      ordinal: ordinalBase + messages.length,
      role,
      content: contentJson,
      timestamp,
      has_thinking: 0,
      has_tool_use: 0,
      content_length: contentJson.length,
    });
  }

  const project = cwd ? projectNameFromCwd(cwd) : (filePath ? projectFromCodexPath(filePath) : null);
  contextEvidence.finish();
  const evidence = contextEvidence.state;
  const catalogSources = [...evidence.catalogSources.values()].map(({ state }) => state);
  const catalogReason = catalogSources.find(source => source.status === 'unknown')?.reason ?? 'presentation_signal_absent';
  const coverageReason = malformedRecords > 0 ? 'malformed_source_record'
    : evidence.diagnostics.has('context_history_limit') ? 'context_history_limit' : null;

  const parsed: ParsedSession = {
    messages,
    toolCalls,
    ...(receipts.length > 0 ? { receipts } : {}),
    ...(subagentLinks.length > 0 ? { subagentLinks } : {}),
    metadata: {
      session_id: sessionId,
      project,
      agent: 'codex',
      first_message: firstUserMessage,
      cwd,
      title,
      started_at: startedAt,
      ended_at: endedAt,
      message_count: ordinalBase + messages.length,
      user_message_count: userMessageCount,
      parent_session_id: parentSessionId,
      relationship_type: relationshipType,
      agent_handle: agentHandle,
      mode: codexInvocationMode(originator),
      context_used_tokens: contextUsedTokens,
      context_window_reported: contextWindowReported,
    },
    skillContext: {
      projectIdentity: projectIdentityFromCwd(latestCwd),
      observations: contextEvidence.observations.sort((left, right) => left.ordinal - right.ordinal),
      capabilities: {
        orderedConsultations: coverageReason
          ? { observable: false, reason: coverageReason } : { observable: true },
        compactionVisibility: coverageReason
          ? { observable: false, reason: coverageReason } : { observable: true },
        catalogPresentation: evidence.hasPresentation
          ? { observable: true } : { observable: false, reason: catalogReason },
        instructionLoads: evidence.hasInstructionObservation
          ? { observable: true }
          : evidence.instructionCoverage ?? { observable: false, reason: 'instruction_load_signal_absent' },
        diagnostics: [...new Set([...(coverageReason ? [coverageReason] : []), ...evidence.diagnostics])],
        codexEvidenceVersion: CODEX_CONTEXT_EVIDENCE_VERSION,
        codexCatalogSources: catalogSources,
      },
    },
  };
  return {
    parsed,
    state: {
      messageCount: ordinalBase + messages.length,
      sourceOrdinal,
      firstUserMessage,
      title,
      startedAt,
      endedAt,
      userMessageCount,
      cwd,
      latestCwd,
      originator,
      parentSessionId,
      relationshipType,
      agentHandle,
      harnessVersion,
      contextUsedTokens,
      contextWindowReported,
      malformedRecords,
      contextEvidence: evidence,
      openCalls: Object.fromEntries([...openCalls].slice(-OPEN_CALL_LIMIT)),
      lastReasoningText,
    },
    resumable: resumable && contextEvidence.resumable,
  };
}

function projectFromCodexPath(_filePath: string): string | null {
  return null;
}
