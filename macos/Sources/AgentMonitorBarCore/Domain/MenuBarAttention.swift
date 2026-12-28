import Foundation

public enum ConnectionState: Equatable, Sendable {
    case disconnected
    case connecting
    case connected
    case reconnecting
}

public enum MenuBarAttentionLevel: Equatable, Sendable {
    case none
    case active
    case warn
    case danger
}

public enum MenuBarNoticeKind: String, Equatable, Sendable {
    case staleBuild
    case unpricedModels
    case harnessDrift
}

public struct MenuBarNotice: Equatable, Identifiable, Sendable {
    public var id: String { kind.rawValue }
    public let kind: MenuBarNoticeKind
    public let summary: String

    public init(kind: MenuBarNoticeKind, summary: String) {
        self.kind = kind
        self.summary = summary
    }
}

public enum MenuBarAttention {
    public static func notices(
        build: ServerBuildStatus?,
        unpricedModels: [UnpricedModelUsage],
        harnessDrift: HarnessDriftSummary?
    ) -> [MenuBarNotice] {
        var result: [MenuBarNotice] = []
        if let build, build.tracked && build.stale {
            result.append(MenuBarNotice(kind: .staleBuild, summary: "Restart needed to load rebuilt server"))
        }
        if !unpricedModels.isEmpty {
            let count = unpricedModels.count
            let suffix = count == 1 ? "model has" : "models have"
            result.append(MenuBarNotice(kind: .unpricedModels, summary: "\(count) \(suffix) no rate card"))
        }
        if let drift = harnessDrift, drift.total > 0 {
            let suffix = drift.total == 1 ? "harness change" : "harness changes"
            result.append(MenuBarNotice(kind: .harnessDrift, summary: "\(drift.total) \(suffix) detected"))
        }
        return result
    }

    public static func evaluate(
        connectionState: ConnectionState,
        quotas: [ProviderQuotaSnapshot],
        notices: [MenuBarNotice],
        activeSessionCount: Int,
        showActiveIndicator: Bool = true
    ) -> MenuBarAttentionLevel {
        if connectionState == .disconnected {
            return .danger
        }
        let entries = QuotaPresentation.summaryEntries(for: quotas)
        if entries.contains(where: { $0.tone == .danger }) {
            return .danger
        }
        let hasQuotaWarning = entries.contains(where: { $0.tone == .warn || $0.stale })
            || quotas.contains(where: { $0.status == .error })
        if connectionState == .reconnecting || !notices.isEmpty || hasQuotaWarning {
            return .warn
        }
        if showActiveIndicator && activeSessionCount > 0 {
            return .active
        }
        return .none
    }
}
