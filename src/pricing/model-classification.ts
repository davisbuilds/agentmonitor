import { normalizeModelId, pricingRegistry, type PricingRegistry } from './index.js';

export type ModelPricingStatus = 'known' | 'deprecated' | 'unknown';

export interface ModelClassification {
  raw_model: string;
  canonical_model: string;
  provider: string;
  family: string;
  tier: string;
  known: boolean;
  deprecated: boolean;
  pricing_status: ModelPricingStatus;
}

const DEPRECATED_MODELS = new Set([
  'claude-3-opus-20240229',
  'claude-3-sonnet-20240229',
  'claude-3-haiku-20240307',
]);

function inferProvider(model: string): string {
  const lower = model.toLowerCase();
  if (lower.startsWith('anthropic/') || /^claude(?:[- ]|$)/.test(lower)) return 'anthropic';
  if (lower.startsWith('openai/') || /^gpt(?:[- ]|$)/.test(lower) || /^o\d/.test(lower)) return 'openai';
  if (lower.startsWith('google/') || /^gemini(?:[- ]|$)/.test(lower)) return 'google';
  return 'unknown';
}

function inferFamily(model: string, provider: string): string {
  const lower = model.toLowerCase();
  if (lower.includes('claude')) return 'claude';
  if (lower.includes('gemini')) return 'gemini';
  if (lower.includes('codex')) return 'codex';
  if (/^gpt(?:[- ]|$)/.test(lower)) return 'gpt';
  if (/^o\d/.test(lower)) return 'reasoning';
  return provider === 'unknown' ? 'unknown' : provider;
}

function inferTier(model: string, provider: string): string {
  const lower = model.toLowerCase();
  if (provider === 'anthropic') {
    if (lower.includes('haiku')) return 'haiku';
    if (lower.includes('sonnet')) return 'sonnet';
    if (lower.includes('opus')) return 'opus';
    if (lower.includes('fable')) return 'fable';
    return 'unknown';
  }

  if (provider === 'google') {
    for (const tier of ['flash', 'pro', 'ultra', 'carbon', 'argon', 'neon', 'hydrogen', 'helium', 'orchestrator']) {
      if (lower.includes(tier)) return tier;
    }
    return 'unknown';
  }

  if (provider === 'openai') {
    if (/^o\d/.test(lower) || lower.includes('reasoning')) return 'reasoning';
    const namedTier = /^gpt[- ]\d+(?:\.\d+)?[- ](astra|sol|terra|luna)(?:$|[ -])/.exec(lower)?.[1];
    if (namedTier) return namedTier;
    if (lower.includes('mini') || lower.includes('nano')) return 'economy';
    if (lower.includes('pro') || lower.includes('max')) return 'premium';
    if (/^gpt(?:[- ]|$)/.test(lower)) return 'standard';
    return 'unknown';
  }

  return 'unknown';
}

export function classifyModel(
  model: string | null | undefined,
  registry: PricingRegistry = pricingRegistry,
): ModelClassification {
  const rawModel = model ?? 'unknown';
  const trimmed = rawModel.trim();
  if (!trimmed) {
    return {
      raw_model: rawModel,
      canonical_model: 'unknown',
      provider: 'unknown',
      family: 'unknown',
      tier: 'unknown',
      known: false,
      deprecated: false,
      pricing_status: 'unknown',
    };
  }

  const resolved = registry.resolve(trimmed);
  if (resolved) {
    const provider = resolved.pricing.provider;
    return {
      raw_model: rawModel,
      canonical_model: resolved.canonicalModel,
      provider,
      family: inferFamily(resolved.canonicalModel, provider),
      tier: inferTier(resolved.canonicalModel, provider),
      known: true,
      deprecated: resolved.pricing.deprecated,
      pricing_status: resolved.pricing.deprecated ? 'deprecated' : 'known',
    };
  }

  const canonical = normalizeModelId(trimmed);
  const provider = inferProvider(canonical);
  const deprecated = DEPRECATED_MODELS.has(canonical.toLowerCase());
  return {
    raw_model: rawModel,
    canonical_model: canonical || 'unknown',
    provider,
    family: inferFamily(canonical, provider),
    tier: inferTier(canonical, provider),
    known: false,
    deprecated,
    pricing_status: deprecated ? 'deprecated' : 'unknown',
  };
}

export function classifyModelForUsage(model: string): ModelClassification {
  return classifyModel(model);
}
