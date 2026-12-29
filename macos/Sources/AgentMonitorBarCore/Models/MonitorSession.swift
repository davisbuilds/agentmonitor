import Foundation

public enum SessionStatus: Equatable, Hashable, Sendable, Codable {
    case active
    case idle
    case ended
    case unknown(String)

    public var rawValue: String {
        switch self {
        case .active: "active"
        case .idle: "idle"
        case .ended: "ended"
        case .unknown(let value): value
        }
    }

    public init(rawValue: String) {
        switch rawValue {
        case "active": self = .active
        case "idle": self = .idle
        case "ended": self = .ended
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

public enum SessionMode: Equatable, Hashable, Sendable, Codable {
    case interactive
    case headless
    case unknown(String)

    public var rawValue: String {
        switch self {
        case .interactive: "interactive"
        case .headless: "headless"
        case .unknown(let value): value
        }
    }

    public init(rawValue: String) {
        switch rawValue {
        case "interactive": self = .interactive
        case "headless": self = .headless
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

public struct MonitorSession: Codable, Equatable, Identifiable, Sendable {
    public let id: String
    public let agentId: String
    public let agentType: String
    public let project: String?
    public let branch: String?
    public var status: SessionStatus
    public let startedAt: String
    public let endedAt: String?
    public var lastEventAt: String
    public let mode: SessionMode?
    public var eventCount: Int?
    public var tokensIn: Int?
    public var tokensOut: Int?
    public var totalCostUsd: Double?
    public var filesEdited: Int?
    public var linesAdded: Int?
    public var linesRemoved: Int?
    public let title: String?
    public let firstMessage: String?
    public let contextUsedTokens: Int?
    public let contextWindowTokens: Int?
    public let contextPct: Double?
    public let integrationMode: String?
    public let fidelity: String?
    public let parentSessionId: String?

    public init(
        id: String,
        agentId: String,
        agentType: String,
        project: String? = nil,
        branch: String? = nil,
        status: SessionStatus,
        startedAt: String,
        endedAt: String? = nil,
        lastEventAt: String,
        mode: SessionMode? = nil,
        eventCount: Int? = nil,
        tokensIn: Int? = nil,
        tokensOut: Int? = nil,
        totalCostUsd: Double? = nil,
        filesEdited: Int? = nil,
        linesAdded: Int? = nil,
        linesRemoved: Int? = nil,
        title: String? = nil,
        firstMessage: String? = nil,
        contextUsedTokens: Int? = nil,
        contextWindowTokens: Int? = nil,
        contextPct: Double? = nil,
        integrationMode: String? = nil,
        fidelity: String? = nil,
        parentSessionId: String? = nil
    ) {
        self.id = id
        self.agentId = agentId
        self.agentType = agentType
        self.project = project
        self.branch = branch
        self.status = status
        self.startedAt = startedAt
        self.endedAt = endedAt
        self.lastEventAt = lastEventAt
        self.mode = mode
        self.eventCount = eventCount
        self.tokensIn = tokensIn
        self.tokensOut = tokensOut
        self.totalCostUsd = totalCostUsd
        self.filesEdited = filesEdited
        self.linesAdded = linesAdded
        self.linesRemoved = linesRemoved
        self.title = title
        self.firstMessage = firstMessage
        self.contextUsedTokens = contextUsedTokens
        self.contextWindowTokens = contextWindowTokens
        self.contextPct = contextPct
        self.integrationMode = integrationMode
        self.fidelity = fidelity
        self.parentSessionId = parentSessionId
    }
}

public struct MonitorSessionsResponse: Codable, Equatable, Sendable {
    public let sessions: [MonitorSession]
    public let total: Int

    public init(sessions: [MonitorSession], total: Int) {
        self.sessions = sessions
        self.total = total
    }
}

public struct MonitorEvent: Codable, Equatable, Identifiable, Sendable {
    public let id: Int
    public let eventId: String?
    public let sessionId: String
    public let agentType: String
    public let eventType: String
    public let toolName: String?
    public let status: String
    public let tokensIn: Int
    public let tokensOut: Int
    public let cacheReadTokens: Int?
    public let cacheWriteTokens: Int?
    public let model: String?
    public let costUsd: Double?
    public let project: String?
    public let branch: String?
    public let durationMs: Int?
    public let createdAt: String
    public let clientTimestamp: String?
    public let source: String?

    public init(
        id: Int,
        eventId: String? = nil,
        sessionId: String,
        agentType: String,
        eventType: String,
        toolName: String? = nil,
        status: String,
        tokensIn: Int = 0,
        tokensOut: Int = 0,
        cacheReadTokens: Int? = nil,
        cacheWriteTokens: Int? = nil,
        model: String? = nil,
        costUsd: Double? = nil,
        project: String? = nil,
        branch: String? = nil,
        durationMs: Int? = nil,
        createdAt: String,
        clientTimestamp: String? = nil,
        source: String? = nil
    ) {
        self.id = id
        self.eventId = eventId
        self.sessionId = sessionId
        self.agentType = agentType
        self.eventType = eventType
        self.toolName = toolName
        self.status = status
        self.tokensIn = tokensIn
        self.tokensOut = tokensOut
        self.cacheReadTokens = cacheReadTokens
        self.cacheWriteTokens = cacheWriteTokens
        self.model = model
        self.costUsd = costUsd
        self.project = project
        self.branch = branch
        self.durationMs = durationMs
        self.createdAt = createdAt
        self.clientTimestamp = clientTimestamp
        self.source = source
    }
}
