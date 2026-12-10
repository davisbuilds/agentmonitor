import { describe, it, expect } from 'vitest';
import type { QuotaMonitorData, QuotaMonitorWindow } from './api/client';
import { quotaPillEntries, quotaPillLabel, quotaShowsWindows } from './quota-pill';

function win(used: number, minutes = 300): QuotaMonitorWindow {
  return { used_percent: used, remaining_percent: 100 - used, resets_at: null, window_minutes: minutes };
}

function row(provider: QuotaMonitorData['provider'], extra: Partial<QuotaMonitorData> = {}): QuotaMonitorData {
  const agentType: QuotaMonitorData['agent_type'] =
    provider === 'claude' ? 'claude_code' : provider === 'antigravity' ? 'antigravity' : 'codex';
  return {
    provider,
    agent_type: agentType,
    status: 'available',
    source: null,
    updated_at: null,
    account_label: null,
    plan_type: null,
    limit_id: null,
    limit_name: null,
    error_message: null,
    primary: null,
    secondary: null,
    credits: null,
    ...extra,
  };
}

describe('quota pill', () => {
  it('names each provider and shows what is left of its most-used window', () => {
    const entries = quotaPillEntries([
      row('claude', { primary: win(25), secondary: win(10, 10080) }),
      row('codex', { primary: win(2), secondary: win(70, 10080) }),
      row('antigravity', { primary: win(6.5), secondary: win(30.93, 10080) }),
    ]);
    expect(entries.map(e => [e.label, e.remainingPercent, e.tone])).toEqual([
      ['Claude', 75, 'ok'],
      ['Codex', 30, 'warn'],
      ['Antigravity', 69, 'ok'],
    ]);
  });

  it('tones by how much is used', () => {
    const tones = [59, 60, 84, 85].map(used => quotaPillEntries([row('claude', { primary: win(used) })])[0].tone);
    expect(tones).toEqual(['ok', 'warn', 'warn', 'danger']);
  });

  it('leaves out providers without a usable snapshot', () => {
    expect(quotaPillEntries([
      row('claude', { status: 'unavailable' }),
      row('antigravity', { status: 'unavailable', stale: true, primary: win(20) }),
      row('codex', { primary: null, secondary: null }),
      row('codex', { status: 'error', primary: win(10) }),
    ])).toEqual([]);
  });

  it('rounds the percentage it shows', () => {
    expect(quotaPillEntries([row('claude', { primary: win(24.6) })])[0].remainingPercent).toBe(75);
  });

  it('says what the numbers are in its accessible name', () => {
    const entries = quotaPillEntries([row('claude', { primary: win(25) }), row('codex', { primary: win(2) })]);
    expect(quotaPillLabel(entries)).toBe('Quota left: Claude 75%, Codex 98%');
    expect(quotaPillLabel([])).toBe('Provider quota');
  });
});

describe('a stale quota reading', () => {
  it('marks an available reading stale when the server says it is stale', () => {
    const entries = quotaPillEntries([row('claude', { stale: true, primary: win(25) })]);
    expect(entries[0].stale).toBe(true);
    expect(quotaPillLabel(entries)).toBe('Quota left: Claude 75% (stale)');
  });

  it('keeps the last good windows of a failed refresh, marked stale', () => {
    const entries = quotaPillEntries([
      row('codex', { status: 'error', stale: true, primary: win(40), windows_observed_at: '2026-11-11T10:00:00Z' }),
    ]);
    expect(entries.map(e => [e.label, e.remainingPercent, e.stale])).toEqual([['Codex', 60, true]]);
    expect(quotaPillLabel(entries)).toBe('Quota left: Codex 60% (stale)');
  });

  it('marks a fresh reading as not stale', () => {
    expect(quotaPillEntries([row('claude', { primary: win(25) })])[0].stale).toBe(false);
  });
});


describe('separate quota pools', () => {
  const bucket = (id: string, used: number | null, amount: number | null = null) => ({
    id, label: id, used_percent: used, remaining_percent: used === null ? null : 100 - used,
    remaining_amount: amount, resets_at: null, window_minutes: 300, disabled: false,
    observed_at: '2026-12-09T12:00:00Z',
  });

  it('uses the tightest enabled percentage bucket across model pools', () => {
    const disabled = { ...bucket('disabled', 100), disabled: true };
    const entries = quotaPillEntries([row('antigravity', {
      primary: win(10), buckets: [bucket('gemini-5h', 10), bucket('3p-5h', 90), disabled],
    })]);
    expect(entries[0].remainingPercent).toBe(10);
  });

  it('keeps count-based quota visible without inventing a percentage', () => {
    const reading = row('antigravity', { buckets: [bucket('requests', null, 42)] });
    expect(quotaShowsWindows(reading)).toBe(true);
    expect(quotaPillEntries([reading])).toEqual([]);
  });
});
