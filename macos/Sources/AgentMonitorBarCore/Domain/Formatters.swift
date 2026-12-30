import Foundation

public enum Formatters {
    private static let units: [(value: Double, suffix: String)] = [
        (1_000, "K"),
        (1_000_000, "M"),
        (1_000_000_000, "B"),
    ]

    public static func cost(_ usd: Double?) -> String {
        guard let usd, usd > 0 else { return "$0.00" }
        if usd < 0.01 { return "<$0.01" }
        return String(format: "$%.2f", locale: Locale(identifier: "en_US_POSIX"), usd)
    }

    public static func compactTokens(_ count: Int) -> String {
        let value = Double(count)
        let posix = Locale(identifier: "en_US_POSIX")
        // WHY: Carry rounding into the next unit so a display never reaches 1000.0K, matching frontend/src/lib/format.ts.
        for index in stride(from: units.count - 1, through: 0, by: -1) {
            let unit = units[index]
            if value < unit.value { continue }
            let roundedString = String(format: "%.1f", locale: posix, value / unit.value)
            if index + 1 < units.count, let rounded = Double(roundedString), rounded >= 1_000 {
                let next = units[index + 1]
                return String(format: "%.1f", locale: posix, value / next.value) + next.suffix
            }
            return roundedString + unit.suffix
        }
        return String(count)
    }

    public static func relativeAge(from timestamp: String, now: Date = Date()) -> String {
        guard let date = TimestampParser.parse(timestamp) else { return "—" }
        let seconds = max(0, Int(floor(now.timeIntervalSince(date))))
        if seconds < 60 { return "\(seconds)s ago" }
        let minutes = seconds / 60
        if minutes < 60 { return "\(minutes)m ago" }
        let hours = minutes / 60
        if hours < 24 { return "\(hours)h ago" }
        return "\(hours / 24)d ago"
    }

    public static func agentName(_ raw: String) -> String {
        switch raw {
        case "claude", "claude_code": "Claude Code"
        case "codex": "Codex"
        case "antigravity": "Antigravity"
        default: raw
        }
    }

    public static func versionSummary(appVersion: String?, serverVersion: String?) -> String {
        let app = normalizedVersion(appVersion)
        let server = normalizedVersion(serverVersion)
        switch (app, server) {
        case let (a?, s?) where a == s:
            return "v\(a)"
        case let (a?, s?):
            return "App v\(a) · Server v\(s)"
        case let (a?, nil):
            return "v\(a)"
        case let (nil, s?):
            return "Server v\(s)"
        case (nil, nil):
            return "dev"
        }
    }

    private static func normalizedVersion(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        if trimmed.hasPrefix("v") || trimmed.hasPrefix("V") {
            let stripped = String(trimmed.dropFirst())
            return stripped.isEmpty ? nil : stripped
        }
        return trimmed
    }
}

public enum DeepLinks {
    private static let queryValueAllowed: CharacterSet = {
        var allowed = CharacterSet.urlQueryAllowed
        allowed.remove(charactersIn: "/?&=+#")
        return allowed
    }()

    public static func consoleURL(baseURL: URL) -> URL {
        let base = normalizedBaseString(baseURL)
        return URL(string: "\(base)/app/") ?? baseURL
    }

    public static func sessionURL(baseURL: URL, sessionId: String) -> URL {
        let base = normalizedBaseString(baseURL)
        let encoded = sessionId.addingPercentEncoding(withAllowedCharacters: queryValueAllowed) ?? sessionId
        return URL(string: "\(base)/app/#monitor?session=\(encoded)") ?? consoleURL(baseURL: baseURL)
    }

    public static func usageURL(baseURL: URL) -> URL {
        let base = normalizedBaseString(baseURL)
        return URL(string: "\(base)/app/#analytics?view=usage") ?? consoleURL(baseURL: baseURL)
    }

    private static func normalizedBaseString(_ baseURL: URL) -> String {
        var text = baseURL.absoluteString
        while text.hasSuffix("/") {
            text.removeLast()
        }
        return text
    }
}
