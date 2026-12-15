import type { Database } from 'better-sqlite3';

// WHY: Read-only commands also open stores the server has not upgraded yet, which lack the column.
export function eventSpeedExpr(db: Database, alias?: string): string {
  const exists = db.prepare("SELECT 1 FROM pragma_table_info('events') WHERE name = 'speed'").get() !== undefined;
  if (!exists) return 'NULL';
  return alias ? `${alias}.speed` : 'speed';
}
