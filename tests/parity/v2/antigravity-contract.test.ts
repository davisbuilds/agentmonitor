import assert from 'node:assert/strict';
import test, { before } from 'node:test';

import { getJson, waitFor } from '../helpers/runtime.js';

interface TraceCoverageEnvelope {
  has_full_transcript?: boolean;
  has_tool_details?: boolean;
  has_token_usage?: boolean;
  has_cost?: boolean;
  has_reasoning?: boolean;
  projection_confidence?: string;
}

interface SessionEnvelope {
  id: string;
  project: string | null;
  agent: string;
  title: string | null;
  integration_mode: string | null;
  fidelity: string | null;
  live_status: string | null;
  message_count: number;
  child_count?: number;
  parent_session_id?: string | null;
  relationship_type?: string | null;
  trace_coverage?: TraceCoverageEnvelope | null;
}

interface ContentBlock {
  type?: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  tool_use_id?: string;
  content?: string;
  is_error?: boolean;
}

const parentSessionId = 'a1111111-1111-4111-8111-111111111111';
const childSessionId = 'b2222222-2222-4222-8222-222222222222';
const project = 'parity-v2-antigravity-project';
const searchNeedle = 'NeedleAntigravityV2';

before(async () => {
  await waitFor(async () => {
    const [sessionRes, childrenRes, usageRes] = await Promise.all([
      getJson(`/api/v2/sessions/${encodeURIComponent(parentSessionId)}`),
      getJson(`/api/v2/sessions/${encodeURIComponent(parentSessionId)}/children`),
      getJson(`/api/v2/usage/summary?project=${encodeURIComponent(project)}&agent=antigravity`),
    ]);
    if (sessionRes.status !== 200 || childrenRes.status !== 200 || usageRes.status !== 200) return null;
    const session = await sessionRes.json() as SessionEnvelope;
    const children = await childrenRes.json() as { data: SessionEnvelope[] };
    const usage = await usageRes.json() as { total_usage_events: number };
    if (!session.trace_coverage) return null;
    if (!children.data.some(child => child.id === childSessionId)) return null;
    if (usage.total_usage_events < 3) return null;
    return session;
  }, {
    timeoutMs: 15_000,
    intervalMs: 200,
    message: `Antigravity fixture session ${parentSessionId} never reached full v2 readiness`,
  });
});

test('antigravity session list, detail, messages, tool calls/results, subagent links, and trace coverage', async () => {
  const listRes = await getJson(`/api/v2/sessions?project=${encodeURIComponent(project)}&agent=antigravity`);
  assert.equal(listRes.status, 200);
  const listBody = await listRes.json() as { data: SessionEnvelope[] };
  const listedParent = listBody.data.find(row => row.id === parentSessionId);
  assert.ok(listedParent, `expected ${parentSessionId} in sessions list`);
  assert.equal(listedParent.project, project);
  assert.equal(listedParent.agent, 'antigravity');
  assert.equal(listedParent.title, 'Antigravity V2 Contract Session');
  assert.equal(listedParent.integration_mode, 'antigravity-transcript');
  assert.equal(listedParent.fidelity, 'full');
  assert.equal(listedParent.child_count, 1);
  assert.equal(
    listBody.data.some(row => row.id === childSessionId),
    false,
    'linked subagent child should nest under parent in top-level sessions list',
  );

  const detailRes = await getJson(`/api/v2/sessions/${encodeURIComponent(parentSessionId)}`);
  assert.equal(detailRes.status, 200);
  const detail = await detailRes.json() as SessionEnvelope;
  assert.equal(detail.id, parentSessionId);
  assert.ok(detail.message_count >= 5, `expected >= 5 messages, got ${detail.message_count}`);
  assert.ok(detail.trace_coverage, 'expected trace_coverage on session detail');
  assert.equal(detail.trace_coverage.has_full_transcript, true);
  assert.equal(detail.trace_coverage.has_tool_details, true);
  assert.equal(detail.trace_coverage.has_token_usage, true);
  assert.equal(detail.trace_coverage.has_cost, true);
  assert.equal(typeof detail.trace_coverage.has_reasoning, 'boolean');
  assert.ok(
    ['high', 'medium', 'low'].includes(detail.trace_coverage.projection_confidence ?? ''),
    `unexpected projection_confidence ${detail.trace_coverage.projection_confidence}`,
  );

  const messagesRes = await getJson(`/api/v2/sessions/${encodeURIComponent(parentSessionId)}/messages`);
  assert.equal(messagesRes.status, 200);
  const messagesBody = await messagesRes.json() as {
    data: Array<{ role: string; content: string; has_thinking: number; has_tool_use: number }>;
    total: number;
  };
  assert.ok(messagesBody.total >= 5, `expected >= 5 messages, got ${messagesBody.total}`);
  const roles = messagesBody.data.map(m => m.role);
  assert.ok(roles.includes('user'), 'expected user messages');
  assert.ok(roles.includes('assistant'), 'expected assistant messages');

  const blocks: ContentBlock[] = messagesBody.data.flatMap(message => {
    try {
      const parsed = JSON.parse(message.content) as unknown;
      return Array.isArray(parsed) ? parsed as ContentBlock[] : [];
    } catch {
      return [];
    }
  });
  const textContent = blocks.filter(b => b.type === 'text').map(b => b.text ?? '').join('\n');
  assert.ok(textContent.includes(searchNeedle), 'expected search needle in message text');
  assert.equal(textContent.includes('<USER_REQUEST>'), false, 'harness tags must be stripped');
  assert.ok(blocks.some(b => b.type === 'thinking' && (b.thinking ?? '').includes(searchNeedle)));

  const toolUses = blocks.filter(b => b.type === 'tool_use');
  const toolResults = blocks.filter(b => b.type === 'tool_result');
  assert.ok(toolUses.some(b => b.id === 'call_agr_v2_read' && b.name === 'read_file'));
  assert.ok(toolUses.some(b => b.id === 'call_agr_v2_subagent' && b.name === 'invoke_subagent'));
  assert.ok(toolResults.some(b => b.tool_use_id === 'call_agr_v2_read' && b.is_error === false));
  assert.ok(toolResults.some(b => b.tool_use_id === 'call_agr_v2_subagent' && b.is_error === false));

  const childrenRes = await getJson(`/api/v2/sessions/${encodeURIComponent(parentSessionId)}/children`);
  assert.equal(childrenRes.status, 200);
  const childrenBody = await childrenRes.json() as { data: SessionEnvelope[] };
  assert.equal(childrenBody.data.length, 1);
  assert.equal(childrenBody.data[0]?.id, childSessionId);
  assert.equal(childrenBody.data[0]?.parent_session_id, parentSessionId);
  assert.equal(childrenBody.data[0]?.relationship_type, 'subagent');
  assert.equal(childrenBody.data[0]?.title, 'Contract Subagent');

  const tracesListRes = await getJson(
    `/api/v2/trace-quality/traces?session_id=${encodeURIComponent(parentSessionId)}&agent=antigravity`,
  );
  assert.equal(tracesListRes.status, 200);
  const tracesListBody = await tracesListRes.json() as {
    data: Array<{ id: string; session_id: string; agent_type: string; coverage: TraceCoverageEnvelope }>;
  };
  const listedTrace = tracesListBody.data.find(row => row.session_id === parentSessionId);
  assert.ok(listedTrace, `expected trace-quality entry for ${parentSessionId}`);
  assert.equal(listedTrace.agent_type, 'antigravity');
  assert.equal(listedTrace.coverage.has_full_transcript, true);

  const traceDetailRes = await getJson(`/api/v2/trace-quality/traces/${encodeURIComponent(listedTrace.id)}`);
  assert.equal(traceDetailRes.status, 200);
  const traceDetail = await traceDetailRes.json() as {
    trace: { id: string; session_id: string; agent_type: string; coverage: TraceCoverageEnvelope };
  };
  assert.equal(traceDetail.trace.session_id, parentSessionId);
  assert.equal(traceDetail.trace.agent_type, 'antigravity');
  assert.equal(traceDetail.trace.coverage.has_tool_details, true);
});

test('antigravity session is searchable and reflected in analytics', async () => {
  const searchRes = await getJson(
    `/api/v2/search?q=${encodeURIComponent(searchNeedle)}&project=${encodeURIComponent(project)}&agent=antigravity`,
  );
  assert.equal(searchRes.status, 200);
  const searchBody = await searchRes.json() as {
    data: Array<{ session_id: string; snippet: string; session_agent: string; session_project: string | null }>;
    total: number;
  };
  assert.ok(searchBody.total >= 1, 'expected at least one search hit');
  assert.ok(searchBody.data.some(hit => hit.session_id === parentSessionId));
  assert.ok(searchBody.data.some(hit => hit.snippet.includes('<mark>')));
  assert.ok(searchBody.data.every(hit => hit.session_agent === 'antigravity'));
  assert.ok(searchBody.data.every(hit => hit.session_project === project));

  const summaryRes = await getJson(`/api/v2/analytics/summary?project=${encodeURIComponent(project)}&agent=antigravity`);
  assert.equal(summaryRes.status, 200);
  const summary = await summaryRes.json() as {
    total_sessions: number;
    total_messages: number;
    total_user_messages: number;
  };
  assert.equal(summary.total_sessions, 1);
  assert.ok(summary.total_messages >= 5, `expected >= 5 messages, got ${summary.total_messages}`);
  assert.ok(summary.total_user_messages >= 1, `expected >= 1 user message, got ${summary.total_user_messages}`);

  const toolsRes = await getJson(`/api/v2/analytics/tools?project=${encodeURIComponent(project)}&agent=antigravity`);
  assert.equal(toolsRes.status, 200);
  const tools = await toolsRes.json() as { data: Array<{ tool_name: string; count: number }> };
  assert.ok(tools.data.some(tool => tool.tool_name === 'read_file' && tool.count >= 1));
  assert.ok(tools.data.some(tool => tool.tool_name === 'invoke_subagent' && tool.count >= 1));

  const agentsRes = await getJson('/api/v2/analytics/agents');
  assert.equal(agentsRes.status, 200);
  const agents = await agentsRes.json() as { data: Array<{ agent: string; session_count: number }> };
  assert.ok(agents.data.some(row => row.agent === 'antigravity' && row.session_count >= 1));
});

test('antigravity session populates live and monitor endpoints', async () => {
  const liveListRes = await getJson(`/api/v2/live/sessions?project=${encodeURIComponent(project)}&agent=antigravity`);
  assert.equal(liveListRes.status, 200);
  const liveList = await liveListRes.json() as { data: SessionEnvelope[] };
  const liveParent = liveList.data.find(row => row.id === parentSessionId);
  assert.ok(liveParent, `expected ${parentSessionId} in live session list`);
  assert.equal(liveParent.integration_mode, 'antigravity-transcript');
  assert.equal(liveParent.fidelity, 'full');

  const liveDetailRes = await getJson(`/api/v2/live/sessions/${encodeURIComponent(parentSessionId)}`);
  assert.equal(liveDetailRes.status, 200);
  const liveDetail = await liveDetailRes.json() as SessionEnvelope;
  assert.equal(liveDetail.id, parentSessionId);
  assert.ok(liveDetail.trace_coverage, 'expected trace_coverage on live session detail');
  assert.equal(liveDetail.trace_coverage.has_full_transcript, true);

  const turnsRes = await getJson(`/api/v2/live/sessions/${encodeURIComponent(parentSessionId)}/turns`);
  assert.equal(turnsRes.status, 200);
  const turnsBody = await turnsRes.json() as { data: Array<{ title: string | null }> };
  assert.ok(turnsBody.data.length >= 1, `expected >= 1 turn, got ${turnsBody.data.length}`);

  const itemsRes = await getJson(`/api/v2/live/sessions/${encodeURIComponent(parentSessionId)}/items`);
  assert.equal(itemsRes.status, 200);
  const itemsBody = await itemsRes.json() as {
    data: Array<{ kind: string; payload_json: string }>;
    total: number;
  };
  assert.ok(itemsBody.total >= 6, `expected >= 6 live items, got ${itemsBody.total}`);
  const kinds = new Set(itemsBody.data.map(item => item.kind));
  assert.ok(kinds.has('user_message'));
  assert.ok(kinds.has('assistant_message'));
  assert.ok(kinds.has('reasoning'));
  assert.ok(kinds.has('tool_call'));
  assert.ok(kinds.has('tool_result'));

  const monitorListRes = await getJson(`/api/v2/monitor/sessions?project=${encodeURIComponent(project)}&agent=antigravity`);
  assert.equal(monitorListRes.status, 200);
  const monitorList = await monitorListRes.json() as {
    sessions: Array<{ id: string; agent_type: string; project: string | null; event_count: number; tokens_in: number; tokens_out: number }>;
    total: number;
  };
  const monitorParent = monitorList.sessions.find(row => row.id === parentSessionId);
  assert.ok(monitorParent, `expected ${parentSessionId} in monitor sessions`);
  assert.equal(monitorParent.agent_type, 'antigravity');
  assert.equal(monitorParent.project, project);
  assert.ok(monitorParent.event_count >= 5);
  assert.equal(monitorParent.tokens_in, 150_000);
  assert.equal(monitorParent.tokens_out, 20_000);

  const monitorDetailRes = await getJson(`/api/v2/monitor/sessions/${encodeURIComponent(parentSessionId)}?event_limit=50`);
  assert.equal(monitorDetailRes.status, 200);
  const monitorDetail = await monitorDetailRes.json() as {
    session: { id: string; agent_type: string };
    events: Array<{ event_type: string; tool_name: string | null; model: string | null }>;
  };
  assert.equal(monitorDetail.session.id, parentSessionId);
  assert.equal(monitorDetail.session.agent_type, 'antigravity');
  assert.ok(monitorDetail.events.some(event => event.event_type === 'llm_response' && event.model === 'gemini-4-neon'));
  assert.ok(monitorDetail.events.some(event => event.event_type === 'tool_use' && event.tool_name === 'read_file'));
});

test('antigravity usage summary, models, and daily endpoints aggregate billed generations', async () => {
  const summaryRes = await getJson(`/api/v2/usage/summary?project=${encodeURIComponent(project)}&agent=antigravity`);
  assert.equal(summaryRes.status, 200);
  const summary = await summaryRes.json() as {
    total_cost_usd: number;
    total_input_tokens: number;
    total_output_tokens: number;
    total_cache_read_tokens: number;
    total_usage_events: number;
    total_sessions: number;
    coverage: { usage_events: number; usage_sessions: number };
  };
  assert.equal(summary.total_usage_events, 3);
  assert.equal(summary.total_sessions, 2);
  assert.equal(summary.total_input_tokens, 190_000);
  assert.equal(summary.total_output_tokens, 24_000);
  assert.equal(summary.total_cache_read_tokens, 100_000);
  assert.ok(Math.abs(summary.total_cost_usd - 0.855) < 1e-6, `expected $0.855, got ${summary.total_cost_usd}`);
  assert.equal(summary.coverage.usage_events, 3);
  assert.equal(summary.coverage.usage_sessions, 2);

  const modelsRes = await getJson(`/api/v2/usage/models?project=${encodeURIComponent(project)}&agent=antigravity`);
  assert.equal(modelsRes.status, 200);
  const modelsBody = await modelsRes.json() as {
    data: Array<{ model: string; usage_events: number; input_tokens: number; output_tokens: number; cost_usd: number }>;
  };
  const neon = modelsBody.data.find(row => row.model === 'gemini-4-neon');
  const hydrogen = modelsBody.data.find(row => row.model === 'gemini-4-hydrogen');
  assert.ok(neon, 'expected gemini-4-neon in usage/models');
  assert.equal(neon.usage_events, 2);
  assert.equal(neon.input_tokens, 150_000);
  assert.equal(neon.output_tokens, 20_000);
  assert.ok(Math.abs(neon.cost_usd - 0.765) < 1e-6, `expected neon $0.765, got ${neon.cost_usd}`);
  assert.ok(hydrogen, 'expected gemini-4-hydrogen in usage/models');
  assert.equal(hydrogen.usage_events, 1);
  assert.equal(hydrogen.input_tokens, 40_000);
  assert.equal(hydrogen.output_tokens, 4_000);
  assert.ok(Math.abs(hydrogen.cost_usd - 0.09) < 1e-6, `expected hydrogen $0.09, got ${hydrogen.cost_usd}`);

  const dailyRes = await getJson(`/api/v2/usage/daily?project=${encodeURIComponent(project)}&agent=antigravity`);
  assert.equal(dailyRes.status, 200);
  const dailyBody = await dailyRes.json() as {
    data: Array<{ date: string; usage_events: number; cost_usd: number }>;
    coverage: { usage_events: number };
  };
  assert.ok(dailyBody.data.length >= 1, 'expected at least one daily bucket');
  assert.equal(dailyBody.coverage.usage_events, 3);
  assert.equal(dailyBody.data.reduce((sum, row) => sum + row.usage_events, 0), 3);

  const modelsDailyRes = await getJson(`/api/v2/usage/models/daily?project=${encodeURIComponent(project)}&agent=antigravity`);
  assert.equal(modelsDailyRes.status, 200);
  const modelsDailyBody = await modelsDailyRes.json() as {
    data: Array<{ date: string; models: Array<{ model: string; usage_events: number; cost_usd: number }> }>;
  };
  const flattened = modelsDailyBody.data.flatMap(point => point.models);
  assert.ok(flattened.some(row => row.model === 'gemini-4-neon' && row.usage_events >= 1));
  assert.ok(flattened.some(row => row.model === 'gemini-4-hydrogen' && row.usage_events >= 1));
});

test('antigravity session skill-context exposes start-up instruction loads, skill catalog, and content-free privacy', async () => {
  const res = await getJson(`/api/v2/sessions/${encodeURIComponent(parentSessionId)}/skill-context`);
  assert.equal(res.status, 200);
  const rawText = await res.text();
  assert.equal(
    rawText.includes('PARITY_SECRET_RULE_BODY_NEVER_STORE'),
    false,
    'rule bodies must never appear in skill-context API responses',
  );

  const body = JSON.parse(rawText) as {
    sessionId: string;
    harness: string;
    instructions: {
      observable: boolean;
      occurrences: Array<{
        source: string;
        filePath: string | null;
        memoryType: string | null;
        loadReason: string | null;
      }>;
    };
    catalog: {
      observable: boolean;
      occurrences: Array<{
        source: string;
        truncation: string;
        measurement: { value: number; unit: string; method: string; exact: boolean } | null;
        runtime: { model: string | null; representation: string | null };
        entries: Array<{
          name: string;
          descriptionFingerprint: string | null;
          sourceLocation: string | null;
          sourceScope: string | null;
        }>;
      }>;
    };
  };

  assert.equal(body.sessionId, parentSessionId);
  assert.equal(body.harness, 'antigravity');

  assert.equal(body.instructions.observable, true);
  assert.equal(body.instructions.occurrences.length, 2);
  assert.equal(body.instructions.occurrences[0]?.source, 'antigravity_prompt_section');
  assert.equal(body.instructions.occurrences[0]?.filePath, '/Users/parity/.gemini/GEMINI.md');
  assert.equal(body.instructions.occurrences[0]?.memoryType, 'user_global');
  assert.equal(body.instructions.occurrences[0]?.loadReason, 'startup_prompt_section');
  assert.equal(body.instructions.occurrences[1]?.filePath, `/Users/parity/Dev/${project}/AGENTS.md`);
  assert.equal(body.instructions.occurrences[1]?.memoryType, 'AGENTS.md');

  assert.equal(body.catalog.observable, true);
  assert.equal(body.catalog.occurrences.length, 1);
  const occurrence = body.catalog.occurrences[0]!;
  assert.equal(occurrence.source, 'antigravity_prompt_section');
  assert.equal(occurrence.truncation, 'not_observed');
  assert.ok(occurrence.measurement && occurrence.measurement.value > 0);
  assert.equal(occurrence.measurement.unit, 'utf8_bytes');
  assert.equal(occurrence.measurement.method, 'retained_catalog_block_utf8_bytes/v1');
  assert.equal(occurrence.measurement.exact, true);
  assert.equal(occurrence.runtime.model, 'gemini-4-neon');
  assert.equal(occurrence.runtime.representation, 'prompt_section_latest_gen');
  assert.deepEqual(
    occurrence.entries.map(entry => ({
      name: entry.name,
      sourceLocation: entry.sourceLocation,
      sourceScope: entry.sourceScope,
      hasFingerprint: typeof entry.descriptionFingerprint === 'string' && entry.descriptionFingerprint.length === 64,
    })),
    [
      {
        name: 'diagnose',
        sourceLocation: '/Users/parity/.gemini/config/skills/diagnose/SKILL.md',
        sourceScope: 'global',
        hasFingerprint: true,
      },
      {
        name: 'antigravity-guide',
        sourceLocation: '/Users/parity/.gemini/antigravity-cli/builtin/skills/antigravity_guide/SKILL.md',
        sourceScope: 'builtin',
        hasFingerprint: true,
      },
    ],
  );
});
