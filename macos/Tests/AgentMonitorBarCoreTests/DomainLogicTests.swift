import AgentMonitorBarCore
import Foundation
import Testing

@Suite("Domain Logic Parity")
struct DomainLogicTests {
    @Test("TimestampParser handles SQLite UTC, offset-free ISO, fractional ISO, and explicit offsets")
    func parsesAllServerTimestampFormats() throws {
        let expected = try #require(ISO8601DateFormatter().date(from: "2026-12-28T16:10:00Z"))

        #expect(TimestampParser.parse("2026-12-28 16:10:00") == expected)
        #expect(TimestampParser.parse("2026-12-28T16:10:00") == expected)
        #expect(TimestampParser.parse("2026-12-28T16:10:00Z") == expected)
        #expect(TimestampParser.parse("2026-12-28T11:10:00-05:00") == expected)

        let fractional = try #require(TimestampParser.parse("2026-12-28T16:10:00.500Z"))
        #expect(abs(fractional.timeIntervalSince(expected) - 0.5) < 0.001)
        #expect(TimestampParser.parse("not-a-date") == nil)
    }

    @Test("UsageWindowRange matches frontend inclusive local-day windows for Today, 7d, and 30d")
    func computesUsageWindowRanges() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try #require(TimeZone(identifier: "America/New_York"))
        let now = try #require(calendar.date(from: DateComponents(year: 2026, month: 3, day: 2, hour: 16, minute: 18)))

        let ranges = UsageWindowRange.allRanges(now: now, calendar: calendar)

        #expect(ranges[.today] == DateRange(from: "2026-03-02", to: "2026-03-02"))
        #expect(ranges[.sevenDays] == DateRange(from: "2026-02-24", to: "2026-03-02"))
        #expect(ranges[.thirtyDays] == DateRange(from: "2026-02-01", to: "2026-03-02"))
    }

    @Test("QuotaPresentation mirrors quota-pill.ts buckets, worst-window tone, staleness, and refresh failures")
    func evaluatesQuotaPresentation() {
        let claude = ProviderQuotaSnapshot(
            provider: .claude,
            agentType: "claude_code",
            status: .available,
            source: "claude-statusline",
            updatedAt: "2026-12-28T16:20:00Z",
            errorMessage: "keychain token expired",
            primary: QuotaWindow(usedPercent: 40, remainingPercent: 60, resetsAt: "2026-12-28T19:00:00Z", windowMinutes: 300),
            secondary: QuotaWindow(usedPercent: 65, remainingPercent: 35, resetsAt: "2027-01-02T00:00:00Z", windowMinutes: 10080),
            stale: false,
            windowsObservedAt: "2026-12-28T16:15:00Z"
        )
        let agy = ProviderQuotaSnapshot(
            provider: .antigravity,
            agentType: "antigravity",
            status: .error,
            source: "antigravity-cli-usage",
            updatedAt: "2026-12-28T16:19:00Z",
            errorMessage: "timeout",
            buckets: [
                QuotaBucket(id: "gemini-5h", label: "Gemini Models · Five Hour Limit Remaining", usedPercent: 20, remainingPercent: 80, windowMinutes: 300, disabled: false, observedAt: "2026-12-28T16:00:00Z"),
                QuotaBucket(id: "gemini-weekly", label: "Gemini Models · Weekly Limit Remaining", usedPercent: 88, remainingPercent: 12, windowMinutes: 10080, disabled: false, observedAt: "2026-12-28T16:00:00Z"),
                QuotaBucket(id: "3p-5h", label: "Claude and GPT models · Five Hour Limit Remaining", usedPercent: 99, remainingPercent: 1, windowMinutes: 300, disabled: false, observedAt: "2026-12-28T16:00:00Z"),
                QuotaBucket(id: "3p-weekly", label: "Claude and GPT models · Weekly Limit Remaining", usedPercent: 95, remainingPercent: 5, windowMinutes: 10080, disabled: false, observedAt: "2026-12-28T16:00:00Z"),
                QuotaBucket(id: "disabled-pool", label: "Disabled", usedPercent: 100, remainingPercent: 0, windowMinutes: 300, disabled: true, observedAt: "2026-12-28T16:00:00Z"),
            ],
            stale: true,
            windowsObservedAt: "2026-12-28T16:00:00Z"
        )
        let unconfigured = ProviderQuotaSnapshot(
            provider: .codex,
            agentType: "codex",
            status: .unavailable
        )

        #expect(QuotaPresentation.showsWindows(for: claude) == true)
        #expect(QuotaPresentation.showsWindows(for: agy) == true)
        #expect(QuotaPresentation.showsWindows(for: unconfigured) == false)
        #expect(QuotaPresentation.visibleBuckets(for: agy).map(\.id) == ["gemini-5h", "gemini-weekly"])

        let failure = QuotaPresentation.refreshFailure(for: claude)
        #expect(failure == QuotaRefreshFailure(message: "keychain token expired", triedAt: "2026-12-28T16:20:00Z"))
        #expect(QuotaPresentation.updatedLine(for: claude) == QuotaUpdatedLine(label: "updated", at: "2026-12-28T16:15:00Z"))
        #expect(QuotaPresentation.updatedLine(for: agy) == QuotaUpdatedLine(label: "last tried", at: "2026-12-28T16:19:00Z"))

        let entries = QuotaPresentation.summaryEntries(for: [claude, agy, unconfigured])
        #expect(entries.count == 2)
        #expect(entries[0] == QuotaSummaryEntry(provider: .claude, label: "Claude", remainingPercent: 35, tone: .warn, stale: false))
        #expect(entries[1] == QuotaSummaryEntry(provider: .antigravity, label: "Antigravity", remainingPercent: 12, tone: .danger, stale: true))
        #expect(QuotaPresentation.pillAccessibilityLabel(for: entries) == "Quota left: Claude 35%, Antigravity 12% (stale)")
        #expect(QuotaPresentation.pillAccessibilityLabel(for: []) == "Provider quota")
    }

    @Test("QuotaPresentation formats window labels and reset countdowns")
    func formatsQuotaWindowsAndResets() throws {
        let now = try #require(TimestampParser.parse("2026-12-28T16:00:00Z"))
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(secondsFromGMT: 0)!

        #expect(QuotaPresentation.windowLabel(for: QuotaBucket(id: "0", windowMinutes: 300)) == "5h")
        #expect(QuotaPresentation.windowLabel(for: QuotaBucket(id: "1", windowMinutes: 10080)) == "1w")
        #expect(QuotaPresentation.windowLabel(for: QuotaBucket(id: "gemini-5h", label: "Gemini 5h", windowMinutes: 300)) == "Gemini 5h")
        #expect(QuotaPresentation.windowLabel(for: QuotaBucket(id: "gemini-5h", label: "Gemini Models · Five Hour Limit Remaining", windowMinutes: 300)) == "Gemini · 5h")
        #expect(QuotaPresentation.windowLabel(for: QuotaBucket(id: "gemini-weekly", label: "Gemini Models · Weekly Limit Remaining", windowMinutes: 10080)) == "Gemini · 1w")

        #expect(QuotaPresentation.resetLabel(for: nil, now: now, calendar: calendar) == "reset unavailable")
        #expect(QuotaPresentation.resetLabel(for: "2026-12-28T15:59:00Z", now: now, calendar: calendar) == "reset passed")
        #expect(QuotaPresentation.resetLabel(for: "2026-12-28T16:25:00Z", now: now, calendar: calendar) == "resets in 25m")
    }

    @Test("SessionPresentation sorts active before idle, folds subagents under present parent, and keeps orphans")
    func presentsAndFoldsSessions() {
        let idleOlder = MonitorSession(
            id: "idle-1",
            agentId: "codex-1",
            agentType: "codex",
            project: "agentmonitor",
            status: .idle,
            startedAt: "2026-12-28T14:00:00Z",
            lastEventAt: "2026-12-28T16:15:00Z",
            firstMessage: "  Refactor parser\nsecond line  "
        )
        let activeParent = MonitorSession(
            id: "parent-1",
            agentId: "claude-1",
            agentType: "claude_code",
            project: "agentmonitor",
            branch: "main",
            status: .active,
            startedAt: "2026-12-28T15:00:00Z",
            lastEventAt: "2026-12-28T16:10:00Z",
            tokensIn: 1000,
            tokensOut: 500,
            totalCostUsd: 1.25,
            title: "Build menu bar",
            contextPct: 42.0
        )
        let child = MonitorSession(
            id: "child-1",
            agentId: "claude-sub",
            agentType: "claude_code",
            status: .active,
            startedAt: "2026-12-28T15:10:00Z",
            lastEventAt: "2026-12-28T16:12:00Z",
            tokensIn: 400,
            tokensOut: 200,
            totalCostUsd: 0.50,
            parentSessionId: "parent-1"
        )
        let orphanChild = MonitorSession(
            id: "orphan-1",
            agentId: "agy-1",
            agentType: "antigravity",
            status: .active,
            startedAt: "2026-12-28T15:20:00Z",
            lastEventAt: "2026-12-28T16:18:00Z",
            parentSessionId: "missing-parent"
        )

        let rows = SessionPresentation.buildRows(from: [idleOlder, activeParent, child, orphanChild])

        #expect(rows.map(\.id) == ["orphan-1", "parent-1", "idle-1"])
        #expect(rows[0].agentLabel == "Antigravity")
        #expect(rows[0].title == "Untitled Antigravity session")
        #expect(rows[1].subagentCount == 1)
        #expect(rows[1].title == "Build menu bar")
        #expect(rows[1].totalCostUsd == 1.75)
        #expect(rows[1].tokensIn == 1400)
        #expect(rows[1].tokensOut == 700)
        #expect(rows[2].title == "Refactor parser")
    }

    @Test("SessionPresentation folds multi-level grandchild descendants and never drops cycles")
    func foldsGrandchildrenAndPreservesCycles() throws {
        let root = MonitorSession(
            id: "root",
            agentId: "claude-root",
            agentType: "claude_code",
            status: .idle,
            startedAt: "2026-12-29T10:00:00Z",
            lastEventAt: "2026-12-29T10:05:00Z",
            tokensIn: 100,
            tokensOut: 50,
            totalCostUsd: 1.0,
            title: "Root task"
        )
        let child = MonitorSession(
            id: "child",
            agentId: "claude-child",
            agentType: "claude_code",
            status: .idle,
            startedAt: "2026-12-29T10:02:00Z",
            lastEventAt: "2026-12-29T10:06:00Z",
            tokensIn: 200,
            tokensOut: 100,
            totalCostUsd: 2.0,
            parentSessionId: "root"
        )
        let grandchild = MonitorSession(
            id: "grandchild",
            agentId: "claude-grandchild",
            agentType: "claude_code",
            status: .active,
            startedAt: "2026-12-29T10:04:00Z",
            lastEventAt: "2026-12-29T10:15:00Z",
            tokensIn: 300,
            tokensOut: 150,
            totalCostUsd: 3.0,
            parentSessionId: "child"
        )

        let rows = SessionPresentation.buildRows(from: [root, child, grandchild])
        #expect(rows.count == 1)
        #expect(rows[0].id == "root")
        #expect(rows[0].status == .active)
        #expect(rows[0].rootStatus == .idle)
        #expect(rows[0].subagentCount == 2)
        #expect(rows[0].liveSubagentCount == 2)
        #expect(rows[0].totalCostUsd == 6.0)
        #expect(rows[0].tokensIn == 600)
        #expect(rows[0].tokensOut == 300)
        #expect(rows[0].lastEventAt == "2026-12-29T10:15:00Z")
        #expect(SessionPresentation.headerSummary(rows: rows) == "1 main · 2 sub")
        #expect(SessionPresentation.hasActiveSessions(rows: rows))
        #expect(SessionPresentation.hasLiveSessions(rows: rows))
        #expect(SessionPresentation.headerSummary(rows: []) == "0 active")
        #expect(!SessionPresentation.hasActiveSessions(rows: []))
        #expect(!SessionPresentation.hasLiveSessions(rows: []))
        #expect(SessionPresentation.headerSummary(rows: [
            SessionDisplayRow(
                id: "solo-idle", agentType: "codex", agentLabel: "Codex", title: "Solo",
                project: nil, branch: nil, status: .idle, mode: nil,
                lastEventAt: "2026-12-29T10:15:00Z", contextPercent: nil,
                tokensIn: 0, tokensOut: 0, totalCostUsd: 0, subagentCount: 0, liveSubagentCount: 0
            ),
        ]) == "1 main")
        #expect(!SessionPresentation.hasActiveSessions(rows: [
            SessionDisplayRow(
                id: "solo-idle", agentType: "codex", agentLabel: "Codex", title: "Solo",
                project: nil, branch: nil, status: .idle, mode: nil,
                lastEventAt: "2026-12-29T10:15:00Z", contextPercent: nil,
                tokensIn: 0, tokensOut: 0, totalCostUsd: 0, subagentCount: 0, liveSubagentCount: 0
            ),
        ]))
        #expect(SessionPresentation.hasLiveSessions(rows: [
            SessionDisplayRow(
                id: "solo-idle", agentType: "codex", agentLabel: "Codex", title: "Solo",
                project: nil, branch: nil, status: .idle, mode: nil,
                lastEventAt: "2026-12-29T10:15:00Z", contextPercent: nil,
                tokensIn: 0, tokensOut: 0, totalCostUsd: 0, subagentCount: 0, liveSubagentCount: 0
            ),
        ]))
        #expect(SessionPresentation.headerSummary(rows: [
            SessionDisplayRow(
                id: "ended-root", agentType: "antigravity", agentLabel: "Antigravity", title: "Ended parent",
                project: nil, branch: nil, status: .active, rootStatus: .ended, mode: nil,
                lastEventAt: "2026-12-29T10:15:00Z", contextPercent: nil,
                tokensIn: 0, tokensOut: 0, totalCostUsd: 0, subagentCount: 2, liveSubagentCount: 1
            ),
        ]) == "1 sub")
        let endedChild = MonitorSession(
            id: "ended-child",
            agentId: "claude-ended-child",
            agentType: "claude_code",
            status: .ended,
            startedAt: "2026-12-29T10:02:00Z",
            lastEventAt: "2026-12-29T10:04:00Z",
            parentSessionId: "root"
        )
        let rowsWithEndedChild = SessionPresentation.buildRows(from: [root, endedChild])
        #expect(rowsWithEndedChild[0].subagentCount == 1)
        #expect(rowsWithEndedChild[0].liveSubagentCount == 0)
        #expect(SessionPresentation.headerSummary(rows: rowsWithEndedChild) == "1 main")

        let cycleA = MonitorSession(
            id: "cycle-a",
            agentId: "codex-a",
            agentType: "codex",
            status: .active,
            startedAt: "2026-12-29T10:00:00Z",
            lastEventAt: "2026-12-29T10:10:00Z",
            totalCostUsd: 1.5,
            parentSessionId: "cycle-b"
        )
        let cycleB = MonitorSession(
            id: "cycle-b",
            agentId: "codex-b",
            agentType: "codex",
            status: .idle,
            startedAt: "2026-12-29T10:01:00Z",
            lastEventAt: "2026-12-29T10:09:00Z",
            totalCostUsd: 2.5,
            parentSessionId: "cycle-a"
        )

        let cycleRows = SessionPresentation.buildRows(from: [cycleA, cycleB])
        #expect(cycleRows.count == 1)
        let cycleRoot = try #require(cycleRows.first)
        #expect(cycleRoot.subagentCount == 1)
        #expect(cycleRoot.totalCostUsd == 4.0)
        #expect(cycleRoot.status == .active)
    }

    @Test("MenuBarAttention requires two constrained providers for quota badges and escalates offline over notices")
    func evaluatesMenuBarAttention() {
        let healthyClaude = ProviderQuotaSnapshot(
            provider: .claude,
            agentType: "claude_code",
            status: .available,
            primary: QuotaWindow(usedPercent: 30, remainingPercent: 70, windowMinutes: 300)
        )
        let healthyAntigravity = ProviderQuotaSnapshot(
            provider: .antigravity,
            agentType: "antigravity",
            status: .available,
            primary: QuotaWindow(usedPercent: 25, remainingPercent: 75, windowMinutes: 300)
        )
        let warnClaude = ProviderQuotaSnapshot(
            provider: .claude,
            agentType: "claude_code",
            status: .available,
            primary: QuotaWindow(usedPercent: 70, remainingPercent: 30, windowMinutes: 300)
        )
        let warnCodex = ProviderQuotaSnapshot(
            provider: .codex,
            agentType: "codex",
            status: .available,
            primary: QuotaWindow(usedPercent: 65, remainingPercent: 35, windowMinutes: 300)
        )
        let dangerCodex = ProviderQuotaSnapshot(
            provider: .codex,
            agentType: "codex",
            status: .available,
            primary: QuotaWindow(usedPercent: 90, remainingPercent: 10, windowMinutes: 300)
        )
        let dangerAntigravity = ProviderQuotaSnapshot(
            provider: .antigravity,
            agentType: "antigravity",
            status: .available,
            primary: QuotaWindow(usedPercent: 95, remainingPercent: 5, windowMinutes: 300)
        )
        let staleErroredCodex = ProviderQuotaSnapshot(
            provider: .codex,
            agentType: "codex",
            status: .error,
            primary: QuotaWindow(usedPercent: 70, remainingPercent: 30, windowMinutes: 300),
            stale: true
        )
        let notices = MenuBarAttention.notices(
            build: ServerBuildStatus(tracked: true, stale: true),
            unpricedModels: [UnpricedModelUsage(model: "new-model", usageEvents: 2, lastSeen: "2026-12-28T16:00:00Z")],
            harnessDrift: HarnessDriftSummary(collected: true, total: 2, findings: [])
        )

        #expect(notices.map(\.kind) == [.staleBuild, .unpricedModels, .harnessDrift])
        #expect(MenuBarAttention.evaluate(connectionState: .disconnected, quotas: [healthyClaude], notices: [], activeSessionCount: 0) == .danger)
        #expect(MenuBarAttention.evaluate(connectionState: .connected, quotas: [healthyClaude, dangerCodex, healthyAntigravity], notices: [], activeSessionCount: 0) == .none)
        #expect(MenuBarAttention.evaluate(connectionState: .connected, quotas: [healthyClaude, dangerCodex, healthyAntigravity], notices: [], activeSessionCount: 1) == .active)
        #expect(MenuBarAttention.evaluate(connectionState: .connected, quotas: [healthyClaude, warnCodex, healthyAntigravity], notices: [], activeSessionCount: 0) == .none)
        #expect(MenuBarAttention.evaluate(connectionState: .connected, quotas: [healthyClaude, staleErroredCodex, healthyAntigravity], notices: [], activeSessionCount: 0) == .none)
        #expect(MenuBarAttention.evaluate(connectionState: .connected, quotas: [warnClaude, warnCodex, healthyAntigravity], notices: [], activeSessionCount: 0) == .warn)
        #expect(MenuBarAttention.evaluate(connectionState: .connected, quotas: [warnClaude, dangerCodex, healthyAntigravity], notices: [], activeSessionCount: 0) == .warn)
        #expect(MenuBarAttention.evaluate(connectionState: .connected, quotas: [healthyClaude, dangerCodex, dangerAntigravity], notices: [], activeSessionCount: 0) == .danger)
        #expect(MenuBarAttention.evaluate(connectionState: .connected, quotas: [healthyClaude], notices: notices, activeSessionCount: 0) == .warn)
        #expect(MenuBarAttention.evaluate(connectionState: .connected, quotas: [healthyClaude], notices: [], activeSessionCount: 2, showActiveIndicator: true) == .active)
        #expect(MenuBarAttention.evaluate(connectionState: .connected, quotas: [healthyClaude], notices: [], activeSessionCount: 2, showActiveIndicator: false) == .none)
        #expect(MenuBarAttention.evaluate(connectionState: .connected, quotas: [healthyClaude], notices: [], activeSessionCount: 0) == .none)
    }

    @Test("Formatters and DeepLinks match Instrument Console formatting and /app/ routes")
    func formatsValuesAndBuildsDeepLinks() throws {
        #expect(Formatters.cost(nil) == "$0.00")
        #expect(Formatters.cost(0) == "$0.00")
        #expect(Formatters.cost(0.004) == "<$0.01")
        #expect(Formatters.cost(12.34) == "$12.34")
        #expect(Formatters.cost(12.346) == "$12.35")

        #expect(Formatters.compactTokens(950) == "950")
        #expect(Formatters.compactTokens(12_400) == "12.4K")
        #expect(Formatters.compactTokens(999_960) == "1.0M")
        #expect(Formatters.compactTokens(1_500_000_000) == "1.5B")

        #expect(Formatters.agentName("claude_code") == "Claude Code")
        #expect(Formatters.agentName("claude") == "Claude Code")
        #expect(Formatters.agentName("codex") == "Codex")
        #expect(Formatters.agentName("antigravity") == "Antigravity")
        #expect(Formatters.agentName("custom-agent") == "custom-agent")

        let now = try #require(TimestampParser.parse("2026-12-28T16:10:00Z"))
        #expect(Formatters.relativeAge(from: "2026-12-28T16:09:45Z", now: now) == "15s ago")
        #expect(Formatters.relativeAge(from: "2026-12-28T16:03:00Z", now: now) == "7m ago")
        #expect(Formatters.relativeAge(from: "2026-12-28T13:10:00Z", now: now) == "3h ago")
        #expect(Formatters.relativeAge(from: "2026-12-26T16:10:00Z", now: now) == "2d ago")

        let base = URL(string: "http://127.0.0.1:3141")!
        #expect(DeepLinks.consoleURL(baseURL: base).absoluteString == "http://127.0.0.1:3141/app/")
        #expect(DeepLinks.sessionURL(baseURL: base, sessionId: "abc/123").absoluteString == "http://127.0.0.1:3141/app/#monitor?session=abc%2F123")
        #expect(DeepLinks.usageURL(baseURL: base).absoluteString == "http://127.0.0.1:3141/app/#analytics?view=usage")

        #expect(Formatters.versionSummary(appVersion: "0.6.0", serverVersion: "0.6.0") == "v0.6.0")
        #expect(Formatters.versionSummary(appVersion: "v0.6.0", serverVersion: "0.6.0") == "v0.6.0")
        #expect(Formatters.versionSummary(appVersion: "0.6.0", serverVersion: "0.7.0") == "App v0.6.0 · Server v0.7.0")
        #expect(Formatters.versionSummary(appVersion: "0.6.0", serverVersion: nil) == "v0.6.0")
        #expect(Formatters.versionSummary(appVersion: nil, serverVersion: "0.6.0") == "Server v0.6.0")
        #expect(Formatters.versionSummary(appVersion: " ", serverVersion: "") == "dev")
    }
}
