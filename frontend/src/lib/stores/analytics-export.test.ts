import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

let analytics: typeof import('./analytics.svelte')['analytics'];
let analyticsFilters: typeof import('./analytics-filters.svelte')['analyticsFilters'];
let usage: typeof import('./usage.svelte')['usage'];

beforeEach(async () => {
  vi.resetModules();
  ({ analytics } = await import('./analytics.svelte'));
  ({ analyticsFilters } = await import('./analytics-filters.svelte'));
  ({ usage } = await import('./usage.svelte'));
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const cases = [
  {
    view: 'Overview',
    endpoint: '/api/v2/analytics/projects',
    filter: 'project',
    filterLabel: 'Project',
    fetch: () => analytics.fetchAll(),
    export: () => analytics.exportCsv(),
    filterBy: (value: string) => analyticsFilters.setProject(value),
    result: (name: string) => ({ data: [{ project: `${name}-row`, session_count: 1 }], coverage: {} }),
  },
  {
    view: 'Skills',
    endpoint: '/api/v2/analytics/skills/daily',
    filter: 'project',
    filterLabel: 'Project',
    fetch: () => analytics.fetchSkillsView(),
    export: () => analytics.exportSkillsCsv(),
    filterBy: (value: string) => analyticsFilters.setProject(value),
    result: (name: string) => ({ data: [{ date: '2026-12-01', skills: [{ skill_name: `${name}-row`, count: 1 }] }], coverage: {} }),
  },
  {
    view: 'Usage',
    endpoint: '/api/v2/usage/overview',
    filter: 'model',
    filterLabel: 'Model',
    fetch: () => usage.fetchAll(),
    export: () => usage.exportCsv(),
    filterBy: (value: string) => analyticsFilters.setModel(value),
    result: (name: string) => ({ summary: null, daily: [], projects: [{ project: `${name}-row` }], models: [], tiers: [], agents: [], top_sessions: [] }),
  },
];

describe.each(cases)('$view CSV', (fixture) => {
  it('exports only rows fetched for the selected filters through failures and superseded requests', async () => {
    const downloadAnalytics = vi.spyOn(await import('../analytics-state'), 'downloadAnalyticsCsv').mockImplementation(() => {});
    const downloadUsage = vi.spyOn(await import('../usage-state'), 'downloadUsageCsv').mockImplementation(() => {});
    const download = fixture.view === 'Usage' ? downloadUsage : downloadAnalytics;
    const failed = Promise.withResolvers<Response>();
    const superseded = Promise.withResolvers<Response>();
    let alphaRequests = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost');
      if (url.pathname !== fixture.endpoint) return Response.json({ data: [], coverage: {}, consultations: null });
      const selection = url.searchParams.get(fixture.filter) ?? 'initial';
      if (selection === 'alpha') return ++alphaRequests === 1 ? failed.promise : superseded.promise;
      return Response.json(fixture.result(selection));
    }));

    await fixture.fetch();
    fixture.export();
    expect(download.mock.calls[0][1]).toContain('initial-row');
    download.mockClear();

    fixture.filterBy('alpha');
    fixture.export();
    expect(download).not.toHaveBeenCalled();

    const pending = fixture.fetch();
    fixture.export();
    expect(download).not.toHaveBeenCalled();
    failed.resolve(Response.json({ error: 'fixture error' }, { status: 500 }));
    await pending;
    fixture.export();
    expect(download).not.toHaveBeenCalled();

    const older = fixture.fetch();
    fixture.filterBy('beta');
    await fixture.fetch();
    superseded.resolve(Response.json(fixture.result('alpha')));
    await older;
    fixture.export();
    expect(download).toHaveBeenCalledOnce();
    const csv = download.mock.calls[0][1];
    expect(csv).toContain(`Filters,${fixture.filterLabel},beta`);
    expect(csv).toContain('beta-row');
    expect(csv).not.toMatch(/initial-row|alpha-row/);
  });
});
