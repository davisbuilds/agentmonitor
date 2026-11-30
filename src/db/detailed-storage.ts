import fs from 'node:fs';
import type Database from 'better-sqlite3';
import { DEFAULT_LIVE_BLOAT_CATEGORIES, LIVE_BLOAT_CATEGORIES, readLiveBloatInventory } from './prune-live-bloat.js';
import { readOtelMetadataScrubStats, type OtelMetadataScrubStats } from './scrub-otel-metadata.js';
import { readStorageReport, type StorageReport } from './storage.js';

const TOP_STORAGE_OBJECTS = 10;

interface StorageObject {
  name: string;
  type: 'table' | 'index';
  tbl_name: string;
  pages: number;
  bytes: number;
}

interface ReclaimableRows {
  rows: number;
  bytes_reclaimable: number;
}

export interface DetailedStorageReport extends StorageReport {
  table_pages: number;
  table_bytes: number;
  index_pages: number;
  index_bytes: number;
  top_tables: StorageObject[];
  top_indexes: StorageObject[];
  bloat: {
    dangling_codex_turns: ReclaimableRows;
    empty_turns: ReclaimableRows;
    orphaned_live: ReclaimableRows;
    codex_import_twins: ReclaimableRows;
    oversized_otel_tool_results: ReclaimableRows & Pick<OtelMetadataScrubStats, 'skipped'>;
  };
  next_commands: string[];
}

export function readDetailedStorageReport(db: Database.Database): DetailedStorageReport {
  return db.transaction(() => {
    const base = readStorageReport(db);
    const objects = {
      table: { pages: 0, bytes: 0, top: [] as StorageObject[] },
      index: { pages: 0, bytes: 0, top: [] as StorageObject[] },
    };
    const layout = db.prepare<[], StorageObject>(`
      SELECT d.name, COALESCE(s.type, 'table') AS type,
        COALESCE(s.tbl_name, d.name) AS tbl_name, COUNT(*) AS pages, SUM(d.pgsize) AS bytes
      FROM dbstat d LEFT JOIN sqlite_master s ON d.name = s.name
      WHERE s.type IN ('table', 'index') OR d.name = 'sqlite_schema'
      GROUP BY d.name
      ORDER BY bytes DESC, d.name
    `);
    for (const object of layout.iterate()) {
      const aggregate = objects[object.type];
      aggregate.pages += object.pages;
      aggregate.bytes += object.bytes;
      if (aggregate.top.length < TOP_STORAGE_OBJECTS) aggregate.top.push(object);
    }

    const { counts } = readLiveBloatInventory(db, fs.realpathSync.native(db.name), LIVE_BLOAT_CATEGORIES);
    const otel = readOtelMetadataScrubStats(db);
    const bloat = {
      dangling_codex_turns: counts['dangling-codex-turns']!,
      empty_turns: counts['empty-turns']!,
      orphaned_live: counts['orphaned-live']!,
      codex_import_twins: counts['codex-import-twins']!,
      oversized_otel_tool_results: {
        rows: otel.rows, bytes_reclaimable: otel.bytes_reclaimable, skipped: otel.skipped,
      },
    };
    const next_commands: string[] = [];
    if (DEFAULT_LIVE_BLOAT_CATEGORIES.some(category => counts[category]!.rows > 0)) {
      next_commands.push('amon database prune-live-bloat');
    }
    if (bloat.codex_import_twins.rows > 0) next_commands.push('amon database prune-live-bloat --category codex-import-twins');
    if (otel.rows > 0) next_commands.push('amon database scrub-otel-metadata');
    if (base.free_bytes > 0) next_commands.push('amon database compact --backup <path>');

    return {
      ...base,
      table_pages: objects.table.pages,
      table_bytes: objects.table.bytes,
      index_pages: objects.index.pages,
      index_bytes: objects.index.bytes,
      top_tables: objects.table.top,
      top_indexes: objects.index.top,
      bloat,
      next_commands,
    };
  })();
}
