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

    @Test("SSEParser decodes broadcaster data-only {type, payload} envelopes without an event header")
    func parsesBroadcasterEnvelopeFrames() {
        var parser = SSEParser()

        let statsFrame = #"data: {"type":"stats","payload":{"total_events":42,"active_sessions":2,"live_sessions":2,"total_sessions":5,"active_agents":1,"total_tokens_in":1000,"total_tokens_out":500,"total_cost_usd":1.5,"quota_monitor":[{"provider":"claude","agent_type":"claude_code","status":"available","primary":{"used_percent":25,"remaining_percent":75,"resets_at":null,"window_minutes":300}}],"server_build":{"tracked":true,"stale":true}}}"#
        #expect(parser.feed(line: statsFrame) == nil)
        guard case .stats(let snapshot) = parser.feed(line: "") else {
            Issue.record("Expected .stats from broadcaster envelope")
            return
        }
        #expect(snapshot.totalEvents == 42)
        #expect(snapshot.resolvedQuotas.first?.provider == .claude)
        #expect(snapshot.serverBuild?.stale == true)

        let eventFrame = #"data: {"type":"event","payload":{"id":7,"session_id":"s1","agent_type":"codex","event_type":"tool_use","status":"ok","tokens_in":120,"tokens_out":30,"cost_usd":0.12,"created_at":"2026-12-29T11:00:00Z"}}"#
        #expect(parser.feed(line: eventFrame) == nil)
        guard case .event(let liveEvent) = parser.feed(line: "") else {
            Issue.record("Expected .event from broadcaster envelope")
            return
        }
        #expect(liveEvent.id == 7)
        #expect(liveEvent.sessionId == "s1")

        let updateFrame = #"data: {"type":"session_update","payload":{"type":"idle_check","timeout_minutes":5,"transitions":[{"session_id":"s1","status":"idle"}]}}"#
        #expect(parser.feed(line: updateFrame) == nil)
        guard case .sessionUpdate(let update) = parser.feed(line: "") else {
            Issue.record("Expected .sessionUpdate from broadcaster envelope")
            return
        }
        #expect(update.type == "idle_check")
        #expect(update.transitions == [SessionStatusTransition(sessionId: "s1", status: .idle)])
    }

    @Test("URLSessionSSEClient splits \\n\\n frames from raw bytes and decodes broadcaster envelopes")
    func streamsBroadcasterFramesOverURLSession() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubURLProtocol.self]
        let session = URLSession(configuration: config)
        let client = URLSessionSSEClient(baseURL: URL(string: "http://127.0.0.1:3141")!, session: session)

        let wirePayload = [
            #"data: {"type":"connected","timestamp":"2026-12-29T11:00:00Z"}"#,
            "",
            ": heartbeat",
            "",
            #"data: {"type":"stats","payload":{"total_events":9,"active_sessions":1,"total_sessions":2,"total_tokens_in":100,"total_tokens_out":50,"total_cost_usd":0.42}}"#,
            "",
            #"data: {"type":"event","payload":{"id":12,"session_id":"s2","agent_type":"claude_code","event_type":"tool_use","status":"ok","tokens_in":10,"tokens_out":5,"created_at":"2026-12-29T11:00:01Z"}}"#,
            "",
        ].joined(separator: "\n")

        StubURLProtocol.handler = { request in
            let url = try #require(request.url)
            let response = HTTPURLResponse(
                url: url,
                statusCode: 200,
                httpVersion: nil,
                headerFields: ["Content-Type": "text/event-stream"]
            )!
            return (response, Data(wirePayload.utf8))
        }
        defer { StubURLProtocol.handler = nil }

        let stream = client.connect()
        var receivedMessages: [SSEMessage] = []
        for await item in stream {
            if case .message(let message) = item {
                receivedMessages.append(message)
                if receivedMessages.count == 3 {
                    await client.disconnect()
                    break
                }
            }
        }

        #expect(receivedMessages.count == 3)
        guard case .unknown(let connectedEvent, _) = receivedMessages[0] else {
            Issue.record("Expected connected envelope first, got \(receivedMessages[0])")
            return
        }
        #expect(connectedEvent == "connected")

        guard case .stats(let stats) = receivedMessages[1] else {
            Issue.record("Expected stats envelope second, got \(receivedMessages[1])")
            return
        }
        #expect(stats.totalEvents == 9)

        guard case .event(let event) = receivedMessages[2] else {
            Issue.record("Expected event envelope third, got \(receivedMessages[2])")
            return
        }
        #expect(event.id == 12)
        #expect(event.sessionId == "s2")
    }
}
