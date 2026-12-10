import type { Database } from 'better-sqlite3';

import { claudeSpawnedAgentId } from '../parser/subagent-spawn-tools.js';

interface ClaudeSpawnResultLink {
  id: number;
  agentId: string;
}

function hasColumn(db: Database, table: string, column: string): boolean {
  return db.prepare('SELECT 1 FROM pragma_table_info(?) WHERE name = ?').get(table, column) !== undefined;
}

export function claudeSpawnResultNames(db: Database, sessionId: string, toolUseIds: ReadonlySet<string>): Map<string, string> {
  const named = new Map<string, string>();
  if (toolUseIds.size === 0) return named;
  const contents = db.prepare(`
    SELECT content FROM messages
    WHERE session_id = ? AND role = 'user' AND instr(content, '"tool_result"') > 0 AND instr(content, 'agentId: ') > 0
  `).pluck().all(sessionId) as string[];
  for (const content of contents) {
    let blocks: unknown;
    try { blocks = JSON.parse(content); } catch { continue; }
    if (!Array.isArray(blocks)) continue;
    for (const block of blocks) {
      if (block?.type !== 'tool_result' || typeof block.tool_use_id !== 'string' || !toolUseIds.has(block.tool_use_id)) continue;
      const agentId = claudeSpawnedAgentId(undefined, block.content);
      if (agentId) named.set(block.tool_use_id, agentId);
    }
  }
  return named;
}

function pendingClaudeSpawnResultLinks(db: Database): ClaudeSpawnResultLink[] {
  const unlinked = hasColumn(db, 'tool_calls', 'subagent_handle') ? 'AND tc.subagent_handle IS NULL' : '';
  const calls = db.prepare(`
    SELECT tc.id, tc.session_id, tc.tool_use_id FROM tool_calls tc
    JOIN browsing_sessions s ON s.id = tc.session_id AND s.agent = 'claude'
    WHERE tc.tool_name IN ('Agent', 'Task') AND tc.tool_use_id IS NOT NULL ${unlinked}
  `).all() as Array<{ id: number; session_id: string; tool_use_id: string }>;
  const bySession = new Map<string, Array<{ id: number; tool_use_id: string }>>();
  for (const call of calls) {
    const list = bySession.get(call.session_id) ?? [];
    list.push(call);
    bySession.set(call.session_id, list);
  }
  const links: ClaudeSpawnResultLink[] = [];
  for (const [sessionId, sessionCalls] of bySession) {
    const named = claudeSpawnResultNames(db, sessionId, new Set(sessionCalls.map(call => call.tool_use_id)));
    for (const call of sessionCalls) {
      const agentId = named.get(call.tool_use_id);
      if (agentId) links.push({ id: call.id, agentId });
    }
  }
  return links;
}

const UNHANDLED_CLAUDE_AGENT_SESSIONS = `
  agent = 'claude' AND agent_handle IS NULL AND substr(id, 1, 6) = 'agent-' AND length(id) > 6
`;

export function hasPendingClaudeSpawnRepair(db: Database): boolean {
  const tables = db.prepare("SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN ('browsing_sessions', 'tool_calls', 'messages')").pluck().get();
  if (tables !== 3) return false;
  if (hasColumn(db, 'browsing_sessions', 'agent_handle')) {
    if (db.prepare(`SELECT 1 FROM browsing_sessions WHERE ${UNHANDLED_CLAUDE_AGENT_SESSIONS} LIMIT 1`).get()) return true;
  } else if (db.prepare("SELECT 1 FROM browsing_sessions WHERE agent = 'claude' AND substr(id, 1, 6) = 'agent-' LIMIT 1").get()) {
    return true;
  }
  return pendingClaudeSpawnResultLinks(db).length > 0;
}

export function repairClaudeSpawnLinks(db: Database): void {
  const link = db.prepare('UPDATE tool_calls SET subagent_handle = ?, subagent_session_id = ? WHERE id = ?');
  for (const { id, agentId } of pendingClaudeSpawnResultLinks(db)) link.run(agentId, `agent-${agentId}`, id);
  db.prepare(`UPDATE browsing_sessions SET agent_handle = substr(id, 7) WHERE ${UNHANDLED_CLAUDE_AGENT_SESSIONS}`).run();
}
