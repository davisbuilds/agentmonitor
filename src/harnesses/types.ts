import type Database from 'better-sqlite3';
import type { createConfig } from '../config.js';
import type { IntegrationMode } from '../contracts/integration-modes.js';
import type { EventRow } from '../db/queries.js';
import type { SqliteReadRetryOptions } from '../import/antigravity/sqlite.js';
import type { ImportFileResult } from '../import/shared.js';
import type { ProjectionFidelity } from '../live/projector.js';
import type { SyncSessionOutcome, SyncStats } from '../watcher/index.js';

export type HarnessId = 'claude' | 'codex' | 'antigravity';

export type HarnessRuntimeConfig = Pick<ReturnType<typeof createConfig>, 'claudeDir'>;

export interface HarnessRootOverrides {
  claudeDir?: string;
  codexDir?: string;
  codexHome?: string;
  antigravityDir?: string;
  antigravityDirs?: readonly string[];
}

export interface HarnessDiscoveryOptions extends HarnessRootOverrides {
  excludePatterns?: string[];
  runtimeConfig?: HarnessRuntimeConfig;
}

export interface HarnessImportOptions extends HarnessDiscoveryOptions {
  from?: Date;
  to?: Date;
  dryRun?: boolean;
  force?: boolean;
  parserVersion?: number;
}

export interface HarnessAsyncImportOptions extends HarnessImportOptions {
  signal?: AbortSignal;
  coordinateWithWatcher?: boolean;
}

export interface HarnessSyncOptions extends HarnessDiscoveryOptions {
  force?: boolean;
  parserVersion?: number;
  importParserVersion?: number;
  sqliteReadOptions?: SqliteReadRetryOptions;
  onOutcome?: (filePath: string, outcome: SyncSessionOutcome) => void;
}

export interface HarnessAsyncSyncOptions extends HarnessSyncOptions {
  signal?: AbortSignal;
}

export interface HarnessWatchContext {
  rootDir: string;
  rootDirs?: readonly string[];
  excludePatterns: string[];
  onFileChange: (filePath: string) => void;
  onLateAttachSweep?: () => void;
  isActive: () => boolean;
}

export interface HarnessWatcherHandle {
  watchedTargets(): string[];
  waitForReady(signal: AbortSignal): Promise<void>;
  ensureAttached?(options?: { syncExisting?: boolean }): boolean;
  close(): Promise<void>;
}

export interface LiveProjectionUpdate {
  session_id: string;
  integration_mode: string;
  fidelity: ProjectionFidelity;
  live_status: string;
  last_item_at: string | null;
  inserted_turns: number;
  inserted_items: number;
  reset: boolean;
}

export interface HarnessAdapter {
  readonly id: HarnessId;
  readonly eventAgentType: string;
  readonly importSource: string;
  readonly importParserVersion: number;
  readonly watcherParserVersion: number;
  readonly watcherImportsEvents: boolean;
  readonly defaultIntegrationMode: IntegrationMode;
  readonly defaultFidelity: ProjectionFidelity;
  resolveRootDir(overrides?: HarnessRootOverrides, runtimeConfig?: HarnessRuntimeConfig): string;
  resolveRootDirs?(overrides?: HarnessRootOverrides, runtimeConfig?: HarnessRuntimeConfig): string[];
  discoverImportFiles(options?: HarnessDiscoveryOptions): string[];
  discoverSessionFiles(options?: HarnessDiscoveryOptions): string[];
  importAll(db: Database.Database, options?: HarnessImportOptions): ImportFileResult[];
  importAllAsync(db: Database.Database, options?: HarnessAsyncImportOptions): Promise<ImportFileResult[]>;
  syncFile(
    db: Database.Database,
    filePath: string,
    options?: {
      force?: boolean;
      parserVersion?: number;
      importParserVersion?: number;
      excludePatterns?: string[];
      sqliteReadOptions?: SqliteReadRetryOptions;
    },
  ): SyncSessionOutcome;
  syncAll(db: Database.Database, options?: HarnessSyncOptions): SyncStats;
  syncAllAsync(db: Database.Database, options?: HarnessAsyncSyncOptions): Promise<SyncStats>;
  afterManualSync?(db: Database.Database): Record<string, unknown> | undefined;
  createWatchers(ctx: HarnessWatchContext): HarnessWatcherHandle;
  isSweepBusy?(): boolean;
  sessionIdFromFilePath(filePath: string): string;
  onEventIngested?(db: Database.Database, row: EventRow): LiveProjectionUpdate | null | void;
}
