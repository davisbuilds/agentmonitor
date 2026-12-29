import AgentMonitorBarCore
import SwiftUI

struct SessionsSectionView: View {
    let rows: [SessionDisplayRow]
    let maxVisible: Int
    let baseURL: URL
    let now: Date
    let openURL: OpenURLAction

    @State private var showAll = false

    private var visibleRows: [SessionDisplayRow] {
        showAll ? rows : Array(rows.prefix(maxVisible))
    }

    private var headerSummaryColor: Color {
        if SessionPresentation.hasActiveSessions(rows: rows) {
            return InstrumentConsoleTheme.ok
        }
        if SessionPresentation.hasLiveSessions(rows: rows) {
            return InstrumentConsoleTheme.textMuted
        }
        return InstrumentConsoleTheme.textFaint
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("SESSIONS")
                    .font(.system(size: 11, weight: .semibold))
                    .tracking(0.8)
                    .foregroundStyle(InstrumentConsoleTheme.textFaint)

                Spacer()

                Text(SessionPresentation.headerSummary(rows: rows))
                    .font(.system(size: 11.5, design: .monospaced))
                    .monospacedDigit()
                    .foregroundStyle(headerSummaryColor)
            }

            VStack(spacing: 0) {
                if rows.isEmpty {
                    Text("No active or recent sessions.")
                        .font(.system(size: 12.5))
                        .foregroundStyle(InstrumentConsoleTheme.textMuted)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(12)
                } else {
                    ForEach(Array(visibleRows.enumerated()), id: \.element.id) { index, row in
                        if index > 0 {
                            Divider()
                                .overlay(InstrumentConsoleTheme.line)
                        }
                        SessionRowButton(row: row, now: now) {
                            openURL(DeepLinks.sessionURL(baseURL: baseURL, sessionId: row.id))
                        }
                    }

                    if rows.count > maxVisible {
                        Divider()
                            .overlay(InstrumentConsoleTheme.line)
                        Button {
                            showAll.toggle()
                        } label: {
                            HStack {
                                Text(showAll ? "Show fewer" : "Show all \(rows.count) sessions")
                                    .font(.system(size: 12, weight: .medium))
                                    .foregroundStyle(InstrumentConsoleTheme.accent)
                                Spacer()
                                Image(systemName: showAll ? "chevron.up" : "chevron.down")
                                    .font(.system(size: 10, weight: .semibold))
                                    .foregroundStyle(InstrumentConsoleTheme.textFaint)
                            }
                            .padding(.horizontal, 12)
                            .padding(.vertical, 8)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            .background(InstrumentConsoleTheme.surface)
            .clipShape(RoundedRectangle(cornerRadius: InstrumentConsoleTheme.radiusLarge))
            .overlay(
                RoundedRectangle(cornerRadius: InstrumentConsoleTheme.radiusLarge)
                    .stroke(InstrumentConsoleTheme.line, lineWidth: 1)
            )
        }
    }
}

private struct SessionRowButton: View {
    let row: SessionDisplayRow
    let now: Date
    let action: () -> Void

    @State private var isHovered = false

    var body: some View {
        Button(action: action) {
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 7) {
                    Circle()
                        .fill(InstrumentConsoleTheme.statusColor(row.status))
                        .frame(width: 6.5, height: 6.5)

                    Text(row.title)
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundStyle(InstrumentConsoleTheme.text)
                        .lineLimit(1)
                        .truncationMode(.tail)

                    Spacer(minLength: 6)

                    Text(Formatters.relativeAge(from: row.lastEventAt, now: now))
                        .font(.system(size: 11, design: .monospaced))
                        .monospacedDigit()
                        .foregroundStyle(InstrumentConsoleTheme.textFaint)
                }

                HStack(spacing: 6) {
                    HarnessIconView(agentType: row.agentType, size: 12)

                    Text(row.agentLabel)
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(InstrumentConsoleTheme.agentColor(row.agentType))

                    if let project = row.project, !project.isEmpty {
                        Text(project)
                            .font(.system(size: 11.5))
                            .foregroundStyle(InstrumentConsoleTheme.textMuted)
                            .lineLimit(1)
                    }

                    if row.subagentCount > 0 {
                        Text("+\(row.subagentCount)")
                            .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                            .foregroundStyle(InstrumentConsoleTheme.textMuted)
                            .padding(.horizontal, 4.5)
                            .padding(.vertical, 1)
                            .background(InstrumentConsoleTheme.surface2)
                            .clipShape(RoundedRectangle(cornerRadius: 4))
                    }

                    Spacer(minLength: 4)

                    if let pct = row.contextPercent {
                        Text("\(Int(pct.rounded()))% ctx")
                            .font(.system(size: 11, design: .monospaced))
                            .monospacedDigit()
                            .foregroundStyle(contextColor(pct))
                    }

                    if row.totalCostUsd > 0 {
                        Text(Formatters.cost(row.totalCostUsd))
                            .font(.system(size: 11.5, design: .monospaced))
                            .monospacedDigit()
                            .foregroundStyle(InstrumentConsoleTheme.textMuted)
                    }
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 9)
            .background(isHovered ? InstrumentConsoleTheme.surface2 : Color.clear)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hovering in
            isHovered = hovering
        }
    }

    private func contextColor(_ pct: Double) -> Color {
        if pct >= 90 { return InstrumentConsoleTheme.danger }
        if pct >= 75 { return InstrumentConsoleTheme.warn }
        return InstrumentConsoleTheme.textFaint
    }
}
