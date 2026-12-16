import type Database from 'better-sqlite3';
import { CODEX_AUTO_REVIEW_MODEL } from '../parser/session-title.js';
import { hasReliableUsageTimestampCondition } from './usage-reconciliation.js';

export interface ModelUseBucket {
  agent_type: string;
  model: string;
  first_at: string;
}

export interface ModelUseRollupProgress {
  /** The highest event id the rollup now covers. */
  through: number;
  /** Whether the rollup covers every stored event. */
  done: boolean;
  /** Whether this call discarded the rollup to rebuild it. */
  reset: boolean;
}

/** The model Claude Code records on notices it writes itself, such as errors and rate limits. */
const CLAUDE_SYNTHETIC_MODEL = '<synthetic>';

const ROLLUP_NAME = 'model_use';
const TABLE = 'model_use_quarter_hours';
const STATE_TABLE = 'analytics_rollup_state';
const TRIGGERS = ['events_model_use_delete', 'events_model_use_update'] as const;
const DEFAULT_CHUNK = 50_000;

const sqlString = (value: string) => `'${value.replace(/'/g, "''")}'`;
const EXCLUDED_MODELS = ['', CODEX_AUTO_REVIEW_MODEL, CLAUDE_SYNTHETIC_MODEL].map(sqlString).join(', ');
const counts = (row: 'OLD' | 'NEW') =>
  `${row}.model IS NOT NULL AND ${row}.model NOT IN (${EXCLUDED_MODELS}) AND ${row}.source != 'benchmark' AND ${hasReliableUsageTimestampCondition(row)}`;

const USES = `
  SELECT agent_type, model, julianday(COALESCE(client_timestamp, created_at)) AS jd
  FROM events
  WHERE id > @after AND id <= @through
    AND model IS NOT NULL AND model NOT IN (${EXCLUDED_MODELS}) AND source != 'benchmark'
    AND ${hasReliableUsageTimestampCondition()}
`;
const BUCKET = 'CAST((jd - 2440587.5) * 86400000 + 0.5 AS INTEGER) / 900000';

/**
 * Bumping this text (with the filters it embeds) discards every stored rollup
 * at the next fold, so a changed definition never reads totals built by an
 * older one.
 */
const DEFINITION = `v2|${EXCLUDED_MODELS}|source != benchmark|${hasReliableUsageTimestampCondition()}|${BUCKET}`;

const LIVE_STATE = `(SELECT through_event_id FROM ${STATE_TABLE} WHERE name = '${ROLLUP_NAME}' AND dirty = 0)`;
// WHY: events ids are AUTOINCREMENT, so every insert lands above the folded range and is read as
// tail; only a delete or an edit of a folded row can change a stored minimum, and those mark the
// rollup dirty.
const TRIGGER_SQL: Record<(typeof TRIGGERS)[number], string> = {
  events_model_use_delete: `
    CREATE TRIGGER events_model_use_delete AFTER DELETE ON events
    WHEN ${counts('OLD')} AND OLD.id <= ${LIVE_STATE}
    BEGIN UPDATE ${STATE_TABLE} SET dirty = 1 WHERE name = '${ROLLUP_NAME}'; END`,
  events_model_use_update: `
    CREATE TRIGGER events_model_use_update
    AFTER UPDATE OF agent_type, model, source, client_timestamp, created_at ON events
    WHEN (OLD.agent_type IS NOT NEW.agent_type OR OLD.model IS NOT NEW.model OR OLD.source IS NOT NEW.source
        OR OLD.client_timestamp IS NOT NEW.client_timestamp OR OLD.created_at IS NOT NEW.created_at)
      AND ((${counts('OLD')}) OR (${counts('NEW')}))
      AND OLD.id <= ${LIVE_STATE}
    BEGIN UPDATE ${STATE_TABLE} SET dirty = 1 WHERE name = '${ROLLUP_NAME}'; END`,
};

interface RollupState {
  through_event_id: number;
  dirty: number;
  definition: string;
}

function readState(db: Database.Database): RollupState | null {
  const tables = db.prepare(`
    SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('${TABLE}', '${STATE_TABLE}')
  `).get() as { n: number };
  if (tables.n < 2) return null;
  return (db.prepare(`SELECT through_event_id, dirty, definition FROM ${STATE_TABLE} WHERE name = ?`)
    .get(ROLLUP_NAME) as RollupState | undefined) ?? null;
}

function triggersPresent(db: Database.Database): boolean {
  const found = db.prepare(`
    SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'events' AND name IN (${TRIGGERS.map(sqlString).join(', ')})
  `).get() as { n: number };
  return found.n === TRIGGERS.length;
}

function usable(db: Database.Database): RollupState | null {
  const state = readState(db);
  if (!state || state.dirty !== 0 || state.definition !== DEFINITION) return null;
  return triggersPresent(db) ? state : null;
}

function scanBuckets(db: Database.Database): ModelUseBucket[] {
  return db.prepare(`
    SELECT agent_type, model, strftime('%Y-%m-%dT%H:%M:%fZ', MIN(jd)) AS first_at
    FROM (${USES})
    WHERE jd IS NOT NULL
    GROUP BY agent_type, model, ${BUCKET}
  `).all({ after: -1, through: Number.MAX_SAFE_INTEGER }) as ModelUseBucket[];
}

/**
 * Each agent's first use of each model in every UTC quarter hour, from the
 * stored rollup plus the events stored after it, or by scanning every event
 * when the rollup is missing, stale or unguarded. Read-only, for the read
 * workers; the writer keeps the rollup current with advanceModelUseRollup.
 */
export function modelUseBuckets(db: Database.Database): ModelUseBucket[] {
  const state = usable(db);
  if (!state) return scanBuckets(db);
  return db.prepare(`
    SELECT agent_type, model, strftime('%Y-%m-%dT%H:%M:%fZ', MIN(jd)) AS first_at
    FROM (
      SELECT agent_type, model, bucket, first_jd AS jd FROM ${TABLE}
      UNION ALL
      SELECT agent_type, model, ${BUCKET} AS bucket, jd FROM (${USES}) WHERE jd IS NOT NULL
    )
    GROUP BY agent_type, model, bucket
  `).all({ after: state.through_event_id, through: Number.MAX_SAFE_INTEGER }) as ModelUseBucket[];
}

function ensureObjects(db: Database.Database): boolean {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${TABLE} (
      agent_type TEXT NOT NULL,
      model TEXT NOT NULL,
      bucket INTEGER NOT NULL,
      first_jd REAL NOT NULL,
      PRIMARY KEY (agent_type, model, bucket)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS ${STATE_TABLE} (
      name TEXT PRIMARY KEY,
      through_event_id INTEGER NOT NULL,
      dirty INTEGER NOT NULL,
      definition TEXT NOT NULL
    );
  `);
  const state = readState(db);
  const stale = !state || state.dirty !== 0 || state.definition !== DEFINITION || !triggersPresent(db);
  if (!stale) return false;
  for (const name of TRIGGERS) db.exec(`DROP TRIGGER IF EXISTS ${name}`);
  db.exec(`DELETE FROM ${TABLE}`);
  db.prepare(`
    INSERT INTO ${STATE_TABLE} (name, through_event_id, dirty, definition) VALUES (?, 0, 0, ?)
    ON CONFLICT (name) DO UPDATE SET through_event_id = 0, dirty = 0, definition = excluded.definition
  `).run(ROLLUP_NAME, DEFINITION);
  for (const name of TRIGGERS) db.exec(TRIGGER_SQL[name]);
  return true;
}

/**
 * Drop the rollup's guard triggers before a bulk delete or rewrite of events.
 * Any trigger on events makes SQLite read each deleted row in full (about 45 µs
 * a row measured on a 1.2M-event store, about 5x a plain delete). Readers stop
 * trusting the rollup at once, and the next fold restores the triggers and
 * rebuilds it.
 */
export function suspendModelUseRollup(db: Database.Database): void {
  for (const name of TRIGGERS) db.exec(`DROP TRIGGER IF EXISTS ${name}`);
}

/**
 * Fold up to `maxEvents` more event ids into the rollup, first discarding it
 * when a delete or edit made it stale, its definition changed, or a guard
 * trigger is missing. Writes; call it from the writer, repeatedly until done.
 * Each call commits the rows it adds with the id they cover, so a reader
 * always sees a rollup and a tail that join exactly.
 */
export function advanceModelUseRollup(db: Database.Database, maxEvents = DEFAULT_CHUNK): ModelUseRollupProgress {
  return db.transaction((): ModelUseRollupProgress => {
    const reset = ensureObjects(db);
    const state = readState(db)!;
    const newest = (db.prepare('SELECT MAX(id) AS id FROM events').get() as { id: number | null }).id ?? 0;
    const after = state.through_event_id;
    const through = Math.min(newest, after + Math.max(1, maxEvents));
    if (through > after) {
      db.prepare(`
        INSERT INTO ${TABLE} (agent_type, model, bucket, first_jd)
        SELECT agent_type, model, ${BUCKET} AS bucket, MIN(jd) FROM (${USES})
        WHERE jd IS NOT NULL
        GROUP BY agent_type, model, bucket
        ON CONFLICT (agent_type, model, bucket) DO UPDATE SET first_jd = MIN(first_jd, excluded.first_jd)
      `).run({ after, through });
      db.prepare(`UPDATE ${STATE_TABLE} SET through_event_id = ? WHERE name = ?`).run(through, ROLLUP_NAME);
    }
    return { through: Math.max(through, after), done: through >= newest, reset };
  }).immediate();
}
