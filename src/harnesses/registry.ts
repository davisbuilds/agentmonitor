import { antigravityHarnessAdapter } from './antigravity.js';
import { claudeHarnessAdapter } from './claude.js';
import { codexHarnessAdapter } from './codex.js';
import type { HarnessAdapter } from './types.js';

export const HARNESS_ADAPTERS: readonly HarnessAdapter[] = [
  claudeHarnessAdapter,
  codexHarnessAdapter,
  antigravityHarnessAdapter,
];

const ADAPTER_BY_KEY = new Map<string, HarnessAdapter>();
for (const adapter of HARNESS_ADAPTERS) {
  ADAPTER_BY_KEY.set(adapter.id, adapter);
  ADAPTER_BY_KEY.set(adapter.eventAgentType, adapter);
  ADAPTER_BY_KEY.set(adapter.importSource, adapter);
}

export function getHarnessAdapter(name: string): HarnessAdapter | undefined {
  return ADAPTER_BY_KEY.get(name);
}

export function selectHarnessAdapters(source: string | 'all'): HarnessAdapter[] {
  if (source === 'all') return [...HARNESS_ADAPTERS];
  const adapter = getHarnessAdapter(source);
  return adapter ? [adapter] : [];
}
