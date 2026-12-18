import fs from 'node:fs';

import type { ProviderName } from '../db/queries.js';

export const PLAN_PRICES_PATH_ENV = 'AGENTMONITOR_PLAN_PRICES_PATH';
export const DEFAULT_PLAN_PRICES_PATH = './config/plan-prices.json';

const PROVIDERS: readonly ProviderName[] = ['claude', 'codex', 'antigravity'];
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

export interface PlanPricePeriod {
  provider: ProviderName;
  plan: string;
  monthly_usd: number;
  effective_from: string;
  effective_to: string | null;
}

export interface PlanPriceConfig {
  path: string | null;
  present: boolean;
  valid: boolean;
  errors: string[];
  periods: PlanPricePeriod[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function instant(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (DATE_ONLY.test(text)) {
    const parsed = new Date(`${text}T00:00:00Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === text ? parsed.toISOString() : null;
  }
  if (!DATE_TIME.test(text)) return null;
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

const end = (period: PlanPricePeriod) => period.effective_to === null ? Infinity : Date.parse(period.effective_to);

export function parsePlanPrices(raw: unknown): { periods: PlanPricePeriod[]; errors: string[] } {
  if (!isRecord(raw)) return { periods: [], errors: ['Plan price config root must be an object'] };
  if (raw.plans == null) return { periods: [], errors: [] };
  if (!Array.isArray(raw.plans)) return { periods: [], errors: ['plans must be an array'] };
  const errors: string[] = [];
  const parsed: Array<{ index: number; period: PlanPricePeriod }> = [];
  for (const [index, entry] of raw.plans.entries()) {
    const at = `plans[${index}]`;
    if (!isRecord(entry)) {
      errors.push(`${at} must be an object`);
      continue;
    }
    const provider = PROVIDERS.find(name => name === entry.provider) ?? null;
    const plan = typeof entry.plan === 'string' && entry.plan.trim() && entry.plan.length <= 128 ? entry.plan.trim() : null;
    const monthly = typeof entry.monthly_usd === 'number' && Number.isFinite(entry.monthly_usd) && entry.monthly_usd >= 0 ? entry.monthly_usd : null;
    const from = instant(entry.effective_from);
    const to = entry.effective_to == null ? null : instant(entry.effective_to);
    if (!provider) errors.push(`${at}.provider must be claude, codex, or antigravity`);
    if (!plan) errors.push(`${at}.plan must be a non-empty string of at most 128 characters`);
    if (monthly === null) errors.push(`${at}.monthly_usd must be a non-negative number`);
    if (!from) errors.push(`${at}.effective_from must be YYYY-MM-DD or an ISO 8601 time with a zone`);
    if (entry.effective_to != null && !to) errors.push(`${at}.effective_to must be YYYY-MM-DD or an ISO 8601 time with a zone`);
    if (from && to && Date.parse(to) <= Date.parse(from)) errors.push(`${at}.effective_to must be after effective_from`);
    if (!provider || !plan || monthly === null || !from || (entry.effective_to != null && !to)) continue;
    parsed.push({ index, period: { provider, plan, monthly_usd: monthly, effective_from: from, effective_to: to } });
  }
  for (const [position, current] of parsed.entries()) {
    for (const earlier of parsed.slice(0, position)) {
      if (earlier.period.provider !== current.period.provider) continue;
      if (Date.parse(current.period.effective_from) < end(earlier.period) && Date.parse(earlier.period.effective_from) < end(current.period)) {
        errors.push(`plans[${current.index}] overlaps plans[${earlier.index}] for ${current.period.provider}; a provider has one plan at a time`);
      }
    }
  }
  return { periods: parsed.map(entry => entry.period), errors };
}

/**
 * Read the optional plan price file. An absent file is `present: false` with no
 * periods; an unreadable or invalid one is `valid: false` with its errors and no
 * periods. Never throws.
 */
export function loadPlanPrices(filePath: string | null): PlanPriceConfig {
  const empty = { path: filePath, periods: [] as PlanPricePeriod[] };
  if (filePath === null || !fs.existsSync(filePath)) return { ...empty, present: false, valid: true, errors: [] };
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
  } catch (error) {
    return { ...empty, present: true, valid: false, errors: [`Failed to parse plan price JSON: ${error instanceof Error ? error.message : String(error)}`] };
  }
  const parsed = parsePlanPrices(raw);
  if (parsed.errors.length > 0) return { ...empty, present: true, valid: false, errors: parsed.errors };
  return { path: filePath, present: true, valid: true, errors: [], periods: parsed.periods };
}

/** Comparison key for plan names: provider labels differ only in case and spacing. */
export function planKey(plan: string): string {
  return plan.trim().replace(/\s+/g, ' ').toLowerCase();
}

/** Periods of one provider that overlap the half-open interval [from, to). */
export function periodsOverlapping(periods: PlanPricePeriod[], provider: ProviderName, from: number, to: number): PlanPricePeriod[] {
  return periods.filter(period => period.provider === provider && Date.parse(period.effective_from) < to && end(period) > from);
}

/** Convention for comparing a weekly figure with a monthly price: 52 weeks in 12 months. */
export function weeklyPriceUsd(monthlyUsd: number): number {
  return monthlyUsd * 12 / 52;
}
