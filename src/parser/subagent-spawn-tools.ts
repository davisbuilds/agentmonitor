/** Tools whose calls start a subagent, across Claude Code, Codex and Antigravity. */
export const SUBAGENT_SPAWN_TOOLS: readonly string[] = ['Agent', 'Task', 'spawn_agent', 'invoke_subagent'];

const CLAUDE_AGENT_ID = /^[A-Za-z0-9._-]+$/;
const CLAUDE_AGENT_ID_TRAILER = /^agentId: ([A-Za-z0-9._-]+)/gm;

/**
 * The agent id a Claude spawn result names. The record's `toolUseResult.agentId`
 * wins; a subagent's own transcript omits `toolUseResult`, so the fallback is the
 * `agentId: <id>` line Claude Code appends to the result's last text block.
 */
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
