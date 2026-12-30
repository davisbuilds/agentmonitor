import type Database from 'better-sqlite3';
import { stripInlineImages } from '../util/inline-images.js';
import { config } from '../config.js';
import { userMessageCountFor } from '../db/user-messages.js';
import type { IntegrationMode } from '../contracts/integration-modes.js';
import { resolveContextWindow } from '../pricing/context-windows.js';
import {
  projectIdentityFromCwd,
  type ParsedSkillContext,
  type SessionContextObservation,
} from '../skills/context-observations.js';
import { extractExplicitSkillName } from '../skills/invocation-detection.js';
import { promptTitleFromTexts } from './session-title.js';
import { isSentByUser, takesUserMessages } from './user-message.js';
import {
  decodeClaudeChildAgent,
  observeClaudeModeLine,
  resolveClaudeMode,
  resolveClaudeProject,
  type ClaudeModeState,
} from './shared-decoders.js';
import { claudeSpawnedAgentId, SUBAGENT_SPAWN_TOOLS } from './subagent-spawn-tools.js';

const CATEGORY_MAP: Record<string, string> = {
  Read: 'Read',
  NotebookRead: 'Read',
  Write: 'Write',
  NotebookEdit: 'Write',
  Edit: 'Edit',
  MultiEdit: 'Edit',
  Grep: 'Search',
  Glob: 'Search',
  WebSearch: 'Search',
  WebFetch: 'Search',
  Bash: 'Bash',
  Agent: 'Agent',
  ToolSearch: 'Agent',
  Skill: 'Agent',
  AskUserQuestion: 'Other',
};

export function categorizeToolName(toolName: string): string {
  return CATEGORY_MAP[toolName] ?? 'Other';
}

export interface ContentBlock {
  type: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  input?: unknown;
  content?: string;
  is_error?: boolean;
  tool_use_id?: string;
  /** When a tool result arrived, if the producer records it apart from its message. */
  timestamp?: string;
  /** Size of the tool's whole output, recorded even when no preview of it is kept. */
  output_bytes?: number;
  /** `unrecorded`: the producer states no success or failure for this result. */
  outcome?: 'unrecorded';
  /** An inter-agent message's sender and recipient, as agent paths. */
  author?: string;
  recipient?: string;
  /** An inter-agent message's type, such as `message`, `final_answer` or `new_task`. */
  message_type?: string;
  /** The harness encrypted this content, so no text of it is kept. */
  encrypted?: boolean;
  /** The transcript records that nobody sent this user-role content: the harness or another agent added it. */
  injected?: boolean;
}

/**
 * A tool result for a call stored by an earlier, continued parse. It is
 * attached to that call's message in place, so no message ordinal moves.
 */
export interface ParsedToolReceipt {
  ordinal: number;
  block: ContentBlock;
}

interface ClaudeCodeLine {
  type?: string;
  parentUuid?: string | null;
  sessionId?: string;
  agentId?: string;
  aiTitle?: string;
  customTitle?: string;
  isSidechain?: boolean;
  isMeta?: boolean;
  isCompactSummary?: boolean;
  origin?: { kind?: unknown } | null;
  cwd?: string;
  timestamp?: string;
  toolUseResult?: unknown;
  attachment?: { type?: unknown; prompt?: unknown; origin?: { kind?: unknown } | null } | null;
  message?: {
    role?: string;
    content?: unknown;
    model?: string;
    usage?: {
      input_tokens?: number;
      cache_read_input_tokens?: number;
      cache_creation_input_tokens?: number;
      output_tokens?: number;
    };
  };
  data?: Record<string, unknown>;
  subtype?: string;
  entrypoint?: string;
  promptSource?: string;
}

export interface ParsedMessage {
  session_id: string;
  ordinal: number;
  role: string;
  /** JSON-encoded array of content blocks. */
  content: string;
  timestamp: string | null;
  has_thinking: number;
  has_tool_use: number;
  content_length: number;
}

export interface ParsedToolCall {
  session_id: string;
  tool_name: string;
  category: string;
  tool_use_id: string | null;
  input_json: string | null;
  subagent_session_id: string | null;
  subagent_handle?: string | null;
  message_ordinal: number;
}

export interface ParsedSessionMetadata {
  session_id: string;
  project: string | null;
  agent: string;
  first_message: string | null;
  /** Local-only starting directory used for project attribution. */
  cwd?: string | null;
  title?: string | null;
  started_at: string | null;
  ended_at: string | null;
  message_count: number;
  user_message_count: number;
  parent_session_id: string | null;
  relationship_type: string | null;
  agent_handle?: string | null;
  /** Undefined when the producer emits no invocation-mode signal. */
  mode?: 'interactive' | 'headless';
  /** Latest prompt occupancy, including cache reads and cache creation. */
  context_used_tokens?: number;
  model?: string;
  /** Producer-reported context-window size when available. */
  context_window_reported?: number;
  integration_mode?: IntegrationMode;
  fidelity?: 'summary' | 'full';
  /** Producer-reported run state when the harness tracks live execution status. */
  run_state?: {
    status: string | null;
    not_fully_idle: boolean | null;
    killed: boolean | null;
  };
}

export interface ParsedSession {
  messages: ParsedMessage[];
  toolCalls: ParsedToolCall[];
  metadata: ParsedSessionMetadata;
  skillContext?: ParsedSkillContext;
  /** Results for calls stored before this continued parse (Codex only). */
  receipts?: ParsedToolReceipt[];
  /** Subagents named by tool results, applied to their calls after the calls are stored. */
  subagentLinks?: ParsedSubagentLink[];
}

/**
 * A tool result naming the subagent its call started: the handle the parent
 * uses for it and, when the result says, the child's session id.
 */
export interface ParsedSubagentLink {
  tool_use_id: string;
  subagent_handle: string | null;
  subagent_session_id?: string | null;
}

function cleanPreviewText(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;]*m/g, '').replace(/\s+/g, ' ').trim();
}

function isRecordedAsInjected(line: ClaudeCodeLine): boolean {
  const sender = line.origin?.kind;
  return line.isMeta === true || line.isCompactSummary === true || line.isSidechain === true
    || (typeof sender === 'string' && sender !== 'human');
}

/**
 * The message a line stores. Claude Code records one typed while it was working
 * as an attachment rather than a user line, after the tool result it was
 * delivered with, so its timestamp can be earlier than the line before it.
 */
function storedMessage(line: ClaudeCodeLine): ClaudeCodeLine['message'] {
  if (line.type === 'user' || line.type === 'assistant') return line.message;
  const { attachment } = line;
  if (attachment?.type !== 'queued_command' || attachment.origin?.kind !== 'human') return undefined;
  return { role: 'user', content: attachment.prompt };
}

function previewTextFromBlocks(blocks: ContentBlock[], isMeta: boolean): string | null {
  if (isMeta) return null;
  return promptTitleFromTexts(blocks.flatMap(block => (
    block.type === 'text' && typeof block.text === 'string' ? [block.text] : []
  )));
}


function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

const CLAUDE_SPAWN_TOOLS = new Set(['Agent', 'Task']);

function extractSubagentSessionId(input: unknown): string | null {
  const visited = new Set<unknown>();
  const queue: unknown[] = [input];

  while (queue.length > 0) {
    const current = queue.shift();
    if (current == null) continue;
    if (typeof current !== 'object') continue;
    if (visited.has(current)) continue;
    visited.add(current);

    if (Array.isArray(current)) {
      queue.push(...current);
      continue;
    }

    const record = asRecord(current);
    if (!record) continue;
    for (const [key, value] of Object.entries(record)) {
      if ((key === 'session_id' || key === 'sessionId' || key === 'subagent_id')
        && typeof value === 'string'
        && /^agent-[A-Za-z0-9._-]+$/.test(value.trim())) {
        return value.trim();
      }
      queue.push(value);
    }
  }

  return null;
}

function extractSubagentRoleTitle(inputJson: string | null): string | null {
  if (!inputJson) return null;
  try {
    const parsed = JSON.parse(inputJson) as unknown;
    const record = asRecord(parsed);
    if (!record) return null;
    const raw = record['Role'] ?? record['role'];
    if (typeof raw !== 'string') return null;
    const cleaned = raw.replace(/\s+/g, ' ').trim().slice(0, 200);
    return cleaned || null;
  } catch {
    return null;
  }
}

function linkParsedSessionRelationships(
  db: Database.Database,
  sessionId: string,
  subagentSessionIds: string[],
): void {
  if (subagentSessionIds.length > 0) {
    const selectRoleInput = db.prepare(`
      SELECT input_json
      FROM tool_calls
      WHERE session_id = ? AND subagent_session_id = ?
      ORDER BY id DESC
      LIMIT 1
    `);
    const updateChild = db.prepare(`
      UPDATE browsing_sessions
      SET parent_session_id = ?,
          relationship_type = 'subagent',
          user_message_count = 0,
          title = COALESCE(NULLIF(title, ''), ?)
      WHERE id = ? AND (parent_session_id IS NULL OR parent_session_id = ?)
    `);

    for (const childId of subagentSessionIds) {
      if (childId === sessionId) continue;
      const callRow = selectRoleInput.get(sessionId, childId) as { input_json: string | null } | undefined;
      const roleTitle = extractSubagentRoleTitle(callRow?.input_json ?? null);
      updateChild.run(sessionId, roleTitle, childId, sessionId);
    }
  }

  const parent = db.prepare(`
    SELECT session_id, input_json
    FROM tool_calls
    WHERE subagent_session_id = ? AND session_id != ?
    ORDER BY id DESC
    LIMIT 1
  `).get(sessionId, sessionId) as { session_id: string; input_json: string | null } | undefined;

  if (parent) {
    const roleTitle = extractSubagentRoleTitle(parent.input_json);
    db.prepare(`
      UPDATE browsing_sessions
      SET parent_session_id = ?,
          relationship_type = 'subagent',
          user_message_count = 0,
          title = COALESCE(NULLIF(title, ''), ?)
      WHERE id = ? AND (parent_session_id IS NULL OR parent_session_id = ?)
    `).run(parent.session_id, roleTitle, sessionId, parent.session_id);
  }
}


interface MovingPin {
  id: number;
  ordinal: number;
  role: string;
  content: string;
  timestamp: string | null;
}

/**
 * Pins name a message by its ordinal. When a re-sync rewrites the tail of a
 * transcript, a turn inserted ahead of a pinned message shifts it, so each pin
 * in the rewritten range follows its message: the same role, content and
 * timestamp, or the only message with that role and timestamp. A pin whose
 * message is gone stays at its ordinal unless a moved pin now holds it.
 */
function repointPins(db: Database.Database, sessionId: string, keep: number, pins: MovingPin[]): void {
  if (pins.length === 0) return;
  const rewritten = db.prepare('SELECT id, ordinal, role, content, timestamp FROM messages WHERE session_id = ? AND ordinal >= ? ORDER BY ordinal')
    .all(sessionId, keep) as Array<{ id: number; ordinal: number; role: string; content: string; timestamp: string | null }>;
  const taken = new Set<number>();
  const targets = new Map<number, { id: number; ordinal: number }>();
  for (const pin of pins) {
    const exact = rewritten.find(row => !taken.has(row.id)
      && row.role === pin.role && row.content === pin.content && row.timestamp === pin.timestamp);
    const sameTurn = rewritten.filter(row => !taken.has(row.id) && row.role === pin.role && row.timestamp === pin.timestamp);
    const target = exact ?? (sameTurn.length === 1 ? sameTurn[0] : undefined);
    if (!target) continue;
    taken.add(target.id);
    targets.set(pin.id, target);
  }
  const park = db.prepare('UPDATE pinned_messages SET message_ordinal = ? WHERE id = ?');
  for (const pin of pins) park.run(-pin.id, pin.id);
  const place = db.prepare('UPDATE pinned_messages SET message_ordinal = ?, message_id = ? WHERE id = ?');
  for (const [pinId, target] of targets) place.run(target.ordinal, target.id, pinId);
  const restore = db.prepare('UPDATE OR IGNORE pinned_messages SET message_ordinal = ? WHERE id = ?');
  const drop = db.prepare('DELETE FROM pinned_messages WHERE id = ? AND message_ordinal < 0');
  for (const pin of pins) {
    if (targets.has(pin.id)) continue;
    restore.run(pin.ordinal, pin.id);
    drop.run(pin.id);
  }
}

/**
 * Connect spawn calls and the subagent sessions they started. A call names the
 * child by the handle its parent uses for it (Claude's agent id, Codex's agent
 * path, Antigravity's conversation id); the child records the same handle. A
 * call links to the child of the same parent with the same handle, whichever
 * of the two sessions is synced first.
 */
function linkSubagentHandles(
  db: Database.Database,
  sessionId: string,
  links: ParsedSubagentLink[],
): void {
  const applyLink = db.prepare(`
    UPDATE tool_calls
    SET subagent_handle = COALESCE(@handle, subagent_handle),
        subagent_session_id = COALESCE(@child, subagent_session_id)
    WHERE session_id = @session AND tool_use_id = @call
  `);
  for (const link of links) {
    applyLink.run({ session: sessionId, call: link.tool_use_id, handle: link.subagent_handle, child: link.subagent_session_id ?? null });
  }

  db.prepare(`
    UPDATE tool_calls
    SET subagent_session_id = (
      SELECT child.id FROM browsing_sessions child
      WHERE child.parent_session_id = tool_calls.session_id AND child.agent_handle = tool_calls.subagent_handle
      ORDER BY child.started_at, child.id LIMIT 1
    )
    WHERE session_id = ? AND subagent_handle IS NOT NULL AND subagent_session_id IS NULL
  `).run(sessionId);

  db.prepare(`
    UPDATE browsing_sessions
    SET agent_handle = (
      SELECT subagent_handle FROM tool_calls
      WHERE subagent_session_id = browsing_sessions.id AND subagent_handle IS NOT NULL
      ORDER BY id LIMIT 1
    )
    WHERE id = ? AND agent_handle IS NULL
  `).run(sessionId);

  const self = db.prepare('SELECT parent_session_id, agent_handle FROM browsing_sessions WHERE id = ?')
    .get(sessionId) as { parent_session_id: string | null; agent_handle: string | null } | undefined;
  if (self?.parent_session_id && self.agent_handle) {
    db.prepare(`
      UPDATE tool_calls SET subagent_session_id = ?
      WHERE session_id = ? AND subagent_handle = ? AND subagent_session_id IS NULL
    `).run(sessionId, self.parent_session_id, self.agent_handle);
  }

  db.prepare(`
    UPDATE browsing_sessions
    SET agent_handle = (
      SELECT tc.subagent_handle FROM tool_calls tc
      WHERE tc.session_id = ? AND tc.subagent_session_id = browsing_sessions.id AND tc.subagent_handle IS NOT NULL
      ORDER BY tc.id LIMIT 1
    )
    WHERE agent_handle IS NULL AND id IN (
      SELECT subagent_session_id FROM tool_calls WHERE session_id = ? AND subagent_handle IS NOT NULL
    )
  `).run(sessionId, sessionId);
}


/**
 * Everything a parse carries from one line to the next, so a later parse can
 * continue after the last line this one read. Plain data: it holds no rows.
 */
export interface ClaudeParseState {
  messageCount: number;
  firstUserMessage: string | null;
  title: string | null;
  customTitle?: string;
  parentSessionId: string | null;
  explicitAgentHandle?: string;
  startedAt: string | null;
  endedAt: string | null;
  userMessageCount: number;
  sawSidechain: boolean;
  entrypoint?: string;
  promptSource?: string;
  contextUsedTokens?: number;
  latestModel?: string;
  sidechainContextUsedTokens?: number;
  sidechainLatestModel?: string;
  latestCwd: string | null;
  firstCwd: string | null;
  rawOrdinal: number;
  malformedRecords: number;
}

/**
 * A parse of some of a transcript's lines. Continued from a state, `parsed`
 * holds only the rows those lines add, numbered after the earlier ones, while
 * its metadata and capabilities describe the whole transcript so far.
 * `resumable` is false when a later line could change what was already parsed.
 */
export interface ParsedChunk<State> {
  parsed: ParsedSession;
  state: State;
  resumable: boolean;
}

export function parseSessionMessages(
  jsonlContent: string,
  sessionId: string,
  filePath?: string,
): ParsedSession {
  return parseSessionChunk(jsonlContent, sessionId, filePath).parsed;
}

export function parseSessionChunk(
  jsonlContent: string,
  sessionId: string,
  filePath?: string,
  state?: ClaudeParseState,
): ParsedChunk<ClaudeParseState> {
  const messages: ParsedMessage[] = [];
  const toolCalls: ParsedToolCall[] = [];
  const subagentLinks: ParsedSubagentLink[] = [];
  const ordinalBase = state?.messageCount ?? 0;
  let firstUserMessage: string | null = state?.firstUserMessage ?? null;
  let title: string | null = state?.title ?? null;
  let customTitle: string | undefined = state?.customTitle;
  let startedAt: string | null = state?.startedAt ?? null;
  let endedAt: string | null = state?.endedAt ?? null;
  let userMessageCount = state?.userMessageCount ?? 0;
  // WHY: Subagent files report their parent's session ID; a different ID on one line is insufficient
  // to identify a child.
  const isSubagentFile = decodeClaudeChildAgent(sessionId) !== null;
  let parentSessionId: string | null = state?.parentSessionId ?? null;
  let explicitAgentHandle: string | undefined = state?.explicitAgentHandle;
  let relationshipType: string | null = null;
  let sawSidechain = state?.sawSidechain ?? false;
  const modeState: ClaudeModeState = {
    entrypoint: state?.entrypoint,
    promptSource: state?.promptSource,
  };
  let contextUsedTokens: number | undefined = state?.contextUsedTokens;
  let latestModel: string | undefined = state?.latestModel;
  // WHY: Child-agent transcripts can consist entirely of sidechain turns, while a mixed file also
  // contains the main thread.
  let sidechainContextUsedTokens: number | undefined = state?.sidechainContextUsedTokens;
  let sidechainLatestModel: string | undefined = state?.sidechainLatestModel;
  let latestCwd: string | null = state?.latestCwd ?? null;
  let firstCwd: string | null = state?.firstCwd ?? null;
  let rawOrdinal = state?.rawOrdinal ?? 0;
  let malformedRecords = state?.malformedRecords ?? 0;
  const contextObservations: SessionContextObservation[] = [];

  const lines = jsonlContent.split('\n');

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    let line: ClaudeCodeLine;
    try {
      line = JSON.parse(trimmed) as ClaudeCodeLine;
    } catch {
      malformedRecords++;
      rawOrdinal++;
      continue;
    }
    const recordOrdinal = rawOrdinal++;

    const lineType = line.type;
    if (typeof line.cwd === 'string' && line.cwd.trim()) {
      latestCwd = line.cwd;
      firstCwd ??= line.cwd;
    }
    const projectIdentity = projectIdentityFromCwd(latestCwd);

    if (lineType === 'system' && line.subtype === 'compact_boundary') {
      contextObservations.push({
        ordinal: recordOrdinal,
        kind: 'compaction',
        source: 'claude_jsonl',
        timestamp: line.timestamp ?? null,
        projectIdentity: projectIdentity ?? undefined,
      });
    }

    if (!lineType) {
      continue;
    }

    if (isSubagentFile && parentSessionId === null
      && typeof line.sessionId === 'string' && line.sessionId && line.sessionId !== sessionId) {
      parentSessionId = line.sessionId;
    }
    if (isSubagentFile && explicitAgentHandle === undefined && typeof line.agentId === 'string' && line.agentId.trim()) {
      explicitAgentHandle = line.agentId.trim();
    }

    if (lineType === 'ai-title') {
      const aiTitle = typeof line.aiTitle === 'string' ? cleanPreviewText(line.aiTitle) : '';
      if (aiTitle) title = aiTitle.slice(0, 200);
      continue;
    }

    if (lineType === 'custom-title') {
      // WHY: A user's explicit rename takes precedence over an automatically generated title.
      const renamed = typeof line.customTitle === 'string' ? cleanPreviewText(line.customTitle) : '';
      if (renamed) customTitle = renamed.slice(0, 200);
      continue;
    }

    if (line.isSidechain) {
      sawSidechain = true;
    }

    observeClaudeModeLine(modeState, line);

    const msg = storedMessage(line);
    if (!msg || !msg.role) continue;

    const rawContent = msg.content;
    if (rawContent == null) continue;

    let blocks: ContentBlock[];
    if (typeof rawContent === 'string') {
      blocks = [{ type: 'text', text: rawContent }];
    } else if (Array.isArray(rawContent)) {
      blocks = rawContent as ContentBlock[];
    } else {
      continue;
    }

    const normalizedBlocks: ContentBlock[] = [];
    let hasThinking = false;
    let hasToolUse = false;

    for (const block of blocks) {
      if (!block || typeof block !== 'object' || !block.type) continue;

      switch (block.type) {
        case 'text':
          normalizedBlocks.push({ type: 'text', text: block.text ?? '' });
          break;
        case 'thinking':
          normalizedBlocks.push({ type: 'thinking', text: block.thinking ?? '' });
          hasThinking = true;
          break;
        case 'tool_use':
          normalizedBlocks.push({
            type: 'tool_use',
            id: block.id,
            name: block.name,
            input: block.input,
          });
          hasToolUse = true;

          if (block.name) {
            if (block.name === 'Skill') {
              const skillName = extractExplicitSkillName(
                block.input != null ? JSON.stringify(block.input) : null,
              );
              if (skillName) {
                contextObservations.push({
                  ordinal: recordOrdinal,
                  kind: 'consultation',
                  source: 'claude_skill_tool',
                  timestamp: line.timestamp ?? null,
                  skillName,
                  projectIdentity: projectIdentity ?? undefined,
                  metadata: { toolUseId: block.id ?? null },
                });
              }
            }
            toolCalls.push({
              session_id: sessionId,
              tool_name: block.name,
              category: categorizeToolName(block.name),
              tool_use_id: block.id ?? null,
              input_json: block.input != null ? stripInlineImages(JSON.stringify(block.input)) : null,
              subagent_session_id: CLAUDE_SPAWN_TOOLS.has(block.name) ? extractSubagentSessionId(block.input) : null,
              message_ordinal: ordinalBase + messages.length,
            });
          }
          break;
        case 'tool_result':
          normalizedBlocks.push({
            type: 'tool_result',
            tool_use_id: block.tool_use_id,
            content: block.content,
            is_error: block.is_error,
          });
          break;
        default:
          // WHY: A newer producer can introduce a content-block type before the browser knows how to
          // render it.
          normalizedBlocks.push(block);
          break;
      }
    }

    for (const block of normalizedBlocks) {
      if (block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue;
      const spawnedAgentId = claudeSpawnedAgentId(line.toolUseResult, block.content);
      if (spawnedAgentId) {
        subagentLinks.push({ tool_use_id: block.tool_use_id, subagent_handle: spawnedAgentId, subagent_session_id: `agent-${spawnedAgentId}` });
      }
    }

    if (msg.role === 'user' && isRecordedAsInjected(line)) {
      for (const block of normalizedBlocks) {
        if (block.type !== 'tool_result') block.injected = true;
      }
    }

    const contentJson = stripInlineImages(JSON.stringify(normalizedBlocks));
    const timestamp = line.timestamp ?? null;

    if (timestamp) {
      if (!startedAt || timestamp < startedAt) startedAt = timestamp;
      if (!endedAt || timestamp > endedAt) endedAt = timestamp;
    }

    // WHY: Claude returns tool results in user-role messages; those must not become the user's first
    // prompt.
    if (msg.role === 'user') {
      if (isSentByUser(normalizedBlocks)) userMessageCount++;
      if (firstUserMessage === null) {
        firstUserMessage = previewTextFromBlocks(normalizedBlocks, line.isMeta === true);
      }
    }

    if (msg.role === 'assistant' && msg.usage) {
      const u = msg.usage;
      const used =
        (u.input_tokens ?? 0) +
        (u.cache_read_input_tokens ?? 0) +
        (u.cache_creation_input_tokens ?? 0);
      const model = typeof msg.model === 'string' ? msg.model : undefined;
      if (line.isSidechain) {
        sidechainContextUsedTokens = used;
        if (model) sidechainLatestModel = model;
      } else {
        contextUsedTokens = used;
        if (model) latestModel = model;
      }
    }

    messages.push({
      session_id: sessionId,
      ordinal: ordinalBase + messages.length,
      role: msg.role,
      content: contentJson,
      timestamp,
      has_thinking: hasThinking ? 1 : 0,
      has_tool_use: hasToolUse ? 1 : 0,
      content_length: contentJson.length,
    });
  }

  // WHY: The recorded cwd distinguishes hyphens inside a directory name from path separators in its
  // encoded name.
  const project = resolveClaudeProject(firstCwd, filePath);
  const childAgent = decodeClaudeChildAgent(sessionId, explicitAgentHandle);
  if (childAgent) {
    relationshipType = 'subagent';
  } else if (sawSidechain) {
    relationshipType = 'sidechain';
  }

  const parsed: ParsedSession = {
    messages,
    toolCalls,
    ...(subagentLinks.length > 0 ? { subagentLinks } : {}),
    metadata: {
      session_id: sessionId,
      project,
      agent: 'claude',
      first_message: firstUserMessage,
      cwd: firstCwd,
      title: customTitle ?? title,
      started_at: startedAt,
      ended_at: endedAt,
      message_count: ordinalBase + messages.length,
      user_message_count: takesUserMessages(relationshipType) ? userMessageCount : 0,
      parent_session_id: parentSessionId,
      relationship_type: relationshipType,
      agent_handle: childAgent?.handle ?? null,
      mode: resolveClaudeMode(modeState),
      context_used_tokens: contextUsedTokens ?? sidechainContextUsedTokens,
      model: latestModel ?? sidechainLatestModel,
    },
    skillContext: {
      projectIdentity: projectIdentityFromCwd(latestCwd),
      observations: contextObservations,
      capabilities: {
        orderedConsultations: malformedRecords === 0
          ? { observable: true }
          : { observable: false, reason: 'malformed_source_record' },
        compactionVisibility: malformedRecords === 0
          ? { observable: true }
          : { observable: false, reason: 'malformed_source_record' },
        catalogPresentation: {
          observable: false,
          reason: 'harness_signal_unavailable',
        },
        instructionLoads: {
          observable: false,
          reason: 'instruction_load_signal_absent',
        },
        diagnostics: malformedRecords > 0 ? ['malformed_source_record'] : [],
      },
    },
  };
  return {
    parsed,
    state: {
      messageCount: ordinalBase + messages.length,
      firstUserMessage,
      title,
      customTitle,
      parentSessionId,
      explicitAgentHandle,
      startedAt,
      endedAt,
      userMessageCount,
      sawSidechain,
      entrypoint: modeState.entrypoint,
      promptSource: modeState.promptSource,
      contextUsedTokens,
      latestModel,
      sidechainContextUsedTokens,
      sidechainLatestModel,
      latestCwd,
      firstCwd,
      rawOrdinal,
      malformedRecords,
    },
    resumable: true,
  };
}

interface StoredMessageRow {
  id: number;
  ordinal: number;
  role: string;
  content: string;
  timestamp: string | null;
  has_thinking: number;
  has_tool_use: number;
  content_length: number;
}

interface StoredToolCallRow {
  ordinal: number | null;
  tool_name: string;
  category: string | null;
  tool_use_id: string | null;
  input_json: string | null;
}

function sameMessage(stored: StoredMessageRow, parsed: ParsedMessage): boolean {
  return stored.role === parsed.role
    && stored.content === parsed.content
    && stored.timestamp === parsed.timestamp
    && stored.has_thinking === parsed.has_thinking
    && stored.has_tool_use === parsed.has_tool_use
    && stored.content_length === parsed.content_length;
}

function sameToolCall(stored: StoredToolCallRow, parsed: ParsedToolCall): boolean {
  return stored.ordinal === parsed.message_ordinal
    && stored.tool_name === parsed.tool_name
    && stored.category === parsed.category
    && stored.tool_use_id === parsed.tool_use_id
    && stored.input_json === parsed.input_json;
}

/**
 * How many leading messages the stored projection already holds exactly as
 * parsed. A transcript usually grows by appending, so a re-sync that rewrote
 * every row spent most of its time deleting and re-indexing unchanged history.
 * Comparing rows rather than trusting the file to be append-only also covers a
 * rewritten or truncated source: rows are kept only up to the first difference.
 */
function storedPrefixLength(
  db: Database.Database,
  sessionId: string,
  messages: ParsedMessage[],
  toolCalls: ParsedToolCall[],
): { keep: number; storedIds: number[] } {
  const stored = db.prepare(`
    SELECT id, ordinal, role, content, timestamp, has_thinking, has_tool_use, content_length
    FROM messages WHERE session_id = ? ORDER BY ordinal, id
  `).all(sessionId) as StoredMessageRow[];
  // WHY: Trimming by ordinal requires exactly one row per position and no gaps.
  if (stored.some((row, index) => row.ordinal !== index)) return { keep: 0, storedIds: [] };

  let keep = 0;
  const limit = Math.min(stored.length, messages.length);
  while (keep < limit && sameMessage(stored[keep], messages[keep])) keep++;
  if (keep === 0) return { keep: 0, storedIds: [] };

  const storedTools = db.prepare(`
    SELECT m.ordinal, tc.tool_name, tc.category, tc.tool_use_id, tc.input_json
    FROM tool_calls tc
    LEFT JOIN messages m ON m.id = tc.message_id AND m.session_id = tc.session_id
    WHERE tc.session_id = ?
    ORDER BY tc.id
  `).all(sessionId) as StoredToolCallRow[];
  const keptStored = storedTools.filter(row => row.ordinal !== null && row.ordinal < keep);
  const keptParsed = toolCalls.filter(tc => tc.message_ordinal < keep);
  const length = Math.max(keptStored.length, keptParsed.length);
  for (let index = 0; index < length; index++) {
    const storedTool = keptStored[index];
    const parsedTool = keptParsed[index];
    if (storedTool && parsedTool && sameToolCall(storedTool, parsedTool)) continue;
    keep = Math.min(
      keep,
      storedTool?.ordinal ?? keep,
      parsedTool?.message_ordinal ?? keep,
    );
    break;
  }

  return { keep, storedIds: stored.slice(0, keep).map(row => row.id) };
}

export interface InsertParsedSessionResult {
  messagesKept: number;
  messagesWritten: number;
}

export interface InsertParsedSessionOptions {
  /**
   * The parse continued from a state whose rows are already stored: `parsed`
   * holds only the rows from this message ordinal on, and its observations are
   * only the new ones. Stored rows are kept without being compared.
   */
  appendFrom?: number;
  forceResetLive?: boolean;
}

export function insertParsedSession(
  db: Database.Database,
  parsed: ParsedSession,
  filePath: string,
  fileSize: number,
  fileHash: string,
  options: InsertParsedSessionOptions = {},
): InsertParsedSessionResult {
  const txn = db.transaction((): InsertParsedSessionResult => {
    const { metadata, messages, toolCalls } = parsed;
    const skillContext = parsed.skillContext;
    const appending = !options.forceResetLive && options.appendFrom !== undefined;
    const { keep, storedIds } = options.forceResetLive
      ? { keep: 0, storedIds: [] }
      : appending
        ? { keep: options.appendFrom!, storedIds: [] }
        : storedPrefixLength(db, metadata.session_id, messages, toolCalls);

    if (!appending) {
      db.prepare(`
        DELETE FROM session_catalog_observation_entries
        WHERE observation_id IN (
          SELECT id FROM session_context_observations WHERE session_id = ?
        )
      `).run(metadata.session_id);
      db.prepare('DELETE FROM session_context_observations WHERE session_id = ?').run(metadata.session_id);
    }
    db.prepare(`
      DELETE FROM tool_calls
      WHERE session_id = ?
        AND message_id NOT IN (SELECT id FROM messages WHERE session_id = ? AND ordinal < ?)
    `).run(metadata.session_id, metadata.session_id, keep);
    const movingPins = db.prepare(`
      SELECT p.id, p.message_ordinal AS ordinal, m.role, m.content, m.timestamp
      FROM pinned_messages p JOIN messages m ON m.session_id = p.session_id AND m.ordinal = p.message_ordinal
      WHERE p.session_id = ? AND p.message_ordinal >= ?
    `).all(metadata.session_id, keep) as MovingPin[];
    db.prepare('DELETE FROM messages WHERE session_id = ? AND ordinal >= ?').run(metadata.session_id, keep);

    const usedTokens = metadata.context_used_tokens ?? null;
    const contextWindow = usedTokens != null
      ? resolveContextWindow({
          agent: metadata.agent,
          model: metadata.model,
          reportedWindow: metadata.context_window_reported,
          observedTokens: usedTokens,
          codexDefaultWindow: config.contextWindow.codexDefault,
        })
      : null;
    const contextWindowSource = contextWindow != null
      ? (metadata.context_window_reported != null ? 'reported' : 'inferred')
      : null;

    const preserveExisting = `(browsing_sessions.file_path IS NULL OR browsing_sessions.file_path != excluded.file_path OR excluded.agent = 'antigravity')`;
    const preserveOrReplace = (column: string) =>
      `CASE WHEN ${preserveExisting} THEN COALESCE(excluded.${column}, browsing_sessions.${column}) ELSE excluded.${column} END`;

    db.prepare(`
      INSERT INTO browsing_sessions (
        id, project, agent, first_message, title, cwd, started_at, ended_at, message_count,
        user_message_count, parent_session_id, relationship_type, file_path,
        file_size, file_hash, context_used_tokens, context_window_tokens, context_window_source,
        project_identity, skill_context_capabilities_json, agent_handle
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        project = ${preserveOrReplace('project')},
        agent = COALESCE(excluded.agent, browsing_sessions.agent),
        first_message = CASE
          WHEN excluded.agent = 'antigravity' AND excluded.title IS NULL AND browsing_sessions.title IS NOT NULL
            THEN COALESCE(browsing_sessions.first_message, browsing_sessions.title)
          WHEN ${preserveExisting} THEN COALESCE(excluded.first_message, browsing_sessions.first_message)
          ELSE excluded.first_message
        END,
        title = ${preserveOrReplace('title')},
        cwd = ${preserveOrReplace('cwd')},
        started_at = ${preserveOrReplace('started_at')},
        ended_at = ${preserveOrReplace('ended_at')},
        message_count = excluded.message_count,
        user_message_count = ${userMessageCountFor(preserveOrReplace('relationship_type'), 'excluded.user_message_count')},
        parent_session_id = ${preserveOrReplace('parent_session_id')},
        relationship_type = ${preserveOrReplace('relationship_type')},
        file_path = excluded.file_path,
        file_size = excluded.file_size,
        file_hash = excluded.file_hash,
        context_used_tokens = ${preserveOrReplace('context_used_tokens')},
        context_window_tokens = ${preserveOrReplace('context_window_tokens')},
        context_window_source = ${preserveOrReplace('context_window_source')},
        project_identity = ${preserveOrReplace('project_identity')},
        skill_context_capabilities_json = ${preserveOrReplace('skill_context_capabilities_json')},
        agent_handle = COALESCE(excluded.agent_handle, browsing_sessions.agent_handle)
    `).run(
      metadata.session_id,
      metadata.project,
      metadata.agent,
      metadata.first_message,
      metadata.title ?? null,
      metadata.cwd ?? null,
      metadata.started_at,
      metadata.ended_at,
      metadata.message_count,
      metadata.user_message_count,
      metadata.parent_session_id,
      metadata.relationship_type,
      filePath,
      fileSize,
      fileHash,
      usedTokens,
      contextWindow,
      contextWindowSource,
      skillContext?.projectIdentity ?? null,
      skillContext ? JSON.stringify(skillContext.capabilities) : null,
      metadata.agent_handle ?? null,
    );

    const insertMsg = db.prepare(`
      INSERT INTO messages (session_id, ordinal, role, content, timestamp, has_thinking, has_tool_use, content_length)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const messageIds = new Map<number, number>(storedIds.map((id, ordinal) => [ordinal, id]));
    for (const msg of messages) {
      if (msg.ordinal < keep) continue;
      const result = insertMsg.run(
        msg.session_id,
        msg.ordinal,
        msg.role,
        msg.content,
        msg.timestamp,
        msg.has_thinking,
        msg.has_tool_use,
        msg.content_length,
      );
      messageIds.set(msg.ordinal, Number(result.lastInsertRowid));
    }

    repointPins(db, metadata.session_id, keep, movingPins);

    const storedMessage = db.prepare('SELECT id, content FROM messages WHERE session_id = ? AND ordinal = ?');
    const updateContent = db.prepare('UPDATE messages SET content = ?, content_length = ? WHERE id = ?');
    for (const receipt of parsed.receipts ?? []) {
      const row = storedMessage.get(metadata.session_id, receipt.ordinal) as { id: number; content: string } | undefined;
      if (!row) continue;
      let blocks: ContentBlock[];
      try {
        blocks = JSON.parse(row.content) as ContentBlock[];
      } catch {
        continue;
      }
      const content = JSON.stringify([...blocks, receipt.block]);
      updateContent.run(content, content.length, row.id);
    }

    const insertTc = db.prepare(`
      INSERT INTO tool_calls (message_id, session_id, tool_name, category, tool_use_id, input_json, subagent_session_id, subagent_handle)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const subagentSessionIds = new Set<string>();
    for (const tc of toolCalls) {
      const messageId = messageIds.get(tc.message_ordinal);
      if (messageId != null) {
        if (tc.subagent_session_id) subagentSessionIds.add(tc.subagent_session_id);
        if (tc.message_ordinal < keep) continue;
        insertTc.run(
          messageId,
          tc.session_id,
          tc.tool_name,
          tc.category,
          tc.tool_use_id,
          tc.input_json,
          tc.subagent_session_id,
          tc.subagent_handle ?? null,
        );
      }
    }

    const insertObservation = db.prepare(`
      INSERT INTO session_context_observations (
        session_id, ordinal, kind, source, observed_at, skill_name,
        command_fingerprint, project_identity, reason, metadata_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertCatalogEntry = db.prepare(`
      INSERT INTO session_catalog_observation_entries (
        observation_id, ordinal, skill_name, description,
        description_fingerprint, source_location, scope
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    for (const observation of skillContext?.observations ?? []) {
      const result = insertObservation.run(
        metadata.session_id,
        observation.ordinal,
        observation.kind,
        observation.source,
        observation.timestamp,
        observation.skillName ?? null,
        observation.commandFingerprint ?? null,
        observation.projectIdentity ?? null,
        observation.reason ?? null,
        JSON.stringify(observation.metadata ?? {}),
      );
      const observationId = Number(result.lastInsertRowid);
      for (const [entryOrdinal, entry] of (observation.catalogEntries ?? []).entries()) {
        insertCatalogEntry.run(
          observationId,
          entryOrdinal,
          entry.name,
          entry.description,
          entry.descriptionFingerprint,
          entry.sourceLocation,
          entry.scope,
        );
      }
    }

    const callTool = db.prepare('SELECT tool_name FROM tool_calls WHERE session_id = ? AND tool_use_id = ?').pluck();
    const spawnLinks = (parsed.subagentLinks ?? []).filter(link => (
      SUBAGENT_SPAWN_TOOLS.includes(callTool.get(metadata.session_id, link.tool_use_id) as string)
    ));
    for (const link of spawnLinks) {
      if (link.subagent_session_id) subagentSessionIds.add(link.subagent_session_id);
    }
    linkParsedSessionRelationships(db, metadata.session_id, [...subagentSessionIds]);
    if (!appending) {
      db.prepare('UPDATE tool_calls SET subagent_session_id = NULL, subagent_handle = NULL WHERE session_id = ?').run(metadata.session_id);
    }
    linkSubagentHandles(db, metadata.session_id, [
      ...toolCalls.flatMap(tc => tc.tool_use_id && (tc.subagent_session_id || tc.subagent_handle)
        ? [{ tool_use_id: tc.tool_use_id, subagent_handle: tc.subagent_handle ?? null, subagent_session_id: tc.subagent_session_id }]
        : []),
      ...spawnLinks,
    ]);
    return { messagesKept: keep, messagesWritten: metadata.message_count - keep };
  });

  return txn();
}
