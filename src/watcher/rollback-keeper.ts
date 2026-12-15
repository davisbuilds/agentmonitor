import type Database from 'better-sqlite3';
import { HARNESS_ADAPTERS } from '../harnesses/registry.js';
import type { HarnessDiscoveryOptions } from '../harnesses/types.js';
import { parserUpgradeHoldsRollbackCopy } from './index.js';

export function keepUnfinishedParserUpgradeRollback(discovery: HarnessDiscoveryOptions): (db: Database.Database) => boolean {
  return db => parserUpgradeHoldsRollbackCopy(db, HARNESS_ADAPTERS.map(adapter => ({
    files: adapter.discoverSessionFiles(discovery),
    parserVersion: adapter.watcherParserVersion,
    importFiles: adapter.discoverImportFiles(discovery),
    importParserVersion: adapter.importParserVersion,
  })));
}
