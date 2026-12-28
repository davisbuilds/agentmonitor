import Foundation

public struct StatsBroadcastSnapshot: Codable, Equatable, Sendable {
    public let totalEvents: Int
    public let activeSessions: Int
    public let liveSessions: Int?
    public let totalSessions: Int
    public let activeAgents: Int?
    public let totalTokensIn: Int
    public let totalTokensOut: Int
    public let totalCacheReadTokens: Int?
    public let totalCacheWriteTokens: Int?
    public let totalCostUsd: Double
    public let quotaMonitor: [ProviderQuotaSnapshot]?
    public let usageMonitor: [ProviderQuotaSnapshot]?
    public let serverBuild: ServerBuildStatus?
    public let unpricedModels: [UnpricedModelUsage]?
    public let harnessDrift: HarnessDriftSummary?

    public var resolvedQuotas: [ProviderQuotaSnapshot] {
        quotaMonitor ?? usageMonitor ?? []
    }

    public init(
        totalEvents: Int = 0,
        activeSessions: Int = 0,
        liveSessions: Int? = nil,
        totalSessions: Int = 0,
        activeAgents: Int? = nil,
        totalTokensIn: Int = 0,
        totalTokensOut: Int = 0,
        totalCacheReadTokens: Int? = nil,
        totalCacheWriteTokens: Int? = nil,
        totalCostUsd: Double = 0,
        quotaMonitor: [ProviderQuotaSnapshot]? = nil,
        usageMonitor: [ProviderQuotaSnapshot]? = nil,
        serverBuild: ServerBuildStatus? = nil,
        unpricedModels: [UnpricedModelUsage]? = nil,
        harnessDrift: HarnessDriftSummary? = nil
    ) {
        self.totalEvents = totalEvents
        self.activeSessions = activeSessions
        self.liveSessions = liveSessions
        self.totalSessions = totalSessions
        self.activeAgents = activeAgents
        self.totalTokensIn = totalTokensIn
        self.totalTokensOut = totalTokensOut
        self.totalCacheReadTokens = totalCacheReadTokens
        self.totalCacheWriteTokens = totalCacheWriteTokens
        self.totalCostUsd = totalCostUsd
        self.quotaMonitor = quotaMonitor
        self.usageMonitor = usageMonitor
        self.serverBuild = serverBuild
        self.unpricedModels = unpricedModels
        self.harnessDrift = harnessDrift
    }
}

public struct SessionStatusTransition: Codable, Equatable, Sendable {
    public let sessionId: String
    public let status: SessionStatus

    public init(sessionId: String, status: SessionStatus) {
        self.sessionId = sessionId
        self.status = status
    }
}

public struct SessionUpdateEvent: Codable, Equatable, Sendable {
    public let type: String
    public let sessionId: String?
    public let timeoutMinutes: Double?
    public let transitions: [SessionStatusTransition]?

    public init(
        type: String,
        sessionId: String? = nil,
        timeoutMinutes: Double? = nil,
        transitions: [SessionStatusTransition]? = nil
    ) {
        self.type = type
        self.sessionId = sessionId
        self.timeoutMinutes = timeoutMinutes
        self.transitions = transitions
    }
}

public enum SSEMessage: Equatable, Sendable {
    case stats(StatsBroadcastSnapshot)
    case event(MonitorEvent)
    case sessionUpdate(SessionUpdateEvent)
    case unknown(event: String?, data: String)
}
