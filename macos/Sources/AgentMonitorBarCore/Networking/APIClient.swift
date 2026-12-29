import Foundation

public enum AgentMonitorEndpoint: Equatable, Sendable {
    case health
    case providerQuotas
    case monitorSessions(excludeEnded: Bool)
    case usageSummary(range: DateRange)
    case stream

    public func url(baseURL: URL) -> URL {
        var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false) ?? URLComponents()
        let basePath = components.path.hasSuffix("/") ? String(components.path.dropLast()) : components.path

        switch self {
        case .health:
            components.path = "\(basePath)/api/health"
            components.queryItems = nil
        case .providerQuotas:
            components.path = "\(basePath)/api/provider-quotas"
            components.queryItems = nil
        case .monitorSessions(let excludeEnded):
            components.path = "\(basePath)/api/v2/monitor/sessions"
            var items = [URLQueryItem(name: "limit", value: "0")]
            if excludeEnded {
                items.insert(URLQueryItem(name: "exclude_status", value: "ended"), at: 0)
            }
            components.queryItems = items
        case .usageSummary(let range):
            components.path = "\(basePath)/api/v2/usage/summary"
            components.queryItems = [
                URLQueryItem(name: "date_from", value: range.from),
                URLQueryItem(name: "date_to", value: range.to),
            ]
        case .stream:
            components.path = "\(basePath)/api/stream"
            components.queryItems = nil
        }

        return components.url ?? baseURL
    }
}

public enum APIClientError: Error, Equatable, Sendable {
    case invalidResponse
    case httpStatus(Int)
}

public protocol AgentMonitorAPI: Sendable {
    func fetchHealth() async throws -> HealthResponse
    func fetchProviderQuotas() async throws -> [ProviderQuotaSnapshot]
    func fetchMonitorSessions(excludeEnded: Bool) async throws -> MonitorSessionsResponse
    func fetchUsageSummary(range: DateRange) async throws -> UsageSummaryResponse
}

public final class URLSessionAPIClient: AgentMonitorAPI, Sendable {
    public let baseURL: URL
    private let session: URLSession

    public init(baseURL: URL = ServerDefaults.baseURL, session: URLSession = .shared) {
        self.baseURL = baseURL
        self.session = session
    }

    public func fetchHealth() async throws -> HealthResponse {
        try await fetch(.health)
    }

    public func fetchProviderQuotas() async throws -> [ProviderQuotaSnapshot] {
        try await fetch(.providerQuotas)
    }

    public func fetchMonitorSessions(excludeEnded: Bool = true) async throws -> MonitorSessionsResponse {
        try await fetch(.monitorSessions(excludeEnded: excludeEnded))
    }

    public func fetchUsageSummary(range: DateRange) async throws -> UsageSummaryResponse {
        try await fetch(.usageSummary(range: range))
    }

    private func fetch<T: Decodable>(_ endpoint: AgentMonitorEndpoint) async throws -> T {
        var request = URLRequest(url: endpoint.url(baseURL: baseURL))
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse else {
            throw APIClientError.invalidResponse
        }
        guard (200..<300).contains(http.statusCode) else {
            throw APIClientError.httpStatus(http.statusCode)
        }
        return try AgentMonitorJSON.makeDecoder().decode(T.self, from: data)
    }
}
