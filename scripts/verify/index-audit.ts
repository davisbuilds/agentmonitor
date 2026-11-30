import type Database from 'better-sqlite3';
import { planFlags, type PlanFlag } from './plan-flags.js';

/**
 * Which indexes on a table the app's statements still need. Without
 * sqlite_stat1 (the app never runs ANALYZE) SQLite plans from the schema and
 * fixed estimates, not the data, so plans can be compared on an empty copy of
 * the schema; the caller confirms that against the real database.
 */

/** Where a statement came from: run by a test, explained by a plan test, or read by an app route. */
export type StatementOrigin = 'test_run' | 'plan_test' | 'route';

export interface AuditStatement { sql: string; params: unknown[] | null; origins?: StatementOrigin[] }

export type Regression = PlanFlag | 'fewer_index_terms' | 'loses_search_column' | 'automatic_index' | 'statement_fails' | 'loses_partial_filter';

export interface IndexVerdict {
  name: string;
  unique: boolean;
  /** Statements whose plan uses the index. */
  users: number;
  /**
   * unused: no plan uses it and none changes for the worse without it.
   * needed: some plan gets worse without it, even one that never names it
   * (a partial index's predicate can steer the planner).
   */
  verdict: 'constraint' | 'unused' | 'replaceable' | 'needed';
  /** Indexes the users' plans switch to when this one is dropped alone. */
  replacements: string[];
  regressions: Array<{ sql: string; before: string[]; after: string[]; regressions: Regression[]; origins: StatementOrigin[] }>;
  /**
   * Needed only by statements a plan test explains and nothing runs: the test
   * may pin a query shape the product no longer issues.
   */
  plan_tests_only: boolean;
}

/** Recreate a database's schema, without its rows, on an empty connection. */
export function replicateSchema(source: Database.Database, target: Database.Database) {
  const shadow = new Set((source.prepare(`SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'shadow'`).all() as Array<{ name: string }>).map(row => row.name));
  const rows = source.prepare(`
    SELECT type, name, sql FROM sqlite_master
    WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
    ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 WHEN 'view' THEN 2 ELSE 3 END, rowid
  `).all() as Array<{ type: string; name: string; sql: string }>;
  for (const row of rows) if (!shadow.has(row.name)) target.exec(row.sql);
}

/** Bind recorded parameters, or nulls when they were not recorded. */
function bind(db: Database.Database, sql: string, params: unknown[] | null) {
  const statement = db.prepare(`EXPLAIN QUERY PLAN ${sql}`);
  if (params) return statement.all(...params);
  const count = (sql.match(/\?/g) ?? []).length;
  return statement.all(...Array.from({ length: count }, () => null));
}

export function explain(db: Database.Database, statement: AuditStatement): string[] {
  return (bind(db, statement.sql, statement.params) as Array<{ detail: string }>).map(row => row.detail);
}

export function indexesInPlan(plan: string[]): string[] {
  const names = new Set<string>();
  for (const step of plan) for (const match of step.matchAll(/USING (?:COVERING )?INDEX (\S+)/g)) names.add(match[1]);
  return [...names];
}

/**
 * Indexed search terms per table, by the column each constrains:
 * "(agent_type=? AND created_at>?)" searches agent_type and created_at.
 */
function indexTerms(plan: string[]): Map<string, Set<string>> {
  const terms = new Map<string, Set<string>>();
  for (const step of plan) {
    const match = /^SEARCH (\w+)(?: AS \w+)? USING (?:COVERING |INTEGER PRIMARY KEY |PRIMARY KEY )?(?:INDEX \S+ )?\((.*)\)$/.exec(step);
    if (!match) continue;
    const columns = terms.get(match[1]) ?? new Set<string>();
    for (const term of match[2].split(' AND ')) columns.add(/^(<expr>|[\w.]+)/.exec(term)?.[1] ?? term);
    terms.set(match[1], columns);
  }
  return terms;
}

/** Names of a table's indexes, and which of them are partial (CREATE INDEX ... WHERE). */
export interface TableIndexes {
  all: Set<string>;
  partial: Set<string>;
  candidatePartial?: Set<string>;
}

function countPlanIssues(sql: string, plan: string[]) {
  const issues = new Map<string, { flag: Regression; count: number }>();
  for (const step of plan) {
    const flags: Regression[] = planFlags(sql, [step]);
    if (/\bAUTOMATIC\b.*\bINDEX\b/.test(step)) flags.push('automatic_index');
    const target = /^(?:SEARCH|SCAN) (\w+)/.exec(step)?.[1] ?? step;
    for (const flag of flags) {
      const key = `${flag}:${target}`;
      issues.set(key, { flag, count: (issues.get(key)?.count ?? 0) + 1 });
    }
  }
  return issues;
}

/**
 * What got worse from one plan to the next: a new plan hint, an index SQLite
 * must build for each run, a search on fewer indexed terms or that no longer
 * constrains a column it did (study_id=? traded for source=? has as many terms
 * but matches far more rows), or a partial index traded for a full one, which
 * keeps its search terms but visits every row the partial predicate skipped.
 */
export function regressions(sql: string, before: string[], after: string[], indexes: TableIndexes[] = []): Regression[] {
  if (before.length === after.length && before.every((step, i) => step === after[i])
      && !indexes.some(table => table.candidatePartial)) return [];
  const previous = countPlanIssues(sql, before);
  const current = countPlanIssues(sql, after);
  const found = new Set<Regression>();
  for (const [key, { flag, count }] of current) {
    if (count > (previous.get(key)?.count ?? 0)) found.add(flag);
  }
  const termsBefore = indexTerms(before);
  const termsAfter = indexTerms(after);
  for (const [table, columns] of termsBefore) {
    const after = termsAfter.get(table) ?? new Set<string>();
    if (after.size < columns.size) found.add('fewer_index_terms');
    else if ([...columns].some(column => !after.has(column))) found.add('loses_search_column');
    if (found.has('fewer_index_terms') || found.has('loses_search_column')) break;
  }
  const usedBefore = indexesInPlan(before);
  const usedAfter = indexesInPlan(after);
  if (indexes.some(table => {
    const candidatePartial = table.candidatePartial ?? table.partial;
    return usedBefore.some(name => table.partial.has(name) && (!usedAfter.includes(name) || !candidatePartial.has(name)))
      && usedAfter.some(name => table.all.has(name) && !candidatePartial.has(name));
  })) found.add('loses_partial_filter');
  return [...found];
}

/** A statement that names the index (INDEXED BY) no longer prepares without it. */
function planOrFailure(db: Database.Database, statement: AuditStatement): string[] | null {
  try { return explain(db, statement); } catch { return null; }
}

function compare(statement: AuditStatement, before: string[], after: string[] | null, indexes: TableIndexes[] = []): Regression[] {
  return after ? regressions(statement.sql, before, after, indexes) : ['statement_fails'];
}

interface IndexChange { drop: string[]; create?: string }

function withIndexChange<T>(db: Database.Database, { drop, create }: IndexChange, run: () => T): T {
  db.exec('BEGIN');
  try {
    for (const name of drop) db.exec(`DROP INDEX "${name.replaceAll('"', '""')}"`);
    if (create) db.prepare(create).run();
    return run();
  } finally { db.exec('ROLLBACK'); }
}

const preview = (sql: string) => sql.replace(/\s+/g, ' ').trim().slice(0, 300);

function firstRegression(
  db: Database.Database,
  statements: AuditStatement[],
  baseline: string[][],
  indexes: TableIndexes[] = [],
): { sql: string; regressions: Regression[] } | null {
  for (let i = 0; i < statements.length; i++) {
    const statement = statements[i];
    const found = compare(statement, baseline[i], planOrFailure(db, statement), indexes);
    if (found.length) return { sql: preview(statement.sql), regressions: found };
  }
  return null;
}

function listedIndexes(db: Database.Database, table: string) {
  return db.prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL ORDER BY name`)
    .all(table) as Array<{ name: string; sql: string }>;
}

function tableIndexSets(indexes: ReturnType<typeof listedIndexes>): TableIndexes {
  return {
    all: new Set(indexes.map(index => index.name)),
    partial: new Set(indexes.filter(index => /\bWHERE\b/i.test(index.sql)).map(index => index.name)),
  };
}

export function compareIndexRemoval(db: Database.Database, table: string, names: string[], statements: AuditStatement[]) {
  return compareIndexChange(db, [table], { drop: names }, statements);
}

export function compareIndexChange(db: Database.Database, tables: string[], change: IndexChange, statements: AuditStatement[]) {
  const baseline = statements.map(statement => explain(db, statement));
  const indexes = tables.map(table => tableIndexSets(listedIndexes(db, table)));
  return withIndexChange(db, change, () => {
    if (change.create) {
      for (let i = 0; i < tables.length; i++) {
        const changed = tableIndexSets(listedIndexes(db, tables[i]));
        indexes[i].all = changed.all;
        indexes[i].candidatePartial = changed.partial;
      }
    }
    return firstRegression(db, statements, baseline, indexes);
  });
}

/**
 * WHY: A joint drop set must recheck the statements after removing all its indexes at once.
 */
export function auditIndexes(db: Database.Database, tables: string | string[], statements: AuditStatement[], bytes: Map<string, number> = new Map()) {
  const baseline = statements.map(statement => explain(db, statement));
  const indexes = [tables].flat().map(table => listedIndexes(db, table));
  const tableIndexes = indexes.map(tableIndexSets);

  const verdicts: IndexVerdict[] = indexes.flat().map(index => {
    const unique = /^CREATE\s+UNIQUE\s/i.test(index.sql);
    const users = baseline.flatMap((plan, i) => indexesInPlan(plan).includes(index.name) ? [i] : []);
    const verdict: IndexVerdict = { name: index.name, unique, users: users.length, verdict: 'unused', replacements: [], regressions: [], plan_tests_only: false };
    if (unique) { verdict.verdict = 'constraint'; return verdict; }
    const replacements = new Set<string>();
    withIndexChange(db, { drop: [index.name] }, () => {
      statements.forEach((statement, i) => {
        const after = planOrFailure(db, statement);
        if (users.includes(i)) for (const name of indexesInPlan(after ?? [])) replacements.add(name);
        const found = compare(statement, baseline[i], after, tableIndexes);
        if (found.length) verdict.regressions.push({ sql: preview(statement.sql), before: baseline[i], after: after ?? [], regressions: found, origins: statement.origins ?? [] });
      });
    });
    verdict.replacements = [...replacements].sort();
    verdict.verdict = verdict.regressions.length ? 'needed' : users.length ? 'replaceable' : 'unused';
    verdict.plan_tests_only = verdict.regressions.length > 0
      && verdict.regressions.every(entry => entry.origins.length > 0 && entry.origins.every(origin => origin === 'plan_test'));
    return verdict;
  });

  const size = (name: string) => bytes.get(name) ?? 0;
  const candidates = [
    ...verdicts.filter(v => v.verdict === 'unused'),
    ...verdicts.filter(v => v.verdict === 'replaceable').sort((a, b) => size(b.name) - size(a.name) || a.name.localeCompare(b.name)),
  ];
  const dropSet: string[] = [];
  const kept: Array<{ name: string; sql: string; regressions: Regression[] }> = [];
  for (const candidate of candidates) {
    const trial = [...dropSet, candidate.name];
    const blocking = withIndexChange(db, { drop: trial }, () => firstRegression(db, statements, baseline, tableIndexes));
    if (blocking) kept.push({ name: candidate.name, ...blocking }); else dropSet.push(candidate.name);
  }
  return {
    verdicts,
    drop_set: dropSet,
    drop_set_bytes: dropSet.reduce((sum, name) => sum + size(name), 0),
    kept_by_joint_check: kept,
  };
}
