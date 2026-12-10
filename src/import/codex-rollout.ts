import path from 'node:path';
import type { Database } from 'better-sqlite3';
import { getDb } from '../db/connection.js';
import { readTranscriptFile } from '../util/transcript-file.js';
import type { CodexRolloutInventory } from '../util/codex-rollout-history.js';
import type { ParsedImportEvent } from './claude-code.js';
import { hashContent as hashCodexContent } from './codex.js';
import { reconcileCodexImport, type CodexReconcileCounts } from './codex-reconcile.js';
import { parseCodexSessionRollouts } from './codex-session.js';
import { applySessionModes, diskStamp, setImportState } from './shared.js';

export const CODEX_LINEAGE_VERSION = 'lineage-v2:';

export interface CodexRolloutRead {
  /** The rollout's lines, decompressed when the file is compressed. */
  bytes: Buffer;
  hash: string;
  /** The file's mtime and size on disk from just before the read: what the unchanged check compares. */
  mtime: string;
  size: number;
}

export function readCodexRollout(filePath: string): CodexRolloutRead {
  const { mtime, size } = diskStamp(filePath);
  const bytes = readTranscriptFile(filePath);
  return { bytes, hash: hashCodexContent(bytes), mtime, size };
}

/**
 * Reconcile the session a rollout owns with one read of the file. When
 * applying, the file's import hash commits in the same transaction as the rows,
 * so it always describes the rows that are stored. Shared by the importer and
 * the usage repair, so the two cannot disagree about what a rollout means.
 */
export function reconcileCodexRollout(
  filePath: string,
  options: {
    apply: boolean;
    codexDir?: string;
    excludePatterns?: string[];
    inventory?: CodexRolloutInventory;
    previewDb?: Database;
    db?: Database;
    parserVersion?: number;
    readCache?: ReadonlyMap<string, CodexRolloutRead>;
  },
  read?: CodexRolloutRead,
): { events: ParsedImportEvent[]; counts: CodexReconcileCounts; malformedLines: number } {
  filePath = path.resolve(filePath);
  const normalizedCache = options.readCache
    ? new Map(Array.from(options.readCache, ([key, value]) => [path.resolve(key), value]))
    : undefined;
  const resolvedRead = read ?? normalizedCache?.get(filePath) ?? readCodexRollout(filePath);
  const parsed = parseCodexSessionRollouts(filePath, {
    ...options,
    read: resolvedRead,
    readCache: normalizedCache,
  });
  const { events } = parsed;
  // WHY: A partially written line makes the remainder of the file unreliable as evidence for
  // deletion.
  if (parsed.malformedLines > 0) {
    const sessionId = events.find(event => event.event_type === 'session_start')?.session_id ?? null;
    return {
      events,
      counts: { reconciled: false, session_id: sessionId, inserted: 0, updated: 0, deleted: 0, unchanged: 0 },
      malformedLines: parsed.malformedLines,
    };
  }
  const parserVersion = options.parserVersion ?? 1;
  // WHY: Recording the hash before a failed backfill would make later runs skip that repair.
  const counts = reconcileCodexImport(events, {
    apply: options.apply,
    previewDb: options.previewDb,
    db: options.db,
    onCommit: committed => {
      const commitDb = options.db ?? getDb();
      applySessionModes(events, commitDb);
      for (const [file, snapshot] of parsed.reads) {
        if (!parsed.ownedFiles.has(file)) continue;
        setImportState(
          file,
          parsed.paginated ? `${CODEX_LINEAGE_VERSION}${snapshot.hash}:${parsed.dependencyStamp}` : snapshot.hash,
          snapshot.size,
          snapshot.mtime,
          'codex',
          committed.inserted,
          commitDb,
          parserVersion,
        );
      }
    },
  });
  return { events, counts, malformedLines: parsed.malformedLines };
}
