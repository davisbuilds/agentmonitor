import fs from 'node:fs';
import path from 'node:path';
import type { Database } from 'better-sqlite3';
import { getDb } from './connection.js';
import { suspendModelUseRollup } from './model-use-rollup.js';
import { rollbackCopyPath, writeRollbackCopy } from './backup.js';
import { CODEX_TOOL_RESULT_ROWS, forgetEventsIndexes } from './events-index-hints.js';
import { stripInlineImages } from '../util/inline-images.js';
import { sqlStringList } from '../util/sql-literals.js';
import { REPARSE_REQUESTED_HASH } from './reparse-marker.js';
import { EVENT_STATUSES } from '../contracts/event-contract.js';
import { config } from '../config.js';
import { applyLivePrivacyPolicy, normalizeClaudeBlock } from '../live/normalize.js';
import { CODEX_AUTO_REVIEW_MODEL, isCodexAppJobPrompt } from '../parser/session-title.js';
import { pricingRegistry, storedEventPricingInstant } from '../pricing/index.js';
import {
  assertSchemaVersionSupported, DATA_SCHEMA_VERSION, READ_COMPATIBLE_SCHEMA_VERSION,
  REFERENCE_ROWS_SCHEMA_VERSION, TOOL_CALL_RESULT_REMOVAL_SCHEMA_VERSION, ReferenceConversionPendingError,
} from './schema-version.js';
import { convertItemsToReferences, ITEM_REFERENCE_COLUMNS } from './item-references.js';
import { acquireRuntimeOwnership, readRuntimeOwner, type RuntimeOwnershipHandle } from '../runtime-ownership.js';
import { activityEventInstant, observedInstant } from './activity-evidence.js';
import { SUBAGENT_SPAWN_TOOLS } from '../parser/subagent-spawn-tools.js';
import { hasPendingClaudeSpawnRepair, repairClaudeSpawnLinks } from './claude-spawn-results.js';
import {
  hasCodexIdentityRowsToMigrate,
  migrateCodexRolloutIdentity,
} from './migrations/codex-native-identity.js';
import {
  TRACE_QUALITY_EXPORT_PROVIDERS,
  TRACE_QUALITY_EXPORT_STATUSES,
} from '../trace-quality/constants.js';


/**
 * Rebuild `trace_quality_export_state` without its legacy foreign keys to the
 * (now-dropped) `trace_quality_traces`/`_observations` tables. A DB created
 * before the reframe still carries those FKs; once the parent tables are dropped
 * (by the reclaim script) any insert into the kept seam would fail with
 * `no such table`. Self-healing and idempotent: a no-op once the table is FK-free
 * or absent. Both `initSchema` (startup) and the reclaim script call it, so the
 * seam is repaired before the parents disappear on either path.
 */
export function ensureTraceQualityExportStateFkFree(db: Database): void {
  const readTableSql = () => (db.prepare(
    "SELECT sql FROM sqlite_master WHERE type='table' AND name='trace_quality_export_state'",
  ).get() as { sql: string } | undefined)?.sql;
  if (!hasLegacyExportForeignKeys(readTableSql())) return;

  const foreignKeys = Number(db.pragma('foreign_keys', { simple: true }));
  db.pragma('foreign_keys = OFF');
  try {
    db.exec('BEGIN IMMEDIATE');
    // WHY: Another connection may have repaired the table while this one waited for its write lock.
    if (!hasLegacyExportForeignKeys(readTableSql())) {
      db.exec('COMMIT');
      return;
    }
    db.exec(`
      CREATE TABLE trace_quality_export_state_rebuilt (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        provider TEXT NOT NULL CHECK (provider IN (${sqlStringList(TRACE_QUALITY_EXPORT_PROVIDERS)})),
        local_trace_id TEXT NOT NULL,
        local_observation_id TEXT,
        external_trace_id TEXT,
        external_observation_id TEXT,
        payload_hash TEXT,
        status TEXT NOT NULL CHECK (status IN (${sqlStringList(TRACE_QUALITY_EXPORT_STATUSES)})),
        exported_at TEXT,
        error_message TEXT,
        metadata_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(metadata_json)),
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      INSERT INTO trace_quality_export_state_rebuilt (
        id, provider, local_trace_id, local_observation_id, external_trace_id,
        external_observation_id, payload_hash, status, exported_at, error_message,
        metadata_json, created_at
      )
      SELECT id, provider, local_trace_id, local_observation_id, external_trace_id,
        external_observation_id, payload_hash, status, exported_at, error_message,
        metadata_json, created_at
      FROM trace_quality_export_state;
      DROP TABLE trace_quality_export_state;
      ALTER TABLE trace_quality_export_state_rebuilt RENAME TO trace_quality_export_state;
      CREATE INDEX IF NOT EXISTS idx_tq_export_provider_status ON trace_quality_export_state(provider, status, exported_at DESC);
      CREATE INDEX IF NOT EXISTS idx_tq_export_local_trace ON trace_quality_export_state(local_trace_id);
      CREATE INDEX IF NOT EXISTS idx_tq_export_local_observation ON trace_quality_export_state(local_observation_id);
      CREATE INDEX IF NOT EXISTS idx_tq_export_external_trace ON trace_quality_export_state(provider, external_trace_id);
    `);
    db.exec('COMMIT');
  } catch (err) {
    if (db.inTransaction) db.exec('ROLLBACK');
    throw err;
  } finally {
    db.pragma(`foreign_keys = ${foreignKeys ? 'ON' : 'OFF'}`);
  }
}

function hasLegacyExportForeignKeys(sql: string | undefined): boolean {
  return sql != null && /REFERENCES\s+["`[]?trace_quality_(traces|observations)\b/i.test(sql);
}

function initSchemaLocked(db: Database, target: number): void {
  db.exec(`CREATE TABLE IF NOT EXISTS execution_receipts (
    producer TEXT NOT NULL, execution_id TEXT NOT NULL, run_id TEXT NOT NULL,
    agent TEXT NOT NULL, role TEXT NOT NULL, started_at TEXT NOT NULL,
    finished_at TEXT, exit_code INTEGER,
    PRIMARY KEY (producer, execution_id)
  );
  CREATE INDEX IF NOT EXISTS idx_execution_receipts_started ON execution_receipts(started_at);`);
  db.exec(`
    CREATE TABLE IF NOT EXISTS agents (
      id TEXT PRIMARY KEY,
      agent_type TEXT NOT NULL,
      name TEXT,
      registered_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_seen_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      agent_type TEXT NOT NULL,
      project TEXT,
      branch TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      started_at TEXT NOT NULL DEFAULT (datetime('now')),
      ended_at TEXT,
      last_event_at TEXT NOT NULL DEFAULT (datetime('now')),
      metadata TEXT DEFAULT '{}'
    );

    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id TEXT UNIQUE,
      schema_version INTEGER NOT NULL DEFAULT 1,
      session_id TEXT NOT NULL,
      agent_type TEXT NOT NULL,
      event_type TEXT NOT NULL,
      tool_name TEXT,
      status TEXT NOT NULL DEFAULT 'success' CHECK (status IN (${sqlStringList(EVENT_STATUSES)})),
      tokens_in INTEGER DEFAULT 0,
      tokens_out INTEGER DEFAULT 0,
      branch TEXT,
      project TEXT,
      duration_ms INTEGER,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      client_timestamp TEXT,
      metadata TEXT DEFAULT '{}',
      payload_truncated INTEGER NOT NULL DEFAULT 0 CHECK (payload_truncated IN (0, 1)),
      model TEXT,
      cost_usd REAL,
      cache_read_tokens INTEGER DEFAULT 0,
      cache_write_tokens INTEGER DEFAULT 0,
      cache_write_1h_tokens INTEGER NOT NULL DEFAULT 0,
      source TEXT DEFAULT 'api',
      study_id TEXT,
      study TEXT,
      cost_source TEXT CHECK (cost_source IN ('reported', 'estimated')),
      source_ref TEXT,
      speed TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_events_event_type ON events(event_type);
    CREATE INDEX IF NOT EXISTS idx_events_tool_name ON events(tool_name);
    CREATE INDEX IF NOT EXISTS idx_sessions_status ON sessions(status);
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS import_state (
      file_path TEXT PRIMARY KEY,
      file_hash TEXT NOT NULL,
      file_size INTEGER NOT NULL,
      source TEXT NOT NULL,
      events_imported INTEGER NOT NULL DEFAULT 0,
      imported_at TEXT NOT NULL DEFAULT (datetime('now')),
      file_mtime TEXT,
      parser_version INTEGER NOT NULL DEFAULT 1
    );
  `);
  const importStateColumns = new Set<string>(
    (db.prepare(`PRAGMA table_info(import_state)`).all() as Array<{ name: string }>).map(col => col.name)
  );
  if (!importStateColumns.has('file_mtime')) {
    db.exec('ALTER TABLE import_state ADD COLUMN file_mtime TEXT');
  }
  if (!importStateColumns.has('parser_version')) {
    db.exec('ALTER TABLE import_state ADD COLUMN parser_version INTEGER NOT NULL DEFAULT 1');
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS provider_quotas (
      provider TEXT PRIMARY KEY,
      agent_type TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'unavailable',
      source TEXT,
      updated_at TEXT,
      account_label TEXT,
      plan_type TEXT,
      limit_id TEXT,
      limit_name TEXT,
      error_message TEXT,
      primary_used_percent REAL,
      primary_window_minutes INTEGER,
      primary_resets_at TEXT,
      secondary_used_percent REAL,
      secondary_window_minutes INTEGER,
      secondary_resets_at TEXT,
      credits_has_credits INTEGER,
      credits_unlimited INTEGER,
      credits_balance TEXT,
      raw_payload TEXT,
      windows_observed_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_provider_quotas_updated_at ON provider_quotas(updated_at DESC);

    CREATE TABLE IF NOT EXISTS provider_quota_samples (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      provider TEXT NOT NULL,
      sampled_at TEXT NOT NULL,
      observed_until TEXT NOT NULL,
      plan_type TEXT,
      primary_used_percent REAL,
      primary_window_minutes INTEGER,
      primary_resets_at TEXT,
      secondary_used_percent REAL,
      secondary_window_minutes INTEGER,
      secondary_resets_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_provider_quota_samples_provider_time
      ON provider_quota_samples(provider, sampled_at);

    CREATE TABLE IF NOT EXISTS provider_quota_bucket_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      provider TEXT NOT NULL,
      bucket_id TEXT NOT NULL,
      label TEXT,
      source TEXT,
      source_version TEXT,
      account_key TEXT,
      plan_type TEXT,
      used_percent REAL,
      remaining_amount REAL,
      resets_at TEXT,
      reset_raw TEXT NOT NULL CHECK (json_valid(reset_raw)),
      window_minutes REAL,
      disabled INTEGER NOT NULL CHECK (disabled IN (0, 1)),
      sampled_at TEXT NOT NULL,
      observed_until TEXT NOT NULL,
      observation_count INTEGER NOT NULL DEFAULT 1,
      max_gap_ms INTEGER NOT NULL DEFAULT 0,
      start_reason TEXT NOT NULL CHECK (start_reason IN ('initial', 'changed', 'gap', 'failure', 'unavailable', 'context_changed', 'bucket_missing')),
      end_reason TEXT CHECK (end_reason IN ('changed', 'gap', 'failure', 'unavailable', 'context_changed', 'bucket_missing'))
    );
    CREATE INDEX IF NOT EXISTS idx_quota_bucket_history_provider_time
      ON provider_quota_bucket_history(provider, bucket_id, sampled_at);
    CREATE INDEX IF NOT EXISTS idx_quota_bucket_history_open
      ON provider_quota_bucket_history(provider, bucket_id) WHERE end_reason IS NULL;

    CREATE TABLE IF NOT EXISTS provider_quota_collection_state (
      provider TEXT PRIMARY KEY REFERENCES provider_quotas(provider) ON DELETE CASCADE,
      observed_at TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('available', 'unavailable', 'error')),
      source TEXT,
      source_version TEXT,
      account_key TEXT,
      plan_type TEXT,
      buckets_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(buckets_json)),
      legacy_sample_id INTEGER,
      identity_observed_at TEXT
    );

    -- Commits in the repositories sessions ran in, read from local git: the
    -- evidence agent git activity is attributed from. Metadata and changed
    -- paths only, never contents. See src/git/activity.ts.
    CREATE TABLE IF NOT EXISTS git_repos (
      root TEXT PRIMARY KEY,
      last_scanned_at TEXT,
      -- How far back reads have covered: a session older than this extends the next.
      covered_from TEXT,
      last_error TEXT
    );

    CREATE TABLE IF NOT EXISTS git_commits (
      repo_root TEXT NOT NULL,
      sha TEXT NOT NULL,
      authored_at TEXT NOT NULL,
      committed_at TEXT NOT NULL,
      author_name TEXT,
      author_email TEXT,
      subject TEXT,
      co_authors_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(co_authors_json)),
      files_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(files_json)),
      -- A merge, such as a merged pull request; not anyone's commit of work.
      is_merge INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (repo_root, sha)
    );

    CREATE INDEX IF NOT EXISTS idx_git_commits_authored_at ON git_commits(authored_at);
    CREATE INDEX IF NOT EXISTS idx_git_commits_repo_committed ON git_commits(repo_root, committed_at);

    -- What GitHub says of the pull requests sessions opened, cached: local git
    -- shows a merge only when its commit was pulled. See src/git/github.ts.
    CREATE TABLE IF NOT EXISTS github_pull_requests (
      repo TEXT NOT NULL,
      number INTEGER NOT NULL,
      -- OPEN, CLOSED or MERGED; NULL when GitHub has no such pull request.
      state TEXT,
      merged_at TEXT,
      -- When GitHub says it was opened: a link in a call's output names a pull
      -- request the call opened only when this falls in the call's window.
      created_at TEXT,
      checked_at TEXT NOT NULL,
      PRIMARY KEY (repo, number)
    );

    -- The commits a pull request carried: from GitHub when lookups are on,
    -- else from a local merge commit's second parent, which a squash merge
    -- leaves none of. GitHub's list replaces a local one.
    CREATE TABLE IF NOT EXISTS github_pull_request_commits (
      repo TEXT NOT NULL,
      number INTEGER NOT NULL,
      sha TEXT NOT NULL,
      source TEXT NOT NULL CHECK (source IN ('github', 'local')),
      PRIMARY KEY (repo, number, sha)
    );
    CREATE INDEX IF NOT EXISTS idx_github_pull_request_commits_sha ON github_pull_request_commits(sha);

    -- Windows of merge dates whose pull requests by a GitHub login (the one
    -- signed in to gh, lowercased) were read from GitHub's search, and how
    -- many the search said it held.
    CREATE TABLE IF NOT EXISTS github_pull_request_search (
      login TEXT NOT NULL,
      window_start TEXT NOT NULL,
      window_end TEXT NOT NULL,
      result_count INTEGER NOT NULL,
      synced_at TEXT NOT NULL,
      PRIMARY KEY (login, window_start)
    );

    -- Claude Code's own running cost for each session, from its statusline
    -- payload. It is counted in memory once per API response, independently of
    -- the transcripts imports read, so it checks imported cost.
    CREATE TABLE IF NOT EXISTS claude_session_accounting (
      session_id TEXT PRIMARY KEY,
      observed_at TEXT NOT NULL,
      process_started_at TEXT NOT NULL,
      process_duration_ms REAL NOT NULL,
      cost_usd REAL NOT NULL,
      claude_version TEXT
    );
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS otel_metrics (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      point_id TEXT,
      session_id TEXT NOT NULL,
      agent_type TEXT NOT NULL,
      metric_name TEXT NOT NULL,
      attrs TEXT,
      value REAL NOT NULL,
      temporality TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      client_timestamp TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_otel_metrics_name ON otel_metrics(metric_name, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_otel_metrics_session ON otel_metrics(session_id);
    CREATE INDEX IF NOT EXISTS idx_otel_metrics_created ON otel_metrics(created_at DESC);
  `);

  const otelMetricColumns = new Set<string>(
    (db.prepare(`PRAGMA table_info(otel_metrics)`).all() as Array<{ name: string }>).map(col => col.name)
  );
  if (!otelMetricColumns.has('point_id')) {
    db.exec('ALTER TABLE otel_metrics ADD COLUMN point_id TEXT');
  }
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_otel_metrics_point_id ON otel_metrics(point_id)');

  const eventColumns = new Set<string>(
    (db.prepare(`PRAGMA table_info(events)`).all() as Array<{ name: string }>).map(col => col.name)
  );

  if (!eventColumns.has('client_timestamp')) {
    db.exec('ALTER TABLE events ADD COLUMN client_timestamp TEXT');
  }
  if (!eventColumns.has('payload_truncated')) {
    db.exec('ALTER TABLE events ADD COLUMN payload_truncated INTEGER NOT NULL DEFAULT 0');
  }
  if (!eventColumns.has('model')) {
    db.exec('ALTER TABLE events ADD COLUMN model TEXT');
  }
  if (!eventColumns.has('cost_usd')) {
    db.exec('ALTER TABLE events ADD COLUMN cost_usd REAL');
  }
  if (!eventColumns.has('cache_read_tokens')) {
    db.exec('ALTER TABLE events ADD COLUMN cache_read_tokens INTEGER DEFAULT 0');
  }
  if (!eventColumns.has('cache_write_tokens')) {
    db.exec('ALTER TABLE events ADD COLUMN cache_write_tokens INTEGER DEFAULT 0');
  }
  if (!eventColumns.has('source')) {
    db.exec("ALTER TABLE events ADD COLUMN source TEXT DEFAULT 'api'");
  }
  // WHY: One-hour cache writes have a different price from the provider's other cache writes.
  if (!eventColumns.has('cache_write_1h_tokens')) {
    db.exec('ALTER TABLE events ADD COLUMN cache_write_1h_tokens INTEGER NOT NULL DEFAULT 0');
  }
  if (!eventColumns.has('study_id')) {
    db.exec('ALTER TABLE events ADD COLUMN study_id TEXT');
  }
  if (!eventColumns.has('study')) {
    db.exec('ALTER TABLE events ADD COLUMN study TEXT');
  }
  if (!eventColumns.has('cost_source')) {
    db.exec("ALTER TABLE events ADD COLUMN cost_source TEXT CHECK (cost_source IN ('reported', 'estimated'))");
  }
  if (!eventColumns.has('source_ref')) {
    db.exec('ALTER TABLE events ADD COLUMN source_ref TEXT');
  }
  // WHY: A Fast-mode request bills at premium rates, so a recalculation needs to know which rows ran fast.
  if (!eventColumns.has('speed')) {
    db.exec('ALTER TABLE events ADD COLUMN speed TEXT');
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_events_study_id ON events(study_id) WHERE study_id IS NOT NULL');

  const providerQuotaColumns = new Set<string>(
    (db.prepare(`PRAGMA table_info(provider_quotas)`).all() as Array<{ name: string }>).map(col => col.name)
  );

  if (!providerQuotaColumns.has('provider') || !providerQuotaColumns.has('agent_type')) {
    db.exec('DROP TABLE IF EXISTS provider_quotas');
    db.exec(`
      CREATE TABLE IF NOT EXISTS provider_quotas (
        provider TEXT PRIMARY KEY,
        agent_type TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'unavailable',
        source TEXT,
        updated_at TEXT,
        account_label TEXT,
        plan_type TEXT,
        limit_id TEXT,
        limit_name TEXT,
        error_message TEXT,
        primary_used_percent REAL,
        primary_window_minutes INTEGER,
        primary_resets_at TEXT,
        secondary_used_percent REAL,
        secondary_window_minutes INTEGER,
        secondary_resets_at TEXT,
        credits_has_credits INTEGER,
        credits_unlimited INTEGER,
        credits_balance TEXT,
        raw_payload TEXT,
        windows_observed_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_provider_quotas_updated_at ON provider_quotas(updated_at DESC);
    `);
  } else {
    if (!providerQuotaColumns.has('status')) {
      db.exec("ALTER TABLE provider_quotas ADD COLUMN status TEXT NOT NULL DEFAULT 'unavailable'");
    }
    if (!providerQuotaColumns.has('source')) {
      db.exec('ALTER TABLE provider_quotas ADD COLUMN source TEXT');
    }
    if (!providerQuotaColumns.has('updated_at')) {
      db.exec('ALTER TABLE provider_quotas ADD COLUMN updated_at TEXT');
    }
    if (!providerQuotaColumns.has('account_label')) {
      db.exec('ALTER TABLE provider_quotas ADD COLUMN account_label TEXT');
    }
    if (!providerQuotaColumns.has('plan_type')) {
      db.exec('ALTER TABLE provider_quotas ADD COLUMN plan_type TEXT');
    }
    if (!providerQuotaColumns.has('limit_id')) {
      db.exec('ALTER TABLE provider_quotas ADD COLUMN limit_id TEXT');
    }
    if (!providerQuotaColumns.has('limit_name')) {
      db.exec('ALTER TABLE provider_quotas ADD COLUMN limit_name TEXT');
    }
    if (!providerQuotaColumns.has('error_message')) {
      db.exec('ALTER TABLE provider_quotas ADD COLUMN error_message TEXT');
    }
    if (!providerQuotaColumns.has('primary_used_percent')) {
      db.exec('ALTER TABLE provider_quotas ADD COLUMN primary_used_percent REAL');
    }
    if (!providerQuotaColumns.has('primary_window_minutes')) {
      db.exec('ALTER TABLE provider_quotas ADD COLUMN primary_window_minutes INTEGER');
    }
    if (!providerQuotaColumns.has('primary_resets_at')) {
      db.exec('ALTER TABLE provider_quotas ADD COLUMN primary_resets_at TEXT');
    }
    if (!providerQuotaColumns.has('secondary_used_percent')) {
      db.exec('ALTER TABLE provider_quotas ADD COLUMN secondary_used_percent REAL');
    }
    if (!providerQuotaColumns.has('secondary_window_minutes')) {
      db.exec('ALTER TABLE provider_quotas ADD COLUMN secondary_window_minutes INTEGER');
    }
    if (!providerQuotaColumns.has('secondary_resets_at')) {
      db.exec('ALTER TABLE provider_quotas ADD COLUMN secondary_resets_at TEXT');
    }
    if (!providerQuotaColumns.has('credits_has_credits')) {
      db.exec('ALTER TABLE provider_quotas ADD COLUMN credits_has_credits INTEGER');
    }
    if (!providerQuotaColumns.has('credits_unlimited')) {
      db.exec('ALTER TABLE provider_quotas ADD COLUMN credits_unlimited INTEGER');
    }
    if (!providerQuotaColumns.has('credits_balance')) {
      db.exec('ALTER TABLE provider_quotas ADD COLUMN credits_balance TEXT');
    }
    if (!providerQuotaColumns.has('raw_payload')) {
      db.exec('ALTER TABLE provider_quotas ADD COLUMN raw_payload TEXT');
    }
    if (!providerQuotaColumns.has('windows_observed_at')) {
      db.exec('ALTER TABLE provider_quotas ADD COLUMN windows_observed_at TEXT');
    }
  }

  const quotaCollectionColumns = new Set<string>(
    (db.prepare(`PRAGMA table_info(provider_quota_collection_state)`).all() as Array<{ name: string }>).map(col => col.name),
  );
  if (quotaCollectionColumns.size > 0 && !quotaCollectionColumns.has('identity_observed_at')) {
    db.exec('ALTER TABLE provider_quota_collection_state ADD COLUMN identity_observed_at TEXT');
  }

  // WHY: SQLite cannot alter a CHECK constraint in place, so older event tables need a rebuild.
  const tableSql = (db.prepare(
    "SELECT sql FROM sqlite_master WHERE type='table' AND name='events'"
  ).get() as { sql: string } | undefined)?.sql ?? '';

  if (tableSql.includes('CHECK (event_type IN')) {
    db.exec(`
      CREATE TABLE events_migrated (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT UNIQUE,
        schema_version INTEGER NOT NULL DEFAULT 1,
        session_id TEXT NOT NULL,
        agent_type TEXT NOT NULL,
        event_type TEXT NOT NULL,
        tool_name TEXT,
        status TEXT NOT NULL DEFAULT 'success' CHECK (status IN (${sqlStringList(EVENT_STATUSES)})),
        tokens_in INTEGER DEFAULT 0,
        tokens_out INTEGER DEFAULT 0,
        branch TEXT,
        project TEXT,
        duration_ms INTEGER,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        client_timestamp TEXT,
        metadata TEXT DEFAULT '{}',
        payload_truncated INTEGER NOT NULL DEFAULT 0 CHECK (payload_truncated IN (0, 1)),
        model TEXT,
        cost_usd REAL,
        cache_read_tokens INTEGER DEFAULT 0,
        cache_write_tokens INTEGER DEFAULT 0,
        cache_write_1h_tokens INTEGER NOT NULL DEFAULT 0,
        source TEXT DEFAULT 'api',
        study_id TEXT,
        study TEXT,
        cost_source TEXT CHECK (cost_source IN ('reported', 'estimated')),
        source_ref TEXT,
        speed TEXT
      );

      INSERT INTO events_migrated (
        id, event_id, schema_version, session_id, agent_type, event_type, tool_name,
        status, tokens_in, tokens_out, branch, project, duration_ms,
        created_at, client_timestamp, metadata, payload_truncated,
        model, cost_usd, cache_read_tokens, cache_write_tokens, cache_write_1h_tokens, source, study_id, study,
        cost_source, source_ref, speed
      )
      SELECT
        id, event_id, schema_version, session_id, agent_type, event_type, tool_name,
        status, tokens_in, tokens_out, branch, project, duration_ms,
        created_at, client_timestamp, metadata, COALESCE(payload_truncated, 0),
        model, cost_usd,
        COALESCE(cache_read_tokens, 0), COALESCE(cache_write_tokens, 0), COALESCE(cache_write_1h_tokens, 0),
        COALESCE(source, 'api'), study_id, study,
        cost_source, source_ref, speed
      FROM events;

      DROP TABLE events;
      ALTER TABLE events_migrated RENAME TO events;

      CREATE INDEX IF NOT EXISTS idx_events_study_id ON events(study_id) WHERE study_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_events_event_type ON events(event_type);
      CREATE INDEX IF NOT EXISTS idx_events_tool_name ON events(tool_name);
      CREATE INDEX IF NOT EXISTS idx_events_model ON events(model);
    `);
  }

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_events_cost_pending ON events(id)
      WHERE cost_usd IS NULL AND model IS NOT NULL
        AND (tokens_in > 0 OR tokens_out > 0 OR cache_read_tokens > 0 OR cache_write_tokens > 0);
    CREATE INDEX IF NOT EXISTS idx_events_cost_unattributed ON events(id)
      WHERE cost_usd IS NOT NULL AND cost_source IS NULL;
  `);

  // WHY: The covering index serves session totals. Its leading session_id also serves existing
  // equality lookups.
  const usageCovering = db.prepare(`SELECT sql FROM sqlite_master WHERE name = 'idx_events_usage_covering'`)
    .get() as { sql: string } | undefined;
  if (usageCovering && !/\bspeed\b/.test(usageCovering.sql)) {
    db.exec('DROP INDEX idx_events_usage_covering');
  }
  db.exec(`
    DROP INDEX IF EXISTS idx_events_session_id;
    CREATE INDEX IF NOT EXISTS idx_events_model ON events(model);
    DROP INDEX IF EXISTS idx_events_agent_type;
    DROP INDEX IF EXISTS idx_events_created_model;
    CREATE INDEX IF NOT EXISTS idx_events_session_reconcile
      ON events(session_id, agent_type, source);
    CREATE INDEX IF NOT EXISTS idx_events_codex_tool_results
      ON events(session_id, status, event_id, json_extract(metadata, '$.call_id'))
      WHERE ${CODEX_TOOL_RESULT_ROWS};
    DROP INDEX IF EXISTS idx_events_codex_import_usage_session_ts;
    CREATE INDEX IF NOT EXISTS idx_events_import_usage_session_ts
      ON events(session_id, agent_type, datetime(COALESCE(client_timestamp, created_at)))
      WHERE source = 'import'
        AND (
          COALESCE(cost_usd, 0) > 0
          OR COALESCE(tokens_in, 0) > 0
          OR COALESCE(tokens_out, 0) > 0
          OR COALESCE(cache_read_tokens, 0) > 0
          OR COALESCE(cache_write_tokens, 0) > 0
        );
    DROP INDEX IF EXISTS idx_events_monitor_usage;
    CREATE INDEX IF NOT EXISTS idx_events_usage_covering
      ON events(
        datetime(COALESCE(client_timestamp, created_at)),
        agent_type,
        source,
        session_id,
        project,
        model,
        client_timestamp,
        created_at,
        cost_usd,
        tokens_in,
        tokens_out,
        cache_read_tokens,
        cache_write_tokens,
        cache_write_1h_tokens,
        speed
      )
      WHERE (source IS NULL OR source != 'benchmark')
        AND (
          COALESCE(cost_usd, 0) > 0
          OR COALESCE(tokens_in, 0) > 0
          OR COALESCE(tokens_out, 0) > 0
          OR COALESCE(cache_read_tokens, 0) > 0
          OR COALESCE(cache_write_tokens, 0) > 0
        );
    CREATE INDEX IF NOT EXISTS idx_events_usage_matching_covering
      ON events(
        datetime(COALESCE(client_timestamp, created_at)),
        source,
        session_id,
        project,
        agent_type
      )
      WHERE (source IS NULL OR source != 'benchmark');
    -- Observed identity reads need raw timestamp provenance and usage presence,
    -- not metadata blobs. Keep their all-history grouping on a covering index.
    CREATE INDEX IF NOT EXISTS idx_events_observed_identity
      ON events(agent_type, session_id, source, client_timestamp, created_at,
        CASE WHEN COALESCE(cost_usd, 0) > 0 OR COALESCE(tokens_in, 0) > 0
          OR COALESCE(tokens_out, 0) > 0 OR COALESCE(cache_read_tokens, 0) > 0
          OR COALESCE(cache_write_tokens, 0) > 0 THEN 1 ELSE 0 END)
      WHERE (source IS NULL OR source != 'benchmark');
    CREATE INDEX IF NOT EXISTS idx_events_benchmark_monitor
      ON events(source, session_id, agent_type, tool_name, model)
      WHERE source = 'benchmark';
    CREATE INDEX IF NOT EXISTS idx_events_daily_activity
      ON events(${activityEventInstant()}, agent_type, session_id, source, client_timestamp, created_at)
      WHERE (source IS NULL OR source != 'benchmark')
        AND (event_type IN ('user_prompt', 'tool_use')
          OR (COALESCE(cost_usd, 0) > 0 OR COALESCE(tokens_in, 0) > 0
          OR COALESCE(tokens_out, 0) > 0 OR COALESCE(cache_read_tokens, 0) > 0
          OR COALESCE(cache_write_tokens, 0) > 0));
    CREATE INDEX IF NOT EXISTS idx_events_created_at_order
      ON events(datetime(created_at) DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_events_agent_created_order
      ON events(agent_type, datetime(created_at) DESC, id DESC);
    DROP INDEX IF EXISTS idx_events_agent_event_order;
    CREATE INDEX IF NOT EXISTS idx_events_agent_event_covering
      ON events(agent_type, event_type, datetime(created_at) DESC, id DESC, source);
    CREATE INDEX IF NOT EXISTS idx_events_agent_tool_order
      ON events(agent_type, tool_name, datetime(created_at) DESC, id DESC, model, source);
    CREATE INDEX IF NOT EXISTS idx_events_session_window
      ON events(session_id, datetime(COALESCE(client_timestamp, created_at)), source);
  `);


  db.exec(`
    CREATE TABLE IF NOT EXISTS browsing_sessions (
      id TEXT PRIMARY KEY,
      project TEXT,
      agent TEXT NOT NULL,
      first_message TEXT,
      started_at TEXT,
      ended_at TEXT,
      message_count INTEGER NOT NULL DEFAULT 0,
      user_message_count INTEGER NOT NULL DEFAULT 0,
      parent_session_id TEXT,
      relationship_type TEXT,
      live_status TEXT,
      live_status_authoritative INTEGER,
      last_item_at TEXT,
      integration_mode TEXT,
      fidelity TEXT,
      capabilities_json TEXT,
      file_path TEXT,
      file_size INTEGER,
      file_hash TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_bs_ended_at ON browsing_sessions(ended_at DESC);
    CREATE INDEX IF NOT EXISTS idx_bs_project ON browsing_sessions(project);
    CREATE INDEX IF NOT EXISTS idx_bs_agent ON browsing_sessions(agent);
    CREATE INDEX IF NOT EXISTS idx_bs_started_at ON browsing_sessions(started_at);
    -- Date filters compare datetime(started_at): stored values mix ':00Z' and
    -- ':00.000Z', which do not string-compare in instant order. This index keeps
    -- that comparison a range search instead of a full scan.
    CREATE INDEX IF NOT EXISTS idx_bs_started_instant ON browsing_sessions(datetime(started_at));
  `);

  const browsingSessionColumns = new Set<string>(
    (db.prepare(`PRAGMA table_info(browsing_sessions)`).all() as Array<{ name: string }>).map(col => col.name)
  );

  if (!browsingSessionColumns.has('live_status')) {
    db.exec('ALTER TABLE browsing_sessions ADD COLUMN live_status TEXT');
  }
  if (!browsingSessionColumns.has('live_status_authoritative')) {
    db.exec('ALTER TABLE browsing_sessions ADD COLUMN live_status_authoritative INTEGER');
  }
  if (!browsingSessionColumns.has('last_item_at')) {
    db.exec('ALTER TABLE browsing_sessions ADD COLUMN last_item_at TEXT');
  }
  if (!browsingSessionColumns.has('integration_mode')) {
    db.exec('ALTER TABLE browsing_sessions ADD COLUMN integration_mode TEXT');
  }
  if (!browsingSessionColumns.has('fidelity')) {
    db.exec('ALTER TABLE browsing_sessions ADD COLUMN fidelity TEXT');
  }
  if (!browsingSessionColumns.has('capabilities_json')) {
    db.exec('ALTER TABLE browsing_sessions ADD COLUMN capabilities_json TEXT');
  }
  if (!browsingSessionColumns.has('context_used_tokens')) {
    db.exec('ALTER TABLE browsing_sessions ADD COLUMN context_used_tokens INTEGER');
  }
  if (!browsingSessionColumns.has('context_window_tokens')) {
    db.exec('ALTER TABLE browsing_sessions ADD COLUMN context_window_tokens INTEGER');
  }
  if (!browsingSessionColumns.has('context_window_source')) {
    db.exec('ALTER TABLE browsing_sessions ADD COLUMN context_window_source TEXT');
  }
  if (!browsingSessionColumns.has('project_identity')) {
    db.exec('ALTER TABLE browsing_sessions ADD COLUMN project_identity TEXT');
  }
  if (!browsingSessionColumns.has('skill_context_capabilities_json')) {
    db.exec(`
      ALTER TABLE browsing_sessions
      ADD COLUMN skill_context_capabilities_json TEXT
        CHECK (skill_context_capabilities_json IS NULL OR json_valid(skill_context_capabilities_json))
    `);
  }

  if (!browsingSessionColumns.has('title')) {
    db.exec('ALTER TABLE browsing_sessions ADD COLUMN title TEXT');
  }
  if (!browsingSessionColumns.has('cwd')) {
    db.exec('ALTER TABLE browsing_sessions ADD COLUMN cwd TEXT');
  }
  if (!browsingSessionColumns.has('agent_handle')) {
    db.exec('ALTER TABLE browsing_sessions ADD COLUMN agent_handle TEXT');
  }
  const gitRepoColumns = new Set((db.prepare('PRAGMA table_info(git_repos)').all() as Array<{ name: string }>).map(col => col.name));
  if (!gitRepoColumns.has('github_repo')) {
    db.exec('ALTER TABLE git_repos ADD COLUMN github_repo TEXT');
  }
  const gitCommitColumns = new Set((db.prepare('PRAGMA table_info(git_commits)').all() as Array<{ name: string }>).map(col => col.name));
  if (!gitCommitColumns.has('landing')) {
    db.exec("ALTER TABLE git_commits ADD COLUMN landing TEXT CHECK (landing IN ('direct', 'merged'))");
  }
  const pullRequestColumns = new Set((db.prepare('PRAGMA table_info(github_pull_requests)').all() as Array<{ name: string }>).map(col => col.name));
  for (const [column, type] of [
    ['additions', 'INTEGER'], ['deletions', 'INTEGER'], ['changed_files', 'INTEGER'],
    ['commit_count', 'INTEGER'], ['author_is_bot', 'INTEGER'], ['details_at', 'TEXT'],
  ] as const) {
    if (!pullRequestColumns.has(column)) db.exec(`ALTER TABLE github_pull_requests ADD COLUMN ${column} ${type}`);
  }

  db.exec('CREATE INDEX IF NOT EXISTS idx_bs_parent ON browsing_sessions(parent_session_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_bs_last_item_at ON browsing_sessions(last_item_at DESC)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_bs_live_status ON browsing_sessions(live_status)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_bs_file_path ON browsing_sessions(file_path) WHERE file_path IS NOT NULL');

  db.exec(`
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      timestamp TEXT,
      has_thinking INTEGER NOT NULL DEFAULT 0,
      has_tool_use INTEGER NOT NULL DEFAULT 0,
      content_length INTEGER NOT NULL DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS idx_messages_session_ordinal ON messages(session_id, ordinal);
    CREATE INDEX IF NOT EXISTS idx_messages_session_role ON messages(session_id, role);
    CREATE INDEX IF NOT EXISTS idx_messages_daily_activity
      ON messages(${observedInstant('timestamp')}, session_id, role, timestamp);
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS pinned_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      message_id INTEGER,
      message_ordinal INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(session_id, message_ordinal)
    );

    CREATE INDEX IF NOT EXISTS idx_pm_session_ordinal ON pinned_messages(session_id, message_ordinal);
    CREATE INDEX IF NOT EXISTS idx_pm_created_at ON pinned_messages(created_at DESC);
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS insights (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      prompt TEXT,
      content TEXT NOT NULL,
      date_from TEXT NOT NULL,
      date_to TEXT NOT NULL,
      project TEXT,
      agent TEXT,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      analytics_summary_json TEXT NOT NULL,
      analytics_coverage_json TEXT NOT NULL,
      usage_summary_json TEXT NOT NULL,
      usage_coverage_json TEXT NOT NULL,
      input_json TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_insights_created_at ON insights(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_insights_scope ON insights(kind, date_from, date_to, project, agent);
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS tool_calls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      message_id INTEGER NOT NULL,
      session_id TEXT NOT NULL,
      tool_name TEXT NOT NULL,
      category TEXT,
      tool_use_id TEXT,
      input_json TEXT,
      subagent_session_id TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_tc_session_id ON tool_calls(session_id);
    CREATE INDEX IF NOT EXISTS idx_tc_category ON tool_calls(category);
    CREATE INDEX IF NOT EXISTS idx_tc_tool_name ON tool_calls(tool_name);
  `);
  if (!(db.prepare('PRAGMA table_info(tool_calls)').all() as Array<{ name: string }>).some(column => column.name === 'subagent_handle')) {
    db.exec('ALTER TABLE tool_calls ADD COLUMN subagent_handle TEXT');
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS session_context_observations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      kind TEXT NOT NULL CHECK (
        kind IN ('consultation', 'compaction', 'catalog_presentation', 'instruction_load')
      ),
      source TEXT NOT NULL,
      observed_at TEXT,
      skill_name TEXT,
      command_fingerprint TEXT,
      project_identity TEXT,
      reason TEXT,
      metadata_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(metadata_json))
    );

    CREATE INDEX IF NOT EXISTS idx_sco_session_kind_name_ordinal
      ON session_context_observations(session_id, kind, skill_name, ordinal);
    CREATE INDEX IF NOT EXISTS idx_sco_skill_time
      ON session_context_observations(skill_name, observed_at);

    CREATE TABLE IF NOT EXISTS session_catalog_observation_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      observation_id INTEGER NOT NULL,
      ordinal INTEGER NOT NULL,
      skill_name TEXT NOT NULL,
      description TEXT,
      description_fingerprint TEXT,
      source_location TEXT,
      scope TEXT,
      FOREIGN KEY(observation_id) REFERENCES session_context_observations(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_scoe_observation_ordinal
      ON session_catalog_observation_entries(observation_id, ordinal);
    CREATE INDEX IF NOT EXISTS idx_scoe_skill
      ON session_catalog_observation_entries(skill_name);
  `);

  // WHY: Transcript reparsing recreates browsing session rows. A foreign key here would couple
  // durable evidence to that lifecycle.
  db.exec(`
    CREATE TABLE IF NOT EXISTS skill_expected_realizations (
      id TEXT PRIMARY KEY,
      harness TEXT NOT NULL CHECK (harness IN ('claude', 'codex')),
      profile_identity TEXT NOT NULL,
      canonical_revision TEXT NOT NULL,
      valid_from TEXT NOT NULL,
      valid_to TEXT,
      payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
      content_hash TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_ser_harness_validity
      ON skill_expected_realizations(harness, valid_from, valid_to);

    CREATE TABLE IF NOT EXISTS session_expected_skill_realizations (
      session_id TEXT PRIMARY KEY,
      realization_id TEXT NOT NULL,
      associated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY(realization_id) REFERENCES skill_expected_realizations(id)
    );

    CREATE INDEX IF NOT EXISTS idx_sesr_realization
      ON session_expected_skill_realizations(realization_id);
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS session_turns (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      agent_type TEXT NOT NULL,
      source_turn_id TEXT,
      status TEXT,
      title TEXT,
      started_at TEXT,
      ended_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_st_session_started_at ON session_turns(session_id, started_at DESC);
    CREATE INDEX IF NOT EXISTS idx_st_source_turn_id ON session_turns(source_turn_id);
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS session_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      turn_id INTEGER,
      ordinal INTEGER NOT NULL DEFAULT 0,
      source_item_id TEXT,
      kind TEXT NOT NULL,
      status TEXT,
      payload_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT,
      FOREIGN KEY(turn_id) REFERENCES session_turns(id) ON DELETE SET NULL
    );

    CREATE INDEX IF NOT EXISTS idx_si_session_created_at ON session_items(session_id, created_at, id);
    CREATE INDEX IF NOT EXISTS idx_si_turn_ordinal ON session_items(turn_id, ordinal);
    CREATE INDEX IF NOT EXISTS idx_si_source_item_id ON session_items(source_item_id);
  `);

  const sessionItemColumns = new Set(
    (db.prepare('PRAGMA table_info(session_items)').all() as Array<{ name: string }>).map(col => col.name),
  );
  for (const column of ITEM_REFERENCE_COLUMNS) {
    if (sessionItemColumns.has(column)) continue;
    const type = column === 'ref_payload_sha256' ? 'TEXT' : 'INTEGER';
    db.exec(`ALTER TABLE session_items ADD COLUMN ${column} ${type}`);
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS trace_quality_export_state (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      provider TEXT NOT NULL CHECK (provider IN (${sqlStringList(TRACE_QUALITY_EXPORT_PROVIDERS)})),
      local_trace_id TEXT NOT NULL,
      local_observation_id TEXT,
      external_trace_id TEXT,
      external_observation_id TEXT,
      payload_hash TEXT,
      status TEXT NOT NULL CHECK (status IN (${sqlStringList(TRACE_QUALITY_EXPORT_STATUSES)})),
      exported_at TEXT,
      error_message TEXT,
      metadata_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(metadata_json)),
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_tq_export_provider_status ON trace_quality_export_state(provider, status, exported_at DESC);
    CREATE INDEX IF NOT EXISTS idx_tq_export_local_trace ON trace_quality_export_state(local_trace_id);
    CREATE INDEX IF NOT EXISTS idx_tq_export_local_observation ON trace_quality_export_state(local_observation_id);
    CREATE INDEX IF NOT EXISTS idx_tq_export_external_trace ON trace_quality_export_state(provider, external_trace_id);
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS session_trace_summary (
      session_id         TEXT PRIMARY KEY,
      trace_id           TEXT,
      agent_type         TEXT,
      project            TEXT,
      primary_model      TEXT,
      started_at         TEXT,
      ended_at           TEXT,
      observation_count  INTEGER NOT NULL DEFAULT 0,
      error_count        INTEGER NOT NULL DEFAULT 0,
      tokens_in          INTEGER NOT NULL DEFAULT 0,
      tokens_out         INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens  INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      cost_usd           REAL NOT NULL DEFAULT 0,
      latency_ms_total   INTEGER NOT NULL DEFAULT 0,
      coverage_json      TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(coverage_json)),
      quality_score      REAL,
      quality_grade      TEXT,
      projection_version TEXT NOT NULL,
      updated_at         TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_sts_started ON session_trace_summary(started_at DESC);
    CREATE INDEX IF NOT EXISTS idx_sts_quality ON session_trace_summary(quality_score);
  `);

  const sessionTraceSummaryColumns = new Set<string>(
    (db.prepare(`PRAGMA table_info(session_trace_summary)`).all() as Array<{ name: string }>).map(col => col.name)
  );
  if (!sessionTraceSummaryColumns.has('trace_id')) {
    db.exec('ALTER TABLE session_trace_summary ADD COLUMN trace_id TEXT');
  }
  if (!sessionTraceSummaryColumns.has('project')) {
    db.exec('ALTER TABLE session_trace_summary ADD COLUMN project TEXT');
  }
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_sts_trace ON session_trace_summary(trace_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_sts_project ON session_trace_summary(project)');

  ensureMessageSearchIndex(db);

  db.exec(`
    CREATE TABLE IF NOT EXISTS watched_files (
      file_path TEXT PRIMARY KEY,
      file_hash TEXT NOT NULL,
      file_mtime TEXT,
      file_size INTEGER,
      status TEXT NOT NULL DEFAULT 'parsed',
      last_parsed_at TEXT NOT NULL DEFAULT (datetime('now')),
      parser_version INTEGER NOT NULL DEFAULT 1
    );
  `);

  if (!db.prepare("SELECT 1 FROM pragma_table_info('watched_files') WHERE name = 'file_size'").get()) {
    db.exec('ALTER TABLE watched_files ADD COLUMN file_size INTEGER');
  }
  if (!db.prepare("SELECT 1 FROM pragma_table_info('watched_files') WHERE name = 'parser_version'").get()) {
    db.exec('ALTER TABLE watched_files ADD COLUMN parser_version INTEGER NOT NULL DEFAULT 1');
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS skill_catalog_snapshots (
      name TEXT NOT NULL,
      version TEXT,
      first_seen_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      PRIMARY KEY (name, version)
    );

    CREATE INDEX IF NOT EXISTS idx_scs_name ON skill_catalog_snapshots(name);

    CREATE TABLE IF NOT EXISTS retired_session_aliases (
      legacy_session_id TEXT PRIMARY KEY,
      canonical_session_id TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_retired_session_aliases_canonical
      ON retired_session_aliases(canonical_session_id);

    CREATE TABLE IF NOT EXISTS harness_observation_sources (
      id INTEGER PRIMARY KEY,
      source_key TEXT NOT NULL UNIQUE,
      harness TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      tally_version INTEGER NOT NULL,
      tallied_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS harness_observations (
      source_id INTEGER NOT NULL,
      harness TEXT NOT NULL,
      harness_version TEXT NOT NULL,
      kind TEXT NOT NULL,
      count INTEGER NOT NULL,
      first_at TEXT,
      last_at TEXT,
      PRIMARY KEY (source_id, harness_version, kind)
    ) WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS harness_ingest_outcomes (
      day TEXT NOT NULL,
      revision TEXT NOT NULL,
      harness TEXT NOT NULL,
      harness_version TEXT NOT NULL,
      channel TEXT NOT NULL,
      name TEXT NOT NULL,
      outcome TEXT NOT NULL,
      count INTEGER NOT NULL,
      PRIMARY KEY (day, revision, harness, harness_version, channel, name, outcome)
    ) WITHOUT ROWID;
  `);

  runDataMigrations(db, target);
}

const TRANSCRIPT_TURN_PATTERNS = ['claude-message:%', 'codex-message:%', 'antigravity-message:%'];

function hasFileStore(db: Database): boolean {
  return Boolean(db.name) && db.name !== ':memory:' && db.name !== '';
}

function referenceConversionPending(db: Database, target: number): boolean {
  const current = Number(db.pragma('user_version', { simple: true })) || 0;
  if (current >= REFERENCE_ROWS_SCHEMA_VERSION || target < REFERENCE_ROWS_SCHEMA_VERSION || !hasFileStore(db)) return false;
  const tables = db.prepare("SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN ('session_items', 'session_turns')").pluck().get();
  if (tables !== 2) return false;
  return db.prepare(`
    SELECT 1 FROM session_items i JOIN session_turns t ON t.id = i.turn_id
    WHERE ${TRANSCRIPT_TURN_PATTERNS.map(() => 't.source_turn_id LIKE ?').join(' OR ')} LIMIT 1
  `).get(...TRANSCRIPT_TURN_PATTERNS) !== undefined;
}

function legacyToolCallResultColumns(db: Database): string[] {
  return db.prepare<[], string>(`
    SELECT name FROM pragma_table_info('tool_calls')
    WHERE name IN ('result_content', 'result_content_length') ORDER BY cid
  `).pluck().all();
}

function toolCallResultRemovalPending(db: Database, target: number): boolean {
  if (target < TOOL_CALL_RESULT_REMOVAL_SCHEMA_VERSION || !hasFileStore(db)) return false;
  const current = Number(db.pragma('user_version', { simple: true })) || 0;
  return current < TOOL_CALL_RESULT_REMOVAL_SCHEMA_VERSION && legacyToolCallResultColumns(db).length > 0;
}

function claimMigration(db: Database, pending?: string): RuntimeOwnershipHandle | null {
  const owner = readRuntimeOwner(db.name);
  if (owner?.pid === process.pid) return null;
  if (owner) throw new ReferenceConversionPendingError(owner.pid, pending);
  return acquireRuntimeOwnership(db.name);
}

function ensureRollbackBackup(
  db: Database,
  conversionPending: boolean,
  resultRemovalPending: boolean,
  target: number,
  keepRollbackCopy?: (db: Database) => boolean,
): void {
  const current = Number(db.pragma('user_version', { simple: true })) || 0;
  if (!hasFileStore(db)) return;
  const identityPending = current < 33 && hasCodexIdentityRowsToMigrate(db);
  // WHY: The v38 repair fills links from stored results of transcripts that may be gone, so the
  // rollback copy is the only way back to the pre-repair rows.
  const spawnRepairPending = current < 38 && target >= 38 && hasPendingClaudeSpawnRepair(db);
  if (!identityPending && !conversionPending && !spawnRepairPending && !resultRemovalPending) return;

  const before = conversionPending ? REFERENCE_ROWS_SCHEMA_VERSION
    : identityPending ? 33
      : spawnRepairPending ? 38
        : TOOL_CALL_RESULT_REMOVAL_SCHEMA_VERSION;
  // WHY: rollback.db may hold the store from before a parser upgrade that stopped partway; it predates
  // this upgrade too, and replacing it would leave only a copy of the half re-parsed store.
  if (fs.existsSync(rollbackCopyPath(db)) && keepRollbackCopy?.(db)) {
    console.error(
      `[migration] kept the existing rollback copy at ${rollbackCopyPath(db)} for the pre-v${before} upgrade: it holds the store `
      + 'from before an unfinished parser upgrade; remove it after verifying service health, migrated data and re-parsed sessions',
    );
    return;
  }
  const backup = writeRollbackCopy(db);
  console.error(
    `[migration] created validated pre-v${before} rollback backup at ${backup.output} (${backup.bytes} bytes); `
    + 'remove it after verifying service health and migrated data',
  );
}

/**
 * Initialize or upgrade the schema while holding SQLite's write slot for the
 * full structural guard pass. This prevents concurrent processes from both
 * observing an additive column as absent and issuing the same ALTER TABLE.
 */
export interface InitSchemaOptions {
  targetVersion?: number;
  keepRollbackCopy?: (db: Database) => boolean;
}

export function initSchema(db = getDb(), options: InitSchemaOptions = {}): void {
  assertSchemaVersionSupported(db);
  if (db.readonly) throw new Error('Cannot initialize the schema on a read-only database');
  const target = options.targetVersion ?? DATA_SCHEMA_VERSION;
  if (hasCurrentSchema(db, target)) return;
  // WHY: SQLite requires foreign_keys to change outside a transaction; recheck the table once the
  // write lock is held.
  ensureTraceQualityExportStateFkFree(db);
  const conversionPending = referenceConversionPending(db, target);
  // WHY: Only the process that owns the store may migrate these rows, and a refused process must not
  // replace rollback.db; claim before the backup.
  const resultRemovalPending = toolCallResultRemovalPending(db, target);
  const claim = conversionPending || resultRemovalPending
    ? claimMigration(db, conversionPending ? undefined : 'tool calls are waiting for duplicate result columns to be removed')
    : null;
  try {
    // WHY: VACUUM INTO cannot run inside a transaction; snapshot and validate rollback.db before rows change.
    ensureRollbackBackup(db, conversionPending, resultRemovalPending, target, options.keepRollbackCopy);
    db.transaction(() => {
      if (!hasCurrentSchema(db, target)) initSchemaLocked(db, target);
    }).immediate();
  } finally {
    claim?.release();
  }
  forgetEventsIndexes(db);
}

// WHY: Indexing raw JSON made formatting keys such as type and text match every message.
const SEARCH_SKIPPED_KEYS = ['type', 'id', 'tool_use_id', 'media_type'];

/** SQL for the searchable text of a stored `messages.content` value. */
function messageSearchText(content: string): string {
  const skipped = SEARCH_SKIPPED_KEYS.map(key => `'${key}'`).join(', ');
  return `CASE WHEN json_valid(${content}) THEN (
      SELECT group_concat(json_tree.value, ' ') FROM json_tree(${content})
      WHERE json_tree.type = 'text' AND (json_tree.key IS NULL OR json_tree.key NOT IN (${skipped})
        OR json_tree.path GLOB '$[[]*].input' OR json_tree.path GLOB '$[[]*].input[.[]*')
    ) ELSE ${content} END`;
}

const MESSAGE_SEARCH_VIEW = `CREATE VIEW messages_search AS SELECT id, ${messageSearchText('content')} AS content FROM messages`;

const MESSAGE_SEARCH_FTS = `CREATE VIRTUAL TABLE messages_fts USING fts5(
  content, content='messages_search', content_rowid='id', tokenize='porter unicode61'
)`;

/**
 * Refill the search index from the messages. FTS5's own 'rebuild' (and the
 * rank-1 'integrity-check') scan the content table from inside the index, where
 * the view's json_tree cannot be opened ("no such table: main.json_tree"), so
 * the text is derived by this statement instead. Lookups by row (snippets,
 * highlights) read the view and work.
 */
export function rebuildMessageSearchIndex(db: Database): void {
  db.exec(`
    INSERT INTO messages_fts(messages_fts) VALUES ('delete-all');
    INSERT INTO messages_fts(rowid, content) SELECT id, ${messageSearchText('content')} FROM messages;
  `);
}

/**
 * The search index's content table is a view that extracts the text, so no
 * text is stored twice, and its triggers derive the same text in SQL, so every
 * writer (and the sqlite3 shell) keeps it in step without a registered
 * function. An index built over the raw JSON is replaced and rebuilt.
 */
function ensureMessageSearchIndex(db: Database): void {
  const stored = (name: string) => (db.prepare('SELECT sql FROM sqlite_master WHERE name = ?')
    .get(name) as { sql: string } | undefined)?.sql;
  const current = messageSearchIsCurrent(stored);
  if (current) return;

  db.exec(`
    DROP TRIGGER IF EXISTS messages_fts_insert;
    DROP TRIGGER IF EXISTS messages_fts_delete;
    DROP TRIGGER IF EXISTS messages_fts_update;
    DROP TABLE IF EXISTS messages_fts;
    DROP VIEW IF EXISTS messages_search;
    ${MESSAGE_SEARCH_VIEW};
    ${MESSAGE_SEARCH_FTS};
    CREATE TRIGGER messages_fts_insert AFTER INSERT ON messages BEGIN
      INSERT INTO messages_fts(rowid, content) VALUES (new.id, ${messageSearchText('new.content')});
    END;
    CREATE TRIGGER messages_fts_delete AFTER DELETE ON messages BEGIN
      INSERT INTO messages_fts(messages_fts, rowid, content) VALUES ('delete', old.id, ${messageSearchText('old.content')});
    END;
    CREATE TRIGGER messages_fts_update AFTER UPDATE OF content ON messages BEGIN
      INSERT INTO messages_fts(messages_fts, rowid, content) VALUES ('delete', old.id, ${messageSearchText('old.content')});
      INSERT INTO messages_fts(rowid, content) VALUES (new.id, ${messageSearchText('new.content')});
    END;
  `);
  rebuildMessageSearchIndex(db);
}

const MESSAGE_SEARCH_TRIGGERS = ['messages_fts_insert', 'messages_fts_delete', 'messages_fts_update'];

function messageSearchIsCurrent(stored: (name: string) => string | undefined): boolean {
  return stored('messages_fts')?.includes("content='messages_search'") === true
    && stored('messages_search') === MESSAGE_SEARCH_VIEW
    && MESSAGE_SEARCH_TRIGGERS.every(name => stored(name) !== undefined);
}

const REQUIRED_SCHEMA_TABLES = [
  'execution_receipts', 'agents', 'sessions', 'events', 'import_state',
  'provider_quotas', 'provider_quota_samples', 'provider_quota_bucket_history',
  'provider_quota_collection_state', 'git_repos', 'git_commits',
  'github_pull_requests', 'github_pull_request_commits', 'github_pull_request_search',
  'claude_session_accounting', 'otel_metrics', 'browsing_sessions', 'messages',
  'pinned_messages', 'insights', 'tool_calls', 'session_context_observations',
  'session_catalog_observation_entries', 'skill_expected_realizations', 'session_expected_skill_realizations',
  'session_turns', 'session_items', 'trace_quality_export_state', 'session_trace_summary',
  'watched_files', 'skill_catalog_snapshots', 'retired_session_aliases',
  'harness_observation_sources', 'harness_observations', 'harness_ingest_outcomes',
];
const REQUIRED_SCHEMA_NAMES = sqlStringList([
  ...REQUIRED_SCHEMA_TABLES, ...MESSAGE_SEARCH_TRIGGERS,
  'messages_search', 'messages_fts', 'idx_bs_file_path', 'idx_events_cost_pending',
  'idx_retired_session_aliases_canonical', 'idx_events_codex_tool_results',
]);

function hasCurrentSchema(db: Database, target: number = DATA_SCHEMA_VERSION): boolean {
  if (Number(db.pragma('user_version', { simple: true })) < target) return false;
  const objects = db.prepare(`
    SELECT name, type, tbl_name, sql FROM sqlite_master WHERE name IN (${REQUIRED_SCHEMA_NAMES})
  `).all() as Array<{ name: string; type: string; tbl_name: string; sql: string }>;
  const byName = new Map(objects.map(object => [object.name, object]));
  const stored = (name: string) => byName.get(name)?.sql;
  const hasIndex = (name: string, table: string) => {
    const index = byName.get(name);
    return index?.type === 'index' && index.tbl_name === table;
  };
  return REQUIRED_SCHEMA_TABLES.every(name => byName.get(name)?.type === 'table')
    && messageSearchIsCurrent(stored)
    && /\bfile_size\s+INTEGER\b/i.test(stored('watched_files') ?? '')
    && /\bparser_version\s+INTEGER\b/i.test(stored('watched_files') ?? '')
    && /\bparser_version\s+INTEGER\b/i.test(stored('import_state') ?? '')
    && /\bsource_ref\s+TEXT\b/i.test(stored('events') ?? '')
    && /\bspeed\s+TEXT\b/i.test(stored('events') ?? '')
    && /\bidentity_observed_at\s+TEXT\b/i.test(stored('provider_quota_collection_state') ?? '')
    && ITEM_REFERENCE_COLUMNS.every(column => new RegExp(`\\b${column}\\s+(INTEGER|TEXT)\\b`, 'i').test(stored('session_items') ?? ''))
    && /\bagent_handle\s+TEXT\b/i.test(stored('browsing_sessions') ?? '')
    && /\blive_status_authoritative\s+INTEGER\b/i.test(stored('browsing_sessions') ?? '')
    && /\bcontext_window_source\s+TEXT\b/i.test(stored('browsing_sessions') ?? '')
    && /\bsubagent_handle\s+TEXT\b/i.test(stored('tool_calls') ?? '')
    && hasIndex('idx_bs_file_path', 'browsing_sessions')
    && hasIndex('idx_events_cost_pending', 'events')
    && hasIndex('idx_retired_session_aliases_canonical', 'retired_session_aliases')
    && hasIndex('idx_events_codex_tool_results', 'events')
    && !hasLegacyExportForeignKeys(stored('trace_quality_export_state'));
}

/**
 * Prepare a database for a read-only CLI command without replaying the full
 * schema DDL on every process. initSchema() advances user_version only after
 * every table/column/index guard and data migration succeeds, so the marker is
 * also the read fast-path boundary. A missing or older database still takes the
 * complete initialization path before any query runs.
 */
export function ensureSchemaForRead(db = getDb()): void {
  assertSchemaVersionSupported(db);
  const current = (db.pragma('user_version', { simple: true }) as number) ?? 0;
  if (current >= READ_COMPATIBLE_SCHEMA_VERSION) return;
  initSchema(db, { targetVersion: READ_COMPATIBLE_SCHEMA_VERSION });
}

/**
 * v30 — provider_quotas.windows_observed_at says when the stored windows were
 * read, so a failed refresh can keep them as stale. A row holding windows was
 * last written by a good read, so its update time is when they were read.
 */
function dateStoredQuotaWindows(db: Database): void {
  const columns = new Set((db.prepare('PRAGMA table_info(provider_quotas)').all() as Array<{ name: string }>)
    .map(col => col.name));
  if (!columns.has('windows_observed_at')) return;
  db.prepare(`
    UPDATE provider_quotas
    SET windows_observed_at = updated_at
    WHERE windows_observed_at IS NULL
      AND (primary_used_percent IS NOT NULL OR secondary_used_percent IS NOT NULL)
  `).run();
}

/**
 * Apply one-shot, idempotent data corrections guarded by PRAGMA user_version.
 * Each runs at most once and is wrapped in a transaction so a crash mid-run
 * cannot leave a partially-migrated table (which would risk double-correction).
 */
export function runDataMigrations(db: Database, target: number = DATA_SCHEMA_VERSION): void {
  const observedVersion = (db.pragma('user_version', { simple: true }) as number) ?? 0;
  if (observedVersion >= target) return;
  suspendModelUseRollup(db);

  // WHY: Another connection may advance the version while this one waits, and the first correction
  // is non-idempotent.
  const run = db.transaction(() => {
    const current = (db.pragma('user_version', { simple: true }) as number) ?? 0;
    if (current >= target) return;
    // WHY: Older repairs use json_extract on data that may still contain malformed JSON.
    if (current < 31 && db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'events'").get()) {
      db.exec(`
        UPDATE events SET payload_truncated = 0 WHERE payload_truncated IS NULL;
        UPDATE events SET metadata = json_quote(CAST(metadata AS TEXT))
          WHERE metadata IS NOT NULL AND json_valid(metadata) = 0;
      `);
    }
    if (current < 1) backfillCacheInclusiveInputTokens(db);
    if (current < 2) backfillOccupancyOnUpgrade(db);
    if (current < 3) invalidateCodexImportsForModelAttribution(db);
    if (current < 4) invalidateSessionFilesForSkillContext(db);
    if (current < 5) deleteLegacyBenchmarkRows(db);
    if (current < 6) deleteOrphanedSessions(db);
    if (current < 10) clearMetricTokenRowEstimates(db);
    if (current < 16) stripStoredInlineImages(db);
    if (current < 18) repairStoredLiveReasoning(db);
    if (current < 19) refreshSessionTitles(db);
    if (current < 20) relabelCodexInstructionItems(db);
    if (current < 22) recountClaudeUserMessages(db);
    if (current < 24) classifyCodexInternalThreads(db);
    if (current < 30) dateStoredQuotaWindows(db);
    if (current < 31) {
      db.exec(`
        DROP INDEX IF EXISTS idx_events_usage_ts;
        DROP INDEX IF EXISTS idx_events_created_at;
        DROP INDEX IF EXISTS idx_events_session_cost;
      `);
    }
    if (current < 33) {
      const stats = migrateCodexRolloutIdentity(db);
      const touched = stats.rolloutsMergedIntoTwin + stats.rolloutsRenamed + stats.duplicateRolloutsRemoved
        + stats.eventsDeleted + stats.eventsRekeyed + stats.sessionsDeleted + stats.sessionsRekeyed;
      if (touched > 0) {
        console.error(
          `[migration] codex native identity: merged=${stats.rolloutsMergedIntoTwin}, renamed=${stats.rolloutsRenamed}, `
          + `deduped=${stats.duplicateRolloutsRemoved}, events_deleted=${stats.eventsDeleted}, events_rekeyed=${stats.eventsRekeyed}`,
        );
      }
    }
    const liveTables = db.prepare("SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN ('session_items', 'session_turns', 'messages')").pluck().get();
    if (current < REFERENCE_ROWS_SCHEMA_VERSION && target >= REFERENCE_ROWS_SCHEMA_VERSION && liveTables === 3) {
      const start = performance.now();
      const stats = convertItemsToReferences(db);
      if (stats.converted > 0 || Object.keys(stats.inline).length > 0) {
        const inline = Object.entries(stats.inline).map(([reason, count]) => `${reason}=${count}`).join(', ') || 'none';
        console.error(
          `[migration] reference rows: converted=${stats.converted}, left inline: ${inline}, `
          + `payload bytes ${stats.payload_bytes_before} -> ${stats.payload_bytes_after}, ${Math.round(performance.now() - start)} ms`,
        );
      }
    }
    if (current < 36 && target >= 36 && db.prepare("SELECT 1 FROM pragma_table_info('tool_calls') WHERE name = 'subagent_session_id'").get()) {
      clearNonSpawnSubagentLinks(db);
    }
    if (current < 38 && target >= 38 && db.prepare("SELECT 1 FROM pragma_table_info('tool_calls') WHERE name = 'subagent_handle'").get()) {
      repairClaudeSpawnLinks(db);
    }
    if (current < TOOL_CALL_RESULT_REMOVAL_SCHEMA_VERSION && target >= TOOL_CALL_RESULT_REMOVAL_SCHEMA_VERSION) {
      for (const column of legacyToolCallResultColumns(db)) db.exec(`ALTER TABLE tool_calls DROP COLUMN ${column}`);
    }
    db.pragma(`user_version = ${target}`);
  });
  run.immediate();
}

/**
 * v36 — Claude's link extraction once took any `agent-…` string in a call's
 * input for a subagent id, so a question offering an option of that shape was
 * linked to a session that never existed. Only calls that start a subagent
 * carry links now. A re-parse corrects sessions whose transcripts remain; this
 * clears the rest.
 */
function clearNonSpawnSubagentLinks(db: Database): void {
  db.prepare(`
    UPDATE tool_calls SET subagent_session_id = NULL
    WHERE subagent_session_id IS NOT NULL AND tool_name NOT IN (${SUBAGENT_SPAWN_TOOLS.map(() => '?').join(', ')})
  `).run(...SUBAGENT_SPAWN_TOOLS);
}

/**
 * v24 — Codex runs approval reviews and app jobs (titles, catch-ups, memory
 * consolidation) as threads of their own, which OTEL reports like any session.
 * A review sends no prompt, and a job's prompt often passed the metadata cap,
 * which dropped the text that marks it, so both counted as sessions someone
 * started. Mark them internal: a review exactly, by its model, on both its
 * OTEL row and any rollout row (the one the session list shows); a job by what
 * is left, an OTEL-only thread whose prompt was cut away and that saved no
 * rollout, as every session someone ran does.
 */
function classifyCodexInternalThreads(db: Database): void {
  const tables = new Set((db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('browsing_sessions', 'messages', 'events')",
  ).all() as Array<{ name: string }>).map(row => row.name));
  if (tables.size < 3) return;
  const sessionColumns = new Set((db.prepare('PRAGMA table_info(browsing_sessions)').all() as Array<{ name: string }>)
    .map(col => col.name));
  if (!sessionColumns.has('relationship_type') || !sessionColumns.has('integration_mode')) return;

  const marked = db.prepare(`
    UPDATE browsing_sessions SET relationship_type = 'internal'
    WHERE agent = 'codex' AND relationship_type IS NULL AND (
      EXISTS (SELECT 1 FROM events e WHERE e.session_id = browsing_sessions.id AND e.model = ?)
      OR (
        -- A review's rollout row: its events are keyed by the native UUID.
        integration_mode = 'codex-jsonl' AND id GLOB 'rollout-*'
        AND EXISTS (SELECT 1 FROM events e WHERE e.session_id = lower(substr(browsing_sessions.id, -36)) AND e.model = ?)
      )
      OR (
        integration_mode = 'codex-otel'
        AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.session_id = browsing_sessions.id)
        AND NOT EXISTS (
          SELECT 1 FROM browsing_sessions twin
          WHERE twin.agent = 'codex' AND twin.id GLOB 'rollout-*' AND lower(substr(twin.id, -36)) = lower(browsing_sessions.id)
        )
        AND EXISTS (
          SELECT 1 FROM events e WHERE e.session_id = browsing_sessions.id AND e.event_type = 'user_prompt'
            AND json_extract(e.metadata, '$._truncated') IS NOT NULL AND json_extract(e.metadata, '$.message') IS NULL
        )
        AND NOT EXISTS (
          SELECT 1 FROM events e WHERE e.session_id = browsing_sessions.id AND e.event_type = 'user_prompt'
            AND json_extract(e.metadata, '$.message') IS NOT NULL
        )
      )
    )
  `).run(CODEX_AUTO_REVIEW_MODEL, CODEX_AUTO_REVIEW_MODEL).changes;
  if (marked > 0) console.error(`[migration] marked ${marked} Codex review or app-job thread(s) internal`);
}

/**
 * v22 — the Claude parser counted every user-role line as a user message, and
 * Claude Code returns each tool result to the model as one, so most of a
 * session's "user messages" were tool results. The parser now counts only lines
 * carrying something other than tool results; recount stored sessions from
 * their messages by the same rule.
 */
function recountClaudeUserMessages(db: Database): void {
  const tables = new Set((db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('browsing_sessions', 'messages')",
  ).all() as Array<{ name: string }>).map(row => row.name));
  if (!tables.has('browsing_sessions') || !tables.has('messages')) return;

  const changed = db.prepare(`
    UPDATE browsing_sessions
    SET user_message_count = (
      SELECT COUNT(*) FROM messages m
      WHERE m.session_id = browsing_sessions.id AND m.role = 'user'
        AND json_valid(m.content)
        AND EXISTS (
          SELECT 1 FROM json_each(m.content) block
          WHERE COALESCE(json_extract(block.value, '$.type'), '') != 'tool_result'
        )
    )
    WHERE agent = 'claude' AND integration_mode = 'claude-jsonl'
  `).run().changes;
  if (changed > 0) console.error(`[migration] recounted user messages for ${changed} Claude session(s)`);
}

/**
 * v20 — the Codex live sync projected every non-user message as the assistant,
 * so the instructions Codex injects as developer-role messages read as
 * assistant replies. Relabel those items `instructions`, matching each Codex
 * turn (`codex-message:<ordinal>`) to its stored message, and apply the current
 * prompt capture policy, which now governs them. Trace summaries count item
 * kinds; `SESSION_TRACE_SUMMARY_VERSION` re-derives them after this.
 */
function relabelCodexInstructionItems(db: Database): void {
  const tables = new Set((db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('messages', 'session_items', 'session_turns')",
  ).all() as Array<{ name: string }>).map(row => row.name));
  if (!tables.has('session_items') || !tables.has('session_turns') || !tables.has('messages')) return;

  const rows = db.prepare(`
    SELECT si.id, si.payload_json
    FROM session_items si
    JOIN session_turns st ON st.id = si.turn_id
    JOIN messages m ON m.session_id = st.session_id
      AND m.ordinal = CAST(substr(st.source_turn_id, length('codex-message:') + 1) AS INTEGER)
    WHERE st.source_turn_id LIKE 'codex-message:%'
      AND m.role = 'developer'
      AND si.kind = 'assistant_message'
  `).all() as Array<{ id: number; payload_json: string }>;
  if (rows.length === 0) return;

  const policy = {
    capturePrompts: config.live.capture.prompts,
    captureReasoning: config.live.capture.reasoning,
    captureToolArguments: config.live.capture.toolArguments,
    diffPayloadMaxBytes: config.live.diffPayloadMaxBytes,
  };
  const relabel = db.prepare("UPDATE session_items SET kind = 'instructions', payload_json = ? WHERE id = ?");
  for (const row of rows) {
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(row.payload_json) as Record<string, unknown>;
    } catch {
      payload = {};
    }
    const item = applyLivePrivacyPolicy({ kind: 'instructions', payload }, policy);
    relabel.run(JSON.stringify(item.payload), row.id);
  }
}

/**
 * v19 — session titles. Parsers now skip the context harnesses inject ahead of
 * a session's first prompt, keep Claude Code's ai-title and subagent task
 * names, and link a Claude subagent to its parent. Flag every Claude and Codex
 * transcript for one reparse, which normal startup sync performs. Rows that can
 * no longer be reparsed are corrected here: a Claude subagent's parent is the
 * session folder its transcript sits in, and a Codex app job thread, which
 * leaves only telemetry, is marked internal by its prompt.
 */
function refreshSessionTitles(db: Database): void {
  const columns = new Set((db.prepare('PRAGMA table_info(browsing_sessions)').all() as Array<{ name: string }>)
    .map(col => col.name));
  if (!['agent', 'file_path', 'first_message', 'parent_session_id', 'relationship_type'].every(col => columns.has(col))) {
    return;
  }
  const hasWatchedFiles = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'watched_files'").get();
  const flagged = hasWatchedFiles ? db.prepare(`
    UPDATE watched_files
    SET file_hash = '${REPARSE_REQUESTED_HASH}'
    WHERE file_path IN (
      SELECT file_path FROM browsing_sessions
      WHERE agent IN ('claude', 'codex') AND file_path IS NOT NULL
    )
  `).run().changes : 0;

  const setParent = db.prepare('UPDATE browsing_sessions SET parent_session_id = ? WHERE id = ?');
  let linked = 0;
  for (const row of db.prepare(`
    SELECT id, file_path FROM browsing_sessions
    WHERE agent = 'claude' AND relationship_type = 'subagent' AND parent_session_id IS NULL
      AND file_path IS NOT NULL
  `).all() as Array<{ id: string; file_path: string }>) {
    const folder = path.dirname(row.file_path);
    if (path.basename(folder) !== 'subagents') continue;
    setParent.run(path.basename(path.dirname(folder)), row.id);
    linked++;
  }

  const markInternal = db.prepare("UPDATE browsing_sessions SET relationship_type = 'internal' WHERE id = ?");
  let internal = 0;
  for (const row of db.prepare(`
    SELECT id, first_message FROM browsing_sessions
    WHERE agent = 'codex' AND relationship_type IS NULL AND first_message IS NOT NULL
      AND file_path IS NULL
  `).all() as Array<{ id: string; first_message: string }>) {
    if (!isCodexAppJobPrompt(row.first_message)) continue;
    markInternal.run(row.id);
    internal++;
  }

  if (flagged + linked + internal > 0) {
    console.error(`[migration] session titles: flagged ${flagged} transcript(s) for reparse, `
      + `linked ${linked} subagent(s), marked ${internal} Codex app job(s) internal`);
  }
}

/**
 * v18 — the live normalizer read a Claude thinking block's raw `thinking`
 * field, while the parsers store its text under `text`, so every stored
 * reasoning item has an empty text. Restore the text from the stored transcript
 * message where the block recorded one, under the current capture policy, and
 * delete the rest: Claude Code often records a thinking block with its text left
 * out, and such an item has nothing to show. Only items whose payload is an
 * empty text (no redaction or other field) are touched. Trace summaries count
 * these items; `SESSION_TRACE_SUMMARY_VERSION` re-derives them after this.
 */
function repairStoredLiveReasoning(db: Database): void {
  const tables = new Set((db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('messages', 'session_items', 'session_turns')",
  ).all() as Array<{ name: string }>).map(row => row.name));
  if (!tables.has('session_items') || !tables.has('session_turns') || !tables.has('messages')) return;

  const emptyItems = db.prepare(`
    SELECT si.id, si.session_id, si.turn_id, st.source_turn_id
    FROM session_items si
    LEFT JOIN session_turns st ON st.id = si.turn_id
    WHERE si.kind = 'reasoning'
      AND TRIM(COALESCE(json_extract(si.payload_json, '$.text'), '')) = ''
      AND NOT EXISTS (
        SELECT 1 FROM json_each(si.payload_json) WHERE key NOT IN ('text', 'item_type')
      )
    ORDER BY si.turn_id, si.ordinal, si.id
  `).all() as Array<{ id: number; session_id: string; turn_id: number | null; source_turn_id: string | null }>;
  if (emptyItems.length === 0) return;

  const turnReasoningCount = db.prepare(
    "SELECT COUNT(*) AS c FROM session_items WHERE turn_id = ? AND kind = 'reasoning'",
  );
  const messageContent = db.prepare('SELECT content FROM messages WHERE session_id = ? AND ordinal = ?');
  const update = db.prepare('UPDATE session_items SET payload_json = ? WHERE id = ?');
  const remove = db.prepare('DELETE FROM session_items WHERE id = ?');
  const removeEmptyTurn = db.prepare(`
    DELETE FROM session_turns
    WHERE id = ? AND NOT EXISTS (SELECT 1 FROM session_items WHERE turn_id = session_turns.id)
  `);
  const policy = {
    capturePrompts: config.live.capture.prompts,
    captureReasoning: config.live.capture.reasoning,
    captureToolArguments: config.live.capture.toolArguments,
    diffPayloadMaxBytes: config.live.diffPayloadMaxBytes,
  };

  // WHY: The adapter emitted reasoning items in block order, allowing them to be paired with the
  // original thinking blocks.
  const thinkingTexts = (sessionId: string, sourceTurnId: string | null): string[] | null => {
    const match = /^claude-message:(\d+)$/.exec(sourceTurnId ?? '');
    if (!match) return null;
    const row = messageContent.get(sessionId, Number(match[1])) as { content: string } | undefined;
    if (!row) return null;
    try {
      const blocks = JSON.parse(row.content) as Array<{ type?: string; text?: string; thinking?: string }>;
      if (!Array.isArray(blocks)) return null;
      return blocks.filter(block => block?.type === 'thinking').map(block => block.text ?? block.thinking ?? '');
    } catch {
      return null;
    }
  };

  let index = 0;
  while (index < emptyItems.length) {
    const turnId = emptyItems[index].turn_id;
    let end = index + 1;
    while (end < emptyItems.length && turnId !== null && emptyItems[end].turn_id === turnId) end += 1;
    const group = emptyItems.slice(index, end);
    index = end;

    const texts = turnId === null ? null : thinkingTexts(group[0].session_id, group[0].source_turn_id);
    const total = turnId === null ? -1 : (turnReasoningCount.get(turnId) as { c: number }).c;
    const paired = texts !== null && texts.length === group.length && total === group.length;
    group.forEach((item, position) => {
      const restored = paired
        ? normalizeClaudeBlock('assistant', { type: 'thinking', text: texts[position] })
        : null;
      if (restored) {
        update.run(JSON.stringify(applyLivePrivacyPolicy(restored, policy).payload), item.id);
      } else {
        remove.run(item.id);
      }
    });
    if (turnId !== null) removeEmptyTurn.run(turnId);
  }
}

/**
 * v16 — replace inline base64 image data in stored transcript and tool-call rows
 * with the descriptor the parsers now write (see `stripInlineImages`). Nothing renders
 * stored images; their base64 was a large share of message text and of the
 * search index, which the messages trigger updates as each row changes. The
 * pages freed stay in the file until the database is compacted.
 */
function stripStoredInlineImages(db: Database): void {
  const tables = new Set((db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('messages', 'session_items', 'tool_calls')",
  ).all() as Array<{ name: string }>).map(row => row.name));
  if (tables.has('messages')) {
    const update = db.prepare('UPDATE messages SET content = ?, content_length = ? WHERE id = ?');
    const rows = db.prepare("SELECT id, content FROM messages WHERE content LIKE '%base64%'").all() as Array<{ id: number; content: string }>;
    for (const row of rows) {
      const content = stripInlineImages(row.content);
      if (content !== row.content) update.run(content, content.length, row.id);
    }
  }
  if (tables.has('session_items')) {
    const update = db.prepare('UPDATE session_items SET payload_json = ? WHERE id = ?');
    const rows = db.prepare("SELECT id, payload_json FROM session_items WHERE payload_json LIKE '%base64%'").all() as Array<{ id: number; payload_json: string }>;
    for (const row of rows) {
      const payload = stripInlineImages(row.payload_json);
      if (payload !== row.payload_json) update.run(payload, row.id);
    }
  }
  if (tables.has('tool_calls')) {
    const update = db.prepare('UPDATE tool_calls SET input_json = ? WHERE id = ?');
    const rows = db.prepare(
      "SELECT id, input_json FROM tool_calls WHERE input_json LIKE '%base64%'",
    ).all() as Array<{ id: number; input_json: string }>;
    for (const row of rows) {
      const input = stripInlineImages(row.input_json);
      if (input !== row.input_json) update.run(input, row.id);
    }
  }
}

/**
 * v10 — Claude Code exports token counts and cost as separate metrics, and each
 * became its own synthetic event. The token rows were also priced from our
 * tables, so the same usage was billed once as Claude's reported cost and again
 * as our estimate. Clear the estimate only where the reported cost is there: a
 * cost-metric row for the same session and model from the same export (stored
 * within seconds). A token-only export keeps its estimate, its only cost.
 */
function clearMetricTokenRowEstimates(db: Database): void {
  const hasEvents = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'events'"
  ).get();
  if (!hasEvents) return;
  const result = db.prepare(`
    UPDATE events SET cost_usd = 0, cost_source = 'reported'
    WHERE source = 'otel'
      AND json_extract(metadata, '$._source') = 'otel_metric'
      AND (tokens_in > 0 OR tokens_out > 0 OR cache_read_tokens > 0 OR cache_write_tokens > 0)
      AND cost_usd IS NOT NULL AND cost_usd != 0
      AND EXISTS (
        SELECT 1 FROM events cost_row
        WHERE cost_row.session_id = events.session_id
          AND cost_row.model IS events.model
          AND cost_row.source = 'otel'
          AND json_extract(cost_row.metadata, '$._source') = 'otel_metric'
          AND cost_row.tokens_in = 0 AND cost_row.tokens_out = 0
          AND COALESCE(cost_row.cache_read_tokens, 0) = 0 AND COALESCE(cost_row.cache_write_tokens, 0) = 0
          AND cost_row.cost_usd > 0
          AND ABS(julianday(cost_row.created_at) - julianday(events.created_at)) * 86400 <= 5
      )
  `).run();
  if (result.changes > 0) {
    console.error(`[migration] metric token rows: cleared ${result.changes} double-billed cost estimate(s)`);
  }
}

/**
 * v5 — benchmark events were briefly keyed on the bare `run_id` before the
 * importer began namespacing them as `${study_id}::${run_id}`. Those legacy rows
 * carry no `study_id` (the importer now always sets one), so re-importing a file
 * inserts a fresh namespaced row *alongside* the orphan rather than replacing it,
 * and `include_benchmark` usage would count both — doubling tokens and cost while
 * the orphan stays invisible to the study queries (which require `study_id`).
 * These rows exist only in pre-release dev DBs; drop them so a re-import restores
 * each study cleanly under the namespaced key.
 */
/**
 * v6 — the v5 cleanup deletes legacy benchmark *events* but leaves their
 * `sessions` rows behind. `sessions` is written only by `upsertSession` (from
 * `insertEvent`), so every session row is created alongside an event; a session
 * with zero events can therefore only be one whose events were deleted — i.e. a
 * v5-orphaned benchmark cell. Left in place they still inflate the lifetime
 * `total_sessions` tally (there is no benchmark event left to correlate against).
 * Sweep event-less session rows. Runs as its own version so it also repairs DBs
 * that already advanced to v5 with the events-only delete.
 */
function deleteOrphanedSessions(db: Database): void {
  const hasSessions = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sessions'"
  ).get();
  const hasEvents = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'events'"
  ).get();
  if (!hasSessions || !hasEvents) return;
  const result = db.prepare(`
    DELETE FROM sessions
    WHERE NOT EXISTS (SELECT 1 FROM events e WHERE e.session_id = sessions.id)
  `).run();
  if (result.changes > 0) {
    console.error(`[migration] orphaned sessions: removed ${result.changes} event-less session row(s)`);
  }
}

function deleteLegacyBenchmarkRows(db: Database): void {
  const hasEvents = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'events'"
  ).get();
  if (!hasEvents) return;
  const result = db.prepare(
    "DELETE FROM events WHERE source = 'benchmark' AND study_id IS NULL"
  ).run();
  if (result.changes > 0) {
    console.error(`[migration] benchmark namespacing: removed ${result.changes} pre-namespacing benchmark row(s)`);
  }
}

/**
 * v4 — ordered skill-context observations are projected from source session
 * files. Clear only already-associated Claude/Codex watcher hashes so normal
 * startup reparses each eligible file once.
 */
function invalidateSessionFilesForSkillContext(db: Database): void {
  const result = db.prepare(`
    UPDATE watched_files
    SET file_hash = '${REPARSE_REQUESTED_HASH}'
    WHERE file_path IN (
      SELECT file_path
      FROM browsing_sessions
      WHERE agent IN ('claude', 'codex')
        AND file_path IS NOT NULL
    )
  `).run();

  if (result.changes > 0) {
    console.error(`[migration] skill context: flagged ${result.changes} session file(s) for reparse`);
  }
}

/**
 * v3 — Codex JSONL now carries an authoritative model on each turn_context.
 * Older imports used the current config.toml model for every historical event.
 * Invalidate the event-import hashes once so normal auto-import reparses those
 * files; the duplicate-refresh path updates only events backed by an explicit
 * turn_context, leaving legacy config-only logs untouched.
 */
function invalidateCodexImportsForModelAttribution(db: Database): void {
  const result = db.prepare(`
    UPDATE import_state
    SET file_hash = '${REPARSE_REQUESTED_HASH}'
    WHERE source = 'codex'
  `).run();

  if (result.changes > 0) {
    console.error(`[migration] Codex model attribution: flagged ${result.changes} event import file(s) for refresh`);
  }
}

/**
 * v2 — Backfill context-window occupancy for sessions synced before the gauge
 * shipped. The gauge writes occupancy inside `insertParsedSession`, but the
 * watcher skips files whose hash is unchanged, so pre-existing idle Claude/Codex
 * sessions in an upgraded database would otherwise never populate. Invalidate
 * their `watched_files` hash once so the next startup sync reparses them and
 * fills the occupancy columns; already-populated sessions and non-live agents
 * (Antigravity is always null) are left alone. This is DB-only and cheap — the
 * actual reparse cost is deferred to the watcher's normal startup pass. The
 * version-counter guard makes it run exactly once, so genuinely-null sessions
 * (no usage) are re-parsed at most one extra time rather than on every boot.
 */
function backfillOccupancyOnUpgrade(db: Database): void {
  const result = db.prepare(`
    UPDATE watched_files
    SET file_hash = '${REPARSE_REQUESTED_HASH}'
    WHERE file_path IN (
      SELECT file_path FROM browsing_sessions
      WHERE agent IN ('claude', 'codex')
        AND context_used_tokens IS NULL
        AND file_path IS NOT NULL
    )
  `).run();

  if (result.changes > 0) {
    console.error(`[migration] occupancy backfill: flagged ${result.changes} session file(s) for reparse`);
  }
}

/**
 * v1 — Repair historical OpenAI/Codex events that stored `tokens_in` as a
 * cache-inclusive figure. Those rows billed the cached bulk at the full input
 * rate (often ~10x the cache-read rate), massively overstating Codex spend.
 * Re-normalize `tokens_in` to the uncached remainder and recompute `cost_usd`.
 * Anthropic rows already store net input and are left untouched.
 */
function backfillCacheInclusiveInputTokens(db: Database): void {
  const rows = db.prepare(`
    SELECT id, model, tokens_in, tokens_out, cache_read_tokens, cache_write_tokens,
           created_at, client_timestamp
    FROM events
    WHERE model IS NOT NULL AND cache_read_tokens > 0
  `).all() as Array<{
    id: number;
    model: string;
    tokens_in: number;
    tokens_out: number;
    cache_read_tokens: number;
    cache_write_tokens: number;
    created_at: string;
    client_timestamp: string | null;
  }>;

  const update = db.prepare('UPDATE events SET tokens_in = ?, cost_usd = ? WHERE id = ?');
  let corrected = 0;

  // WHY: This correction changes existing values and is safe only behind the transaction's one-time
  // version guard.
  for (const row of rows) {
    const provider = pricingRegistry.resolve(row.model)?.pricing.provider;
    // WHY: OpenAI and Google usage reports include cache reads in input totals, while Anthropic
    // already reports net input.
    if (provider !== 'openai' && provider !== 'google') continue;

    const netIn = Math.max(0, row.tokens_in - row.cache_read_tokens);
    if (netIn === row.tokens_in) continue;

    const cost = pricingRegistry.calculate(row.model, {
      input: netIn,
      output: row.tokens_out,
      cacheRead: row.cache_read_tokens,
      cacheWrite: row.cache_write_tokens,
    }, storedEventPricingInstant(row));
    update.run(netIn, cost, row.id);
    corrected++;
  }

  if (corrected > 0) {
    console.error(`[migration] cache-inclusive input fix: corrected ${corrected} OpenAI/Codex events`);
  }
}
