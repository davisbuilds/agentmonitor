<script lang="ts">
  import { onDestroy, onMount, tick } from 'svelte';
  import {
    fetchBrowsingSession,
    fetchMessages,
    fetchSessionActivity,
    fetchSessionChildren,
    fetchSessionContext,
    fetchSessionFriction,
    fetchSessionGitActivity,
    type BrowsingSession,
    type FrictionSignal,
    type SessionGitActivity,
    type Message,
    type SessionActivity,
    type SessionActivityBucket,
    type SessionContextSeries,
  } from '../../api/client';
  import { timeAgo, agentHexColor, agentDisplayName, formatTimeOfDay } from '../../format';
  import { getMessagePreviewText, sessionTitle } from '../../session-text';
  import { classifyMessageAuthor, type MessageAuthor } from '../../session-roles';
  import { frictionDescription, frictionLabel } from '../../friction-signals';
  import { hasVisibleContent } from '../../transcript-blocks';
  import SessionCoverage from '../shared/SessionCoverage.svelte';
  import { hasSessionCapability, sessionSourceLabel } from '../../session-capabilities';
  import { pins } from '../../stores/pins.svelte';
  import { latestRequest } from '../../stores/latest-request';
  import ActivityMinimap from './ActivityMinimap.svelte';
  import SessionContext from './SessionContext.svelte';
  import MessageBlock from './MessageBlock.svelte';
  import { agentSessionFor, runHolding, transcriptRows } from '../../inter-agent';
  import { Badge, Button, DisclosureGlyph, EmptyState, Select } from '../ui';
  import TraceDrillInLink from '../trace-quality/TraceDrillInLink.svelte';
  import { jumpScrollBehavior } from '../../motion';

  interface Props {
    sessionId: string;
    initialMessageOrdinal?: number | null;
    onclose: () => void;
    /** Opens another session, such as one of this session's subagents. */
    onselectsession?: (sessionId: string) => void;
  }
  let { sessionId, initialMessageOrdinal = null, onclose, onselectsession }: Props = $props();

  let session = $state<BrowsingSession | null>(null);
  let messages = $state<Message[]>([]);
  let children = $state<BrowsingSession[]>([]);
  let frictionSignals = $state<FrictionSignal[]>([]);
  let contextSeries = $state<SessionContextSeries | null>(null);
  let git = $state<SessionGitActivity>({ commits: [], pull_requests: [] });
  let totalMessages = $state(0);
  let loading = $state(true);
  let error = $state<string | null>(null);
  let loadingPrevious = $state(false);
  let loadingMore = $state(false);
  let activity = $state<SessionActivity | null>(null);
  let activityLoading = $state(true);
  let activityError = $state<string | null>(null);
  let activeBucketIndex = $state<number | null>(null);
  let highlightedOrdinal = $state<number | null>(null);
  let transcriptEl = $state<HTMLDivElement | null>(null);
  let pinMutationOrdinal = $state<number | null>(null);
  let sessionPinnedOrdinals = $state<number[]>([]);

  let highlightTimer: ReturnType<typeof setTimeout> | null = null;
  let scrollFrame: number | null = null;

  // WHY: Apply the author filter only to messages already loaded. Paging extends the same window and
  // then reapplies the filter.
  let authorFilter = $state<'all' | MessageAuthor>('all');
  const authorOptions = $derived([
    { value: 'all', label: 'All turns' },
    { value: 'you', label: 'You' },
    { value: 'assistant', label: agentDisplayName(session?.agent ?? 'unknown') },
    { value: 'tool', label: 'Tools' },
    { value: 'instructions', label: 'Instructions' },
    { value: 'agent', label: 'Agents' },
  ]);
  // WHY: Some providers omit thinking text. Filter empty messages so the viewer cannot render a header
  // with no content.
  const visibleMessages = $derived(messages.filter(hasVisibleContent));
  const filteredMessages = $derived(
    authorFilter === 'all'
      ? visibleMessages
      : visibleMessages.filter((message) => classifyMessageAuthor(message) === authorFilter),
  );
  const rows = $derived(transcriptRows(filteredMessages));
  let expandedRuns = $state<Record<number, boolean>>({});
  const agentSession = (handle: string) => (session ? agentSessionFor(handle, session, children) : null);

  const PAGE_SIZE = 50;
  const displayTitle = $derived.by(() => {
    if (session) return sessionTitle(session);
    for (const message of messages) {
      const preview = getMessagePreviewText(message);
      if (preview) return preview;
    }
    return 'Session';
  });
  const showMinimap = $derived.by(() => activityLoading || !!activityError || ((activity?.data.length ?? 0) > 0));
  const loadedStartOrdinal = $derived(messages[0]?.ordinal ?? null);
  const loadedEndOrdinal = $derived(messages[messages.length - 1]?.ordinal ?? null);
  const hasPreviousMessages = $derived(loadedStartOrdinal != null && loadedStartOrdinal > 0);
  const hasNextMessages = $derived(loadedEndOrdinal != null && totalMessages > 0 && loadedEndOrdinal < totalMessages - 1);

  function clearHighlightTimer() {
    if (highlightTimer) {
      clearTimeout(highlightTimer);
      highlightTimer = null;
    }
  }

  function markHighlightedOrdinal(ordinal: number | null) {
    clearHighlightTimer();
    highlightedOrdinal = ordinal;
    if (ordinal == null) return;
    highlightTimer = setTimeout(() => {
      highlightedOrdinal = null;
      highlightTimer = null;
    }, 2200);
  }

  function findBucketIndexForOrdinal(ordinal: number | null): number | null {
    if (ordinal == null || !activity) return null;
    for (const bucket of activity.data) {
      if (bucket.start_ordinal == null || bucket.end_ordinal == null) continue;
      if (ordinal >= bucket.start_ordinal && ordinal <= bucket.end_ordinal) {
        return bucket.bucket_index;
      }
    }
    return null;
  }

  function syncActiveBucketToViewport() {
    if (!transcriptEl || !activity || messages.length === 0) return;

    const blocks = Array.from(transcriptEl.querySelectorAll<HTMLElement>('[data-message-ordinal]'));
    if (blocks.length === 0) return;

    const containerRect = transcriptEl.getBoundingClientRect();
    const anchorTop = containerRect.top + Math.min(96, Math.max(containerRect.height * 0.18, 40));

    let candidate = blocks[0] ?? null;
    for (const block of blocks) {
      if (block.getBoundingClientRect().top <= anchorTop) {
        candidate = block;
      } else {
        break;
      }
    }

    const ordinal = Number.parseInt(candidate?.dataset.messageOrdinal ?? '', 10);
    activeBucketIndex = Number.isNaN(ordinal) ? null : findBucketIndexForOrdinal(ordinal);
  }

  function scheduleActiveBucketSync() {
    if (typeof window === 'undefined') return;
    if (scrollFrame != null) return;
    scrollFrame = window.requestAnimationFrame(() => {
      scrollFrame = null;
      syncActiveBucketToViewport();
    });
  }

  function handleTranscriptScroll() {
    scheduleActiveBucketSync();
  }

  // WHY: A jump replaces the contiguous window. An outstanding page must still match its original edge
  // before it can join that window.
  const windowRequests = latestRequest();

  async function loadWindowAroundOrdinal(targetOrdinal: number): Promise<boolean> {
    const isCurrent = windowRequests.begin();
    const res = await fetchMessages(sessionId, {
      around_ordinal: targetOrdinal,
      limit: PAGE_SIZE,
    });
    if (!isCurrent()) return false;
    messages = res.data;
    totalMessages = res.total;
    await tick();
    scheduleActiveBucketSync();
    return res.data.length > 0;
  }

  async function ensureOrdinalLoaded(targetOrdinal: number) {
    const startOrdinal = messages[0]?.ordinal ?? null;
    const endOrdinal = messages[messages.length - 1]?.ordinal ?? null;
    if (startOrdinal != null && endOrdinal != null && targetOrdinal >= startOrdinal && targetOrdinal <= endOrdinal) {
      return;
    }
    await loadWindowAroundOrdinal(targetOrdinal);
  }

  // WHY: Resolve jumps against visible ordinals so an author filter or omitted message cannot leave the
  // scroll target without a DOM node.
  function findLoadedOrdinal(targetOrdinal: number): number | null {
    let fallback: number | null = null;
    for (const message of filteredMessages) {
      if (message.ordinal >= targetOrdinal) return message.ordinal;
      fallback = message.ordinal;
    }
    return fallback;
  }

  async function jumpToOrdinal(targetOrdinal: number) {
    await ensureOrdinalLoaded(targetOrdinal);
    await tick();

    const resolvedOrdinal = findLoadedOrdinal(targetOrdinal);
    if (resolvedOrdinal == null || !transcriptEl) return;

    const run = runHolding(rows, resolvedOrdinal);
    if (run !== null && !expandedRuns[run]) {
      expandedRuns = { ...expandedRuns, [run]: true };
      await tick();
    }
    const targetEl = Array.from(transcriptEl.querySelectorAll<HTMLElement>(`[data-message-ordinal="${resolvedOrdinal}"]`)).at(-1);
    if (!targetEl) return;

    markHighlightedOrdinal(resolvedOrdinal);
    targetEl.scrollIntoView({ block: 'center', behavior: jumpScrollBehavior() });
    activeBucketIndex = findBucketIndexForOrdinal(resolvedOrdinal);
    scheduleActiveBucketSync();
  }

  async function handleSelectActivityBucket(bucket: SessionActivityBucket) {
    if (bucket.start_ordinal == null) return;

    activeBucketIndex = bucket.bucket_index;
    await jumpToOrdinal(bucket.start_ordinal);
  }

  async function handlePinMessage(message: Message) {
    pinMutationOrdinal = message.ordinal;
    try {
      const pinned = await pins.pin(sessionId, message.id);
      sessionPinnedOrdinals = [...new Set([...sessionPinnedOrdinals, pinned.message_ordinal])].sort((a, b) => a - b);
    } catch (err) {
      console.error('Failed to pin message:', err);
    } finally {
      if (pinMutationOrdinal === message.ordinal) {
        pinMutationOrdinal = null;
      }
    }
  }

  async function handleUnpinMessage(message: Message) {
    pinMutationOrdinal = message.ordinal;
    try {
      await pins.unpin(sessionId, message.id);
      sessionPinnedOrdinals = sessionPinnedOrdinals.filter((ordinal) => ordinal !== message.ordinal);
    } catch (err) {
      console.error('Failed to unpin message:', err);
    } finally {
      if (pinMutationOrdinal === message.ordinal) {
        pinMutationOrdinal = null;
      }
    }
  }

  async function load() {
    loading = true;
    error = null;
    activityLoading = true;
    activityError = null;
    activity = null;
    frictionSignals = [];
    contextSeries = null;
    git = { commits: [], pull_requests: [] };
    activeBucketIndex = null;
    markHighlightedOrdinal(null);
    try {
      const [sess, msgs, kids, activityData, friction, gitActivity, context] = await Promise.all([
        fetchBrowsingSession(sessionId),
        fetchMessages(sessionId, initialMessageOrdinal != null
          ? { around_ordinal: initialMessageOrdinal, limit: PAGE_SIZE }
          : { limit: PAGE_SIZE }),
        fetchSessionChildren(sessionId).catch(() => ({ data: [] })),
        fetchSessionActivity(sessionId).catch((err) => {
          console.error('Failed to load session activity:', err);
          activityError = 'Failed to load activity map.';
          return null;
        }),
        // WHY: Friction and Git activity are supplementary. A failed auxiliary request should still
        // leave the transcript usable.
        fetchSessionFriction(sessionId).catch((err) => {
          console.error('Failed to load session friction:', err);
          return { signals: [] };
        }),
        fetchSessionGitActivity(sessionId).catch((err): SessionGitActivity => {
          console.error('Failed to load session git activity:', err);
          return { commits: [], pull_requests: [] };
        }),
        fetchSessionContext(sessionId).catch((err) => {
          console.error('Failed to load session context:', err);
          return null;
        }),
      ]);
      session = sess;
      messages = msgs.data;
      totalMessages = msgs.total;
      children = kids.data;
      activity = activityData;
      frictionSignals = friction.signals;
      contextSeries = context;
      git = gitActivity;
      try {
        await pins.loadSession(sessionId);
      } catch (err) {
        console.error('Failed to load session pins:', err);
      }
      sessionPinnedOrdinals = [...(pins.sessionPins[sessionId] ?? [])];
    } catch (err) {
      console.error('Failed to load session:', err);
      error = err instanceof Error && err.message.includes('(404)')
        ? `Session not found: ${sessionId}`
        : 'Failed to load session.';
    } finally {
      loading = false;
      activityLoading = false;
      await tick();
      scheduleActiveBucketSync();
      if (!error && initialMessageOrdinal != null) {
        await jumpToOrdinal(initialMessageOrdinal);
      }
    }
  }

  async function loadMore(): Promise<boolean> {
    if (loadingMore || !hasNextMessages) return false;
    loadingMore = true;
    const isCurrent = windowRequests.join();
    try {
      const edge = messages[messages.length - 1]?.ordinal ?? -1;
      const nextOffset = edge + 1;
      const res = await fetchMessages(sessionId, {
        offset: nextOffset,
        limit: PAGE_SIZE,
      });
      if (!isCurrent() || (messages[messages.length - 1]?.ordinal ?? -1) !== edge) return false;
      messages = [...messages, ...res.data];
      totalMessages = res.total;
      await tick();
      scheduleActiveBucketSync();
      return res.data.length > 0;
    } catch (err) {
      console.error('Failed to load more messages:', err);
      return false;
    } finally {
      loadingMore = false;
    }
  }

  async function loadPrevious(): Promise<boolean> {
    if (loadingPrevious || !hasPreviousMessages) return false;
    const startOrdinal = messages[0]?.ordinal ?? 0;
    const offset = Math.max(0, startOrdinal - PAGE_SIZE);
    const limit = startOrdinal - offset;
    const previousScrollHeight = transcriptEl?.scrollHeight ?? 0;
    loadingPrevious = true;
    const isCurrent = windowRequests.join();
    try {
      const res = await fetchMessages(sessionId, {
        offset,
        limit,
      });
      if (!isCurrent() || (messages[0]?.ordinal ?? 0) !== startOrdinal) return false;
      messages = [...res.data, ...messages];
      totalMessages = res.total;
      await tick();
      if (transcriptEl) {
        transcriptEl.scrollTop += transcriptEl.scrollHeight - previousScrollHeight;
      }
      scheduleActiveBucketSync();
      return res.data.length > 0;
    } catch (err) {
      console.error('Failed to load previous messages:', err);
      return false;
    } finally {
      loadingPrevious = false;
    }
  }

  onMount(() => {
    load();
  });

  onDestroy(() => {
    clearHighlightTimer();
    if (scrollFrame != null && typeof window !== 'undefined') {
      window.cancelAnimationFrame(scrollFrame);
    }
  });
</script>

<main class="flex-1 min-h-0 overflow-hidden flex flex-col">
  <div class="border-b border-line px-4 sm:px-6 py-3 flex items-center gap-3 shrink-0">
    <Button variant="ghost" size="sm" onclick={onclose}>← Back</Button>

    {#if session}
      <div class="flex items-center gap-2 min-w-0 flex-1">
        <span
          class="inline-block w-2 h-2 rounded-full shrink-0"
          style="background-color: {agentHexColor(session.agent)}"
        ></span>
        <h2 class="truncate text-body font-medium text-text">
          {displayTitle}
        </h2>
      </div>
      <div class="flex items-center gap-2 text-meta text-text-faint shrink-0">
        <TraceDrillInLink sessionId={sessionId} label="Quality ↗" />
        {#if session.project}
          <Badge tone="neutral">{session.project}</Badge>
        {/if}
        <SessionCoverage
          capabilities={session.capabilities}
          integrationMode={session.integration_mode}
          fidelity={session.fidelity}
          traceCoverage={session.trace_coverage ?? null}
        />
        <span class="tabular font-mono">{session.message_count} messages</span>
        {#if session.started_at}
          <span class="tabular font-mono">{timeAgo(session.started_at)}</span>
        {/if}
      </div>
    {/if}
  </div>

  {#if session}
    <div class="flex flex-wrap items-center gap-2 border-b border-line px-4 sm:px-6 py-2">
      {#if frictionSignals.length > 0}
        <div class="flex flex-wrap items-center gap-1.5 text-meta text-text-muted" role="group" aria-label="Friction">
          <span>Friction:</span>
          {#each frictionSignals as signal (signal.kind)}
            <button
              type="button"
              class="rounded-sm border border-line px-1.5 py-0.5 text-meta text-text-muted transition-colors hover:border-line-strong hover:text-text focus-visible:border-line-strong focus-visible:text-text disabled:cursor-default disabled:hover:border-line disabled:hover:text-text-muted"
              title={frictionDescription(signal)}
              aria-label={`${frictionLabel(signal)}. ${frictionDescription(signal)}`}
              disabled={signal.ordinal === null}
              onclick={() => { if (signal.ordinal !== null) void jumpToOrdinal(signal.ordinal); }}
            >{frictionLabel(signal)}</button>
          {/each}
        </div>
      {/if}
      {#if git.commits.length > 0 || git.pull_requests.length > 0}
        <div class="flex flex-wrap items-center gap-1.5 text-meta text-text-muted" role="group" aria-label="Git activity">
          <span>Git:</span>
          {#if git.commits.length > 0}
            <span
              class="rounded-sm border border-line px-1.5 py-0.5"
              title={git.commits.map(commit => `${commit.sha.slice(0, 7)} ${commit.subject}`).join('\n')}
            >{git.commits.length} commit{git.commits.length === 1 ? '' : 's'}</span>
          {/if}
          {#each git.pull_requests as pr (pr.url)}
            <a
              class="rounded-sm border border-line px-1.5 py-0.5 tabular font-mono transition-colors hover:border-line-strong hover:text-text focus-visible:border-line-strong focus-visible:text-text"
              href={pr.url}
              target="_blank"
              rel="noopener noreferrer"
              title={pr.merged ? 'Merged' : 'Not merged'}
            >{pr.repo}#{pr.number}{pr.merged ? ' · merged' : ''}</a>
          {/each}
        </div>
      {/if}
      <div class="ml-auto flex items-center gap-2">
        {#if authorFilter !== 'all'}
          <span class="tabular font-mono text-meta text-text-faint">
            {filteredMessages.length} of {visibleMessages.length} loaded
          </span>
        {/if}
        <Select
          value={authorFilter}
          options={authorOptions}
          aria-label="Filter transcript by author"
          onchange={(value) => (authorFilter = value as 'all' | MessageAuthor)}
        />
      </div>
    </div>
  {/if}

  {#if session && contextSeries}
    <SessionContext series={contextSeries} signals={frictionSignals} onselect={(ordinal) => void jumpToOrdinal(ordinal)} />
  {/if}

  {#if children.length > 0}
    <div class="border-b border-line px-4 sm:px-6 py-2 flex flex-wrap items-center gap-1.5 text-meta text-text-faint">
      <span class="mr-1">Subagents:</span>
      {#each children as child (child.id)}
        {#if onselectsession}
          <button
            type="button"
            class="max-w-64 truncate rounded-sm border border-line px-1.5 py-0.5 text-meta text-text-muted transition-colors hover:border-line-strong hover:text-text"
            title={sessionTitle(child)}
            onclick={() => onselectsession(child.id)}
          >{sessionTitle(child)}</button>
        {:else}
          <Badge tone="neutral" class="max-w-64 truncate">{sessionTitle(child)}</Badge>
        {/if}
      {/each}
    </div>
  {/if}

  <div class="min-h-0 flex-1 overflow-hidden px-4 sm:px-6 py-4">
    <div class="flex h-full min-h-0 flex-col gap-4 lg:flex-row">
      <div
        bind:this={transcriptEl}
        class="min-h-0 flex-1 overflow-y-auto"
        onscroll={handleTranscriptScroll}
      >
        <div class="space-y-4">
          {#if loading}
            <div class="text-center py-16 text-meta text-text-muted">Loading messages…</div>
          {:else if error}
            <EmptyState title={error}>
              {#snippet action()}
                <Button variant="neutral" size="sm" onclick={() => load()}>Retry</Button>
              {/snippet}
            </EmptyState>
          {:else if messages.length === 0}
            {#if session && !hasSessionCapability(session.capabilities, 'history')}
              <EmptyState
                title="No transcript for this session."
                description="Its source ({sessionSourceLabel(session.integration_mode)}) records activity but not the conversation, so there is nothing to read or search here."
              />
            {:else}
              <EmptyState title="No messages in this session." />
            {/if}
          {:else}
            {#if hasPreviousMessages}
              <div class="text-center py-3">
                <Button
                  variant="ghost"
                  size="sm"
                  onclick={() => loadPrevious()}
                  disabled={loadingPrevious}
                >
                  {loadingPrevious ? 'Loading…' : `Load previous (${loadedStartOrdinal}/${totalMessages})`}
                </Button>
              </div>
            {/if}

            {#if filteredMessages.length === 0}
              <div class="py-8 text-center text-meta text-text-muted">
                {#if authorFilter === 'all'}
                  Nothing to show in the loaded window — load more to keep looking.
                {:else}
                  No {authorFilter === 'you' ? 'You' : authorFilter === 'tool' ? 'Tool' : authorFilter === 'agent' ? 'inter-agent' : agentDisplayName(session?.agent ?? 'unknown')}
                  turns in the loaded window — load more to keep looking.
                {/if}
              </div>
            {/if}

            {#snippet messageBlock(message: Message)}
              <MessageBlock
                message={message}
                agent={session?.agent ?? 'unknown'}
                highlighted={highlightedOrdinal === message.ordinal}
                pinned={sessionPinnedOrdinals.includes(message.ordinal)}
                pinning={pinMutationOrdinal === message.ordinal}
                onpin={() => handlePinMessage(message)}
                onunpin={() => handleUnpinMessage(message)}
                selfHandle={session?.agent_handle ?? null}
                {agentSession}
                {onselectsession}
              />
            {/snippet}
            {#each rows as row (row.kind === 'message' ? row.message.id : `run-${row.messages[0].id}`)}
              {#if row.kind === 'message'}
                {@render messageBlock(row.message)}
              {:else}
                {@const runId = row.messages[0].id}
                <div class="rounded-r-sm border-l-2 border-line-strong px-3 py-2" data-message-ordinal={row.messages[0].ordinal}>
                  <button
                    type="button"
                    class="flex w-full flex-wrap items-center gap-x-2 text-left text-meta text-text-muted transition-colors hover:text-text"
                    aria-expanded={expandedRuns[runId] ?? false}
                    onclick={() => (expandedRuns = { ...expandedRuns, [runId]: !expandedRuns[runId] })}
                  >
                    <DisclosureGlyph open={expandedRuns[runId] ?? false} />
                    <span>
                      {row.messages.length} encrypted {row.messages.length === 1 ? 'message' : 'messages'}
                      from <span class="font-mono">{row.agents.join(', ')}</span>
                    </span>
                    {#if row.from}
                      <span class="tabular font-mono text-text-faint">
                        {formatTimeOfDay(row.from)}{row.to && row.to !== row.from ? `–${formatTimeOfDay(row.to)}` : ''}
                      </span>
                    {/if}
                  </button>
                  {#if expandedRuns[runId]}
                    <div class="mt-2 space-y-2">
                      {#each row.messages as message (message.id)}
                        {@render messageBlock(message)}
                      {/each}
                    </div>
                  {/if}
                </div>
              {/if}
            {/each}

            {#if hasNextMessages}
              <div class="text-center py-3">
                <Button
                  variant="ghost"
                  size="sm"
                  onclick={() => loadMore()}
                  disabled={loadingMore}
                >
                  {loadingMore ? 'Loading…' : `Load more (${(loadedEndOrdinal ?? -1) + 1}/${totalMessages})`}
                </Button>
              </div>
            {/if}
          {/if}
        </div>
      </div>

      {#if showMinimap}
        <div class="shrink-0 lg:w-24 xl:w-28">
          <ActivityMinimap
            {activity}
            loading={activityLoading}
            error={activityError}
            {activeBucketIndex}
            onselect={handleSelectActivityBucket}
          />
        </div>
      {/if}
    </div>
  </div>
</main>
