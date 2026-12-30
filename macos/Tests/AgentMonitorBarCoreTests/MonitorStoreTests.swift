import AgentMonitorBarCore
import Foundation
import Testing

private actor MockAPI: AgentMonitorAPI {
    var healthResult: Result<HealthResponse, Error>
    var quotasResult: Result<[ProviderQuotaSnapshot], Error>
    var sessionsResult: Result<MonitorSessionsResponse, Error>
    var usageByRange: [DateRange: UsageSummaryResponse]
    var failUsage: Error?

    private(set) var healthCallCount = 0
    private(set) var sessionsCallCount = 0
    private(set) var usageCallCount = 0

    init(
        health: HealthResponse = HealthResponse(status: "ok", uptime: 120, dbSizeBytes: 4096, sseClients: 1),
        quotas: [ProviderQuotaSnapshot] = [],
        sessions: [MonitorSession] = [],
        usageByRange: [DateRange: UsageSummaryResponse] = [:]
    ) {
        self.healthResult = .success(health)
        self.quotasResult = .success(quotas)
        self.sessionsResult = .success(MonitorSessionsResponse(sessions: sessions, total: sessions.count))
        self.usageByRange = usageByRange
    }

    func setHealthResult(_ result: Result<HealthResponse, Error>) { healthResult = result }
    func setQuotasResult(_ result: Result<[ProviderQuotaSnapshot], Error>) { quotasResult = result }
    func setSessions(_ sessions: [MonitorSession]) {
        sessionsResult = .success(MonitorSessionsResponse(sessions: sessions, total: sessions.count))
    }

    func fetchHealth() async throws -> HealthResponse {
        healthCallCount += 1
        return try healthResult.get()
    }

    func fetchProviderQuotas() async throws -> [ProviderQuotaSnapshot] {
        try quotasResult.get()
    }

    func fetchMonitorSessions(excludeEnded: Bool) async throws -> MonitorSessionsResponse {
        sessionsCallCount += 1
        return try sessionsResult.get()
    }

    func fetchUsageSummary(range: DateRange) async throws -> UsageSummaryResponse {
        usageCallCount += 1
        if let failUsage { throw failUsage }
        return usageByRange[range] ?? UsageSummaryResponse(
            totalCostUsd: 0,
            totalInputTokens: 0,
            totalOutputTokens: 0,
            totalCacheReadTokens: 0,
            totalCacheWriteTokens: 0
        )
    }
}

private final class MockSSEClient: SSEStreamClient, @unchecked Sendable {
    private var continuation: AsyncStream<SSEStreamEvent>.Continuation?
    private(set) var disconnectCount = 0

    func connect() -> AsyncStream<SSEStreamEvent> {
        AsyncStream { continuation in
            self.continuation = continuation
        }
    }

    func send(_ event: SSEStreamEvent) {
        continuation?.yield(event)
    }

    func disconnect() async {
        disconnectCount += 1
        continuation?.finish()
    }
}

private final class MutableClock: @unchecked Sendable {
    var current: Date
    init(_ initial: Date) { self.current = initial }
    func advance(by seconds: TimeInterval) { current = current.addingTimeInterval(seconds) }
}

@Suite("MonitorStore")
@MainActor
struct MonitorStoreTests {
    @Test("refreshNow loads health, quotas, sessions, notices, and Today/7d/30d usage windows")
    func loadsFullSnapshot() async throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try #require(TimeZone(identifier: "America/New_York"))
        let now = try #require(calendar.date(from: DateComponents(year: 2026, month: 12, day: 28, hour: 16, minute: 20)))
        let ranges = UsageWindowRange.allRanges(now: now, calendar: calendar)

        let todayRange = try #require(ranges[.today])
        let sevenDayRange = try #require(ranges[.sevenDays])
        let thirtyDayRange = try #require(ranges[.thirtyDays])

        let api = MockAPI(
            health: HealthResponse(
                status: "ok",
                uptime: 500,
                dbSizeBytes: 8192,
                sseClients: 1,
                build: ServerBuildStatus(tracked: true, stale: true)
            ),
            quotas: [
                ProviderQuotaSnapshot(
                    provider: .claude,
                    agentType: "claude_code",
                    status: .available,
                    primary: QuotaWindow(usedPercent: 25, remainingPercent: 75, windowMinutes: 300)
                )
            ],
            sessions: [
                MonitorSession(
                    id: "s1",
                    agentId: "claude-1",
                    agentType: "claude_code",
                    project: "agentmonitor",
                    status: .active,
                    startedAt: "2026-12-28T15:00:00Z",
                    lastEventAt: "2026-12-28T16:19:00Z",
                    title: "Implement Phase 1"
                )
            ],
            usageByRange: [
                todayRange: UsageSummaryResponse(totalCostUsd: 4.50, totalInputTokens: 1000, totalOutputTokens: 500, totalCacheReadTokens: 8000, totalCacheWriteTokens: 500, totalSessions: 2),
                sevenDayRange: UsageSummaryResponse(totalCostUsd: 31.20, totalInputTokens: 10000, totalOutputTokens: 5000, totalCacheReadTokens: 80000, totalCacheWriteTokens: 5000, totalSessions: 14),
                thirtyDayRange: UsageSummaryResponse(totalCostUsd: 128.90, totalInputTokens: 50000, totalOutputTokens: 20000, totalCacheReadTokens: 400000, totalCacheWriteTokens: 30000, totalSessions: 55),
            ]
        )
        let sse = MockSSEClient()
        let clock = MutableClock(now)
        let store = MonitorStore(api: api, sse: sse, refreshThrottleSeconds: 60, now: { clock.current }, calendar: calendar)

        await store.refreshNow()

        #expect(store.health?.status == "ok")
        #expect(store.quotas.count == 1)
        #expect(store.activeSessionCount == 1)
        #expect(store.displaySessions.first?.title == "Implement Phase 1")
        #expect(store.usage.today?.costUsd == 4.50)
        #expect(store.usage.today?.totalTokens == 10_000)
        #expect(store.usage.sevenDays?.costUsd == 31.20)
        #expect(store.usage.thirtyDays?.totalTokens == 500_000)
        #expect(store.notices.map(\.kind) == [.staleBuild])
        #expect(store.lastUpdatedAt == now)
        #expect(store.lastError == nil)
    }

    @Test("popoverDidOpen throttles reloads within TTL and refreshes after TTL expires")
    func throttlesPopoverRefresh() async throws {
        let now = try #require(TimestampParser.parse("2026-12-28T16:00:00Z"))
        let clock = MutableClock(now)
        let api = MockAPI()
        let store = MonitorStore(api: api, sse: MockSSEClient(), refreshThrottleSeconds: 60, now: { clock.current })

        await store.popoverDidOpen()
        #expect(await api.sessionsCallCount == 1)
        #expect(await api.usageCallCount == 3)

        clock.advance(by: 30)
        await store.popoverDidOpen()
        #expect(await api.sessionsCallCount == 1)
        #expect(await api.usageCallCount == 3)

        clock.advance(by: 35)
        await store.popoverDidOpen()
        #expect(await api.sessionsCallCount == 2)
        #expect(await api.usageCallCount == 6)
    }

    @Test("SSE stats, session_update, and event messages update store live without losing data on errors")
    func appliesLiveSSEMessages() async throws {
        let now = try #require(TimestampParser.parse("2026-12-28T16:10:00Z"))
        let session = MonitorSession(
            id: "s1",
            agentId: "claude-1",
            agentType: "claude_code",
            status: .active,
            startedAt: "2026-12-28T15:00:00Z",
            lastEventAt: "2026-12-28T16:05:00Z",
            eventCount: 2,
            tokensIn: 100,
            tokensOut: 50,
            totalCostUsd: 0.10
        )
        let api = MockAPI(sessions: [session])
        let store = MonitorStore(api: api, sse: MockSSEClient(), now: { now })
        await store.refreshNow()

        await store.applySSEEvent(.stateChanged(.connected))
        #expect(store.connectionState == .connected)

        let tightCodex = ProviderQuotaSnapshot(
            provider: .codex,
            agentType: "codex",
            status: .available,
            primary: QuotaWindow(usedPercent: 92, remainingPercent: 8, windowMinutes: 300)
        )
        let tightClaude = ProviderQuotaSnapshot(
            provider: .claude,
            agentType: "claude_code",
            status: .available,
            primary: QuotaWindow(usedPercent: 88, remainingPercent: 12, windowMinutes: 300)
        )
        await store.applySSEEvent(.message(.stats(StatsBroadcastSnapshot(
            quotaMonitor: [tightCodex, tightClaude],
            serverBuild: ServerBuildStatus(tracked: true, stale: false),
            unpricedModels: [UnpricedModelUsage(model: "gpt-9", usageEvents: 1, lastSeen: "2026-12-28T16:10:00Z")]
        ))))
        #expect(store.quotas == [tightCodex, tightClaude])
        #expect(store.notices.map(\.kind) == [.unpricedModels])
        #expect(store.attention == .danger)

        await store.applySSEEvent(.message(.event(MonitorEvent(
            id: 99,
            sessionId: "s1",
            agentType: "claude_code",
            eventType: "tool_use",
            status: "ok",
            tokensIn: 250,
            tokensOut: 75,
            costUsd: 0.25,
            createdAt: "2026-12-28T16:10:00Z"
        ))))
        #expect(store.sessions.first?.eventCount == 3)
        #expect(store.sessions.first?.tokensIn == 350)
        #expect(store.sessions.first?.tokensOut == 125)
        #expect(abs((store.sessions.first?.totalCostUsd ?? 0) - 0.35) < 0.0001)

        await store.applySSEEvent(.message(.sessionUpdate(SessionUpdateEvent(
            type: "idle_check",
            timeoutMinutes: 5,
            transitions: [SessionStatusTransition(sessionId: "s1", status: .idle)]
        ))))
        #expect(store.sessions.first?.status == .idle)
        #expect(store.activeSessionCount == 0)

        await api.setHealthResult(.failure(APIClientError.httpStatus(500)))
        await api.setQuotasResult(.failure(APIClientError.httpStatus(500)))
        await store.refreshNow()
        #expect(store.lastError != nil)
        #expect(store.quotas == [tightCodex, tightClaude])
    }

    @Test("Reconnect reconciles buffered events against snapshot watermark without double-counting or stale status overwrites")
    func reconcilesBufferedReconnectEvents() async throws {
        let now = try #require(TimestampParser.parse("2026-12-28T16:10:00Z"))
        let initialSession = MonitorSession(
            id: "s1",
            agentId: "claude-1",
            agentType: "claude_code",
            status: .active,
            startedAt: "2026-12-28T15:00:00Z",
            lastEventAt: "2026-12-28T16:05:00Z",
            eventCount: 2,
            tokensIn: 100,
            tokensOut: 50,
            totalCostUsd: 0.10
        )
        let api = MockAPI(sessions: [initialSession])
        let store = MonitorStore(api: api, sse: MockSSEClient(), now: { now })
        await store.refreshNow()
        await store.applySSEEvent(.stateChanged(.connected))

        await store.applySSEEvent(.stateChanged(.reconnecting))

        let postReconnectSession = MonitorSession(
            id: "s1",
            agentId: "claude-1",
            agentType: "claude_code",
            status: .active,
            startedAt: "2026-12-28T15:00:00Z",
            lastEventAt: "2026-12-28T16:10:00Z",
            eventCount: 3,
            tokensIn: 350,
            tokensOut: 125,
            totalCostUsd: 0.35
        )
        await api.setSessions([postReconnectSession])
        await store.applySSEEvent(.stateChanged(.connected))

        await store.applySSEEvent(.message(.event(MonitorEvent(
            id: 100,
            sessionId: "s1",
            agentType: "claude_code",
            eventType: "tool_use",
            status: "ok",
            tokensIn: 250,
            tokensOut: 75,
            costUsd: 0.25,
            createdAt: "2026-12-28T16:10:00Z"
        ))))
        #expect(store.sessions.first?.eventCount == 3)
        #expect(store.sessions.first?.tokensIn == 350)
        #expect(store.sessions.first?.tokensOut == 125)
        #expect(abs((store.sessions.first?.totalCostUsd ?? 0) - 0.35) < 0.0001)

        await store.applySSEEvent(.message(.event(MonitorEvent(
            id: 98,
            sessionId: "s1",
            agentType: "claude_code",
            eventType: "turn_end",
            status: "ok",
            createdAt: "2026-12-28T16:09:00Z"
        ))))
        #expect(store.sessions.first?.status == .active)
        #expect(store.sessions.first?.eventCount == 3)

        let sameSecondNewSession = MonitorSession(
            id: "s1",
            agentId: "claude-1",
            agentType: "claude_code",
            status: .active,
            startedAt: "2026-12-28T15:00:00Z",
            lastEventAt: "2026-12-28T16:10:00Z",
            eventCount: 4,
            tokensIn: 500,
            tokensOut: 175,
            totalCostUsd: 0.60
        )
        await api.setSessions([sameSecondNewSession])
        await store.applySSEEvent(.message(.event(MonitorEvent(
            id: 102,
            sessionId: "s1",
            agentType: "claude_code",
            eventType: "tool_use",
            status: "ok",
            tokensIn: 150,
            tokensOut: 50,
            costUsd: 0.25,
            createdAt: "2026-12-28T16:10:00Z"
        ))))
        #expect(store.sessions.first?.eventCount == 4)
        #expect(store.sessions.first?.tokensIn == 500)
        #expect(abs((store.sessions.first?.totalCostUsd ?? 0) - 0.60) < 0.0001)

        let newerEvent = MonitorEvent(
            id: 103,
            sessionId: "s1",
            agentType: "claude_code",
            eventType: "tool_use",
            status: "ok",
            tokensIn: 100,
            tokensOut: 25,
            costUsd: 0.15,
            createdAt: "2026-12-28T16:11:00Z"
        )
        await store.applySSEEvent(.message(.event(newerEvent)))
        await store.applySSEEvent(.message(.event(newerEvent)))
        #expect(store.sessions.first?.eventCount == 5)
        #expect(store.sessions.first?.tokensIn == 600)
        #expect(abs((store.sessions.first?.totalCostUsd ?? 0) - 0.75) < 0.0001)
    }

    @Test("Usage-bearing OTEL events reload authoritative session totals instead of inflating overlapping import usage")
    func reloadsAuthoritativeSessionOnOtelUsageEvent() async throws {
        let now = try #require(TimestampParser.parse("2026-12-28T16:15:00Z"))
        let importedSession = MonitorSession(
            id: "codex-1",
            agentId: "codex",
            agentType: "codex",
            status: .active,
            startedAt: "2026-12-28T16:00:00Z",
            lastEventAt: "2026-12-28T16:10:00Z",
            eventCount: 5,
            tokensIn: 1000,
            tokensOut: 250,
            totalCostUsd: 0.40
        )
        let api = MockAPI(sessions: [importedSession])
        let store = MonitorStore(api: api, sse: MockSSEClient(), now: { now })
        await store.refreshNow()

        let sessionsBefore = await api.sessionsCallCount
        await store.applySSEEvent(.message(.event(MonitorEvent(
            id: 201,
            sessionId: "codex-1",
            agentType: "codex",
            eventType: "llm_response",
            status: "ok",
            tokensIn: 900,
            tokensOut: 200,
            costUsd: 0.35,
            createdAt: "2026-12-28T16:12:00Z",
            clientTimestamp: "2026-12-28T16:08:00Z",
            source: "otel"
        ))))

        #expect(await api.sessionsCallCount == sessionsBefore + 1)
        #expect(store.sessions.first?.tokensIn == 1000)
        #expect(store.sessions.first?.tokensOut == 250)
        #expect(abs((store.sessions.first?.totalCostUsd ?? 0) - 0.40) < 0.0001)
    }
}
