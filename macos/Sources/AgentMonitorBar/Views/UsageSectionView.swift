import AgentMonitorBarCore
import SwiftUI

struct UsageSectionView: View {
    let usage: UsageSnapshot
    let baseURL: URL
    let openURL: OpenURLAction

    @State private var isHovered = false

    private var columns: [(label: String, totals: UsageWindowTotals?)] {
        [
            ("Today", usage.today),
            ("7d", usage.sevenDays),
            ("30d", usage.thirtyDays),
        ]
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("USAGE")
                    .font(.system(size: 11, weight: .semibold))
                    .tracking(0.8)
                    .foregroundStyle(InstrumentConsoleTheme.textFaint)

                Spacer()

                Button {
                    openURL(DeepLinks.usageURL(baseURL: baseURL))
                } label: {
                    HStack(spacing: 3) {
                        Text("Analytics")
                        Image(systemName: "arrow.up.right")
                            .font(.system(size: 9.5, weight: .semibold))
                    }
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(InstrumentConsoleTheme.accent)
                }
                .buttonStyle(.plain)
            }

            Button {
                openURL(DeepLinks.usageURL(baseURL: baseURL))
            } label: {
                HStack(spacing: 0) {
                    ForEach(Array(columns.enumerated()), id: \.offset) { index, column in
                        if index > 0 {
                            Rectangle()
                                .fill(InstrumentConsoleTheme.line)
                                .frame(width: 1)
                                .padding(.vertical, 8)
                        }
                        VStack(alignment: .leading, spacing: 3) {
                            Text(column.label)
                                .font(.system(size: 11.5))
                                .foregroundStyle(InstrumentConsoleTheme.textFaint)

                            Text(column.totals.map { Formatters.cost($0.costUsd) } ?? "—")
                                .font(.system(size: 14, weight: .semibold, design: .monospaced))
                                .monospacedDigit()
                                .foregroundStyle(InstrumentConsoleTheme.text)
                                .lineLimit(1)

                            Text(column.totals.map { "\(Formatters.compactTokens($0.totalTokens)) tok" } ?? "—")
                                .font(.system(size: 11, design: .monospaced))
                                .monospacedDigit()
                                .foregroundStyle(InstrumentConsoleTheme.textMuted)
                                .lineLimit(1)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 10)
                    }
                }
                .background(isHovered ? InstrumentConsoleTheme.surface2 : InstrumentConsoleTheme.surface)
                .clipShape(RoundedRectangle(cornerRadius: InstrumentConsoleTheme.radiusLarge))
                .overlay(
                    RoundedRectangle(cornerRadius: InstrumentConsoleTheme.radiusLarge)
                        .stroke(isHovered ? InstrumentConsoleTheme.lineStrong : InstrumentConsoleTheme.line, lineWidth: 1)
                )
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .onHover { hovering in
                isHovered = hovering
            }
        }
    }
}
