import { isCodexUuid } from '../util/codex-session-id.js';

/** Tools whose calls start a subagent, across Claude Code, Codex and Antigravity. */
export const SUBAGENT_SPAWN_TOOLS: readonly string[] = ['Agent', 'Task', 'spawn_agent', 'invoke_subagent', 'swarm'];

const CLAUDE_AGENT_ID = /^[A-Za-z0-9._-]+$/;
const CLAUDE_AGENT_ID_TRAILER = /^agentId: ([A-Za-z0-9._-]+)/gm;

// WHY: A subagent's own transcript omits `toolUseResult`, so its spawn results name the child only
// in the `agentId: <id>` trailer Claude Code appends to the result's last text block.
export function claudeSpawnedAgentId(toolUseResult: unknown, resultContent: unknown): string | null {
  const recorded = typeof toolUseResult === 'object' && toolUseResult !== null && !Array.isArray(toolUseResult)
    ? (toolUseResult as Record<string, unknown>)['agentId']
    : undefined;
  if (typeof recorded === 'string' && CLAUDE_AGENT_ID.test(recorded)) return recorded;
  const texts = typeof resultContent === 'string'
    ? [resultContent]
    : Array.isArray(resultContent)
      ? resultContent.flatMap(block => (
        typeof block === 'object' && block !== null && block.type === 'text' && typeof block.text === 'string' ? [block.text as string] : []
      ))
      : [];
  const last = texts.at(-1);
  if (last === undefined) return null;
  return [...last.matchAll(CLAUDE_AGENT_ID_TRAILER)].at(-1)?.[1] ?? null;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/**
 * The subagent a spawn_agent output reports: its agent path (`task_name`), or,
 * from Codex versions before agent paths, its thread id (`agent_id`).
 */
export function codexSpawnedAgent(output: string): { subagent_handle: string | null; subagent_session_id?: string } | null {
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
export function codexToolOutputText(output: unknown): string {
  if (typeof output === 'string') return output;
  if (!Array.isArray(output)) return '';
  return output
    .map(part => {
      const block = asRecord(part);
      return typeof block?.['text'] === 'string' ? block['text'] : '';
    })
    .join('');
}
