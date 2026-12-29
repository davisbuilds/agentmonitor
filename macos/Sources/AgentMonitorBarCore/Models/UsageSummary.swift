import Foundation

public struct DateRange: Equatable, Hashable, Sendable {
    public let from: String
    public let to: String

    public init(from: String, to: String) {
        self.from = from
        self.to = to
    }
}

public enum UsageWindowKind: String, CaseIterable, Equatable, Hashable, Sendable {
    case today
    case sevenDays
    case thirtyDays

    public var label: String {
        switch self {
        case .today: "Today"
        case .sevenDays: "7d"
        case .thirtyDays: "30d"
        }
    }
}

public struct UsageSummaryResponse: Codable, Equatable, Sendable {
    public let totalCostUsd: Double
    public let totalInputTokens: Int
    public let totalOutputTokens: Int
    public let totalCacheReadTokens: Int
    public let totalCacheWriteTokens: Int
    public let totalUsageEvents: Int
    public let totalSessions: Int
    public let activeDays: Int
    public let spanDays: Int
    public let cacheHitRate: Double
    public let priorTotalCostUsd: Double
    public let costDeltaPct: Double

    public var totalTokens: Int {
        totalInputTokens + totalOutputTokens + totalCacheReadTokens + totalCacheWriteTokens
    }

    public init(
        totalCostUsd: Double,
        totalInputTokens: Int,
        totalOutputTokens: Int,
        totalCacheReadTokens: Int,
        totalCacheWriteTokens: Int,
        totalUsageEvents: Int = 0,
        totalSessions: Int = 0,
        activeDays: Int = 0,
        spanDays: Int = 0,
        cacheHitRate: Double = 0,
        priorTotalCostUsd: Double = 0,
        costDeltaPct: Double = 0
    ) {
        self.totalCostUsd = totalCostUsd
        self.totalInputTokens = totalInputTokens
        self.totalOutputTokens = totalOutputTokens
        self.totalCacheReadTokens = totalCacheReadTokens
        self.totalCacheWriteTokens = totalCacheWriteTokens
        self.totalUsageEvents = totalUsageEvents
        self.totalSessions = totalSessions
        self.activeDays = activeDays
        self.spanDays = spanDays
        self.cacheHitRate = cacheHitRate
        self.priorTotalCostUsd = priorTotalCostUsd
        self.costDeltaPct = costDeltaPct
    }
}

public struct UsageWindowTotals: Equatable, Sendable {
    public let kind: UsageWindowKind
    public let range: DateRange
    public let costUsd: Double
    public let totalTokens: Int
    public let inputTokens: Int
    public let outputTokens: Int
    public let cacheReadTokens: Int
    public let cacheWriteTokens: Int
    public let sessions: Int

    public init(kind: UsageWindowKind, range: DateRange, summary: UsageSummaryResponse) {
        self.kind = kind
        self.range = range
        self.costUsd = summary.totalCostUsd
        self.totalTokens = summary.totalTokens
        self.inputTokens = summary.totalInputTokens
        self.outputTokens = summary.totalOutputTokens
        self.cacheReadTokens = summary.totalCacheReadTokens
        self.cacheWriteTokens = summary.totalCacheWriteTokens
        self.sessions = summary.totalSessions
    }
}

public struct UsageSnapshot: Equatable, Sendable {
    public var today: UsageWindowTotals?
    public var sevenDays: UsageWindowTotals?
    public var thirtyDays: UsageWindowTotals?

    public init(
        today: UsageWindowTotals? = nil,
        sevenDays: UsageWindowTotals? = nil,
        thirtyDays: UsageWindowTotals? = nil
    ) {
        self.today = today
        self.sevenDays = sevenDays
        self.thirtyDays = thirtyDays
    }

    public var orderedWindows: [UsageWindowTotals] {
        [today, sevenDays, thirtyDays].compactMap { $0 }
    }
}
