import { Router, type Request, type Response } from 'express';
import { getDb } from '../db/connection.js';
import {
  getProviderQuotas,
  recordClaudeSessionAccounting,
  type ClaudeSessionAccounting,
  upsertProviderQuotaSnapshot,
  type ProviderName,
  type ProviderQuotaSnapshotInput,
  type ProviderQuotaBucketInput,
} from '../db/queries.js';
import {
  upsertAntigravityStatuslineContext,
  upsertClaudeStatuslineContext,
  type StatuslineContextInput,
} from '../live/projector.js';
import { deriveEffectiveContextWindow, resolveContextWindow } from '../pricing/context-windows.js';
import { antigravityBucketLabel } from '../provider-quotas/antigravity.js';
import { broadcaster } from '../sse/emitter.js';
import { deriveProjectNameFromPath } from '../util/project-path.js';
import { notifyHarnessActivity } from '../watcher/service.js';
import { liveBroadcaster } from './v2/live-stream.js';

export const providerQuotasRouter = Router();

function isProviderName(value: string): value is ProviderName {
  return value === 'claude' || value === 'codex' || value === 'antigravity';
}

function isAgentType(value: unknown): value is 'claude_code' | 'codex' | 'antigravity' {
  return value === 'claude_code' || value === 'codex' || value === 'antigravity';
}

function isQuotaStatus(value: unknown): value is 'available' | 'unavailable' | 'error' {
  return value === 'available' || value === 'unavailable' || value === 'error';
}

function optionalStringOrNull(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return typeof value === 'string' ? value : undefined;
}

function parseWindowInput(value: unknown): ProviderQuotaSnapshotInput['primary'] {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const win = asRecord(value);
  if (!win) return undefined;
  return {
    used_percent: typeof win.used_percent === 'number' || win.used_percent === null ? win.used_percent : undefined,
    resets_at: typeof win.resets_at === 'string' || typeof win.resets_at === 'number' || win.resets_at === null
      ? win.resets_at
      : undefined,
    window_minutes: typeof win.window_minutes === 'number' || win.window_minutes === null ? win.window_minutes : undefined,
  };
}

function parseBucketInputs(value: unknown): ProviderQuotaBucketInput[] | undefined | false {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 64) return false;
  const seen = new Set<string>();
  const buckets: ProviderQuotaBucketInput[] = [];
  for (const item of value) {
    const bucket = asRecord(item);
    if (!bucket || typeof bucket.id !== 'string' || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(bucket.id) || seen.has(bucket.id)) return false;
    seen.add(bucket.id);
    if (bucket.label != null && (typeof bucket.label !== 'string' || bucket.label.length > 256)) return false;
    if (bucket.disabled !== undefined && typeof bucket.disabled !== 'boolean') return false;
    for (const key of ['used_percent', 'remaining_amount', 'window_minutes']) {
      const amount = bucket[key];
      if (amount != null && (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0 || amount > (key === 'used_percent' ? 100 : Number.MAX_SAFE_INTEGER))) return false;
    }
    const reset = bucket.resets_at;
    if (reset != null && ((typeof reset !== 'string' && typeof reset !== 'number')
      || (typeof reset === 'string' && reset.length > 128) || (typeof reset === 'number' && !Number.isFinite(reset)))) return false;
    buckets.push({ id: bucket.id, label: bucket.label as string | null | undefined,
      used_percent: bucket.used_percent as number | null | undefined,
      remaining_amount: bucket.remaining_amount as number | null | undefined,
      window_minutes: bucket.window_minutes as number | null | undefined,
      resets_at: reset as string | number | null | undefined, disabled: bucket.disabled as boolean | undefined });
  }
  return buckets;
}

function persistQuotaSnapshot(snapshot: ProviderQuotaSnapshotInput, res: Response): boolean {
  try { upsertProviderQuotaSnapshot(snapshot); return true; }
  catch (error) {
    if (!(error instanceof RangeError)) throw error;
    res.status(400).json({ error: 'Invalid quota values' });
    return false;
  }
}

function parseCreditsInput(value: unknown): ProviderQuotaSnapshotInput['credits'] {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const credits = asRecord(value);
  if (!credits) return undefined;
  return {
    has_credits: typeof credits.has_credits === 'boolean' || credits.has_credits === null ? credits.has_credits : undefined,
    unlimited: typeof credits.unlimited === 'boolean' || credits.unlimited === null ? credits.unlimited : undefined,
    balance: typeof credits.balance === 'string' || credits.balance === null ? credits.balance : undefined,
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function positiveFinite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

function nonNegativeFinite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

interface AntigravityQuotaBucket {
  remaining_fraction?: unknown;
  remaining_amount?: unknown;
  reset_time?: unknown;
  reset_in_seconds?: unknown;
  disabled?: unknown;
}

function usableAntigravityBucket(value: unknown): AntigravityQuotaBucket | null {
  const bucket = asRecord(value) as AntigravityQuotaBucket | null;
  if (!bucket || bucket.disabled === true) return null;
  if (typeof bucket.remaining_fraction !== 'number' || !Number.isFinite(bucket.remaining_fraction)) {
    return null;
  }
  return bucket;
}

function parseAntigravityResetTime(bucket: AntigravityQuotaBucket): string | null {
  if (typeof bucket.reset_in_seconds === 'number' && Number.isFinite(bucket.reset_in_seconds) && bucket.reset_in_seconds <= 0) {
    return null;
  }
  if (typeof bucket.reset_time === 'string') {
    const trimmed = bucket.reset_time.trim();
    if (!trimmed) return null;
    const parsed = Date.parse(trimmed);
    if (!Number.isFinite(parsed) || parsed <= 0) return null;
    return new Date(parsed).toISOString();
  }
  return null;
}

function buildAntigravityWindow(
  bucket: AntigravityQuotaBucket | null,
  windowMinutes: number,
): ProviderQuotaSnapshotInput['primary'] {
  if (!bucket) return null;
  const remaining = bucket.remaining_fraction as number;
  const usedPercent = Number(Math.max(0, Math.min(100, (1 - remaining) * 100)).toFixed(2));
  return {
    used_percent: usedPercent,
    resets_at: parseAntigravityResetTime(bucket),
    window_minutes: windowMinutes,
  };
}

function statuslineQuotaBuckets(quota: Record<string, unknown>): ProviderQuotaBucketInput[] {
  return Object.entries(quota).flatMap(([id, value]) => {
    const bucket = asRecord(value) as AntigravityQuotaBucket | null;
    if (!bucket || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(id)) return [];
    const fraction = bucket.remaining_fraction;
    const amount = bucket.remaining_amount;
    const used = typeof fraction === 'number' && Number.isFinite(fraction)
      ? Number(Math.max(0, Math.min(100, (1 - fraction) * 100)).toFixed(2)) : null;
    const remaining = typeof amount === 'number' && Number.isFinite(amount) && amount >= 0 ? amount : null;
    if (used === null && remaining === null && bucket.disabled !== true) return [];
    return [{ id, label: antigravityBucketLabel(id), used_percent: used, remaining_amount: remaining,
      resets_at: parseAntigravityResetTime(bucket),
      window_minutes: id.endsWith('-5h') ? 300 : id.endsWith('-weekly') ? 10080 : null,
      disabled: bucket.disabled === true }];
  }).sort((a, b) => a.id.localeCompare(b.id));
}

function parseAntigravityStatuslinePayload(payload: unknown): ProviderQuotaSnapshotInput | null {
  const data = asRecord(payload);
  if (!data) return null;
  const quota = asRecord(data.quota);
  if (!quota || Object.keys(quota).length > 64) return null;

  const gemini5h = usableAntigravityBucket(quota['gemini-5h']);
  const geminiWeekly = usableAntigravityBucket(quota['gemini-weekly']);
  const hasGemini = gemini5h !== null || geminiWeekly !== null;

  const primaryBucket = hasGemini ? gemini5h : usableAntigravityBucket(quota['3p-5h']);
  const secondaryBucket = hasGemini ? geminiWeekly : usableAntigravityBucket(quota['3p-weekly']);
  const buckets = statuslineQuotaBuckets(quota);
  if (!buckets.length) return null;

  return {
    provider: 'antigravity',
    agent_type: 'antigravity',
    status: 'available',
    source: 'antigravity-statusline',
    source_version: nonEmptyString(data.version),
    account_key: nonEmptyString(data.email),
    buckets,
    plan_type: nonEmptyString(data.plan_tier),
    primary: buildAntigravityWindow(primaryBucket, 300),
    secondary: buildAntigravityWindow(secondaryBucket, 10080),
    raw_payload: data,
  };
}

function parseStatuslineContext(
  payload: unknown,
  options: {
    agent: 'antigravity' | 'claude';
    allowConversationId: boolean;
    includeTitle: boolean;
  },
  now = Date.now(),
): StatuslineContextInput | null {
  const data = asRecord(payload);
  if (!data) return null;

  const sessionId = options.allowConversationId
    ? (nonEmptyString(data.conversation_id) ?? nonEmptyString(data.session_id))
    : nonEmptyString(data.session_id);
  const cw = asRecord(data.context_window);
  if (!sessionId || !cw) return null;

  let usedTokens = positiveFinite(cw.total_input_tokens);
  if (usedTokens === null) {
    const currentUsage = asRecord(cw.current_usage);
    if (currentUsage) {
      const inputTokens = nonNegativeFinite(currentUsage.input_tokens);
      const cacheCreation = nonNegativeFinite(currentUsage.cache_creation_input_tokens);
      const cacheRead = nonNegativeFinite(currentUsage.cache_read_input_tokens);
      if (inputTokens !== null || cacheCreation !== null || cacheRead !== null) {
        const sum = (inputTokens ?? 0) + (cacheCreation ?? 0) + (cacheRead ?? 0);
        if (sum > 0) usedTokens = sum;
      }
    }
  }
  if (usedTokens === null) return null;

  const modelObj = asRecord(data.model);
  const model = nonEmptyString(data.model) ?? nonEmptyString(modelObj?.id) ?? nonEmptyString(modelObj?.display_name);
  const reportedWindow = positiveFinite(cw.context_window_size);
  const usedPercentage = positiveFinite(cw.used_percentage);
  const effectiveWindow = deriveEffectiveContextWindow({
    usedTokens,
    reportedWindow,
    usedPercentage,
  });
  const windowTokens = resolveContextWindow({
    agent: options.agent,
    model,
    reportedWindow: effectiveWindow.window,
    observedTokens: usedTokens,
  });
  const windowSource = effectiveWindow.window !== null && (effectiveWindow.authoritative || usedPercentage === null)
    ? 'reported'
    : (windowTokens !== null ? 'inferred' : null);

  const workspace = asRecord(data.workspace);
  const workspaceDir = nonEmptyString(workspace?.project_dir)
    ?? nonEmptyString(workspace?.current_dir)
    ?? nonEmptyString(data.cwd);
  const project = deriveProjectNameFromPath(workspaceDir);

  const rawTitle = options.includeTitle ? nonEmptyString(data.conversation_title) : null;
  const title = rawTitle ? rawTitle.replace(/\s+/g, ' ').trim().slice(0, 200) || null : null;

  return {
    sessionId,
    project,
    cwd: workspaceDir,
    firstMessage: title,
    title,
    usedTokens: Math.round(usedTokens),
    windowTokens,
    windowSource,
    windowAuthoritative: effectiveWindow.authoritative,
    observedAt: new Date(now).toISOString(),
  };
}

function parseAntigravityStatuslineContext(
  payload: unknown,
  now = Date.now(),
): StatuslineContextInput | null {
  return parseStatuslineContext(
    payload,
    { agent: 'antigravity', allowConversationId: true, includeTitle: true },
    now,
  );
}

function parseClaudeStatuslineContext(
  payload: unknown,
  now = Date.now(),
): StatuslineContextInput | null {
  return parseStatuslineContext(
    payload,
    { agent: 'claude', allowConversationId: false, includeTitle: false },
    now,
  );
}

function broadcastStatuslineContextUpdate(
  sessionId: string,
  rowState: { integration_mode: string; fidelity: string; last_item_at: string },
  options: { broadcastPresence?: boolean } = {},
): void {
  if (options.broadcastPresence !== false) {
    liveBroadcaster.broadcast('session_presence', {
      session_id: sessionId,
      live_status: 'live',
      integration_mode: rowState.integration_mode,
      fidelity: rowState.fidelity,
      last_item_at: rowState.last_item_at,
    });
  }
  if (broadcaster.clientCount > 0) {
    broadcaster.broadcast('session_update', {
      type: 'session_parsed',
      session_id: sessionId,
    });
  }
}

function parseClaudeStatuslinePayload(payload: unknown): ProviderQuotaSnapshotInput | null {
  if (!payload || typeof payload !== 'object') return null;

  const data = payload as {
    rate_limits?: {
      five_hour?: { used_percentage?: number | null; resets_at?: number | null } | null;
      seven_day?: { used_percentage?: number | null; resets_at?: number | null } | null;
    } | null;
  };

  const rateLimits = data.rate_limits;
  const fiveHour = rateLimits?.five_hour;
  const sevenDay = rateLimits?.seven_day;

  if (!fiveHour && !sevenDay) return null;

  return {
    provider: 'claude',
    agent_type: 'claude_code',
    status: 'available',
    source: 'claude-statusline',
    primary: fiveHour ? {
      used_percent: fiveHour.used_percentage ?? null,
      resets_at: fiveHour.resets_at ?? null,
      window_minutes: 300,
    } : null,
    secondary: sevenDay ? {
      used_percent: sevenDay.used_percentage ?? null,
      resets_at: sevenDay.resets_at ?? null,
      window_minutes: 10080,
    } : null,
    raw_payload: payload,
  };
}

/**
 * The session's running cost, which Claude Code keeps in memory for the life of
 * the process and adds to once per API response.
 */
function parseClaudeSessionAccounting(payload: unknown, now = Date.now()): ClaudeSessionAccounting | null {
  if (!payload || typeof payload !== 'object') return null;
  const data = payload as {
    session_id?: unknown;
    version?: unknown;
    cost?: { total_cost_usd?: unknown; total_duration_ms?: unknown } | null;
  };
  const cost = data.cost?.total_cost_usd;
  const duration = data.cost?.total_duration_ms;
  if (typeof data.session_id !== 'string' || data.session_id === '') return null;
  if (typeof cost !== 'number' || !Number.isFinite(cost)) return null;
  if (typeof duration !== 'number' || !Number.isFinite(duration) || duration < 0) return null;
  return {
    session_id: data.session_id,
    observed_at: new Date(now).toISOString(),
    process_started_at: new Date(now - duration).toISOString(),
    process_duration_ms: duration,
    cost_usd: cost,
    claude_version: typeof data.version === 'string' ? data.version : null,
  };
}

providerQuotasRouter.get('/', (_req: Request, res: Response) => {
  res.json(getProviderQuotas());
});

providerQuotasRouter.post('/claude/statusline', (req: Request, res: Response) => {
  const accounting = parseClaudeSessionAccounting(req.body);
  if (accounting) recordClaudeSessionAccounting(accounting);

  const contextUpdate = parseClaudeStatuslineContext(req.body);
  if (contextUpdate) {
    const rowState = upsertClaudeStatuslineContext(getDb(), contextUpdate);
    broadcastStatuslineContextUpdate(contextUpdate.sessionId, rowState, {
      broadcastPresence: rowState.created,
    });
  }

  const snapshot = parseClaudeStatuslinePayload(req.body);
  if (snapshot) {
    if (!persistQuotaSnapshot(snapshot, res)) return;
  }

  if (!snapshot && !contextUpdate) {
    res.status(202).json({ accepted: false, reason: 'missing rate_limits or context_window payload' });
    return;
  }

  res.status(202).json({ accepted: true });
});

providerQuotasRouter.post('/antigravity/statusline', (req: Request, res: Response) => {
  const contextUpdate = parseAntigravityStatuslineContext(req.body);
  if (contextUpdate) {
    const rowState = upsertAntigravityStatuslineContext(getDb(), contextUpdate);
    broadcastStatuslineContextUpdate(contextUpdate.sessionId, rowState);
  }

  const snapshot = parseAntigravityStatuslinePayload(req.body);
  if (snapshot) {
    if (!persistQuotaSnapshot(snapshot, res)) return;
  }

  if (!snapshot && !contextUpdate) {
    res.status(202).json({ accepted: false, reason: 'missing quota or context_window payload' });
    return;
  }

  notifyHarnessActivity('antigravity');
  res.status(202).json({ accepted: true });
});

providerQuotasRouter.post('/:provider', (req: Request, res: Response) => {
  const providerParam = req.params['provider'];
  const provider = Array.isArray(providerParam) ? providerParam[0] : providerParam;
  if (!provider || !isProviderName(provider)) {
    res.status(404).json({ error: 'Unknown provider' });
    return;
  }
  const body = asRecord(req.body);
  if (!body) {
    res.status(400).json({ error: 'Expected JSON object body' });
    return;
  }
  if (body.status !== undefined && !isQuotaStatus(body.status)) {
    res.status(400).json({ error: 'Invalid quota status' });
    return;
  }
  if (body.agent_type !== undefined && !isAgentType(body.agent_type)) {
    res.status(400).json({ error: 'Invalid agent_type' });
    return;
  }

  const buckets = parseBucketInputs(body.buckets);
  if (buckets === false) {
    res.status(400).json({ error: 'Invalid quota buckets' });
    return;
  }
  const snapshot: ProviderQuotaSnapshotInput = {
    provider,
    buckets,
    source_version: optionalStringOrNull(body.source_version),
    account_key: optionalStringOrNull(body.account_key),
    agent_type: body.agent_type,
    status: body.status,
    source: optionalStringOrNull(body.source),
    updated_at: optionalStringOrNull(body.updated_at !== undefined ? body.updated_at : body.observed_at),
    account_label: optionalStringOrNull(body.account_label),
    plan_type: optionalStringOrNull(body.plan_type),
    limit_id: optionalStringOrNull(body.limit_id),
    limit_name: optionalStringOrNull(body.limit_name),
    error_message: optionalStringOrNull(body.error_message),
    primary: parseWindowInput(body.primary),
    secondary: parseWindowInput(body.secondary),
    credits: parseCreditsInput(body.credits),
    raw_payload: body.raw_payload,
  };

  if (!persistQuotaSnapshot(snapshot, res)) return;
  res.status(202).json({ accepted: true });
});
