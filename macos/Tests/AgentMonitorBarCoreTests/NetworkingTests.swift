import AgentMonitorBarCore
import Foundation
import Testing

private final class StubURLProtocol: URLProtocol, @unchecked Sendable {
    nonisolated(unsafe) static var handler: ((URLRequest) throws -> (HTTPURLResponse, Data))?

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let handler = Self.handler else {
            client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
            return
        }
        do {
            let (response, data) = try handler(request)
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }

    override func stopLoading() {}
}

@Suite("Networking & SSE Parsing", .serialized)
struct NetworkingTests {
    @Test("AgentMonitorEndpoint builds exact paths and query parameters")
    func buildsEndpointURLs() {
        let base = URL(string: "http://127.0.0.1:3141")!

        #expect(AgentMonitorEndpoint.health.url(baseURL: base).absoluteString == "http://127.0.0.1:3141/api/health")
        #expect(AgentMonitorEndpoint.providerQuotas.url(baseURL: base).absoluteString == "http://127.0.0.1:3141/api/provider-quotas")
        #expect(AgentMonitorEndpoint.stream.url(baseURL: base).absoluteString == "http://127.0.0.1:3141/api/stream")

        let sessionsURL = AgentMonitorEndpoint.monitorSessions(excludeEnded: true).url(baseURL: base)
        let sessionComponents = URLComponents(url: sessionsURL, resolvingAgainstBaseURL: false)
        #expect(sessionComponents?.path == "/api/v2/monitor/sessions")
        #expect(sessionComponents?.queryItems?.contains(URLQueryItem(name: "exclude_status", value: "ended")) == true)
        #expect(sessionComponents?.queryItems?.contains(URLQueryItem(name: "limit", value: "0")) == true)

        let usageURL = AgentMonitorEndpoint.usageSummary(range: DateRange(from: "2026-12-22", to: "2026-12-28")).url(baseURL: base)
        let usageComponents = URLComponents(url: usageURL, resolvingAgainstBaseURL: false)
        #expect(usageComponents?.path == "/api/v2/usage/summary")
        #expect(usageComponents?.queryItems?.contains(URLQueryItem(name: "date_from", value: "2026-12-22")) == true)
        #expect(usageComponents?.queryItems?.contains(URLQueryItem(name: "date_to", value: "2026-12-28")) == true)
    }

    @Test("URLSessionAPIClient decodes JSON responses and surfaces non-2xx HTTP status errors")
    func executesAPIRequests() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubURLProtocol.self]
        let session = URLSession(configuration: config)
        let client = URLSessionAPIClient(baseURL: URL(string: "http://127.0.0.1:3141")!, session: session)

        StubURLProtocol.handler = { request in
            let url = try #require(request.url)
            if url.path == "/api/health" {
                let data = Data("""
                {"status":"ok","uptime":10,"db_size_bytes":2048,"sse_clients":1}
                """.utf8)
                return (HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!, data)
            }
            return (HTTPURLResponse(url: url, statusCode: 503, httpVersion: nil, headerFields: nil)!, Data())
        }

        let health = try await client.fetchHealth()
        #expect(health.status == "ok")
        #expect(health.dbSizeBytes == 2048)

        await #expect(throws: APIClientError.httpStatus(503)) {
            _ = try await client.fetchProviderQuotas()
        }

        StubURLProtocol.handler = nil
    }

    @Test("SSEParser handles comments, retry frames, multi-line data, and typed payloads")
    func parsesSSEFrames() {
        var parser = SSEParser()

        #expect(parser.feed(line: ": keepalive") == nil)
        #expect(parser.feed(line: "retry: 5000") == nil)
        #expect(parser.lastRetryMilliseconds == 5000)

        #expect(parser.feed(line: "event: session_update") == nil)
        #expect(parser.feed(line: #"data: {"type":"idle_check","#) == nil)
        #expect(parser.feed(line: #"data: "timeout_minutes":5,"transitions":[{"session_id":"s1","status":"idle"}]}"#) == nil)
        let message = parser.feed(line: "")

        guard case .sessionUpdate(let update) = message else {
            Issue.record("Expected sessionUpdate message, got \(String(describing: message))")
            return
        }
        #expect(update.type == "idle_check")
        #expect(update.timeoutMinutes == 5)
        #expect(update.transitions == [SessionStatusTransition(sessionId: "s1", status: .idle)])

        #expect(parser.feed(line: "event: custom_ping") == nil)
        #expect(parser.feed(line: "data: hello") == nil)
        let flushed = parser.flush()
        #expect(flushed == .unknown(event: "custom_ping", data: "hello"))
    }
}
