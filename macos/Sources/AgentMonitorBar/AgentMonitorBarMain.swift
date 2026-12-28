import AgentMonitorBarCore
import Foundation

@main
struct AgentMonitorBarMain {
    static func main() async {
        let baseURL = ProcessInfo.processInfo.environment["AGENTMONITOR_URL"]
            .flatMap(URL.init(string:)) ?? ServerDefaults.baseURL

        let api = URLSessionAPIClient(baseURL: baseURL)
        let sse = URLSessionSSEClient(baseURL: baseURL)
        let store = await MainActor.run {
            MonitorStore(api: api, sse: sse)
        }
        await store.refreshNow()

        let report = await MainActor.run { () -> String in
            var lines: [String] = []
            lines.append("Server: \(baseURL.absoluteString) (\(store.health?.status ?? "unreachable"))")
            if let error = store.lastError {
                lines.append("Error: \(error)")
            }
            if !store.notices.isEmpty {
                lines.append("Notices: \(store.notices.map(\.summary).joined(separator: " · "))")
            }
            let quotaEntries = QuotaPresentation.summaryEntries(for: store.quotas)
            if !quotaEntries.isEmpty {
                let summary = quotaEntries
                    .map { "\($0.label) \($0.remainingPercent)%\($0.stale ? " (stale)" : "")" }
                    .joined(separator: " · ")
                lines.append("Quotas: \(summary)")
            } else {
                lines.append("Quotas: \(store.quotas.count) providers (no active windows)")
            }
            lines.append("Sessions: \(store.activeSessionCount) active / \(store.displaySessions.count) listed")
            let usageSummary = store.usage.orderedWindows
                .map { "\($0.kind.label): \(Formatters.cost($0.costUsd)) (\(Formatters.compactTokens($0.totalTokens)) tok)" }
                .joined(separator: " · ")
            lines.append("Usage: \(usageSummary.isEmpty ? "unavailable" : usageSummary)")
            return lines.joined(separator: "\n")
        }
        print(report)
    }
}
