import AgentMonitorBarCore
import SwiftUI

struct QuotasSectionView: View {
    let quotas: [ProviderQuotaSnapshot]
    let now: Date

    @State private var isExpanded = false
    @State private var isHeaderHovered = false

    private var entries: [QuotaSummaryEntry] {
        QuotaPresentation.summaryEntries(for: quotas)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("QUOTAS")
                .font(.system(size: 11, weight: .semibold))
                .tracking(0.8)
                .foregroundStyle(InstrumentConsoleTheme.textFaint)

            VStack(spacing: 0) {
            Button {
                withAnimation(.easeOut(duration: 0.14)) {
                    isExpanded.toggle()
                }
            } label: {
                HStack(spacing: 10) {
                    if entries.isEmpty {
                        HStack(spacing: 6) {
                            Circle()
                                .fill(InstrumentConsoleTheme.lineStrong)
                                .frame(width: 6, height: 6)
                            Text("Quotas")
                                .font(.system(size: 12.5, weight: .medium))
                                .foregroundStyle(InstrumentConsoleTheme.textMuted)
                            Text("unavailable")
                                .font(.system(size: 12))
                                .foregroundStyle(InstrumentConsoleTheme.textFaint)
                        }
                    } else {
                        HStack(spacing: 11) {
                            ForEach(entries) { entry in
                                HStack(spacing: 5) {
                                    Circle()
                                        .fill(
                                            entry.stale
                                                ? InstrumentConsoleTheme.lineStrong
                                                : InstrumentConsoleTheme.quotaToneColor(entry.tone)
                                        )
                                        .frame(width: 6, height: 6)

                                    HarnessIconView(provider: entry.provider, size: 13)

                                    Text("\(entry.remainingPercent)%")
                                        .font(.system(size: 12.5, weight: .medium, design: .monospaced))
                                        .monospacedDigit()
                                        .foregroundStyle(
                                            entry.stale
                                                ? InstrumentConsoleTheme.textMuted
                                                : InstrumentConsoleTheme.text
                                        )
                                }
                                .help(entry.stale ? "\(entry.label) (stale)" : entry.label)
                            }
                            Text("left")
                                .font(.system(size: 11.5))
                                .foregroundStyle(InstrumentConsoleTheme.textFaint)
                        }
                    }

                    Spacer(minLength: 4)

                    Image(systemName: "chevron.right")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(InstrumentConsoleTheme.textFaint)
                        .rotationEffect(.degrees(isExpanded ? 90 : 0))
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 9)
                .background(isHeaderHovered ? InstrumentConsoleTheme.surface2 : Color.clear)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .onHover { hovering in
                isHeaderHovered = hovering
            }
            .accessibilityLabel(QuotaPresentation.pillAccessibilityLabel(for: entries))
            .accessibilityHint(isExpanded ? "Collapses quota details" : "Expands quota details")

            if isExpanded {
                Divider()
                    .overlay(InstrumentConsoleTheme.line)

                if quotas.isEmpty {
                    Text("No provider quota snapshots yet.")
                        .font(.system(size: 12.5))
                        .foregroundStyle(InstrumentConsoleTheme.textMuted)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(12)
                } else {
                    ForEach(Array(quotas.enumerated()), id: \.element.id) { index, snapshot in
                        if index > 0 {
                            Divider()
                                .overlay(InstrumentConsoleTheme.line)
                        }
                        ProviderQuotaRowView(snapshot: snapshot, now: now)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 10)
                    }
                }
            }
        }
        .background(InstrumentConsoleTheme.surface)
        .clipShape(RoundedRectangle(cornerRadius: InstrumentConsoleTheme.radiusLarge))
        .overlay(
            RoundedRectangle(cornerRadius: InstrumentConsoleTheme.radiusLarge)
                .stroke(
                    isHeaderHovered || isExpanded ? InstrumentConsoleTheme.lineStrong : InstrumentConsoleTheme.line,
                    lineWidth: 1
                )
        )
        }
    }
}

private struct ProviderQuotaRowView: View {
    let snapshot: ProviderQuotaSnapshot
    let now: Date

    private var activeBuckets: [QuotaBucket] {
        QuotaPresentation.visibleBuckets(for: snapshot)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            HStack(spacing: 7) {
                HarnessIconView(provider: snapshot.provider, size: 14)

                Text(QuotaPresentation.providerLabel(snapshot.provider))
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(InstrumentConsoleTheme.text)

                if let plan = snapshot.planType, !plan.isEmpty {
                    Text(plan.uppercased())
                        .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                        .foregroundStyle(InstrumentConsoleTheme.textFaint)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1.5)
                        .background(InstrumentConsoleTheme.surface2)
                        .clipShape(RoundedRectangle(cornerRadius: 4))
                }

                Spacer(minLength: 8)

                if let updated = QuotaPresentation.updatedLine(for: snapshot) {
                    Text("\(updated.label) \(Formatters.relativeAge(from: updated.at, now: now))")
                        .font(.system(size: 11))
                        .foregroundStyle(InstrumentConsoleTheme.textFaint)
                }
            }

            if QuotaPresentation.showsWindows(for: snapshot) {
                if snapshot.stale == true {
                    Text(staleCopy)
                        .font(.system(size: 11.5))
                        .foregroundStyle(InstrumentConsoleTheme.warn)
                        .fixedSize(horizontal: false, vertical: true)
                }

                if let secondaryFailure = QuotaPresentation.refreshFailure(for: snapshot) {
                    Text("Secondary refresh failed \(Formatters.relativeAge(from: secondaryFailure.triedAt, now: now)): \(secondaryFailure.message)")
                        .font(.system(size: 11))
                        .foregroundStyle(InstrumentConsoleTheme.textFaint)
                        .lineLimit(2)
                }

                VStack(spacing: 6) {
                    ForEach(activeBuckets) { bucket in
                        QuotaBucketRowView(bucket: bucket, stale: snapshot.stale == true, now: now)
                    }
                }
                .opacity(snapshot.stale == true ? 0.65 : 1.0)
            } else {
                Text(unavailableCopy)
                    .font(.system(size: 12))
                    .foregroundStyle(InstrumentConsoleTheme.textFaint)
                    .lineLimit(2)
            }
        }
    }

    private var staleCopy: String {
        var parts = ["Stale"]
        if let observedAt = snapshot.windowsObservedAt {
            parts.append("read \(Formatters.relativeAge(from: observedAt, now: now))")
        }
        if snapshot.status == .error, let message = snapshot.errorMessage, !message.isEmpty {
            parts.append("refresh failed: \(message)")
        }
        return parts.joined(separator: " · ")
    }

    private var unavailableCopy: String {
        if snapshot.status == .error, let message = snapshot.errorMessage, !message.isEmpty {
            return message
        }
        return "Native quota unavailable"
    }
}

private struct QuotaBucketRowView: View {
    let bucket: QuotaBucket
    let stale: Bool
    let now: Date

    private var tone: QuotaTone {
        guard let used = bucket.usedPercent else { return .ok }
        if used >= 85 { return .danger }
        if used >= 60 { return .warn }
        return .ok
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 3.5) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(QuotaPresentation.windowLabel(for: bucket))
                    .font(.system(size: 12))
                    .foregroundStyle(InstrumentConsoleTheme.textMuted)
                    .lineLimit(1)

                Spacer(minLength: 4)

                Text(QuotaPresentation.resetLabel(for: bucket.resetsAt, now: now))
                    .font(.system(size: 11))
                    .foregroundStyle(InstrumentConsoleTheme.textFaint)

                Text(remainingText)
                    .font(.system(size: 12, weight: .medium, design: .monospaced))
                    .monospacedDigit()
                    .foregroundStyle(remainingColor)
                    .frame(minWidth: 54, alignment: .trailing)
            }

            if let used = bucket.usedPercent {
                GeometryReader { geometry in
                    let fraction = max(0, min(1, used / 100.0))
                    ZStack(alignment: .leading) {
                        Capsule()
                            .fill(InstrumentConsoleTheme.surface2)
                        Capsule()
                            .fill(stale ? InstrumentConsoleTheme.lineStrong : InstrumentConsoleTheme.quotaToneColor(tone))
                            .frame(width: max(2, geometry.size.width * fraction))
                    }
                }
                .frame(height: 4)
            }
        }
    }

    private var remainingText: String {
        if let remaining = bucket.remainingPercent {
            return "\(Int(remaining.rounded()))% left"
        }
        if let amount = bucket.remainingAmount {
            return "\(Formatters.compactTokens(Int(amount.rounded()))) left"
        }
        return "n/a"
    }

    private var remainingColor: Color {
        if stale { return InstrumentConsoleTheme.textMuted }
        switch tone {
        case .ok: return InstrumentConsoleTheme.text
        case .warn: return InstrumentConsoleTheme.warn
        case .danger: return InstrumentConsoleTheme.danger
        }
    }
}
