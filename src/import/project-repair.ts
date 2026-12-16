import fs from 'node:fs';
import path from 'node:path';
import { readTranscriptFile } from '../util/transcript-file.js';
import { decodeCodexSessionId } from '../parser/shared-decoders.js';

import type { Database } from 'better-sqlite3';

import { maintainSessionTraceSummary } from '../trace-quality/summary.js';
import { discoverDbFilesRecursive } from '../util/file-discovery.js';
import { normalizeExcludePatterns, shouldExcludePath } from '../util/path-excludes.js';
import { projectNameFromCwd } from '../util/project-identity.js';
import { discoverAntigravityDbFiles, resolveAntigravityRootDirs } from './antigravity/roots.js';
import {
  findAntigravitySummaryDbPath,
  readAntigravityConversationSummaries,
  type AntigravitySummaryMetadata,
} from './antigravity/summary.js';
import { discoverClaudeCodeLogs } from './claude-code.js';
import { discoverCodexLogs } from './codex.js';

export interface ProjectRepairOptions {
  claudeDir?: string;
  codexDir?: string;
  antigravityDir?: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  apply: boolean;
  excludePatterns?: string[];
}

export type ProjectRepairReport = {
  apply: boolean;
  transcripts_scanned: number;
  sessions_changed: number;
  rows: { events: number; sessions: number; browsing_sessions: number };
  /** `to` is null where the session is scratch work, which names no project. */
  renames: Array<{ from: string | null; to: string | null; sessions: number }>;
};

type RowCounts = ProjectRepairReport['rows'];

function emptyRowCounts(): RowCounts {
  return { events: 0, sessions: 0, browsing_sessions: 0 };
}

function addRowCounts(total: RowCounts, counts: RowCounts): void {
  total.events += counts.events;
  total.sessions += counts.sessions;
  total.browsing_sessions += counts.browsing_sessions;
}

/** What one transcript says about the projects its stored rows should carry. */
interface TranscriptProjects {
  /** Ids its events and Monitor session rows are stored under. */
  eventSessionIds: string[];
  /** Ids its session-browser rows are stored under. */
  browserIds: string[];
  /** Each cwd's old name (its basename, as import and hooks stored it) to its canonical name, or null for scratch work. */
  renames: Map<string, string | null>;
  /** The name the session browser now derives from the transcript's cwd; null for scratch work. */
  browserProject: string | null;
}

const CWD_FIELD = /"cwd"\s*:\s*("(?:[^"\\]|\\.)*")/g;
const SESSION_ID_FIELD = /"sessionId"\s*:\s*"([^"\\]+)"/g;

function cwdRenames(cwds: Iterable<string>): Map<string, string | null> {
  const renames = new Map<string, string | null>();
  for (const cwd of cwds) {
    const before = path.basename(cwd.trim());
    const after = projectNameFromCwd(cwd);
    if (before && before !== after) renames.set(before, after);
  }
  return renames;
}

function readClaudeTranscript(filePath: string): TranscriptProjects | null {
  const content = fs.readFileSync(filePath, 'utf8');
  const cwds = new Set<string>();
  let firstCwd: string | null = null;
  for (const match of content.matchAll(CWD_FIELD)) {
    let cwd: unknown;
    try {
      cwd = JSON.parse(match[1]);
    } catch {
      continue;
    }
    if (typeof cwd !== 'string' || !cwd.trim()) continue;
    firstCwd ??= cwd;
    cwds.add(cwd);
  }
  if (!firstCwd) return null;
  const fileId = path.basename(filePath, '.jsonl');
  const eventSessionIds = new Set([fileId, ...[...content.matchAll(SESSION_ID_FIELD)].map(match => match[1])]);
  return {
    eventSessionIds: [...eventSessionIds],
    browserIds: [fileId],
    renames: cwdRenames(cwds),
    browserProject: projectNameFromCwd(firstCwd),
  };
}

function readCodexRollout(filePath: string): TranscriptProjects | null {
  const content = readTranscriptFile(filePath).toString('utf8');
  for (const line of content.split('\n', 20)) {
    let record: { type?: string; payload?: { id?: unknown; cwd?: unknown } };
    try {
      record = JSON.parse(line) as typeof record;
    } catch {
      continue;
    }
    if (record.type !== 'session_meta') continue;
    const cwd = record.payload?.cwd;
    if (typeof cwd !== 'string' || !cwd.trim()) return null;
    const uuid = decodeCodexSessionId(filePath, record.payload?.id);
    return {
      eventSessionIds: [uuid],
      browserIds: [uuid],
      renames: cwdRenames([cwd]),
      browserProject: projectNameFromCwd(cwd),
    };
  }
  return null;
}

function prepareSessionProjectRename(
  db: Database,
  table: 'events' | 'sessions',
  apply: boolean,
): (id: string, from: string, to: string | null) => number {
  const idColumn = table === 'events' ? 'session_id' : 'id';
  const where = `${idColumn} = ? AND project = ?`;
  if (apply) {
    const update = db.prepare(`UPDATE ${table} SET project = ? WHERE ${where}`);
    return (id, from, to) => update.run(to, id, from).changes;
  }
  const countRows = db.prepare<[string, string], number>(`SELECT COUNT(*) FROM ${table} WHERE ${where}`).pluck();
  const deltasBySession = new Map<string, Map<string, number>>();
  return (id, from, to) => {
    const deltas = deltasBySession.get(id) ?? new Map<string, number>();
    const fromDelta = deltas.get(from) ?? 0;
    const count = (countRows.get(id, from) ?? 0) + fromDelta;
    if (count === 0) return 0;
    deltas.set(from, fromDelta - count);
    if (to !== null) deltas.set(to, (deltas.get(to) ?? 0) + count);
    deltasBySession.set(id, deltas);
    return count;
  };
}

interface AntigravityCandidate {
  sessionId: string;
  summaryCwd: string | null;
}

function discoverAntigravityCandidates(options: ProjectRepairOptions): AntigravityCandidate[] {
  const antigravityRoots = resolveAntigravityRootDirs(options.antigravityDir, {
    env: options.env,
    cwd: options.cwd,
  });
  const excludePatterns = normalizeExcludePatterns(options.excludePatterns);
  const dbFiles = discoverAntigravityDbFiles(antigravityRoots, { excludePatterns: options.excludePatterns });

  const summariesByDbPath = new Map<string, Map<string, AntigravitySummaryMetadata>>();
  const loadSummaries = (summaryDbPath: string): Map<string, AntigravitySummaryMetadata> => {
    const resolved = path.resolve(summaryDbPath);
    const cached = summariesByDbPath.get(resolved);
    if (cached) return cached;
    const loaded = readAntigravityConversationSummaries(resolved);
    summariesByDbPath.set(resolved, loaded);
    return loaded;
  };

  const cwdBySessionId = new Map<string, string | null>();
  const dbBackedSessionIds = new Set<string>();
  for (const filePath of dbFiles) {
    const sessionId = path.basename(filePath, '.db');
    if (!sessionId) continue;
    dbBackedSessionIds.add(sessionId);
    const summaryDbPath = findAntigravitySummaryDbPath(filePath);
    const summary = summaryDbPath ? loadSummaries(summaryDbPath).get(sessionId) : undefined;
    cwdBySessionId.set(sessionId, summary?.cwd ?? null);
  }

  for (const rootDir of antigravityRoots) {
    const summaryDbPath = path.join(rootDir, 'conversation_summaries.db');
    if (shouldExcludePath(rootDir, summaryDbPath, excludePatterns)) continue;
    const conversationsDir = path.join(rootDir, 'conversations');
    const excludedSessionIds = new Set<string>();
    if (excludePatterns.length > 0) {
      for (const dbFile of discoverDbFilesRecursive(conversationsDir)) {
        if (shouldExcludePath(conversationsDir, dbFile, excludePatterns)) {
          const excludedId = path.basename(dbFile, '.db');
          if (excludedId) excludedSessionIds.add(excludedId);
        }
      }
    }
    const summaries = loadSummaries(summaryDbPath);
    for (const [sessionId, summary] of summaries) {
      if (dbBackedSessionIds.has(sessionId) || excludedSessionIds.has(sessionId)) continue;
      if (
        excludePatterns.length > 0
        && shouldExcludePath(conversationsDir, path.join(conversationsDir, `${sessionId}.db`), excludePatterns)
      ) {
        continue;
      }
      const existing = cwdBySessionId.get(sessionId);
      if (existing === undefined) {
        cwdBySessionId.set(sessionId, summary.cwd);
      } else if (existing === null && summary.cwd !== null) {
        cwdBySessionId.set(sessionId, summary.cwd);
      }
    }
  }

  return [...cwdBySessionId.entries()].map(([sessionId, summaryCwd]) => ({ sessionId, summaryCwd }));
}

export function repairProjectNames(db: Database, options: ProjectRepairOptions): ProjectRepairReport {
  const transcripts: TranscriptProjects[] = [];
  let scanned = 0;
  const sources: Array<[string[], (file: string) => TranscriptProjects | null]> = [
    [discoverClaudeCodeLogs(options.claudeDir, { excludePatterns: options.excludePatterns }), readClaudeTranscript],
    [discoverCodexLogs(options.codexDir, { excludePatterns: options.excludePatterns }), readCodexRollout],
  ];
  for (const [files, read] of sources) {
    for (const file of files) {
      scanned += 1;
      const projects = read(file);
      if (projects) transcripts.push(projects);
    }
  }
  const antigravityCandidates = discoverAntigravityCandidates(options);
  scanned += antigravityCandidates.length;

  const rows = emptyRowCounts();
  const renameCounts = new Map<string, { from: string | null; to: string | null; sessions: number }>();
  let sessionsChanged = 0;

  const renameEvents = prepareSessionProjectRename(db, 'events', options.apply);
  const renameSession = prepareSessionProjectRename(db, 'sessions', options.apply);
  const readBrowser = db.prepare<[string], { project: string | null }>('SELECT project FROM browsing_sessions WHERE id = ?');
  const renameBrowser = options.apply ? db.prepare('UPDATE browsing_sessions SET project = ? WHERE id = ?') : undefined;
  const readAntigravityBrowser = db.prepare<[string], { project: string | null; cwd: string | null }>(
    "SELECT project, cwd FROM browsing_sessions WHERE id = ? AND agent = 'antigravity'",
  );
  const listAntigravityEventProjects = db.prepare<[string, string | null], { project: string | null; count: number }>(
    "SELECT project, COUNT(*) AS count FROM events WHERE session_id = ? AND agent_type = 'antigravity' AND project IS NOT ? GROUP BY project",
  );
  const listAntigravitySessionProjects = db.prepare<[string, string | null], { project: string | null; count: number }>(
    "SELECT project, COUNT(*) AS count FROM sessions WHERE id = ? AND agent_type = 'antigravity' AND project IS NOT ? GROUP BY project",
  );
  const updateAntigravityEvents = options.apply
    ? db.prepare("UPDATE events SET project = ? WHERE session_id = ? AND agent_type = 'antigravity' AND project IS NOT ?")
    : undefined;
  const updateAntigravitySessions = options.apply
    ? db.prepare("UPDATE sessions SET project = ? WHERE id = ? AND agent_type = 'antigravity' AND project IS NOT ?")
    : undefined;
  const updateAntigravityBrowser = options.apply
    ? db.prepare("UPDATE browsing_sessions SET project = ? WHERE id = ? AND agent = 'antigravity'")
    : undefined;
  const hasSummary = options.apply ? db.prepare('SELECT 1 FROM session_trace_summary WHERE session_id = ?') : undefined;
  const projectedBrowser = new Map<string, string | null>();

  const run = db.transaction(() => {
    for (const transcript of transcripts) {
      const renamed = new Map<string, { from: string | null; to: string | null }>();
      for (const [from, to] of transcript.renames) {
        for (const id of transcript.eventSessionIds) {
          const events = renameEvents(id, from, to);
          const sessions = renameSession(id, from, to);
          rows.events += events;
          rows.sessions += sessions;
          if (events + sessions > 0) renamed.set(JSON.stringify([from, to]), { from, to });
        }
      }
      for (const id of transcript.browserIds) {
        const projected = projectedBrowser.get(id);
        const from = projected === undefined ? readBrowser.get(id)?.project : projected;
        const to = transcript.browserProject;
        if (from === undefined || from === to) continue;
        if (renameBrowser) {
          rows.browsing_sessions += renameBrowser.run(to, id).changes;
        } else {
          rows.browsing_sessions += 1;
          projectedBrowser.set(id, to);
        }
        renamed.set(JSON.stringify([from, to]), { from, to });
      }
      if (renamed.size === 0) continue;
      sessionsChanged += 1;
      for (const [key, rename] of renamed) {
        const entry = renameCounts.get(key) ?? { ...rename, sessions: 0 };
        entry.sessions += 1;
        renameCounts.set(key, entry);
      }
      if (hasSummary) {
        for (const id of new Set([...transcript.eventSessionIds, ...transcript.browserIds])) {
          if (hasSummary.get(id)) maintainSessionTraceSummary(id, db);
        }
      }
    }

    for (const candidate of antigravityCandidates) {
      const browserRow = readAntigravityBrowser.get(candidate.sessionId);
      const cwd = candidate.summaryCwd ?? browserRow?.cwd ?? null;
      if (!cwd || !cwd.trim()) continue;
      const to = projectNameFromCwd(cwd);
      const renamed = new Map<string, { from: string | null; to: string | null }>();

      const eventGroups = listAntigravityEventProjects.all(candidate.sessionId, to);
      if (eventGroups.length > 0) {
        let count = 0;
        for (const group of eventGroups) {
          count += group.count;
          renamed.set(JSON.stringify([group.project, to]), { from: group.project, to });
        }
        rows.events += updateAntigravityEvents
          ? updateAntigravityEvents.run(to, candidate.sessionId, to).changes
          : count;
      }

      const sessionGroups = listAntigravitySessionProjects.all(candidate.sessionId, to);
      if (sessionGroups.length > 0) {
        let count = 0;
        for (const group of sessionGroups) {
          count += group.count;
          renamed.set(JSON.stringify([group.project, to]), { from: group.project, to });
        }
        rows.sessions += updateAntigravitySessions
          ? updateAntigravitySessions.run(to, candidate.sessionId, to).changes
          : count;
      }

      if (browserRow !== undefined && browserRow.project !== to) {
        rows.browsing_sessions += updateAntigravityBrowser
          ? updateAntigravityBrowser.run(to, candidate.sessionId).changes
          : 1;
        renamed.set(JSON.stringify([browserRow.project, to]), { from: browserRow.project, to });
      }

      if (renamed.size === 0) continue;
      sessionsChanged += 1;
      for (const [key, rename] of renamed) {
        const entry = renameCounts.get(key) ?? { ...rename, sessions: 0 };
        entry.sessions += 1;
        renameCounts.set(key, entry);
      }
      if (hasSummary && hasSummary.get(candidate.sessionId)) {
        maintainSessionTraceSummary(candidate.sessionId, db);
      }
    }
  });
  // WHY: A deferred SQLite transaction that read before its lock upgrade can fail under a concurrent
  // writer.
  if (options.apply) run.immediate();
  else run.deferred();

  return {
    apply: options.apply,
    transcripts_scanned: scanned,
    sessions_changed: sessionsChanged,
    rows,
    renames: [...renameCounts.values()].sort((a, b) => b.sessions - a.sessions || (a.to ?? '').localeCompare(b.to ?? '')),
  };
}

type ProjectRename = (from: string, to: string | null) => { ids: string[]; rows: RowCounts } | null;

function prepareStoredProjectRename(db: Database): ProjectRename {
  const sessionIds = db.prepare<[string, string, string], { id: string }>(`SELECT session_id AS id FROM events WHERE project = ?
    UNION SELECT id FROM sessions WHERE project = ?
    UNION SELECT id FROM browsing_sessions WHERE project = ?`);
  const renameEvents = db.prepare('UPDATE events SET project = ? WHERE project = ?');
  const renameSessions = db.prepare('UPDATE sessions SET project = ? WHERE project = ?');
  const renameBrowser = db.prepare('UPDATE browsing_sessions SET project = ? WHERE project = ?');
  const hasSummary = db.prepare('SELECT 1 FROM session_trace_summary WHERE session_id = ?');
  return (from, to) => {
    const ids = sessionIds.all(from, from, from).map(row => row.id);
    if (ids.length === 0) return null;
    const rows = {
      events: renameEvents.run(to, from).changes,
      sessions: renameSessions.run(to, from).changes,
      browsing_sessions: renameBrowser.run(to, from).changes,
    };
    for (const id of ids) {
      if (hasSummary.get(id)) maintainSessionTraceSummary(id, db);
    }
    return { ids, rows };
  };
}

function prepareStoredProjectPreview(db: Database, sources: Set<string>): ProjectRename {
  const sessionCounts = db.prepare<[string, string, string], { id: string; table_name: keyof RowCounts; count: number }>(`
    SELECT session_id AS id, 'events' AS table_name, COUNT(*) AS count FROM events WHERE project = ? GROUP BY session_id
    UNION ALL SELECT id, 'sessions', COUNT(*) FROM sessions WHERE project = ? GROUP BY id
    UNION ALL SELECT id, 'browsing_sessions', COUNT(*) FROM browsing_sessions WHERE project = ? GROUP BY id
  `);
  const projects = new Map<string, Map<string, RowCounts>>();

  function getProject(project: string): Map<string, RowCounts> {
    const cached = projects.get(project);
    if (cached) return cached;
    const countsById = new Map<string, RowCounts>();
    for (const { id, table_name, count } of sessionCounts.iterate(project, project, project)) {
      const counts = countsById.get(id) ?? emptyRowCounts();
      counts[table_name] = count;
      countsById.set(id, counts);
    }
    projects.set(project, countsById);
    return countsById;
  }

  return (from, to) => {
    const source = getProject(from);
    if (source.size === 0) return null;
    const ids = [...source.keys()];
    const rows = emptyRowCounts();
    const target = to !== null && to !== from && sources.has(to) ? getProject(to) : undefined;
    for (const [id, counts] of source) {
      addRowCounts(rows, counts);
      if (target) {
        const targetCounts = target.get(id) ?? emptyRowCounts();
        addRowCounts(targetCounts, counts);
        target.set(id, targetCounts);
      }
    }
    if (from !== to) source.clear();
    return { ids, rows };
  };
}

/**
 * Rename stored project names by an explicit list, for sessions whose
 * transcripts are gone, so `repairProjectNames` has nothing to re-derive them
 * from. A null target clears the name, as for scratch work.
 */
export function renameStoredProjects(
  db: Database,
  options: { names: Array<[from: string, to: string | null]>; apply: boolean },
): ProjectRepairReport {
  const rows = emptyRowCounts();
  const renames: ProjectRepairReport['renames'] = [];
  const changed = new Set<string>();

  const rename = options.apply
    ? prepareStoredProjectRename(db)
    : prepareStoredProjectPreview(db, new Set(options.names.map(([from]) => from)));
  const run = db.transaction(() => {
    for (const [from, to] of options.names) {
      const result = rename(from, to);
      if (!result) continue;
      addRowCounts(rows, result.rows);
      for (const id of result.ids) changed.add(id);
      renames.push({ from, to, sessions: result.ids.length });
    }
  });
  if (options.apply) run.immediate();
  else run.deferred();

  return { apply: options.apply, transcripts_scanned: 0, sessions_changed: changed.size, rows, renames };
}
