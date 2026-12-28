import Foundation

public enum QuotaProvider: Equatable, Hashable, Sendable, Codable {
    case claude
    case codex
    case antigravity
    case unknown(String)

    public var rawValue: String {
        switch self {
        case .claude: "claude"
        case .codex: "codex"
        case .antigravity: "antigravity"
        case .unknown(let value): value
        }
    }

    public init(rawValue: String) {
        switch rawValue {
        case "claude": self = .claude
        case "codex": self = .codex
        case "antigravity": self = .antigravity
        default: self = .unknown(rawValue)
        }
    }

    public init(from decoder: Decoder) throws {
        let value = try decoder.singleValueContainer().decode(String.self)
        self.init(rawValue: value)
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }
}

public enum QuotaStatus: Equatable, Hashable, Sendable, Codable {
    case available
    case unavailable
    case error
    case unknown(String)

    public var rawValue: String {
        switch self {
        case .available: "available"
        case .unavailable: "unavailable"
        case .error: "error"
        case .unknown(let value): value
        }
    }

    public init(rawValue: String) {
        switch rawValue {
        case "available": self = .available
        case "unavailable": self = .unavailable
        case "error": self = .error
        default: self = .unknown(rawValue)
        }
    }

    public init(from decoder: Decoder) throws {
        let value = try decoder.singleValueContainer().decode(String.self)
        self.init(rawValue: value)
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }
}

public struct QuotaWindow: Codable, Equatable, Sendable {
    public let usedPercent: Double
    public let remainingPercent: Double
    public let resetsAt: String?
    public let windowMinutes: Int?

    public init(
        usedPercent: Double,
        remainingPercent: Double,
        resetsAt: String? = nil,
        windowMinutes: Int? = nil
    ) {
        self.usedPercent = usedPercent
        self.remainingPercent = remainingPercent
        self.resetsAt = resetsAt
        self.windowMinutes = windowMinutes
    }
}

public struct QuotaBucket: Codable, Equatable, Identifiable, Sendable {
    public let id: String
    public let label: String?
    public let usedPercent: Double?
    public let remainingPercent: Double?
    public let remainingAmount: Double?
    public let resetsAt: String?
    public let windowMinutes: Int?
    public let disabled: Bool
    public let observedAt: String

    public init(
        id: String,
        label: String? = nil,
        usedPercent: Double? = nil,
        remainingPercent: Double? = nil,
        remainingAmount: Double? = nil,
        resetsAt: String? = nil,
        windowMinutes: Int? = nil,
        disabled: Bool = false,
        observedAt: String = ""
    ) {
        self.id = id
        self.label = label
        self.usedPercent = usedPercent
        self.remainingPercent = remainingPercent
        self.remainingAmount = remainingAmount
        self.resetsAt = resetsAt
        self.windowMinutes = windowMinutes
        self.disabled = disabled
        self.observedAt = observedAt
    }
}

public struct QuotaCredits: Codable, Equatable, Sendable {
    public let hasCredits: Bool
    public let unlimited: Bool
    public let balance: String?

    public init(hasCredits: Bool, unlimited: Bool, balance: String? = nil) {
        self.hasCredits = hasCredits
        self.unlimited = unlimited
        self.balance = balance
    }
}

public struct ProviderQuotaSnapshot: Codable, Equatable, Identifiable, Sendable {
    public var id: String { provider.rawValue }

    public let provider: QuotaProvider
    public let agentType: String
    public let status: QuotaStatus
    public let source: String?
    public let updatedAt: String?
    public let accountLabel: String?
    public let planType: String?
    public let limitId: String?
    public let limitName: String?
    public let errorMessage: String?
    public let buckets: [QuotaBucket]?
    public let primary: QuotaWindow?
    public let secondary: QuotaWindow?
    public let credits: QuotaCredits?
    public let stale: Bool?
    public let windowsObservedAt: String?

    public init(
        provider: QuotaProvider,
        agentType: String,
        status: QuotaStatus,
        source: String? = nil,
        updatedAt: String? = nil,
        accountLabel: String? = nil,
        planType: String? = nil,
        limitId: String? = nil,
        limitName: String? = nil,
        errorMessage: String? = nil,
        buckets: [QuotaBucket]? = nil,
        primary: QuotaWindow? = nil,
        secondary: QuotaWindow? = nil,
        credits: QuotaCredits? = nil,
        stale: Bool? = nil,
        windowsObservedAt: String? = nil
    ) {
        self.provider = provider
        self.agentType = agentType
        self.status = status
        self.source = source
        self.updatedAt = updatedAt
        self.accountLabel = accountLabel
        self.planType = planType
        self.limitId = limitId
        self.limitName = limitName
        self.errorMessage = errorMessage
        self.buckets = buckets
        self.primary = primary
        self.secondary = secondary
        self.credits = credits
        self.stale = stale
        self.windowsObservedAt = windowsObservedAt
    }
}
