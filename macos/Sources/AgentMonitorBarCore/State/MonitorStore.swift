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
            let fetchedSessions = try await api.fetchMonitorSessions(excludeEnded: true)
            sessions = fetchedSessions.sessions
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
            applyLiveEvent(liveEvent)
            lastUpdatedAt = now()
        case .sessionUpdate(let update):
            await applySessionUpdate(update)
        case .unknown:
            break
        }
    }

    private func applyLiveEvent(_ event: MonitorEvent) {
        let nextStatus: SessionStatus
        if event.eventType == "turn_end" {
            nextStatus = event.source == "import" ? .active : .idle
        } else if event.eventType == "session_end" {
            nextStatus = event.source == "import" ? .active : .ended
        } else {
            nextStatus = .active
        }

        if let index = sessions.firstIndex(where: { $0.id == event.sessionId }) {
            var existing = sessions[index]
            existing.lastEventAt = event.createdAt
            existing.status = nextStatus
            existing.eventCount = (existing.eventCount ?? 0) + 1
            existing.tokensIn = (existing.tokensIn ?? 0) + event.tokensIn
            existing.tokensOut = (existing.tokensOut ?? 0) + event.tokensOut
            existing.totalCostUsd = (existing.totalCostUsd ?? 0) + (event.costUsd ?? 0)
            sessions[index] = existing
        } else {
            let placeholder = MonitorSession(
                id: event.sessionId,
                agentId: event.agentType,
                agentType: event.agentType,
                project: event.project,
                branch: event.branch,
                status: nextStatus,
                startedAt: event.createdAt,
                lastEventAt: event.createdAt,
                eventCount: 1,
                tokensIn: event.tokensIn,
                tokensOut: event.tokensOut,
                totalCostUsd: event.costUsd ?? 0
            )
            sessions.insert(placeholder, at: 0)
        }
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
            if let fetched = try? await api.fetchMonitorSessions(excludeEnded: true) {
                sessions = fetched.sessions
            }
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
