import { Router, type Request, type Response } from 'express';
import { InvalidSearchCursorError } from '../../db/search-cursor.js';
import {
  getOperationalMetricSummary,
  listBrowsingSessions,
  listObservedSessions,
  getDailyConversationActivity,
  listObservedExecutions,
  getBrowsingSession,
  getSessionChildren,
  getSessionMessages,
  getSessionActivity,
  getSessionFriction,
  getSessionContext,
  getSessionGitActivity,
  listPinnedMessages,
  pinMessage,
  unpinMessage,
  listLiveSessions,
  getLiveSession,
  getSessionTurns,
  getSessionItems,
  resolveRetiredSessionAlias,
  searchMessages,
  getMonitorToolStats,
  listMonitorSessions,
  listMonitorEvents,
  getMonitorStats,
  getMonitorFilterOptions,
  getMonitorSessionWithEvents,
  getMonitorSessionTranscript,
  getInsight,
  deleteInsight,
  getDistinctProjects,
  getDistinctAgents,
  getBenchmarkStudies,
  getBenchmarkStudy,
  refreshSkillCatalogSnapshots,
} from '../../db/v2-queries.js';
import {
  getSessionTraceDetail,
  listSessionObservations,
  listSessionTraces,
} from '../../trace-quality/on-demand.js';
import { liveStreamRouter } from './live-stream.js';
import { browserAgentName } from '../../util/agent-identity.js';
import { generateInsight, InsightAccessChangedError } from '../../insights/service.js';
import { getInsightsListResponse } from '../../insights/responses.js';
import { runRead } from '../../analytics/read-pool.js';
import { resolvePlanValueRange } from '../../usage/plan-value.js';
import { getDb } from '../../db/connection.js';
import { readHarnessDrift } from '../../drift/store.js';
import {
  associateExpectedRealization,
  createExpectedRealization,
  type CreateExpectedRealizationResult,
} from '../../skills/expected-realizations.js';
import { getSessionSkillContext } from '../../skills/session-skill-context.js';
import { getLiveSettingsResponse } from '../../live/responses.js';
import { normalizeCodexSessionId } from '../../util/codex-session-id.js';

export const v2Router = Router();
v2Router.use('/live/stream', liveStreamRouter);

const DATE_PARAM = /^(\d{4}-\d{2}-\d{2})(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/;

function isValidDateParam(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const match = DATE_PARAM.exec(value);
  if (!match || !Number.isFinite(Date.parse(value))) return false;
  // WHY: Date.parse rolls impossible dates into the following month, so check the round trip.
  return new Date(`${match[1]}T00:00:00Z`).toISOString().slice(0, 10) === match[1];
}

// WHY: SQLite treats malformed dates as NULL, which would make a bad request look like a valid empty
// window.
v2Router.use(['/usage', '/analytics'], (req: Request, res: Response, next) => {
  for (const key of ['date_from', 'date_to'] as const) {
    if (req.query[key] !== undefined && !isValidDateParam(req.query[key])) {
      res.status(400).json({ error: `Invalid ${key}: expected YYYY-MM-DD or an ISO timestamp`, code: 'invalid_query' });
      return;
    }
  }
  next();
});

function safeInt(value: string | undefined): number | undefined {
  if (value == null) return undefined;
  const n = parseInt(value, 10);
  return isNaN(n) ? undefined : n;
}

function safeNumber(value: string | undefined): number | undefined {
  if (value == null) return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

function safeString(value: string | string[] | undefined): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function resolveSessionIdParam(
  id: string,
  table: 'browsing_sessions' | 'sessions' | 'events' = 'browsing_sessions',
): string {
  const db = getDb();
  const sql = table === 'browsing_sessions'
    ? 'SELECT 1 FROM browsing_sessions WHERE id = ? LIMIT 1'
    : table === 'sessions'
      ? 'SELECT 1 FROM sessions WHERE id = ? LIMIT 1'
      : 'SELECT 1 FROM events WHERE session_id = ? LIMIT 1';
  if (db.prepare(sql).get(id)) return id;
  const retired = resolveRetiredSessionAlias(db, id);
  if (retired && db.prepare(sql).get(retired)) return retired;
  const canonical = normalizeCodexSessionId(id);
  if (canonical !== id && db.prepare(sql).get(canonical)) return canonical;
  return id;
}

function expectedRealizationInvalidStatus(
  result: Extract<CreateExpectedRealizationResult, { status: 'invalid' }>,
): 400 | 422 {
  const semanticPolicyIssues = new Set([
    'policy_harness_mismatch',
    'unsupported_policy_authority',
    'incomplete_model_identity',
    'invalid_freshness_interval',
    'conflicting_policy_source',
  ]);
  return result.issues.some(issue => semanticPolicyIssues.has(issue.code))
    ? 422
    : 400;
}

function readTraceQualityParams(req: Request): {
  date_from?: string;
  date_to?: string;
  project?: string;
  agent?: string;
  session_id?: string;
  status?: string;
  observation_type?: string;
  model?: string;
  tool?: string;
  tool_name?: string;
  score_name?: string;
  min_score?: number;
  max_score?: number;
  exclude_low_coverage?: boolean;
  kind?: string;
  severity?: string;
  limit?: number;
  offset?: number;
} {
  return {
    date_from: safeString(req.query.date_from as string | string[] | undefined),
    date_to: safeString(req.query.date_to as string | string[] | undefined),
    project: safeString(req.query.project as string | string[] | undefined),
    agent: safeString((req.query.agent ?? req.query.agent_type) as string | string[] | undefined),
    session_id: safeString(req.query.session_id as string | string[] | undefined),
    status: safeString(req.query.status as string | string[] | undefined),
    observation_type: safeString(req.query.observation_type as string | string[] | undefined),
    model: safeString(req.query.model as string | string[] | undefined),
    tool: safeString(req.query.tool as string | string[] | undefined),
    tool_name: safeString(req.query.tool_name as string | string[] | undefined),
    score_name: safeString(req.query.score_name as string | string[] | undefined),
    min_score: safeNumber(req.query.min_score as string | undefined),
    max_score: safeNumber(req.query.max_score as string | undefined),
    exclude_low_coverage: req.query.exclude_low_coverage === 'true',
    kind: safeString(req.query.kind as string | string[] | undefined),
    severity: safeString(req.query.severity as string | string[] | undefined),
    limit: safeInt(req.query.limit as string),
    offset: safeInt(req.query.offset as string),
  };
}

v2Router.get('/activity/daily', (req: Request, res: Response) => {
  const { since, until } = req.query;
  const validDate = (value: unknown): value is string => typeof value === 'string'
    && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value))
    && new Date(value).toISOString().slice(0, 10) === value;
  if (Object.keys(req.query).some(key => !['since', 'until'].includes(key))
    || !validDate(since) || !validDate(until) || since > until
    || Date.parse(until) - Date.parse(since) > 30 * 86400000) {
    res.status(400).json({ error: 'Choose an ordered window of at most 31 days', code: 'invalid_query' });
    return;
  }
  try { res.json(getDailyConversationActivity(since, until)); }
  catch { res.status(503).json({ error: 'Daily activity unavailable; narrow the window or retry', code: 'activity_unavailable' }); }
});

for (const [route, query] of [
  ['/activity/sessions', listObservedSessions],
  ['/activity/executions', listObservedExecutions],
] as const) {
  v2Router.get(route, (req: Request, res: Response) => {
    const allowed = new Set(['limit', 'offset', 'agent', 'date_from', 'date_to']);
    const invalid = Object.entries(req.query).some(([key, value]) => {
      if (!allowed.has(key) || typeof value !== 'string') return true;
      if (key === 'limit' || key === 'offset') {
        return !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))
          || Number(value) < (key === 'limit' ? 1 : 0)
          || Number(value) > (key === 'limit' ? 500 : 1_000_000);
      }
      if (key === 'agent') return !/^[a-zA-Z0-9_-]{1,64}$/.test(value);
      return !/^\d{4}-\d{2}-\d{2}$/.test(value)
        || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value;
    });
    if (invalid || (req.query.date_from && req.query.date_to && req.query.date_from > req.query.date_to)) {
      res.status(400).json({ error: 'Invalid activity query', code: 'invalid_query' });
      return;
    }
    try {
      res.json(query({
        limit: safeInt(req.query.limit as string), offset: safeInt(req.query.offset as string),
        agent: req.query.agent as string | undefined,
        date_from: req.query.date_from as string | undefined, date_to: req.query.date_to as string | undefined,
      }));
    } catch {
      res.status(500).json({ error: 'Failed to list observed activity', code: 'activity_unavailable' });
    }
  });
}

v2Router.get('/sessions', (req: Request, res: Response) => {
  try {
    const params = {
      limit: safeInt(req.query.limit as string),
      cursor: req.query.cursor as string | undefined,
      project: req.query.project as string | undefined,
      agent: req.query.agent as string | undefined,
      date_from: req.query.date_from as string | undefined,
      date_to: req.query.date_to as string | undefined,
      min_messages: safeInt(req.query.min_messages as string),
      max_messages: safeInt(req.query.max_messages as string),
      exclude_empty: req.query.exclude_empty === 'true',
    };
    const result = listBrowsingSessions(params);
    res.json(result);
  } catch (err) {
    console.error('[v2/sessions] Error:', err);
    res.status(500).json({ error: 'Failed to list sessions' });
  }
});

v2Router.get('/metrics', (req: Request, res: Response) => {
  try {
    const summary = getOperationalMetricSummary({
      namePrefix: req.query.name_prefix as string | undefined,
      agentType: req.query.agent as string | undefined,
      sessionId: req.query.session_id as string | undefined,
      since: req.query.since as string | undefined,
      limit: safeInt(req.query.limit as string),
    });
    res.json({ metrics: summary });
  } catch (err) {
    console.error('[v2/metrics] Error:', err);
    res.status(500).json({ error: 'Failed to read operational metrics' });
  }
});

v2Router.get('/sessions/:id', (req: Request, res: Response) => {
  try {
    const session = getBrowsingSession(resolveSessionIdParam(req.params['id'] as string));
    if (!session) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }
    res.json(session);
  } catch (err) {
    console.error('[v2/sessions/:id] Error:', err);
    res.status(500).json({ error: 'Failed to get session' });
  }
});

v2Router.get('/sessions/:id/skill-context', (req: Request, res: Response) => {
  try {
    const context = getSessionSkillContext(getDb(), resolveSessionIdParam(req.params['id'] as string));
    if (!context) {
      res.status(404).json({
        error: 'Session not found',
        code: 'session_not_found',
      });
      return;
    }
    res.json(context);
  } catch (err) {
    console.error('[v2/sessions/:id/skill-context] Error:', err);
    res.status(500).json({ error: 'Failed to get session skill context' });
  }
});

v2Router.put(
  '/sessions/:id/expected-skill-realization',
  (req: Request, res: Response) => {
    try {
      if (!isJsonObject(req.body)) {
        res.status(400).json({
          ok: false,
          status: 'invalid',
          code: 'invalid_json_object',
          issues: [{ path: '', code: 'invalid_object', message: 'must be an object' }],
        });
        return;
      }
      const result = associateExpectedRealization(
        getDb(),
        resolveSessionIdParam(req.params['id'] as string),
        req.body['realizationId'],
      );
      if (result.ok) {
        res.status(result.status === 'associated' ? 201 : 200).json(result);
        return;
      }
      const status = result.status === 'invalid'
        ? 400
        : result.status === 'not_found'
          ? 404
          : result.status === 'conflict'
            ? 409
            : 422;
      res.status(status).json(result);
    } catch (err) {
      console.error('[v2/sessions/:id/expected-skill-realization] Error:', err);
      res.status(500).json({ error: 'Failed to associate expected skill realization' });
    }
  },
);

v2Router.put(
  '/skills/expected-realizations/:id',
  (req: Request, res: Response) => {
    try {
      if (!isJsonObject(req.body)) {
        res.status(400).json({
          ok: false,
          status: 'invalid',
          code: 'invalid_json_object',
          issues: [{ path: '', code: 'invalid_object', message: 'must be an object' }],
        });
        return;
      }
      const resourceId = req.params['id'] as string;
      if (req.body['id'] !== resourceId) {
        res.status(400).json({
          ok: false,
          status: 'invalid',
          code: 'resource_id_mismatch',
          issues: [{
            path: 'id',
            code: 'resource_id_mismatch',
            message: 'must match the resource ID in the request path',
          }],
        });
        return;
      }
      const result = createExpectedRealization(getDb(), req.body);
      if (result.ok) {
        res.status(result.status === 'created' ? 201 : 200).json(result);
        return;
      }
      res.status(
        result.status === 'conflict'
          ? 409
          : expectedRealizationInvalidStatus(result),
      ).json(result);
    } catch (err) {
      console.error('[v2/skills/expected-realizations/:id] Error:', err);
      res.status(500).json({ error: 'Failed to store expected skill realization' });
    }
  },
);

v2Router.get('/sessions/:id/messages', (req: Request, res: Response) => {
  try {
    const sessionId = resolveSessionIdParam(req.params['id'] as string);
    const session = getBrowsingSession(sessionId);
    if (!session) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }

    const params = {
      offset: safeInt(req.query.offset as string),
      limit: safeInt(req.query.limit as string),
      around_ordinal: safeInt(req.query.around_ordinal as string),
    };
    const result = getSessionMessages(sessionId, params);
    res.json(result);
  } catch (err) {
    console.error('[v2/sessions/:id/messages] Error:', err);
    res.status(500).json({ error: 'Failed to get messages' });
  }
});

v2Router.get('/sessions/:id/activity', (req: Request, res: Response) => {
  try {
    const sessionId = resolveSessionIdParam(req.params['id'] as string);
    const session = getBrowsingSession(sessionId);
    if (!session) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }
    res.json(getSessionActivity(sessionId));
  } catch (err) {
    console.error('[v2/sessions/:id/activity] Error:', err);
    res.status(500).json({ error: 'Failed to get session activity' });
  }
});

v2Router.get('/sessions/:id/friction', (req: Request, res: Response) => {
  try {
    const sessionId = resolveSessionIdParam(req.params['id'] as string);
    const session = getBrowsingSession(sessionId);
    if (!session) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }
    res.json({ signals: getSessionFriction(sessionId) });
  } catch (err) {
    console.error('[v2/sessions/:id/friction] Error:', err);
    res.status(500).json({ error: 'Failed to get session friction' });
  }
});

v2Router.get('/sessions/:id/context', (req: Request, res: Response) => {
  try {
    const sessionId = resolveSessionIdParam(req.params['id'] as string);
    const session = getBrowsingSession(sessionId);
    if (!session) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }
    res.json(getSessionContext(sessionId));
  } catch (err) {
    console.error('[v2/sessions/:id/context] Error:', err);
    res.status(500).json({ error: 'Failed to get session context' });
  }
});

v2Router.get('/sessions/:id/git', (req: Request, res: Response) => {
  try {
    const sessionId = resolveSessionIdParam(req.params['id'] as string);
    const session = getBrowsingSession(sessionId);
    if (!session) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }
    res.json(getDb().transaction(() => getSessionGitActivity(sessionId))());
  } catch (err) {
    console.error('[v2/sessions/:id/git] Error:', err);
    res.status(500).json({ error: 'Failed to get session git activity' });
  }
});

v2Router.get('/sessions/:id/pins', (req: Request, res: Response) => {
  try {
    const sessionId = resolveSessionIdParam(req.params['id'] as string);
    const session = getBrowsingSession(sessionId);
    if (!session) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }
    res.json({ data: listPinnedMessages({ session_id: sessionId }) });
  } catch (err) {
    console.error('[v2/sessions/:id/pins] Error:', err);
    res.status(500).json({ error: 'Failed to list session pins' });
  }
});

v2Router.post('/sessions/:id/messages/:messageId/pin', (req: Request, res: Response) => {
  try {
    const sessionId = resolveSessionIdParam(req.params['id'] as string);
    const session = getBrowsingSession(sessionId);
    if (!session) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }

    const messageId = safeInt(req.params['messageId'] as string | undefined);
    if (!messageId) {
      res.status(400).json({ error: 'Invalid message id' });
      return;
    }

    const pinned = pinMessage(sessionId, messageId);
    if (!pinned) {
      res.status(404).json({ error: 'Message not found' });
      return;
    }
    res.status(201).json(pinned);
  } catch (err) {
    console.error('[v2/sessions/:id/messages/:messageId/pin POST] Error:', err);
    res.status(500).json({ error: 'Failed to pin message' });
  }
});

v2Router.delete('/sessions/:id/messages/:messageId/pin', (req: Request, res: Response) => {
  try {
    const sessionId = resolveSessionIdParam(req.params['id'] as string);
    const session = getBrowsingSession(sessionId);
    if (!session) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }

    const messageId = safeInt(req.params['messageId'] as string | undefined);
    if (!messageId) {
      res.status(400).json({ error: 'Invalid message id' });
      return;
    }

    const result = unpinMessage(sessionId, messageId);
    if (!result.removed) {
      res.status(404).json({ error: 'Pin not found' });
      return;
    }
    res.json(result);
  } catch (err) {
    console.error('[v2/sessions/:id/messages/:messageId/pin DELETE] Error:', err);
    res.status(500).json({ error: 'Failed to unpin message' });
  }
});

v2Router.get('/sessions/:id/children', (req: Request, res: Response) => {
  try {
    const children = getSessionChildren(resolveSessionIdParam(req.params['id'] as string));
    res.json({ data: children });
  } catch (err) {
    console.error('[v2/sessions/:id/children] Error:', err);
    res.status(500).json({ error: 'Failed to get children' });
  }
});

v2Router.get('/pins', (req: Request, res: Response) => {
  try {
    res.json({ data: listPinnedMessages({ project: req.query.project as string | undefined }) });
  } catch (err) {
    console.error('[v2/pins] Error:', err);
    res.status(500).json({ error: 'Failed to list pins' });
  }
});

function splitKinds(value: string | undefined): string[] | undefined {
  if (!value) return undefined;
  const kinds = value.split(',').map(part => part.trim()).filter(Boolean);
  return kinds.length > 0 ? kinds : undefined;
}

v2Router.get('/live/settings', (_req: Request, res: Response) => {
  res.json(getLiveSettingsResponse());
});

v2Router.get('/live/sessions', (req: Request, res: Response) => {
  try {
    const params = {
      limit: safeInt(req.query.limit as string),
      cursor: req.query.cursor as string | undefined,
      project: req.query.project as string | undefined,
      agent: req.query.agent as string | undefined,
      live_status: req.query.live_status as string | undefined,
      fidelity: req.query.fidelity as string | undefined,
      active_only: req.query.active_only === 'true',
    };
    res.json(listLiveSessions(params));
  } catch (err) {
    console.error('[v2/live/sessions] Error:', err);
    res.status(500).json({ error: 'Failed to list live sessions' });
  }
});

v2Router.get('/live/sessions/:id', (req: Request, res: Response) => {
  try {
    const session = getLiveSession(resolveSessionIdParam(req.params['id'] as string));
    if (!session) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }
    res.json(session);
  } catch (err) {
    console.error('[v2/live/sessions/:id] Error:', err);
    res.status(500).json({ error: 'Failed to get live session' });
  }
});

v2Router.get('/live/sessions/:id/turns', (req: Request, res: Response) => {
  try {
    const sessionId = resolveSessionIdParam(req.params['id'] as string);
    const session = getLiveSession(sessionId);
    if (!session) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }
    res.json({ data: getSessionTurns(sessionId) });
  } catch (err) {
    console.error('[v2/live/sessions/:id/turns] Error:', err);
    res.status(500).json({ error: 'Failed to get live turns' });
  }
});

v2Router.get('/live/sessions/:id/items', (req: Request, res: Response) => {
  try {
    const sessionId = resolveSessionIdParam(req.params['id'] as string);
    const session = getLiveSession(sessionId);
    if (!session) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }
    const cursor = req.query.cursor as string | undefined;
    const before = req.query.before as string | undefined;
    // WHY: A malformed cursor would otherwise look like the end of the list.
    if ((cursor !== undefined && !/^\d+$/.test(cursor)) || (before !== undefined && !/^\d+$/.test(before))) {
      res.status(400).json({ error: 'Invalid cursor' });
      return;
    }
    const params = {
      cursor,
      before,
      tail: req.query.tail === '1' || req.query.tail === 'true',
      limit: safeInt(req.query.limit as string),
      kinds: splitKinds(req.query.kinds as string | undefined),
    };
    res.json(getSessionItems(sessionId, params));
  } catch (err) {
    console.error('[v2/live/sessions/:id/items] Error:', err);
    res.status(500).json({ error: 'Failed to get live items' });
  }
});

v2Router.get('/search', (req: Request, res: Response) => {
  const q = req.query.q as string | undefined;
  if (!q || !q.trim()) {
    res.status(400).json({ error: 'Query parameter "q" is required' });
    return;
  }

  try {
    const sort: 'recent' | 'relevance' = req.query.sort === 'relevance' ? 'relevance' : 'recent';
    const params = {
      q: q.trim(),
      project: req.query.project as string | undefined,
      agent: req.query.agent as string | undefined,
      sort,
      limit: safeInt(req.query.limit as string),
      cursor: req.query.cursor as string | undefined,
    };
    const result = searchMessages(params);
    res.json(result);
  } catch (err) {
    if (err instanceof InvalidSearchCursorError) {
      res.status(400).json({ error: err.message });
      return;
    }
    const sqliteErr = err as { code?: string };
    if (sqliteErr.code === 'SQLITE_ERROR') {
      res.status(400).json({ error: 'Invalid search query syntax' });
      return;
    }
    console.error('[v2/search] Error:', err);
    res.status(500).json({ error: 'Search failed' });
  }
});

function readAnalyticsParams(req: Request): {
  project?: string;
  agent?: string;
  date_from?: string;
  date_to?: string;
  model?: string;
  provider?: string;
  tier?: string;
  include_benchmark?: boolean;
  limit?: number;
} {
  return {
    project: req.query.project as string | undefined,
    agent: req.query.agent as string | undefined,
    date_from: req.query.date_from as string | undefined,
    date_to: req.query.date_to as string | undefined,
    model: req.query.model as string | undefined,
    provider: req.query.provider as string | undefined,
    tier: req.query.tier as string | undefined,
    include_benchmark: req.query.include_benchmark === 'true',
    limit: safeInt(req.query.limit as string),
  };
}

function isInsightKind(value: unknown): value is 'overview' | 'workflow' | 'usage' {
  return value === 'overview' || value === 'workflow' || value === 'usage';
}

function isInsightProvider(value: unknown): value is 'openai' | 'anthropic' | 'gemini' {
  return value === 'openai' || value === 'anthropic' || value === 'gemini';
}

v2Router.get('/analytics/summary', async (req: Request, res: Response) => {
  try {
    const params = readAnalyticsParams(req);
    res.json(await runRead('analytics.summary', params));
  } catch (err) {
    console.error('[v2/analytics/summary] Error:', err);
    res.status(500).json({ error: 'Failed to get analytics summary' });
  }
});

v2Router.get('/analytics/activity', async (req: Request, res: Response) => {
  try {
    const params = readAnalyticsParams(req);
    res.json(await runRead('analytics.activity', params));
  } catch (err) {
    console.error('[v2/analytics/activity] Error:', err);
    res.status(500).json({ error: 'Failed to get activity data' });
  }
});

v2Router.get('/analytics/projects', async (req: Request, res: Response) => {
  try {
    const params = readAnalyticsParams(req);
    res.json(await runRead('analytics.projects', params));
  } catch (err) {
    console.error('[v2/analytics/projects] Error:', err);
    res.status(500).json({ error: 'Failed to get project data' });
  }
});

v2Router.get('/analytics/tools', async (req: Request, res: Response) => {
  try {
    const params = readAnalyticsParams(req);
    res.json(await runRead('analytics.tools', params));
  } catch (err) {
    console.error('[v2/analytics/tools] Error:', err);
    res.status(500).json({ error: 'Failed to get tool data' });
  }
});

v2Router.get('/monitor/tools', (req: Request, res: Response) => {
  try {
    const params = {
      project: safeString(req.query.project as string | string[] | undefined),
      agent: safeString((req.query.agent ?? req.query.agent_type) as string | string[] | undefined),
      date_from: safeString((req.query.date_from ?? req.query.since) as string | string[] | undefined),
      date_to: safeString(req.query.date_to as string | string[] | undefined),
    };
    res.json({ tools: getMonitorToolStats(params) });
  } catch (err) {
    console.error('[v2/monitor/tools] Error:', err);
    res.status(500).json({ error: 'Failed to get monitor tool data' });
  }
});

v2Router.get('/monitor/sessions', (req: Request, res: Response) => {
  try {
    const params = {
      status: safeString(req.query.status as string | string[] | undefined),
      exclude_status: safeString(req.query.exclude_status as string | string[] | undefined),
      project: safeString(req.query.project as string | string[] | undefined),
      agent: safeString((req.query.agent ?? req.query.agent_type) as string | string[] | undefined),
      date_from: safeString((req.query.date_from ?? req.query.since) as string | string[] | undefined),
      date_to: safeString(req.query.date_to as string | string[] | undefined),
      limit: safeInt(req.query.limit as string),
    };
    res.json(listMonitorSessions(params));
  } catch (err) {
    console.error('[v2/monitor/sessions] Error:', err);
    res.status(500).json({ error: 'Failed to list monitor sessions' });
  }
});

v2Router.get('/monitor/events', (req: Request, res: Response) => {
  try {
    const params = {
      limit: safeInt(req.query.limit as string),
      offset: safeInt(req.query.offset as string),
      agent: safeString((req.query.agent ?? req.query.agent_type) as string | string[] | undefined),
      event_type: safeString(req.query.event_type as string | string[] | undefined),
      tool_name: safeString(req.query.tool_name as string | string[] | undefined),
      session_id: safeString(req.query.session_id as string | string[] | undefined),
      branch: safeString(req.query.branch as string | string[] | undefined),
      model: safeString(req.query.model as string | string[] | undefined),
      source: safeString(req.query.source as string | string[] | undefined),
      since: safeString(req.query.since as string | string[] | undefined),
      until: safeString(req.query.until as string | string[] | undefined),
    };
    res.json(listMonitorEvents(params));
  } catch (err) {
    console.error('[v2/monitor/events] Error:', err);
    res.status(500).json({ error: 'Failed to list monitor events' });
  }
});

v2Router.get('/monitor/stats', (req: Request, res: Response) => {
  try {
    const params = {
      agent: safeString((req.query.agent ?? req.query.agent_type) as string | string[] | undefined),
      since: safeString((req.query.since ?? req.query.date_from) as string | string[] | undefined),
    };
    res.json(getMonitorStats(params));
  } catch (err) {
    console.error('[v2/monitor/stats] Error:', err);
    res.status(500).json({ error: 'Failed to get monitor stats' });
  }
});

v2Router.get('/monitor/filter-options', (_req: Request, res: Response) => {
  try {
    res.json(getMonitorFilterOptions());
  } catch (err) {
    console.error('[v2/monitor/filter-options] Error:', err);
    res.status(500).json({ error: 'Failed to get monitor filter options' });
  }
});

v2Router.get('/monitor/sessions/:id/transcript', (req: Request, res: Response) => {
  try {
    const transcript = getMonitorSessionTranscript(resolveSessionIdParam(req.params['id'] as string, 'events'));
    if (!transcript) {
      res.status(404).json({ error: 'No transcript data for this session' });
      return;
    }
    res.json(transcript);
  } catch (err) {
    console.error('[v2/monitor/sessions/:id/transcript] Error:', err);
    res.status(500).json({ error: 'Failed to get monitor session transcript' });
  }
});

v2Router.get('/monitor/sessions/:id', (req: Request, res: Response) => {
  try {
    const eventLimit = safeInt((req.query.event_limit ?? req.query.limit) as string) ?? 10;
    const result = getMonitorSessionWithEvents(resolveSessionIdParam(req.params['id'] as string, 'sessions'), eventLimit);
    if (!result.session) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }
    res.json(result);
  } catch (err) {
    console.error('[v2/monitor/sessions/:id] Error:', err);
    res.status(500).json({ error: 'Failed to get monitor session detail' });
  }
});

v2Router.get('/analytics/skills/daily', async (req: Request, res: Response) => {
  try {
    const params = readAnalyticsParams(req);
    res.json(await runRead('analytics.skills.daily', params));
  } catch (err) {
    console.error('[v2/analytics/skills/daily] Error:', err);
    res.status(500).json({ error: 'Failed to get skill analytics' });
  }
});

v2Router.get('/analytics/skills/health', async (req: Request, res: Response) => {
  try {
    const params = readAnalyticsParams(req);
    res.json(await runRead('analytics.skills.health', params, refreshSkillCatalogSnapshots()));
  } catch (err) {
    console.error('[v2/analytics/skills/health] Error:', err);
    res.status(500).json({ error: 'Failed to get skill health' });
  }
});

v2Router.get('/analytics/hour-of-week', async (req: Request, res: Response) => {
  try {
    const params = readAnalyticsParams(req);
    res.json(await runRead('analytics.hourOfWeek', params));
  } catch (err) {
    console.error('[v2/analytics/hour-of-week] Error:', err);
    res.status(500).json({ error: 'Failed to get hour-of-week analytics' });
  }
});

v2Router.get('/analytics/top-sessions', async (req: Request, res: Response) => {
  try {
    const params = readAnalyticsParams(req);
    res.json(await runRead('analytics.topSessions', params));
  } catch (err) {
    console.error('[v2/analytics/top-sessions] Error:', err);
    res.status(500).json({ error: 'Failed to get top sessions analytics' });
  }
});

v2Router.get('/analytics/headlines', async (req: Request, res: Response) => {
  try {
    const params = readAnalyticsParams(req);
    res.json(await runRead('analytics.headlines', params));
  } catch (err) {
    console.error('[v2/analytics/headlines] Error:', err);
    res.status(500).json({ error: 'Failed to get analytics headlines' });
  }
});

v2Router.get('/analytics/session-depth', async (req: Request, res: Response) => {
  try {
    const params = readAnalyticsParams(req);
    res.json(await runRead('analytics.sessionDepth', params));
  } catch (err) {
    console.error('[v2/analytics/session-depth] Error:', err);
    res.status(500).json({ error: 'Failed to get session depth' });
  }
});

v2Router.get('/analytics/context', async (req: Request, res: Response) => {
  try {
    const params = readAnalyticsParams(req);
    res.json(await runRead('analytics.context', params));
  } catch (err) {
    console.error('[v2/analytics/context] Error:', err);
    res.status(500).json({ error: 'Failed to get context sizes' });
  }
});

v2Router.get('/analytics/delegation', async (req: Request, res: Response) => {
  try {
    const params = readAnalyticsParams(req);
    res.json(await runRead('analytics.delegation', params));
  } catch (err) {
    console.error('[v2/analytics/delegation] Error:', err);
    res.status(500).json({ error: 'Failed to get delegated work' });
  }
});

v2Router.get('/analytics/friction', async (req: Request, res: Response) => {
  try {
    const params = readAnalyticsParams(req);
    res.json(await runRead('analytics.friction', params));
  } catch (err) {
    console.error('[v2/analytics/friction] Error:', err);
    res.status(500).json({ error: 'Failed to get session friction' });
  }
});

v2Router.get('/analytics/change-markers', async (req: Request, res: Response) => {
  try {
    const params = readAnalyticsParams(req);
    res.json(await runRead('analytics.changeMarkers', params));
  } catch (err) {
    console.error('[v2/analytics/change-markers] Error:', err);
    res.status(500).json({ error: 'Failed to get change markers' });
  }
});

v2Router.get('/analytics/outcomes', async (req: Request, res: Response) => {
  try {
    const params = readAnalyticsParams(req);
    res.json(await runRead('analytics.outcomes', params));
  } catch (err) {
    console.error('[v2/analytics/outcomes] Error:', err);
    res.status(500).json({ error: 'Failed to get cost per outcome' });
  }
});

v2Router.get('/analytics/outcome-comparison', async (req: Request, res: Response) => {
  const rawMin = typeof req.query.min_cell_prs === 'string' ? req.query.min_cell_prs.trim() : undefined;
  let minCellPrs: number | undefined;
  if (rawMin !== undefined) {
    if (!/^\d+$/.test(rawMin) || Number(rawMin) < 1) {
      res.status(400).json({ error: 'min_cell_prs must be a positive integer', code: 'invalid_query' });
      return;
    }
    minCellPrs = Number(rawMin);
  }
  const rawBaseline = typeof req.query.baseline === 'string' ? req.query.baseline.trim() : undefined;
  const rawComparison = typeof req.query.comparison === 'string' ? req.query.comparison.trim() : undefined;
  if (rawBaseline === '' || rawComparison === '') {
    res.status(400).json({ error: 'baseline and comparison must be non-empty agent names', code: 'invalid_query' });
    return;
  }
  const baseline = rawBaseline ? browserAgentName(rawBaseline) : 'claude';
  const comparison = rawComparison ? browserAgentName(rawComparison) : 'codex';
  if (baseline === comparison) {
    res.status(400).json({ error: 'baseline and comparison must name two distinct agents', code: 'invalid_query' });
    return;
  }
  try {
    const params = readAnalyticsParams(req);
    res.json(await runRead('analytics.outcomeComparison', {
      date_from: params.date_from,
      date_to: params.date_to,
      project: params.project,
      baseline,
      comparison,
      minCellPrs,
    }));
  } catch (err) {
    console.error('[v2/analytics/outcome-comparison] Error:', err);
    res.status(500).json({ error: 'Failed to get outcome comparison' });
  }
});

v2Router.get('/analytics/git-activity', async (req: Request, res: Response) => {
  const scope = req.query.commit_scope;
  if (scope !== undefined && scope !== 'mine' && scope !== 'all') {
    res.status(400).json({ error: 'commit_scope must be mine or all', code: 'invalid_query' });
    return;
  }
  try {
    const params = readAnalyticsParams(req);
    const commitAuthorEmails: Promise<ReadonlySet<string>> = req.app.locals.commitAuthorEmails;
    const authors = scope === 'mine' ? await commitAuthorEmails : undefined;
    res.json(await runRead('analytics.gitActivity', params, authors));
  } catch (err) {
    console.error('[v2/analytics/git-activity] Error:', err);
    res.status(500).json({ error: 'Failed to get git activity' });
  }
});

v2Router.get('/analytics/velocity', async (req: Request, res: Response) => {
  try {
    const params = readAnalyticsParams(req);
    res.json(await runRead('analytics.velocity', params));
  } catch (err) {
    console.error('[v2/analytics/velocity] Error:', err);
    res.status(500).json({ error: 'Failed to get velocity analytics' });
  }
});

v2Router.get('/analytics/agents', async (req: Request, res: Response) => {
  try {
    const params = readAnalyticsParams(req);
    res.json(await runRead('analytics.agents', params));
  } catch (err) {
    console.error('[v2/analytics/agents] Error:', err);
    res.status(500).json({ error: 'Failed to get agent analytics' });
  }
});

v2Router.get('/usage/overview', async (req: Request, res: Response) => {
  try {
    res.json(await runRead('usage.overview', readAnalyticsParams(req)));
  } catch (err) {
    console.error('[v2/usage/overview] Error:', err);
    res.status(500).json({ error: 'Failed to get usage overview' });
  }
});

v2Router.get('/usage/facets', async (req: Request, res: Response) => {
  try {
    res.json(await runRead('usage.facets', readAnalyticsParams(req)));
  } catch (err) {
    console.error('[v2/usage/facets] Error:', err);
    res.status(500).json({ error: 'Failed to get usage facets' });
  }
});

v2Router.get('/benchmarks', (_req: Request, res: Response) => {
  try {
    res.json({ data: getBenchmarkStudies() });
  } catch (err) {
    console.error('[v2/benchmarks] Error:', err);
    res.status(500).json({ error: 'Failed to list benchmark studies' });
  }
});

v2Router.get('/benchmarks/:studyId', (req: Request, res: Response) => {
  try {
    const detail = getBenchmarkStudy(req.params['studyId'] as string);
    if (detail.arms.length === 0) {
      res.status(404).json({ error: 'Benchmark study not found' });
      return;
    }
    res.json(detail);
  } catch (err) {
    console.error('[v2/benchmarks/:studyId] Error:', err);
    res.status(500).json({ error: 'Failed to get benchmark study' });
  }
});

v2Router.get('/harness-drift', (_req: Request, res: Response) => {
  try {
    res.json(readHarnessDrift(getDb()));
  } catch (err) {
    console.error('[v2/harness-drift] Error:', err);
    res.status(500).json({ error: 'Failed to get harness drift' });
  }
});

v2Router.get('/usage/summary', async (req: Request, res: Response) => {
  try {
    const params = readAnalyticsParams(req);
    res.json(await runRead('usage.summary', params));
  } catch (err) {
    console.error('[v2/usage/summary] Error:', err);
    res.status(500).json({ error: 'Failed to get usage summary' });
  }
});

v2Router.get('/usage/daily', async (req: Request, res: Response) => {
  try {
    const params = readAnalyticsParams(req);
    res.json(await runRead('usage.daily', params));
  } catch (err) {
    console.error('[v2/usage/daily] Error:', err);
    res.status(500).json({ error: 'Failed to get daily usage' });
  }
});

v2Router.get('/usage/projects', async (req: Request, res: Response) => {
  try {
    const params = readAnalyticsParams(req);
    res.json(await runRead('usage.projects', params));
  } catch (err) {
    console.error('[v2/usage/projects] Error:', err);
    res.status(500).json({ error: 'Failed to get usage by project' });
  }
});

v2Router.get('/usage/models', async (req: Request, res: Response) => {
  try {
    const params = readAnalyticsParams(req);
    res.json(await runRead('usage.models', params));
  } catch (err) {
    console.error('[v2/usage/models] Error:', err);
    res.status(500).json({ error: 'Failed to get usage by model' });
  }
});

v2Router.get('/usage/models/daily', async (req: Request, res: Response) => {
  try {
    const params = readAnalyticsParams(req);
    res.json(await runRead('usage.modelsDaily', params));
  } catch (err) {
    console.error('[v2/usage/models/daily] Error:', err);
    res.status(500).json({ error: 'Failed to get daily usage by model' });
  }
});

v2Router.get('/usage/tiers', async (req: Request, res: Response) => {
  try {
    const params = readAnalyticsParams(req);
    res.json(await runRead('usage.tiers', params));
  } catch (err) {
    console.error('[v2/usage/tiers] Error:', err);
    res.status(500).json({ error: 'Failed to get usage by tier' });
  }
});

v2Router.get('/usage/agents', async (req: Request, res: Response) => {
  try {
    const params = readAnalyticsParams(req);
    res.json(await runRead('usage.agents', params));
  } catch (err) {
    console.error('[v2/usage/agents] Error:', err);
    res.status(500).json({ error: 'Failed to get usage by agent' });
  }
});

v2Router.get('/usage/top-sessions', async (req: Request, res: Response) => {
  try {
    const params = readAnalyticsParams(req);
    res.json(await runRead('usage.topSessions', params));
  } catch (err) {
    console.error('[v2/usage/top-sessions] Error:', err);
    res.status(500).json({ error: 'Failed to get top usage sessions' });
  }
});

v2Router.get('/usage/budgets', async (_req: Request, res: Response) => {
  try {
    res.json(await runRead('usage.budgets'));
  } catch (err) {
    console.error('[v2/usage/budgets] Error:', err);
    res.status(500).json({ error: 'Failed to get usage budgets' });
  }
});

v2Router.get('/usage/plan-value', async (req: Request, res: Response) => {
  const params: Record<'date_from' | 'date_to', string | undefined> = { date_from: undefined, date_to: undefined };
  for (const key of ['date_from', 'date_to'] as const) {
    const value = req.query[key];
    if (value !== undefined && typeof value !== 'string') {
      res.status(400).json({ error: `${key} must be a date as YYYY-MM-DD`, code: 'invalid_query' });
      return;
    }
    params[key] = value?.trim() || undefined;
  }
  const resolved = resolvePlanValueRange(params);
  if ('error' in resolved) {
    res.status(400).json({ error: resolved.error, code: 'invalid_query' });
    return;
  }
  try {
    res.json(await runRead('usage.planValue', resolved.range));
  } catch (err) {
    console.error('[v2/usage/plan-value] Error:', err);
    res.status(500).json({ error: 'Failed to get plan value' });
  }
});

v2Router.get('/usage/tier-feedback', async (req: Request, res: Response) => {
  try {
    const params = readAnalyticsParams(req);
    res.json(await runRead('usage.tierFeedback', params));
  } catch (err) {
    console.error('[v2/usage/tier-feedback] Error:', err);
    res.status(500).json({ error: 'Failed to get usage tier feedback' });
  }
});

v2Router.get('/trace-quality/traces', (req: Request, res: Response) => {
  try {
    res.json(listSessionTraces(readTraceQualityParams(req)));
  } catch (err) {
    console.error('[v2/trace-quality/traces] Error:', err);
    res.status(500).json({ error: 'Failed to list trace-quality traces' });
  }
});

v2Router.get('/trace-quality/traces/:id/observations', (req: Request, res: Response) => {
  try {
    const result = listSessionObservations(req.params['id'] as string, {
      limit: safeInt(req.query.limit as string),
      offset: safeInt(req.query.offset as string),
    });
    if (!result) {
      res.status(404).json({ error: 'Trace not found' });
      return;
    }
    res.json(result);
  } catch (err) {
    console.error('[v2/trace-quality/traces/:id/observations] Error:', err);
    res.status(500).json({ error: 'Failed to list trace-quality observations' });
  }
});

v2Router.get('/trace-quality/traces/:id', (req: Request, res: Response) => {
  try {
    const result = getSessionTraceDetail(req.params['id'] as string);
    if (!result) {
      res.status(404).json({ error: 'Trace not found' });
      return;
    }
    res.json(result);
  } catch (err) {
    console.error('[v2/trace-quality/traces/:id] Error:', err);
    res.status(500).json({ error: 'Failed to get trace-quality trace' });
  }
});


v2Router.get('/insights', async (req: Request, res: Response) => {
  try {
    const kindQuery = safeString(req.query.kind as string | string[] | undefined);
    let kind: 'overview' | 'workflow' | 'usage' | undefined;
    if (kindQuery) {
      if (!isInsightKind(kindQuery)) {
        res.status(400).json({ error: 'Invalid insight kind' });
        return;
      }
      kind = kindQuery;
    }

    res.json(await getInsightsListResponse({
      date_from: req.query.date_from as string | undefined,
      date_to: req.query.date_to as string | undefined,
      project: req.query.project as string | undefined,
      agent: req.query.agent as string | undefined,
      kind,
      limit: safeInt(req.query.limit as string),
    }));
  } catch (err) {
    console.error('[v2/insights] Error:', err);
    res.status(500).json({ error: 'Failed to list insights' });
  }
});

v2Router.get('/insights/:id', (req: Request, res: Response) => {
  try {
    const id = safeInt(safeString(req.params['id']));
    if (id == null) {
      res.status(400).json({ error: 'Invalid insight id' });
      return;
    }

    const insight = getInsight(id);
    if (!insight) {
      res.status(404).json({ error: 'Insight not found' });
      return;
    }

    res.json(insight);
  } catch (err) {
    console.error('[v2/insights/:id] Error:', err);
    res.status(500).json({ error: 'Failed to get insight' });
  }
});

v2Router.post('/insights/generate', async (req: Request, res: Response) => {
  try {
    const body = req.body as Record<string, unknown> | null;
    const kind = body?.['kind'];
    const dateFrom = body?.['date_from'];
    const dateTo = body?.['date_to'];
    const project = body?.['project'];
    const agent = body?.['agent'];
    const prompt = body?.['prompt'];
    const provider = body?.['provider'];
    const model = body?.['model'];
    const auth = body?.['auth'];

    if (!isInsightKind(kind)) {
      res.status(400).json({ error: 'kind must be one of overview, workflow, or usage' });
      return;
    }
    if (typeof dateFrom !== 'string' || typeof dateTo !== 'string') {
      res.status(400).json({ error: 'date_from and date_to are required' });
      return;
    }
    if (project != null && typeof project !== 'string') {
      res.status(400).json({ error: 'project must be a string' });
      return;
    }
    if (agent != null && typeof agent !== 'string') {
      res.status(400).json({ error: 'agent must be a string' });
      return;
    }
    if (prompt != null && typeof prompt !== 'string') {
      res.status(400).json({ error: 'prompt must be a string' });
      return;
    }
    if (provider != null && !isInsightProvider(provider)) {
      res.status(400).json({ error: 'provider must be one of openai, anthropic, or gemini' });
      return;
    }
    if (model != null && typeof model !== 'string') {
      res.status(400).json({ error: 'model must be a string' });
      return;
    }
    if (auth != null && auth !== 'subscription' && auth !== 'api_key') {
      res.status(400).json({ error: 'auth must be subscription or api_key' });
      return;
    }

    const insight = await generateInsight({
      kind,
      date_from: dateFrom,
      date_to: dateTo,
      project: project?.trim() || undefined,
      agent: agent?.trim() || undefined,
      prompt: prompt?.trim() || undefined,
      provider: provider ?? undefined,
      model: model?.trim() || undefined,
      auth: auth ?? undefined,
    });
    res.status(201).json(insight);
  } catch (err) {
    if (err instanceof InsightAccessChangedError) {
      res.status(409).json({ error: err.message });
      return;
    }
    console.error('[v2/insights/generate] Error:', err);
    const message = err instanceof Error ? err.message : 'Failed to generate insight';
    res.status(message.includes('required') || message.includes('must be') ? 400 : 500).json({ error: message });
  }
});

v2Router.delete('/insights/:id', (req: Request, res: Response) => {
  try {
    const id = safeInt(safeString(req.params['id']));
    if (id == null) {
      res.status(400).json({ error: 'Invalid insight id' });
      return;
    }

    const removed = deleteInsight(id);
    if (!removed) {
      res.status(404).json({ error: 'Insight not found' });
      return;
    }

    res.json({ removed: true });
  } catch (err) {
    console.error('[v2/insights/:id DELETE] Error:', err);
    res.status(500).json({ error: 'Failed to delete insight' });
  }
});

v2Router.get('/projects', (_req: Request, res: Response) => {
  try {
    res.json({ data: getDistinctProjects() });
  } catch (err) {
    console.error('[v2/projects] Error:', err);
    res.status(500).json({ error: 'Failed to get projects' });
  }
});

v2Router.get('/agents', (_req: Request, res: Response) => {
  try {
    res.json({ data: getDistinctAgents() });
  } catch (err) {
    console.error('[v2/agents] Error:', err);
    res.status(500).json({ error: 'Failed to get agents' });
  }
});
