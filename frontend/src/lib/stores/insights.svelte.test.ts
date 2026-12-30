import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { Insight, InsightGenerationStatus } from '../api/client';

const fetchInsights = vi.fn();
const generateInsight = vi.fn();
const deleteInsight = vi.fn();
vi.mock('../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api/client')>()),
  fetchInsights: (...args: unknown[]) => fetchInsights(...args),
  generateInsight: (...args: unknown[]) => generateInsight(...args),
  deleteInsight: (...args: unknown[]) => deleteInsight(...args),
}));

function generation(configured: Partial<Record<'openai' | 'anthropic' | 'gemini', boolean>>): InsightGenerationStatus {
  return {
    default_provider: 'openai',
    providers: {
      openai: { configured: configured.openai ?? false, auth: configured.openai ? 'api_key' : null, setup: null, default_model: 'gpt-6-luna' },
      anthropic: { configured: configured.anthropic ?? false, auth: configured.anthropic ? 'api_key' : null, setup: null, default_model: 'claude-sonnet-5-6' },
      gemini: { configured: configured.gemini ?? false, auth: configured.gemini ? 'api_key' : null, setup: null, default_model: 'gemini-3.5-flash-lite' },
    },
  };
}

const savedInsight = { id: 7, kind: 'overview', title: 'Saved under an earlier key' } as Insight;

// WHY: The one-row limit distinguishes the unfiltered availability probe from the filtered list mock.
const isAvailabilityRead = (params: unknown) => (params as { limit?: number }).limit === 1;

// WHY: Reset the Svelte singleton so prior cases cannot seed a known availability value.
let store: typeof import('./insights.svelte');
beforeEach(async () => {
  vi.resetModules();
  fetchInsights.mockReset();
  generateInsight.mockReset();
  deleteInsight.mockReset();
  store = await import('./insights.svelte');
});

describe('insights availability', () => {
  it('is unknown until the status has loaded', () => {
    expect(store.insights.availability).toBeNull();
  });

  it('is false when no provider has a key', async () => {
    fetchInsights.mockResolvedValue({ data: [], generation: generation({}) });
    await store.insights.loadAvailability();
    expect(store.insights.availability).toBe(false);
  });

  it('is true when any provider has a key', async () => {
    fetchInsights.mockResolvedValue({ data: [], generation: generation({ anthropic: true }) });
    await store.insights.loadAvailability();
    expect(store.insights.availability).toBe(true);
  });

  it('asks for a single row: only the status is needed', async () => {
    fetchInsights.mockResolvedValue({ data: [], generation: generation({}) });
    await store.insights.loadAvailability();
    expect(fetchInsights).toHaveBeenCalledWith({ limit: 1 });
  });

  it('treats a failed status read as unavailable rather than waiting forever', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchInsights.mockRejectedValue(new Error('boom'));
    await store.insights.loadAvailability();
    expect(store.insights.availability).toBe(false);
  });

  it('a full list load also refreshes availability', async () => {
    fetchInsights.mockResolvedValue({ data: [], generation: generation({ gemini: true }) });
    await store.insights.load();
    expect(store.insights.availability).toBe(true);
  });
});

describe('insights saved while no provider key is configured', () => {
  it('stays available for saved insights after every key is removed', async () => {
    fetchInsights.mockResolvedValue({ data: [savedInsight], generation: generation({}) });
    await store.insights.loadAvailability();
    expect(store.insights.availability).toBe(true);
  });

  it('stays available when the filters select none of the saved insights', async () => {
    fetchInsights.mockResolvedValueOnce({ data: [savedInsight], generation: generation({}) });
    await store.insights.loadAvailability();

    // WHY: Give the list an empty slice and the unfiltered probe a row so the test distinguishes slice
    // emptiness from global absence.
    fetchInsights.mockImplementation(async (params: unknown) => ({
      data: isAvailabilityRead(params) ? [savedInsight] : [],
      generation: generation({}),
    }));
    await store.insights.load();
    expect(store.insights.items).toEqual([]);
    expect(store.insights.availability).toBe(true);
  });

  it('a filtered load that finds saved insights also makes the view available', async () => {
    fetchInsights.mockResolvedValue({ data: [savedInsight], generation: generation({}) });
    await store.insights.load();
    expect(store.insights.availability).toBe(true);
  });

  it('never posts a generation request without a key', async () => {
    fetchInsights.mockResolvedValue({ data: [savedInsight], generation: generation({}) });
    await store.insights.load();
    expect(store.insights.selectedProviderConfigured).toBe(false);

    await store.insights.generate();
    expect(generateInsight).not.toHaveBeenCalled();
    expect(store.insights.items).toEqual([savedInsight]);
  });

  it('still generates once the selected provider has a key', async () => {
    fetchInsights.mockResolvedValue({ data: [], generation: generation({ openai: true }) });
    await store.insights.load();
    generateInsight.mockResolvedValue({ ...savedInsight, id: 8 });

    await store.insights.generate();
    expect(generateInsight).toHaveBeenCalledTimes(1);
  });

  it('sends the access it showed, and shows the new one when the server refuses', async () => {
    const before = generation({ openai: true });
    before.providers.openai.auth = 'subscription';
    fetchInsights.mockResolvedValue({ data: [savedInsight], generation: before });
    await store.insights.load();
    generateInsight.mockRejectedValue(new Error('Nothing was sent'));
    fetchInsights.mockResolvedValue({ data: [], generation: generation({ openai: true }) });

    await store.insights.generate();
    expect(generateInsight).toHaveBeenCalledWith(expect.objectContaining({ auth: 'subscription' }));
    expect(store.insights.selectedProviderAuth).toBe('api_key');
    expect(store.insights.error).toBe('Nothing was sent');
    expect(store.insights.items).toEqual([savedInsight]);
  });
});

describe('the selected provider', () => {
  it('survives the first load when it was picked before the list answered', async () => {
    let answer!: (value: unknown) => void;
    fetchInsights.mockReturnValueOnce(new Promise(resolve => { answer = resolve; }));
    const loading = store.insights.load();
    store.insights.setProvider('anthropic');
    answer({ data: [], generation: generation({ openai: true, anthropic: true }) });
    await loading;
    expect(store.insights.provider).toBe('anthropic');
    expect(store.insights.model).toBe('claude-sonnet-5-6');
  });
});

describe('access status from overlapping reads', () => {
  it('keeps the newer list status when the read after a failure answers late', async () => {
    fetchInsights.mockResolvedValue({ data: [], generation: generation({ openai: true }) });
    await store.insights.load();
    generateInsight.mockRejectedValue(new Error('Nothing was sent'));
    let answerLate!: (value: unknown) => void;
    fetchInsights.mockReturnValueOnce(new Promise(resolve => { answerLate = resolve; }));

    const generating = store.insights.generate();
    await vi.waitFor(() => expect(fetchInsights).toHaveBeenCalledTimes(2));
    await store.insights.load();
    answerLate({ data: [], generation: generation({}) });
    await generating;
    expect(store.insights.selectedProviderAuth).toBe('api_key');
  });

  it('keeps the read after a failure when an earlier list answers late', async () => {
    fetchInsights.mockResolvedValue({ data: [], generation: generation({ openai: true }) });
    await store.insights.load();
    let answerLate!: (value: unknown) => void;
    fetchInsights.mockReturnValueOnce(new Promise(resolve => { answerLate = resolve; }));
    const loading = store.insights.load();

    const current = generation({ openai: true });
    current.providers.openai.auth = 'subscription';
    fetchInsights.mockResolvedValue({ data: [], generation: current });
    generateInsight.mockRejectedValue(new Error('Nothing was sent'));
    await store.insights.generate();
    answerLate({ data: [savedInsight], generation: generation({ openai: true }) });
    await loading;
    expect(store.insights.selectedProviderAuth).toBe('subscription');
    expect(store.insights.items).toEqual([savedInsight]);
    expect(store.insights.loading).toBe(false);
  });
});

describe('insights availability once saved insights are gone', () => {
  it('drops the view after the final saved insight is deleted without a key', async () => {
    fetchInsights.mockResolvedValue({ data: [savedInsight], generation: generation({}) });
    await store.insights.load();
    expect(store.insights.availability).toBe(true);

    deleteInsight.mockResolvedValue({ removed: true });
    fetchInsights.mockResolvedValue({ data: [], generation: generation({}) });
    await store.insights.removeSelected();
    expect(store.insights.items).toEqual([]);
    expect(store.insights.availability).toBe(false);
    expect(fetchInsights).toHaveBeenLastCalledWith({ limit: 1 });
  });

  it('keeps the view after deleting the last row of a slice while others are saved', async () => {
    fetchInsights.mockResolvedValue({ data: [savedInsight], generation: generation({}) });
    await store.insights.load();

    deleteInsight.mockResolvedValue({ removed: true });
    fetchInsights.mockResolvedValue({ data: [{ ...savedInsight, id: 9 }], generation: generation({}) });
    await store.insights.removeSelected();
    expect(store.insights.items).toEqual([]);
    expect(store.insights.availability).toBe(true);
  });

  it('keeps the view when a delete fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchInsights.mockResolvedValue({ data: [savedInsight], generation: generation({}) });
    await store.insights.load();
    fetchInsights.mockClear();

    deleteInsight.mockRejectedValue(new Error('boom'));
    await store.insights.removeSelected();
    expect(fetchInsights).not.toHaveBeenCalled();
    expect(store.insights.items).toEqual([savedInsight]);
    expect(store.insights.availability).toBe(true);
  });

  it('drops the view when a refresh finds the final saved insight removed elsewhere', async () => {
    fetchInsights.mockResolvedValue({ data: [savedInsight], generation: generation({}) });
    await store.insights.loadAvailability();
    await store.insights.load();
    expect(store.insights.availability).toBe(true);

    fetchInsights.mockResolvedValue({ data: [], generation: generation({}) });
    await store.insights.load();
    expect(store.insights.availability).toBe(false);
    expect(fetchInsights).toHaveBeenLastCalledWith({ limit: 1 });
  });

  it('with a key, an empty slice needs no availability read', async () => {
    fetchInsights.mockResolvedValue({ data: [], generation: generation({ openai: true }) });
    await store.insights.load();
    expect(fetchInsights).toHaveBeenCalledTimes(1);
    expect(fetchInsights).not.toHaveBeenCalledWith({ limit: 1 });
    expect(store.insights.availability).toBe(true);
  });

  it('a stale availability read cannot overwrite a newer one', async () => {
    let resolveStale!: (value: unknown) => void;
    fetchInsights.mockImplementationOnce(() => new Promise(resolve => { resolveStale = resolve; }));
    const stale = store.insights.loadAvailability();

    fetchInsights.mockResolvedValueOnce({ data: [], generation: generation({}) });
    await store.insights.loadAvailability();
    expect(store.insights.availability).toBe(false);

    resolveStale({ data: [savedInsight], generation: generation({}) });
    await stale;
    expect(store.insights.availability).toBe(false);
  });

  it('a stale availability read cannot hide rows a later list load found', async () => {
    let resolveStale!: (value: unknown) => void;
    fetchInsights.mockImplementationOnce(() => new Promise(resolve => { resolveStale = resolve; }));
    const stale = store.insights.loadAvailability();

    fetchInsights.mockResolvedValueOnce({ data: [savedInsight], generation: generation({}) });
    await store.insights.load();
    expect(store.insights.availability).toBe(true);

    resolveStale({ data: [], generation: generation({}) });
    await stale;
    expect(store.insights.availability).toBe(true);
  });

  it('a failed recheck keeps the view a saved row already proved', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchInsights.mockResolvedValueOnce({ data: [savedInsight], generation: generation({}) });
    await store.insights.loadAvailability();

    fetchInsights.mockResolvedValueOnce({ data: [], generation: generation({}) });
    fetchInsights.mockRejectedValueOnce(new Error('boom'));
    await store.insights.load();
    expect(fetchInsights).toHaveBeenLastCalledWith({ limit: 1 });
    expect(store.insights.availability).toBe(true);
  });

  it('a stale availability read cannot hide a key a later list load found', async () => {
    let resolveStale!: (value: unknown) => void;
    fetchInsights.mockImplementationOnce(() => new Promise(resolve => { resolveStale = resolve; }));
    const stale = store.insights.loadAvailability();

    fetchInsights.mockResolvedValueOnce({ data: [], generation: generation({ openai: true }) });
    await store.insights.load();
    expect(store.insights.availability).toBe(true);

    resolveStale({ data: [], generation: generation({}) });
    await stale;
    expect(store.insights.availability).toBe(true);
  });

  it('a stale failed availability read is ignored after a later list load', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    let rejectStale!: (err: unknown) => void;
    fetchInsights.mockImplementationOnce(() => new Promise((_, reject) => { rejectStale = reject; }));
    const stale = store.insights.loadAvailability();

    fetchInsights.mockResolvedValueOnce({ data: [], generation: generation({ openai: true }) });
    await store.insights.load();

    rejectStale(new Error('boom'));
    await stale;
    expect(consoleError).not.toHaveBeenCalled();
    expect(store.insights.availability).toBe(true);
  });
});

describe('insights list reads in flight during a delete', () => {
  // WHY: Hold the list response across delete so the test can expose a late response restoring a
  // deleted row.
  function pendingListRead() {
    let resolve!: (value: unknown) => void;
    let reject!: (err: unknown) => void;
    fetchInsights.mockImplementationOnce(() => new Promise((res, rej) => { resolve = res; reject = rej; }));
    const settled = store.insights.load();
    return { resolve: (value: unknown) => resolve(value), reject: (err: unknown) => reject(err), settled };
  }

  it('cannot restore the final insight after it is deleted without a key', async () => {
    fetchInsights.mockResolvedValueOnce({ data: [savedInsight], generation: generation({}) });
    await store.insights.load();
    const stale = pendingListRead();

    deleteInsight.mockResolvedValue({ removed: true });
    fetchInsights.mockResolvedValue({ data: [], generation: generation({}) });
    await store.insights.removeSelected();
    expect(store.insights.availability).toBe(false);

    stale.resolve({ data: [savedInsight], generation: generation({}) });
    await stale.settled;
    expect(store.insights.items).toEqual([]);
    expect(store.insights.selectedId).toBeNull();
    expect(store.insights.availability).toBe(false);
    expect(store.insights.error).toBeNull();
  });

  it('settles loading once the delete has superseded the read in flight', async () => {
    fetchInsights.mockResolvedValueOnce({ data: [savedInsight], generation: generation({}) });
    await store.insights.load();
    const stale = pendingListRead();
    expect(store.insights.loading).toBe(true);

    deleteInsight.mockResolvedValue({ removed: true });
    fetchInsights.mockResolvedValue({ data: [], generation: generation({}) });
    await store.insights.removeSelected();
    expect(store.insights.loading).toBe(false);

    stale.resolve({ data: [savedInsight], generation: generation({}) });
    await stale.settled;
    expect(store.insights.loading).toBe(false);
  });

  it('a read in flight that fails after the delete does not overwrite it', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchInsights.mockResolvedValueOnce({ data: [savedInsight], generation: generation({}) });
    await store.insights.load();
    const stale = pendingListRead();

    deleteInsight.mockResolvedValue({ removed: true });
    fetchInsights.mockResolvedValue({ data: [], generation: generation({}) });
    await store.insights.removeSelected();

    stale.reject(new Error('boom'));
    await stale.settled;
    expect(consoleError).not.toHaveBeenCalled();
    expect(store.insights.error).toBeNull();
    expect(store.insights.items).toEqual([]);
    expect(store.insights.availability).toBe(false);
    expect(store.insights.loading).toBe(false);
  });

  it('a failed delete keeps the read in flight current', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchInsights.mockResolvedValueOnce({ data: [savedInsight], generation: generation({}) });
    await store.insights.load();
    const pending = pendingListRead();

    deleteInsight.mockRejectedValue(new Error('boom'));
    await store.insights.removeSelected();

    const another = { ...savedInsight, id: 9 };
    pending.resolve({ data: [savedInsight, another], generation: generation({}) });
    await pending.settled;
    expect(fetchInsights).toHaveBeenCalledTimes(2);
    expect(store.insights.items).toEqual([savedInsight, another]);
    expect(store.insights.availability).toBe(true);
    expect(store.insights.loading).toBe(false);
  });

  it('a delete during a filter change still lands on the new slice', async () => {
    fetchInsights.mockResolvedValueOnce({ data: [savedInsight], generation: generation({}) });
    await store.insights.load();

    const workflowInsight = { id: 11, kind: 'workflow', title: 'Workflow' } as Insight;
    await store.insights.setKind('workflow');
    const pending = pendingListRead();

    deleteInsight.mockResolvedValue({ removed: true });
    fetchInsights.mockResolvedValue({ data: [workflowInsight], generation: generation({}) });
    await store.insights.removeSelected();

    pending.resolve({ data: [workflowInsight], generation: generation({}) });
    await pending.settled;
    expect(fetchInsights).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'workflow' }));
    expect(store.insights.items).toEqual([workflowInsight]);
    expect(store.insights.selectedId).toBe(11);
    expect(store.insights.availability).toBe(true);
    expect(store.insights.loading).toBe(false);
  });
});
