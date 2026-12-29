import Foundation

public struct SessionDisplayRow: Equatable, Identifiable, Sendable {
    public let id: String
    public let agentType: String
    public let agentLabel: String
    public let title: String
    public let project: String?
    public let branch: String?
    public let status: SessionStatus
    public let rootStatus: SessionStatus
    public let mode: SessionMode?
    public let lastEventAt: String
    public let contextPercent: Double?
    public let tokensIn: Int
    public let tokensOut: Int
    public let totalCostUsd: Double
    public let subagentCount: Int
    public let liveSubagentCount: Int

    public init(
        id: String,
        agentType: String,
        agentLabel: String,
        title: String,
        project: String?,
        branch: String?,
        status: SessionStatus,
        rootStatus: SessionStatus? = nil,
        mode: SessionMode?,
        lastEventAt: String,
        contextPercent: Double?,
        tokensIn: Int,
        tokensOut: Int,
        totalCostUsd: Double,
        subagentCount: Int,
        liveSubagentCount: Int = 0
    ) {
        self.id = id
        self.agentType = agentType
        self.agentLabel = agentLabel
        self.title = title
        self.project = project
        self.branch = branch
        self.status = status
        self.rootStatus = rootStatus ?? status
        self.mode = mode
        self.lastEventAt = lastEventAt
        self.contextPercent = contextPercent
        self.tokensIn = tokensIn
        self.tokensOut = tokensOut
        self.totalCostUsd = totalCostUsd
        self.subagentCount = subagentCount
        self.liveSubagentCount = liveSubagentCount
    }
}

public enum SessionPresentation {
    public static func headerSummary(rows: [SessionDisplayRow]) -> String {
        let liveMain = rows.filter { isLive($0.rootStatus) }.count
        let liveSub = rows.reduce(0) { $0 + $1.liveSubagentCount }
        switch (liveMain, liveSub) {
        case (0, 0):
            return "0 active"
        case (let main, 0):
            return "\(main) main"
        case (0, let sub):
            return "\(sub) sub"
        case (let main, let sub):
            return "\(main) main · \(sub) sub"
        }
    }

    public static func hasActiveSessions(rows: [SessionDisplayRow]) -> Bool {
        rows.contains { $0.status == .active }
    }

    public static func hasLiveSessions(rows: [SessionDisplayRow]) -> Bool {
        rows.contains { isLive($0.rootStatus) || $0.liveSubagentCount > 0 }
    }

    public static func displayTitle(for session: MonitorSession) -> String {
        if let rawTitle = session.title {
            let collapsed = collapseWhitespace(rawTitle)
            if !collapsed.isEmpty {
                return collapsed
            }
        }
        if let rawPrompt = session.firstMessage {
            let firstLine = rawPrompt
                .split(whereSeparator: \.isNewline)
                .map { collapseWhitespace(String($0)) }
                .first(where: { !$0.isEmpty })
            if let firstLine, !firstLine.isEmpty {
                return firstLine
            }
        }
        return "Untitled \(Formatters.agentName(session.agentType)) session"
    }

    public static func buildRows(from sessions: [MonitorSession]) -> [SessionDisplayRow] {
        let presentIds = Set(sessions.map(\.id))
        var childrenByParent: [String: [MonitorSession]] = [:]
        var roots: [MonitorSession] = []

        for session in sessions {
            if let parentId = session.parentSessionId, parentId != session.id, presentIds.contains(parentId) {
                childrenByParent[parentId, default: []].append(session)
            } else {
                roots.append(session)
            }
        }

        var visited: Set<String> = []
        var rows: [SessionDisplayRow] = []

        for root in roots {
            guard visited.insert(root.id).inserted else { continue }
            let descendants = collectDescendants(of: root.id, childrenByParent: childrenByParent, visited: &visited)
            rows.append(makeRow(root: root, descendants: descendants))
        }

        // WHY: Defensive cycle recovery ensures malformed parent_session_id cycles never hide sessions.
        for session in sessions where !visited.contains(session.id) {
            guard visited.insert(session.id).inserted else { continue }
            let descendants = collectDescendants(of: session.id, childrenByParent: childrenByParent, visited: &visited)
            rows.append(makeRow(root: session, descendants: descendants))
        }

        return rows.sorted { lhs, rhs in
            let lhsRank = statusOrder(lhs.status)
            let rhsRank = statusOrder(rhs.status)
            if lhsRank != rhsRank {
                return lhsRank < rhsRank
            }
            let lhsTime = TimestampParser.parse(lhs.lastEventAt)?.timeIntervalSince1970 ?? -.infinity
            let rhsTime = TimestampParser.parse(rhs.lastEventAt)?.timeIntervalSince1970 ?? -.infinity
            if lhsTime != rhsTime {
                return lhsTime > rhsTime
            }
            return lhs.id < rhs.id
        }
    }

    private static func collectDescendants(
        of rootId: String,
        childrenByParent: [String: [MonitorSession]],
        visited: inout Set<String>
    ) -> [MonitorSession] {
        var descendants: [MonitorSession] = []
        var queue = childrenByParent[rootId] ?? []
        var index = 0

        while index < queue.count {
            let current = queue[index]
            index += 1
            guard visited.insert(current.id).inserted else { continue }
            descendants.append(current)
            if let nested = childrenByParent[current.id] {
                queue.append(contentsOf: nested)
            }
        }
        return descendants
    }

    private static func makeRow(root: MonitorSession, descendants: [MonitorSession]) -> SessionDisplayRow {
        let totalTokensIn = (root.tokensIn ?? 0) + descendants.reduce(0) { $0 + ($1.tokensIn ?? 0) }
        let totalTokensOut = (root.tokensOut ?? 0) + descendants.reduce(0) { $0 + ($1.tokensOut ?? 0) }
        let totalCost = (root.totalCostUsd ?? 0) + descendants.reduce(0.0) { $0 + ($1.totalCostUsd ?? 0) }
        let latestEventAt = ([root.lastEventAt] + descendants.map(\.lastEventAt)).max { lhs, rhs in
            (TimestampParser.parse(lhs)?.timeIntervalSince1970 ?? -.infinity)
                < (TimestampParser.parse(rhs)?.timeIntervalSince1970 ?? -.infinity)
        } ?? root.lastEventAt

        let allStatuses = [root.status] + descendants.map(\.status)
        let effectiveStatus: SessionStatus = allStatuses.min { statusOrder($0) < statusOrder($1) } ?? root.status

        return SessionDisplayRow(
            id: root.id,
            agentType: root.agentType,
            agentLabel: Formatters.agentName(root.agentType),
            title: displayTitle(for: root),
            project: root.project,
            branch: root.branch,
            status: effectiveStatus,
            rootStatus: root.status,
            mode: root.mode,
            lastEventAt: latestEventAt,
            contextPercent: root.contextPct,
            tokensIn: totalTokensIn,
            tokensOut: totalTokensOut,
            totalCostUsd: totalCost,
            subagentCount: descendants.count,
            liveSubagentCount: descendants.filter { isLive($0.status) }.count
        )
    }

    private static func isLive(_ status: SessionStatus) -> Bool {
        status == .active || status == .idle
    }

    private static func statusOrder(_ status: SessionStatus) -> Int {
        switch status {
        case .active: 0
        case .idle: 1
        case .ended, .unknown: 2
        }
    }

    private static func collapseWhitespace(_ value: String) -> String {
        value.components(separatedBy: .whitespacesAndNewlines)
            .filter { !$0.isEmpty }
            .joined(separator: " ")
    }
}
