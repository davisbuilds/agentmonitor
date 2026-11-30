import { config } from '../config.js';
import { upsertProviderQuotaSnapshot } from '../db/queries.js';
import { pollClaudeQuotaSnapshot } from './claude.js';
import { fetchCodexQuotaSnapshot } from './codex.js';

let claudeQuotaTimer: ReturnType<typeof setInterval> | null = null;
let claudeQuotaRefreshInFlight: Promise<void> | null = null;
let codexQuotaTimer: ReturnType<typeof setInterval> | null = null;
let codexQuotaRefreshInFlight: Promise<void> | null = null;

function refreshCodexQuotaSnapshot(): Promise<void> {
  if (codexQuotaRefreshInFlight) return codexQuotaRefreshInFlight;
  codexQuotaRefreshInFlight = (async () => {
    const snapshot = await fetchCodexQuotaSnapshot();
    upsertProviderQuotaSnapshot(snapshot);
  })().finally(() => {
    codexQuotaRefreshInFlight = null;
  });
  return codexQuotaRefreshInFlight;
}

function refreshClaudeQuotaSnapshot(): void {
  if (claudeQuotaRefreshInFlight) return;
  claudeQuotaRefreshInFlight = pollClaudeQuotaSnapshot().catch(() => {
    console.error('Could not store the Claude quota reading.');
  }).finally(() => {
    claudeQuotaRefreshInFlight = null;
  });
}

export function startProviderQuotaPolling(): void {
  if (codexQuotaTimer) return;
  void refreshCodexQuotaSnapshot();
  codexQuotaTimer = setInterval(() => {
    void refreshCodexQuotaSnapshot();
  }, config.quotas.codexPollIntervalMs);

  if (process.platform === 'darwin' && config.quotas.claudePollEnabled) {
    refreshClaudeQuotaSnapshot();
    claudeQuotaTimer = setInterval(refreshClaudeQuotaSnapshot, config.quotas.claudePollIntervalMs);
  }
}

export async function stopProviderQuotaPolling(): Promise<void> {
  if (codexQuotaTimer) {
    clearInterval(codexQuotaTimer);
    codexQuotaTimer = null;
  }
  if (claudeQuotaTimer) {
    clearInterval(claudeQuotaTimer);
    claudeQuotaTimer = null;
  }
  await Promise.all([codexQuotaRefreshInFlight, claudeQuotaRefreshInFlight]);
}
