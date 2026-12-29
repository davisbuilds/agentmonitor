import Foundation

public enum QuotaTone: Equatable, Sendable {
    case ok
    case warn
    case danger
}

public struct QuotaSummaryEntry: Equatable, Identifiable, Sendable {
    public var id: String { provider.rawValue }
    public let provider: QuotaProvider
    public let label: String
    public let remainingPercent: Int
    public let tone: QuotaTone
    public let stale: Bool

    public init(provider: QuotaProvider, label: String, remainingPercent: Int, tone: QuotaTone, stale: Bool) {
        self.provider = provider
        self.label = label
        self.remainingPercent = remainingPercent
        self.tone = tone
        self.stale = stale
    }
}

public struct QuotaRefreshFailure: Equatable, Sendable {
    public let message: String
    public let triedAt: String

    public init(message: String, triedAt: String) {
        self.message = message
        self.triedAt = triedAt
    }
}

public struct QuotaUpdatedLine: Equatable, Sendable {
    public let label: String
    public let at: String

    public init(label: String, at: String) {
        self.label = label
        self.at = at
    }
}

public enum QuotaPresentation {
    public static func providerLabel(_ provider: QuotaProvider) -> String {
        switch provider {
        case .claude: "Claude"
        case .codex: "Codex"
        case .antigravity: "Antigravity"
        case .unknown(let value): value.capitalized
        }
    }

    public static func buckets(for snapshot: ProviderQuotaSnapshot) -> [QuotaBucket] {
        if let buckets = snapshot.buckets {
            return buckets
        }
        let observed = snapshot.windowsObservedAt ?? snapshot.updatedAt ?? ""
        return [snapshot.primary, snapshot.secondary].enumerated().compactMap { index, window in
            guard let window else { return nil }
            return QuotaBucket(
                id: String(index),
                label: nil,
                usedPercent: window.usedPercent,
                remainingPercent: window.remainingPercent,
                remainingAmount: nil,
                resetsAt: window.resetsAt,
                windowMinutes: window.windowMinutes,
                disabled: false,
                observedAt: observed
            )
        }
    }

    public static func visibleBuckets(for snapshot: ProviderQuotaSnapshot) -> [QuotaBucket] {
        buckets(for: snapshot).filter { bucket in
            guard !bucket.disabled else { return false }
            if snapshot.provider == .antigravity && isAntigravityThirdPartyBucket(bucket) {
                return false
            }
            return true
        }
    }

    public static func showsWindows(for snapshot: ProviderQuotaSnapshot) -> Bool {
        let hasUsableStatus = snapshot.status == .available
            || (snapshot.status == .error && snapshot.stale == true)
        return hasUsableStatus && !visibleBuckets(for: snapshot).isEmpty
    }

    public static func refreshFailure(for snapshot: ProviderQuotaSnapshot) -> QuotaRefreshFailure? {
        guard snapshot.status == .available,
              let message = snapshot.errorMessage,
              !message.isEmpty,
              let updatedAt = snapshot.updatedAt,
              let observedAt = snapshot.windowsObservedAt,
              let updatedDate = TimestampParser.parse(updatedAt),
              let observedDate = TimestampParser.parse(observedAt),
              updatedDate > observedDate
        else {
            return nil
        }
        return QuotaRefreshFailure(message: message, triedAt: updatedAt)
    }

    public static func updatedLine(for snapshot: ProviderQuotaSnapshot) -> QuotaUpdatedLine? {
        guard let updatedAt = snapshot.updatedAt else { return nil }
        if snapshot.status == .error && snapshot.stale == true {
            return QuotaUpdatedLine(label: "last tried", at: updatedAt)
        }
        if refreshFailure(for: snapshot) != nil, let observedAt = snapshot.windowsObservedAt {
            return QuotaUpdatedLine(label: "updated", at: observedAt)
        }
        return QuotaUpdatedLine(label: "updated", at: updatedAt)
    }

    public static func summaryEntries(for snapshots: [ProviderQuotaSnapshot]) -> [QuotaSummaryEntry] {
        var entries: [QuotaSummaryEntry] = []
        for snapshot in snapshots {
            guard showsWindows(for: snapshot) else { continue }
            let activeWindows: [(used: Double, remaining: Double)] = visibleBuckets(for: snapshot).compactMap { bucket in
                guard let used = bucket.usedPercent,
                      let remaining = bucket.remainingPercent
                else {
                    return nil
                }
                return (used: used, remaining: remaining)
            }
            guard let worst = activeWindows.max(by: { $0.used < $1.used }) else { continue }
            let tone: QuotaTone
            if worst.used >= 85 {
                tone = .danger
            } else if worst.used >= 60 {
                tone = .warn
            } else {
                tone = .ok
            }
            entries.append(
                QuotaSummaryEntry(
                    provider: snapshot.provider,
                    label: providerLabel(snapshot.provider),
                    remainingPercent: Int(worst.remaining.rounded()),
                    tone: tone,
                    stale: snapshot.stale == true
                )
            )
        }
        return entries
    }

    public static func pillAccessibilityLabel(for entries: [QuotaSummaryEntry]) -> String {
        guard !entries.isEmpty else { return "Provider quota" }
        let parts = entries.map { "\($0.label) \($0.remainingPercent)%\($0.stale ? " (stale)" : "")" }
        return "Quota left: \(parts.joined(separator: ", "))"
    }

    public static func windowLabel(for bucket: QuotaBucket) -> String {
        if let label = bucket.label, !label.isEmpty {
            return compactBucketLabel(label)
        }
        guard let minutes = bucket.windowMinutes, minutes > 0 else {
            return bucket.id
        }
        if minutes == 300 { return "5h" }
        if minutes == 10080 { return "1w" }
        if minutes >= 1440 && minutes % 1440 == 0 { return "\(minutes / 1440)d" }
        if minutes >= 60 && minutes % 60 == 0 { return "\(minutes / 60)h" }
        return "\(minutes)m"
    }

    private static func isAntigravityThirdPartyBucket(_ bucket: QuotaBucket) -> Bool {
        if bucket.id.lowercased().hasPrefix("3p-") {
            return true
        }
        guard let label = bucket.label?.lowercased() else {
            return false
        }
        return label.contains("claude") || label.contains("gpt")
    }

    private static func compactBucketLabel(_ label: String) -> String {
        label
            .replacingOccurrences(of: "Gemini Models · Five Hour Limit Remaining", with: "Gemini · 5h")
            .replacingOccurrences(of: "Gemini Models · Weekly Limit Remaining", with: "Gemini · 1w")
    }

    public static func resetLabel(
        for resetsAt: String?,
        now: Date = Date(),
        calendar: Calendar = .current
    ) -> String {
        guard let resetsAt, let resetDate = TimestampParser.parse(resetsAt) else {
            return "reset unavailable"
        }
        let remainingSeconds = resetDate.timeIntervalSince(now)
        if remainingSeconds <= 0 {
            return "reset passed"
        }
        if remainingSeconds < 3600 {
            let minutes = Int(ceil(remainingSeconds / 60))
            return "resets in \(minutes)m"
        }
        let formatter = DateFormatter()
        formatter.calendar = calendar
        formatter.timeZone = calendar.timeZone
        formatter.locale = Locale(identifier: "en_US_POSIX")
        if remainingSeconds < 86_400 {
            formatter.dateFormat = "h:mm a"
            return "resets \(formatter.string(from: resetDate).lowercased())"
        }
        formatter.dateFormat = "MMM d"
        return "resets \(formatter.string(from: resetDate))"
    }
}
