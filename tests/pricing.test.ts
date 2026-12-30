import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, beforeEach, describe } from 'node:test';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PricingRegistry, normalizeModelId } from '../src/pricing/index.js';
import { classifyModel } from '../src/pricing/model-classification.js';


describe('PricingRegistry', () => {
  const registry = new PricingRegistry();

  describe('lookup', () => {
    test('finds Claude Sonnet 4.5 by canonical name', () => {
      const pricing = registry.lookup('claude-sonnet-4-5-20250929');
      assert.ok(pricing);
      assert.equal(pricing.provider, 'anthropic');
      assert.equal(pricing.deprecated, false);
    });

    test('finds Claude Sonnet 4.6 by canonical name', () => {
      const pricing = registry.lookup('claude-sonnet-4-6');
      assert.ok(pricing);
      assert.equal(pricing.provider, 'anthropic');
      assert.equal(pricing.deprecated, false);
    });

    test('finds Claude Sonnet 4.5 by alias', () => {
      const pricing = registry.lookup('claude-sonnet-4-5');
      assert.ok(pricing);
      assert.equal(pricing.provider, 'anthropic');
    });

    test('finds Claude Opus 4.7 by canonical name', () => {
      const pricing = registry.lookup('claude-opus-4-7');
      assert.ok(pricing);
      assert.equal(pricing.provider, 'anthropic');
      assert.equal(pricing.deprecated, false);
    });

    test('finds Claude Opus 4.8 by canonical name', () => {
      const pricing = registry.lookup('claude-opus-4-8');
      assert.ok(pricing);
      assert.equal(pricing.provider, 'anthropic');
      assert.equal(pricing.inputCostPerToken, 5 / 1_000_000);
      assert.equal(pricing.outputCostPerToken, 25 / 1_000_000);
      assert.equal(pricing.cacheReadCostPerToken, 0.5 / 1_000_000);
      assert.equal(pricing.cacheWriteCostPerToken, 6.25 / 1_000_000);
      assert.equal(pricing.deprecated, false);
    });

    test('finds Claude Opus 5 and applies its published base and cache rates', () => {
      const pricing = registry.lookup('claude-opus-5');
      assert.ok(pricing);
      assert.equal(pricing.provider, 'anthropic');
      assert.equal(pricing.inputCostPerToken, 5 / 1_000_000);
      assert.equal(pricing.outputCostPerToken, 25 / 1_000_000);
      assert.equal(pricing.cacheReadCostPerToken, 0.5 / 1_000_000);
      assert.equal(pricing.cacheWriteCostPerToken, 6.25 / 1_000_000);
      assert.equal(pricing.deprecated, false);
    });

    test('finds Claude Fable 5 with the published per-MTok rates', () => {
      const pricing = registry.lookup('claude-fable-5');
      assert.ok(pricing);
      assert.equal(pricing.provider, 'anthropic');
      assert.equal(pricing.inputCostPerToken, 10 / 1_000_000);
      assert.equal(pricing.outputCostPerToken, 50 / 1_000_000);
      assert.equal(pricing.cacheReadCostPerToken, 1 / 1_000_000);
      assert.equal(pricing.cacheWriteCostPerToken, 12.5 / 1_000_000);
      assert.equal(pricing.deprecated, false);
    });

    // WHY: These rates break the older cache-read ratio, so deriving them from input pricing would
    // overcharge cache hits.
    test('finds Claude Opus 5.5 with its 0.05x cache-read rate', () => {
      const pricing = registry.lookup('claude-opus-5-5');
      assert.ok(pricing);
      assert.equal(pricing.provider, 'anthropic');
      assert.equal(pricing.inputCostPerToken, 4 / 1_000_000);
      assert.equal(pricing.outputCostPerToken, 20 / 1_000_000);
      assert.equal(pricing.cacheReadCostPerToken, 0.2 / 1_000_000);
      assert.equal(pricing.cacheWriteCostPerToken, 5 / 1_000_000);
      assert.equal(pricing.deprecated, false);
    });

    test('finds Claude Opus 5.6 and Sonnet 5.6 with their 0.05x cache-read rates', () => {
      for (const [model, input, output, cacheRead, cacheWrite] of [
        ['claude-opus-5-6', 4, 20, 0.2, 5],
        ['claude-sonnet-5-6', 2, 10, 0.1, 2.5],
      ] as const) {
        const pricing = registry.lookup(model);
        assert.ok(pricing, model);
        assert.equal(pricing.provider, 'anthropic');
        assert.equal(pricing.inputCostPerToken, input / 1_000_000);
        assert.equal(pricing.outputCostPerToken, output / 1_000_000);
        assert.equal(pricing.cacheReadCostPerToken, cacheRead / 1_000_000);
        assert.equal(pricing.cacheWriteCostPerToken, cacheWrite / 1_000_000);
        assert.equal(pricing.deprecated, false);
      }
    });

    test('finds Claude Fable 5.2 with its 0.025x cache-read rate', () => {
      const pricing = registry.lookup('claude-fable-5-2');
      assert.ok(pricing);
      assert.equal(pricing.provider, 'anthropic');
      assert.equal(pricing.inputCostPerToken, 8 / 1_000_000);
      assert.equal(pricing.outputCostPerToken, 40 / 1_000_000);
      assert.equal(pricing.cacheReadCostPerToken, 0.2 / 1_000_000);
      assert.equal(pricing.cacheWriteCostPerToken, 10 / 1_000_000);
      assert.equal(pricing.deprecated, false);
    });

    test('finds Claude Fable 5.1 with its 0.025x cache-read rate', () => {
      const pricing = registry.lookup('claude-fable-5-1');
      assert.ok(pricing);
      assert.equal(pricing.provider, 'anthropic');
      assert.equal(pricing.inputCostPerToken, 10 / 1_000_000);
      assert.equal(pricing.outputCostPerToken, 50 / 1_000_000);
      assert.equal(pricing.cacheReadCostPerToken, 0.25 / 1_000_000);
      assert.equal(pricing.cacheWriteCostPerToken, 12.5 / 1_000_000);
      assert.equal(pricing.deprecated, false);
    });

    test('finds Gemini 3.5 Flash by canonical name and Antigravity aliases', () => {
      const canonical = registry.lookup('gemini-3.5-flash');
      assert.ok(canonical);
      assert.equal(canonical.provider, 'google');
      assert.equal(canonical.inputCostPerToken, 1.5 / 1_000_000);
      assert.equal(canonical.outputCostPerToken, 9 / 1_000_000);
      assert.equal(canonical.cacheReadCostPerToken, 0.15 / 1_000_000);
      assert.ok(registry.lookup('gemini-3-flash-a'), 'internal id alias resolves');
      assert.ok(registry.lookup('Gemini 3.5 Flash (Medium)'), 'display-string alias resolves');
    });

    test('finds Gemini 4 models by canonical name, google/ prefix, and Antigravity aliases', () => {
      for (const [model, rates] of [
        ['gemini-4-carbon', [2, 10, 0.1]],
        ['gemini-4-argon', [2, 10, 0.1]],
        ['gemini-4-neon', [3, 15, 0.15]],
        ['gemini-4-hydrogen', [1.5, 7.5, 0.075]],
      ] as const) {
        const pricing = registry.lookup(model);
        assert.ok(pricing, `${model} missing`);
        assert.equal(pricing.provider, 'google', model);
        assert.equal(pricing.deprecated, false, model);
        assert.equal(pricing.inputCostPerToken, rates[0] / 1_000_000, model);
        assert.equal(pricing.outputCostPerToken, rates[1] / 1_000_000, model);
        assert.equal(pricing.cacheReadCostPerToken, rates[2] / 1_000_000, model);
        assert.equal(pricing.cacheWriteCostPerToken, 0, model);
        assert.equal(registry.resolve(`google/${model}`)?.canonicalModel, model, `google/${model}`);
      }

      assert.equal(registry.resolve('Gemini 4 Neon (High)')?.canonicalModel, 'gemini-4-neon');
      assert.equal(registry.resolve('gemini-4-hydrogen-tiered-xhigh')?.canonicalModel, 'gemini-4-hydrogen');
      assert.equal(registry.resolve('Gemini 4 Hydrogen (XHigh)')?.canonicalModel, 'gemini-4-hydrogen');

      for (const [alias, canonical] of [
        ['gemini-4-neon-xhigh', 'gemini-4-neon'],
        ['gemini-4-neon-high', 'gemini-4-neon'],
        ['gemini-4-neon-medium', 'gemini-4-neon'],
        ['gemini-4-neon-low', 'gemini-4-neon'],
        ['Gemini 4 Neon (XHigh)', 'gemini-4-neon'],
        ['Gemini 4 Neon (Medium)', 'gemini-4-neon'],
        ['Gemini 4 Neon (Low)', 'gemini-4-neon'],
        ['gemini-4-hydrogen-xhigh', 'gemini-4-hydrogen'],
        ['gemini-4-hydrogen-high', 'gemini-4-hydrogen'],
        ['gemini-4-hydrogen-medium', 'gemini-4-hydrogen'],
        ['gemini-4-hydrogen-low', 'gemini-4-hydrogen'],
        ['gemini-4-carbon-xhigh', 'gemini-4-carbon'],
        ['gemini-4-carbon-high', 'gemini-4-carbon'],
        ['gemini-4-carbon-medium', 'gemini-4-carbon'],
        ['gemini-4-carbon-low', 'gemini-4-carbon'],
        ['gemini-4-carbon-tiered-xhigh', 'gemini-4-carbon'],
        ['gemini-4-carbon-tiered-high', 'gemini-4-carbon'],
        ['gemini-4-carbon-tiered-medium', 'gemini-4-carbon'],
        ['gemini-4-carbon-tiered-low', 'gemini-4-carbon'],
        ['Gemini 4 Carbon (XHigh)', 'gemini-4-carbon'],
        ['Gemini 4 Carbon (High)', 'gemini-4-carbon'],
        ['Gemini 4 Carbon (Medium)', 'gemini-4-carbon'],
        ['Gemini 4 Carbon (Low)', 'gemini-4-carbon'],
        ['Gemini 4 Carbon (Tiered XHigh)', 'gemini-4-carbon'],
        ['Gemini 4 Carbon (Tiered High)', 'gemini-4-carbon'],
        ['Gemini 4 Carbon (Tiered Medium)', 'gemini-4-carbon'],
        ['Gemini 4 Carbon (Tiered Low)', 'gemini-4-carbon'],
        ['gemini-4-argon-xhigh', 'gemini-4-argon'],
        ['gemini-4-argon-high', 'gemini-4-argon'],
        ['gemini-4-argon-medium', 'gemini-4-argon'],
        ['gemini-4-argon-low', 'gemini-4-argon'],
        ['gemini-4-argon-tiered-xhigh', 'gemini-4-argon'],
        ['gemini-4-argon-tiered-high', 'gemini-4-argon'],
        ['gemini-4-argon-tiered-medium', 'gemini-4-argon'],
        ['gemini-4-argon-tiered-low', 'gemini-4-argon'],
        ['Gemini 4 Argon (XHigh)', 'gemini-4-argon'],
        ['Gemini 4 Argon (High)', 'gemini-4-argon'],
        ['Gemini 4 Argon (Medium)', 'gemini-4-argon'],
        ['Gemini 4 Argon (Low)', 'gemini-4-argon'],
        ['Gemini 4 Argon (Tiered XHigh)', 'gemini-4-argon'],
        ['Gemini 4 Argon (Tiered High)', 'gemini-4-argon'],
        ['Gemini 4 Argon (Tiered Medium)', 'gemini-4-argon'],
        ['Gemini 4 Argon (Tiered Low)', 'gemini-4-argon'],
        ['gemini-4-neon-tiered-xhigh', 'gemini-4-neon'],
        ['gemini-4-neon-tiered-high', 'gemini-4-neon'],
        ['gemini-4-neon-tiered-medium', 'gemini-4-neon'],
        ['gemini-4-neon-tiered-low', 'gemini-4-neon'],
        ['Gemini 4 Neon (Tiered XHigh)', 'gemini-4-neon'],
        ['Gemini 4 Neon (Tiered High)', 'gemini-4-neon'],
        ['Gemini 4 Neon (Tiered Medium)', 'gemini-4-neon'],
        ['Gemini 4 Neon (Tiered Low)', 'gemini-4-neon'],
        ['Gemini 4 Hydrogen (Tiered XHigh)', 'gemini-4-hydrogen'],
        ['Gemini 4 Hydrogen (Tiered High)', 'gemini-4-hydrogen'],
        ['Gemini 4 Hydrogen (Tiered Medium)', 'gemini-4-hydrogen'],
        ['Gemini 4 Hydrogen (Tiered Low)', 'gemini-4-hydrogen'],
        ['Gemini Carbon', 'gemini-4-carbon'],
        ['Gemini Carbon (XHigh)', 'gemini-4-carbon'],
        ['Gemini Carbon (High)', 'gemini-4-carbon'],
        ['Gemini Carbon (Medium)', 'gemini-4-carbon'],
        ['Gemini Carbon (Low)', 'gemini-4-carbon'],
        ['Gemini Carbon (Tiered XHigh)', 'gemini-4-carbon'],
        ['Gemini Carbon (Tiered High)', 'gemini-4-carbon'],
        ['Gemini Carbon (Tiered Medium)', 'gemini-4-carbon'],
        ['Gemini Carbon (Tiered Low)', 'gemini-4-carbon'],
        ['Gemini Argon', 'gemini-4-argon'],
        ['Gemini Argon (XHigh)', 'gemini-4-argon'],
        ['Gemini Argon (High)', 'gemini-4-argon'],
        ['Gemini Argon (Medium)', 'gemini-4-argon'],
        ['Gemini Argon (Low)', 'gemini-4-argon'],
        ['Gemini Argon (Tiered XHigh)', 'gemini-4-argon'],
        ['Gemini Argon (Tiered High)', 'gemini-4-argon'],
        ['Gemini Argon (Tiered Medium)', 'gemini-4-argon'],
        ['Gemini Argon (Tiered Low)', 'gemini-4-argon'],
        ['Gemini Neon', 'gemini-4-neon'],
        ['Gemini Neon (XHigh)', 'gemini-4-neon'],
        ['Gemini Neon (High)', 'gemini-4-neon'],
        ['Gemini Neon (Medium)', 'gemini-4-neon'],
        ['Gemini Neon (Low)', 'gemini-4-neon'],
        ['Gemini Neon (Tiered XHigh)', 'gemini-4-neon'],
        ['Gemini Neon (Tiered High)', 'gemini-4-neon'],
        ['Gemini Neon (Tiered Medium)', 'gemini-4-neon'],
        ['Gemini Neon (Tiered Low)', 'gemini-4-neon'],
        ['Gemini Hydrogen', 'gemini-4-hydrogen'],
        ['Gemini Hydrogen (XHigh)', 'gemini-4-hydrogen'],
        ['Gemini Hydrogen (High)', 'gemini-4-hydrogen'],
        ['Gemini Hydrogen (Medium)', 'gemini-4-hydrogen'],
        ['Gemini Hydrogen (Low)', 'gemini-4-hydrogen'],
        ['Gemini Hydrogen (Tiered XHigh)', 'gemini-4-hydrogen'],
        ['Gemini Hydrogen (Tiered High)', 'gemini-4-hydrogen'],
        ['Gemini Hydrogen (Tiered Medium)', 'gemini-4-hydrogen'],
        ['Gemini Hydrogen (Tiered Low)', 'gemini-4-hydrogen'],
      ] as const) {
        assert.equal(registry.resolve(alias)?.canonicalModel, canonical, alias);
      }
    });

    test('finds Gemini 4 Helium by canonical name, gemini-helium API id, prefixes, and Antigravity aliases', () => {
      const pricing = registry.lookup('gemini-4-helium');
      assert.ok(pricing, 'gemini-4-helium missing');
      assert.equal(pricing.provider, 'google');
      assert.equal(pricing.deprecated, false);
      assert.equal(pricing.inputCostPerToken, 1.5 / 1_000_000);
      assert.equal(pricing.outputCostPerToken, 7.5 / 1_000_000);
      assert.equal(pricing.cacheReadCostPerToken, 0.075 / 1_000_000);
      assert.equal(pricing.cacheWriteCostPerToken, 0);

      for (const alias of [
        'gemini-4-helium',
        'google/gemini-4-helium',
        'models/gemini-4-helium',
        'google/models/gemini-4-helium',
        'gemini-helium',
        'google/gemini-helium',
        'models/gemini-helium',
        'gemini-helium-xhigh',
        'gemini-helium-high',
        'gemini-helium-minimal',
        'gemini-4-helium-xhigh',
        'gemini-4-helium-high',
        'gemini-4-helium-medium',
        'gemini-4-helium-low',
        'gemini-4-helium-minimal',
        'gemini-4-helium-tiered-xhigh',
        'gemini-4-helium-tiered-high',
        'gemini-4-helium-tiered-medium',
        'gemini-4-helium-tiered-low',
        'Gemini 4 Helium (XHigh)',
        'Gemini 4 Helium (High)',
        'Gemini 4 Helium (Medium)',
        'Gemini 4 Helium (Low)',
        'Gemini 4 Helium (Tiered XHigh)',
        'Gemini 4 Helium (Tiered High)',
        'Gemini 4 Helium (Tiered Medium)',
        'Gemini 4 Helium (Tiered Low)',
        'Gemini Helium',
        'Gemini Helium (XHigh)',
        'Gemini Helium (High)',
        'Gemini Helium (Medium)',
        'Gemini Helium (Low)',
        'Gemini Helium (Minimal)',
        'Gemini Helium (Tiered XHigh)',
        'Gemini Helium (Tiered High)',
        'Gemini Helium (Tiered Medium)',
        'Gemini Helium (Tiered Low)',
      ] as const) {
        assert.equal(registry.resolve(alias)?.canonicalModel, 'gemini-4-helium', alias);
      }
    });

    test('strips Google API models/ prefix in normalizeModelId and resolve', () => {
      assert.equal(normalizeModelId('models/gemini-4-neon'), 'gemini-4-neon');
      assert.equal(normalizeModelId('google/models/gemini-4-neon'), 'gemini-4-neon');
      assert.equal(registry.resolve('models/gemini-4-neon')?.canonicalModel, 'gemini-4-neon');
      assert.equal(registry.resolve('google/models/gemini-4-neon')?.canonicalModel, 'gemini-4-neon');
      assert.equal(registry.resolve('models/gemini-4-hydrogen-tiered-xhigh')?.canonicalModel, 'gemini-4-hydrogen');
      const cost = registry.calculate('models/gemini-4-neon', { input: 1_000_000, output: 0 });
      assert.equal(cost, 3);
    });

    test('a bare Claude family name is priced as the newest model of that family', () => {
      const version = (id: string) => /^claude-[a-z]+-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(id)?.slice(1).map(part => Number(part ?? 0)) ?? [];
      const listed: string[] = Object.keys(JSON.parse(fs.readFileSync(new URL('../src/pricing/data/claude.json', import.meta.url), 'utf8')).models);
      for (const family of ['fable', 'opus', 'sonnet', 'haiku']) {
        const newest = listed.filter(id => id.startsWith(`claude-${family}-`))
          .sort((a, b) => version(b)[0] - version(a)[0] || version(b)[1] - version(a)[1])[0];
        assert.equal(registry.resolve(family)?.canonicalModel, newest, family);
      }
    });

    test('finds OpenAI o3 model', () => {
      const pricing = registry.lookup('o3');
      assert.ok(pricing);
      assert.equal(pricing.provider, 'openai');
    });

    test('finds OpenAI GPT-5.2 Codex model', () => {
      const pricing = registry.lookup('gpt-5.2-codex');
      assert.ok(pricing);
      assert.equal(pricing.provider, 'openai');
    });

    test('finds OpenAI GPT-5.4 model', () => {
      const pricing = registry.lookup('gpt-5.4');
      assert.ok(pricing);
      assert.equal(pricing.provider, 'openai');
    });

    test('finds OpenAI GPT-5.5 models', () => {
      const standard = registry.lookup('gpt-5.5');
      assert.ok(standard);
      assert.equal(standard.provider, 'openai');
      assert.equal(standard.deprecated, false);

      const pro = registry.lookup('gpt-5.5-pro');
      assert.ok(pro);
      assert.equal(pro.provider, 'openai');
      assert.equal(pro.deprecated, false);
    });

    test('finds all GPT-5.6 tiers and resolves the unsuffixed alias to Sol', () => {
      for (const model of ['gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna']) {
        const pricing = registry.lookup(model);
        assert.ok(pricing, model);
        assert.equal(pricing.provider, 'openai', model);
        assert.equal(pricing.deprecated, false, model);
      }

      assert.equal(registry.resolve('gpt-5.6')?.canonicalModel, 'gpt-5.6-sol');
    });

    test('prices gpt-5.6-cyber at its published rates and long-context tier', () => {
      const pricing = registry.lookup('gpt-5.6-cyber');
      assert.ok(pricing, 'gpt-5.6-cyber must be priced, not billed as $0');
      assert.equal(pricing.provider, 'openai');
      assert.equal(pricing.deprecated, false);
      assert.equal(pricing.inputCostPerToken, 12.5 / 1_000_000);
      assert.equal(pricing.outputCostPerToken, 75 / 1_000_000);
      assert.equal(pricing.cacheReadCostPerToken, 1.25 / 1_000_000);
      assert.equal(pricing.cacheWriteCostPerToken, 15.625 / 1_000_000);
      assert.equal(pricing.tiers?.length, 1);
      const [tier] = pricing.tiers ?? [];
      assert.equal(tier.abovePromptTokens, 272_000);
      assert.equal(tier.inputCostPerToken, 25 / 1_000_000);
      assert.equal(tier.outputCostPerToken, 112.5 / 1_000_000);
      assert.equal(tier.cacheReadCostPerToken, 2.5 / 1_000_000);
      assert.equal(tier.cacheWriteCostPerToken, 31.25 / 1_000_000);
      assert.equal(classifyModel('gpt-5.6-cyber').pricing_status, 'known');
    });

    test('resolves the deprecated Daybreak Red alias to gpt-5.6-cyber', () => {
      const pricing = registry.lookup('gpt-daybreak-red-latest');
      assert.ok(pricing, 'gpt-daybreak-red-latest must resolve, not bill as $0');
      assert.equal(pricing.inputCostPerToken, 12.5 / 1_000_000);
      assert.equal(pricing.outputCostPerToken, 75 / 1_000_000);
    });

    test('finds OpenAI GPT-5.4 snapshot alias', () => {
      const pricing = registry.lookup('gpt-5.4-2026-03-05');
      assert.ok(pricing);
      assert.equal(pricing.provider, 'openai');
    });

    test('finds Gemini model', () => {
      const pricing = registry.lookup('gemini-2.5-pro');
      assert.ok(pricing);
      assert.equal(pricing.provider, 'google');
    });

    test('finds Gemini 3 model', () => {
      const pricing = registry.lookup('gemini-3-flash-preview');
      assert.ok(pricing);
      assert.equal(pricing.provider, 'google');
    });

    test('strips anthropic/ prefix', () => {
      const pricing = registry.lookup('anthropic/claude-sonnet-4-5-20250929');
      assert.ok(pricing);
      assert.equal(pricing.provider, 'anthropic');
    });

    test('strips openai/ prefix', () => {
      const pricing = registry.lookup('openai/o3');
      assert.ok(pricing);
      assert.equal(pricing.provider, 'openai');
    });

    test('strips google/ prefix', () => {
      const pricing = registry.lookup('google/gemini-2.5-pro');
      assert.ok(pricing);
      assert.equal(pricing.provider, 'google');
    });

    test('returns null for unknown model', () => {
      const pricing = registry.lookup('unknown-model-xyz');
      assert.equal(pricing, null);
    });

    test('returns null for empty string', () => {
      const pricing = registry.lookup('');
      assert.equal(pricing, null);
    });

    test('returns null for pruned deprecated model', () => {
      const pricing = registry.lookup('claude-3-opus-20240229');
      assert.equal(pricing, null);
    });
  });

  describe('resolve', () => {
    test('returns canonical pricing metadata for aliases and provider-prefixed models', () => {
      const resolved = registry.resolve('anthropic/claude-sonnet-4-5');
      assert.ok(resolved);
      assert.equal(resolved.canonicalModel, 'claude-sonnet-4-5-20250929');
      assert.equal(resolved.pricing.provider, 'anthropic');
    });

    test('returns null for unknown models', () => {
      assert.equal(registry.resolve('not-a-real-model'), null);
    });

    test('resolves Bedrock model IDs and the [1m] long-context suffix', () => {
      for (const [raw, canonical] of [
        ['anthropic.claude-sonnet-4-5-20250929-v1:0', 'claude-sonnet-4-5-20250929'],
        ['us.anthropic.claude-sonnet-4-5-20250929-v1:0', 'claude-sonnet-4-5-20250929'],
        ['eu.anthropic.claude-haiku-4-5-20251001-v1:0', 'claude-haiku-4-5-20251001'],
        ['global.anthropic.claude-opus-4-6-v1', 'claude-opus-4-6'],
        ['claude-opus-4-6[1m]', 'claude-opus-4-6'],
        ['claude-sonnet-5[1m]', 'claude-sonnet-5'],
        ['us.anthropic.claude-sonnet-4-5-20250929-v1:0[1m]', 'claude-sonnet-4-5-20250929'],
      ] as const) {
        assert.equal(registry.resolve(raw)?.canonicalModel, canonical, raw);
      }
    });

    test('strips a version suffix only from a Bedrock ID', () => {
      assert.equal(registry.resolve('claude-sonnet-5-v1'), null);
      assert.equal(registry.resolve('claude-sonnet-5-v1:0'), null);
    });

    test('resolves Antigravity display names and effort/thinking suffixes on 3P Claude and GPT models', () => {
      for (const [raw, canonical] of [
        ['claude-opus-5-6-high', 'claude-opus-5-6'],
        ['Claude Opus 5.6 (High)', 'claude-opus-5-6'],
        ['claude-opus-5-6[1m]', 'claude-opus-5-6'],
        ['claude-opus-5-5-high', 'claude-opus-5-5'],
        ['claude-opus-5-5-xhigh', 'claude-opus-5-5'],
        ['claude-sonnet-5-5-thinking', 'claude-sonnet-5-5'],
        ['claude-sonnet-5-5-thinking-high', 'claude-sonnet-5-5'],
        ['gpt-5.6-sol-xhigh', 'gpt-5.6-sol'],
        ['gpt-5.6-sol-high', 'gpt-5.6-sol'],
        ['gpt-5.6-sol-medium', 'gpt-5.6-sol'],
        ['gpt-5.6-sol-low', 'gpt-5.6-sol'],
        ['gpt-6.2-sol-xhigh', 'gpt-6.2-sol'],
        ['gpt-5.4-mini-high', 'gpt-5.4-mini'],
        ['o3-mini-high', 'o3-mini'],
        ['Claude Opus 5.5 (High)', 'claude-opus-5-5'],
        ['Claude Sonnet 5.5 (Thinking)', 'claude-sonnet-5-5'],
        ['Claude Sonnet 5.5 (Thinking, High)', 'claude-sonnet-5-5'],
        ['Claude Sonnet 4.5 (Thinking)', 'claude-sonnet-4-5-20250929'],
        ['Claude Opus 4.6 (Medium)', 'claude-opus-4-6'],
        ['GPT-5.6 Sol (XHigh)', 'gpt-5.6-sol'],
        ['GPT-5.4 Pro (High)', 'gpt-5.4-pro'],
        ['anthropic/claude-opus-5-5-high', 'claude-opus-5-5'],
        ['openai/gpt-5.6-sol-xhigh', 'gpt-5.6-sol'],
      ] as const) {
        assert.equal(registry.resolve(raw)?.canonicalModel, canonical, raw);
      }

      const claudeCost = registry.calculate('Claude Opus 5.5 (High)', { input: 1_000_000, output: 0 });
      assert.equal(claudeCost, 4);
      const gptCost = registry.calculate('gpt-5.6-sol-xhigh', { input: 100_000, output: 0 });
      assert.ok(gptCost !== null && Math.abs(gptCost - 0.5) < 1e-9, `got ${gptCost}`);
    });

    test('never mis-maps distinct model SKUs or unknown models via effort/display fallback', () => {
      for (const raw of [
        'claude-opus-5-5-fast',
        'claude-opus-5-5-pro',
        'gpt-5.4-fast',
        'gpt-5.2-codex-max',
        'Claude Opus 5.5 (Pro)',
        'Claude Opus 5.5 (Fast)',
        'Claude Opus 9.9 (High)',
        'Gemini 4 Orchestrator (High)',
      ]) {
        assert.equal(registry.resolve(raw), null, `${raw} must stay unpriced`);
      }
    });
  });

  describe('classification', () => {
    test('classifies a Bedrock ID by its Anthropic model, priced or not', () => {
      const known = classifyModel('us.anthropic.claude-sonnet-4-5-20250929-v1:0');
      assert.equal(known.canonical_model, 'claude-sonnet-4-5-20250929');
      assert.equal(known.pricing_status, 'known');
      const unknown = classifyModel('us.anthropic.claude-sonnet-9-v1:0');
      assert.equal(unknown.canonical_model, 'claude-sonnet-9');
      assert.equal(unknown.provider, 'anthropic');
      assert.equal(unknown.tier, 'sonnet');
      assert.equal(unknown.pricing_status, 'unknown');
    });

    test('classifies known Claude aliases by canonical model and tier', () => {
      assert.deepEqual(classifyModel('anthropic/claude-sonnet-4-5'), {
        raw_model: 'anthropic/claude-sonnet-4-5',
        canonical_model: 'claude-sonnet-4-5-20250929',
        provider: 'anthropic',
        family: 'claude',
        tier: 'sonnet',
        known: true,
        deprecated: false,
        pricing_status: 'known',
      });
    });

    test('classifies known OpenAI and Gemini tiers', () => {
      assert.equal(classifyModel('openai/o3').tier, 'reasoning');
      assert.equal(classifyModel('gpt-5-mini').tier, 'economy');
      assert.equal(classifyModel('google/gemini-2.5-pro-preview-05-06').tier, 'pro');
    });

    test('classifies GPT-5.6 models by their durable capability tiers', () => {
      assert.equal(classifyModel('gpt-5.6').tier, 'sol');
      assert.equal(classifyModel('gpt-5.6-sol').tier, 'sol');
      assert.equal(classifyModel('gpt-5.6-terra').tier, 'terra');
      assert.equal(classifyModel('gpt-5.6-luna').tier, 'luna');
    });

    test('classifies GPT-6 models by their named tiers', () => {
      for (const [model, tier] of [
        ['gpt-6-astra', 'astra'],
        ['gpt-6.2-astra', 'astra'],
        ['gpt-6.3-astra', 'astra'],
        ['gpt-6-sol', 'sol'],
        ['gpt-6.1-sol', 'sol'],
        ['gpt-6.2-sol', 'sol'],
        ['gpt-6.1-terra', 'terra'],
        ['gpt-6-luna', 'luna'],
      ] as const) {
        const c = classifyModel(model);
        assert.equal(c.canonical_model, model);
        assert.equal(c.provider, 'openai', model);
        assert.equal(c.tier, tier, model);
        assert.equal(c.pricing_status, 'known', model);
      }
    });

    test('classifies Claude Fable 5 as a known anthropic/fable tier', () => {
      const c = classifyModel('claude-fable-5');
      assert.equal(c.provider, 'anthropic');
      assert.equal(c.family, 'claude');
      assert.equal(c.tier, 'fable');
      assert.equal(c.pricing_status, 'known');
    });

    test('classifies Claude Opus 5 as a known anthropic/opus tier', () => {
      const c = classifyModel('claude-opus-5');
      assert.equal(c.canonical_model, 'claude-opus-5');
      assert.equal(c.provider, 'anthropic');
      assert.equal(c.family, 'claude');
      assert.equal(c.tier, 'opus');
      assert.equal(c.pricing_status, 'known');
    });

    test('classifies the Antigravity flash id/display via gemini-3.5-flash', () => {
      for (const id of ['gemini-3-flash-a', 'Gemini 3.5 Flash (Medium)']) {
        const c = classifyModel(id);
        assert.equal(c.provider, 'google', id);
        assert.equal(c.canonical_model, 'gemini-3.5-flash', id);
        assert.equal(c.tier, 'flash', id);
        assert.equal(c.pricing_status, 'known', id);
      }
    });

    test('classifies Gemini 4 models by their named tiers', () => {
      for (const [id, canonical, tier] of [
        ['gemini-4-carbon', 'gemini-4-carbon', 'carbon'],
        ['gemini-4-argon', 'gemini-4-argon', 'argon'],
        ['gemini-4-neon', 'gemini-4-neon', 'neon'],
        ['Gemini 4 Neon (High)', 'gemini-4-neon', 'neon'],
        ['google/gemini-4-neon', 'gemini-4-neon', 'neon'],
        ['gemini-4-hydrogen', 'gemini-4-hydrogen', 'hydrogen'],
        ['gemini-4-hydrogen-tiered-xhigh', 'gemini-4-hydrogen', 'hydrogen'],
        ['Gemini 4 Hydrogen (XHigh)', 'gemini-4-hydrogen', 'hydrogen'],
      ] as const) {
        const c = classifyModel(id);
        assert.equal(c.provider, 'google', id);
        assert.equal(c.family, 'gemini', id);
        assert.equal(c.canonical_model, canonical, id);
        assert.equal(c.tier, tier, id);
        assert.equal(c.known, true, id);
        assert.equal(c.pricing_status, 'known', id);
      }
    });

    test('classifies Gemini 4 Helium under the google/gemini helium tier', () => {
      for (const id of [
        'gemini-4-helium',
        'gemini-helium',
        'google/gemini-4-helium',
        'gemini-4-helium-tiered-xhigh',
        'Gemini 4 Helium (XHigh)',
        'Gemini Helium (High)',
      ] as const) {
        const c = classifyModel(id);
        assert.equal(c.provider, 'google', id);
        assert.equal(c.family, 'gemini', id);
        assert.equal(c.canonical_model, 'gemini-4-helium', id);
        assert.equal(c.tier, 'helium', id);
        assert.equal(c.known, true, id);
        assert.equal(c.pricing_status, 'known', id);
      }
    });

    test('marks pruned legacy models as deprecated without pricing', () => {
      const classification = classifyModel('claude-3-opus-20240229');
      assert.equal(classification.canonical_model, 'claude-3-opus-20240229');
      assert.equal(classification.provider, 'anthropic');
      assert.equal(classification.tier, 'opus');
      assert.equal(classification.known, false);
      assert.equal(classification.deprecated, true);
      assert.equal(classification.pricing_status, 'deprecated');
    });

    test('classifies mixed-case display names and Google orchestrator tier case-insensitively', () => {
      const orch = classifyModel('Gemini 4 Orchestrator (High)');
      assert.equal(orch.provider, 'google');
      assert.equal(orch.family, 'gemini');
      assert.equal(orch.tier, 'orchestrator');
      assert.equal(orch.known, false);
      assert.equal(orch.pricing_status, 'unknown');

      const claudeUnknown = classifyModel('Claude Opus 9 (High)');
      assert.equal(claudeUnknown.provider, 'anthropic');
      assert.equal(claudeUnknown.family, 'claude');
      assert.equal(claudeUnknown.tier, 'opus');
      assert.equal(claudeUnknown.pricing_status, 'unknown');

      const gptUnknown = classifyModel('GPT-9 Sol (XHigh)');
      assert.equal(gptUnknown.provider, 'openai');
      assert.equal(gptUnknown.family, 'gpt');
      assert.equal(gptUnknown.tier, 'sol');
      assert.equal(gptUnknown.pricing_status, 'unknown');

      const gptMini = classifyModel('GPT-9 Mini');
      assert.equal(gptMini.provider, 'openai');
      assert.equal(gptMini.family, 'gpt');
      assert.equal(gptMini.tier, 'economy');

      const reasoning = classifyModel('O9-mini');
      assert.equal(reasoning.provider, 'openai');
      assert.equal(reasoning.family, 'reasoning');
      assert.equal(reasoning.tier, 'reasoning');

      const knownClaude = classifyModel('Claude Opus 5.5 (High)');
      assert.equal(knownClaude.canonical_model, 'claude-opus-5-5');
      assert.equal(knownClaude.provider, 'anthropic');
      assert.equal(knownClaude.family, 'claude');
      assert.equal(knownClaude.tier, 'opus');
      assert.equal(knownClaude.pricing_status, 'known');

      const knownGpt = classifyModel('GPT-5.6 Sol (XHigh)');
      assert.equal(knownGpt.canonical_model, 'gpt-5.6-sol');
      assert.equal(knownGpt.provider, 'openai');
      assert.equal(knownGpt.family, 'gpt');
      assert.equal(knownGpt.tier, 'sol');
      assert.equal(knownGpt.pricing_status, 'known');
    });

    test('keeps unknown and empty models visible', () => {
      assert.equal(classifyModel('unknown-model-xyz').pricing_status, 'unknown');
      assert.equal(classifyModel('').canonical_model, 'unknown');
      assert.equal(classifyModel(null).tier, 'unknown');
    });
  });

  describe('calculate', () => {
    test('calculates cost for Claude Fable 5 (input $10, output $50, cacheRead $1, 5m cacheWrite $12.50 per MTok)', () => {
      const cost = registry.calculate('claude-fable-5', {
        input: 100_000,
        output: 50_000,
        cacheRead: 200_000,
        cacheWrite: 10_000,
      });
      assert.ok(cost !== null);
      const expected = 1.0 + 2.5 + 0.2 + 0.125;
      assert.ok(Math.abs(cost - expected) < 0.0001, `got ${cost}`);
    });

    test('calculates cost for Gemini 3.5 Flash via the Antigravity internal id (input $1.50, output $9, cacheRead $0.15)', () => {
      const cost = registry.calculate('gemini-3-flash-a', {
        input: 1_000_000,
        output: 1_000_000,
        cacheRead: 1_000_000,
      });
      assert.ok(cost !== null);
      const expected = 1.5 + 9 + 0.15;
      assert.ok(Math.abs(cost - expected) < 0.0001, `got ${cost}`);
    });

    test('calculates cost for Gemini 4 Neon and Hydrogen including Antigravity aliases', () => {
      const tokens = { input: 400_000, output: 100_000, cacheRead: 200_000, cacheWrite: 50_000 };
      const neonExpected = 0.4 * 3 + 0.1 * 15 + 0.2 * 0.15;
      for (const id of ['gemini-4-neon', 'google/gemini-4-neon', 'Gemini 4 Neon (High)']) {
        const cost = registry.calculate(id, tokens);
        assert.ok(cost !== null && Math.abs(cost - neonExpected) < 1e-9, `${id} got ${cost}`);
      }

      const hydrogenExpected = 0.4 * 1.5 + 0.1 * 7.5 + 0.2 * 0.075;
      for (const id of ['gemini-4-hydrogen', 'gemini-4-hydrogen-tiered-xhigh', 'Gemini 4 Hydrogen (XHigh)']) {
        const cost = registry.calculate(id, tokens);
        assert.ok(cost !== null && Math.abs(cost - hydrogenExpected) < 1e-9, `${id} got ${cost}`);
      }
    });

    test('calculates flat cost for Gemini 4 Helium across the full 1M context window', () => {
      const tokens = { input: 400_000, output: 100_000, cacheRead: 200_000, cacheWrite: 50_000 };
      const expected = 0.4 * 1.5 + 0.1 * 7.5 + 0.2 * 0.075;
      for (const id of [
        'gemini-4-helium',
        'gemini-helium',
        'google/gemini-4-helium',
        'gemini-4-helium-tiered-xhigh',
        'Gemini 4 Helium (XHigh)',
        'Gemini Helium (High)',
      ]) {
        const cost = registry.calculate(id, tokens);
        assert.ok(cost !== null && Math.abs(cost - expected) < 1e-9, `${id} got ${cost}`);
      }
    });

    test('calculates cost for Claude Sonnet 4.5', () => {
      const cost = registry.calculate('claude-sonnet-4-5-20250929', {
        input: 1_000_000,
        output: 1_000_000,
      });
      assert.ok(cost !== null);
      assert.equal(cost, 18);
    });

    test('calculates cost with cache tokens', () => {
      const cost = registry.calculate('claude-sonnet-4-5-20250929', {
        input: 100_000,
        output: 50_000,
        cacheRead: 500_000,
        cacheWrite: 10_000,
      });
      assert.ok(cost !== null);
      const expected = 0.3 + 0.75 + 0.15 + 0.0375;
      assert.ok(Math.abs(cost - expected) < 0.0001);
    });

    test('calculates current cached-input price for OpenAI o3', () => {
      const cost = registry.calculate('o3', {
        input: 100_000,
        output: 50_000,
        cacheRead: 40_000,
      });
      assert.ok(cost !== null);
      const expected = 0.2 + 0.4 + 0.02;
      assert.ok(Math.abs(cost - expected) < 0.0001);
    });

    test('calculates cost for OpenAI o3', () => {
      const cost = registry.calculate('o3', {
        input: 500_000,
        output: 200_000,
      });
      assert.ok(cost !== null);
      const expected = 1.0 + 1.6;
      assert.ok(Math.abs(cost - expected) < 0.0001);
    });

    test('does not charge cache write for OpenAI models', () => {
      const cost = registry.calculate('gpt-5.2-codex', {
        input: 100_000,
        output: 50_000,
        cacheRead: 400_000,
        cacheWrite: 999_999,
      });
      assert.ok(cost !== null);
      const expected = 0.175 + 0.7 + 0.07;
      assert.ok(Math.abs(cost - expected) < 0.0001);
    });

    test('calculates cost for OpenAI GPT-5.4 snapshot alias', () => {
      const cost = registry.calculate('openai/gpt-5.4-2026-03-05', {
        input: 100_000,
        output: 50_000,
        cacheRead: 40_000,
      });
      assert.ok(cost !== null);
      const expected = 0.25 + 0.75 + 0.01;
      assert.ok(Math.abs(cost - expected) < 0.0001);
    });

    test('calculates cost for OpenAI GPT-5.5 short-context pricing', () => {
      const cost = registry.calculate('openai/gpt-5.5', {
        input: 100_000,
        output: 50_000,
        cacheRead: 40_000,
      });
      assert.ok(cost !== null);
      const expected = 0.5 + 1.5 + 0.02;
      assert.ok(Math.abs(cost - expected) < 0.0001);
    });

    test('calculates cost for OpenAI GPT-5.5 Pro short-context pricing', () => {
      const cost = registry.calculate('gpt-5.5-pro', {
        input: 100_000,
        output: 50_000,
        cacheRead: 40_000,
      });
      assert.ok(cost !== null);
      const expected = 3 + 9;
      assert.ok(Math.abs(cost - expected) < 0.0001);
    });

    test('calculates current Gemini 2.5 Flash standard text pricing', () => {
      const cost = registry.calculate('gemini-2.5-flash', {
        input: 100_000,
        output: 50_000,
        cacheRead: 40_000,
      });
      assert.ok(cost !== null);
      const expected = 0.03 + 0.125 + 0.0012;
      assert.ok(Math.abs(cost - expected) < 0.0001);
    });

    test('returns null for unknown model', () => {
      const cost = registry.calculate('unknown-model', {
        input: 1000,
        output: 500,
      });
      assert.equal(cost, null);
    });

    test('returns 0 for zero tokens', () => {
      const cost = registry.calculate('claude-sonnet-4-5-20250929', {
        input: 0,
        output: 0,
      });
      assert.ok(cost !== null);
      assert.equal(cost, 0);
    });

    test('handles typical Claude Code session token counts', () => {
      const cost = registry.calculate('claude-sonnet-4-5-20250929', {
        input: 15_000,
        output: 3_000,
        cacheRead: 10_000,
      });
      assert.ok(cost !== null);
      const expected = 0.045 + 0.045 + 0.003;
      assert.ok(Math.abs(cost - expected) < 0.0001);
    });

    test('calculates cost for Claude Opus 4.7', () => {
      const cost = registry.calculate('claude-opus-4-7', {
        input: 100_000,
        output: 50_000,
        cacheRead: 40_000,
      });
      assert.ok(cost !== null);
      const expected = 0.5 + 1.25 + 0.02;
      assert.ok(Math.abs(cost - expected) < 0.0001);
    });

    test('works via alias', () => {
      const byCanonical = registry.calculate('claude-sonnet-4-5-20250929', {
        input: 1000,
        output: 500,
      });
      const byAlias = registry.calculate('claude-sonnet-4-5', {
        input: 1000,
        output: 500,
      });
      assert.ok(byCanonical !== null);
      assert.ok(byAlias !== null);
      assert.equal(byCanonical, byAlias);
    });
  });

  describe('has', () => {
    test('returns true for known model', () => {
      assert.ok(registry.has('claude-sonnet-4-5-20250929'));
    });

    test('returns true for alias', () => {
      assert.ok(registry.has('sonnet'));
    });

    test('returns false for unknown model', () => {
      assert.ok(!registry.has('totally-fake'));
    });
  });

  describe('knownModels', () => {
    test('includes models from all three providers', () => {
      const models = registry.knownModels;
      assert.ok(models.some(m => m.includes('claude')));
      assert.ok(models.some(m => m.includes('o3') || m.includes('gpt')));
      assert.ok(models.some(m => m.includes('gemini')));
    });

    test('returns non-empty array', () => {
      assert.ok(registry.knownModels.length > 0);
    });
  });

  describe('Claude Sonnet 5', () => {
    test('resolves with the permanent per-MTok rates ($2/$10, cacheRead $0.20, 5m write $2.50)', () => {
      const pricing = registry.lookup('claude-sonnet-5');
      assert.ok(pricing);
      assert.equal(pricing.provider, 'anthropic');
      assert.equal(pricing.deprecated, false);
      assert.equal(pricing.inputCostPerToken, 2 / 1_000_000);
      assert.equal(pricing.outputCostPerToken, 10 / 1_000_000);
      assert.equal(pricing.cacheReadCostPerToken, 0.2 / 1_000_000);
      assert.equal(pricing.cacheWriteCostPerToken, 2.5 / 1_000_000);
    });

    test('classifies as a known anthropic/sonnet tier', () => {
      const c = classifyModel('claude-sonnet-5');
      assert.equal(c.provider, 'anthropic');
      assert.equal(c.family, 'claude');
      assert.equal(c.tier, 'sonnet');
      assert.equal(c.pricing_status, 'known');
    });

    test('calculates cost at the permanent rates', () => {
      const cost = registry.calculate('claude-sonnet-5', {
        input: 100_000,
        output: 50_000,
        cacheRead: 500_000,
        cacheWrite: 10_000,
      });
      assert.ok(cost !== null);
      const expected = 0.2 + 0.5 + 0.1 + 0.025;
      assert.ok(Math.abs(cost - expected) < 0.0001, `got ${cost}`);
    });
  });

  describe('Claude Sonnet 5.5', () => {
    test('resolves with its published per-MTok rates and classifies as sonnet', () => {
      const pricing = registry.lookup('claude-sonnet-5-5');
      assert.ok(pricing);
      assert.equal(pricing.provider, 'anthropic');
      assert.equal(pricing.inputCostPerToken, 2 / 1_000_000);
      assert.equal(pricing.outputCostPerToken, 10 / 1_000_000);
      assert.equal(pricing.cacheReadCostPerToken, 0.1 / 1_000_000);
      assert.equal(pricing.cacheWriteCostPerToken, 2.5 / 1_000_000);
      assert.equal(pricing.tiers, undefined);
      const c = classifyModel('claude-sonnet-5-5');
      assert.equal(c.tier, 'sonnet');
      assert.equal(c.pricing_status, 'known');
    });
  });

  describe('Claude Haiku 5.5', () => {
    test('resolves with its published base rates, a 100K prompt tier, and classifies as haiku', () => {
      const pricing = registry.lookup('claude-haiku-5-5');
      assert.ok(pricing, 'claude-haiku-5-5 must be priced, not billed as $0');
      assert.equal(pricing.provider, 'anthropic');
      assert.equal(pricing.deprecated, false);
      assert.equal(pricing.inputCostPerToken, 0.1 / 1_000_000);
      assert.equal(pricing.outputCostPerToken, 0.5 / 1_000_000);
      assert.equal(pricing.cacheReadCostPerToken, 0.01 / 1_000_000);
      assert.equal(pricing.cacheWriteCostPerToken, 0.125 / 1_000_000);
      assert.equal(pricing.cacheWrite1hCostPerToken, 0.2 / 1_000_000);
      assert.deepEqual(pricing.tiers, [{
        abovePromptTokens: 100_000,
        inputCostPerToken: 0.5 / 1_000_000,
        outputCostPerToken: 2.5 / 1_000_000,
        cacheReadCostPerToken: 0.05 / 1_000_000,
        cacheWriteCostPerToken: 0.625 / 1_000_000,
        cacheWrite1hCostPerToken: 1 / 1_000_000,
      }]);
      const c = classifyModel('claude-haiku-5-5');
      assert.equal(c.tier, 'haiku');
      assert.equal(c.pricing_status, 'known');
    });

    test('bills a prompt of exactly 100K at base rates and one over it at the higher rates', () => {
      const tokens = { input: 40_000, output: 10_000, cacheRead: 50_000, cacheWrite: 10_000, cacheWrite1h: 4_000 };
      const at = registry.calculate('claude-haiku-5-5', tokens);
      const over = registry.calculate('claude-haiku-5-5', { ...tokens, input: 40_001 });
      assert.ok(at !== null && over !== null);
      const expectedAt = (40_000 * 0.1 + 10_000 * 0.5 + 50_000 * 0.01 + 6_000 * 0.125 + 4_000 * 0.2) / 1_000_000;
      const expectedOver = (40_001 * 0.5 + 10_000 * 2.5 + 50_000 * 0.05 + 6_000 * 0.625 + 4_000 * 1) / 1_000_000;
      assert.ok(Math.abs(at - expectedAt) < 1e-12, `at got ${at}`);
      assert.ok(Math.abs(over - expectedOver) < 1e-12, `over got ${over}`);
    });
  });

  describe('Claude 1-hour cache writes', () => {
    const ONE_HOUR_RATES: Record<string, number> = {
      'claude-fable-5-2': 16, 'claude-fable-5-1': 20, 'claude-fable-5': 20, 'claude-opus-5-6': 8, 'claude-opus-5-5': 8, 'claude-opus-5': 10,
      'claude-opus-4-8': 10, 'claude-opus-4-7': 10, 'claude-opus-4-6': 10, 'claude-opus-4-5-20251101': 10,
      'claude-opus-4-1-20250805': 30, 'claude-opus-4-20250514': 30, 'claude-sonnet-5-6': 4, 'claude-sonnet-5-5': 4, 'claude-sonnet-5': 4,
      'claude-sonnet-4-6': 6, 'claude-sonnet-4-5-20250929': 6, 'claude-sonnet-4-20250514': 6, 'claude-haiku-5-5': 0.2,
      'claude-haiku-4-5-20251001': 2,
    };

    test('every Anthropic model carries its published 1-hour rate', () => {
      const anthropic = registry.knownModels.filter(model => registry.lookup(model)?.provider === 'anthropic');
      assert.deepEqual([...anthropic].sort(), Object.keys(ONE_HOUR_RATES).sort());
      for (const [model, rate] of Object.entries(ONE_HOUR_RATES)) {
        assert.equal(registry.lookup(model)?.cacheWrite1hCostPerToken, rate / 1_000_000, model);
      }
    });

    test('bills the 1-hour part of the cache writes at the 1-hour rate and the rest at the 5-minute rate', () => {
      const cost = registry.calculate('claude-opus-5', { input: 0, output: 0, cacheWrite: 1_000_000, cacheWrite1h: 600_000 });
      assert.ok(cost !== null);
      assert.ok(Math.abs(cost - (0.4 * 6.25 + 0.6 * 10)) < 1e-9, `got ${cost}`);
    });

    test('without a 1-hour part, cache writes bill exactly as before', () => {
      const tokens = { input: 1_000, output: 2_000, cacheRead: 50_000, cacheWrite: 10_000 };
      assert.equal(registry.calculate('claude-opus-5', { ...tokens, cacheWrite1h: 0 }), registry.calculate('claude-opus-5', tokens));
    });

    test('a 1-hour part larger than the total is capped at the total', () => {
      assert.equal(
        registry.calculate('claude-opus-5', { input: 0, output: 0, cacheWrite: 100, cacheWrite1h: 500 }),
        registry.calculate('claude-opus-5', { input: 0, output: 0, cacheWrite: 100, cacheWrite1h: 100 }),
      );
    });

    test('a model with no 1-hour rate bills its 1-hour part at the cache-write rate', () => {
      assert.equal(
        registry.calculate('gpt-6-sol', { input: 0, output: 0, cacheWrite: 1_000, cacheWrite1h: 1_000 }),
        registry.calculate('gpt-6-sol', { input: 0, output: 0, cacheWrite: 1_000 }),
      );
    });
  });

  describe('tiered prompt-size pricing', () => {
    // WHY: Use the explicit cache-write rate because it can differ from the base input price even
    // after the parser separates those tokens.
    test('GPT tiers bill cache writes at their documented rate and apply long-context rates above 272K', () => {
      const cases = [
        { model: 'gpt-6.3-astra', base: [8, 40, 0.4, 10], long: [16, 60, 0.8, 20] },
        { model: 'gpt-6.2-astra', base: [8, 40, 0.4, 10], long: [16, 60, 0.8, 20] },
        { model: 'gpt-6.2-sol', base: [2, 10, 0.1, 2.5], long: [4, 15, 0.2, 5] },
        { model: 'gpt-6-astra', base: [10, 50, 1, 12.5], long: [20, 75, 2, 25] },
        { model: 'gpt-6-sol', base: [2, 10, 0.2, 2.5], long: [4, 15, 0.4, 5] },
        { model: 'gpt-6.1-sol', base: [2, 10, 0.1, 2.5], long: [4, 15, 0.2, 5] },
        { model: 'gpt-6-luna', base: [0.1, 0.5, 0.01, 0.125], long: [0.2, 0.75, 0.02, 0.25] },
        { model: 'gpt-5.6-sol', base: [5, 30, 0.5, 6.25], long: [10, 45, 1, 12.5] },
        { model: 'gpt-5.6-terra', base: [2, 12, 0.2, 2.5], long: [4, 18, 0.4, 5] },
        { model: 'gpt-5.6-luna', base: [0.2, 1.2, 0.02, 0.25], long: [0.4, 1.8, 0.04, 0.5] },
        { model: 'gpt-6.1-terra', base: [1, 5, 0.05, 1.25], long: [2, 7.5, 0.1, 2.5] },
        { model: 'gpt-5.5', base: [5, 30, 0.5, 0], long: [10, 45, 1, 0] },
        { model: 'gpt-5.5-pro', base: [30, 180, 0, 0], long: [60, 270, 0, 0] },
        { model: 'gpt-5.4', base: [2.5, 15, 0.25, 0], long: [5, 22.5, 0.5, 0] },
        { model: 'gpt-5.4-pro', base: [30, 180, 0, 0], long: [60, 270, 0, 0] },
      ] as const;

      for (const { model, base, long } of cases) {
        const atBoundary = registry.calculate(model, {
          input: 190_000,
          output: 100_000,
          cacheRead: 72_000,
          cacheWrite: 10_000,
        });
        const aboveBoundary = registry.calculate(model, {
          input: 190_001,
          output: 100_000,
          cacheRead: 72_000,
          cacheWrite: 10_000,
        });
        assert.ok(atBoundary !== null && aboveBoundary !== null, model);
        const expectedBase = (190_000 * base[0] + 100_000 * base[1] + 72_000 * base[2] + 10_000 * base[3]) / 1_000_000;
        const expectedLong = (190_001 * long[0] + 100_000 * long[1] + 72_000 * long[2] + 10_000 * long[3]) / 1_000_000;
        assert.ok(Math.abs(atBoundary - expectedBase) < 0.000001, `${model} base got ${atBoundary}`);
        assert.ok(Math.abs(aboveBoundary - expectedLong) < 0.000001, `${model} long got ${aboveBoundary}`);
      }
    });

    test('GPT-5.4 mini and nano bill at one rate with no long-context tier', () => {
      for (const { model, rates } of [
        { model: 'gpt-5.4-mini', rates: [0.75, 4.5, 0.075] },
        { model: 'gpt-5.4-nano', rates: [0.2, 1.25, 0.02] },
      ] as const) {
        for (const input of [190_000, 400_000]) {
          const cost = registry.calculate(model, { input, output: 100_000, cacheRead: 72_000 });
          const expected = (input * rates[0] + 100_000 * rates[1] + 72_000 * rates[2]) / 1_000_000;
          assert.ok(cost !== null && Math.abs(cost - expected) < 0.000001, `${model} at ${input} got ${cost}`);
        }
      }
    });

    test('Gemini 3.1 Pro uses base rates at/under the 200K prompt threshold', () => {
      const cost = registry.calculate('gemini-3.1-pro-preview', {
        input: 150_000,
        output: 50_000,
        cacheRead: 40_000,
      });
      assert.ok(cost !== null);
      const expected = 0.3 + 0.6 + 0.008;
      assert.ok(Math.abs(cost - expected) < 0.0001, `got ${cost}`);
    });

    test('Gemini 3.1 Pro doubles all rates when the prompt exceeds 200K (cacheRead counts toward the threshold)', () => {
      const cost = registry.calculate('gemini-3.1-pro-preview', {
        input: 150_000,
        output: 50_000,
        cacheRead: 100_000,
      });
      assert.ok(cost !== null);
      const expected = 0.6 + 0.9 + 0.04;
      assert.ok(Math.abs(cost - expected) < 0.0001, `got ${cost}`);
    });

    test('the 200K boundary is exclusive — exactly 200K prompt stays on base rates', () => {
      const cost = registry.calculate('gemini-3.1-pro-preview', {
        input: 200_000,
        output: 0,
      });
      assert.ok(cost !== null);
      assert.ok(Math.abs(cost - 0.4) < 0.0001, `got ${cost}`);
    });

    test('Gemini 2.5 Pro tiers at 200K ($1.25/$10/$0.125 → $2.50/$15/$0.25)', () => {
      const base = registry.calculate('gemini-2.5-pro', { input: 100_000, output: 100_000 });
      const over = registry.calculate('gemini-2.5-pro', { input: 300_000, output: 100_000 });
      assert.ok(base !== null && over !== null);
      assert.ok(Math.abs(base - (0.125 + 1.0)) < 0.0001, `base got ${base}`);
      assert.ok(Math.abs(over - (0.75 + 1.5)) < 0.0001, `over got ${over}`);
    });

    test('a flat model (no tiers) is unaffected by a large prompt', () => {
      const cost = registry.calculate('gemini-3.5-flash', {
        input: 1_000_000,
        output: 0,
        cacheRead: 1_000_000,
      });
      assert.ok(cost !== null);
      assert.ok(Math.abs(cost - (1.5 + 0.15)) < 0.0001, `got ${cost}`);
    });

    test('newer Gemini Flash / Flash-Lite models resolve to real rates', () => {
      const flashPromo = registry.lookup('gemini-3.8-flash');
      assert.ok(flashPromo, 'gemini-3.8-flash missing from registry');
      assert.equal(flashPromo.inputCostPerToken, 0.75 / 1_000_000);
      assert.equal(flashPromo.outputCostPerToken, 3.75 / 1_000_000);
      for (const m of ['gemini-3.7-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite', 'gemini-2.5-flash-lite']) {
        const p = registry.lookup(m);
        assert.ok(p && p.inputCostPerToken > 0, `${m} must be priced`);
      }
    });
  });

  // WHY: Cache-savings reads use the rate helper separately from billing. Both must select the same
  // tier.
  describe('effectiveRates', () => {
    test('returns base rates for a small prompt and tier rates once it exceeds 200K', () => {
      const base = registry.effectiveRates('gemini-3.1-pro-preview', { input: 100_000, output: 0, cacheRead: 50_000 });
      const over = registry.effectiveRates('gemini-3.1-pro-preview', { input: 150_000, output: 0, cacheRead: 100_000 });
      assert.ok(base && over);
      assert.equal(base.inputCostPerToken, 2 / 1_000_000);
      assert.equal(base.cacheReadCostPerToken, 0.2 / 1_000_000);
      assert.equal(over.inputCostPerToken, 4 / 1_000_000);
      assert.equal(over.cacheReadCostPerToken, 0.4 / 1_000_000);
    });

    test('returns null for an unknown model', () => {
      assert.equal(registry.effectiveRates('not-a-model', { input: 1, output: 1 }), null);
    });
  });

  // WHY: Provider billing folds reasoning into output for these models, so the fixture keeps both on
  // the same pricing basis.
  describe('OpenRouter benchmark models', () => {
    test('prices glm-5.3-flash across all four token classes', () => {
      const cost = registry.calculate('glm-5.3-flash', {
        input: 1_000_000,
        output: 1_000_000,
        cacheRead: 1_000_000,
        cacheWrite: 1_000_000,
      });
      assert.ok(cost !== null);
      assert.ok(Math.abs(cost - (0.075 + 0.25 + 0.015 + 0.075)) < 1e-9, `got ${cost}`);
    });

    test('prices deepseek-v4-flash-0731', () => {
      const cost = registry.calculate('deepseek-v4-flash-0731', {
        input: 1_000_000,
        output: 1_000_000,
      });
      assert.ok(cost !== null);
      assert.ok(Math.abs(cost - (0.06 + 0.12)) < 1e-9, `got ${cost}`);
    });

    test('prices minimax-m3', () => {
      const cost = registry.calculate('minimax-m3', {
        input: 1_000_000,
        output: 1_000_000,
      });
      assert.ok(cost !== null);
      assert.ok(Math.abs(cost - (0.3 + 1.2)) < 1e-9, `got ${cost}`);
    });

    test('resolves the OpenRouter slug alias to the bench model id', () => {
      assert.equal(registry.resolve('minimax/minimax-m3')?.canonicalModel, 'minimax-m3');
    });
  });
});


let server: Server;
let baseUrl = '';
let tempDir = '';
let getDb: (() => { exec: (sql: string) => void }) | null = null;
let closeDb: (() => void) | null = null;

async function postJson(url: string, body: unknown): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function getEvents(params = ''): Promise<{ events: Array<Record<string, unknown>>; total: number }> {
  const response = await fetch(`${baseUrl}/api/v2/monitor/events?limit=50${params ? '&' + params : ''}`);
  assert.equal(response.status, 200);
  return response.json() as Promise<{ events: Array<Record<string, unknown>>; total: number }>;
}

before(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-pricing-test-'));
  process.env.AGENTMONITOR_DB_PATH = path.join(tempDir, 'agentmonitor-pricing-test.db');
  process.env.AGENTMONITOR_MAX_PAYLOAD_KB = '64';
  process.env.AGENTMONITOR_MAX_SSE_CLIENTS = '0';

  const { initSchema } = await import('../src/db/schema.js');
  const dbModule = await import('../src/db/connection.js');
  const { createApp } = await import('../src/app.js');

  getDb = dbModule.getDb as () => { exec: (sql: string) => void };
  closeDb = dbModule.closeDb as () => void;

  initSchema();
  server = createApp().listen(0, '127.0.0.1');
  await once(server, 'listening');

  const address = server.address() as AddressInfo | null;
  if (!address || typeof address === 'string') {
    throw new Error('Failed to determine test server address');
  }
  baseUrl = `http://127.0.0.1:${address.port}`;
});

beforeEach(() => {
  if (!getDb) throw new Error('Database not initialized');
  getDb().exec(`
    DELETE FROM events;
    DELETE FROM sessions;
    DELETE FROM agents;
  `);
});

after(async () => {
  if (server) {
    await new Promise<void>((resolve, reject) => {
      server.close(err => {
        if (err) { reject(err); return; }
        resolve();
      });
    });
  }
  closeDb?.();
  if (tempDir) {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

describe('Pricing auto-calculation on ingest', () => {
  test('auto-calculates cost_usd when model and tokens provided', async () => {
    const res = await postJson(`${baseUrl}/api/events`, {
      session_id: 'sess-price-1',
      agent_type: 'claude_code',
      event_type: 'llm_request',
      model: 'claude-sonnet-4-5-20250929',
      tokens_in: 1_000_000,
      tokens_out: 100_000,
    });
    assert.equal(res.status, 201);

    const events = await getEvents();
    assert.equal(events.total, 1);

    const event = events.events[0];
    assert.ok(event.cost_usd !== null && event.cost_usd !== undefined);
    const cost = event.cost_usd as number;
    assert.ok(Math.abs(cost - 4.5) < 0.0001, `Expected ~$4.50, got $${cost}`);
  });

  test('auto-calculates cost_usd for Claude Opus 4.7 events', async () => {
    const res = await postJson(`${baseUrl}/api/events`, {
      session_id: 'sess-price-opus-47',
      agent_type: 'claude_code',
      event_type: 'llm_request',
      model: 'claude-opus-4-7',
      tokens_in: 100_000,
      tokens_out: 50_000,
      cache_read_tokens: 40_000,
    });
    assert.equal(res.status, 201);

    const events = await getEvents();
    const cost = events.events[0].cost_usd as number;
    const expected = 0.5 + 1.25 + 0.02;
    assert.ok(Math.abs(cost - expected) < 0.0001, `Expected ~$${expected}, got $${cost}`);
  });

  test('auto-calculates cost including cache tokens', async () => {
    const res = await postJson(`${baseUrl}/api/events`, {
      session_id: 'sess-price-2',
      agent_type: 'claude_code',
      event_type: 'llm_request',
      model: 'claude-sonnet-4-5-20250929',
      tokens_in: 100_000,
      tokens_out: 50_000,
      cache_read_tokens: 500_000,
      cache_write_tokens: 10_000,
    });
    assert.equal(res.status, 201);

    const events = await getEvents();
    const cost = events.events[0].cost_usd as number;
    const expected = 0.3 + 0.75 + 0.15 + 0.0375;
    assert.ok(Math.abs(cost - expected) < 0.0001, `Expected ~$${expected}, got $${cost}`);
  });

  test('preserves client-provided cost_usd (no override)', async () => {
    const res = await postJson(`${baseUrl}/api/events`, {
      session_id: 'sess-price-3',
      agent_type: 'claude_code',
      event_type: 'llm_request',
      model: 'claude-sonnet-4-5-20250929',
      tokens_in: 1_000_000,
      tokens_out: 100_000,
      cost_usd: 99.99,
    });
    assert.equal(res.status, 201);

    const events = await getEvents();
    assert.equal(events.events[0].cost_usd, 99.99);
  });

  test('does not set cost when model is unknown', async () => {
    const res = await postJson(`${baseUrl}/api/events`, {
      session_id: 'sess-price-4',
      agent_type: 'custom',
      event_type: 'llm_request',
      model: 'totally-unknown-model',
      tokens_in: 1000,
      tokens_out: 500,
    });
    assert.equal(res.status, 201);

    const events = await getEvents();
    assert.equal(events.events[0].cost_usd, null);
  });

  test('does not set cost when no tokens', async () => {
    const res = await postJson(`${baseUrl}/api/events`, {
      session_id: 'sess-price-5',
      agent_type: 'claude_code',
      event_type: 'session_start',
      model: 'claude-sonnet-4-5-20250929',
    });
    assert.equal(res.status, 201);

    const events = await getEvents();
    assert.equal(events.events[0].cost_usd, null);
  });

  test('auto-calculates cost for OpenAI models', async () => {
    const res = await postJson(`${baseUrl}/api/events`, {
      session_id: 'sess-price-6',
      agent_type: 'codex',
      event_type: 'llm_request',
      model: 'o3',
      tokens_in: 500_000,
      tokens_out: 200_000,
    });
    assert.equal(res.status, 201);

    const events = await getEvents();
    const cost = events.events[0].cost_usd as number;
    assert.ok(Math.abs(cost - 2.6) < 0.0001, `Expected ~$2.60, got $${cost}`);
  });

  test('auto-calculates cost for OpenAI GPT-5.5 events', async () => {
    const res = await postJson(`${baseUrl}/api/events`, {
      session_id: 'sess-price-gpt55',
      agent_type: 'codex',
      event_type: 'llm_request',
      model: 'gpt-5.5',
      tokens_in: 100_000,
      tokens_out: 50_000,
      cache_read_tokens: 40_000,
    });
    assert.equal(res.status, 201);

    const events = await getEvents();
    const cost = events.events[0].cost_usd as number;
    const expected = 0.5 + 1.5 + 0.02;
    assert.ok(Math.abs(cost - expected) < 0.0001, `Expected ~$${expected}, got $${cost}`);
  });

  test('stats endpoint includes total_cost_usd from auto-calculated costs', async () => {
    await postJson(`${baseUrl}/api/events`, {
      session_id: 'sess-stats-cost',
      agent_type: 'claude_code',
      event_type: 'llm_request',
      model: 'claude-sonnet-4-5-20250929',
      tokens_in: 1_000_000,
      tokens_out: 0,
    });
    await postJson(`${baseUrl}/api/events`, {
      session_id: 'sess-stats-cost',
      agent_type: 'claude_code',
      event_type: 'llm_request',
      model: 'claude-sonnet-4-5-20250929',
      tokens_in: 0,
      tokens_out: 1_000_000,
    });

    const statsRes = await fetch(`${baseUrl}/api/v2/monitor/stats`);
    assert.equal(statsRes.status, 200);
    const stats = await statsRes.json() as { total_cost_usd: number };
    assert.ok(Math.abs(stats.total_cost_usd - 18.0) < 0.0001, `Expected ~$18.00, got $${stats.total_cost_usd}`);
  });

  test('batch ingest auto-calculates costs for all events', async () => {
    const res = await postJson(`${baseUrl}/api/events/batch`, {
      events: [
        {
          session_id: 'sess-batch-price',
          agent_type: 'claude_code',
          event_type: 'llm_request',
          model: 'claude-sonnet-4-5-20250929',
          tokens_in: 100_000,
          tokens_out: 10_000,
        },
        {
          session_id: 'sess-batch-price',
          agent_type: 'codex',
          event_type: 'llm_request',
          model: 'o3',
          tokens_in: 50_000,
          tokens_out: 20_000,
        },
      ],
    });
    assert.equal(res.status, 201);

    const events = await getEvents();
    assert.equal(events.total, 2);

    for (const event of events.events) {
      assert.ok(event.cost_usd !== null, `Event with model ${event.model} should have cost_usd`);
      assert.ok((event.cost_usd as number) > 0);
    }
  });

  test('OTEL ingest auto-calculates costs for log records with tokens', async () => {
    const payload = {
      resourceLogs: [{
        resource: {
          attributes: [
            { key: 'service.name', value: { stringValue: 'claude_code' } },
            { key: 'gen_ai.session.id', value: { stringValue: 'sess-otel-price' } },
          ],
        },
        scopeLogs: [{
          logRecords: [{
            timeUnixNano: '1700000000000000000',
            body: { stringValue: '{}' },
            attributes: [
              { key: 'event.name', value: { stringValue: 'claude_code.api_request' } },
              { key: 'gen_ai.request.model', value: { stringValue: 'claude-sonnet-4-5-20250929' } },
              { key: 'gen_ai.usage.input_tokens', value: { intValue: 100000 } },
              { key: 'gen_ai.usage.output_tokens', value: { intValue: 20000 } },
            ],
          }],
        }],
      }],
    };

    const res = await postJson(`${baseUrl}/api/otel/v1/logs`, payload);
    assert.equal(res.status, 200);

    const events = await getEvents();
    assert.equal(events.total, 1);
    const cost = events.events[0].cost_usd as number;
    assert.ok(cost !== null);
    assert.ok(Math.abs(cost - 0.6) < 0.0001, `Expected ~$0.60, got $${cost}`);
  });

  test('OTEL cost metric takes precedence over auto-calculation', async () => {
    const payload = {
      resourceLogs: [{
        resource: {
          attributes: [
            { key: 'service.name', value: { stringValue: 'claude_code' } },
            { key: 'gen_ai.session.id', value: { stringValue: 'sess-otel-cost-prio' } },
          ],
        },
        scopeLogs: [{
          logRecords: [{
            timeUnixNano: '1700000000000000000',
            body: { stringValue: JSON.stringify({ cost_usd: 42.0 }) },
            attributes: [
              { key: 'event.name', value: { stringValue: 'claude_code.api_request' } },
              { key: 'gen_ai.request.model', value: { stringValue: 'claude-sonnet-4-5-20250929' } },
              { key: 'gen_ai.usage.input_tokens', value: { intValue: 1000 } },
              { key: 'gen_ai.usage.output_tokens', value: { intValue: 500 } },
            ],
          }],
        }],
      }],
    };

    const res = await postJson(`${baseUrl}/api/otel/v1/logs`, payload);
    assert.equal(res.status, 200);

    const events = await getEvents();
    assert.equal(events.total, 1);
    assert.equal(events.events[0].cost_usd, 42.0);
  });
});

describe('Code quality', () => {
  test('Oxlint passes on all source files', () => {
    try {
      execSync('npx --no-install oxlint src tests scripts', {
        cwd: path.resolve(import.meta.dirname, '..'),
        encoding: 'utf-8',
        timeout: 60_000,
      });
    } catch (err: unknown) {
      const e = err as { stdout: string; stderr: string };
      assert.fail(`Oxlint found errors:\n${e.stdout || e.stderr}`);
    }
  });

  test('TypeScript compiles without errors', () => {
    try {
      execSync('npx --no-install tsc --noEmit', {
        cwd: path.resolve(import.meta.dirname, '..'),
        encoding: 'utf-8',
        timeout: 60_000,
      });
    } catch (err: unknown) {
      const e = err as { stdout: string; stderr: string };
      assert.fail(`TypeScript compilation errors:\n${e.stdout || e.stderr}`);
    }
  });
});
