import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';

interface PricingDataRates {
  inputCostPerMTok: number;
  outputCostPerMTok: number;
  cacheReadCostPerMTok: number;
  /** Cache writes; Anthropic's 5-minute cache. */
  cacheWriteCostPerMTok: number;
  /** Anthropic's 1-hour cache writes, where the provider sells them. */
  cacheWrite1hCostPerMTok?: number;
}

interface PricingDataBand extends PricingDataRates {
  fast?: PricingDataRates;
}

interface PricingDataTier extends PricingDataBand {
  abovePromptTokens: number;
}

interface PricingDataSchedulePeriod extends PricingDataBand {
  from: string;
  tiers?: PricingDataTier[];
  /** Free-form provenance; ignored by the loader. */
  note?: string;
}

interface PricingDataModel extends PricingDataBand {
  aliases?: string[];
  deprecated: boolean;
  tiers?: PricingDataTier[];
  schedule?: PricingDataSchedulePeriod[];
}

interface PricingDataFile {
  provider: string;
  lastUpdated: string;
  models: Record<string, PricingDataModel>;
}

export interface PricingRates {
  inputCostPerToken: number;
  outputCostPerToken: number;
  cacheReadCostPerToken: number;
  cacheWriteCostPerToken: number;
  cacheWrite1hCostPerToken?: number;
}

export interface PricingBand extends PricingRates {
  fast?: PricingRates;
}

export interface PricingTier extends PricingBand {
  abovePromptTokens: number;
}

/**
 * A dated rate period: from `from` (epoch ms; -Infinity for the base period)
 * onward, `rates` (tier-selected by `tiers` when present) are in force until a
 * later period supersedes them.
 */
export interface RatePeriod {
  from: number;
  rates: PricingBand;
  tiers?: PricingTier[];
}

export interface ModelPricing extends PricingBand {
  provider: string;
  deprecated: boolean;
  /** Higher prompt-size bands, ascending by threshold. Absent for flat models. */
  tiers?: PricingTier[];
  /**
   * Dated rate periods ascending by `from`; `periods[0]` is the base period
   * (from -Infinity) built from the inline rates. A model with no `schedule`
   * has exactly one period, so the date selection is a no-op for it.
   */
  periods: RatePeriod[];
}

export type UsageSpeed = 'fast';

export interface TokenCounts {
  input: number;
  output: number;
  cacheRead?: number;
  /** All cache-write tokens, whichever cache they went to. */
  cacheWrite?: number;
  /** Of `cacheWrite`, the tokens written to Anthropic's 1-hour cache. */
  cacheWrite1h?: number;
  speed?: UsageSpeed | null;
}

export interface ResolvedModelPricing {
  canonicalModel: string;
  pricing: ModelPricing;
}

const M_TOK = 1_000_000;

function toPerToken(rates: PricingDataRates): PricingRates {
  const perToken: PricingRates = {
    inputCostPerToken: rates.inputCostPerMTok / M_TOK,
    outputCostPerToken: rates.outputCostPerMTok / M_TOK,
    cacheReadCostPerToken: rates.cacheReadCostPerMTok / M_TOK,
    cacheWriteCostPerToken: rates.cacheWriteCostPerMTok / M_TOK,
  };
  if (rates.cacheWrite1hCostPerMTok !== undefined) perToken.cacheWrite1hCostPerToken = rates.cacheWrite1hCostPerMTok / M_TOK;
  return perToken;
}

function toBand(band: PricingDataBand): PricingBand {
  return band.fast ? { ...toPerToken(band), fast: toPerToken(band.fast) } : toPerToken(band);
}

function buildTiers(tiers?: PricingDataTier[]): PricingTier[] | undefined {
  if (!tiers || tiers.length === 0) return undefined;
  return tiers
    .map(tier => ({ ...toBand(tier), abovePromptTokens: tier.abovePromptTokens }))
    .sort((a, b) => a.abovePromptTokens - b.abovePromptTokens);
}

function buildPeriods(model: PricingDataModel, baseTiers?: PricingTier[]): RatePeriod[] {
  const base: RatePeriod = { from: -Infinity, rates: toBand(model), tiers: baseTiers };
  const scheduled: RatePeriod[] = (model.schedule ?? [])
    .map(period => ({ from: Date.parse(period.from), rates: toBand(period), tiers: buildTiers(period.tiers) }))
    .filter(period => Number.isFinite(period.from));
  return [base, ...scheduled].sort((a, b) => a.from - b.from);
}

/** A point in time to price at: a Date, epoch ms, or ISO string. */
export type PricingDate = Date | number | string;

// WHY: SQLite stores UTC without an offset; parsing as host-local time can select the wrong dated
// price.
const SQLITE_UTC = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/;

export function normalizeSqliteTimestamp(value: string): string {
  const match = SQLITE_UTC.exec(value.trim());
  return match ? `${match[1]}T${match[2]}Z` : value;
}

export function storedEventPricingInstant(row: {
  client_timestamp?: string | null;
  created_at?: string | null;
}): string | undefined {
  return row.client_timestamp ?? row.created_at ?? undefined;
}

function resolveAtMs(at?: PricingDate | null): number {
  if (at == null) return Date.now();
  if (at instanceof Date) return at.getTime();
  if (typeof at === 'number') return at;
  const ms = Date.parse(normalizeSqliteTimestamp(at));
  return Number.isFinite(ms) ? ms : Date.now();
}

function selectPeriod(pricing: ModelPricing, atMs: number): RatePeriod {
  let period = pricing.periods[0];
  for (const candidate of pricing.periods) {
    if (candidate.from <= atMs) period = candidate;
  }
  return period;
}

function selectRates(pricing: ModelPricing, tokens: TokenCounts, atMs: number): PricingRates {
  const period = selectPeriod(pricing, atMs);
  const promptTokens = tokens.input + (tokens.cacheRead ?? 0) + (tokens.cacheWrite ?? 0);
  let band: PricingBand = period.rates;
  for (const tier of period.tiers ?? []) {
    if (promptTokens > tier.abovePromptTokens) band = tier;
  }
  // WHY: Providers do not sell Fast for every model or prompt size; a request there bills at standard.
  return tokens.speed === 'fast' ? band.fast ?? band : band;
}

/**
 * Models that report usage but have no public rate to bill it at. They stay
 * unpriced (cost NULL) and are left out of the unpriced-model warning, which
 * would otherwise ask for a rate card that cannot exist.
 */
export const UNPRICEABLE_MODELS: ReadonlyMap<string, string> = new Map([
  // WHY: Codex auto-review is a routing alias without a billable model behind it.
  ['codex-auto-review', 'Codex routing alias with no public rate'],
]);

const BEDROCK_ANTHROPIC_ID = /^(?:(?:us|eu|apac|jp|au|ca|us-gov|global)\.)?anthropic\.(.+?)-v\d+(?::\d+)?$/;
const EFFORT_TOKENS = new Set(['xhigh', 'high', 'medium', 'low', 'minimal']);
const EFFORT_TOKEN = '(?:xhigh|high|medium|low|minimal)';
const TRAILING_EFFORT_OR_THINKING = new RegExp(
  `-(?:tiered-${EFFORT_TOKEN}|thinking-${EFFORT_TOKEN}|${EFFORT_TOKEN}-thinking|thinking|${EFFORT_TOKEN})$`,
);

function isParentheticalQualifier(inner: string): boolean {
  const parts = inner.toLowerCase().split(/[\s,/-]+/).filter(Boolean);
  if (parts.length === 1) return parts[0] === 'thinking' || EFFORT_TOKENS.has(parts[0]!);
  if (parts.length === 2) {
    return (parts[0] === 'thinking' && EFFORT_TOKENS.has(parts[1]!))
      || (EFFORT_TOKENS.has(parts[0]!) && parts[1] === 'thinking')
      || (parts[0] === 'tiered' && EFFORT_TOKENS.has(parts[1]!));
  }
  return false;
}

function stripParentheticalQualifier(value: string): string {
  if (!value.endsWith(')')) return value;
  const openIdx = value.lastIndexOf('(');
  if (openIdx === -1) return value;
  const inner = value.slice(openIdx + 1, -1).trim();
  return isParentheticalQualifier(inner)
    ? value.slice(0, openIdx).trimEnd()
    : value;
}

/**
 * The rate-card spelling of a model ID: no `anthropic/`, `openai/`, `google/`,
 * or `models/` routing prefix, no Claude Code `[1m]` long-context suffix (Claude
 * 4.6 and later bill the full window at standard rates; Haiku 5.5's
 * prompt-length tier lives on its rate card, so dropping the suffix keeps it),
 * and a Bedrock ID reduced to its Anthropic model. Bedrock's regional-endpoint
 * premium is not modeled.
 */
export function normalizeModelId(model: string): string {
  const trimmed = model.trim();
  const withoutWindow = trimmed.toLowerCase().endsWith('[1m]')
    ? trimmed.slice(0, -4).trimEnd()
    : trimmed;
  const id = withoutWindow
    .replace(/^anthropic\//, '')
    .replace(/^openai\//, '')
    .replace(/^google\//, '')
    .replace(/^models\//, '');
  return BEDROCK_ANTHROPIC_ID.exec(id)?.[1] ?? id;
}

function fallbackModelCandidates(normalized: string): string[] {
  const candidates: string[] = [];
  const push = (value: string) => {
    if (value && value !== normalized && !candidates.includes(value)) {
      candidates.push(value);
    }
  };

  const stripped = stripParentheticalQualifier(normalized);
  const baseSlug = stripped.toLowerCase().replace(/\s+/g, '-');
  const claudeSlug = baseSlug.startsWith('claude-')
    ? baseSlug.replace(/(\d)\.(\d)/g, '$1-$2')
    : baseSlug;

  push(baseSlug);
  push(claudeSlug);

  const strippedBase = baseSlug.replace(TRAILING_EFFORT_OR_THINKING, '');
  const strippedClaude = claudeSlug.replace(TRAILING_EFFORT_OR_THINKING, '');
  push(strippedBase);
  push(strippedClaude);

  return candidates;
}

export class PricingRegistry {
  private models = new Map<string, ModelPricing>();
  private aliases = new Map<string, string>();
  private aliasesLower = new Map<string, string>();

  constructor() {
    this.loadAll();
  }

  private loadAll(): void {
    const __dirname = path.dirname(fileURLToPath(import.meta.url));
    const dataDir = path.join(__dirname, 'data');

    for (const file of ['claude.json', 'codex.json', 'gemini.json', 'openrouter.json']) {
      try {
        const raw = readFileSync(path.join(dataDir, file), 'utf-8');
        const data = JSON.parse(raw) as PricingDataFile;
        this.loadProvider(data);
      } catch {
        // WHY: A broken provider table must not prevent pricing from the other providers.
        console.warn(`[pricing] Could not load all rates from ${file}`);
      }
    }
  }

  private loadProvider(data: PricingDataFile): void {
    for (const [canonicalName, model] of Object.entries(data.models)) {
      const baseTiers = buildTiers(model.tiers);
      const pricing: ModelPricing = {
        ...toBand(model),
        provider: data.provider,
        deprecated: model.deprecated,
        periods: buildPeriods(model, baseTiers),
      };

      if (baseTiers) pricing.tiers = baseTiers;

      this.models.set(canonicalName, pricing);

      if (model.aliases) {
        for (const alias of model.aliases) {
          this.aliases.set(alias, canonicalName);
          this.aliasesLower.set(alias.toLowerCase(), canonicalName);
        }
      }
    }
  }


  /**
   * Look up pricing for a model by canonical name or alias.
   */
  lookup(model: string): ModelPricing | null {
    return this.resolve(model)?.pricing ?? null;
  }

  private resolveDirect(candidate: string): ResolvedModelPricing | null {
    const direct = this.models.get(candidate);
    if (direct) {
      return { canonicalModel: candidate, pricing: direct };
    }

    const canonical = this.aliases.get(candidate);
    if (canonical) {
      const pricing = this.models.get(canonical);
      if (pricing) return { canonicalModel: canonical, pricing };
    }

    return null;
  }

  /**
   * Resolve a model by canonical name or alias and return the canonical ID.
   */
  resolve(model: string): ResolvedModelPricing | null {
    const normalized = normalizeModelId(model);
    if (!normalized) return null;

    const exact = this.resolveDirect(normalized);
    if (exact) return exact;

    const lowerAlias = this.aliasesLower.get(normalized.toLowerCase());
    if (lowerAlias) {
      const pricing = this.models.get(lowerAlias);
      if (pricing) return { canonicalModel: lowerAlias, pricing };
    }

    for (const candidate of fallbackModelCandidates(normalized)) {
      const resolved = this.resolveDirect(candidate);
      if (resolved) return resolved;
    }

    return null;
  }

  /**
   * Calculate cost in USD for a set of token counts, priced at the rates in
   * force at `at` (a Date, epoch ms, or ISO string). Pass the event's own
   * timestamp so a dated rate change is applied by when the event happened;
   * omit it to price at the current period. Returns null if the model is not found.
   */
  calculate(model: string, tokens: TokenCounts, at?: PricingDate | null): number | null {
    const pricing = this.lookup(model);
    if (!pricing) return null;

    const rates = selectRates(pricing, tokens, resolveAtMs(at));
    // WHY: The hour-long share is already counted in cache writes; it must not exceed that total.
    const cacheWrite = tokens.cacheWrite ?? 0;
    const cacheWrite1h = Math.min(Math.max(tokens.cacheWrite1h ?? 0, 0), cacheWrite);
    return (tokens.input * rates.inputCostPerToken)
      + (tokens.output * rates.outputCostPerToken)
      + ((tokens.cacheRead ?? 0) * rates.cacheReadCostPerToken)
      + ((cacheWrite - cacheWrite1h) * rates.cacheWriteCostPerToken)
      + (cacheWrite1h * (rates.cacheWrite1hCostPerToken ?? rates.cacheWriteCostPerToken));
  }

  /**
   * Resolve the effective per-token rates for a request, selected by date (`at`)
   * then tier-selected by prompt size (uncached `input` + `cacheRead` +
   * `cacheWrite`), then by `speed`. Flat models return their base rates. Returns null when the
   * model is unknown. Use this anywhere a cost/savings figure must agree with
   * `calculate()` on long-context tiered or dated pricing.
   */
  effectiveRates(model: string, tokens: TokenCounts, at?: PricingDate | null): PricingRates | null {
    const pricing = this.lookup(model);
    if (!pricing) return null;
    return selectRates(pricing, tokens, resolveAtMs(at));
  }

  /**
   * Check if a model is known to the registry.
   */
  has(model: string): boolean {
    return this.lookup(model) !== null;
  }

  /**
   * Get all known canonical model names.
   */
  get knownModels(): string[] {
    return [...this.models.keys()];
  }
}

export const pricingRegistry = new PricingRegistry();
