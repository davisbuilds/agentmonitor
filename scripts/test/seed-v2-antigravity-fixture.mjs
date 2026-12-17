import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

const rawAntigravityDir = process.env.AGENTMONITOR_ANTIGRAVITY_DIR;

if (!rawAntigravityDir) {
  throw new Error('AGENTMONITOR_ANTIGRAVITY_DIR must be set to a disposable directory under os.tmpdir()');
}

const resolvedTmpRoot = fs.realpathSync(os.tmpdir());

function isWithinDir(parentDir, targetPath) {
  const rel = path.relative(parentDir, targetPath);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function resolveExistingAncestor(targetPath) {
  let current = path.resolve(targetPath);
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return fs.realpathSync(current);
}

function assertDisposablePath(targetPath) {
  const resolved = fs.realpathSync(targetPath);
  if (!isWithinDir(resolvedTmpRoot, resolved)) {
    throw new Error(`Refusing to modify non-temporary fixture path: ${resolved}`);
  }
  return resolved;
}

const existingAncestor = resolveExistingAncestor(rawAntigravityDir);
if (existingAncestor !== resolvedTmpRoot && !isWithinDir(resolvedTmpRoot, existingAncestor)) {
  throw new Error(`Refusing to create non-temporary fixture directory: ${path.resolve(rawAntigravityDir)}`);
}
fs.mkdirSync(rawAntigravityDir, { recursive: true });
const antigravityDir = assertDisposablePath(rawAntigravityDir);

const parentSessionId = 'a1111111-1111-4111-8111-111111111111';
const childSessionId = 'b2222222-2222-4222-8222-222222222222';
const project = 'parity-v2-antigravity-project';
const projectPath = `/Users/parity/Dev/${project}`;
const searchNeedle = 'NeedleAntigravityV2';

function varint(n) {
  const out = [];
  let big = n;
  do {
    let b = big & 0x7f;
    big = Math.floor(big / 128);
    if (big > 0) b |= 0x80;
    out.push(b);
  } while (big > 0);
  return out;
}

const tag = (f, w) => varint((f << 3) | w);
const vField = (f, n) => [...tag(f, 0), ...varint(n)];
const lField = (f, b) => [...tag(f, 2), ...varint(b.length), ...b];
const sField = (f, s) => lField(f, [...Buffer.from(s, 'utf-8')]);

function chatToolCallBytes(tc) {
  return [
    ...sField(1, tc.id),
    ...sField(2, tc.name),
    ...sField(3, tc.argsJson),
  ];
}

function stepBlob({ type, oneof, status = 3, plannerToolCalls }) {
  const payloadBytes = oneof === 20 && plannerToolCalls?.length
    ? plannerToolCalls.flatMap(tc => lField(7, chatToolCallBytes(tc)))
    : vField(1, 1);
  return Buffer.from([
    ...vField(1, type),
    ...vField(4, status),
    ...lField(5, vField(1, 1)),
    ...lField(oneof, payloadBytes),
  ]);
}

function metaBlob(secs, toolCall) {
  return Buffer.from([
    ...lField(1, vField(1, secs)),
    ...(toolCall ? lField(4, chatToolCallBytes(toolCall)) : []),
  ]);
}

function promptSectionBytes(section) {
  return [
    ...sField(1, section.title),
    ...sField(2, section.content),
    ...(section.tokenType !== undefined ? vField(6, section.tokenType) : []),
    ...(section.tokenSource !== undefined ? vField(7, section.tokenSource) : []),
  ];
}

function genBlob(model, inp, out, cached, createdSecs, promptSections = []) {
  return Buffer.from(lField(1, [
    ...sField(19, model),
    ...lField(4, [
      ...vField(1, 1020),
      ...vField(2, inp),
      ...vField(3, out),
      ...vField(5, cached),
      ...vField(9, 0),
      ...vField(10, out),
    ]),
    ...lField(9, lField(4, vField(1, createdSecs))),
    ...promptSections.flatMap(section => lField(16, promptSectionBytes(section))),
  ]));
}

function executorMetadataBlob(items) {
  return Buffer.from(lField(18, items.flatMap(item => lField(1, [
    ...vField(1, item.type),
    ...(item.name ? sField(2, item.name) : []),
    ...(item.path ? sField(3, item.path) : []),
    ...(item.scope !== undefined ? vField(4, item.scope) : []),
    ...(item.status !== undefined ? vField(5, item.status) : []),
    ...(item.customizationScope !== undefined ? vField(10, item.customizationScope) : []),
  ]))));
}

function writeConversationDb(dbPath, { steps, generations, executorCustomizations }) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  try {
    assertDisposablePath(db.name);
    db.exec('CREATE TABLE IF NOT EXISTS steps(idx INTEGER, step_type INTEGER, status INTEGER, step_payload BLOB, metadata BLOB);');
    db.exec('CREATE TABLE IF NOT EXISTS gen_metadata(idx INTEGER, data BLOB);');
    db.exec('DELETE FROM steps; DELETE FROM gen_metadata;');
    const insStep = db.prepare('INSERT INTO steps(idx, step_type, status, step_payload, metadata) VALUES (?, ?, ?, ?, ?)');
    for (const s of steps) {
      insStep.run(
        s.idx,
        s.type,
        s.status ?? 3,
        stepBlob({ type: s.type, oneof: s.oneof, status: s.status, plannerToolCalls: s.plannerToolCalls }),
        metaBlob(s.tsSecs, s.stepToolCall),
      );
    }
    const insGen = db.prepare('INSERT INTO gen_metadata(idx, data) VALUES (?, ?)');
    generations.forEach((g, idx) => {
      insGen.run(idx, genBlob(g.model, g.inp, g.out, g.cached, g.createdSecs, g.promptSections));
    });
    if (executorCustomizations) {
      db.exec('CREATE TABLE IF NOT EXISTS executor_metadata(idx INTEGER, data BLOB);');
      db.exec('DELETE FROM executor_metadata;');
      db.prepare('INSERT INTO executor_metadata(idx, data) VALUES (?, ?)').run(0, executorMetadataBlob(executorCustomizations));
    }
  } finally {
    db.close();
  }
}

function writeTranscript(sessionId, entries) {
  const filePath = path.join(antigravityDir, 'brain', sessionId, '.system_generated', 'logs', 'transcript_full.jsonl');
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, entries.map(entry => JSON.stringify(entry)).join('\n') + '\n', 'utf8');
}

const nowSecs = Math.floor(Date.now() / 1000);
const t0 = nowSecs - 60;
const isoAt = (secs) => new Date(secs * 1000).toISOString();

const readToolCall = {
  id: 'call_agr_v2_read',
  name: 'read_file',
  argsJson: JSON.stringify({ Path: `${projectPath}/README.md` }),
};
const subagentToolCall = {
  id: 'call_agr_v2_subagent',
  name: 'invoke_subagent',
  argsJson: JSON.stringify({
    Role: 'Contract Subagent',
    TypeName: 'research',
    Prompt: `Verify ${searchNeedle} subagent contract`,
  }),
};

const conversationsDir = path.join(antigravityDir, 'conversations');
const parentGlobalRulePath = '/Users/parity/.gemini/GEMINI.md';
const parentWorkspaceRulePath = `${projectPath}/AGENTS.md`;
const parentUserRulesSection = [
  '<user_rules>',
  `<RULE[user_global]>\nPARITY_SECRET_RULE_BODY_NEVER_STORE global\n</RULE[user_global]>`,
  `<RULE[${parentWorkspaceRulePath}]>\nPARITY_SECRET_RULE_BODY_NEVER_STORE workspace\n</RULE[${parentWorkspaceRulePath}]>`,
  '</user_rules>',
].join('\n');
const parentSkillsSection = [
  '<skills>',
  'Available skills:',
  '- diagnose (/Users/parity/.gemini/config/skills/diagnose/SKILL.md): Disciplined debugging loop for parity tests.',
  '- antigravity-guide (/Users/parity/.gemini/antigravity-cli/builtin/skills/antigravity_guide/SKILL.md): Guide for Antigravity features.',
  '</skills>',
].join('\n');

writeConversationDb(path.join(conversationsDir, `${parentSessionId}.db`), {
  steps: [
    { idx: 0, type: 14, oneof: 19, tsSecs: t0 },
    { idx: 1, type: 15, oneof: 20, tsSecs: t0 + 5, plannerToolCalls: [readToolCall, subagentToolCall] },
    { idx: 2, type: 132, oneof: 140, status: 3, tsSecs: t0 + 10, stepToolCall: readToolCall },
    { idx: 3, type: 132, oneof: 140, status: 3, tsSecs: t0 + 15, stepToolCall: subagentToolCall },
    { idx: 4, type: 15, oneof: 20, tsSecs: t0 + 25 },
  ],
  generations: [
    { model: 'gemini-4-neon', inp: 100_000, out: 10_000, cached: 0, createdSecs: t0 + 5 },
    {
      model: 'gemini-4-neon',
      inp: 50_000,
      out: 10_000,
      cached: 100_000,
      createdSecs: t0 + 25,
      promptSections: [
        { title: 'user_rules', content: parentUserRulesSection, tokenType: 3, tokenSource: 1 },
        { title: 'skills', content: parentSkillsSection, tokenType: 5, tokenSource: 1 },
      ],
    },
  ],
  executorCustomizations: [
    { type: 1, path: parentWorkspaceRulePath, scope: 3, status: 1, customizationScope: 3 },
    { type: 1, path: parentGlobalRulePath, scope: 2, status: 1, customizationScope: 1 },
    { type: 3, name: 'diagnose', path: '/Users/parity/.gemini/config/skills/diagnose/SKILL.md', scope: 2, status: 1 },
    { type: 3, name: 'antigravity-guide', path: '/Users/parity/.gemini/antigravity-cli/builtin/skills/antigravity_guide/SKILL.md', scope: 1, status: 1 },
  ],
});

writeTranscript(parentSessionId, [
  {
    step_index: 0,
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    status: 'DONE',
    created_at: isoAt(t0),
    content: `<USER_REQUEST>\nVerify ${searchNeedle} contract coverage\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nlocal_time=now\n</ADDITIONAL_METADATA>`,
  },
  {
    step_index: 1,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: isoAt(t0 + 5),
    model: 'gemini-4-neon',
    thinking: `Inspecting ${searchNeedle} project files and delegating verification.`,
    content: `Checking ${searchNeedle} documentation and delegating a research subagent.`,
    tool_calls: [
      { id: readToolCall.id, name: readToolCall.name, args: { Path: `${projectPath}/README.md` } },
      {
        id: subagentToolCall.id,
        name: subagentToolCall.name,
        args: { Role: 'Contract Subagent', TypeName: 'research', Prompt: `Verify ${searchNeedle} subagent contract` },
      },
    ],
  },
  {
    step_index: 2,
    source: 'MODEL',
    type: 'GENERIC',
    call_id: readToolCall.id,
    status: 'DONE',
    created_at: isoAt(t0 + 10),
    content: `Read 48 lines from ${projectPath}/README.md for ${searchNeedle}.`,
  },
  {
    step_index: 3,
    source: 'MODEL',
    type: 'GENERIC',
    call_id: subagentToolCall.id,
    status: 'DONE',
    created_at: isoAt(t0 + 15),
    content: `Created the following subagent:\n{\n  "conversationId": "${childSessionId}",\n  "logAbsoluteUri": "file://${antigravityDir}/brain/${childSessionId}/.system_generated/logs/transcript_full.jsonl"\n}`,
  },
  {
    step_index: 4,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: isoAt(t0 + 25),
    model: 'gemini-4-neon',
    content: `Antigravity contract summary complete for ${searchNeedle}.`,
  },
]);

writeConversationDb(path.join(conversationsDir, `${childSessionId}.db`), {
  steps: [
    { idx: 0, type: 14, oneof: 19, tsSecs: t0 + 16 },
    { idx: 1, type: 15, oneof: 20, tsSecs: t0 + 20 },
  ],
  generations: [
    { model: 'gemini-4-hydrogen', inp: 40_000, out: 4_000, cached: 0, createdSecs: t0 + 20 },
  ],
});

writeTranscript(childSessionId, [
  {
    step_index: 0,
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    status: 'DONE',
    created_at: isoAt(t0 + 16),
    content: `<USER_REQUEST>\nVerify ${searchNeedle} subagent contract\n</USER_REQUEST>`,
  },
  {
    step_index: 1,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: isoAt(t0 + 20),
    model: 'gemini-4-hydrogen',
    content: `Subagent verification completed for ${searchNeedle}.`,
  },
]);

const summaryDbPath = path.join(antigravityDir, 'conversation_summaries.db');
fs.mkdirSync(path.dirname(summaryDbPath), { recursive: true });
const summaryDb = new Database(summaryDbPath);
try {
  assertDisposablePath(summaryDb.name);
  summaryDb.exec(`
    CREATE TABLE IF NOT EXISTS conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      preview TEXT NOT NULL DEFAULT '',
      workspace_uris TEXT NOT NULL DEFAULT '[]',
      parent_conversation_id TEXT NOT NULL DEFAULT '',
      nesting_depth INTEGER NOT NULL DEFAULT 0,
      agent_name TEXT NOT NULL DEFAULT ''
    );
  `);
  const insertSummary = summaryDb.prepare(`
    INSERT OR REPLACE INTO conversation_summaries (
      conversation_id, title, preview, workspace_uris,
      parent_conversation_id, nesting_depth, agent_name
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  insertSummary.run(
    parentSessionId,
    'Antigravity V2 Contract Session',
    `Verify ${searchNeedle} contract coverage`,
    JSON.stringify([`file://${projectPath}`]),
    '',
    0,
    '',
  );
  insertSummary.run(
    childSessionId,
    '',
    `Verify ${searchNeedle} subagent contract`,
    JSON.stringify([`file://${projectPath}`]),
    parentSessionId,
    1,
    'research',
  );
} finally {
  summaryDb.close();
}
