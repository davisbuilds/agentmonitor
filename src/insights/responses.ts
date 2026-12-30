import { config } from '../config.js';
import { listInsights } from '../db/v2-queries.js';
import { resolveInsightAuth, type InsightAuth } from './service.js';
import type { InsightProvider, InsightRow, InsightsListParams } from '../api/v2/types.js';

export interface InsightGenerationStatus {
  default_provider: InsightProvider;
  providers: Record<InsightProvider, {
    configured: boolean;
    auth: InsightAuth | null;
    default_model: string;
  }>;
}

export interface InsightsListResponse {
  data: InsightRow[];
  generation: InsightGenerationStatus;
}

async function providerStatus(provider: InsightProvider): Promise<InsightGenerationStatus['providers'][InsightProvider]> {
  const auth = await resolveInsightAuth(provider);
  return { configured: auth !== null, auth, default_model: config.insights.providers[provider].model };
}

/** Canonical response shared by the HTTP and CLI read surfaces. */
export async function getInsightsListResponse(params: InsightsListParams = {}): Promise<InsightsListResponse> {
  const [openai, anthropic, gemini] = await Promise.all([
    providerStatus('openai'), providerStatus('anthropic'), providerStatus('gemini'),
  ]);
  return {
    data: listInsights(params),
    generation: { default_provider: config.insights.provider, providers: { openai, anthropic, gemini } },
  };
}
