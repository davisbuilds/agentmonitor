import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// WHY: Return valid empty fixtures so the tests measure endpoint selection independently of panel
// content.
const requested: URL[] = [];

function stubFetch(): void {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    requested.push(new URL(String(input), 'http://localhost'));
    return {
      ok: true,
      status: 200,
      json: async () => ({ data: [], coverage: null, consultations: null }),
      text: async () => '',
    } as unknown as Response;
  }));
}

function paths(): string[] {
  return requested.map(url => url.pathname);
}

let analytics: typeof import('./analytics.svelte')['analytics'];
let analyticsFilters: typeof import('./analytics-filters.svelte')['analyticsFilters'];

beforeEach(async () => {
  vi.resetModules();
  requested.length = 0;
  stubFetch();
  ({ analytics } = await import('./analytics.svelte'));
  ({ analyticsFilters } = await import('./analytics-filters.svelte'));
});

afterEach(() => {
  analytics.dispose();
  vi.unstubAllGlobals();
});

describe('Overview requests', () => {
  it('loads activity panels but not the skill or message-count top-session reads', async () => {
    await analytics.initialize();
    // WHY: Require actual Overview reads so the absence checks cannot pass when the view never loaded.
    expect(paths()).toContain('/api/v2/analytics/summary');
    expect(paths()).toContain('/api/v2/analytics/tools');
    expect(paths()).not.toContain('/api/v2/analytics/top-sessions');
    expect(paths()).not.toContain('/api/v2/analytics/skills/daily');
    expect(paths()).not.toContain('/api/v2/analytics/skills/health');
  });
});

describe('Context Size requests', () => {
  it('loads with Overview, and a response that lands after a newer request changes nothing', async () => {
    const pending: Array<{ url: URL; respond: (body: unknown, ok?: boolean) => void }> = [];
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => new Promise<Response>(resolve => {
      const url = new URL(String(input), 'http://localhost');
      requested.push(url);
      const respond = (body: unknown, ok = true) => resolve({ ok, status: ok ? 200 : 500, json: async () => body, text: async () => '' } as unknown as Response);
      if (url.pathname === '/api/v2/analytics/context') pending.push({ url, respond });
      else respond({ data: [], coverage: null, consultations: null });
    })));
    const answer = (agent: string) => ({ min_requests: 3, agents: [{ agent }] });

    const first = analytics.fetchContext();
    analyticsFilters.agent = 'codex';
    const second = analytics.fetchContext();
    expect(pending.map(request => request.url.searchParams.get('agent'))).toEqual([null, 'codex']);

    pending[1].respond(answer('codex'));
    await second;
    expect(analytics.loading.context).toBe(false);
    pending[0].respond(answer('claude'), false);
    await first;
    expect(analytics.context).toEqual(answer('codex'));
    expect(analytics.errors.context).toBeNull();

    requested.length = 0;
    void analytics.fetchAll();
    expect(paths()).toContain('/api/v2/analytics/context');
  });
});

describe('Skills requests', () => {
  it('loads daily invocation volume alongside consultation evidence', async () => {
    await analytics.initializeSkills();
    expect(paths()).toContain('/api/v2/analytics/skills/daily');
    expect(paths()).toContain('/api/v2/analytics/skills/health');
    expect(paths()).not.toContain('/api/v2/analytics/summary');
  });

  it('refetches both with the new shared filter when it changes', async () => {
    await analytics.initializeSkills();
    requested.length = 0;

    analyticsFilters.setProject('alpha');
    await vi.waitFor(() => {
      expect(paths()).toEqual(expect.arrayContaining([
        '/api/v2/analytics/skills/daily',
        '/api/v2/analytics/skills/health',
      ]));
    });
    for (const url of requested) {
      expect(url.searchParams.get('project')).toBe('alpha');
    }
  });
});

describe('Git requests', () => {
  it('loads cost per outcome and controlled comparison beside git activity, and refetches them with the new shared filter', async () => {
    await analytics.initializeGit();
    expect(paths()).toEqual(expect.arrayContaining([
      '/api/v2/analytics/git-activity',
      '/api/v2/analytics/outcomes',
      '/api/v2/analytics/outcome-comparison',
    ]));
    expect(paths()).not.toContain('/api/v2/analytics/summary');
    requested.length = 0;

    analyticsFilters.setProject('alpha');
    await vi.waitFor(() => {
      expect(paths()).toEqual(expect.arrayContaining([
        '/api/v2/analytics/git-activity',
        '/api/v2/analytics/outcomes',
        '/api/v2/analytics/outcome-comparison',
      ]));
    });
    for (const url of requested) {
      expect(url.searchParams.get('project')).toBe('alpha');
    }
  });

  it('refreshes only outcome comparison on pair switch and skips it when a single-agent filter is active', async () => {
    await analytics.initializeGit();
    requested.length = 0;

    await analytics.setOutcomeComparisonPair('claude', 'antigravity');
    expect(paths()).toEqual(['/api/v2/analytics/outcome-comparison']);
    expect(requested[0].searchParams.get('baseline')).toBe('claude');
    expect(requested[0].searchParams.get('comparison')).toBe('antigravity');

    requested.length = 0;
    analyticsFilters.setAgent('codex');
    await vi.waitFor(() => {
      expect(paths()).toEqual(expect.arrayContaining(['/api/v2/analytics/git-activity', '/api/v2/analytics/outcomes']));
    });
    expect(paths()).not.toContain('/api/v2/analytics/outcome-comparison');
    expect(analytics.outcomeComparison).toBeNull();
  });

  it('defaults to My work and refreshes only Git activity when switching commit scope', async () => {
    await analytics.initializeGit();
    const activityPath = '/api/v2/analytics/git-activity';
    expect(requested.find(url => url.pathname === activityPath)?.searchParams.get('commit_scope')).toBe('mine');
    requested.length = 0;

    await analytics.setGitCommitScope('all');
    expect(paths()).toEqual([activityPath]);
    expect(requested[0].searchParams.get('commit_scope')).toBe('all');
  });
});

describe('the shared agent filter', () => {
  it("holds Claude under the option list's spelling when a drill-down passes the event spelling", () => {
    analyticsFilters.setAgent('claude_code');
    expect(analyticsFilters.agent).toBe('claude');
  });
});

describe('change markers', () => {
  const markersFor = (project: string) => ({
    markers: [{ kind: 'instructions', date: '2026-03-03', at: '2026-03-03T10:00:00Z', project, files: ['AGENTS.md'], commits: [] }],
  });

  function answerMarkers(answer: (url: URL) => Promise<Response>): void {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost');
      requested.push(url);
      return answer(url);
    }));
  }
  const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body, text: async () => '' }) as unknown as Response;
  const failed = { ok: false, status: 500, json: async () => ({ error: 'boom' }), text: async () => 'boom' } as unknown as Response;

  it("drops a slice's markers when the next slice's markers fail to load", async () => {
    answerMarkers(async url => ok(markersFor(url.searchParams.get('project') ?? '')));
    analyticsFilters.setProject('alpha');
    await analytics.fetchChangeMarkers();
    expect(analytics.changeMarkers).toEqual(markersFor('alpha'));

    answerMarkers(async () => failed);
    analyticsFilters.setProject('beta');
    await analytics.fetchChangeMarkers();
    expect(analytics.errors.markers).not.toBeNull();
    expect(analytics.changeMarkers).toBeNull();
  });

  it("hides a slice's markers while another slice's load, but keeps them through a refresh of the same slice", async () => {
    answerMarkers(async url => ok(markersFor(url.searchParams.get('project') ?? '')));
    analyticsFilters.setProject('alpha');
    await analytics.fetchChangeMarkers();

    let release: (response: Response) => void = () => {};
    answerMarkers(() => new Promise(resolve => { release = resolve; }));
    const refresh = analytics.fetchChangeMarkers();
    expect(analytics.changeMarkers).toEqual(markersFor('alpha'));
    release(ok(markersFor('alpha')));
    await refresh;

    analyticsFilters.setProject('beta');
    const next = analytics.fetchChangeMarkers();
    expect(analytics.changeMarkers).toBeNull();
    release(ok(markersFor('beta')));
    await next;
    expect(analytics.changeMarkers).toEqual(markersFor('beta'));
  });
});
