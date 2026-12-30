import Foundation

public enum ServerDefaults {
    public static let baseURL = URL(string: "http://127.0.0.1:3141")!
    public static let defaultRefreshThrottleSeconds: TimeInterval = 60
}

public enum AgentMonitorJSON {
    public static func makeDecoder() -> JSONDecoder {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        return decoder
    }
}

public struct ServerBuildStatus: Codable, Equatable, Sendable {
    public let tracked: Bool
    public let stale: Bool
    public let started: String?
    public let current: String?

    public init(tracked: Bool, stale: Bool, started: String? = nil, current: String? = nil) {
        self.tracked = tracked
        self.stale = stale
        self.started = started
        self.current = current
    }
}

public struct StartupStatus: Codable, Equatable, Sendable {
    public let ready: Bool
    public let watcherSynced: Bool
    public let traceBackfillPending: Bool
    public let error: String?

    public init(ready: Bool, watcherSynced: Bool, traceBackfillPending: Bool, error: String? = nil) {
        self.ready = ready
        self.watcherSynced = watcherSynced
        self.traceBackfillPending = traceBackfillPending
        self.error = error
    }
}

public struct UnpricedModelUsage: Codable, Equatable, Sendable {
    public let model: String
    public let usageEvents: Int
    public let lastSeen: String

    public init(model: String, usageEvents: Int, lastSeen: String) {
        self.model = model
        self.usageEvents = usageEvents
        self.lastSeen = lastSeen
    }
}

public struct PricingHealthStatus: Codable, Equatable, Sendable {
    public let unpricedModels: [UnpricedModelUsage]

    public init(unpricedModels: [UnpricedModelUsage]) {
        self.unpricedModels = unpricedModels
    }
}

public struct HarnessDriftFinding: Codable, Equatable, Sendable {
    public let signal: String
    public let harness: String
    public let firstSeenVersion: String?
    public let firstSeenAt: String?
    public let recordKind: String?
    public let name: String?
    public let label: String?

    public init(
        signal: String,
        harness: String,
        firstSeenVersion: String? = nil,
        firstSeenAt: String? = nil,
        recordKind: String? = nil,
        name: String? = nil,
        label: String? = nil
    ) {
        self.signal = signal
        self.harness = harness
        self.firstSeenVersion = firstSeenVersion
        self.firstSeenAt = firstSeenAt
        self.recordKind = recordKind
        self.name = name
        self.label = label
    }
}

public struct HarnessDriftSummary: Codable, Equatable, Sendable {
    public let collected: Bool
    public let total: Int
    public let findings: [HarnessDriftFinding]

    public init(collected: Bool, total: Int, findings: [HarnessDriftFinding]) {
        self.collected = collected
        self.total = total
        self.findings = findings
    }
}

public struct HealthResponse: Codable, Equatable, Sendable {
    public let status: String
    public let version: String?
    public let uptime: Int
    public let dbSizeBytes: Int
    public let sseClients: Int
    public let build: ServerBuildStatus?
    public let startup: StartupStatus?
    public let pricing: PricingHealthStatus?
    public let harnessDrift: HarnessDriftSummary?

    public init(
        status: String,
        uptime: Int,
        dbSizeBytes: Int,
        sseClients: Int,
        version: String? = nil,
        build: ServerBuildStatus? = nil,
        startup: StartupStatus? = nil,
        pricing: PricingHealthStatus? = nil,
        harnessDrift: HarnessDriftSummary? = nil
    ) {
        self.status = status
        self.version = version
        self.uptime = uptime
        self.dbSizeBytes = dbSizeBytes
        self.sseClients = sseClients
        self.build = build
        self.startup = startup
        self.pricing = pricing
        self.harnessDrift = harnessDrift
    }
}
