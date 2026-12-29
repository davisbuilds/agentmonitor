import Foundation

public struct SSEParser: Sendable {
    public private(set) var lastRetryMilliseconds: Int?

    private var eventType: String?
    private var dataLines: [String] = []

    public init() {}

    public mutating func feed(line: String) -> SSEMessage? {
        let trimmedLine = line.hasSuffix("\r") ? String(line.dropLast()) : line
        if trimmedLine.isEmpty {
            return flush()
        }
        if trimmedLine.hasPrefix(":") {
            // WHY: Keepalive comment frames carry no payload and should not interrupt an in-flight event.
            return nil
        }
        if trimmedLine.hasPrefix("event:") {
            eventType = String(trimmedLine.dropFirst(6)).trimmingCharacters(in: .whitespaces)
            return nil
        }
        if trimmedLine.hasPrefix("data:") {
            let value = String(trimmedLine.dropFirst(5))
            dataLines.append(value.hasPrefix(" ") ? String(value.dropFirst()) : value)
            return nil
        }
        if trimmedLine.hasPrefix("retry:") {
            let raw = String(trimmedLine.dropFirst(6)).trimmingCharacters(in: .whitespaces)
            if let ms = Int(raw), ms > 0 {
                lastRetryMilliseconds = ms
            }
            return nil
        }
        return nil
    }

    public mutating func flush() -> SSEMessage? {
        defer {
            eventType = nil
            dataLines.removeAll(keepingCapacity: true)
        }
        guard !dataLines.isEmpty else { return nil }
        let payload = dataLines.joined(separator: "\n")
        return Self.decode(eventType: eventType, payload: payload)
    }

    private struct EnvelopeHeader: Decodable {
        let type: String
    }

    private struct Envelope<Payload: Decodable>: Decodable {
        let type: String
        let payload: Payload
    }

    private static func decode(eventType: String?, payload: String) -> SSEMessage {
        let decoder = AgentMonitorJSON.makeDecoder()
        let data = Data(payload.utf8)

        // WHY: src/sse/emitter.ts emits data-only `{type, payload}` JSON envelopes without an `event:` header.
        if let header = try? decoder.decode(EnvelopeHeader.self, from: data) {
            switch header.type {
            case "stats":
                if let envelope = try? decoder.decode(Envelope<StatsBroadcastSnapshot>.self, from: data) {
                    return .stats(envelope.payload)
                }
            case "event":
                if let envelope = try? decoder.decode(Envelope<MonitorEvent>.self, from: data) {
                    return .event(envelope.payload)
                }
            case "session_update":
                if let envelope = try? decoder.decode(Envelope<SessionUpdateEvent>.self, from: data) {
                    return .sessionUpdate(envelope.payload)
                }
            default:
                if eventType == nil {
                    return .unknown(event: header.type, data: payload)
                }
            }
        }

        switch eventType {
        case "stats":
            if let snapshot = try? decoder.decode(StatsBroadcastSnapshot.self, from: data) {
                return .stats(snapshot)
            }
        case "event":
            if let event = try? decoder.decode(MonitorEvent.self, from: data) {
                return .event(event)
            }
        case "session_update":
            if let update = try? decoder.decode(SessionUpdateEvent.self, from: data) {
                return .sessionUpdate(update)
            }
        default:
            break
        }
        return .unknown(event: eventType, data: payload)
    }
}

public enum SSEStreamEvent: Equatable, Sendable {
    case stateChanged(ConnectionState)
    case message(SSEMessage)
}

public protocol SSEStreamClient: Sendable {
    func connect() -> AsyncStream<SSEStreamEvent>
    func disconnect() async
}

public actor URLSessionSSEClient: SSEStreamClient {
    private let baseURL: URL
    private let session: URLSession
    private var streamTask: Task<Void, Never>?
    private var retryInterval: TimeInterval = 1.0
    private let maxRetryInterval: TimeInterval = 30.0

    public init(baseURL: URL = ServerDefaults.baseURL, session: URLSession = .shared) {
        self.baseURL = baseURL
        self.session = session
    }

    public nonisolated func connect() -> AsyncStream<SSEStreamEvent> {
        AsyncStream { continuation in
            let task = Task { [weak self] in
                guard let self else {
                    continuation.finish()
                    return
                }
                await self.runLoop(continuation: continuation)
            }
            continuation.onTermination = { _ in
                task.cancel()
            }
        }
    }

    public func disconnect() {
        streamTask?.cancel()
        streamTask = nil
    }

    private func runLoop(continuation: AsyncStream<SSEStreamEvent>.Continuation) async {
        streamTask?.cancel()
        let currentTask = Task {
            while !Task.isCancelled {
                continuation.yield(.stateChanged(.connecting))
                do {
                    var request = URLRequest(url: AgentMonitorEndpoint.stream.url(baseURL: baseURL))
                    request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
                    request.timeoutInterval = .infinity

                    let (bytes, response) = try await session.bytes(for: request)
                    guard let http = response as? HTTPURLResponse, http.statusCode == 200 else {
                        throw APIClientError.invalidResponse
                    }

                    retryInterval = 1.0
                    continuation.yield(.stateChanged(.connected))

                    var parser = SSEParser()
                    // WHY: Foundation's `bytes.lines` skips blank lines, which are SSE frame delimiters; split raw UTF-8 bytes on `\n` instead.
                    var lineBuffer = Data()
                    for try await byte in bytes {
                        if Task.isCancelled { break }
                        if byte == 0x0A {
                            let line = String(decoding: lineBuffer, as: UTF8.self)
                            lineBuffer.removeAll(keepingCapacity: true)
                            if let message = parser.feed(line: line) {
                                continuation.yield(.message(message))
                            }
                            if let ms = parser.lastRetryMilliseconds {
                                retryInterval = min(TimeInterval(ms) / 1000.0, maxRetryInterval)
                            }
                        } else {
                            lineBuffer.append(byte)
                        }
                    }
                    if !lineBuffer.isEmpty {
                        let line = String(decoding: lineBuffer, as: UTF8.self)
                        if let message = parser.feed(line: line) {
                            continuation.yield(.message(message))
                        }
                    }
                    if let trailing = parser.flush() {
                        continuation.yield(.message(trailing))
                    }
                } catch {
                    if Task.isCancelled { break }
                }

                if Task.isCancelled { break }
                continuation.yield(.stateChanged(.reconnecting))
                let delay = retryInterval
                retryInterval = min(retryInterval * 2, maxRetryInterval)
                try? await Task.sleep(for: .seconds(delay))
            }
            continuation.yield(.stateChanged(.disconnected))
            continuation.finish()
        }
        streamTask = currentTask
        await currentTask.value
    }
}
