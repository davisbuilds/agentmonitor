import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, beforeEach } from 'node:test';
import Database from 'better-sqlite3';
import type { closeDb as closeDbFn, getDb as getDbFn } from '../src/db/connection.js';
import type { getAnalyticsContext as getAnalyticsContextFn } from '../src/db/v2-queries.js';
import type { antigravityHarnessAdapter as antigravityHarnessAdapterVal } from '../src/harnesses/antigravity.js';
import type {
  readAntigravityConversationSnapshot as readSnapshotFn,
  resetAntigravityHashCache as resetHashCacheFn,
} from '../src/import/antigravity/snapshot.js';
import type { getSessionSkillContext as getSessionSkillContextFn } from '../src/skills/session-skill-context.js';
import type { syncAntigravitySessionFileDetailed as syncDetailedFn } from '../src/watcher/index.js';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-agy-startup-context-'));
const dbPath = path.join(tempDir, 'agentmonitor.db');
process.env.AGENTMONITOR_DB_PATH = dbPath;

let getDb: typeof getDbFn;
let closeDb: typeof closeDbFn;
let syncAntigravitySessionFileDetailed: typeof syncDetailedFn;
let antigravityHarnessAdapter: typeof antigravityHarnessAdapterVal;
let getSessionSkillContext: typeof getSessionSkillContextFn;
let getAnalyticsContext: typeof getAnalyticsContextFn;
let readAntigravityConversationSnapshot: typeof readSnapshotFn;
let resetAntigravityHashCache: typeof resetHashCacheFn;

before(async () => {
  const conn = await import('../src/db/connection.js');
  getDb = conn.getDb;
  closeDb = conn.closeDb;
  const { initSchema } = await import('../src/db/schema.js');
  initSchema();
  ({ syncAntigravitySessionFileDetailed } = await import('../src/watcher/index.js'));
  ({ antigravityHarnessAdapter } = await import('../src/harnesses/antigravity.js'));
  ({ getSessionSkillContext } = await import('../src/skills/session-skill-context.js'));
  ({ getAnalyticsContext } = await import('../src/db/v2-queries.js'));
  ({ readAntigravityConversationSnapshot, resetAntigravityHashCache } = await import('../src/import/antigravity/snapshot.js'));
});

beforeEach(() => {
  resetAntigravityHashCache();
  const db = getDb();
  assert.equal(fs.realpathSync(db.name), fs.realpathSync(dbPath));
  db.exec(`
    DELETE FROM events;
    DELETE FROM sessions;
    DELETE FROM browsing_sessions;
    DELETE FROM messages;
    DELETE FROM tool_calls;
    DELETE FROM session_turns;
    DELETE FROM session_items;
    DELETE FROM session_catalog_observation_entries;
    DELETE FROM session_context_observations;
    DELETE FROM watched_files;
    DELETE FROM import_state;
  `);
});

after(() => {
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function varint(n: number): number[] {
  const out: number[] = [];
  let big = n;
  do {
    let b = big & 0x7f;
    big = Math.floor(big / 128);
    if (big > 0) b |= 0x80;
    out.push(b);
  } while (big > 0);
  return out;
}

const tag = (f: number, w: number) => varint((f << 3) | w);
const vField = (f: number, n: number) => [...tag(f, 0), ...varint(n)];
const lField = (f: number, b: number[]) => [...tag(f, 2), ...varint(b.length), ...b];
const sField = (f: number, s: string) => lField(f, [...Buffer.from(s, 'utf8')]);

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function buildStepPayload(type: number, oneof: number, status = 3): Buffer {
  return Buffer.from([
    ...vField(1, type),
    ...vField(4, status),
    ...lField(5, vField(1, 1)),
    ...lField(oneof, vField(1, 1)),
  ]);
}

function buildStepMeta(secs: number): Buffer {
  return Buffer.from(lField(1, vField(1, secs)));
}

interface PromptSectionSpec {
  title: string;
  content: string;
  tokenType?: number;
  tokenSource?: number;
}

interface GenBlobSpec {
  model: string;
  inp: number;
  out: number;
  cached?: number;
  createdSecs: number;
  systemPrompt?: string;
  promptSections?: PromptSectionSpec[];
}

function buildPromptSection(spec: PromptSectionSpec): number[] {
  return [
    ...sField(1, spec.title),
    ...sField(2, spec.content),
    ...(spec.tokenType !== undefined ? vField(6, spec.tokenType) : []),
    ...(spec.tokenSource !== undefined ? vField(7, spec.tokenSource) : []),
  ];
}

function buildGenBlob(spec: GenBlobSpec): Buffer {
  return Buffer.from(lField(1, [
    ...(spec.systemPrompt !== undefined ? sField(1, spec.systemPrompt) : []),
    ...lField(4, [
      ...vField(1, 1020),
      ...vField(2, spec.inp),
      ...vField(3, spec.out),
      ...(spec.cached ? vField(5, spec.cached) : []),
      ...vField(9, 0),
      ...vField(10, spec.out),
    ]),
    ...lField(9, lField(4, vField(1, spec.createdSecs))),
    ...(spec.promptSections ?? []).flatMap(section => lField(16, buildPromptSection(section))),
    ...sField(19, spec.model),
  ]));
}

interface LoadedCustomizationSpec {
  type: number;
  name?: string;
  path?: string;
  scope?: number;
  status?: number;
  customizationScope?: number;
}

function buildExecutorMetadataBlob(items: LoadedCustomizationSpec[]): Buffer {
  const encodedItems = items.flatMap(item => lField(1, [
    ...vField(1, item.type),
    ...(item.name ? sField(2, item.name) : []),
    ...(item.path ? sField(3, item.path) : []),
    ...(item.scope !== undefined ? vField(4, item.scope) : []),
    ...(item.status !== undefined ? vField(5, item.status) : []),
    ...(item.customizationScope !== undefined ? vField(10, item.customizationScope) : []),
  ]));
  return Buffer.from(lField(18, encodedItems));
}

function writeConversationDb(
  home: string,
  sessionId: string,
  options: {
    steps: Array<{ idx: number; type: number; oneof: number; tsSecs: number }>;
    generations: GenBlobSpec[];
    executorMetadataRows?: Buffer[];
    omitGenMetadataTable?: boolean;
    transcript?: Array<Record<string, unknown>>;
  },
): string {
  const convPath = path.join(home, 'conversations', `${sessionId}.db`);
  fs.mkdirSync(path.dirname(convPath), { recursive: true });
  const db = new Database(convPath);
  try {
    db.exec('CREATE TABLE steps(idx INTEGER, step_type INTEGER, status INTEGER, step_payload BLOB, metadata BLOB);');
    const insStep = db.prepare('INSERT INTO steps(idx, step_type, status, step_payload, metadata) VALUES (?, ?, ?, ?, ?)');
    for (const step of options.steps) {
      insStep.run(step.idx, step.type, 3, buildStepPayload(step.type, step.oneof), buildStepMeta(step.tsSecs));
    }
    if (!options.omitGenMetadataTable) {
      db.exec('CREATE TABLE gen_metadata(idx INTEGER, data BLOB);');
      const insGen = db.prepare('INSERT INTO gen_metadata(idx, data) VALUES (?, ?)');
      options.generations.forEach((gen, idx) => {
        insGen.run(idx, buildGenBlob(gen));
      });
    }
    if (options.executorMetadataRows) {
      db.exec('CREATE TABLE executor_metadata(idx INTEGER, data BLOB);');
      const insExec = db.prepare('INSERT INTO executor_metadata(idx, data) VALUES (?, ?)');
      options.executorMetadataRows.forEach((blob, idx) => {
        insExec.run(idx, blob);
      });
    }
  } finally {
    db.close();
  }

  if (options.transcript) {
    const transcriptPath = path.join(home, 'brain', sessionId, '.system_generated', 'logs', 'transcript_full.jsonl');
    fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
    fs.writeFileSync(
      transcriptPath,
      options.transcript.map(line => JSON.stringify(line)).join('\n') + '\n',
      'utf8',
    );
  }
  return convPath;
}

const SECRET_RULE_SENTINEL = 'SUPER_SECRET_PRIVATE_RULE_BODY_DO_NOT_PERSIST';
const SECRET_SYS_PROMPT_SENTINEL = 'RAW_SYSTEM_PROMPT_BODY_MUST_NOT_PERSIST';

const SAMPLE_GLOBAL_RULE_BLOCK = `<RULE[user_global]>\n# Global Rules\n${SECRET_RULE_SENTINEL}_GLOBAL\n</RULE[user_global]>`;
const SAMPLE_WORKSPACE_RULE_PATH = '/Users/example/work/demo/AGENTS.md';
const SAMPLE_WORKSPACE_RULE_BLOCK = `<RULE[${SAMPLE_WORKSPACE_RULE_PATH}]>\n# Workspace AGENTS\n${SECRET_RULE_SENTINEL}_WORKSPACE\n</RULE[${SAMPLE_WORKSPACE_RULE_PATH}]>`;
const SAMPLE_USER_RULES_SECTION = `<user_rules>\nThe following are user-defined rules.\n${SAMPLE_GLOBAL_RULE_BLOCK}\n${SAMPLE_WORKSPACE_RULE_BLOCK}\n</user_rules>`;

const SAMPLE_SKILLS_SECTION = [
  '<skills>',
  'Instructions before the catalog:',
  '- Do not parse this prose bullet (not-a-skill): prose only.',
  '',
  'Available skills:',
  '- diagnose (/Users/example/.gemini/config/skills/diagnose/SKILL.md): Disciplined debugging loop for hard bugs.',
  '- antigravity-guide (/Users/example/.gemini/antigravity-cli/builtin/skills/antigravity_guide/SKILL.md): Guide for Antigravity features.',
  '- repo-helper (/Users/example/work/demo/.agents/skills/repo-helper/SKILL.md): Project-local workflow helper.',
  '</skills>',
].join('\n');

test('decodes prompt_sections user_rules and skills, enriches with loaded_customizations, and enforces content-free storage', () => {
  const home = path.join(tempDir, 'prompt-sections-enriched');
  const sessionId = '11111111-aaaa-4aaa-8aaa-111111111111';
  const t0 = 1797500000;
  const globalRulePath = '/Users/example/.gemini/GEMINI.md';

  const convPath = writeConversationDb(home, sessionId, {
    steps: [
      { idx: 0, type: 14, oneof: 19, tsSecs: t0 },
      { idx: 1, type: 15, oneof: 20, tsSecs: t0 + 10 },
    ],
    generations: [
      { model: 'gemini-4-neon', inp: 20_000, out: 400, createdSecs: t0 + 5 },
      {
        model: 'gemini-4-neon',
        inp: 22_000,
        out: 500,
        createdSecs: t0 + 10,
        systemPrompt: `${SECRET_SYS_PROMPT_SENTINEL}\n${SAMPLE_USER_RULES_SECTION}\n${SAMPLE_SKILLS_SECTION}`,
        promptSections: [
          { title: 'identity', content: `<identity>${SECRET_SYS_PROMPT_SENTINEL}</identity>`, tokenType: 1, tokenSource: 1 },
          { title: 'user_rules', content: SAMPLE_USER_RULES_SECTION, tokenType: 3, tokenSource: 1 },
          { title: 'skills', content: SAMPLE_SKILLS_SECTION, tokenType: 5, tokenSource: 1 },
        ],
      },
    ],
    executorMetadataRows: [
      buildExecutorMetadataBlob([
        { type: 1, path: SAMPLE_WORKSPACE_RULE_PATH, scope: 3, status: 1, customizationScope: 3 },
        { type: 1, path: globalRulePath, scope: 2, status: 1, customizationScope: 1 },
        { type: 3, name: 'diagnose', path: '/Users/example/.gemini/config/skills/diagnose/SKILL.md', scope: 2, status: 1 },
        { type: 3, name: 'antigravity-guide', path: '/Users/example/.gemini/antigravity-cli/builtin/skills/antigravity_guide/SKILL.md', scope: 1, status: 1 },
        { type: 3, name: 'repo-helper', path: '/Users/example/work/demo/.agents/skills/repo-helper/SKILL.md', scope: 3, status: 1 },
      ]),
    ],
    transcript: [
      {
        step_index: 0,
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: new Date(t0 * 1000).toISOString(),
        content: '<USER_REQUEST>\nCheck startup context\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date((t0 + 10) * 1000).toISOString(),
        model: 'gemini-4-neon',
        content: 'Checked startup context.',
      },
    ],
  });

  const db = getDb();
  const synced = syncAntigravitySessionFileDetailed(db, convPath, {
    parserVersion: antigravityHarnessAdapter.watcherParserVersion,
  });
  assert.equal(synced.result, 'parsed');

  const ctx = getSessionSkillContext(db, sessionId);
  assert.ok(ctx);
  assert.equal(ctx.harness, 'antigravity');

  assert.equal(ctx.instructions.observable, true);
  assert.equal(ctx.instructions.occurrences.length, 2);
  assert.equal(ctx.instructions.occurrences[0]?.source, 'antigravity_prompt_section');
  assert.equal(ctx.instructions.occurrences[0]?.filePath, globalRulePath);
  assert.equal(ctx.instructions.occurrences[0]?.memoryType, 'user_global');
  assert.equal(ctx.instructions.occurrences[0]?.loadReason, 'startup_prompt_section');
  assert.equal(ctx.instructions.occurrences[0]?.observedAt, new Date((t0 + 10) * 1000).toISOString());

  assert.equal(ctx.instructions.occurrences[1]?.filePath, SAMPLE_WORKSPACE_RULE_PATH);
  assert.equal(ctx.instructions.occurrences[1]?.memoryType, 'AGENTS.md');
  assert.equal(ctx.instructions.occurrences[1]?.loadReason, 'startup_prompt_section');

  const rawRuleObs = db.prepare(`
    SELECT metadata_json FROM session_context_observations
    WHERE session_id = ? AND kind = 'instruction_load'
    ORDER BY ordinal
  `).all(sessionId) as Array<{ metadata_json: string }>;
  assert.equal(rawRuleObs.length, 2);
  const globalMeta = JSON.parse(rawRuleObs[0]!.metadata_json) as Record<string, unknown>;
  const workspaceMeta = JSON.parse(rawRuleObs[1]!.metadata_json) as Record<string, unknown>;
  assert.equal(globalMeta['utf8_bytes'], Buffer.byteLength(SAMPLE_GLOBAL_RULE_BLOCK, 'utf8'));
  assert.equal(globalMeta['scope'], 'global');
  assert.equal(workspaceMeta['utf8_bytes'], Buffer.byteLength(SAMPLE_WORKSPACE_RULE_BLOCK, 'utf8'));
  assert.equal(workspaceMeta['scope'], 'workspace');

  assert.equal(ctx.catalog.observable, true);
  assert.equal(ctx.catalog.occurrences.length, 1);
  const occurrence = ctx.catalog.occurrences[0]!;
  assert.equal(occurrence.source, 'antigravity_prompt_section');
  assert.equal(occurrence.observedAt, new Date((t0 + 10) * 1000).toISOString());
  assert.equal(occurrence.truncation, 'not_observed');
  assert.deepEqual(occurrence.measurement, {
    value: Buffer.byteLength(SAMPLE_SKILLS_SECTION, 'utf8'),
    unit: 'utf8_bytes',
    method: 'retained_catalog_block_utf8_bytes/v1',
    exact: true,
  });
  assert.equal(occurrence.runtime.model, 'gemini-4-neon');
  assert.equal(occurrence.runtime.representation, 'prompt_section_latest_gen');

  assert.equal(occurrence.entries.length, 3, 'prose bullets before Available skills: must not be parsed');
  assert.deepEqual(
    occurrence.entries.map(entry => ({
      name: entry.name,
      sourceLocation: entry.sourceLocation,
      sourceScope: entry.sourceScope,
      descriptionFingerprint: entry.descriptionFingerprint,
    })),
    [
      {
        name: 'diagnose',
        sourceLocation: '/Users/example/.gemini/config/skills/diagnose/SKILL.md',
        sourceScope: 'global',
        descriptionFingerprint: sha256('Disciplined debugging loop for hard bugs.'),
      },
      {
        name: 'antigravity-guide',
        sourceLocation: '/Users/example/.gemini/antigravity-cli/builtin/skills/antigravity_guide/SKILL.md',
        sourceScope: 'builtin',
        descriptionFingerprint: sha256('Guide for Antigravity features.'),
      },
      {
        name: 'repo-helper',
        sourceLocation: '/Users/example/work/demo/.agents/skills/repo-helper/SKILL.md',
        sourceScope: 'workspace',
        descriptionFingerprint: sha256('Project-local workflow helper.'),
      },
    ],
  );

  const persistedTables = [
    ...db.prepare('SELECT metadata_json AS txt FROM session_context_observations WHERE session_id = ?').all(sessionId),
    ...db.prepare(`
      SELECT COALESCE(description, '') || ' ' || COALESCE(source_location, '') AS txt
      FROM session_catalog_observation_entries e
      JOIN session_context_observations o ON o.id = e.observation_id
      WHERE o.session_id = ?
    `).all(sessionId),
    ...db.prepare('SELECT COALESCE(skill_context_capabilities_json, \'\') || \' \' || COALESCE(first_message, \'\') AS txt FROM browsing_sessions WHERE id = ?').all(sessionId),
  ] as Array<{ txt: string }>;
  const combinedPersisted = persistedTables.map(row => row.txt).join('\n');
  assert.equal(combinedPersisted.includes(SECRET_RULE_SENTINEL), false, 'rule body must never be persisted');
  assert.equal(combinedPersisted.includes(SECRET_SYS_PROMPT_SENTINEL), false, 'raw system_prompt must never be persisted');
});

test('marks truncation observed when a SKILL customization is TRUNCATED or DEMOTED and unknown when executor_metadata is absent', () => {
  const home = path.join(tempDir, 'truncation-variants');
  const t0 = 1797501000;
  const db = getDb();

  const truncatedId = '22222222-aaaa-4aaa-8aaa-222222222222';
  const truncatedPath = writeConversationDb(home, truncatedId, {
    steps: [{ idx: 0, type: 14, oneof: 19, tsSecs: t0 }],
    generations: [{
      model: 'gemini-4-neon',
      inp: 15_000,
      out: 200,
      createdSecs: t0 + 1,
      promptSections: [
        { title: 'user_rules', content: SAMPLE_USER_RULES_SECTION, tokenType: 3, tokenSource: 1 },
        { title: 'skills', content: SAMPLE_SKILLS_SECTION, tokenType: 5, tokenSource: 1 },
      ],
    }],
    executorMetadataRows: [
      buildExecutorMetadataBlob([
        { type: 3, name: 'diagnose', path: '/Users/example/.gemini/config/skills/diagnose/SKILL.md', scope: 2, status: 3 },
      ]),
    ],
  });
  assert.equal(
    syncAntigravitySessionFileDetailed(db, truncatedPath, { parserVersion: antigravityHarnessAdapter.watcherParserVersion }).result,
    'parsed',
  );
  const truncatedCtx = getSessionSkillContext(db, truncatedId);
  assert.ok(truncatedCtx);
  assert.equal(truncatedCtx.catalog.observable, true);
  assert.equal(truncatedCtx.catalog.occurrences[0]?.truncation, 'observed');
  assert.ok(truncatedCtx.diagnostics?.includes('catalog_truncation_observed'));

  const noExecId = '33333333-aaaa-4aaa-8aaa-333333333333';
  const noExecPath = writeConversationDb(home, noExecId, {
    steps: [{ idx: 0, type: 14, oneof: 19, tsSecs: t0 }],
    generations: [{
      model: 'gemini-4-neon',
      inp: 15_000,
      out: 200,
      createdSecs: t0 + 1,
      promptSections: [
        { title: 'user_rules', content: SAMPLE_USER_RULES_SECTION, tokenType: 3, tokenSource: 1 },
        { title: 'skills', content: SAMPLE_SKILLS_SECTION, tokenType: 5, tokenSource: 1 },
      ],
    }],
  });
  assert.equal(
    syncAntigravitySessionFileDetailed(db, noExecPath, { parserVersion: antigravityHarnessAdapter.watcherParserVersion }).result,
    'parsed',
  );
  const noExecCtx = getSessionSkillContext(db, noExecId);
  assert.ok(noExecCtx);
  assert.equal(noExecCtx.catalog.observable, true);
  assert.equal(noExecCtx.catalog.occurrences[0]?.truncation, 'unknown');
  assert.equal(noExecCtx.catalog.occurrences[0]?.entries[0]?.sourceScope, null);
  assert.equal(noExecCtx.instructions.observable, true);
  assert.equal(noExecCtx.instructions.occurrences[0]?.filePath, null);
  assert.equal(noExecCtx.instructions.occurrences[0]?.memoryType, 'user_global');
});

test('falls back to ChatModelMetadata.system_prompt when prompt_sections is absent', () => {
  const home = path.join(tempDir, 'system-prompt-fallback');
  const sessionId = '44444444-aaaa-4aaa-8aaa-444444444444';
  const t0 = 1797502000;

  const convPath = writeConversationDb(home, sessionId, {
    steps: [{ idx: 0, type: 14, oneof: 19, tsSecs: t0 }],
    generations: [{
      model: 'gemini-3.8-flash',
      inp: 12_000,
      out: 150,
      createdSecs: t0 + 2,
      systemPrompt: `<identity>${SECRET_SYS_PROMPT_SENTINEL}</identity>\n${SAMPLE_USER_RULES_SECTION}\n${SAMPLE_SKILLS_SECTION}`,
    }],
  });

  const db = getDb();
  assert.equal(
    syncAntigravitySessionFileDetailed(db, convPath, { parserVersion: antigravityHarnessAdapter.watcherParserVersion }).result,
    'parsed',
  );

  const ctx = getSessionSkillContext(db, sessionId);
  assert.ok(ctx);
  assert.equal(ctx.instructions.observable, true);
  assert.equal(ctx.instructions.occurrences.length, 2);
  assert.equal(ctx.instructions.occurrences[1]?.filePath, SAMPLE_WORKSPACE_RULE_PATH);

  assert.equal(ctx.catalog.observable, true);
  assert.equal(ctx.catalog.occurrences.length, 1);
  assert.equal(ctx.catalog.occurrences[0]?.entries.length, 3);
  assert.equal(
    ctx.catalog.occurrences[0]?.measurement?.value,
    Buffer.byteLength(SAMPLE_SKILLS_SECTION, 'utf8'),
  );
});

test('reports explicit harness_signal_unavailable when gen_metadata or prompt sections are absent instead of 0 observed', () => {
  const home = path.join(tempDir, 'unavailable-startup');
  const sessionId = '55555555-aaaa-4aaa-8aaa-555555555555';
  const t0 = 1797503000;

  const convPath = writeConversationDb(home, sessionId, {
    steps: [
      { idx: 0, type: 14, oneof: 19, tsSecs: t0 },
      { idx: 1, type: 15, oneof: 20, tsSecs: t0 + 5 },
    ],
    generations: [],
    omitGenMetadataTable: true,
    transcript: [
      {
        step_index: 0,
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: new Date(t0 * 1000).toISOString(),
        content: '<USER_REQUEST>\nHello without gen_metadata\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date((t0 + 5) * 1000).toISOString(),
        content: 'Hi.',
      },
    ],
  });

  const db = getDb();
  assert.equal(
    syncAntigravitySessionFileDetailed(db, convPath, { parserVersion: antigravityHarnessAdapter.watcherParserVersion }).result,
    'parsed',
  );

  const ctx = getSessionSkillContext(db, sessionId);
  assert.ok(ctx);
  assert.equal(ctx.instructions.observable, false);
  assert.equal(ctx.instructions.reason, 'harness_signal_unavailable');
  assert.deepEqual(ctx.instructions.occurrences, []);

  assert.equal(ctx.catalog.observable, false);
  assert.equal(ctx.catalog.reason, 'harness_signal_unavailable');
  assert.deepEqual(ctx.catalog.occurrences, []);
});

test('wires Antigravity start-up instructions and skills into context composition while keeping memory null', () => {
  const home = path.join(tempDir, 'context-composition');
  const sessionId = '66666666-aaaa-4aaa-8aaa-666666666666';
  const t0 = 1797504000;

  const ruleText = `<RULE[${SAMPLE_WORKSPACE_RULE_PATH}]>\n${'r'.repeat(4_000 - `<RULE[${SAMPLE_WORKSPACE_RULE_PATH}]>\n\n</RULE[${SAMPLE_WORKSPACE_RULE_PATH}]>`.length)}\n</RULE[${SAMPLE_WORKSPACE_RULE_PATH}]>`;
  const userRulesSection = `<user_rules>\n${ruleText}\n</user_rules>`;
  const skillPad = 's'.repeat(8_000 - '<skills>\nAvailable skills:\n- diagnose (/Users/example/.gemini/config/skills/diagnose/SKILL.md): \n</skills>'.length);
  const skillsSection = `<skills>\nAvailable skills:\n- diagnose (/Users/example/.gemini/config/skills/diagnose/SKILL.md): ${skillPad}\n</skills>`;
  assert.equal(Buffer.byteLength(ruleText, 'utf8'), 4_000);
  assert.equal(Buffer.byteLength(skillsSection, 'utf8'), 8_000);

  const convPath = writeConversationDb(home, sessionId, {
    steps: [
      { idx: 0, type: 14, oneof: 19, tsSecs: t0 },
      { idx: 1, type: 15, oneof: 20, tsSecs: t0 + 5 },
      { idx: 2, type: 15, oneof: 20, tsSecs: t0 + 10 },
      { idx: 3, type: 15, oneof: 20, tsSecs: t0 + 15 },
    ],
    generations: [
      { model: 'gemini-4-neon', inp: 10_000, out: 100, createdSecs: t0 + 5 },
      { model: 'gemini-4-neon', inp: 2_000, cached: 10_000, out: 100, createdSecs: t0 + 10 },
      {
        model: 'gemini-4-neon',
        inp: 2_000,
        cached: 12_000,
        out: 100,
        createdSecs: t0 + 15,
        promptSections: [
          { title: 'user_rules', content: userRulesSection, tokenType: 3, tokenSource: 1 },
          { title: 'skills', content: skillsSection, tokenType: 5, tokenSource: 1 },
        ],
      },
    ],
    transcript: [
      {
        step_index: 0,
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: new Date(t0 * 1000).toISOString(),
        content: `<USER_REQUEST>\n${'p'.repeat(2_000)}\n</USER_REQUEST>`,
      },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date((t0 + 5) * 1000).toISOString(),
        model: 'gemini-4-neon',
        content: 'Working on it.',
      },
    ],
  });

  const db = getDb();
  const synced = syncAntigravitySessionFileDetailed(db, convPath, {
    parserVersion: antigravityHarnessAdapter.watcherParserVersion,
    importParserVersion: antigravityHarnessAdapter.importParserVersion,
  });
  assert.equal(synced.result, 'parsed');

  const contextReport = getAnalyticsContext({ agent: 'antigravity' });
  const agr = contextReport.agents.find(entry => entry.agent === 'antigravity');
  assert.ok(agr, 'expected antigravity agent in analytics context');
  assert.equal(agr.sessions, 1);
  assert.ok(agr.composition, 'expected context composition for antigravity');
  assert.ok(
    agr.composition.startup.instructions !== null && Math.abs(agr.composition.startup.instructions - 0.1) < 1e-6,
    `expected instructions share ~0.1, got ${agr.composition.startup.instructions}`,
  );
  assert.ok(
    agr.composition.startup.skills !== null && Math.abs(agr.composition.startup.skills - 0.2) < 1e-6,
    `expected skills share ~0.2, got ${agr.composition.startup.skills}`,
  );
  assert.equal(agr.composition.startup.memory, null, 'memory must remain null (unobserved) for Antigravity');
  assert.ok(
    Math.abs(agr.composition.startup.prompt - 0.05) < 1e-6,
    `expected prompt share ~0.05, got ${agr.composition.startup.prompt}`,
  );
  assert.ok(
    Math.abs(agr.composition.startup.rest - 0.65) < 1e-6,
    `expected rest share ~0.65, got ${agr.composition.startup.rest}`,
  );
});

test('watcherParserVersion bump from 4 to 5 re-projects a v4 Antigravity session on unchanged DB hash and populates start-up observations', () => {
  assert.equal(antigravityHarnessAdapter.watcherParserVersion, 5);

  const home = path.join(tempDir, 'parser-version-upgrade');
  const sessionId = '77777777-aaaa-4aaa-8aaa-777777777777';
  const t0 = 1797505000;

  const convPath = writeConversationDb(home, sessionId, {
    steps: [{ idx: 0, type: 14, oneof: 19, tsSecs: t0 }],
    generations: [{
      model: 'gemini-4-neon',
      inp: 18_000,
      out: 250,
      createdSecs: t0 + 3,
      promptSections: [
        { title: 'user_rules', content: SAMPLE_USER_RULES_SECTION, tokenType: 3, tokenSource: 1 },
        { title: 'skills', content: SAMPLE_SKILLS_SECTION, tokenType: 5, tokenSource: 1 },
      ],
    }],
  });

  const db = getDb();
  const initial = syncAntigravitySessionFileDetailed(db, convPath, {
    parserVersion: 4,
    importParserVersion: antigravityHarnessAdapter.importParserVersion,
  });
  assert.equal(initial.result, 'parsed');

  db.prepare('DELETE FROM session_catalog_observation_entries').run();
  db.prepare('DELETE FROM session_context_observations WHERE session_id = ?').run(sessionId);
  db.prepare(`
    UPDATE browsing_sessions
    SET skill_context_capabilities_json = ?
    WHERE id = ?
  `).run(JSON.stringify({
    orderedConsultations: { observable: false, reason: 'harness_signal_unavailable' },
    compactionVisibility: { observable: false, reason: 'harness_signal_unavailable' },
    catalogPresentation: { observable: false, reason: 'harness_signal_unavailable' },
    instructionLoads: { observable: false, reason: 'instruction_load_signal_absent' },
    diagnostics: [],
  }), sessionId);

  const upgraded = antigravityHarnessAdapter.syncFile(db, convPath, {
    importParserVersion: antigravityHarnessAdapter.importParserVersion,
  });
  assert.equal(upgraded.result, 'parsed');
  assert.equal(upgraded.parserUpgrade, true);
  assert.equal(
    db.prepare('SELECT parser_version FROM watched_files WHERE file_path = ?').pluck().get(convPath),
    5,
  );

  const ctx = getSessionSkillContext(db, sessionId);
  assert.ok(ctx);
  assert.equal(ctx.instructions.observable, true);
  assert.equal(ctx.instructions.occurrences.length, 2);
  assert.equal(ctx.catalog.observable, true);
  assert.equal(ctx.catalog.occurrences[0]?.entries.length, 3);
});

test('distinguishes prompt_sections missing user_rules/skills, disambiguates user_global from explicit global rules, handles DEMOTED status, and detects trajectory_metadata_blob memory_snapshot', () => {
  const home = path.join(tempDir, 'edge-cases');
  const t0 = 1797506000;
  const db = getDb();

  const missingSectionsId = '88888888-aaaa-4aaa-8aaa-888888888888';
  const missingSectionsPath = writeConversationDb(home, missingSectionsId, {
    steps: [{ idx: 0, type: 14, oneof: 19, tsSecs: t0 }],
    generations: [{
      model: 'gemini-4-neon',
      inp: 8_000,
      out: 100,
      createdSecs: t0 + 1,
      promptSections: [
        { title: 'identity', content: '<identity>Agent</identity>', tokenType: 1, tokenSource: 1 },
      ],
    }],
  });
  assert.equal(
    syncAntigravitySessionFileDetailed(db, missingSectionsPath, { parserVersion: antigravityHarnessAdapter.watcherParserVersion }).result,
    'parsed',
  );
  const missingCtx = getSessionSkillContext(db, missingSectionsId);
  assert.ok(missingCtx);
  assert.equal(missingCtx.instructions.observable, false);
  assert.equal(missingCtx.instructions.reason, 'instruction_load_signal_absent');
  assert.equal(missingCtx.catalog.observable, false);
  assert.equal(missingCtx.catalog.reason, 'presentation_signal_absent');

  const disambigId = '99999999-aaaa-4aaa-8aaa-999999999999';
  const explicitGlobalRulePath = '/Users/example/.gemini/config/rules/delegation.md';
  const trueGlobalRulePath = '/Users/example/.gemini/GEMINI.md';
  const rulesSection = `<user_rules>\n${SAMPLE_GLOBAL_RULE_BLOCK}\n<RULE[${explicitGlobalRulePath}]>\nDelegation\n</RULE[${explicitGlobalRulePath}]>\n</user_rules>`;
  const disambigPath = writeConversationDb(home, disambigId, {
    steps: [{ idx: 0, type: 14, oneof: 19, tsSecs: t0 }],
    generations: [{
      model: 'gemini-4-neon',
      inp: 10_000,
      out: 100,
      createdSecs: t0 + 2,
      promptSections: [
        { title: 'user_rules', content: rulesSection, tokenType: 3, tokenSource: 1 },
        { title: 'skills', content: SAMPLE_SKILLS_SECTION, tokenType: 5, tokenSource: 1 },
      ],
    }],
    executorMetadataRows: [
      buildExecutorMetadataBlob([
        { type: 1, path: explicitGlobalRulePath, scope: 3, status: 1, customizationScope: 1 },
        { type: 1, path: trueGlobalRulePath, scope: 2, status: 1, customizationScope: 1 },
        { type: 3, name: 'diagnose', path: '/Users/example/.gemini/config/skills/diagnose/SKILL.md', scope: 2, status: 6 },
      ]),
    ],
  });
  const convDb = new Database(disambigPath);
  try {
    convDb.exec('CREATE TABLE trajectory_metadata_blob(id INTEGER PRIMARY KEY, data BLOB);');
    convDb.prepare('INSERT INTO trajectory_metadata_blob(id, data) VALUES (1, ?)').run(
      Buffer.from(lField(26, sField(2, 'proj-key'))),
    );
  } finally {
    convDb.close();
  }

  const snap = readAntigravityConversationSnapshot(disambigPath, { includeTranscript: false, includeStartupContext: true });
  assert.equal(snap.startupContext?.hasMemorySnapshot, true);
  assert.equal(snap.startupContext?.instructionLoads[0]?.filePath, trueGlobalRulePath);
  assert.equal(snap.startupContext?.instructionLoads[1]?.filePath, explicitGlobalRulePath);
  assert.equal(snap.startupContext?.skillCatalog?.truncation, 'observed');

  const parenPath = '/work/demo (copy)/.agents/skills/helper/SKILL.md';
  const parenSkillsSection = [
    '<skills>',
    'Available skills:',
    `- helper (${parenPath}): Helps with (parenthesized): tasks`,
    '- simple (/work/simple/SKILL.md): Plain description',
    '</skills>',
  ].join('\n');
  const parenId = 'aaaaaaaa-bbbb-4bbb-8bbb-aaaaaaaaaaaa';
  const parenConvPath = writeConversationDb(home, parenId, {
    steps: [{ idx: 0, type: 14, oneof: 19, tsSecs: t0 }],
    generations: [{
      model: 'gemini-4-neon',
      inp: 10_000,
      out: 100,
      createdSecs: t0 + 2,
      promptSections: [
        { title: 'skills', content: parenSkillsSection, tokenType: 5, tokenSource: 1 },
      ],
    }],
    executorMetadataRows: [
      buildExecutorMetadataBlob([
        { type: 3, name: 'helper', path: parenPath, scope: 3, status: 1 },
        { type: 3, name: 'simple', path: '/work/simple/SKILL.md', scope: 3, status: 1 },
      ]),
    ],
  });
  const parenSnap = readAntigravityConversationSnapshot(parenConvPath, { includeTranscript: false, includeStartupContext: true });
  assert.equal(parenSnap.startupContext?.skillCatalog?.entries.length, 2);
  assert.deepEqual(parenSnap.startupContext?.skillCatalog?.entries[0], {
    name: 'helper',
    description: 'Helps with (parenthesized): tasks',
    descriptionFingerprint: parenSnap.startupContext?.skillCatalog?.entries[0]?.descriptionFingerprint,
    sourceLocation: parenPath,
    scope: 'workspace',
  });
});
