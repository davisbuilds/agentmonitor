import { config } from '../config.js';
import { upsertProviderQuotaSnapshot } from '../db/queries.js';
import { pollClaudeQuotaSnapshot } from './claude.js';
import { fetchCodexQuotaSnapshot } from './codex.js';
import { fetchAntigravityQuotaSnapshot } from './antigravity.js';

let claudeQuotaTimer: ReturnType<typeof setInterval> | null = null;
let claudeQuotaRefreshInFlight: Promise<void> | null = null;
let codexQuotaTimer: ReturnType<typeof setInterval> | null = null;
let codexQuotaRefreshInFlight: Promise<void> | null = null;
let antigravityQuotaTimer: ReturnType<typeof setInterval> | null = null;
let antigravityQuotaRefreshInFlight: Promise<void> | null = null;
let antigravityQuotaAbort: AbortController | null = null;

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
  claudeQuotaRefreshInFlight = pollClaudeQuotaSnapshot({ signInFile: config.quotas.claudeSignInFile }).catch(() => {
    console.error('Could not store the Claude quota reading.');
  }).finally(() => {
    claudeQuotaRefreshInFlight = null;
  });
}

function refreshAntigravityQuotaSnapshot(): void {
  if (antigravityQuotaRefreshInFlight) return;
  const abort = new AbortController();
  antigravityQuotaAbort = abort;
  antigravityQuotaRefreshInFlight = fetchAntigravityQuotaSnapshot({
    command: config.quotas.antigravityCommand, signal: abort.signal,
  }).then(snapshot => {
    if (!abort.signal.aborted) upsertProviderQuotaSnapshot(snapshot, { onlyIfNewer: true });
  }).catch(() => {
    console.error('Could not store the Antigravity quota reading.');
  }).finally(() => {
    antigravityQuotaRefreshInFlight = null;
    antigravityQuotaAbort = null;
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
  if (config.quotas.antigravityPollEnabled) {
    refreshAntigravityQuotaSnapshot();
    antigravityQuotaTimer = setInterval(refreshAntigravityQuotaSnapshot, config.quotas.antigravityPollIntervalMs);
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
  if (antigravityQuotaTimer) {
    clearInterval(antigravityQuotaTimer);
    antigravityQuotaTimer = null;
  }
  antigravityQuotaAbort?.abort();
  await Promise.all([codexQuotaRefreshInFlight, claudeQuotaRefreshInFlight, antigravityQuotaRefreshInFlight]);
}
