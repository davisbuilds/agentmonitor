import type { CodexRolloutEntry } from '../util/codex-rollout-history.js';
import {
  extractCanonicalCodexSessionId,
  isCodexUuid,
  normalizeCodexSessionId,
} from '../util/codex-session-id.js';
import { claudeInvocationMode, type InvocationMode } from '../util/invocation-mode.js';
import type { UsageSpeed } from '../pricing/index.js';
import { transcriptBaseName } from '../util/transcript-file.js';
import { projectNameFromCwd } from '../util/project-identity.js';

export interface CodexTokenUsageFields {
  input_tokens?: number;
  cached_input_tokens?: number;
  output_tokens?: number;
  reasoning_output_tokens?: number;
  total_tokens?: number;
}

export interface DecodedCodexTokenCount {
  total?: CodexTokenUsageFields;
  last?: CodexTokenUsageFields;
  modelContextWindow?: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

const USAGE_FIELDS = [
  'input_tokens',
  'cached_input_tokens',
  'output_tokens',
  'reasoning_output_tokens',
  'total_tokens',
] as const;

function decodeCodexTokenUsage(value: unknown): CodexTokenUsageFields | undefined {
  if (!isPlainRecord(value)) return undefined;
  const decoded: CodexTokenUsageFields = {};
  let hasField = false;
  for (const field of USAGE_FIELDS) {
    const raw = value[field];
    if (raw === undefined) continue;
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined;
    decoded[field] = raw;
    hasField = true;
  }
  return hasField ? decoded : undefined;
}

export function decodeCodexTokenCount(
  line: { type?: unknown; payload?: unknown } | null | undefined,
): DecodedCodexTokenCount | null {
  if (line?.type !== 'event_msg' || !isPlainRecord(line.payload) || line.payload['type'] !== 'token_count') {
    return null;
  }
  const info = isPlainRecord(line.payload['info']) ? line.payload['info'] : undefined;
  if (!info) return {};
  const total = decodeCodexTokenUsage(info['total_token_usage']);
  const last = decodeCodexTokenUsage(info['last_token_usage']);
  const modelContextWindow = finiteNumber(info['model_context_window']);
  return {
    ...(total !== undefined ? { total } : {}),
    ...(last !== undefined ? { last } : {}),
    ...(modelContextWindow !== undefined ? { modelContextWindow } : {}),
  };
}

export interface DecodedCodexThreadSpeed {
  threadId?: string;
  speed?: UsageSpeed;
}

// WHY: OpenAI renamed Priority processing to Fast mode, and rollouts still record the older name.
const CODEX_FAST_TIERS = new Set<unknown>(['priority', 'fast']);

export function decodeCodexThreadSpeed(
  line: { type?: unknown; payload?: unknown } | null | undefined,
): DecodedCodexThreadSpeed | null {
  if (line?.type !== 'event_msg' || !isPlainRecord(line.payload) || line.payload['type'] !== 'thread_settings_applied') {
    return null;
  }
  const settings = line.payload['thread_settings'];
  const threadId = line.payload['thread_id'];
  return {
    ...(typeof threadId === 'string' ? { threadId } : {}),
    ...(isPlainRecord(settings) && CODEX_FAST_TIERS.has(settings['service_tier']) ? { speed: 'fast' as const } : {}),
  };
}

export function isCodexPaginatedFamily(
  entry: CodexRolloutEntry | undefined,
  members: readonly CodexRolloutEntry[],
): boolean {
  if (!entry) return false;
  return members.length > 1
    || members.some(candidate => Boolean(candidate.historyBase || candidate.historyError))
    || (isCodexUuid(entry.rolloutId) && entry.rolloutId !== entry.sessionId);
}

export interface ClaudeChildAgentIdentity {
  handle: string;
  transcriptName: string;
}

export function decodeClaudeChildAgent(
  sessionIdOrBasename: string,
  lineAgentId?: unknown,
): ClaudeChildAgentIdentity | null {
  if (!sessionIdOrBasename.startsWith('agent-')) return null;
  const fileHandle = sessionIdOrBasename.slice('agent-'.length).trim();
  if (!fileHandle) return null;
  const explicitHandle = typeof lineAgentId === 'string' ? lineAgentId.trim() : '';
  return {
    handle: explicitHandle || fileHandle,
    transcriptName: sessionIdOrBasename,
  };
}

export function decodeCodexSessionId(
  filePath: string,
  metaSessionId?: unknown,
): string {
  const raw = typeof metaSessionId === 'string' ? metaSessionId.trim() : '';
  if (raw) return normalizeCodexSessionId(raw);
  return extractCanonicalCodexSessionId(transcriptBaseName(filePath));
}

function claudeProjectFromPath(filePath: string): string | null {
  const parts = filePath.split('/');
  const projectsIdx = parts.indexOf('projects');
  if (projectsIdx >= 0 && projectsIdx + 1 < parts.length) {
    const encodedDir = parts[projectsIdx + 1];
    // WHY: A hyphen in a Claude project directory can represent a separator or a literal part of a
    // name.
    const match = encodedDir.match(/^-(?:Users|home)-[^-]+-(.+)$/);
    if (match) {
      const remainder = match[1];
      const knownDirs = ['Dev', 'Documents', 'Projects', 'repos', 'code', 'src', 'work', 'projects', 'workspace', 'git'];
      for (const dir of knownDirs) {
        const dirIdx = remainder.indexOf(dir + '-');
        if (dirIdx >= 0) {
          return remainder.slice(dirIdx + dir.length + 1);
        }
      }
      return remainder;
    }
  }
  return null;
}

export function resolveClaudeProject(
  cwd: string | null | undefined,
  filePath?: string,
): string | null {
  const trimmed = typeof cwd === 'string' ? cwd.trim() : '';
  if (trimmed) return projectNameFromCwd(trimmed);
  return filePath ? claudeProjectFromPath(filePath) : null;
}

export interface ClaudeModeState {
  entrypoint?: string;
  promptSource?: string;
}

export function observeClaudeModeLine(
  state: ClaudeModeState,
  line: { entrypoint?: unknown; promptSource?: unknown } | null | undefined,
): void {
  if (!line) return;
  if (state.entrypoint === undefined && typeof line.entrypoint === 'string') {
    state.entrypoint = line.entrypoint;
  }
  if (state.promptSource === undefined && typeof line.promptSource === 'string') {
    state.promptSource = line.promptSource;
  }
}

export function resolveClaudeMode(state: ClaudeModeState): InvocationMode | undefined {
  return claudeInvocationMode(state.entrypoint, state.promptSource);
}

export function decodeClaudeSessionMode(
  lines: ReadonlyArray<{ entrypoint?: unknown; promptSource?: unknown } | null | undefined>,
): InvocationMode | undefined {
  const state: ClaudeModeState = {};
  for (const line of lines) observeClaudeModeLine(state, line);
  return resolveClaudeMode(state);
}
