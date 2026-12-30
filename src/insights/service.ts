import { config } from '../config.js';
import {
  createInsight,
  getAnalyticsActivity,
  getAnalyticsAgents,
  getAnalyticsCoverage,
  getAnalyticsHourOfWeek,
  getAnalyticsProjects,
  getAnalyticsSummary,
  getAnalyticsTools,
  getAnalyticsTopSessions,
  getAnalyticsVelocity,
  getUsageAgents,
  getUsageCoverage,
  getUsageRows,
  getUsageDaily,
  getUsageModels,
  getUsageProjects,
  getUsageSummary,
  getUsageTiers,
  getUsageTopSessions,
} from '../db/v2-queries.js';
import type {
  GenerateInsightParams,
  InsightInputSnapshot,
  InsightAuth,
  InsightKind,
  InsightProvider,
  InsightRow,
} from '../api/v2/types.js';
import { browserAgentName, eventAgentType } from '../util/agent-identity.js';
import { completeOnSubscription, subscriptionProblem } from './subscription.js';

interface InsightDatasetPacket {
  analytics_summary: InsightRow['analytics_summary'];
  analytics_coverage: InsightRow['analytics_coverage'];
  usage_summary: InsightRow['usage_summary'];
  usage_coverage: InsightRow['usage_coverage'];
  input_snapshot: InsightInputSnapshot;
}

interface GeneratedInsightContent {
  title: string;
  content: string;
  prompt: string;
  provider: InsightProvider;
  model: string;
}

type InsightGenerator = (
  params: GenerateInsightParams,
  packet: InsightDatasetPacket,
) => Promise<GeneratedInsightContent>;

let overrideGenerator: InsightGenerator | null = null;

type InsightProviderConfigOverride = Partial<Record<InsightProvider, { apiKey?: string | null }>>;
let providerConfigOverride: InsightProviderConfigOverride | null = null;

export function setInsightProviderConfigForTests(override: InsightProviderConfigOverride | null): void {
  providerConfigOverride = override;
}

const MAX_OUTPUT_TOKENS = 16_000;
const MAX_ACTIVITY_POINTS = 31;
const MAX_BREAKDOWN_ROWS = 8;
const MAX_TOP_SESSIONS = 8;

function kindLabel(kind: InsightKind): string {
  switch (kind) {
    case 'workflow':
      return 'Workflow Review';
    case 'usage':
      return 'Usage Review';
    default:
      return 'Overview';
  }
}

function buildInsightDataset(params: GenerateInsightParams): InsightDatasetPacket {
  const analyticsParams = {
    date_from: params.date_from,
    date_to: params.date_to,
    project: params.project,
    agent: params.agent ? browserAgentName(params.agent) : undefined,
  };

  const usageParams = {
    date_from: params.date_from,
    date_to: params.date_to,
    project: params.project,
    agent: params.agent ? eventAgentType(params.agent) : undefined,
  };
  const usageRows = getUsageRows(usageParams);

  return {
    analytics_summary: getAnalyticsSummary(analyticsParams),
    analytics_coverage: getAnalyticsCoverage(analyticsParams, 'all_sessions'),
    usage_summary: getUsageSummary(usageParams, usageRows),
    usage_coverage: getUsageCoverage(usageParams, usageRows),
    input_snapshot: {
      analytics_activity: getAnalyticsActivity(analyticsParams).slice(-MAX_ACTIVITY_POINTS),
      analytics_projects: getAnalyticsProjects(analyticsParams).slice(0, MAX_BREAKDOWN_ROWS),
      analytics_tools: getAnalyticsTools(analyticsParams).slice(0, MAX_BREAKDOWN_ROWS),
      analytics_hour_of_week: getAnalyticsHourOfWeek(analyticsParams),
      analytics_top_sessions: getAnalyticsTopSessions({ ...analyticsParams, limit: MAX_TOP_SESSIONS }),
      analytics_velocity: getAnalyticsVelocity(analyticsParams),
      analytics_agents: getAnalyticsAgents(analyticsParams).slice(0, MAX_BREAKDOWN_ROWS),
      usage_daily: getUsageDaily(usageParams, usageRows).slice(-MAX_ACTIVITY_POINTS),
      usage_projects: getUsageProjects(usageParams, usageRows).slice(0, MAX_BREAKDOWN_ROWS),
      usage_models: getUsageModels(usageParams, usageRows).slice(0, MAX_BREAKDOWN_ROWS),
      usage_tiers: getUsageTiers(usageParams, usageRows).slice(0, MAX_BREAKDOWN_ROWS),
      usage_agents: getUsageAgents(usageParams, usageRows).slice(0, MAX_BREAKDOWN_ROWS),
      usage_top_sessions: getUsageTopSessions({ ...usageParams, limit: MAX_TOP_SESSIONS }, usageRows),
    },
  };
}

function buildSystemInstructions(kind: InsightKind): string {
  switch (kind) {
    case 'workflow':
      return [
        'You are generating an operational workflow review for AgentMonitor.',
        'Focus on process bottlenecks, agent/tool usage patterns, and concrete workflow improvements.',
        'Stay grounded in the provided data. If coverage is partial, say so explicitly.',
      ].join(' ');
    case 'usage':
      return [
        'You are generating a usage and cost review for AgentMonitor.',
        'Focus on spend concentration, token patterns, model mix, and pragmatic efficiency recommendations.',
        'Stay grounded in the provided data. If coverage is partial, say so explicitly.',
      ].join(' ');
    default:
      return [
        'You are generating a concise operational summary for AgentMonitor.',
        'Focus on delivery patterns, throughput, project concentration, and notable trends.',
        'Stay grounded in the provided data. If coverage is partial, say so explicitly.',
      ].join(' ');
  }
}

function buildPrompt(params: GenerateInsightParams, packet: InsightDatasetPacket): string {
  const scopeLines = [
    `Kind: ${kindLabel(params.kind)}`,
    `Date range: ${params.date_from} to ${params.date_to}`,
    `Project filter: ${params.project || 'all projects'}`,
    `Agent filter: ${params.agent || 'all agents'}`,
  ];

  const instructions = [
    'Return markdown.',
    `The first line must be a level-1 heading with a short title for this ${kindLabel(params.kind).toLowerCase()}.`,
    'Include sections named: Scope, Findings, Recommendations.',
    'Keep Findings and Recommendations concrete and evidence-based.',
    'Mention data-coverage limits directly in Scope.',
    'Do not fabricate missing sessions, tools, models, or costs.',
  ];

  if (params.prompt?.trim()) {
    instructions.push(`Additional user steering: ${params.prompt.trim()}`);
  }

  return [
    '## Scope',
    ...scopeLines.map(line => `- ${line}`),
    '',
    '## Output Requirements',
    ...instructions.map(line => `- ${line}`),
    '',
    '## Dataset',
    '```json',
    JSON.stringify(packet, null, 2),
    '```',
  ].join('\n');
}

function extractOutputText(payload: unknown): string {
  if (!payload || typeof payload !== 'object') {
    return '';
  }

  const record = payload as {
    output_text?: unknown;
    output?: Array<{ type?: string; content?: Array<{ type?: string; text?: string }> }>;
  };

  if (typeof record.output_text === 'string' && record.output_text.trim()) {
    return record.output_text.trim();
  }

  if (!Array.isArray(record.output)) {
    return '';
  }

  const parts: string[] = [];
  for (const item of record.output) {
    if (item?.type !== 'message' || !Array.isArray(item.content)) continue;
    for (const content of item.content) {
      if (content?.type === 'output_text' && typeof content.text === 'string') {
        parts.push(content.text);
      }
    }
  }

  return parts.join('\n').trim();
}

function extractTitle(content: string, kind: InsightKind, params: GenerateInsightParams): string {
  const heading = content.match(/^#\s+(.+)$/m)?.[1]?.trim();
  if (heading) return heading;

  const range = params.date_from === params.date_to
    ? params.date_from
    : `${params.date_from} to ${params.date_to}`;
  return `${kindLabel(kind)} • ${range}`;
}

interface ProviderSettings {
  apiKey: string | null;
  model: string;
  baseUrl: string;
  customBaseUrl: boolean;
}

interface ApiSettings extends ProviderSettings {
  apiKey: string;
}

function getProviderSettings(provider: InsightProvider): ProviderSettings {
  const settings = config.insights.providers[provider];
  const override = providerConfigOverride?.[provider];
  return override && 'apiKey' in override ? { ...settings, apiKey: override.apiKey ?? null } : settings;
}

const ACCESS_OPTIONS: Record<InsightProvider, { signIn: string | null; keys: string }> = {
  openai: {
    signIn: 'Codex CLI signed in with a ChatGPT plan (`codex login`)',
    keys: 'AGENTMONITOR_OPENAI_API_KEY or OPENAI_API_KEY',
  },
  anthropic: {
    signIn: 'Claude Code signed in with a Claude plan (`claude auth login`)',
    keys: 'AGENTMONITOR_ANTHROPIC_API_KEY or ANTHROPIC_API_KEY',
  },
  gemini: { signIn: null, keys: 'AGENTMONITOR_GEMINI_API_KEY, GEMINI_API_KEY, or GOOGLE_API_KEY' },
};

/** How generation would reach a provider, or what it needs first. */
type InsightAccess = { auth: InsightAuth; setup: null } | { auth: null; setup: string };

/**
 * How generation would reach this provider now. The list response reports this so the
 * app can hide Insights until one is reachable; it shares the resolver with generation
 * so the two can never disagree. `fresh` skips the recent sign-in answer.
 */
export async function resolveInsightAccess(provider: InsightProvider, fresh = false): Promise<InsightAccess> {
  const { apiKey, customBaseUrl } = getProviderSettings(provider);
  const { signIn, keys } = ACCESS_OPTIONS[provider];
  const { auth } = config.insights;
  const missing = (needs: string, reason = ''): InsightAccess => (
    { auth: null, setup: `Insight generation requires ${needs}.${reason && ` ${reason}.`}` }
  );
  const viaKey = (otherwise: InsightAccess): InsightAccess => (
    apiKey === null ? otherwise : { auth: 'api_key', setup: null }
  );

  if (provider === 'gemini' || auth === 'api_key') return viaKey(missing(keys));
  if (auth === 'invalid') {
    return { auth: null, setup: 'AGENTMONITOR_INSIGHTS_AUTH must be auto, subscription, or api_key.' };
  }
  if (auth === 'auto' && customBaseUrl) {
    return viaKey(missing(`${keys} for the configured base URL, or AGENTMONITOR_INSIGHTS_AUTH=subscription to use your plan instead`));
  }
  const problem = await subscriptionProblem(provider, fresh);
  if (problem === null) return { auth: 'subscription', setup: null };
  return auth === 'auto'
    ? viaKey(missing(`${signIn}, or ${keys}`, problem))
    : missing(`${signIn}`, problem);
}

/** The provider would now be reached differently from what the caller was shown. */
export class InsightAccessChangedError extends Error {
  constructor(current: InsightAuth) {
    super(`Nothing was sent: this insight would now use ${current === 'api_key' ? 'an API key' : 'your plan'}. Generate again to accept that.`);
  }
}

function stoppedEarly(reason: string): Error {
  return new Error(`Insight generation stopped early (${reason}).`);
}

async function askOpenAI(
  provider: ApiSettings,
  model: string,
  system: string,
  prompt: string,
): Promise<string> {
  const response = await fetch(`${provider.baseUrl}/responses`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${provider.apiKey}`,
    },
    body: JSON.stringify({
      model,
      input: [
        {
          role: 'developer',
          content: system,
        },
        {
          role: 'user',
          content: prompt,
        },
      ],
      max_output_tokens: MAX_OUTPUT_TOKENS,
    }),
  });

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`Insight generation failed (${response.status}): ${body}`);
  }

  const payload = await response.json() as { status?: string; incomplete_details?: { reason?: string } | null };
  if (payload.status === 'incomplete') throw stoppedEarly(payload.incomplete_details?.reason ?? 'incomplete');
  return extractOutputText(payload);
}

function extractAnthropicText(payload: unknown): string {
  if (!payload || typeof payload !== 'object') return '';
  const record = payload as {
    content?: Array<{ type?: string; text?: string }>;
  };
  if (!Array.isArray(record.content)) return '';
  return record.content
    .filter(item => item?.type === 'text' && typeof item.text === 'string')
    .map(item => item.text as string)
    .join('\n')
    .trim();
}

async function askAnthropic(
  provider: ApiSettings,
  model: string,
  system: string,
  prompt: string,
): Promise<string> {
  const response = await fetch(`${provider.baseUrl}/messages`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': provider.apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model,
      max_tokens: MAX_OUTPUT_TOKENS,
      system,
      messages: [
        {
          role: 'user',
          content: prompt,
        },
      ],
    }),
  });

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`Insight generation failed (${response.status}): ${body}`);
  }

  const payload = await response.json() as { stop_reason?: string | null };
  if (payload.stop_reason && payload.stop_reason !== 'end_turn') throw stoppedEarly(payload.stop_reason);
  return extractAnthropicText(payload);
}

function extractGeminiText(payload: unknown): string {
  if (!payload || typeof payload !== 'object') return '';
  const record = payload as {
    candidates?: Array<{
      content?: {
        parts?: Array<{ text?: string }>;
      };
    }>;
  };

  const parts = record.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return '';
  return parts
    .map(part => typeof part.text === 'string' ? part.text : '')
    .filter(Boolean)
    .join('\n')
    .trim();
}

function normalizeGeminiModel(model: string): string {
  return model.replace(/^models\//, '');
}

async function askGemini(
  provider: ApiSettings,
  model: string,
  system: string,
  prompt: string,
): Promise<string> {
  const response = await fetch(`${provider.baseUrl}/models/${model}:generateContent`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': provider.apiKey,
      'x-goog-api-client': 'agentmonitor-insights/1.0',
    },
    body: JSON.stringify({
      systemInstruction: {
        parts: [{ text: system }],
      },
      contents: [
        {
          role: 'user',
          parts: [{ text: prompt }],
        },
      ],
      generationConfig: {
        maxOutputTokens: MAX_OUTPUT_TOKENS,
      },
    }),
  });

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`Insight generation failed (${response.status}): ${body}`);
  }

  const payload = await response.json() as { candidates?: Array<{ finishReason?: string }> };
  const finishReason = payload.candidates?.[0]?.finishReason;
  if (finishReason && finishReason !== 'STOP') throw stoppedEarly(finishReason);
  return extractGeminiText(payload);
}

function askApi(provider: InsightProvider, settings: ApiSettings, model: string, system: string, prompt: string): Promise<string> {
  switch (provider) {
    case 'openai': return askOpenAI(settings, model, system, prompt);
    case 'anthropic': return askAnthropic(settings, model, system, prompt);
    case 'gemini': return askGemini(settings, model, system, prompt);
  }
}

async function generateWithProvider(
  params: GenerateInsightParams,
  packet: InsightDatasetPacket,
): Promise<GeneratedInsightContent> {
  const provider = params.provider ?? config.insights.provider;
  const settings = getProviderSettings(provider);
  const requestedModel = params.model?.trim() || settings.model;
  const model = provider === 'gemini' ? normalizeGeminiModel(requestedModel) : requestedModel;
  const system = buildSystemInstructions(params.kind);
  const prompt = buildPrompt(params, packet);

  const { auth, setup } = await resolveInsightAccess(provider, true);
  if (auth === null) throw new Error(setup);
  if (params.auth && auth !== params.auth) throw new InsightAccessChangedError(auth);
  let content: string;
  if (auth === 'subscription' && provider !== 'gemini') {
    content = await completeOnSubscription(provider, { system, prompt, model });
  } else if (settings.apiKey !== null && auth === 'api_key') {
    content = await askApi(provider, { ...settings, apiKey: settings.apiKey }, model, system, prompt);
  } else {
    throw new Error(`Insight generation cannot reach ${provider}.`);
  }
  if (!content) throw new Error('Insight generation returned no text output.');

  return { title: extractTitle(content, params.kind, params), content, prompt, provider, model };
}

export function setInsightGeneratorForTests(generator: InsightGenerator | null): void {
  overrideGenerator = generator;
}

export async function generateInsight(params: GenerateInsightParams): Promise<InsightRow> {
  if (!params.date_from || !params.date_to) {
    throw new Error('date_from and date_to are required.');
  }
  if (params.date_from > params.date_to) {
    throw new Error('date_from must be on or before date_to.');
  }

  const dataset = buildInsightDataset(params);
  const generator = overrideGenerator ?? generateWithProvider;
  const generated = await generator(params, dataset);

  return createInsight({
    kind: params.kind,
    title: generated.title,
    prompt: params.prompt?.trim() || null,
    content: generated.content,
    date_from: params.date_from,
    date_to: params.date_to,
    project: params.project || null,
    agent: params.agent || null,
    provider: generated.provider,
    model: generated.model,
    analytics_summary: dataset.analytics_summary,
    analytics_coverage: dataset.analytics_coverage,
    usage_summary: dataset.usage_summary,
    usage_coverage: dataset.usage_coverage,
    input_snapshot: dataset.input_snapshot,
  });
}
