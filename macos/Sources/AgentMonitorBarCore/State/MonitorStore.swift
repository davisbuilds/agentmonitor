import Foundation
import Observation

@Observable
@MainActor
public final class MonitorStore {
    public private(set) var connectionState: ConnectionState = .disconnected
    public private(set) var health: HealthResponse?
    public private(set) var quotas: [ProviderQuotaSnapshot] = []
    public private(set) var sessions: [MonitorSession] = []
    public private(set) var usage: UsageSnapshot = UsageSnapshot()
    public private(set) var notices: [MenuBarNotice] = []
    public private(set) var lastUpdatedAt: Date?
    public private(set) var lastError: String?
    public private(set) var isRefreshing: Bool = false
    public var showActiveIndicator: Bool = true

    private let api: any AgentMonitorAPI
    private let sse: any SSEStreamClient
    private let refreshThrottleSeconds: TimeInterval
    private let now: @Sendable () -> Date
    private let calendar: Calendar

    private var sseTask: Task<Void, Never>?
    private var lastFullRefreshAt: Date?
    private var lastBuild: ServerBuildStatus?
    private var lastUnpricedModels: [UnpricedModelUsage] = []
    private var lastHarnessDrift: HarnessDriftSummary?

    private var isFetchingSessions = false
    private var pendingEventsDuringSessionFetch: [MonitorEvent] = []
    private var sessionSnapshotWatermarks: [String: Date] = [:]
    private var appliedEventIds: Set<Int> = []
    private var appliedEventOrder: [Int] = []
    private let maxTrackedEventIds = 2_000

    public var displaySessions: [SessionDisplayRow] {
        SessionPresentation.buildRows(from: sessions)
    }

    public var activeSessionCount: Int {
        displaySessions.filter { $0.status == .active }.count
    }

    public var attention: MenuBarAttentionLevel {
        MenuBarAttention.evaluate(
            connectionState: connectionState,
            quotas: quotas,
            notices: notices,
            activeSessionCount: activeSessionCount,
            showActiveIndicator: showActiveIndicator
        )
    }

    public init(
        api: any AgentMonitorAPI,
        sse: any SSEStreamClient,
        refreshThrottleSeconds: TimeInterval = ServerDefaults.defaultRefreshThrottleSeconds,
        now: @escaping @Sendable () -> Date = Date.init,
        calendar: Calendar = .current
    ) {
        self.api = api
        self.sse = sse
        self.refreshThrottleSeconds = refreshThrottleSeconds
        self.now = now
        self.calendar = calendar
    }

    public func start() {
        guard sseTask == nil else { return }
        let stream = sse.connect()
        sseTask = Task { [weak self] in
            for await event in stream {
                guard let self, !Task.isCancelled else { break }
                await self.applySSEEvent(event)
            }
        }
        Task { [weak self] in
            await self?.refreshNow()
        }
    }

    public func stop() async {
        sseTask?.cancel()
        sseTask = nil
        await sse.disconnect()
        connectionState = .disconnected
    }

    public func popoverDidOpen() async {
        if let lastFullRefreshAt, now().timeIntervalSince(lastFullRefreshAt) < refreshThrottleSeconds {
            return
        }
        await refreshNow()
    }

    public func refreshNow() async {
        isRefreshing = true
        defer { isRefreshing = false }

        let currentTime = now()
        var firstError: Error?

        do {
            let fetchedHealth = try await api.fetchHealth()
            health = fetchedHealth
            lastBuild = fetchedHealth.build
            lastUnpricedModels = fetchedHealth.pricing?.unpricedModels ?? []
            lastHarnessDrift = fetchedHealth.harnessDrift
            recomputeNotices()
        } catch {
            firstError = firstError ?? error
        }

        do {
            quotas = try await api.fetchProviderQuotas()
        } catch {
            firstError = firstError ?? error
        }

        do {
            try await reloadSessionsFromServer()
        } catch {
            firstError = firstError ?? error
        }

        let ranges = UsageWindowRange.allRanges(now: currentTime, calendar: calendar)
        var nextUsage = usage
        for kind in UsageWindowKind.allCases {
            guard let range = ranges[kind] else { continue }
            do {
                let summary = try await api.fetchUsageSummary(range: range)
                let totals = UsageWindowTotals(kind: kind, range: range, summary: summary)
                switch kind {
                case .today: nextUsage.today = totals
                case .sevenDays: nextUsage.sevenDays = totals
                case .thirtyDays: nextUsage.thirtyDays = totals
                }
            } catch {
                firstError = firstError ?? error
            }
        }
        usage = nextUsage

        if let firstError {
            lastError = String(describing: firstError)
        } else {
            lastError = nil
            lastUpdatedAt = currentTime
            lastFullRefreshAt = currentTime
        }
    }

    public func handleWake() async {
        await stop()
        start()
    }

    public func applySSEEvent(_ event: SSEStreamEvent) async {
        switch event {
        case .stateChanged(let state):
            let previous = connectionState
            connectionState = state
            if state == .connected && previous != .connected && lastFullRefreshAt != nil {
                await refreshNow()
            }
        case .message(let message):
            await applySSEMessage(message)
        }
    }

    private func reloadSessionsFromServer() async throws {
        isFetchingSessions = true
        let fetched: MonitorSessionsResponse
        do {
            fetched = try await api.fetchMonitorSessions(excludeEnded: true)
        } catch {
            isFetchingSessions = false
            pendingEventsDuringSessionFetch.removeAll()
            throw error
        }

        sessions = fetched.sessions
        var watermarks: [String: Date] = [:]
        for session in fetched.sessions {
            if let parsed = TimestampParser.parse(session.lastEventAt) {
                watermarks[session.id] = parsed
            }
        }
        sessionSnapshotWatermarks = watermarks
        isFetchingSessions = false

        let buffered = pendingEventsDuringSessionFetch
        pendingEventsDuringSessionFetch.removeAll()
        var needsReconcileReload = false
        for event in buffered {
            if reconcileLiveEvent(event) {
                needsReconcileReload = true
            }
        }
        if needsReconcileReload {
            try? await reloadSessionsFromServer()
        }
    }

    private func applySSEMessage(_ message: SSEMessage) async {
        switch message {
        case .stats(let snapshot):
            let resolved = snapshot.resolvedQuotas
            if !resolved.isEmpty {
                quotas = resolved
            }
            if let build = snapshot.serverBuild {
                lastBuild = build
            }
            if let unpriced = snapshot.unpricedModels {
                lastUnpricedModels = unpriced
            }
            if let drift = snapshot.harnessDrift {
                lastHarnessDrift = drift
            }
            recomputeNotices()
            lastUpdatedAt = now()
        case .event(let liveEvent):
            if isFetchingSessions {
                pendingEventsDuringSessionFetch.append(liveEvent)
                return
            }
            if reconcileLiveEvent(liveEvent) {
                try? await reloadSessionsFromServer()
            }
            lastUpdatedAt = now()
        case .sessionUpdate(let update):
            await applySessionUpdate(update)
        case .unknown:
            break
        }
    }

    // WHY: Reconcile live SSE events against each session's snapshot watermark so buffered
    // reconnect events already present in SQLite are never double-counted or allowed to overwrite
    // a newer snapshot status. Returns true when an authoritative session reload is needed.
    private func reconcileLiveEvent(_ event: MonitorEvent) -> Bool {
        guard recordEventIdIfNew(event.id) else { return false }

        let nextStatus: SessionStatus
        if event.eventType == "turn_end" {
            nextStatus = event.source == "import" ? .active : .idle
        } else if event.eventType == "session_end" {
            nextStatus = event.source == "import" ? .active : .ended
        } else {
            nextStatus = .active
        }

        guard let index = sessions.firstIndex(where: { $0.id == event.sessionId }) else {
            return nextStatus != .ended
        }

        var existing = sessions[index]
        let existingDate = TimestampParser.parse(existing.lastEventAt)
        let watermarkDate = sessionSnapshotWatermarks[event.sessionId]
        let floorDate = [existingDate, watermarkDate].compactMap { $0 }.max()

        guard let eventDate = TimestampParser.parse(event.createdAt), let floorDate else {
            return true
        }

        if eventDate < floorDate {
            return false
        }
        if eventDate == floorDate {
            return true
        }

        // WHY: Imported transcript usage supersedes overlapping OTEL usage in `/api/v2/monitor/sessions`
        // (`excludeOverlappingOtelUsageCondition`), so reload authoritative totals on usage-bearing OTEL events.
        let carriesUsage = event.tokensIn > 0
            || event.tokensOut > 0
            || (event.cacheReadTokens ?? 0) > 0
            || (event.cacheWriteTokens ?? 0) > 0
            || (event.costUsd ?? 0) > 0
        if event.source == "otel" && carriesUsage {
            return true
        }

        existing.lastEventAt = event.createdAt
        existing.status = nextStatus
        existing.eventCount = (existing.eventCount ?? 0) + 1
        existing.tokensIn = (existing.tokensIn ?? 0) + event.tokensIn
        existing.tokensOut = (existing.tokensOut ?? 0) + event.tokensOut
        existing.totalCostUsd = (existing.totalCostUsd ?? 0) + (event.costUsd ?? 0)
        sessions[index] = existing
        return false
    }

    private func recordEventIdIfNew(_ id: Int) -> Bool {
        guard appliedEventIds.insert(id).inserted else { return false }
        appliedEventOrder.append(id)
        if appliedEventOrder.count > maxTrackedEventIds {
            let overflow = appliedEventOrder.count - maxTrackedEventIds
            for removed in appliedEventOrder.prefix(overflow) {
                appliedEventIds.remove(removed)
            }
            appliedEventOrder.removeFirst(overflow)
        }
        return true
    }

    private func applySessionUpdate(_ update: SessionUpdateEvent) async {
        if update.type == "idle_check" {
            let transitionMap = Dictionary(
                uniqueKeysWithValues: (update.transitions ?? []).map { ($0.sessionId, $0.status) }
            )
            let timeoutSeconds = (update.timeoutMinutes ?? 5) * 60
            let currentTime = now()

            sessions = sessions.compactMap { session -> MonitorSession? in
                if transitionMap[session.id] == .ended {
                    return nil
                }
                guard session.status == .active else {
                    return session
                }
                let quietPast: Bool
                if let lastDate = TimestampParser.parse(session.lastEventAt) {
                    quietPast = currentTime.timeIntervalSince(lastDate) > timeoutSeconds
                } else {
                    quietPast = false
                }
                if transitionMap[session.id] == .idle || quietPast {
                    var updated = session
                    updated.status = .idle
                    return updated
                }
                return session
            }
        } else if ["auto_import", "resync", "hook_spool", "session_parsed"].contains(update.type) {
            try? await reloadSessionsFromServer()
        }
    }

    private func recomputeNotices() {
        notices = MenuBarAttention.notices(
            build: lastBuild,
            unpricedModels: lastUnpricedModels,
            harnessDrift: lastHarnessDrift
        )
    }
}
